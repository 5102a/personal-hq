# KR1.4 F2 返工与复发恢复（只读代理）

## 范围

本切片在「交付验收」页内新增只读「返工与复发恢复」区域：失败的验收项退回原负责人并保留不可改写的原验收标准与失败样本；返工只能追加新版本；新版本必须重跑同一反例与相关回归并附机器证据才可判定通过；已通过项复发会重新打开并跟踪恢复；新需求只能追加新的标准修订，不能改写原始验收标准。数据链：

- `apps/personal-agent/src/rework-tracking.ts`：派生 `pa-rework-tracking/v1`、固定标签表、`computeStandardContentSha256` 与 `deriveReworkTracking`；
- `apps/personal-agent/src/store.ts` + `commands.ts`：append-only 记录写入 `acceptanceStandard` / `failedSample` / `reworkItem` / `reworkReturn` / `reworkVersion` / `reworkRetest` / `reworkRecurrence` 与只读 `acceptanceRework`；
- `apps/desktop/src-tauri/src/acceptance_rework.rs` + `pa_client.rs` + `lib.rs`：`PaReadOnlyOp::AcceptanceRework`、严格响应校验（含标准哈希重算与派生结果重算）、脱敏与 `pa_acceptance_rework` 命令；
- `apps/desktop/src/ipc/**`、`src/views/acceptanceReworkModel.ts`、`src/views/AcceptanceReworkView.tsx`、`src/views/DeliveryAcceptanceView.tsx`、`src/views/hooks/useRegisteredSources.ts`：DTO、只读客户端、查询钩子、渲染期 fail-closed 校验与页面嵌入。
- 本切片首版本将返工与复发恢复区域直接嵌入已有交付验收页（`DeliveryAcceptanceSection` 同时查询 `pa_delivery_acceptance` 与 `pa_acceptance_rework`），不新增导航项。

## 固定标签

- 返工项状态：`已退回原负责人（待返工）`（returned）、`返工后通过`（passed）、`已复发重新打开（待恢复）`（recurred）、`未知（数据不可信，不判通过）`（unknown）。
- 复发恢复状态：`未发生复发`（not_needed）、`已复发（尚未提交修复版本）`（recurred）、`复发后修复中（待复测通过）`（recovering）、`复发后已修复通过`（recovered）、`未知（数据不可信）`（unknown）。
- 最终返工结论：`通过（返工后全部达标）`（passed）、`存在待返工项（未通过）`（returned）、`存在复发未恢复项（未通过）`（recurred）、`未知（数据不可信，不判通过）`（unknown）。

## 数据模型与 append-only 写入

所有写入记录均为嵌套字段完整、引用必须在同一项目内可解析的 append-only 记录；Store 在写入前校验并拒绝非法记录（沿用已有错误码 `invalid_acceptance`，不新增 CLI 错误码）：

1. `acceptanceStandard`：`standardId`、`projectId`、`goalId`、`revision`、`previousRevision`、`previousSha256`、`title`、`acceptance`、`criteria`、`changeReason`、`contentSha256`、`decider`、`recordedAt`、`synthetic`。
   - 规范哈希 `contentSha256 = SHA-256(JSON.stringify([standardId, projectId, goalId, revision, previousRevision, previousSha256, title, acceptance, criteria]))`（UTF-8），写入时由 Store 复算校验，PA / Rust / 桌面渲染层三处一致重算。
   - 修订 1 必须 `previousRevision: null` 且 `previousSha256: null`；修订 N>1 必须指向同 `standardId` 的 N-1 且 `previousSha256` 等于前序 `contentSha256`。重复修订、断链、孤儿引用、跨项目引用、篡改哈希均被拒绝。
   - 新需求只能追加更高修订；原始修订 1 的内容与哈希不可改写，返工项绑定的原标准快照保持原修订不变。
2. `failedSample`：`id`、`projectId`、`counterexampleRef`、`failureSummary`、`evidenceRef`、`recordedAt`、`synthetic`；`evidenceRef` 仅允许 `synthetic://` 等已登记只读引用，不读取外部文件字节。
3. `reworkItem`：`id`、`projectId`、`goalId`、`standardId`、`standardRevision`、`standardSha256`、`sourceDeliverableId`、`sourceItemId`、`title`、`owner`、`failedSampleId`、`relatedRegressionRefs`、`openedAt`、`synthetic`；必须绑定同项目标准修订与失败样本，且相关回归引用列表非空、无重复。
4. `reworkReturn`：`id`、`itemId`、`returnNumber`、`reason`、`failedSampleId`、`standardId`、`standardRevision`、`standardSha256`、`owner`、`returnedBy`、`returnedAt`、`synthetic`；退回序号连续，必须绑定同一失败样本、原标准快照与原负责人。
5. `reworkVersion`：`id`、`itemId`、`projectId`、`owner`、`versionNumber`、`previousVersionId`、`artifactRef`、`evidenceRefs`、`submittedAt`、`synthetic`；版本号连续递增，首版 `previousVersionId: null`，后续版本必须指向上一个版本，且只能由原负责人提交。
6. `reworkRetest`：`id`、`itemId`、`versionId`、`attempt`、`counterexampleRef`、`counterexampleResult`、`regressionRuns`、`evidenceKind`、`evidenceStatus`、`evidenceRef`、`retestedAt`、`synthetic`；必须指向同项目同返工项的有效版本，尝试序号连续。
7. `reworkRecurrence`：`id`、`itemId`、`projectId`、`versionId`、`versionNumber`、`failedSampleId`、`counterexampleRef`、`recurrenceNumber`、`afterAttempt`、`description`、`detectedBy`、`detectedAt`、`synthetic`；必须指向同项目同返工项中已合格通过的版本与复测尝试，序号连续，且复发只能发生在合格通过之后。

