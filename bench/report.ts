#!/usr/bin/env node
/**
 * Stage 4A 报表：读 results.jsonl，按模型独立出 Markdown 报表与控制台摘要。
 *
 * 硬约束：
 * - 绝不跨模型混算。每个模型一节，节内的组间对比只在该模型的 run 内配对。
 * - McNemar 精确检验与 bootstrap 都不引依赖：二项分布用对数组合数自算，
 *   bootstrap 用固定种子的 mulberry32，按 taskId 整簇重采样（同一题的多次 repeat 一起抽）。
 *
 * 用法见 `node bench/report.ts --help`。
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

const DEFAULT_RESULTS = "/tmp/pi-hashline-bench/results.jsonl";
const GROUP_ORDER = ["A", "B0", "B1"];
const DIFFICULTY_ORDER = ["L1", "L2", "L3"];
const BOOTSTRAP_ITERATIONS = 2000;
const BOOTSTRAP_SEED = 20261209;

/** 裁决矩阵阈值，规则文字与 runner/README 保持同一套口径。 */
const HASH_PASS_GAIN_PP = 3;
const HASH_FIRST_EDIT_GAIN_PP = 8;
const HASH_TOKEN_BUDGET_PCT = 5;
const REPLACE_EDIT_FAIL_DROP = 0.3;
const HASH_PASS_DROP_PP = 1;
const HASH_TOKEN_LIMIT_PCT = 10;
const HASH_TOOL_CALL_LIMIT_RATIO = 1.2;
const NOISE_BAND_PP = 2;
const EARLY_STOP_PASS_DROP_PP = 10;
const EARLY_STOP_TOKEN_GAIN_PCT = 15;

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
}

/** results.jsonl 的一行。字段可能在半成品数据里缺失，读取时统一兜底。 */
interface Row {
  runId: string;
  model: string;
  group: string;
  phase: string;
  repeat: number;
  taskId: string;
  lang: string;
  difficulty: string;
  passed: boolean;
  verifyExit: number;
  verifyOutputTail: string;
  stalled: boolean;
  stalledReason: string;
  setupFailed: boolean;
  durationMs: number;
  toolCalls: number;
  editCalls: number;
  editFailedCalls: number;
  anchorEditCalls: number;
  plainEditCalls: number;
  firstEditOk: boolean;
  assistantTurns: number;
  tokens: Tokens;
  lastEditError: string;
  finalEditMode: string;
  /** 老结果文件没有该字段，按 0 处理。 */
  anchorLeak: number;
  timestamp: string;
}

interface TokenSummary {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
}

interface GroupStats {
  group: string;
  rows: Row[];
  total: number;
  passes: number;
  passRate: number;
  byDifficulty: Map<string, { total: number; passes: number }>;
  editRuns: number;
  firstEditOkRuns: number;
  firstEditRate: number;
  editCalls: number;
  editFailedCalls: number;
  editFailRate: number;
  anchorEditCalls: number;
  anchorUseRate: number;
  /** B0 纯净性：该组所有 run 的工具事件里出现锚点痕迹的总次数（B0 必须为 0）。 */
  anchorLeak: number;
  avgToolCalls: number;
  medianDurationMs: number;
  stalledRuns: number;
  stalledRate: number;
  /** 剔除卡死（工具轮数/超时熔断）后的通过率：把"没做完"与"做完但错了"分开看。 */
  completedRuns: number;
  completedPassRate: number;
  tokenMean: TokenSummary;
  tokenMedian: TokenSummary;
}

interface PairedStats {
  pairs: number;
  wins: number;
  losses: number;
  ties: number;
  /** other - A 的通过率差，单位是比例（0.03 = +3pp）。 */
  passDiff: number;
  pValue: number;
  ci: [number, number] | null;
}

interface Verdict {
  label: string;
  rule: string;
  detail: string;
}

interface Options {
  resultsPath: string;
  phase: string;
  mdPath: string;
  help: boolean;
}

// ---------------------------------------------------------------------------
// 读取
// ---------------------------------------------------------------------------

