# `@5102a/software-factory` — 声明式智能体软件工厂

Personal HQ 多应用架构下的独立开源应用：**零模型 API Key 配置**，通过声明式 YAML/JSON 契约编排本机与跨设备异构 Agent（`agy` / `codex` / `claude`），完成「接单 → 规划 → 隔离 Worktree 编码 → 三层独立质检 → 有限自愈 → 门禁回执」端到端软件交付。

## 0.9 → 1.0 开发进度

[路线与验收清单](docs/ROADMAP-v0.9-v1.0.md) · [能力成熟度](docs/MATURITY-v0.9.md) · [基线对照](docs/BASELINE-v0.9.md) · [PA 委托接口](docs/PA-CONTRACT-v0.11.md)

[0.11.0](../../CHANGELOG.md) 已列出组合流水线、三个审批关口、UI 视觉验收、可配置看门狗和评审诊断。显式 Native 与 Codex 只读补丁仍属未发布试点。路线图先验收两种模式共用的审批、隔离、验证、回执与预览恢复（P0），再核实原生续接、反馈、远端取消、失联对账及第二种真实执行体（P1）。

低风险、输入齐全且可自动验证的单仓需求可试用整单委托。在已有 WorkOrder 顶层加入以下字段即可选择 Native。省略时沿用分阶段执行，`auto` 目前也走 Managed。

```yaml
execution:
  mode: native
```

CLI 创建工单可用 `sf init <id> --execution native --project <project-id>`。SDK 的 `factories.createSpec`、HTTP 创建工单与 MCP 的 `sf_workorder_create` 使用同名 `execution` 对象。创建工单与启动会话是分开的操作。先核对运行端支持新字段，旧引擎可能忽略它。

本地 CLI 和 AetherDesk A2A 适配器支持单次目标提交。SF 仍负责隔离、范围检查、独立验证和配置要求的评审。Native 不生成独立规划产物，依赖计划的门禁应使用 Managed。验收失败时先查看回执和工作区，不自动另发整单。运行回执 `execution` 记录请求模式、选择结果和原因。适配器能力声明不等于真实服务已连通，不保证原生会话恢复、反馈或远端取消。

原生生命周期试点有两条独立路径，沿用每个工厂只启用一种传输的规则。

- **本地 Claude**。在已有 `kind: local-cli`、`preset: claude` 的提供方上显式设置 `claudeNativeSession: true`。该选项不接受额外 CLI 参数。Native 可以从原运行的已核验检查点跨进程接续，受 `maxRepairRounds` 和审批约束。每次修复后重新验收。若该项未开启，继续使用原有单次提交。`feedback` 表示现有执行体可接收反馈，`resume` 表示进程重启后可恢复，后者要求已完成的轮次、原会话文件与工作区均可校验。
- **AetherDesk A2A**。中断时若已观察到任务标识，取消请求和查询各有独立的 1.5 秒时限。断流时只查询。`nativeAttempt.state` 记录最近观察，`cancel_confirmed` 仅表示 Hub 报告已取消，仍须核实工作进程与已有改动。`unconfirmed` 时对账原任务，不要重新投递。即使 Hub 已完成，丢失的补丁或验收证据仍须补齐。

[试点进展和未验收项](docs/ROADMAP-v0.9-v1.0.md)按能力列出。以上配置不会自动开启，旧工单沿用原流程。

P2 本地试点已接通 `sf pa` 和 SDK。受信宿主用 `startPaDelegation` 启动独立环回服务，PA 通过标准输入提交 JSON。登记后由宿主核对项目和验收项再派发。只支持本地工作树交付，保留独立评审和逐项证据。[接入示例](docs/PA-CONTRACT-v0.11.md) · [真实 PA 验收](docs/PA-ACCEPTANCE-20261218.md)

### Codex 只读补丁模式（可选）

当本地 Codex 能推理但不能直接编辑隔离目录时，可在已登记的 `local-cli` 提供方上显式指定 `codexBuildMode: patch`，适用于 Native 整单及 Managed 构建。不要在同一工厂混用两条传输轨道。

```yaml
kind: local-cli
preset: codex
codexBuildMode: patch
```

SF 将 Codex 构建限制为只读，要求输出符合 Schema 的完整文件写入列表。只读取本次调用独立的最终消息文件，空补丁、重复目标、非写入操作和越界路径均失败。SF 自己先检查整批目标及角色范围再写盘，仍需执行独立验收。顺序写盘不提供事务回滚，磁盘故障后应核对工作区再决定是否重试。补丁模式仅接收受限的额外参数，不能通过参数切换到可写沙箱。省略该字段时沿用现有构建行为。

见[三组实测方法](docs/HARNESS-TRIAL.md)和[首批结果与取舍](docs/HARNESS-RESULTS-20261217.md)。

## 核心特性

1. **官方开箱预设 + 本机独立托管目录（可自由修改与新增多工厂）**
   - 首次运行 `sf` 时，若 `~/.software-factory/registry.yaml` 不存在，自动将内置官方预设 `software-dev` 物化一份**完全可编辑**的副本到 `~/.software-factory/factories/software-dev/`（可通过环境变量 `SF_HOME` 覆盖），绝不写入 `node_modules`。
   - 支持内置预设：`software-dev`（统一 AetherDesk A2A Hub 通道）、`software-dev-local`（本机直连 CLI 通道）、`minimal`（极简骨架）；可通过 `sf factory create <id> --preset <preset> --default` 创建多个命名工厂（如个人研发工厂、公司隔离工厂），派活时通过 `--factory <id>` 指定目标工厂。
   - 每个托管工厂拥有独立目录树：`factory.yaml`、`projects/`、`pipelines/`、`specs/`、`holdout/`、`runs/`、`ledger/runs.jsonl`。同时保留外部 Git 仓库挂接模式（`sf factory register <factory.yaml> --runs-dir <dir>`）。

2. **五层声明式架构（Factory → Project → Pipeline → WorkOrder → Session）与工具反哺**
   - **`Project`（`projects/<id>.yaml`）**：一工厂研发多产品，收敛仓库路径、分支、测试门禁、技术栈标签与默认风险基线；
   - **`Pipeline`（`pipelines/<id>.yaml`）**：内置可编辑流水线 `feature-dev`、`bugfix`、`release`，按任务类型复用阶段与角色覆盖；
   - **`SharedCapability`**：在 `factory.yaml` 声明工厂级共享工具（CLI / MCP / SDK / Skill），并通过 `providedByProject` 显式标记由本项目产出、反哺工厂调用的双重身份；
   - **确定性继承与安全单调性**：合并优先级 `Factory < Pipeline < Project < WorkOrder`，其中 `forbiddenPaths` 与角色 `deny` 规则始终取并集（只增不减）。

