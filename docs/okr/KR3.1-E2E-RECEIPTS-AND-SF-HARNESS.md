# KR3.1 切片 A：E2E 交付回执校验器与 SF 冻结套件入口（`harness:e2e`）

本切片交付软件工厂（`apps/software-factory`）的离线、确定性、无模型 E2E 交付闭环最小实现：用 hash 冻结的任务 manifest 驱动隔离工作区执行，完整入账失败/超时/回滚/错误，写出仓库外回执与逐任务原始证据，并由严格只读的 Python 校验器独立复核。

> 本切片**不包含**真实 LLM 端到端实现、真实生产 E2E、PA 侧 `harness:e2e`（切片 B）或跨设备运行；这些项目在文末“未验证项与残余风险”中明确列出。

## 1. 交付范围

| 路径 | 说明 |
|---|---|
| `scripts/verify_e2e_receipts.py` | 只读 fail-closed 回执校验器（不联网、不写文件） |
| `tests/test_verify_e2e_receipts.py` | 校验器正向/负向矩阵测试（unittest，13 项） |
| `apps/software-factory/scripts/harness-e2e.mjs` | `harness:e2e` 执行器：冻结 manifest 校验、隔离工作区、git 提交、受限子进程检查、证据与回执写出 |
| `apps/software-factory/benchmarks/e2e-suite.frozen.json` | hash 冻结的 E2E 套件 manifest（7 个任务） |
| `apps/software-factory/package.json` | 新增 `"harness:e2e": "node scripts/harness-e2e.mjs"` |
| `apps/software-factory/tests/e2e-harness.test.ts` | runner/CLI/校验器集成测试（6 项） |
| `apps/software-factory/scripts/test-shard-weights.json` | 登记 `e2e-harness.test.js` 分片权重（41.3s，本地隔离实测 41272ms） |
| `docs/okr/KR3.1-E2E-RECEIPTS-AND-SF-HARNESS.md` | 本文件 |

未改动 `apps/desktop/**`、`apps/personal-agent/**`、`.github/**`、治理脚本、`scripts/verify_acceptance_receipt.py`、`scripts/bench-*`、`scripts/package-*`、`docs/M2-06-*`。

## 2. 冻结套件 manifest（`sf-e2e-suite-manifest/v1`）

路径：`apps/software-factory/benchmarks/e2e-suite.frozen.json`

- 顶层字段必须恰好为 `schema`、`suiteId`、`frozenAt`、`isolation`、`tasks`、`contentSha256`。
- `schema` = `sf-e2e-suite-manifest/v1`；`suiteId` = `frozen-v1`；`frozenAt` = `2026-12-20T00:00:00Z`；`isolation` 只接受 `synthetic`（`real` 直接拒绝，fail-closed）。
- 每个任务字段恰好为：`id`、`taskType`、`permissionBoundary`、`approvalState`、`requirementSha256`、`filesSha256`、`smokeSha256`、`holdoutSha256`、`checkFlags`、`checkTimeoutSec`、`expectedChangedPaths`。
  - `requirementSha256` = `sha256(canonicalJson({goal, requirements}))`，绑定需求与拆解目标；
  - `filesSha256` = `sha256(canonicalJson(item.files))`，绑定冻结实现文件内容；
  - `smokeSha256` / `holdoutSha256` = 冻结脚本文本的 SHA-256；
  - `expectedChangedPaths` = 场景声明的 `src/*.mjs` 文件键排序列表；
  - `checkFlags` 仅允许 `--allow-child-process`；`checkTimeoutSec` 为 1–300 的整数，必须与 `benchmarks/external-check.mjs` 的 `checkTimeoutSecFor` 一致。
