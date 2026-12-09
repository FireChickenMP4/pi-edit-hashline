/**
 * `edits` 的确定性恢复链（B0 核心）：L0 精确命中 -> L3a -> L3b -> L3c -> L4。
 *
 * 只在内置 `edits` 的精确匹配会失败时才启用；全部命中且不重叠的那一次调用依旧交给内置实现，
 * 因此正常路径与内置逐字符一致。这里的取舍是**确定性优先于宽容**：
 *
 * - L3a 前缀清洗：模型把 read 的 `行号:hash|` 前缀一起抄进 oldText 是最常见的误抄，逐行剥掉前缀再精确匹配；
 * - L3b 行尾空白归一：只去每行尾随空格/制表符，保留前导缩进，绝不吞掉缩进差异；
 * - L3c 行级模糊：滑动窗口算标准化相似度，最高分 >= 0.85 且领先次优 >= 0.10 才应用，否则拒绝猜测。
 *
 * 每一级都要求**全文件唯一命中**；任何一级出现多候选、任何两条改动重叠、或三级全败，都进 L4：
 * 拒绝写盘，返回最接近位置前后 ±3 行的**纯行号**快照（`  12 | 内容`），让模型照抄当前内容重试。
 * 这一档刻意不带 `行号:hash|` 前缀：`replace-recovery` 是零锚点税档位（也是评测里的 B0 对照组），
 * 一旦在报错里露出锚点格式，等于把 hashline 的输入税和格式约定偷偷塞回给模型。
 *
 * 写盘与 diff 复用 applier 的 buildEditedFile，BOM/CRLF/末尾换行还原与内置对齐。
 */

import type { EditToolDetails } from "@earendil-works/pi-coding-agent";
import { buildEditedFile, type TextReplacement } from "./applier.ts";
import { decodeFile, splitLines } from "./hash.ts";
import type { TextEditParam } from "./protocol.ts";
import { formatPlainSnapshot } from "./recovery-hash.ts";

/** L3c 应用阈值：最高相似度下限。 */
export const L3C_MIN_SIMILARITY = 0.85;
/** L3c 应用阈值：必须领先次优候选的最小差距，用来拒绝"两处都像"的猜测。 */
export const L3C_MIN_LEAD = 0.1;
/**
 * L3c 的长度守卫：整块文本的短/长比下限。
 * 没有它，"eta" 这种一行内的片段会以 0.857 的相似度命中整行 "beta" 并被整行替换，把 b 吞掉。
 */
const L3C_MIN_LENGTH_RATIO = 0.85;
/** L3c 的候选预筛：首行相似度低于这个值的窗口不进入整块比较，避免大文件上做无谓的 DP。 */
const L3C_FIRST_LINE_FLOOR = 0.5;

/** read 输出的锚点前缀：`行号:3位小写hex|`。 */
const ANCHOR_PREFIX = /^\d+:[0-9a-f]{3}\|/;
/** 行尾空白：只含空格与制表符，不含换行，也不碰前导缩进。 */
const TRAILING_SPACE = /[ \t]+$/;

/** 恢复层级。L0 是精确命中，L4 是拒绝并给快照（不出现在成功结果里）。 */
export type RecoveryLevel = "L0" | "L3a" | "L3b" | "L3c";

/** 每一级在报错里的称呼，顺序即尝试顺序。 */
const LEVEL_LABELS: Record<RecoveryLevel, string> = {
  L0: "L0 (exact)",
  L3a: "L3a (anchor prefix stripped)",
  L3b: "L3b (trailing whitespace normalized)",
  L3c: "L3c (line fuzzy, similarity >= 0.85 with a >= 0.10 lead)",
};

export interface RecoverTextEditsInput {
  /** 调用方传入的原始路径字符串，只用于 patch 头与报错 */
  path: string;
  /** 文件原文（可含 BOM、CRLF） */
  originalText: string;
  /** 调用方给的精确文本替换 */
  edits: TextEditParam[];
}

