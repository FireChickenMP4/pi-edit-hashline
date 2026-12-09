/**
 * Stage 3 单测：按模型分流、只读感知与 model_select 热切换。
 *
 * 四组断言：
 * 1) `resolveProtocol` 的优先级（环境变量 -> 只读白名单 -> 模型前缀 -> 保底）；
 * 2) 提示词档位映射与 tracker 的幂等防抖（同档位不重注册）；
 * 3) `index.ts` 的 model_select 热切换：用假 `pi` 断言注册次数、从不调用 `setActiveTools`；
 * 4) 工具 `execute` 期实时路由：read/edit 每次调用都按当前模型与白名单重新判定。
 */

import { strict as assert } from "node:assert";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { createHashlineEditDefinition } from "../src/edit-tool.ts";
import { lineHash } from "../src/hash.ts";
import piEditHashline from "../src/index.ts";
import { createHashlineReadDefinition } from "../src/read-tool.ts";
import {
  bareModelId,
  createProtocolTracker,
  describeRouterReason,
  type Protocol,
  promptTierOf,
  readActiveTools,
  resolveProtocol,
  resolveProtocolNow,
  type RouteDecision,
  type RouterReason,
} from "../src/router.ts";

const ORIGINAL_ENV = process.env.PI_EDIT_PROTOCOL;

after(() => {
  setEnv(ORIGINAL_ENV);
});

function setEnv(value: string | undefined): void {
  if (value === undefined) delete process.env.PI_EDIT_PROTOCOL;
  else process.env.PI_EDIT_PROTOCOL = value;
}

