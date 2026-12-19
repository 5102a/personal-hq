# Personal Agent 与 Software Factory 的 v0.11 受限委托

当前源码提供未发布的本地试点。[真实 PA 验收记录](PA-ACCEPTANCE-20261218.md)覆盖 HQ 主 Agent、独立受限 HTTP 服务和 SF 内核。服务只监听环回地址，需要受信宿主显式启动。PA 只持有本项目的委托凭据。不要向 PA 提供守护进程管理令牌。

**已启用**的范围是单项目、每版一张工单、保留 Git 工作树的 `local` 验收。支持下表中除 `relayDecision` 外的八项操作，具体取决于当前授权。未启用的投递、线上生效及人工决定转交保留为契约设计。当前服务在登记前拒绝非本地目标，不把本地通过升级为外部成功。

[消息 Schema](../schemas/pa-v0.11.schema.json) 按 JSON Schema Draft 2020-12 定义单条消息。[合成示例](examples/pa-v0.11.json) 的每个条目含一对可单独验证的 `request` 和 `response`。从 `submit`、`retry`、`conflict` 看响应丢失如何处理，从 `pending`、`events`、`completed`、`reopened` 看线上证据如何改变结论。

## 启动和接单

受信宿主预先登记工厂和项目。工厂使用 `runtime.commitMode: verify-only`，保留工作树。项目声明风险级别、可写范围、命名检查和必须通过的独立评审。输入文件可以列为上下文，不能同时列为禁止读取。验收项到实际检查的映射由宿主审核，不能直接执行 PA 传入的文本。

下面的宿主函数接收现有内核、受信范围、短期随机凭据和已审核的具体版本。生产接入应从受信凭据存储动态读取授权。凭据只通过受保护的通道交给受限调用进程，不能传给执行体。

```js
import { startPaDelegation } from "@5102a/software-factory/sdk";

export async function openDelegation(kernel, scope, token) {
  const operations = ["capabilities", "submit", "get", "list", "revise", "cancel", "events", "exceptions"];
  const host = await startPaDelegation({ kernel, grants: () => [{ scope, token, operations }] });
  await host.refresh(scope);
  return host;
}

// 取得 host.pending(scope) 并核对具体需求、版本、允许范围和验收映射后调用。
export async function dispatchApproved(host, scope, reviewed) {
  return host.dispatch(scope, reviewed.requirementId, reviewed.revision, {
    execution: "native",
    checks: [{ criterionId: "counts", layer: "deterministic", name: "check-counts" }],
  });
}
```

PA 调用进程单独接收 `SF_PA_URL`（host.url）、`SF_PA_TOKEN`、`SF_PA_FACTORY`、`SF_PA_PROJECT` 和 `SF_PA_CALLER`。运行 `sf pa`，从标准输入发送一份 UTF-8 JSON 后关闭输入。CLI 生成信封并先查询能力，标准输出返回一份 JSON。以下示例假定项目已注册 `check-counts`。

```json
{"op":"submit","requirementId":"counts-demo","expectedRevision":0,"idempotencyKey":"counts-first","intent":{"goal":"生成汇总文件","constraints":["只写 summary.json"],"acceptance":[{"criterionId":"counts","text":"汇总数与输入记录一致"}],"deliveryTarget":{"level":"local"}}}
```

随后用 `{"op":"get","requirementId":"counts-demo"}` 查询。SDK 也可调用 `createPaClient({ url, token, scope }).request(body)`。成功受理只表示登记完成。读取当前结果和异常，逐项核对证据后再交付。

宿主在执行结束时自动同步。进程重启、外部审批变化或核查文件漂移时再次调用 `await host.refresh(scope)`。过期的完成证据会使 get 和 list 返回 unavailable，刷新后转为 reopened。领取后结果未知时保留原运行并停止重派。结束时使用 `await host.close()` 关闭监听，保留账本、工单、工作树、回执和 Trace 供复核。

## 委托边界和 HTTP 映射

PA 负责表达需求、跟踪结果、转交需人决定的问题。SF 负责校验授权、计划、执行、独立验收和审计。统一前缀为 `/api/pa/v0.11/factories/{factoryId}/projects/{projectId}`。各操作采用 POST 传递完整 JSON 信封，便于携带一致的范围与游标。表中查询操作均只读。路径、消息类型、操作与受信身份的映射须同时匹配。

