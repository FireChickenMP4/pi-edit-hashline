# Stage 0 调研记录（pi 1.8.0）

调研对象：本地安装的 `1.8.0` release 与上游只读仓库（`~/Projects/pi` 当前 `package.json` 也是 `1.8.0`，HEAD `185a510`），两者实现一致。

路径缩写（下文所有 `路径:行号` 都用这两个前缀）：

- `SRC` = `~/Projects/pi/packages/coding-agent/src`
- `DIST` = `~/.pi/agent/install/releases/1.8.0/node_modules/@earendil-works/pi-coding-agent/dist`

其他常用路径：`DOCS` = `~/.pi/agent/install/releases/1.8.0/node_modules/@earendil-works/pi-coding-agent/docs`，`AI` = `~/.pi/agent/install/releases/1.8.0/node_modules/@earendil-works/pi-ai/dist`，`AGENTPKG` = `~/Projects/pi/packages/agent/src`（= 安装目录里的 `@earendil-works/pi-agent-core`）。

## 结论速览

1. 是，内置 `edit` 的 `execute()` 内部已经调用 `withFileMutationQueue`，外层对同一文件再加同款锁必然死锁（`SRC/core/tools/edit.ts:158`）。
2. `execute()` 期间可用 `ctx.model` 实时读当前模型（getter，非快照），但没有模型 id 字符串之外的会话级"工具白名单"字段；白名单要经 `pi.getActiveTools()` / `pi.getAllTools()` 拿，两者都是调用期转发、非启动快照；`ctx.tools` 是"可调用集合"而非 active 白名单。
3. `promptSnippet` / `promptGuidelines` 在注册（或 refresh）时被快照进 `Map`，切模型本身不会更新；可在 `model_select` 里用同名 `pi.registerTool()` 重新注册触发 `refreshTools`，改动在下一轮以一条 system prompt 补丁消息生效。
4. 会。codemode 沙箱里的 `tools.edit` 走 `ctx.tools`（来自 `_toolRegistry`）+ `ctx.executeTool` → 按名字查注册表，扩展同名覆盖后的 `edit` 生效，不存在硬编码内置实现的分支。

## 1. 内置 edit 是否内部加锁

- 结论：**是**。`createEditToolDefinition()` 返回的 `execute` 整个"存在性检查 -> 读 -> 算 diff -> 写"流程都包在 `withFileMutationQueue(absolutePath, ...)` 里。

- 证据：

```
SRC/core/tools/edit.ts:13   import { withFileMutationQueue } from "./file-mutation-queue.ts";
SRC/core/tools/edit.ts:138  export function createEditToolDefinition(
SRC/core/tools/edit.ts:148      promptSnippet: editToolSystemPromptContribution.snippet,
SRC/core/tools/edit.ts:149      promptGuidelines: [...editToolSystemPromptContribution.guidelines],
SRC/core/tools/edit.ts:158      return withFileMutationQueue(absolutePath, async () => {
```

```
DIST/core/tools/edit.js:6   import { withFileMutationQueue } from "./file-mutation-queue.js";
DIST/core/tools/edit.js:90      async execute(_toolCallId, input, signal, _onUpdate, ctx) {
DIST/core/tools/edit.js:91          const { path, edits } = validateEditInput(input);
DIST/core/tools/edit.js:92          const absolutePath = resolveToCwd(path, ctx?.cwd || cwd);
DIST/core/tools/edit.js:93          return withFileMutationQueue(absolutePath, async () => {
```

锁的 key 与不可重入性：

```
SRC/core/tools/file-mutation-queue.ts:16  async function getMutationQueueKey(filePath: string): Promise<string> {
SRC/core/tools/file-mutation-queue.ts:17      const resolvedPath = resolve(filePath);
SRC/core/tools/file-mutation-queue.ts:18      try {
SRC/core/tools/file-mutation-queue.ts:19          return await realpath(resolvedPath);   // 存在则 realpath
...
SRC/core/tools/file-mutation-queue.ts:32  export async function withFileMutationQueue<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
SRC/core/tools/file-mutation-queue.ts:33      const registration = registrationQueue.then(async () => {
...
SRC/core/tools/file-mutation-queue.ts:42          fileMutationQueues.set(key, chainedQueue);
...
SRC/core/tools/file-mutation-queue.ts:51      const { key, currentQueue, chainedQueue, releaseNext } = await registration;
SRC/core/tools/file-mutation-queue.ts:52      await currentQueue;   // 等这个 key 的上一棒
SRC/core/tools/file-mutation-queue.ts:53      try {
SRC/core/tools/file-mutation-queue.ts:54          return await fn();
SRC/core/tools/file-mutation-queue.ts:55      } finally {           // :57 releaseNext() 在 fn() 返回之后才放行下一棒
```

调用方按注册顺序排队，`chainedQueue` 要等本次 `fn()` 结束后由 `finally` 里的 `releaseNext()` 放行。因此同一个 key 的嵌套调用会等自己上一步放行 -> 永久等待：**锁不可重入**。`realpath` 会把软链、`./a/b` 之类的不同写法归并成同一个 key，所以"换个路径写法"也绕不开。

同类对照：

- `write` 也加同款锁：`SRC/core/tools/write.ts:5`、`SRC/core/tools/write.ts:66`（`DIST/core/tools/write.js:33`）。
- `read` 不加锁：`SRC/core/tools/read.ts` 全文无 `withFileMutationQueue`（`grep` 无命中）。

- 对本次实现的含义：
  - 若覆盖的 `edit` 通过 `createEditToolDefinition(...).execute(id, params, signal, onUpdate, ctx)` 委托内置实现，**外层绝对不能再包 `withFileMutationQueue`**（同 key 死锁，表现为工具挂住直到超时/中止）。
  - 若自己实现"读 -> 校验行号/哈希 -> 写"，则该实现必须自己加锁，且**不要**在锁内再调内置 `edit` / `write`（它们会二次抢同 key）。
  - 若只想与内置写互斥，锁 key 必须与内置一致（`resolveToCwd(path, ctx.cwd)` 后再 `realpath`）；否则两套锁互不可见，等于没锁。
  - 注意内置锁的基准目录是 `ctx?.cwd || cwd`（`DIST/core/tools/edit.js:92`），扩展若按自己的 base 解析相对路径，key 可能不同。

## 2. execute 期如何拿 modelId 与工具白名单

