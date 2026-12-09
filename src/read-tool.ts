/**
 * read 工具的 hashline 包装：正文每行加 `行号:3位hex|` 前缀，其余一律复用内置读取逻辑。
 *
 * 前缀只加在文件内容行上；内置 read 追加的尾部提示（截断提示、"还有 N 行"、单行超限）、
 * 图片说明与 details 全部原样透传，行号从 `offset`（默认 1）起算并与之后 edit 的锚点一一对应。
 *
 * 是否注入前缀由 `execute` 期实时路由决定（模型与工具白名单可能中途变化），
 * 因此 `replace` / `replace-recovery` 两档输出与内置逐字节一致，零输入税。
 */

import {
  type AgentToolResult,
  type AgentToolUpdateCallback,
  createReadToolDefinition,
  type ExtensionToolContext,
  type ReadToolDetails,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Static } from "typebox";
import { lineHash, splitLines } from "./hash.ts";
import { readSchema } from "./protocol.ts";
import { selectReadPrompts } from "./prompts.ts";
import { type GetActiveTools, type Protocol, promptTierOf, resolveProtocolNow } from "./router.ts";

/**
 * 内置 read 追加的尾部提示，其前通常空一行。这些行不是文件内容，不能加前缀。
 * 三种形态：截断（可能带字节上限说明）、用户 limit 提前结束、首行单独超限。
 */
const READ_NOTICE_BODY =
  /^(?:\[Showing lines \d+-\d+ of \d+(?: \([^)]*\))?\. Use offset=\d+ to continue\.\]|\[\d+ more lines in file\. Use offset=\d+ to continue\.\]|\[Line \d+ is .+, exceeds .+\])$/;

/** 从 read 文本里切出正文与尾部提示；notice 保留前导空行，便于原样拼回。 */
function splitReadNotice(text: string): { body: string; notice: string } {
  const marker = text.lastIndexOf("\n\n[");
  if (marker !== -1) {
    const notice = text.slice(marker + 2);
    if (READ_NOTICE_BODY.test(notice)) return { body: text.slice(0, marker), notice: text.slice(marker) };
  }
  // 首行超过字节上限时内置 read 只输出一条 `[Line N is ...]`，没有内容行。
  if (READ_NOTICE_BODY.test(text)) return { body: "", notice: text };
  return { body: text, notice: "" };
}

/**
 * 给正文逐行加 `行号:hex|` 前缀。行号从 startLine（即 offset，默认 1）起算，
 * 与 read 实际选中的行一一对应，因此 edit 可以直接拿这些锚点定位。
 */
function annotateReadText(text: string, startLine: number): string {
  const { body, notice } = splitReadNotice(text);
  if (body === "") return text;
  const lines = splitLines(body);
  // 内置 read 不剥 BOM，而 edit 的锚点校验基于 decodeFile 剥掉 BOM 后的正文；
  // 这里同步剥掉首行的 BOM，否则 BOM 文件的第 1 行锚点永远失配。
  if (startLine === 1 && lines.length > 0 && lines[0].startsWith("\uFEFF")) {
    lines[0] = lines[0].slice(1);
  }
  const annotated = lines.map((line, index) => `${startLine + index}:${lineHash(line)}|${line}`).join("\n");
  // body 本身以换行结尾时保留它，否则正文与尾部提示会被粘成一行。
  const trailing = body.endsWith("\n") && lines.length > 0 ? "\n" : "";
  return `${annotated}${trailing}${notice}`;
}

/** 图片读取没有内容行（成功时是说明+图片块，失败时只有一条说明），整体透传。 */
function isImageRead(result: AgentToolResult<ReadToolDetails | undefined>): boolean {
  return result.content.some(
    (block) =>
      block.type === "image" || (block.type === "text" && block.text.startsWith("Read image file [")),
  );
}

/** 注册期的可选依赖：白名单钩子用于执行期实时路由。 */
export interface ReadToolOptions {
  getActiveTools?: GetActiveTools;
  /** 注册期解析出的档位，只影响提示词；执行期行为每次调用重新解析。 */
  protocol?: Protocol;
}

export function createHashlineReadDefinition(
  cwd: string = process.cwd(),
  options: ReadToolOptions = {},
): ToolDefinition<typeof readSchema, ReadToolDetails | undefined> {
  // 提示词与描述在注册时快照：hashline 档说明前缀是锚点，其余档一个字都不提前缀。
  const hashlineTier = promptTierOf(options.protocol ?? "replace") === "hashline";
  const prompts = selectReadPrompts(hashlineTier);
  return {
    name: "read",
    label: "read",
    description: hashlineTier
      ? "Read the contents of a file. Supports text files and images (jpg, png, gif, webp, bmp). Images are sent as attachments. For text files, output is truncated to 2000 lines or 50KB (whichever is hit first). Use offset/limit for large files. Every content line is prefixed with `line:hash|`, which is the anchor that edit's anchorEdits expects."
      : "Read the contents of a file. Supports text files and images (jpg, png, gif, webp, bmp). Images are sent as attachments. For text files, output is truncated to 2000 lines or 50KB (whichever is hit first). Use offset/limit for large files.",
    promptSnippet: prompts.promptSnippet,
    promptGuidelines: [...prompts.promptGuidelines],
    parameters: readSchema,
    // 不声明 outputSchema：内置的 structuredContent 是未加前缀的纯文本，与 content 不一致；
    // 省略后 codemode 与模型看到同一份带前缀文本。
    async execute(
      toolCallId: string,
      input: Static<typeof readSchema>,
      signal: AbortSignal | undefined,
      onUpdate: AgentToolUpdateCallback<ReadToolDetails | undefined> | undefined,
      ctx: ExtensionToolContext,
    ): Promise<AgentToolResult<ReadToolDetails | undefined>> {
      // 用调用期 cwd 构造内置定义，保证相对路径解析与内置 read 完全一致。
      const inner = createReadToolDefinition(ctx?.cwd ?? cwd);
      const result = await inner.execute(toolCallId, input, signal, onUpdate, ctx);
      // 只有 hashline 档注入前缀；replace / replace-recovery 档零输入税，原样透传内置输出。
      // 每次调用都重新路由：会话中途切模型或改白名单后，这一档可能已经不是 hashline。
      if (resolveProtocolNow(ctx?.model?.id, options.getActiveTools).protocol !== "hashline") return result;
      if (isImageRead(result)) return result;

      const startLine = input.offset ?? 1;
      const content = result.content.map((block) =>
        block.type === "text" ? { ...block, text: annotateReadText(block.text, startLine) } : block,
      );
      // details 原样透传（truncation / imageUnsupportedByModel），不增删字段。
      return { ...result, content };
    },
  };
}
