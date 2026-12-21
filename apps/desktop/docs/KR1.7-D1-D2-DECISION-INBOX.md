# KR1.7 D1 / D2 决策收件箱与可追溯决定

本切片对应 HQ 主线 P1-G（KR1.7）：
- **D1 决策收件箱**：只读统一视图，聚合多来源待本人判断项，按保守分隔（bucket）、阻塞状态与优先级排序；缺失、失联、不可达、未知、矛盾、重复、孤儿与项目不匹配一律 fail-closed，并进入 `exceptions`。
- **D2 可追溯、可撤回、不扩大权限的决定**：append-only 决策记录 + 独立 append-only 状态事件（撤回 / 消耗 / 过期），重放保留历史；命中矩阵严格判定可沿用、需再问用户或阻断；审批（approval）与验收（acceptance）分离；PA 派生、Rust 只读 IPC 二次校验、Desktop 渲染前再校验。

## 1. 数据契约（`pa-decision-inbox/v1`）

顶层字段：`schema`、`origin`、`scopeProjectId`、`items`、`decisions`、`matches`、`counts`、`exceptions`，两侧校验器均要求精确键集合。

- `origin`: `synthetic | real | mixed | unknown`，必须与记录存在性一致（`unknown` 仅允许在无任何记录时出现）。
- `scopeProjectId`: `null` 或非空 key；非空时所有记录 `projectId` 必须一致，否则进入 `cross_project_record`。
- `items`（D1）: `id, projectId, source(orca|personal_agent|software_factory), kind(approval_request|blocker|confirmation_request|routine_request), bucket, title, owner, object, purpose, scope[], expiresAt, conditions[], blocking, blocked, priority(high|medium|low), locator, basis, decisionId, decisionStatus(active|revoked|expired|rejected|consumed|unknown|null), reachability(reachable|unknown|missing|unreachable), state(pending|unknown|missing|unreachable), recordedAt, changedAt, synthetic`。
- `decisions`（D2）: `id, projectId, source(user_explicit|long_term_authorization|supervisor_delegation|rejection), sourceKey, object, purpose, scope[], environment(local|production), permissions[], risk(low|medium|high), expiresAt, conditions[], oneTime, status(active|revoked|expired|rejected|consumed), approvalState(pending|approved|rejected), acceptanceState(pending|accepted|rejected), createdAt, updatedAt, revokedAt, consumedAt, reason, blocked, synthetic`。
- `matches`: `requestId, decisionId, outcome, reusable, action(reuse|ask_user|block), reason, request{object,purpose,scope[],environment,permissions[],risk,conditionsSatisfied[],requestedAt}`。
- `counts`: 23 个非负整数字段（`items/mustUserDecide/awaitUserConfirmation/autonomous/blocking/blocked/pending/unknown/missing/unreachable/high/medium/low/decisions/activeDecisions/revokedDecisions/expiredDecisions/rejectedDecisions/consumedDecisions/matches/reusableMatches/askUserMatches/blockedMatches`），必须由条目/决定/匹配复算一致。
- `exceptions`: `kind(invalid_record|duplicate_id|duplicate_decision|orphan_reference|project_mismatch|cross_project_record|contradictory_record), identity, message`。

时间字段统一严格 RFC3339 日历校验：拒绝非法日期（如 `2026-02-30`）、非法月份/时分秒、越界时区偏移（>23:59）与非 1–3 位小数。

## 2. D1 聚合、分组与 fail-closed

- 来源去重：`(source, sourceKey)` 重复的后续记录进入 `duplicate_decision`，不参与计数。
- 分流：`approval_request` / `blocker` → `must_user_decide`；`confirmation_request` → `await_user_confirmation`；`routine_request` → `autonomous`（常规项不打扰本人）。bucket 与 kind 不一致视为非法。
- `state` 由 `reachability` 映射：`reachable → pending`，`unknown → unknown`，`missing → missing`，`unreachable → unreachable`。
- 阻塞：`blocked = blocking || state != pending || (decisionId != null && decisionStatus != "active")`。任何未知/失联/不可达均按 `blocked=true`。
- 排序：bucket → blocked（阻塞在前）→ priority（high → low）→ id。
- 关联：`decisionId` 必须存在且同项目；关联决定 blocked 或项目不匹配时，条目的 `decisionStatus` 强制为 `unknown` 且 `blocked=true`；无关联时 `decisionStatus=null`。
- locator：只允许安全文本 locator（`synthetic://...` 等白名单字符集，不含 `..`）；拒绝 `https://`、`javascript:`、`data:` 等。UI 以纯文本 `<code>` 展示，不渲染链接或 HTML，不调用 `dangerouslySetInnerHTML` / `window.open`。
- basis：只读展开（“查看决定依据”按钮），缺失时显示“无决定依据（未知，不得视为已授权）”。
- 空态：显示“空态不代表已批准任何决定”，不是绿色通过态。
- 异常隔离：非法/矛盾/重复/孤儿/跨项目记录进入 `exceptions` 并被忽略；其余合法记录仍可展示，但异常不被静默吞掉。

