// Stage 4A 题库预检器。
//
// 对 bench/tasks.json 里每道题做双向校验：以 bare 镜像派生两个 worktree，
// base 侧应用 verifyPatch 后 verifyCmd 必须失败，target 侧应用同一补丁后必须成功。
// 镜像与 worktree 全部落在 /tmp/pi-hashline-bench 下，跑完只保留 mirrors/。
//
// 用法：
//   node bench/preflight.ts            # 全量
//   node bench/preflight.ts --only py-01,go-03
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type Lang = "py" | "go" | "ts";
type Difficulty = "L1" | "L2" | "L3";

interface Task {
	id: string;
	lang: Lang;
	difficulty: Difficulty;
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

interface RunResult {
	code: number;
	output: string;
	ms: number;
}

interface TaskResult {
	task: Task;
	baseExit: number | null;
	targetExit: number | null;
	baseMs: number;
	targetMs: number;
	detail: string;
	ok: boolean;
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WORK_ROOT = "/tmp/pi-hashline-bench";
const MIRROR_DIR = join(WORK_ROOT, "mirrors");
const WORKTREE_DIR = join(WORK_ROOT, "work");

function run(cmd: string, cwd: string, timeoutSec: number, input?: string): RunResult {
	const started = Date.now();
	const res = spawnSync(cmd, {
		cwd,
		shell: true,
		encoding: "utf8",
		timeout: timeoutSec * 1000,
		input: input ?? undefined,
		maxBuffer: 32 * 1024 * 1024,
	});
	const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
	// signal 命中超时时 status 为 null，统一折算成 124，和 coreutils 的约定一致。
	const code = res.status === null ? 124 : res.status;
	return { code, output: res.error && out === "" ? String(res.error) : out, ms: Date.now() - started };
}

function tail(text: string, lines = 12): string {
	const all = text.trimEnd().split("\n");
	return all.slice(Math.max(0, all.length - lines)).join("\n");
}

function ensureMirror(task: Task): string {
	mkdirSync(MIRROR_DIR, { recursive: true });
	const mirror = join(MIRROR_DIR, `${task.id}.git`);
	if (existsSync(join(mirror, "HEAD"))) return mirror;
	rmSync(mirror, { recursive: true, force: true });
	// --bare 只读复制对象库，不占用源仓库的 .git/worktrees 目录。
	const res = run(`git clone --bare ${JSON.stringify(task.repoPath)} ${JSON.stringify(mirror)}`, WORK_ROOT, 600);
	if (res.code !== 0) throw new Error(`clone 失败: ${tail(res.output)}`);
	return mirror;
}

function addWorktree(mirror: string, dir: string, commit: string): void {
	rmSync(dir, { recursive: true, force: true });
	const res = run(`git -C ${JSON.stringify(mirror)} worktree add --detach ${JSON.stringify(dir)} ${commit}`, WORK_ROOT, 120);
	if (res.code !== 0) throw new Error(`worktree add 失败: ${tail(res.output)}`);
}

function dropWorktree(mirror: string, dir: string): void {
	run(`git -C ${JSON.stringify(mirror)} worktree remove --force ${JSON.stringify(dir)}`, WORK_ROOT, 120);
	rmSync(dir, { recursive: true, force: true });
}

// verifyPatch 是 base..target 的测试文件 diff：target 树里可能已经存在同一改动的结果，
// 所以正向失败时再用反向 --check 确认，避免把“已应用”误判成打补丁失败。
function applyPatch(dir: string, patch: string): { ok: boolean; note: string } {
	if (patch.trim() === "") return { ok: true, note: "" };
	const res = spawnSync("git", ["apply", "--whitespace=nowarn", "-"], {
		cwd: dir,
		encoding: "utf8",
		input: patch,
		maxBuffer: 32 * 1024 * 1024,
	});
	if (res.status === 0) return { ok: true, note: "" };
	const back = spawnSync("git", ["apply", "--check", "-R", "-"], {
		cwd: dir,
		encoding: "utf8",
		input: patch,
		maxBuffer: 32 * 1024 * 1024,
	});
	if (back.status === 0) return { ok: true, note: "already-applied" };
	return { ok: false, note: `${res.stdout ?? ""}${res.stderr ?? ""}` };
}

function prepare(dir: string, task: Task, label: string): string | null {
	const applied = applyPatch(dir, task.verifyPatch);
	if (!applied.ok) return `[${label}] verifyPatch 无法应用:\n${tail(applied.note)}`;
	if (task.setupCmd.trim() !== "") {
		const setup = run(task.setupCmd, dir, task.timeoutSec);
		if (setup.code !== 0) return `[${label}] setupCmd 失败(exit ${setup.code}):\n${tail(setup.output)}`;
	}
	return null;
}

function checkTask(task: Task): TaskResult {
	const result: TaskResult = {
		task,
		baseExit: null,
		targetExit: null,
		baseMs: 0,
		targetMs: 0,
		detail: "",
		ok: false,
	};
	const mirror = ensureMirror(task);
	const baseDir = join(WORKTREE_DIR, `${task.id}-base`);
	const targetDir = join(WORKTREE_DIR, `${task.id}-target`);
	try {
		addWorktree(mirror, baseDir, task.baseCommit);
		const basePrep = prepare(baseDir, task, "base");
		if (basePrep) {
			result.detail = basePrep;
			return result;
		}
		const base = run(task.verifyCmd, baseDir, task.timeoutSec);
		result.baseExit = base.code;
		result.baseMs = base.ms;
		if (base.code === 0) {
			result.detail = `[base] 期望失败却通过了:\n${tail(base.output)}`;
			return result;
		}

		addWorktree(mirror, targetDir, task.targetCommit);
		const targetPrep = prepare(targetDir, task, "target");
		if (targetPrep) {
			result.detail = targetPrep;
			return result;
		}
		const target = run(task.verifyCmd, targetDir, task.timeoutSec);
		result.targetExit = target.code;
		result.targetMs = target.ms;
		if (target.code !== 0) {
			result.detail = `[target] 期望通过却失败(exit ${target.code}):\n${tail(target.output)}`;
			return result;
		}
		result.ok = true;
		return result;
	} catch (err) {
		result.detail = err instanceof Error ? err.message : String(err);
		return result;
	} finally {
		dropWorktree(mirror, baseDir);
		dropWorktree(mirror, targetDir);
	}
}

function parseOnly(argv: string[]): Set<string> | null {
	const idx = argv.indexOf("--only");
	if (idx < 0) return null;
	const value = argv[idx + 1];
	if (!value) throw new Error("--only 需要一个逗号分隔的题目 id 列表");
	return new Set(value.split(",").map((s) => s.trim()).filter((s) => s !== ""));
}

function tally(results: TaskResult[]) {
	const byLang = new Map<string, number>();
	const byDiff = new Map<string, number>();
	let pilot = 0;
	for (const r of results) {
		byLang.set(r.task.lang, (byLang.get(r.task.lang) ?? 0) + 1);
		byDiff.set(r.task.difficulty, (byDiff.get(r.task.difficulty) ?? 0) + 1);
		if (r.task.pilot) pilot += 1;
	}
	return { byLang, byDiff, pilot };
}

function loadTasks(): Task[] {
	const file = join(REPO_ROOT, "bench", "tasks.json");
	const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
	if (!Array.isArray(raw)) throw new Error("bench/tasks.json 顶层必须是数组");
	return raw as Task[];
}

function main(): number {
	const only = parseOnly(process.argv.slice(2));
	mkdirSync(MIRROR_DIR, { recursive: true });
	const all = loadTasks();
	const tasks = only ? all.filter((t) => only.has(t.id)) : all;
	if (only) {
		const missing = [...only].filter((id) => !all.some((t) => t.id === id));
		if (missing.length > 0) {
			console.error(`未知题目 id: ${missing.join(", ")}`);
			return 2;
		}
	}
	console.log(`预检 ${tasks.length} 题，镜像目录 ${MIRROR_DIR}`);
	console.log("");
	const results: TaskResult[] = [];
	for (const task of tasks) {
		const r = checkTask(task);
		results.push(r);
		const tag = r.ok ? "[OK]  " : "[FAIL]";
		const flags = `${task.lang}/${task.difficulty}${task.pilot ? "/pilot" : ""}`;
		console.log(
			`${tag} ${task.id.padEnd(8)} ${flags.padEnd(18)} base_exit=${String(r.baseExit).padEnd(4)} ` +
				`target_exit=${String(r.targetExit).padEnd(4)} ` +
				`耗时 base=${(r.baseMs / 1000).toFixed(2)}s target=${(r.targetMs / 1000).toFixed(2)}s`,
		);
		if (!r.ok) {
			for (const line of r.detail.split("\n")) console.log(`        ${line}`);
		}
	}
	const failed = results.filter((r) => !r.ok);
	const { byLang, byDiff, pilot } = tally(results);
	console.log("");
	console.log("== 汇总 ==");
	console.log(`题目总数: ${results.length}  通过: ${results.length - failed.length}  失败: ${failed.length}`);
	console.log(`按语言: ${[...byLang.entries()].sort().map(([k, v]) => `${k}=${v}`).join("  ")}`);
	console.log(`按难度: ${[...byDiff.entries()].sort().map(([k, v]) => `${k}=${v}`).join("  ")}`);
	console.log(`pilot: ${pilot}`);
	const avgBase = results.reduce((s, r) => s + r.baseMs, 0) / Math.max(1, results.length) / 1000;
	const avgTarget = results.reduce((s, r) => s + r.targetMs, 0) / Math.max(1, results.length) / 1000;
	console.log(`平均验证耗时: base=${avgBase.toFixed(2)}s target=${avgTarget.toFixed(2)}s`);
	if (failed.length > 0) {
		console.log("");
		console.log(`未通过: ${failed.map((r) => r.task.id).join(", ")}`);
		return 1;
	}
	return 0;
}

process.exitCode = main();