/** 在指定环境变量下跑一段逻辑，结束后恢复。 */
async function withEnv<T>(value: string | undefined, fn: () => Promise<T> | T): Promise<T> {
  const saved = process.env.PI_EDIT_PROTOCOL;
  setEnv(value);
  try {
    return await fn();
  } finally {
    setEnv(saved);
  }
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "hashline-router-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** 假 ctx：cwd 决定相对路径，model 决定路由，sessionManager 提供会话标识。 */
function fakeContext(cwd: string, modelId?: string): ExtensionToolContext {
  return {
    cwd,
    model: modelId === undefined ? undefined : { id: modelId },
    sessionManager: { getSessionId: () => "session-1" },
  } as unknown as ExtensionToolContext;
}

// ---------------------------------------------------------------------------
// 1. resolveProtocol 优先级
// ---------------------------------------------------------------------------

test("环境变量显式三档：直接采用，不受模型与只读检测影响", () => {
  for (const protocol of ["replace", "replace-recovery", "hashline"] as const) {
    // 模型指向 hashline、白名单又是只读：显式值仍然优先。
    assert.deepEqual(
      resolveProtocol({ envValue: protocol, modelId: "kimi-k3.1-pro", activeTools: ["read", "grep"] }),
      { protocol, reason: "env" },
    );
  }
});

test("环境变量未设置 / 空串 / auto：进入自动路由", () => {
  // 同样的模型与白名单下，三种写法必须给出同一个自动结论。
  const auto = resolveProtocol({ envValue: "auto", modelId: "kimi-k3.1-pro", activeTools: ["read", "edit"] });
  assert.deepEqual(auto, { protocol: "hashline", reason: "model" });
  assert.deepEqual(resolveProtocol({ envValue: undefined, modelId: "kimi-k3.1-pro", activeTools: ["read", "edit"] }), auto);
  assert.deepEqual(resolveProtocol({ envValue: "", modelId: "kimi-k3.1-pro", activeTools: ["read", "edit"] }), auto);
  // 大小写与首尾空白不影响判定。
  assert.deepEqual(resolveProtocol({ envValue: " HASHLine ", modelId: "kimi-k3.1-pro", activeTools: undefined }), {
    protocol: "hashline",
    reason: "env",
  });
});

test("非法环境变量：退回 replace 并标记 invalid-env（警告由 index 打一次）", () => {
  for (const value of ["bogus", "autoo", "replace-recover", "hashline2"]) {
    assert.deepEqual(resolveProtocol({ envValue: value, modelId: "kimi-k3.1-pro", activeTools: ["read", "edit"] }), {
      protocol: "replace",
      reason: "invalid-env",
    });
  }
});

test("模型前缀表：真实 id 归一化后落到预期档位", () => {
  const cases: ReadonlyArray<readonly [string, Protocol]> = [
    ["ollama-cloud/deepseek-v4.1-flash:1017", "replace"],
    ["ollama-cloud/kimi-k3.1-pro", "hashline"],
    ["anthropic/claude-sonnet-4-5", "hashline"],
    ["google/gemini-3-flash", "hashline"],
    ["zhipu/glm-5", "hashline"],
    ["minimax/minimax-m2", "hashline"],
    // 裸名（没有 provider 前缀）同样命中。
    ["kimi-k3.1-pro", "hashline"],
    ["deepseek-chat", "replace"],
    // 大写与首尾空白不影响。
    ["  Ollama-Cloud/Kimi-K3.1-Pro  ", "hashline"],
  ];
  for (const [modelId, protocol] of cases) {
    assert.deepEqual(resolveProtocol({ envValue: "auto", modelId, activeTools: ["read", "edit"] }), {
      protocol,
      reason: "model",
    });
  }
});

test("未覆盖与未知模型：保底 replace", () => {
  for (const modelId of ["unknown-model-xyz", "gpt-5.1", "qwen3-coder", "", undefined]) {
    assert.deepEqual(resolveProtocol({ envValue: undefined, modelId, activeTools: ["read", "edit"] }), {
      protocol: "replace",
      reason: "unknown-model",
    });
  }
  assert.deepEqual(resolveProtocol({ envValue: undefined, modelId: undefined, activeTools: undefined }), {
    protocol: "replace",
    reason: "unknown-model",
  });
});

test("只读白名单：白名单里没有 edit 时 Kimi 也回退 replace", () => {
  assert.deepEqual(
    resolveProtocol({ envValue: "auto", modelId: "kimi-k3.1-pro", activeTools: ["read", "grep", "find", "ls"] }),
    { protocol: "replace", reason: "read-only" },
  );
  // 白名单里只要有 edit 就不算只读。
  assert.deepEqual(
    resolveProtocol({ envValue: "auto", modelId: "kimi-k3.1-pro", activeTools: ["read", "edit"] }),
    { protocol: "hashline", reason: "model" },
  );
  // undefined 表示"未知"，跳过只读判断。
  assert.deepEqual(resolveProtocol({ envValue: "auto", modelId: "kimi-k3.1-pro", activeTools: undefined }), {
    protocol: "hashline",
    reason: "model",
  });
  // 空白名单是"明确没有任何工具"，属于只读。
  assert.deepEqual(resolveProtocol({ envValue: "auto", modelId: "kimi-k3.1-pro", activeTools: [] }), {
    protocol: "replace",
    reason: "read-only",
  });
  // 环境变量显式 hashline 覆盖只读检测。
  assert.deepEqual(
    resolveProtocol({ envValue: "hashline", modelId: "kimi-k3.1-pro", activeTools: ["read", "grep"] }),
    { protocol: "hashline", reason: "env" },
  );
});

test("bareModelId：小写 + 最后一个斜杠之后的裸名", () => {
  assert.equal(bareModelId("ollama-cloud/deepseek-v4.1-flash:1017"), "deepseek-v4.1-flash:1017");
  assert.equal(bareModelId("a/b/Kimi-K3"), "kimi-k3");
  assert.equal(bareModelId("kimi-k3.1-pro"), "kimi-k3.1-pro");
  assert.equal(bareModelId("  KIMI  "), "kimi");
});

test("提示词档位映射：replace 与 replace-recovery 共用 replace 那套", () => {
  assert.equal(promptTierOf("replace"), "replace");
  assert.equal(promptTierOf("replace-recovery"), "replace");
  assert.equal(promptTierOf("hashline"), "hashline");
});

test("describeRouterReason：五种依据都有英文说明", () => {
  const reasons: RouterReason[] = ["env", "invalid-env", "read-only", "model", "unknown-model"];
  const texts = reasons.map((reason) => describeRouterReason(reason));
  for (const [index, text] of texts.entries()) assert.ok(text.length > 0, `reason=${reasons[index]} 没有文案`);
  // 只读与非法值这两条最容易让模型困惑，文案必须点名原因。
  assert.match(describeRouterReason("read-only"), /no `edit`/);
  assert.match(describeRouterReason("invalid-env"), /not a recognized value/);
});

test("readActiveTools：失效的 getter 按未知处理，不让工具调用整体失败", () => {
  assert.deepEqual(readActiveTools(() => ["read", "edit"]), ["read", "edit"]);
  assert.equal(readActiveTools(undefined), undefined);
  // reload 后 pi 对象会 assertActive 抛错，这里必须吞掉。
  assert.equal(
    readActiveTools(() => {
      throw new Error("stale runner");
    }),
    undefined,
  );
  assert.equal(readActiveTools(() => "read" as unknown as readonly string[]), undefined);
  assert.equal(readActiveTools(() => undefined), undefined);
});

test("resolveProtocolNow：读 process.env 并合并调用期白名单", async () => {
  await withEnv("hashline", () => {
    assert.deepEqual(resolveProtocolNow(undefined, () => ["read"]), { protocol: "hashline", reason: "env" });
  });
  await withEnv(undefined, () => {
    assert.deepEqual(resolveProtocolNow("kimi-k3.1-pro", () => ["read", "edit"]), {
      protocol: "hashline",
      reason: "model",
    });
    assert.deepEqual(resolveProtocolNow("kimi-k3.1-pro", () => ["read"]), { protocol: "replace", reason: "read-only" });
  });
});

// ---------------------------------------------------------------------------
// 2. tracker 幂等防抖
// ---------------------------------------------------------------------------

test("tracker：首次同步一定算变化", () => {
  const tracker = createProtocolTracker();
  assert.equal(tracker.snapshot(), undefined);
  assert.deepEqual(tracker.sync({ protocol: "replace", modelId: undefined }), { changed: true, promptTier: "replace" });
  assert.deepEqual(tracker.snapshot(), { protocol: "replace", modelId: undefined, promptTier: "replace" });
});

test("tracker：同档位不重注册（含 replace -> replace-recovery 与换模型）", () => {
  const tracker = createProtocolTracker();
  tracker.sync({ protocol: "replace", modelId: undefined });
  // 同一档位重复同步。
  assert.equal(tracker.sync({ protocol: "replace", modelId: "deepseek-chat" }).changed, false);
  // replace -> replace-recovery：协议名变了，但提示词档位没变，不重注册。
  assert.equal(tracker.sync({ protocol: "replace-recovery", modelId: "deepseek-chat" }).changed, false);
  assert.equal(tracker.snapshot()?.promptTier, "replace");
  // 同档位下反复切模型也不重注册。
  assert.equal(tracker.sync({ protocol: "replace", modelId: "gpt-5.1" }).changed, false);
});

test("tracker：跨档位触发注册，回落也算变化", () => {
  const tracker = createProtocolTracker();
  tracker.sync({ protocol: "replace", modelId: "gpt-5.1" });
  assert.deepEqual(tracker.sync({ protocol: "hashline", modelId: "kimi-k3.1-pro" }), {
    changed: true,
    promptTier: "hashline",
  });
  // hashline 内部重复同步不触发。
  assert.equal(tracker.sync({ protocol: "hashline", modelId: "claude-sonnet-4-5" }).changed, false);
  // hashline -> replace-recovery：跨档位，触发。
  assert.deepEqual(tracker.sync({ protocol: "replace-recovery", modelId: "deepseek-chat" }), {
    changed: true,
    promptTier: "replace",
  });
  assert.deepEqual(tracker.snapshot(), {
    protocol: "replace-recovery",
    modelId: "deepseek-chat",
    promptTier: "replace",
  });
});

// ---------------------------------------------------------------------------
// 3. index.ts：用假 pi 断言热切换
// ---------------------------------------------------------------------------

interface RegisteredTool {
  name: string;
  description?: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters: unknown;
}

interface FakePi {
  api: ExtensionAPI;
  registered: RegisteredTool[];
  definitions: Map<string, RegisteredTool>;
  setActiveToolsCalls: string[][];
  getActiveTools(): string[];
  setWhitelist(names: string[]): void;
  emit(event: "session_start" | "model_select", payload: unknown, ctx?: unknown): void;
}

/**
 * 内置工具名：它们在 runtime 里本来就已"注册即激活"，所以同名覆盖注册不会把名字补进白名单
 * （pi 1.8.0 的 `_refreshToolRegistry()` 只激活 `previousActivatedOnRegistration` 之外的新名字）。
 * 假 pi 复刻这条规则，否则单测就证明不了"重注册不污染白名单"。
 */
const PRE_EXISTING_TOOL_NAMES = new Set(["read", "edit"]);

function createFakePi(activeTools: string[]): FakePi {
  let whitelist = [...activeTools];
  const registered: RegisteredTool[] = [];
  const definitions = new Map<string, RegisteredTool>();
  const setActiveToolsCalls: string[][] = [];
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();

  const api = {
    registerTool: (tool: RegisteredTool) => {
      registered.push(tool);
      definitions.set(tool.name, tool);
      // 只有"全新且不是内置同名"的工具会在注册时被激活，内置名字的覆盖注册不动白名单。
      if (!PRE_EXISTING_TOOL_NAMES.has(tool.name) && !whitelist.includes(tool.name)) whitelist.push(tool.name);
    },
    getActiveTools: () => [...whitelist],
    setActiveTools: (names: string[]) => {
      setActiveToolsCalls.push(names);
      whitelist = [...names];
    },
    on: (event: string, handler: (payload: unknown, ctx: unknown) => unknown) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
  };

  return {
    api: api as unknown as ExtensionAPI,
    registered,
    definitions,
    setActiveToolsCalls,
    getActiveTools: () => [...whitelist],
    setWhitelist: (names) => {
      whitelist = [...names];
    },
    emit: (event, payload, ctx = { model: undefined }) => {
      for (const handler of handlers.get(event) ?? []) handler(payload, ctx);
    },
  };
}

/** 当前注册的工具名序列，便于断言重注册次数。 */
function names(fake: FakePi): string[] {
  return fake.registered.map((tool) => tool.name);
}

test("index：启动注册两个工具，跨档位 model_select 重注册两个", async () => {
  await withEnv(undefined, () => {
    const fake = createFakePi(["read", "edit", "bash"]);
    piEditHashline(fake.api);
    // 启动期没有会话模型 -> 未知模型 -> replace，两个工具都已注册。
    assert.deepEqual(names(fake), ["read", "edit"]);

    // 切到 Kimi：replace -> hashline，跨档位，两个都重注册。
    fake.emit("model_select", { type: "model_select", model: { id: "ollama-cloud/kimi-k3.1-pro" }, source: "set" });
    assert.deepEqual(names(fake), ["read", "edit", "read", "edit"]);

    // 再切到另一个 hashline 模型：同档位，不重注册。
    fake.emit("model_select", { type: "model_select", model: { id: "anthropic/claude-sonnet-4-5" }, source: "cycle" });
    assert.deepEqual(names(fake), ["read", "edit", "read", "edit"]);

    // 切到 DeepSeek：hashline -> replace-recovery，提示词档位回到 replace，跨档位重注册。
    fake.emit("model_select", {
      type: "model_select",
      model: { id: "ollama-cloud/deepseek-v4.1-flash:1017" },
      source: "set",
    });
    assert.deepEqual(names(fake).length, 6);
  });
});

test("index：只读白名单下重注册只覆盖 read，且从不调用 setActiveTools", async () => {
  await withEnv(undefined, () => {
    const fake = createFakePi(["read", "edit", "bash"]);
    piEditHashline(fake.api);
    // 先进入 hashline 档，让后面的档位变化真的发生。
    fake.emit("model_select", { type: "model_select", model: { id: "kimi-k3.1-pro" }, source: "set" });
    assert.deepEqual(names(fake), ["read", "edit", "read", "edit"]);

    // 用户把白名单收成只读：此时 edit 不在其中，重注册不应再注册 edit。
    fake.setWhitelist(["read", "grep", "find", "ls"]);
    fake.emit("model_select", { type: "model_select", model: { id: "kimi-k3.1-pro" }, source: "set" });
    assert.deepEqual(names(fake).slice(4), ["read"]);

    // 重注册绝不改白名单：一次 setActiveTools 都不许有。
    assert.deepEqual(fake.setActiveToolsCalls, []);
    assert.deepEqual(fake.getActiveTools(), ["read", "grep", "find", "ls"]);
  });
});

test("index：启动时白名单只读，注册 edit 覆盖也不会把它加进白名单", async () => {
  await withEnv(undefined, () => {
    const fake = createFakePi(["read", "grep", "find", "ls"]);
    piEditHashline(fake.api);
    // 两个工具都注册了（否则 replace 档的透传也生效不了），但白名单原样不动。
    assert.deepEqual(names(fake), ["read", "edit"]);
    assert.deepEqual(fake.getActiveTools(), ["read", "grep", "find", "ls"]);
    assert.deepEqual(fake.setActiveToolsCalls, []);
    // 只读会话路由到 replace：read 的提示词不提锚点。
    assert.equal(/line:hash/.test(fake.definitions.get("read")?.promptSnippet ?? ""), false);
  });
});

test("index：session_start 用 ctx.model 初始化档位（会话恢复也走这条路）", async () => {
  await withEnv(undefined, () => {
    const fake = createFakePi(["read", "edit"]);
    piEditHashline(fake.api);
    // 启动期先按未知模型注册一次。
    assert.deepEqual(names(fake), ["read", "edit"]);
    // 会话恢复：不依赖 source 语义，只认 ctx.model。
    fake.emit(
      "session_start",
      { type: "session_start", reason: "resume" },
      { model: { id: "ollama-cloud/kimi-k3.1-pro" } },
    );
    assert.deepEqual(names(fake), ["read", "edit", "read", "edit"]);
    // 恢复后已经是对应档位，重复的 session_start 不再注册。
    fake.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      { model: { id: "ollama-cloud/kimi-k3.1-pro" } },
    );
    assert.equal(names(fake).length, 4);
  });
});

