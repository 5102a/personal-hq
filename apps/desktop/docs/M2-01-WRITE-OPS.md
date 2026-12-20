# M2-01 桌面端会话受控写操作

范围仅限 `apps/desktop/**`。本切片在既有只读桌面 IPC 面之上增加受控写入口：`sf_write_preflight`（预检，只读 + SF 对账 dry-run）与 `sf_write_confirm`（确认，最多发出一次写 POST），并配套前端两步确认面板、错误码契约、Vitest/Rust 契约测试与红→绿变异探针。

## 1. 架构与信任边界

- **单权威写入**：渲染层只能调用两个已注册 IPC 命令；所有 SF 写请求由 Rust 宿主 `write_ops.rs` 经 `SfClient::post_json` 发出。渲染层没有 `fetch` / `WebSocket`，`grantRef` 不回显、不落错误 DTO、不写日志。
- **写不重放**：`SfClient` 仅对只读 GET 的 401 重读 `daemon.json` 重试一次；POST 一律不重试。`WriteOpsService::confirm` 每次最多调用一次 `post_json`（对账预检的 `dryRun:true` 也是独立的一次 POST）。
- **两步流**：`preflight` 读取 `/api/v1/sessions/{sessionId}?factoryId={factoryId}`，返回脱敏快照、`confirmDigest`（本地规范化 JSON 的 SHA-256，绑定请求的 `action`、快照字段与 revision）、`expectedRevision = max(events[].seq, health.lastSeq)`（无则 0）与本地阻断结论。`confirm` 先重新 GET 同一会话，按**确认请求的 action** 重算快照摘要，校验 `confirmDigest` 与 `expectedRevision` 完全一致，再重新跑本地阻断规则；跨动作重放（如 approve 预检 → cancel 确认）因摘要不匹配返回 `WRITE_OPS_CONFLICT`，任何不一致或阻断都在发出写 POST 之前失败（`WRITE_OPS_CONFLICT` / `RECONCILE_REQUIRED` / `WRITE_OPS_NOT_ACTIONABLE`）。
- **作用域隔离**：请求中的 `sessionId` / `factoryId` / `projectId` 只接受 `[A-Za-z0-9._-]{1,128}` 且不得以 `-` 开头；SF 返回的 `summary.sessionId` / `summary.factoryId` / `summary.projectId` 必须与请求一致，否则 `WRITE_OPS_CONFLICT`。前端在会话/工厂/项目/动作变化时立即丢弃预检快照与回执，且渲染时只接受 `preflight.sessionId === sessionId && preflight.action === action && preflight.factoryId === factoryId && preflight.projectId === projectId` 的快照。
- **脱敏**：SF 响应先经 `sf_client` 的 `sanitize_json`，再经 `write_ops.rs` 的 `sanitize_text`；`summary.error`、`health.reason`、`wait.reason`、`actions.nextAction` 中的 `token=...`、邮箱与 `C:\Users\<name>` 路径被替换为 `REDACTED` / `<HOME>`。
- **audit 模式不转发 grantRef**：`requiresGrantRef=false`（`approvalProvenance != "strict"`，含缺失/`unknown`/`audit`）时，宿主即使从直接 IPC 调用收到合法形态 `grantRef` 也绝不写入 SF 请求体；前端同时隐藏输入框、重预检时清空既有值，并在确认载荷中固定发送 `grantRef: null`。
- **跨语言契约夹具**：`apps/desktop/src/ipc/writeOpsContract.json` 是 Rust 宿主与 TS 前端共享的唯一字段样本。Rust 单元测试 `serialized_dtos_match_cross_language_contract_fixture` 将 `WritePreflightDto`（含最小空值样例与 reconcile 样例）与 `WriteConfirmDto`（approve 与 reconcile）反序列化再序列化，断言与夹具逐字段相等；TS 测试 `src/ipc/writeOps.contract.test.ts` 把夹具声明为 `WritePreflightDto`/`WriteConfirmDto` 并双向核对 key 集与可空性（`projectId`/`specId`/`healthStatus`/`lastSeq`/`nextAction`/`holds`），漂移任一侧即红。

## 2. Rust IPC 契约（`apps/desktop/src-tauri/src/lib.rs`、`write_ops.rs`）