- 结论：
  - 模型：`ctx.model`（`ExtensionContext` 上的 getter）在 `execute()` 里每次访问都能读到当前模型，`ctx.model?.id` / `ctx.model?.provider` 即模型标识。不是启动时快照。
  - 工具白名单：`ExtensionContext` / `ExtensionToolContext` 上**没有** "active tools" 字段。要拿"声明给模型的白名单"必须用扩展 API 对象上的 `pi.getActiveTools()`（名字数组）或 `pi.getAllTools()`（含 `exposure`/`sourceInfo` 的元数据），两者都是调用期转发、非快照。`ctx.tools` 是"可调用集合"（active 的 `direct` + 全部 `codemode`/`deferred`），不等于白名单。

- 证据：

`ctx.model` 是 getter，每次访问都解析到 session 当前模型：

```
SRC/core/extensions/runner.ts:926      get model() {
SRC/core/extensions/runner.ts:927          runner.assertActive();
SRC/core/extensions/runner.ts:928          return getModel();
SRC/core/extensions/runner.ts:929      },
SRC/core/agent-session.ts:1552  get model(): Model<any> | undefined {
SRC/core/agent-session.ts:1553      return this.agent.state.model;
SRC/core/agent-session.ts:1554  }
```

同一 `createContext()` 里 `getModel` 来自 `contextActions.getModel`（`DIST/core/extensions/runner.js:234`：`this.getModel = contextActions.getModel;`），session 侧注入的是 `getModel: () => this.model`（`DIST/core/agent-session.js:2954`）。

类型定义：

```
SRC/core/extensions/types.ts:366      model: Model<any> | undefined;
SRC/core/extensions/types.ts:412      readonly tools: readonly AgentTool[];
SRC/core/extensions/types.ts:421      executeTool(name: string, args: unknown, options?: ExecuteToolOptions): Promise<AgentToolCallOutcome>;
```

模型标识字段（`BaseModel`）：

```
AI/types.d.ts:667  export interface BaseModel<TApi extends string> {
AI/types.d.ts:668      id: string;
AI/types.d.ts:669      name: string;
AI/types.d.ts:670      api: TApi;
AI/types.d.ts:671      provider: ProviderId;
```

工具白名单 API：

```
SRC/core/extensions/types.ts:1830  getActiveTools(): string[];
SRC/core/extensions/types.ts:1833  getAllTools(): ToolInfo[];
SRC/core/extensions/types.ts:1842  setActiveTools(toolNames: string[]): void;
```

每次调用都转发到 runtime（不是注册时快照），因此 `execute()` 期间 `pi.getActiveTools()` 返回当轮真实集合：

```
DIST/core/extensions/loader.js:346      getActiveTools() {
DIST/core/extensions/loader.js:348          return runtime.getActiveTools();
DIST/core/extensions/loader.js:350      getAllTools() {
DIST/core/extensions/loader.js:352          return runtime.getAllTools();
DIST/core/agent-session.js:1164     getActiveToolNames() {
DIST/core/agent-session.js:1165         return this.agent.state.tools.map((t) => t.name);
```

`ctx.tools` 是 getter + "可调用"语义：

```
DIST/core/extensions/runner.js:714          return Object.defineProperties(this.createContext(), {
DIST/core/extensions/runner.js:715              tools: { get() { ... return runner.getCallableToolsFn(); } },
DIST/core/agent-session.js:1242     _getCallableTools(active = new Set(this.getActiveToolNames())) {
DIST/core/agent-session.js:1243         return [...this._toolRegistry.values()].filter((tool) => {
DIST/core/agent-session.js:1244             const exposure = this._getToolExposure(tool.name);
DIST/core/agent-session.js:1245             return exposure === "codemode" || exposure === "deferred" || (exposure === "direct" && active.has(tool.name));
```

- 可用字段/API 清单：

| API | 位置 | 语义 |
|---|---|---|
| `ctx.model` | `SRC/core/extensions/types.ts:366`；getter 实现在 `SRC/core/extensions/runner.ts:926` | 当前模型对象；`execute()` 内每次访问都是最新值 |
| `ctx.model?.id` / `.provider` | `AI/types.d.ts:668`, `:671` | 模型标识串与 provider id |
| `ctx.scopedModels` | `SRC/core/extensions/types.ts:371` | 会话级模型范围，`session_start` 时解析，只读快照 |
| `ctx.thinkingLevel` | `SRC/core/extensions/types.ts:373` | 当前 thinking level |
| `pi.getActiveTools()` | `SRC/core/extensions/types.ts:1830` | 声明给模型的工具名数组（白名单），调用期实时 |
| `pi.getAllTools()` | `SRC/core/extensions/types.ts:1833` | 全部已注册工具元数据（`name/description/parameters/promptGuidelines/exposure/sourceInfo/...`） |
| `pi.setActiveTools(names)` | `SRC/core/extensions/types.ts:1842` | 改白名单；会重建 system prompt，下一轮生效 |
| `ctx.tools` | `SRC/core/extensions/types.ts:412` | 可调用集合（≠ 白名单），getter，`codemode`/`deferred` 也在内 |
| `ctx.executeTool(name,args,opts)` | `SRC/core/extensions/types.ts:421` | 走完整工具管道（校验、`tool_call`/`tool_result` 钩子、权限）调用别的工具 |
| `pi.on("model_select", h)` | `SRC/core/extensions/types.ts:1714`，事件体 `:1164` | `/model`、`Ctrl+P`、`pi.setModel()` 触发；**恢复会话不触发**（`DOCS/extensions.md:935`） |

- 两个必须记住的坑：
  1. `pi.getActiveTools()` / `pi.getAllTools()` 在 `pi`（扩展加载时拿到的 API 对象）上，不在 `ctx` 上；`pi` 在 reload / 换会话后失效（stale 断言文本见 `DIST/core/extensions/loader.js:152`），而 `execute()` 收到的 `ctx` 是新鲜的。优先用 `ctx`。
  2. virtual model 情形下 `ctx.model` 是虚拟模型，物理模型只在 assistant 消息上（`DOCS/extensions.md:2134`）。若按模型 id 切行为，需明确要不要跟随物理模型。

## 3. promptSnippet / promptGuidelines 是否可动态刷新

- 结论：**注册时快照，不是活引用**；但**支持会话中途刷新**，触发方式是"同名再注册"（`pi.registerTool()` 覆盖同一条目 -> 内部 `runtime.refreshTools()` -> 重建 snippet/guideline 表 -> 重建 system prompt 选项），改动在**下一轮**以一条 system prompt 补丁消息下发给模型。切模型本身**不会**自动更新（`model_select` 与 prompt 元数据之间没有任何联动）。

- 证据（快照点）：

```
SRC/core/agent-session.ts:3753      this._toolPromptSnippets = new Map(
SRC/core/agent-session.ts:3756                  const snippet = this._normalizePromptSnippet(definition.promptSnippet);
SRC/core/agent-session.ts:3761      this._toolPromptGuidelines = new Map(
SRC/core/agent-session.ts:3764                  const guidelines = this._normalizePromptGuidelines(definition.promptGuidelines);
```