test("index：注册的提示词与描述跟随档位", async () => {
  await withEnv("hashline", () => {
    const fake = createFakePi(["read", "edit"]);
    piEditHashline(fake.api);
    assert.match(fake.definitions.get("edit")?.promptSnippet ?? "", /anchorEdits/);
    assert.match(fake.definitions.get("read")?.promptSnippet ?? "", /line:3-hex-hash/);
  });
  await withEnv("replace", () => {
    const fake = createFakePi(["read", "edit"]);
    piEditHashline(fake.api);
    // replace 档的提示词一个字都不提锚点，否则模型会去编造 read 没打印的前缀。
    assert.equal(/anchorEdits/.test(fake.definitions.get("edit")?.promptSnippet ?? ""), false);
    assert.equal(/line:hash/.test(fake.definitions.get("read")?.promptSnippet ?? ""), false);
  });
});

test("index：非法环境变量只打一条中文警告，切模型也不重复", async () => {
  const writes: string[] = [];
  const originalWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    writes.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    // 每个测试文件一个进程，这个模块级开关只在这条用例里被触发。
    await withEnv("bogus-protocol", () => {
      const fake = createFakePi(["read", "edit"]);
      piEditHashline(fake.api);
      fake.emit("model_select", { type: "model_select", model: { id: "kimi-k3.1-pro" }, source: "set" });
      fake.emit("session_start", { type: "session_start", reason: "startup" }, { model: { id: "kimi-k3.1-pro" } });
    });
    const warnings = writes.filter((line) => line.includes("PI_EDIT_PROTOCOL"));
    assert.equal(warnings.length, 1, `警告应只有一条，实际：${warnings.join("")}`);
    assert.match(warnings[0], /不是合法取值/);
    // 非法值退回 replace，不做自动路由。
    assert.match(warnings[0], /按 replace 处理/);
    assert.match(warnings[0], /不做按模型自动路由/);
  } finally {
    process.stderr.write = originalWrite;
  }
});

