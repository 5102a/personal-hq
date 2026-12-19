# CI 基线、Windows 分片与平台跳过审计（O3 P1-1）

2026-12-20 · Software Factory CI（`.github/workflows/ci.yml`）· 基线出处：`docs/okr/O3-BASELINE-20261219.md` 第 162 行

## 口径与数据来源

- 任务定义：P1-1「优化 Windows CI 耗时与审计 8 项平台跳过差异（定位最慢测试文件，评估 `--test-concurrency` 或分片；产出 skipped 清单与理由）」，验收为 Windows job p50 从 `426s` 降至 `<240s` 且跳过数可解释。
- 历史基线取自 `docs/okr/O3-BASELINE-20261219.md` §2（最近 30 次 `ci.yml` 运行，23 次成功；Windows job 中位数 `426.0s`，测试步骤中位数 `370.0s`）。
- 改动前现状取自 GitHub Actions run `50543124217`（#118，`main` 提交 `5b780d2`），job 时长按 `started_at` → `completed_at` 计算（不含排队）；测试耗时取自 node:test TAP `# duration_ms`。
- 文件级耗时按 top-level 测试名称映射回 `apps/software-factory/tests/*.test.ts` 后求和，属于启发式归因：585 个 top-level 测试/套件条目中 13 个名称由模板动态生成（约 20s，占 1.7%），按特征手工归入对应文件；run #118 的 top-level 耗时合计约 1177s（并行执行，故大于 `# duration_ms` 墙钟 436s）。

## 1. 改动前基线

| 指标 | 历史 p50（O3 基线报告） | 当前 main（run #118，`5b780d2`） |
| --- | ---: | ---: |
| `Software Factory (windows-latest)` job | 426.0s | 492s |
| Windows 测试步骤（`Typecheck, build, and run unit tests`） | 370.0s | 439s |
| Windows node:test 总耗时（`# duration_ms`） | — | 435.8s |
| Windows 测试计数 | 631 项：621 pass / 10 skipped（#78 样本） | 647 项：637 pass / 10 skipped |
| `Software Factory (ubuntu-latest)` job | 77.0s | 97s（测试步骤 79s，node:test 75.7s） |
| Ubuntu 测试计数 | 631 项：629 pass / 2 skipped（#78 样本） | 647 项：645 pass / 2 skipped |
| `CI Complete` | 3.0s | 3s |

run #118 的 Windows job 步骤拆解：Checkout 6s、Set up pnpm 15s、Set up Node.js 6s、Install dependencies 1s、**Typecheck/build/test 439s**、PA soak smoke 2s、Verify npm pack 17s，其余步骤合计约 3s（Python 在主流程约 0s）。其中 `tsc --noEmit` 约 1.2s、`tsc` 约 1.4s，测试执行本身约 436s，耗时几乎全部在 `node:test`。

## 2. 最慢测试文件（run #118，Windows）

| 测试文件 | Windows 耗时 | 占 top-level 耗时 |
| --- | ---: | ---: |
| `tests/resume-and-evidence.test.ts` | 163.7s | 13.9% |
| `tests/native-engine.test.ts` | 158.8s | 13.5% |
| `tests/composition-session.test.ts` | 95.8s | 8.1% |
| `tests/project-check.test.ts` | 75.5s | 6.4% |
| `tests/trace-engine.test.ts` | 71.6s | 6.1% |
| `tests/verify-revision.test.ts` | 66.4s | 5.6% |
| `tests/approval-provenance.test.ts` | 52.2s | 4.4% |
| `tests/runtime-wiring-v07-m2.test.ts` | 32.2s | 2.7% |
| `tests/v07-autonomous-trial.test.ts` | 31.0s | 2.6% |
| `tests/pipeline-e2e.test.ts` | 27.5s | 2.3% |
| `tests/aether-recovery.test.ts` | 24.5s | 2.1% |
| `tests/visual-acceptance.test.ts` | 24.2s | 2.1% |

前 7 个文件合计约 684s，占 top-level 总耗时（约 1177s）的 58%。同一批 647 项测试在 run #106 的 Ubuntu 上 top-level 合计约 177s，Windows 合计约 1237s，约为 7.0 倍；对 230 项 Ubuntu ≥0.1s 且 Windows ≥0.5s 的用例，Windows/Ubuntu 中位倍率约 9.3 倍（P25–P75 为 5.2–14.0 倍），例如 `trace-engine` 的「gate and repair both re-read proof…」（run #118）Ubuntu 0.27s / Windows 6.9s，`native-engine` 的「restores the original Claude session… before verify」（run #106）Ubuntu 0.86s / Windows 12.5s。这些用例的共性是每个测试都会创建临时 Git 仓库/worktree 并 `execFileSync("git", …)` 或拉起 Node 子进程；瓶颈是 windows-latest runner 上进程创建与 Git 子进程启动开销，而不是 TypeScript 编译或测试逻辑本身。

