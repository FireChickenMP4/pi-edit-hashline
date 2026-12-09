/**
 * Stage 0 单元测试：行哈希与文本归一化。
 * 所有期望值都写死成具体字面量，避免"用同一实现再算一次"的同义反复。
 */

import { strict as assert } from "node:assert";
import { test } from "node:test";
import { decodeFile, encodeFile, joinLines, lineHash, splitLines, trimmedLineHash } from "../src/hash.ts";

test("lineHash 对同一输入稳定", () => {
  // 连续 100 次调用必须给出同一个值，且与写死的期望一致。
  for (let i = 0; i < 100; i += 1) {
    assert.equal(lineHash("const x = 1;"), "851");
  }
});

test("lineHash 对缩进敏感", () => {
  assert.equal(lineHash("  a"), "984");
  assert.equal(lineHash("a"), "92c");
  assert.notEqual(lineHash("  a"), lineHash("a"));
  // 多一层缩进也必须是另一个哈希。
  assert.notEqual(lineHash("  indented line"), lineHash("    indented line"));
});

test("lineHash 对尾随空格敏感", () => {
  assert.equal(lineHash("a  "), "b8c");
  assert.equal(lineHash("a"), "92c");
  assert.notEqual(lineHash("a  "), lineHash("a"));
});

test("lineHash 剥掉末尾的 \\r", () => {
  assert.equal(lineHash("a\r"), "92c");
  assert.equal(lineHash("a\r"), lineHash("a"));
  // 只剥一个：CRLF 之外多出来的 \r 仍参与哈希。
  assert.notEqual(lineHash("a\r\r"), lineHash("a"));
});

test("lineHash 输出 3 位小写 hex", () => {
  const samples = [
    "",
    "a",
    "const x = 1;",
    "return 42;",
    "function main() {",
    "}",
    "# 标题",
    "  indented line",
    "\t tab",
  ];
  for (const sample of samples) {
    assert.match(lineHash(sample), /^[0-9a-f]{3}$/);
  }
  // 有前导零的用例确认 padStart 生效。
  assert.equal(lineHash("return 42;"), "070");
});

test("lineHash 空行", () => {
  assert.equal(lineHash(""), "dc5");
  // 纯 \r 剥掉后等价于空行。
  assert.equal(lineHash("\r"), "dc5");
  // 只有空白字符就不是空行了。
  assert.notEqual(lineHash(" "), lineHash(""));
});

test("lineHash 对多字节 UTF-8 稳定", () => {
  assert.equal(lineHash("中文行"), "d4a");
  assert.equal(lineHash("😀 emoji"), "546");
  assert.notEqual(lineHash("中文行"), lineHash("😀 emoji"));
  // 多字节字符按 UTF-8 字节参与哈希：同一行重复调用一致。
  for (let i = 0; i < 10; i += 1) {
    assert.equal(lineHash("中文行"), "d4a");
  }
});

test("trimmedLineHash 忽略首尾空白", () => {
  assert.equal(trimmedLineHash("  indented line  "), "3c4");
  assert.equal(trimmedLineHash("indented line"), "3c4");
  assert.equal(trimmedLineHash("indented line"), trimmedLineHash("\tindented line\t"));
  // 与不 trim 的 lineHash 区分开。
  assert.notEqual(trimmedLineHash("  indented line  "), lineHash("  indented line  "));
  // 中间空白不会被吃掉。
  assert.notEqual(trimmedLineHash("a  b"), trimmedLineHash("a b"));
});

test("decodeFile 判定 BOM / CRLF / 无末尾换行", () => {
  const decoded = decodeFile("\uFEFFa\r\nb");
  assert.equal(decoded.hasBom, true);
  assert.equal(decoded.eol, "\r\n");
  assert.equal(decoded.hasTrailingNewline, false);
  assert.equal(decoded.text, "a\nb");

  // Buffer 输入与字符串输入结果一致。
  const fromBuffer = decodeFile(Buffer.from("\uFEFFa\r\nb", "utf-8"));
  assert.deepEqual(fromBuffer, decoded);

  // LF 文件 + 末尾换行。
  assert.deepEqual(decodeFile("a\nb\n"), { text: "a\nb\n", hasBom: false, eol: "\n", hasTrailingNewline: true });
  // 空文件：无 BOM、默认 LF、无末尾换行。
  assert.deepEqual(decodeFile(""), { text: "", hasBom: false, eol: "\n", hasTrailingNewline: false });
  // 单行无换行。
  assert.deepEqual(decodeFile("abc"), { text: "abc", hasBom: false, eol: "\n", hasTrailingNewline: false });
  // 只有 BOM 的文件。
  assert.deepEqual(decodeFile("\uFEFF"), { text: "", hasBom: true, eol: "\n", hasTrailingNewline: false });
});

test("splitLines 保留末尾空行语义", () => {
  assert.deepEqual(splitLines(""), []);
  assert.deepEqual(splitLines("a"), ["a"]);
  assert.deepEqual(splitLines("a\n"), ["a"]);
  assert.deepEqual(splitLines("a\n\n"), ["a", ""]);
  assert.deepEqual(splitLines("a\nb"), ["a", "b"]);
  assert.deepEqual(splitLines("\n"), [""]);
});

test("splitLines 与 joinLines 互逆", () => {
  assert.equal(joinLines([]), "");
  assert.equal(joinLines(["a"]), "a\n");
  assert.equal(joinLines(["a", ""]), "a\n\n");

  const arrays = [[], ["a"], ["a", ""], ["a", "b"], ["", ""], ["中文", "😀", ""]];
  for (const lines of arrays) {
    assert.deepEqual(splitLines(joinLines(lines)), lines);
  }

  // 以换行结尾的文本（空文本也算）可以原样往返。
  for (const text of ["", "a\n", "a\n\n", "a\nb\n", "\n"]) {
    assert.equal(joinLines(splitLines(text)), text);
  }

  // 末行不带换行的文本靠 encodeFile 的 meta 还原，joinLines 不承担这条信息。
  assert.equal(encodeFile(["a"], { hasBom: false, eol: "\n", hasTrailingNewline: false }), "a");
});

test("encodeFile 按 meta 还原 BOM 与行尾", () => {
  assert.equal(
    encodeFile(["a", "b"], { hasBom: true, eol: "\r\n", hasTrailingNewline: true }),
    "\uFEFFa\r\nb\r\n",
  );
  assert.equal(encodeFile([], { hasBom: false, eol: "\n", hasTrailingNewline: false }), "");
  assert.equal(encodeFile([], { hasBom: true, eol: "\r\n", hasTrailingNewline: true }), "\uFEFF");
  assert.equal(encodeFile(["a", ""], { hasBom: false, eol: "\n", hasTrailingNewline: true }), "a\n\n");
});

test("decodeFile / encodeFile 对多种文件原样往返", () => {
  const texts = ["", "a", "a\n", "a\n\n", "a\r\nb", "\uFEFFx\r\ny\r\n", "中文\n😀\n", "\uFEFF"];
  for (const text of texts) {
    const decoded = decodeFile(text);
    assert.equal(encodeFile(splitLines(decoded.text), decoded), text);
  }
});
