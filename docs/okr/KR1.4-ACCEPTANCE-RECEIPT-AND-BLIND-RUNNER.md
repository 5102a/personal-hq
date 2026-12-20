# KR1.4 切片 A：独立验收回执校验器与 SF 离线盲测入口（`acceptance:blind`）

- **协议版本**：`sf-acceptance-receipt/v1`、`sf-holdout-manifest/v1`、`sf-acceptance-evidence/v1`（冻结日期：2026-12-20）
- **关联目标**：`GOAL-OKR-01` / KR1.4（端到端验收包、合成/真实隔离标记、冻结 Holdout 独立盲测、失败样本全量入账）
- **本切片范围**：只读回执校验器、SF 离线确定性盲测 runner 与冻结 manifest、正反例测试、文档。**不含** `apps/desktop` 的 `acceptance:product`（另立切片）。
- **当前状态**：离线确定性 runner 与校验器已实现并实测；**真实模型端到端盲测未运行**（见 §7）。本文不得被当作真实模型通过率或生产可靠性的证据。

---

## 1. 交付物

| 路径 | 作用 |
| --- | --- |
| `scripts/verify_acceptance_receipt.py` | 只读、无网络、无写入的回执校验器；校验 schema、manifest 哈希与用例清单、隔离标记、评分者独立上下文标记、全量样本计数、原始证据路径与 SHA-256 |
| `apps/software-factory/scripts/acceptance-blind.mjs` | 离线确定性盲测 runner：读取冻结 manifest，复用 `benchmarks/cases/*.mjs` 与 `benchmarks/external-check.mjs` 的沙箱声明，运行 smoke/holdout 检查并写出回执与原始证据 |
| `apps/software-factory/package.json` | 新增 `acceptance:blind` 脚本行 |
| `apps/software-factory/benchmarks/holdout-manifest.baseline-v0.9.json` | 15 个现有合成基准场景的冻结 Holdout manifest（`contentSha256 = 6123b7cff5ec2aaf42abb0316ba49a0405def72634f035229249dc9234470609`） |
| `apps/software-factory/tests/acceptance-blind.test.ts` | runner/manifest 正反例与跨语言校验器集成测试；已登记 `scripts/test-shard-weights.json` |
| `tests/test_verify_acceptance_receipt.py` | 校验器正反例测试（通过、篡改 manifest、删失败样本、计数不一致、缺字段、非法 JSON、空 manifest、证据篡改等） |
| `apps/software-factory/scripts/test-shard-weights.json` | 登记 `acceptance-blind.test.js` 权重 6.4s |

未修改 `apps/desktop/**`、`.github/**`、`scripts/check_pr.py`、`scripts/verify_offline.py`、`.harness/skills.json` 或 `apps/software-factory/src/**` 业务逻辑。

---

## 2. 冻结 Holdout manifest 格式（`sf-holdout-manifest/v1`）

```json
{
  "schema": "sf-holdout-manifest/v1",
  "manifestId": "baseline-v0.9-synthetic",
  "frozenAt": "2026-12-20T00:00:00Z",
  "isolation": "synthetic",
  "cases": [
    {
      "id": "page-end",
      "taskType": "bugfix",
      "complexity": "low",
      "smokeSha256": "<smoke 脚本 UTF-8 文本的 SHA-256>",
      "holdoutSha256": "<holdout 脚本 UTF-8 文本的 SHA-256>",
      "checkFlags": [],
      "checkTimeoutSec": 10
    }
  ],
  "contentSha256": "<canonical JSON（不含 contentSha256）的 SHA-256>"
}
```

字段与校验规则（runner 与校验器一致，任何未知/缺失字段均 fail-closed）：

