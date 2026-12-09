#!/usr/bin/env node
/**
 * Stage 4A 跑批器：把 `bench/tasks.json` 的题库在三种协议档位（A / B0 / B1）下各跑一遍。
 *
 * 隔离与安全：
 * - 源仓库只读。每道题先 `git clone --bare` 成 mirror（已存在则复用），每个 run 再从 mirror
 *   `worktree add --detach` 出一个独立 worktree；所有 setup / pi / verify 都只在这个 worktree 里执行。
 * - 三组只差环境变量与 `-e` 参数，其余命令行逐字一致，避免参数漂移污染对比。
 * - 每个 run 结束立刻追加一行到 results.jsonl；`--resume` 读该文件按 runId 跳过。
 *
 * 熔断：
 * - 墙钟超时（`task.timeoutSec`，默认 180s）与非 edit 工具调用累计 > 15 次都会杀进程，
 *   记为 stalled，并通过 `stalledReason` 区分 timeout / tool-limit。
 * - 熔断后不写 verifyPatch、不跑 verifyCmd，直接判 passed=false（模型已被打断，结果无意义）。
 *
 * 用法见 `node bench/runner.ts --help`；`--dry-run` 只打印计划，不建目录、不 clone、不 spawn。
 */

import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// 常量：临时产物全部固定在家目录外的 /tmp/pi-hashline-bench，仓库里不留任何文件
// ---------------------------------------------------------------------------

const BENCH_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_TASKS_PATH = join(BENCH_DIR, "tasks.json");

const ROOT_DIR = "/tmp/pi-hashline-bench";
const MIRRORS_DIR = join(ROOT_DIR, "mirrors");
const RUNS_DIR = join(ROOT_DIR, "runs");
const SESSIONS_DIR = join(ROOT_DIR, "sessions");
const RESULTS_FILE = join(ROOT_DIR, "results.jsonl");

/** B0/B1 加载的扩展目录（本仓库 Stage 4A 工作树）。 */
// 扩展根目录：默认取本脚本所在仓库（bench/ 的上一级），可用 PI_EDIT_HASHLINE_PATH 覆盖。
// 不写死家目录，仓库换位置或换机器都不用改代码。
const EXTENSION_PATH = process.env.PI_EDIT_HASHLINE_PATH ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");

// 默认只跑主力 DeepSeek：Kimi 的 5h 配额按用户要求不再消耗，历史 pilot 数据已归档到
// /tmp/pi-hashline-bench/results.kimi-archived.jsonl，不再参与报表与裁决。
const DEFAULT_MODELS = ["ollama-cloud/deepseek-v4.1-flash:1017"];
const ALL_GROUPS = ["A", "B0", "B1"] as const;

// Pilot 实测用的是 15（本轮 72 个 run 全部按 15 跑完，未中途调整）。
// 之后的复用把默认值放宽到 25：15 次在"没有 git 历史可查"的 worktree 里太紧，
// 72 个 run 里 41 个卡死在这一条上，会把"没做完"和"改错了"混在一起。
const NON_EDIT_TOOL_LIMIT = 25;
const SETUP_TIMEOUT_MS = 120_000;
const VERIFY_TIMEOUT_MS = 180_000;
const KILL_GRACE_MS = 5_000;

/** 每个 run 的统一工具白名单。 */
const TOOL_ALLOWLIST = "read,edit,bash,grep,find,ls";

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

type Phase = "pilot" | "full";
type Group = (typeof ALL_GROUPS)[number];
type KillReason = "" | "timeout" | "tool-limit";
type EditMode = "anchorEdits" | "edits" | "none";

/** tasks.json 的单题结构。字段缺失时按 `normalizeTask` 的默认值补齐。 */
interface Task {
  id: string;
  lang: string;
  difficulty: string;
  pilot: boolean;
  repoPath: string;
  baseCommit: string;
  targetCommit: string;
  setupCmd: string;
  verifyPatch: string;
  prompt: string;
  verifyCmd: string;
  timeoutSec: number;
}

interface Options {
  phase: Phase;
  models: string[];
  groups: Group[];
  /** 0 表示按 phase 取默认值（pilot=2, full=3）。 */
  repeats: number;
  resume: boolean;
  only: string[];
  dryRun: boolean;
  help: boolean;
  tasksPath: string;
}

interface PlannedRun {
  task: Task;
  model: string;
  group: Group;
  phase: Phase;
  repeat: number;
  runId: string;
}

interface TokenTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
}

