# M2-03 Bot 配置只读编译与差异预览

范围仅限 `apps/desktop/**`。本切片新增只读 IPC `sf_bot_catalog`、纯内存的 Bot 角色编译/差异/校验/回执引擎 `src/views/botConfig.ts`，以及挂载在 Bot 目录页的只读面板 `src/views/BotConfigPanel.tsx`。**不写入 YAML/JSON、不新增写 IPC、不调用 SF 编译或 doctor 端点、不改变既有 Bot 映射或模型**。

## 1. 只读与安全边界

- **固定只读 GET**：`sf_bot_catalog` 只通过 `SfClient::get_json(..., AuthMode::BearerIfAvailable)` 访问固定的 `/api/v1/factories...` 路径；回环固定、`/api/v1/*` 路径校验、禁代理、禁重定向（3xx → `BOT_CONFIG_BLOCKED`）。绝不调用 `POST .../compile`、`/doctor` 或其他写/执行端点。
- **401 刷新重试一次**：沿用 `SfClient` 只读语义，401 时轮换凭据重试同一 GET 一次；第二次 401 → `SF_AUTH_STALE`。`sf_bot_catalog` 为只读命令，不在 `MUTATION_IPC_COMMANDS` 中。
- **白名单投影 + 脱敏**：Rust 宿主只提取白名单字段并重组 DTO，原始 JSON、`rawYaml`、绝对路径、`specPath`、`entry.configPath`、`sharedAgentPoolPath`、`descriptorPath`、`persona.background` / `persona.instructions` 内容、凭据/命令/环境/请求头等一律不进入 DTO。`redactedFields` 只回报**字段名/固定标记**：provider 仅当非白名单键命中敏感键集合或被脱敏改写时记录其（脱敏后）键名；role 记录 `fromFile`、`persona.background`、`persona.instructions`、`capabilities.skills.path`、`capabilities.skills.metadata` 等固定标记；其余普通非白名单键静默丢弃。凭据值不进入 DTO 或 `redactedFields`。错误详情经 `sanitize_text`。
- **无持久化**：前端草稿、校验、差异、回执与审计事件全部只存在于组件内存；`writesPerformed:false`、`readOnly:true` 写入回执与审计事件。切换项目/流水线/WorkOrder/角色时重置草稿与内存审计事件，避免跨作用域泄漏。
- **前端零直接网络**：`BotConfigPanel` 只调用已注册的 `sf_bot_catalog`（以及共享的 `desktop_get_status` 连接检查）；无 `fetch`/`WebSocket`/写命令。

## 2. Rust IPC 契约（`src-tauri/src/bot_config.rs`、`lib.rs`）

### 2.1 请求路径

| 顺序 | 方法 | 路径 | 用途 |
|---|---|---|---|
| 1 | GET | `/api/v1/factories` | 解析 `defaultFactoryId` / 校验指定工厂存在 |
| 2 | GET | `/api/v1/factories/{id}/config` | Factory 元数据、providers、roles（白名单投影） |
| 3 | GET | `/api/v1/factories/{id}/projects` | 项目摘要列表 |
| 4 | GET | `/api/v1/factories/{id}/projects/{pid}` | 每个项目的 defaults（scope/capabilities/riskLevel/pipeline） |
| 5 | GET | `/api/v1/factories/{id}/pipelines` | 流水线摘要列表 |
| 6 | GET | `/api/v1/factories/{id}/pipelines/{plid}` | 每个流水线的 stages/reasoningEffort/roles/roleOverrides |
| 7 | GET | `/api/v1/factories/{id}/specs` | WorkOrder 摘要列表（仅摘要） |
| 8 | GET | `/api/v1/factories/{id}/agents` | Aether Hub 在线状态、共享池标记、角色来源格式/标题 |