## 3. 方案评估与实施

### `--test-concurrency`（未采用为唯一手段）

GitHub `windows-latest` runner 为 4 vCPU，Node 的默认测试并发是 `availableParallelism() - 1 = 3`（run #118 实测有效并发约 1177 / 436 ≈ 2.7）。单 job 增大并发会把更多测试进程压到同一组 4 vCPU 上，而这些测试包含显式超时和本地端口/进程清理断言（本机以并发 31 跑全量时出现 7 项时序/端口类失败）。此外，Windows 上已存在多起与本改动无关的时序 flake 观察（未在本次复核，记录自协调消息）：PR #64 run `50545833584` job `155963676830` 的进程竞争测试失败、PR #62 run `50545149853` job `155961557033` 的 `spawnSync node.exe ETIMEDOUT`、main push run `50542595146` job `155953569066` 的 `roles-and-aether-a2a` 偶发 `failed_error`、P1-3 本地全量并发下 `v07-autonomous-trial` 20s 超时等。这些证据进一步说明不宜用提高 `--test-concurrency` 交换时长。P1-1 的分片方案不改变单个 runner 的默认并发，因此不引入额外的时序竞争。

### 分片（采用）

- `software-factory` 矩阵：Ubuntu 保持单 job 全量执行；Windows 拆为 4 个分片 job（job 名 `Software Factory (windows-latest, shard N/4)`），分别运行在独立的 4 vCPU runner 上，每个 runner 仍使用 node:test 默认并发。
- 分片脚本 `apps/software-factory/scripts/run-test-shard.mjs <index> <total>`：扫描编译后的 `dist/tests/*.test.js`，按权重降序贪心分配到当前累计最小的分片（同权重按文件名排序），保证确定性、互斥与并集全覆盖；参数非法、无测试文件或分片数大于文件数时以退出码 2 fail-closed。
- 权重来自 `apps/software-factory/scripts/test-shard-weights.json`（基线 run #118 的 top-level node:test `duration_ms` 按文件汇总）；未登记的测试文件回退为 `字节数/1024 × 0.85s`（约等于该次基线整体 0.845s/KB 的均值），因此新增测试文件不需要先改权重表也能被分配。
- 首次仅按字节大小均衡的实测（run `50545832234`，提交 `d5e5537`）分片 job 为 313 / 121 / 244 / 163s：`resume-and-evidence`、`project-check`、`approval-provenance` 被聚到同一片，最慢 313s 未达 `<240s`。改为耗时权重后 4 片基线权重均为 294.4s，重文件被分散到不同分片，同时把打包验证从重分片挪到 shard 4/4。
- `tests/ci-test-shard.test.ts` 覆盖分片划分（1–4 片全覆盖、无遗漏/重复）、确定性与均衡性、权重表校验与回退、非法参数/分片数/非法权重拒绝。
- 每个分片 job 先执行 `typecheck` + `build`，再运行自身分片；`Run PA soak smoke…` 与 `Verify npm pack…` 只在 `packaging: true` 的 Ubuntu 与 Windows shard 4/4 上执行，其余 Windows 分片只跑编译与各自测试。
- `ci-complete` 的 `needs: [repo-governance, software-factory, personal-agent]` 保持不变，覆盖全部矩阵子 job；`main` 必需检查仍只有 `CI Complete`。

## 4. 改动后测量

实测取自 GitHub Actions run `50547238803`（PR #63，提交 `263f325`；`pull_request` 合并基线已包含 `dec73e3` 合并的 P1-3 测试，共 91 个测试文件 / 678 项测试；新增文件走权重表回退规则）。所有 job 成功，`CI Complete` 通过。

| 指标 | 改动前（历史 p50 / run #118） | 改动后（run `50547238803`） |
| --- | ---: | ---: |
| Software Factory Windows job 时长 | 426.0s p50 / 492s（#118） | 148s、210s、150s、190s（4 个分片） |
| Windows job p50（分片样本） | 426.0s | **170s**（4 片中间两值 150s、190s 的均值） |
| Windows 最慢分片 job | 492s（#118 单 job） | **210s** |
| Windows 测试步骤（单 job 最长分片） | 370.0s p50 / 439s（#118） | 166s（shard 2/4） |
| Windows node:test 总耗时（各分片合计） | 435.8s | 513.0s（4 个 runner 并行，单分片 111.6 / 165.0 / 114.0 / 122.3s） |
| Windows 测试计数 | 647：637 pass / 10 skipped | 678：668 pass / 0 fail / 10 skipped（6 + 1 + 0 + 3） |
| Ubuntu job / 测试计数 | 97s；647：645 pass / 2 skipped | 114s；678：676 pass / 0 fail / 2 skipped |
| `CI Complete` | 3s | 2s |

