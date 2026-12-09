/**
 * hashline 协议的输入契约：TypeBox schema、双模互斥校验、锚点语法解析。
 *
 * 这里只做语法与结构校验（锚点格式、范围顺序、模式互斥）。锚点是否命中当前文件、
 * 多个操作是否重叠，都由 applier.ts 在持有文件内容的前提下校验，两者分开便于单测。
 */

import { type Static, Type } from "typebox";
import { splitLines } from "./hash.ts";

/**
 * 三档协议开关：
 * - `replace`：read/edit 100% 透传内置实现（等同没装本扩展，锚点参数被明确拒绝）；
 * - `replace-recovery`：read 透传（零输入税），edit 的 `edits` 开启 L3 恢复与 L4 快照；
 * - `hashline`：read 注入 `行号:hash|` 前缀，edit 的 `anchorEdits` 开启 L0/L1/L4，`edits` 同样开启 L3/L4 与软熔断。
 *
 * 档位怎么选由 `router.ts` 决定：`PI_EDIT_PROTOCOL` 显式指定优先，否则按模型与工具白名单自动路由。
 * 本文件只负责输入契约（schema 与锚点语法），不做任何档位判断。
 */
export type EditProtocolMode = "replace" | "replace-recovery" | "hashline";

/** 锚点语法：`行号:3位小写hex`。`0:000` 是"文件起始"边界，只允许用在 `insert_after.anchor`。 */
const ANCHOR_PATTERN = /^(0:000|[1-9]\d*:[0-9a-f]{3})$/;
/** 只给了 hash（如 "173"、"a3f"）：这是抽样里最常见的漏行号错误。 */
const BARE_HASH_PATTERN = /^[0-9a-f]{3}$/;
/** 只给了行号（如 "3"）。 */
const BARE_LINE_PATTERN = /^[1-9]\d*$/;

/** 表示文件起始边界的锚点，用在 `insert_after` 上表示插入到首行之前。 */
export const FILE_START_ANCHOR = "0:000";

/** 一个已解析的锚点：行号 1-based，hash 为 3 位小写 hex。 */
export interface AnchorPosition {
  line: number;
  hash: string;
}

/**
 * 已解析的锚点操作。applier 直接消费这种形态：
 * - `newLines` 已按 LF 归一化并切分成行（`"a\nb\n"` -> `["a","b"]`）；
 * - `index` 保留调用方数组下标，仅用于报错定位。
 */
export type ParsedAnchorOp =
  | { kind: "replace_range"; index: number; start: AnchorPosition; end: AnchorPosition; newLines: string[] }
  | { kind: "delete_range"; index: number; start: AnchorPosition; end: AnchorPosition }
  | { kind: "insert_after"; index: number; after: AnchorPosition; newLines: string[] };

// ---------------------------------------------------------------------------
// schema
// ---------------------------------------------------------------------------

const anchorDescription =
  'Line anchor copied from read output: `line:hash`, for example "3:173". A bare hash ("173") or a bare line number ("3") is rejected.';

const endAnchorDescription =
  "Anchor of the last line of the range, inclusive. Omit it to touch only the startAnchor line.";

const replaceTextDescription =
  "Replacement lines. Write plain code only: never copy the `line:hash|` prefix from read into it. A single trailing newline is a line terminator, not an extra empty line.";

const insertTextDescription =
  "Lines to insert. Write plain code only: never copy the `line:hash|` prefix from read into it.";

const replaceEditSchema = Type.Object({
  oldText: Type.String({
    description:
      "Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call.",
  }),
  newText: Type.String({ description: "Replacement text for this targeted edit." }),
});

const replaceRangeSchema = Type.Object({
  op: Type.Literal("replace_range", {
    description: "Replace the lines from startAnchor through endAnchor with newText.",
  }),
  startAnchor: Type.String({ description: anchorDescription }),
  endAnchor: Type.Optional(Type.String({ description: endAnchorDescription })),
  newText: Type.String({ description: replaceTextDescription }),
});

const insertAfterSchema = Type.Object({
  op: Type.Literal("insert_after", {
    description: "Insert newText as whole lines directly after the line named by anchor.",
  }),
  anchor: Type.String({
    description: `${anchorDescription} Use "${FILE_START_ANCHOR}" to insert before the first line of the file.`,
  }),
  newText: Type.String({ description: insertTextDescription }),
});