- `factoryId` 省略/null 时使用 `/factories` 的 `defaultFactoryId`；不存在或悬空 → `BOT_CONFIG_NOT_FOUND`，且只发出 `/factories` 一次请求。
- `factoryId` 形态 `[A-Za-z0-9][A-Za-z0-9._-]{0,127}`；非法形态在任何 HTTP 请求前返回 `BOT_CONFIG_INVALID_REQUEST`。
- 项目/流水线 ID 逐个校验，非法 ID 跳过并记 gap（`invalid-project-id-skipped` / `invalid-pipeline-id-skipped`）；随后逐项 GET 详情。详情请求的 HTTP/传输/解析失败（如 403/404/429/5xx/非 JSON/连接失败）按 §2.3 映射错误并使整个 `sf_bot_catalog` 失败（fail-closed，不返回部分目录）；仅当详情 GET 返回 HTTP 200 但响应中 `config` 缺失或不是对象时，才记录 `project-config-unavailable:{id}` / `pipeline-config-unavailable:{id}` gap，并用摘要字段继续组装该条 DTO。
- `/agents` 失败不使整个目录失败：健康降级为 `health{source:"unavailable", aetherHubOnline:null}`，providers/roles 健康为 `unknown`，并记录 `aether-hub-health-unavailable`。
- `/specs` 仅有摘要，无 WorkOrder 详情 GET；因此 `BotWorkOrderSummaryDto.detailAvailable` 恒为 `false`，并记录 `work-order-detail-unavailable`。

### 2.2 响应 DTO（camelCase）

- `BotCatalogDto`：`factoryId`、`factoryName`、`transportMode`、`providers[]`、`roles[]`、`projects[]`、`pipelines[]`、`workOrders[]`、`health{aetherHubOnline, source, detail}`、`gaps[]`。
- `BotProviderDto`：`id`、`kind`、`preset`、`model`、`reasoningEffort`、`peer`、`agentId`、`remoteMode`、`fromSharedPool`、`health`、`healthDetail`、`redactedFields[]`。
- `BotRoleDto`：`name`、`primary`、`fallback[]`、`model`、`reasoningEffort`、`escalateAfterFailures`、`nativeAgent`、`sourceFormat`、`personaTitle`、`capabilities`、`health`、`redactedFields[]`。
- `BotCapabilitiesDto`：`toolsAllow`、`toolsDeny`、`mcpAllow`、`mcpDeny`、`skills[]`、`readDirs`、`writeDirs`、`denyDirs`。
- `BotProjectDto`：`id`、`name`、`defaultPipeline`、`riskLevel`、`forbiddenPaths`、`allowedPaths`、`capabilities`。
- `BotPipelineDto`：`id`、`name`、`stages[]`、`reasoningEffort`、`roles`、`roleOverrides{name: {primary, fallback, model, reasoningEffort, nativeAgent, capabilities}}`。
- `BotWorkOrderSummaryDto`：`id`、`title`、`riskLevel`、`projectId`、`pipelineId`、`detailAvailable`（恒 `false`）。
- `BotHealthStatus`：`healthy | degraded | offline | unknown`。

**被剥离字段与 `redactedFields`**：所有非白名单字段都不会进入 DTO，包括 provider 的 `command`、`args`、`env`、`baseUrl`、`apiKey`、`apiKeyEnv`、`authToken`、`extraHeaders`、`headers`、`authorization`、`cwd`、`fromFile` 等，role 的 `fromFile`、`persona.background`、`persona.instructions`、`capabilities.skills[].path`/`metadata`，以及 `rawYaml`、路径类字段等。`redactedFields` 只记录字段名或固定标记：provider 仅当非白名单键命中敏感键集合或被脱敏改写时记录其（脱敏后）键名（如 `authToken`、`command`、`rawYaml`）；role 记录 `fromFile`、`persona.background`、`persona.instructions`、`capabilities.skills.path`、`capabilities.skills.metadata` 等固定标记；其余普通非白名单键静默丢弃，不保证逐一出现在 `redactedFields` 中。凭据值从不进入 DTO 或 `redactedFields`。

**健康判定**：`mock` provider → `healthy`；`aether-a2a` 依据 `/agents` 的 `aetherHub.online` 与 `catalog.local_agents` / `catalog.remote_peers` 中对应 agent 的 `available`；其他 kind → `unknown`（未探测）。`/agents` 不可用时所有健康为 `unknown`。角色健康：主目标 `healthy` → `healthy`；存在 `healthy/degraded` 或主目标 `degraded` → `degraded`；存在 `offline` → `offline`；否则 `unknown`。

