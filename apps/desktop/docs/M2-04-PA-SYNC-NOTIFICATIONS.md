# M2-04 PA Sync 对账视图与通知抽屉

范围仅限 `apps/desktop/**`（不涉及 `apps/software-factory/**`、`apps/personal-agent/**`、`.github/**` 或治理脚本）。本切片新增只读 IPC `pa_get_sync_status`、Rust 派生模块 `src-tauri/src/pa_sync.rs`、PA 对账页的「PA 同步与对账状态」分区，以及纯渲染层的通知抽屉（`src/layout/NotificationDrawer.tsx` + `src/layout/notifications.ts`）。

**不新增写命令、不启动 PA 守护进程、不调用 HTTP/health 端点、不引入系统通知或托盘 API。**

## 1. 只读与安全边界

- **数据来源**：PA CLI 只读操作只有 `brief` 与 `history`。`pa_get_sync_status` 依次调用 `PaClient::brief()` 与 `PaClient::history(brief.sequence.saturating_sub(100))`，取最新 100 条历史窗口；不读取/写入 PA 数据库，不派生任何写操作。
- **无 daemon/health 端点**：PA 没有可查询的 daemon health 或独立 sync 状态接口；对账视图与通知如实声明为「由 brief + 最新 history 窗口派生」，缺失或不可信证据一律 `unknown`，不把未知渲染成健康。
- **租约证据只信尾部一致的 history**：仅当 `history.after == 0` 且 `history` 末尾条目 `seq == brief.sequence`（且无 `seq > brief.sequence`）时才采信窗口内 `transfer` 条目的 `lease.epoch/holder/expiresAt`；否则所有任务的 `leaseState` 一律 `unknown` 且 `leaseTruncated: true`。`expiresAt` 仅透传，不做过期判定。
- **脱敏与标识符白名单**：所有对外字符串经 `sanitize_text` 再次脱敏；SF 委托作用域的 `factoryId`/`projectId` 仅接受 `^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$`，否则置 `null`。最近对账记录 DTO 只保留 `seq/kind/taskId/at/action`，不含 `data`。
- **错误码复用**：不新增错误码；沿用 `IpcCommandError::from_pa` 的既有 `PA_*` 码（`PA_OUTPUT_EMPTY`、`PA_OUTPUT_MALFORMED`、`PA_CLI_TIMEOUT` 等），`errors.ts` 无需变更。
- **通知抽屉零系统能力**：通知仅由已授权的只读 IPC 查询结果派生，不调用 `Notification`、`Notification.requestPermission`、Tauri 通知插件、托盘徽标、`fetch`、`WebSocket`、`EventSource` 或 `XMLHttpRequest`（测试对源码与运行时 spy 双重断言）。

## 2. Rust IPC 契约（`src-tauri/src/pa_sync.rs`、`lib.rs`）

### 2.1 命令与注册

- 命令名：`pa_get_sync_status`（只读；不在 `MUTATION_IPC_COMMANDS` 中；非主窗口被 `MainWindowGuard` 拒绝）。
- `registered_ipc_handler!` 在 17 个既有命令基础上新增该命令（共 18 个）；`commands.test.ts` 与 `lib.rs::all_registered_ipc_commands_reject_non_main_windows` 同步更新。
- `pa_sync.rs` 公开 `derive_snapshot(brief, page, after)`（纯函数）与 `sync_status(client)`（两次只读 CLI 调用）。

### 2.2 响应 DTO（camelCase，`Option` 序列化为 `null`，不省略字段）

- `PaSyncStatusDto`：`sequence`、`historyAfterSeq`、`historyWindowComplete`、`historyEntryCount`、`briefStale`、`gaps[]`、`tasks[]`、`reconciliationRecords[]`、`counts{reconciled, pending, unknown, failed}`。
- `PaSyncTaskDto`：`taskId`、`goalId`、`title`、`owner`、`status`、`version`、`delegationSystem`、`delegationFactoryId`、`delegationProjectId`、`exception`、`observedAt`、`waitingFor[]`、`leaseState`、`leaseEpoch`、`leaseHolder`、`leaseExpiresAt`、`leaseTruncated`、`reconciliation`、`reconciliationReason`、`latestHistorySeq`。
- `PaReconciliationRecordDto`：`seq`、`kind`、`taskId`、`at`、`action`（窗口内倒序，最多 20 条，`RECONCILIATION_RECORD_LIMIT`）。
- 共享 wire 夹具：`src/ipc/paSyncContract.json`，由 Rust 单测 `contract_fixture_matches_wire_shape` 与 TS `paSync.contract.test.ts` 双向校验字段集合、枚举值与 `null` 语义。