const deleteRangeSchema = Type.Object({
  op: Type.Literal("delete_range", {
    description: "Delete the lines from startAnchor through endAnchor.",
  }),
  startAnchor: Type.String({ description: anchorDescription }),
  endAnchor: Type.Optional(Type.String({ description: endAnchorDescription })),
});

const anchorEditSchema = Type.Union([replaceRangeSchema, insertAfterSchema, deleteRangeSchema]);

export const editSchema = Type.Object({
  path: Type.String({ description: "Path to the file to edit (relative or absolute)" }),
  edits: Type.Optional(
    Type.Array(replaceEditSchema, {
      description:
        "Fallback and compatibility mode: exact-text replacements. When read output starts lines with a `line:hash|` prefix, prefer `anchorEdits` instead. Each edit is matched against the original file, not incrementally.",
    }),
  ),
  anchorEdits: Type.Optional(
    Type.Array(anchorEditSchema, {
      description:
        'Anchor mode: line operations identified by the `line:hash` anchors that read printed. Provide either `edits` or `anchorEdits`, never both.',
    }),
  ),
});

/**
 * `replace` / `replace-recovery` 档注册给 edit 的 Schema：**只有内置兼容的 `{ path, edits }`**。
 *
 * 这两档的模型（主力 DeepSeek 与 Stage 4 的 B0 对照组）不该为锚点付出任何 token：
 * 参数里连 `anchorEdits` 字段都不出现，描述里也不提。切到 `hashline` 时靠同名重注册换成双模 Schema。
 */
export const editsOnlySchema = Type.Object({
  path: Type.String({ description: "Path to the file to edit (relative or absolute)" }),
  edits: Type.Array(replaceEditSchema, {
    description:
      "Exact-text replacements. Each edit is matched against the original file, not incrementally, so make every oldText unique.",
  }),
});

export const readSchema = Type.Object({
  path: Type.String({ description: "Path to the file to read (relative or absolute)" }),
  offset: Type.Optional(Type.Number({ description: "Line number to start reading from (1-indexed)" })),
  limit: Type.Optional(Type.Number({ description: "Maximum number of lines to read" })),
});

export type EditParams = Static<typeof editSchema>;
export type EditsOnlyParams = Static<typeof editsOnlySchema>;
export type ReadParams = Static<typeof readSchema>;
export type AnchorEditParam = Static<typeof anchorEditSchema>;

/** 单条精确文本替换，与内置 edit 的 `edits[]` 同构。 */
export interface TextEditParam {
  oldText: string;
  newText: string;
}

/** 校验通过的 edit 输入，两种模式互斥，调用方按 `mode` 分支即可。 */
export type ParsedEditInput =
  | { mode: "edits"; path: string; edits: TextEditParam[] }
  | { mode: "anchors"; path: string; ops: ParsedAnchorOp[] };

// ---------------------------------------------------------------------------
// 锚点解析
// ---------------------------------------------------------------------------

/** 非法锚点的说明：先点明缺的是什么，再给出该写成的样子，最后指向 read 的前缀。 */
function describeInvalidAnchor(value: string): string {
  const hint = 'An anchor is written as "line:hash", for example "3:173": copy the whole "line:hash" prefix that read printed.';
  if (BARE_HASH_PATTERN.test(value)) {
    return `is missing the line number; "${value}" is only a hash. ${hint}`;
  }
  if (BARE_LINE_PATTERN.test(value)) {
    return `is missing the line hash; "${value}" is only a line number. ${hint}`;
  }
  return `is not a valid anchor. ${hint}`;
}

function parseAnchor(value: string, field: string, errors: string[]): AnchorPosition | undefined {
  if (!ANCHOR_PATTERN.test(value)) {
    errors.push(`${field} "${value}" ${describeInvalidAnchor(value)}`);
    return undefined;
  }
  const separator = value.indexOf(":");
  return { line: Number(value.slice(0, separator)), hash: value.slice(separator + 1) };
}

/** 把 newText 归一化成行数组：CRLF 先压成 LF，末尾换行按行终止符处理（不产生额外空行）。 */
function toNewLines(newText: string): string[] {
  return splitLines(newText.replace(/\r\n/g, "\n"));
}

