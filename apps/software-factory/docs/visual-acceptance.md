# Feature 开发的泳道实拍与人工验收

## 哪些任务必须做

新建的 `feature-dev` 运行在启动时固定视觉策略。SF 在本地验证结束后按实际变更判定，重命名同时检查原路径和新路径。

- 页面、Web 应用、组件、样式、图片、移动端界面，以及无法明确排除 UI 影响的改动，必须验收。空变更不自动豁免。
- 仅包含已识别的后端、迁移、文档等非页面路径时，返回 `exempt`，`basis` 列出判定路径，`reason=non_page_paths_only`。目录与扩展名只能辅助判定。涉及服务端下发页面、文案、动态表单或其他间接 UI 变化时，工单必须显式要求视觉验收。
- 任何流水线的工单都可以声明 `visualAcceptance.required: true`。不接受 false、预填批准或以同名节点替代人工门。原有审批、必验项和独立代码评审均继续执行。

工单编写者在开发前列出应覆盖的状态，每个状态分配稳定 ID。例如 PC 默认、PC 悬停、移动端展开、空数据和权限受限。未列出状态时至少需要一个名为 `default` 的真实状态。参考 [工单模板](visual-order.yaml)。复制时替换仓库、范围、项目和测试命令，保留项目级必验。

```yaml
visualAcceptance:
  required: true
  states: [desktop-default, desktop-hover, mobile-expanded]
```

```sh
sf init account-card --factory demo --project storefront --pipeline feature-dev \
  --requirement account-card-ux --risk yellow --visual-states desktop-default,desktop-hover,mobile-expanded
sf validate account-card --factory demo
```

## 从部署到交付

1. 本地运行照常执行范围检查、项目要求的全部检查和独立评审。只有本地通过的运行才能关联部署读回。`receipt.status=passed` 只表示本地验证通过。UI 运行初始的 `visualAcceptance.cleared` 为 false。通知提示待人工验收。
2. 由有权限的宿主按项目流程取得本轮 MR 的完整 head SHA、同一提交的 SCM 制品及部署成功回执。核对本地已验证的变更确实对应目标提交，特别是 verify-only 下尚未提交的工作树。已声明的前置流水线节点须按顺序读回。在部署需要 MR 的项目中，区分先创建用于 CI 的 MR 和最终交付 MR。
3. 在获准的测试租户与既有浏览器会话中打开真实入口，核对前端泳道、后端路由、实际频道、页面版本，以及归档与实载主包和受影响懒加载块的 SHA-256。交互稳定后逐状态实拍。保留原始截图及只读对象引用，另存设计对照、差异位置、预期与实际表现。不得替换原图、复用旧版截图或提交合成图。
4. 由受信宿主调用本地 SDK 读回证据。证据、人工决定与历史事件保存在本轮 progress.json，原始 receipt.json 保持不变。宿主收到证据后将清单和设计对照交给需求负责人或获授权 QA。收到人工决定后再次读回。证据变化会产生新摘要，需要重新核对。
5. 交付前刷新上游和视觉读回，再对同一 run 执行下面的检查。命令只读，非零退出必须停止交付。没有视觉记录的历史运行也不能借此命令取得放行。SF 会拦截未获准的 delivery 成功、mr-review 成功和 live 节点的成功记录。最终交付工具必须接入这一步，单独在 SF 外操作的平台不会被本地 SDK 自动拦截。

```sh
sf status "$runId" --factory demo
sf visual-check "$runId" --factory demo
```

`sf status` 显示当前门禁投影。SDK 调用者读取 `detail.progress.visualAcceptance` 和 `detail.progress.receiptDigest`，不要对更新后的 CLI 展示结果重新计算原始回执摘要。使用已登记工厂的 `--factory` 入口；单独读取历史文件只能看见本地结束时的快照。

| 结果 | 操作 |
|---|---|
| waiting_human | 等待部署、可用登录态、租户、数据、截图、待验状态或人工决定。按 reason 补证。 |
| blocked | 本地验证未通过、存在真实失败、未处理 blocker、人工要求修改或上游校验失效。修复后重新验收。 |
| approved | 指定状态全部真实通过且人工已确认。realE2E 只覆盖本次视觉矩阵。 |
| waived | 人工明确豁免且有依据。单独保留未验范围，realE2E=false。禁止报告为真实通过。 |
| exempt | 仅非 UI 变更，有路径依据，realE2E=false。 |

