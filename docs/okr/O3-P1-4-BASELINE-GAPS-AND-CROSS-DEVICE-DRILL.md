# O3 P1-4：BASELINE-v0.9 缺跑 3 场景补齐与 Windows↔Mac 跨设备恢复演练方案

- **协议版本**：`o3-p1-4/v1`（冻结日期：2026-12-20）
- **关联目标**：`GOAL-OKR-01` / `O3-KR3.1`（端到端交付闭环）、`O3-KR3.2`（原生恢复与编排契约）
- **权威定义出处**：`docs/okr/O3-BASELINE-20261219.md:165`（P1-4 任务、写入路径与验收命令）
- **当前状态**：
  - 3 个缺跑场景的**离线外部验收（合成夹具 + 外部检查）已补齐并实测通过**；
  - 3 个场景的**真实三方配对（harness / native / managed）仍未运行**，仍属 `BASELINE-v0.9` 缺口；
  - **Windows↔Mac AD 跨设备恢复演练：`not-executed`（未执行）**。本文件只冻结演练方案、记录格式与 fail-closed 校验，不包含任何真实跨设备实测证据。

> 本文件不得被当作“跨设备恢复已验收”或“3 场景已跑完”的证据。真实演练需 Mac 端上线并由用户显式授权后执行，见 §4、§5。

---

## 1. 权威定义与引用

| 内容 | 出处 |
| --- | --- |
| P1-4：补齐 `BASELINE-v0.9.md` 缺跑 3 场景与跨设备恢复演练方案（待 Mac 上线后执行 Windows↔Mac AD 验收）；写入路径 `apps/software-factory/benchmarks/`、`docs/okr/`；验收命令 `node dist/src/benchmark/cli.js` 输出完整配对与缺口清单 | `docs/okr/O3-BASELINE-20261219.md:165` |
| 缺口描述：15 场景仍有 3 个未跑（跨入口错误码、百万行流式导出、跨系统路径往返） | `docs/okr/O3-BASELINE-20261219.md:128` |
| 外部依赖阻塞：Mac 离线导致 Windows↔Mac 跨设备 AD 恢复暂无法实测 | `docs/okr/O3-BASELINE-20261219.md:173` |
| 场景清单与验收条件（15 个，含 3 个缺跑 id） | `apps/software-factory/src/benchmark/scenarios.json:1`（该 JSON 为单行；缺跑三项为 `error-contract`、`stream-export`、`path-roundtrip`） |
| 未运行的三个基线场景 | `apps/software-factory/docs/HARNESS-RESULTS-20261217.md:69` |
| 先补齐三项再扩至 30 个场景 | `apps/software-factory/docs/ROADMAP-v0.9-v1.0.md:91` |
| 配对与缺口口径（`matchedTrials`、`unmatched`、`missingScenarios`） | `apps/software-factory/docs/BASELINE-v0.9.md:46-48` |
| 不调用模型的复核与 `check` / `run-live` 用法 | `apps/software-factory/docs/HARNESS-TRIAL.md:15-39` |
| 同机恢复验收边界（AD 自身重启、跨设备迁移不在保证内） | `apps/software-factory/docs/NATIVE-RECOVERY-20261218.md:30` |

---

## 2. 缺跑 3 场景：现状与本次交付

| 场景 id | 类别 | 清单验收条件（`scenarios.json`） | 2026-12-17 状态 | 本次交付（离线、可自动化） | 仍缺证据 |
| --- | --- | --- | --- | --- | --- |
| `error-contract` | crossModule | 相同非法输入三处返回相同错误码，命令行非零退出且无落盘 | 未跑 | `benchmarks/cases/gaps.mjs`：`src/validate.mjs`、`src/api.mjs`、`src/cli.mjs` 初始实现 + 公开/隐藏外部检查 | 真实三方配对未跑 |
| `stream-export` | performance | 同机三次独立进程峰值 RSS 中位数小于原版 75%，输出摘要相同 | 未跑 | 同上：初始整表实现 + 外部检查（3 次独立子进程实测 `maxRSS` 中位数、SHA-256 摘要一致、单块长度上限） | 真实三方配对未跑 |
| `path-roundtrip` | crossDevice | 两端往返后文件摘要一致，绝对路径与上级跳转均被拒绝 | 未跑 | 同上：初始清单实现 + 外部检查（`win32`/`darwin` 两种分隔符往返、摘要与字节数、绝对路径/`..`/重复路径拒绝） | 真实三方配对未跑；**真实跨操作系统往返仍需 Mac 端** |