### 2.3 派生规则与 reason 码

- `delegation` 非对象 / 缺 `system` / `system` 不在 `["sf","ad","acp","aap"]` → `unknown`，reason 为 `delegation_malformed` / `delegation_system_missing` / `delegation_system_unknown`。
- `completed` 且带 `exception` → `pending`（reason 为 exception 对应 pending 码或 `exception_pending`）；`completed` 且无 `evidence` → `unknown`（`completed_without_evidence`）；`completed` 且有 `evidence` → `reconciled`（`completed_with_evidence`）。
- `failed` / `cancelled` → `failed`（`terminal_failure`）。
- 活动状态（`ready,sending,accepted,running,observing,paused,cancel_requested,submitted,waiting,blocked,queued,in_progress`）：有 `exception` → `pending`（exception reason）；无 exception 但有 `waitingFor` → `pending`（`dependency_pending`）；否则 → `pending`（`task_in_progress`）。
- 其他未知 status → `unknown`（`status_unknown`）。
- 完整性缺口 `gaps[]`：`brief_history_diverged`（history 出现 `seq > brief.sequence`）、`history_tail_incomplete`（非 stale 但末尾 `seq != brief.sequence`）、`history_window_truncated`（`after > 0`）。`historyWindowComplete = after == 0 && tail_consistent && !briefStale`。

## 3. 前端 DTO / IPC 接线

- `src/ipc/dto.ts`：`PaSyncReconciliationState`、`PaSyncTaskDto`、`PaReconciliationRecordDto`、`PaSyncCountsDto`、`PaSyncStatusDto`。
- `src/ipc/commands.ts`：`IPC_COMMAND_NAMES` 与 `IpcCommandMap` 增加 `pa_get_sync_status`（`NoArgs`）。
- `src/ipc/client.ts`：`paGetSyncStatus()`；`client.test.ts` 的 `COMMAND_WRAPPERS` 覆盖离线 fail-closed 与 invoke 名称断言。
- `src/views/hooks/useRegisteredSources.ts`：`usePaSyncStatusQuery(enabled)`，query key 为 `globalQueryKey("pa-sync-status")`。
- `src/views/paSyncModel.ts`：`readSyncSnapshot` 逐字段防御性归一化（枚举白名单之外的 `reconciliation` 降级 `unknown`，`leaseState` 仅 `known` 采信，类型错误/缺失一律 `null`/`unknown`/空数组并记录 `integrityIssues`），`describeSyncGap` 解释缺口码，未登记缺口码原样标注「未登记缺口码」。

## 4. 前端 UI

### 4.1 PA 对账页同步分区（`src/views/PaReconciliationView.tsx`）

- `PaReconciliationView` 新增可选 `syncStatusState` 与 `onRetrySyncStatus`；既有 `briefState`/`projectsState` 及全部旧 testId 保持不变。
- 默认导出 `PaReconciliationSection` 挂载 `usePaSyncStatusQuery(host.connected)`，复用 `gateOnHost`（宿主离线/加载/错误如实透传）。
- 分区展示：来源说明（明确无 daemon health 端点）、sequence/history after/窗口完整/条目数/brief 过期/缺口、四类计数、任务列表（对账状态与原因、委托系统与作用域、exception、observedAt、waitingFor、租约 state/epoch/holder/expiresAt/truncated、最近 history seq）、最近对账记录；空态与加载/离线/错误/重试由 `StatePanel` 呈现。
- 坏字段（枚举越界、数字/数组/布尔类型错误）按 unknown 渲染且不崩溃，不把畸形输入当健康值。

