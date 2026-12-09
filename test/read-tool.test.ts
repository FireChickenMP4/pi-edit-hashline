/**
 * Stage 1 单测：read 的 hashline 包装。
 *
 * 关注三件事：前缀内容正确（行号连续、哈希与 edit 的校验一致）、
 * 内置尾部提示不被污染、以及非 hashline 模式与图片读取整体透传。
 */

import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createReadToolDefinition,
  type ExtensionToolContext,
  type ReadToolDetails,
} from "@earendil-works/pi-coding-agent";
import { lineHash } from "../src/hash.ts";
import { createHashlineReadDefinition } from "../src/read-tool.ts";

const BODY = "alpha\nbeta\ngamma\ndelta\nepsilon\n";

function fakeContext(cwd: string): ExtensionToolContext {
  return { cwd } as unknown as ExtensionToolContext;
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "hashline-read-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** 在 hashline 模式下跑一次 read，返回文本内容与 details。 */
async function readFileText(
  content: string,
  input: { offset?: number; limit?: number } = {},
  fileName = "sample.txt",
): Promise<{ text: string; details: ReadToolDetails | undefined }> {
  const saved = process.env.PI_EDIT_PROTOCOL;
  process.env.PI_EDIT_PROTOCOL = "hashline";
  try {
    return await withTempDir(async (dir) => {
      await writeFile(join(dir, fileName), content, "utf-8");
      const result = await createHashlineReadDefinition().execute(
        "call-1",
        { path: fileName, ...input },
        undefined,
        undefined,
        fakeContext(dir),
      );
      const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
      return { text, details: result.details };
    });
  } finally {
    if (saved === undefined) delete process.env.PI_EDIT_PROTOCOL;
    else process.env.PI_EDIT_PROTOCOL = saved;
  }
}

test("hashline 模式：每行加 行号:3位hex| 前缀，行号从 1 连续递增", async () => {
  const { text } = await readFileText(BODY);
  const expected = `${BODY.trimEnd()
    .split("\n")
    .map((line, index) => `${index + 1}:${lineHash(line)}|${line}`)
    .join("\n")}\n`;
  assert.equal(text, expected);
  // 哈希要与 edit 的校验口径一致，才能直接当锚点用。
  assert.ok(text.includes(`2:${lineHash("beta")}|beta`));
  assert.equal(text.split("\n")[0], `1:${lineHash("alpha")}|alpha`);
});

test("hashline 模式：offset 决定起始行号", async () => {
  const { text } = await readFileText(BODY, { offset: 3 });
  // 末元素是正文末尾换行带来的空串。
  const lines = text.split("\n");
  assert.equal(lines.length, 4);
  assert.equal(lines[0], `3:${lineHash("gamma")}|gamma`);
  assert.equal(lines[1], `4:${lineHash("delta")}|delta`);
  assert.equal(lines[2], `5:${lineHash("epsilon")}|epsilon`);
  assert.equal(lines[3], "");
});

test("hashline 模式：limit 触发的尾部提示不加前缀", async () => {
  const { text } = await readFileText(BODY, { limit: 2 });
  const lines = text.split("\n");
  assert.equal(lines[0], `1:${lineHash("alpha")}|alpha`);
  assert.equal(lines[1], `2:${lineHash("beta")}|beta`);
  // 空行之后是内置原文的尾部提示，必须原样透传。
  assert.equal(lines[2], "");
  assert.equal(lines[3], "[4 more lines in file. Use offset=3 to continue.]");
  assert.equal(lines.length, 4);
});

test("hashline 模式：截断提示不加前缀，details 只透传内置字段", async () => {
  // 2001 行超过内置 2000 行上限，触发 [Showing lines ...] 提示与 details.truncation。
  const longText = `${Array.from({ length: 2001 }, (_, index) => `row${index + 1}`).join("\n")}\n`;
  const { text, details } = await readFileText(longText, {}, "long.txt");
  const lines = text.split("\n");
  assert.equal(lines[0], `1:${lineHash("row1")}|row1`);
  assert.equal(lines[1999], `2000:${lineHash("row2000")}|row2000`);
  assert.equal(lines[2000], "");
  assert.equal(lines[2001], "[Showing lines 1-2000 of 2002. Use offset=2001 to continue.]");
  assert.equal(lines.length, 2002);
  assert.ok(details);
  assert.deepEqual(Object.keys(details), ["truncation"]);
});

test("hashline 模式：BOM 文件的首行前缀基于剥掉 BOM 的正文", async () => {
  const { text } = await readFileText("\uFEFFalpha\nbeta\n");
  const lines = text.split("\n");
  // 前缀不能带 BOM，否则 edit 拿到的锚点永远失配。
  assert.equal(lines[0], `1:${lineHash("alpha")}|alpha`);
  assert.equal(lines[1], `2:${lineHash("beta")}|beta`);
});

test("replace 模式：原样透传内置输出", async () => {
  const saved = process.env.PI_EDIT_PROTOCOL;
  // 未设置时走自动路由（本用例没有模型也没有白名单，落到 unknown-model 的 replace），
  // 这里显式设成 replace 把档位固定下来。
  process.env.PI_EDIT_PROTOCOL = "replace";
  try {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, "sample.txt"), BODY, "utf-8");
      const result = await createHashlineReadDefinition().execute(
        "call-1",
        { path: "sample.txt" },
        undefined,
        undefined,
        fakeContext(dir),
      );
      const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
      // 内置 read 原样返回正文（含末尾换行），包装层不做任何改动。
      assert.equal(text, BODY);
    });
  } finally {
    if (saved !== undefined) process.env.PI_EDIT_PROTOCOL = saved;
  }
});

test("hashline 模式：图片说明整体透传，不加前缀", async () => {
  const saved = process.env.PI_EDIT_PROTOCOL;
  process.env.PI_EDIT_PROTOCOL = "hashline";
  try {
    await withTempDir(async (dir) => {
      // 扩展名是 png、内容是无效数据：内置 read 走"图片无法处理"的诊断文本分支。
      // 只给 PNG 签名 + IHDR 头：类型探测认为是 png，解码必然失败，走"图片无法处理"诊断文本。
      const pngHeader = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.from([0, 0, 0, 13]),
        Buffer.from("IHDR", "ascii"),
      ]);
      await writeFile(join(dir, "pic.png"), pngHeader);
      const result = await createHashlineReadDefinition().execute(
        "call-1",
        { path: "pic.png" },
        undefined,
        undefined,
        fakeContext(dir),
      );
      const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
      assert.ok(text.startsWith("Read image file ["), `实际文本：${text}`);
      // 诊断文本不是文件内容行，不能出现 行号:hash| 前缀。
      assert.ok(!/^\d+:[0-9a-f]{3}\|/m.test(text), `实际文本：${text}`);
    });
  } finally {
    if (saved === undefined) delete process.env.PI_EDIT_PROTOCOL;
    else process.env.PI_EDIT_PROTOCOL = saved;
  }
});

test("read 的 parameters 与内置 read 完全一致（防止与 pi 版本漂移）", () => {
  const ours = JSON.stringify(createHashlineReadDefinition().parameters);
  const builtIn = JSON.stringify(createReadToolDefinition(".").parameters);
  assert.equal(ours, builtIn);
});
