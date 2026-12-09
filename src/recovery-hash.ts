/**
 * 锚点恢复链 L0 -> L1 -> L4（刻意没有 L2 中间层）。
 *
 * - L0：目标行的哈希精确命中，由 applier.ts 完成；本模块先做一次同样的精确判定，命中就原样透传。
 * - L1：L0 失配时在目标行前后 `L1_WINDOW_LINES` 行内找同哈希的行。**只在窗口内恰好 1 个候选时**才认，
 *   2 个及以上一律拒绝猜测，因为"随便挑一个"在重构后的大文件里会把改动写到错误的同内容行上。
 * - L4：失配或歧义都不写盘，返回结构化错误 + 目标行前后 `L4_RADIUS_LINES` 行的最新 `行号:hash|内容` 快照，
 *   让模型直接用当前锚点重试，而不是重读整个文件。
 *
 * 这里只做定位：把 op 的行号改写成命中行，随后仍交给 applier 做全量预检（越界、重叠、noop）与原子写盘。
 * 因此偏移后的区间重叠、同一次调用里两条操作撞到同一行，都会在写盘前被 applier 拦住。
 */

import { lineHash } from "./hash.ts";
import type { AnchorPosition, ParsedAnchorOp } from "./protocol.ts";

/** L1 搜索窗口：目标行前后各 12 行。 */
export const L1_WINDOW_LINES = 12;
/** L4 快照半径：目标行前后各 3 行，即最多 7 行。 */
export const L4_RADIUS_LINES = 3;

/** 锚点无法定位的原因。`inverted` 表示区间两端各自命中，但偏移后起点跑到了终点之后。 */
export type AnchorMismatchReason = "beyond-eof" | "not-found" | "ambiguous" | "inverted";

/** 单个锚点的定位失败。`candidates` 只在 `ambiguous` 时非空。 */
export interface AnchorMismatch {
  /** 报错里对锚点的称呼，如 `anchorEdits[0].startAnchor` */
  label: string;
  anchor: AnchorPosition;
  reason: AnchorMismatchReason;
  /** 窗口内同哈希的候选行（1-based） */
  candidates: number[];
  /** L4 快照的中心行（目标行夹到 [1, 行数]） */
  centerLine: number;
  /** `inverted` 时记录区间另一端换算后的行号 */
  endLine?: number;
}

/** 一次成功偏移：`from` 是调用方给的锚点，`to` 是实际命中行。 */
export interface AnchorShift {
  label: string;
  from: AnchorPosition;
  to: AnchorPosition;
}

export interface ResolvedAnchors {
  /** 行号已改写成命中行的操作，可直接交给 applier */
  ops: ParsedAnchorOp[];
  shifts: AnchorShift[];
  /** 附在成功返回文本里的说明，形如 `anchor shifted: 3:173->5:173` */
  notes: string[];
}

/** 快照里一行的渲染形态，与 read 输出的锚点前缀保持一致。 */
function renderAnchorLine(line: number, text: string): string {
  return `${line}:${lineHash(text)}|${text}`;
}

/**
 * 目标行前后 `radius` 行的最新快照，最多 `radius * 2 + 1` 行。
 * 行号与哈希都按当前文件现算，模型可以原样复制去重试。
 */
export function formatSnapshot(lines: string[], centerLine: number, radius = L4_RADIUS_LINES): string {
  if (lines.length === 0) return "  (the file has no lines)";
  const from = Math.max(1, centerLine - radius);
  const to = Math.min(lines.length, centerLine + radius);
  const rendered: string[] = [];
  for (let line = from; line <= to; line += 1) rendered.push(`  ${renderAnchorLine(line, lines[line - 1])}`);
  return rendered.join("\n");
}

/**
 * 纯行号快照：`  1 | def f():`，**不带**哈希。
 *
 * `replace-recovery` 档刻意不向模型暴露 `行号:hash|` 前缀（那是 hashline 的输入税与格式约定），
 * 否则 DeepSeek 这类不该走锚点的模型会看到锚点格式并开始模仿。
 */
