/**
 * Stage 1 单测：锚点编辑内核。
 *
 * 三类断言：
 * 1) 三原语的边界与结果文本（写死字面量，不复用实现）；
 * 2) 预检与原子性：失配、越界、重叠、noop 都必须整次报错且不写盘；
 * 3) 内置对拍：同一语义改动分别走内置 `edits` 与本扩展 `anchorEdits`，
 *    断言 `diff` / `patch` / `firstChangedLine` 与最终文件内容逐字符相同。
 */

import { strict as assert } from "node:assert";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  createEditToolDefinition,
  type EditToolDetails,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { applyAnchorEdits } from "../src/applier.ts";
import { createHashlineEditDefinition } from "../src/edit-tool.ts";
import { decodeFile, lineHash, splitLines } from "../src/hash.ts";
import { type EditParams, parseEditInput, type ParsedAnchorOp } from "../src/protocol.ts";

// Stage 3 起未设置 `PI_EDIT_PROTOCOL` 走自动路由（模型未知 -> replace），
// 本文件的用例全部围绕锚点语义，所以统一固定在 hashline 档。
let savedProtocol: string | undefined;
before(() => {
  savedProtocol = process.env.PI_EDIT_PROTOCOL;
  process.env.PI_EDIT_PROTOCOL = "hashline";
});
after(() => {
  if (savedProtocol === undefined) delete process.env.PI_EDIT_PROTOCOL;
  else process.env.PI_EDIT_PROTOCOL = savedProtocol;
});

// ---------------------------------------------------------------------------
// 辅助
// ---------------------------------------------------------------------------

const BASE = "alpha\nbeta\ngamma\ndelta\nepsilon\n";

/** 按行号取锚点：`行号:lineHash(该行)`。 */
function anchor(text: string, line: number): string {
  const lines = splitLines(decodeFile(text).text);
  const value = lines[line - 1];
  assert.notEqual(value, undefined, `第 ${line} 行不存在，测试用例写错了`);
  return `${line}:${lineHash(value)}`;
}

/** 走 protocol 的正规入口解析锚点操作，顺带覆盖模式互斥与语法校验。 */
function ops(text: string, anchorEdits: unknown[]): ParsedAnchorOp[] {
  const input = { path: "f.txt", anchorEdits } as unknown as EditParams;
  const parsed = parseEditInput(input);
  assert.equal(parsed.mode, "anchors");
  if (parsed.mode !== "anchors") throw new Error("unreachable");
  return parsed.ops;
}

/** 在内存里应用一组操作，返回结果文本（不写盘）。 */
function applyText(text: string, anchorEdits: unknown[], path = "f.txt") {
  return applyAnchorEdits({ path, originalText: text, ops: ops(text, anchorEdits) });
}

