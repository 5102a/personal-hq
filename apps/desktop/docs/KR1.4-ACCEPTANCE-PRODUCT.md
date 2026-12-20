# KR1.4 桌面端产品验收入口（acceptance:product）

本切片在 `apps/desktop` 内提供可重复、fail-closed 的桌面端产品验收运行器：按冻结
manifest 逐场景执行 smoke 与 holdout 检查，生成 `sf-acceptance-receipt/v1` 回执、
逐样本证据文件与伴随摘要，并由仓库根目录的 `scripts/verify_acceptance_receipt.py`
独立校验回执。

## 范围

- 仅改动 `apps/desktop/**`：运行器脚本、冻结 manifest、12 个检查文件、独立 vitest
  配置、`package.json` 脚本入口、单元测试与本文件。
- 未修改 `apps/software-factory/**`（含 `apps/software-factory/scripts/test-shard-weights.json`）：
  desktop 测试由 `apps/desktop` 的 vitest 体系运行，不属于 SF node:test 分片权重表；
  受本次范围边界约束，不登记也不改动 SF 权重表。
- 未修改 `scripts/verify_acceptance_receipt.py`：校验器保持只读原样，发现的口径边界
  记录在下方「未验证项与残余风险」，不通过改动校验器绕行。

## 使用方式

在仓库根目录执行（`--out` 必须是仓库外且不存在或为空的目录）：

```bash
pnpm --dir apps/desktop run acceptance:product -- --out <repo-external-dir>
python -I -B scripts/verify_acceptance_receipt.py \
  <repo-external-dir>/acceptance-product-receipt.json \
  --manifest apps/desktop/scripts/acceptance/manifest.json
```

选项：

| 选项 | 含义 |
| --- | --- |
| `--out <dir>` | 必填。仓库外输出目录（路径上不得有 `.git`）；不存在则创建，存在则必须为空 |
| `--manifest <file>` | 覆盖默认 manifest `apps/desktop/scripts/acceptance/manifest.json` |
| `--manifest-sha256 <hex>` | 可选，钉住 manifest 原始文件字节的 SHA-256 |
| `--trials <1..20>` | 每场景重复次数，默认 `1`；样本分母为 `场景数 × trials` |
| `--help`, `-h` | 打印用法并以 0 退出 |

`pnpm` 11 在 Windows 上会把 `--` 原样传给脚本；解析器忽略独立的 `--`，因此带或不带
`--` 均可工作。

退出码：

- `0`：全部样本 `passed`，且样本数等于分母；回执与摘要已写入。
- `1`：回执/摘要已写入，但存在 `failed`、`timeout`、`rollback` 或 `error` 样本。
- `2`：用法、输入或 manifest 校验失败；不写回执。

## 冻结 manifest

`apps/desktop/scripts/acceptance/manifest.json` 使用 `sf-holdout-manifest/v1`：

- 顶层精确字段：`schema`、`manifestId`、`frozenAt`、`isolation`、`cases`、`contentSha256`。
- 每个 case 精确字段：`id`、`taskType`、`complexity`、`smokeSha256`、`holdoutSha256`、
  `checkFlags`、`checkTimeoutSec`。
- `contentSha256 = sha256(canonicalJson(去掉 contentSha256 的 manifest))`，规范化 JSON
  按键名排序；`manifestErrors` 与校验器采用同一 fail-closed 口径（精确字段、id/token
  正则、SHA-256 小写十六进制、`checkFlags` 仅允许 `--allow-child-process` 且不重复、
  `checkTimeoutSec` 为 1..300 整数、case id 不可重复）。
- `smokeSha256` / `holdoutSha256` 是检查文件文本经 **LF 归一化**（`\r\n` → `\n`）后的
  SHA-256，避免 Windows `core.autocrlf=true` 检出 CRLF 导致冻结哈希漂移。
- 当前 manifest 冻结 6 个场景（`isolation: "synthetic"`，每场景 `checkTimeoutSec: 60`）：
  `startup-health`、`workbench-views`、`bot-config-preview`、`pipeline-trace`、
  `write-ops-failclosed`、`pa-sync-notify`。

检查文件位于 `apps/desktop/scripts/acceptance/checks/<caseId>.<smoke|holdout>.check.tsx`，
仅由 `apps/desktop/vitest.acceptance.config.ts` 显式收集，不在常规 `pnpm test` 的
include 范围内，因此不会被日常单测误收集，也不进入 typecheck 的 `src` 闭包。

## 场景覆盖

