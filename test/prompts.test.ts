/**
 * Stage 1 单测：提示词的两条硬约束。
 *
 * 1) 每套 `promptSnippet + promptGuidelines` 的总 UTF-8 字节数 <= 1536；
 * 2) hashline 那套必须覆盖四点：强引导 anchorEdits、禁止裸哈希/裸行号、禁止前缀污染、区间与文件头插法。
 */

import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  hashlineEditPrompts,
  type PromptContribution,
  readPrompts,
  replaceEditPrompts,
  replaceReadPrompts,
  selectEditPrompts,
  selectReadPrompts,
} from "../src/prompts.ts";

const MAX_BYTES = 1536;

function totalBytes(prompts: PromptContribution): number {
  return Buffer.byteLength(
    [prompts.promptSnippet, ...prompts.promptGuidelines].join("\n"),
    "utf-8",
  );
}

test(`每套提示词总字节数不超过 ${MAX_BYTES}`, () => {
  const sets: ReadonlyArray<readonly [string, PromptContribution]> = [
    ["hashlineEdit", hashlineEditPrompts],
    ["replaceEdit", replaceEditPrompts],
    ["hashlineRead", readPrompts],
    ["replaceRead", replaceReadPrompts],
  ];
  for (const [name, prompts] of sets) {
    assert.ok(totalBytes(prompts) <= MAX_BYTES, `${name}: ${totalBytes(prompts)} 字节`);
  }
});

test("hashline 提示词覆盖四点硬要求", () => {
  const text = [hashlineEditPrompts.promptSnippet, ...hashlineEditPrompts.promptGuidelines].join("\n");
  // 1. 强引导：带前缀时默认用 anchorEdits。
  assert.match(text, /anchorEdits` by default/);
  // 2. 防裸哈希/裸行号，并给出完整写法示例。
  assert.match(text, /"3:173"/);
  assert.match(text, /bare hash/);
  assert.match(text, /bare line number/);
  // 3. 防前缀污染：newText 不带 `line:hash|` 前缀。
  assert.match(text, /newText/);
  assert.match(text, /line:hash\|/);
  // 4. 区间约定：闭区间、省略 endAnchor 为单行、文件头用 insert_after + 0:000。
  assert.match(text, /inclusive line range/);
  assert.match(text, /omit `endAnchor`/);
  assert.match(text, /insert_after/);
  assert.match(text, /"0:000"/);
});

test("replace 提示词完全不提锚点，且要求 oldText 唯一", () => {
  const text = [replaceEditPrompts.promptSnippet, ...replaceEditPrompts.promptGuidelines].join("\n");
  // 零锚点税：B0 对照组与主力 DeepSeek 的系统提示里不该出现 anchorEdits / line:hash 任何一个词。
  assert.equal(text.includes("anchorEdits"), false);
  assert.equal(/line:hash/.test(text), false);
  assert.match(text, /oldText must exactly and uniquely match/);
});

test("selectEditPrompts 按协议开关切换", () => {
  assert.equal(selectEditPrompts(true), hashlineEditPrompts);
  assert.equal(selectEditPrompts(false), replaceEditPrompts);
});

test("read 提示词两套：replace 档一个字都不提前缀", () => {
  assert.equal(selectReadPrompts(true), readPrompts);
  assert.equal(selectReadPrompts(false), replaceReadPrompts);
  const replaceText = [replaceReadPrompts.promptSnippet, ...replaceReadPrompts.promptGuidelines].join("\n");
  // 不透传前缀的档位提到 `line:hash|` 只会让模型自己编锚点。
  assert.equal(/line:hash/.test(replaceText), false);
  assert.equal(/anchor/i.test(replaceText), false);
  // hashline 档必须把它说明成 edit 的锚点。
  const hashlineText = [readPrompts.promptSnippet, ...readPrompts.promptGuidelines].join("\n");
  assert.match(hashlineText, /line:hash\|/);
  assert.match(hashlineText, /anchor/);
});