/** 断言调用抛错，并返回错误文本。 */
function catchError(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("预期抛错，但调用成功了");
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "hashline-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** 内置工具只读 ctx.cwd，其余字段与本次断言无关。 */
function fakeContext(cwd: string): ExtensionToolContext {
  return { cwd } as unknown as ExtensionToolContext;
}

// ---------------------------------------------------------------------------
// 1. 三原语边界
// ---------------------------------------------------------------------------

test("replace_range 单行：只换目标行，其余行原样", () => {
  const applied = applyText(BASE, [
    { op: "replace_range", startAnchor: anchor(BASE, 2), newText: "BETA" },
  ]);
  assert.equal(applied.newText, "alpha\nBETA\ngamma\ndelta\nepsilon\n");
  assert.deepEqual(applied.lines, ["alpha", "BETA", "gamma", "delta", "epsilon"]);
  assert.equal(applied.details.firstChangedLine, 2);
});

test("replace_range 多行：闭区间含 endAnchor 那一行", () => {
  const applied = applyText(BASE, [
    {
      op: "replace_range",
      startAnchor: anchor(BASE, 2),
      endAnchor: anchor(BASE, 4),
      newText: "BETA\nGAMMA\n",
    },
  ]);
  // newText 的末尾换行是行终止符，不产生额外空行。
  assert.equal(applied.newText, "alpha\nBETA\nGAMMA\nepsilon\n");
});

test("replace_range 多行换行数不同：5 行换 2 行", () => {
  const text = "1\n2\n3\n4\n5\n6\n7\n";
  const applied = applyText(text, [
    {
      op: "replace_range",
      startAnchor: anchor(text, 3),
      endAnchor: anchor(text, 7),
      newText: "three\nseven",
    },
  ]);
  assert.equal(applied.newText, "1\n2\nthree\nseven\n");
});

test("insert_after 普通位置：插在目标行之后", () => {
  const applied = applyText(BASE, [
    { op: "insert_after", anchor: anchor(BASE, 2), newText: "beta-2" },
  ]);
  assert.equal(applied.newText, "alpha\nbeta\nbeta-2\ngamma\ndelta\nepsilon\n");
});

test("insert_after 0:000：插到首行之前", () => {
  const applied = applyText(BASE, [
    { op: "insert_after", anchor: "0:000", newText: "header\n# note" },
  ]);
  assert.equal(applied.newText, "header\n# note\nalpha\nbeta\ngamma\ndelta\nepsilon\n");
});

test("insert_after 0:000：空文件从头开始写", () => {
  const applied = applyText("", [{ op: "insert_after", anchor: "0:000", newText: "first\nsecond" }]);
  // 原文件没有末尾换行，结果同样不带末尾换行。
  assert.equal(applied.newText, "first\nsecond");
  assert.equal(applied.details.firstChangedLine, 1);
});

test("insert_after 尾行：原文件有末尾换行", () => {
  const applied = applyText(BASE, [
    { op: "insert_after", anchor: anchor(BASE, 5), newText: "zeta" },
  ]);
  assert.equal(applied.newText, "alpha\nbeta\ngamma\ndelta\nepsilon\nzeta\n");
});

test("insert_after 尾行：原文件没有末尾换行时先补换行", () => {
  const text = "alpha\nbeta";
  const applied = applyText(text, [{ op: "insert_after", anchor: anchor(text, 2), newText: "gamma" }]);
  assert.equal(applied.newText, "alpha\nbeta\ngamma");
});

test("delete_range 单行", () => {
  const applied = applyText(BASE, [{ op: "delete_range", startAnchor: anchor(BASE, 2) }]);
  assert.equal(applied.newText, "alpha\ngamma\ndelta\nepsilon\n");
});

test("delete_range 多行", () => {
  const applied = applyText(BASE, [
    { op: "delete_range", startAnchor: anchor(BASE, 2), endAnchor: anchor(BASE, 4) },
  ]);
  assert.equal(applied.newText, "alpha\nepsilon\n");
});

test("delete_range 删到文件末尾：行内容正确、末尾换行状态翻转", () => {
  const text = "alpha\nbeta\ngamma";
  const applied = applyText(text, [
    { op: "delete_range", startAnchor: anchor(text, 2), endAnchor: anchor(text, 3) },
  ]);
  assert.deepEqual(applied.lines, ["alpha"]);
  assert.equal(applied.newText, "alpha\n");
});

// ---------------------------------------------------------------------------
// 2. 多操作、重叠与原子性
// ---------------------------------------------------------------------------

test("多操作倒序应用：靠前的行号不因靠后的改动而失效", () => {
  const applied = applyText(BASE, [
    { op: "replace_range", startAnchor: anchor(BASE, 1), newText: "ALPHA\nALPHA-2" },
    { op: "delete_range", startAnchor: anchor(BASE, 5) },
    { op: "insert_after", anchor: anchor(BASE, 3), newText: "gamma-2" },
  ]);
  assert.equal(applied.newText, "ALPHA\nALPHA-2\nbeta\ngamma\ngamma-2\ndelta\n");
});

test("区间重叠：两条 replace_range 相交则报错", () => {
  const message = catchError(() =>
    applyText(BASE, [
      { op: "replace_range", startAnchor: anchor(BASE, 2), endAnchor: anchor(BASE, 3), newText: "x" },
      { op: "delete_range", startAnchor: anchor(BASE, 3), endAnchor: anchor(BASE, 4) },
    ]),
  );
  assert.match(message, /anchorEdits\[1\] \(delete_range 3-4\) overlaps anchorEdits\[0\] \(replace_range 2-3\)/);
});

test("区间重叠：插入落在被替换的区间里则报错", () => {
  const message = catchError(() =>
    applyText(BASE, [
      { op: "replace_range", startAnchor: anchor(BASE, 2), endAnchor: anchor(BASE, 4), newText: "x" },
      { op: "insert_after", anchor: anchor(BASE, 3), newText: "y" },
    ]),
  );
  assert.match(message, /insert_after 3\) overlaps/);
});