### 2.3 错误码（`BotConfigError::code` → `errors.ts`）

| 码 | UI 分类 | 手动重试 | 触发 |
|---|---|---|---|
| `BOT_CONFIG_INVALID_REQUEST` | blocked | 否 | `factoryId` 形态非法（零 HTTP） |
| `BOT_CONFIG_BLOCKED` | blocked | 否 | SF 地址/路径/重定向守卫拒绝 |
| `BOT_CONFIG_FORBIDDEN` | blocked | 否 | SF 403 |
| `BOT_CONFIG_NOT_FOUND` | unavailable | 是 | SF 404 或工厂不存在/无默认工厂 |
| `BOT_CONFIG_RATE_LIMITED` | degraded | 是 | SF 429 |
| `BOT_CONFIG_UPSTREAM` | degraded | 是 | SF 5xx、非 JSON、响应结构不符、协议/缓冲错误 |
| `SF_UNAVAILABLE` | offline | 是 | 连接失败/超时/断连/DNS |
| `SF_AUTH_STALE` | degraded | 是 | 只读 401 刷新重试一次后仍 401，或凭据不可用 |

`errors.hostContract.test.ts` 从 Rust `fn code(&self)` 抽取并核对宿主错误码；`src/ipc/botConfig.contract.test.ts` 核对 6 个 `BOT_CONFIG_*` 码登记为 `host`、`sf_bot_catalog` 只读注册与展示分类。

## 3. 编译、差异、校验与回执（`src/views/botConfig.ts`）

纯模块，无 DOM、无 IPC、无时钟、无日志。

### 3.1 继承与编译优先级（对齐 SF `resolveRoleDefinition` / `validateWorkOrder`）

- **继承链**：`Factory < Pipeline < Project < WorkOrder`。
- **目标解析**（主目标 + fallback，按 `provider|model|effort` 去重）：
  - `model = target.model ?? roleDefaultModel ?? provider.model`
  - `reasoningEffort = runtimeOverride(仅草稿 role 级覆盖/ pipeline roleOverride / pipeline.reasoningEffort) ?? target.reasoningEffort ?? role.reasoningEffort ?? provider.reasoningEffort`
  - 即 pipeline 的 `roleOverrides.<role>.reasoningEffort` 或 `pipeline.reasoningEffort` 属于 role 级覆盖，优先于目标自身 `reasoningEffort`（与 SF 一致；草稿中仅改目标级 effort 在存在 pipeline role 级 effort 时是 no-op）。
- **能力合并**（Factory role → Pipeline roleOverride → Project defaults；Project 能力仅当角色映射到 `planner/builder/reviewer` 阶段时生效，否则记录 gap `project-capabilities-not-applied`）：
  - `toolsAllow` / `mcpAllow` / `readDirs` / `writeDirs`：**后定义者覆盖**（last-defined-wins）；未声明为 `null`。
  - `toolsDeny` / `mcpDeny` / `denyDirs`：**所有层单调并集去重**。
  - `skills`：按名称合并去重。
- **作用域**：`forbiddenPaths` 取 Project `defaults.scope.forbiddenPaths`（基线）；`allowedPaths` 取 Project `defaults.scope.allowedPaths`；`riskLevel` 取 WorkOrder 摘要优先，否则 Project defaults。
- **WorkOrder 层**：SF 无详情接口，只应用摘要中的 `riskLevel`；WorkOrder 的 `scope.forbiddenPaths` 与 `roleOverrides` 一律视为 **unknown**，记录 gaps（`work-order-detail-unavailable`、`work-order-scope-unavailable`、`work-order-role-overrides-unavailable`）与警告（编译警告 + 预览 `WORK_ORDER_BASELINE_UNKNOWN`），不伪造基线限制。
- **来源追踪**：`trace` 逐字段记录取值与来源（factory / pipeline / project / workOrder / union / draft / unknown），用于继承链表与差异表。

### 3.2 草稿校验阻断码