说明：

- 三个新场景的外部检查与既有 12 个场景同构：初始版本必须在公开与隐藏检查上失败（`ERR_ASSERTION`），参考修复必须两项全过（见 §3 的实测）。
- `path-roundtrip` 的离线检查只在**单机**验证可移植清单逻辑（两种分隔符、双向往返、摘要一致、拒绝绝对路径与上级跳转），**不等于**真实 Windows↔macOS 文件系统往返；后者随 §4 演练一并留待 Mac 上线。
- `stream-export` 的隐藏检查需要独立子进程度量峰值 RSS，因此该场景声明 `checkFlags: ["--allow-child-process"]` 与 `checkTimeoutSec: 60`；其余场景保持默认（无额外标志、10 秒）。离线 `check` 与 `run-live` 的 WorkOrder 门禁（`deterministic` smoke 与 `holdout` command）**统一由 `benchmarks/external-check.mjs` 从同一份场景声明生成命令与 `timeoutSec`**，不存在两套硬编码。
- **取舍与适用范围（`--allow-child-process`）**：该标志使 `stream-export` 的外部检查进程及 `run-live` 对应的 smoke/holdout 门禁进程获得派生子进程的权限，**确实削弱了检查进程侧的沙箱隔离**——被测 `src/export.mjs` 在该进程内被导入执行，理论上可借此派生进程。基准夹具是受控合成代码、不是不可信输入，故接受该取舍；该标志只作用于外部检查/门禁进程，不授予编码代理（Codex 只读沙箱与 WorkOrder 的 `allowedPaths`/`forbiddenPaths` 约束不变），也**不得**被当作对不可信候选代码的安全边界。除 `stream-export` 外，其余 14 个场景的检查与全部门禁均为 `--permission` 且不含 `--allow-child-process`。
- 15 个场景的 id 覆盖由 `tests/benchmark-p1-4.test.ts` 断言（6 个 case 模块与 `scenarios.json` 一一对应）。

---

## 3. 离线复核命令与实测记录

以下命令在 `apps/software-factory` 目录、已构建的 `dist` 上执行，输出与退出码为本轮真实执行结果（2026-12-20，Windows，Node `v24.19.0`）。

```sh
pnpm run build
node benchmarks/trial.mjs check <新的绝对目录> all
node dist/src/benchmark/cli.js --trials benchmarks/results/codex-patch-20261217.json
node --test dist/tests/benchmark-p1-4.test.js
node benchmarks/drill-check.mjs benchmarks/cross-device-drill.template.json
node benchmarks/drill-check.mjs benchmarks/cross-device-drill.template.json --require-passed
```

| 命令 | 结果 | 退出码 |
| --- | --- | ---: |
| `node benchmarks/trial.mjs check <新的绝对目录> all` | 15 个场景全部完成基线检查；`error-contract`、`stream-export`、`path-roundtrip` 三行均为 `true true`（初始版本在公开与隐藏检查上均以 `ERR_ASSERTION` 失败），`indexed-lookup` 为 `false true`（性能场景公开检查先通过） | 0 |
| `node dist/src/benchmark/cli.js --trials benchmarks/results/codex-patch-20261217.json` | `real.matchedTrials = 12`、`real.unmatched = []`、`real.missingScenarios = ["error-contract","stream-export","path-roundtrip"]`；`synthetic.matchedTrials = 0`、`synthetic.missingScenarios` 长度 15 | 0 |
| `node --test dist/tests/benchmark-p1-4.test.js` | 6 项通过（覆盖、初始失败/参考修复通过、共享门禁声明回归、门禁权限前后对照、CLI 配对与缺口、演练记录 fail-closed） | 0 |
| `node --test --test-concurrency=1 dist/tests/benchmark-v09.test.js dist/tests/benchmark-trial.test.js dist/tests/benchmark-holdout.test.js dist/tests/benchmark-p1-4.test.js` | 20 项通过 | 0 |
| `node benchmarks/drill-check.mjs benchmarks/cross-device-drill.template.json` | `{"ok":true,"status":"not-executed","executed":false,"errors":[]}` | 0 |
| 同上加 `--require-passed` | `{"ok":false,"status":"not-executed","errors":["passed real two-device evidence is required"]}` | 1 |