test("区间重叠：同位置的两次插入报错", () => {
  const message = catchError(() =>
    applyText(BASE, [
      { op: "insert_after", anchor: anchor(BASE, 2), newText: "y" },
      { op: "insert_after", anchor: anchor(BASE, 2), newText: "z" },
    ]),
  );
  assert.match(message, /overlaps/);
});

test("相邻区间不算重叠：2-3 与 4-5 可以一次提交", () => {
  const applied = applyText(BASE, [
    { op: "replace_range", startAnchor: anchor(BASE, 2), endAnchor: anchor(BASE, 3), newText: "mid" },
    { op: "replace_range", startAnchor: anchor(BASE, 4), endAnchor: anchor(BASE, 5), newText: "tail" },
  ]);
  assert.equal(applied.newText, "alpha\nmid\ntail\n");
});

test("插入位置与被替换区间的起点重合：插入落在外层", () => {
  // 两条操作的字符偏移相同（第 2 行之后 == 第 3 行行首）：倒序套用时插入必须最后生效。
  const text = "a\nb\nc\nd\n";
  for (const ordering of [
    [{ op: "replace_range", startAnchor: anchor(text, 3), newText: "C" }, { op: "insert_after", anchor: anchor(text, 2), newText: "b2" }],
    [{ op: "insert_after", anchor: anchor(text, 2), newText: "b2" }, { op: "replace_range", startAnchor: anchor(text, 3), newText: "C" }],
  ]) {
    const applied = applyText(text, ordering);
    assert.equal(applied.newText, "a\nb\nb2\nC\nd\n");
  }
});

test("0:000 头插与首行替换可以同时提交", () => {
  const applied = applyText(BASE, [
    { op: "replace_range", startAnchor: anchor(BASE, 1), newText: "ALPHA" },
    { op: "insert_after", anchor: "0:000", newText: "header" },
  ]);
  assert.equal(applied.newText, "header\nALPHA\nbeta\ngamma\ndelta\nepsilon\n");
});

test("插入到区间末尾之后不算重叠", () => {
  const applied = applyText(BASE, [
    { op: "replace_range", startAnchor: anchor(BASE, 2), endAnchor: anchor(BASE, 3), newText: "mid" },
    { op: "insert_after", anchor: anchor(BASE, 3), newText: "after-mid" },
  ]);
  assert.equal(applied.newText, "alpha\nmid\nafter-mid\ndelta\nepsilon\n");
});

test("原子性：第 2 条锚点失配时整次报错且不写盘", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "sample.txt");
    const original = "alpha\nbeta\n";
    await writeFile(path, original, "utf-8");
    const tool = createHashlineEditDefinition();

    await assert.rejects(
      tool.execute(
        "call-1",
        {
          path: "sample.txt",
          anchorEdits: [
            { op: "replace_range", startAnchor: anchor(original, 1), newText: "ALPHA" },
            { op: "replace_range", startAnchor: "2:000", newText: "BETA" },
          ],
        },
        undefined,
        undefined,
        fakeContext(dir),
      ),
      (error: Error) => {
        assert.match(error.message, /anchorEdits\[1\]\.startAnchor "2:000" does not match line 2/);
        // 报错里要带上当前行的真实锚点（Stage 2 起以 ±3 行快照形式给出），模型可以据此直接改写。
        assert.match(error.message, new RegExp(`\\s2:${lineHash("beta")}\\|beta`));
        return true;
      },
    );
    // 第一条合法操作也不能被部分应用。
    assert.equal(await readFile(path, "utf-8"), original);
  });
});

// ---------------------------------------------------------------------------
// 3. 元信息保留、noop、错误文案
// ---------------------------------------------------------------------------

test("CRLF 文件：改动行保留 CRLF", () => {
  const text = "alpha\r\nbeta\r\ngamma\r\n";
  const applied = applyText(text, [
    { op: "replace_range", startAnchor: anchor(text, 2), newText: "BETA" },
  ]);
  assert.equal(applied.newText, "alpha\r\nBETA\r\ngamma\r\n");
});