| 码 | 触发 |
|---|---|
| `INVALID_DRAFT` | 草稿非对象、`roleName` 空/非字符串、上下文或布尔/字符串字段类型错误、`changes` 非对象 |
| `UNSUPPORTED_FIELD` | 顶层、`changes`、target、capabilities 出现不支持字段（凭据类字段单独归入 `CREDENTIAL_FIELD_FORBIDDEN`） |
| `INVALID_PROVIDER` | primary/fallback 的 provider 为空或非字符串 |
| `INVALID_MODEL` | model 不符合 `[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}` |
| `INVALID_REASONING_EFFORT` | 不在 `none|minimal|low|medium|high|xhigh|max|auto`（错误消息不回显输入原值） |
| `INVALID_FALLBACK_CHAIN` | fallback 非数组或包含重复目标 |
| `INVALID_CAPABILITY_LIST` | 能力字段不是字符串数组（nullable 字段允许 `null`） |
| `INVALID_PATH_LIST` | `forbiddenPaths` / `allowedPaths` 不是字符串数组 |
| `INVALID_RISK_LEVEL` | 不是 `green|yellow|red` |
| `CREDENTIAL_FIELD_FORBIDDEN` | 草稿键名疑似凭据/认证/命令/环境（`apiKey`、`token`、`secret`、`auth`、`password`、`header`、`env`、`command`、`args`、`baseUrl` 等）；不进入任何计算，错误消息不回显键名与取值（路径标注字段名，疑似秘密键名替换为 `[redacted]`） |
| `CREDENTIAL_VALUE_FORBIDDEN` | 草稿值或键名命中疑似令牌/私钥/`Bearer ...`/`api_key=...` 等模式；错误消息与回执不回显原值，疑似秘密键名在路径中替换为 `[redacted]` |
| `ROLE_NOT_FOUND` | 所选角色不在目录中（错误消息不回显 roleName） |
| `FORBIDDEN_PATHS_WIDENED` | 草稿移除了继承基线中的 `forbiddenPaths`（错误消息不拼接被移除路径） |
| `PERMISSION_BOUNDARY_WIDENED` | 移除继承的 `toolsDeny`/`mcpDeny`/`denyDirs`；移除或清空/置空继承的 `toolsAllow`/`mcpAllow`/`readDirs`/`writeDirs` 允许列表（基线非空而草稿为 `null` 或 `[]`）；或在 `toolsAllow`/`mcpAllow`/`readDirs`/`writeDirs`/`skills` 中新增基线之外的条目；基线为 `null`（unknown）时任何非空新增均阻断；错误消息不拼接草稿条目 |
| `ALLOWED_PATHS_WIDENED` | 在 `allowedPaths` 中新增基线之外的条目（基线 `null` 时任何非空新增均阻断；错误消息不拼接条目） |
| `RISK_LEVEL_DOWNGRADED` | 草稿把风险级别降到基线以下（green < yellow < red）；或基线 `riskLevel` 未知（`null`/非法）时草稿直接设为 `green`（保守阻断） |
| `SILENT_MODEL_SWITCH` | 目标 provider/model/effort 或主备链发生变化但未设置 `allowModelSwitch=true` |
| `MODEL_SWITCH_REASON_REQUIRED` | 已设置 `allowModelSwitch=true` 但 `reason` 为空/空白 |

警告码（不阻断）：`MODEL_SWITCH_ACKNOWLEDGED`、`WORK_ORDER_BASELINE_UNKNOWN`、`AUTO_EFFORT_RUNTIME_RESOLVED`、`RISK_LEVEL_BASELINE_UNKNOWN`（基线 `riskLevel` 未知时草稿设为 `yellow`/`red` 的保守提示）。

`errors[].message` / `warnings[].message` 为固定人读说明，只含枚举值或固定字段名，不拼接用户草稿取值；`errors[].path` 为字段路径（未知键名若命中疑似秘密则替换为 `[redacted]`）。回执与审计事件只含 `errorCodes`/`warningCodes` 代码集合，不含消息文本或草稿原值。

任何结构/凭据阻断错误都会使 `proposed=null`、`diff=[]`，不执行后续单调性计算。

### 3.3 字段级差异

`diffValues` 比较基线编译结果与草稿编译结果，输出 `{path, kind: added|removed|changed, before, after, source, baselineSource}`，覆盖 `primary.*`、`fallback[i].*`、`effectiveModel`、`effectiveEffort`、`capabilities.*`、`forbiddenPaths`、`allowedPaths`、`riskLevel`。新增 fallback 目标产生 `added` 行；删除产生 `removed` 行；其余变化产生 `changed` 行。

