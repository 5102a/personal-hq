# Personal Agent 本地控制面

[多项目接入与 Trace 复盘](docs/PROJECTS.md) · [迭代路线图](docs/ROADMAP.md) · [SF 受限委托接口](../software-factory/docs/PA-CONTRACT-v0.11.md) · [SF 故障验证](../software-factory/docs/PA-RELIABILITY.md)

PA 由当前主 Agent 使用。它把目标、任务依赖、委托和证据保存在宿主以外，便于其他获授权的会话接手。PA 以短命令运行，可选启用 [P2 后台监督和事件唤醒](docs/SUPERVISION.md)。Windows 计划任务和受信事件可以在原宿主退出后继续对账。只有已配置的交付、异常或停滞事件会唤醒受限 Claude Code。受信宿主也可为已审核的母带和浏览器核验任务单独开启 [P2 自动接管与续作](docs/CONTINUATION.md)，让新会话按原目标推进到本地交付。[P3 跨系统交付](docs/CROSS-SYSTEM.md)还支持用 SF 已审核的工程产物驱动 ACP，随后经 AAP 签名验收和本地打包。没有常驻推理进程。

## 运行

使用 Node.js 24.12 或更高的 24.x 版本。使用内建 TypeScript 和 SQLite。P0 可单独运行；SF 接入和集成测试需要从同一工作区构建 SF，复用它的请求校验与受限客户端。命令均以仓库根目录为起点。

```sh
pnpm --dir apps/software-factory install --frozen-lockfile
pnpm --dir apps/software-factory run build
pnpm --dir apps/personal-agent run typecheck
node --test apps/personal-agent/tests/*.test.ts
```

每次在 `node apps/personal-agent/src/cli.ts` 的标准输入写入一份 UTF-8 JSON，然后关闭输入。标准输出仅一份 JSON。输入最多 1 MiB，等待输入上限 30 秒。非零退出时检查标准错误的错误码。退出 0 表示读写命令已处理，仍需看返回状态。

`PA_HOME` 指定当前用户私有目录的绝对路径，默认是用户主目录下的 `.personal-agent`。本地文件 `pa.local.sqlite` 包括业务意图、回执引用和历史，未加密。仅供同一信任边界的宿主使用，演练须指定独立空目录。禁止在请求正文写入密钥、个人资料或私有日志，禁止用共享盘同步活动数据库。

## 新会话接手

先发 `{"op":"brief"}`。返回优先级排序的目标、任务、直接依赖中仍受阻的项目、决策及最新序号。它是最近一次观察的本地快照，不会访问网络。再发 `{"op":"history","after":0}`，按 `seq` 补读最多 100 条变化，保存已处理的末条序号。对有关任务执行 `sync` 后再决定下一步。

以下每行是独立调用的输入。相同登记重复执行会复用原记录。使用已占用 ID 改写内容会失败。同一目标内只能依赖已登记的任务。`owner` 供交接定位，不赋予权限。

```jsonl
{"op":"goal","id":"report","title":"交付统计报告","priority":10,"acceptance":"报告数字和输入一致"}
{"op":"task","id":"compute","goalId":"report","title":"统计原始记录","owner":"hq"}
{"op":"task","id":"review","goalId":"report","title":"复核报告","dependsOn":["compute"]}
{"op":"decision","id":"d1","goalId":"report","summary":"先本地复核","sourceRef":"meeting-1"}
```

### SF 本地工程

受信宿主按 [SF 文档](../software-factory/docs/PA-CONTRACT-v0.11.md) 注册工厂、项目和已审核的检查，再开启独立监听。只把 `SF_PA_URL`、`SF_PA_TOKEN`、`SF_PA_FACTORY`、`SF_PA_PROJECT`、`SF_PA_CALLER` 提供给 PA 调用进程，不要给 PA 管理凭据。

```jsonl
{"op":"submit","id":"compute","intent":{"goal":"生成汇总","constraints":["只写 summary.json"],"acceptance":[{"criterionId":"counts","text":"总数与输入一致"}],"deliveryTarget":{"level":"local"}}}
{"op":"sync","id":"compute"}
```

- 一项 PA 任务绑定一个 SF 范围和第 1 版意图。以授权范围、目标、任务 ID 生成稳定标识。受信方通过 `pending` 审核该需求，再调用 `dispatch`。CLI 不会代为批准。
- 新委托前重验同一 SF 范围的全部上游证据，事务内再比较本地版本。跨范围依赖暂时阻断。原单存在或结果不明时只查询原单。`sending` 表示本地已预留，进程退出后用 `sync` 查询。
- `{"op":"cancel","id":"compute"}` 只请求原版取消。发送前持久化取消键。回执丢失时继续查询，不自动重发。`paused`、`cancel_requested`、`blocked` 均需保留原单。若原记录缺失、版本变化或发送前进程中断，由受信宿主核查后处理，禁止换键重投。
- `completed` 仅表示约定的本地检查全部有证据。同一目标的所有子任务完成后显示 `review`，仍需核对最终业务目标。权限或证据失效时同步会停止采信旧结果。历史记录保留原始观察。

