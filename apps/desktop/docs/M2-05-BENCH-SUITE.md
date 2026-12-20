# M2-05 基准套件：`bench:render` / `bench:soak` / `bench:gateway`（Ref-Dev，provisional）

> 本切片交付的是 **Ref-Dev provisional 基线与门禁**，不是正式 Ref-Std 结果。
> 每份报告都带 `profile: "ref-dev"`、`provisional: true`、`notFormalRefStd: true`，
> **不得**据此宣称 KR2 正式达标。

## 1. 范围

| 脚本 | 作用 | 本切片是否实跑 |
|---|---|---|
| `scripts/bench-render.mjs` | 组件级合成渲染基准（6 个预注册交互 × ≥20 次独立运行） | 是 |
| `scripts/bench-soak.mjs` | 进程树资源采样（Working Set / CPU / 句柄 / 线程） | 仅 `--target self` 采样器自检；**桌面应用 30m 真实曲线未执行（unknown）** |
| `scripts/bench-gateway.mjs` | 委派说明，指向 SF 侧网关基准 | 仅打印，不实现统计 |
| `scripts/bench-suite.mjs` | 三脚本共享契约：schema、冻结参数、统计、阈值、校验 | — |

不做什么：

- 不新建第二个网关基准（SF 侧 PR #75 已有 `apps/software-factory/scripts/gateway-bench.mjs`）。
- 不修改生产 `DEFAULT_VIEW_SOURCES`（生产仍全部 `available: false`），bench fixture 只经
  `tests/bench/benchSources.ts` 的 `createBenchViewSources()` 注入。
- 不改 `src-tauri/tauri.conf.json`、`Cargo.toml`、`scripts/package-*`、`src-tauri/src/**`。
- 不在本机启用 Windows Sandbox、不重启主机、不弹可见窗口、不截屏、不注入输入。

## 2. 冻结参数（先于测量冻结）

数据集 `S-Standard`（`scripts/bench-suite.mjs` 的 `S_STANDARD` 与
`tests/bench/benchSources.ts` 的 `BENCH_S_STANDARD` 保持一致）：

| 参数 | 冻结值 |
|---|---|
| seed | `20261219` |
| Bot | 12（计划区间 8–16） |
| 项目 | 50 |
| WorkOrder（会话） | 500 |
| Trace 事件 | 10000 |
| 日志行 | 50000 |

预注册测量参数（`PREREGISTERED`）：

| 参数 | 冻结值 |
|---|---|
| 每场景独立运行次数 | 20 |
| 单样本超时（censored 上限） | 5000 ms |
| 长任务阈值 | 50 ms |
| 流式增量 | 10 次/秒 × 10 次追加 |
| 日志滚动步数 | 20 |
| soak 采样间隔 | 5 s（允许 5–10 s） |
| soak 时钟缺口判定 | > 3 × 间隔 |

provisional 阈值（`THRESHOLDS`，CLI 无法覆盖）：

| 指标 | 阈值 |
|---|---|
| KR2.2 场景 P95 | ≤ 200 ms |
| KR2.2 长任务样本占比 | ≤ 5% |
| KR2.3 空闲常驻总内存 P95 | ≤ 400 MB |
| KR2.3 稳态 CPU 平均（单核归一） | ≤ 1%（同时单独报告总核归一 `cpuTotal`） |
| KR2.3 尾部斜率（仅 ≥8h 判定） | ≤ 0.5 MB/h 且不存在单调净增长泄漏（`summary.tail.monotonicLeak`，由 `isMonotonicLeak` 计算） |

统计口径：render 与 soak 的 P50/P95/P99 **统一为 nearest-rank**（偶数样本取第 `ceil(0.5 * N)` 个有序值，
不取中间两值均值）；**失败与超时样本不剔除**，以预注册超时值 censored 计入分布，并单独计入 `failedCount` 与违例。

## 3. 场景与口径

| 场景 id | 测量内容 | 备注 |
|---|---|---|
| `open-bot-directory` | 挂载 Bot 目录（12 行） | 单步 |
| `switch-factory` | 切换工厂/项目作用域后的重渲染 | 测量重渲染段 |
| `filter-workorders` | 500 → 作用域子集的列表重渲染 | **代理**：生产 UI 目前没有 WorkOrder 筛选控件（`src/views/**` 无 filter 输入），本场景测的是「按作用域过滤后的列表重渲染」，不是真实筛选交互 |
| `open-trace` | 打开 Trace 并渲染全部 10000 条事件 | 生产 `TraceListView` 未虚拟化（全量 `map`），这是已知实现事实 |
| `stream-10hz` | 10 次/秒 × 10 次事件追加 | 样本时长 = 10 次追加总和；长任务按单次追加计 |
| `scroll-50k-logs` | 50000 行虚拟列表 20 次滚动 | 样本时长 = 20 步总和；长任务按单步计 |

