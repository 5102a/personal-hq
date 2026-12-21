# KR1.4 F1 交付验收页（只读代理）

## 范围

本切片在桌面端新增只读「交付验收」页，用于按交付物展示验收判定、缺项退回、技术结论与本人审美判断。数据链：

- `apps/personal-agent/src/delivery-acceptance.ts`：纯函数派生 `pa-delivery-acceptance/v1`；
- `apps/personal-agent/src/store.ts` + `commands.ts`：`deliverable` / `deliverableCriterion` / `acceptanceToolReceipt` 写入操作与只读 `deliveryAcceptance`；
- `apps/desktop/src-tauri/src/pa_client.rs` + `lib.rs`：`PaReadOnlyOp::DeliveryAcceptance`、严格响应校验、脱敏与 `pa_delivery_acceptance` 命令；
- `apps/desktop/src/ipc/**`、`src/views/DeliveryAcceptanceView.tsx`、`src/layout/navSections.ts`：DTO、只读客户端、查询钩子与 fail-closed 渲染。

## 固定标签

- 验收项：`通过`（passed）、`未通过`（failed）、`待验证`（pending_verification）、`有依据的平台受限`（platform_limited_justified）、`待用户`（pending_user）。
- 交付物结论：`通过`（passed）、`退回缺项（未通过）`（rejected）、`待验证`（pending_verification）。
- 审美判断：始终 `待用户判断`（`pending_user`，`decidedBy: null`），机器不代判。

## Fail-closed 规则

1. 标签与结果枚举必须一一对应；未知值拒绝渲染。
2. 仅有截图（`onlyScreenshot: true` 或证据类型 `screenshot`）不能判定为 `通过`；真机项保持 `待验证` 并给出原因 `screenshot_not_real_run`。
3. 人工判断（`manual`）保持 `待用户`；缺少证据（`none` / `platform_limit`）不能判定通过。
4. `有依据的平台受限` 必须有非空依据说明，否则派生为 `未通过`。
5. 预期验收项缺失或任一验收项未通过 → 交付物 `退回缺项（未通过）`，并在 `missingItems` 列出缺项与原因。
6. 成果位置只允许 `synthetic://...` 或相对只读白名单路径；不安全或缺少元数据时 `openable: false`，且交付物不能判定为 `通过`。
7. 桌面渲染层独立复核所有字段、标签、计数与一致性；任何不合法响应只显示 `pa-delivery-acceptance-invalid` 错误块，不渲染部分或伪造结论。

## 技术结论与审美判断分离

每个交付物分别渲染 `technical`（技术结论，由交付证据与逐条判定派生）与 `aesthetic`（本人审美判断，始终待用户判断）。技术通过不代表审美通过。

## 工具证据与产品验收页的边界

`toolEvidence`（`sf-acceptance-receipt/v1` 验收运行器/回执校验器证据）在 PA 中仅做结构校验，始终标记 `countedAsProductAcceptance: false`，单独展示在「工具证据（验收运行器/回执校验器，不计入产品验收页）」区域，不计入交付物判定与计数。证据文件字节与摘要校验仍由仓库脚本 `scripts/verify_acceptance_receipt.py` 完成；桌面端不读取证据文件字节。

## 未验证项

- 未启动可见 Tauri 窗口，未做真实桌面捕获或输入验证；
- 未在真实设备上运行；
- 未由真实用户做产品验收或审美判断；
- 合成夹具与测试均不代表真实交付物或真实用户验收；
- 运行时模型未独立核实（未知）。