## 租约接管

[真实 Codex 与 Claude Code 验收](docs/HANDOFF-20261218.md) · [接管故障用例](tests/host-fence.test.ts)

同一任务需要切换宿主时，先让受信控制器签发租约。只有控制器可以打开管理态 Store。下面是从 PA 应用目录导入的 TypeScript 示例。

```ts
import { randomBytes } from "node:crypto";
import { Store } from "./src/store.ts";

function switchHost(home: string, taskId: string, expectedEpoch: number, holder: string) {
  const db = new Store(home);
  try {
    const token = randomBytes(32).toString("hex");
    const lease = db.transfer(taskId, expectedEpoch, holder, token, 30 * 60_000);
    return { PA_LEASE_TASK: taskId, PA_LEASE_EPOCH: String(lease.epoch), PA_LEASE_TOKEN: token };
  } finally {
    db.close();
  }
}
```

- 首次签发传入 0，换手时使用已核对的原代次。通过 `db.leaseInfo(taskId)` 查询当前持有者、代次和到期时间。并发冲突时重新对账。禁止自动覆盖当前持有人。
- 将返回的三项环境变量仅传给指定 PA 调用进程，另按 SF 接入要求设置范围与独立凭据。不得写入模型提示、共享配置和日志。接管工具应预先限定允许的任务、意图和操作。不要把管理态 Store 或数据库写权限交给不受信的客户端。
- 新宿主先 `sync`。同一任务重放相同 `submit` 只核对已有绑定。租约过期或被替换后原宿主不能继续发起受限请求或回写。已在途的请求不能撤回，仍需对账。已设租约的任务不会自动退回普通模式。
- 持租约 CLI 仅能操作指定任务，不能查看全局简报、创建任务或代替其他任务刷新账本。首次派单需要跨任务刷新依赖时，先由受信控制器核验、绑定，再转交单任务。未采用租约的原有任务保持兼容。
- 首次打开自动将 SQLite v1 升级至 v2。先备份并退出旧进程，不混用旧版。隔离边界是同一受信本机的数据库和宿主时钟，不能授予远端直接访问本地数据库的权限。

## AD 只读观察

先另建一项任务，传 `{"op":"trackAd","id":"observe","agentId":"worker","taskId":"known-task","peer":"local"}`。`peer` 也可传受信设备的 64 位十六进制端点 ID。后续仍用 `sync`。依照本机 AD 描述符或 `AETHER_CONFIG_DIR` 定位环回 Hub。只调用 `tasks/get`，核对端点、Agent、任务和本次 RPC 标识。远端报告完成时仍需验证制品，任务不自动结案。尚未开放从 PA 直接向 AD 发单。

## ACP 与 AAP 委托

[写入后回执丢失验收](docs/RECONCILIATION-20261218.md) · [首次委托验收](docs/DELEGATION-20261218.md) · [统一入口](src/delegate.ts) · [ACP](src/acp.ts) · [AAP](src/aap.ts)

两种委托共用本机 PA 账本。受信宿主将审核过的计划放在 `PA_PLAN_DIR` 指向的私有绝对目录，限本人可读写。调用方只选择已登记的任务和系统，不接收任意命令、URL、脚本或审核决定。每个文件名为 `<任务 ID>.json`，任务 ID 用字母数字开头，仅含字母、数字、下划线和短横线，最多 101 个字符。保持原计划文件字节不变。不要将凭据、账号、原始日志或业务隐私写进计划。

### 准备任务

已按前文创建目标后，每次调用从标准输入传入一个对象。以下示例先委托母带，再核验其结果。示例参数为占位值，使用前由宿主核实真实输入。

```jsonl
{"op":"goal","id":"release-check","title":"测量音频","acceptance":"核对文件与测量报告"}
{"op":"task","id":"master","goalId":"release-check","title":"生成母带候选"}
{"op":"task","id":"check","goalId":"release-check","title":"核对候选","dependsOn":["master"]}
{"op":"submit","system":"acp","id":"master"}
{"op":"sync","id":"master"}
{"op":"submit","system":"aap","id":"check"}
{"op":"sync","id":"check"}
```

首次提交在 SQLite 中先预留唯一操作 ID 和计划摘要。只有抢到该版本的调用能进入执行。再次提交或启动新会话后同步只读回原操作。没有记录、接口超时和凭据错误都不能作为重新派单的依据。依赖必须在同一权限范围内，首次派发前重新核对上游并比较本地版本。跨范围和无法读回的依赖保持阻断。