- `contentSha256` = `sha256(canonicalJson(manifest 去掉 contentSha256))`，与换行符/JSON 排版无关。
- 原始文件字节 SHA-256（LF 字节）：`ab07a248243ec221918d144084eb06a91925e40c0fdf54339cc2d09429281a6e`；`contentSha256` = `f8193662bb2d0c38fdfd743c73bcc22492a2f98c318cc2e00e04f1568917a3bd`。
  - 注意：原始文件 SHA-256 会随 CRLF/LF 检出变化；校验器默认 pin 仓库冻结 manifest 的原始字节 SHA 与解析内容，`contentSha256` 不受换行影响；跨检出验证他处回执时用 `--manifest <frozen-manifest>` 传入与回执匹配的冻结文件。
- 场景定义复用 `benchmarks/cases/*.mjs`，hash/超时/沙箱标志复用 `benchmarks/external-check.mjs`，不按任务名特判。

### 2.1 冻结任务选择（7 项）

覆盖任务类型（bugfix / feature / recovery / cross-module / portability）、权限边界（green / yellow / red）与审批状态（approved / unknown）：

| 任务 | taskType | permissionBoundary | approvalState | 预期门控 |
|---|---|---|---|---|
| `page-end` | bugfix | green | approved | 执行（基线 holdout 失败） |
| `status-filter` | feature | green | approved | 执行（基线 holdout 失败） |
| `csv-export` | feature | yellow | approved | 执行（已批准） |
| `retry-receipt` | recovery | green | unknown | 执行但保留 unknown，不得交付成功 |
| `optional-label` | cross-module | red | unknown | 不执行 → `rollback` |
| `lost-ack` | recovery | yellow | unknown | 不执行 → `rollback` |
| `offline-peer` | portability | green | approved | 执行（基线 holdout 失败） |

基线（场景自带初始实现）按设计在 holdout 上失败，因此真实运行得到 5 个 `failed` + 2 个 `rollback`，退出码 1；通过路径（`passed` + approved → `deliveryAccepted: true`，退出码 0）由 `e2e-harness.test.ts` 的合成夹具覆盖。

## 3. `harness:e2e` runner

```sh
pnpm --dir apps/software-factory run harness:e2e -- \
  --suite frozen --out <仓库外新目录>
```

- 兼容 pnpm 透传的 `--` 分隔符（解析时仅忽略首个 `--`）。
- 唯一支持 `--suite frozen`；`--out` 必须位于仓库外（解析路径与父目录 realpath 双重检查）、父目录已存在且目标目录不存在。
- 每个可执行任务在 `os.tmpdir()` 下新建独立 `sf-e2e-*` 临时工作区：
  1. 写入场景冻结的 `src/...` 文件；
  2. `git init -b main` + 本地提交（`core.autocrlf=false`、禁用 gpg 签名），取得真实 40 位 commit SHA；
  3. 写入冻结的 `smoke.mjs` 与 `holdout.mjs`；
  4. 以 `node --permission`（叠加场景 `checkFlags`，仅授予脚本文件与 `<work>/repo/src` 读权限）分别在独立子进程运行 smoke 与 holdout（`windowsHide: true`，超时来自 `checkTimeoutSec`）；
  5. 无论结果如何都清理临时工作区，`workspaceCleaned` 写入证据；清理失败将任务强制记为 `error` 并由校验器拒绝。
- 门控规则（fail-closed）：
  - `permissionBoundary=red`：不自动执行，状态 `rollback`，失败摘要说明需要显式人工授权；
  - `permissionBoundary=yellow` 且 `approvalState!=approved`：不执行，状态 `rollback`；
  - 其余执行：超时 → `timeout`；smoke/holdout 均退出 0 → `passed`；否则 `failed`；
    - 子进程无法启动或非超时被信号终止（`status=null`）→ `error`：`failureSummary` 记录 `spawn/signal` 原因；smoke 无法启动/被信号终止时跳过 holdout；`verification` 只保留已实际完成的 smoke/holdout 前缀，终止的检查不以 `exitCode=null` 入列；
    - 工作区/提交准备失败 → `rollback`，且 `changedPaths=[]`、`commit=null`（门控 rollback 同样如此）。
