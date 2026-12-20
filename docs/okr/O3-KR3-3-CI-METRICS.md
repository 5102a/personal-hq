# O3 KR3.3 · CI 时长 / 缓存 / 重跑 / 首失败定位与本地验证反馈时间（provisional）

- **状态**：`provisional`（测量脚本 + 口径 + 仓库外证据；数字目标待审批，**不声称正式达标**）
- **关联**：`GOAL-OKR-01` / `O3-KR3.3`
- **脚本**：[`scripts/ci_metrics.py`](../../scripts/ci_metrics.py)
- **离线测试**：[`scripts/test_ci_metrics.py`](../../scripts/test_ci_metrics.py)
- **采集基线**：`main` @ `807545706e43e3893d8c153aa61922e275d3ec5d`（2026-12-20，Ref-Dev 主机）
- **定位**：仅咨询/报告工具。**不新增必需检查、不改 `.github/workflows/ci.yml`、不改分支保护、不改任何断言**。

> 本文档不包含个人绝对路径、账号或凭据；采集证据落在仓库外目录（通过 `--out` 指定），未入库。

---

## 1. 与 KR3.3 原文测量口径的逐项对应

| KR3.3 口径 | 覆盖状态 | 实现/说明 |
| --- | --- | --- |
| 最近**至少 20 次**成功/失败 CI 运行 | ✅ 覆盖 | `--window 20`；不足 20 条可计入运行即标 `insufficient_samples` 且退出码 1，不拿更小样本冒充 |
| 端到端 wall-clock | ✅ 覆盖 | `run_started_at` → 最新 attempt 全部 job 的 `max(completed_at)`；无 job 时退回 run `updated_at`（逐 run 记录 `run_end_source`） |
| 队列等待 | ⚠️ 部分覆盖（口径限制） | run `created_at` → `run_started_at`，**仅统计 attempt 1**；GitHub 重跑不清零 `created_at`，混算会把多次 attempt 间隔算成排队 |
| 缓存命中率 | ⚠️ 默认 `unknown`，可选有界探针 | 默认标 `unknown`；`--log-jobs N` 时对 N 个 job 日志做**有界**读取，只计数缓存标记（不落原文、不输出 key） |
| 重跑率 | ✅ 覆盖 | `run_attempt > 1` 的比例 + 额外 attempt 数；另报 `first_attempt_failure_rate` 与 `flaky_recovered`，**不把重跑藏进成功率** |
| 首失败定位时间 | ✅ 覆盖 | 最终失败 run：`run_started_at` → 最新 attempt 最早失败 job 的 `completed_at`；另报 attempt 1 失败的代理口径（起点 = attempt 1 最早 job `started_at`，不含排队） |
| 本地验证反馈时间 | ✅ 覆盖（见 §6） | 命令启动 → 明确退出码的 wall-clock 与退出码，串行实测 |
| 校验命令 `python -I -B scripts/ci_metrics.py --window 20 --format json` | ✅ 可用 | 退出码语义见 §3；本切片实测 `status: ok`、退出码 0 |
| 校验命令 `pnpm --dir apps/personal-agent run typecheck && pnpm --dir apps/personal-agent test` | ✅ 实测通过 | `rc=0`（见 §6） |
| 红线：不删/不放宽断言、不跳过必需 job、不绕过保护分支、不藏 flaky | ✅ 遵守 | 本切片仅新增 `scripts/**` 与 `docs/**`；未触碰 `ci.yml`、`apps/**`、治理脚本与既有门禁 |

---

## 2. 数据源与只读约束

- **API**（经 `gh api`，只读）：
  - `GET /repos/{owner}/{repo}/actions/runs`（或 `/actions/workflows/{wf}/runs`）
  - `GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs?filter=all`（拿逐 attempt job，用于重跑/首失败判定）
  - `GET /repos/{owner}/{repo}/actions/caches`（仅作缓存清单上下文）
  - `GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs`（仅 `--log-jobs > 0`，按 `--log-bytes` 有界读取）
