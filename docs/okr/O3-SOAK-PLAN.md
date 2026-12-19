# O3 72h Soak 观测协议与审计方案

- **协议版本**：`o3-soak-plan/v1`（冻结日期：2026-12-20）
- **关联目标**：`GOAL-OKR-01` / `O3-KR3.2`（原生恢复契约与 72h 可靠性）、`KR2.3`（PA 后台监督与长稳连续性关联口径）
- **观测脚本**：[`apps/software-factory/scripts/pa-soak.mjs`](../../apps/software-factory/scripts/pa-soak.mjs)
- **回归测试**：[`apps/software-factory/tests/pa-soak.test.ts`](../../apps/software-factory/tests/pa-soak.test.ts)
- **关联说明**：[`apps/software-factory/docs/PA-RELIABILITY.md`](../../apps/software-factory/docs/PA-RELIABILITY.md)、[`apps/personal-agent/docs/SUPERVISION.md`](../../apps/personal-agent/docs/SUPERVISION.md)

> **当前真实 72h 观测状态：`unknown`（未执行 / 仓库无实测产物）**。
> 本文件仅冻结观测协议、只读汇总审计规则与 CI `smoke` 门禁口径；**未执行**真实 72 小时连续运行，下文所有 JSON 样例均为**结构示例（非实测值）**。不得将 CI `smoke`、单测夹具或中断运行的片段宣称为 72h 达标。

---

## 1. 范围与 KR2.3 / KR3.2 关联口径

| 目标项 | 本协议覆盖范围 | 明确不覆盖范围（须独立验收） | 达标判定边界 |
| --- | --- | --- | --- |
| **O3 KR3.2**（原生恢复契约与 72h 可靠性） | `pa-soak.mjs --mode soak` 在本机合成环回（`127.0.0.1` 临时端口 + 隔离临时目录 + 零模型调用）下持续 72h 验证：固定锚点任务跨服务重建读回、丢响应补读、Worker 并发独占领取、`cancel_requested` 幂等防重派、事件流去重游标、撤权 `401` 拦截 | 机器硬重启、跨设备 Windows↔Mac 接手、AD Hub 自身重启、真实外部模型/网关长稳、生产写入 | 须由完整 72h `soak` 产出且经 `--mode summary` 只读审计返回 `status: "passed"`、`qualified72h: true`、`violations: []` |
| **KR2.3 关联口径**（PA 后台监督长稳） | 作为 SF 受限 HTTP / PA 客户端 / 持久账本边界的连续性对照证据，与 `PA-RELIABILITY.md` 故障矩阵对齐 | **不替代** `apps/personal-agent/docs/SUPERVISION.md` 的 Windows 任务计划程序 72h 定时监督观察（独立终态账本、每 5 分钟一次、禁用模型）与真实唤醒路径验收 | KR2.3 与 KR3.2 两条观测链路的产物分别归档、独立审计，禁止互相折抵或混算时长 |

---

## 2. 冻结参数与采样间隔

以下常量与 `apps/software-factory/scripts/pa-soak.mjs` 导出值严格一致；若需变更，须作为独立门禁 PR 审阅，不得在长跑中途修改脚本或 `dist/`：

| 参数 | `smoke` 模式 | `soak` 模式 | 说明 |
| --- | ---: | ---: | --- |
| `targetMs` | `1000`（1 秒） | `259200000`（72 小时） | 连续有效观测目标跨度（不含预热第 1 轮） |
| `intervalMs` | `1000`（1 秒） | `60000`（60 秒） | 轮次完成后到下一轮启动前的等待间隔 |
| `roundTimeoutMs` | `30000`（30 秒） | `30000`（30 秒） | 单轮 Worker 观察超时上限；超限立即判失败 |
| `maxGapMs` | `90000`（90 秒） | `90000`（90 秒） | 相邻两轮完成时间的最大允许间隔（含时钟双校验） |
| `scope` | `synthetic-loopback` | `synthetic-loopback` | 仅限环回合成边界，零外部网络与零模型预算 |
| `qualified72h` 上限 | **恒为 `false`** | 满足全部硬条件时才可为 `true` | `smoke` 永不可签发 `qualified72h: true` |

按 `soak` 模式默认间隔（60 秒）与单轮开销估算，完整 72h 连续运行约产生 `4,300+` 轮样本（第 1 轮为锚点预热，第 2 轮起计入有效覆盖）。

