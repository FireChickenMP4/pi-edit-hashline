/**
 * pi-edit-hashline：用行锚点（`行号:3位hash`）替代纯文本替换的 read/edit 协议。
 *
 * 注册两个同名工具覆盖内置 read/edit，档位由 `router.ts` 按 `PI_EDIT_PROTOCOL` / 当前模型 /
 * 工具白名单实时决定：
 * - `replace`：两个工具都 100% 透传内置实现；
 * - `replace-recovery`：read 透传内置，edit 的 `edits` 开启 L3 确定性恢复与 L4 快照；
 * - `hashline`：read 给内容行加 `行号:hash|` 前缀，edit 的 `anchorEdits` 走 L0/L1/L4，
 *   `edits` 同样开启 L3/L4，两种模式共用按文件计的连续失配软熔断。
 *
 * 恢复链刻意没有 L2：锚点失配要么在 ±12 行窗口内唯一命中，要么就拒绝猜测并把当前内容贴回去。
 *
 * 档位变化只重注册提示词（`promptSnippet` / `promptGuidelines` 是注册时快照），行为本身
 * 每次调用都会重新路由，所以切模型不会出现"提示词一档、执行另一档"的错位。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHashlineEditDefinition } from "./edit-tool.ts";
import { createHashlineReadDefinition } from "./read-tool.ts";
import { createProtocolTracker, type Protocol, readActiveTools, resolveProtocol } from "./router.ts";

/** 非法 `PI_EDIT_PROTOCOL` 的中文警告只打一次：切模型、重注册都不许往 stderr 刷屏。 */
let warnedInvalidEnv = false;

/** 本扩展覆盖的两个内置工具名，顺序即注册顺序。 */
const TOOL_NAMES = ["read", "edit"] as const;

export default function piEditHashline(pi: ExtensionAPI): void {
  const tracker = createProtocolTracker();
  // 白名单要现取：`getActiveTools()` 转发到 runtime，reload 后本对象可能失效，由 readActiveTools 兜住。
  const getActiveTools = (): string[] => pi.getActiveTools();

  /**
   * 注册两个工具（同名覆盖）。`onlyActive` 有值时只重注册白名单里的工具名：
   * 重注册不会把工具塞进白名单，但给一个用不上的名字注册定义毫无意义。
   * 绝不调用 setActiveTools：白名单是用户/设置的决定，本扩展只读。
   */
  const register = (protocol: Protocol, onlyActive: readonly string[] | undefined): void => {
    const options = { getActiveTools, protocol };
    for (const name of TOOL_NAMES) {
      if (onlyActive !== undefined && !onlyActive.includes(name)) continue;
      if (name === "read") pi.registerTool(createHashlineReadDefinition(process.cwd(), options));
      else pi.registerTool(createHashlineEditDefinition(process.cwd(), options));
    }
  };

  const sync = (modelId: string | undefined, reRegisterOnlyActive: boolean): void => {
    const activeTools = readActiveTools(getActiveTools);
    const decision = resolveProtocol({ envValue: process.env.PI_EDIT_PROTOCOL, modelId, activeTools });
    if (decision.reason === "invalid-env" && !warnedInvalidEnv) {
      warnedInvalidEnv = true;
      process.stderr.write(
        `[pi-edit-hashline] PI_EDIT_PROTOCOL="${process.env.PI_EDIT_PROTOCOL}" 不是合法取值（replace / replace-recovery / hashline），本次按 replace 处理，不做按模型自动路由。\n`,
      );
    }
    // 只有提示词档位真的变了才重注册：跨档位重注册会重建 system prompt 的 snippet/guideline。
    if (!tracker.sync({ protocol: decision.protocol, modelId }).changed) return;
    register(decision.protocol, reRegisterOnlyActive ? activeTools : undefined);
  };

  // 启动期先注册一次，保证任何工具调用之前定义都已存在；此时还没有会话模型，
  // 档位先按"模型未知"算，随后由 session_start / model_select 用真实模型修正。
  sync(undefined, false);

  // session_start 兜住会话恢复（恢复会话是否触发 model_select 在文档里自相矛盾），
  // 这里只认 ctx.model 是不是当前模型，不依赖任何 source 语义。
  pi.on("session_start", (_event, ctx) => {
    sync(ctx?.model?.id, false);
  });

  pi.on("model_select", (event) => {
    // 事件体里的 model 就是切换后的当前模型，`source` 的语义不可靠，一律按当前模型处理。
    sync(event.model?.id, true);
  });
}