两个命令都带 `MainWindowGuard`，仅主窗口可调用；参数与 DTO 均为 `camelCase`。

### `sf_write_preflight`

请求：`sessionId`、`action`（`approve | reject | resume | cancel | reconcile`）、`factoryId`、`projectId?`。

响应 `WritePreflightDto`：

| 字段 | 含义 |
|---|---|
| `sessionId` / `action` / `factoryId` / `projectId` | 回显请求作用域 |
| `confirmDigest` | 64 位小写十六进制，本地快照摘要（绑定 `action`、快照字段与 revision；跨动作不可重放） |
| `expectedRevision` | 预检时的最大事件/健康序号 |
| `blocked` / `blockReasonCode` / `blockReason` | 本地阻断结论 |
| `needsReconciliation` | `health.status` 为 `needs_reconciliation` 或 `unconfirmed` |
| `requiresGrantRef` | 仅当 `state.approvalProvenance === "strict"` 时为 `true`（缺失记为 `unknown`，不阻断 audit 模式） |
| `snapshot` | 脱敏快照：`sessionId`、`factoryId`、`projectId`、`specId`、`status`、`currentStage`、`approved`、`updatedAt`、`healthStatus`、`healthReason`、`lastSeq`、`approvalProvenance`、`waitReason`、`approvalId`、`actionsKind`、`nextAction`、`receiptDigest`、`relatedRunId`、`error`。除 `sessionId`/`factoryId`/`status`/`approvalProvenance` 外均可为 `null`；不包含 `waitSince` 与 `revision`（快照修订号由预检顶层 `expectedRevision` 承载） |
| `reconcile` | 仅 `action=reconcile` 且未被阻断时返回 SF `dryRun:true` 结果：`snapshotDigest`、`classification`、`canApply`、`applied`、`holds`、`reason`、`previousStatus`、`newStatus`、`proposedStatus`、`lastSeq`、`mode` |

### `sf_write_confirm`

请求：`sessionId`、`action`、`factoryId`、`projectId?`、`confirmDigest`、`expectedRevision`、`basis?`、`grantRef?`、`expectedSnapshot?`。

校验顺序（全部在 HTTP 之前）：动作 → 标识符 → `confirmDigest` 形态 → `basis`（仅 approve/reject 必填，trim 后非空、≤4000 字符、禁除 `\n\r\t` 外的控制字符；其他动作只要 `basis` 非 `null`——包括空白字符串或空串——即 `WRITE_OPS_INVALID_REQUEST`）→ `grantRef`（仅 approve/reject 允许，trim 后若提供必须为 64 位小写十六进制；非 approve/reject 提供即非法）→ `expectedSnapshot`（仅 reconcile 必填且为 64 位小写十六进制；其他动作传值视为非法请求）。之后 GET 最新快照，按确认 action 重算摘要并比对 `confirmDigest`/修订、重跑阻断规则，再发唯一一次写 POST（`grantRef` 仅在 `approvalProvenance === "strict"` 时转发）：

| 动作 | 前置条件（`evaluate_block`） | SF 请求 | 响应 `outcome` |
|---|---|---|---|
| `approve` / `reject` | `status == "paused_for_approval"`、`actions.kind == "approval"`、`receipt_digest` 与 `approval_id` 均存在且非空串（空串视作缺失 → `WRITE_OPS_NOT_ACTIONABLE`）；严格模式必须带 `grantRef`（缺失 → `WRITE_OPS_GRANT_REF_REQUIRED`），audit 模式忽略不转发 | `POST /api/v1/sessions/{sid}/approve` `{factoryId, approvalId, decision, expectedReceiptDigest, comment: basis, wait:false, grantRef?}` | `approved` / `rejected`，`applied:true` |
| `resume` | `status == "waiting_inputs"` 且 `wait.reason != "builder_input"`；不自动带 `approve:true` | `POST /api/v1/sessions/{sid}/resume` `{factoryId, approve:false, continuePlan:false, wait:false, approvalId?}` | `resumed`，`applied:true` |
| `cancel` | `actions.kind != "superseded"` 且 `status ∈ {running, paused_for_approval, waiting_inputs}` | `POST /api/v1/sessions/{sid}/cancel` `{factoryId}` | `cancelled`（`cancelled:true`）/ `cancel_unconfirmed`（`cancelled:false`）/ `cancel_not_applied` |
| `reconcile` | `status == "running"`；预检 dry-run 必须 `canApply=true` 且带合法 `snapshotDigest` | `POST /api/v1/sessions/{sid}/reconcile` `{factoryId, dryRun:false, expectedSnapshot}` | `reconciled`（`applied:true`）/ `reconcile_not_applied` |