---

## 3. 启动、监控、只读汇总与停止命令

### 3.1 前置构建（统一前提）

运行任何 `smoke` 或 `soak` 前，须先在干净的已固定提交上构建 `apps/software-factory/dist`：

```bash
pnpm --dir apps/software-factory install --frozen-lockfile
pnpm --dir apps/software-factory run build
```

长测（`soak`）期间建议在独立只读工作副本/冻结构建目录中运行，避免开发期重新构建覆写 `dist/`。

### 3.2 启动前防重检查

启动真实 72h 前，先确认无同名输出目录且无重复运行中的 `pa-soak.mjs` 进程。输出目录末级目录**必须不存在**（脚本使用独占 `fs.mkdirSync(out)`，`EEXIST` 直接拒绝启动，严禁复用、续跑或覆盖旧目录）。

### 3.3 启动命令

- **本地/CI 冒烟（`smoke`，约 2–3 秒，推荐输出到隔离临时目录）**：

```bash
node apps/software-factory/scripts/pa-soak.mjs --mode smoke --out <TMP_DIR>/pa-smoke-run
```

- **真实 72h 长测（`soak`，仅在维护者显式批准的隔离窗口启动；本协议不自动启动）**：

```bash
# 父目录 apps/software-factory/runs 须已存在，末级目录须全新
node apps/software-factory/scripts/pa-soak.mjs --mode soak --out apps/software-factory/runs/pa-soak-YYYYMMDD-HHMMSS
```

- **Windows 零弹窗启动约束**：在 Windows 后台托管运行 72h `soak` 时，禁止弹出可见终端窗口；须经已验证的无控制台启动器（如 `pythonw.exe` + `subprocess.CREATE_NO_WINDOW` 或 Node `windowsHide: true`）拉起 `node`，并将 stdout/stderr 重定向至同一运行目录外的独立日志或由宿主捕获，不得阻塞在交互提示。

### 3.4 只读进度检查与审计汇总（零写入）

运行中或结束后，均使用 `--mode summary --in <EXISTING_DIRECTORY>` 执行严格只读汇总（仅读取 `status.json` 与 `rounds.jsonl`，不创建、不修改、不删除目标目录内任何文件，也不在输出 JSON 中回显本机绝对路径）：

```bash
node apps/software-factory/scripts/pa-soak.mjs --mode summary --in <RUN_DIR>
```

禁止向 `--mode summary` 同时传入 `--out`（脚本会直接报错退出）。

### 3.5 停止命令与中止语义

- **正常结束**：达到 `observedMs >= targetMs` 后自动写入最终 `status.json`（`status: "passed"`）并退出码 `0`。
- **人工提前停止**：记录 `status.json` 中的 `pid`，按操作系统优雅终止该单一进程（Linux/macOS `kill -TERM <pid>`；Windows 由宿主无弹窗终止对应 `pid`）。
- **中止后果**：任何提前终止、异常退出或进程失联均视为**未完成/中断**，不得重启后继续写入原目录，也不得将中断前后两段时长拼接计算。

---

## 4. 数据 Schema 与结构示例（非实测值）

> 以下 JSON 均为**协议结构示例（placeholder / synthetic example）**，**不是**真实 72h 观测数据。

### 4.1 `status.json`（原子覆写，最新状态快照）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `mode` | `"smoke" \| "soak"` | 运行模式 |
| `status` | `"running" \| "passed" \| "failed"` | 观测进程自报状态 |
| `scope` | `"synthetic-loopback"` | 固定作用域标识 |
| `pid` | `number` | 观测主进程 PID（仅用于本机排障，归档公开摘要时可脱敏省略） |
| `startedAt` | `string` (ISO 8601) | 进程启动墙钟时间 |
| `firstRoundAt` | `string \| null` | 第 1 轮（预热/锚点轮）完成墙钟时间 |
| `lastRoundAt` | `string \| null` | 最近一轮完成墙钟时间 |
| `updatedAt` | `string` (ISO 8601) | 最近一次 `status.json` 原子刷新时间 |
| `targetMs` | `number` | 目标连续有效观测时长（ms） |
| `intervalMs` | `number` | 轮间等待间隔（ms） |
| `maxGapMs` | `number` | 相邻轮次最大允许间隔（ms，冻结上限 `90000`） |
| `roundTimeoutMs` | `number` | 单轮超时上限（ms，冻结上限 `30000`） |
| `rounds` | `number` | 已完成总轮数（含第 1 轮预热） |
| `largestGapMs` | `number` | 迄今记录的最大轮间间隔（ms） |
| `lastRoundMs` | `number` | 最近一轮耗时（ms） |
| `observedMs` | `number` | `floor(min(wallSpan, steadySpan))`，从第 1 轮结束起算 |
| `elapsedMs` | `number` | 进程启动以来的单调计时总耗时（ms） |
| `qualified72h` | `boolean` | 仅 `mode === "soak"` 且满足全部条件完成时为 `true` |
| `error` | `string`（可选） | 仅 `status === "failed"` 时出现 |

