# SF 0.9.x 能力成熟度与复核方法

基线来自 0.9.0 的代码及仓库试验。下表列出如何复查，不能凭测试文件存在认定通过。新增的 Native 与 PA 设计单独列出，避免把开发进展计入旧版本。真实执行、连续运行和成本收益必须另有可核对的记录。

## 证据级别

| 级别 | 最低证据 |
| --- | --- |
| implemented | 有源码入口和调用方 |
| tested | 在指定版本上运行隔离测试，记录命令、环境、时间与退出码 |
| verified | 真实目标、真实执行体及独立验收回执可关联，明确实际验证的范围 |
| production | 持续运行窗口、任务总量、失败和人工介入、恢复记录均可审计 |

级别按具体能力、版本和环境分别评定。合成任务不能证明真实可用。单次安装、一次登录或响应成功不能证明长期稳定。没有匹配记录时将更高级别记为未知。

## 现有能力证据索引

| 能力与源码 | 隔离测试（位于 tests） | 仍需核实的真实场景 |
| --- | --- | --- |
| 调度、资源租约与熔断 [runtime](../src/runtime/) | runtime-wiring-v07-m2、pool-breaker-v07 | 多任务抢占和资源耗尽，核对每个实际占用者 |
| 巡检、中断与恢复 [recovery](../src/runtime/recovery.ts) | scheduler-watchdog-recovery-v07、v07-autonomous-trial | 三端独立中断、响应丢失、无法确认副作用时停止重派 |
| 工单依赖、并行与集成 [parallel](../src/parallel/) | parallel-dag-scope-v08、parallel-integrator-v08、v08-parallel-trial | 跨设备冲突、集成后回归、保留无关分支 |
| 需求、异常和通知 [delivery](../src/delivery/) | delivery-journey-v05、exceptions-notify-decompose-v07 | 多次修订、审批过期、外部投递与实际生效读回 |
| 角色、执行体和单轨传输 [adapters](../src/adapters/) | trace-adapters、adapters-and-silent-exec、single-track-transport、gateway-credential-fallback | 真实执行体版本、会话能力、环境边界和失联确认 |
| 独立验收与证据 [verifier](../src/verifier/verifier.ts) | resume-and-evidence、trace-journey | 已知缺陷检出率、错误结案、证据过期 |
| 动态路由和经验 [optimization](../src/optimization/) | opt-profiler-router-v09、opt-learning-eval-v09、v09-closed-loop-trial | 同条件静态策略对照、未知成本覆盖、人工否决与回退 |

开发分支可在软件工厂目录执行 `pnpm run test:all`。测试文件后缀为 `.test.ts`。将全量结果与分别运行的失败用例都保留在验收记录里。新增测试包括 `native-config`、`native-adapter`、`native-engine`、`benchmark-v09`、`single-track-transport`、`gateway-credential-fallback`、`web-ui-smoke` 和 `pa-contract-v011`。最后一项只校验草案，不能推断接口已经上线。

`apps/personal-agent/tests/pa-contract-v011.test.ts` 从 PA 消费端读取同一份 `schemas/pa-v0.11.schema.json` 与 `docs/examples/pa-v0.11.json`，校验示例双向通过、畸形/越界请求在与 SF 通信前被拒，以及缺少或错配 SF 凭据时同步回执落为 `connection_unavailable`。它同样只证明离线契约一致，不证明接口已上线。

## 核对真实记录

1. 明确工厂、项目、运行目录和统计窗口，只在获准范围内读取。优先查 SDK 的需求、Session 和 Trace。分开登记外接目录、其他主机、旧归档和无法读取的范围。
2. 按工厂、项目、需求、工单、运行标识关联去重。校验版本、执行体、输入快照、验收证据与当前状态。拒绝把过期证据、合成测试、模拟提供方、运行中的旧回执和来自其他修订的结果混入真实样本。
3. 按本次要求分别核对本地验证、投递和生效。只统计真实可见费用，决策成本不等于执行总费用。旧回执缺少对照条件时保留历史事实，不构造配对。
4. 只将有证据的脱敏观察值放入[基线工具](BASELINE-v0.9.md)。真实账号、内部路径、任务内容和未脱敏日志保留在私有环境。缺少直接 Harness 对照时禁止推断 SF 带来的收益。