- 顶层字段必须恰好为 `schema`、`manifestId`、`frozenAt`、`isolation`、`cases`、`contentSha256`。
- `manifestId`：`^[a-z0-9][a-z0-9._-]{0,63}$`；`frozenAt`：ISO-8601 UTC（`YYYY-MM-DDTHH:MM:SS[.ffffff]Z`）。
- `isolation`：`synthetic` 或 `real`。**本离线 runner 只接受 `synthetic`**；`real` 会被拒绝（退出码 2），防止把合成夹具结果标记为真实环境结果。
- `cases`：非空数组，`id` 唯一且匹配 `^[a-z][a-z0-9-]{1,31}$`，必须能在 `benchmarks/cases/*.mjs` 中找到同名场景；`smokeSha256`/`holdoutSha256` 必须与当前场景脚本的 SHA-256 一致，否则 runner 拒绝运行。
- `taskType`、`complexity`：小写 token（`^[a-z][a-z0-9-]{0,31}$`），用于按任务类型/复杂度分层统计。当前 15 个场景的分层：`bugfix`（`low`：`page-end`、`zero-cost`；`medium`：`retry-receipt`）、`feature`（`medium`：`status-filter`、`csv-export`、`cancel-queue`）、`cross-module`/`performance`/`portability`/`recovery`（`high`）、`research`（`medium`）。`complexity` 分层是 manifest 元数据，不改变执行逻辑，也不用于特判用例。
- `checkFlags`：只允许 `--allow-child-process`（与 `benchmarks/external-check.mjs` 的既有声明一致，仅 `stream-export` 使用），禁止重复；runner 还会核对其与场景声明一致。
- `checkTimeoutSec`：1–300 的整数，必须与场景声明（`external-check.mjs` 的 `checkTimeoutSecFor`）一致。
- `contentSha256`：对去掉 `contentSha256` 后的对象做递归键排序、无空白的 canonical JSON（UTF-8）取 SHA-256。Python 与 Node 使用同一算法（`json.dumps(..., ensure_ascii=False, sort_keys=True, separators=(",", ":"))` 与递归排序对象的 `JSON.stringify`）。该哈希与文件换行符无关。
- 原始文件字节的 SHA-256 由 runner 记录到回执 `manifest.sha256`，可用 `--manifest-sha256 <hex>` 在运行前固定（不匹配则退出码 2）；注意原始文件摘要会随 CRLF/LF 检出变化，`contentSha256` 不受影响。

冻结 manifest 与 `benchmarks/cases/*.mjs` 的一致性由 `tests/acceptance-blind.test.ts` 断言；场景脚本变化时必须显式更新 manifest 并重新冻结。

---

## 3. 盲测 runner：`acceptance:blind`

```sh
pnpm --dir apps/software-factory run acceptance:blind -- \
  --manifest <manifest.json> --out <仓库外新回执.json> \
  [--manifest-sha256 <hex>] [--candidate <候选目录>]
```

- **只读/隔离口径**：每个样本在 `os.tmpdir()` 下新建独立临时工作目录，写入该场景的 `src/...` 文件与冻结的 smoke/holdout 脚本，然后用 `node --permission`（叠加场景声明的 `checkFlags`）分别在独立子进程执行 smoke 与 holdout；子进程只被授予脚本文件与 `<work>/repo/src` 的读权限，超时由 `checkTimeoutSec` 控制。临时目录在样本结束后删除。
- **复用既有机制**：场景定义来自 `benchmarks/cases/*.mjs`，沙箱标志/超时来自 `benchmarks/external-check.mjs`（`checkFlagsFor` / `checkTimeoutSecFor`），执行形态与 `benchmarks/trial.mjs check` 的 smoke/holdout 检查一致；不按用例名或夹具特判，也不修改场景脚本。
- **候选来源**：
  - 省略 `--candidate`：使用场景自带的初始实现（基线）。现有 15 个场景的初始实现按设计在 holdout 上失败，因此基线 manifest 运行会得到 15 个 `failed` 样本并返回退出码 1——这是真实结果，不是验收通过。
  - `--candidate <dir>`：目录下必须为 manifest 中每个用例提供 `<dir>/<caseId>/<场景声明的全部文件>`（例如 `<dir>/page-end/src/main.mjs`），不得缺失、不得多出未声明文件、不得包含符号链接；否则退出码 2。候选文件写入隔离临时目录后再执行冻结检查。
- **全量入账**：每个 `(caseId, trial)` 都产出一条样本与一个原始证据 JSON；`status` 取值 `passed` / `failed` / `timeout` / `rollback` / `error`：
  - `passed`：smoke 与 holdout 都以退出码 0 结束且未超时；
  - `failed`：任一检查非零退出且未超时；
  - `timeout`：任一检查超时；
  - `rollback`：临时工作区/候选文件准备失败，样本被放弃并清理；
  - `error`：子进程无法启动。
  失败、超时、回滚、错误样本全部保留在样本数组与 summary 计数中，不剔除。
