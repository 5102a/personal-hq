# M2-06 旧 Web Stage 1 就绪对照表

- 任务：`GOAL-OKR-01 / M2-06`（NSIS `unsigned-dev` 安装包 + 干净环境验收 + 本对照表）
- 范围：**本切片不改动 `apps/software-factory/**`**，不改旧 Web 行为、不下线任何旧 Web 功能；本文档仅是对照表与阶段口径初稿。
- 依据（均为本仓库源码静态盘点，未访问运行中的服务）：`apps/software-factory/web/index.html`、`web/*.js`、`apps/software-factory/src/server/index.ts`、`apps/desktop/docs/M1-06-READONLY-VIEWS.md`、`apps/desktop/src/**`、`apps/desktop/src-tauri/src/lib.rs`、`apps/desktop/src-tauri/src/proc.rs`。

## 0. 结论摘要

1. 旧 Web 控制台有 **10 个主 tab（`data-tab`：global、projects、flows、delivery、trace、config、memory、decisions、sessions、doctor）**，以及顶栏动作：`#btn-refresh-all`、`#btn-open-register`、`#btn-open-create-factory`、`#btn-set-default`、`#btn-doctor`、`#btn-discover`、`#btn-notifications-bell`、`#version-coherence-badge`。静态盘点中带写语义的调用点**不少于 15 处**（建厂、挂载、设默认、项目/规格新增、调度 tick、熔断复位、异常 ack/resolve、会话动作、ADR 新建与 supersede、scope 写入、决策执行、工作树清理、守护进程关停、ws-ticket 等）。
2. 桌面端当前 `generate_handler!` 共注册 **8 个 IPC**：其中 **6 个状态/只读查询**（`desktop_get_status`、`pa_get_brief`、`pa_get_history`、`pa_get_projects`、`ad_probe_hub`、`desktop_get_db_status`）与 **2 个窗口/退出控制**（`desktop_window_hide`、`desktop_app_quit`）。**未注册任何 SF/数据写命令**，也没有任何 SF 写入口。
3. 桌面端导航 `NAV_SECTIONS` 共 **7 个分区**（overview、projects、sessions、traces、bots、pa、doctor），`ViewRouter` 映射 **7 个路由视图**；`src/views/` 下共 9 个 `.tsx` 文件，其中 `ViewRouter.tsx` 是路由器、`VirtualizedLogsView.tsx` 是被复用的日志组件。`src/views/data/sources.ts` 中生产默认来源 `pipelines`、`sessions`、`logs`、`traces`、`bots` 全部 `available: false`，诚实展示 unavailable，不伪造数据。
4. 因此 **Stage 1 冻结口径成立**：旧 Web 保留全部现有读写能力但**不新增写功能**；桌面端继续只读推进。Stage 2 / Stage 3 触发条件与待报清单见第 4、5 节，**Stage 3 清单为初稿，需首席确认**。

## 1. 阶段口径定义

| 阶段 | 口径 | 本切片动作 |
|---|---|---|
| **Stage 1（当前）** | 旧 Web 维持现状运行、**不新增写功能**（不新增写接口、不新增写界面、不改变既有写语义）；桌面端只读推进 | 仅记录对照表，不改旧 Web |
| **Stage 2（只读窗口）** | 桌面端在隔离环境完成安装/卸载/静默启停验收，且 SF 只读代理全部接通并有真实数据证据后，桌面端成为**默认只读入口**；旧 Web 仍保留写能力作为唯一写入面 | 需满足第 4 节全部触发条件 |
| **Stage 3（下线交互式 Web）** | 交互式旧 Web 停止对外服务（仅保留 CLI / API），写能力迁移到受控入口 | 需首席批准第 5 节清单；**本切片不执行** |

## 2. 旧 Web 功能 → 桌面端对照表

状态取值（严格区分“有界面”与“有可用数据”）：
- **M1 只读已覆盖**：桌面端有视图且数据源已注册可用。
- **M1 视图骨架（数据不可用）**：桌面端有视图与契约，但生产数据源 `available: false`（诚实展示 unavailable）。
- **宿主模块未接线**：Rust 侧模块已实现（如 `sf_client.rs`），但未注册 IPC 命令。
- **部分覆盖**：仅覆盖旧 Web 功能的一部分（逐行注明缺口）。
- **M2 计划**：属 M2 计划范围，尚未实现。
- **未覆盖**：桌面端无对应功能。