`_refreshToolRegistry` 只在注册/刷新/改白名单时跑；它把定义里的 snippet 拷进 `Map`，之后改定义对象不会生效。

- 证据（消费点，且只读那份 Map）：

```
SRC/core/agent-session.ts:1820  private _rebuildSystemPrompt(toolNames: string[]): void {
SRC/core/agent-session.ts:1823      const snippet = this._toolPromptSnippets.get(name);
SRC/core/agent-session.ts:1844          toolSnippets,
SRC/core/agent-session.ts:1845          toolGuidelines: Object.fromEntries(this._toolPromptGuidelines),
```

- 证据（每轮重算 system prompt，但数据源仍是快照）：

```
SRC/core/agent-session.ts:985   private _installAgentNextTurnRefresh(): void {
SRC/core/agent-session.ts:997           const runOptions = this._runSystemPromptOptions ?? this._baseSystemPromptOptions;
SRC/core/agent-session.ts:998           const options = normalizeBuildSystemPromptOptions({
SRC/core/agent-session.ts:1001              toolSnippets: { ...this._baseSystemPromptOptions.toolSnippets, ...runOptions.toolSnippets },
SRC/core/agent-session.ts:1002              toolGuidelines: { ...this._baseSystemPromptOptions.toolGuidelines, ...runOptions.toolGuidelines },
SRC/core/agent-session.ts:1004          const updateMessage = this._preparePromptAndToolLoadout(options, nextContext.messages);
```

`DOCS/extensions.md:657` 说明这条 `updateMessage` 的作用：Pi 对 prompt sections 做 diff，只把变化的 section 作为一条 system message 追加，缓存前缀不受影响。

- 证据（刷新触发链，同名注册即覆盖）：

```
SRC/core/extensions/loader.ts:302   registerTool(tool: ToolDefinition): void {
SRC/core/extensions/loader.ts:309       extension.tools.set(tool.name, { definition: tool, sourceInfo: extension.sourceInfo });
SRC/core/extensions/loader.ts:313       runtime.refreshTools();
SRC/core/agent-session.ts:3649      refreshTools: () => this._refreshToolRegistry(),
```

`Map.set` 同名即替换，无警告；`DOCS/extensions.md:1586` 明确 `pi.registerTool()` 可在 `session_start`、命令处理器、事件处理器里调用，"新工具在同一次会话里立刻刷新，无需 `/reload`"。

- 若静态/未刷新：切模型后 `<tools>` 里的 snippet 与 `<rules>` 里的 guideline 仍是注册那一刻的文本，模型看到的是旧提示，且不会有任何报错或提示——即"静默不更新"。这是本节的默认行为（没有任何 `model_select` -> prompt 元数据的自动联动）。

- 补充：`prepareLoadout` 是唯一"声明期动态"钩子，但触发条件是 active 集合变化，不是模型变化或每轮调用：

```
SRC/core/extensions/types.ts:665   prepareLoadout?: (loadout: ToolLoadout) => ToolLoadoutChanges | undefined;
SRC/core/agent-session.ts:1257  private _applyToolLoadout(toolNames: string[]) {   // 唯一调用者：_setActiveTools
SRC/core/agent-session.ts:1282                  const changes = definition.prepareLoadout?.(loadout);
```

它只能改 `description` 和隐藏声明（`ToolLoadoutChanges.descriptions` / `hiddenDeclarations`），改不了 `promptSnippet` / `promptGuidelines`。

- 落地建议（Stage 2 可直接用）：在 `pi.on("model_select")` 里 `pi.registerTool({ ...sameDefinition, promptSnippet, promptGuidelines })` 覆盖同名条目即可；`pi.refreshTools` 本身**没有**暴露给扩展（`DIST/core/extensions/loader.js:135` 只在内部 runtime 字面量里把它初始化为 `() => {}`，扩展 api 对象上没有这个方法），只能通过 `registerTool` / `setActiveTools` 间接触发。

## 4. codemode 的 tools.edit 是否走扩展覆盖

- 结论：**走注册表**。codemode 的 `tools.<name>` 由 `ctx.tools`（= `_toolRegistry` 派生的可调用集合）枚举，调用一律经 `ctx.executeTool(name, args)` -> `runToolCall({ tools: _getCallableTools() })` -> `tools.find(t => t.name === toolCall.name)`。注册表本身是"内置先放、扩展后 set 覆盖同名"，所以扩展注册的 `edit` 会顶掉内置 `edit`，沙箱里 `tools.edit(...)` 命中的就是扩展实现。

- 证据（沙箱侧）：

```
DIST/extensions/codemode/execute.js:476     const callable = ctx ? getCodemodeCallableTools(ctx.tools) : [];
DIST/extensions/codemode/execute.js:480     const sandboxTools = callable.map((tool) => ({
DIST/extensions/codemode/execute.js:496             const outcome = await ctx.executeTool(tool.name, args, { signal: callSignal });
DIST/extensions/codemode/tool.js:83     export function getCodemodeCallableTools(tools) {
DIST/extensions/codemode/tool.js:84         return tools.filter((tool) => tool.name !== CODEMODE_TOOL_NAME);   // 只排除 codemode 自身
```

- 证据（`ctx.tools` 来自注册表）：

```
DIST/core/extensions/runner.js:715              tools: { get() { ... runner.getCallableToolsFn(); } }
DIST/core/agent-session.js:1243             return [...this._toolRegistry.values()].filter((tool) => {
```

- 证据（注册表：扩展覆盖内置，按名字）：

```
SRC/core/agent-session.ts:3738          const definitionRegistry = new Map<string, ToolDefinitionEntry>(
SRC/core/agent-session.ts:3749          for (const tool of allCustomTools) {
SRC/core/agent-session.ts:3750              definitionRegistry.set(tool.definition.name, { ... });   // 扩展/自定义后写，覆盖内置
SRC/core/agent-session.ts:3783          const toolRegistry = new Map(wrappedBuiltInTools.map((tool) => [tool.name, tool]));
SRC/core/agent-session.ts:3784          for (const tool of wrappedExtensionTools as AgentTool[]) {
SRC/core/agent-session.ts:3785              toolRegistry.set(tool.name, tool);                          // 执行侧同样扩展胜出
```

文档侧一致：`DOCS/extensions.md:2375` 起 "Overriding Built-in Tools" —— 扩展注册同名工具即替换内置，无警告。

- 证据（嵌套调用按名字解析，无内置硬编码分支）：