/** 单 run 从事件流里累积出来的统计。 */
interface EventStats {
  toolCalls: number;
  editCalls: number;
  editFailedCalls: number;
  anchorEditCalls: number;
  plainEditCalls: number;
  firstEditOk: boolean;
  /** 是否已经见到第一次 edit 的结束事件（有开始没结束=被熔断，按失败计）。 */
  firstEditSettled: boolean;
  assistantTurns: number;
  tokens: TokenTotals;
  lastEditError: string;
  finalEditMode: EditMode;
  /** B0 纯净性校验：工具事件里出现 `anchorEdits` 或 `行号:hash|` 的次数，B0 必须为 0。 */
  anchorLeak: number;
}

/** results.jsonl 的行结构；字段名是报表的契约，不要改。 */
interface RunResult {
  runId: string;
  model: string;
  group: Group;
  phase: Phase;
  repeat: number;
  taskId: string;
  lang: string;
  difficulty: string;
  passed: boolean;
  verifyExit: number;
  verifyOutputTail: string;
  stalled: boolean;
  stalledReason: "" | "timeout" | "tool-limit";
  setupFailed: boolean;
  durationMs: number;
  toolCalls: number;
  editCalls: number;
  editFailedCalls: number;
  anchorEditCalls: number;
  plainEditCalls: number;
  firstEditOk: boolean;
  assistantTurns: number;
  tokens: TokenTotals;
  lastEditError: string;
  finalEditMode: EditMode;
  /** B0 纯净性校验：工具事件里出现 `anchorEdits` 或 `行号:hash|` 的次数，B0 必须为 0。 */
  anchorLeak: number;
  timestamp: string;
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

/** runId 里含 `/`、`|`、`:`，落盘目录要换成安全字符；results.jsonl 里仍保留原 runId。 */
function fsId(runId: string): string {
  return runId.replace(/[^A-Za-z0-9._-]+/g, "_");
}

function tail(text: string, max: number): string {
  return text.length > max ? text.slice(-max) : text;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function hasKey(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function emptyTokens(): TokenTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
}

function emptyStats(): EventStats {
  return {
    toolCalls: 0,
    editCalls: 0,
    editFailedCalls: 0,
    anchorEditCalls: 0,
    plainEditCalls: 0,
    firstEditOk: false,
    firstEditSettled: false,
    assistantTurns: 0,
    tokens: emptyTokens(),
    lastEditError: "",
    finalEditMode: "none",
    anchorLeak: 0,
  };
}

// ---------------------------------------------------------------------------
// 命令行
// ---------------------------------------------------------------------------

const USAGE = `Stage 4A 跑批器

用法:
  node bench/runner.ts --phase pilot|full [选项]

选项:
  --phase <pilot|full>   必填。pilot 只跑 pilot:true 的题且 repeats=2；full 跑全部题且 repeats=3
  --models <a,b>         逗号分隔的模型 id，默认:
                         ${DEFAULT_MODELS.join(", ")}
  --groups <A,B0,B1>     要跑的组，默认全部三组
  --repeats <N>          覆盖 phase 的默认重复次数（正整数）
  --resume               读 ${RESULTS_FILE}，按 runId 跳过已完成的 run
  --only <id,...>        只跑指定 taskId
  --tasks <path>         题库路径，默认 bench/tasks.json
  --dry-run              只打印将要执行的 worktree 与命令，不 clone、不 spawn、不写文件
  --help, -h             打印本说明

组定义:
  A   不设 PI_EDIT_PROTOCOL，不加 -e（基线）
  B0  PI_EDIT_PROTOCOL=replace-recovery + -e ${EXTENSION_PATH}
  B1  PI_EDIT_PROTOCOL=hashline + -e ${EXTENSION_PATH}

产物（固定目录）:
  ${RESULTS_FILE}                 每个 run 一行，支持 --resume
  ${RUNS_DIR}/<runId>/events.jsonl    原始事件流
  ${RUNS_DIR}/<runId>/stdout.log      stdout 原文
  ${RUNS_DIR}/<runId>/stderr.log      stderr 原文
  ${RUNS_DIR}/<runId>/verify.patch    本 run 用到的 verifyPatch
  ${RUNS_DIR}/<runId>/wt/             run 结束后删除的 worktree
`;

function fail(message: string): never {
  console.error(`[错误] ${message}`);
  process.exit(1);
}

function requireValue(argv: string[], index: number, flag: string): string {
  const value = argv[index];
  if (value === undefined || value.startsWith("--")) fail(`${flag} 需要一个值`);
  return value;
}

function parsePhase(value: string): Phase {
  if (value === "pilot" || value === "full") return value;
  fail(`--phase 只接受 pilot 或 full，收到 "${value}"`);
}

function parseGroups(value: string): Group[] {
  const raw = value.split(",").map((item) => item.trim()).filter((item) => item.length > 0);
  const invalid = raw.filter((item) => !ALL_GROUPS.includes(item as Group));
  if (invalid.length > 0) fail(`--groups 里有未知组: ${invalid.join(", ")}（只支持 A,B0,B1）`);
  if (raw.length === 0) fail("--groups 不能为空");
  return raw as Group[];
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    phase: "pilot",
    models: [...DEFAULT_MODELS],
    groups: [...ALL_GROUPS],
    repeats: 0,
    resume: false,
    only: [],
    dryRun: false,
    help: false,
    tasksPath: DEFAULT_TASKS_PATH,
  };
  let phaseGiven = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--help":
      case "-h":
        options.help = true;
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--resume":
        options.resume = true;
        break;
      case "--phase":
        options.phase = parsePhase(requireValue(argv, (i += 1), "--phase"));
        phaseGiven = true;
        break;
      case "--models": {
        const models = requireValue(argv, (i += 1), "--models")
          .split(",")
          .map((item) => item.trim())
          .filter((item) => item.length > 0);
        if (models.length === 0) fail("--models 不能为空");
        options.models = models;
        break;
      }
      case "--groups":
        options.groups = parseGroups(requireValue(argv, (i += 1), "--groups"));
        break;
      case "--repeats": {
        const raw = requireValue(argv, (i += 1), "--repeats");
        const parsed = Number.parseInt(raw, 10);
        if (!Number.isInteger(parsed) || parsed <= 0) fail(`--repeats 需要正整数，收到 "${raw}"`);
        options.repeats = parsed;
        break;
      }
      case "--only":
        options.only = requireValue(argv, (i += 1), "--only")
          .split(",")
          .map((item) => item.trim())
          .filter((item) => item.length > 0);
        break;
      case "--tasks":
        options.tasksPath = requireValue(argv, (i += 1), "--tasks");
        break;
      default:
        fail(`不认识的参数 "${arg}"（用 --help 看用法）`);
    }
  }

  if (!options.help && !phaseGiven) fail("缺少 --phase pilot|full");
  return options;
}