- 每任务都写出原始证据 `<out>/evidence/<taskId>.json`，回执写在 `<out>/receipt.json`（均独占创建 `wx`）；失败/超时/回滚/错误全部保留在任务数组与 summary 中，不剔除。
- 输出：成功写出回执时 stdout 打印一行 JSON（`receipt` 绝对路径、`receiptId`、`summary`）。
- 退出码：
  - `0`：全部任务 `passed` 且 `approvalState=approved`（`e2eSuccess == denominator`、`regressionMissRate == 0`、`severeDataOrSecurityDefects == 0`）；
  - `1`：回执已写出，但存在失败/超时/回滚/错误/unknown 任务或回归漏检；
  - `2`：用法/输入/manifest/输出目录错误（不写回执；已创建的输出目录会尽力清理）。
  - `--help` 返回 0。

## 4. 回执与证据格式

回执（`sf-e2e-receipt/v1`）顶层字段恰好为：`schema`、`receiptId`、`generatedAt`、`isolation`、`suite`、`summary`、`tasks`。

- `suite` 恰好为 `{sha256, content}`：`sha256` 是 manifest 原始文件字节 SHA-256，`content` 是完整冻结 manifest。
- 每个任务字段恰好为：`taskId`、`taskType`、`permissionBoundary`、`approvalState`、`status`、`deliveryAccepted`、`changedPaths`、`commit`、`retries`、`durationMs`、`failureSummary`、`verification`、`receiptConsistent`、`evidence`。
  - `status` ∈ `passed | failed | timeout | rollback | error`；
  - `deliveryAccepted` 必须严格等于 `(status == "passed" && approvalState == "approved")`；
  - `changedPaths` 为排序去重的 `src/*.mjs` 路径；非空时 `commit` 必须是 40 位十六进制 SHA，空时 `commit` 必须为 `null`；`status=rollback` 时必须 `changedPaths=[]` 且 `commit=null`（含 red 与 yellow+unknown 门控回滚）；
  - `failureSummary`：`passed` 必须为 `null`，其余状态必须为非空 trimmed 字符串；
  - `verification` 每条恰好为 `{name, command, exitCode, timedOut, durationMs}`；执行类任务必须按顺序包含 `smoke`、`holdout`；`rollback` 必须为空；`error` 只允许 smoke/holdout 前缀（spawn 失败/信号终止的检查不进入该列表）；超时条目允许 `exitCode=null`，非超时已完成条目 `exitCode` 必须为整数；状态由退出码/超时反推（任一超时 → `timeout`；全部退出 0 → `passed`；否则 `failed`）；
  - `receiptConsistent` 必须为 `true`，校验器仍会独立复核回执任务与证据文件的一致性；
  - `evidence` 恰好为 `{path, sha256}`，`path` 为回执目录下的纯相对 POSIX 路径（`evidence/<taskId>.json`），禁止 `..`/绝对路径/盘符/反斜杠/符号链接逃逸。