**测量层级披露**：`measurement.level = "component-jsdom"`，
`measurement.frameTimingAvailable = false`，`measurement.droppedFrames = null`。
即：**组件级合成渲染，非真实 WebView2 帧时序**；jsdom 没有合成器与帧时钟，掉帧不可观测，
如实置 `null`，不做任何换算或估算。

## 4. 命令

```bash
# 渲染基准（证据必须写到仓库外）
node apps/desktop/scripts/bench-render.mjs --out <仓库外路径>/m2-05-render.json --runs 20

# 只读独立复算（不写任何文件）
node apps/desktop/scripts/bench-render.mjs --analyze <仓库外路径>/m2-05-render.json

# soak 采样器自检（不启动桌面应用）
node apps/desktop/scripts/bench-soak.mjs --target self --duration 2m --out <仓库外路径>/m2-05-soak-self.json

# soak 默认拒绝（exit 3，不创建进程、不写报告）
node apps/desktop/scripts/bench-soak.mjs

# 真实 30m 冒烟（需 M1-07 既有可见窗口 opt-in，会在用户桌面弹窗）
PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW=1 node apps/desktop/scripts/bench-soak.mjs --duration 30m --out <仓库外路径>

# 网关基准委派说明
node apps/desktop/scripts/bench-gateway.mjs
pnpm --dir apps/software-factory run bench:gateway   # 真正实现在 SF 侧（PR #75）
```

退出码：0 = provisional 阈值达标；1 = 阈值不达标或报告校验失败；2 = 参数/环境错误；
3 = 默认 opt-in 门禁拒绝（不创建进程、不写报告）。

`--duration` 支持 `30m`（本切片冒烟）、`8h`、`72h`；后两者仅保留参数与文档，本切片未实跑。

`bench:render` 的 `--allow-fewer-than-20` **仅用于 harness 冒烟或调试**（例如 `--runs 2 --allow-fewer-than-20`）；
该参数产出的报告**不可作为有效基线**，`--analyze` 会按预注册最小样本量（20）判定样本不足并拒绝
（`ok: false`、`recomputedVerdict.state = "insufficient-data"`、退出码 `1`）。

## 5. 契约与证据

- 三脚本输出 `desktop-bench/v1` JSON（与 M1-07 `bench-startup.mjs` 同一 schema 字符串），
  含 `gitSha`、`git{head,branch,dirty}`、`profile`、`provisional`、`notFormalRefStd`、
  环境指纹、`preregistered`、原始样本、统计与 `verdict`。
- 证据只写仓库外目录：`--out` 指向 git 工作树内会被拒绝（`assertNotInsideGitWorktree`）。
- 报告自校验：`validateRenderReport` / `validateSoakReport` 均用**独立实现**重算统计
  （`bench:render` 同时校验冻结 `preregistered.{renderTimeoutMs,longTaskMs,thresholds}`、`samples[].longTasks`
  类型与 `longTaskCount`/`missedRenderCount` 聚合；`bench:soak` 同时校验 Working Set、单核/总核 CPU、
  `handles`/`threads`、`duration.{requestedMs,plannedSamples,executedMs}` 与样本 `atMs` 一致性、
  `summary.tail.monotonicLeak` 及冻结阈值），并用 `findSensitiveStrings` 拒绝个人路径/私网地址/邮箱形状。
- `--analyze` 只读复算，不写文件；`bench:render` 与 `bench:soak` 均对 `verdict`（含全部违例文本）做全量比对，
  若 `verdictMatches = false` 则 `ok` 置为 `false` 且退出码为 1；`bench:soak --analyze` 从样本 `atMs`
  派生有效运行时长下界，防止篡改 `duration.executedMs` 绕过 ≥8h 泄漏门禁。
- 采样器 CPU 口径：按 PID 追踪增量并排除采样器自身的 PowerShell 子进程（`$PID`），
  避免短命子进程退出导致总 CPU 差分出现负值；样本 1（`wallMs = 0`）仅作基线点不计入稳态 CPU 均值。
- 启动隔离：`--target app`（仅在显式 opt-in 后允许）复用 `generate-dataset.mjs` 生成的冻结
  `S-Standard` 合成隔离目录注入 `DESKTOP_HOME`、`PA_HOME` 与独立 `WEBVIEW2_USER_DATA_FOLDER`，
  退出时按进程树清理。

## 6. 与 KR2.1–KR2.4 的对应关系