### 3.4 确定性回执与内存审计

- `sha256Hex` 为纯同步 UTF-8 SHA-256；`canonicalJson` 递归排序对象键，数组保持顺序。
- `receipt` 包含 `schemaVersion:1`、`kind:"bot_config_preview_receipt"`、`operation:"preview"`、`readOnly:true`、`writesPerformed:false`、`idempotent:true`、`factoryId`、`roleName`、`context`、`baselineDigest`、`draftDigest`、`previewDigest`、`allowed`、`errorCodes`、`warningCodes`、`diffCount`、`modelSwitchAcknowledged`、`auditEvent`。
- `receipt.roleName`、`receipt.context`、`auditEvent.roleName` 仅回显通过标识符白名单（`[A-Za-z0-9][A-Za-z0-9._-]{0,127}`）且不含疑似凭据值的标识符；否则 `roleName` 置 `"unknown"`、`context` 对应项置 `null`。`previewDigest` 同样使用脱敏后的 `roleName`/`context`；`draftDigest` 只对原始草稿输出 SHA-256 摘要，不包含原文。
- 相同输入（与键插入顺序无关）得到相同摘要；不同草稿或作用域得到不同摘要。
- `auditEvent`：`type:"bot_config.preview"`、`actor:"desktop-renderer"`、`readOnly:true`、`writesPerformed:false`、`previewDigest`、`factoryId`、`roleName`、`allowed`、`errorCodes`、`diffCount`（`roleName` 使用上述脱敏后的值）。
- `appendPreviewAuditEvent` 按 `type + previewDigest` 去重，重复点击“记录预览回执”不产生重复事件；切换项目/流水线/WorkOrder/角色时清空内存审计事件。

## 4. 前端面板（`src/views/BotConfigPanel.tsx`）

- `BotDirectorySection` 在既有 `BotDirectoryView` 之后挂载 `BotConfigPanel`；`BotDirectoryView` 与 `DEFAULT_VIEW_SOURCES.bots`（保持 unavailable 的旧占位源）不变。
- 数据：`useHostConnection()` 连接检查 + `useQuery(botCatalogQueryKey(factoryId), () => sfBotCatalog(factoryId))`；未连接 Tauri 宿主时 `enabled:false`，零 IPC 并显示 `RENDERER_HOST_UNAVAILABLE` 离线态；错误按已注册错误码呈现。
- 展示：工厂/传输/Hub 健康与 gaps；角色卡片（健康、目标摘要）；作用域选择（项目/流水线/角色/WorkOrder）；继承链与编译表（逐字段值+来源）；gaps 与编译警告；内存草稿编辑器；阻断/警告/差异表；确定性回执与内存审计事件。
- 所有来自 SF 的文本与错误消息按纯文本节点渲染，不使用 `dangerouslySetInnerHTML`；草稿中的疑似凭据值会被阻断且不进入阻断区、差异区或回执 DOM（输入框本身保留用户输入）。`errors[].message` / `warnings[].message` 为固定人读说明（可含枚举/字段路径或脱敏后的字段名，不拼接用户草稿取值）；回执只含错误/警告代码与摘要，不含消息文本或草稿原值；`receipt.roleName` / `context` 仅回显白名单内的非秘密标识符。
- 允许列表 textarea（`toolsAllow`/`mcpAllow`/`readDirs`/`writeDirs`）留空会提交 `null`；若继承基线列表非空，单调门禁按 `PERMISSION_BOUNDARY_WIDENED` 阻断（与 SF 将 `[]`/清空视为移除限制一致），面板文案已明确提示。
- 作用域选择变化时：`handleProjectChange` 重置流水线为项目默认/首个并清空 WorkOrder；`selectionKey` 变化触发草稿重置与审计清空，防止旧项目/角色草稿或回执残留。

## 5. 测试与红→绿变异证据

