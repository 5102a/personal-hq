# P3 跨系统交付

2026-12-18 · Windows 单机隔离试点。当前支持 SF 本地工程验收 → ACP 免费母带 → AAP 签名核验 → 本地文件包。[原有两系统流程](CONTINUATION.md)仍可独立运行。

## 这条链交接什么

SF 在独立工作树生成唯一变更 `master-plan.json`。内容限四个字段，最大 8 KiB，普通 UTF-8 JSON。下游只接收数据，不运行工厂生成的程序。受信 SF 宿主按原有流程审核需求，选择检查项并领取工单。PA 不替代审批，也没有取得工厂管理凭据。

1. **SF → PA**。在受信工厂宿主中，原运行通过后取得 `kernel.sessions.get(runId, scope.factoryId)` 的详情。调用 [publishHandoff](../src/sf-handoff.ts) 交接，示例见下方。交接目录须预先创建，位于工作树外，限本机可信进程访问。该函数不对外提供 HTTP 写接口。
2. **PA → ACP**。PA 经 SF 受限接口读取原需求、修订、事件及异常，按 v0.11 的算法重算每项 `evidenceRef`。核对审核过的原文件字节、运行、检查项和回执摘要，并与独立批准的 ACP 计划逐字段比较。通过后才把工厂产物中的参数交给 ACP。缺文件或不匹配返回 `handoff_pending`。
3. **ACP → AAP**。提交前再次核对所有上游和本地版本。浏览器验收目标固定为受信环回页的一个按钮。业务端复算相同音频的 SHA-256，按原操作 ID 去重并签名。受信页面、业务公钥、目标和文件摘要必须匹配。
4. **本地交付**。完成全部复核后原子发布 `master-plan.json`、`master.wav`、`measurement.json` 和 `manifest.json`。清单的 `software` 区分原始候选摘要 `candidateSha256` 和规范化计划摘要 `masterPlanSha256`。清单保留 SF 需求、运行、检查及回执引用、ACP 运行和产物摘要、AAP 回执 ID 和签名。

```ts
// 在受信 SF 宿主确认该次运行通过后调用。checks 使用 dispatch 所用的原数组。
const detail = await kernel.sessions.get(runId, scope.factoryId);
publishHandoff(handoffDir, detail, plan.checks);
```

必须保留 SF 通过验收的原工作树。原始文件内容、检查项顺序或证据变更都会影响验证。交接文件名由原运行 ID 派生。重复导出相同内容可复用，冲突时拒绝覆盖。

## 配置与恢复

按 [PA 使用说明](../README.md) 构建同版本 SF。先登记目标及同一目标下的线性依赖。按 [续作约定](CONTINUATION.md) 保存计划和上下文摘要。首任务的计划为 `{taskId, goalId, system: "sf", plan: {scope, intent}}`，其中 `scope` 为 factoryId、projectId、callerId，`intent` 须与实际提交的本地需求相同。第二项计划明确指定 projectId、nodeId、sourceId、sourceSha256。后续每项为带公钥的 AAP 核验。以下是监督配置新增及替换的部分，须合入已审阅的完整配置。

```json
{
  "id": "select-source",
  "handoffDir": "C:/Private/sf-handoff",
  "continuation": {
    "goalId": "studio",
    "contextSha256": "<目标、验收和三个任务标题的摘要>",
    "steps": [
      {"id":"select-source","system":"sf","planDigest":"<SF 计划文件摘要>"},
      {"id":"audio-master","system":"acp","planDigest":"<ACP 计划文件摘要>"},
      {"id":"check-audio","system":"aap","planDigest":"<AAP 计划文件摘要>"}
    ]
  }
}
```

- 由主宿主通过原 `submit` 提交 SF 需求。后台只能同步首单，不会创建受理记录。各系统维持自己的权威状态。SF 的本地通过不等同于全链交付。
- 按 [Windows 计划说明](SUPERVISION.md) 从受信环境向 `bind` 提供完整的 `SF_PA_URL`、`SF_PA_FACTORY`、`SF_PA_PROJECT`、`SF_PA_CALLER` 和 `SF_PA_TOKEN`。只使用本机受限服务。凭据由当前 Windows 用户 DPAPI 保护，绑定配置路径和原始字节。跨任务模式不混用单任务租约。随后 `install`，通知使用 `event`。每个阶段单独计算唤醒预算。完成后先 `remove` 再 `unbind`。
- 同一 PA 账本的 P3 续作以 ACP 项目和节点、AAP Profile 与规范化目标地址互斥。效果未知时保留占用。收到终态才释放，取消中的任务继续按原操作查账。不同目标竞争同一资源返回 `resource_busy`。资源范围不跨账本或设备。
- 每次只推进原流程的一步。重复信号与宿主重启复用已确认的阶段命令。上游失联、被撤销或文件损坏会阻断未开始的下游。已发布的文件不被覆盖。P3 后续复核会查询原系统，无法确认时返回 `delivery_unverified` 并隐藏成功结果。同一组原证据恢复后可只读确认原交付包。状态查询仅返回最近观察，停用计划后需显式触发复核。

## 真实验收记录

任务为从三项候选中选出唯一已批准的 48 kHz 双声道 20 秒音源，生成母带并出具浏览器签名回执。使用真实 SF 本地工厂、Claude Code、独立模型评审、ACP Runtime、FFmpeg、AAP AI Profile 和隔离环回页。原宿主、接管需求的宿主和后续三次受限接管均为不同进程。为故障注入，验收控制器负责重启服务、放行已审阅的工单、延迟导出候选和切断响应。后续三次推进由 Windows 计划自动触发。

| 场景 | 独立记录 |
| --- | --- |
| SF 已写入，HTTP 200 丢失 | PA 暂停。原宿主退出，SF 重启后新宿主重放同一需求，工厂只收到一次提交 |
| 并发领取同一工单 | 两次领取一个成功。一个运行、一次构建和一次独立评审。选源及格式检查均通过 |
| 工厂通过但未交接文件 | `handoff_pending`，ACP 零作业，AAP 零点击 |
| 定时动作与通知并发，ACP 成功后丢弃 HTTP 202 | 原键查回同一作业。只有一次提交和一次运行 |
| 母带完成后 SF 失联 | 上游暂停，浏览器未打开。恢复后定时器重新验证全链才放行 |
| 浏览器业务写入后网页响应断开 | 一次点击、一次业务 POST、一次落账。原生状态保留 `unknown`，签名回执确认原效果，任务标签关闭 |
| 交付后修改受审文件一个字节 | SF 拒绝旧证明，交付变为未核实。恢复原字节后同一清单重新通过，无新运行、点击或模型接管 |

实测 960000 个采样，48 kHz、24 bit 双声道，−16.00 LUFS，真峰值 −7.56 dBTP。交付物为技术核验通过的本地母带候选。未发布、未使用付费媒体服务、未验证跨设备接管。共享资源竞争和取消后释放另有[合成回归](../tests/cross-system.test.ts)。