视觉门通过仍需分别确认其他阶段的证据与权限。无论哪种状态，都不授予提交、推送、合码、发布或回滚权限。

## 本地 SDK 接入

`kernel.sessions.syncVisual(runId, host, factoryId)` 只接受受信宿主查询。接口类型在 [visual.ts](../src/delivery/visual.ts)，回执契约在 [receipt.schema.json](../schemas/receipt.schema.json)。调用示例使用宿主已有的三个查询函数，SF 不持有浏览器凭据。

```ts
import type { VisualHost } from "@5102a/software-factory/sdk";

const host: VisualHost = { readDeployment, readScreenshot, readHumanDecision };
const gate = await kernel.sessions.syncVisual(runId, host, factoryId);
if (!gate.cleared) throw new Error(gate.reason);
```

**部署查询** `readDeployment` 按 runId、requirementId 和 receiptDigest 独立查询已部署目标与对照清单。返回 source=readback、deploymentStatus=success、mrSha、scmCommit、scmVersion、deploymentId、channelId、feEnv、backendLane、deployedAt、scmRef、deploymentRef、pageRef、resourceHashes、captures、blockers。已有 scm-artifact、goofy-deployment、page-resources 节点时，引用取对应当前成功观测的 evidenceRef，版本须指向同一提交或制品。其余前置节点也要完成。没有预绑定节点时，由宿主从权威平台建立同等关联。不要把请求中的期望版本复制为观测结果。无部署证据返回 undefined。

**逐状态对照** 每条 capture 记录 state、navigationId、去除身份信息和查询参数的 HTTPS entryUrl、匿名 tenantId 与 profileId、viewport.width/height、capturedAt、screenshotRef、screenshotSha256、uxRef、comparison、comparisonRef。uxRef 指向带版本的 Figma、设计图或原型；comparisonRef 指向该状态的对照结论。引用均为宿主存档的非敏感 ID。时间用带时区的 ISO 格式。一个截图引用不能充当多个状态。

- `real-pass` 表示本轮真实数据视觉通过。
- `real-fail` 表示真实失败，必须阻塞。blockers 列出尚未解决的问题引用。
- `mock-pending` 仅记录前端模拟结果，待真实数据就绪后复验。缺登录态、租户、数据或截图可用 missing 标记 login、tenant、data、capture。不得把缺项补成通过。

**浏览器取证** `readScreenshot(screenshotRef)` 从独立的浏览器取证存档读回 source=browser、data=real 或 mock、runId、deploymentId、actualCanary、feEnv、backendLane、loadedVersion、resourceHashes、captureDigest 和 bytes。完整性摘要由 SDK 的 `visualCaptureDigest` 对已核验的同一条 capture 计算，字段顺序保持一致。宿主必须依据存档验证导航、来源、租户、时间和对象关联，不接受模型自报的浏览器身份。SF 核对字节 SHA-256、PNG 结构及像素数据、版号、泳道和资源摘要。支持非隔行、8 位 RGB/RGBA PNG，最大 32 MB、2,400 万像素，截图不得小于声明的视口。文件格式校验本身无法鉴别图片来源。原图字节不写入 SF 回执或 trace。

**人工决定** 首次有效读回只生成 evidenceDigest。第二次对同一证据调用 `readHumanDecision`，由宿主核对审批系统中的真实身份、角色授权和原始签批。决定必须绑定 runId、requirementId、receiptDigest 和 evidenceDigest，记录 source=human、role=owner 或 qa、actorId、decidedAt、basisRef 和 decision。decision 只能是 approved、change-requested 或 waived。已要求修改的同一份证据不能再批准，实际失败与未解决 blocker 也不能豁免。没有有效授权时保持等待。工单、事件、黄灯批准、独立代码评审、模型和普通 observation 复核都不能代签。SDK 信任边界止于受控的本机宿主，不把写入接口暴露给模型、HTTP 或 MCP。

上游变更、部署回滚、截图或设计基准变化后刷新读回，旧证据不能直接复用。事件处理应先读到前置节点，视觉确认后用新事件 ID 继续读取后续节点；同一次通知去重时仍复用原事件 ID。对 failed_error，先查副作用，再以同工厂、同项目、同工单及需求 ID 用 `sf run <order> --previous-run <old-run> --factory <factory>` 新开运行。新运行重新走审批、检查、取证和人工确认。旧运行不补填视觉结果。