- **字段白名单**：run/job/cache 仅保留时间、结论、attempt、名称与 id；不采集 actor、commit message、URL、缓存 key。
- **日志处理**：临时文件位于系统临时目录，最多读取 `--log-bytes`（默认 4 MiB），只计数缓存命中/未命中标记，读完即删；日志原文与 key 不进入报告、证据或输出。
- **输出前 secret guard**：对渲染后的报告与将要写入的 collection 文本做凭据形态扫描（GitHub token 形态、Bearer 头、私钥块、云密钥形态、凭据赋值形态），命中即 `exit 2` 且不打印载荷。
- **证据目录**：`--out` 必须位于仓库外，解析后落在仓库内直接 `exit 2`；默认不写文件（仅 stdout）。
- **离线可复算**：`--analyze --in <collection.json>` 与 `--fixture <collection.json>` 不调用 `gh`（测试中对 `gh_call` 打桩断言零网络）。

---

## 3. 命令与退出码

```bash
# 采集（默认窗口 20，主分支，全部 workflow）
python -I -B scripts/ci_metrics.py --window 20 --format json --out <仓库外目录>

# 只看 CI workflow，并做有界缓存日志探针
python -I -B scripts/ci_metrics.py --workflow ci.yml --window 20 --log-jobs 12 --format md --out <仓库外目录>

# 离线复算（不联网）
python -I -B scripts/ci_metrics.py --analyze --in <仓库外>/ci-metrics-collection-*.json --window 20 --format json

# 离线 fixture（测试/回归）
python -I -B scripts/ci_metrics.py --fixture <fixture.json> --format md
```

| 退出码 | 含义 | 触发条件 |
| ---: | --- | --- |
| `0` | 成功产出且窗口满足 | `status: ok`（可计入运行 ≥ `window`，且 `window ≥ 20`，且必需指标均有可用样本） |
| `1` | 数据不可用 | `insufficient_samples`（不足窗口、窗口小于 20、或无可用样本）；`missing_metrics`（必需指标 `unknown`） |
| `2` | 参数/环境错误 | 参数非法、`gh` 缺失/未登录/API 失败、输入不可读或 schema 不符、`--out` 在仓库内、secret guard 命中 |

- **必需指标**：`wall_clock_seconds`、`queue_wait_seconds`、`success_rate`、`rerun_rate`；任一为 `unknown` → `missing_metrics` → 退出码 1（指标难看不会变成 0，口径不因结果调整）。
- **首失败定位**：窗口内没有失败时标 `no_samples`（n=0），不阻塞退出码，但会如实出现在报告与 `unknown_metrics` 之外的单列状态里。
- **缓存命中率**：`unknown` 是允许状态（口径明确要求无法可靠判定时不臆造），不单独触发退出码 1；它始终列在 `unknown_metrics` 中，原因随附（如 `log_probe_disabled`）。

---

## 4. 统计方法与排除规则

### 4.1 分位数

- **方法**：最近秩（nearest-rank）。升序排序后 `rank = ceil(p/100 × n)`（1 起始），分位值 = `sorted[rank - 1]`。
- 每个分位块都输出 `n`、`method: "nearest-rank"`、`p50`、`p95`、`min`、`max`、`missing`。
- 边界：`n=1` → P50=P95=唯一样本；`n=19` → P95 取第 19 个（最大值）；`n=20` → P50 取第 10 个、P95 取第 19 个。
- **不剔除失败样本**：成功与失败运行都进入时长/队列分位样本（`n` 等于可计入运行数）。

### 4.2 包含 / 排除规则

| run 状态 | 处理 | 说明 |
| --- | --- | --- |
| `completed` + `success` | 计入 | 成功率分子 |
| `completed` + `failure` / `timed_out` / `startup_failure` | 计入 | 均视为失败；`timed_out` 不计为成功 |
| `completed` + `cancelled` | **排除**并计数 | 并发取消不是质量信号；在 `sample.excluded.cancelled` 单列 |
| 其他 `conclusion`（`skipped` / `neutral` / `stale` / `action_required` 等） | **排除**并计数 | 按结论名计入 `sample.excluded_conclusions` |
| 非 `completed`（进行中/排队） | **排除**并计数 | 在 `sample.excluded.in_progress` 单列 |
| 三个时间戳全缺 | **排除**并计数 | `sample.excluded.missing_timestamp`，不猜测顺序 |

