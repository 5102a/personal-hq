# KR1.7 D3 按变化汇报（Change Briefing）

本切片对应 HQ 主线 P1-I（KR1.7）D3：**相同条件下两次简报，只汇报“变化”**——新增成果、发生字段变化的项、以及仍未解除的阻塞持续项；未变化项不重复汇报。所有内容只读，默认不发送任何外部消息。

## 1. 数据契约（`pa-change-briefing/v1`）

顶层精确键：`schema`、`origin`、`originEvidence`、`scopeProjectId`、`blocked`、`briefings`、`sources`、`events`、`dedupe`、`externalSend`、`counts`、`exceptions`。

- `origin`: `synthetic | real | mixed | unknown`（未阻断视图统计已解析并输出的来源/事件/简报记录；阻断视图可保留阻断前已解析记录的计数）。
- `originEvidence`: `{syntheticRecords, realRecords}`（非负整数）。每条 `sources/events/briefings` 记录携带 `synthetic: boolean`。对未阻断视图，Rust/Desktop 二次校验逐条重数 `synthetic` 标记，要求证据计数与精确数量一致，并复算 `origin`：均为 0 → `unknown`；仅 real=0 → `synthetic`；仅 synthetic=0 → `real`；否则 `mixed`。阻断视图记录数组为空，二次校验至少要求计数非负且 `origin` 与证据分布一致。篡改 `origin`、证据计数或记录标记即 fail-closed。
- `scopeProjectId`: `null` 或 key；未阻断视图的不变量：非空记录（`sources/events/briefings`）时 `scopeProjectId` 必须等于唯一 `projectId`；空记录时 `scopeProjectId` 必须为 `null`（显式空范围归一为 `null`）。显式范围下其他项目记录触发 `cross_project_record` 阻断；未显式且出现多项目同样阻断；单项目时自动推导为该项目。
- `sources`（append-only 简报来源）: `id, projectId, kind(outcome|deliverable|acceptance|blocker), title, locator, introducedAt, contentSha256, synthetic`。`contentSha256 = SHA256(JSON.stringify([id, projectId, kind, title, locator, introducedAt]))`。
- `events`（append-only 事件）: `id, projectId, dedupeKey, sourceId, sequence, previousEventId, previousEventSha256, status(active|completed|withdrawn|invalidated|reopened|open|resolved), summary, owner, severity(low|medium|high|critical), observedAt, contentSha256, synthetic`。`contentSha256 = SHA256(JSON.stringify([projectId, dedupeKey, sourceId, sequence, previousEventId, previousEventSha256, status, summary, owner, severity, observedAt]))`。
- `briefings`（一次生成的结果）: `id, projectId, audience, windowStart, asOf, filters[], sequence, conditionKey, baseline{items,blockers}, entries[], summary{newCount,changedCount,persistentBlockerCount,unchangedCount}, synthetic`。`conditionKey = SHA256(JSON.stringify([projectId, audience, windowStart, filters]))`；`windowStart < asOf`；`sequence` 从 1 连续递增；同项目所有简报 `conditionKey` 必须一致；`asOf` 严格递增。
- `entries[]`: `entryType(new|changed|persistent_blocker), sourceKind, sourceId, sourceTitle, sourceLocator, sourceSha256, owner, occurredAt, before, after, eventRefs[], changeKinds[], firstSeenAt, durationMs`。
  - `firstSeenAt`/`durationMs` 仅对 `entryType=persistent_blocker` 非空（`durationMs = asOf - 首事件时间`）；`new` 与 `changed`（包括已解除或状态变化的 blocker）两者恒为 `null`，不得继续宣称“已持续”。
  - `before`/`after` 快照：`eventId, sequence, status, summary, owner, severity, observedAt`。
  - `eventRefs[]`: `eventId, sequence, contentSha256, observedAt`。
  - `changeKinds`: `status_changed | summary_changed | owner_changed | severity_worsened | severity_improved`。