function fail(message: string): never {
  console.error(`[错误] ${message}`);
  process.exit(1);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function normalizeRow(raw: Record<string, unknown>, index: number): Row {
  const tokens = asRecord(raw.tokens);
  const runId = str(raw.runId);
  if (!runId) fail(`results.jsonl 第 ${index + 1} 行缺少 runId`);
  return {
    runId,
    model: str(raw.model),
    group: str(raw.group) || "A",
    phase: str(raw.phase),
    repeat: num(raw.repeat),
    taskId: str(raw.taskId),
    lang: str(raw.lang),
    difficulty: str(raw.difficulty),
    passed: raw.passed === true,
    verifyExit: num(raw.verifyExit),
    verifyOutputTail: str(raw.verifyOutputTail),
    stalled: raw.stalled === true,
    stalledReason: str(raw.stalledReason),
    setupFailed: raw.setupFailed === true,
    durationMs: num(raw.durationMs),
    toolCalls: num(raw.toolCalls),
    editCalls: num(raw.editCalls),
    editFailedCalls: num(raw.editFailedCalls),
    anchorLeak: num(raw.anchorLeak),
    anchorEditCalls: num(raw.anchorEditCalls),
    plainEditCalls: num(raw.plainEditCalls),
    firstEditOk: raw.firstEditOk === true,
    assistantTurns: num(raw.assistantTurns),
    tokens: {
      input: num(tokens.input),
      output: num(tokens.output),
      cacheRead: num(tokens.cacheRead),
      cacheWrite: num(tokens.cacheWrite),
      totalTokens: num(tokens.totalTokens),
    },
    lastEditError: str(raw.lastEditError),
    finalEditMode: str(raw.finalEditMode) || "none",
    timestamp: str(raw.timestamp),
  };
}

function loadRows(path: string, phase: string): Row[] {
  if (!existsSync(path)) fail(`结果文件不存在: ${path}`);
  const rows: Row[] = [];
  const lines = readFileSync(path, "utf-8").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // 进程被杀可能留下半行，跳过比中断报表更合适。
      console.error(`[警告] 跳过第 ${i + 1} 行：不是合法 JSON`);
      continue;
    }
    rows.push(normalizeRow(asRecord(parsed), i));
  }
  if (phase) {
    const filtered = rows.filter((row) => row.phase === phase);
    if (filtered.length === 0) fail(`phase=${phase} 过滤后没有数据（共 ${rows.length} 行）`);
    return filtered;
  }
  if (rows.length === 0) fail(`结果文件为空: ${path}`);
  return rows;
}

// ---------------------------------------------------------------------------
// 基础统计
// ---------------------------------------------------------------------------

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function tokenSummary(rows: Row[]): { mean: TokenSummary; median: TokenSummary } {
  const field = (key: keyof Tokens) => rows.map((row) => row.tokens[key]);
  return {
    mean: {
      input: mean(field("input")),
      output: mean(field("output")),
      cacheRead: mean(field("cacheRead")),
      cacheWrite: mean(field("cacheWrite")),
      totalTokens: mean(field("totalTokens")),
    },
    median: {
      input: median(field("input")),
      output: median(field("output")),
      cacheRead: median(field("cacheRead")),
      cacheWrite: median(field("cacheWrite")),
      totalTokens: median(field("totalTokens")),
    },
  };
}

function buildGroupStats(group: string, rows: Row[]): GroupStats {
  const byDifficulty = new Map<string, { total: number; passes: number }>();
  for (const row of rows) {
    const key = row.difficulty || "未标注";
    const bucket = byDifficulty.get(key) ?? { total: 0, passes: 0 };
    bucket.total += 1;
    if (row.passed) bucket.passes += 1;
    byDifficulty.set(key, bucket);
  }

  const editCalls = rows.reduce((sum, row) => sum + row.editCalls, 0);
  const editFailedCalls = rows.reduce((sum, row) => sum + row.editFailedCalls, 0);
  const anchorLeak = rows.reduce((sum, row) => sum + row.anchorLeak, 0);
  const anchorEditCalls = rows.reduce((sum, row) => sum + row.anchorEditCalls, 0);
  const editRuns = rows.filter((row) => row.editCalls > 0);
  const firstEditOkRuns = editRuns.filter((row) => row.firstEditOk);
  const passes = rows.filter((row) => row.passed).length;
  const tokens = tokenSummary(rows);
  const stalledRuns = rows.filter((row) => row.stalled).length;
  const completed = rows.filter((row) => !row.stalled && !row.setupFailed);

  return {
    group,
    rows,
    total: rows.length,
    passes,
    passRate: rows.length > 0 ? passes / rows.length : 0,
    byDifficulty,
    editRuns: editRuns.length,
    firstEditOkRuns: firstEditOkRuns.length,
    // 首改成功率的分母只算真的发起过 edit 的 run：一上来就放弃的 run 不该稀释该指标。
    firstEditRate: editRuns.length > 0 ? firstEditOkRuns.length / editRuns.length : 0,
    editCalls,
    editFailedCalls,
    editFailRate: editCalls > 0 ? editFailedCalls / editCalls : 0,
    anchorEditCalls,
    anchorUseRate: editCalls > 0 ? anchorEditCalls / editCalls : 0,
    anchorLeak,
    avgToolCalls: mean(rows.map((row) => row.toolCalls)),
    medianDurationMs: median(rows.map((row) => row.durationMs)),
    stalledRuns,
    stalledRate: rows.length > 0 ? stalledRuns / rows.length : 0,
    completedRuns: completed.length,
    completedPassRate: completed.length > 0 ? completed.filter((row) => row.passed).length / completed.length : 0,
    tokenMean: tokens.mean,
    tokenMedian: tokens.median,
  };
}