- 窗口选取：所有可计入运行按 `created_at`（缺失时依 `run_started_at` → `updated_at`）降序，取最近 `window` 条；其余计入 `sample.outside_window`。
- `--window` 小于 20 时报告会标 `kr33_window_satisfied: false` 且 `status: insufficient_samples`（不以更小窗口冒充 KR3.3 证据）。

### 4.3 重跑与首失败

- `rerun_rate` = `run_attempt > 1` 的运行数 / 可计入运行数；同时给 `extra_attempts = Σ(run_attempt - 1)`。
- `first_attempt_failure_rate` = attempt 1 存在失败 job 的运行数 / 能观测到 attempt 1 job 的运行数（`jobs?filter=all`）。
- `flaky_recovered` = 最终 `success` 但 attempt 1 有失败 job 的运行占比（把 flaky 重跑显式暴露，而不是并入成功率）。
- `first_failure_localization_seconds`：最终失败运行，`run_started_at` → 最新 attempt 最早失败 job 的 `completed_at`。
- `first_attempt_failure_localization_seconds`：attempt 1 失败的运行，起点用 attempt 1 最早 job 的 `started_at` 作代理（**不含排队**，口径弱于上一条，单独列示不回填）。

### 4.4 缓存命中判定

- 命中：日志中 `Cache restored from key: <key>` 与 `Cache hit for: <key>` 的 **key 去重**集合大小（setup-node 与 actions/cache 对同一次恢复会各打一行，按 key 去重避免重复计数）。
- 未命中：`Cache not found for input keys:` 行数（每次查询一行）。
- `Cache hit occurred on the primary key ..., not saving cache` 属保存侧提示，不计入命中。
- 截断：单 job 日志超过 `--log-bytes` 即标 `truncated` 并从分母剔除；全部截断或无任何缓存查询痕迹 → `unknown`。
- `/actions/caches` 仅提供仓库缓存清单（条目数、字节数、窗口内创建/访问数），**明确不是命中率**。

---

## 5. Provisional 实测结果（2026-12-20，`main`）

### 5.1 CI workflow 窗口（KR3.3 主口径）

采集命令：`python -I -B scripts/ci_metrics.py --workflow ci.yml --window 20 --log-jobs 12 --format md --out <仓库外目录>`（`rc=0`，`status: ok`）。

- **n = 20** 可计入运行；样本窗口 **`2026-12-19T19:58:30Z` .. `2026-12-20T03:43:39Z`**
- 排除：`cancelled = 3`，`in_progress = 0`，其他 = 0；collection 内共 61 条运行，窗口外 38 条，窗口外可计入运行 38 条
- `run_end_source`: 全部 20 条取自 `job_completed_at`

| 指标 | n | P50 | P95 / 值 |
| --- | ---: | ---: | ---: |
| 端到端 wall-clock（秒） | 20 | 297.0 | 793.0 |
| 队列等待（秒，attempt 1） | 18 | 0.0 | 0.0 |
| attempt 1 执行跨度（秒） | 20 | 278.0 | 598.0 |
| 最终成功率 | 20 | — | 1.0（20/20） |
| 重跑率 | 20 | — | 0.1（2/20，额外 attempt 2） |
| attempt 1 失败率 | 20 | — | 0.1（2/20） |
| flaky 重跑后恢复率 | 20 | — | 0.1（2/20） |
| 首失败定位（秒，最终失败） | 0 | — | `no_samples`（窗口内最终失败为 0） |
| attempt 1 首失败定位（秒，代理起点） | 2 | 378.0 | 596.0 |
| 缓存命中率（12 job 有界日志探针） | 11 次查询 | — | 1.0（11 命中 / 0 未命中） |