test("BOM 文件：首行锚点基于剥掉 BOM 的正文，写回时补回 BOM", () => {
  const text = "\uFEFFalpha\nbeta\n";
  const applied = applyText(text, [
    { op: "replace_range", startAnchor: anchor(text, 1), newText: "ALPHA" },
  ]);
  assert.equal(applied.newText, "\uFEFFALPHA\nbeta\n");
});

test("无末尾换行：改动其他行后仍不带末尾换行", () => {
  const text = "alpha\nbeta";
  const applied = applyText(text, [
    { op: "replace_range", startAnchor: anchor(text, 1), newText: "ALPHA" },
  ]);
  assert.equal(applied.newText, "ALPHA\nbeta");
});

test("noop：内容没变则报错且不写盘", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "noop.txt");
    await writeFile(path, BASE, "utf-8");
    const tool = createHashlineEditDefinition();
    await assert.rejects(
      tool.execute(
        "call-1",
        {
          path: "noop.txt",
          anchorEdits: [{ op: "replace_range", startAnchor: anchor(BASE, 2), newText: "beta" }],
        },
        undefined,
        undefined,
        fakeContext(dir),
      ),
      /made no changes to noop\.txt/,
    );
    assert.equal(await readFile(path, "utf-8"), BASE);
  });
});

test("裸哈希：报错指明应为 行号:哈希 并给出修正示例", () => {
  const message = catchError(() => parseEditInput({ path: "f.txt", anchorEdits: [{ op: "replace_range", startAnchor: "173", newText: "x" }] } as unknown as EditParams));
  assert.match(message, /anchorEdits\[0\]\.startAnchor "173" is missing the line number/);
  assert.match(message, /"line:hash"/);
  assert.match(message, /"3:173"/);
});

test("裸行号：报错指明应为 行号:哈希 并给出修正示例", () => {
  const message = catchError(() => parseEditInput({ path: "f.txt", anchorEdits: [{ op: "delete_range", startAnchor: "3" }] } as unknown as EditParams));
  assert.match(message, /anchorEdits\[0\]\.startAnchor "3" is missing the line hash/);
  assert.match(message, /"line:hash"/);
  assert.match(message, /"3:173"/);
});

test("0:000 只能用于 insert_after.anchor", () => {
  const message = catchError(() =>
    parseEditInput({
      path: "f.txt",
      anchorEdits: [{ op: "replace_range", startAnchor: "0:000", newText: "x" }],
    } as unknown as EditParams),
  );
  assert.match(message, /only valid as insert_after\.anchor/);
});

test("endAnchor 早于 startAnchor 报错", () => {
  const message = catchError(() =>
    parseEditInput({
      path: "f.txt",
      anchorEdits: [{ op: "delete_range", startAnchor: anchor(BASE, 4), endAnchor: anchor(BASE, 2) }],
    } as unknown as EditParams),
  );
  assert.match(message, /endAnchor line 2 is before startAnchor line 4/);
});

test("越界行号：报错给出文件实际行数", () => {
  const message = catchError(() =>
    applyText(BASE, [{ op: "replace_range", startAnchor: "99:abc", newText: "x" }]),
  );
  assert.match(message, /is beyond the end of the file, which has 5 line\(s\)/);
});

test("edits 与 anchorEdits 互斥：都不给或都给都报错", () => {
  const neither = catchError(() => parseEditInput({ path: "f.txt" } as unknown as EditParams));
  assert.match(neither, /Provide exactly one of "edits".*or "anchorEdits"/);

  const both = catchError(() =>
    parseEditInput({
      path: "f.txt",
      edits: [{ oldText: "a", newText: "b" }],
      anchorEdits: [{ op: "delete_range", startAnchor: anchor(BASE, 1) }],
    } as unknown as EditParams),
  );
  assert.match(both, /not both/);
});

test("空数组：edits 与 anchorEdits 都要求至少一条", () => {
  assert.match(
    catchError(() => parseEditInput({ path: "f.txt", edits: [] } as unknown as EditParams)),
    /"edits" must contain at least one replacement/,
  );
  assert.match(
    catchError(() => parseEditInput({ path: "f.txt", anchorEdits: [] } as unknown as EditParams)),
    /"anchorEdits" must contain at least one operation/,
  );
});

// ---------------------------------------------------------------------------
// 4. 大文件的窗口化 diff：跳过标记与多个 hunk
// ---------------------------------------------------------------------------

