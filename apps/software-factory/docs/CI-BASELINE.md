# CI 基线、Windows 分片与平台跳过审计（O3 P1-1）

2026-12-20 · Software Factory CI（`.github/workflows/ci.yml`）· 基线出处：`docs/okr/O3-BASELINE-20261219.md` 第 162 行

## 口径与数据来源

- 任务定义：P1-1「优化 Windows CI 耗时与审计 8 项平台跳过差异（定位最慢测试文件，评估 `--test-concurrency` 或分片；产出 skipped 清单与理由）」，验收为 Windows job p50 从 `426s` 降至 `<240s` 且跳过数可解释。
- 历史基线取自 `docs/okr/O3-BASELINE-20261219.md` §2（最近 30 次 `ci.yml` 运行，23 次成功；Windows job 中位数 `426.0s`，测试步骤中位数 `370.0s`）。
- 改动前现状取自 GitHub Actions run `50543124217`（#118，`main` 提交 `5b780d2`），job 时长按 `started_at` → `completed_at` 计算（不含排队）；测试耗时取自 node:test TAP `# duration_ms`。
- 文件级耗时按 top-level 测试名称映射回 `apps/software-factory/tests/*.test.ts` 后求和，属于启发式归因：647 项测试中约 20s 无法唯一映射（< 2%），不影响结论。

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

| 测试文件 | Windows 耗时 | 占映射总和 |
| --- | ---: | ---: |
| `tests/resume-and-evidence.test.ts` | 159.2s | 14.5% |
| `tests/native-engine.test.ts` | 147.6s | 13.5% |
| `tests/composition-session.test.ts` | 95.8s | 8.7% |
| `tests/project-check.test.ts` | 75.5s | 6.9% |
| `tests/trace-engine.test.ts` | 71.6s | 6.5% |
| `tests/verify-revision.test.ts` | 66.4s | 6.1% |
| `tests/approval-provenance.test.ts` | 52.2s | 4.8% |
| `tests/visual-acceptance.test.ts` | 24.2s | 2.2% |
| `tests/scheduler-watchdog-recovery-v07.test.ts` | 24.0s | 2.2% |
| `tests/trace-verifier.test.ts` | 21.3s | 1.9% |
| `tests/aether-recovery.test.ts` | 20.7s | 1.9% |
| `tests/trace-journey.test.ts` | 20.4s | 1.9% |

前 7 个文件合计约 669s，占总映射耗时（约 1096s）的 61%。同一批 top-level 测试在 run #106 的 Ubuntu 上合计约 172s，Windows 约为其 6.4 倍；对耗时 0.3–1.0s 的 Ubuntu 用例，Windows 中位倍率约 10 倍（如 `trace-engine` 的「gate and repair both re-read proof…」Ubuntu 0.3s / Windows 8.8s，`native-engine` 的「restores the original Claude session… before verify」0.9s / 13.7s）。这些用例的共性是每个测试都会创建临时 Git 仓库/worktree 并 `execFileSync("git", …)` 或拉起 Node 子进程；瓶颈是 windows-latest runner 上进程创建与 Git 子进程启动开销，而不是 TypeScript 编译或测试逻辑本身。

## 3. 方案评估与实施

### `--test-concurrency`（未采用为唯一手段）

GitHub `windows-latest` runner 为 4 vCPU，Node 的默认测试并发是 `availableParallelism() - 1 = 3`（run #118 实测有效并发约 1096 / 436 ≈ 2.5）。单 job 增大并发会把更多测试进程压到同一组 4 vCPU 上，而这些测试包含显式超时和本地端口/进程清理断言（本机以并发 31 跑全量时出现 7 项时序/端口类失败，见 §6 复现记录）。P1-1 的分片方案不改变单个 runner 的默认并发，因此不引入额外的时序竞争。

### 分片（采用）

- `software-factory` 矩阵：Ubuntu 保持单 job 全量执行；Windows 拆为 4 个分片 job（job 名 `Software Factory (windows-latest, shard N/4)`），分别运行在独立的 4 vCPU runner 上，每个 runner 仍使用 node:test 默认并发。
- 分片脚本 `apps/software-factory/scripts/run-test-shard.mjs <index> <total>`：扫描编译后的 `dist/tests/*.test.js`，按文件字节大小降序贪心分配到当前累计最小的分片（同大小按文件名排序），保证确定性、互斥与并集全覆盖；参数非法、无测试文件或分片数大于文件数时以退出码 2 fail-closed。
- `tests/ci-test-shard.test.ts` 覆盖分片划分（1–4 片全覆盖、无遗漏/重复）、确定性与均衡性，以及非法参数/分片数拒绝。
- 每个分片 job 先执行 `typecheck` + `build`，再运行自身分片；`Run PA soak smoke…` 与 `Verify npm pack…` 只在 `packaging: true` 的 Ubuntu 与 Windows shard 1/4 上执行，其余 Windows 分片只跑编译与各自测试。
- `ci-complete` 的 `needs: [repo-governance, software-factory, personal-agent]` 保持不变，覆盖全部矩阵子 job；`main` 必需检查仍只有 `CI Complete`。

<!-- POST_CHANGE -->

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
# 本地低并发校验（apps/software-factory 已 build）
node --test --test-concurrency=1 dist/tests/ci-test-shard.test.js
node --input-type=module -e "import {discoverTestFiles,assignShards} from './scripts/run-test-shard.mjs'; const f=discoverTestFiles('./dist/tests'); console.log(assignShards(f,4).map(s=>s.length))"
node scripts/run-test-shard.mjs 88 88   # 单文件实跑，验证脚本入口与退出码
node scripts/run-test-shard.mjs 0 4     # 预期退出码 2（fail-closed）
```

```sh
# 只读取证（不改仓库）
gh api repos/5102a/personal-hq/actions/runs/<run-id>/jobs --jq '.jobs[] | [.name,.conclusion,((.completed_at|fromdate)-(.started_at|fromdate))] | @tsv'
gh run view <run-id> --repo 5102a/personal-hq --log | grep -E "# tests|# pass|# skipped|# duration_ms"
```

## 7. 残余风险与未覆盖项

- 分片按编译后文件大小贪心均衡；若未来新增超大单测文件或测试结构显著变化，个别分片可能偏重，需要按 CI 实测重新评估分片数或权重。
- 4 个 Windows 分片与 1 个 Ubuntu job 并行运行，仓库为公开仓库不产生私有分钟计费；若 runner 调度波动，单个分片时长可能上升，目标 `<240s` 以 p50 与最慢分片两项指标同时观察。
- 本次未修改任何测试断言、未新增平台跳过，也未处理历史 flake（如 `roles-and-aether-a2a` 在 run #117 的偶发 `failed_error`）；该风险与分片无直接因果关系，留给 P0-1 口径跟踪。