- **输出约束**：`--out` 必须位于仓库外、父目录已存在且目标文件/证据目录（`<out>.evidence`）均不存在；写入使用独占创建（`wx`）。失败/不匹配输入不会写出回执。
- **退出码**：`0` 全部样本 `passed` 且回执已写出；`1` 回执已写出但存在非 `passed` 样本；`2` 用法/输入/manifest/候选目录错误（不写回执）。`--help` 返回 0。
- **隔离标记与评分者标记**：runner 固定写入 `isolation: "synthetic"`、每个样本 `source: "synthetic"`、`grader: {"independent": true, "context": "isolated-process"}`、样本 `graderIndependent: true`。这里的“独立上下文”指每个 holdout 检查在独立受限子进程中执行、不与被测代码共享进程内状态；**不等于**独立模型或人工复核。

---

## 4. 回执与原始证据格式

回执（`sf-acceptance-receipt/v1`）：

```json
{
  "schema": "sf-acceptance-receipt/v1",
  "receiptId": "blind-<uuid>",
  "generatedAt": "2026-12-20T00:00:01.000Z",
  "trials": 1,
  "isolation": "synthetic",
  "grader": { "independent": true, "context": "isolated-process" },
  "manifest": {
    "sha256": "<manifest 原始文件字节 SHA-256>",
    "content": { "...": "完整 manifest 对象（含 contentSha256）" }
  },
  "summary": { "total": 15, "passed": 0, "failed": 15, "timeout": 0, "rollback": 0, "error": 0, "denominator": 15 },
  "samples": [
    {
      "caseId": "page-end",
      "trial": 1,
      "status": "failed",
      "source": "synthetic",
      "graderIndependent": true,
      "durationMs": 123.4,
      "evidence": { "path": "receipt.json.evidence/page-end--trial-1.json", "sha256": "<证据文件 SHA-256>" }
    }
  ]
}
```

原始证据（`sf-acceptance-evidence/v1`，位于 `<out>.evidence/<caseId>--trial-<n>.json`）：

```json
{
  "schema": "sf-acceptance-evidence/v1",
  "caseId": "page-end",
  "trial": 1,
  "status": "failed",
  "source": "synthetic",
  "candidate": "baseline",
  "smoke": { "exitCode": 0, "timedOut": false, "durationMs": 45.1,
             "stdoutSha256": "...", "stderrSha256": "...", "stdout": "...", "stderr": "..." },
  "holdout": { "exitCode": 1, "timedOut": false, "durationMs": 50.2,
               "stdoutSha256": "...", "stderrSha256": "...", "stdout": "...", "stderr": "..." },
  "errorCode": null
}
```

- `rollback`/`error` 样本的 `smoke` 与 `holdout` 为 `null`，`errorCode` 为小写 token（如 `workspace-prepare-failed`、`spawn-failed`）；其余状态必须有完整的进程结果且 `errorCode` 为 `null`。
- 证据文件保留子进程完整 stdout/stderr（合成夹具输出很小；runner 设 16 MiB 上限），并记录其 SHA-256；校验器会重算输出哈希、证据文件哈希与样本状态推导。

---

## 5. 回执校验器：`scripts/verify_acceptance_receipt.py`

```sh
python -I -B scripts/verify_acceptance_receipt.py <report.json> [--manifest <manifest.json>]
```

- **只读、无网络、无写入**：只读取回执、相对回执目录的证据文件，以及可选的 manifest 文件；不修改任何文件。输出 JSON `{"ok": bool, "schema": "sf-acceptance-receipt/v1", "errors": [...]}` 到 stdout。
- **退出码**：
  - `0`：回执通过校验（代表回执完整自洽，不代表所有样本通过——通过率见 `summary`）；
  - `1`：校验失败（schema/未知或缺失字段/manifest 哈希或用例清单不一致/隔离或评分者标记不符/计数或分母不一致/样本缺失重复或未知/证据缺失、路径越界、哈希不符、证据状态与进程结果不符等）；
  - `2`：用法或输入错误（参数错误、文件缺失或不可读、非 UTF-8、非法 JSON、重复 JSON 键、`--manifest` 文件缺失等）。