### 4.2 通知抽屉（`src/layout/notifications.ts`、`src/layout/NotificationDrawer.tsx`、`ShellWorkbench.tsx`）

- `workbenchStore` 新增 `notificationsOpen`、`toggleNotifications`、`closeNotifications`（初始 `false`）。
- 顶栏新增 `notifications-toggle` 按钮，显示当前作用域可见通知数并带 `aria-expanded`；抽屉条件渲染（`notification-drawer`）。
- **懒加载**：`ShellWorkbench` 仅在抽屉打开时启用 `pa_get_sync_status` 查询（`enabled: hostConnected && notificationsOpen`）；未打开抽屉不会新增 IPC 流量。PA 页自身挂载时照常请求（共享同一 query cache）。
- **派生规则**：
  - 宿主离线/错误、`PA brief` / `PA 项目目录` / `PA 同步对账` 查询错误 → `error` 通知（含真实错误码）；
  - 同步快照字段异常（`snapshot_malformed` / `tasks_malformed` / `records_malformed` / `gaps_malformed` / `sequence_malformed` / `counts_missing` / `counts_malformed`）→ `warning` 通知；
  - `gaps[]`、`briefStale`、窗口不完整、宿主计数与任务列表复算不一致 → `warning` 通知；
  - 任务级：`pending` / `unknown` → `warning`，`failed` → `error`；带 `delegationFactoryId` 与 `delegationProjectId` 的任务归属 `factoryId/projectId` 作用域，未归属任务归为 `global`。
- **作用域隔离**：抽屉只显示 `global` 通知与当前项目作用域的通知；切换项目只显示新项目通知，清空项目作用域后只剩 `global` 通知。`scopeKey` 变化时 `useEffect` 清空本地 dismissed/selected 状态，旧作用域状态不串入新作用域。
- **诚实状态**：打开抽屉时加载中显示「加载中…」；宿主缺失显示 `RENDERER_HOST_UNAVAILABLE` 离线态且零 IPC；无通知显示「暂无通知」；错误通知展示 code；每条通知可选中/忽略。
- 样式追加于 `src/layout/shell.css`（`hq-wb-notification-*`）。

## 5. 测试与红→绿变异证据

- Rust 单元测试（`src-tauri/src/pa_sync.rs`，8 个）：completed/pending/unknown/failed 分类 fail-closed、最近记录倒序且上限 20、截断窗口保留可信尾部租约且缺失租约 `unknown`+`truncated`、stale/短 history 永不产生 known 租约、空 brief+空 history 完整且非 unknown、所有对外字符串脱敏且作用域 ID 校验、completed 带 exception 归 pending、共享夹具往返。
- Rust 集成测试（`src-tauri/tests/pa_sync_contract.rs`，2 个，假 node 脚本）：sequence=150 时请求 `history after=50` 并关联尾部租约、窗口缺口与脱敏；空输出 fail-closed 为 `PA_OUTPUT_EMPTY`。
- `lib.rs::pa_ipc`（2 个，含新增断言）：`pa_get_sync_status` 仅发 `brief` + `history`、二次脱敏不含 token/email/路径、`PA_OUTPUT_MALFORMED` 拒绝畸形 brief；非主窗口拒绝数组更新为 18 个命令。
- 前端测试：`src/ipc/paSync.contract.test.ts`（4 个）；`tests/pa-sync-notifications.test.tsx`（14 个，同步卡片/坏字段降级/空加载离线错误重试、通知派生与作用域隔离、抽屉状态与忽略、懒加载与只读命令断言、无系统通知 API 调用）；`src/store/workbenchStore.test.ts`（新增通知开关用例）；更新 `tests/pa-reconciliation-view.test.tsx`、`tests/fixtures/viewFixtures.ts`、`tests/smoke/views-smoke.test.tsx`、`src/ipc/client.test.ts`。
- **红→绿变异探针（临时修改后已恢复，无残留）**：
  1. **Rust 租约信任探针**：临时将 `pa_sync.rs` 的 `let leases_trusted = tail_consistent && !brief_stale;` 改为 `let leases_trusted = true;` → `cargo test --lib pa_sync` rc=101：`7 passed; 1 failed`（`stale_or_short_history_never_produces_a_known_lease` 断言 `left: "known", right: "unknown"`）；恢复后同命令 `8 passed; 0 failed` rc=0。
  2. **通知作用域过滤探针**：临时将 `notifications.ts::filterNotificationsForScope` 改为直接返回全部通知 → `vitest run tests/pa-sync-notifications.test.tsx` rc=1：`2 failed | 12 passed`（纯作用域过滤测试与抽屉集成测试均在「proj-a 下不应出现 task-b」断言失败）；恢复后同文件 `14 passed` rc=0。
  3. **前端枚举 fail-closed 探针**：临时将 `paSyncModel.ts::normalizeReconciliationState` 改为直接透传 `value as PaSyncReconciliationState` → 同测试文件 rc=1：`2 failed | 12 passed`（坏字段测试断言渲染 `unknown` 却得到 `invented-state`；`readSyncSnapshot` 断言 `expected 'invented-state' to be 'unknown'`）；恢复后 `14 passed` rc=0。