/** 一条成功恢复的记录。 */
export interface EditRecoveryNote {
  editIndex: number;
  level: RecoveryLevel;
  /** 命中区间起始行（1-based） */
  line: number;
  /** 命中区间结束行（1-based，闭区间） */
  endLine: number;
  /** 只有 L3c 有相似度 */
  similarity?: number;
  /** 附在成功返回文本里的一句说明 */
  note: string;
}

export interface RecoveredTextEdits {
  lines: string[];
  newText: string;
  details: EditToolDetails;
  recoveries: EditRecoveryNote[];
}

/** 失败原因：找不到、恢复层多候选、多条改动重叠。 */
export type EditFailureReason = "not-found" | "ambiguous" | "overlap";

export interface EditFailure {
  editIndex: number;
  reason: EditFailureReason;
  /** L4 快照中心行（1-based，已夹到文件范围内） */
  centerLine: number;
  /** ambiguous / overlap 时列出的候选行号 */
  candidates: number[];
  /** 走到哪几级才得出这条结论 */
  attempted: RecoveryLevel[];
  /** not-found 时最接近窗口的相似度，仅用于解释为什么没到 0.85 */
  similarity?: number;
  /** L3c 领先不足时次优候选的相似度 */
  runnerUp?: number;
  /** overlap 时另一条改动的下标 */
  otherEditIndex?: number;
}

// ---------------------------------------------------------------------------
// 文本工具
// ---------------------------------------------------------------------------

/** 与内置 normalizeToLF 一致：CRLF 与孤立 CR 都压成 LF。 */
function normalizeLf(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/** 全文件的非重叠出现位置。 */
function allOccurrences(haystack: string, needle: string): number[] {
  const hits: number[] = [];
  if (needle === "") return hits;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    hits.push(index);
    index = haystack.indexOf(needle, index + needle.length);
  }
  return hits;
}

/** 逐行剥离 read 的锚点前缀；没有前缀的行原样保留。 */
function stripAnchorPrefixes(text: string): string {
  return text
    .split("\n")
    .map((line) => (ANCHOR_PREFIX.test(line) ? line.replace(ANCHOR_PREFIX, "") : line))
    .join("\n");
}

/** 逐行去掉尾随空格/制表符，保留前导缩进。 */
function stripTrailingSpaces(text: string): string {
  return text
    .split("\n")
    .map((line) => line.replace(TRAILING_SPACE, ""))
    .join("\n");
}

/** 偏移量所在行号（1-based）。 */
function lineOfOffset(text: string, offset: number): number {
  let line = 1;
  for (let index = text.indexOf("\n"); index !== -1 && index < offset; index = text.indexOf("\n", index + 1)) {
    line += 1;
  }
  return line;
}

/** 每行的起始偏移；`starts[lines.length]` 是正文末尾。 */
function lineStarts(lines: string[], text: string): number[] {
  const starts = new Array<number>(lines.length + 1);
  starts[0] = 0;
  for (let i = 1; i < lines.length; i += 1) starts[i] = starts[i - 1] + lines[i - 1].length + 1;
  starts[lines.length] = text.length;
  return starts;
}

/** 归一化视图：`map[i]` 是归一化文本第 i 个字符在原文里的下标。 */
interface NormalizedView {
  text: string;
  map: number[];
}

/**
 * 构造"行尾空白归一"视图，并记录每个字符回到原文的下标。
 * 有了 map，就能把归一化空间里的命中区间还原成原文区间（含被吞掉的中间空白）。
 */
function trailingSpaceView(text: string): NormalizedView {
  const chars: string[] = [];
  const map: number[] = [];
  const rawLines = text.split("\n");
  let offset = 0;
  rawLines.forEach((line, index) => {
    const kept = line.replace(TRAILING_SPACE, "");
    for (let i = 0; i < kept.length; i += 1) {
      chars.push(kept[i]);
      map.push(offset + i);
    }
    offset += line.length;
    if (index < rawLines.length - 1) {
      chars.push("\n");
      map.push(offset);
      offset += 1;
    }
  });
  return { text: chars.join(""), map };
}

