/**
 * 注入 system prompt 的提示词：edit 两套（hashline / replace）+ read 两套。
 *
 * 两套 edit 提示词的 `promptSnippet + promptGuidelines` 总 UTF-8 字节数硬上限 1536（有单测断言）：
 * 这段文本每轮都在 system prompt 里，越短越不影响缓存与注意力。因此只保留会用错的地方：
 * 该不该用锚点、锚点怎么写、newText 不能带前缀、区间语义。
 *
 * 提示词是给模型看的，统一用英文；注释用中文说明取舍。
 */

/** 一组提示词贡献：与 ToolDefinition 的同名字段一一对应。 */
export interface PromptContribution {
  promptSnippet: string;
  promptGuidelines: string[];
}

/**
 * 锚点模式（`read` 已注入 `行号:hash|` 前缀）。
 * 四点必须覆盖：强引导用 anchorEdits、禁止裸哈希/裸行号、禁止把前缀抄进 newText、闭区间与文件头插法。
 */
export const hashlineEditPrompts: PromptContribution = {
  promptSnippet:
    "Edit files with line anchors (`anchorEdits`) or exact text (`edits`); when read printed `line:hash|` prefixes, use anchors",
  promptGuidelines: [
    "When read output starts each line with `line:hash|`, use `anchorEdits` by default. Reach for `edits` only when `anchorEdits` keeps failing; do not fall back to `edits` out of habit.",
    'Anchor values are the full `line:hash` pair read printed, such as "3:173". A bare hash ("173") or a bare line number ("3") is rejected.',
    "`newText` holds plain code only. Never copy the `line:hash|` prefix from read output into it.",
    "`startAnchor` and `endAnchor` are an inclusive line range; omit `endAnchor` to touch one line. Insert before the first line with `insert_after` and `anchor: \"0:000\"`.",
    "Provide exactly one of `edits` or `anchorEdits` per call.",
  ],
};

/**
 * 精确文本模式（`PI_EDIT_PROTOCOL` 为 `replace` 或 `replace-recovery` 时）。
 * 与内置 edit 的提示词同等强度，不引导模型使用锚点：这两档的 read 不输出锚点。
 */
export const replaceEditPrompts: PromptContribution = {
  promptSnippet: "Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
  promptGuidelines: [
    "Use edit for targeted changes. Batch changes to one file in a single call.",
    "Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.",
  ],
};

/** read 工具的 hashline 档提示词：说明前缀的用途。 */
export const readPrompts: PromptContribution = {
  promptSnippet: "Read file contents; every content line is prefixed with `line:3-hex-hash|`",
  promptGuidelines: [
    "Use read to examine files instead of cat or sed.",
    "Every content line starts with `line:hash|`. That prefix is the anchor `edit`'s `anchorEdits` expects; never copy it into `newText` or into `edits[].oldText`.",
  ],
};

/**
 * read 工具的 replace 档提示词：输出与内置完全一致，不能提任何前缀，
 * 否则模型会自动去编造它没看到的 `line:hash|`。
 */
export const replaceReadPrompts: PromptContribution = {
  promptSnippet: "Read file contents; use offset/limit to page through large files",
  promptGuidelines: ["Use read to examine files instead of cat or sed."],
};

/** 按协议开关选择 edit 的提示词集合。 */
export function selectEditPrompts(hashline: boolean): PromptContribution {
  return hashline ? hashlineEditPrompts : replaceEditPrompts;
}

/** 按协议开关选择 read 的提示词集合。 */
export function selectReadPrompts(hashline: boolean): PromptContribution {
  return hashline ? readPrompts : replaceReadPrompts;
}
