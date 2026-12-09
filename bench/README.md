# Stage 4A 题库与预检

> 题库 `tasks.json` **不进仓库**：每题都内嵌 `repoPath` 绝对路径与本机内部仓库名，
> 换机器不可用，公开也没有意义。本地生成后放在 `bench/tasks.json`（已被 `.gitignore` 忽略），
> 或用 `--tasks <path>` 指定别处。


本目录是 hashline 编辑协议的评测题库：`tasks.json` 是题库数据，`preflight.ts` 是强制预检器。
每道题都是某个本机仓库里真实存在的一个提交：从它的父提交出发，把一个行为需求做成"改完就能通过验收"的任务。


> **Kimi 数据已作废**：早期 72 个 Kimi run 产生于"删掉 worktree `.git`"与"验收前还原 `.git`"之间，
> 验收环境与 `preflight` 不一致（pass 率异常低），因此归档到
> `/tmp/pi-hashline-bench/results.kimi-archived.jsonl`，不参与任何结论。
> `runner.ts` 的默认模型已收敛为 DeepSeek 单模型，避免误用配额。

## 1. 数据契约

`tasks.json` 是数组，字段固定为下列 12 个，`runner.ts` 与本目录的 `preflight.ts` 都按这套字段读：

| 字段 | 含义 |
| --- | --- |
| `id` | 题目 id，`<lang>-<序号>` |
| `lang` | `py` / `go` / `ts` |
| `difficulty` | `L1` / `L2` / `L3`，判据见第 3 节 |
| `pilot` | 是否属于 12 道试点题 |
| `repoPath` | 源仓库绝对路径（只读，派生 worktree 时从不写它） |
| `baseCommit` | 起点提交，固定取 `targetCommit` 的父提交 |
| `targetCommit` | 参考解所在的提交 |
| `setupCmd` | 验收前置命令，`ts` 题用它把源仓库已装好的 `node_modules` 软链进 worktree；其余语言为空串 |
| `verifyPatch` | `git diff base target -- <测试文件>`；验收前由跑批/预检 `git apply`，没有测试文件变更时为空串 |
| `prompt` | 给被测模型的需求描述，只有行为要求，不含行号、哈希、原文片段 |
| `verifyCmd` | 确定性验收命令，在 worktree 根目录执行 |
| `timeoutSec` | 单次验收超时（秒） |

`verifyPatch` 里的测试文件是 target 提交新增或修改的那几份；`verifyCmd` 只跑这几份测试，
因此 base 侧必须失败（缺行为或缺符号），target 侧必须通过。

## 2. 题库构成

27 题，三种语言各 8–10 题，12 道试点题（每种语言 4 道，且每种语言内 L1/L2/L3 至少各 1 道）。

| 语言 | 题数 | L1 | L2 | L3 | pilot |
| --- | --- | --- | --- | --- | --- |
| go | 10 | 4 | 3 | 3 | 4 |
| py | 8 | 1 | 3 | 4 | 4 |
| ts | 9 | 3 | 3 | 3 | 4 |
| 合计 | 27 | 8 | 9 | 10 | 12 |

来源仓库与题量（公开文档里隐去仓库名）：后端 B（Go）4 题、后端 A（Go）5 题、服务端仓库 9 题
（Go 1 + Python 8）、桌面客户端（TS）6 题、工具仓库（TS）3 题。

## 3. 难度口径

- `L1`：只改一个源文件，该文件在 base 上 < 200 行，改动集中在一处。
- `L2`：单文件多处改动（重复相似代码块、分散调用点），或单文件 ≥ 200 行，或两个文件但主文件 < 500 行且改动集中。
- `L3`：存在 > 500 行的源文件（需要 `offset` 分段读）、或跨 3 个及以上文件、或两个文件都有实质改动。

按这个口径，py 的 L1 供给最少：服务端仓库的历史里"小文件 + 单处 + 同时改测试"的修复提交只有一条，
其余小改动提交都跨多文件，因此 py 难度分布偏 L3。

## 4. 预检

```bash
node bench/preflight.ts                 # 全量，27 题
node bench/preflight.ts --only py-01,go-03   # 单题调试
```

预检对每题做四件事：