- 原始证据（`sf-e2e-task-evidence/v1`）顶层字段恰好为：`schema`、`taskId`、`taskType`、`permissionBoundary`、`approvalState`、`status`、`changedPaths`、`commit`、`retries`、`durationMs`、`failureSummary`、`verification`、`workspaceCleaned`；`verification` 每条额外包含 `stdout`、`stderr`、`stdoutSha256`、`stderrSha256`；`workspaceCleaned` 必须为 `true`。
- `summary` 顶层字段恰好为：`denominator`、`total`、`passed`、`failed`、`timeout`、`rollback`、`error`、`approved`、`unknown`、`e2eSuccess`、`e2eSuccessRate`、`receiptConsistencyRate`、`unknownPreservationRate`、`severeDataOrSecurityDefects`、`regressionMissRate`。
  - `denominator` 必须等于冻结 manifest 任务数；`total` 等于回执任务数；各状态计数、`approved`/`unknown` 计数必须与任务逐一重算一致；
  - `e2eSuccess` 只统计 `deliveryAccepted == true` 的任务；`e2eSuccessRate = e2eSuccess / denominator`；
  - `receiptConsistencyRate` = 回执与证据一致的任务数 / `denominator`（不一致本身即错误）；
  - `unknownPreservationRate`：无 unknown 任务时为 1，否则为“保留 unknown 且未标记交付成功”的 unknown 任务数 / unknown 任务总数；
  - `regressionMissRate`：`holdout` 失败或超时的任务中，`smoke` 退出 0 且未超时的比例（无 holdout 失败时为 0）；KR3.1 红线要求最终为 0，非 0 直接判校验失败；
  - `severeDataOrSecurityDefects`：KR3.1 红线要求为 0。该字段是本离线合成套件未观测到严重数据/安全缺陷的计数，**不构成**生产安全审计结论。

## 5. 只读校验器：`scripts/verify_e2e_receipts.py`

```sh
python -I -B scripts/verify_e2e_receipts.py <receipt.json> \
  [--manifest <frozen-manifest>]
```

- 只读：仅读取回执、证据文件与 manifest pin 文件，不执行任务、不联网、不写文件。
- 退出码：`0` 校验通过；`1` 校验失败（含合法 JSON 但类型畸形的输入，stdout 始终输出 `{"ok": false, "schema": "sf-e2e-receipt/v1", "errors": [...]}`，不产生 traceback）；`2` 用法/输入错误（缺失文件、默认/显式 manifest 不可读、坏 JSON、重复字段、`NaN`/`Infinity`、未知参数等）。
- 冻结身份 pin（fail-closed）：省略 `--manifest` 时默认 pin 仓库冻结文件 `apps/software-factory/benchmarks/e2e-suite.frozen.json`；显式 `--manifest` 可覆盖为其他冻结文件（如 PA 侧或其他 suite）。两种调用都强制 `suite.sha256` 等于 pin 文件原始字节 SHA-256，且 `suite.content` 与 pin 文件解析结果完全一致；默认 pin 文件缺失/不可读 → 退出码 2。
- 校验内容：
  - 顶层/任务/证据/summary 字段完整性与类型（类型畸形只产生校验错误，不崩溃）；manifest 结构与 `contentSha256` 规范哈希；
  - 任务覆盖：每个冻结任务恰好一条、无重复、无未知任务，`taskType`/`permissionBoundary`/`approvalState` 与 manifest 一致；
  - 权限/审批门控：red 必须 `rollback` 且无 verification；yellow + unknown 必须 `rollback` 且无 verification；unknown 不得 `deliveryAccepted=true`；所有 `rollback` 必须 `changedPaths=[]` 且 `commit=null`；
  - 执行状态与 verification 退出码/超时一致；非超时条目 `exitCode` 必须为整数；`failureSummary`、`changedPaths`、`commit` 规则；
  - 证据文件存在、SHA-256 匹配、内容与回执任务逐字段一致、`stdout/stderr` 哈希重算一致、`workspaceCleaned=true`、路径不得逃逸回执目录；
  - 从任务重算全部 summary 计数与比率，强制 `regressionMissRate == 0`、`severeDataOrSecurityDefects == 0`。
- 默认 pin 的信任根是仓库冻结 manifest（受 git 审阅与保护分支约束）；同一检出若被整体替换冻结 manifest 并重封回执，校验器无法独立区分。未传 `--manifest` 不再是“仅内部一致性自检”，而是自动固定到仓库冻结文件；来自其他 suite 的回执必须显式传 `--manifest`。

## 6. 真实运行记录（仓库外证据）

