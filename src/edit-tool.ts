/**
 * edit 工具的包装：按实时路由出的三档协议分派（`router.ts` 决定档位）。
 *
 * - `replace`：100% 透传内置 edit（锚点参数明确拒绝，行为等同没装本扩展）。
 * - `replace-recovery` / `hashline` 的 `edits`：先看精确匹配是否成立，成立就交给内置实现（正常路径零偏差）；
 *   只有精确匹配会失败时才走确定性恢复链 L3a -> L3b -> L3c，全败进 L4 给快照、拒绝写盘。
 * - `anchorEdits`：自己解析路径、自己持锁读盘 -> L0/L1 定位 -> applier 全量预检并算出新文本 -> 写盘。
 *   校验失败不写盘，因此任何报错都不会留下半成品文件。
 *
 * 锁的 key 与内置 edit 一致（`resolve(cwd, path)` 后由 withFileMutationQueue 自己做 realpath 归并）。
 * 内置实现自己也持同一把锁，所以"先委托内置"与"自己持锁"必须互斥执行，绝不能在锁内再调内置实现。
 */

import { readFile, realpath, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  type AgentToolResult,
  type AgentToolUpdateCallback,
  createEditToolDefinition,
  type EditToolDetails,
  type ExtensionToolContext,
  type ToolDefinition,
  withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import type { Static } from "typebox";
import { applyAnchorEdits } from "./applier.ts";
import { breakerHint, breakerKey, noteMismatch, noteSuccess, resolveSessionId } from "./circuit-breaker.ts";
import { decodeFile, splitLines } from "./hash.ts";
import { editSchema, editsOnlySchema, type ParsedEditInput, parseEditInput } from "./protocol.ts";
import { selectEditPrompts } from "./prompts.ts";
import {
  describeRouterReason,
  type GetActiveTools,
  type Protocol,
  promptTierOf,
  resolveProtocolNow,
} from "./router.ts";
import { AnchorResolutionError, L1_WINDOW_LINES, resolveAnchors } from "./recovery-hash.ts";
import { hasExactTextPlan, recoverTextEdits } from "./recovery-replace.ts";

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error("Operation aborted");
}

/** 读盘并把 Node 的 errno 压成一句可读错误。 */
async function readOriginalText(absolutePath: string, path: string): Promise<string> {
  try {
    return (await readFile(absolutePath)).toString("utf-8");
  } catch (error: unknown) {
    const code = error instanceof Error && "code" in error ? String(error.code) : String(error);
    throw new Error(`Could not edit file: ${path}. Error code: ${code}.`);
  }
}

/** 熔断计数的 key 用真实路径：同一文件的软链或多写路径归并成同一条计数。 */
async function realPathOf(absolutePath: string): Promise<string> {
  try {
    return await realpath(absolutePath);
  } catch {
    // 文件不存在或没有权限时退回解析后的绝对路径，计数依然稳定。
    return absolutePath;
  }
}

/**
 * 锚点模式：L0 精确命中 -> L1 窗口唯一命中 -> L4 快照报错。
 *
 * L1 在报错之前自动触发，因此第一次失配的错误里已经带上了当前文件的最新锚点，
 * 模型照抄即可重试；连续第二次失配才由 circuit-breaker 追加"换路"引导。
 */