export function formatPlainSnapshot(lines: string[], centerLine: number, radius = L4_RADIUS_LINES): string {
  if (lines.length === 0) return "  (the file has no lines)";
  const from = Math.max(1, centerLine - radius);
  const to = Math.min(lines.length, centerLine + radius);
  const width = String(to).length;
  const rendered: string[] = [];
  for (let line = from; line <= to; line += 1) {
    rendered.push(`  ${String(line).padStart(width, " ")} | ${lines[line - 1]}`);
  }
  return rendered.join("\n");
}

/** 把行号夹到文件范围内；空文件返回 0，由 formatSnapshot 输出空文件提示。 */
function clampLine(line: number, lineCount: number): number {
  if (lineCount === 0) return 0;
  return Math.min(Math.max(line, 1), lineCount);
}

/**
 * 单个锚点的定位：先 L0 精确命中，再 L1 窗口搜索。
 * 返回命中行号或一条 `AnchorMismatch`；调用方用 `"reason" in result` 区分。
 */
function locateAnchor(
  anchor: AnchorPosition,
  label: string,
  lines: string[],
  windowSize: number,
): { line: number } | AnchorMismatch {
  if (anchor.line >= 1 && anchor.line <= lines.length && lineHash(lines[anchor.line - 1]) === anchor.hash) {
    return { line: anchor.line };
  }

  // L1：目标行已被 L0 否掉，因此只看窗口里的其他行。
  const from = Math.max(1, anchor.line - windowSize);
  const to = Math.min(lines.length, anchor.line + windowSize);
  const candidates: number[] = [];
  for (let line = from; line <= to; line += 1) {
    if (line === anchor.line) continue;
    if (lineHash(lines[line - 1]) === anchor.hash) candidates.push(line);
  }

  if (candidates.length === 1) return { line: candidates[0] };

  const centerLine = clampLine(anchor.line, lines.length);
  if (candidates.length === 0) {
    const reason: AnchorMismatchReason = anchor.line > lines.length ? "beyond-eof" : "not-found";
    return { label, anchor, reason, candidates, centerLine };
  }
  return { label, anchor, reason: "ambiguous", candidates, centerLine };
}

/** 一条失败的文字说明（不含快照），快照由 AnchorResolutionError 统一拼在后面。 */
function describeMismatch(mismatch: AnchorMismatch, windowSize: number, lineCount: number): string {
  const target = `${mismatch.anchor.line}:${mismatch.anchor.hash}`;
  if (mismatch.reason === "ambiguous") {
    return `${mismatch.label} "${target}" does not match line ${mismatch.anchor.line}, and hash "${mismatch.anchor.hash}" appears ${mismatch.candidates.length} times within ±${windowSize} lines of it (lines ${mismatch.candidates.join(", ")}). Which one is meant is ambiguous, so nothing was written: guessing between same-hash lines would edit the wrong line.`;
  }
  if (mismatch.reason === "inverted") {
    return `${mismatch.label} "${target}" resolved to line ${mismatch.centerLine}, but the range's end anchor resolved to line ${mismatch.endLine ?? "?"}, which is before the start. A shifted range must still run from the smaller line to the larger one, so nothing was written.`;
  }
  if (mismatch.reason === "beyond-eof") {
    return `${mismatch.label} "${target}" is beyond the end of the file, which has ${lineCount} line(s), and no line within ±${windowSize} lines of it has hash "${mismatch.anchor.hash}". Nothing was written.`;
  }
  return `${mismatch.label} "${target}" does not match line ${mismatch.anchor.line}, and no other line within ±${windowSize} lines of it has hash "${mismatch.anchor.hash}". Nothing was written.`;
}

/**
 * 锚点定位失败的统一错误。
 *
 * 消息里带上当前文件的 `行号:hash|` 快照，并要求模型直接拿这些锚点重试 `anchorEdits`（不必重读）；
 * 这里刻意不提 `edits`：第一次失配时 L1 已经自动试过，改换协议不是首选动作。
 * 连续失配的熔断引导由 circuit-breaker.ts 追加，本模块不感知会话状态。
 */
export class AnchorResolutionError extends Error {
  readonly mismatches: AnchorMismatch[];