- `dedupe[]`: `dedupeKey, canonicalEventId, rawEventIds[], duplicateEventIds[], eventCount, duplicateCount, firstSeenAt, lastSeenAt, coveredByBriefingId, coveredBySequence`。
- `externalSend`: `status(not_requested|awaiting_separate_authorization|rejected), sent(恒为 false), localViewIsNotAuthorization(恒为 true), approvalIsNotAcceptance(恒为 true), requestId, briefingId, request{object,purpose,scope[],environment,permissions[],risk,conditionsSatisfied[],requestedAt}, decisionId, decisionSource, decisionStatus, approvalState, acceptanceState, matchOutcome, matchAction`。
  - 外发请求存在时 `requestId` 必须非空；`sent=false` 时 `acceptanceState` 不得为 `accepted`（PA 遇此情况以 `contradictory_record` 阻断；Rust/Desktop 拒绝）。
  - **不存在 `authorized_not_sent` 状态**：D3 是无外发通道的只读视图，不携带可验证的单独外发授权证明；决策匹配仅作审计参考，绝不宣称“已获授权”。
- `counts`: `briefings, sources, rawEvents, uniqueEvents, duplicateEvents, dedupeKeys, coveredDedupeKeys, newEntries, changedEntries, persistentBlockerEntries, exceptions`（必须由记录复算一致；阻断态全 0）。
- `exceptions[]`: `kind, identity, message`。

时间字段统一严格 RFC3339 日历校验（拒绝非法日期/越界偏移/非 1–3 位小数）；所有时长由记录时间显式推导，不读墙钟。

## 2. 派生规则

1. **事件链**：同 `dedupeKey` 的后续事件若 `contentSha256` 相同则为重复事件（只计入去重账本，不进入事件链，不重复汇报）；若哈希不同则 `conflicting_event` 整视图阻断。每个来源按规范事件（首次出现）`sequence` 从 1 连续、`previousEventId/previousEventSha256` 精确衔接、`observedAt` 不回退。
2. **快照**：对每份简报，来源必须已有首事件且首事件 `observedAt <= asOf`；取 `observedAt <= asOf`（且不早于 `windowStart`）的最新规范事件作为该简报的状态；后续简报缺失此前已有来源的状态视为 `missing_previous_state`。
3. **基线（首份简报）**：只输出未解除的 `open` 阻塞为 `persistent_blocker`（`before=null`，`firstSeenAt=首事件时间`，`durationMs = asOf - 首事件时间`）。
4. **后续简报**：
   - 之前不存在、现在出现 → `new`（若为 open 阻塞同样按新增处理；`firstSeenAt=null`、`durationMs=null`，不得声称已持续）。
   - 之前存在且 `status/summary/owner/severity` 任一变化 → `changed`，带 `changeKinds` 与 `before/after`，`eventRefs=[before, after]`；已解除/变化的阻塞同样不计算持续时长（`firstSeenAt=null`、`durationMs=null`）。
   - 前后均为 `open` 阻塞且四字段相同 → `persistent_blocker`，仅此类型保留 `firstSeenAt=首事件时间` 与 `durationMs = asOf - 首事件时间`；**计入 `persistentBlockerCount`，不计入 `unchangedCount`**。
   - 其他四字段完全相同 → 仅计入 `unchangedCount`，不输出条目。
5. **排序**：`entryType` 顺序 `new → changed → persistent_blocker`，再按 `sourceId` 字典序。`summary` 四桶互相独立。
6. **去重覆盖**：`coveredByBriefingId/coveredBySequence` 取首个在 `entries[].eventRefs` 中引用该去重键的简报。
7. **阻断语义**：任何矛盾/缺失/篡改/跨项目/条件不一致/孤儿外发引用等异常 → `blocked=true`，`briefings/sources/events/dedupe` 为空，`externalSend=null`，`counts` 全 0，`exceptions` 非空且只展示原因，不渲染任何条目。
8. **外发 fail-closed**：始终 `sent=false`、`localViewIsNotAuthorization=true`、`approvalIsNotAcceptance=true`；无请求时 `status=not_requested`；有请求但未绑定决定时 `awaiting_separate_authorization` 且 `matchAction=ask_user`；绑定决定时复用 `deriveDecisionInbox`/`evaluateDecisionMatch` 评估，但 D3 只读视图永不宣称已授权：
   - 仅 `user_explicit` 且全条件匹配的 `reuse`：保留 `matchOutcome=reuse`、`matchAction=reuse` 作为审计参考，`status` 仍为 `awaiting_separate_authorization`（等待真正可验证的单独外发授权/发送通道）。
   - `not_approved`：`awaiting_separate_authorization` + `matchAction=ask_user`。
   - `rejection` 来源或 `decisionStatus=rejected`：`matchOutcome=rejected`、`matchAction=ask_user`、`status=rejected`；`revoked`/`expired`/`one_time_consumed` 及字段/条件不匹配映射为 `rejected`。
   - 非 `user_explicit` 的普通长期授权/上级委派（匹配或未匹配）按 fail-closed 映射为 `matchOutcome=unknown`、`matchAction=block`、`status=awaiting_separate_authorization`；但其已撤回/过期/已消耗/拒绝语义优先映射为 `rejected`。
   - `acceptanceState=accepted` 与 `sent=false` 矛盾，PA 以 `contradictory_record` 阻断，Rust/Desktop 拒绝；`request` 存在时 `requestId` 必须非空。
   - Rust/Desktop 对上述映射、`decisionSource=rejection ↔ decisionStatus=rejected ↔ approvalState=rejected` 一致性、状态枚举（禁止 `authorized_not_sent`）做对称校验；任何自洽伪造的“已授权”载荷均 fail-closed。本地查看、决策匹配与批准决定均不代表已授权、已发送或已验收。