// ---------------------------------------------------------------------------
// McNemar 精确检验
// ---------------------------------------------------------------------------

/** log C(n, k)，n 可能到几十，直接算阶乘会溢出，用求和规避大整数。 */
function logBinom(n: number, k: number): number {
  let sum = 0;
  for (let i = 1; i <= k; i += 1) sum += Math.log(n - k + i) - Math.log(i);
  return sum;
}

/**
 * 双侧精确 McNemar：在 b+c 个不一致对上做 Binomial(b+c, 0.5)，
 * p = 2 * P(X <= min(b, c))，上限 1。没有不一致对时 p=1。
 */
function mcnemarExact(b: number, c: number): number {
  const n = b + c;
  if (n === 0) return 1;
  const tail = Math.min(b, c);
  let logSum = -Infinity;
  for (let i = 0; i <= tail; i += 1) {
    const logTerm = logBinom(n, i) - n * Math.log(2);
    logSum = logSum === -Infinity ? logTerm : Math.log(Math.exp(logSum) + Math.exp(logTerm));
  }
  return Math.min(1, 2 * Math.exp(logSum));
}

// ---------------------------------------------------------------------------
// 按 task 聚类的 bootstrap
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const position = (sorted.length - 1) * p;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

/**
 * 通过率差值的 95% CI：重采样单位是 taskId，同一题的多个 repeat 作为整簇一起进出，
 * 否则 repeat 之间强相关会把区间压窄。
 */
function bootstrapDiffCI(pairsByTask: Map<string, Array<{ a: boolean; other: boolean }>>): [number, number] | null {
  const tasks = [...pairsByTask.values()].filter((pairs) => pairs.length > 0);
  if (tasks.length === 0) return null;

  const random = mulberry32(BOOTSTRAP_SEED);
  const diffs: number[] = [];
  for (let iteration = 0; iteration < BOOTSTRAP_ITERATIONS; iteration += 1) {
    let aPasses = 0;
    let otherPasses = 0;
    let total = 0;
    for (let pick = 0; pick < tasks.length; pick += 1) {
      const cluster = tasks[Math.floor(random() * tasks.length)];
      for (const pair of cluster) {
        total += 1;
        if (pair.a) aPasses += 1;
        if (pair.other) otherPasses += 1;
      }
    }
    if (total > 0) diffs.push((otherPasses - aPasses) / total);
  }
  if (diffs.length === 0) return null;
  diffs.sort((left, right) => left - right);
  return [percentile(diffs, 0.025), percentile(diffs, 0.975)];
}

// ---------------------------------------------------------------------------
// 配对比较
// ---------------------------------------------------------------------------

function pairKey(row: Row): string {
  return `${row.taskId}|${row.repeat}`;
}

function pairedStats(aRows: Row[], otherRows: Row[]): PairedStats | null {
  const aByKey = new Map<string, Row>();
  for (const row of aRows) aByKey.set(pairKey(row), row);

  let wins = 0;
  let losses = 0;
  let ties = 0;
  let aPasses = 0;
  let otherPasses = 0;
  const pairsByTask = new Map<string, Array<{ a: boolean; other: boolean }>>();

  for (const other of otherRows) {
    const a = aByKey.get(pairKey(other));
    if (!a) continue;
    aPasses += a.passed ? 1 : 0;
    otherPasses += other.passed ? 1 : 0;
    // W = 该组通过且 A 没通过；L 相反；T 两边一致。
    if (other.passed && !a.passed) wins += 1;
    else if (!other.passed && a.passed) losses += 1;
    else ties += 1;

    const cluster = pairsByTask.get(other.taskId) ?? [];
    cluster.push({ a: a.passed, other: other.passed });
    pairsByTask.set(other.taskId, cluster);
  }

  const pairs = wins + losses + ties;
  if (pairs === 0) return null;

  return {
    pairs,
    wins,
    losses,
    ties,
    passDiff: (otherPasses - aPasses) / pairs,
    pValue: mcnemarExact(wins, losses),
    ci: bootstrapDiffCI(pairsByTask),
  };
}

// ---------------------------------------------------------------------------
// 失败归因（启发式）
// ---------------------------------------------------------------------------

const PROTOCOL_PATTERNS = [
  /anchor/i,
  /hash/i,
  /锚点/,
  /startanchor/i,
  /endanchor/i,
  /oldtext/i,
  /did not match/i,
  /mismatch/i,
  /not found/i,
];