## 3. D2 append-only 记录与状态事件重放

- 写记录类型：`decisionRecord`、`decisionRequest`、`inboxItem` 与独立状态事件 `decisionRevocation`、`decisionConsumption`、`decisionExpiry`。
- Store 写入边界：校验 schema；同一决定最多一个状态事件；事件 `revokedAt/consumedAt/expiredAt` 必须合法且不早于决定 `createdAt`；`decisionRevoke` / `decisionConsume` / `decisionExpire` 引用不存在的决定返回 `unknown_decision`；非法结构返回 `invalid_decision`；未知写 op 返回 `invalid_input`。
- 重放：`deriveDecisionInbox` 读取全部记录，按事件生成状态的 `revokedAt/consumedAt/expiredAt/reason/updatedAt`，原始 `decisionRecord` 与各类事件记录永久保留，不原地改写历史。多个状态事件或矛盾记录标为 blocked 并进入 `contradictory_record`。
- 状态与审批/验收不变量：
  - `source=="rejection"` ⇔ `status=="rejected"`；
  - `approvalState=="rejected"` ⇔ `status=="rejected"`；
  - `acceptanceState!="pending"` ⇒ `approvalState=="approved"`（批准不能冒充验收，验收不能先于批准）；
  - `revoked` 必须有 `revokedAt` 与 `reason` 且不得有 `consumedAt`；`consumed` 必须有 `consumedAt` 且不得有 `revokedAt`；`expired` 必须带非未来过期时间且不得有撤回/消耗时间；`active` 不得带 `revokedAt/consumedAt`。
- 写入命令（PA CLI）：`decisionRecord`、`decisionRevoke`、`decisionConsume`、`decisionExpire`、`decisionRequest`、`inboxItem`；只读视图命令 `decisionInbox`。

## 4. 命中矩阵（`evaluateDecisionMatch`，14 结果）

判定顺序（先命中先返回）：

1. 决定或请求上下文非法 / 决定 `blocked` → `unknown`，`action=block`，`reusable=false`
2. `source=="rejection"` 或 `status=="rejected"` → `rejected`
3. `status=="revoked"` → `revoked`
4. `status=="consumed"` 或 `oneTime && consumedAt!=null` → `one_time_consumed`
5. `status=="expired"` → `expired`
6. `expiresAt != null` 且 `requestedAt >= expiresAt` → `expired`
7. `approvalState != "approved"` → `not_approved`
8. 对象不一致 → `object_mismatch`
9. 用途不一致 → `purpose_mismatch`
10. 环境不一致 → `environment_mismatch`
11. 请求 `scope` 超出决定 `scope` → `scope_expanded`（不扩大权限）
12. 请求 `permissions` 超出决定 `permissions` → `permission_mismatch`
13. 请求 `risk` 高于决定 `risk` → `risk_exceeded`
14. 决定的任一 `condition` 未被请求满足 → `condition_unmet`
15. 全部通过 → `reuse`

动作映射：仅 `reuse` → `action="reuse", reusable=true`；`unknown` → `action="block", reusable=false`；其余 12 项 → `action="ask_user", reusable=false`（过期、消耗、撤回、拒绝、范围/权限/风险/条件不满足都必须重新问用户，不得自动沿用）。

## 5. IPC 与双重二次校验

- PA TypeScript：`apps/personal-agent/src/decision-inbox.ts`（纯派生、无时钟/无 I/O/无网络）+ `store.ts` + `commands.ts` + `cli.ts` 错误码 `invalid_decision` / `unknown_decision`。
- Rust 只读 op：`PaReadOnlyOp::DecisionInbox`（`{"op":"decisionInbox"}`），加入 `PA_READ_ONLY_OPS` 与错误码白名单；`validate_decision_inbox_response` 做精确键、枚举、交叉不变量、23 项 counts 复算、origin/数据一致性、match outcome 与期望矩阵一致、scopeProjectId 强制、重复 id/sourceKey 拒绝，随后 `sanitize_json`；错误统一 `PaError::OutputMalformed`。
- Tauri IPC：`pa_decision_inbox` 命令带 `MainWindowGuard`（仅主窗口），注册于 `generate_handler!`；非主窗口外全部拒绝。
- Desktop：`PaDecisionInboxDto` 类型、`paGetDecisionInbox()`、`usePaDecisionInboxQuery`、`inbox` 导航分区与 `DecisionInboxView`（渲染前 `readDecisionInbox` fail-closed 二次校验；非法 payload 进入 `pa-decision-inbox-invalid` 错误态并可重试，不渲染部分数据）。`pa_decision_inbox` 位于只读命令，不在 `MUTATION_IPC_COMMANDS` 中。

## 6. 验收场景映射