## 3. 存储与命令

- PA append-only 记录：`briefingSource`、`briefingEvent`、`briefingRun`、`briefingSendRequest`（写入边界校验哈希、事件链/去重冲突、简报条件与序列、`asOf` 递增、外发引用存在性；非法返回 `invalid_briefing`，决定缺失返回 `unknown_decision`）。
- 只读命令：`{"op":"changeBriefing"}` → `store.changeBriefing()`；命令白名单与 CLI 已知错误码同步。

## 4. 三层校验

1. **PA 纯函数派生** `apps/personal-agent/src/change-briefing.ts`：同步校验来源/事件/简报/外发记录并重算全部派生值。
2. **Rust IPC 二次校验** `apps/desktop/src-tauri/src/change_briefing.rs`：`pa_change_briefing` 只读命令，`MainWindowGuard` 守卫；完整复刻哈希/链/快照/条目/持续时长/去重覆盖/计数/按记录 `synthetic` 重数 `originEvidence` 并复算 `origin`/范围不变量/外发语义与拒绝映射；任何不一致映射为 malformed 错误；随后 `sanitize_json` 脱敏。
3. **Desktop 渲染前校验** `apps/desktop/src/views/changeBriefingModel.ts`：`readChangeBriefing` 同样复算全部派生字段（含逐记录 `synthetic` 计数与 `origin` 复算、`scopeProjectId` 与记录一致性、仅 `persistent_blocker` 持续时长、外发拒绝/接受状态不变量），失败渲染 `pa-change-briefing-invalid` 冻结态，不展示部分条目或伪造授权。

## 5. UI 只读展示（`ChangeBriefingView`）

- 导航新分区「按变化汇报」（`briefing`，`KR1.7 D3`），只调用只读命令 `pa_change_briefing`。
- 展示来源/项目范围/计数、简报列表（基线、摘要、条目）、条目的前后快照与字段变化、去重账本与覆盖、异常列表；仅 `persistent_blocker` 条目显示“首次阻塞时间/已持续”，新增或已解除/变化的阻塞明确提示不再标记持续时长。
- 外发区域固定提示“仅本地查看，不代表外发授权；决策匹配仅供参考，不代表已获单独授权；批准决定也不等于完成验收；未经单独授权不会发送任何内容”，不以任何控件触发发送。
- 空态/阻断态/错误态/非法态均不伪造通过或授权。

## 6. 验证缺口与待人工确认

- 合成数据覆盖：两次简报增量（新增成果 + 未解除阻塞持续项 + 未变化项不重复）、重复事件去重、字段变化与解除阻塞（不再标记持续时长）、条件/序列/asOf 阻断、哈希篡改阻断、跨项目/孤儿外发阻断、外发 fail-closed 矩阵（含伪造 `authorized_not_sent`、`acceptanceState=accepted`、`requestId=null`、拒绝/撤回/过期/消耗映射）、时区偏移、`originEvidence` 与范围不变量。
- 真实 Tauri 可见窗口、真实平台/真实外发通道、真机与人工验收不在本离线切片内（`pending_user`）；D3 不携带可验证的外发授权证明，`authorized_not_sent` 已被禁止；运行时模型未由本切片单独取证。