- 缓存探针：`jobs_probed=12`、`jobs_truncated=0`、`bytes_cap=4194304`；缓存清单上下文：仓库 24 条条目、共 366,417,395 字节、窗口内创建 8 条、窗口内访问 6 条（**不是命中率**）。
- 说明：窗口内 `Software Factory (windows-latest)` 由未分片切换为 `shard 1/4..4/4`，故该 job 名 n=7、各分片 n=13；`Desktop (Windows)` 在窗口内仅 3 条运行。

| job | n | 时长 P50（秒） | 时长 P95（秒） | 失败率 | attempt 1 失败率 |
| --- | ---: | ---: | ---: | ---: | ---: |
| CI Complete | 20 | 3.0 | 4.0 | 0.0 | 0.1 |
| Desktop (Windows) | 3 | 286.0 | 316.0 | 0.0 | 0.0 |
| Personal Agent (ubuntu-latest) | 20 | 24.0 | 32.0 | 0.0 | 0.0 |
| Personal Agent (windows-latest) | 20 | 94.0 | 109.0 | 0.0 | 0.0 |
| Repo Governance & OSS Hygiene | 20 | 6.0 | 12.0 | 0.0 | 0.0 |
| Software Factory (ubuntu-latest) | 20 | 94.0 | 112.0 | 0.0 | 0.0 |
| Software Factory (windows-latest) | 7 | 506.0 | 704.0 | 0.0 | 0.142857 |
| Software Factory (windows-latest, shard 1/4) | 13 | 196.0 | 223.0 | 0.0 | 0.0 |
| Software Factory (windows-latest, shard 2/4) | 13 | 201.0 | 267.0 | 0.0 | 0.0 |
| Software Factory (windows-latest, shard 3/4) | 13 | 186.0 | 224.0 | 0.0 | 0.076923 |
| Software Factory (windows-latest, shard 4/4) | 13 | 201.0 | 216.0 | 0.0 | 0.0 |

### 5.2 默认命令（不传 `--workflow`，分支上全部 workflow）

采集命令即 KR3.3 预留校验命令 `python -I -B scripts/ci_metrics.py --window 20 --format json`（`rc=0`，`status: ok`）。

- 窗口 `2026-12-19T21:34:47Z` .. `2026-12-20T03:43:39Z`，n=20，`cancelled = 3`。
- wall-clock P50 **232.0s** / P95 **793.0s**；队列等待 n=18 P50/P95 **0.0s**；最终成功率 **0.8**（16/20）；重跑率 **0.1**；attempt 1 失败率 **0.3**（6/20）；flaky 恢复 **0.1**；首失败定位 n=4 P50 **55.0s** / P95 **61.0s**；缓存 `unknown`（未开探针）。
- **注意**：默认窗口混入 4 个 Dependabot 动态 workflow（`npm_and_yarn in /apps/desktop ...`），报告按 workflow 拆分（`workflows` 字段）；KR3.3 的 CI 证据应使用 `--workflow ci.yml`。窗口跨多 workflow 时报告会写入提示。
- 离线复算核对：对采集文件执行 `--analyze --in` 后，`overall` / `jobs` / `cache` 三块与在线报告逐字段一致（`True`）。

---

## 6. 本地验证反馈时间（Ref-Dev，provisional，串行实测）

前置（**不计入**单条反馈时间）：`pnpm --dir apps/software-factory install --frozen-lockfile`、`pnpm --dir apps/software-factory run build`（PA 测试依赖 `software-factory/dist`）、`pnpm --dir apps/personal-agent install --frozen-lockfile`、`pnpm --dir apps/desktop install --frozen-lockfile`。

| 命令 | 退出码 | wall-clock (ms) | 备注 |
| --- | ---: | ---: | --- |
| `pnpm --dir apps/personal-agent run typecheck` | 0 | 3485 | tsc 无输出即通过 |
| `pnpm --dir apps/personal-agent test` | 0 | 35312 | 98 tests / 98 pass / 0 fail |
| `pnpm --dir apps/desktop run typecheck` | 0 | 4406 | — |
| `pnpm --dir apps/desktop run lint` | 0 | 3922 | — |
| `pnpm --dir apps/desktop run test` | 0 | 11610 | 复跑：29 files / 213 tests 全通过 |
| `python -I -B scripts/check_pr.py` | 0 | 33578 | `passed head=d74d7b35812e commits=1 suites=2` |