test("大文件：远距离多处改动按窗口输出，中间用跳过标记", () => {
  const lines = Array.from({ length: 120 }, (_, index) => `row${String(index + 1).padStart(3, "0")}`);
  const text = `${lines.join("\n")}\n`;
  const applied = applyText(text, [
    { op: "replace_range", startAnchor: anchor(text, 10), newText: "row010-changed" },
    { op: "replace_range", startAnchor: anchor(text, 30), newText: "row030-changed" },
    { op: "replace_range", startAnchor: anchor(text, 100), newText: "row100-changed" },
  ]);

  const diffLines = applied.details.diff.split("\n");
  // 行号宽度 = 3（新文件 120 行），跳过标记 = 1 空格 + 3 空格补位 + " ..."，共 5 个空格加三个点。
  const skipMarker = ` ${"".padStart(3, " ")} ...`;
  assert.equal(skipMarker, "     ...");
  assert.ok(diffLines.includes(skipMarker), `未找到跳过标记，实际 diff：\n${applied.details.diff}`);
  assert.equal(applied.details.firstChangedLine, 10);
  // 三处改动各自成 hunk（10 与 30 相隔 20 行 > 8，30 与 100 更远）。
  assert.equal(applied.details.patch.match(/^@@ /gm)?.length, 3);
  assert.equal(applied.details.patch.split("\n")[0], "--- f.txt");
  assert.equal(applied.details.patch.split("\n")[1], "+++ f.txt");
  assert.equal(applied.lines.length, 120);
  assert.equal(applied.lines[9], "row010-changed");
  assert.equal(applied.lines[29], "row030-changed");
  assert.equal(applied.lines[99], "row100-changed");
});

// ---------------------------------------------------------------------------
// 5. 内置对拍：edits 与 anchorEdits 的三个 details 字段逐字符相同
// ---------------------------------------------------------------------------

/** 同一份 fixture 分别走内置 edits 与本扩展 anchorEdits，返回两边的 details 与最终内容。 */
async function compareWithBuiltIn(
  content: string,
  edits: Array<{ oldText: string; newText: string }>,
  anchorEdits: NonNullable<EditParams["anchorEdits"]>,
  fileName = "fixture.txt",
): Promise<{ builtIn: EditToolDetails; anchor: EditToolDetails; builtInText: string; anchorText: string }> {
  let builtIn: EditToolDetails | undefined;
  let builtInText = "";
  await withTempDir(async (dir) => {
    await writeFile(join(dir, fileName), content, "utf-8");
    const result = await createEditToolDefinition(dir).execute(
      "builtin-1",
      { path: fileName, edits },
      undefined,
      undefined,
      fakeContext(dir),
    );
    builtIn = result.details;
    builtInText = await readFile(join(dir, fileName), "utf-8");
  });

  let anchor: EditToolDetails | undefined;
  let anchorText = "";
  await withTempDir(async (dir) => {
    await writeFile(join(dir, fileName), content, "utf-8");
    const result = await createHashlineEditDefinition().execute(
      "anchor-1",
      { path: fileName, anchorEdits },
      undefined,
      undefined,
      fakeContext(dir),
    );
    anchor = result.details;
    anchorText = await readFile(join(dir, fileName), "utf-8");
  });

  assert.ok(builtIn, "内置 edit 未返回 details");
  assert.ok(anchor, "anchorEdits 未返回 details");
  return { builtIn, anchor, builtInText, anchorText };
}

test("对拍 1：单行替换，diff/patch/firstChangedLine 与内置逐字符相同", async () => {
  const content = "alpha\nbeta\ngamma\ndelta\n";
  const { builtIn, anchor: anchored, builtInText, anchorText } = await compareWithBuiltIn(
    content,
    [{ oldText: "beta", newText: "BETA" }],
    [{ op: "replace_range", startAnchor: anchor(content, 2), newText: "BETA" }],
  );

  assert.equal(anchored.diff, builtIn.diff);
  assert.equal(anchored.patch, builtIn.patch);
  assert.equal(anchored.firstChangedLine, builtIn.firstChangedLine);
  assert.equal(anchorText, builtInText);

  // 同时把内置的实际输出固定下来，避免两边一起漂移。
  assert.equal(builtIn.diff, " 1 alpha\n-2 beta\n+2 BETA\n 3 gamma\n 4 delta");
  assert.equal(
    builtIn.patch,
    "--- fixture.txt\n+++ fixture.txt\n@@ -1,4 +1,4 @@\n alpha\n-beta\n+BETA\n gamma\n delta\n",
  );
  assert.equal(builtIn.firstChangedLine, 2);
});