3. **单轨执行传输模式（无重复本地节点）**
   - **`runtime.transportMode: aether-hub`（默认）**：本机（`peer: local`）与跨设备远端 Agent（如 `peer: remote-mac`）统一通过本机运行的 [AetherDesk](https://github.com/5102a/aether-desk) P2P A2A Hub 调度（自动发现 `%APPDATA%/AetherDesk/agent-hub.json` 或 `AETHER_CONFIG_DIR`，YAML 中零 Token）。
   - **`runtime.transportMode: local-only`**：全部角色通过本机 CLI（`kind: local-cli`）零弹窗直连执行，不依赖任何网络中转。
   - 两种模式互斥校验，防止同一工厂内混用导致出现双份本机 Agent。

4. **统一角色抽象层 & 异构 Agent 定义编译**
   - 在 [`factory.yaml`](factory.yaml) 中声明角色 `persona`、`tools.allow/deny`、`mcpServers.allow/deny`、`skills`、`directories.read/write/deny`，并支持通过 `fromFile` 复用 Claude Code / Antigravity / Codex 原生 Agent 定义；
   - 工单 [`specs/<id>.yaml`](specs/example-greet.yaml) 支持引用 `project` + `pipeline`，并通过 `pipeline.roleOverrides` 按任务收窄目录与工具边界；
   - [`src/profiles/compiler.ts`](src/profiles/compiler.ts) 将统一角色定义自动编译为 `agy`、`codex`、`claude` 或 `aether-a2a` 原生运行参数。

5. **单包多界面（SDK · CLI · MCP · HTTP/WS · 原生 Web 控制台）**
   - **内核 SDK**：`@5102a/software-factory/sdk`（官方预设、托管多工厂、项目/流水线/工单管理、会话生命周期、实时事件流）
   - **CLI (`sf`)**：`preset`、`factory`、`project`、`pipeline`、`init/validate/run/resume`、`session`、`trace`、`serve`、`mcp`
   - **MCP Server**：Stdio JSON-RPC 2.0（`sf mcp`）与 Streamable HTTP（`POST /mcp`），支持 Personal HQ 个人总管按项目一键建单派活
   - **HTTP REST + WebSocket/SSE 服务 & 零构建 Web 控制面板**：默认绑定 `127.0.0.1:18920`，写操作强制校验动态 Bearer Token（`~/.software-factory/daemon.json`）与同源保护，内置项目/流水线/共享能力管理、按项目筛选会话与可交互 SVG A2A 拓扑图。

## 升级到 0.11.0

先核对运行中的任务并备份工厂目录。更新 CLI 和守护进程后，运行 `sf version check --no-peers` 核对本机构建，再重新连接 MCP。

- 新增可组合流水线 `sf flow`、三门禁检查点与 UI 改动强制视觉验收门禁（`sf visual-check`）。
- Watchdog 默认静默超时由 `120s` 调整为 `300s`，可通过 `sf serve` / `sf daemon start|restart` 的 `--watchdog-silent-timeout-ms <ms>` 或环境变量 `SF_WATCHDOG_SILENT_TIMEOUT_MS` 自定义（有效范围 `1000`–`86400000` ms）。
- 内置 `scripts/claude-review.mjs` 流式评审包装与脱敏决议诊断（`invalid_decision_diag`），遇到 `structured_output` 为空而 `result` 非空时保持 fail-closed 并记录脱敏错误分类；适配 `agy >= 1.5.32` 无头权限拒绝信封检测。

## 升级到 0.10.0

先核对运行中的任务并备份工厂目录。更新 CLI 和守护进程后，运行 `sf version check --no-peers` 核对本机构建，再重新连接 MCP。

- 只检查已提交的代码时使用 [`sf verify-revision`](#核验两个已提交的版本)。普通 `sf run` 在 `commitMode: verify-only` 下仍可能派发开发任务。
- 检查和评审需要支持[独立隔离](#独立评审的材料范围)。升级前请核对必检命令的写入目录、网络依赖和评审路线。缺少所需能力时，核验会停止。
- 计划预览需用 `--continue-plan` 显式继续。授权默认使用 `audit`，启用 `strict` 前先接入受信宿主。
- [失联核对](#核对失去归属的运行)默认使用 `manual`。先执行 `sf session reconcile <runId> --factory <id>` 查看阻塞项，确认现场后再处理。

## 快速开始

```bash
# 方式 A：全局安装 CLI（首次运行自动在 ~/.software-factory/factories/software-dev/ 初始化官方预设）
npm install -g @5102a/software-factory

# 查看官方预设与当前工厂
sf preset list
sf factory list
sf factory path

# 基于官方预设创建你的个人软件研发工厂并设为默认（可随时直接编辑其 factory.yaml）
sf factory create personal-dev --preset software-dev --name "个人软件研发工厂" --default

# 登记你的项目，并按项目与流水线生成/派发工单
sf project add my-app --factory personal-dev --repo /path/to/my-app --test "pnpm test" --pipeline feature-dev
sf init fix-retry --factory personal-dev --project my-app --pipeline bugfix --goal "Fix retry backoff"
sf run fix-retry --factory personal-dev

# 启动常驻服务与原生 Web 控制面板（http://127.0.0.1:18920）
sf serve --port 18920

# 启动 MCP Stdio Server（供 Personal HQ / Claude / Codex / Antigravity 接入）
sf mcp
```

源码仓开发验证：

```bash
pnpm install --frozen-lockfile
pnpm run test:all
```

## 内核 SDK（子路径导出）

```ts
import { createFactoryKernel, createRemoteFactoryClient } from "@5102a/software-factory/sdk";
import { startFactoryServer } from "@5102a/software-factory/server";
import { startMcpStdioServer } from "@5102a/software-factory/mcp";

const kernel = createFactoryKernel();
const factories = kernel.factories.list();
const session = await kernel.sessions.start({
  factoryId: factories[0].id,
  specPath: "example-greet",
  wait: false,
});
```

### 可选的 AgentOS 本机绑定

根入口 `@5102a/software-factory` 与 `/sdk` 同时导出 `managedProvider`、`checkAgentOs` 和类型 `AgentOsBinding`、`FactoryRole`。此增量须配套构建，不能仅凭版本号推断安装包已支持。原有工厂无需修改。

- `managedProvider(binding)` 为 `local-only` 工厂生成 `local-cli` 配置。绑定指定绝对路径 `binary`、可选绝对路径 `home`、`app`、`space`、`role` 和 1 至 5 个不重复的 `candidates`。可选的 `required` 必须在其中。按阶段分别绑定 `planner`、`builder`、`reviewer`。
- 配置中的 `agentOs` 要求 `preset: codex` 与 `codexBuildMode: patch`，由工厂校验补丁。禁止叠加命令、参数、环境、模型、推理强度和 Claude 原生会话覆盖。使用支持该字段的工厂加载配置，旧版本可能按普通预设执行。
- `checkAgentOs(binding, task, attempt, cwd, op)` 同步启动已绑定的 AgentOS。使用绝对工作目录。`{ operation: "plan" }` 查询计划，`probe` 启动版本探测，`{ operation: "run", tool }` **执行**已获授权的固定工具。此入口拒绝 `prompt`。更换输入或工具须更换尝试标识。返回包含 `agent`、`request`、`status` 和可选运行标识的回执，失败时抛错。

客户端选择与授权由操作者在 AgentOS 侧控制。绑定和预检不会授予权限，也不能替代工厂审批或隔离评审。

## 运行追踪与历史回放

一次运行对应一条 Trace。恢复暂停的运行会沿用它。重新运行会执行新的任务并生成独立记录，可用 `sf run` 的 `--previous-run <run-id>` 或 SDK 启动参数 `previousRunId` 显式关联同一配置、工厂、项目、需求和工单下的上次运行。这里的回放按事件序号重建某次运行当时可见的状态，不调用模型、执行工具、重新审批或重发外部操作。要验证候选流程能否解释一组历史案例，见[存量项目接入与历史回放](#存量项目接入与历史回放)。

### 从改派查到门禁

1. 在「执行追踪」的「历史回捞」中按项目、需求号、执行者、结果或开始时间查找运行。也可从会话详情或「需求交付」中展开的运行进入。先核对工厂、项目、工单与运行 ID，避免把同名需求的不同尝试混在一起。
2. 选择「查看」跟随现场。「调度拓扑」展示本次运行上报的派单、调用和依赖，A2A 拓扑用于查看工厂配置。选中一次尝试后，切换到「Trace 明细」查看时间、执行者、失败类别、证据引用和前次尝试。工具内部细节以适配器能提供的记录为限。
3. 选择「回放」。若有改派记录，点「定位改派」并退到前一事件，检查原尝试和门禁当时等待的条件，再逐步前进。首个尝试失败与后续尝试成功分别保留。分别核对本地验证、投递与线上生效，后续回滚不会改写回滚前的画面。
4. 可逐事件播放，也可按实际间隔播放并跳过长等待。改变播放速度不改动原始耗时。检查结束后选择「回到现场」查看最新记录。

### 判断是否可以继续

- **改派**。派单前失败可以尝试备用执行者。派单后，只有适配器明确确认可安全重试，才可继续改派。超时本身不能证明任务已停止。若副作用不明，调度器停止改派，先由宿主核对原任务和目标系统，再决定是否另行重跑。
- **进程状态**。现场的 `coverage.liveness` 为 `owner_present` 仅表示记录中的进程存在，不能证明任务仍在推进。显示 `unconfirmed` 时，按待核对处理。SSE 心跳只表示连接仍在，历史回放也无法证明进程当前存活。
- **取消**。正在执行的任务须由持有控制器的内核发出中止请求。其他进程调用 `kernel.sessions.cancel` 时会返回 `cancelled: false` 和 `reason: "owner_unconfirmed"`。等待中的任务会在锁内复核等待回执。即使取消请求已受理，仍须核对最终结果与外部副作用。

### 只读查询

### 执行保护和异常核对

- 本地 CLI 与检查命令在 POSIX 下独立成组。执行器只采样进程关系和启动时间，单次调用采样超过 64 个进程，或 Node 执行器累计收到超过 16 MiB 输出时中止。取消、超时或主进程退出后核对原进程组及已观察到的独立子进程。短于采样间隔且已脱离父进程的独立进程可能无法追溯。Windows 使用隐藏窗口和进程树终止机制。
- Trace 工具事件用 `peakProcesses` 表示采样峰值，`processExited` 表示已跟踪的进程是否退出。清理无法核实时停止改派。只有宿主确认未启动子进程时，CLI 才允许尝试已配置的备用执行者。旧审批若有同工厂、项目、需求、工单、流水线的后续通过记录，异常中心提示对照，保留原审批。
- `firstFailureSpan` 保留首次异常，`stopReason` 标识最终停止原因。交付工具的尝试次数和末次结果见 `deliveryActivity`，确认交付和线上生效仍需独立业务回执。读取旧记录只识别固定原因码，历史快照不读取未来的错误信息。
- CLI 从结构化供应方结果读取使用量。费用或令牌未完整上报时，汇总仅展示已知数值及不完整标记。工具覆盖率表示已看到的调用边界，无法替代子进程核对。

以下用 `sample` 工厂中已存在的合成项目 `demo` 举例。使用同一版本的 CLI，从列表选取运行 ID，再从明细选取实际存在的序号。示例中的 `RUN_ID` 和 `12` 都需替换。列表可加 `--q` 检索标识，或用 `--status timeout` 查找含超时的运行、`--status gap` 查找记录不完整的运行。

```bash
sf trace list --factory sample --project demo --limit 10
sf trace get RUN_ID --factory sample --project demo
sf trace replay RUN_ID --factory sample --project demo --at-seq 12
sf trace get RUN_ID --factory sample --project demo --after-seq 12
```

显式配置的工厂可用 `--config ./factory.yaml` 替换 `--factory sample`。MCP 读取工具为 `sf_list_traces`、`sf_get_trace` 和 `sf_replay_trace`。传入 `factoryId`，读取单次运行时提供 `runId`，按需传入 `projectId`、`afterSeq` 或 `atSeq`。

```ts
import { createFactoryKernel } from "@5102a/software-factory/sdk";

const kernel = createFactoryKernel();
const scope = { factoryId: "sample", projectId: "demo" };
const [row] = await kernel.traces.list({ ...scope, limit: 10 });
if (row) {
  const detail = await kernel.traces.get(row.runId, scope);
  console.log(detail.coverage);
  const failure = detail.events.find(event => event.status === "failed");
  if (failure) {
    const past = await kernel.traces.replay(row.runId, { ...scope, atSeq: failure.seq });
    console.log(past.projection.status, past.projection.spans);
  }
}
```

显式配置也可使用 SDK 的 `configuredTraces("./factory.yaml")`，直接调用返回对象的 `list`、`get` 和 `replay`。读取单次运行会返回 `summary`、`events`、`coverage` 和 `projection`。只想查看历史时应使用 `atSeq`，不能用限制事件条数的 `limit` 代替。

### 接入实时流和断线补读

沿用工厂守护进程。以下 GET 路径均相对于 `/api/v1/factories/:factoryId/traces`。通过请求头 `Authorization: Bearer …` 或 `X-SF-Token` 提供守护进程令牌，不要把令牌放入 URL、日志或示例数据。在工厂范围内，传入 `projectId` 才会按项目精确筛选。不同项目的同名需求须分别查询。省略该参数时，列表可能包含多个项目和未绑定项目的运行。

| 查询 | 路径后缀 | 结果 |
| --- | --- | --- |
| 历史回捞 | 无 | `{ traces: [...] }`，可用 `q`、`status`、`from`、`to`、`offset` 和 `limit` 筛选或分页 |
| 明细或增量 | `/:runId` | `afterSeq=N` 只返回序号大于 N 的事件，当前投影仍可包含更新的结果 |
| 历史回放 | `/:runId/replay` | `atSeq=N` 查看截至 N 的事件和投影 |
| 实时流 | `/:runId/stream` | SSE 的 `trace` 携带事件，`coverage` 携带覆盖信息 |

按运行保存最后连续收到的序号。断线后用 `afterSeq` 或 `Last-Event-ID` 续读，二者同时提供时采用较大值。按事件 ID 去重。按 `seq` 还原接收顺序，`occurredAt` 表示发生时间，`ts` 表示入库时间。查看 `parentSpanId`、`previousSpanId`、`links` 区分父调用、前次尝试和额外依赖，时间相邻不足以证明因果关系。

### 缺口与数据边界

- 每次运行单独追加到运行目录下的 `trace/events.jsonl`，保留原有 `events.jsonl`。旧运行优先读取可识别的历史事件，缺少事件时只能依据可用快照展示有限状态。恢复等操作变更旧运行前，系统会尝试固定当时能验证的历史记录。带 `coverage.legacy` 的记录仍不完整，不补造调用关系。
- 检查 `gaps`、`pending`、`issues` 和 `lastSeq`。发现缺号时从缺口之前补读，仍缺失的区间按未知处理。`complete` 仅表示追踪记录连续，不能保证采集了执行者内部的每次操作。
- 仅提供脱敏的标识、类别、摘要及证据引用。不要将提示词、内部思考、原始命令、路径、日志、错误正文、凭据或用户数据写入追踪字段。缺失的费用、调用细节和未核实的外部结果都保留未知。完整的执行者内部调用、远端任务健康检查和隔离环境重执行需要另行接入，无法由回放推断或触发。查看 Trace 不授予读取原始制品、恢复任务或重试外部写入的权限。

### 宿主上报与恢复

受信任的本地宿主可调用 `kernel.traces.recordTool(runId, scope, input)` 写入实际发生的工具调用。提供精确的工厂和项目范围。用已记录的 `agent` 或 `dispatch` 的 `spanId` 作为 `parentSpanId`，给出调用标识 `spanId`、工具标识 `tool`、状态 `status` 和来源事件标识 `sourceEventId`。一次调用从开始到结束沿用同一调用标识，每次状态变化使用新的事件标识，重送同一事件时复用原标识。该接口不能写入审批或门禁结论。

查询、回放和订阅不清空待写队列。`sf serve` 在启动时和运行期间定期分批检查已登记工厂，尝试把暂存事件和已有业务回执补入 Trace。内嵌服务设置 `writeDescriptor: false` 时不开启该定时任务。获准维护本地数据的宿主也可用 `kernel.traces.recover(runId, scope)` 处理指定运行。两种方式都只补录追踪数据，不恢复工单、重试工具或代替审批。

`coverage.issues` 出现 `business_pending` 时，业务回执尚未同步，现场投递与线上生效结果暂按 `unknown` 处理。补录后重新查询 `coverage.pending`、`issues` 和实际证据。若出现 `receipt_mismatch`，当前回执与追踪记录不一致，运行状态及三项结果均按未知处理。补录追加新事件，不覆盖先前的历史。指定 `atSeq` 回放时只看截至该序号的证据，不把当前进程状态或待同步提示套到过去。

### 合成验收

从源码的 `apps/software-factory` 目录运行。测试在临时仓库中使用合成工单和本地服务，避免连接真实执行者或发布平台。

```bash
pnpm install --frozen-lockfile
pnpm run build
node --test dist/tests/trace-journey.test.js
```

核对三类场景。

1. 从 CLI 显式配置恢复运行，首次尝试失败，改派时断开再续读 SSE。回放到首次失败时，不应出现后续尝试及其工具调用。
2. 模拟投递、线上生效与回滚。检查早期投影不变、重跑另存记录、同名需求跨项目隔离。
3. 暂时阻断追踪写入并记录一次人工干预。恢复写入条件后重启守护进程，确认只补入该条干预记录，工单仍在等待审批。

## 同一主目录中的项目发现

Web 与 CLI 默认共用 `~/.software-factory`。自定义实例需给两个入口传递相同的 `SF_HOME`。每个工厂保留自己的传输模式、项目、流水线和运行目录。用 `sf factory list` 查看当前注册表，用 `sf project list --factory sample` 查看指定工厂的项目。

Web 刷新时会检查当前主目录的 `factories/<id>/factory.yaml` 和同级 `projects/` 中的有效项目声明。尚未注册的工厂出现在“本机发现 · 待关联”，点击关联后才启用。发现不会改写已有注册记录、跟随目录软链或访问项目仓库。打开 `/?factory=sample` 可直接选中对应工厂，默认工厂保持不变。

## 存量项目接入与历史回放

用一条已有交付路径生成 `DeliveryTreeDraft`，再用未参与推断的需求检验节点、并行依赖、批准、版本、环境和交付证据。`onboard` 和 `replay` 只做分析。回放匹配后可用 `check` 生成独立的项目配置，逐节点核对执行条件。三个命令都不会注册项目、创建工单或触发发布。

### 本地接入

在独立工作目录保存报告，避免把导出数据写进目标仓库。准备两组脱敏历史记录，选择同一流程类型下的不同需求。旧项目的需求号可映射为 requirementId，平台作业和审批环节使用稳定且互不冲突的 step。

```sh
# 根据仓库和参考记录生成草案，用独立记录验证
sf project onboard --repo ./legacy --history references.json --replay holdout.json > report.json

# 需要语义映射时，显式选择宿主信任的本地 Agent
sf project onboard --repo ./legacy --sop ./exports/release.md \
  --config ./factory.yaml --agent local-codex \
  --history references.json --replay holdout.json > agent-report.json

# 冻结已有草案，回放另一批历史。不会重新扫描或调用 Agent
sf project replay --tree agent-report.json --replay another-batch.json
```

未传 `--agent` 时使用本地规则，报告标注 `mapper: offline`。Agent 模式要求显式指定 `local-only` 工厂和 `local-cli` 的 codex、custom 或 `cli-agent` 提供方。映射器在临时目录接收 stdin，Codex 使用只读计划模式和专用 JSON schema。自定义程序须在 stdout 返回符合提示中 schema 的 JSON，避免输出进度文本。映射器失败会报告错误，不会静默改用规则。独立验证记录和隐藏检查内容不进入提示。Agent 能看到筛选后的 SOP 片段、历史步骤标签和配置项标识。只使用已获准处理这些数据的宿主和模型。启动本机 CLI 不能保证其模型后端离线。

本地 SDK 提供相同能力。已登记的项目可通过 `kernel.projects.onboard(projectId, { history, replay, agent }, factoryId)` 引用项目必验项。隐藏检查只保留匿名序号。直接调用 `onboardProject` 无需初始化内核。

```ts
import { onboardProject, replayDelivery, localMappingAgent } from "@5102a/software-factory/sdk";

const { tree, replay } = await onboardProject({
  repo, history, replay: holdout,
  agent: localMappingAgent(config, "local-codex"),
});
const next = replayDelivery(tree, anotherBatch);
```

### 证据范围

- SOP 可通过 `--sop` 指定本地 Markdown 或文本导出。默认查找根目录和 docs 下的 SOP、delivery、release 说明，缺失时回退到 AGENTS.md、CONTRIBUTING.md 和 README.md。编号和箭头表示先后关系。条件、缺失或无法归类的步骤需要复核。
- 仓库扫描限于根目录和 apps、packages、services 的直属子项目。识别 package.json 中常见检查脚本、npm / pnpm / Yarn 锁文件、Makefile 检查目标、GitHub Actions 作业与 needs、GitLab CI 作业、needs 及 stages。不展开模板或矩阵，不读取 .env，不跟随扫描到的符号链接。单个文本源上限 256 KiB，候选证据上限 500 条。按子项目和交付路径分批接入较大仓库。
- 历史记录由宿主从权威来源导出为 JSON 数组，参考和回放文件结构一致。每个需求使用一个独立标识，每个步骤提供一个最终事件，按真实顺序排列。参考记录和回放记录的需求号不得重叠。重复、跳过、失败、拒绝或回滚会暴露差异。导入前先整理同一操作的通知重发和重试。真实审批、制品及凭证有效性仍由原平台核验。

```json
[
  {
    "requirementId": "sample-42",
    "version": "build-42",
    "events": [
      { "step": "test", "status": "passed", "evidenceRef": "check-1" },
      { "step": "build", "status": "passed", "version": "build-42", "evidenceRef": "artifact-1", "requires": ["test"] },
      { "step": "approval", "status": "approved", "version": "build-42", "evidenceRef": "approval-1" },
      { "step": "deploy", "status": "succeeded", "version": "build-42", "environment": "production", "evidenceRef": "deploy-1" },
      { "step": "live", "status": "live", "version": "build-42", "environment": "production", "evidenceRef": "health-1" },
      { "step": "delivery", "status": "delivered", "version": "build-42", "evidenceRef": "archive-1" }
    ]
  }
]
```

标识符用字母或数字开头，允许点、连字符和下划线，最长 96 字符。可选的 `label` 是供映射器理解的原始步骤名称，`requires` 指直接前置节点，`kind` 可显式指定语义。事件状态支持 passed、succeeded、approved、delivered、live、failed、rejected、rolled_back、skipped、unknown。不同环境的部署使用不同步骤 ID，同一需求按一个制品版本核对。版本可以在需求之间变化。evidenceRef 只填非敏感引用，不填原始日志、URL 或凭据。

### 读懂候选树和回放结果

- `tree.nodes` 按拓扑排序，`requires` 表示实际依赖。节点包含执行者、确认方式、预期状态、失败处理、证据索引与候选命令名。通过 `tree.sources` 回查 SOP 行号、配置项或历史事件位置。通过 `tree.checks` 核对命令和工作目录。命令只供人工核对，启用前需验证依赖准备、权限及脚本副作用。
- `binding` 区分 local-check 候选命令、project-policy 既有必验项、human 人工确认、host-adapter 外部适配及 unresolved 暂无入口。`tree.gaps` 记录未映射证据、条件和冲突。映射器不能创建任意 shell 动作或把明确审批降为普通完成。摘要用于发现内容变化，不提供签名认证。
- `replay.cases` 按需求返回匹配节点数和差异。退出码 0 为 matched，2 为 mismatch，3 为 unverified，1 表示输入、图结构或调用错误。无独立回放或仍有映射缺口时不能得到 matched。历史一致性只说明样本符合候选图，不能证明工具已安装、平台已接入或生产已授权。

### 从候选树生成项目配置

在仓库外的私有目录执行。沿用映射时的仓库、参考记录和自定义 SOP，提供独立验证记录。无需再次调用映射 Agent。

```sh
# 默认只检查映射、依赖和主机工具。--out 可省略，指定时仅新建文件
sf project check demo --tree report.json --repo ./legacy \
  --history references.json --replay holdout.json --out demo.json > readiness.json

# 审阅项目脚本及依赖后，显式试跑同一组本地检查
sf project check demo --tree report.json --repo ./legacy \
  --history references.json --replay holdout.json --run-checks > trial.json
```

- 有既有项目策略时，给 `onboard` 和 `check` 同时指定 `--base-project <project.yaml>`。原生项目使用 `--base-project ./legacy/.software-factory/project.yaml`。两次必须指向相同仓库。既有必验项、隐藏检查、默认值和外部输入声明随配置保留。隐藏检查只由原项目验证器执行。
- 复核当前来源和独立回放后，仅将没有环境绑定、所有前置都能在本地执行的仓库检查按拓扑顺序追加到 `requiredGates.deterministic`。每个 `requires` 引用前面唯一的检查名。前置失败时独立分支继续，受阻检查的回执包含 `blockedBy` 和 `exitCode: -1`，表示未启动。旧配置不声明依赖时沿用原行为。
- 输出为 v1 `ProjectConfig`。确认后可由宿主按已有方式加载到工厂的 `projects/<id>.json`，在 WorkOrder 中用 `project: demo` 引用。工单仍需声明意图、风险和允许范围。配置包含仓库绝对路径及可能的私有策略，仅限本地保存。回放有差异、映射缺口未消除或没有可独立运行的本地检查时不生成文件。缺工具或试跑失败时仍保留候选配置供排查。
- `--run-checks` 会在临时副本上运行受信任的 Make 目标及包管理器命令，包括仓库自行定义的生命周期脚本。副本排除 Git 元数据、常见私有文件、现有依赖目录和构建产物，遇符号链接等特殊文件会停止。子进程使用独立主目录、精简环境和离线包管理设置，结束后删除副本。**这不提供操作系统级文件或网络隔离。** 不可信代码需由宿主在受控环境中验证。正式工单沿用原有工作树及验证环境。

### 逐节点读报告

| 字段 | 含义 |
| --- | --- |
| `localStatus` | `ready` 仅表示本地工具已找到，`passed` 表示本次已试跑通过。其余为 blocked、failed、unavailable 或 unverified。范围限于编译出的本地检查 |
| `nodes[].capability` | automatic 可本地运行，missing_environment 缺环境或输入，missing_adapter 缺适配，manual 需人工，project_verifier 沿用项目验证器，host_ready 仅表示宿主探测可用，unknown 表示缺少可信探测结果 |
| `compiled`、`execution` | 是否纳入本地试跑，以及本次实际状态 not_run、blocked、passed 或 failed |
| `requires`、`blockedBy`、`missing`、`next` | 静态前置、本次未满足的直接前置、缺失工具或依赖、下一步 |
| `results`、`evidenceRef` | 试跑命令名、退出码、耗时和超时标记，或宿主能力探测的证据引用。报告不收录命令原始输出 |

`check` 退出 0 表示整棵树均可本地检查，是否实际通过看 `localStatus`。1 表示输入或调用错误，2 表示回放不符，3 表示尚未验证，4 表示有节点需要补齐条件，5 表示本地检查失败。比如构建已通过但还需生产审批时，`localStatus` 为 passed，整体退出 4。外部发布、线上生效与投递仍需按本次运行、版本和环境取得独立回执。

```ts
import { checkProject } from "@5102a/software-factory/sdk";

const { project, report } = await checkProject(tree, {
  repo, projectId: "demo", history, replay: holdout,
  // 可选。仅查询宿主已有的能力清单，不在探测中执行外部动作
  probe: async request => {
    const match = await inventory.lookup(request);
    if (!match) return undefined;
    return { ...request, status: match.status, evidenceRef: match.evidenceRef };
  },
});
```

已登记项目使用 `kernel.projects.check(projectId, tree, { history, replay: holdout, runChecks: true }, factoryId)`。两种 SDK 入口均返回独立配置和报告。保密的 `project` 不应作为报告发送。宿主探测需绑定 projectId、treeDigest、id、kind 和 environment，返回 available、missing_environment、missing_adapter 或 manual。证据失配会标记 unknown。历史审批与宿主可用性均不会授予本次操作权限。

## 可组合流水线

`sf flow` 和 Web 的「组合流水线」共用 `kernel.compositions`。原 `PipelineConfig`、`sf pipeline` 和六阶段工单可继续使用。已有 `executionNodes.kind: pipeline` 表示外部状态读回。嵌套调用使用 `uses`。已有 `sf parallel plan` 会创建真实调度计划，只查看执行图请用 `sf flow preview`。

### 从一个项目开始

工厂目录中的 `compositions/shared/` 放通用定义，`compositions/projects/<projectId>/` 放该项目的定义。目录只读取普通 YAML 或 JSON 文件。入口可引用固定版本的组件，组件也能独立预览和执行。最多展开两层和 256 个叶节点。同一组件多次引用时，调用别名决定独立的节点路径。

已有 `requiredGates` 的项目自动得到 `project/verify-only@1` 组件。它直接引用原检查名和 `requires`。以下入口存放在合成项目的 `compositions/projects/sample/preflight.yaml` 中。

```yaml
apiVersion: software-factory/v2
kind: PipelineDefinition
id: preflight
revision: 1
level: entry
nodes:
  - id: verify
    uses: project/verify-only@1
  - id: complete
    op: join
    needs: [verify]
```

```bash
sf flow list --factory demo --project sample
sf flow recommend --factory demo --project sample --requirement example --goal verify
sf flow preview project/preflight@1 --factory demo --project sample --requirement example --goal verify
```

预览不创建执行记录或锁，不调用模型、验证脚本或外部查询。审阅目标、Git 版本、门禁及缺口后，给启动请求传入预览返回的 `planDigest` 和一个新的 `requestId`。使用原幂等键和原参数可找回同一次运行。显式启动才进入既有调度器，离线可用隔离的 `SF_HOME` 运行 `sf scheduler tick`。该命令会检查这个主目录中的其他已启用工厂。

```bash
sf flow start project/preflight@1 --factory demo --project sample --requirement example --goal verify \
  --plan-digest "$PLAN_DIGEST" --request-id example-start
sf flow runs --factory demo --project sample
sf flow status "$RUN" --factory demo --project sample
sf flow explain "$RUN" --node verify/unit --factory demo --project sample
sf flow retry "$RUN" --node verify/unit --factory demo --project sample
sf flow retry "$RUN" --node verify/unit --factory demo --project sample \
  --execute --revision "$REVISION" --retry-digest "$RETRY_DIGEST" --request-id example-retry
```

`retry` 默认只预览，列出重做、保留、等待和受阻的节点。执行须带本次修订和重试摘要。等待中的节点用 `resume` 或宿主的 `signal` 重新核对，已明确失败的节点不能靠普通通知重新执行。取消使用 `cancel`。`resume` 和 `cancel` 都要传入 `--revision` 与 `--request-id`。执行结果不明时先确认原进程、原会话或外部事实。过期通知不能覆盖新回执。

### 目标和证据

| `--goal` | 可采信的结果 |
| --- | --- |
| `inspect` | 只诊断选定检查或观察项，保留其前置约束，不签发项目准出、交付或生效证明 |
| `verify` | 在工厂主目录的 `checkouts/<rootRunId>` 验证固定 Git 基线，覆盖全部项目必验和绑定工单附加项，不含项目当前工作区的未提交改动 |
| `develop` | 通过受信宿主绑定一张已有工单并执行原六阶段。只接受本次独立评审、检查和变更证据，保持 `verify-only` |
| `review` | 读取独立评审证据，同时核对基线、候选摘要、作者和评审人。未决讨论阻止通过 |
| `acceptance` | 对已绑定环境读取验收证明。测试环境通过不会更新正式环境状态 |
| `delivery` | 核对目标、报告内容摘要、确认时间和外部回执 ID。只生成报告时继续等待 |
| `live` | 核对同一发布标识、目标比例、实际运行版本与生效证据。回滚事件会唤醒重新查询 |

`check` 只能选用项目登记的命令。仓库内的附加必验必须先在工厂侧核准。命令在单独的检出目录和精简的离线环境运行，仅使用可信脚本。临时目录无法提供操作系统级隔离，网络和文件权限由宿主负责。命令盲测应绑定 `--spec`，使用该工单的私有 `holdout/<specId>/`。不支持的盲测环境会等待，不会作为成功计入。检查脚本、基线或策略发生实质变化时，预览新运行并通过 `--previous-run` 关联旧记录。

`observe` 仅读取宿主回执，`needs` 表示顺序，`with` 声明实际消费的输入或上游输出。只在 `with` 中使用 `input.<端口>` 或 `<直接依赖>.<输出>`。`--inputs` 接收由不透明引用组成的 JSON 对象。可选观察项的 `when` 支持对声明过的 Boolean 或 Enum 输入作等值判断，例如 `{ input: input.mobile, equals: "true" }`。宿主须明确允许可选，Enum 值须在其白名单中。缺值时等待，不能条件跳过门禁或消费可能被跳过的输出。

```yaml
apiVersion: software-factory/v2
kind: PipelineDefinition
id: acceptance-only
revision: 1
level: component
inputs: { target: TargetRef }
nodes:
  - id: deployment
    op: observe
    capability: environment
    with: { target: input.target }
    outputs: { proof: EnvironmentProof }
  - id: samples
    op: observe
    capability: acceptance
    needs: [deployment]
    with: { environment: deployment.proof }
    outputs: { report: ReportRef }
outputs: { report: samples.report }
```

### 宿主与兼容会话

在 `createFactoryKernel({ homeDir, compositionHost })` 注入本地受信绑定。配置文件、HTTP、MCP 和普通通知均不能提供可执行函数或签发批准。独立 CLI 进程不会自动加载其他进程中的宿主回调。

- `observers(request)` 只读取本机能力表。每个 `FlowObserver` 绑定 `node`、`contract` 和 `queryNode`。契约包含输入输出类型、版本、可用性，以及可选的 `requires`、`milestone` 和 `proves`。前例的 `acceptance` 应声明 `requires: ["environment"]` 与 `proves: "acceptance"`。回执必须匹配本次查询的运行、节点、事件、修订、计划摘要和目标版本。宿主只能返回安全证据标识。外部账号及原文留在项目侧。
- `approval(binding)` 仅读取当前有效的决定。决定须匹配工厂、项目、根运行、目标、计划和输入摘要，并携带证据、决定及有效期。红灯阻断。普通事件只触发重新查询。检查在超时或中断后仍有进程存活时保持 `reconciling`，只有可信 `confirmedExit` 核对相同尝试后才能恢复。
- `session.authorize(binding)` 只能授予指定既有工单的启动许可。使用 `{ id: build, op: session.v1, pipeline: feature-dev }`，配合 `--goal develop --spec <id>`。审批、修复预算和独立评审仍由原会话执行。一次组合最多绑定一个子会话，不重复套用本地检查。恢复读取原 `sessionId`，未核实的中断不会另派任务。
- 读取资料用 `list / get / diff / recommend / preview / listRuns / getRun / explain / previewRetry`，变更用 `start / resume / retry / cancel / signal`。HTTP 位于 `/api/v2/factories/<factoryId>/projects/<projectId>/flows` 和同级 `flow-runs`，所有请求校验令牌及来源。MCP 仅提供 `sf_flow_list`、`sf_flow_preview`、`sf_flow_get` 和 `sf_flow_explain`。
- 推荐只比较当前定义与同项目的工作流、SOP、回放和差异。可传 `--workflow-version` 查看指定版本。候选须人工审阅。原流程回放匹配不能证明新编排已验收，推荐不会激活流程、训练策略或启动任务。
- 冻结计划、状态和回执保存在工厂运行目录的 `.compositions/`。发布新定义时递增 `revision`。旧运行继续使用原图。回退前停止接纳新任务、核对在途执行、保留原记录，使用隔离的运行目录。原 `parallel` 自动提交、集成和回滚须由工厂显式设置 `runtime.commitMode: commit`。缺少集成 QA 回执时无法通过。

### 按需求设置三个固定人工关口

在受信工厂的 `factory.yaml` 选择以下策略。未声明 `approvalMode` 的工厂保留原有审批方式。启用新模式后，只允许仅验证的执行方式，自定义并行执行器无法绕开工单进入开发。

```yaml
runtime:
  approvalMode: three-gates
  commitMode: verify-only
```

每次交付由工厂、项目、`requirementId`、`cycleId` 共同标识。完整交付正常需要三次人工决定。只做本地验证的任务无需合码或发布批准。程序先核对事实，缺前置材料时等待补齐，保留没有依赖的工作。红灯仍阻断。工单上已有的独立强制审批和平台权限仍单独生效。

| 关口 | 人确认的材料 | 系统再次核验的内容 |
| --- | --- | --- |
| 开发前 `development` | 全部工单的目标、非目标、路径范围、验收标准、依赖及版本、基线和执行清单 | 绑定每个 Spec 与本周期唯一的 runId。绿灯和黄灯共用本次决定。每次派发前复核，范围或审批改变即停止 |
| 合码前 `merge` | 本期实际差异、目标分支、候选提交、CI、独立评审、逐条验收和是否具备上线条件 | 候选的文件、原始字节摘要、删除和执行位与本地验证结果逐项一致。目标更新、未关闭讨论、模拟验收和待处理的验收例外都会阻止准出 |
| 上线前 `release` | 已合入提交、制品摘要、目标环境、发布标识、灰度阶梯和回滚方案 | 只接受绑定本次合码决定的合入回执。制品或灰度改变时只重审上线关。实际生效还须有同版运行时证据 |

受信宿主用 `createFactoryKernel({ homeDir, compositionHost, checkpointHost })` 接入。先用 `kernel.requirements.save` 登记验收标准和工单清单，再注册工单或调用 `requirements.decompose`。此模式下绿灯、黄灯工单落为待执行 Spec，不会直接入队或逐张申请。红灯任务保持阻断。

- `checkpointHost.snapshot(scope)` 返回当前 `CheckpointSnapshot`。每个工单分配独立的 `runs[specId]`，组合开发使用导出的 `sessionIdFor(run, node)`。外部输入声明的版本必须有同版的前置依赖证据。没有外部依赖时明确传 `prerequisites: []`。宿主只提供可信的本地快照，项目逻辑与访问凭据留在宿主侧。
- `kernel.checkpoints.sync(scope)` 根据权威读回推进状态。绑定的组合运行在调度时也会核对待决关口。宿主收到状态变化时复调 `sync`，通知本身不能包含决定。预览、`inspect(scope)`、`list({factoryId, projectId})`、`get({ ...scope, cycleId })` 不创建审批。读取 `material` 查看完整待审内容。Web 在「组合流水线」显示只读摘要与成组例外。项目级 `GET /api/v2/factories/<factoryId>/projects/<projectId>/checkpoints` 不返回审批人和原始回执。
- `checkpointHost.readDecision(request, material)` 只读回经身份验证的当次人工决定，未决定返回 `undefined`。未消费的批准每次使用都需能复核。决定须准确绑定 `approverId`、范围、关口、请求、材料摘要和有效期。不得从请求内容自动生成肯定答复。模型、历史意见、启动许可、CLI 的 `--approve` 和 Web 请求均不能代签。
- `kernel.checkpoints.ready(target)` 在合码或上线前重新核对精确目标及当前回执。它只表示是否具备条件，不提供写入权限。软件工厂不会由此提交、推送、合码、放量或回滚。已经发生的动作还须由宿主独立读回 `requestId`、`approvalEvidenceRef` 和 `executedAt`。有效期内执行、过期后才送达的回执只能用于确认完成。结果未知时先核实，只有证明未执行的 `unapplied` 才允许重开已过期的外部决定。
- 记录保存在工厂运行目录 `.checkpoints/`。变更只失效相关关口及后续凭据。已经完成的合码保留执行证据，过期的旧 CI 不会触发重复合码。回滚或缺失生产读回不能作为当前生效证明。候选完整性检查会扫描受跟踪文件，暂不接受符号链接、子模块、稀疏检出、部分暂存冲突等不明确的候选。

### 普通节点的 Auto ADR

`check` 由程序核实。普通 `observe` 在读回与版本匹配后，可由受信宿主设置 `FlowObserver.autonomy`。未配置的观察项沿用原行为。独立评审、合码、放量、生产节点和三个人工关口不能使用 Auto ADR 代替审批或证据。

1. 宿主将审核过的规则绑定到具体观察项，显式设置 `policy.enabled`、`policy.pins` 和当前 `adrs`。用 `autonomyAdrDigest(record)` 获得版本摘要，保存审阅时的值。每次读取都重新生成许可清单会破坏版本约束。只有手工登记的有效 `auto_allow`，且工厂、项目、流水线、角色、阶段和标签符合规则时才能自动处理。
2. `auto_deny` 直接阻断。规则冲突、版本变动、未命中、`ask_human` 或 `escalate_human` 交由人复核。缺失、失败或模拟的证据不能靠裁判判绿。普通节点需要语义判断时，指定 `policy.agent` 的门禁、单元和阈值，注入 `agent(binding, signal)` 返回绑定当前证据摘要的结构化裁判结果。
3. 同一尝试的相同证据在低置信转人后不会反复调用模型。宿主的 `exception(binding)` 只能返回该节点的当次人工决定。同一批处理可复用 `interventionRef` 计一次干预，每项仍需独立校验绑定。自动处理、轮询和重放不计入人工干预。重新运行时，只有明确关联原运行且计划摘要一致的成功结果才能解除原计划的阻断。换一个目标验收通过不会覆盖之前的拒绝。

可运行 `pnpm run build` 后执行 `node --test dist/tests/composition-session.test.js dist/tests/checkpoint-*.test.js dist/tests/autonomy.test.js dist/tests/observation-*.test.js`。示例使用隔离 Git 仓库和合成角色、平台回执与人工决定，只用于本地工程验证。

## 等待、恢复和本地验证

旧版 v1 配置仍可加载。升级时请先核对以下行为变化。

- 独立评审应返回单个 JSON 对象，`approved` 必须是布尔值。`summary` 为字符串，`blockers` 和 `suggestions` 为字符串数组。旧调用方省略这三个说明字段时仍使用空值。明确的 `false` 会保留原始拒绝。只有本轮引用有效的代码阻塞项才可按开发工单的预算派修复。`"false"` 等字符串、重复字段、额外字段、批准与阻塞项并存或多个矛盾结果都会使运行以 `review_invalid_decision` 停止。请先核对执行影响和适配器输出，再发起独立评审。
- 工厂默认使用 `runtime.commitMode: verify-only`。本地验证通过后保留工作树，即使 `cleanupWorktreeOnPass: true` 也不会清理未提交的改动。宿主在工厂的 `factory.yaml` 显式配置 `runtime.commitMode: commit` 才允许引擎在隔离分支提交，使用 Git 当前身份和 hooks。该设置适用于整个工厂，请只给可信项目启用。工单批准不授予提交权限。外部 CLI、Agent 和检查命令自身的权限仍由宿主隔离。
- `runtime.worktreesDir` 可指定工作树根目录。相对路径基于工厂配置目录，子目录名为 runId。缺省保留原来的 `runs/<runId>/worktree`。已有目录会阻止创建。
- 可给不同工单设置相同的 `metadata.requirementId`，或在 `sf init` 时传入 `--requirement demo-1`。未指定时使用工单 ID。调用本地 SDK 的 `kernel.sessions.byRequirement("demo-1")` 按工厂、项目和工单查看各次运行。
- 只有 `paused_for_approval` 和 `waiting_inputs` 可恢复。前者按 `summary.actions` 选择操作，真实待批项使用 `sf resume <runId> --approve`，若回执含 `wait.approvalId` 还需加 `--approval-id <id>`，严格模式还需 `--grant <ref>`。后者在构建前缺少输入时，补齐条件后执行 `sf resume <runId>`。两种黄灯策略均需明确批准。重启后可从 `sf status` 查看等待项，追踪补录不会自动恢复这些任务。运行中断、失败、取消、红灯或完成后先核对副作用，需要重试时创建新运行。旧暂停单若缺少快照，须重新规划。
- 恢复会核对当前工单、计划、有效角色、工厂配置、目标与 Git 基线。已绑定的输入版本变化时须重新规划。审批和执行时限分别使用 `governance.approvalExpiresAt` 和 `limits.deadlineAt`，均填写带时区的 ISO 时间，继承时取最早值。执行预算 `maxTotalMinutes` 排除审批等已记录的暂停时间，并约束正在运行的执行者和检查命令。模型调用取剩余预算、工单截止时间、有效审批期限、步骤和供应方超时中的最短时限。检查命令保留显式超时，未指定时使用步骤时限。回执保留总耗时 `durationMs`、累计等待 `waitingMs` 和执行耗时 `executionMs`。
- 本机 `local-cli` Builder 缺少输入或审批时，须在修改前停止，首行单独输出 `SF_WAITING_INPUTS`，随后说明待确认项。SF 核对工作树无变更且 HEAD 仍是基线后进入 `waiting_inputs`（`builder_input`），停止后续验证。查看 Builder 结果并补齐依据后，取消旧等待项，重新规划并按原规则审批。已派发的工作树不能用 `resume` 重放。有改动时保留现场并报错。
- `aap-recipe` 在构建前探测 `aap recipe --help`。缺少明确的 run 子命令时进入 `waiting_inputs`，不触发修复。若宿主使用其他适配器，请在项目中声明受支持的 `type: command` 检查，变更契约后重新规划。

### 独立评审的材料范围

- 宿主按工厂、项目、运行、评审节点、验证轮次和本次调用封装材料。检查前固定变更摘要，评审前后及门禁前检查现场与检查原件。评审收到工单目标与范围、完整差异、变更文件、`intent.contextFiles` 指定的必要调用方、检查结论及本轮引用表。请逐个列出必需文件。评审不加载角色记忆、技能文件、过往对话、私人检查脚本或日志。
- 评审不使用会话页的差异预览上限。源码快照和差异各限 8 MiB，缺文件、链接、无法完整表示的文件或超限都会阻断自动采信。只读任务沿用固定提交间的 `changeDigest`。普通任务在检查前后对比路径、文件内容及可执行位。
- 代码阻塞项写成 `CODE [本次引用ID] 缺陷说明`，只允许使用表中的 `change` 或 `diff` 引用。其他拒绝写成 `PROCESS [本次引用ID] 原因`。不同运行、轮次和尝试的标识不可互用。证据不匹配时保留拒绝，停止采信并提示独立核证。引用校验只能确认材料和结构化结论，无法证明自然语言分析正确。
- 模型仍只返回原有四个字段。宿主将 `reviewProof` 单独写入状态与回执，`reviews/` 内每次调用独立保存绑定、材料摘要、实际派发、引用、可观测的拒绝原因和结论摘要。`invalidatedBy` 表示返回后的复核发现证据已变化。拒读记录来自宿主检查、隔离运行器和适配器报告，未上报的进程内部错误不可逐次统计。

本地 CLI 只在支持进程隔离的主机运行。macOS 使用 `sandbox-exec`，Linux 需要能够启用命名空间的 `bwrap`。仅开放必要的系统运行库、入口程序、本次只读快照和独立的 HOME 与临时目录。禁止网络和继承宿主认证环境。无法隔离时请使用已获准的无工具文本接口或独立核证。Windows 暂无本地 CLI 评审隔离实现。备用路线执行同样的校验。

开发单的 Aether A2A 评审仅支持 `patch` 模式。受信 Hub 需在 `task.metadata.reviewIsolation` 独立返回 `mode: "artifact-only"`、实际提示与原始回复文本的 SHA-256（`promptDigest` 和 `resultDigest`）以及 `deniedReads: 0`，且不携带历史。缺失证明或仅在模型文本中声称已隔离都会阻断采信。宿主必须独立保证该元数据的来源。现有 Hub 未实现该约定时应先切换评审路线。固定提交核验仍排除 A2A。

### 核验两个已提交的版本

在工单卡片中展开「只读核验已提交版本」，或使用独立入口。基线和目标必须是同一仓库内可读取的完整提交 SHA。核验会重新执行检查和独立评审。需要只看历史结果时用 `sf trace`。

```sh
sf verify-revision fix-retry --factory personal-dev --base-sha "$BASE_SHA" --head-sha "$HEAD_SHA" --unit frontend
sf session show "$RUN_ID" --factory personal-dev
```

- 本地 SDK 调用 `kernel.sessions.verifyRevision({factoryId, specPath, baseSha, headSha, unitId, wait: true})`。HTTP 使用带写鉴权的 `POST /api/v1/factories/:factoryId/verify-revision`，远端 SDK 使用 `client.sessions.verifyRevision(factoryId, options)`。MCP 工具名为 `sf_verify_revision`。旧服务无此能力时停止，禁止用普通启动接口代替。可选 `projectId` 限定项目，`unitId` 区分并行交付单元。
- 核验使用固定的两个 Git 对象。变更清单覆盖改名两端、删除和文件模式。不能可靠处理的文件类型、不可读对象和不完整比较都会阻断。核验计划由内核生成，沿用原有准入、依赖、资源、输入版本和时间预算。黄灯需要在等待后独立批准，不能在启动时预批。
- 源码检出到一次性独立仓库。门禁命令和本地 CLI 评审进程使用单独的环境和可写临时目录，禁用网络，源码只读。macOS 使用系统 `sandbox-exec`，Linux 需要可用的 `/usr/bin/bwrap`。缺少可靠隔离时不运行这些命令。依赖联网、登录态、在源码目录安装依赖或写入构建产物的命令可能失败，请把缓存和报告写入 `TMPDIR`。检查进程的写限制不代表对所有本机文件的读隔离。
- 要求独立评审批准。可使用已配置的无工具文本评审接口或受限的本地 CLI。仅有 Aether A2A 评审路线、必需 AAP 配方或缺少可用评审时停止。测试中的 mock 仅用于合成工厂。任何检查失败、拒绝或证据缺失均不会派发开发、修复或提交。
- 回执 `revision` 保留两端 SHA 和变更摘要，`workspace.commitSha` 只表示 SF 自行创建的提交。该操作不新建交付提交，也不确认交付或生效。重复核验仍用同一专用接口和完整 SHA，可用 `previousRunId` 关联上次运行。

普通 `sf run` 即使配置 `runtime.commitMode: verify-only` 也可能调用 builder。允许首次开发、失败后禁止修复时设置 `limits.maxRepairRounds: 0`。明确排除 build 的阶段列表不能作为普通开发单执行。自然语言中的「只读」不会替代专用核验入口。

### 固定版本的交付证据

在工单中预先声明 `executionNodes`。同一条流水线的版本必须等于 `headSha`，环境相同，仅最后一个节点可以声明 `live: true`。投递使用单独的 `delivery` 节点，绑定具体的 `target`。提交或部署信息后到时，保留原工单和回执，另存一份工单并用 `previousRunId` 关联后续核验。

本地检查和独立评审通过后，`receipt.targetProof` 固定仓库变更、基线、提交、输入版本、检查、评审和节点清单。读回使用这份回执的摘要，后续事件不会修改原件。Git 对象缺失、仓库或输入改变、证据原件不符时，保留历史，撤销当前确认。旧运行可以查看原始进度，未绑定提交时只显示原本的本地结果。看起来像 Git 提交的版本必须有本地证明才能继续观测。

受信 SDK 宿主用 `bindVerifiedRun(kernel, binding, connect)` 连接自己的只读适配器。`binding` 包含 `factoryId`、`projectId`、`requirementId`、`runId`、`baseSha`、`headSha`、可选 `unitId` 和按声明顺序排列的全部外部 `nodes`。工厂和项目内的目标必须完全匹配。`connect` 返回实现 `recover()` 和 `onEvent({ eventId, nodeId })` 的观察器。先恢复待处理事件，再接受通知。通知只携带标识。宿主通过 `sessions.signal` 的 `queryNode` 按 `verifiedTarget` 和节点回查，重复事件去重，上游回滚或证据更新会使旧下游失效。

会话的 `deliveryEvidence` 分开给出 `local`、`pipeline`、`delivery` 和 `live`，以及 `firstBlocker` 和 `gaps`。宿主工具活动与制品登记只供对照。预发布检查成功不能替代投递回执或独立的生效读回。需求的 `verifiedStages` 只汇总所选的已核验证据，按工单、交付单元、提交对与环境分组，缺少单元标识的固定版本逐次列出。重拆时可以用 `requiredRunIds` 明确选择一组必需运行。缺失或被替代的运行不能贡献成功。`specIds` 中列出的工单仍须全部覆盖。

### 分轮证据与会话状态

- `sessions.get` 完整详情的 `verificationRounds` 按轮展示检查清单、首错、是否完整及原件引用。末轮仍由 `lastChecks` 和回执 `checks` 提供。检查索引在运行目录 `checks/` 下，日志按轮、序号和调用区分。读取确定性日志时校验实际保存字节的 SHA-256，再应用展示长度限制。旧单文件按原样读取，旧名在新运行中只解析到末轮的唯一匹配项。无法重建已被覆盖的历史原件。
- Holdout 原件单独保存在 `private-checks/`，常规日志接口不提供原件。中断可能只留下部分输出，缺失或损坏的证据应人工复核。保留期内请按完整运行归档，避免只复制最后一次回执。
- `summary.health` 只对原状态为 running 的会话提供实时判断。进程退出为 `needs_reconciliation`，证据冲突或无法确认归属为 `unconfirmed`，仅长时间无进展为 `silent`。列表显示最后活动时间与事件序号。此查询不会修改回执、释放调度占位、终止进程或重派。先核对工作树、租约、子进程、远端任务及外部影响。
- `summary.actions` 区分预览、待审批、待比较、已替代和依据不可用。预览需显式 `sf resume <runId> --continue-plan` 进入准入，绿灯可能立即执行，黄灯仍需独立审批。已有后续本地通过时先核对差异，只有仍需执行原单时才使用 `sf resume <runId> --approve --compared-run <newerRunId>`。如回执含 `wait.approvalId`，同时指定 `--approval-id <id>`。新通过记录或 `previousRunId` 本身不会自动作废旧单。
- 受信宿主可以在旧运行目录提供只读的 `supersession.json`，包含 `runId`、`receiptDigest`、`replacementRunId`、`replacementReceiptDigest` 和不透明的 `evidenceRef`。两份回执必须属于同一工厂、项目、需求、工单、流水线和交付单元。只有明确替代依据才能产生此记录。依据失效后停止快捷操作，保留历史记录。SF 不从聊天文本猜测替代关系。

### 核对失去归属的运行

默认 `runtime.recoveryMode` 为 `manual`。启动扫描只报告，状态查询不会执行接管。即使长时间静默，仍存活的进程也不能接管。命令行先预检，核对返回的 `holds`、`proposedStatus`、`reason` 和 `snapshotDigest`。

```sh
sf session reconcile <runId> --factory <factoryId>
sf session reconcile <runId> --factory <factoryId> --confirm <snapshotDigest>
```

只有 `canApply` 为真且人工确认后才执行第二条。SDK 和 RemoteClient 使用 `recovery.reconcileRun(runId, factoryId, options)`，MCP 使用 `sf_reconcile_run`，HTTP 使用带鉴权的 `POST /api/v1/sessions/:id/reconcile`。这些入口默认只读。回写需同时传入 `dryRun: false` 和预检产生的 `expectedSnapshot`。锁内重新核对归属、状态、心跳、追踪、工作树、基线、输入与租约。现场变化须重新预检。

- `native_resume_ready` 表示原任务具备接续条件。确认后仍停在 `waiting_inputs`，须执行 `sf resume <runId> --factory <factoryId>`。`continuation` 为 `verify` 时从独立验收继续，为 `repair` 时仅对原 Claude 会话反馈，为 `patch` 时只提取并应用原 AD 已完成的补丁。启动扫描不自动消费该票据。使用 SDK 时在启动、预检、确认和恢复时传入同一 `homeDir`。保留 SF 的 `native-turns/`、原工作树、Trace 和 Claude 原会话文件。不要将这些私有目录提交到版本库。
- AD 仅在本机 Hub 描述文件目录可写且与工作区隔离时持久化加密任务引用。SDK `recoverAetherTask({runId, taskId, agentId, peer, hub})` 只读查询。`taskId` 使用 `nativeAttempt.taskRef` 摘要，其他参数须对应原提供方。需要取消时由有权宿主显式传 `action: "cancel"`，先查原任务，仅未终结时尝试一次取消，之后独立查询。取消响应丢失也不会重复发送。凭据或端点改变时保留待对账状态。[实测及边界](docs/NATIVE-RECOVERY-20261218.md)
- 从未派发且没有副作用的早期执行转为 `waiting_inputs`，等待显式 `sf resume` 再走准入及审批。没有可核验接续点且已经执行过的任务不能重派，确认收尾后以 `failed_error` 保存核对报告与工作树。原等待回执若存在则单独保留。
- 归属不清、未收尾的本地或远端动作、未释放租约以及写入中断都保留占位。`activeCount` 是活跃数量，`heldCount` 是待核对占位，`runningCount` 同时计算两者。只有可信 SDK 宿主可用 `recoveryHost.readSettlement` 独立回读本次快照下所有待核对动作的收尾凭据。证据不能替代归属核验、释放租约或触发重试。
- `inspect` 禁止恢复写入。只有显式启用 `startup` 才允许启动时按同一套检查收尾，满足早期安全条件的运行才交给调度器重新准入。无法确认的执行始终保持原状。

### 排查本地自检失败

如果 macOS 宿主的只读适配器使用 `sandbox-exec` 并报告 `permissions exit 71`，先在相同执行环境中测试系统能否应用沙箱策略。下面的命令只启动 `true`，无需模型、网络或登录态。

```sh
/usr/bin/sandbox-exec -p '(version 1)(allow default)(deny file-write*)' /usr/bin/true
```

- 若出现 `sandbox_apply: Operation not permitted`，在已授权的本机原生终端对照运行同一命令。仅受限环境失败时，检查宿主对嵌套沙箱的限制。保留只读保护，在获准的环境重跑原自检。无法执行时保留阻塞状态。
- 若探针成功，继续核对适配器的实际策略、可执行文件路径和原始退出码。探针无法验证角色登录或项目门禁。

若必验失败，在相同基线、工具链、并发度和检查范围下比较干净副本与候选改动的原始报告。按文件、完整用例名和失败原因核对，保留两份证据。仅凭摘要、失败数或一次复现无法认定测试不稳定。基线已出现的失败仍会阻断必验。

### 项目检查和外部输入

以下为合成的 ProjectConfig 片段。工单可以替换 `defaults.gates` 中的默认数组。项目顶层 `requiredGates` 始终参与执行，工单可追加检查，同名且定义不同会被拒绝。

```yaml
defaults:
  gates:
    deterministic:
      - { name: unit, command: "node --test" }
requiredGates:
  deterministic:
    - { name: toolchain, command: "node --version" }
  holdout:
    - name: contract
      type: command
      command: 'node "{{holdoutDir}}/verify.mjs" "{{worktree}}"'
      inputs: [artifact, settings]
externalInputs:
  artifact: { owner: release, version: build-1 }
  settings: { owner: release }
```

仅检查实际引用的输入。缺少版本或超过可选的 `expiresAt` 时按 owner 汇总到 `wait.gaps`。宿主负责提供可信且不含敏感信息的版本标识，并在检查中读取实际制品。为 settings 补齐 version 后恢复，黄灯会继续等待批准。每条检查的 `inputVersions` 记录当时的版本，`kernel.sessions.get(runId)` 的 `staleChecks` 或 SDK 的 `staleChecks(receipt.checks, project)` 可找出应重验的检查。历史回执保持原样。回执的 `evidence.local` 表示本地结果，交付和线上生效在没有外部证据时均为 `unknown`。

### macOS 本机只读 Claude 评审

`scripts/claude-review.mjs` 是可选的评审入口。先构建本包，在 `local-only` 工厂为 reviewer 单独配置 `local-cli` 的 Claude 预设，使用受信的脚本绝对路径和本机 `~/.local/bin/claude`。规划和构建保持原配置。脚本要求 SF 编译的 `sf-reviewer`、显式 effort、允许 Read/Grep/Glob、禁止 Write/Edit/Bash，拒绝未知参数。在真实运行前用隔离夹具验证沙箱确实阻止向工作树、SF 主目录和项目仓库写入。

```yaml
kind: local-cli
preset: claude
command: /trusted/software-factory/scripts/claude-review.mjs
timeoutSec: 1830
extraArgs: [--permission-mode, plan, --tools, "Read,Grep,Glob", --no-session-persistence, --strict-mcp-config, --disable-slash-commands, --setting-sources, user]
env:
  SF_HOME: /trusted/factory-home
  SF_REVIEW_PROJECT_ROOT: /trusted/project
  SF_REVIEW_IDLE_SEC: "360"
  SF_REVIEW_DEADLINE_SEC: "1800"
  SF_REVIEW_RETRIES: "3"
  SF_REVIEW_BACKOFF_SEC: "30"
```

后四项为默认值。有效流事件重置空闲计时，诊断心跳不重置。只有本次启动的只读进程组已退出，且失败属于空闲超时、限流或临时服务错误时才重试。等待时间按指数增长，默认 30、60、120 秒，各加减至多 20%。认证、权限、参数、无效决定和外部中断直接失败。总时限覆盖所有尝试和退避，超时耗尽返回 `review_timeout_exhausted` 和退出码 124。检查标准错误中的尝试、增量、空闲与退出记录，保留独立评审和必验项。

外层 provider 超时需覆盖总时限并留出进程清理时间，流水线 `stepTimeoutSec` 还应覆盖 provider 租约。按其他阶段实测耗时另配 `maxTotalMinutes`。失败终态在核对副作用后用 `sf run <spec> --previous-run <id>` 启动新运行，沿用同一工厂、项目、工单及需求标识。必须重新执行相应审批与检查。

### 外部写入协调

本地 SDK 的 `coordinateAction(homeDir, action, adapter)` 只协调显式接入的动作。所有写入者需共享同一台机器的本地目录，并使用一致的环境和目标标识。动作包含稳定的 `id`、`action`、`target`、`environment`、`scope` 和 `version`。宿主提供以下回调。

1. `query()` 从权威来源读回该动作的结果，返回 `applied`、`absent` 或 `unknown`。仅在明确确认没有生效时返回 `absent`。读回不确定时禁止写入。
2. `authorize()` 核验当前授权，返回匹配全部字段且带有效 `expiresAt` 的授权，或返回 undefined 拒绝。历史 ADR 和运行回执不能授权。
3. `execute()` 按稳定 ID 发起幂等写入。引擎在调用前落盘待核对标记，调用后再次查询。中断后使用原动作重试，确认结果前同一目标上的其他写入会被阻止。

锁与确认记录只在本机有效。平台侧幂等、跨设备互斥和真实授权由适配器与宿主负责。工厂不会自动对任意 shell 命令或模型工具调用套用此接口。

## 泳道实拍对照 UX

新 `feature-dev` 工单按实际变更自动判定。页面、组件、样式改动或工单显式指定视觉验收时，本地 `passed` 后仍须取得本轮泳道实拍、逐状态设计对照和人工决定。缺证据时等待，真实失败或未解决 blocker 阻断。只有人工可豁免，豁免和 mock 均不能记作真实 E2E 通过。纯后端等非页面改动在回执中给出路径依据。

在工单中使用 `visualAcceptance: { required: true, states: [desktop, mobile] }`。交付前让受信宿主刷新证据，执行 `sf visual-check <run-id> --factory <id>`，非零退出即停止。CLI、控制台和 SDK 区分本地结果与交付状态。参见 [工单模板](docs/visual-order.yaml) 和 [实拍、审批及 SDK 接入流程](docs/visual-acceptance.md)。

## 通用执行节点

`PipelineConfig` 和 `WorkOrder` 顶层都可以声明 `executionNodes`。流水线节点在前，工单可追加节点，不能覆盖同名节点。没有该字段时沿用原有流程。旧引擎会忽略此字段，含节点的工单须使用支持它的引擎，回退前请隔离新版工单和运行目录。

以下是同一需求下的下游工单片段，假设上游工单 `prepare` 也声明了 `requirementId: sample-1`。

```yaml
metadata: { id: verify, title: Verify, requirementId: sample-1, riskLevel: green }
executionNodes:
  - { id: ready, kind: work_order, specId: prepare }
  - { id: environment, kind: resource, capabilities: [linux, browser] }
  - { id: plan-review, kind: approval, decisionGate: assess }
  - { id: report, kind: delivery, target: reports }
  - { id: deploy, kind: pipeline, version: build-7, environment: demo }
  - { id: verify-live, kind: pipeline, version: build-7, environment: demo, live: true }
```

在工厂配置中声明资源和可复用的裁判策略。下面的 judge 指向宿主已经配置的 `decisionUnits` 中的模型。可以使用 `decision-api` 概率裁判或 `openai-compatible` LLM。

```yaml
runtime:
  resources:
    worker-one: { capabilities: [linux, browser], enabled: true }
decisionGates:
  assess:
    unit: judge
    minConfidence: 0.9
    questions:
      - { id: ready, primitive: yes_no, proposition: "Does the plan cover all stated requirements?" }
```

| 节点 | 执行条件和证据 |
| --- | --- |
| `work_order` | 同工厂、项目、需求、仓库和基线的最新运行通过，工单快照、输入版本、上游依赖仍有效。记录 `dependencyRuns`，上游换版后重新规划。仅确认先后关系，不合并代码或复制产物。 |
| `resource` | 每单最多一个，必须同时满足全部能力。排除禁用和超过 `expiresAt` 的资源，优先占用额外能力最少的空闲资源。共享本机 home 的执行者从构建到结束独占资源，验证命令可读 `SF_RESOURCE_ID`。实际设备接入由宿主负责。 |
| `approval` | 默认人工确认。设置 `decisionGate` 后，按工厂策略判断计划和需求，只有明确、可信的正向判定可自动确认该节点。 |
| `delivery` | 宿主须从目标读回对应运行的证据，所有声明目标均确认后投递才是 confirmed。 |
| `pipeline` | 按声明顺序跟踪一个环境中的一个版本。节点使用同一发布序列的递增 revision。只有末节点可声明 live，且需明确读回 live。构建成功、部署成功或模型判定均不能单独证明线上生效。 |

除资源外，节点都可引用工厂命名的 `decisionGate`。工单、投递和流水线节点先验证事实，再进行可选的语义复核。缺证据不会调用模型。模型返回否定、置信度不足、异常或规则变更时转人工。强制门禁 `downstream: gate` 不调用模型。自动确认只影响该节点，不能授权外部动作或跳过黄灯、红灯和必验项。模型输入可能含需求、计划摘要及非敏感的读回标识，宿主应按数据边界配置允许使用的模型。

含执行节点的工单每次暂停审批都会生成独立的 `wait.approvalId`。使用回执中完整的 `nextAction`，或向 `sessions.approve` 传入该编号和 decision。重复使用上一轮编号会被拒绝。资源或依赖就绪后仍用 `sf resume <runId>`。

### 宿主读回与人工干预

本地 SDK 的 `sessions.observe` 只调用宿主提供的查询函数，不发起投递、审批或发布。宿主先用 `(await sessions.get(runId)).progress.receiptDigest` 对应的摘要关联投递物，并在目标侧读回该摘要。禁止用本地期望值补齐缺失的回执。以下为合成读回示例。

```ts
const detail = await kernel.sessions.get(runId);
const proof = await kernel.sessions.observe(runId, async () => ({
  kind: "delivery", nodeId: "report", target: "reports", status: "delivered",
  runId, receiptDigest: detail.progress!.receiptDigest!, revision: 1,
  eventId: "demo-receipt-1", evidenceRef: "receipt-1",
}));
```

- 每条读回绑定 runId、receiptDigest、nodeId、revision、eventId 和 evidenceRef。后两个字段使用非敏感的字母数字、点、下划线或连字符标识，最长 128 字符。重复事件幂等，冲突事件或节点旧 revision 会被拒绝。
- 投递状态可为 `unknown / failed / delivered`。发布节点还需提供 version 和 environment，状态可为 `unknown / running / failed / succeeded / live / rolled_back`。先到的下游记录不能越过前置节点。回滚或重新部署会让旧生效记录失效。
- `(await sessions.get(runId)).progress` 返回当前投递、线上生效、节点观测和人工干预次数。使用 `sessions.reviewObservation(runId, eventId, "confirm" | "reject")` 复核待确认的最新观测。原始本地回执不改写，后续观测保存在运行目录的 `progress.json`。
- 每次已受理的人工批准、拒绝、取消和观测复核各计一次。额外干预通过 `sessions.recordIntervention(runId, {id, kind: "unblock"})` 登记，kind 支持 clarification、unblock、retry、other。同一运行内按 id 去重。自动判定、自动修复、等待、普通恢复和重复通知不计。按工单查看 `sessions.byRequirement(id)` 中的 interventionCount。旧运行没有完整的干预记录，不追溯推算。

## 本地事件与等待恢复

宿主可在自己的进程中订阅一个工厂。订阅会先复核该工厂内等待输入的运行。上游完成、资源释放或登记项目更新后，按当前条件尝试恢复。敏感审批和计划预览不参与这类自动恢复。

```ts
import { watchReadySessions } from "@5102a/software-factory/sdk";

const watcher = watchReadySessions(kernel, "sample", ({ runId, result, error }) => {
  console.log(runId, result?.outcome ?? error);
});
await watcher.idle();  // 等待本轮复核结束
// 宿主退出前停止订阅
watcher.stop();
```

其他进程可以向 `sf signals --factory sample` 的标准输入逐行发送 JSON，就绪条件限于 `dependencies`、`resources`、`external_inputs` 和 `verifier_environment`。进程在输入结束后退出。每行应包含 factoryId、runId、eventId、receiptDigest 和 trigger。receiptDigest 来自对应等待回执的 `detail.progress.receiptDigest`。相同事件重发使用同一个 eventId，条件发生新变化时使用新 ID。已就绪的任务会执行已配置的角色，需在获准环境使用。

在本地 SDK 中，宿主可额外提供 `readApproval` 或 `queryNode`。审批只接受当前工厂、项目、运行、等待原因、节点、审批标识和回执摘要匹配的有效批准。读回还需要明确的 `decision: "approved"`、带时区的 expiresAt 以及非敏感 evidenceRef。严格模式需要下文的完整宿主证明。审批事件不能自带批准决定。宿主负责核实签发方、权限、目标和时效。

```ts
const detail = await kernel.sessions.get(runId, factoryId);
const signal = {
  factoryId, runId, eventId, receiptDigest: detail.progress!.receiptDigest!,
  trigger: "observation" as const, nodeId,
};
const result = await kernel.sessions.signal(signal, host);
// 进程异常中断后，重新关联同一宿主再重放未完成的通知
await kernel.sessions.recoverSignals(runId, factoryId, host);
```

- 运行通过本地验证后，`queryNode` 按工单声明的 pipeline 顺序查询。宿主用项目脚本核对当前外部状态，返回匹配本次请求的 NodeObservation。状态未确认、目标不符、回滚或需要复核时停止推进。delivery 节点单独核对。Web 会话详情展示当前有效的节点及其证据引用。
- 工厂生成观测的 eventId 和 revision，宿主必须回传这两个字段并验证外部证据的真实目标、版本、环境与时序。外部通知只有唤醒作用。不要注册来自事件负载的脚本或命令，也不要把进程退出 0 直接视为交付成功。
- 运行目录的 `signals.json` 保存已受理通知和处理结果，`progress.json` 保留证据。并发占用时由宿主按原事件 ID 重投。已经启动但执行结果未知的任务须先核对实际副作用。此入口不会启动驻留进程，不提供公共 webhook，不自动发起平台写操作。

## 从需求追踪交付

以下示例使用本地 SDK 和已登记的合成项目。先在隔离的工厂目录中准备 `sample` 工厂和 `demo` 项目。假设同一需求包含准备、验证两张工单，两张工单均设为 `project: demo`、`metadata.requirementId: sample-1`，工单 ID 为 `prepare` 和 `verify`。

### 一条需求下的多张工单

```ts
const factoryId = "sample", projectId = "demo", requirementId = "sample-1";
kernel.requirements.save({
  projectId, requirementId, title: "导出汇总报告",
  acceptance: ["生成报告", "校验报告总数与输入一致"],
  specIds: ["prepare", "verify"],
}, factoryId);
const requirement = await kernel.requirements.get(requirementId, projectId, factoryId);
for (const order of requirement.workOrders) {
  console.log(order.specId, order.runs[0]?.nextAction ?? "尚未运行");
}
```

保存 `Requirement` 只登记标题、验收条件和关联工单，不创建或启动工单。已有工单和历史运行也会按工厂、项目和需求号归组。每张工单保留重跑历史，最新一次决定该工单当前的本地验证、投递与线上生效状态。缺少外部证据时保留 `unknown`。执行耗时、等待耗时和人工干预按历史记录累计，`costUsd` 只统计有记录的决策费用，缺项时为 `null`。

### 在运行前审阅流程版本

沿用上文的候选树、参考记录与独立回放集。项目和仓库取自登记信息，流水线默认采用项目默认值，也可在选项中指定 `pipelineId`。

```ts
const before = kernel.workflows.list(projectId, factoryId).find(w => w.active);
const draft = await kernel.workflows.save(projectId, tree, { history, replay: holdout }, factoryId);
console.log(draft.version, draft.gaps, draft.replay.status);
if (before) {
  console.log(kernel.workflows.compare(projectId, before.version, draft.version, factoryId));
}
```

保存 `WorkflowDefinition` 时重新核对来源和回放，不执行项目检查命令。比较结果列出节点、来源、流水线、回放和缺口变化。消除缺口、通过独立回放并完成人工审阅后，再调用 `kernel.workflows.activate(projectId, draft.version, factoryId)`。启用只切换项目的活动版本，不改写流水线。新运行在流水线匹配时固定该版本，未绑定的运行显示 `workflowVersion: null`。同名流水线配置变化后须重新核验。切换版本不会替换在途运行的原始引用。

### 找到等待节点和审批依据

```ts
const latest = await kernel.requirements.get(requirementId, projectId, factoryId);
const run = latest.workOrders.find(o => o.specId === "verify")?.runs[0];
if (run) {
  console.table(await kernel.nodes.list(run.runId, projectId, factoryId));
  const approvals = await kernel.approvals.list(projectId, factoryId);
  console.table(approvals.filter(a => a.runId === run.runId && a.status === "pending"));
}
```

- `NodeInstance` 展示记录中的执行者、尝试次数、耗时、等待原因、等待对象和证据引用。查询不触发重试。遇到 `stale` 时先重新核对输入和上游运行，不能沿用旧的成功证据。
- `ApprovalRequest` 区分人工决定、宿主核验和模型判断。人工处理时，从最新待办原样取出 `factoryId`、`projectId`、`runId`、`receiptDigest`、`reason`、`scope` 和已有的 `nodeId`、`approvalId`。兼容审计模式调用 `kernel.approvals.decide` 时传入这些字段及 `source: "human"`、`decision: "approve" | "reject"`、非空依据 `basis` 和带时区的未来时间 `expiresAt`。过期或绑定不符时重新查询，不能重放旧批准。
- 批准可能恢复执行。宿主负责核验操作者身份和权限。模型建议不能替代强制人工审批，恢复权限不涵盖付款、提交、发布或外部写入。外部操作仍由宿主按独立授权执行并读回。

### 授权溯源和迁移

1. 先用 `sf session approval-audit --factory <id> [--project <id>]` 或 `kernel.approvals.audit({ factoryId })` 读取可用历史。默认 `runtime.approvalProvenance: audit` 保留既有调用方式。未独立核验的决定和启动预批标记为「依据不详」。历史原文保持不变，`source: human` 不能证明某个具体人做过决定。
2. 在受信本地宿主接好审批系统后，可给试点工厂配置 `runtime.approvalProvenance: strict`。旧等待如缺少绑定或配置已变，应核对后重新规划。配置回退不会解除已按严格模式创建的等待。工厂目录和 SDK 宿主属于本地信任边界，请限制写权限。摘要用于检测绑定变化，身份认证由审批系统完成。
3. 新授权绑定当前待批回执、审批 ID、动作范围、交付单元、计划、输入版本、策略、基线和观测事件。宿主按 `requestDigest` 独立查证，核对人、动作、目标和有效期。`actorRef`、可选 `relayRef`、`executorRef` 和 `evidenceRef` 只用不透明标识。`version` 为递增正整数。请勿存入私聊、账号、令牌或原始消息。只把 `grantRef` 交给执行入口。

`host.readApproval` 应返回受信审批系统保存的完整 `HostApproval`，没有适用决定时返回 `undefined`。下例的 `host` 由本地应用注入。不要用请求体、模型输出或默认文案拼装证明。

```ts
import { createFactoryKernel } from "@5102a/software-factory/sdk";

const kernel = createFactoryKernel({ homeDir, approvalHost: host });
const request = (await kernel.approvals.list(projectId, factoryId))
  .find(row => row.runId === runId && row.status === "pending");
if (request?.approvalId) {
  const { approvalId, receiptDigest, nodeId, scope, reason } = request;
  const target = { factoryId, approvalId, receiptDigest };
  const grant = await kernel.approvals.capture(runId, target);
  if (grant) {
    await kernel.approvals.decide({
      ...target, projectId, runId, nodeId, scope, reason, grantRef: grant.grantRef,
      decision: grant.decision === "approved" ? "approve" : "reject",
    });
  }
}
```

- 严格模式的 `approve: true` 只会请求检查已有授权。启动和并行派发先落实际待批快照，配置了 `approvalHost` 的 SDK 可查询它所覆盖的黄灯授权。没有匹配记录时保留待批。就绪信号也只能由受信宿主独立回读。计划预览、节点确认、黄灯执行与观测确认分开核验。
- CLI 使用 `sf resume <runId> --approve --approval-id <id> --grant <ref>` 或 `sf session approve <runId> --approval-id <id> --grant <ref> [--reject]`。Web、HTTP、RemoteClient 和 MCP `sf_resume_session` 传 `grantRef`。这些入口无法签发或撤回授权。相同授权重投只返回当前结果，冲突和失效引用不增加执行。观测决定只确认对应事件，仍以 `progress.lock` 串行化。
- 已登记的授权保存在本地运行的 `authorizations/`。受信宿主应把撤回事件同步到 `kernel.approvals.revoke(runId, { ...target, requestDigest, grantRef, version }, revocationRef)`。授权在等待兄弟节点或资源期间失效，会在首次工作区写入前重新等待。已执行的动作不因撤回而回滚。
- 受信宿主显式替代待批运行时调用 `kernel.approvals.supersede(runId, { factoryId, receiptDigest, replacementRunId, replacementReceiptDigest, evidenceRef })`。审批、撤回和替代先锁定同一交付单元，再锁定运行并核对当前版本。并发冲突需重新读取待办。所有外部写入仍需 `coordinateAction` 与独立的 `ActionGrant`。

### Web 控制台与 HTTP

在「需求交付」选择项目，打开「需求」新建需求并逐行填写验收条件。关联新工单后，在已获执行授权的环境中启动运行，展开运行查看节点和阻塞原因。「流程版本」用于比较和启用版本，创建版本使用本地 SDK。「审批待办」用于查看历史和处理当前请求。

HTTP 路径前缀为 `/api/v1/factories/:factoryId/delivery/`，每个请求都要带唯一的 `projectId` 查询参数。写请求需要守护进程令牌，审批请求体还需带上与路径、查询参数一致的工厂和项目 ID。

| 目的 | GET | POST |
| --- | --- | --- |
| 需求 | `requirements`、`requirements/:id` | `requirements` |
| 流程 | `workflows`、`workflows/:version`、`workflows/compare`（另传 `from` 和 `to`） | `workflows/:version/activate` |
| 节点 | `nodes`（另传 `runId`） | 无 |
| 审批 | `approvals` | `approvals/decide` |

### 用合成项目验收

从源码的 `apps/software-factory` 目录运行以下命令。测试使用临时 Git 仓库与模拟执行体，无需连接真实发布平台。

```bash
pnpm install --frozen-lockfile
pnpm run build
node --test dist/tests/delivery-journey-v05.test.js
```

核对同名需求跨项目隔离、切换流程后在途单保留原版本、重启后审批仍绑定原回执，以及重跑与外部回滚后的证据状态。该用例模拟回滚后，预期本地验证仍为 `passed`、投递仍为 `confirmed`、线上状态变为 `rolled_back`。完整回归使用 `pnpm run test:all`。模拟结果只证明本地流程和证据处理行为。

### 升级与回滚

- 升级前暂停派单，核对在途操作，备份工厂配置目录、运行目录和未提交工作树。需求元数据存放于运行目录下的 `.requirements`，流程历史保存在工厂配置目录的 `workflows-*.local.json`。外接目录须一并备份，按本地私有数据管理。
- 保留 `apiVersion: software-factory/v1`。默认 `verify-only` 及恢复条件见[等待、恢复和本地验证](#等待恢复和本地验证)。旧暂停单只有在快照完整且复核通过时才可恢复。若缺少快照，先核对副作用，再从原工单创建新运行，保留旧回执。
- 回退流程时，先比较版本并确认匹配的流水线配置，再显式启用合格的旧版本。回退软件时停止新版本写入，保留升级后记录，在隔离副本中用旧包与升级前备份验证。旧包可能采用不同的提交策略，不要让两个版本共用可写目录。回退本地版本不会撤销外部投递或发布，须由宿主另行核对。

## 许可证

采用 [Apache License 2.0](LICENSE) 发布，依赖声明见 [NOTICE](NOTICE)。