- **校验要点**：
  - 严格精确字段集合（顶层、manifest、每个用例、grader、summary、样本、证据、进程结果），未知字段与缺失字段均失败；
  - manifest：结构与 `contentSha256` 自洽；若提供 `--manifest`，同时核对原始文件 SHA-256 与嵌入的 `manifest.content` 完全相等；
  - 用例清单一致性：样本必须恰好覆盖 manifest 每个用例 × `trial` 1..`trials`，不允许未知/重复/缺失；
  - 计数一致性：`summary.total == len(samples) == summary.denominator == len(cases) * trials`，且 `passed/failed/timeout/rollback/error` 与样本逐项一致；删掉失败样本或改小分母都会失败；
  - 隔离一致性：`receipt.isolation == manifest.content.isolation`，每个样本 `source` 与之相等，证据 `source` 与之相等；
  - 评分者标记：`grader.independent === true`，每个样本 `graderIndependent === true`；
  - 证据：路径必须是不含 `..`/绝对路径/盘符/反斜杠的相对 POSIX 路径且不得逃逸回执目录；文件必须存在，原始字节 SHA-256 与声明一致；证据内 `caseId/trial/status/source` 与样本一致；`passed`/`failed`/`timeout` 必须能由进程结果推导出来（`passed` 要求 smoke 与 holdout 均退出码 0 且未超时），stdout/stderr 文本哈希必须与字段一致。

---

## 6. 实测记录

以下为本轮在本机（Windows，Node `v24.19.0`，Python `3.12.10`）真实执行结果；证据与回执写在系统临时目录，不入库。

| 命令 | 结果 | 退出码 |
| --- | --- | ---: |
| `pnpm --dir apps/software-factory run typecheck` | 通过 | 0 |
| `pnpm --dir apps/software-factory run build` | 通过 | 0 |
| `node --test dist/tests/acceptance-blind.test.js` | 5 项通过 | 0 |
| `node --test --test-concurrency=1 dist/tests/benchmark-*.test.js dist/tests/ci-test-shard.test.js dist/tests/acceptance-blind.test.js` | 29 项通过（36 秒） | 0 |
| `python -I -B tests/test_verify_acceptance_receipt.py -v` | 8 项通过 | 0 |
| `node scripts/acceptance-blind.mjs --manifest benchmarks/holdout-manifest.baseline-v0.9.json --out <临时目录>/receipt.json` | 15 个基线样本全部 `failed`（初始实现按设计未通过 holdout）；回执已写出 | 1 |
| `python -I -B scripts/verify_acceptance_receipt.py <临时目录>/receipt.json` | `ok: true`、`errors: []`（含 `--manifest` 复核） | 0 |
| 同上 + 参考修复 `--candidate <临时目录>/candidate`（`page-end`） | 1 个样本 `passed`；校验器 `ok: true` | 0 |

补充：`acceptance:blind` 基线全量 15 个场景运行约 18 秒；单场景测试约 1–3 秒。变异探针与最终门禁结果见 PR 回执。

---

## 7. 未验证项与残余风险

1. **未验证真实模型端到端盲测**：本切片只交付离线确定性 runner 与回执/校验工具；未调用任何模型，也未在真实模型输出上统计通过率。`isolation: "real"` 在 runner 中被 fail-closed 拒绝，真实盲测需后续切片实现真实候选来源与独立模型复核。
2. **“独立上下文”范围**：`grader.independent/context` 与样本 `graderIndependent` 只证明每个检查在独立受限子进程执行；不证明评分由不同模型或人工完成。真实盲测必须另行记录评分者模型与独立上下文证据。
3. **沙箱强度**：`node --permission` 是进程内权限模型，不是操作系统级隔离；`stream-export` 按既有声明使用 `--allow-child-process`，削弱该检查进程的沙箱。runner 仅应用于受控合成基准夹具，不得执行不可信候选代码。
4. **回执原始文件哈希**：不传 `--manifest` 时，校验器只能重算嵌入快照的 `contentSha256`，无法证明 `manifest.sha256` 与磁盘原始文件一致；需要原始文件绑定时请传 `--manifest` 或在 runner 侧使用 `--manifest-sha256`。
5. **CI 接线缺口**：`tests/test_verify_acceptance_receipt.py` 目前只在本机/预检运行；`.github/workflows/ci.yml` 的 repo-governance 作业尚未列出它，接入需另立独立治理 PR（本切片不修改 `.github/**`）。Node 测试已通过 `test-shard-weights.json` 进入 Software Factory 分片运行。
6. **回滚语义**：离线 runner 的 `rollback` 仅覆盖临时工作区/候选文件准备失败后的放弃与清理；不包含模型运行期编辑回滚流程。
7. **未包含 desktop `acceptance:product`**：`apps/desktop` 验收包另立切片，本切片不修改 `apps/desktop/**`。
8. **换行符**：manifest 原始文件 SHA-256 随 CRLF/LF 检出变化；`contentSha256` 是跨平台的冻结锚点。