| # | 旧 Web 功能 | 旧 Web 入口 / 接口（证据） | 读写 | 桌面端状态 | 桌面端证据 / 缺口 |
|---|---|---|---|---|---|
| 1 | 顶栏节点状态（peers） | `web/index.html` 顶栏区域；`/api/v1/global/overview` | 读 | 未覆盖 | 桌面端无跨节点 peers 视图 |
| 2 | 多端版本一致性检查 | `#version-coherence-badge`；`/api/v1/version/check` | 读 | 未覆盖 | M2 计划：升级通道与版本一致性（当前 `unsigned-dev`，无自动更新） |
| 3 | 版本升级 | `/api/v1/version/upgrade` | 写 | 未覆盖 | 同上；桌面端 `createUpdaterArtifacts=false`，无升级通道 |
| 4 | 通知中心（未读数 / 全部已读） | `#btn-notifications-bell`；`/api/v1/notifications`、`/api/v1/notifications/read-all` | 读 + 写 | 未覆盖 | 桌面端无通知中心 |
| 5 | WS 连接状态徽标 | `#ws-badge`（若存在）/ `web/app.js` WS 连接；`/api/v1/ws`、`/api/v1/ws-ticket` | 读 + 写（ticket） | 宿主模块未接线 | `src-tauri/src/sf_client.rs` 已实现 REST/WS/SSE 只读代理，但 `generate_handler!` 未注册任何 SF 命令；`available:false` |
| 6 | 刷新全部 | `#btn-refresh-all` | 读 | 部分覆盖 | 桌面端 React Query 仅刷新已注册查询（`pa_get_brief/history/projects`、`ad_probe_hub`、`desktop_get_status/db_status` 等）；**不覆盖 SF 数据（SF 未接线）与未注册来源，不能视为旧 Web 全量刷新的等价** |
| 7 | 注册外部工厂 | `#btn-open-register`；`/api/v1/factories/attach` | 写 | 未覆盖 | 桌面端无工厂写入口（且无任何写命令） |
| 8 | 新建工厂 | `#btn-open-create-factory`；`/api/v1/factories/create`、`POST /api/v1/factories` | 写 | 未覆盖 | 同上 |
| 9 | 工厂列表与工厂横幅 | `#factory-list`、`#factory-banner` | 读 | 未覆盖 | 桌面端无工厂维度导航 |
| 10 | 设为默认工厂 | `#btn-set-default`；`/api/v1/factories/:id/default` | 写 | 未覆盖 | 同上 |
| 11 | 环境体检 | `#btn-doctor`；`/api/v1/health`、`/api/v1/factories/:id/doctor` | 读 | 部分覆盖 | `HealthCheckView` 覆盖宿主/依赖/AD Hub/SQLite/`desktop_get_db_status`；**SF daemon 体检未覆盖** |
| 12 | A2A 节点发现 | `#btn-discover`；`GET /api/v1/factories/:id/agents?probe=1`、`#btn-probe-a2a` | 读（探测） | 部分覆盖 | `ad_probe_hub` 只读探测 AD Hub；**SF A2A 节点/远端 Peer 发现未覆盖** |
| 13 | 全局调度中心 | `#tab-global`；`/api/v1/global/overview`、`/api/v1/global/cost-coverage`、`/api/v1/agent-pool`、`/api/v1/pool/runtime`、`/api/v1/scheduler/status` | 读 | 未覆盖 | 桌面端无调度中心视图 |
| 14 | 调度 tick | `/api/v1/scheduler/tick` | 写 | 未覆盖 | 桌面端无写命令 |
| 15 | 熔断器复位 | `/api/v1/pool/breakers/:key/reset` | 写 | 未覆盖 | 同上 |
| 16 | 异常确认 / 解决 | `/api/v1/exceptions/:id/ack`、`/api/v1/exceptions/:id/resolve` | 写 | 未覆盖 | 同上 |
| 17 | 并行 DAG 计划 | `web/global.js` 泳道与合并门禁；`/api/v1/factories/:id/parallel/plans` 等 | 读 + 写 | 未覆盖 | 桌面端无并行计划视图 |
| 18 | 项目与流水线 | `#tab-projects`；`GET /api/v1/factories/:id/projects`、`/pipelines` | 读 + 写（新增项目/规格） | M1 视图骨架（数据不可用） | `ProjectsView`：`pa_get_projects` 对应 PA 项目可用，但 `ViewSources.pipelines` 为 `available: false`；新增项目/规格写动作未覆盖 |
| 19 | 组合流水线（推荐 / 预览 / 运行 / 重试预览） | `#tab-flows`；`web/compositions.js`（`/flows/recommend`、`/flows/preview`、`/preview-retry`、run） | 读 + 写 | 未覆盖 | 桌面端无组合流水线 |
| 20 | 需求交付 | `#tab-delivery`；`web/delivery.js`（`/delivery/requirements` 等写入） | 读 + 写 | 未覆盖 | 桌面端无交付视图 |
| 21 | 执行追踪（拓扑 / 明细 / 历史回捞 / 跨运行对比 / 关键路径 / 自动诊断 / 回到现场 / 记录范围） | `#tab-trace`；`web/trace.js`、`web/trace-graph.js`、`web/trace-stream.js` | 读（另有 diagnose 写） | M1 视图骨架（数据不可用） | `TraceListView` 具备半开游标与 `stream_gap` 语义，生产来源 `ViewSources.traces` 为 `available: false`；诊断等动作未覆盖 |
| 22 | 工厂配置与角色 | `#tab-config`；`/api/v1/factories`、`/api/v1/presets`、角色编译 | 读 + 写 | 未覆盖 | 桌面端无配置/角色视图 |
| 23 | 五维记忆 & ADR | `#tab-memory`；`/api/v1/scopes/:scope`、`/api/v1/adrs`、ADR `supersede` | 读 + 写 | 未覆盖 | 桌面端无记忆/ADR 视图 |
| 24 | 快决定 & 工作树 | `#tab-decisions`；`/api/v1/factories/:id/decision-units`、`/workspaces`、`/decide`、`/workspaces/prune` | 读 + 写 | 未覆盖 | 桌面端无决策/工作树视图 |
| 25 | 会话中心（列表 / 详情 / 日志 / 会话动作） | `#tab-sessions`；`/api/v1/sessions`、`/api/v1/sessions/:id`、`/logs/:name`、`sessions/:id/:action` | 读 + 写 | M1 视图骨架（数据不可用） | `SessionDetailView` + `VirtualizedLogsView`（5 万行虚拟化）；生产来源 `ViewSources.sessions/logs` 为 `available: false`；会话写动作未覆盖 |
| 26 | 运行环境 & A2A | `#tab-doctor` | 读 | 部分覆盖 | `HealthCheckView` + `ad_probe_hub` 覆盖宿主/AD Hub；SF doctor 与远端 A2A 探测未覆盖（同第 11、12 行） |
| 27 | 优化中心（readiness / profiles / policies / experiences / calibration / workflow-advice） | `#tab-global` 内优化区；`/api/v1/optimization/*` | 读 + 写（refresh、extract、policies 等） | 未覆盖 | 桌面端无优化视图 |
| 28 | 守护进程关停 | `POST /api/v1/daemon/shutdown` | 写 | 未覆盖 | M2-06 验收脚本覆盖“外部命令静默启停”判定；**桌面宿主未实现 daemon 生命周期 IPC 命令** |
| 29 | 桌面端窗口/托盘生命周期 | 旧 Web 无对应功能 | — | M1 只读已覆盖（宿主自身） | 关闭窗口最小化到托盘、托盘菜单 Quit、`app.exit(0)`；`src-tauri/src/lib.rs` |
| 30 | 托管子进程清理（JobObject / 进程树） | 旧 Web 无对应功能 | — | M1 只读已覆盖（宿主自身） | `src-tauri/src/proc.rs`：`CREATE_NO_WINDOW` + `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` + 挂起后入 Job |