| body.op | 相对路径 | 请求与成功结果 |
| --- | --- | --- |
| capabilities | /capabilities | 查询该调用方在指定项目获准且已实现的操作交集。缺少所需能力即停止。 |
| submit | /requirements/submit | 指定稳定的 requirementId 和 expectedRevision 0，完整登记目标，返回 accepted 和 revision 1。 |
| get | /requirements/get | 按 requirementId 取当前版本、原始意图、状态、逐条证据、下一步和同一快照的游标。 |
| list | /requirements/list | 仅列出本项目中归属当前调用方的需求摘要，支持 externalRef 精确筛选和分页。 |
| revise | /requirements/revise | 提交完整替代意图，比较 expectedRevision，成功时版本加一。 |
| cancel | /requirements/cancel | 只请求停止当前版本，回执为 cancel_requested。 |
| exceptions | /requirements/exceptions | 按当前版本查询需上层决策的未解决项，返回脱敏摘要，必要时附审批绑定。 |
| relayDecision（预留） | /requirements/relay-decision | 转交指定异常对应的人工决策引用。forwarded 只表明已转交。 |
| events | /requirements/events | 从同一需求游标之后补读变更通知，limit 取 1 到 100。空页保留原游标。 |

- 固定 `apiVersion = software-factory/pa-v0.11`。仅接受 `PARequest`，以 `PAResult` 或 `PAError` 回显相同 requestId、scope、op。requestId 标识一次往返。认证失败、消息不可解析或未知操作时用传输层通用错误，避免反射敏感内容。
- scope 包括 factoryId、projectId、callerId。服务端从受信凭据核对调用方以及每项操作权限，拒绝范围不符、隐式默认工厂和跨项目查询。需求在工厂、项目内唯一，持有者绑定 callerId。审批、事件、证据、运行和幂等结果都要核对完整归属。每次读取及重试均重新鉴权，不向无权者披露对象是否存在。
- intent 只有 goal、constraints、acceptance、deliveryTarget 和可选 priority、externalRef。每项验收条件具有本版本内唯一的 criterionId 和非空 text。priority 只表达偏好，externalRef 只做关联。文本一律按数据处理。禁止指定执行体、工单、命令、配置路径、审批结论、风险降级或外部写入权限。返回可公开的标识与摘要，不返回日志原文、凭据、私有路径、Holdout 或原生会话。
- 未知字段及版本拒绝处理。新增必填字段、枚举、操作或语义变化都须另发版本、Schema 和回归样例。先查能力，不自动降级到管理接口。旧数据只读保留，切回旧消费者时保留幂等账本、修订历史和游标，不重放写请求。

## 重启后找回需求

先按已保存的 requirementId 调用 get。缺少标识时用 list 查询。示例中的 list、listNext 展示同一 externalRef 的两页结果。首请求携带 limit（1 到 100），可选 externalRef 精确匹配，不接受通配符或更换主体的过滤条件。服务端先按鉴权范围和调用方归属过滤，再按 requirementId 升序分页。只返回 requirementId、revision、status。详情需另行 get。

后续请求将 next 原样作为 after，保持原范围、过滤条件和页长。令牌绑定版本、范围、查询及快照位置，服务端逐页重新鉴权。最后一页省略 next。令牌无效或过期时重新从首页核对，按需求标识去重。externalRef 是关联线索，可能匹配多个需求。未找到时仍须核对在途写入和幂等记录，不得据此另起新单。

## 写入、并发与失联

1. 四种写操作 submit、revise、cancel、relayDecision 都要求 idempotencyKey。以 scope 加键唯一登记，绑定版本号、操作、需求标识、前置修订号及完整业务负载。按 JSON 结构比较，忽略对象成员顺序和 requestId，保留数组顺序，拒绝重复字段。先复核权限，再查已登记结果，再比较前置版本。相同请求返回原结果，只更新往返标识。复用键改变任何业务内容均返回 idempotency_conflict。换键重复创建同一需求返回 revision_conflict。
2. 需求版本、幂等结果和事件应原子持久化。受理、制定交付方式与实际派发分开。不得将登记直接映射到会写工单并入队的 `requirements.decompose`。SF 在授权、资源、独立交付或依赖确有需要时拆单。执行按需求版本和计划步骤独占登记，在途所有者存在时禁止二次派发。结果不明时保留占位和审计记录，进入 needs_reconciliation。
3. 写请求超时后先用原 requirementId 查询状态和事件。必要时仅重送原请求和原键，禁止自动生成新键、新需求或重派。无确定结果、账本不可用、外部动作可能已生效时，等待对账或人工裁决。旧成功回执重读只证明当时的结果，当前状态以 get 为准。
4. 修订和取消在同一范围串行比较版本与状态。修订冻结旧计划，核对在途执行与外部副作用后再启动新版本。旧审批、旧证据、迟到回执只进入历史。取消不增加需求版本，停止新增派发，待运行终止、租约释放且副作用完成对账后才记 cancelled。失联保持 cancel_requested 并报告异常。取消不回滚已发生的外部动作。取消中拒绝修订，取消完成后禁止恢复原需求。
5. 常规状态为 accepted、running、blocked、completed、failed。缺证或待人工决定时保持 blocked。completed 只描述所约定目标。后续失效或回滚转 reopened 并发事件。成功或失败后如需新目标，以新修订显式发起。禁止靠相同写请求重试启动新一轮。

## 逐条验收