- **观察到的波动（如实记录）**：`apps/desktop` 测试第一次运行时 1 个 5 秒超时失败 —— `tests/smoke/eol-guard.test.ts` 的 `CRLF line endings alone do not break parsing of the shipped .mjs scripts`（212 passed / 1 failed，用时 7.62s）；串行复跑 213/213 通过（11.6s）。本次未修改任何测试，判为在制负载下的时序抖动，**不是**本切片引入。
- **未运行**：`cargo test` / `cargo fmt` / Tauri 构建（`apps/desktop test:rust`、`build`）——避免与在制 M2-05/M2-06 worker 争用 Cargo 目标目录与 CPU，已在 §8 列为未验证项。

---

## 7. 已知局限

1. **队列等待仅覆盖 attempt 1**：重跑后 GitHub 仍保留首次 `created_at`，`created_at → run_started_at` 会包含多次 attempt 之间的间隔，故排除并计数（`queue_wait_excluded_reruns`）。
2. **复用 job 的时间戳**：重跑时未重新执行的 job 保留 attempt 1 的 `started_at/completed_at`，但被标为新 attempt；时长仍有效，job 排队时间仅在 attempt 1 且 `started_at ≥ created_at` 时采信，其余计入 `missing`。
3. **重跑 run 的 wall-clock**：仅覆盖最新 attempt 的执行跨度（起点是该 attempt 的 `run_started_at`），不含首次失败的耗时；首次失败另由 `first_attempt_*` 指标反映。
4. **默认窗口跨 workflow**：不传 `--workflow` 时窗口按分支上全部 workflow 混排，含 Dependabot 动态 workflow；需 CI 口径时显式 `--workflow ci.yml`。
5. **缓存命中率的边界**：依赖日志标记，仅覆盖被探测的 N 个 job；截断日志被剔除；部分恢复（`restore-keys` 回退命中）记为命中；保存侧提示不计入；无探针时恒为 `unknown`。
6. **`/actions/caches` 无命中计数**：只能做清单上下文，不能推导命中率。
7. **分页边界**：runs 最多 5 页（每页 100），jobs 最多 3 页，caches 最多 3 页；超出部分不参与统计（窗口 20 通常远小于该上限）。
8. **`/actions/runs/{id}/attempts` 在本仓返回 404**（实测），逐 attempt 信息改用 `jobs?filter=all` 获取。
9. **仅 GitHub Actions**：本地其他 CI 或缓存方案不在口径内。

---

## 8. 未验证项

- `apps/desktop` 的 Rust/Cargo 测试与 Tauri 构建耗时（未运行，避免与在制 worker 争用）。
- flaky 根因（只统计到 `flaky_recovered` 与 attempt 1 失败定位，未归因到具体 flaky 测试）。
- 缓存命中率在 lockfile 频繁变更期的长期分布（当前 20 次窗口内 cache key 稳定，命中率 1.0 只代表该窗口）。
- 长时段趋势（`--window 20` 仅为 KR3.3 最小样本，不足以代表周期趋势）。
- 分支保护/必需检查远端状态：`gh api .../branches/main/protection` 返回 404 `Branch not protected`，不能宣称 main 的必需检查受保护；本切片未改动任何保护设置。
- 本脚本的 CI 登记：需要改 `.github/workflows/ci.yml`，按范围约束**未改**，列为后续切片。

---

## 9. 后续切片建议

1. **CI 登记**：在 `ci.yml` 的 `repo-governance` 作业中登记 `scripts/test_ci_metrics.py`（并决定是否按仓库惯例迁至 `tests/test_ci_metrics.py`）。
2. **周期采集**：如需趋势与目标审批，可在维护者指定的隔离窗口定期采集并归档到仓库外目录，再以 `--analyze` 复算对拍。
3. **分支保护**：`ci-complete` 作为汇总门禁与远端分支保护规则现状不一致（404），建议单独切片评估，不与本测量工具混改。