async function applyAnchors(
  input: Extract<ParsedEditInput, { mode: "anchors" }>,
  baseCwd: string,
  signal: AbortSignal | undefined,
  sessionId: string,
): Promise<AgentToolResult<EditToolDetails>> {
  const absolutePath = resolve(baseCwd, input.path);

  return withFileMutationQueue(absolutePath, async () => {
    throwIfAborted(signal);
    const originalText = await readOriginalText(absolutePath, input.path);
    throwIfAborted(signal);

    const key = breakerKey(sessionId, await realPathOf(absolutePath));
    const lines = splitLines(decodeFile(originalText).text);

    let resolved;
    try {
      resolved = resolveAnchors(input.ops, lines, L1_WINDOW_LINES);
    } catch (error) {
      if (error instanceof AnchorResolutionError) {
        const count = noteMismatch(key);
        throw new Error(`${error.message}${breakerHint(count)}`);
      }
      throw error;
    }

    const applied = applyAnchorEdits({ path: input.path, originalText, ops: resolved.ops });
    throwIfAborted(signal);

    await writeFile(absolutePath, applied.newText, "utf-8");
    // 该文件这次编辑成功了：连续失配计数清零。
    noteSuccess(key);
    throwIfAborted(signal);

    const notes = resolved.notes.length > 0 ? `\n${resolved.notes.join("\n")}` : "";
    return {
      content: [
        { type: "text", text: `Successfully replaced ${input.ops.length} block(s) in ${input.path} using anchors.${notes}` },
      ],
      details: applied.details,
    };
  });
}

/**
 * `edits` 在恢复档下的流程：能精确命中就交给内置实现，命中不了才用 L3 恢复。
 *
 * 先在锁外读一次盘判断"精确匹配是否成立"，成立时整次调用委托内置（内置自己持锁），
 * 因此并发写入的窗口与内置 edit 完全相同；不成立时进锁内重新读盘再恢复，
 * 保证判定与写盘用的是同一份内容。
 */
async function applyTextEdits(
  input: Extract<ParsedEditInput, { mode: "edits" }>,
  baseCwd: string,
  signal: AbortSignal | undefined,
  sessionId: string,
  toolCallId: string,
  onUpdate: AgentToolUpdateCallback<EditToolDetails | undefined> | undefined,
  ctx: ExtensionToolContext,
): Promise<AgentToolResult<EditToolDetails | undefined>> {
  const absolutePath = resolve(baseCwd, input.path);
  const key = breakerKey(sessionId, await realPathOf(absolutePath));

  let probe: string | undefined;
  try {
    probe = (await readFile(absolutePath)).toString("utf-8");
  } catch {
    // 读不到（不存在 / 无权限）时交给内置实现报它自己的错。
    probe = undefined;
  }

  if (probe === undefined || hasExactTextPlan(probe, input.edits)) {
    const inner = createEditToolDefinition(baseCwd);
    const result = await inner.execute(toolCallId, { path: input.path, edits: input.edits }, signal, onUpdate, ctx);
    noteSuccess(key);
    return result;
  }

  return withFileMutationQueue(absolutePath, async () => {
    throwIfAborted(signal);
    const originalText = await readOriginalText(absolutePath, input.path);
    throwIfAborted(signal);

    // L3 全败时 recoverTextEdits 抛 TextEditRecoveryError（带 ±3 行快照），原样上抛：
    // 这条路径不计入锚点熔断计数，因为引导文案说的是"N 次锚点失配"；成功仍统一 noteSuccess 清零。
    const recovered = recoverTextEdits({ path: input.path, originalText, edits: input.edits });

    throwIfAborted(signal);
    await writeFile(absolutePath, recovered.newText, "utf-8");
    noteSuccess(key);
    throwIfAborted(signal);

    const notes = recovered.recoveries.map((recovery) => recovery.note).join("\n");
    return {
      content: [
        {
          type: "text",
          text: `Successfully replaced ${input.edits.length} block(s) in ${input.path}.${notes === "" ? "" : `\n${notes}`}`,
        },
      ],
      details: recovered.details,
    };
  });
}

/** 注册期的可选依赖：白名单钩子用于执行期实时路由。 */
export interface EditToolOptions {
  getActiveTools?: GetActiveTools;
  /** 注册期解析出的档位，只影响描述与提示词；执行期行为每次调用重新解析。 */
  protocol?: Protocol;
}