注：第 5 行“`#ws-badge`”等个别 DOM id 依据 `web/app.js` / UI 文案静态核对，未访问运行中的旧 Web；第 1、9 行等“未覆盖”结论以当前桌面端 `src/**` 与 `generate_handler!` 为准。

## 3. Stage 1 冻结口径（当前生效）

1. **旧 Web 不新增写功能**：不新增写接口、不新增写界面、不改变既有写语义与权限；既有读写能力全部保留，不做行为变更。
2. **修复类改动不受冻结限制**：仅限缺陷修复、安全修复与合规修复，且不得扩大写能力面。
3. **桌面端不新增 SF 写命令**：`generate_handler!` 保持当前 6 个只读查询 + 2 个窗口/退出控制，不引入任何 SF/数据写命令；任何写能力引入需单独切片与独立复核。
4. **诚实展示**：桌面端未接通的数据源必须保持 `available: false` / `unavailable`，不得以夹具或假数据冒充生产数据。
5. 本切片对 `apps/software-factory/**` 的改动为 **0**（见 `git diff --stat` 与提交范围）。

## 4. Stage 2（只读窗口）触发条件

以下条件**全部满足**后，才可宣布桌面端成为默认只读入口（仍不涉及下线旧 Web）：

1. NSIS `unsigned-dev` 安装包在**隔离环境**完成安装 / 启动 / 静默启停 / 卸载验收，无 UAC、无控制台闪现、卸载无残留（当前状态：**未验证**，见 `M2-06-NSIS-BUNDLE.md` 第 5 节）。
2. SF 只读代理（流水线、会话、日志、Trace、Bot 目录）全部注册为 IPC 命令，`DEFAULT_VIEW_SOURCES` 对应数据源由 `available: false` 转为可用，并有真实数据证据。
3. 桌面端只读视图与旧 Web 对应读能力的**功能对照**逐项复核通过：第 2 节中标记为“M1 视图骨架（数据不可用）/ 宿主模块未接线 / 部分覆盖 / 未覆盖”的读能力全部收敛或明确降级，且旧 Web 读能力无静默丢失。
4. 零控制台弹窗与托盘/进程清理在隔离环境取得真实证据（验收标准 1 与标准 2）。
5. 独立只读复核通过（不同模型逐条核对证据）。