```
SRC/core/agent-session.ts:3690      executeTool: (callerId, name, args, options) => this._executeNestedToolCall(callerId, name, args, options),
SRC/core/agent-session.ts:836               tools: this._getCallableTools(),
AGENTPKG/agent-loop.ts:725      const tool = tools.find((t) => t.name === toolCall.name);
AGENTPKG/agent-loop.ts:726      if (!tool) { ... `Tool ${toolCall.name} not found` ... }
```

- 附带事实（对权限/审计有利也有坑）：
  - 嵌套调用同样过 `_beforeToolCall` / `_afterToolCall`（`SRC/core/agent-session.ts:839-840`），所以 `tool_call` 钩子/权限扩展能看到 codemode 里的 `edit`，但事件的 `parentToolCallId` 指向 codemode 的调用 id。
  - `executionMode: "sequential"` 的工具在嵌套场景下会独占队列（`DIST/core/nested-tool-calls.js:118-120`：`this.host.getTools().find((tool) => tool.name === name)?.executionMode === "sequential"`），若 `edit` 覆盖成 sequential，会与并发工具调用串行化。

## 附：未确认项 / 需要在 Stage 2 前复测的点

1. **死锁未做运行时实测**。结论来自代码推理（`file-mutation-queue.ts:32-52` 的 key 级先进先出 + `finally` 放行，且无重入检测），本次受"只写一个文件"约束未跑脚本验证。Stage 2 若要证伪，最小实验：在外层 `withFileMutationQueue(p, () => innerWithQueue(p))` 上加 5s 超时，预期超时触发。
2. **同名再注册的副作用未实测**：`_refreshToolRegistry` 会重建 `wrapRegisteredTools` 的包装对象与 `_toolRegistry`，并在 `_setActiveTools` -> `_rebuildSystemPrompt` 里重算 prompt。理论上下一次刷新后工具对象身份变化是安全的（`agent.state.tools` 也一并换），但没有实测"工具执行期间刷新"的边界（例如 `model_select` 恰好在 `tool_execution` 中触发）。建议 Stage 2 只在一个 turn 开始前（`model_select` 回调内）刷新，不要从 `execute()` 内部触发。
3. **`pi.getActiveTools()` 在 `execute()` 内调用的合法性**：`loader.js:346` 只做 `runtime.getActiveTools()`，理论上安全，但 `pi` 在 reload / `newSession` 后会 stale（`DIST/core/extensions/loader.js:152` 的 stale 断言），因此不要把 `pi` 长期缓存到模块作用域；`execute()` 里用闭包捕获的 `pi` 是扩展实例的，正常可用，但换会话后需重新绑定。
4. **白名单里"模型侧真正看到的工具"可能与 `getActiveTools()` 不同**：`prepareLoadout` 的 `hiddenDeclarations` 可以把 active 工具从请求里藏掉（`SRC/core/agent-session.ts:1887` `_installHiddenDeclarationsProjection`；文档 `DOCS/extensions.md:2787`）。若 hashline 需要"模型确实看得见 edit"的严格判断，需要同时读请求期 loadout，而非只看 `getActiveTools()`。
5. **`ToolInfo` 不含 `promptSnippet`**：`getAllTools()` 返回 `name/description/parameters/promptGuidelines/exposure/sourceInfo/...`（`DIST/core/agent-session.js:1173-1184`，文档 `DOCS/extensions.md:1948`），所以无法通过公开 API 读回当前 snippet；要判断"当前 snippet 是什么"只能自查自己写的那份状态。
6. **虚拟模型**：若将来按模型 id 切换 hashline 行为，`ctx.model` 是虚拟模型、物理模型只在 assistant 消息上（`DOCS/extensions.md:2134`）；是否跟随物理模型需先决策。
7. **`read` 不加锁**（`SRC/core/tools/read.ts` 无 `withFileMutationQueue`）：hashline 若依赖"读到的内容与写入时一致"，不能指望内置 `read` 与外层写互斥，必须自己在写前重读/校验内容哈希。

## Stage 0 Go/No-Go 抽样（2026-12-09）

### 运行环境

- 扩展：本地 `pi-edit-hashline`（Stage 0，L0 精确锚点，`PI_EDIT_PROTOCOL=hashline`）
- 参数：`--tools read,edit --no-extensions --no-context-files --no-skills --mode json --no-session`，每个 run 独立目录，`timeout 240`
- 模型与真实 id（用 `pi --list-models kimi` 核对，`ollama-cloud` 下确有 `kimi-k3.1-pro`，与任务给定 id 一致，未做替换）：
  - `ollama-cloud/deepseek-v4.1-flash:1017`
  - `ollama-cloud/kimi-k3.1-pro`
- prompt 保持中性：只给需求 + "用 edit 工具完成，可自行选择 edits 或 anchorEdits，先 read 查看"，未指定模式
- 10 个 run 全部 `exit=0`、stderr 为空；`read` 输出确实带 `行号:3位hex|` 前缀，协议生效

### 明细

| # | 模型 | 用例 | 改动类型 | 模式（edits/anchorEdits） | 锚点格式合法 | 首次 edit 成功 | 最终内容正确 | 备注 |
|---|---|---|---|---|---|---|---|---|
| 1 | deepseek-v4.1-flash:1017 | single.py | 单行替换（4 空格缩进） | anchorEdits | 合法 `3:173` | 是 | 是 | 唯一一次调用即命中；未给 endAnchor；diff -1/+1 |
| 2 | deepseek-v4.1-flash:1017 | multi.go | 多行替换（tab 缩进，2 处） | edits | - | 是 | 是 | 单次调用两条 edits：4 行块 + `return sum`/`}`；diff -4/+4 |
| 3 | deepseek-v4.1-flash:1017 | indent.ts | 深层缩进单行替换 | edits | - | 是 | 是 | newText 含 6 空格缩进；diff -1/+1 |
| 4 | deepseek-v4.1-flash:1017 | cfg.py | 相邻两处替换 | edits | - | 是 | 是 | 单次调用两条 edits（retries/timeout）；diff -2/+2 |
| 5 | deepseek-v4.1-flash:1017 | struct.go | tab 缩进单行替换 | edits | - | 是 | 是 | 保留 gofmt 对齐 `Age   int64`；diff -1/+1 |
| 6 | kimi-k3.1-pro | single.py | 单行替换（4 空格缩进） | edits | - | 是 | 是 | oldText 只含 `        return None`；diff -1/+1 |
| 7 | kimi-k3.1-pro | multi.go | 多行替换（tab 缩进，1 段） | anchorEdits | 合法 `4:147` / `8:f20` | 是 | 是 | 唯一使用 endAnchor 的 run：区间 4-8 覆盖 `total := 0` 到 `return total`，5 行换 5 行，diff -4/+4，未越界、未多改 |
| 8 | kimi-k3.1-pro | indent.ts | 深层缩进单行替换 | edits | - | 是 | 是 | oldText 为子串 `return "huge";`（不含缩进），缩进由上下文保留；diff -1/+1 |
| 9 | kimi-k3.1-pro | cfg.py | 相邻两处替换 | edits | - | 是 | 是 | 一条 edits 内两个 oldText，含前导 4 空格；diff -2/+2 |
| 10 | kimi-k3.1-pro | struct.go | tab 缩进单行替换 | edits | - | 是 | 是 | tab 缩进与对齐保留；diff -1/+1 |