`evaluate_block` 在动作分支之前统一检查：只要 `needs_reconciliation` / `unconfirmed` 且 `action != reconcile`，一律本地阻断为 `RECONCILE_REQUIRED`（覆盖 `approve`、`reject`、`resume`、`cancel`，预检与确认均零写 POST）；`reconcile` 本身不受此限（但仅 `status == "running"` 可预检）。

### 错误码（`WriteOpsError::code` → `errors.ts` 的 `HOST_ERROR_CODES`）

| 码 | UI 分类 | 触发 |
|---|---|---|
| `WRITE_OPS_INVALID_REQUEST` | blocked | 标识/动作/摘要/`basis`/`grantRef`/`expectedSnapshot` 形态非法 |
| `WRITE_OPS_APPROVAL_BASIS_REQUIRED` | blocked | approve/reject 缺少非空依据 |
| `WRITE_OPS_GRANT_REF_REQUIRED` | blocked | 严格模式 approve/reject 缺少 `grantRef` |
| `WRITE_OPS_NOT_ACTIONABLE` | blocked | 状态/动作/等待原因不满足前置条件；对账 dry-run `canApply=false` |
| `WRITE_OPS_CONFLICT` | blocked | 摘要/修订过期、作用域不一致、SF 409（stale/superseded/unconfirmed recovery） |
| `WRITE_OPS_BLOCKED` | blocked | SF 地址/路径/重定向守卫拒绝 |
| `WRITE_OPS_FORBIDDEN` | blocked | SF 403 |
| `WRITE_OPS_NOT_FOUND` | unavailable | SF 404 |
| `WRITE_OPS_RATE_LIMITED` | degraded | SF 429 |
| `WRITE_OPS_UPSTREAM` | degraded | SF 5xx、响应结构不符、协议/缓冲错误；结果未知，绝不自动重放 |
| `SF_UNAVAILABLE` | offline | 连接失败/超时/断连/DNS |
| `SF_AUTH_STALE` | degraded | 写 401、凭据读取失败；写请求不重放 |
| `RECONCILE_REQUIRED` | blocked | 健康状态 `needs_reconciliation`/`unconfirmed` 时尝试非对账写 |

`errors.ts` 将上述 13 个码全部登记为 `source:"host"`；`SF_UNAVAILABLE` / `SF_AUTH_STALE` / `RECONCILE_REQUIRED` 从保留区升级为宿主已发码，保留区仍含 `STREAM_GAP` / `MODEL_DRIFT` / `ADAPTER_UNAVAILABLE`。`errors.hostContract.test.ts` 从 `write_ops.rs` 的 `fn code(&self)` 自动抽取并双向核对 `HOST_ERROR_CODES`。

## 3. 前端两步确认 UI

