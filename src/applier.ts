/**
 * 锚点编辑内核：纯函数，只吃内存里的文本，不碰文件系统。
 *
 * 输入原文 + 已解析的锚点操作，输出新行数组、待写盘文本与 `EditToolDetails`
 * （diff / patch / firstChangedLine）。所有校验都在写入之前一次性完成：
 * 只要有一条锚点失配、越界或与其他操作重叠，整次调用报错，绝不部分应用。
 *
 * 校验分两处：锚点语法、范围顺序在 protocol.ts；哈希精确匹配、行号越界、区间重叠在这里。
 * diff 与 patch 刻意复刻内置 edit 的算法（同版本 jsdiff + 32 行窗口 + 上下文 4 行），
 * 这样同一语义改动无论走 `edits` 还是 `anchorEdits`，三个字段都逐字符相同。
 */

import { type ChangeObject, diffLines, FILE_HEADERS_ONLY, formatPatch, type StructuredPatchHunk, structuredPatch } from "diff";
import type { EditToolDetails } from "@earendil-works/pi-coding-agent";
import { decodeFile, encodeFile, lineHash, splitLines } from "./hash.ts";
import type { AnchorPosition, ParsedAnchorOp } from "./protocol.ts";

/** 展示型 diff 的上下文行数，与内置 edit 一致。 */
const DIFF_CONTEXT_LINES = 4;
/**
 * 每个替换窗口前后各带的行数，与内置 edit 一致。
 * 远大于展示上下文，让 jsdiff 在窗口内像对全文件一样对齐重复行。
 */
const DIFF_WINDOW_MARGIN_LINES = 32;

/** 报错里截断长行，避免整行贴进错误文本。 */
const MAX_QUOTED_LINE = 120;

export interface ApplyAnchorEditsInput {
  /** 调用方传入的原始路径字符串，只用于 patch 头，不做绝对化 */
  path: string;
  /** 文件原文（可含 BOM、CRLF） */
  originalText: string;
  /** protocol.ts 解析并校验过语法的锚点操作 */
  ops: ParsedAnchorOp[];
}

/** applyAnchorEdits 的返回值与 buildEditedFile 同构。 */
export type AppliedAnchorEdits = BuiltEditedFile;

// ---------------------------------------------------------------------------
// 预检：哈希、越界、重叠
// ---------------------------------------------------------------------------

function quoteLine(line: string): string {
  return line.length > MAX_QUOTED_LINE ? `${line.slice(0, MAX_QUOTED_LINE)}...` : line;
}

/** 操作在报错里的称呼：`anchorEdits[1] (replace_range 3-5)`。 */
function describeOp(op: ParsedAnchorOp): string {
  if (op.kind === "insert_after") {
    return `anchorEdits[${op.index}] (insert_after ${op.after.line === 0 ? "file start" : op.after.line})`;
  }
  return `anchorEdits[${op.index}] (${op.kind} ${op.start.line}-${op.end.line})`;
}

/**
 * 校验单个锚点：行号必须在文件内，哈希必须与当前行精确相等（L0，只有精确命中这一层）。
 * 失配时把当前行的真实锚点一起报出来，模型可以据此直接改写。
 */
function checkAnchor(
  anchor: AnchorPosition,
  label: string,
  lines: string[],
  errors: string[],
): boolean {
  if (anchor.line > lines.length) {
    errors.push(`${label} "${anchor.line}:${anchor.hash}" is beyond the end of the file, which has ${lines.length} line(s).`);
    return false;
  }
  const line = lines[anchor.line - 1];
  const actual = lineHash(line);
  if (actual !== anchor.hash) {
    errors.push(
      `${label} "${anchor.line}:${anchor.hash}" does not match line ${anchor.line}, which is "${anchor.line}:${actual}|${quoteLine(line)}". Re-read the file and use the current anchors; a stale or mistyped hash fails the whole call and nothing is written.`,
    );
    return false;
  }
  return true;
}

/** 全部锚点预检：任一失败即整体报错，errors 里一次列出所有问题。 */
function checkAnchors(ops: ParsedAnchorOp[], lines: string[]): void {
  const errors: string[] = [];
  for (const op of ops) {
    if (op.kind === "insert_after") {
      if (op.after.line === 0) continue;
      checkAnchor(op.after, `anchorEdits[${op.index}].anchor`, lines, errors);
      continue;
    }
    checkAnchor(op.start, `anchorEdits[${op.index}].startAnchor`, lines, errors);
    // 单行区间只校验一次，避免同一行报两条。
    if (op.end.line !== op.start.line) {
      checkAnchor(op.end, `anchorEdits[${op.index}].endAnchor`, lines, errors);
    }
  }
  if (errors.length > 0) throw new Error(errors.join("\n"));
}