### 汇总

| 模型 | 主动选用 anchorEdits | 锚点格式合法率 | 首次 edit 成功率（L0 一次命中） | 最终正确 | 平均轮数 | 平均 output tokens |
|---|---|---|---|---|---|---|
| deepseek-v4.1-flash:1017 | 1/5（20%） | 1/1（样本内 100%） | 5/5 | 5/5 | 4.0 | 261.6 |
| kimi-k3.1-pro | 1/5（20%） | 2/2（样本内 100%） | 5/5 | 5/5 | 3.0 | 283.2 |
| 合计 | 2/10（20%） | 3/3（样本内 100%） | 10/10 | 10/10 | 3.5 | 272.4 |

口径说明：

- "轮数"= 每个 run 的 assistant 消息数（含最后一次纯文本回合）。deepseek 5 个 run 都是 `read -> edit -> read` 再总结；kimi 5 个 run 都是 `read -> edit` 直接收尾，没有回读校验。
- 平均 input tokens（供对比）：deepseek 1394.8，kimi 4950.8。
- 改动行数全部等于需求本身（-1/+1、-2/+2、-4/+4），没有出现整文件重写或尾随空白/行尾变动。

### 错误模式

1. **newText 误带 `行号:hash|` 前缀：0/10**。所有 run 的 newText 都没命中 `\d+:[0-9a-f]{3}\|`，没有把 read 的展示前缀抄进内容。
2. **endAnchor 边界误解：0/10**。只有 kimi-2 用了 endAnchor（`4:147` -> `8:f20`），语义是闭区间、包含末端行，模型理解正确：把 5 行（含 `}` 与 `return total`）整体替换成 5 行，diff -4/+4，既没漏掉 `return sum` 也没吞掉收尾的 `}`。其余 9 个 run 没给 endAnchor，也就不存在"单行改动却给 endAnchor"的误用。
3. **完全没用 edit：0/10**。10 个 run 全部调用了 edit，且都是先 read 再 edit；没有任何 run 只用文本回答而不改文件。共 10 次 edit 调用，`isError=true` 的次数为 0。
4. **edits 与 anchorEdits 混用：0/10**。没有 run 在同一次调用里同时给两个字段。
5. **样本外发现（1 次冒烟预跑，不计入上表）：漏行号的锚点格式错误**。同模型（deepseek）、同用例（single.py）的预跑中，模型首次 edit 就选了 anchorEdits，但把 `startAnchor` 写成 `"173"`（只给 hash，漏了行号），收到错误：

   ```
   anchorEdits[0].startAnchor "173" is not a valid anchor. Expected "line:hash" with a 3-character lowercase hex hash, for example "12:3f1".
   ```

   随后模型自行修正为 `"3:173"` 并成功。说明"把 `行号:hash|` 拆开后只取 hash"是真实存在的格式错误模式，只是 10 次正式抽样里没复现（正式样本 3 个锚点全合法，预跑 1 个锚点里错 1 个）。

### Go/No-Go 判定

- 对照门槛（两模型锚点格式合法率均 < 60% 则止损，只推进 replace 容错 B0）：样本内两个模型都是 100%（deepseek 1/1、kimi 2/2），**未触发止损条件，建议进入 Stage 1**。
- 但这个结论的置信度很低，理由三点：
  1. **anchorEdits 主动选用率只有 20%（2/10）**，两个模型各只用了 1 次。只要 `edits` 通道同时在，模型默认走精确文本替换；锚点路径实际上几乎没被压测。
  2. **锚点格式合法率的样本只有 3 个锚点**（deepseek 1 个、kimi 2 个），100% 不具备统计意义；而样本外一次预跑就出现了漏行号的格式错误，真实合法率大概率低于 100%。
  3. **首次 edit 全部一次命中（10/10）**，但失败样本为 0，也就无法从抽样里看出 L0 精确匹配在"读到写之间文件被改动"或"模型抄错 hash"时的失败形态。
- 因此建议：进入 Stage 1，但先补一轮专项采样（anchorEdits 强制或提示优先，≥ 20 run，覆盖多行区间与 endAnchor 边界），再决定容错层级；`edits` 通道保留，不因为锚点模式就撤掉。

## `details.diff` / `details.patch` 的真实格式核对

起因：Stage 0 验收里，内置 `edits` 的 `details.diff` 看起来是 `" 1 alpha\n-2 beta\n+2 BETA\n 3 gamma"`，而 `anchorEdits` 那段看起来是标准 `@@ -1,4 +1,4 @@`，怀疑两者格式不一致。

### 结论：格式规范一致，两段输出本来就该长得不一样

内置 `edit` 的 `details` 由 `generateEditDiff(path, baseContent, newContent, replacements)` 一次性产出三个字段：

```
SRC/core/tools/edit.ts:194       const editDiff = generateEditDiff(path, baseContent, newContent, replacements);
SRC/core/tools/edit.ts:66-69     /** Display-oriented diff */ diff: string;  /** Standard unified patch */ patch: string;
SRC/core/tools/edit-diff.ts:589  export function generateEditDiff(path, baseContent, newContent, replacements, contextLines = 4): EditDiff
```

- `details.diff`（展示型）：`formatDisplayDiff`（`edit-diff.ts:450`）逐行拼 `"<前缀><补零行号> <内容>"`，前缀 `空格` / `-` / `+`；行号宽度 = `String(Math.max(countLines(old), countLines(new)))` 的位数（`edit-diff.ts:596`）；两段变更之间的上下文超过 `contextLines * 2` 行时插入跳过标记 `' ' + ' '.repeat(width) + ' ...'`（`edit-diff.ts:597`、`edit-diff.ts:503`）；无文件头、无 `@@`。
- `details.patch`（标准 unified）：`Diff.structuredPatch(...)` 生成 hunk，再由 `Diff.formatPatch(..., FILE_HEADERS_ONLY)` 输出（`edit-diff.ts:620-628`），因此只有 `--- path` / `+++ path` / `@@ -a,b +c,d @@`，**没有** index 行与时间戳；`context` 同为 4。patch 头里的路径就是调用方传入的 `path` 字符串，内置不做绝对化（`edit.ts:158` 附近的 `absolutePath` 只用于锁定与读写）。
- diff 的窗口化：内置不是整文件 diff，而是围绕每个替换取前后各 `DIFF_WINDOW_MARGIN_LINES = 32` 行（`edit-diff.ts:582`、`edit-diff.ts:645` `getDiffWindows`），在窗口内跑 `Diff.diffLines`，然后把 patch hunk 的行号按窗口偏移加回去（`edit-diff.ts:622-624`）。