- `src/views/SessionWriteOpsPanel.tsx` 挂载在 `SessionDetailSection`（`SessionDetailView` 之后、`VirtualizedLogsSection` 之前），读取 `useSelectedScope()` 的工厂/项目与当前 `effectiveSessionId`；初始渲染不调用任何写命令。
- 动作选择（批准/拒绝/恢复/取消/对账）→ 点击“预检”调用 `sf_write_preflight` → 展示脱敏快照（缺失字段显示 `unknown`，`WriteSnapshotDto` 与 Rust 同名可空字段一致：`projectId`/`specId`/`healthStatus`/`lastSeq`/`nextAction` 等；不含 `waitSince`/`revision`）、阻断原因、对账 dry-run 事实；仅严格模式显示 `grantRef` 提示与输入框，audit 模式不渲染，重预检为非严格模式时清空已输入的 `grantRef`。
- 确认按钮由 `src/views/writeOps.ts` 的 `confirmBlockers` 决定：必须先有当前会话/动作/工厂/项目匹配的预检、未阻断、非对账动作在 `needsReconciliation` 下不可确认、approve/reject 依据 trim 非空、任何非空 `grantRef`（无论严格/audit、甚至非 decision 动作）必须为 64 位小写十六进制、严格模式 decision 必须提供 `grantRef`、reconcile 有合法 `snapshotDigest` 且 `canApply=true`、并勾选“我已核对…确认执行”复选框。
- 确认调用 `sf_write_confirm`，精确发送 `confirmDigest` / `expectedRevision`（reconcile 另发 `expectedSnapshot`）；`basis` 仅 approve/reject 发送；`grantRef` 仅 approve/reject 且 `requiresGrantRef === true` 时发送，否则固定 `null`；`grantRef` 输入框为 `type="password"`，提交后立即清空且不回显到结果 DOM。回执 `holds: null`（非 reconcile 动作）渲染为 `unknown`，数组渲染为条目或“无”。
- 作用域/动作变化重置：面板在 `sessionId` / `factoryId` / `projectId` / `action` 任一变化时通过 effect 清空预检、回执、错误与表单草稿，并且 `activePreflight` 同时核对四者，避免旧作用域快照在新作用域下短暂可见。
- 结果门禁：成功回执 `data-write-gate="green"`；错误按 `presentIpcError` 的 `kind` 映射：`blocked/offline/unavailable` → `red`，`degraded/gap/drift/unknown` → `yellow`。任何确认失败/成功后都会丢弃预检快照，必须手动“重新预检”才能再次确认；组件不使用自动重试（直接调用 `sfWritePreflight` / `sfWriteConfirm`，不接入自动 refetch/重试队列）。

## 4. 测试与红→绿证据

- `src-tauri/src/write_ops.rs` 单元测试（12 个）：标识符/动作解析、`basis`（含非 decision 空白/空串拒绝）/`grantRef`/`expectedSnapshot` 校验、动作绑定快照摘要确定性与变更、共享契约夹具往返、作用域不一致、健康阻断（`needs_reconciliation`/`unconfirmed` 覆盖全部非对账动作）、各动作前置条件（含空串 `approvalId`/`receiptDigest`）、SF 错误映射、错误码集合。
- `src-tauri/tests/write_ops_contract.rs`（31 个，脚本化回环 HTTP 服务驱动真实 `SfClient` + `WriteOpsService`）：只读 401 重试一次、approve/reject 单次 POST 与请求体、严格模式缺失/合法/畸形 `grantRef`、audit 模式不转发 `grantRef`、空白依据零 HTTP、非 decision 的空白/空串 basis 零 HTTP、摘要/修订过期零 POST、跨动作预检重放冲突零 POST、写 401/5xx 不重放、`needs_reconciliation` 对 approve/reject/resume/cancel 零 POST、空串 `approvalId`/`receiptDigest` 零 POST、resume、cancel `owner_unconfirmed`、reconcile 两步流与 stale 409、dry-run `canApply=false`、脱敏、作用域不一致、非法动作/标识、响应结构异常。
- `src-tauri/src/lib.rs` 测试：10 个注册命令（含两个新写命令）拒绝非主窗口；主窗口本地拒绝空白依据与非法标识；经 `daemon.json` 描述符端到端 preflight → confirm 两步流，并核对快照使用 `nextAction`/`lastSeq` 字段。
- 前端测试：`tests/write-ops.test.ts`（纯门禁/载荷构造，含 audit 模式 `grantRef: null` 与任意非空 `grantRef` 形态校验）、`tests/controlled-write-panel.test.tsx`（初始零 invoke、预检载荷与 `unknown`、严格模式 grantRef/依据/勾选门禁、audit 模式隐藏 `grantRef` 且载荷为 `null`、重预检为 audit 时清空旧 `grantRef`、阻断、reconcile `expectedSnapshot`、冲突红/上游黄且不自动重试、预检失败、会话/工厂/项目/动作变化重置、`SessionDetailSection` 挂载接线）、`src/ipc/writeOps.contract.test.ts`（与 Rust 共享 `writeOpsContract.json` 的双向 key 集与可空性校验）、`src/ipc/{commands,client,errors}*.test.ts` 契约更新。
- **红→绿变异探针（临时修改后已恢复，无残留）**：
  1. **P1-1**：将 `evaluate_block` 顶部条件 `action != WriteAction::Reconcile && parsed.needs_reconciliation` 改为 `action == WriteAction::Resume && parsed.needs_reconciliation` → `cargo test --test write_ops_contract needs_reconciliation_blocks_approve_without_post` 失败（`tests/write_ops_contract.rs:726` `assert!(preflight.blocked)` panic，approve 未被阻断），rc 101；恢复后同一命令 `1 passed`，rc 0。
  2. **P1-2（Rust 侧）**：给 `WriteSnapshotDto.next_action` 加 `#[serde(rename = "actionsNextAction")]` → `cargo test --lib serialized_dtos_match_cross_language_contract_fixture` 失败（序列化出 `actionsNextAction`，夹具期望 `nextAction`），rc 101；恢复后同一命令 `1 passed`，rc 0。
  3. **P1-2（TS 侧）**：将 `dto.ts` 的 `readonly nextAction` 字段改名为 `actionsNextAction` → `pnpm --dir apps/desktop run typecheck` 失败（`src/ipc/writeOps.contract.test.ts` TS2322 夹具不匹配、`SessionWriteOpsPanel.tsx` TS2339 字段不存在），rc 2；恢复后 `typecheck` rc 0。
  4. **P2-1**：从 `snapshot_digest` 的 canonical JSON 删除 `"action": action.as_str()` → `cargo test --test write_ops_contract cross_action_preflight_replay_is_rejected_without_post` 失败（`left: "SF_UNAVAILABLE", right: "WRITE_OPS_CONFLICT"`，即跨动作确认越过了摘要校验并尝试写 POST），rc 101；恢复后同一命令 `1 passed`，rc 0。