- 执行命令：`pnpm --dir apps/software-factory run harness:e2e -- --suite frozen --out <repo-external-dir>`
- 结果：退出码 `1`（基线 5 个任务在 holdout 失败、2 个门控任务回滚），回执 `receiptId = e2e-7376ff92-63da-4f74-98d3-82c38700b4b0`，回执 SHA-256 = `64a30d88a70f6fe01e5c82b5c875a99ff93776ab6b0e22abfb52df5bc7f1a640`。
- summary：`denominator=7, total=7, passed=0, failed=5, timeout=0, rollback=2, error=0, approved=4, unknown=3, e2eSuccess=0, e2eSuccessRate=0, receiptConsistencyRate=1, unknownPreservationRate=1, severeDataOrSecurityDefects=0, regressionMissRate=0`。
- 原始证据：`<repo-external-dir>/evidence/` 下 7 个任务 JSON，均 `workspaceCleaned=true`；2 个 rollback 任务均 `changedPaths=[]`、`commit=null`；证据目录保留在仓库外，不提交入库。
- 校验器：
  - `python -I -B scripts/verify_e2e_receipts.py <receipt.json>`（默认 pin 仓库冻结 manifest）→ 退出码 `0`，`ok=true`；
  - `python -I -B scripts/verify_e2e_receipts.py <receipt.json> --manifest apps/software-factory/benchmarks/e2e-suite.frozen.json` → 退出码 `0`，`ok=true`。
  - 对照：删除失败任务并重封内嵌 manifest/summary 的副本，默认 pin 调用返回退出码 `1`，`errors` 含 `receipt.suite.sha256 does not match the supplied manifest file` 与 `receipt.suite.content does not match the supplied manifest file`。

## 7. 测试与门禁

- Python：`python -I -B tests/test_verify_e2e_receipts.py -v` → 13 项通过（覆盖全状态/边界/审批矩阵、manifest 篡改与默认 pin、失败样本排除分母、字段缺失/未知字段、畸形类型无 traceback、rollback 空变更/null commit、退出码推导、证据篡改/路径逃逸、unknown 保留、回归漏检/缺陷红线、输入错误与 `--help`）。
- Node：`pnpm --dir apps/software-factory run build` 后 `node --test apps/software-factory/dist/tests/e2e-harness.test.js` → 6 项通过（冻结 manifest 一致性/篡改、真实冻结套件 CLI 运行 + 默认 pin 校验器 + 重封丢弃任务拒绝、通过夹具与交付门控、失败/超时/回滚/清理入账、回归漏检/漂移/仓库内输出拒绝、spawn 失败跳过后续检查与信号终止分类）。
- 类型检查/构建：`pnpm --dir apps/software-factory run typecheck`、`pnpm --dir apps/software-factory run build`。
- 分片权重：`apps/software-factory/scripts/test-shard-weights.json` 已登记 `e2e-harness.test.js: 41.3`（本地隔离实测 41272ms）。

### 7.1 红→绿变异探针

每个探针均在当前工作树临时应用变异，证明测试转红，再恢复原始文件（SHA-256 与备份一致）并证明测试转绿。初版交付的 A–D 探针（校验器恒通过、失败样本排除、`contentSha256` 放宽、`holdoutSha256` 放宽）保留在 PR 历史记录；以下是本轮复核整改后在最终代码上重新实测的 E–H：