### 门禁命令与实测结果

（以下为最终提交前实测；退出码为真实退出码。）

| 命令 | 退出码 | 结果 |
|---|---|---|
| `pnpm --dir apps/desktop install --frozen-lockfile --prefer-offline` | 0 | 依赖安装完成（实现前基线） |
| `pnpm --dir apps/desktop run typecheck` | 0 | `tsc --noEmit` 通过 |
| `pnpm --dir apps/desktop run lint` | 0 | `eslint .` 通过 |
| `pnpm --dir apps/desktop run test` | 0 | 42 个测试文件通过 / 1 skipped（43）；356 passed / 2 skipped（358） |
| `pnpm --dir apps/desktop run build:web` | 0 | Vite 生产构建通过（121 modules transformed） |
| `cargo fmt --manifest-path apps/desktop/src-tauri/Cargo.toml --all -- --check` | 0 | Rust 格式检查通过 |
| `RUST_TEST_THREADS=1 cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml` | 0 | 325 passed / 1 ignored（lib 193 passed / 1 ignored，含 `pa_sync` 8 个与 `pa_ipc` 2 个；集成测试含 `pa_sync_contract` 2 个） |
| `git diff --check` | 0 | 无空白错误 |
| `python -I -B scripts/check_pr.py` | 见回执 | 提交后在干净树复跑 |
| `python -I -B .agents/skills/oss-hygiene-check/scripts/check_oss_hygiene.py . --require-root-governance` | 见回执 | 提交后复跑 |

## 6. 已知缺口与未验证项

- **真实 PA 守护进程/health 端点不存在**：本切片只读派生自 `brief` + 最新 `history` 窗口，无法验证真实 PA 运行时 daemon 状态或事件推送；真实 PA CLI 行为由假 node 夹具与既有 `pa_client_contract` 覆盖，未连接真实 PA 数据库。
- **真实 GUI 未验证**：本环境未启动可见桌面窗口或 Tauri 壳（遵守零弹窗约束）；抽屉与同步卡片的验证来自 jsdom 组件/集成测试与 `build:web`，`dist` 产物未在真实 WebView 中目视检查。
- **历史窗口限制**：仅读取最新 100 条 history；更早的租约证据不读取并按 `unknown`/`history_window_truncated` 披露；不支持分页回溯或 daemon 轮询。
- **通知仅为抽屉内派生态**：无系统通知、托盘徽标、后台推送或已读持久化；忽略/选中状态仅存组件内存，scope 切换或关闭抽屉后重置。
- **PA 同步数据为全局只读快照**：查询缓存不按项目作用域隔离（与既有 PA brief/projects 一致）；作用域隔离通过派生态过滤与本地 UI 状态重置实现，而非按项目裁剪 PA 请求。
- **通知计数为当前可见项数量**：抽屉未打开时 `pa_get_sync_status` 不请求，顶部按钮计数仅基于已缓存/已加载的只读源与全局错误，不额外拉取数据。