test("对拍 2：区间首尾行内容不变、只有中间行变（Stage 0 的错位场景）", async () => {
  const content = "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n";
  const { builtIn, anchor: anchored, builtInText, anchorText } = await compareWithBuiltIn(
    content,
    [{ oldText: "three\nfour\nfive", newText: "three\nFOUR\nfive" }],
    [
      {
        op: "replace_range",
        startAnchor: anchor(content, 3),
        endAnchor: anchor(content, 5),
        newText: "three\nFOUR\nfive",
      },
    ],
  );

  assert.equal(anchored.diff, builtIn.diff);
  assert.equal(anchored.patch, builtIn.patch);
  assert.equal(anchored.firstChangedLine, builtIn.firstChangedLine);
  assert.equal(anchorText, builtInText);

  // 首尾两行必须留作上下文（Stage 0 会把 three/five 也标成 -/+）。
  assert.equal(
    builtIn.diff,
    " 1 one\n 2 two\n 3 three\n-4 four\n+4 FOUR\n 5 five\n 6 six\n 7 seven\n 8 eight",
  );
  assert.equal(
    builtIn.patch,
    "--- fixture.txt\n+++ fixture.txt\n@@ -1,8 +1,8 @@\n one\n two\n three\n-four\n+FOUR\n five\n six\n seven\n eight\n",
  );
  assert.equal(builtIn.firstChangedLine, 4);
});

test("对拍 3：多行删除，patch 计数与内置一致", async () => {
  const content = "keep1\nkeep2\ndrop1\ndrop2\nkeep3\n";
  const { builtIn, anchor: anchored } = await compareWithBuiltIn(
    content,
    [{ oldText: "drop1\ndrop2\n", newText: "" }],
    [
      {
        op: "delete_range",
        startAnchor: anchor(content, 3),
        endAnchor: anchor(content, 4),
      },
    ],
  );
  assert.equal(anchored.diff, builtIn.diff);
  assert.equal(anchored.patch, builtIn.patch);
  assert.equal(anchored.firstChangedLine, builtIn.firstChangedLine);
});

test("对拍 4：文件头插入，与内置把 oldText 换成空串语义等价", async () => {
  const content = "alpha\nbeta\n";
  const { builtIn, anchor: anchored } = await compareWithBuiltIn(
    content,
    [{ oldText: "alpha", newText: "header\nalpha" }],
    [{ op: "insert_after", anchor: "0:000", newText: "header" }],
  );
  assert.equal(anchored.diff, builtIn.diff);
  assert.equal(anchored.patch, builtIn.patch);
  assert.equal(anchored.firstChangedLine, builtIn.firstChangedLine);
});

test("edits 模式：委托内置实现，不做二次加锁（否则同 key 死锁）", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "plain.txt"), "alpha\nbeta\n", "utf-8");
    const result = await createHashlineEditDefinition().execute(
      "call-1",
      { path: "plain.txt", edits: [{ oldText: "beta", newText: "BETA" }] },
      undefined,
      undefined,
      fakeContext(dir),
    );
    assert.equal(await readFile(join(dir, "plain.txt"), "utf-8"), "alpha\nBETA\n");
    assert.equal(result.details?.firstChangedLine, 2);
    assert.match(result.content[0]?.type === "text" ? result.content[0].text : "", /Successfully replaced 1 block\(s\)/);
  });
});

test("文件不存在：锚点模式报错带 Error code", async () => {
  await withTempDir(async (dir) => {
    await assert.rejects(
      createHashlineEditDefinition().execute(
        "call-1",
        {
          path: "missing.txt",
          anchorEdits: [{ op: "insert_after", anchor: "0:000", newText: "x" }],
        },
        undefined,
        undefined,
        fakeContext(dir),
      ),
      /Could not edit file: missing\.txt\. Error code: ENOENT\./,
    );
  });
});

test("非法锚点：既不是裸哈希也不是裸行号时给出通用文案", () => {
  const message = catchError(() =>
    parseEditInput({
      path: "f.txt",
      anchorEdits: [{ op: "replace_range", startAnchor: "12:XYZ", newText: "x" }],
    } as unknown as EditParams),
  );
  assert.match(message, /anchorEdits\[0\]\.startAnchor "12:XYZ" is not a valid anchor/);
  assert.match(message, /"3:173"/);
});