// ---------------------------------------------------------------------------
// 4. execute 期实时路由
// ---------------------------------------------------------------------------

/** 跑一次 read，返回文本。whitelist 为 undefined 时不提供白名单钩子。 */
async function readText(
  dir: string,
  modelId: string | undefined,
  whitelist: readonly string[] | undefined,
  fileName = "sample.txt",
): Promise<string> {
  const tool = createHashlineReadDefinition(dir, { getActiveTools: whitelist ? () => whitelist : undefined });
  const result = await tool.execute("call-1", { path: fileName }, undefined, undefined, fakeContext(dir, modelId));
  return result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

test("read 实时路由：只有 hashline 档注入锚点，其余逐字节透传", async () => {
  const body = "alpha\nbeta\n";
  await withEnv(undefined, async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, "sample.txt"), body, "utf-8");
      const full = ["read", "edit"];
      // Kimi -> hashline：带前缀。
      assert.match(await readText(dir, "kimi-k3.1-pro", full), new RegExp(`^1:${lineHash("alpha")}\\|alpha$`, "m"));
      // DeepSeek -> replace-recovery：零输入税，与内置逐字节一致。
      assert.equal(await readText(dir, "deepseek-v4.1-flash", full), body);
      // 未知模型 -> replace。
      assert.equal(await readText(dir, "gpt-5.1", full), body);
      assert.equal(await readText(dir, undefined, full), body);
      // 同一模型但白名单只读：仍然透传。
      assert.equal(await readText(dir, "kimi-k3.1-pro", ["read", "grep"]), body);
    });
  });
});