### 门禁命令与实测结果

| 命令 | 退出码 | 结果 |
|---|---|---|
| `pnpm --dir apps/desktop install --frozen-lockfile` | 0 | 依赖安装完成 |
| `pnpm --dir apps/desktop run typecheck` | 0 | `tsc --noEmit` 通过 |
| `pnpm --dir apps/desktop run lint` | 0 | `eslint .` 通过 |
| `pnpm --dir apps/desktop run test` | 0 | 35 个测试文件通过 / 1 skipped；283 passed / 2 skipped（285） |
| `pnpm --dir apps/desktop run build:web` | 0 | Vite 生产构建通过 |
| `cargo fmt --manifest-path apps/desktop/src-tauri/Cargo.toml --all -- --check` | 0 | 通过 |
| `RUST_TEST_THREADS=1 cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml` | 0 | lib 169 passed / 1 ignored；集成测试 114 passed（含 `write_ops_contract` 31）；`main` 0 passed；合计 283 passed / 1 ignored / 0 failed |
| `git diff --check` | 0 | 无空白错误 |
| `python -I -B scripts/check_pr.py` | 0 | 提交后、合规分支、干净树复核通过 |
| `python -I -B .agents/skills/oss-hygiene-check/scripts/check_oss_hygiene.py . --require-root-governance` | 0 | 开源卫生通过 |

## 5. 已知缺口与未验证项

- 未在真实 Tauri 窗口运行时连接真实 SF 守护进程验证（前端在 jsdom + mock IPC 下验证，Rust 在脚本化回环 HTTP 服务下验证）。
- `grantRef` 的签发方与信任链不在本切片范围内；宿主只校验其为 64 位小写十六进制，仅在严格模式透传 SF（audit 模式即使收到直接 IPC 传入的合法 `grantRef` 也忽略不转发），绝不回显或记录。
- `resume` 不暴露 `approve:true` / `continuePlan:true`，`approve/reject` 不暴露 `compare` / `comparedRunId` / `approvalEvidenceRef`（未在 UI 提供，宿主也不发送）。
- 对账 `expectedSnapshot` 与本地 `confirmDigest` 的关系由 SF 校验；宿主只校验本地摘要/修订一致并透传 `expectedSnapshot`。
- `cancel` 与 approve/reject/resume 一样在 `needs_reconciliation`/`unconfirmed` 下统一本地阻断为 `RECONCILE_REQUIRED`，用户需先执行对账；`owner_unconfirmed` 的取消在健康状态正常时如实返回 `cancel_unconfirmed` 且 `applied:false`，不伪造成功。
- 关联架构条目：KR1.3 受控写 / KR1.2 证据与幂等安全；无真实 SF 写副作用测试，全部使用合成脚本服务与合成夹具。