const RECOVERY_PATTERNS = [
  /recover/i,
  /similar/i,
  /ambiguous/i,
  /not unique/i,
  /multiple matches/i,
  /snapshot/i,
  /refus/i,
  /恢复/,
  /快照/,
  /唯一/,
  /无法确定/,
];

const BUCKETS = [
  "协议/锚点失配",
  "L1/L3 拒猜或误恢复",
  "代码逻辑错误",
  "超轮/超时",
  "环境/Setup 失败",
  "其他/未归类",
];

/**
 * 失败归因顺序：熔断与 setup 是确定事实，先判；再看 edit 错误文本命中哪类协议问题；
 * 最后把"edit 没报错但 verify 失败"归为代码逻辑错误。
 */
function classifyFailure(row: Row): string {
  if (row.stalled) return "超轮/超时";
  if (row.setupFailed) return "环境/Setup 失败";
  const error = row.lastEditError.trim();
  if (row.editFailedCalls > 0 || error.length > 0) {
    if (RECOVERY_PATTERNS.some((pattern) => pattern.test(error))) return "L1/L3 拒猜或误恢复";
    if (PROTOCOL_PATTERNS.some((pattern) => pattern.test(error))) return "协议/锚点失配";
    return "其他/未归类";
  }
  if (row.verifyExit !== 0) {
    // verifyExit=-1 表示 verify 压根没跑起来（空命令或 spawn 失败），不是代码逻辑问题。
    if (row.verifyExit < 0) return "其他/未归类";
    return "代码逻辑错误";
  }
  return "其他/未归类";
}

function failureCounts(rows: Row[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const bucket of BUCKETS) counts.set(bucket, 0);
  for (const row of rows) {
    if (row.passed) continue;
    const bucket = classifyFailure(row);
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }
  return counts;
}

// ---------------------------------------------------------------------------
// 裁决矩阵
// ---------------------------------------------------------------------------

function getGroup(stats: Map<string, GroupStats>, group: string): GroupStats | null {
  return stats.get(group) ?? null;
}

function groupVerdict(stats: Map<string, GroupStats>): Verdict {
  const a = getGroup(stats, "A");
  const b0 = getGroup(stats, "B0");
  const b1 = getGroup(stats, "B1");
  if (!a || !b0 || !b1) {
    const missing = ["A", "B0", "B1"].filter((group) => !stats.has(group));
    return { label: "数据不足", rule: "-", detail: `缺少组 ${missing.join(", ")}，四选一裁决不成立。` };
  }

  const aPass = a.passRate * 100;
  const b0Pass = b0.passRate * 100;
  const b1Pass = b1.passRate * 100;
  const b1PassDelta = b1Pass - aPass;
  const b0PassDelta = b0Pass - aPass;
  const tokenDeltaPct = a.tokenMean.totalTokens > 0 ? ((b1.tokenMean.totalTokens - a.tokenMean.totalTokens) / a.tokenMean.totalTokens) * 100 : 0;
  const firstEditDelta = (b1.firstEditRate - a.firstEditRate) * 100;

  const betterThanB0 =
    b1Pass > b0Pass + 0.5 ||
    (Math.abs(b1Pass - b0Pass) <= 0.5 && b1.tokenMean.totalTokens < b0.tokenMean.totalTokens);

  // R1：B1 通过率 >= A+3pp，或（持平 ±1pp 且首改 +8pp）；token 增幅 <=5%；且优于 B0。
  const passGainBranch = b1PassDelta >= HASH_PASS_GAIN_PP;
  const firstEditBranch = Math.abs(b1PassDelta) <= 1 && firstEditDelta >= HASH_FIRST_EDIT_GAIN_PP;
  if ((passGainBranch || firstEditBranch) && tokenDeltaPct <= HASH_TOKEN_BUDGET_PCT && betterThanB0) {
    const reason = passGainBranch
      ? `B1 对 A 通过率 ${signedPp(b1PassDelta)}（>= +${HASH_PASS_GAIN_PP}pp）`
      : `B1 对 A 通过率持平（${signedPp(b1PassDelta)}），首改成功率 ${signedPp(firstEditDelta)}（>= +${HASH_FIRST_EDIT_GAIN_PP}pp）`;
    return {
      label: "启用 Hashline",
      rule: "R1",
      detail:
        `${reason}，token ${signedPct(tokenDeltaPct)}（<= +${HASH_TOKEN_BUDGET_PCT}%），` +
        `且优于 B0（通过率 ${signedPp(b1Pass - b0Pass)}）。`,
    };
  }

  // R2：B0 相对 A 明显变好（通过率提升或 edit 失败率降 >=30%），但 B1 相对 B0 无额外增益或 token 反增。
  const b0Gain =
    b0PassDelta > 0.5 ||
    (a.editFailRate > 0 && b0.editFailRate <= a.editFailRate * (1 - REPLACE_EDIT_FAIL_DROP));
  const b1NoExtra = b1Pass <= b0Pass + 1 || b1.tokenMean.totalTokens > b0.tokenMean.totalTokens;
  if (b0Gain && b1NoExtra) {
    return {
      label: "仅启用 Replace 容错",
      rule: "R2",
      detail:
        `B0 对 A 通过率 ${signedPp(b0PassDelta)}、edit 失败率 ${pct(a.editFailRate)} -> ${pct(b0.editFailRate)}；` +
        `B1 对 B0 通过率 ${signedPp(b1Pass - b0Pass)}、token ${signedPct(tokenIncreasePct(b0, b1))}，无额外收益。`,
    };
  }

  // R3：B1 通过率下降 >1pp、总 token 增幅 >10%、或轮数显著上升（>= +20%）。
  const toolCallRatio = a.avgToolCalls > 0 ? b1.avgToolCalls / a.avgToolCalls : 1;
  if (b1PassDelta < -HASH_PASS_DROP_PP || tokenDeltaPct > HASH_TOKEN_LIMIT_PCT || toolCallRatio >= HASH_TOOL_CALL_LIMIT_RATIO) {
    return {
      label: "禁用 Hashline",
      rule: "R3",
      detail:
        `B1 对 A 通过率 ${signedPp(b1PassDelta)}、token ${signedPct(tokenDeltaPct)}、` +
        `平均轮数 ${a.avgToolCalls.toFixed(1)} -> ${b1.avgToolCalls.toFixed(1)}（x${toolCallRatio.toFixed(2)}）。`,
    };
  }

  // R4：B0 与 B1 相对 A 都落在 ±2pp 噪声区间。
  if (Math.abs(b0PassDelta) <= NOISE_BAND_PP && Math.abs(b1PassDelta) <= NOISE_BAND_PP) {
    return {
      label: "归档止损",
      rule: "R4",
      detail: `B0 ${signedPp(b0PassDelta)}、B1 ${signedPp(b1PassDelta)} 均在 ±${NOISE_BAND_PP}pp 噪声区间内。`,
    };
  }

  return {
    label: "无明确结论",
    rule: "-",
    detail: "四条规则都没命中，需人工复核（可能是通过率提升未达阈值但首改/token 各有取舍）。",
  };
}