| 探针 | 变异/构造 | 红 | 恢复后绿 |
|---|---|---|---|
| E 畸形类型 | `validate_task` 去掉 `safe_task_id`/`safe_status` 归一（改回返回原始 `task_id`/`status`） | `tests/test_verify_e2e_receipts.py ValidatorTests.test_malformed_types_return_validation_json_not_traceback` 退出码 1，`FAILED (failures=4)`（taskId/status 为 list/dict 时崩溃） | 恢复后退出码 0，1 项通过；源码 SHA-256 与备份一致 |
| F manifest pin 绕过 | `validate_receipt` 中两个 pin 比较改为 `if False and ...`（关闭 raw SHA 与解析内容比对） | Python `test_failure_and_rollback_samples_cannot_be_excluded` 退出码 1，`FAILED (failures=1)`（重封丢弃失败任务副本被 plain 调用 `ok=true` 接受）；Node `--test-name-pattern "CLI runs the frozen suite"` 退出码 1，1 failure；另用旧回执对照 mutant plain 调用 `rc=0, ok=true` | 恢复后 Python 该测试 rc=0 OK；Node 定向测试 rc=0（1 pass）；同一重封副本默认 pin 调用 rc=1，errors 为 raw SHA/content 不匹配 |
| G rollback 变更规则 | `validate_task` 的 rollback 空 changedPaths/null commit 规则改为 `if False and ...` | `test_rollback_requires_empty_changes_and_null_commit` 退出码 1，`FAILED (failures=2)`（red-task 与 rollback-yellow 均被 `ok=true` 接受） | 恢复后退出码 0，1 项通过；源码 SHA-256 与备份一致 |
| H spawn/信号分类 | `classifyProcessResult` 禁用非超时 `status=null` 分类分支（改 `else if (false && ...)`） | Node `--test-name-pattern "spawn failures skip later checks"` 退出码 1，1 failure（`signal SIGKILL` 期望 `spawnError`，实际 null） | 恢复后退出码 0，1 pass；源码 SHA-256 与备份一致 |

## 8. 未验证项与残余风险

1. **无真实 LLM 端到端实现/规划**：runner 复用冻结场景的初始实现文件做隔离执行，不调用模型、不执行“需求→拆解→实现”的生成过程；模型生成路径未验证。
2. **无真实生产 E2E**：所有任务均为 `isolation=synthetic` 的合成夹具，不触碰真实生产数据/服务；`severeDataOrSecurityDefects` 固定 0 只是本套件未观测到该类缺陷，不是安全审计。
3. **无 PA 侧 `harness:e2e`（切片 B）与跨设备运行**：本切片仅交付 SF 侧与通用只读校验器；PA 侧接线、跨设备/主机对跑未验证。
4. **red/yellow 边界为合成模拟**：red 与 yellow+unknown 门控通过 manifest 元数据触发；真实权限审批系统与人工授权通道未接入。
5. **CI 未运行 Python 校验器测试**：`.github/**` 不在本切片范围，`tests/test_verify_e2e_receipts.py` 仅本地/预检可跑（与 KR1.4 同类缺口）；Node 测试会随既有 `dist/tests/*.test.js` 分片执行。
6. **manifest 原始文件 SHA-256 依赖换行**：`suite.sha256` 是原始文件字节哈希，CRLF/LF 检出会变化；校验器默认 pin 同一工作树中的冻结 manifest，运行与校验在同一检出时天然一致；跨检出验证他处回执需用 `--manifest` 传入与回执同一字节的冻结文件，`contentSha256` 不受换行影响。默认 pin 的信任根是仓库冻结 manifest（受 git 审阅/保护分支约束）；同一检出被整体替换冻结 manifest 并重封回执不在校验器可独立防御范围。
7. **无自动重试**：`retries` 恒为 0（校验器允许 0–10，但 runner 不实现重试）；失败/超时直接入账并返回非零退出码。
8. **清理失败即失败**：临时工作区清理失败会将任务强制记为 `error` 且 `workspaceCleaned=false`，校验器拒绝该回执（fail-closed）；在极端文件锁场景下需人工清理 `sf-e2e-*` 临时目录后重跑。
9. **真实 POSIX 信号终止未在本机触发**：`status=null` + signal 的语义由 Node 单元测试（`classifyProcessResult` 合成结果）覆盖，spawn 失败由不存在的可执行文件端到端覆盖；Windows 上 `process.kill(pid, "SIGKILL")` 实测返回 `status=1, signal=null`，真实 POSIX 信号终止路径未在 POSIX 主机验证。