## 0.9.x 现阶段结论

[首轮真实 Harness 实验](HARNESS-RESULTS-20261217.md)已核实一个 Codex CLI 的本地补丁交付、SF Native 与 Managed 验收回执。三组在 12 个合成任务上各执行一轮。模拟重连、回执丢失和结构化报告不证明真实跨机恢复、生产稳定性或通用非 Git 交付能力。保留现有默认路由，暂不自动激活学习策略。

## 离线回归覆盖与 UI 冒烟清单（P1-3）

以下为 2026-12-20 在 Windows x64、Node v24.19.0、pnpm 11.22.0 下、用 `pnpm install --frozen-lockfile --prefer-offline`（exit 0）准备的本 worktree 实测记录。全部新测试使用临时目录与合成夹具，HTTP 只连 loopback `127.0.0.1`，不依赖真实 daemon、AetherDesk Hub 或 PA host。

### 新增离线回归入口

| 测试文件 | 覆盖 | 单独运行结果 |
| --- | --- | --- |
| `tests/single-track-transport.test.ts`（SF） | `aether-hub` 与 `local-only` 双向拒配并同时列出冲突、未知或畸形 `transportMode` 失败闭合、共享池只继承同轨 provider、切轨后角色仍指旧 provider 报错、自有异轨 provider 不被静默丢弃、`useSharedAgentPool:false` 忽略共享池 | 11/11 pass，exit 0 |
| `tests/gateway-credential-fallback.test.ts`（SF） | 无 descriptor / 坏 JSON / 空 token / 空或 `null` base_url 零请求拒绝；`/health` 401 判离线且不带头；descriptor 路径三级优先级；正确 token 可用，401/403 不降级不重派；500 + task 证据视为已派发，不重试；畸形 result 拒绝；不可用回读返回 `undefined`；404/405/501 仅一次 `message/stream -> message/send` 降级；`-32601` 带 result 或 `-32000` 不降级；超时只一次请求；恢复绑定校验 endpoint/base_url/token。健康错误只断言结构（`online:false`、非空且不含 token）不固化文案；控制回读用 `onRead` spy 与 Hub 请求序列证明拿到并解析了 task | 13/13 pass，exit 0 |
| `tests/web-ui-smoke.test.ts`（SF） | 真实 `startFactoryServer` 冒烟，见下方清单 | 3/3 pass，exit 0 |
| `apps/personal-agent/tests/pa-contract-v011.test.ts`（PA） | 消费 SF `pa-v0.11` schema/示例双向校验、操作集闭合；14 类越界请求/结果逐例独立克隆并断言具体错误（`Invalid PA message`、`Expected PA request`/`Expected PA response`、`Duplicate PA criterion`、`Invalid PA criterion`、`Unrelated PA response`、`Unrelated PA result`、`Missing PA criterion`，另含非连续事件流与重复 key/非整数 JSON）；非法意图与非本地投递目标在发包前被拒；PA 经真实 `createPaClient` 向 loopback 契约服务提交，服务端逐包 `assertPaRequest`/`assertPaResult` 并校验路径与 Bearer 头；真实 client `unavailable` 单次重试；缺失/非回环/空 token 凭据时同步落 `connection_unavailable` | 7/7 pass，exit 0 |

### Web UI 冒烟清单（仅 Web 半边已验证）