SF 固化本次 intent、需求版本及验收项到运行和检查的映射。get 中 criteria 与已登记 acceptance 的 criterionId 须一一对应，拒绝省略、重复、替换条件和降低目标。逐条核对最新有效的 runId、receiptDigest 以及每层 evidenceRef。引用须能从可信记录解析到完整范围、修订、验收项、制品及相关节点。多工单由 SF 汇总全部必需检查，不能以单一成功运行代替其他工单的缺失证据。

| deliveryTarget.level | 目标字段 | 每一条标准满足以下结论才可 completed |
| --- | --- | --- |
| local | 无额外目标 | local 为 passed，delivery 和 live 均保持 unknown |
| delivery | target、version | local 为 passed，delivery 为 confirmed，live 保持 unknown |
| live | target、version、environment | local 为 passed，delivery 与 live 均为 confirmed |

未要求的层不代表已验证。每个已知状态都提供独立证据引用。任何必需层出现 unknown、pending、review、failed、rolled_back 或缺少有效引用均不得结案。发现输入过期、回执摘要不匹配、旧运行成功但新运行未通过、审批待决或版本错配时撤销适用结论，重新核验。交付目标本身不授权上传、发布、付款、签署或生产写入。

- 当前 [RequirementInput](../src/delivery/requirements.ts) 只保存标题、验收文本等元数据，聚合每张工单的最新运行。宿主映射 goal 到 title、验收文本到 acceptance，并在内核主目录的 `pa-v0.11` 下持久化归属、修订、验收项及证据关系。不得从历史记录的同名 specId 推断归属。
- [RunReceipt](../schemas/receipt.schema.json) 中的本地结果只能支撑 local。投递与线上结论来自 [RunProgress](../src/state/progress.ts) 的可信读回。核对原始回执摘要、当前节点、目标、制品版本、环境及观测顺序。观测 revision 与需求 revision 独立。旧回执缺失绑定或证据时保持 unknown，不改写源回执，不从进程退出码、模型结论或历史成功补齐。

## 人工决定与异常（决定转交尚未开放）

只返回当前范围和修订内、确需上层介入的[异常](../src/runtime/exceptions.ts)。没有完整审批绑定的候选单、冲突或旧等待项只可查看。PA 不能调用异常处置、批准、恢复或重试执行。relayDecision 必须带 exceptionId、当前 approval 绑定和独立受信渠道产生的 decisionRef。引用本身没有授权效力。

SF 从权威来源读回一次性决定，检查人类身份与授权、决定内容、依据、有效期和未消费状态。在同一锁内与[当前待审批记录](../src/delivery/approvals.ts) 逐项核对工厂、项目、调用方、需求、修订、runId、receiptDigest、approvalId、reason、nodeId 和 scope。缺失、过期、错配、重复消费均拒绝。decisionRef 不得由 PA 自证。审批决定记录后再发事件，拒绝和失效均不能触发恢复。节点确认只适用于该节点，观测复核只适用于该观测。已批准的恢复仍须独立满足外部写入门禁。

## 断线补读和错误恢复

get 与其 cursor 原子对应。需求流按 scope 和 requirementId 绑定，跨修订连续递增，事件自带所属 revision。服务端核对不透明 token、序号和归属，客户端不可拼接游标。events 仅返回 after.seq 之后的连续事件，next 指向最后一条。按 eventId 去重，处理成功才持久化游标。断线后从最后确认位置继续。跳号或游标失效须重新 get、核对异常和当前版本，再从快照游标继续。通知只唤醒查询，不携带可执行动作。现有单次运行的 Trace 或 [FactoryEvent](../src/kernel/event-bus.ts) 序号不能跨运行直接复用。

| HTTP 状态 | PAError.code | 调用方行为 |
| --- | --- | --- |
| 400 | invalid_request、unsupported_version、invalid_cursor | 修正消息或重新读取快照 |
| 403 / 404 | forbidden、not_found | 停止访问，核对权限和范围 |
| 409 | idempotency_conflict、revision_conflict、invalid_transition、stale_decision、needs_reconciliation | 读取现状，处理冲突或等待人工对账 |
| 410 | cursor_expired | 重新取得快照及游标 |
| 503 | unavailable | 限次退避，写入先对账 |

## 离线验证与后续门槛

在应用目录运行 `pnpm run build` 和 `node --test dist/tests/pa-contract-v011.test.js`。[测试](../tests/pa-contract-v011.test.ts) 用合成数据检查本稿使用的 Schema 子集、请求与响应关联、分页字段隔离、幂等冲突样例、审批越权、分级证据和游标连续性。Schema 只能验证单条消息的形状，无法验证权限、证据真实性或跨记录一致性。

运行 `node --test dist/tests/pa-*.test.js` 可验证协议、受限 HTTP、重放和断线、跨进程账本、内核派发，以及工作树、评审和回执被替换时的行为。过期人工决定、线上回滚和多工单汇总仍待实现与单独审查。