| 验收点 | 实现位置 | 测试 |
| --- | --- | --- |
| 多来源待决定项聚合与三组分组 | `deriveDecisionInbox`、`DecisionInboxView` | PA `decision-inbox.test.ts`；Desktop `decision-inbox.test.tsx` |
| 常规项分流 `autonomous` | `bucketForInboxKind` | 两侧测试 |
| 按 bucket/blocked/priority 排序 | `deriveDecisionInbox` 排序段 | PA 测试 |
| 未知/缺失/失联/不可达 fail-closed 且 blocked | `stateForInboxReachability`、derive 阻塞规则 | PA + Desktop |
| locator 安全文本、不渲染链接/HTML | `isSafeLocator`（PA/Rust/TS） | `querySelector("a")`/`[href]` 为 null；源码禁 HTML sink |
| 空态非假绿 | `DecisionInboxView` empty 分支 | Desktop 空态测试 |
| 异常/重复/孤儿/项目不匹配/跨项目入 `exceptions` | `deriveDecisionInbox`、store scope 过滤 | PA 测试 |
| 可溯源 `decisionId` + 查看决定依据 | `ItemCard` basis 展开 | Desktop basis 测试 |
| append-only 决策记录与独立状态事件重放 | `store.ts` 写 op + 派生 | PA store/CLI 持久化测试 |
| 撤回/消耗/过期不破坏历史，更新状态可见 | `deriveDecisionInbox` 事件重放 | PA + Desktop 状态标签 |
| 命中矩阵 14 结果与不扩大权限 | `evaluateDecisionMatch`（PA/Rust/TS 同序） | PA 全矩阵测试；Rust 变异测试；Desktop 篡改测试 |
| approval 与 acceptance 分离 | schema 不变量 + UI 独立标签 | PA/Rust/TS 全链拒绝“验收冒充批准” |
| 严格 RFC3339 日历校验 | 三端 `parseStrictTimestampMillis` | 非法日历/越界 offset 测试 |
| 非法 payload fail-closed 不渲染部分数据并重试 | `readDecisionInbox` | Desktop 26 项变异 payload + 1 项重试恢复测试（共 27 项非法 payload 用例） |
| 主窗口守卫 IPC | `MainWindowGuard` + 注册测试 | Rust lib 测试 |

## 7. 验证命令与结果

在 `apps/personal-agent`：
- `node --test tests/*.test.ts` → 155 pass / 0 fail（其中 `tests/decision-inbox.test.ts` 7 pass）。
- `pnpm --dir apps/personal-agent run typecheck` → exit 0。

在 `apps/desktop`：
- `pnpm --dir apps/desktop run typecheck` → exit 0。
- `pnpm --dir apps/desktop run lint` → exit 0（仅既有的 `PaGoalPanels.tsx` react-refresh warning）。
- `pnpm --dir apps/desktop exec vitest run` → 48 test files passed / 1 skipped；443 tests passed / 2 skipped（含 `tests/decision-inbox.test.tsx` 11 pass）。
- `pnpm --dir apps/desktop run build:web` → 成功（`dist/assets/index-*.js` 521.83 kB）。

在 `apps/desktop/src-tauri`：
- `RUST_TEST_THREADS=1 cargo test --offline --lib` → 204 passed / 0 failed / 1 ignored。
- Rust `decision_inbox_validator_accepts_documented_shape_and_fails_closed` 覆盖 31 项 mutation fail-closed 断言 + 1 条合法基准校验 + 空 inbox 与 mixed origin 合法用例。
- `RUST_TEST_THREADS=1 cargo test --offline`（全量含集成测试与 doc-tests）→ 全部通过（记录见仓库外报告）。
- `cargo fmt --all -- --check` → exit 0。

仓库外红→绿变异探针（≥3）的日志与恢复哈希保存在仓库外证据目录（`report.md` 与 `probes/`，不写入仓库）。

## 8. 局限与未验证项

- 仅使用合成夹具与离线测试；未连接真实 Orca / Personal Agent / Software Factory 平台，不包含真实决定数据。
- 未启动真实 Tauri 可见窗口，未做桌面截图/输入注入/真机验证。
- 未进行人工验收；运行时模型口径记为 `unknown`（configured 为 `opendesign-ds/deepseek-v4.1-flash`）。
- 运行态 `scopeProjectId` 局限（P2-1，后续项）：按项目过滤的 `scopeProjectId` 仅在 PA 纯函数 `deriveDecisionInbox(inputs, { scopeProjectId })` 选项可触发；CLI `decisionInbox` 不接收 scope 参数，Rust/Desktop 运行态始终传 `null`，因此页面当前无法触发 `cross_project_record`（跨项目引用仍按 `project_mismatch` 阻断并进入 `exceptions`）。本切片不改代码，留作后续只读 scope 过滤扩展项。
- 本切片仅本地提交，不 push、不建 PR、不合并；未触碰冻结验收 manifest、CI 工作流、治理脚本或其他 apps。