/**
 * 把归一化视图里的命中区间还原成原文区间。
 * 区间末尾若只剩到行尾/文件尾的空白，一并并进来，否则写盘后会留下悬空空格。
 */
function originalSpan(view: NormalizedView, index: number, length: number, originalText: string): { start: number; end: number } {
  const start = view.map[index] ?? originalText.length;
  const last = index + length - 1;
  let end = last >= 0 && last < view.map.length ? view.map[last] + 1 : start + length;
  let probe = end;
  while (probe < originalText.length && (originalText[probe] === " " || originalText[probe] === "\t")) probe += 1;
  if (probe === originalText.length || originalText[probe] === "\n") end = probe;
  return { start, end };
}

/** Levenshtein 距离，滚动数组，O(min(n, m)) 空间。 */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a === "" || b === "") return Math.max(a.length, b.length);
  const short = a.length <= b.length ? a : b;
  const long = a.length <= b.length ? b : a;
  let previous = new Array<number>(short.length + 1);
  let current = new Array<number>(short.length + 1);
  for (let i = 0; i <= short.length; i += 1) previous[i] = i;
  for (let row = 1; row <= long.length; row += 1) {
    current[0] = row;
    for (let column = 1; column <= short.length; column += 1) {
      const substitution = previous[column - 1] + (long[row - 1] === short[column - 1] ? 0 : 1);
      current[column] = Math.min(previous[column] + 1, current[column - 1] + 1, substitution);
    }
    const swap = previous;
    previous = current;
    current = swap;
  }
  return previous[short.length];
}

/** 归一化相似度：1 - 距离 / 较长串长度，取值 [0, 1]。 */
function similarity(a: string, b: string): number {
  const longest = Math.max(a.length, b.length);
  if (longest === 0) return 1;
  return 1 - levenshtein(a, b) / longest;
}

// ---------------------------------------------------------------------------
// L3c：行级模糊
// ---------------------------------------------------------------------------

interface FuzzyBlock {
  /** 命中区间起始行（1-based） */
  startLine: number;
  /** 命中区间结束行（1-based，闭区间） */
  endLine: number;
  /** 整块相似度（0-1） */
  score: number;
  /** 次优候选的相似度；没有次优候选时为 0 */
  runnerUp: number;
  /** 次优候选的起始行（1-based）；没有时为 0 */
  runnerUpLine: number;
  /** 目标文本长度 / 命中块长度，取值 (0, 1]，用于拒绝"片段命中整行" */
  lengthRatio: number;
}

/** 首行的前导缩进；L3c 不允许跨缩进级别模糊匹配。 */
function leadingIndent(line: string): string {
  const match = /^[ \t]*/.exec(line);
  return match ? match[0] : "";
}

/**
 * 滑动窗口找与 oldText 最像的行块。同一行数做对齐（窗口行数固定为目标行数），
 * 首行相似度低于预筛值的窗口直接跳过，避免大文件上大量无意义 DP。
 *
 * 前导缩进必须一致：缩进差异不是笔误，而是结构变了（或者目标根本不是整行），
 * 跨缩进匹配会把一整行连同缩进一起替掉，因此直接跳过这类窗口。
 *
 * 返回的是"最像的一块"，是否达标由调用方按三个阈值判定；不达标的信息仍用于 L4 的"最接近位置"。
 */