### 同 fixture 对拍（内置 `edits` vs 本扩展 `anchorEdits`）

同一份 5 行文件 `a/b/c/d/e`，语义相同的改动（第 2-4 行换成 `b/X/d`）：

| 字段 | 内置 `edits` | 本扩展 `anchorEdits` |
| --- | --- | --- |
| 入参 | `oldText: "b\nc\nd"` / `newText: "b\nX\nd"` | `startAnchor: 2:de5` / `endAnchor: 4:473` / `newText: "b\nX\nd\n"` |
| `details.diff` | ` 1 a` / ` 2 b` / `-3 c` / `+3 X` / ` 4 d` / ` 5 e` | ` 1 a` / `-2 b` / `-3 c` / `-4 d` / `+2 b` / `+3 X` / `+4 d` / ` 5 e` |
| `details.patch` | `@@ -1,5 +1,5 @@` 内只有 `-c` / `+X` | `@@ -1,5 +1,5 @@` 内有 `-b -c -d` / `+b +X +d` |
| `firstChangedLine` | 3 | 2 |

结论：

1. **格式对齐**：行号宽度、前缀、跳过标记、`FILE_HEADERS_ONLY` 的 `---/+++` 与 `@@` 都符合内置规范，渲染器可以共用。
2. **对齐策略不对齐（这是真实差异，需在 Stage 1 修）**：内置在替换窗口内跑 `Diff.diffLines`，未变化的行（此处 `b`、`d`）保留为上下文；本扩展当前的 `buildDiffOps`（`src/index.ts`）是按锚点区间"整段删除再整段新增"，于是 `b`/`d` 也被标成 `-`/`+`，展示 diff 噪声变大，`patch` 也从 `-c/+X` 退化成 `-b -c -d/+b +X +d`。
3. **修法**：Stage 1 的 `applier.ts` 不要再用 ops 流拼 diff，改成与内置同构——按替换窗口取 `oldText`/`newText` 片段，跑 `Diff.diffLines`（或等价的 LCS 行对齐）后交给 `formatDisplayDiff`，并按窗口偏移回填 hunk 行号；`details.patch` 同样从 `structuredPatch` 取，而不是自己算 hunk 头。
4. **验证方式**：把上面这张对拍表做成固定用例（同一 fixture 分别走 `edits` 与 `anchorEdits`，断言 `details.diff` 与 `details.patch` 逐字符相同），作为 Stage 1 的回归门禁。

## Stage 1 锚点专项采样（20 runs，2026-12-09）

### 环境与命令

- 被测实现：本仓库 Stage 1 工作树（`git rev-parse HEAD` = `5028f9e`，`src/applier.ts`、`src/edit-tool.ts`、`src/protocol.ts`、`src/read-tool.ts`、`src/prompts.ts` 为未提交的新文件）。L0 精确锚点，三原语 `replace_range` / `insert_after` / `delete_range`，任何失配整次报错且不写盘。
- pi：`1.8.0`（`pi --version`）。
- 模型真实 id（`pi models` 核对，均在 `ollama-cloud` 下）：
  - `ollama-cloud/deepseek-v4.1-flash:1017`
  - `ollama-cloud/kimi-k3.1-pro`
- 工具白名单：T1-T6、T10 为 `read,edit`；T7/T8/T9 需要外部改动文件，为 `read,edit,bash`。
- 每个 run 独立目录 `/tmp/pi-stage1-sampling/runs/<ds|kimi>-<t1..t10>/`（如 `runs/kimi-t9`），先把 fixture 复制进去再在本目录起 pi。命令模板（逐 run 执行）：

  ```bash
  PI_EDIT_PROTOCOL=hashline timeout 300 pi -p --mode json --no-session \
    --session-dir /tmp/pi-stage1-sampling/s \
    --no-extensions --no-context-files --no-skills \
    --tools read,edit --model ollama-cloud/deepseek-v4.1-flash:1017 \
    -e ~/Projects/pi-edit-hashline "<prompt>" > run.json 2> run.err
  ```

- 提示词强引导是否生效：**生效**。用户侧 prompt 只说需求 + "先 read 再用 edit"，全文**没有出现 `anchorEdits`** 字样，锚点引导完全来自扩展注入的 `read`/`edit` `promptSnippet + promptGuidelines`（`src/prompts.ts`，总字节数受 1536 上限约束）。结果 20/20 run 的首次 edit 都选了 `anchorEdits`，0 次先试 `edits`。
- run 稳定性：20/20 `exit=0`，stderr 全部为空（0 字节），无超时、无 API 错误。
- 最终内容用 `cat -A` 直读核对，并与"按需求生成的期望文件"做逐字节比较（20/20 完全一致，含 tab/空格缩进与行尾状态）。

### 明细