  constructor(mismatches: AnchorMismatch[], lines: string[], windowSize: number) {
    const paragraphs = mismatches.map((mismatch) => describeMismatch(mismatch, windowSize, lines.length));
    const blocks = mismatches.map((mismatch) => {
      const header = `Around line ${mismatch.centerLine} the file currently reads:`;
      const parts = [header, formatSnapshot(lines, mismatch.centerLine)];
      if (mismatch.reason === "ambiguous") {
        const candidates = mismatch.candidates
          .map((line) => `  ${renderAnchorLine(line, lines[line - 1])}`)
          .join("\n");
        parts.push(
          `All ${mismatch.candidates.length} candidates with hash "${mismatch.anchor.hash}" within the window (lines ${mismatch.candidates.join(", ")}):`,
          candidates,
        );
      }
      return parts.join("\n");
    });
    const instruction =
      "The anchors above are the current file content, so copy them into `anchorEdits` and retry directly; there is no need to re-read the file.";
    super([...paragraphs, ...blocks, instruction].join("\n\n"));
    this.name = "AnchorResolutionError";
    this.mismatches = mismatches;
  }
}

/**
 * 把一组锚点操作的行号换算成当前文件里的命中行。
 *
 * 全部操作都处理完才决定成败：一次列出所有失配的锚点，模型可以在同一次修正里补齐。
 * 任一锚点失配即抛 `AnchorResolutionError`，调用方据此拒绝写盘。
 */
export function resolveAnchors(
  ops: ParsedAnchorOp[],
  lines: string[],
  windowSize = L1_WINDOW_LINES,
): ResolvedAnchors {
  const mismatches: AnchorMismatch[] = [];
  const shifts: AnchorShift[] = [];
  const notes: string[] = [];
  const resolved: ParsedAnchorOp[] = [];

  /** 记一次偏移；L0 命中时 from 与 to 相同，不记。 */
  const noteShift = (label: string, from: AnchorPosition, line: number): AnchorPosition => {
    if (line === from.line) return from;
    const to: AnchorPosition = { line, hash: from.hash };
    shifts.push({ label, from, to });
    notes.push(`anchor shifted: ${from.line}:${from.hash}->${line}:${from.hash}`);
    return to;
  };

  for (const op of ops) {
    if (op.kind === "insert_after") {
      // `0:000` 是文件起始边界，不参与哈希校验，保持原样。
      if (op.after.line === 0) {
        resolved.push(op);
        continue;
      }
      const label = `anchorEdits[${op.index}].anchor`;
      const located = locateAnchor(op.after, label, lines, windowSize);
      if ("reason" in located) {
        mismatches.push(located);
        continue;
      }
      resolved.push({ ...op, after: noteShift(label, op.after, located.line) });
      continue;
    }

    const startLabel = `anchorEdits[${op.index}].startAnchor`;
    const start = locateAnchor(op.start, startLabel, lines, windowSize);
    if ("reason" in start) {
      mismatches.push(start);
      continue;
    }
    // 单行区间只解析一次：端点相同，重复解析会得到同一条结论。
    let end = start;
    if (op.end.line !== op.start.line) {
      const endLabel = `anchorEdits[${op.index}].endAnchor`;
      const locatedEnd = locateAnchor(op.end, endLabel, lines, windowSize);
      if ("reason" in locatedEnd) {
        mismatches.push(locatedEnd);
        continue;
      }
      end = locatedEnd;
    }
    if (end.line < start.line) {
      mismatches.push({
        label: startLabel,
        anchor: op.start,
        reason: "inverted",
        candidates: [],
        centerLine: clampLine(start.line, lines.length),
        endLine: end.line,
      });
      continue;
    }
    const shiftedStart = noteShift(startLabel, op.start, start.line);
    const shiftedEnd = op.end.line === op.start.line ? shiftedStart : noteShift(`anchorEdits[${op.index}].endAnchor`, op.end, end.line);
    resolved.push({ ...op, start: shiftedStart, end: shiftedEnd });
  }

  if (mismatches.length > 0) throw new AnchorResolutionError(mismatches, lines, windowSize);
  return { ops: resolved, shifts, notes };
}