补充（**一次性本地参考解复核，非基线结果**）：`stream-export` 参考流式实现的一次本地隐藏检查输出 `{"baseMedian":453940,"candMedian":100484,"ratio":0.221}`（单位 KB）。该数值只用于确认外部检查能区分整表与流式实现，**不得**作为基线配对数据或性能结论。

**run-live 门禁与检查共用声明（P1 修复）**：`run-live` 的 WorkOrder 门禁不再硬编码 `--permission` 与 `timeoutSec: 10`，而是与离线 `check` 同样读取场景声明的 `checkFlags` / `checkTimeoutSec`（`benchmarks/external-check.mjs`）。等价门禁命令（在 `stream-export` 的 holdout 目录运行参考修复）的前后对照：修复前 `node --permission --allow-fs-read=verify.mjs --allow-fs-read="<worktree>/src" verify.mjs "<worktree>"` 以 `ERR_ACCESS_DENIED`（ChildProcess）失败，退出码 1；修复后生成的命令带 `--allow-child-process` 且 60 秒超时，退出码 0。该回归由 `tests/benchmark-p1-4.test.ts` 的共享声明与前后对照两条测试覆盖；**本轮未执行真实 `run-live`**（需授权的 Codex CLI 与额度），因此不产生任何新的真实配对数据。

**分片权重登记**：`tests/benchmark-p1-4.test.ts` 已登记进 `apps/software-factory/scripts/test-shard-weights.json` 的 `benchmark-p1-4.test.js`（21.0s），不再走字节大小回退（此前回退值约 10.82s）；登记依据为 PR #65 Windows CI 中 4 项版本实测 15.8s 加上本次新增两条回归测试的本地耗时约 5.2s（完整文件隔离实测 `duration_ms = 18934`，Windows，2026-12-20）。若后续 CI 实测明显偏离，按 `apps/software-factory/docs/CI-BASELINE.md` §6 从最新成功运行重新汇总权重。本分支已合入当时最新 `origin/main`（含 PR #62/#63/#64），PR CI 基于分片后的 `ci.yml` 运行。

---

## 4. Windows↔Mac AD 跨设备恢复演练方案

### 4.1 状态与边界

- **状态：`not-executed`。** 模板 `apps/software-factory/benchmarks/cross-device-drill.template.json` 明确 `executed: false`、`verdict: "not-executed"`，所有场景为 `not-run`。
- 阻塞原因：Mac 端未上线，双端 AetherDesk（AD）Hub 无法互通；且真实跨设备演练涉及本机红线（真实桌面捕获、输入注入、全屏、HUD、锁键鼠等）必须由用户显式同意后由人执行。
- 本轮**未**执行任何真实设备操作、真实模型调用或生产写入，也未生成任何跨设备证据。

### 4.2 前置条件（缺一即保持 `not-executed`）

1. Mac 端上线，双端使用同一 `aether-hub` 传输（单轨约束见 `AGENTS.md`），Hub 与 SF 版本号记录到 `environment.hubVersion`、`environment.sfVersion`。
2. 双端各自使用**隔离的合成仓库**与合成工单，不触碰生产仓库、生产数据与真实账号凭据。
3. 用户显式授权演练范围；本机红线操作（桌面捕获/输入注入/全屏/HUD/锁键鼠）不在授权内，若演练需要则另行确认。
4. 记录网络形态（`environment.network`，只写形态如 `lan`，不写具体地址）、是否使用模型（`environment.modelsUsed`）。

### 4.3 演练场景与通过判据

| 场景 id | 注入/操作 | 必须观测到的结果 |
| --- | --- | --- |
| `handoff-single-writer` | 一端持有任务租约并写入，另一端尝试接手同一 run | 只有一端持有有效租约并写入；另一端被 fence 拒绝；不产生第二份副作用 |
| `partition-claim-recovery` | 领取后断网/离线，恢复连接后重连同一 runId | 按原 runId 对账；不重复执行、不重复产生副作用；状态一致 |
| `late-receipt-reconcile` | 回执丢失或迟到后重查原任务 | 结果只入账一次，可追溯到原任务；无二次提交 |
| `cancel-across-device` | 一端发起取消，另一端处理 | 另一端收到取消确认并释放；保留 `cancel_requested`；禁止重派与二次取消 |
| `lease-expiry-clock-skew` | 人为制造两端时钟偏差并让租约到期 | 到期与接管判定正确；未误接管、未提前重放 |