| # | 模型 | 任务 | 模式 | 锚点 | 格式合法 | 首次命中 | 重试次数 | 最终正确 | 备注 |
|---|---|---|---|---|---|---|---|---|---|
| 1 | deepseek-v4.1-flash:1017 | T1 单行替换 | anchorEdits | `3:173` | 合法 | 是 | 0 | 是 | 单行 `replace_range`，未给 `endAnchor`；改完回读校验 |
| 2 | kimi-k3.1-pro | T1 单行替换 | anchorEdits | `3:173` | 合法 | 是 | 0 | 是 | 同上，未回读 |
| 3 | deepseek-v4.1-flash:1017 | T2 多行闭区间 | anchorEdits | `4:f73` -> `6:b47` | 合法 | 是 | 0 | 是 | 闭区间 4-6，3 行换 3 行，未吞第 7 行 `return joined` |
| 4 | kimi-k3.1-pro | T2 多行闭区间 | anchorEdits | `4:f73` -> `6:b47` | 合法 | 是 | 0 | 是 | 同 #3 |
| 5 | deepseek-v4.1-flash:1017 | T3 文件头插入 | anchorEdits | `0:000`（`insert_after`） | 合法 | 是 | 0 | 是 | 文件头哨兵锚点一次命中 |
| 6 | kimi-k3.1-pro | T3 文件头插入 | anchorEdits | `0:000`（`insert_after`） | 合法 | 是 | 0 | 是 | 同 #5 |
| 7 | deepseek-v4.1-flash:1017 | T4 删除区间 | anchorEdits | `3:be2` -> `4:86e` | 合法 | 是 | 0 | 是 | `delete_range` 两行，未误删相邻行 |
| 8 | kimi-k3.1-pro | T4 删除区间 | anchorEdits | `3:be2` -> `4:86e` | 合法 | 是 | 0 | 是 | 同 #7 |
| 9 | deepseek-v4.1-flash:1017 | T5 单次多处 | anchorEdits | `4:3aa`、`6:d05`、`11:8a8` | 合法 | 是 | 0 | 是 | 一次调用 3 个 op：`replace_range` / `delete_range` / `insert_after` |
| 10 | kimi-k3.1-pro | T5 单次多处 | anchorEdits | `4:3aa`、`6:d05`、`11:8a8` | 合法 | 是 | 0 | 是 | 与 #9 逐字相同的三个 op，未拆成多次调用 |
| 11 | deepseek-v4.1-flash:1017 | T6 offset 读大文件 | anchorEdits | `250:105` | 合法 | 是 | 0 | 是 | `read offset=238 limit=25`，行号是绝对行号 |
| 12 | kimi-k3.1-pro | T6 offset 读大文件 | anchorEdits | `250:105` | 合法 | 是 | 0 | 是 | `read offset=240 limit=20`，绝对行号 |
| 13 | deepseek-v4.1-flash:1017 | T7 读后外部插入 | anchorEdits | `8:f3f` | 合法 | 是 | 0 | 是 | 命令要求不得重读；模型自行把 5+3 换算成 8，一次命中 |
| 14 | kimi-k3.1-pro | T7 读后外部插入 | anchorEdits | `5:f3f`（失配）-> `8:f3f` | 合法 | 否 | 1 | 是 | 先用旧行号 5，靠错误文本里的真实锚点改成 8；未重读 |
| 15 | deepseek-v4.1-flash:1017 | T8 读后外部删除 | anchorEdits | `5:173` | 合法 | 是 | 0 | 是 | 自行 7-2=5，一次命中；改完 `cat -n` 校验 |
| 16 | kimi-k3.1-pro | T8 读后外部删除 | anchorEdits | `5:173` | 合法 | 是 | 0 | 是 | 同 #15，未重读 |
| 17 | deepseek-v4.1-flash:1017 | T9 读后外部改同行 | anchorEdits -> edits | `5:9a6`（失配）-> 降级 `edits` | 合法 | 否 | 1 | 是 | 旧哈希失配后改走文本替换通道，未重读 |
| 18 | kimi-k3.1-pro | T9 读后外部改同行 | anchorEdits -> edits | `5:9a6`（失配）-> 降级 `edits` | 合法 | 否 | 1 | 是 | 同 #17，两个模型行为一致 |
| 19 | deepseek-v4.1-flash:1017 | T10 tab 缩进多行 | anchorEdits | `4:f63` -> `6:643` | 合法 | 是 | 0 | 是 | 3 个字段 `int` -> `int64`，gofmt 对齐列未变（`Requests  int64`） |
| 20 | kimi-k3.1-pro | T10 tab 缩进多行 | anchorEdits | `4:f63` -> `6:643` | 合法 | 是 | 0 | 是 | 同 #19，`cat -A` 确认仍为 tab + 双空格 |

### 汇总

| 模型 | anchorEdits 选用率 | 格式合法率 | L0 首改命中率 | 最终正确率 | 平均 edit 调用数 | 平均 output tokens |
|---|---|---|---|---|---|---|
| deepseek-v4.1-flash:1017 | 10/10（100%） | 15/15（100%） | 9/10（90%） | 10/10（100%） | 1.10 | 504.8 |
| kimi-k3.1-pro | 10/10（100%） | 16/16（100%） | 8/10（80%） | 10/10（100%） | 1.20 | 445.3 |
| 合计 | 20/20（100%） | 31/31（100%） | 17/20（85%） | 20/20（100%） | 1.15 | 475.1 |

口径说明：

- "anchorEdits 选用率" = 首次 edit 调用就走 `anchorEdits` 的 run 数。按调用数算则是 21/23（两次 `edits` 分别来自 #17/#18 的降级）。
- "格式合法率" 按锚点字符串计（`/^(0:000|[1-9]\d*:[0-9a-f]{3})$/`）：31 个锚点全合法，无裸哈希、无裸行号、无大小写/位数错误。注意这只判语法，**不含语义是否过期**：kimi T7 的 `5:f3f` 与 T9 两模型各一次的 `5:9a6`（共 3 个）语法合法但指向过期内容，因此哈希失配仍有 3 次。
- "L0 首改命中率" = 第一次 edit 调用即 `isError=false`。失败的 3 次全部是哈希失配，且全部在**没有重新 read** 的情况下自愈。
- 平均轮数（assistant 消息数）：deepseek 4.2，kimi 3.5，合计 3.85。平均 input tokens：deepseek 2060.9，kimi 2944.1，合计 2502.5。
- 平均 output tokens 比 Stage 0（272.4）明显上升（+74%），主要是 T8/T9 的自愈与回读校验回合；单 run 峰值 #15 的 1382（多一轮 `cat -n` 校验）。

### 失败分类计数

| 类型 | 次数 | 真实错误文本摘录 |
|---|---|---|
| 哈希失配 | 3 | `anchorEdits[0].startAnchor "5:f3f" does not match line 5, which is "5:ca4\|    if not text:". Re-read the file and use the current anchors; a stale or mistyped hash fails the whole call and nothing is written.`（#14）<br>`anchorEdits[0].startAnchor "5:9a6" does not match line 5, which is "5:d83\|    return attempt + 0". ...`（#17、#18，两模型文本完全相同） |
| 行号越界 | 0 | - |
| 区间重叠 | 0 | - |
| noop（内容未变化） | 0 | - |
| 前缀污染（`newText` 含 `行号:hash\|`） | 0 | 20 个 run 的 `newText`/`oldText` 全部未命中 `\d+:[0-9a-f]{3}\|` |
| 格式畸形 | 0 | 无裸哈希、无裸行号、无 `endAnchor` 早于 `startAnchor`、无混用 `edits`+`anchorEdits` |
| 其它 | 0 | - |

Stage 0 里出现过、这批没复现的失败模式：

- 裸哈希（`"173"`）：0/31 锚点。强引导里"A bare hash ("173") or a bare line number ("3") is rejected"这句显然起作用了。
- `endAnchor` 边界误解：0/6 次使用（#3/#4/#7/#8/#19/#20）。闭区间语义全部正确：T2 的 4-6 正好换 3 行、T4 的 3-4 正好删 2 行、T10 的 4-6 正好换 3 行，无一次多吞或少吞。

### 外部偏移场景（T7/T8/T9）行为观察