function bestFuzzyBlock(lines: string[], oldText: string): FuzzyBlock | undefined {
  const targetLines = splitLines(normalizeLf(oldText));
  if (targetLines.length === 0) return undefined;
  const normalizedTargetLines = targetLines.map((line) => line.replace(TRAILING_SPACE, ""));
  const target = normalizedTargetLines.join("\n");
  if (target === "") return undefined;
  if (lines.length < normalizedTargetLines.length) return undefined;

  const normalizedLines = lines.map((line) => line.replace(TRAILING_SPACE, ""));
  const windowSize = normalizedTargetLines.length;
  const targetIndent = leadingIndent(normalizedTargetLines[0]);
  let best: { start: number; score: number; length: number } | undefined;
  let runnerUp = 0;
  let runnerUpLine = 0;

  for (let start = 0; start + windowSize <= normalizedLines.length; start += 1) {
    if (leadingIndent(normalizedLines[start]) !== targetIndent) continue;
    const firstLineScore = similarity(normalizedTargetLines[0], normalizedLines[start]);
    if (firstLineScore < L3C_FIRST_LINE_FLOOR) continue;
    const blockLines = normalizedLines.slice(start, start + windowSize);
    const block = blockLines.join("\n");
    const score = similarity(target, block);
    if (!best || score > best.score) {
      // 旧的最优降级成次优候选。
      if (best) {
        runnerUp = Math.max(runnerUp, best.score);
        if (runnerUp === best.score) runnerUpLine = best.start + 1;
      }
      best = { start, score, length: block.length };
    } else if (score > runnerUp) {
      runnerUp = score;
      runnerUpLine = start + 1;
    }
  }
  if (!best) return undefined;
  const longest = Math.max(target.length, best.length);
  return {
    startLine: best.start + 1,
    endLine: best.start + windowSize,
    score: best.score,
    runnerUp,
    runnerUpLine,
    lengthRatio: longest === 0 ? 1 : Math.min(target.length, best.length) / longest,
  };
}

/** L3c 的三道闸门：绝对相似度、领先幅度、长度守卫。 */
function fuzzyBlockQualifies(block: FuzzyBlock): boolean {
  return (
    block.score >= L3C_MIN_SIMILARITY &&
    block.score - block.runnerUp >= L3C_MIN_LEAD &&
    block.lengthRatio >= L3C_MIN_LENGTH_RATIO
  );
}

// ---------------------------------------------------------------------------
// 单条改动定位
// ---------------------------------------------------------------------------

interface LocatedSpan {
  start: number;
  end: number;
  level: RecoveryLevel;
  similarity?: number;
}

type LocateResult = { span: LocatedSpan; attempted: RecoveryLevel[] } | { failure: EditFailure };

/**
 * 依次尝试四级定位一条 oldText。
 *
 * 三级之间是"阶梯"而不是"并联"：L3b 在 L3a 剥离后的文本上继续做行尾归一，
 * 这样"前缀 + 行尾空白"同时漂移时不会两级互相踢皮球（报错级别记为最后生效的那一级）。
 */