test("read 实时路由：环境变量强制档位压过模型", async () => {
  const body = "alpha\n";
  await withEnv("replace", async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, "sample.txt"), body, "utf-8");
      // Kimi 本来该走 hashline，但环境变量强制 replace。
      assert.equal(await readText(dir, "kimi-k3.1-pro", ["read", "edit"]), body);
    });
  });
  await withEnv("hashline", async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, "sample.txt"), body, "utf-8");
      // 只读白名单本来该走 replace，但环境变量强制 hashline。
      assert.match(await readText(dir, "gpt-5.1", ["read"]), new RegExp(`^1:${lineHash("alpha")}\\|alpha$`, "m"));
    });
  });
});

/** 跑一次 edit，返回成功文本。 */
async function runEdit(dir: string, modelId: string | undefined, input: Record<string, unknown>): Promise<string> {
  const tool = createHashlineEditDefinition(dir);
  const result = await tool.execute(
    "call-1",
    { path: "target.ts", ...input } as never,
    undefined,
    undefined,
    fakeContext(dir, modelId),
  );
  return result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

/** 跑一次 edit 并返回错误文本。 */
async function runEditError(dir: string, modelId: string | undefined, input: Record<string, unknown>): Promise<string> {
  try {
    await runEdit(dir, modelId, input);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("预期抛错，但调用成功了");
}

const ANCHOR_DOC = "alpha\nbeta\ngamma\n";

test("edit 实时路由：replace-recovery 下 anchorEdits 仍可用，replace 档明确拒绝", async () => {
  await withEnv(undefined, async () => {
    await withTempDir(async (dir) => {
      // replace-recovery 档（用 env 显式指定，DeepSeek 默认已改成 replace）：
      // read 不给锚点，但手写锚点仍走 L0/L1/L4。
      process.env.PI_EDIT_PROTOCOL = "replace-recovery";
      await writeFile(join(dir, "target.ts"), ANCHOR_DOC, "utf-8");
      const text = await runEdit(dir, "deepseek-v4.1-flash", {
        anchorEdits: [{ op: "replace_range", startAnchor: `2:${lineHash("beta")}`, newText: "BETA" }],
      });
      delete process.env.PI_EDIT_PROTOCOL;
      assert.match(text, /using anchors/);
      assert.equal(await readFile(join(dir, "target.ts"), "utf-8"), "alpha\nBETA\ngamma\n");

      // 未知模型 -> replace：锚点被拒，报错里要写清依据。
      await writeFile(join(dir, "target.ts"), ANCHOR_DOC, "utf-8");
      const message = await runEditError(dir, "gpt-5.1", {
        anchorEdits: [{ op: "replace_range", startAnchor: `2:${lineHash("beta")}`, newText: "BETA" }],
      });
      assert.match(message, /`anchorEdits` is not available/);
      assert.match(message, /no model route matches the current model/);
      // 拒绝时不许写盘。
      assert.equal(await readFile(join(dir, "target.ts"), "utf-8"), ANCHOR_DOC);
      // 同一档位下 edits 仍然可用（兼容路径）。
      assert.match(await runEdit(dir, "gpt-5.1", { edits: [{ oldText: "beta", newText: "BETA" }] }), /Successfully/);
    });
  });
});

test("edit 实时路由：同一个实例中途切模型，行为立刻跟着变", async () => {
  await withEnv(undefined, async () => {
    await withTempDir(async (dir) => {
      const tool = createHashlineEditDefinition(dir);
      const input = {
        path: "target.ts",
        anchorEdits: [{ op: "replace_range", startAnchor: `2:${lineHash("beta")}`, newText: "BETA" }],
      };
      await writeFile(join(dir, "target.ts"), ANCHOR_DOC, "utf-8");
      // 先用未知模型（replace）调用：拒绝。
      await assert.rejects(
        tool.execute("call-1", input as never, undefined, undefined, fakeContext(dir, "gpt-5.1")),
        /is not available/,
      );
      // 同一个定义换成 Kimi：立即接受，不需要重新注册。
      await assert.doesNotReject(
        tool.execute("call-2", input as never, undefined, undefined, fakeContext(dir, "kimi-k3.1-pro")),
      );
      assert.equal(await readFile(join(dir, "target.ts"), "utf-8"), "alpha\nBETA\ngamma\n");
    });
  });
});

test("edit 的 Schema 与描述按提示词档位裁剪：只有 hashline 暴露 anchorEdits", () => {
  const build = (protocol: Protocol) =>
    createHashlineEditDefinition(".", { protocol, getActiveTools: () => undefined });
  const replaceTool = build("replace");
  const recoveryTool = build("replace-recovery");
  const hashTool = build("hashline");

  // 非 hashline 档：Schema 只有内置兼容的 { path, edits }，描述与 JSON 里都不出现 anchorEdits。
  for (const [label, tool] of [["replace", replaceTool], ["replace-recovery", recoveryTool]] as const) {
    const schemaText = JSON.stringify(tool.parameters);
    assert.ok(!schemaText.includes("anchorEdits"), `${label} 档的 Schema 不应包含 anchorEdits`);
    assert.ok(!schemaText.includes("line:hash"), `${label} 档的 Schema 不应提到 line:hash`);
    assert.ok(!tool.description.includes("anchorEdits"), `${label} 档的描述不应包含 anchorEdits`);
    const properties = Object.keys((JSON.parse(schemaText) as { properties: Record<string, unknown> }).properties);
    assert.deepEqual(properties.sort(), ["edits", "path"], `${label} 档只声明 path 与 edits`);
  }
  // 两档描述仍有区别：replace-recovery 说明恢复链，replace 与内置一致。
  assert.match(recoveryTool.description, /deterministic recovery chain/);
  assert.doesNotMatch(recoveryTool.description, /anchorEdits|line:hash/);

  // hashline 档：双模超集。
  const hashSchema = JSON.parse(JSON.stringify(hashTool.parameters)) as { properties: Record<string, unknown> };
  assert.deepEqual(Object.keys(hashSchema.properties).sort(), ["anchorEdits", "edits", "path"]);
  assert.match(hashTool.description, /anchorEdits/);
});

test("hashline <-> replace-recovery 切换时重注册，Schema 同步换档", async () => {
  await withEnv("hashline", () => {
    const fake = createFakePi(["read", "edit", "bash"]);
    piEditHashline(fake.api);
    const editParams = (): string => {
      const tool = fake.definitions.get("edit");
      assert.ok(tool, "edit 必须已注册");
      return JSON.stringify(tool.parameters);
    };
    assert.ok(editParams().includes("anchorEdits"), "hashline 档注册的双模 Schema 应带 anchorEdits");

    // 切到 replace-recovery：同一提示词档位之外，Schema 也要换掉（这是本次修复的核心）。
    process.env.PI_EDIT_PROTOCOL = "replace-recovery";
    fake.emit("model_select", { model: { id: "ollama-cloud/deepseek-v4.1-flash:1017" } });
    assert.ok(!editParams().includes("anchorEdits"), "replace-recovery 档的 Schema 不应包含 anchorEdits");
    assert.ok(!(fake.definitions.get("edit")?.description ?? "").includes("anchorEdits"));

    // 切回 hashline：双模 Schema 恢复。
    process.env.PI_EDIT_PROTOCOL = "hashline";
    fake.emit("model_select", { model: { id: "ollama-cloud/kimi-k3.1-pro" } });
    assert.ok(editParams().includes("anchorEdits"), "切回 hashline 后 Schema 必须恢复双模");
  });
});

test("resolveProtocol 与 describeRouterReason 组合：每种档位都能说出依据", () => {
  const decisions: RouteDecision[] = [
    resolveProtocol({ envValue: "hashline", modelId: "kimi-k3.1-pro", activeTools: undefined }),
    resolveProtocol({ envValue: "bogus", modelId: "kimi-k3.1-pro", activeTools: undefined }),
    resolveProtocol({ envValue: "auto", modelId: "kimi-k3.1-pro", activeTools: ["read"] }),
    resolveProtocol({ envValue: "auto", modelId: "kimi-k3.1-pro", activeTools: undefined }),
    resolveProtocol({ envValue: "auto", modelId: "gpt-5.1", activeTools: undefined }),
  ];
  assert.deepEqual(
    decisions.map((decision) => decision.reason),
    ["env", "invalid-env", "read-only", "model", "unknown-model"],
  );
  for (const decision of decisions) assert.ok(describeRouterReason(decision.reason).length > 0);
});
