/**
 * hashline 的行哈希与文本归一化工具。
 *
 * 全部为纯函数：这里不碰文件系统，读盘与写盘由 index.ts 负责。
 * 行哈希只依赖单行文本，因此同一行在任何位置都得到同一个 3 位 hex，可被 edit 的锚点引用。
 */

/** 文件文本级元信息：还原时需要的 BOM、行尾与末尾换行。 */
export interface FileTextMeta {
  /** 原文是否以 UTF-8 BOM (U+FEFF) 开头 */
  hasBom: boolean;
  /** 原文使用的行尾；无法判定时按 "\n" 处理 */
  eol: "\r\n" | "\n";
  /** 原文是否以换行结尾 */
  hasTrailingNewline: boolean;
}

/** decodeFile 的结果：统一为 "\n" 行尾的正文加还原所需的元信息。 */
export interface DecodedFile extends FileTextMeta {
  /** 剥离 BOM 并把行尾统一为 "\n" 之后的正文 */
  text: string;
}

const HASH_MASK = 0xfff;
const HASH_RADIX = 16;
const HASH_DIGITS = 3;

// FNV-1a 32 位常数。
const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/**
 * 单行哈希：先剥掉末尾的 \r（CRLF 文件里的行尾残留），再对 UTF-8 字节做 FNV-1a 32 位，
 * 取低 12 位输出 3 位小写 hex。12 位足够区分同文件内的行，同时在 prompt 里保持短。
 */
export function lineHash(line: string): string {
  const stripped = line.endsWith("\r") ? line.slice(0, -1) : line;
  const bytes = Buffer.from(stripped, "utf-8");
  let hash = FNV_OFFSET_BASIS;
  for (const byte of bytes) {
    hash = Math.imul(hash ^ byte, FNV_PRIME) >>> 0;
  }
  return (hash & HASH_MASK).toString(HASH_RADIX).padStart(HASH_DIGITS, "0");
}

/**
 * 只看行内容的哈希（忽略首尾空白）。
 * Stage 0 的 edit 只用 lineHash 做严格校验，此函数留给后续阶段的宽松匹配。
 */
export function trimmedLineHash(line: string): string {
  return lineHash(line.trim());
}

/**
 * 解码文件内容：检测并剥离 BOM，判定行尾与末尾换行，正文统一为 "\n"。
 * 输入可以是 Buffer 或已解码的字符串（两者按同样的规则处理）。
 * 孤立的 \r（既不是 CRLF 也不是 \n）也视为换行统一成 "\n"，因此这类文件回写后行尾会变成 LF。
 */
export function decodeFile(input: Buffer | string): DecodedFile {
  const raw = typeof input === "string" ? input : input.toString("utf-8");
  const hasBom = raw.startsWith("\uFEFF");
  const withoutBom = hasBom ? raw.slice(1) : raw;

  // 只看首个 \n：它前面是 \r 即为 CRLF，没有换行时默认 "\n"。
  const firstNewline = withoutBom.indexOf("\n");
  const eol: "\r\n" | "\n" = firstNewline > 0 && withoutBom[firstNewline - 1] === "\r" ? "\r\n" : "\n";
  const hasTrailingNewline = /[\r\n]$/.test(withoutBom);
  const text = withoutBom.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

  return { text, hasBom, eol, hasTrailingNewline };
}

/**
 * 按 "\n" 切分为行数组，末尾换行不产生额外空行：
 * "" -> []，"a" -> ["a"]，"a\n" -> ["a"]，"a\n\n" -> ["a", ""]。
 */
export function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  return lines;
}

/**
 * splitLines 的逆操作：非空行数组总会补上末尾换行，因此
 * splitLines(joinLines(lines)) === lines 对任意行数组成立。
 * 需要保留"末行不带换行"的文本时用 encodeFile 配 meta.hasTrailingNewline。
 */
export function joinLines(lines: string[]): string {
  if (lines.length === 0) return "";
  return `${lines.join("\n")}\n`;
}

/**
 * 把行数组还原成待写盘的文本：按 meta 补回 BOM、行尾与末尾换行。
 * 空行数组永远写出空文件（或仅 BOM）。
 */
export function encodeFile(lines: string[], meta: FileTextMeta): string {
  const body = lines.length === 0 ? "" : `${lines.join("\n")}${meta.hasTrailingNewline ? "\n" : ""}`;
  const withEol = meta.eol === "\r\n" ? body.replaceAll("\n", "\r\n") : body;
  return `${meta.hasBom ? "\uFEFF" : ""}${withEol}`;
}
