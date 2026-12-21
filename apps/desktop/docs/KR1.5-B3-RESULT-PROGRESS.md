# KR1.5 B3 — 按结果看进度（PA + Desktop）

## 1. 范围与数据链

本切片只新增只读链路，不修改 B1 经营首页与 B2 目标树的既有契约：

- `apps/personal-agent/src/outcome-progress.ts`：纯函数 `deriveOutcomeProgress(inputs, options)`，输出 schema `pa-outcome-progress/v1`。
- `apps/personal-agent/src/store.ts` / `commands.ts`：append-only 写记录 `workOrder` / `outcomeItem` / `outcomeEvidence` / `outcomeVerification`，以及只读 op `outcomeProgress`。
- `apps/desktop/src-tauri/src/pa_client.rs` / `lib.rs`：只读 IPC 命令 `pa_outcome_progress`，响应经过严格 `validate_outcome_progress_response` 校验并脱敏。
- `apps/desktop/src/ipc/dto.ts`、`commands.ts`、`client.ts`、`views/hooks/useRegisteredSources.ts`：DTO、命令契约、`paGetOutcomeProgress` 与 `usePaOutcomeProgressQuery`。
- `apps/desktop/src/views/OutcomeProgressView.tsx`：渲染前再次执行 `readOutcomeProgress` fail-closed 校验；卡片同时出现在总览（`overview-outcome-progress`）与项目与流水线（`projects-outcome-progress`）视图。

## 2. 四阶段定义（相互独立）

| 阶段 | id | 计入分子的条件 |
|---|---|---|
| 已接手 | `accepted` | 验收项已指派 `owner` 且记录 `acceptedAt` |
| 开发进度 | `development` | 关联工单状态为 `closed`（仅代表开发完成） |
| 验收进度 | `acceptance` | 最新复验 attempt 为 `passed` 且有效机器证据状态为 `valid`；工单关闭不替代验收通过 |
| 最终结果 | `final` | 仅当前三阶段均等于分母、无阻断/异常/空项、无重新打开项时为 `passed` |

- 缺少机器证据、截图/人工说明、真机未测、证据失效、复验失败都保留在分母内，仅不计入分子。
- 每阶段均带 `numerator`、`denominator`、`evidenceStatus`、`evidenceLabel`、`evidenceCounts` 与 `changedAt`（来自输入记录，不读取墙钟）。
- 验收项级别展示工单状态、开发是否计入、验收状态、证据状态、最新复验轮次、重开次数与最近重开时间。

## 3. 证据状态与固定标签

证据状态：`valid` 有效、`missing` 缺失、`expired` 已失效、`untested` 未测、`failed` 未通过、`unreachable` 不可达、`unknown` 未知。阶段证据状态按最差严重度聚合：`valid < missing < untested < expired < failed < unreachable < unknown`。

验收状态：`pending` 待验收、`passed` 通过、`reopened` 已重新打开（待复验）。
最终结论：`passed` 通过、`pending` 进行中（未全部验收通过）、`reopened` 已重新打开（复验失败待处理）、`unknown` 未知（数据不可信，不判通过）。

## 4. 复验失败重开规则

- 同一验收项的复验 attempt 必须唯一且递增；最新 attempt 为 `failed` 时把验收状态置为 `reopened`，保留 `reopenCount`、`lastReopenedAt` 与逐条 `reopens`，并写入全局 `reopenHistory`。
- 后续复验 `passed` 且证据有效可恢复 `passed`，但历史 `reopenHistory` 不删除。
- 复验失败项的最终结论为 `reopened`，不会显示为通过；也不会因工单关闭而变成 `passed`。

## 5. Fail-closed 规则

PA 派生与 Desktop 渲染（以及 Rust 响应校验）覆盖以下异常并保持保守结论：

- 输入记录非法、id 重复、孤儿引用、项目不匹配、跨项目记录、重复 attempt、不可达证据进入 `exceptions`；相关项 `blocked=true` 且不计入验收通过。
- 存在 `exceptions`、`blocked` 项或验收项为空时，最终结论必须为 `unknown`，不判通过。
- Desktop `readOutcomeProgress` 拒绝：schema 不符、阶段缺失/顺序错误/标签不符、`evidenceCounts` 求和或分布与验收项不一致、计数交叉不一致、阶段 `verdict` 与最终结果矛盾、`passed` 与失效/阻断证据矛盾、重开历史与项不一致、未知异常类型等；不合法时显示 `fail-closed` 提示与重试按钮，不渲染部分或伪造数据。

## 6. 未验证项（如实披露）

- 未启动真实可见的 Tauri 窗口做人工走查；桌面 UI 仅通过 Vitest/jsdom 与截图无关的 DOM 断言验证。
- 未用真实生产数据做端到端验证；测试与夹具均为隔离合成数据（`origin: "synthetic"`）。
- 未连接真实设备或真机执行验证；`real_device` 证据仅以合成记录覆盖 `untested` / `valid` 分支。
- 运行时模型归属在本切片内为 `unknown`（未由本次执行记录提供可核验的运行时模型回执）。
- 未执行真实网络写入、未触发任何外部平台动作。