| 项 | 状态 | 证据 |
| --- | --- | --- |
| `/` 返回控制面板 HTML，`cache-control: no-store`，标题 `Software Factory Control Panel`，注入同源 `sf-daemon-token` meta，含 `/app.js` 与 `#factory-list` | 已验证 | `web-ui-smoke.test.ts` |
| 静态资源 `web/` 下全部 9 个 `.js` + 4 个 `.css` 与服务器合成的 `/trace-project.js` 均 200 且 content-type 正确（测试比对 `web/` 目录清单防漏）；`/index.html` 同样 200、`no-store`、注入 token；未知静态 404；静态资源 POST 405；路径穿越 `403/404` 且不吐出 `package.json` | 已验证 | 同上 |
| 20 个只读 API 端点 200、不回显 token、不改写 home 目录：16 个 `web/*.js` 实际 GET 的端点（`health`、`presets`、`factories`、`global/overview`、`global/cost-coverage`、`sessions`、`notifications`、`adrs`、`scopes/global`、`optimization/{readiness,profiles,policies,experiences,calibration,workflow-advice}`、`version/check?peers=0`）+ 4 个 `web/` 未引用的端点（`exceptions`、`scheduler/status`、`agent-pool`、`pool/runtime`）；`version/check?peers=0` 跳过 AetherDesk 与远端 peer 探测，远端 peer 目标报 `offline` | 已验证 | 同上 |
| 外源 `Origin` 对任何 `/api/` 返回 403 `Cross-origin access denied`；`/api/v1/factories?discover=1` 需 token | 已验证 | 同上 |
| 写操作 `/api/v1/ws-ticket`、`/api/v1/factories/create`：无/错 token 401、外源 Origin 403、正确 token 200/201；未知 API 404 | 已验证（仅鉴权与签发，不含 WS 实时事件往返与浏览器渲染） | 同上 |
| 桌面端（Tauri 窗口、托盘、原生对话框、快捷键） | **未验证** | 本轮没有桌面构建与窗口交互环境，`apps/desktop/**` 未改动、未运行 |
| 真实浏览器/WebView 渲染与 WebSocket 实时刷新 | **未验证** | 本轮只做 HTTP 层离线冒烟；WS 实时事件由既有 `kernel-server-mcp`、`ws-auth` 测试覆盖，不在本次冒烟内重跑 |
| 真实 AetherDesk Hub、真实 `agent-hub.json` 与真实 PA host | **未验证** | 网关与 PA 回归仅使用 loopback 合成 Hub / 内存假服务；真实 Hub 版本差异与网络分区未覆盖 |

### 本轮实跑命令与结果

| 命令 | 退出码 | 结果 |
| --- | --- | --- |
| `pnpm --dir apps/software-factory run build` | 0 | 编译 `src/**` 与 `tests/**` 通过 |
| `node --test dist/tests/single-track-transport.test.js dist/tests/gateway-credential-fallback.test.js dist/tests/web-ui-smoke.test.js` | 0 | tests 27 / pass 27 / fail 0 |
| `pnpm --dir apps/software-factory run test:all` | 1 | 上一轮全量结果：tests 674 / pass 657 / fail 7 / skipped 10；7 个失败都在未改动的既有文件，且单独运行均通过：`claude-review`（5 个，单独 8/8 pass）、`kernel-server-mcp`（1 个 WS 等待超时，单独 3/3 pass）、`v07-autonomous-trial`（1 个 20s 超时且收尾挂起，单独 3/3 pass）。本机全量并行时存在负载型不稳定，需低并发执行；复核修复轮仅改动测试与文档，未重跑全量 |
| `pnpm --dir apps/personal-agent run typecheck` | 0 | 通过 |
| `pnpm --dir apps/personal-agent run test` | 0 | tests 98 / pass 98 / fail 0（低并发单独运行；与 SF 全量并发时 `handoff.test.ts` 曾出现 1 次 `PA connection interrupted`） |

### 已知限制（仅记录，不在本轮修改行为）

- 单轨约束只在工厂显式声明 `runtime.transportMode` 时生效；省略该字段时本地与远端 provider 仍可并存，测试固定的是现有行为而不是强制收紧。
- 未知或畸形 `transportMode` 在配置校验阶段失败闭合，不会猜测轨道。
- 网关回归覆盖的是客户端对 descriptor 与 Hub 响应的处理，不证明真实 Hub 所有版本的错误码都与合成夹具一致。
- `taskControl` 内置 1500ms 超时未改动；回归夹具为同步 loopback 响应，并以 `onRead` spy 证明结果被解析而非静默超时，真实 Hub 慢响应下的行为不在本轮覆盖。
- Web 冒烟的 `/api/v1/version/check?peers=0` 仍会调用本机 CLI 探测（`where`/`which sf`），只跳过 AetherDesk 与远端 peer 探测；本机实测该用例约 1.7s。