1. `git clone --bare <repoPath> /tmp/pi-hashline-bench/mirrors/<id>.git`（已存在且是 bare 库则复用）。
   只从镜像派生 worktree，源仓库的 `.git/worktrees/` 不会被写入。
2. `git worktree add --detach` 出 base worktree，`git apply` verifyPatch，跑 `setupCmd`、`verifyCmd`，必须 `exit != 0`。
3. 同一镜像再派生 target worktree，同样打补丁、跑前置与验收，必须 `exit == 0`。
4. `git worktree remove --force` 清理两个 worktree（预检结束时 `work/` 为空）。

补丁应用是幂等的：正向 `git apply` 失败时会用 `git apply --check -R` 确认"patch 已在树里"，避免 target 侧误报。
任一题不满足就整体以非 0 退出，并打印失败侧的输出尾部。

最近一次全量结果：27/27 通过，平均单次验收 base 0.25–0.26s、target 0.45–0.49s，最慢一题（py-08）target 侧 3.8s。

## 5. 离线与耗时

- Go：`GOFLAGS=-mod=mod GOPROXY=off`，依赖全部命中本机 module cache；`go build ./...`、`go vet`、
  `go test` 在断网下均可跑。全部 go 题单次验收 ≤ 1.1s。
- Python：只用标准库 `unittest`（本机没有 pytest）。单次验收 0.04–2.8s。
- TS：`node --test`（工具仓库）、`tsx --test`（桌面客户端的 `electron/**` 规格）、
  `vitest run`（桌面客户端的 `src/**` 规格，走 `vitest.config.ts`），都不需要联网；单次验收 0.1–1.0s。
- 每题都在两个 worktree 里各跑一次，所以跑批时单题的验收开销 ≈ 表中值 × 2。

`setupCmd` 里的软链是必要的：worktree 是全新检出，没有 `node_modules`，把源仓库已装好的依赖软链进去
既能离线跑，也避免每道题重装一次依赖。

## 6. 淘汰记录

- **pi 仓库（ts，92 commit）**：`packages/*/test/*.test.ts` 只有 2 个提交动过，历史主体是 `apps/p4`，
  它走的是另一套 runner（`apps/p4/test` 需要自己的构建产物），无法用 `packages/<pkg>/vitest.config.ts` 驱动，
  整仓无法稳定产出可验证题，弃用。
- **桌面客户端 `src/**` 里依赖 Vue 组件挂载、jsdom 的规格**：能跑，但部分规格在 worktree 里缺
  `native/` 编译产物，target 侧也失败，按"base 失败 / target 通过"过滤后自然淘汰。
- **带依赖变更的提交**（改 `go.mod`/`go.sum` 或 `package.json` 的依赖项）：base 侧加测试补丁后是
  "缺模块"而不是"缺行为"，题面会被误判成通过率问题，弃用。
- **`kci-agent`/`kci-bridge` 的大改造提交**（`52df721d`、`35f97f90`、`05a07fe8`、`d3cbcf50` 等，单题 700–900 行）：
  测试断言的是新子系统的内部形状，靠自然语言需求无法复现，弃用。
- **`resume_entry`（`08ba7d48`）**：WSGI 入口要求响应体字段、`resp_` id 前缀、journal 结构逐项对齐，
  同样的理由弃用。
- **只靠清单登记就能过的提交**（`b5de166f`，验收测试只校验用例清单里出现了 DEP08）：验收可被桩代码满足，弃用。
- **`tests/acceptance/*` 里依赖容器/网络/fixture 的用例**：本机不能离线稳定重跑，弃用。

## 7. 已知限制

- 预检只保证"base 失败、target 通过、两次都不联网、都在超时内"，不保证题面足以解出。
  题面的充分性是人工按 target 测试逐题核对过的，但没有做模型可解性实验。
- 少数题（`py-01`、`py-08`、`ts-07`、`ts-08`）的验收测试断言的是包内未导出符号或新增函数名，
  这类题的需求描述里点了名（例如要新增的构造函数、要返回的错误类型），否则测试无法编译；
  它们仍然只描述契约，不给实现。
- 题目只验证被选中的那几份测试文件，不跑仓库全量测试；参考提交里未被测试覆盖的附带改动不作为考察范围。
- 镜像目录 `/tmp/pi-hashline-bench/mirrors/` 是跑批复用的缓存，可以随时删掉重建（预检会自动重新 clone）。