/**
 * 解析一条区间操作的两端锚点：`0:000` 不能出现在区间里，`endAnchor` 不能早于 `startAnchor`。
 * 任一端非法即返回 undefined，错误已写进 errors。
 */
function parseRange(
  startAnchor: string,
  endAnchor: string | undefined,
  index: number,
  errors: string[],
): { start: AnchorPosition; end: AnchorPosition } | undefined {
  const start = parseAnchor(startAnchor, `anchorEdits[${index}].startAnchor`, errors);
  if (!start) return undefined;
  if (start.line === 0) {
    errors.push(
      `anchorEdits[${index}].startAnchor is "${FILE_START_ANCHOR}", which is only valid as insert_after.anchor. Use a real line anchor from read here.`,
    );
    return undefined;
  }

  if (endAnchor === undefined) return { start, end: start };

  const end = parseAnchor(endAnchor, `anchorEdits[${index}].endAnchor`, errors);
  if (!end) return undefined;
  if (end.line === 0) {
    errors.push(
      `anchorEdits[${index}].endAnchor is "${FILE_START_ANCHOR}", which is only valid as insert_after.anchor. Use a real line anchor from read here.`,
    );
    return undefined;
  }
  if (end.line < start.line) {
    errors.push(
      `anchorEdits[${index}].endAnchor line ${end.line} is before startAnchor line ${start.line}. The range runs from the smaller line to the larger one, both inclusive.`,
    );
    return undefined;
  }
  return { start, end };
}

/** 解析一条锚点操作；语法错误全部收集到 errors，成功后返回 applier 直接可用的形态。 */
function parseAnchorEdit(edit: AnchorEditParam, index: number, errors: string[]): ParsedAnchorOp | undefined {
  // 非法 op 一般已被 schema 拒绝；这里兜底成可读错误，避免落到 "undefined is not a valid anchor"。
  const op: unknown = (edit as { op?: unknown }).op;
  if (op !== "replace_range" && op !== "insert_after" && op !== "delete_range") {
    errors.push(
      `anchorEdits[${index}].op must be one of "replace_range", "insert_after", "delete_range", but got ${JSON.stringify(op)}.`,
    );
    return undefined;
  }

  if (edit.op === "insert_after") {
    const after = parseAnchor(edit.anchor, `anchorEdits[${index}].anchor`, errors);
    if (!after) return undefined;
    return { kind: "insert_after", index, after, newLines: toNewLines(edit.newText) };
  }

  const range = parseRange(edit.startAnchor, edit.endAnchor, index, errors);
  if (!range) return undefined;
  if (edit.op === "delete_range") return { kind: "delete_range", index, ...range };
  return { kind: "replace_range", index, ...range, newLines: toNewLines(edit.newText) };
}

/**
 * edit 输入的统一入口：强制 `edits` 与 `anchorEdits` 二选一，再按分支解析。
 * 一次性抛出全部问题（而不是遇到第一个就返回），模型可以在同一次修正里补齐。
 */
export function parseEditInput(input: EditParams): ParsedEditInput {
  const hasEdits = input.edits !== undefined;
  const hasAnchorEdits = input.anchorEdits !== undefined;
  if (!hasEdits && !hasAnchorEdits) {
    throw new Error(
      'Edit tool input is invalid. Provide exactly one of "edits" (exact text replacement) or "anchorEdits" (line anchors from read).',
    );
  }
  if (hasEdits && hasAnchorEdits) {
    throw new Error(
      'Edit tool input is invalid. Provide either "edits" or "anchorEdits", not both: the two modes cannot be mixed in one call.',
    );
  }

  if (input.edits !== undefined) {
    if (input.edits.length === 0) {
      throw new Error('Edit tool input is invalid. "edits" must contain at least one replacement.');
    }
    return { mode: "edits", path: input.path, edits: input.edits };
  }

  const anchorEdits = input.anchorEdits ?? [];
  if (anchorEdits.length === 0) {
    throw new Error('Edit tool input is invalid. "anchorEdits" must contain at least one operation.');
  }
  const errors: string[] = [];
  const ops: ParsedAnchorOp[] = [];
  anchorEdits.forEach((edit, index) => {
    const op = parseAnchorEdit(edit, index, errors);
    if (op) ops.push(op);
  });
  if (errors.length > 0) throw new Error(errors.join("\n"));
  return { mode: "anchors", path: input.path, ops };
}