| KR | 本切片覆盖 | 状态 |
|---|---|---|
| KR2.1 | — | 未覆盖（本切片不含启动基准，M1-07 `bench:startup` 已有） |
| KR2.2 核心视图切换 P95 ≤ 200 ms、>50ms 长任务受控 | `bench:render` 6 场景 + 阈值判定 | Ref-Dev provisional，**未达阈值的场景如实判 fail** |
| KR2.3 空闲常驻内存 P95 ≤ 400 MB、稳态 CPU ≤ 1%、72h 无泄漏 | `bench:soak` 采样器 + 判定 | 采样器已验证；**桌面应用真实曲线 unknown** |
| KR2.4 网关基准 | 委派 SF（PR #75） | 桌面侧不重复实现 |

## 7. 未验证项与缺口（如实记录）

1. **桌面应用 30m soak 真实曲线：未执行（unknown）。** 真实进程只能在 M1-07 既有 opt-in
   门禁下启动，而该门禁意味着在用户桌面弹出可见窗口与托盘图标，违反本切片红线。
   需要隔离环境（例如 Windows Sandbox）才能在不打扰用户桌面的前提下取真实曲线。
2. **Windows Sandbox 可用性：unknown。** 只读执行
   `Get-WindowsOptionalFeature -Online -FeatureName Containers-DisposableClientVM`
   在本机返回 COM 异常（需要提权）；只读注册表显示系统 CBS 包中存在
   `Containers-DisposableClientVM` 包，但未提权确认启用状态，未启用、未重启主机。
3. **无真实帧时序**：掉帧不可观测（`droppedFrames: null`），KR2.2 的帧率口径无法在本切片判定。
4. **GC 指标未实现**：采样器只取 Working Set / CPU / 句柄 / 线程；GC 需宿主侧埋点。
5. **筛选交互不存在**：生产 UI 无 WorkOrder 筛选控件，`filter-workorders` 是作用域过滤代理。
6. **8h / 72h 未实跑**：仅保留参数、判定分支与文档。
7. **`--target self` 报告不是应用基线**：它只验证采样器本身，报告内 `target.kind = "self"`。

## 8. 门禁与 CI

本切片新增的基准**不进 CI 必跑门禁**：`tests/bench/render-bench.test.tsx` 仅在
`PERSONAL_HQ_M2_05_BENCH=1` 且 `PERSONAL_HQ_M2_05_RAW_OUT` 非空时才执行，
否则在 `pnpm run test` 中被 skip；`tests/bench/bench-suite.test.ts` 与
`tests/bench/bench-soak.test.ts` 是轻量单测，随 `pnpm run test` 常跑。

本地门禁命令（实跑结果见回执）：

```bash
pnpm --dir apps/desktop install --frozen-lockfile
pnpm --dir apps/desktop run typecheck
pnpm --dir apps/desktop run lint
pnpm --dir apps/desktop run test
pnpm --dir apps/desktop run build:web
cargo fmt --manifest-path apps/desktop/src-tauri/Cargo.toml --all -- --check
RUST_TEST_THREADS=1 cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml
git diff --check
python -I -B scripts/check_pr.py
python -I -B .agents/skills/oss-hygiene-check/scripts/check_oss_hygiene.py . --require-root-governance
```

## 9. 首轮实测结果（Ref-Dev，provisional）

### 9.1 现行基线（R2，统一 nearest-rank P50 与 `monotonicLeak` 口径）

运行信息：证据生成于代码提交 `git.head = 2a44e80a94d3db431a3ee1de17855df560569331`
（`git.branch = feat/m2-05-bench-suite`，`git.dirty = false`；其后提交仅追加本文档，不改代码），
`runs = 20`，`generatedAt = 2026-12-20T07:06:29.525Z`，
`dataset.digest = 3d05c9cf4843dae0b87745f26bffd044f39615a8745cd3936360a3312cef7b99`。
本机为开发主机（Ref-Dev），不作任何正式 Ref-Std 口径。

| 场景 | P50 (ms, nearest-rank) | P95 (ms) | P99 (ms) | 长任务数 | 漏渲染 | 失败 |
|---|---|---|---|---|---|---|
| `open-bot-directory` | 2.49 | 3.986 | 17.037 | 0 | 0 | 0 |
| `switch-factory` | 3.282 | 4.226 | 5.146 | 0 | 0 | 0 |
| `filter-workorders` | 4.631 | 8.634 | 9.125 | 0 | 0 | 0 |
| `open-trace` | 701.63 | **787.394** | 818.748 | 20 | 0 | 0 |
| `stream-10hz` | 138.962 | **241.062** | 262.104 | 5 | 0 | 0 |
| `scroll-50k-logs` | 35.266 | 66.433 | 78.892 | 0 | 0 | 0 |

判定：`verdict.state = fail`，4 条违例（**如实报告，未放宽任何阈值**）：