/** 操作占用的行区间：区间操作是闭区间，插入是零宽位置（插在第 k 行之后）。 */
interface OpSpan {
  op: ParsedAnchorOp;
  /** 区间起点 / 插入位置的行号 */
  from: number;
  /** 区间终点 / 插入位置的行号 */
  to: number;
  isInsert: boolean;
}

function toSpan(op: ParsedAnchorOp): OpSpan {
  if (op.kind === "insert_after") return { op, from: op.after.line, to: op.after.line, isInsert: true };
  return { op, from: op.start.line, to: op.end.line, isInsert: false };
}

/**
 * 任意两操作不得重叠，否则结果取决于应用顺序。
 * 插入是零宽位置：插在第 k 行之后，落进 `[s, e]`（s <= k < e）就算重叠，与同位置的另一次插入也冲突。
 */
function checkOverlaps(ops: ParsedAnchorOp[]): void {
  const spans = ops.map(toSpan).sort((a, b) => a.from - b.from || a.to - b.to);
  const conflict = (a: OpSpan, b: OpSpan): boolean => {
    if (a.isInsert && b.isInsert) return a.from === b.from;
    if (a.isInsert) return b.from <= a.from && a.from < b.to;
    if (b.isInsert) return a.from <= b.from && b.from < a.to;
    return b.from <= a.to;
  };
  // 一次调用的操作数是个位数，直接两两比较，不做过早优化。
  for (let i = 1; i < spans.length; i += 1) {
    for (let j = 0; j < i; j += 1) {
      if (conflict(spans[j], spans[i])) {
        throw new Error(
          `${describeOp(spans[i].op)} overlaps ${describeOp(spans[j].op)}. Anchor operations must not overlap or insert inside each other's range; merge them into one operation instead.`,
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 字符级替换：把行区间操作翻译成对原文的 TextReplacement
// ---------------------------------------------------------------------------

/** 与内置 edit-diff 的 TextReplacement 同构：在 matchIndex 处用 newText 替换 matchLength 个字符。 */
export interface TextReplacement {
  matchIndex: number;
  matchLength: number;
  newText: string;
}

/**
 * 各行的起始偏移：`boundaries[k]` 是第 k+1 行的起点（k 从 0 起），`boundaries[n]` 是正文末尾。
 * 末尾换行不影响最后一个元素，因此"第 n 行之后"这个位置对有无末尾换行都成立。
 */
function lineBoundaries(lines: string[], text: string): number[] {
  const boundaries = new Array<number>(lines.length + 1);
  boundaries[0] = 0;
  for (let i = 1; i < lines.length; i += 1) {
    boundaries[i] = boundaries[i - 1] + lines[i - 1].length + 1;
  }
  boundaries[lines.length] = text.length;
  return boundaries;
}

/**
 * 把一条操作翻成对正文的字符级替换。
 * 区间操作覆盖"起点行首 -> 终点行尾（含换行）"；插入是零宽替换，落在第 k 行之后的边界上。
 */
function toReplacement(
  op: ParsedAnchorOp,
  lines: string[],
  text: string,
  boundaries: number[],
): TextReplacement {
  if (op.kind === "insert_after") {
    // 空 newText 不插入任何行：返回零宽空替换，交给上层按 noop 拒绝。
    if (op.newLines.length === 0) return { matchIndex: 0, matchLength: 0, newText: "" };
    const joined = op.newLines.join("\n");
    // 插到文件首行之前；空文件没有行尾可继承，直接写正文。
    if (op.after.line === 0) {
      return { matchIndex: 0, matchLength: 0, newText: text === "" ? joined : `${joined}\n` };
    }
    if (op.after.line < lines.length) {
      return { matchIndex: boundaries[op.after.line], matchLength: 0, newText: `${joined}\n` };
    }
    // 插到最后一行之后：末行没有换行时先补一个，避免和上一行粘成一行。
    return {
      matchIndex: text.length,
      matchLength: 0,
      newText: text.endsWith("\n") ? `${joined}\n` : `\n${joined}`,
    };
  }

  const start = boundaries[op.start.line - 1];
  const end = op.end.line < lines.length ? boundaries[op.end.line] : text.length;
  // 区间末端是否带换行：后面还有行，或文件本身以换行结尾。
  const terminated = op.end.line < lines.length || text.endsWith("\n");
  // 删除区间末行（原文件末行本来不带换行）时结果会补一个末尾换行：行内容不变，只有末尾换行状态翻转。
  const newText =
    op.kind === "delete_range" || op.newLines.length === 0
      ? ""
      : `${op.newLines.join("\n")}${terminated ? "\n" : ""}`;
  return { matchIndex: start, matchLength: end - start, newText };
}

/** 按 matchIndex 从后往前套用替换，前面的偏移不会因后面的改动而失效。 */
function applyReplacements(text: string, replacements: TextReplacement[]): string {
  let result = text;
  for (let i = replacements.length - 1; i >= 0; i -= 1) {
    const replacement = replacements[i];
    result =
      result.slice(0, replacement.matchIndex) +
      replacement.newText +
      result.slice(replacement.matchIndex + replacement.matchLength);
  }
  return result;
}

// ---------------------------------------------------------------------------
// diff / patch：与内置 edit 的 generateEditDiff 逐字符对齐
// ---------------------------------------------------------------------------

/** 行内换行数（不建数组，便于只统计窗口里的行数）。 */
function countLineFeeds(text: string, start: number, end: number): number {
  let count = 0;
  for (let index = text.indexOf("\n", start); index !== -1 && index < end; index = text.indexOf("\n", index + 1)) {
    count += 1;
  }
  return count;
}

/** 与内置 countLines 一致：按 `text.split("\n").length` 计行。 */
function countLines(text: string): number {
  return countLineFeeds(text, 0, text.length) + 1;
}

/** 偏移量所在行的行首；offset 为 0 时不能再往前找（lastIndexOf(-1) 会命中 0 号位置的换行）。 */
function lineStartBefore(text: string, offset: number): number {
  return offset === 0 ? 0 : text.lastIndexOf("\n", offset - 1) + 1;
}

/**
 * 把 jsdiff 的行级结果格式化成展示型 diff：`+新行号 内容` / `-旧行号 内容` / ` 旧行号 内容`，
 * 行号按最大行宽补空格，两段变更之间用 `' ' + 空格 + ' ...'` 跳过标记。
 */
function formatDisplayDiff(
  parts: ChangeObject<string>[],
  oldStartLine: number,
  newStartLine: number,
  lineNumWidth: number,
  contextLines: number,
): { output: string[]; firstChangedLine: number | undefined } {
  const output: string[] = [];
  let oldLineNum = oldStartLine;
  let newLineNum = newStartLine;
  let lastWasChange = false;
  let firstChangedLine: number | undefined;

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    const raw = part.value.split("\n");
    if (raw[raw.length - 1] === "") raw.pop();

    if (part.added || part.removed) {
      // 首个变更行按新文件行号记录，供编辑器跳转。
      if (firstChangedLine === undefined) firstChangedLine = newLineNum;
      for (const line of raw) {
        if (part.added) {
          output.push(`+${String(newLineNum).padStart(lineNumWidth, " ")} ${line}`);
          newLineNum += 1;
        } else {
          output.push(`-${String(oldLineNum).padStart(lineNumWidth, " ")} ${line}`);
          oldLineNum += 1;
        }
      }
      lastWasChange = true;
      continue;
    }

    const nextPartIsChange = i < parts.length - 1 && (parts[i + 1].added || parts[i + 1].removed);
    const hasLeadingChange = lastWasChange;
    const hasTrailingChange = nextPartIsChange;

    if (hasLeadingChange && hasTrailingChange) {
      // 两段变更之间的上下文：够短就全显示，否则前后各留 contextLines 行。
      if (raw.length <= contextLines * 2) {
        for (const line of raw) {
          output.push(` ${String(oldLineNum).padStart(lineNumWidth, " ")} ${line}`);
          oldLineNum += 1;
          newLineNum += 1;
        }
      } else {
        const leadingLines = raw.slice(0, contextLines);
        const trailingLines = raw.slice(raw.length - contextLines);
        const skippedLines = raw.length - leadingLines.length - trailingLines.length;
        for (const line of leadingLines) {
          output.push(` ${String(oldLineNum).padStart(lineNumWidth, " ")} ${line}`);
          oldLineNum += 1;
          newLineNum += 1;
        }
        output.push(` ${"".padStart(lineNumWidth, " ")} ...`);
        oldLineNum += skippedLines;
        newLineNum += skippedLines;
        for (const line of trailingLines) {
          output.push(` ${String(oldLineNum).padStart(lineNumWidth, " ")} ${line}`);
          oldLineNum += 1;
          newLineNum += 1;
        }
      }
    } else if (hasLeadingChange) {
      const shownLines = raw.slice(0, contextLines);
      const skippedLines = raw.length - shownLines.length;
      for (const line of shownLines) {
        output.push(` ${String(oldLineNum).padStart(lineNumWidth, " ")} ${line}`);
        oldLineNum += 1;
        newLineNum += 1;
      }
      if (skippedLines > 0) {
        output.push(` ${"".padStart(lineNumWidth, " ")} ...`);
        oldLineNum += skippedLines;
        newLineNum += skippedLines;
      }
    } else if (hasTrailingChange) {
      const skippedLines = Math.max(0, raw.length - contextLines);
      if (skippedLines > 0) {
        output.push(` ${"".padStart(lineNumWidth, " ")} ...`);
        oldLineNum += skippedLines;
        newLineNum += skippedLines;
      }
      for (const line of raw.slice(skippedLines)) {
        output.push(` ${String(oldLineNum).padStart(lineNumWidth, " ")} ${line}`);
        oldLineNum += 1;
        newLineNum += 1;
      }
    } else {
      oldLineNum += raw.length;
      newLineNum += raw.length;
    }
    lastWasChange = false;
  }

  return { output, firstChangedLine };
}

/** 一对新旧正文里内容相同的窗口，用偏移量与 0-based 行号表示。 */
interface DiffWindow {
  oldStart: number;
  oldEnd: number;
  oldLine: number;
  newStart: number;
  newEnd: number;
  newLine: number;
}

/**
 * 每个替换周围各取 DIFF_WINDOW_MARGIN_LINES 行的整行窗口；替换按偏移升序且互不重叠，重叠窗口合并。
 * 窗口化让 diff 的代价跟改动大小走，而不是文件大小。
 */
function getDiffWindows(baseContent: string, replacements: TextReplacement[]): DiffWindow[] {
  const windows: DiffWindow[] = [];
  // 之前所有替换累计的偏移差与行差，以及行数统计游标。
  let offsetDelta = 0;
  let lineDelta = 0;
  let cursorOffset = 0;
  let cursorLine = 0;
  for (const replacement of replacements) {
    const matchEnd = replacement.matchIndex + replacement.matchLength;
    let start = lineStartBefore(baseContent, replacement.matchIndex);
    for (let i = 0; i < DIFF_WINDOW_MARGIN_LINES && start > 0; i += 1) {
      start = lineStartBefore(baseContent, start - 1);
    }
    let end = matchEnd;
    for (let i = 0; i <= DIFF_WINDOW_MARGIN_LINES && end < baseContent.length; i += 1) {
      const lineFeed = baseContent.indexOf("\n", i === 0 ? Math.max(matchEnd - 1, replacement.matchIndex) : end);
      end = lineFeed === -1 ? baseContent.length : lineFeed + 1;
    }
    const replacementOffsetDelta = replacement.newText.length - replacement.matchLength;
    const replacementLineDelta =
      countLineFeeds(replacement.newText, 0, replacement.newText.length) -
      countLineFeeds(baseContent, replacement.matchIndex, matchEnd);
    const previous = windows.at(-1);
    if (previous && start <= previous.oldEnd) {
      previous.oldEnd = Math.max(previous.oldEnd, end);
      previous.newEnd = previous.oldEnd + offsetDelta + replacementOffsetDelta;
    } else {
      cursorLine += countLineFeeds(baseContent, cursorOffset, start);
      cursorOffset = start;
      windows.push({
        oldStart: start,
        oldEnd: end,
        oldLine: cursorLine,
        newStart: start + offsetDelta,
        newEnd: end + offsetDelta + replacementOffsetDelta,
        newLine: cursorLine + lineDelta,
      });
    }
    offsetDelta += replacementOffsetDelta;
    lineDelta += replacementLineDelta;
  }
  return windows;
}

/**
 * 生成 `EditToolDetails`：展示型 diff + 标准 unified patch + 首个变更行。
 * patch 头用调用方传入的原始 path，不做绝对化（与内置一致），只保留 `---`/`+++` 与 hunk。
 */
function generateEditDiff(
  path: string,
  baseContent: string,
  newContent: string,
  replacements: TextReplacement[],
  contextLines = DIFF_CONTEXT_LINES,
): EditToolDetails {
  const lineNumWidth = String(Math.max(countLines(baseContent), countLines(newContent))).length;
  const skipMarker = ` ${"".padStart(lineNumWidth, " ")} ...`;
  const output: string[] = [];
  const hunks: StructuredPatchHunk[] = [];
  let firstChangedLine: number | undefined;

  for (const window of getDiffWindows(baseContent, replacements)) {
    const oldText = baseContent.slice(window.oldStart, window.oldEnd);
    const newText = newContent.slice(window.newStart, window.newEnd);
    const shown = formatDisplayDiff(
      diffLines(oldText, newText),
      window.oldLine + 1,
      window.newLine + 1,
      lineNumWidth,
      contextLines,
    );
    firstChangedLine ??= shown.firstChangedLine;
    // 一段未变内容两侧的窗口都会把它标成跳过；全文件 diff 只应有一个标记，去掉重复的那个。
    if (output.at(-1) === skipMarker && shown.output[0] === skipMarker) shown.output.shift();
    // 用循环而不是 push(...lines)：一次替换上千行时展开会爆调用栈。
    for (const line of shown.output) output.push(line);
    const patch = structuredPatch(path, path, oldText, newText, undefined, undefined, { context: contextLines });
    for (const hunk of patch.hunks) {
      hunks.push({ ...hunk, oldStart: hunk.oldStart + window.oldLine, newStart: hunk.newStart + window.newLine });
    }
  }

  const patch = formatPatch(
    { oldFileName: path, newFileName: path, oldHeader: undefined, newHeader: undefined, hunks },
    FILE_HEADERS_ONLY,
  );
  return { diff: output.join("\n"), patch, firstChangedLine };
}

// ---------------------------------------------------------------------------
// 落盘：应用替换、noop 守卫、还原元信息、生成 details
// ---------------------------------------------------------------------------

/** 一组“已定位的字符级替换”落到文件上的结果。 */
export interface BuiltEditedFile {
  /** 应用后的行数组（未带行尾与 BOM） */
  lines: string[];
  /** 待写盘的完整文本：已补回 BOM、行尾与末尾换行 */
  newText: string;
  details: EditToolDetails;
}

export interface BuildEditedFileInput {
  /** 调用方传入的原始路径字符串，只用于 patch 头 */
  path: string;
  /** 文件原文（可含 BOM、CRLF） */
  originalText: string;
  /** 已定位的替换，matchIndex 基于 decodeFile 之后的正文 */
  replacements: TextReplacement[];
  /** 报错里对调用方的称呼，默认 anchorEdits；edits 的恢复层传 "edits" */
  label?: string;
}

/**
 * 把一组已定位的替换落到文件上：内存里应用、noop 守卫、还原 BOM/行尾/末尾换行、生成 details。
 *
 * anchorEdits 与 edits 的恢复层共用这一段，保证两条路径的 diff/patch 与写盘文本逐字符同源。
 * 替换必须先按 matchIndex 升序且互不重叠，由调用方负责校验。
 */
export function buildEditedFile(input: BuildEditedFileInput): BuiltEditedFile {
  const decoded = decodeFile(input.originalText);
  const body = applyReplacements(decoded.text, input.replacements);
  const label = input.label ?? "anchorEdits";

  if (body === decoded.text) {
    throw new Error(
      `${label} made no changes to ${input.path}. The replacements produced identical content, so the file was left untouched.`,
    );
  }

  const lines = splitLines(body);
  // body 是唯一事实来源：diff 与写盘都用它，末尾换行状态直接从 body 读回，不依赖原文件的 meta。
  const newText = encodeFile(lines, {
    hasBom: decoded.hasBom,
    eol: decoded.eol,
    hasTrailingNewline: body.endsWith("\n"),
  });

  return { lines, newText, details: generateEditDiff(input.path, decoded.text, body, input.replacements) };
}

/**
 * 应用一组锚点操作。
 *
 * 所有校验通过后才改动内存文本；调用返回后由 edit-tool 负责写盘，因此任何抛错都不会留下半成品文件。
 */
export function applyAnchorEdits(input: ApplyAnchorEditsInput): AppliedAnchorEdits {
  const decoded = decodeFile(input.originalText);
  const baseLines = splitLines(decoded.text);

  checkAnchors(input.ops, baseLines);
  checkOverlaps(input.ops);

  const boundaries = lineBoundaries(baseLines, decoded.text);
  const replacements = input.ops
    .map((op) => toReplacement(op, baseLines, decoded.text, boundaries))
    // 同一起点时零宽插入排前面：倒序套用时它最后生效，插到被替换区间之前而不是被区间吃掉。
    .sort((a, b) => a.matchIndex - b.matchIndex || a.matchLength - b.matchLength);

  return buildEditedFile({ path: input.path, originalText: input.originalText, replacements });
}