| 场景 | smoke 检查 | holdout 检查 |
| --- | --- | --- |
| `startup-health` | 模拟 Tauri IPC 下渲染总览与环境体检，断言主机/依赖/DB/错误目录事实，全部命令属于只读 IPC | 无 Tauri runtime 时显示离线横幅与 `RENDERER_HOST_UNAVAILABLE`，不伪造事实、不调用 IPC |
| `workbench-views` | 7 个导航分区逐一挂载，断言根 testid 与仅使用已登记 IPC 命令 | 默认视图源全部 `available:false` 并拒绝读取且给出原因；未注册 SF 流水线代理显示 unavailable 而非假行，SF 空状态诚实呈现 |
| `bot-config-preview` | 渲染 `BotConfigPanel`，断言角色/继承链/能力编译/缺口及只读零写入回执，不泄露合成凭据字面量 | 纯函数 `previewBotConfig`：未变草稿零 diff 只读回执；权限边界/deny/forbidden 扩大被阻断；模型切换需显式确认与理由；凭据键/值/理由不回声 |
| `pipeline-trace` | 渲染组合流水线、运行摘要与门禁检查点，断言 unknown 字段与节点 issue 显式展示 | `first_anomaly` 截断隐藏异常后事件、`live` 恢复可见；脱敏 reassignment 不泄露 provider；流式续读 gap 标 `unknown` 并记录游标 |
| `write-ops-failclosed` | 渲染受控写操作面板：渲染零调用；预检后确认按钮受依据与确认框门控；blocked 预检红灯并显示阻断码 | 纯函数门控：未预检/blocked/needsReconciliation/无依据/未勾选/grantRef 格式与 reconcile `canApply`/`snapshotDigest` 全部阻断；`audit` 模式剥离 grantRef；reconcile 仅提交 `expectedSnapshot`；变更 IPC 套件仅预检与确认两条 |
| `pa-sync-notify` | 渲染 PA 同步对账视图，断言来源说明、同步摘要/缺口/计数、任务对账分类与租约证据、对账记录、项目表与只读 IPC | 通知抽屉打开前不请求同步状态；打开后按全局/项目作用域过滤通知；不调用系统 `Notification`；恶意同步快照按 `unknown` 读取并记录完整性缺口 |

## 运行与校验机制

- 每个检查文件在独立子进程中运行：
  `node <vitest/vitest.mjs> run --config vitest.acceptance.config.ts --reporter=basic <checkFile>`。
  子进程设置 `windowsHide: true`、`timeout: checkTimeoutSec * 1000`、
  `killSignal: "SIGKILL"`、`maxBuffer: 16 MiB`，环境变量强制 `CI=1`、`NO_COLOR=1`、
  `FORCE_COLOR=0`，不启动可见窗口或交互提示。
- manifest 中任一检查文件 `missing` 或哈希 `mismatch` → 该样本 `status: "error"`，
  `errorCode` 为 `check-missing` / `check-hash-mismatch`，不执行检查子进程。
- 子进程启动失败（如找不到 vitest 入口）→ `error` 与 `vitest-unavailable`；
  超时 → `timeout`；任一检查非零退出 → `failed`；两者均为 0 → `passed`。
  状态按 `error` > `timeout` > `failed` > `passed` 的严格顺序 fail-closed 推导。
- `--out` 若位于任何包含 `.git` 的目录下、已存在且非空、或输出目标已存在，直接拒绝。
- 回执与证据文件使用独占创建（`wx`）；运行过程抛错时清理本次已创建的证据目录与文件。

## 产物结构

输出目录（`<repo-external-dir>`）包含：

1. `acceptance-product-receipt.json`（`sf-acceptance-receipt/v1`）：
   - `receiptId`、`generatedAt`（UTC ISO-8601）、`trials`、`isolation`；
   - `grader: { independent: true, context: "isolated-process" }`；
   - `manifest: { sha256, content }`：`sha256` 为 manifest 原始文件字节哈希；
   - `summary`：恰好 7 字段 `total/passed/failed/timeout/rollback/error/denominator`，
     `denominator = cases × trials`；
   - `samples[]`：`caseId`、`trial`、`status`、`source`、`graderIndependent: true`、
     `durationMs`、`evidence: { path, sha256 }`（相对报告目录的 POSIX 路径与证据文件字节哈希）。