function tokenIncreasePct(base: GroupStats, other: GroupStats): number {
  if (base.tokenMean.totalTokens <= 0) return 0;
  return ((other.tokenMean.totalTokens - base.tokenMean.totalTokens) / base.tokenMean.totalTokens) * 100;
}

function earlyStopVerdict(a: GroupStats, b1: GroupStats | null): string | null {
  if (!b1) return null;
  const passDelta = (b1.passRate - a.passRate) * 100;
  const tokenDelta = tokenIncreasePct(a, b1);
  if (passDelta < -EARLY_STOP_PASS_DROP_PP && tokenDelta > EARLY_STOP_TOKEN_GAIN_PCT) {
    return `建议该模型跳过 Full：B1 的 Pass@1 比 A 低 ${Math.abs(passDelta).toFixed(1)}pp（> ${EARLY_STOP_PASS_DROP_PP}pp），totalTokens 均值高 ${tokenDelta.toFixed(1)}%（> ${EARLY_STOP_TOKEN_GAIN_PCT}%）。`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 格式化
// ---------------------------------------------------------------------------

function fmtInt(value: number): string {
  return Math.round(value)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function pct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function signedPp(deltaPp: number): string {
  const sign = deltaPp >= 0 ? "+" : "";
  return `${sign}${deltaPp.toFixed(1)}pp`;
}

function signedPct(deltaPct: number): string {
  const sign = deltaPct >= 0 ? "+" : "";
  return `${sign}${deltaPct.toFixed(1)}%`;
}

function fmtMs(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

function fmtPValue(p: number): string {
  if (p < 0.0001) return "< 0.0001";
  return p.toFixed(4);
}

function fmtCi(ci: [number, number] | null): string {
  if (!ci) return "n/a";
  return `[${signedPp(ci[0] * 100)}, ${signedPp(ci[1] * 100)}]`;
}

function table(headers: string[], rows: string[][]): string {
  const lines = [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
  ];
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Markdown 渲染
// ---------------------------------------------------------------------------

function renderModelSection(model: string, rows: Row[], phase: string): string {
  const stats = new Map<string, GroupStats>();
  const groupsPresent: string[] = [];
  for (const group of GROUP_ORDER) {
    const groupRows = rows.filter((row) => row.group === group);
    if (groupRows.length > 0) {
      stats.set(group, buildGroupStats(group, groupRows));
      groupsPresent.push(group);
    }
  }
  // 非标准的组也照实展示，但不参与裁决。
  const extraGroups = [...new Set(rows.map((row) => row.group))].filter((group) => !GROUP_ORDER.includes(group));
  for (const group of extraGroups) {
    stats.set(group, buildGroupStats(group, rows.filter((row) => row.group === group)));
    groupsPresent.push(group);
  }

  const difficulties = [...new Set(rows.map((row) => row.difficulty || "未标注"))].sort((left, right) => {
    const leftIndex = DIFFICULTY_ORDER.indexOf(left);
    const rightIndex = DIFFICULTY_ORDER.indexOf(right);
    if (leftIndex === -1 && rightIndex === -1) return left.localeCompare(right);
    if (leftIndex === -1) return 1;
    if (rightIndex === -1) return -1;
    return leftIndex - rightIndex;
  });

  const lines: string[] = [];
  lines.push(`## 模型 \`${model}\``);
  lines.push("");
  const phaseLabel = phase || [...new Set(rows.map((row) => row.phase))].join("/");
  lines.push(`- phase: \`${phaseLabel}\`；run 数：${rows.length}；题数：${new Set(rows.map((row) => row.taskId)).size}`);
  lines.push(`- 组：${groupsPresent.join(" / ")}`);
  lines.push("");
  lines.push("### 主表");
  lines.push("");
  const mainHeaders = ["组", "runs", "Pass@1", ...difficulties, "首改成功率", "edit 失败率", "锚点选用率", "平均轮数", "中位耗时", "卡死率", "完成 run 的 Pass@1"];
  const mainRows = groupsPresent.map((group) => {
    const item = stats.get(group) as GroupStats;
    const difficultyCells = difficulties.map((difficulty) => {
      const bucket = item.byDifficulty.get(difficulty);
      return bucket ? `${pct(bucket.passes / bucket.total)} (${bucket.passes}/${bucket.total})` : "-";
    });
    return [
      group,
      String(item.total),
      `${pct(item.passRate)} (${item.passes}/${item.total})`,
      ...difficultyCells,
      item.editRuns > 0 ? `${pct(item.firstEditRate)} (${item.firstEditOkRuns}/${item.editRuns})` : "n/a",
      item.editCalls > 0 ? `${pct(item.editFailRate)} (${item.editFailedCalls}/${item.editCalls})` : "n/a",
      group === "B1" ? (item.editCalls > 0 ? `${pct(item.anchorUseRate)} (${item.anchorEditCalls}/${item.editCalls})` : "n/a") : "-",
      item.avgToolCalls.toFixed(1),
      fmtMs(item.medianDurationMs),
      pct(item.stalledRate),
      item.completedRuns > 0 ? `${pct(item.completedPassRate)} (${item.rows.filter((row) => row.passed && !row.stalled).length}/${item.completedRuns})` : "n/a",
    ];
  });
  lines.push(table(mainHeaders, mainRows));
  lines.push("");
  // A 与 B0 都是"不该出现锚点"的对照组：任何一次锚点痕迹都说明变量没隔离干净。
  // B1 本来就用锚点，统计它没有意义，明确标成"不适用"。
  const leakCells = groupsPresent.map((group) => {
    const item = stats.get(group) as GroupStats;
    return group === "B1" ? "B1=不适用（该组就该用锚点）" : `${group}=${item.anchorLeak}`;
  });
  const aLeak = (stats.get("A") as GroupStats | undefined)?.anchorLeak ?? 0;
  const b0Leak = (stats.get("B0") as GroupStats | undefined)?.anchorLeak ?? 0;
  const pure = aLeak === 0 && b0Leak === 0;
  lines.push(
    `锚点泄漏计数（工具事件里出现 \`anchorEdits\` 或 \`行号:hash|\` 的次数）：${leakCells.join("，")}${pure ? "（A/B0 纯净）" : "（A 或 B0 已污染，变量未隔离）"}`,
  );
  lines.push("");
  lines.push("### Token（均值 / 中位）");
  lines.push("");
  lines.push(
    table(
      ["组", "input", "cacheRead", "cacheWrite", "output", "totalTokens"],
      groupsPresent.map((group) => {
        const item = stats.get(group) as GroupStats;
        return [
          group,
          `${fmtInt(item.tokenMean.input)} / ${fmtInt(item.tokenMedian.input)}`,
          `${fmtInt(item.tokenMean.cacheRead)} / ${fmtInt(item.tokenMedian.cacheRead)}`,
          `${fmtInt(item.tokenMean.cacheWrite)} / ${fmtInt(item.tokenMedian.cacheWrite)}`,
          `${fmtInt(item.tokenMean.output)} / ${fmtInt(item.tokenMedian.output)}`,
          `${fmtInt(item.tokenMean.totalTokens)} / ${fmtInt(item.tokenMedian.totalTokens)}`,
        ];
      }),
    ),
  );
  lines.push("");
  lines.push("### 与 A 的配对比较");
  lines.push("");
  lines.push(
    "配对键为 `(taskId, repeat)`；W = 该组通过而 A 未通过，L 相反，T 两边同结果。p 值为双侧精确 McNemar；" +
      `95% CI 为按 taskId 整簇重采样 ${BOOTSTRAP_ITERATIONS} 次的通过率差。`,
  );
  lines.push("");
  const aRows = rows.filter((row) => row.group === "A");
  const pairRows: string[][] = [];
  for (const other of groupsPresent) {
    if (other === "A") continue;
    const otherRows = rows.filter((row) => row.group === other);
    const paired = aRows.length > 0 ? pairedStats(aRows, otherRows) : null;
    pairRows.push([
      `${other} vs A`,
      paired ? String(paired.pairs) : "0",
      paired ? String(paired.wins) : "-",
      paired ? String(paired.losses) : "-",
      paired ? String(paired.ties) : "-",
      paired ? signedPp(paired.passDiff * 100) : "n/a",
      paired ? fmtPValue(paired.pValue) : "n/a",
      paired ? fmtCi(paired.ci) : "n/a",
    ]);
  }
  if (groupsPresent.includes("B0") && groupsPresent.includes("B1")) {
    const paired = pairedStats(
      rows.filter((row) => row.group === "B0"),
      rows.filter((row) => row.group === "B1"),
    );
    pairRows.push([
      "B1 vs B0",
      paired ? String(paired.pairs) : "0",
      paired ? String(paired.wins) : "-",
      paired ? String(paired.losses) : "-",
      paired ? String(paired.ties) : "-",
      paired ? signedPp(paired.passDiff * 100) : "n/a",
      paired ? fmtPValue(paired.pValue) : "n/a",
      paired ? fmtCi(paired.ci) : "n/a",
    ]);
  }
  lines.push(table(["对比", "配对数", "W", "L", "T", "ΔPass", "McNemar p", "95% CI"], pairRows));
  lines.push("");
  lines.push("### 失败归因");
  lines.push("");
  const failedRows = rows.filter((row) => !row.passed);
  const countsByGroup = new Map<string, Map<string, number>>();
  for (const group of groupsPresent) {
    countsByGroup.set(group, failureCounts(rows.filter((row) => row.group === group)));
  }
  if (failedRows.length === 0) {
    lines.push("没有失败的 run。");
  } else {
    const attributionRows = BUCKETS.map((bucket) => {
      const cells = groupsPresent.map((group) => String(countsByGroup.get(group)?.get(bucket) ?? 0));
      const total = groupsPresent.reduce((sum, group) => sum + (countsByGroup.get(group)?.get(bucket) ?? 0), 0);
      return [bucket, ...cells, `${total} (${pct(total / failedRows.length)})`];
    });
    lines.push(table(["分类", ...groupsPresent, "占失败 run"], attributionRows));
    lines.push("");
    lines.push(`失败 run 共 ${failedRows.length} 个；分类是启发式（stalled / editFailedCalls / lastEditError / verifyExit），仅用于抽样归因。`);
  }
  lines.push("");
  lines.push("### 裁决");
  lines.push("");
  const verdict = groupVerdict(stats);
  lines.push(`**${verdict.label}**（${verdict.rule}）：${verdict.detail}`);
  lines.push("");
  const aStats = stats.get("A") ?? null;
  const b1Stats = stats.get("B1") ?? null;
  if (aStats) {
    const earlyStop = earlyStopVerdict(aStats, b1Stats);
    if (earlyStop) lines.push(`> 早停节流：${earlyStop}`);
    lines.push("");
  }
  return lines.join("\n");
}

function renderReport(rows: Row[], options: Options): string {
  const models: string[] = [];
  for (const row of rows) {
    if (!models.includes(row.model)) models.push(row.model);
  }

  const lines: string[] = [];
  lines.push("# Stage 4A 跑批报表");
  lines.push("");
  lines.push(`- 数据源：\`${options.resultsPath}\``);
  lines.push(`- phase 过滤：${options.phase ? `\`${options.phase}\`` : "全部"}`);
  lines.push(`- 模型数：${models.length}；run 总数：${rows.length}`);
  lines.push(`- 生成时间：${new Date().toISOString()}`);
  lines.push("");
  lines.push(
    "> 统计口径：按模型独立统计，绝不跨模型混算。Pass@1 = 组内通过 run / 组内总 run；" +
      "首改成功率的分母是发起过 edit 的 run；锚点选用率仅在 B1 有意义。" +
      "裁决矩阵每个模型独立判定，规则按 R1 -> R2 -> R3 -> R4 顺序取第一条命中。",
  );
  lines.push("");

  for (const model of models) {
    lines.push(renderModelSection(model, rows.filter((row) => row.model === model), options.phase));
    lines.push("");
  }

  const earlyStops: string[] = [];
  for (const model of models) {
    const modelRows = rows.filter((row) => row.model === model);
    const aRows = modelRows.filter((row) => row.group === "A");
    const b1Rows = modelRows.filter((row) => row.group === "B1");
    if (aRows.length === 0 || b1Rows.length === 0) continue;
    const note = earlyStopVerdict(buildGroupStats("A", aRows), buildGroupStats("B1", b1Rows));
    if (note) earlyStops.push(`- \`${model}\`：${note}`);
  }
  lines.push("## 早停节流建议（跨模型清单）");
  lines.push("");
  lines.push(
    earlyStops.length > 0
      ? earlyStops.join("\n")
      : "没有模型同时满足“B1 Pass@1 比 A 低 > 10pp”且“totalTokens 均值高 > 15%”，无需早停。",
  );
  lines.push("");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// 控制台摘要
// ---------------------------------------------------------------------------

function printConsoleSummary(rows: Row[], report: string): void {
  const models: string[] = [];
  for (const row of rows) if (!models.includes(row.model)) models.push(row.model);

  const lines: string[] = [];
  lines.push(`[摘要] run 总数 ${rows.length}，模型 ${models.length} 个（以下按模型独立统计）`);
  for (const model of models) {
    const modelRows = rows.filter((row) => row.model === model);
    const stats = new Map<string, GroupStats>();
    for (const group of GROUP_ORDER) {
      const groupRows = modelRows.filter((row) => row.group === group);
      if (groupRows.length > 0) stats.set(group, buildGroupStats(group, groupRows));
    }
    const parts = ["A", "B0", "B1"]
      .filter((group) => stats.has(group))
      .map((group) => {
        const item = stats.get(group) as GroupStats;
        return `${group} ${pct(item.passRate)} (${item.passes}/${item.total})`;
      });
    const verdict = groupVerdict(stats);
    const a = stats.get("A");
    const b1 = stats.get("B1");
    const tokenNote = a && b1 ? ` token ${signedPct(tokenIncreasePct(a, b1))}` : "";
    lines.push(`  ${model}`);
    lines.push(`    Pass@1: ${parts.join(" | ")}${tokenNote}`);
    lines.push(`    裁决: ${verdict.label}（${verdict.rule}）`);
    const earlyStop = a ? earlyStopVerdict(a, b1 ?? null) : null;
    if (earlyStop) lines.push(`    早停: ${earlyStop}`);
  }
  // 控制台摘要走 stderr，stdout 保持纯 Markdown 便于直接贴报告。
  console.error(lines.join("\n"));
  process.stderr.write(`\n[提示] Markdown 已输出到 stdout（${report.split("\n").length} 行）\n`);
}

// ---------------------------------------------------------------------------
// 命令行
// ---------------------------------------------------------------------------

const USAGE = `Stage 4A 报表

用法:
  node bench/report.ts [选项]

选项:
  --results <path>    results.jsonl 路径，默认 ${DEFAULT_RESULTS}
  --phase <pilot|full> 只统计指定阶段；不给则统计文件内全部
  --md <path>         额外把 Markdown 写到文件（stdout 仍输出同一份）
  --help, -h          打印本说明

输出:
  stdout  Markdown 报表（可直接贴进交付报告）
  stderr  控制台摘要（各模型 Pass@1、裁决、早停建议）
`;

function parseArgs(argv: string[]): Options {
  const options: Options = {
    resultsPath: DEFAULT_RESULTS,
    phase: "",
    mdPath: "",
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (arg === "--results" || arg === "--phase" || arg === "--md") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) fail(`${arg} 需要一个值`);
      i += 1;
      if (arg === "--results") options.resultsPath = value;
      else if (arg === "--phase") {
        if (value !== "pilot" && value !== "full") fail(`--phase 只接受 pilot 或 full，收到 "${value}"`);
        options.phase = value;
      } else options.mdPath = value;
      continue;
    }
    fail(`不认识的参数 "${arg}"（用 --help 看用法）`);
  }
  return options;
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }

  const rows = loadRows(options.resultsPath, options.phase);
  const report = renderReport(rows, options);
  console.log(report);
  printConsoleSummary(rows, report);

  if (options.mdPath) {
    writeFileSync(options.mdPath, report, "utf-8");
    console.error(`[完成] Markdown 已写入 ${options.mdPath}`);
  }
}

main();