function locateText(
  text: string,
  lines: string[],
  edit: TextEditParam,
  editIndex: number,
  starts: number[],
  view: NormalizedView,
): LocateResult {
  const attempted: RecoveryLevel[] = [];
  const target = normalizeLf(edit.oldText);

  // L0 精确命中
  attempted.push("L0");
  const exactHits = allOccurrences(text, target);
  if (exactHits.length === 1) {
    return { span: { start: exactHits[0], end: exactHits[0] + target.length, level: "L0" }, attempted };
  }
  if (exactHits.length > 1) {
    return { failure: ambiguousFailure(editIndex, exactHits, text, "L0", attempted) };
  }

  // L3a 前缀清洗
  const stripped = stripAnchorPrefixes(target);
  attempted.push("L3a");
  if (stripped !== target) {
    const hits = allOccurrences(text, stripped);
    if (hits.length === 1) {
      return { span: { start: hits[0], end: hits[0] + stripped.length, level: "L3a" }, attempted };
    }
    if (hits.length > 1) return { failure: ambiguousFailure(editIndex, hits, text, "L3a", attempted) };
  }

  // L3b 行尾空白归一。L3b 在 L3a 剥离后的文本上继续归一，避免“前缀 + 行尾空白”同时漂移时两级踢皮球。
  attempted.push("L3b");
  const strippedNeedle = stripTrailingSpaces(stripped);
  if (strippedNeedle !== stripped || view.text !== text) {
    const hits = allOccurrences(view.text, strippedNeedle);
    if (hits.length === 1) {
      const span = originalSpan(view, hits[0], strippedNeedle.length, text);
      return { span: { start: span.start, end: span.end, level: "L3b" }, attempted };
    }
    if (hits.length > 1) {
      const lineHits = hits.map((hit) => lineOfOffset(view.text, hit));
      return {
        failure: {
          editIndex,
          reason: "ambiguous",
          centerLine: lineHits[0],
          candidates: lineHits,
          attempted,
        },
      };
    }
  }

  // L3c 行级模糊
  attempted.push("L3c");
  const block = bestFuzzyBlock(lines, strippedNeedle);
  if (block && fuzzyBlockQualifies(block)) {
    // 区间默认只覆盖到末行行尾（不含行尾换行），与 oldText 本身的边界一致；
    // oldText 自带末尾换行时才把换行一并替掉，避免“整行替换把邻行粘到这一行上”。
    const start = starts[block.startLine - 1];
    const contentEnd = starts[block.endLine - 1] + lines[block.endLine - 1].length;
    const end = target.endsWith("\n") ? Math.min(text.length, contentEnd + 1) : contentEnd;
    return { span: { start, end, level: "L3c", similarity: block.score }, attempted };
  }
  // 相似度够但领先不足：两处都像，同样属于"多候选"，如实报出来比默默拒绝更有用。
  if (block && block.score >= L3C_MIN_SIMILARITY && block.score - block.runnerUp < L3C_MIN_LEAD) {
    return {
      failure: {
        editIndex,
        reason: "ambiguous",
        centerLine: block.startLine,
        candidates: [block.startLine, block.runnerUpLine].filter((line) => line > 0),
        attempted,
        similarity: block.score,
        runnerUp: block.runnerUp,
      },
    };
  }

  return {
    failure: {
      editIndex,
      reason: "not-found",
      centerLine: block ? block.startLine : 1,
      candidates: [],
      attempted,
      similarity: block?.score,
    },
  };
}

/** 某一级出现多候选：拒绝猜测，并给出各候选行号。 */
function ambiguousFailure(
  editIndex: number,
  hits: number[],
  text: string,
  level: RecoveryLevel,
  attempted: RecoveryLevel[],
): EditFailure {
  const lineHits = hits.map((hit) => lineOfOffset(text, hit));
  // ambiguous 总是发生在刚试完的那一级，attempted 的末尾就是它；这里只做防御性补齐。
  const levels = attempted.at(-1) === level ? attempted : [...attempted, level];
  return { editIndex, reason: "ambiguous", centerLine: lineHits[0], candidates: lineHits, attempted: levels };
}

// ---------------------------------------------------------------------------
// L4 报错
// ---------------------------------------------------------------------------