只读操作 `acceptanceRework` 不写入任何状态，返回固定结构 `pa-rework-tracking/v1`：`schema`、`origin`、`scopeProjectId`、`standards`、`items`、`counts`、`finalResult`、`exceptions`。PA 读取不改变历史记录。

## 通过判定与 fail-closed 规则

1. 返工项的通过必须先有至少一次退回记录、非空原标准绑定与失败样本；绑定标准的 `standardId`/`revision`/`contentSha256`/`goalId`/`title`/`acceptance`/`criteria` 必须与标准修订表完全一致。
2. 每次复测必须重跑同一反例（`counterexampleRef` 等于失败样本的反例引用）且 `counterexampleResult: "passed"`；必须覆盖全部 `relatedRegressionRefs` 且每项 `result: "passed"`（缺失、多余重复或失败都不合格）。
3. 机器证据只认 `evidenceKind: "offline_test"` 或 `"real_device"` 且 `evidenceStatus: "valid"` 且 `evidenceRef` 为合法只读引用；`screenshot`、`manual`、缺失或失效证据不得作为通过依据，派生为 unknown/blocked 或未通过。
4. 返工项通过还要求：最新版本已通过最新复测（最新复测指向最新版本且合格）；若发生过复发，则最新版本号必须大于最近一次复发的版本号，且最新复测尝试号必须大于最近一次复发的 `afterAttempt`，否则维持 recurred / recovering。
5. 复发：复测合格通过后出现 `reworkRecurrence` 会把返工项重新打开（`reopenCount = failedRetestCount + recurrenceCount`），立即拖离 passed；恢复必须追加新版本（版本链延续）并完成新的合格复测。复发后尚未提交新版本为 `recurred`，已提交新版本但尚无合格复测为 `recovering`，新版本复测合格后为 `recovered`。
6. 任何结构性/引用性不一致（缺失/伪造样本、孤儿引用、跨项目引用、重复版本、版本链断裂、标准哈希或内容被篡改、标签与枚举不符、复测合格标记矛盾、复发未达标却声称 passed、计数/final 派生不一致）都由 PA 派生为 `blocked/unknown` 并附异常；最终结论在存在异常、无返工项或任一项 blocked 时固定为 `unknown`，`blocked: true`，绝不显示为通过。整体通过仅当全部返工项为 passed；否则若任一项 recurred 为 recurred，否则为 returned。
7. `counts` 精确覆盖 items/passed/returned/recurred/unknown/standards/returns/versions/retests/failedRetests/recurrences/reopened；`finalResult` 含 verdict、中文标签、numerator（passed 数）、denominator（返工项数）、blocked、reopenedCount，PA / Rust / TS 三处重算一致。
8. Rust 层（`acceptance_rework.rs`）：`validate_rework_tracking_response` 拒绝未知字段、非法枚举/标签/时间戳/哈希、标准链断裂或哈希不符、版本链/复测/复发矛盾、计数与最终结论派生不符、异常类型越界；`pa_client.rs` 仅将校验通过的响应脱敏后提交给前端，失败映射为 `OutputMalformed`。
9. 桌面渲染层（`acceptanceReworkModel.ts`）：同步重算标准规范 SHA-256（纯 JS SHA-256，保证与原标准改写/哈希篡改对拍）、校验所有精确键集合、引用一致性、版本/复测/复发序列、合格条件、恢复状态、计数与最终结论；任何不一致返回 `null`，`AcceptanceReworkView` 只显示 `pa-acceptance-rework-invalid` 错误块（含重试按钮），不渲染部分数据也不显示通过。数据来源 `origin` 聚合展示（synthetic / real / mixed / unknown），时间戳按 PA 原文展示不改写时区。

## 界面与只读命令

- 命令：`pa_acceptance_rework`（只读，不在 `MUTATION_IPC_COMMANDS`；Rust `PaReadOnlyOp::AcceptanceRework` → PA stdin `{"op":"acceptanceRework"}`；前端 `paGetAcceptanceRework()`；查询键 `pa-acceptance-rework`）。
- 页面：`AcceptanceReworkView` 嵌入 `DeliveryAcceptanceView`（位于交付验收卡片之后，交付验收处于 loading/error/invalid 时仍独立展示返工区域）；关键 testid：`pa-acceptance-rework-view`、`-invalid`、`-invalid-retry`、`-state`、`-origin`、`-counts`、`-final`、`-final-verdict`、`-standards`、`-standard-<standardId>-<revision>`、`-items`、`-item-<id>`、`-status-<id>`、`-recovery-<id>`、`-blocked-<id>`、`-standard-<itemId>`、`-sample-<itemId>`、`-history-<itemId>`、`-return-<itemId>-<n>`、`-version-<itemId>-<n>`、`-retest-<itemId>-<n>`、`-recurrence-<itemId>-<n>`、`-empty`、`-exceptions`、`-exception-<i>`。
- 本切片不提供任何写 UI：写入由 PA CLI 既有操作完成，桌面端仅只读展示；不读取或打开 `artifactRef` / `evidenceRef` 指向的外部文件或程序。

## 未验证项（pending_user）

- 未启动可见 Tauri 窗口，未做真实桌面捕获或输入验证；
- 未在外部程序中打开成果或证据文件（仅展示引用字符串，不读取字节）；
- 未在真实设备上运行（`real_device` 复测为合成夹具中的证据类型标记）；
- 未由真实用户做产品验收、审美判断或返工验收确认；
- 未接入真实平台/真实服务，所有记录均为合成数据；
- 运行时模型未独立核实（未知）。
