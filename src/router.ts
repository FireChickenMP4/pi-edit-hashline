/**
 * 按模型与工具白名单分流的三档协议路由。
 *
 * 这里只做纯函数判断，不碰文件、不读盘、不打日志，因此可以完整单测。
 * 三个输入全部由调用方现取：`PI_EDIT_PROTOCOL` 原值、当前模型 id、`pi.getActiveTools()`。
 *
 * 优先级（高到低）：
 * 1. 环境变量显式指定三档之一 -> 直接用，模型与只读检测都不参与；
 * 2. 只读白名单（白名单里没有 `edit`）-> `replace`，因为这一档根本用不上锚点；
 * 3. 模型 id 前缀 -> DeepSeek 走 `replace-recovery`（它做不好逐字节复述，但读锚点又会污染输出），
 *    其余已核过锚点能力的模型走 `hashline`；
 * 4. 其它情况 -> `replace`，宁可不注入也不赌一个没验证过的模型。
 *
 * 非法环境变量不抛错（那会打断会话），退回 `replace` 并让调用方打一次警告。
 */

import type { EditProtocolMode } from "./protocol.ts";

/** 三档协议名，与 `protocol.ts` 的 `EditProtocolMode` 同义，这里给路由层一个更短的名字。 */
export type Protocol = EditProtocolMode;

/**
 * 提示词只有两套（hashline / replace），所以 `replace-recovery` 与 `replace` 共用 replace 那套：
 * 两档的 read 都不注入锚点，提示词若引导 anchorEdits 只会让模型凭空编锚点。
 */
export type PromptTier = "hashline" | "replace";

/** 三档合法取值，顺序即文档顺序。 */
export const PROTOCOLS: readonly Protocol[] = ["replace", "replace-recovery", "hashline"];

/** 自动路由的输入，三项都允许未知（undefined）。 */
export interface RouterInput {
  /** `PI_EDIT_PROTOCOL` 原值：undefined / "" / "auto" 表示自动路由。 */
  envValue: string | undefined;
  /** 当前模型 id，例如 `ollama-cloud/kimi-k3.1-pro`，也接受裸名。 */
  modelId: string | undefined;
  /** `pi.getActiveTools()`；undefined 表示"未知"，跳过只读判断。 */
  activeTools: readonly string[] | undefined;
}

/** 判定依据。`model` 表示命中了下面的模型前缀表。 */
export type RouterReason = "env" | "invalid-env" | "read-only" | "model" | "unknown-model";

export interface RouteDecision {
  protocol: Protocol;
  reason: RouterReason;
}

/**
 * 模型裸名前缀 -> 协议。用 `startsWith` 而不是全等：裸名后面可能带 `:1017` 之类的
 * 版本/思考档后缀，也可能带 `-sonnet-4-5` 这类版本号。
 */
const MODEL_ROUTES: ReadonlyArray<readonly [prefix: string, protocol: Protocol]> = [
  // DeepSeek 输出逐字节复述不稳定，但它的 read 一旦带锚点前缀就会把前缀抄进 newText，
  // 因此只开 L3 文本恢复，不给锚点。
  // DeepSeek 实测（72 run Pilot）：B0 的 Pass@1 41.7% vs A 45.8%（-4.2pp），
  // 容错层 L1/L3 一次都没触发，edit 失败率 0% vs 2.9%（仅 1 次差异）。
  // 没有净收益，所以默认不启用任何恢复层，回到内置行为。
  ["deepseek", "replace"],
  ["kimi", "hashline"],
  ["claude", "hashline"],
  ["gemini", "hashline"],
  ["glm", "hashline"],
  ["minimax", "hashline"],
];

/** 归一化成裸模型名：小写 + 最后一个 `/` 之后的部分（本身就是裸名时原样返回）。 */
export function bareModelId(modelId: string): string {
  const lowered = modelId.trim().toLowerCase();
  const separator = lowered.lastIndexOf("/");
  return separator === -1 ? lowered : lowered.slice(separator + 1);
}

/**
 * 判定当前该用哪一档。纯函数：同样的输入永远得到同样的结论，便于按优先级逐条写单测。
 */