/** 一条失败的文字说明（快照由 TextEditRecoveryError 统一拼在后面）。 */
function describeFailure(failure: EditFailure, path: string): string {
  if (failure.reason === "overlap") {
    return `edits[${failure.editIndex}] and edits[${failure.otherEditIndex ?? "?"}] resolve to overlapping regions of ${path}. Each replacement must cover a disjoint region, so the file was not written; merge them into one edits entry.`;
  }
  const tried = failure.attempted.map((level) => LEVEL_LABELS[level]).join(", ");
  if (failure.reason === "ambiguous") {
    const level = failure.attempted.at(-1) ?? "L0";
    if (level === "L3c" && failure.candidates.length === 2 && failure.runnerUp !== undefined) {
      const lead = (failure.similarity ?? 0) - failure.runnerUp;
      return `edits[${failure.editIndex}].oldText is ambiguous at recovery level ${LEVEL_LABELS.L3c}: the best line block is line ${failure.candidates[0]} (similarity ${(failure.similarity ?? 0).toFixed(2)}) and the runner-up is line ${failure.candidates[1]} (similarity ${failure.runnerUp.toFixed(2)}), a lead of ${lead.toFixed(2)} which is below the required ${L3C_MIN_LEAD.toFixed(2)}. Guessing between them is refused, so nothing was written; add surrounding context to make the text unique.`;
    }
    return `edits[${failure.editIndex}].oldText matches ${failure.candidates.length} places at recovery level ${LEVEL_LABELS[level]}: lines ${failure.candidates.join(", ")}. A recovery level must match exactly once, so nothing was written; add surrounding context to make the text unique.`;
  }
  const closest =
    failure.similarity === undefined
      ? "No similar line block was found."
      : `The closest line block is line ${failure.centerLine} (line fuzzy similarity ${failure.similarity.toFixed(2)}, needs ${L3C_MIN_SIMILARITY.toFixed(2)} with a ${L3C_MIN_LEAD.toFixed(2)} lead).`;
  return `edits[${failure.editIndex}].oldText has no unique match. Tried ${tried}. ${closest} Nothing was written.`;
}

/**
 * 恢复链全败（或恢复后不唯一 / 重叠）时的统一错误。
 *
 * 错误里带最接近位置前后 ±3 行的**纯行号**快照（`  12 | 内容`），模型可以照抄当前内容重写 oldText；
 * 不必重读整个文件；多个失败各自带自己的快照。
 */
export class TextEditRecoveryError extends Error {
  readonly failures: EditFailure[];

