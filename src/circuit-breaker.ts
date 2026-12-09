/**
 * 软熔断：按 `(sessionId, realpath)` 统计"连续失配次数"，只影响报错措辞，不拦工具调用。
 *
 * 刻意**不做代码层硬阻断**：`edits` 是 codemode、切模型和其他兼容路径的公共入口，
 * 一旦在代码里拒收 `edits`，会话就会卡死在一个改不动的文件上；而且 L1 窗口恢复已经在报错之前自动试过，
 * 真正需要提醒模型换路的时候是"连续第二次失配"。
 *
 * 计数是进程内存态：不落盘、不跨进程。只统计**锚点**失配：引导文案说的是"N 次锚点失配"，
 * 把 `edits` 的恢复失败混进来会让计数与措辞对不上。该文件任一编辑成功（锚点或文本）即清零，
 * 因此"连续"的定义与用户感知一致。
 */

import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";

/** 连续失配达到这个次数就追加熔断引导。 */
export const BREAKER_HINT_THRESHOLD = 2;

/** `(sessionId, realpath)` 的复合 key：不同会话、不同真实文件互不影响。 */
export function breakerKey(sessionId: string, realPath: string): string {
  // \u0000 不会出现在路径或会话 id 里，用它做分隔符避免拼接歧义。
  return `${sessionId}\u0000${realPath}`;
}

const mismatchCounts = new Map<string, number>();

/** 进程级兜底会话 id：ctx 里取不到会话标识时使用。 */
let fallbackSessionId: string | undefined;

/**
 * 取当前会话标识。
 *
 * `ExtensionToolContext` 本身没有 `sessionId` 字段，但它的 `sessionManager` 是
 * `ReadonlySessionManager`（node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.d.ts:178
 * 的 Pick 列表里有 `getSessionId`，实现在同一文件 :262），因此优先取 `ctx.sessionManager.getSessionId()`。
 * 取不到（例如直接调用 execute 的单测、或 ctx 不含 sessionManager）时，退回本扩展实例内的自增 id；
 * 该 id 在进程生命周期内固定，等价于"进程级 key + realpath"，不同进程之间天然隔离。
 */
export function resolveSessionId(ctx: ExtensionToolContext | undefined): string {
  try {
    const id = ctx?.sessionManager?.getSessionId();
    if (typeof id === "string" && id !== "") return id;
  } catch {
    // sessionManager 是只读快照，某些调用路径（如非会话内直接执行）没有它；退回实例内 id。
  }
  fallbackSessionId ??= `extension-instance-${process.pid}`;
  return fallbackSessionId;
}

/** 当前连续失配次数。 */
export function mismatchCount(key: string): number {
  return mismatchCounts.get(key) ?? 0;
}

/** 记一次失配，返回累计后的次数。 */
export function noteMismatch(key: string): number {
  const next = mismatchCount(key) + 1;
  mismatchCounts.set(key, next);
  return next;
}

/** 任一编辑成功即清零该文件的连续失配计数。 */
export function noteSuccess(key: string): void {
  mismatchCounts.delete(key);
}

/**
 * 连续失配 >= 2 次时追加的引导文本；不足阈值返回空串。
 *
 * 这里才允许提 `edits`：第一次失配应该先照抄快照里的锚点重试，连续失败才说明锚点路线对这个文件不合适。
 */
export function breakerHint(count: number): string {
  if (count < BREAKER_HINT_THRESHOLD) return "";
  return `\nanchor recovery: this file has missed its anchors ${count} times in a row. If copying the anchors above keeps failing, switch to \`edits\` (\`oldText\`/\`newText\`), or re-read just the target range with \`read\` and copy the fresh anchors from there.`;
}

/** 清空全部内存计数，只给单测用（真实会话里计数随进程结束消失）。 */
export function resetBreakerState(): void {
  mismatchCounts.clear();
}