结构示例（`smoke` 通过，非实测值）：

```json
{
  "mode": "smoke",
  "status": "passed",
  "scope": "synthetic-loopback",
  "pid": 12345,
  "startedAt": "2026-12-20T00:00:00.000Z",
  "firstRoundAt": "2026-12-20T00:00:00.250Z",
  "lastRoundAt": "2026-12-20T00:00:01.480Z",
  "targetMs": 1000,
  "intervalMs": 1000,
  "maxGapMs": 90000,
  "roundTimeoutMs": 30000,
  "rounds": 2,
  "largestGapMs": 1230,
  "lastRoundMs": 220,
  "observedMs": 1230,
  "qualified72h": false,
  "updatedAt": "2026-12-20T00:00:01.485Z",
  "elapsedMs": 1485
}
```

### 4.2 `rounds.jsonl`（逐轮追加，每行一个独立 JSON）

结构示例（单行，非实测值）：

```json
{
  "round": 1,
  "at": "2026-12-20T00:00:00.250Z",
  "gapMs": 0,
  "durationMs": 220,
  "anchor": {
    "status": "running",
    "seq": 2,
    "owner": "original-owner",
    "digest": "0000000000000000000000000000000000000000000000000000000000000000"
  },
  "requirementId": "probe-1",
  "owner": "first",
  "attemptsBeforeReplay": 1,
  "before": "cancel_requested",
  "after": "cancel_requested",
  "redelivered": false,
  "exception": "needs_reconciliation",
  "sequences": [2, 3, 4],
  "revokedStatus": 401
}
```

### 4.3 只读审计汇总输出（`pa-soak-summary/v1`）

由 `node apps/software-factory/scripts/pa-soak.mjs --mode summary --in <RUN_DIR>` 输出到 stdout，不含本机文件路径：

```json
{
  "schemaVersion": "pa-soak-summary/v1",
  "readOnly": true,
  "mode": "smoke",
  "scope": "synthetic-loopback",
  "status": "passed",
  "reportedStatus": "passed",
  "startedAt": "2026-12-20T00:00:00.000Z",
  "updatedAt": "2026-12-20T00:00:01.485Z",
  "firstRoundAt": "2026-12-20T00:00:00.250Z",
  "lastRoundAt": "2026-12-20T00:00:01.480Z",
  "targetMs": 1000,
  "intervalMs": 1000,
  "maxGapMs": 90000,
  "roundTimeoutMs": 30000,
  "reportedObservedMs": 1230,
  "roundsWallSpanMs": 1230,
  "effectiveObservedMs": 1230,
  "warmupRounds": 1,
  "samples": 2,
  "effectiveSamples": 1,
  "reportedRounds": 2,
  "largestGapMs": 1230,
  "maxRecordedGapMs": 1230,
  "maxWallGapMs": 1230,
  "maxRoundDurationMs": 220,
  "gapViolationCount": 0,
  "anchorDigest": "0000000000000000000000000000000000000000000000000000000000000000",
  "anchorConsistent": true,
  "invariantsPassed": true,
  "qualified72h": false,
  "violations": []
}
```

---

## 5. `qualified72h` 判定规则（硬性契约）

仅当**运行期退出码为 `0`** 且 **`summarizeSoak` 只读审计同时满足以下全部 9 项条件**时，`qualified72h` 才判定为 `true`；任何单一条件缺失即判定为 `false` 并记录 `violations`：