各分片明细：

| Job | 总时长 | Typecheck+build | Run unit tests | 打包/soak | 测试数（pass / skip） |
| --- | ---: | ---: | ---: | ---: | --- |
| `Software Factory (windows-latest, shard 1/4)` | 148s | 3s | 112s | 未运行 | 157（151 / 6） |
| `Software Factory (windows-latest, shard 2/4)` | 210s | 3s | 166s | 未运行 | 159（158 / 1） |
| `Software Factory (windows-latest, shard 3/4)` | 150s | 3s | 115s | 未运行 | 173（173 / 0） |
| `Software Factory (windows-latest, shard 4/4)` | 190s | 4s | 123s | soak 2s + pack 20s | 189（186 / 3） |

最慢分片是包含 `native-engine.test.ts`（基线 158.8s，单文件内测试串行）的 shard 2/4：其 166s 测试步骤中约 159s 是该单文件下限，其余 22 个文件与之并行填满并发。4 个分片 job 均低于 240s；对历史 p50 426s，分片 p50 170s 下降 60.1%，最慢分片 210s 下降 50.7%。Windows 与 Ubuntu 测试总数均为 678，跳过数仍为 10 / 2，分片计数 6+1+0+3=10 与平台跳过清单一致。上述 p50 来自 4 个分片 job 的样本；后续运行继续观察。

## 5. 平台跳过审计（8 项差异）

P1-1 所说的 8 项差异对应 run #118 的计数差：Windows 跳过 10 项、Ubuntu 跳过 2 项（无交集，净差 8 项）。逐项审计共 12 项平台条件跳过：

| 位置 | 测试 | Windows | Ubuntu | 跳过条件 | 理由与覆盖边界 |
| --- | --- | --- | --- | --- | --- |
| `tests/composition-engine.test.ts:77-80` | a timed-out process group in a nested project check is retried alone after restart | 跳过 | 运行 | `process.platform === "win32"`（附理由字符串「A Windows timeout requires explicit controller exit proof.」） | 用例断言 POSIX 进程组超时后的退出码 124/重试证据。Windows 清理走 `taskkill /T /F`（`src/exec/silent-exec.ts` 中进程组仅在非 win32 启用），缺少同等控制器退出证据，故显式跳过而非放宽断言。 |
| `tests/process-cleanup.test.ts:7`（第 22-48 行，3 项） | guarded CLI reaps only its own workers on timeout / parent exit / cancel | 跳过 | 运行 | `posix = { skip: process.platform === "win32" }` | 断言 POSIX `detached` 进程组的定向回收（`guardTree` 依赖 `/bin/ps` 采样，`execViaNodeHidden` 仅在非 win32 启用 `killProcessGroup` 进程组）。Windows 使用 `taskkill /T`，相关主机侧行为由同文件在 Windows 仍运行的「early stdin close」「broken output consumer」等用例覆盖。 |
| `tests/process-cleanup.test.ts:58-65` | a guarded command cannot fill unbounded output buffers or report success after overflow | 跳过 | 运行 | 同上 `posix` | 依赖 POSIX 进程组 `killProcessGroup` 路径触发 `output_limit` 与 `processExited` 回收确认；Windows 无等价进程组回收语义。 |
| `tests/process-cleanup.test.ts:81-103` | the process guard stops a growing group with an isolated low ceiling | 跳过 | 运行 | 同上 `posix` | `guardTree` 通过 `/bin/ps` 采样进程树，Windows 未实现同类监视器，故只断言 POSIX 行为。 |
| `tests/trace-adapters.test.ts:350-352` | a Codex repair cannot reuse an earlier output file and retains real turn counts | 跳过 | 运行 | `process.platform === "win32"` | 夹具直接执行带 `#!/usr/bin/env node` shebang、mode `0o700` 的无扩展名脚本 `fixture-cli`；Windows 不能直接执行 shebang 文件，需 `.cmd` 或显式 `node` 入口，属夹具平台限制而非产品逻辑差异。其余 Codex 修复/用量用例在 Windows 正常运行。 |
| `tests/trace-engine.test.ts:419-421` | parallel reviewers see only their complete snapshot, caller and private scratch | 跳过 | 运行 | `process.platform !== "darwin" && !fs.existsSync("/usr/bin/bwrap")` | 依赖 bwrap 只读/隔离沙箱（`src/exec/read-only.ts`、`src/exec/review.ts` 仅在 Linux 存在 `/usr/bin/bwrap` 时启用；macOS 走 sandbox-exec）。GitHub Ubuntu runner 存在 bwrap，Windows 无对应隔离实现。 |
| `tests/trace-engine.test.ts:580-582` | a CLI cannot report a denied read and silently approve through a fallback | 跳过 | 运行 | 同上（bwrap 环境条件） | 断言 bwrap 下受限 CLI 读取被拒（`read_denied`）且不得回退；Windows 无 bwrap，隔离不可用时由同文件其它用例覆盖 `isolation_unavailable` 分支。 |
| `tests/trace-engine.test.ts:605-607` | review timeout closes the gate even if the wrapper emitted a partial approval | 跳过 | 运行 | 同上（bwrap 环境条件） | 与上两项同属 bwrap 隔离回归组，仅在支持隔离沙箱的 POSIX 环境运行。 |
| `tests/checkpoint-candidate.test.ts:133-134` | Windows retains a tracked executable from the index without hiding byte or staged mode changes | 运行 | 跳过 | `process.platform !== "win32"` | 反向跳过：验证 Windows `core.filemode=false` 下由 `git update-index --chmod=+x` 保留可执行位、同时不掩盖内容/暂存模式变化的语义；POSIX 直接以真实文件模式记录，不适用。 |
| `tests/trace-store.test.ts:323-325` | brief sharing violations on spool publication retry only rename on Windows | 运行 | 跳过 | `process.platform !== "win32"` | 反向跳过：模拟 Windows `fs.renameSync` 的 `EPERM` 共享冲突要求只重试 rename 的路径；该错误码语义只在 Windows 上成立。 |

