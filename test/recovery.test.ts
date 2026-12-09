/**
 * Stage 2 单测：恢复链（L0/L1/L3/L4）、软熔断与三档协议开关。
 *
 * 覆盖四类断言：
 * 1) 锚点恢复：L1 正/负偏移、窗口边界、多候选拒绝、多操作混合、偏移后重叠与倒置；
 * 2) 文本恢复：L3a 前缀清洗、L3b 行尾空白、L3c 相似度与领先阈值、全败进 L4；
 * 3) 软熔断：第 1 次不提 `edits`、第 2 次追加引导、成功清零、任何时刻不硬拦 `edits`；
 * 4) 三档开关：replace 透传、replace-recovery 零输入税、hashline 注入锚点、非法值降级警告。
 *
 * 断言尽量用"按当前文件现算的锚点"与字面量结果对照，不复用实现的中间结论。
 */

import { strict as assert } from "node:assert";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { createEditToolDefinition, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import {
  breakerKey,
  mismatchCount,
  noteMismatch,
  noteSuccess,
  resetBreakerState,
  resolveSessionId,
} from "../src/circuit-breaker.ts";
import { createHashlineEditDefinition } from "../src/edit-tool.ts";
import { decodeFile, lineHash, splitLines } from "../src/hash.ts";
import { createHashlineReadDefinition } from "../src/read-tool.ts";
import { formatSnapshot, L1_WINDOW_LINES, L4_RADIUS_LINES } from "../src/recovery-hash.ts";
import { hasExactTextPlan, L3C_MIN_LEAD, L3C_MIN_SIMILARITY } from "../src/recovery-replace.ts";

// ---------------------------------------------------------------------------
// 辅助
// ---------------------------------------------------------------------------

// Stage 3 起未设置 `PI_EDIT_PROTOCOL` 走自动路由（模型未知 -> replace），
// 本文件的用例默认在 hashline 档上跑；需要别的档位时用 withProtocol 单独覆盖。
let savedProtocol: string | undefined;
before(() => {
  savedProtocol = process.env.PI_EDIT_PROTOCOL;
  process.env.PI_EDIT_PROTOCOL = "hashline";
});
after(() => {
  if (savedProtocol === undefined) delete process.env.PI_EDIT_PROTOCOL;
  else process.env.PI_EDIT_PROTOCOL = savedProtocol;
});

beforeEach(() => {
  resetBreakerState();
});

/** 假的调用上下文：cwd 决定相对路径基准，sessionManager 提供会话标识。 */
function fakeContext(cwd: string, sessionId = "session-1"): ExtensionToolContext {
  return { cwd, sessionManager: { getSessionId: () => sessionId } } as unknown as ExtensionToolContext;
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "hashline-recovery-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** 跑一次 edit 并返回成功文本（写盘后从文件读回内容一并给出）。 */
async function runEditResult(
  initialText: string,
  input: Record<string, unknown>,
  sessionId = "session-1",
): Promise<{ text: string; file: string }> {
  return withTempDir(async (dir) => {
    await writeFile(join(dir, "target.ts"), initialText, "utf-8");
    const called = await callEdit(dir, input, sessionId);
    return { text: called.text, file: await readFile(join(dir, "target.ts"), "utf-8") };
  });
}

/** 在已存在的临时目录里调一次 edit，返回成功文本。 */
async function callEdit(
  dir: string,
  input: Record<string, unknown>,
  sessionId = "session-1",
): Promise<{ text: string }> {
  const result = await createHashlineEditDefinition().execute(
    "call-1",
    { path: "target.ts", ...input } as never,
    undefined,
    undefined,
    fakeContext(dir, sessionId),
  );
  return { text: result.content.map((block) => (block.type === "text" ? block.text : "")).join("") };
}

/** 在已存在的临时目录里调一次 edit，断言抛错并返回错误文本。 */
async function callEditError(dir: string, input: Record<string, unknown>, sessionId = "session-1"): Promise<string> {
  try {
    await callEdit(dir, input, sessionId);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("预期抛错，但调用成功了");
}

/** 跑一次 edit，断言抛错并返回错误文本；同时校验文件没有被写。 */
async function runEditError(
  initialText: string,
  input: Record<string, unknown>,
  sessionId = "session-1",
): Promise<string> {
  return withTempDir(async (dir) => {
    await writeFile(join(dir, "target.ts"), initialText, "utf-8");
    let message: string | undefined;
    try {
      await createHashlineEditDefinition().execute(
        "call-1",
        { path: "target.ts", ...input } as never,
        undefined,
        undefined,
        fakeContext(dir, sessionId),
      );
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    assert.notEqual(message, undefined, "预期抛错，但调用成功了");
    // 任何恢复失败都不许留下半成品文件。
    assert.equal(await readFile(join(dir, "target.ts"), "utf-8"), initialText);
    return message as string;
  });
}

/** 按行号取锚点：`行号:lineHash(该行)`，基于给定文本（模拟调用方读到的那一版）。 */
function anchorOf(text: string, line: number): string {
  const lines = splitLines(decodeFile(text).text);
  const value = lines[line - 1];
  assert.notEqual(value, undefined, `第 ${line} 行不存在，测试用例写错了`);
  return `${line}:${lineHash(value)}`;
}

/** 找一个当前文件里没出现过的哈希，用来构造必然失配的锚点。 */
function unusedHash(text: string): string {
  const used = new Set(splitLines(decodeFile(text).text).map((line) => lineHash(line)));
  for (let value = 0; value < 0x1000; value += 1) {
    const hex = value.toString(16).padStart(3, "0");
    if (!used.has(hex)) return hex;
  }
  throw new Error("这个文件用满了全部 3 位哈希，测试无法构造失配锚点");
}

/** 现算的文件快照行，用来对照报错里的 ±3 行。 */
function snapshotLines(text: string, from: number, to: number): string[] {
  const lines = splitLines(decodeFile(text).text);
  const rendered: string[] = [];
  for (let line = from; line <= to; line += 1) {
    rendered.push(`${line}:${lineHash(lines[line - 1])}|${lines[line - 1]}`);
  }
  return rendered;
}

/** `replace-recovery` 档的 L4 快照：纯行号 + 竖线，不含哈希。 */
function plainSnapshotLines(text: string, from: number, to: number): string[] {
  const lines = splitLines(decodeFile(text).text);
  const width = String(to).length;
  const rendered: string[] = [];
  for (let line = from; line <= to; line += 1) {
    rendered.push(`  ${String(line).padStart(width, " ")} | ${lines[line - 1]}`);
  }
  return rendered;
}

/** 在指定协议档位下跑一段逻辑，结束后恢复环境变量。 */
async function withProtocol<T>(mode: string | undefined, fn: () => Promise<T>): Promise<T> {
  const saved = process.env.PI_EDIT_PROTOCOL;
  if (mode === undefined) delete process.env.PI_EDIT_PROTOCOL;
  else process.env.PI_EDIT_PROTOCOL = mode;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.PI_EDIT_PROTOCOL;
    else process.env.PI_EDIT_PROTOCOL = saved;
  }
}

/** 24 行互不相同的正文，行内内容唯一，锚点不会互相撞哈希。 */
function numberedDoc(count: number, prefix = "line"): string {
  return `${Array.from({ length: count }, (_, index) => `${prefix}-${String(index + 1).padStart(2, "0")} body`).join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// 1. 锚点恢复：L1 窗口
// ---------------------------------------------------------------------------

test("L1 正偏移：目标行下移一行，窗口内唯一命中后自动换算锚点", async () => {
  const base = "a1\na2\na3\na4\na5\n";
  // 磁盘上比调用方读到的那一版多了一行（例如别的工具在文件头插了一行）。
  const disk = "x0\na1\na2\na3\na4\na5\n";
  const stale = anchorOf(base, 3);
  const result = await runEditResult(disk, {
    anchorEdits: [{ op: "replace_range", startAnchor: stale, newText: "A3" }],
  });
  assert.equal(result.file, "x0\na1\na2\nA3\na4\na5\n");
  // 命中后必须附注偏移，模型才知道行号变了。
  assert.match(result.text, new RegExp(`anchor shifted: ${stale}->4:${lineHash("a3")}`));
});

test("L1 负偏移：目标行上移一行", async () => {
  const base = "a1\na2\na3\na4\na5\n";
  const disk = "a2\na3\na4\na5\n";
  const result = await runEditResult(disk, {
    anchorEdits: [{ op: "replace_range", startAnchor: anchorOf(base, 4), newText: "A4" }],
  });
  assert.equal(result.file, "a2\na3\nA4\na5\n");
  assert.match(result.text, new RegExp(`anchor shifted: 4:${lineHash("a4")}->3:${lineHash("a4")}`));
});

test("L1 偏移 10 行（窗口内）与恰好 12 行边界都唯一命中", async () => {
  const base = numberedDoc(24);
  for (const inserted of [10, L1_WINDOW_LINES]) {
    const extra = Array.from({ length: inserted }, (_, index) => `extra-${inserted}-${index}`);
    const disk = `${extra.join("\n")}\n${base}`;
    const result = await runEditResult(disk, {
      anchorEdits: [{ op: "replace_range", startAnchor: anchorOf(base, 3), newText: "REPLACED" }],
    });
    const target = 3 + inserted;
    assert.match(result.text, new RegExp(`anchor shifted: 3:${lineHash("line-03 body")}->${target}:`));
    assert.equal(splitLines(decodeFile(result.file).text)[target - 1], "REPLACED");
  }
});

test("L1 超出 ±12 行窗口：拒绝写盘并给出 ±3 行最新快照", async () => {
  const base = numberedDoc(24);
  const extra = Array.from({ length: L1_WINDOW_LINES + 1 }, (_, index) => `extra-${index}`);
  const disk = `${extra.join("\n")}\n${base}`;
  const stale = anchorOf(base, 3);
  const message = await runEditError(disk, {
    anchorEdits: [{ op: "replace_range", startAnchor: stale, newText: "REPLACED" }],
  });
  assert.match(message, /does not match line 3/);
  assert.match(message, /no other line within ±12 lines/);
  // ±3 行快照必须与文件当前内容一致（行号 + 哈希 + 文本）。
  for (const line of snapshotLines(disk, 1, 6)) assert.ok(message.includes(line), `缺少快照行 ${line}`);
});

test("L1 窗口内同哈希多候选：拒绝猜测并列出全部候选行", async () => {
  const disk = "u1\nDUP\nDUP\nu2\nu3\n";
  const hash = lineHash("DUP");
  const message = await runEditError(disk, {
    anchorEdits: [{ op: "replace_range", startAnchor: `1:${hash}`, newText: "X" }],
  });
  assert.match(message, /appears 2 times within ±12 lines of it \(lines 2, 3\)/);
  assert.match(message, /ambiguous/);
  // 多候选时必须把窗口内全部候选行原文列出来。
  assert.ok(message.includes(`2:${hash}|DUP`));
  assert.ok(message.includes(`3:${hash}|DUP`));
});

test("L1 同样适用于 insert_after 的锚点", async () => {
  const base = "a1\na2\na3\n";
  const disk = "x0\na1\na2\na3\n";
  const result = await runEditResult(disk, {
    anchorEdits: [{ op: "insert_after", anchor: anchorOf(base, 2), newText: "INSERTED" }],
  });
  assert.equal(result.file, "x0\na1\na2\nINSERTED\na3\n");
  assert.match(result.text, /anchor shifted: 2:/);
});

// ---------------------------------------------------------------------------
// 2. 锚点恢复：多操作、重叠、倒置、L4 快照
// ---------------------------------------------------------------------------

test("多操作混合：1 条 L0 + 1 条 L1 一次原子应用", async () => {
  const base = "a1\na2\na3\na4\na5\na6\n";
  const disk = "x0\na1\na2\na3\na4\na5\na6\n";
  const result = await runEditResult(disk, {
    anchorEdits: [
      { op: "replace_range", startAnchor: anchorOf(disk, 1), newText: "X0" },
      { op: "replace_range", startAnchor: anchorOf(base, 5), newText: "A5" },
    ],
  });
  assert.equal(result.file, "X0\na1\na2\na3\na4\nA5\na6\n");
  // 只有 L1 那条记偏移。
  const shifts = result.text.match(/anchor shifted:/g) ?? [];
  assert.equal(shifts.length, 1);
});

test("偏移后区间重叠：整次拒绝且不写盘", async () => {
  const disk = "a1\na2\na3\na4\na5\na6\n";
  const message = await runEditError(disk, {
    anchorEdits: [
      // L0：覆盖 2-3 行
      { op: "replace_range", startAnchor: anchorOf(disk, 2), endAnchor: anchorOf(disk, 3), newText: "mid" },
      // L1：起点 1 -> 3、终点 5 -> 4，换算后覆盖 3-4 行，与上面重叠
      { op: "replace_range", startAnchor: `1:${lineHash("a3")}`, endAnchor: `5:${lineHash("a4")}`, newText: "other" },
    ],
  });
  assert.match(message, /overlaps/);
});

test("偏移后区间倒置：start 被推到 end 之后时拒绝", async () => {
  const disk = "a1\na2\na3\na4\na5\na6\n";
  const message = await runEditError(disk, {
    anchorEdits: [
      { op: "replace_range", startAnchor: `2:${lineHash("a5")}`, endAnchor: anchorOf(disk, 4), newText: "X" },
    ],
  });
  assert.match(message, /resolved to line 5, but the range's end anchor resolved to line 4/);
  assert.match(message, /nothing was written/);
});

test("L4 快照：行号与哈希必须与文件当前内容一致", async () => {
  const disk = numberedDoc(24);
  const hash = unusedHash(disk);
  const message = await runEditError(disk, {
    anchorEdits: [{ op: "replace_range", startAnchor: `10:${hash}`, newText: "X" }],
  });
  assert.match(message, new RegExp(`"10:${hash}" does not match line 10`));
  // 目标行前后各 3 行，共 7 行。
  for (const line of snapshotLines(disk, 10 - L4_RADIUS_LINES, 10 + L4_RADIUS_LINES)) {
    assert.ok(message.includes(line), `缺少快照行 ${line}`);
  }
  assert.ok(!message.includes(`${7 - 1}:`), "快照不能越出 ±3 行");
});

test("锚点越界：目标行超过文件行数时单独报 beyond the end", async () => {
  const disk = "a1\na2\na3\na4\n";
  const hash = unusedHash(disk);
  const message = await runEditError(disk, {
    anchorEdits: [{ op: "replace_range", startAnchor: `9:${hash}`, newText: "X" }],
  });
  assert.match(message, /is beyond the end of the file, which has 4 line\(s\)/);
});

test("insert_after 与 endAnchor 失配各自指名出错字段", async () => {
  const disk = "a1\na2\na3\na4\n";
  const hash = unusedHash(disk);
  const insertMessage = await runEditError(disk, {
    anchorEdits: [{ op: "insert_after", anchor: `2:${hash}`, newText: "X" }],
  });
  assert.match(insertMessage, new RegExp(`anchorEdits\\[0\\]\\.anchor "2:${hash}"`));

  const endMessage = await runEditError(disk, {
    anchorEdits: [
      { op: "replace_range", startAnchor: anchorOf(disk, 1), endAnchor: `3:${hash}`, newText: "X" },
    ],
  });
  assert.match(endMessage, new RegExp(`anchorEdits\\[0\\]\\.endAnchor "3:${hash}"`));
});

test("formatSnapshot：边界与空文件", () => {
  const doc = numberedDoc(24);
  const lines = splitLines(decodeFile(doc).text);
  // 靠近文件头时只取存在的行。
  assert.deepEqual(
    formatSnapshot(lines, 1).split("\n"),
    lines.slice(0, 4).map((line, index) => `  ${index + 1}:${lineHash(line)}|${line}`),
  );
  // 中间位置正好 7 行。
  assert.equal(formatSnapshot(lines, 12).split("\n").length, 7);
  assert.equal(formatSnapshot([], 3), "  (the file has no lines)");
});

// ---------------------------------------------------------------------------
// 3. 软熔断
// ---------------------------------------------------------------------------

test("软熔断：第 1 次失配不提 edits，第 2 次追加熔断引导", async () => {
  const disk = numberedDoc(12);
  const hash = unusedHash(disk);
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "target.ts"), disk, "utf-8");
    const bad = { anchorEdits: [{ op: "replace_range", startAnchor: `4:${hash}`, newText: "X" }] };
    const first = await callEditError(dir, bad);
    // 第一次失配：要求照抄快照重试，明确不提 edits（L1 已经在报错前试过）。
    assert.match(first, /copy them into `anchorEdits` and retry directly/);
    assert.match(first, /no need to re-read the file/);
    assert.equal(/edits/.test(first), false, `第一次失配的报错不应出现 edits：${first}`);

    const second = await callEditError(dir, bad);
    assert.match(second, /missed its anchors 2 times in a row/);
    assert.match(second, /switch to `edits`/);
    assert.match(second, /re-read just the target range/);
  });
});

test("软熔断：任一编辑成功即清零连续失配计数", async () => {
  const disk = numberedDoc(12);
  const hash = unusedHash(disk);
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "target.ts"), disk, "utf-8");
    await callEditError(dir, { anchorEdits: [{ op: "replace_range", startAnchor: `4:${hash}`, newText: "X" }] });
    await callEdit(dir, { anchorEdits: [{ op: "replace_range", startAnchor: anchorOf(disk, 4), newText: "OK" }] });
    const after = await callEditError(dir, {
      anchorEdits: [{ op: "replace_range", startAnchor: `4:${hash}`, newText: "X" }],
    });
    assert.equal(/missed its anchors/.test(after), false, `成功编辑后计数应清零：${after}`);
  });
});

test("文本恢复失败不推高锚点熔断计数", async () => {
  const disk = "const a = 1;\nconst b = 2;\n";
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "target.ts"), disk, "utf-8");
    await callEditError(dir, { edits: [{ oldText: "zzz unrelated text", newText: "x" }] });
    const first = await callEditError(dir, {
      anchorEdits: [{ op: "replace_range", startAnchor: `1:${unusedHash(disk)}`, newText: "x" }],
    });
    // 引导文案说的是"N 次锚点失配"，所以文本恢复失败不能算进去。
    assert.equal(/missed its anchors/.test(first), false, first);
  });
});

test("软熔断不硬阻断：连续失配后 edits 仍能正常写入", async () => {
  const disk = numberedDoc(12);
  const hash = unusedHash(disk);
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "target.ts"), disk, "utf-8");
    for (let i = 0; i < 3; i += 1) {
      await callEditError(dir, { anchorEdits: [{ op: "replace_range", startAnchor: `4:${hash}`, newText: "X" }] });
    }
    await callEdit(dir, { edits: [{ oldText: "line-04 body", newText: "EDITED" }] });
    const file = await readFile(join(dir, "target.ts"), "utf-8");
    assert.equal(splitLines(decodeFile(file).text)[3], "EDITED");
  });
});

test("软熔断计数按 (sessionId, realpath) 隔离", async () => {
  const keyA = breakerKey("session-a", "/tmp/shared.ts");
  const keyB = breakerKey("session-b", "/tmp/shared.ts");
  assert.notEqual(keyA, keyB);
  assert.equal(noteMismatch(keyA), 1);
  assert.equal(noteMismatch(keyA), 2);
  assert.equal(mismatchCount(keyA), 2);
  assert.equal(mismatchCount(keyB), 0);
  noteSuccess(keyA);
  assert.equal(mismatchCount(keyA), 0);
});

test("sessionId：优先取 ctx.sessionManager.getSessionId()，缺失时退回扩展实例 id", () => {
  assert.equal(resolveSessionId(fakeContext("/tmp", "session-abc")), "session-abc");
  const withoutSession = { cwd: "/tmp" } as unknown as ExtensionToolContext;
  const fallback = resolveSessionId(withoutSession);
  assert.match(fallback, /^extension-instance-\d+$/);
  // 同一进程内兜底 id 稳定，等价于"进程级 key + realpath"。
  assert.equal(resolveSessionId(undefined), fallback);
  // sessionManager 不可用的实现（旧版本或直接调用）也不能抛错。
  const throwing = {
    cwd: "/tmp",
    sessionManager: {
      getSessionId: () => {
        throw new Error("no session");
      },
    },
  } as unknown as ExtensionToolContext;
  assert.equal(resolveSessionId(throwing), fallback);
});

// ---------------------------------------------------------------------------
// 4. L3 恢复：L3a / L3b
// ---------------------------------------------------------------------------

test("L3a：oldText 误抄 行号:hash| 前缀时剥离前缀后命中", async () => {
  const doc = "function alpha() {\n  return 1;\n}\n";
  const copied = splitLines(decodeFile(doc).text)
    .map((line, index) => `${index + 1}:${lineHash(line)}|${line}`)
    .join("\n");
  const result = await runEditResult(doc, {
    edits: [{ oldText: copied, newText: "function alpha() {\n  return 2;\n}" }],
  });
  assert.equal(result.file, "function alpha() {\n  return 2;\n}\n");
  assert.match(result.text, /recovered via L3a \(anchor prefix stripped\) at lines 1-3/);
});

test("L3b：行尾空白差异归一后命中，且吞掉的尾随空白不会残留", async () => {
  const doc = "value = 1;   \nnext = 2;\n";
  const result = await runEditResult(doc, {
    edits: [{ oldText: "value = 1;\nnext = 2;", newText: "value = 10;\nnext = 2;" }],
  });
  assert.equal(result.file, "value = 10;\nnext = 2;\n");
  assert.match(result.text, /recovered via L3b \(trailing whitespace normalized\)/);
});

test("L3b 保留前导缩进：只抹平尾随空白，不吞缩进差异", async () => {
  const doc = "    value = 1;   \nnext = 2;\n";
  const result = await runEditResult(doc, {
    edits: [{ oldText: "    value = 1;\nnext = 2;", newText: "    value = 10;\nnext = 2;" }],
  });
  // 前导 4 空格原样保留，尾随 3 空格随区间一起被替换掉。
  assert.equal(result.file, "    value = 10;\nnext = 2;\n");
  assert.match(result.text, /recovered via L3b \(trailing whitespace normalized\)/);
});

test("L3b 与 L3c 都不吞前导缩进：首行缩进多出时拒绝并给出快照", async () => {
  // oldText 比文件多两格缩进：既不是尾随空白差异，也不是首行缩进一致的行块。
  const doc = "  indented line\nother line\n";
  const message = await runEditError(doc, {
    edits: [{ oldText: "    indented line\nother line", newText: "changed" }],
  });
  assert.match(message, /no unique match/);
  for (const line of plainSnapshotLines(doc, 1, 2)) assert.ok(message.includes(line), `缺少快照行 ${line}`);
  // replace-recovery 档绝不能向模型泄露 `行号:hash|` 锚点格式。
  assert.doesNotMatch(message, /\d+:[0-9a-f]{3}\|/);
});

// ---------------------------------------------------------------------------
// 5. L3 恢复：L3c 相似度阈值
// ---------------------------------------------------------------------------

test(`L3c：相似度 >= ${L3C_MIN_SIMILARITY} 且领先 >= ${L3C_MIN_LEAD} 时命中`, async () => {
  const doc = "const items = [];\nconst total = items.reduce(suma);\nexport { total };\n";
  const result = await runEditResult(doc, {
    edits: [{ oldText: "const total = items.reduce(sumx);", newText: "const total = items.reduce(sum);" }],
  });
  assert.equal(result.file, "const items = [];\nconst total = items.reduce(sum);\nexport { total };\n");
  assert.match(result.text, /recovered via L3c \(line fuzzy, similarity 0\.9\d\) at line 2/);
});

test("L3c：领先不足 0.10 时拒绝猜测并列出两个候选行", async () => {
  const doc = "const total = items.reduce(suma);\nconst total = items.reduce(sumb);\n";
  const message = await runEditError(doc, {
    edits: [{ oldText: "const total = items.reduce(sumx);", newText: "const total = items.reduce(sum);" }],
  });
  assert.match(message, /is ambiguous at recovery level L3c \(line fuzzy/);
  assert.match(message, /a lead of 0\.00 which is below the required 0\.10/);
  assert.match(message, /the best line block is line 1 .*runner-up is line 2/s);
  assert.match(message, /nothing was written/);
});

test("L3c：相似度不足 0.85 时拒绝", async () => {
  const doc = "const items = [];\nconst total = items.reduce(suma);\nexport { total };\n";
  const message = await runEditError(doc, {
    edits: [{ oldText: "const total = items.map(summary);", newText: "const total = items.map(sum);" }],
  });
  assert.match(message, /line fuzzy similarity 0\.\d\d, needs 0\.85/);
  assert.match(message, /Nothing was written\./);
});

test("L3c：三处相近行块时领先不足，拒绝并指出次优行", async () => {
  const doc = [
    "const total = items.reduce(sumxyz);",
    "separator",
    "const total = items.reduce(sumx);",
    "separator two",
    "const total = items.reduce(suma);",
  ].join("\n");
  const message = await runEditError(`${doc}\n`, {
    edits: [{ oldText: "const total = items.reduce(sumy);", newText: "const total = items.reduce(sum);" }],
  });
  assert.match(message, /is ambiguous at recovery level L3c \(line fuzzy/);
  assert.match(message, /the best line block is line 3 .*runner-up is line 5/s);
});

// ---------------------------------------------------------------------------
// 6. L4：文本恢复全败
// ---------------------------------------------------------------------------

test("L3 全败进 L4：快照是纯行号格式，且与文件内容一致", async () => {
  const doc = numberedDoc(20);
  const message = await runEditError(doc, {
    edits: [{ oldText: "completely unrelated text", newText: "x" }],
  });
  assert.match(message, /has no unique match\. Tried L0 \(exact\), L3a/);
  // replace-recovery 是 B0 无锚点对照组：任何情况下都不得出现 `行号:hash|` 前缀。
  assert.doesNotMatch(message, /\d+:[0-9a-f]{3}\|/);
  // 快照必须能在 7 行以内与文件对齐，格式为 `  12 | 内容`。
  const rendered = message.split("\n").filter((line) => /^\s+\d+ \| /.test(line));
  assert.ok(rendered.length >= 4 && rendered.length <= 7, `快照行数应在 4-7 之间，实际 ${rendered.length}`);
  const lines = splitLines(decodeFile(doc).text);
  for (const line of rendered) {
    const [, lineNumber, body] = /^\s+(\d+) \| (.*)$/.exec(line) ?? [];
    assert.equal(body, lines[Number(lineNumber) - 1], `快照第 ${lineNumber} 行内容不对`);
  }
});

test("L3a 多候选：拒绝并列出候选行号", async () => {
  const doc = "return 1;\nother;\nreturn 1;\n";
  const copied = `1:${lineHash("return 1;")}|return 1;`;
  const message = await runEditError(doc, {
    edits: [{ oldText: copied, newText: "return 2;" }],
  });
  assert.match(message, /matches 2 places at recovery level L3a \(anchor prefix stripped\): lines 1, 3/);
  assert.match(message, /add surrounding context to make the text unique/);
});

test("多操作里一条 L3a 恢复 + 一条 L0 精确命中，一次性写盘", async () => {
  const doc = "function a() { return 1; }\nconst keep = 2;\n";
  const copied = `1:${lineHash("function a() { return 1; }")}|function a() { return 1; }`;
  const result = await runEditResult(doc, {
    edits: [
      { oldText: copied, newText: "function a() { return 3; }" },
      { oldText: "const keep = 2;", newText: "const keep = 4;" },
    ],
  });
  assert.equal(result.file, "function a() { return 3; }\nconst keep = 4;\n");
  assert.match(result.text, /recovered via L3a/);
});

test("多操作为 0 精确匹配且另一条多候选：L0 多候选直接拒绝", async () => {
  const doc = "dup\ndup\nunique line\n";
  const message = await runEditError(doc, {
    edits: [
      { oldText: "unique line", newText: "U" },
      { oldText: "dup", newText: "D" },
    ],
  });
  assert.match(message, /edits\[1\]\.oldText matches 2 places at recovery level L0 \(exact\): lines 1, 2/);
});

test("L3b 多候选：行尾空白归一后出现两处时拒绝", async () => {
  const doc = "x;   \nmid\nx;   \n";
  const message = await runEditError(doc, { edits: [{ oldText: "x;\n", newText: "y;\n" }] });
  assert.match(message, /matches 2 places at recovery level L3b \(trailing whitespace normalized\): lines 1, 3/);
});

test("hasExactTextPlan：互不重叠才交给内置，重叠也交回给内置报错", async () => {
  assert.equal(hasExactTextPlan("alpha beta gamma\n", [{ oldText: "beta", newText: "B" }]), true);
  // 两条 oldText 各自唯一但重叠：内置的重叠报错最权威，直接透传。
  assert.equal(
    hasExactTextPlan("alpha beta gamma\n", [
      { oldText: "alpha beta", newText: "A" },
      { oldText: "beta gamma", newText: "B" },
    ]),
    true,
  );
  const message = await runEditError("alpha beta gamma\n", {
    edits: [
      { oldText: "alpha beta", newText: "A" },
      { oldText: "beta gamma", newText: "B" },
    ],
  });
  assert.match(message, /overlap/);
});

test("文件不存在：edits 交给内置报 Could not edit file", async () => {
  await withTempDir(async (dir) => {
    const message = await callEditError(dir, { edits: [{ oldText: "a", newText: "b" }] });
    assert.match(message, /Could not edit file: target\.ts/);
  });
});

// ---------------------------------------------------------------------------
// 7. edits 的精确路径与重叠
// ---------------------------------------------------------------------------

test("edits 精确命中：仍走内置实现，diff/patch 与内置逐字符一致", async () => {
  const doc = "alpha\nbeta\ngamma\n";
  assert.equal(hasExactTextPlan(doc, [{ oldText: "beta", newText: "BETA" }]), true);

  const input = { path: "target.ts", edits: [{ oldText: "beta", newText: "BETA" }] };
  const { details, file } = await withTempDir(async (dir) => {
    await writeFile(join(dir, "target.ts"), doc, "utf-8");
    const ours = await createHashlineEditDefinition().execute(
      "call-1",
      input as never,
      undefined,
      undefined,
      fakeContext(dir),
    );
    return { details: ours.details, file: await readFile(join(dir, "target.ts"), "utf-8") };
  });
  const builtin = await withTempDir(async (dir) => {
    await writeFile(join(dir, "target.ts"), doc, "utf-8");
    const result = await createEditToolDefinition(dir).execute(
      "call-1",
      input as never,
      undefined,
      undefined,
      fakeContext(dir),
    );
    return { details: result.details, file: await readFile(join(dir, "target.ts"), "utf-8") };
  });
  assert.deepEqual(details, builtin.details);
  assert.equal(file, builtin.file);
});

test("恢复后区间重叠：拒绝写盘", async () => {
  const doc = "alpha beta gamma\nbeta delta\n";
  const message = await runEditError(doc, {
    edits: [
      { oldText: `1:${lineHash("alpha beta gamma")}|alpha beta gamma`, newText: "first" },
      { oldText: "alpha beta", newText: "second" },
    ],
  });
  assert.match(message, /overlapping regions/);
});

// ---------------------------------------------------------------------------
// 8. 三档开关
// ---------------------------------------------------------------------------

async function readText(protocol: string | undefined, body: string): Promise<string> {
  return withProtocol(protocol, async () =>
    withTempDir(async (dir) => {
      await writeFile(join(dir, "sample.txt"), body, "utf-8");
      const result = await createHashlineReadDefinition().execute(
        "call-1",
        { path: "sample.txt" },
        undefined,
        undefined,
        fakeContext(dir),
      );
      return result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
    }),
  );
}

test("三档隔离：hashline 注入锚点，replace-recovery 零输入税，未设置时走自动路由", async () => {
  const body = "alpha\nbeta\n";
  const hashline = await readText("hashline", body);
  assert.match(hashline, new RegExp(`^1:${lineHash("alpha")}\\|alpha$`, "m"));

  // replace-recovery 的 read 与内置一致：不带任何前缀。
  assert.equal(await readText("replace-recovery", body), body);
  // Stage 3 起未设置等于自动路由；这里没有模型也没有白名单，落到"未知模型"的 replace。
  assert.equal(await readText(undefined, body), body);
  assert.equal(await readText("", body), body);
  assert.equal(await readText("auto", body), body);
  assert.equal(await readText("replace", body), body);
});

test("replace 档：edits 透传内置，anchorEdits 被明确拒绝", async () => {
  await withProtocol("replace", async () => {
    const exact = await runEditResult("alpha\nbeta\n", { edits: [{ oldText: "beta", newText: "BETA" }] });
    assert.equal(exact.file, "alpha\nBETA\n");
    // 透传时用的是内置文案。
    assert.match(exact.text, /^Successfully replaced 1 block\(s\) in target\.ts\.$/);

    // 锚点参数在这一档明确拒绝（read 也不会给出锚点）。
    const message = await runEditError("alpha\nbeta\n", {
      anchorEdits: [{ op: "replace_range", startAnchor: anchorOf("alpha\nbeta\n", 2), newText: "BETA" }],
    });
    // 报错要说明"当前有效档位"和"为什么是这个档位"，模型才知道该换参数还是换档。
    assert.match(message, /`anchorEdits` is not available: the effective protocol is `replace`/);
    assert.match(message, /PI_EDIT_PROTOCOL=replace/);
  });
});

test("replace-recovery 档：read 不给锚点，但 edits 仍开启 L3 恢复", async () => {
  await withProtocol("replace-recovery", async () => {
    const copied = `1:${lineHash("function a() { return 1; }")}|function a() { return 1; }`;
    const result = await runEditResult("function a() { return 1; }\n", {
      edits: [{ oldText: copied, newText: "function a() { return 2; }" }],
    });
    assert.equal(result.file, "function a() { return 2; }\n");
    assert.match(result.text, /recovered via L3a/);
  });
});

test("非法 PI_EDIT_PROTOCOL：工具层按 replace 透传，且自己不打警告", async () => {
  const writes: string[] = [];
  const originalWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    writes.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const bogus = `bogus-${Date.now()}-${Math.random()}`;
    // 非法值不注入锚点：退回 replace 透传（警告由 index.ts 统一打一次，见 router.test.ts）。
    assert.equal(await readText(bogus, "alpha\n"), "alpha\n");
    assert.equal(
      writes.filter((line) => line.includes("PI_EDIT_PROTOCOL")).length,
      0,
      `工具层不应打警告，实际：${writes.join("")}`,
    );
  } finally {
    process.stderr.write = originalWrite;
  }
});