1. **模式硬约束**：`mode === "soak"`（`smoke` 或未知模式永不可为 `true`；篡改 `status.json` 将触发 `smoke_cannot_qualify_72h`）。
2. **终态完整**：`status.json` 的 `status === "passed"` 且 `status.qualified72h === true`，不存在未完成（`running`）、中断（`interrupted`）或失败（`failed`）状态。
3. **预热剔除（Warmup Exclusion）**：
   - 第 1 轮（`round === 1`）负责创建固定锚点任务并建立基线快照，其 `gapMs` 必须为 `0`，且**不计入连续观测时长**。
   - 连续覆盖时长严格从**第 1 轮完成时刻**（`firstRoundAt`）起算，至最后一轮完成时刻（`lastRoundAt`）止；有效计量样本数为 `effectiveSamples = samples - 1`（须 `samples >= 2`）。
4. **连续覆盖 >= 72 小时**：
   - `status.targetMs >= 259200000`（72h）。
   - 运行期双时钟取最小值：`observedMs = floor(min(end.wall - first.wall, end.steady - first.steady)) >= 259200000`。
   - 审计期二次核验：`effectiveObservedMs = min(reportedObservedMs, roundsWallSpanMs) >= 259200000`，防止仅修改 `status.json` 伪造时长。
5. **缺口阈值 <= 90 秒**：
   - 配置上限不可放宽（`maxGapMs <= 90000`、`roundTimeoutMs <= 30000`）。
   - 任意相邻两轮（`i >= 2`）的 `wall` 增量、`steady` 增量与记录值 `gapMs` 均须满足 `0 < delta <= 90000`，`gapViolationCount === 0`。
   - 单轮耗时 `0 < durationMs <= 30000`。
6. **双时钟与休眠语义**：
   - 运行期 `checkedGap(previous, current, limit)` 同时检查系统墙钟（`Date.now()`）与单调时钟（`performance.now()`）：若 `min(wall, steady) <= 0`（时钟回拨或停滞）或 `max(wall, steady) > limit`（进程挂起、机器休眠、NTP 大幅前跳或采样跳过），当场抛错终止并写入 `status: "failed"`、`qualified72h: false`。
   - 审计期复核 `rounds.jsonl` 逐行时间戳严格单调递增且相邻差值 `<= 90000` ms。
7. **重启与中断语义**：
   - 每轮内部重建本地 HTTP 服务与 Worker 线程仅验证持久账本跨服务重建，**不等同于**宿主进程重启或机器重启。
   - 若观测主进程意外退出且 `status.json` 停留于 `status: "running"`，只读汇总检查 `nowMs - Date.parse(updatedAt) > 90000` 后自动判定 `status: "interrupted"`、`qualified72h: false`（`run_interrupted_stale`）。
   - 禁止向同一目录续写或拼接多段短跑。
8. **轮次连续性与计数一致**：`rounds.jsonl` 逐行可解析、`round` 严格从 `1` 连续递增至 `samples`，且 `samples === status.rounds`。
9. **业务契约不变量全通过**：
   - `anchorConsistent === true`：所有轮次的 `anchor` 均与第 1 轮完全一致（`status: "running"`、`owner: "original-owner"`、相同 `seq` 与 64 位 SHA-256 `digest`）。
   - `invariantsPassed === true`：每轮均满足 `requirementId === "probe-" + round`、`attemptsBeforeReplay === 1`、`redelivered === false`、`exception === "needs_reconciliation"`、`sequences === [2, 3, 4]`、`revokedStatus === 401`。

---

## 6. 落盘位置与脱敏要求

### 6.1 落盘位置

- **CI / 本地冒烟**：写入操作系统隔离临时目录（如 `os.tmpdir()` 下新建随机子目录），验证完成后在 `finally` 中自动清理，不污染仓库工作树。
- **真实 72h 长测**：写入 `apps/software-factory/runs/<run-id>`（已被根 `.gitignore` 的 `apps/*/runs/` 规则忽略）或仓库外部独立隔离目录。**严禁**将 `runs/` 下的原始长跑产物提交至 Git 仓库（会被 `check_oss_hygiene.py` 的 `forbidden-private-path` 规则拦截）。

### 6.2 脱敏与开源卫生要求

1. **禁止入库项**：真实本机用户绝对路径、内网 IP（`192.168.*` / `10.*`）、个人邮箱、API Key / Bearer Token、真实生产/私有账本内容。
2. **脚本内建防泄漏**：
   - `pa-soak.mjs` 仅生成合成随机 UUID 令牌用于内存态环回鉴权，不把令牌写入 `status.json`、`rounds.jsonl` 或 stdout。
   - `--mode summary` 的 JSON 输出严格不回显 `--in` 传入的本机文件路径，可直接粘贴至脱敏复盘报告。