// ---------------------------------------------------------------------------
// 题库
// ---------------------------------------------------------------------------

function loadTasks(path: string): Task[] {
  if (!existsSync(path)) {
    fail(
      `题库不存在: ${path}\n` +
        "  题库由 Stage 4A 的题库任务生成；自测时可用 --tasks /tmp/pi-hashline-bench/tasks.sample.json",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf-8"));
  } catch (error) {
    fail(`题库不是合法 JSON: ${path}\n  ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!Array.isArray(parsed)) fail(`题库必须是数组: ${path}`);
  return parsed.map((item, index) => normalizeTask(asRecord(item), index));
}

function normalizeTask(raw: Record<string, unknown>, index: number): Task {
  const id = String(raw.id ?? "").trim();
  if (!id) fail(`tasks[${index}] 缺少 id`);
  const repoPath = String(raw.repoPath ?? "").trim();
  if (!repoPath) fail(`题目 ${id} 缺少 repoPath`);
  const baseCommit = String(raw.baseCommit ?? "").trim();
  if (!baseCommit) fail(`题目 ${id} 缺少 baseCommit`);
  const prompt = String(raw.prompt ?? "");
  if (!prompt.trim()) fail(`题目 ${id} 缺少 prompt`);

  const timeoutSec = Number(raw.timeoutSec ?? 180);
  return {
    id,
    lang: String(raw.lang ?? ""),
    difficulty: String(raw.difficulty ?? ""),
    pilot: raw.pilot === true,
    repoPath,
    baseCommit,
    targetCommit: String(raw.targetCommit ?? ""),
    setupCmd: String(raw.setupCmd ?? ""),
    verifyPatch: String(raw.verifyPatch ?? ""),
    prompt,
    verifyCmd: String(raw.verifyCmd ?? ""),
    timeoutSec: Number.isFinite(timeoutSec) && timeoutSec > 0 ? timeoutSec : 180,
  };
}

// ---------------------------------------------------------------------------
// 命令构造与执行
// ---------------------------------------------------------------------------

function groupEnv(group: Group): Record<string, string> {
  if (group === "A") return {};
  if (group === "B0") return { PI_EDIT_PROTOCOL: "replace-recovery" };
  return { PI_EDIT_PROTOCOL: "hashline" };
}

/** 完整环境：先清掉父进程可能残留的 PI_EDIT_PROTOCOL，再按组注入。A 组必须干净。 */
function buildEnv(group: Group): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PI_EDIT_PROTOCOL;
  return { ...env, ...groupEnv(group) };
}

function buildPiArgs(model: string, group: Group, task: Task): string[] {
  const args = [
    "-p",
    "--mode",
    "json",
    "--no-session",
    "--session-dir",
    SESSIONS_DIR,
    "--no-extensions",
    "--no-context-files",
    "--no-skills",
    "--tools",
    TOOL_ALLOWLIST,
    "--model",
    model,
  ];
  if (group !== "A") args.push("-e", EXTENSION_PATH);
  // prompt 以 -- 结尾传入，避免题库里的文本被当成参数。
  args.push("--", task.prompt);
  return args;
}

function shellQuote(arg: string): string {
  return /^[A-Za-z0-9_./:=,+@-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

function formatCommand(argv: string[], env: Record<string, string>): string {
  const envPrefix = Object.entries(env)
    .map(([key, value]) => `${key}=${shellQuote(value)}`)
    .join(" ");
  const joined = argv.map(shellQuote).join(" ");
  return envPrefix ? `${envPrefix} ${joined}` : joined;
}

interface ShellResult {
  status: number | null;
  output: string;
}

function runShell(command: string, cwd: string, timeoutMs: number): ShellResult {
  const proc = spawnSync("bash", ["-c", command], {
    cwd,
    encoding: "utf-8",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: 8 * 1024 * 1024,
    env: process.env,
  });
  return { status: proc.status, output: `${proc.stdout ?? ""}${proc.stderr ?? ""}` };
}

function runGit(args: string[]): ShellResult {
  const proc = spawnSync("git", args, { encoding: "utf-8", maxBuffer: 8 * 1024 * 1024 });
  return { status: proc.status, output: `${proc.stdout ?? ""}${proc.stderr ?? ""}` };
}

/** 读 worktree 的 `.git` 指针文件内容（worktree 里它是文本文件，不是目录）；不存在返回空串。 */
function readGitPointer(wt: string): string {
  try {
    const pointer = readFileSync(join(wt, ".git"), "utf-8");
    return pointer.trim().startsWith("gitdir:") ? pointer : "";
  } catch {
    return "";
  }
}

/** 模型退出后把 `.git` 指针写回去，让验收命令运行在与 preflight 相同的真 repo 环境里。 */
function restoreGitPointer(wt: string, pointer: string): void {
  if (pointer === "") return;
  try {
    writeFileSync(join(wt, ".git"), pointer, "utf-8");
  } catch {
    // 还原失败不致命：大多数 verify 不需要 git，真需要时会以 verifyExit!=0 暴露出来。
  }
}

function ensureMirror(task: Task): string {
  const mirror = join(MIRRORS_DIR, `${task.id}.git`);
  if (!existsSync(mirror)) {
    mkdirSync(MIRRORS_DIR, { recursive: true });
    const cloned = runGit(["clone", "--bare", task.repoPath, mirror]);
    if (cloned.status !== 0) {
      throw new Error(`git clone --bare 失败（${task.repoPath} -> ${mirror}）: ${tail(cloned.output, 400)}`);
    }
  }
  // 两道防污染处理（对已存在的镜像也执行，幂等）：
  // 1) 去掉 origin，否则模型 `git remote -v` 就能顺着路径找到源仓库并读到 target 提交；
  // 2) 只保留 baseCommit 一个 ref，其余分支/标签全删，`git log --all` 看不到修复历史。
  //    对象不会被回收（没有 gc），但不可达，模型无法从 ref 枚举出来。
  runGit(["--git-dir", mirror, "remote", "remove", "origin"]);
  const refs = runGit(["--git-dir", mirror, "for-each-ref", "--format=%(refname)"]);
  if (refs.status === 0) {
    for (const ref of refs.output.split("\n").map((line) => line.trim()).filter((line) => line !== "")) {
      if (ref === "refs/heads/base") continue;
      runGit(["--git-dir", mirror, "update-ref", "-d", ref]);
    }
  }
  runGit(["--git-dir", mirror, "update-ref", "refs/heads/base", task.baseCommit]);
  return mirror;
}

// ---------------------------------------------------------------------------
// 事件流解析
// ---------------------------------------------------------------------------

function resultText(result: unknown): string {
  const content = asRecord(result).content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const record = asRecord(part);
      return typeof record.text === "string" ? record.text : "";
    })
    .filter((text) => text.length > 0)
    .join("\n")
    .trim();
}

function addUsage(target: TokenTotals, usage: unknown): void {
  const record = asRecord(usage);
  target.input += num(record.input);
  target.output += num(record.output);
  target.cacheRead += num(record.cacheRead);
  target.cacheWrite += num(record.cacheWrite);
  // 老版本事件里可能没有 totalTokens，用四项相加兜底。
  target.totalTokens +=
    typeof record.totalTokens === "number"
      ? num(record.totalTokens)
      : num(record.input) + num(record.output) + num(record.cacheRead) + num(record.cacheWrite);
}

/**
 * 把一行事件累加进 stats。返回本次是否是 edit 之外的 tool_execution_start，
 * 供调用方做非 edit 工具次数熔断。
 */
/** 锚点泄漏探测器：`anchorEdits` 字段名或 `行号:hash|` 前缀都算泄漏。 */
const ANCHOR_LEAK_PATTERN = /anchorEdits|\d+:[0-9a-f]{3}\|/g;

function countLeaks(text: string): number {
  const matches = text.match(ANCHOR_LEAK_PATTERN);
  return matches === null ? 0 : matches.length;
}

function recordEvent(
  event: Record<string, unknown>,
  stats: EventStats,
  editArgs: Map<string, Record<string, unknown>>,
): boolean {
  const type = event.type;

  if (type === "tool_execution_start") {
    stats.toolCalls += 1;
    const toolName = String(event.toolName ?? "");
    if (toolName !== "edit") return true;

    const callId = String(event.toolCallId ?? "");
    const args = asRecord(event.args);
    stats.anchorLeak += countLeaks(JSON.stringify(args));
    editArgs.set(callId, args);
    stats.editCalls += 1;
    // 模式由 args 里实际出现的键决定：anchorEdits 优先（hashline 档双模互斥）。
    if (hasKey(args, "anchorEdits")) {
      stats.anchorEditCalls += 1;
      stats.finalEditMode = "anchorEdits";
    } else if (hasKey(args, "edits")) {
      stats.plainEditCalls += 1;
      stats.finalEditMode = "edits";
    }
    return false;
  }

  if (type === "tool_execution_end") {
    const endedTool = String(event.toolName ?? "");
    if (endedTool === "read" || endedTool === "edit") {
      stats.anchorLeak += countLeaks(resultText(event.result));
    }
    if (endedTool !== "edit") return false;
    if (event.isError === true) {
      stats.editFailedCalls += 1;
      stats.lastEditError = tail(resultText(event.result), 400);
      if (!stats.firstEditSettled) stats.firstEditOk = false;
    } else if (!stats.firstEditSettled) {
      stats.firstEditOk = true;
    }
    stats.firstEditSettled = true;
    return false;
  }

  if (type === "message_end") {
    const message = asRecord(event.message);
    // 系统提示也是 message_end，但不能算助手轮次或 token。
    if (message.role === "assistant") {
      stats.assistantTurns += 1;
      addUsage(stats.tokens, message.usage);
    }
    return false;
  }

  return false;
}

// ---------------------------------------------------------------------------
// 单个 run
// ---------------------------------------------------------------------------

interface PiRunOutcome {
  killReason: KillReason;
  spawnError: string;
}

function spawnPi(task: Task, model: string, group: Group, runDir: string, stats: EventStats): Promise<PiRunOutcome> {
  const eventsPath = join(runDir, "events.jsonl");
  const stdoutPath = join(runDir, "stdout.log");
  const stderrPath = join(runDir, "stderr.log");
  const argv = buildPiArgs(model, group, task);

  return new Promise((resolvePromise) => {
    const child = spawn("pi", argv, {
      cwd: join(runDir, "wt"),
      env: buildEnv(group),
      stdio: ["ignore", "pipe", "pipe"],
    });

    const eventsFd = openSync(eventsPath, "w");
    const stdoutFd = openSync(stdoutPath, "w");
    const stderrFd = openSync(stderrPath, "w");

    let killReason: KillReason = "";
    let spawnError = "";
    let nonEditStarts = 0;
    let finalized = false;
    let killTimer: NodeJS.Timeout | undefined;

    const requestKill = (reason: Exclude<KillReason, "">) => {
      if (killReason) return;
      killReason = reason;
      process.stderr.write(`    [熔断] ${task.id} ${group}: ${reason}\n`);
      child.kill("SIGTERM");
      // SIGTERM 不理就补 SIGKILL；计时器不阻塞进程退出。
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, KILL_GRACE_MS);
      killTimer.unref();
    };

    const wallTimer = setTimeout(() => requestKill("timeout"), task.timeoutSec * 1000);
    wallTimer.unref();

    const editArgs = new Map<string, Record<string, unknown>>();
    const reader = createInterface({ input: child.stdout });

    reader.on("line", (line) => {
      const text = `${line}\n`;
      writeSync(eventsFd, text);
      writeSync(stdoutFd, text);
      let event: Record<string, unknown>;
      try {
        event = asRecord(JSON.parse(line));
      } catch {
        // 非 JSON 行只留档，不参与统计。
        return;
      }
      const isNonEditStart = recordEvent(event, stats, editArgs);
      if (isNonEditStart) {
        nonEditStarts += 1;
        if (nonEditStarts > NON_EDIT_TOOL_LIMIT) requestKill("tool-limit");
      }
    });

    child.stderr.on("data", (chunk: Buffer) => writeSync(stderrFd, chunk));
    child.on("error", (error) => {
      spawnError = error.message;
      writeSync(stderrFd, `[spawn error] ${error.message}\n`);
      // spawn 失败时不会有真正的子进程，close 事件也可能不来；pid 未赋值就直接收尾。
      if (child.pid === undefined) finalize();
    });

    const finalize = () => {
      if (finalized) return;
      finalized = true;
      clearTimeout(wallTimer);
      if (killTimer) clearTimeout(killTimer);
      reader.close();
      closeSync(eventsFd);
      closeSync(stdoutFd);
      closeSync(stderrFd);
      resolvePromise({ killReason, spawnError });
    };

    child.on("close", finalize);
  });
}

function buildResult(
  planned: PlannedRun,
  stats: EventStats,
  fields: {
    passed: boolean;
    verifyExit: number;
    verifyOutputTail: string;
    stalledReason: KillReason;
    setupFailed: boolean;
    durationMs: number;
  },
): RunResult {
  return {
    runId: planned.runId,
    model: planned.model,
    group: planned.group,
    phase: planned.phase,
    repeat: planned.repeat,
    taskId: planned.task.id,
    lang: planned.task.lang,
    difficulty: planned.task.difficulty,
    passed: fields.passed,
    verifyExit: fields.verifyExit,
    verifyOutputTail: fields.verifyOutputTail,
    stalled: fields.stalledReason !== "",
    stalledReason: fields.stalledReason,
    setupFailed: fields.setupFailed,
    durationMs: fields.durationMs,
    toolCalls: stats.toolCalls,
    editCalls: stats.editCalls,
    editFailedCalls: stats.editFailedCalls,
    anchorEditCalls: stats.anchorEditCalls,
    plainEditCalls: stats.plainEditCalls,
    firstEditOk: stats.firstEditOk,
    assistantTurns: stats.assistantTurns,
    tokens: stats.tokens,
    lastEditError: stats.lastEditError,
    anchorLeak: stats.anchorLeak,
    finalEditMode: stats.finalEditMode,
    timestamp: new Date().toISOString(),
  };
}

async function executeRun(planned: PlannedRun): Promise<RunResult> {
  const { task, model, group } = planned;
  const runDir = join(RUNS_DIR, fsId(planned.runId));
  const wt = join(runDir, "wt");
  const startedAt = Date.now();
  const stats = emptyStats();

  let mirror = "";
  let setupFailed = false;
  let killReason: KillReason = "";
  let verifyExit = -1;
  let verifyOutputTail = "";
  let infraError = "";
  let gitPointer = "";

  mkdirSync(runDir, { recursive: true });

  try {
    mirror = ensureMirror(task);

    // 上一次崩溃可能留下已注册的 worktree 或残目录，先清干净再 add。
    rmSync(wt, { recursive: true, force: true });
    runGit(["--git-dir", mirror, "worktree", "prune"]);
    const added = runGit(["--git-dir", mirror, "worktree", "add", "--detach", wt, task.baseCommit]);
    if (added.status !== 0) {
      throw new Error(`worktree add 失败（${task.id} @ ${task.baseCommit}）: ${tail(added.output, 400)}`);
    }
    // 先记下 .git 指针内容，模型跑完再还原：
    // 模型侧必须是纯文件树（否则 `git log --all` / `git log -S` 能直接翻到 target 提交里的修复）；
    // 但验收侧必须在真 repo 里跑，否则 harness 那种要 `git rev-parse` 的测试会假失败。
    gitPointer = readGitPointer(wt);
    if (gitPointer !== "") rmSync(join(wt, ".git"), { force: true, recursive: true });

    if (task.setupCmd.trim()) {
      const setup = runShell(task.setupCmd, wt, SETUP_TIMEOUT_MS);
      if (setup.status !== 0) {
        setupFailed = true;
        verifyOutputTail = tail(`[setup 失败，exit=${String(setup.status)}]\n${setup.output}`, 400);
      }
    }

    // setup 失败就不再起 pi：worktree 环境不完整，跑出来的数据不可比。
    if (!setupFailed) {
      const outcome = await spawnPi(task, model, group, runDir, stats);
      killReason = outcome.killReason;
      if (outcome.spawnError) throw new Error(`pi 启动失败: ${outcome.spawnError}`);
    }

    if (!setupFailed && killReason === "") {
      // 验收前把 `.git` 还原：与 preflight 的验证环境保持一致（preflight 用的是带 git 的 worktree）。
      restoreGitPointer(wt, gitPointer);
      let applyNote = "";
      if (task.verifyPatch.trim()) {
        const patchPath = join(runDir, "verify.patch");
        const patchText = task.verifyPatch.endsWith("\n") ? task.verifyPatch : `${task.verifyPatch}\n`;
        writeFileSync(patchPath, patchText, "utf-8");
        // verifyPatch 只描述测试文件差异，必须在模型退出后、verify 之前落到 worktree。
        const applied = runGit(["-C", wt, "apply", "--whitespace=nowarn", patchPath]);
        if (applied.status !== 0) {
          applyNote = `[git apply 失败] ${tail(applied.output, 300)}\n`;
        }
      }
      if (task.verifyCmd.trim()) {
        const verify = runShell(task.verifyCmd, wt, VERIFY_TIMEOUT_MS);
        verifyExit = verify.status ?? -1;
        verifyOutputTail = tail(applyNote + verify.output, 400);
      } else {
        verifyOutputTail = tail(`${applyNote}verifyCmd 为空，无法判定`, 400);
      }
    }
  } catch (error) {
    infraError = error instanceof Error ? error.message : String(error);
    verifyOutputTail = tail(`[基础设施错误] ${infraError}`, 400);
  } finally {
    if (mirror) {
      // worktree 里的 .git 已被删掉，`worktree remove` 不再适用：直接删目录再 prune 注册表。
      rmSync(wt, { recursive: true, force: true });
      runGit(["--git-dir", mirror, "worktree", "prune"]);
    }
    // remove 在异常路径上可能没删干净，补一刀；只作用于本 run 目录。
    rmSync(wt, { recursive: true, force: true });
  }

  const passed = infraError === "" && !setupFailed && killReason === "" && verifyExit === 0;
  const result = buildResult(planned, stats, {
    passed,
    verifyExit,
    verifyOutputTail,
    stalledReason: killReason,
    setupFailed,
    durationMs: Date.now() - startedAt,
  });

  appendFileSync(RESULTS_FILE, `${JSON.stringify(result)}\n`);
  return result;
}

// ---------------------------------------------------------------------------
// 计划与主流程
// ---------------------------------------------------------------------------

function buildPlan(options: Options, tasks: Task[]): PlannedRun[] {
  const selected = options.only.length > 0 ? tasks.filter((task) => options.only.includes(task.id)) : tasks;
  if (selected.length === 0) {
    fail(
      options.only.length > 0
        ? `--only 没匹配到任何题目: ${options.only.join(", ")}`
        : `题库为空: ${options.tasksPath}`,
    );
  }
  const phaseTasks = options.phase === "pilot" ? selected.filter((task) => task.pilot) : selected;
  if (phaseTasks.length === 0) {
    fail(`phase=${options.phase} 下没有题目（pilot 需要 pilot:true）`);
  }
  const repeats = options.repeats > 0 ? options.repeats : options.phase === "pilot" ? 2 : 3;

  // 交错轮转：repeat -> task -> model -> group。同一 (task, repeat, model) 的 A/B0/B1 相邻。
  const plan: PlannedRun[] = [];
  for (let repeat = 1; repeat <= repeats; repeat += 1) {
    for (const task of phaseTasks) {
      for (const model of options.models) {
        for (const group of options.groups) {
          plan.push({
            task,
            model,
            group,
            phase: options.phase,
            repeat,
            runId: `${model}|${options.phase}|r${repeat}|${task.id}|${group}`,
          });
        }
      }
    }
  }
  return plan;
}

function readCompletedRunIds(): Set<string> {
  const done = new Set<string>();
  if (!existsSync(RESULTS_FILE)) return done;
  const text = readFileSync(RESULTS_FILE, "utf-8");
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const record = asRecord(JSON.parse(line));
      const runId = String(record.runId ?? "");
      if (runId) done.add(runId);
    } catch {
      // 半行（进程被杀时）直接跳过，让 --resume 重跑该 run。
    }
  }
  return done;
}

function printDryRun(plan: PlannedRun[]): void {
  console.log(`[dry-run] 计划 ${plan.length} 个 run，不 clone、不 spawn、不写文件。\n`);
  for (const planned of plan) {
    const { task } = planned;
    const runDir = join(RUNS_DIR, fsId(planned.runId));
    const mirror = join(MIRRORS_DIR, `${task.id}.git`);
    const env = groupEnv(planned.group);
    console.log(`# ${planned.runId}`);
    console.log(`  worktree : ${join(runDir, "wt")}  <- ${mirror} @ ${task.baseCommit}`);
    if (task.setupCmd.trim()) console.log(`  setup    : ${task.setupCmd}   (cwd=wt, timeout=${SETUP_TIMEOUT_MS / 1000}s)`);
    console.log(`  cmd      : (cwd=wt) ${formatCommand(["pi", ...buildPiArgs(planned.model, planned.group, task)], env)}`);
    console.log(`  timeout  : ${task.timeoutSec}s；非 edit 工具上限 ${NON_EDIT_TOOL_LIMIT} 次`);
    if (task.verifyPatch.trim()) console.log(`  patch    : verifyPatch ${task.verifyPatch.length} 字节 -> git apply（模型退出后）`);
    console.log(`  verify   : ${task.verifyCmd || "<空>"}`);
    console.log("");
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }

  const tasks = loadTasks(options.tasksPath);
  const fullPlan = buildPlan(options, tasks);

  let plan = fullPlan;
  if (options.resume) {
    const done = readCompletedRunIds();
    plan = fullPlan.filter((planned) => !done.has(planned.runId));
    console.log(`[resume] 已完成 ${fullPlan.length - plan.length} 个 run，待跑 ${plan.length} 个。`);
  }

  const modelSummary = options.models.join(", ");
  console.log(
    `[计划] phase=${options.phase} 题数=${new Set(fullPlan.map((item) => item.task.id)).size} ` +
      `模型=${modelSummary} 组=${options.groups.join(",")} 总 run=${plan.length}`,
  );

  if (options.dryRun) {
    printDryRun(plan);
    return;
  }

  mkdirSync(ROOT_DIR, { recursive: true });
  mkdirSync(RUNS_DIR, { recursive: true });
  mkdirSync(SESSIONS_DIR, { recursive: true });
  mkdirSync(MIRRORS_DIR, { recursive: true });

  let index = 0;
  let passed = 0;
  let stalled = 0;
  let setupFailed = 0;
  let verifyMissing = 0;

  for (const planned of plan) {
    index += 1;
    const label = `[${index}/${plan.length}] ${planned.runId}`;
    console.log(`${label} ...`);
    const result = await executeRun(planned);
    if (result.passed) passed += 1;
    if (result.stalled) stalled += 1;
    if (result.setupFailed) setupFailed += 1;
    if (!result.setupFailed && !result.stalled && result.verifyExit === -1) verifyMissing += 1;
    console.log(
      `${label} -> passed=${result.passed} stalled=${result.stalledReason || "no"} ` +
        `edits=${result.editCalls}(${result.editFailedCalls} 失败) mode=${result.finalEditMode} ` +
        `tokens=${result.tokens.totalTokens} ${Math.round(result.durationMs / 1000)}s`,
    );
    // 每个 run 的日志都已落盘，进度只打一行，避免刷屏。
  }

  console.log(
    `\n[汇总] 完成 ${plan.length} 个 run：passed=${passed} stalled=${stalled} ` +
      `setupFailed=${setupFailed} verifyMissing=${verifyMissing}\n结果: ${RESULTS_FILE}\n` +
      `报表: node bench/report.ts --phase ${options.phase}`,
  );
}

main().catch((error: unknown) => {
  console.error(`[错误] ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  process.exit(1);
});