test("未知 op：给出可选值而不是锚点报错", () => {
  const message = catchError(() =>
    parseEditInput({
      path: "f.txt",
      anchorEdits: [{ op: "move_range", startAnchor: anchor(BASE, 1), newText: "x" }],
    } as unknown as EditParams),
  );
  assert.match(message, /anchorEdits\[0\]\.op must be one of "replace_range", "insert_after", "delete_range", but got "move_range"/);
});

test("endAnchor 也不能用文件起始边界锚点", () => {
  const message = catchError(() =>
    parseEditInput({
      path: "f.txt",
      anchorEdits: [{ op: "replace_range", startAnchor: anchor(BASE, 2), endAnchor: "0:000", newText: "x" }],
    } as unknown as EditParams),
  );
  assert.match(message, /anchorEdits\[0\]\.endAnchor is "0:000", which is only valid as insert_after\.anchor/);
});

// ---------------------------------------------------------------------------
// 6. 大文件对拍：窗口化的偏移回填必须与内置一致
// ---------------------------------------------------------------------------

test("对拍 5：大文件中部改动，窗口偏移回填与内置一致", async () => {
  const rows = Array.from({ length: 200 }, (_, index) => `row${String(index + 1).padStart(3, "0")}`);
  const content = `${rows.join("\n")}\n`;
  const { builtIn, anchor: anchored, builtInText, anchorText } = await compareWithBuiltIn(
    content,
    [{ oldText: "row100", newText: "row100-changed" }],
    [{ op: "replace_range", startAnchor: anchor(content, 100), newText: "row100-changed" }],
  );
  assert.equal(anchored.diff, builtIn.diff);
  assert.equal(anchored.patch, builtIn.patch);
  assert.equal(anchored.firstChangedLine, builtIn.firstChangedLine);
  assert.equal(anchorText, builtInText);
  // 改动在文件中部：两侧各有跳过标记，hunk 行号必须回到 100 附近而不是窗口内相对行号。
  assert.equal(builtIn.firstChangedLine, 100);
  assert.match(builtIn.patch, /^@@ -96,\d+ \+96,\d+ @@$/m);
});

test("对拍 6：大文件两处远距离改动，多 hunk 与内置一致", async () => {
  const rows = Array.from({ length: 200 }, (_, index) => `row${String(index + 1).padStart(3, "0")}`);
  const content = `${rows.join("\n")}\n`;
  const { builtIn, anchor: anchored } = await compareWithBuiltIn(
    content,
    [
      { oldText: "row050", newText: "row050-changed" },
      { oldText: "row150\nrow151", newText: "row150-changed\nrow151" },
    ],
    [
      { op: "replace_range", startAnchor: anchor(content, 50), newText: "row050-changed" },
      {
        op: "replace_range",
        startAnchor: anchor(content, 150),
        endAnchor: anchor(content, 151),
        newText: "row150-changed\nrow151",
      },
    ],
  );
  assert.equal(anchored.diff, builtIn.diff);
  assert.equal(anchored.patch, builtIn.patch);
  assert.equal(anchored.firstChangedLine, builtIn.firstChangedLine);
  assert.equal(builtIn.patch.match(/^@@ /gm)?.length, 2);
});

test("对拍 7：CRLF + BOM 文件，details 与写盘字节都与内置一致", async () => {
  const content = "\uFEFFalpha\r\nbeta\r\ngamma\r\n";
  const { builtIn, anchor: anchored, builtInText, anchorText } = await compareWithBuiltIn(
    content,
    [{ oldText: "beta", newText: "BETA" }],
    [{ op: "replace_range", startAnchor: anchor(content, 2), newText: "BETA" }],
  );
  assert.equal(anchored.diff, builtIn.diff);
  assert.equal(anchored.patch, builtIn.patch);
  assert.equal(anchored.firstChangedLine, builtIn.firstChangedLine);
  // 行尾与 BOM 必须原样保留，且两边写出的字节完全相同。
  assert.equal(anchorText, "\uFEFFalpha\r\nBETA\r\ngamma\r\n");
  assert.equal(builtInText, anchorText);
});