结论：10 项 Windows 跳过均为 POSIX 进程组/`/bin/ps`/bwrap 隔离/Windows 不可直接执行 shebang 等平台语义限制；2 项 Ubuntu 跳过均为 Windows 专属行为验证。跳过均由 `process.platform` 或 `/usr/bin/bwrap` 存在性显式门控，没有用 `continue-on-error`、超时放宽或删除断言换取绿灯；以上 12 项均不带 `# SKIP` 以外的沉默跳过，run #118 的 `# skipped 10` / `2` 与清单逐项对应。

## 6. 复现命令

```sh
# 本地校验（apps/software-factory 下）
pnpm run typecheck && pnpm run build
node --test --test-concurrency=1 dist/tests/ci-test-shard.test.js
node --input-type=module -e "import {discoverTestFiles,loadShardWeights,weightTestFiles,assignShards} from './scripts/run-test-shard.mjs'; const f=weightTestFiles(discoverTestFiles('./dist/tests'),loadShardWeights()); console.log(assignShards(f,4).map(s=>s.length))"
node scripts/run-test-shard.mjs 0 4     # 预期退出码 2（fail-closed）
```

```sh
# 只读取证（不改仓库）
gh api repos/5102a/personal-hq/actions/runs/<run-id>/jobs --jq '.jobs[] | [.name,.conclusion,((.completed_at|fromdate)-(.started_at|fromdate))] | @tsv'
gh run view <run-id> --repo 5102a/personal-hq --log | grep -E "# tests|# pass|# skipped|# duration_ms"
```

## 7. 残余风险与未覆盖项

- 分片按基线耗时权重贪心均衡（新文件按大小回退）；若未来新增超大单测文件或测试结构显著变化，个别分片可能偏重，需要按 CI 实测重新汇总权重并评估分片数。
- 4 个 Windows 分片与 1 个 Ubuntu job 并行运行，仓库为公开仓库不产生私有分钟计费；若 runner 调度波动，单个分片时长可能上升，目标 `<240s` 以 p50 与最慢分片两项指标同时观察。
- 本次未修改任何测试断言、未新增平台跳过，也未处理既有 Windows flake/超时（如 `roles-and-aether-a2a` 在 run #117 的偶发 `failed_error`、PR #64/#62 的时序失败与 ETIMEDOUT、P1-3 本地并发超时）；P1-1 定义仅要求 Windows CI 耗时优化与 8 项平台跳过差异审计，这些 flake 属于平台稳定性问题，本次只记录不修复，另行跟踪。
- 权重表是基线快照：若重型测试再增长，需要按 §6 的 `gh run view` 命令从最新成功运行重新汇总并更新 `scripts/test-shard-weights.json`；未更新的文件仍按大小回退，不会漏跑或重复。
- 最慢分片受 `resume-and-evidence.test.ts` / `native-engine.test.ts` 单文件串行下限约束（约 160s），若再压缩到 150s 以下需拆分这两个文件的测试或降低 Windows 子进程开销，超出本次范围。