2. `acceptance-product-receipt.json.evidence/<caseId>--trial-<n>.json`
   （`sf-acceptance-evidence/v1`）：
   - `schema`、`caseId`、`trial`、`status`、`source`、`candidate: "baseline"`、
     `smoke`、`holdout`、`errorCode`；
   - `passed/failed/timeout` 样本的 `smoke`/`holdout` 为精确 7 字段：
     `exitCode`、`timedOut`、`durationMs`、`stdoutSha256`、`stderrSha256`、`stdout`、`stderr`；
   - `error` 样本的 `smoke`/`holdout` 均为 `null`，`errorCode` 为小写 token。
3. `acceptance-product-summary.json`（`desktop-acceptance-product-summary/v1`，伴随摘要，
   不被校验器消费）：
   - 回执路径/哈希、manifest 摘要、计数与退出码；
   - `timing`：`firstRun`、`sampleDurationMs`、`checkDurationMs`，统计口径为
     **nearest-rank**（n 样本时 P95 等于第 `ceil(0.95*n)` 个样本），仅作宿主本地描述性
     观测，**不作为通过/失败阈值**；
   - `commandContract`：工作目录、调用形态、检查命令模板、每个样本的 smoke/holdout 检查文件；
   - `scenarios[]`（含 `failureSummary` 截尾最多 1600 字符）、`failures[]`、`unverified`、`unknowns`。

## 本地验收记录（2026-12-20）

- 真实 CLI 运行（`--trials 1`，6 场景 × 2 检查）：`CLI_RC=0`，
  `acceptance:product PASS scenarios=6 passed=6 failed=0 timeout=0 error=0`。
- 回执 SHA-256：`9a07292e7ccc63a4982e893e6d77a134f5c9dedd4efbc421c5589f17c8455945`；
  摘要 SHA-256：`ab26bcdd47dc11d864fb284a0380b5e67ae98844338ff7cd870a5a4f37949785`；
  manifest SHA-256：`90e2ce0ca1ee8c8b0f9439c25ec6f8f157d04f0dd2a19a2db116ad98e926245f`。
- `scripts/verify_acceptance_receipt.py` 校验该回执：`VERIFY_RC=0`，
  `{"ok": true, "schema": "sf-acceptance-receipt/v1", "errors": []}`。
- 描述性耗时：场景级首轮 `p50Ms=7471.097`、`p95Ms=9206.146`（`n=6`）；
  单项检查耗时 `p50Ms=3955.869`、`p95Ms=5108.759`（`n=12`）。
- 独立单测 `apps/desktop/tests/acceptance-product.test.ts` 覆盖 manifest 篡改与边界、
  LF 归一化、通过/失败/超时/启动失败/完整性错误、输出目录与 manifest SHA 拒绝，
  并以真实 Python 进程调用校验器验证通过回执、篡改回执/证据与缺失文件的 fail-closed 行为。

## 未验证项与 unknowns

`unverified`（写入伴随摘要，如实声明）：

- 真实 Tauri GUI / WebView2 渲染与原生窗口交互（检查在 jsdom + 模拟 IPC 上运行）。
- Rust 侧宿主命令实现（由 `cargo test` / `cargo fmt --check` 覆盖，不在本运行器内）。
- 真实 `apps/software-factory`、`apps/personal-agent`、aether-hub 守护进程与 SF 只读代理
  （使用合成夹具与 IPC mock，不连接真实服务）。
- 真实模型/真实盲测评测与 holdout 泄漏隔离（manifest 为本地冻结摘要，非远程盲测服务）。
- 超时与启动失败路径只在单元测试中通过注入 `checkRunner` 覆盖，未在生产路径真实制造超时。
- p50/p95 仅为本地描述性计时，不是性能门槛；本机负载会影响数值。

`unknowns`：

- `tauri-runtime`：真实 GUI 运行时行为未观测。
- `external-services`：外部守护进程状态未观测。

## 残余风险

- jsdom 与真实 WebView2 在焦点、布局、滚动与原生事件上仍有差异；检查验证的是渲染逻辑、
  IPC 契约与 fail-closed 状态，不替代真实窗口验收。
- 检查进程以独立子进程运行，但共享本机 Node/pnpm 依赖目录与操作系统调度，计时受并发负载影响。
- 检查文件冻结在 LF 归一化文本上，无法防御同哈希碰撞或被测源码/夹具同时被改动的合谋场景；
  被测代码改动仍需常规单测与独立复核。
- 伴随摘要中的 `failureSummary` 为尾部截断（最多 1600 字符），完整 stdout/stderr 哈希与原文
  保留在证据 JSON 中；极大输出会增加证据文件体积（单次子进程 `maxBuffer` 上限 16 MiB）。
- 校验器只验证回执/证据/清单的一致性与内部口径，不重新执行检查，也不证明被测产品功能正确。