## 5. Stage 3（下线交互式 Web）待报清单（初稿，待首席确认）

> **状态：初稿。** 本清单按计划需在 M2 前报备；**是否执行、由谁执行、何时执行均需首席确认**，本切片不执行任何下线动作。

1. **写能力去向**：第 2 节列出的不少于 15 处写调用点（建厂/挂载/设默认/项目与规格/调度 tick/熔断复位/异常 ack、resolve/会话动作/ADR 新建与 supersede/scope 写入/决策执行/工作树清理/优化中心写动作/需求交付/并行计划/守护进程关停/ws-ticket 等）需先有受控替代入口（CLI / API / 受控 UI），否则不得下线交互式 Web。
2. **依赖方清点**：`apps/software-factory` 之外的调用方（脚本、自动化、文档链接、书签、外部集成）需清点并给出迁移路径。
3. **数据与历史**：会话、日志、Trace、ADR、决策记录的保留期与导出方式。
4. **回滚方案**：下线后 30 天内可一键恢复交互式 Web（保留同一版本二进制与路由开关）。
5. **门禁与审计**：下线动作属红线（生产环境变更），需显式授权与独立复核记录。
6. **未决项**：正式代码签名、升级通道、版本一致性检查（对应第 2–3 行）尚未纳入任何切片。

## 6. 证据来源

- 旧 Web 结构与接口：`apps/software-factory/web/index.html`（10 个 tab 与顶栏动作 id）、`web/app.js`、`web/global.js`、`web/compositions.js`、`web/delivery.js`、`web/trace*.js`；服务端 `apps/software-factory/src/server/index.ts`（`/api/v1/*` 路由族）。
- 桌面端现状：`apps/desktop/src/layout/navSections.ts`（7 个分区）、`apps/desktop/src/views/ViewRouter.tsx`（7 个路由）、`apps/desktop/src/views/data/sources.ts`（5 个数据源默认 `available: false`）、`apps/desktop/src-tauri/src/lib.rs`（`generate_handler!` 8 个 IPC）、`apps/desktop/src-tauri/src/proc.rs`、`apps/desktop/docs/M1-06-READONLY-VIEWS.md`。

## 7. 未验证 / 待确认（证据缺口）

- 旧 Web 的**实际使用频次、外部依赖方与真实写操作调用分布**未清点（本切片只读源码，未访问运行中的服务，也未统计线上日志）。
- 第 2 节部分接口路径与 DOM id 依据 `web/*.js` 静态调用点核对，未对运行中的旧 Web 做端到端回归。
- 桌面端视图在真实 Tauri 窗口运行时下的渲染未验证（M1-06 仅 jsdom + mock IPC）；真实窗口验收按红线仅在隔离环境进行。
- 干净环境安装/卸载/静默启停验收**未验证**（需用户在 KR3.2 72h soak 后维护窗口启用 Windows Sandbox 或等价 VM 并复跑 `package-win-sandbox.ps1`）。
- Stage 2 / Stage 3 的时间点、执行人与审批人**待首席确认**。