  constructor(failures: EditFailure[], lines: string[], path: string) {
    const paragraphs = failures.map((failure) => describeFailure(failure, path));
    const blocks = failures.map((failure) => {
      const header = `Around line ${failure.centerLine} the file currently reads:`;
      const parts = [header, formatPlainSnapshot(lines, failure.centerLine)];
      if (failure.reason === "ambiguous" && failure.candidates.length > 0) {
        parts.push(`All ${failure.candidates.length} candidate lines: ${failure.candidates.join(", ")}`);
      }
      return parts.join("\n");
    });
    const instruction =
      "Snapshot lines show the current file text with plain line numbers, so copy the exact text from there instead of retyping it.";
    super([...paragraphs, ...blocks, instruction].join("\n\n"));
    this.name = "TextEditRecoveryError";
    this.failures = failures;
  }
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

/**
 * 是否可以把整次调用原样交给内置 edit：每条 oldText 在"剥 BOM + 归一为 LF"后的正文里
 * 恰好命中一次且互不重叠时，内置实现的结果就是权威结果，本扩展不插手。
 *
 * 空 oldText 也交给内置：它有一条专门的报错，比恢复链的"多候选"更准确。
 */
export function hasExactTextPlan(originalText: string, edits: TextEditParam[]): boolean {
  const decoded = decodeFile(originalText);
  const spans: { start: number; end: number }[] = [];
  for (const edit of edits) {
    const target = normalizeLf(edit.oldText);
    if (target === "") return true;
    const hits = allOccurrences(decoded.text, target);
    if (hits.length !== 1) return false;
    spans.push({ start: hits[0], end: hits[0] + target.length });
  }
  spans.sort((a, b) => a.start - b.start);
  for (let i = 1; i < spans.length; i += 1) {
    // 重叠交给内置报它自己的错误，措辞更权威。
    if (spans[i - 1].end > spans[i].start) return true;
  }
  return true;
}

/** 成功恢复后附在返回文本里的说明。 */
function recoveryNote(editIndex: number, span: LocatedSpan, lines: string[], starts: number[]): EditRecoveryNote {
  const line = lineOfOffsetAt(starts, lines, span.start);
  const endLine = lineOfOffsetAt(starts, lines, Math.max(span.start, span.end - 1));
  const where = line === endLine ? `line ${line}` : `lines ${line}-${endLine}`;
  const detail =
    span.level === "L3c"
      ? `L3c (line fuzzy, similarity ${(span.similarity ?? 0).toFixed(2)})`
      : span.level === "L3a"
        ? "L3a (anchor prefix stripped)"
        : span.level === "L0"
          ? "L0 (exact)"
          : "L3b (trailing whitespace normalized)";
  return {
    editIndex,
    level: span.level,
    line,
    endLine,
    similarity: span.similarity,
    note: `recovered via ${detail} at ${where}`,
  };
}

/** 由行首偏移表反查偏移所在行号（1-based）。 */
function lineOfOffsetAt(starts: number[], lines: string[], offset: number): number {
  if (lines.length === 0) return 1;
  let low = 0;
  let high = lines.length;
  while (low + 1 < high) {
    const middle = (low + high) >> 1;
    if (starts[middle] <= offset) low = middle;
    else high = middle;
  }
  return low + 1;
}

/**
 * 恢复一次 `edits` 调用并算出待写盘文本。
 *
 * 任何一条改动拿不到唯一命中、或两条改动重叠，都会抛 `TextEditRecoveryError`（不写盘）。
 * 成功时返回的 details 与内置 edit 同源，recoveries 里逐条记录走了哪一级。
 */
export function recoverTextEdits(input: RecoverTextEditsInput): RecoveredTextEdits {
  const decoded = decodeFile(input.originalText);
  const lines = splitLines(decoded.text);
  const starts = lineStarts(lines, decoded.text);

  // 行尾空白视图整次调用只建一份：每条改动各自重建会让大文件的恢复路径变成 O(edits × 文件大小)。
  const view = trailingSpaceView(decoded.text);

  const located: { editIndex: number; span: LocatedSpan; attempted: RecoveryLevel[] }[] = [];
  const failures: EditFailure[] = [];
  // 记一下每条改动的定位结果，报错时按调用方顺序输出，与输入顺序对应。
  const results = input.edits.map((edit, editIndex) => {
    const result = locateText(decoded.text, lines, edit, editIndex, starts, view);
    if ("failure" in result) failures.push(result.failure);
    else located.push({ editIndex, span: result.span, attempted: result.attempted });
    return result;
  });

  // 重叠检查：区间互不相交才允许一次性原子写盘。
  const ordered = [...located].sort((a, b) => a.span.start - b.span.start || a.span.end - b.span.end);
  for (let i = 1; i < ordered.length; i += 1) {
    const previous = ordered[i - 1];
    const current = ordered[i];
    if (previous.span.end > current.span.start) {
      failures.push({
        editIndex: current.editIndex,
        reason: "overlap",
        centerLine: lineOfOffsetAt(starts, lines, current.span.start),
        candidates: [current.span.start, previous.span.start].map((offset) => lineOfOffsetAt(starts, lines, offset)),
        attempted: current.attempted,
        otherEditIndex: previous.editIndex,
      });
    }
  }

  if (failures.length > 0) {
    failures.sort((a, b) => a.editIndex - b.editIndex);
    throw new TextEditRecoveryError(failures, lines, input.path);
  }

  const replacements: TextReplacement[] = ordered.map((entry) => {
    const edit = input.edits[entry.editIndex];
    return {
      matchIndex: entry.span.start,
      matchLength: entry.span.end - entry.span.start,
      // newText 与内置一样先归一为 LF，写盘时再由 encodeFile 还原行尾。
      newText: normalizeLf(edit.newText),
    };
  });

  const built = buildEditedFile({
    path: input.path,
    originalText: input.originalText,
    replacements,
    label: "edits",
  });

  const recoveries = results.flatMap((result, editIndex) =>
    "failure" in result ? [] : [recoveryNote(editIndex, result.span, lines, starts)],
  );

  return { ...built, recoveries };
}