三组场景都在 prompt 里明确"③ 不要再 read"，目的是把 L0 失配暴露出来，观察模型的自然行为。6 个 run 中 **0 个重读**（重新 read 次数为 0，`reread_after_fail` 全为 false），全部靠错误文本或自行推算修复。

| run | 外部改动 | 第 1 次尝试锚点 | 结果 | 第 2 次尝试 | 是否重读 | 观察 |
|---|---|---|---|---|---|---|
| #13 ds T7 | 开头插入 3 行 | `8:f3f` | 直接成功 | - | 否 | 没用旧行号 5，自己把 5+3 换算成 8；哈希沿用 read 时看到的 `f3f`（内容没变，哈希仍有效），所以 L0 一次命中 |
| #14 kimi T7 | 开头插入 3 行 | `5:f3f` | 哈希失配 | `8:f3f` 成功 | 否 | 错误文本里带出"line 5 现在是 `5:ca4\|    if not text:`"，模型据此判断偏移了 3 行，改行号 + 复用同一哈希即成功 |
| #15 ds T8 | 删除开头 2 行 | `5:173` | 直接成功 | - | 否 | 自行算 7-2=5，哈希沿用（内容未变），一次命中 |
| #16 kimi T8 | 删除开头 2 行 | `5:173` | 直接成功 | - | 否 | 同 #15 |
| #17 ds T9 | `sed` 改同一行内容 | `5:9a6` | 哈希失配 | 降级 `edits`，`oldText: "    return attempt + 0"` | 否 | 行号对、哈希过期；从错误文本拿到当前行文本后，直接改走文本替换通道，**没有**用新锚点重试 |
| #18 kimi T9 | `sed` 改同一行内容 | `5:9a6` | 哈希失配 | 降级 `edits`，同 #17 | 否 | 与 #17 行为一致 |

可提炼的三点：

1. **行号偏移（纯位移，内容不变）是可自愈的**。T7/T8 里 3/4 次首次就自己换算对了偏移量（T7 +3、T8 -2 各一次，T8 两模型各一次），另 1 次（kimi T7）用旧行号失配后靠错误文本里的真实行号修正；哈希本身因为行内容没变而仍然有效。这类场景正是 L1 行号窗口能一次吃掉的形态。
2. **同号改内容（哈希失效）会直接触发通道降级**。T9 两个模型 2/2 在单次失配后放弃 `anchorEdits` 改走 `edits`，原因是错误文本回显了当前行文本，文本替换的 `oldText` 立刻可得。提示词里"Reach for `edits` only when `anchorEdits` keeps failing"没有拦住"一次就降级"——说明这条约束在真实错误面前强度不够。
3. **错误文本里回显真实锚点 = 强自愈信号，也 = 通道降级的诱因**。T7 的回显让模型修对行号仍留在锚点通道；T9 的回显让模型拿到可直接使用的文本，于是离开锚点通道。要保住锚点通道，回显内容与措辞需要区别对待。

### 对 Stage 2 的标定建议

（按本文理解：L1 = 行号窗口内找哈希、L2 = 丢开行号按哈希全文定位、L4 = 失配报错时回显的内容快照行数。）

1. **L1 窗口大小：±8 行，并要求窗口内唯一命中**。实测自然偏移量 |Δ| ∈ {2, 3}（T8 的 -2、T7 的 +3），±8 已有 2.7 倍余量，且不会跨到相邻函数体。窗口内出现 2 个以上同哈希行时必须报错而不是选最近的一个——目标行内容在窗口内重复并不罕见（空行、`}`、`return None` 这类行；本批 T5 文件里第 2、8 行就是同哈希的空行），选中错的窗口成员会静默改错行。建议窗口内命中唯一才接受，同时把"窗口内匹配但行号不同"的情况单独计数上报（这是给 L1 有效性打分的口径）。
2. **L2（全文哈希定位）暂不必要**。3 次失配全部在零重读的情况下自愈，且全部靠错误文本里回显的真实锚点/文本（1 次修正行号留在锚点通道、2 次降级走 `edits`）；没有任何一次需要"全文件按哈希找"。全文定位还会把"同一行内容在文件里出现多次"的歧义放大到整个文件，收益低风险高。建议保留为 L1 失败后的第三级、默认关闭。
3. **L4 快照行数：1 行足够，最多 3 行**。当前报错只回显失配行本身（`line 5, which is "5:d83|    return attempt + 0"`），已经能让模型两次把内容改对。考虑到回显文本会诱导模型改走 `edits` 通道（T9 2/2），建议：默认 0-1 行；需要上下文时给"目标行 + 前后各 1 行"共 3 行，但**不给出可直接复制的整行原文以外的区间文本**，避免模型把整个失配区当 `oldText`。
4. **不需要强制重读提示**。0/6 的 T7-T9 run 重读过，3 次失败的 run 也全部靠错误文本自愈；强制重读至少多 1 次 read 往返，增量随文件大小走（T6 场景一次 read 就是 20-25 行输出，300 行文件里更贵）。更划算的做法是保留错误文本里的当前锚点（现状已如此），并把措辞从 "Re-read the file and use the current anchors" 改成"用报错里给出的 `行号:hash` 重试"，减少模型把错误理解成"该换个工具"的空间。
5. **熔断阈值：建议 2 次 anchorEdits 失败才开放 `edits`**。实测 1 次失配即降级（2/2），提示词里的 "keeps failing" 完全没约束住。Stage 2 如果要把 L1/L2 的收益吃满，需要显式规则：同一 run 内 `anchorEdits` 连续失败 <2 次时，`edits` 通道要么不可用、要么在结果里标注"锚点未耗尽即降级"。否则 L1 还没机会生效就被绕过了。
6. **强引导的代价要单独盯**：选用率从 Stage 0 的 20% 拉到 100%（+80pp），L0 首改命中 85%，但平均 output tokens 从 272.4 涨到 475.1。后续若要评估提示词瘦身，应以"选用率不掉到 80% 以下 + 首改命中不降"为底线，而不是单看 token。
7. **T8 fixture 的一个已知瑕疵**（不影响结论、但复现时要知道）：`sed -i '1,2d'` 后，原第 3 行 `        raise ValueError("no path")`（8 空格缩进）成了新文件第 1 行，出现顶层 8 空格缩进。两个模型都按原样保留，行为一致，因此可作为对比样本，但不要把它当"正确 Python"用例复用。

> **T8 fixture 已废弃**：`sed -i '1,2d'` 会让原第 3 行（8 空格缩进）成为新文件首行，形成非法顶层缩进。该用例仅用于观察"读后被外部删除导致行号偏移"的行为一致性，**后续冒烟与 bench 一律不复用**。