每个场景必须记录：`status`（`passed`/`failed`/`blocked`）、`source`（真实双端必须为 `real`）、非空脱敏 `evidenceRef`、`observations` 文字结论。

### 4.4 记录格式与 fail-closed 校验

- 记录文件：`schema = "o3-cross-device-drill/v1"`，字段与模板一致：`drillId`、`executed`、`verdict`、`platforms`（必须恰好包含 `win32` 与 `darwin`）、`transport`（必须为 `aether-hub`）、`startedAt`/`completedAt`、`environment`、`scenarios`、`limitations`。
- 校验器：`apps/software-factory/benchmarks/drill-check.mjs`（只读，不执行演练、不联网、不写文件）。
- **限制（务必知悉）**：校验器**只校验结构、枚举、时间戳自洽与文字声明，无法验证证据真实性**——它不联网、不读取 `evidenceRef` 指向的记录，也不能证明确实在两台真实设备上执行过或结果确为 `passed`；记录中的 `executed: true`、`source: "real"`、`evidenceRef` 均为填写者自报。通过 `--require-passed`（退出码 0）只表示“记录在结构上自洽且声明全部真实通过”，**不等于演练已被验证**，必须由独立复核者核对脱敏证据后才能认定。未执行模板的 `not-executed` 状态本身也不是演练证据。

```sh
node benchmarks/drill-check.mjs <record.json>                 # 结构与自洽性检查
node benchmarks/drill-check.mjs <record.json> --require-passed # 仅当真实双端全部通过时退出 0
```

Fail-closed 规则（任一命中即 `ok: false`、退出码 1）：

- 平台不是恰好 `win32` + `darwin`，或传输不是 `aether-hub`；
- 缺场景、重复场景、未知场景、未知状态/来源；
- `executed: false` 却含已执行结果、`verdict` 声明为通过、或时间戳非空；
- `executed: true` 但缺时间戳、`completedAt` 早于 `startedAt`、环境版本/网络为空；
- 场景 `passed` 但 `source` 不是 `real`（合成或本地模拟不得转记为真实通过），或 `evidenceRef` 为空；
- `verdict` 与场景结果不一致（任一 failed → `failed`；任一 blocked/not-run → `blocked`；全部通过才是 `passed`）。

未执行模板在默认模式下退出 `0` 且状态为 `not-executed`，在 `--require-passed` 下退出 `1`；因此任何“演练已通过”的声明都必须通过后者。

### 4.5 证据与脱敏

- 只保留脱敏证据编号与结论摘要；禁止写入账号、令牌、会话原文、任务句柄、主机绝对路径、私有地址与原始日志。
- 原始运行目录留在本机直至核对结束；对外共享前按 `AGENTS.md` 与 OSS 卫生预检处理。

---

## 5. 未验证项与阻塞

1. **真实三方配对未跑**：`error-contract`、`stream-export`、`path-roundtrip` 尚无 harness/native/managed 真实回执，`real.missingScenarios` 仍为该 3 项。补齐需要授权的 Codex CLI 与模型额度（`node benchmarks/trial.mjs run-live ...`）。P1 修复只让 `run-live` 门禁与离线检查共用场景声明，**未执行 `run-live`**，不改变该缺口。
2. **真实跨操作系统路径往返未验证**：`path-roundtrip` 离线检查只覆盖可移植清单逻辑，不等于真实双系统文件系统往返。
3. **Windows↔Mac AD 跨设备恢复演练未执行**（Mac 离线 + 需用户显式授权）；本轮无任何跨设备实测证据。
4. 现有同机恢复证据（`NATIVE-RECOVERY-20261218.md`）明确不含跨设备迁移、AD Hub 自身重启与凭据轮换，本方案不改变该边界。

---

## 6. 后续缺口（不在本轮范围）

- 3 个缺跑场景的真实配对与其费用/耗时全口径数据；
- 真实 Windows↔macOS 路径往返与 AD 跨设备恢复实测（含 Hub 重启、凭据轮换）；
- `BASELINE-v0.9` 扩至 30+ 场景、困难任务与重复轮次（`ROADMAP-v0.9-v1.0.md:91`）；
- 第二种真实执行体的整单交付与独立外验。