### ACP 本地母带

配置 `PA_ACP_URL` 为隔离 ACP Runtime 的 IPv4 环回地址（带端口，无尾斜线）。PA 不需要数据库路径。禁止指向生产或 `runtime-data`。服务角色须为 test 或 isolated，装有付费闸门并可查询报价。示例 `master.json` 如下。

```json
{"taskId":"master","goalId":"release-check","system":"acp","plan":{"projectId":"proj_example","nodeId":"master","sourceId":"matv2_example","sourceSha256":"0000000000000000000000000000000000000000000000000000000000000000"}}
```

只允许 `tool.audio.master`、指定输入、本地执行、一次运行且付费提交数为零。由单一负责人冻结图与配置。原生提交接口暂不支持把图修订作为原子写入条件。PA 通过 `POST /projects/:id/graph/nodes/:nodeId/jobs/lookup` 只读查询，正文为 `{"idempotency_key":"原操作 ID"}`。也可用 `acp graph job-lookup <project_id> <node_id> --input-file -` 从标准输入查账。接口返回 `acp-graph-job-lookup-v1`，命中时 `match` 包含原作业、运行快照和原修订的节点类型。只在首次提交且原项目、节点、键全部匹配并明确返回 `match: null` 时允许写入。旧版接口缺失、冲突或超时均停止。提交响应丢失时只读回一次，随后可用 `sync` 核验原作业、运行、材料血缘、音频与报告。母带候选通过技术检查后仍需业务复核。

### AAP 本地页面核验

`PA_AAP_MCP` 指向受信的 AAP 安装目录下含 `browser_task` 和 `shared` 的 mcp 目录，使用已配对独立 Profile。示例 `check.json` 如下。

```json
{"taskId":"check","goalId":"release-check","system":"aap","plan":{"provider":"sample","startUrl":"http://127.0.0.1:43210/check","button":"#verify","result":"#receipt","expected":"Verified","waitMs":500}}
```

只用于事先核准、无重定向、无敏感操作的自有环回页面。检查首尾地址不能保证中间没有重定向。通过 AAP 的 `browser_batch` 开新标签，使用 `humanize: natural`，可选等待 50 至 15000 毫秒，点击一个指定 ID，等待读取并精确比对结果。确认成功还要求 AAP 原操作的指纹、Trace、写入效果与关页回执匹配。不要传入未经确认的第三方页面，也不要通过修改操作 ID 绕开审批或未知结果。

### 可选的业务回执

仅在有独立幂等账本的受信业务页启用。在首次提交前，将业务方 Ed25519 公钥的 JWK `x`（32 字节的无填充 Base64URL）写入计划的 `receiptKey`。私钥由业务方独立保管。既有计划不可修改。业务页需在首次点击前绑定唯一目标和原操作 ID，按该 ID 原子去重。ID 为 `"pa-" + sha256(JSON.stringify(["aap", goalId, taskId]))`，摘要使用 UTF-8 和小写十六进制。PA 不向页面注入凭据或任意脚本。

业务方在原 `startUrl` 去掉末尾斜线后追加 `/receipts/<operationId>`，提供同源只读 GET。仅接受 200、`application/json`、最多 16 KiB，拒绝跳转。字段按下列次序组成数组，以 `JSON.stringify` 序列化后按 UTF-8 签名，响应为含这些同名字段及 `signature`（无填充 Base64URL）的 JSON 对象。

```js
["pa-receipt-v1", operationId, target, button, "committed", 1, result, receiptId]
```

字段依次为 `schema`、`operationId`、`target`（原始 startUrl）、`button`、`status`、`count`（实际提交数）、`result`（计划 expected）、`receiptId`（稳定唯一标识）。PA 核对原生账本、点击、关页、签名与回执一致性。即使页面显示成功，启用此选项后也须查到可信回执。未启用时保留原页面读取验证，不追认未知写入。

### 取消与恢复

发送 `{"op":"cancel","id":"check"}`，将 id 换为原任务。ACP 按原 Job ID 请求停止；AAP 需另一个 PA 进程使用同一账本请求取消，由持有原会话的工作进程转发给 MCP。未确认时保持 `cancel_requested`。若原工作进程已丢失，不能从新进程伪造取消。启用签名查账后，原生 `unknown` 或 `applied` 可以凭单次提交证明恢复完成，保留原生状态。迟到取消无法撤回已发生的写入。证据不足时保留待对账状态，不自动补派。服务恢复后用 `sync` 或重放同一任务只读复核。`brief` 是快照，明确执行 `sync` 才会重新查询下游。