- Rust 单元测试（`src-tauri/src/bot_config.rs`，5 个）：标识符拒绝穿越/空白、SF 错误码映射、凭据/路径/rawYaml 剥离、Hub 离线与缺失目录诚实降级、共享契约夹具 `src/ipc/botConfigContract.json` 往返。
- Rust 集成测试（`src-tauri/tests/bot_config_contract.rs`，10 个，脚本化回环 HTTP 服务驱动真实 `SfClient`）：固定 8 条 GET 路径与 Bearer 头、null 请求解析默认工厂、401 轮换凭据重试一次、二次 401 → `SF_AUTH_STALE`、工厂缺失/无默认/悬空默认 → `BOT_CONFIG_NOT_FOUND`、非法 `factoryId` 零请求、403/429/500/非 JSON/302 错误码、连接失败 → `SF_UNAVAILABLE`、`/agents` 失败降级不使目录失败、工厂配置结构异常 → `BOT_CONFIG_UPSTREAM`；并断言序列化目录不含任何秘密/路径/原始 YAML/隐藏字段。
- `src-tauri/src/lib.rs` 测试：非主窗口调用 `sf_bot_catalog` 被拒绝（合并 M2-02 后为 17 个命令数组，含 M2-01/M2-02/M2-03 全部命令）。
- 前端纯模块测试（`tests/bot-config.test.ts`，21 个）：契约夹具 key 集；query key 工厂隔离且非项目作用域；编译优先级/并集/allow 后定义覆盖/来源追踪；WorkOrder 未知层；未选项目/流水线 gaps；角色未映射阶段不应用项目能力；预览零差异回执、静默模型切换阻断/确认/原因必填、role 级 effort 优先于 target 级、deny/forbidden 移除与 allow 放宽阻断、收窄允许、清空/置空继承 allow/read/write 列表阻断、风险降级阻断/升级允许/基线未知 green 阻断与非 green 警告、凭据键/值阻断且不回显、effort 三通道输入不回显、roleName/context 白名单回显且不泄漏秘密、畸形草稿/未知角色/非法 provider/model/effort/fallback/风险阻断、WorkOrder 警告、摘要幂等与键序无关、审计去重、SHA-256 已知向量、canonicalJson。
- 前端组件测试（`tests/bot-config-panel.test.tsx`，9 个，jsdom）：仅调用 `desktop_get_status` + `sf_bot_catalog`、渲染角色卡/编译表/回执、DOM 无秘密/路径、权限放宽阻断+差异、重复记录审计去重、模型切换确认+原因+警告、凭据值不回显、清空 allow 列表 textarea 阻断、primary/effort override/fallback 三通道 effort 凭据不回显、WorkOrder 摘要未知层、跨项目切换重置草稿与审计、`BOT_CONFIG_NOT_FOUND` 错误码呈现、无 Tauri 运行时零 IPC 离线态。
- 契约/既有测试更新：`src/ipc/botConfig.contract.test.ts`（3 个）；`client.test.ts` 增加 `sf_bot_catalog` 包装器用例；`bot-directory-view.test.tsx` 与 `tests/smoke/views-smoke.test.tsx` 路由增加 `sf_bot_catalog` 契约夹具。
- **红→绿变异探针（临时修改后已恢复，无残留）**：
  1. **清空 allow list 探针**：临时将 `validateMonotonicity` 中 `baselineList.length > 0 && (proposedList === null || proposedList.length === 0)` 改为 `false && ...`（关闭清空/置空阻断）→ `pnpm --dir apps/desktop exec vitest run tests/bot-config.test.ts tests/bot-config-panel.test.tsx` rc=1：`2 failed / 28 passed`（单元测试 `blocks clearing inherited allow/read/write lists via null or []` 在 `expect(preview.allowed).toBe(false)` 处 `expected true to be false`；组件测试 `blocks clearing an inherited allow-list textarea` 找不到 `bot-blocker-PERMISSION_BOUNDARY_WIDENED`）；恢复后同一命令 `30 passed`，rc 0。
  2. **effort 回显探针**：临时将两处 `INVALID_REASONING_EFFORT` 消息恢复为 `不支持的 reasoningEffort：${effort.trim()}` → 同一命令 rc=1：`3 failed / 27 passed`（单元测试 `does not echo user input in INVALID_REASONING_EFFORT across all three channels` 的 `JSON.stringify(preview)` 含 `sk-synthetic-1234`；`rejects malformed drafts...` 的 `message` 含 `turbo`；组件测试 `does not echo effort credentials from any draft input into blockers or receipt` 的 `bot-blockers` 含 `sk-synthetic-1234`）；恢复后同一命令 `30 passed`，rc 0。