export function resolveProtocol(input: RouterInput): RouteDecision {
  const env = (input.envValue ?? "").trim().toLowerCase();
  if (env !== "" && env !== "auto") {
    const forced = PROTOCOLS.find((protocol) => protocol === env);
    if (forced) return { protocol: forced, reason: "env" };
    // 非法值只影响档位，不影响会话：退回 replace 并让调用方警告一次。
    return { protocol: "replace", reason: "invalid-env" };
  }

  // 只读白名单：没有 edit 工具就没有锚点的用武之地，省掉整个前缀开销。
  if (input.activeTools !== undefined && !input.activeTools.includes("edit")) {
    return { protocol: "replace", reason: "read-only" };
  }

  const modelId = input.modelId?.trim();
  if (modelId === undefined || modelId === "") return { protocol: "replace", reason: "unknown-model" };
  const bare = bareModelId(modelId);
  for (const [prefix, protocol] of MODEL_ROUTES) {
    if (bare.startsWith(prefix)) return { protocol, reason: "model" };
  }
  return { protocol: "replace", reason: "unknown-model" };
}

/** 协议档 -> 提示词档。只有 hashline 会改写 read 输出，所以也只有它需要锚点提示词。 */
export function promptTierOf(protocol: Protocol): PromptTier {
  return protocol === "hashline" ? "hashline" : "replace";
}

/** 路由依据的英文说明，直接拼进工具报错给模型看。 */
export function describeRouterReason(reason: RouterReason): string {
  switch (reason) {
    case "env":
      return "PI_EDIT_PROTOCOL=replace";
    case "invalid-env":
      return "PI_EDIT_PROTOCOL is not a recognized value";
    case "read-only":
      return "the active tool set has no `edit`";
    case "model":
      return "the model routing table";
    case "unknown-model":
      return "no model route matches the current model";
  }
}

/** 取工具白名单的钩子；由调用方闭包捕获扩展 API 对象上的同名方法。 */
export type GetActiveTools = () => readonly string[] | undefined;

/**
 * 读一次白名单。`pi` 在 reload / 换会话后可能失效（内部断言会抛），
 * 这种情况按"未知"处理：跳过只读判断，而不是让工具调用整体失败。
 */
export function readActiveTools(getActiveTools: GetActiveTools | undefined): readonly string[] | undefined {
  if (!getActiveTools) return undefined;
  try {
    const names = getActiveTools();
    return Array.isArray(names) ? names : undefined;
  } catch {
    return undefined;
  }
}

/** 工具 `execute` 内使用的实时解析：环境变量 + 调用期模型 + 实时白名单，不缓存启动时的结论。 */
export function resolveProtocolNow(modelId: string | undefined, getActiveTools: GetActiveTools | undefined): RouteDecision {
  return resolveProtocol({
    envValue: process.env.PI_EDIT_PROTOCOL,
    modelId,
    activeTools: readActiveTools(getActiveTools),
  });
}

export interface TrackerSnapshot {
  protocol: Protocol;
  modelId: string | undefined;
  promptTier: PromptTier;
}

export interface ProtocolTracker {
  /** 记录一次路由结论，返回提示词档位是否真的变了。 */
  sync(next: { protocol: Protocol; modelId: string | undefined }): { changed: boolean; promptTier: PromptTier };
  /** 最近一次同步的结论，只读快照，供调试与单测断言。 */
  snapshot(): TrackerSnapshot | undefined;
}

/**
 * 幂等防抖：同名重注册会重建 system prompt 的 toolSnippet/guideline，
 * 所以只在**提示词档位**变化时才允许调用方重注册。
 *
 * 判据是档位而不是协议名：`replace` 与 `replace-recovery` 共用同一套提示词，
 * 两者互切时重注册只会白白触发一次 prompt 重建。
 */
export function createProtocolTracker(): ProtocolTracker {
  let last: TrackerSnapshot | undefined;
  return {
    sync(next) {
      const promptTier = promptTierOf(next.protocol);
      const changed = last?.promptTier !== promptTier;
      last = { protocol: next.protocol, modelId: next.modelId, promptTier };
      return { changed, promptTier };
    },
    snapshot() {
      return last;
    },
  };
}
