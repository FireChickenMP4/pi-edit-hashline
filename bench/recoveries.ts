// 恢复层触发统计：从每个 run 的事件流里数 L1 位移与 L3 恢复的实际次数。
//
// 为什么单独一个脚本：`results.jsonl` 只记录"失败了没有"这类聚合指标，
// 而"锚点漂移自愈了几次""L3 到底救回来几次"只存在于 edit 工具返回文本里
// （`anchor shifted: a->b`、`recovered via L3a|L3b|L3c`）。评测结论要回答
// "B0 的容错究竟有没有真的用上"，就得把这些字符串数出来。
//
// 用法：
//   node bench/recoveries.ts [--results /tmp/pi-hashline-bench/results.jsonl] [--runs /tmp/pi-hashline-bench/runs]
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const DEFAULT_RESULTS = "/tmp/pi-hashline-bench/results.jsonl";
const DEFAULT_RUNS = "/tmp/pi-hashline-bench/runs";

interface Row {
	runId: string;
	model: string;
	group: string;
	taskId: string;
}

interface Counts {
	l1Shift: number;
	l3a: number;
	l3b: number;
	l3c: number;
	noopRejects: number;
	mismatches: number;
}

/** runId 里含 `/`、`|`、`:`，落盘目录名换成安全字符（与 runner.ts 的 fsId 一致）。 */
function fsId(runId: string): string {
	return runId.replace(/[^A-Za-z0-9._-]+/g, "_");
}

function emptyCounts(): Counts {
	return { l1Shift: 0, l3a: 0, l3b: 0, l3c: 0, noopRejects: 0, mismatches: 0 };
}

/** 只保留 edit 工具结果文本，逐条数关键标记。 */
function scanRun(runsDir: string, row: Row): Counts {
	const counts = emptyCounts();
	const eventsPath = join(runsDir, fsId(row.runId), "events.jsonl");
	if (!existsSync(eventsPath)) return counts;
	for (const line of readFileSync(eventsPath, "utf-8").split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "") continue;
		let event: unknown;
		try {
			event = JSON.parse(trimmed);
		} catch {
			continue;
		}
		const record = event as Record<string, unknown>;
		if (record.type !== "tool_execution_end" || record.toolName !== "edit") continue;
		const result = (record.result ?? {}) as Record<string, unknown>;
		const parts = Array.isArray(result.content) ? result.content : [];
		const text = parts
			.map((part) => {
				const item = part as Record<string, unknown>;
				return typeof item.text === "string" ? item.text : "";
			})
			.join("\n");
		if (text.includes("anchor shifted:")) counts.l1Shift += 1;
		if (text.includes("recovered via L3a")) counts.l3a += 1;
		if (text.includes("recovered via L3b")) counts.l3b += 1;
		if (text.includes("recovered via L3c")) counts.l3c += 1;
		if (/would not change|noop/i.test(text)) counts.noopRejects += 1;
		if (record.isError === true) counts.mismatches += 1;
	}
	return counts;
}

function argValue(argv: string[], flag: string): string | undefined {
	const index = argv.indexOf(flag);
	return index >= 0 ? argv[index + 1] : undefined;
}

const argv = process.argv.slice(2);
const resultsPath = argValue(argv, "--results") ?? DEFAULT_RESULTS;
const runsDir = argValue(argv, "--runs") ?? DEFAULT_RUNS;

const rows = readFileSync(resultsPath, "utf-8")
	.split("\n")
	.map((line) => line.trim())
	.filter((line) => line !== "")
	.map((line) => JSON.parse(line) as Row);

const byGroup = new Map<string, { runs: number; counts: Counts }>();
for (const row of rows) {
	const bucket = byGroup.get(row.group) ?? { runs: 0, counts: emptyCounts() };
	bucket.runs += 1;
	const counts = scanRun(runsDir, row);
	bucket.counts.l1Shift += counts.l1Shift;
	bucket.counts.l3a += counts.l3a;
	bucket.counts.l3b += counts.l3b;
	bucket.counts.l3c += counts.l3c;
	bucket.counts.noopRejects += counts.noopRejects;
	bucket.counts.mismatches += counts.mismatches;
	byGroup.set(row.group, bucket);
}

console.log("组 | runs | L1 位移 | L3a 前缀清洗 | L3b 行尾空白 | L3c 模糊 | 锚点/文本失配报错");
for (const group of ["A", "B0", "B1"]) {
	const bucket = byGroup.get(group);
	if (!bucket) continue;
	const c = bucket.counts;
	console.log(
		`${group} | ${bucket.runs} | ${c.l1Shift} | ${c.l3a} | ${c.l3b} | ${c.l3c} | ${c.mismatches}`,
	);
}