3. **归档前扫描**：将 72h 结论摘要写入公开文档或 PR 前，须执行：

```bash
python -I -B .agents/skills/oss-hygiene-check/scripts/check_oss_hygiene.py . --require-root-governance
```

---

## 7. 失败与中断恢复方法

当 72h 运行出现 `status: "failed"`、进程异常消失（`interrupted`）或 `violations` 非空时，按以下顺序处理：

1. **冻结现场（只读取证）**：不得删除、编辑或覆盖原目录；立即运行 `node apps/software-factory/scripts/pa-soak.mjs --mode summary --in <FAILED_RUN_DIR>` 保存审计输出与 `status.json` 的 `error` 字段。
2. **定位根因**：
   - `observation gap exceeded limit` / `wall_gap_exceeded`：核查宿主是否进入休眠/锁屏节能、CPU 长时间满载或 NTP 校时跳变；调整本机电源策略（保持不断电、不自动睡眠）后再重跑。
   - `observation clock did not advance` / `clock_non_monotonic`：核查系统时间回拨或虚拟化时钟漂移。
   - `round made no progress within 30 seconds`：核查磁盘 I/O 阻塞、防病毒实时扫描锁文件或端口/句柄耗尽。
   - `anchor_drift` / `evidence_invariant_failed`：属于真实代码回归，先补最小反例单测修复根因，再重新排期 72h。
3. **新目录从零重启**：确认根因解除后，保留失败目录归档留痕，使用**全新末级目录**重新发起完整 72 小时计时；禁止清空旧文件复用同一目录或拼接前后两段记录。

---

## 8. `smoke` 与真实 `72h` 的明确区分

| 维度 | `smoke`（CI 冒烟） | `soak`（真实 72h 观测） |
| --- | --- | --- |
| 运行位置 | GitHub Actions（`ubuntu-latest` / `windows-latest`）与本地预检 | 受控本机隔离窗口（非 CI runner） |
| 目标时长与间隔 | `targetMs = 1000ms`、`intervalMs = 1000ms`（总耗时约 2–3 秒） | `targetMs = 259200000ms`（72h）、`intervalMs = 60000ms` |
| 验证目的 | 确认观测脚本、`dist/` 导入、双进程并发领取、撤权、JSON 契约与只读汇总工具链未回归 | 验证长时间无中断、无内存/句柄/账本漂移、无缺口、无时钟/调度异常下的连续可靠性 |
| `qualified72h` | **必须为 `false`**（CI 显式断言） | 仅完整通过全部 9 项判定规则时为 `true` |
| 能否宣称 KR3.2 72h 达标 | **严禁** | 仅结合完整证据清单审阅通过后可宣称（合成环回维度） |

---

## 9. 真实 72h 验收证据清单（当前状态：`unknown` / 未执行）

未来执行真实 72h 观测并提交验收时，须齐备以下全部证据项（当前全部为**未采集 / 待执行**）：

- [ ] **构建与环境快照**：被测 Git commit SHA、Node.js 版本、操作系统版本、无修改工作树证明（`git status --short` 为空）。
- [ ] **完整运行产物（本地保留，不提交公开仓库）**：`<RUN_DIR>/status.json`、`<RUN_DIR>/rounds.jsonl` 及其 SHA-256 校验值。
- [ ] **运行进程退出码**：主进程退出码 `0` 及起止时间记录。
- [ ] **只读审计回执**：`node apps/software-factory/scripts/pa-soak.mjs --mode summary --in <RUN_DIR>` 的完整脱敏 JSON 输出，满足：
  - `mode === "soak"`
  - `status === "passed"`
  - `qualified72h === true`
  - `effectiveObservedMs >= 259200000`
  - `largestGapMs <= 90000` 且 `gapViolationCount === 0`
  - `anchorConsistent === true`、`invariantsPassed === true`、`violations === []`
- [ ] **关联未覆盖项声明**：明确记录本次 72h 合成环回观测仍未覆盖跨设备接手、AD Hub 重启与生产执行端，并与 PA `SUPERVISION.md` 观测结果分开归档。
- [ ] **OSS 卫生预检**：若向公开仓库补充脱敏验收摘要，提交前 `check_oss_hygiene.py . --require-root-governance` 退出码 `0`。