### 门禁命令与实测结果

（以下为最终提交前实测；退出码为真实退出码。）

| 命令 | 退出码 | 结果 |
|---|---|---|
| `pnpm --dir apps/desktop install --frozen-lockfile` | 0 | 依赖安装完成（`Already up to date`，lockfile 校验通过） |
| `pnpm --dir apps/desktop run typecheck` | 0 | `tsc --noEmit` 通过 |
| `pnpm --dir apps/desktop run lint` | 0 | `eslint .` 通过 |
| `pnpm --dir apps/desktop run test` | 0 | 40 个测试文件通过 / 1 skipped；336 passed / 2 skipped（338） |
| `pnpm --dir apps/desktop run build:web` | 0 | Vite 生产构建通过（118 modules） |
| `cargo fmt --manifest-path apps/desktop/src-tauri/Cargo.toml --all -- --check` | 0 | Rust 格式检查通过 |
| `RUST_TEST_THREADS=1 cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml` | 0 | 合并 M2-02 后：315 passed / 1 ignored（含 `bot_config` 5 个、`bot_config_contract` 10 个、`sf_readonly_contract` 6 个） |
| `git diff --check` | 0 | 无空白错误 |
| `python -I -B scripts/check_pr.py` | 0 | 通过：`passed head=<sha> commits=<n> suites=2`（每次提交后在干净树复跑；覆盖分支/提交标题/diff 检查与 2 个离线套件） |
| `python -I -B .agents/skills/oss-hygiene-check/scripts/check_oss_hygiene.py . --require-root-governance` | 0 | 开源卫生预检通过 |

## 6. 已知缺口与未验证项

- **无真实 SF 守护进程联调**：Rust 集成测试使用脚本化回环 HTTP 服务与合成夹具，未连接真实 SF 数据/真实账号。
- **无 GUI/桌面实机验证**：按任务约束仅使用 Vitest + jsdom；未启动 Tauri 窗口、未做截图或桌面输入验证。
- **WorkOrder 层不完整**：SF 无 WorkOrder 详情 GET，只应用摘要 `riskLevel`；其 `forbiddenPaths` / `roleOverrides` 保持 unknown 并给出 gap/warning，不能保证预览校验覆盖 WorkOrder 级限制。
- **健康信息仅来自 `/agents`**：非 `aether-a2a`/`mock` provider 健康为 `unknown`；`/agents` 不可用时全目录健康降级为 `unknown` 且不使目录失败。
- **项目能力仅对映射到 `planner/builder/reviewer` 阶段的角色生效**；未映射角色会显式报告 `project-capabilities-not-applied`。
- **`allowedPaths` 仅来自 Project defaults**；WorkOrder 级 `scope.allowedPaths` 不在摘要中，未纳入基线。
- **无持久化/无写回**：切片不提供保存、提交、编译或应用配置的能力；所有回执与审计仅存在内存中。
- **基线未知的 allow 列表**：当继承基线 `toolsAllow`/`mcpAllow`/`readDirs`/`writeDirs` 为 `null` 时，任何非空草稿新增都会被保守阻断；当继承基线列表非空而草稿清空/置空为 `null` 或 `[]` 时同样按 `PERMISSION_BOUNDARY_WIDENED` 阻断（fail-closed），可能比 SF 实际规则更严格。
- **基线未知的 riskLevel**：基线 `riskLevel` 为 `null`/非法时，草稿设 `green` 被保守阻断（`RISK_LEVEL_DOWNGRADED`），设 `yellow`/`red` 给出 `RISK_LEVEL_BASELINE_UNKNOWN` 警告，可能比 SF 实际规则更严格。
- **详情读取 fail-closed**：任一项目/流水线详情 GET 的 HTTP/传输/解析失败都会使整个 `sf_bot_catalog` 失败而不返回部分目录；只有 HTTP 200 但缺少/非对象 `config` 时才以 gap 降级。