export function createHashlineEditDefinition(
  cwd: string = process.cwd(),
  options: EditToolOptions = {},
): ToolDefinition<typeof editSchema | typeof editsOnlySchema, EditToolDetails | undefined> {
  // 提示词、描述与参数 Schema 都在注册时按档位选定，并且只有 `hashline` 档才暴露锚点：
  // - `replace`：与内置完全同构的 `{ path, edits }`；
  // - `replace-recovery`：同样是 `{ path, edits }`，描述只多说明 L3/L4 恢复，不提锚点；
  // - `hashline`：双模 `{ path, edits?, anchorEdits? }`。
  // 这样主力 DeepSeek 与 B0 对照组在系统提示词与工具 Schema 层面都零锚点税。
  // 没有传入档位时（例如单测直接构造）按当前环境与"模型未知"解析一次。
  const protocolAtRegistration = options.protocol ?? resolveProtocolNow(undefined, options.getActiveTools).protocol;
  const hashTier = promptTierOf(protocolAtRegistration) === "hashline";
  const prompts = selectEditPrompts(hashTier);
  const description = hashTier
    ? "Edit a single file. `edits` does exact text replacement, where every edits[].oldText must match a unique, non-overlapping region of the original file. `anchorEdits` applies line operations to the `line:hash` anchors that read printed; every anchor is verified exactly, then retried once in a ±12 line window, and any mismatch fails the call without writing. Provide exactly one of `edits` or `anchorEdits`."
    : protocolAtRegistration === "replace-recovery"
      ? "Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. When no exact match exists, a deterministic recovery chain first strips any leftover decoration from copied output, then normalizes trailing whitespace, then tries a high-threshold line similarity match; every step must be unique or the call fails without writing and returns line-numbered context."
      : "Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits. Do not include large unchanged regions just to connect distant changes.";
  return {
    name: "edit",
    label: "edit",
    description,
    promptSnippet: prompts.promptSnippet,
    promptGuidelines: [...prompts.promptGuidelines],
    parameters: hashTier ? editSchema : editsOnlySchema,
    // 省略 renderCall / renderResult：注册同名工具时沿用内置 edit 的渲染。
    async execute(
      toolCallId: string,
      input: Static<typeof editSchema>,
      signal: AbortSignal | undefined,
      onUpdate: AgentToolUpdateCallback<EditToolDetails | undefined> | undefined,
      ctx: ExtensionToolContext,
    ): Promise<AgentToolResult<EditToolDetails | undefined>> {
      const parsed = parseEditInput(input);
      // 相对路径的基准与内置 edit 一致：调用期 cwd 优先，其次是注册时的 cwd。
      const baseCwd = ctx?.cwd ?? cwd;
      // 调用期重新路由：模型可能中途切换，白名单也可能变（单测就是这样切档的）。
      // 注意 Schema 是**注册期**按档位选定的（hashline 才是双模超集，其余两档只有 `{ path, edits }`），
      // 所以这里的实时解析只决定"这一档接受哪些参数"：往窄档切时 `anchorEdits` 在这里被拒，
      // 而向宽档切的那一刻模型手里还是窄 Schema——`model_select` 的档位防抖重注册就是这个窗口的补丁。
      const decision = resolveProtocolNow(ctx?.model?.id, options.getActiveTools);

      if (decision.protocol === "replace") {
        if (parsed.mode === "anchors") {
          throw new Error(
            `Edit tool input is invalid. \`anchorEdits\` is not available: the effective protocol is \`replace\` (${describeRouterReason(decision.reason)}), which keeps the built-in exact-text behavior. Use \`edits\` with \`oldText\`/\`newText\`, or set PI_EDIT_PROTOCOL=replace-recovery or hashline.`,
          );
        }
        // 100% 透传内置实现：锁、diff、写盘、报错文案都由它负责，这里不要再加锁。
        const inner = createEditToolDefinition(baseCwd);
        return inner.execute(toolCallId, { path: parsed.path, edits: parsed.edits }, signal, onUpdate, ctx);
      }

      const sessionId = resolveSessionId(ctx);
      if (parsed.mode === "anchors") return applyAnchors(parsed, baseCwd, signal, sessionId);
      return applyTextEdits(parsed, baseCwd, signal, sessionId, toolCallId, onUpdate, ctx);
    },
  };
}