1. `open-trace`：P95 787.394 ms > 200 ms；
2. `open-trace`：20/20 样本含 >50 ms 长任务（占比 100% > 5%）；
3. `stream-10hz`：P95 241.062 ms > 200 ms；
4. `stream-10hz`：3/20 样本含 >50 ms 长任务（占比 15% > 5%）。

根因（组件级观测，非正式结论）：生产 `TraceListView` 对 `snapshot.events` 全量 `map` 渲染，
未使用 `VirtualList`；`stream-10hz` 每次追加都触发该列表全量重渲染。

`--analyze` 只读复算与报告一致（`ok: true`，`errors: []`，`verdictMatches: true`，退出码 1）。

soak 采样器自检（`--target self --duration 1m --interval 5`，`generatedAt = 2026-12-20T07:07:41.465Z`，
**不是应用基线**）：12 个样本（`processCount = 1`，最小 CPU 样本 `0%`，无负值），
Working Set P50 66.348 MB / P95 67.211 MB / 峰值 67.211 MB / 净增长 -0.094 MB；
单核归一 CPU 平均 0.435% / P95 4.515%，总核归一 CPU 平均 0.014% / P95 0.141%；
句柄 P50/P95/峰值 187/187/187，线程 P50/P95/峰值 10/13/13；
尾部 `monotonicLeak = false`（净增 +0.191 MB ≤ 0.5 MB 容差），`verdict = pass`；
`--analyze` 复算一致（`ok: true`，`errors: []`，`verdictMatches: true`，退出码 0）。
默认拒绝路径（无 opt-in）：退出码 `3`，未创建进程、未写报告。
`bench:gateway` 委派说明：退出码 `0`，指向 `apps/software-factory/scripts/gateway-bench.mjs`（PR #75）。

**桌面应用 30m 真实曲线仍为 unknown（见 §7 第 1 条）**，排期建议：待另立切片实现隐藏窗口启动或申请 Windows Sandbox 隔离环境后，避开 AAP 安静窗口（2026-12-21 01:30–02:45 CST）与 KR3.2 soak 启动窗口（03:00 CST），并在主机满足 CommitFree ≥ 15 GB / PhysFree ≥ 10 GB / CPU < 85% 时执行。

R2 证据目录（仓库外，绝对路径不入库，详见交付回执）：`personal-hq-evidence/m2-05-r2/`：

- `m2-05-render-refdev.json`（SHA-256：`d38d8aba738e22fad49d0a8c2f99f0dfeb71175904a4c8426eed2c5b0d25d060`）
- `m2-05-soak-self-sampler-check.json`（SHA-256：`ff4b8e761ff5f87fb54d16c9b8dd21d34021b80254f362ea58e206e09fa1bbcf`）

### 9.2 已归档旧证据说明（R1，保留不篡改）

首轮复核前在代码提交 `95f6d840a5cc288bf364445e30003b7b2cc16e2b`（其后 `9f9cade` 仅追加文档）产出的 R1 证据保留于
`personal-hq-evidence/m2-05/`（未改动）：

- `m2-05-render-refdev.json`（SHA-256：`1fdfb0362383021d0d8f29ce972165a7d2a275a50b4772125634ae0b7fab6fbd`）：
  该文件采用旧的 median P50 口径（6 个场景均不同于 nearest-rank）；在现行 nearest-rank 契约下执行 `--analyze`
  会按预期报错拒绝（`ok: false`，退出码 `1`，6 条 `stats.p50Ms` 不一致）。
- `m2-05-soak-self-sampler-check.json`（SHA-256：`3f89801060c2b668590674ec8c2cbd3e6e158af1c8bb4531585bb70de003489b`）：
  该文件采用旧字段名 `summary.tail.monotonicNonDecreasing`；在现行 `monotonicLeak` 契约下执行 `--analyze`
  会按预期报错拒绝（`ok: false`，退出码 `1`，`summary.tail` 不一致）。
- 另注：R1 记录的运行前主机健康采样（`PhysFree = 44.65 GB`、`CommitFree = 18.94 GB`、`CPU = 8.3%`）
  属于运行前 shell 自报观测值，**未写入证据 JSON，无法从证据文件独立复算**。

## 10. 后续建议

1. 另立切片：为桌面宿主增加**隐藏窗口启动模式**（当前宿主总是创建可见窗口 + 托盘图标），
   使 30m/8h/72h soak 能在不打扰用户桌面的前提下实跑。本切片未改 `src-tauri/src/**`。
2. 另立切片：`TraceListView` 虚拟化（当前全量渲染 10000 条事件），这是 `open-trace` 场景
   远超阈值的直接原因。
3. 申请隔离环境（Windows Sandbox 或专用 Ref-Std 机器）后重跑正式 Ref-Std 基线。
