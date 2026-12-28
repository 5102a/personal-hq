# Personal Agent 与 AgentOS

Personal Agent 维护项目目标、工单和审批，软件工厂负责各阶段的角色、交付格式和验收，AgentOS 根据本机登记和授权选择客户端并记录运行。原有独立工厂仍沿用自己的配置。

## 首次接入

先构建软件工厂，再通过 Node 的 TypeScript 入口加载 `src/agentos.ts`。操作者在受信任的私有目录准备项目目录表和主机配置。二者都应放在源码仓库外。

- 项目目录表沿用 `pa-projects-v1`，每个仓库指定唯一的项目和工厂、固定基线提交、允许变更范围和检查清单。
- 主机配置遵循 `HostProfile`，指定应用名、AgentOS 可执行文件的绝对路径、可选运行状态目录、工厂主目录、项目绑定和角色偏好。每个项目绑定单独的工作区标识、运行目录和工作树目录。
- 每个角色按 `candidates` 顺序选择，可用 `required` 强制指定其中一个。候选列表仅表达偏好，授权由独立的 AgentOS 管理员配置决定。

```ts
import { connectFactories, projectCheck } from "./src/agentos.ts";

await connectFactories(catalogFile, hostProfile);
const route = projectCheck(catalogFile, hostProfile.factoryHome, "sample", "builder",
  "example-task", "attempt-1", { operation: "plan" });
```

上例中的目录表路径和主机配置由本机操作者提供。初始化可重复执行，已有配置不一致时停止。每个工厂以本机单轨运行，关闭共享池，启用三阶段审批，默认仅验证，保留工作树。自动初始化不会创建 AgentOS 授权、登录账号或派发模型任务。

## 从预检到执行

1. 先验证三种角色的 `plan` 回执。只有 `probe` 会启动客户端检查版本。版本检查不验证模型账号。
2. 离线任务使用 `run` 和已授权、固定参数的工具名。工单、角色、尝试标识和操作类型共同确定请求标识。更换工具或输入时使用新的尝试标识。
3. 原生调用只适用于具备该适配器的工厂版本。务必核对配置中的 `agentOs` 绑定，避免旧版本误用兼容预设。开发角色沿用结构化补丁格式，由工厂校验范围并应用补丁。AgentOS 仅接受显式授权的读取范围和原生调用。工厂新建的工作树也需要操作者逐一登记并列入角色授权。
4. 隔离评审限制网络并校验评审包，当前在线客户端不能直接承担这一环节。缺少隔离证据时保留阻断状态。评审角色预检成功不能代替实际评审通过。

AgentOS 记录请求摘要和回执。软件工厂的工作目录可能保留代码、差异和运行日志，须独立保护。登录、密钥、审批与公开发布均由操作者单独管理。

## 记忆试点

受信任的宿主可从 src/memory.ts 调用 projectMemory，传入主机配置、项目目录表、项目、角色、工单和动作。适配器核对已注册工厂、仓库和主机绑定。支持 status、propose、resolve 和 search，默认本机检索。reviewer 不允许请求外部评分。审批端独立调用 reviewMemory，只开放 pending、review 和 forget。两个入口都仅供受信任的宿主代码调用，不把主机配置、审批函数或底层命令直接提供给模型。

授权由 AgentOS 管理员单独完成。申请不等于采纳，默认不共享也不外发。外发需要对问题、角色和每条证据分别确认。测试可通过 AGENTOS_TEST_BINARY 指向对应版本的本机构建，再运行个人助理测试。测试只在临时目录注册合成项目。尚未接管日常工单或上线桌面菜单。

### G1 独立记忆权限与离线构建

新注册工作区的 `memory_read` 默认为关闭。`register --read` 只授予文件读取能力。操作者须单独执行 `memory-read <space> true`，再为应用和角色授予所需的记忆权限。即使 `read=false`，授权后也可访问范围内的记忆。未开启或撤回记忆读取权限时，查询返回 `memory_read_denied`。`projectMemory` 不会自动开启权限。

联调使用默认空特性的离线构建。该构建拒绝 `deep: true` 并返回 `remote_scorer_disabled`，即使指定 `allow_fallback: true` 也不会降级。PA 在调用前拦截 reviewer 的深度检索。下文的深度检索响应校验及 `external_scoring_denied` 仅用于兼容其他构建。

### 响应与错误

请求固定为 v1。当前 AgentOS CLI 在成功时直接输出动作对应的 JSON 对象，PA 将它放入回执的 `data`。若上游使用封装，顶层只接受 `{ "version": 1, "data": { … } }`，缺字段、未知版本或混合两种格式均拒绝。七种动作按各自的字段白名单校验，检索还核对模式、调用次数和命中项，只有显式允许回退的深度检索才接受 `local_fallback`。

进程不可用、超时或被信号终止时返回 `memory_unavailable`。格式不符返回 `memory_invalid_response`，未识别的非零退出统一为 `memory_denied`。保留 `external_scoring_denied` 与 `memory_missing` 供调用方判断。调用方只能依赖静态错误码，不得转发底层诊断。写操作缺少有效回执时先核实实际状态再决定是否重试。

### 读取副作用和权限边界

`projectBinding` 会经由 `apps/software-factory/src/kernel/kernel.ts` 查询注册工厂。`src/kernel/registry.ts` 的 `ensureLoaded()` 在 `registry.yaml` 缺失时仍会执行 `save(seeded)`。`autoSeedDefaultFactory=false` 只关闭默认工厂初始化，仍会尝试写入空注册表，即使随后的项目查询失败也可能留下文件。

后续 `agentos-memory-mcp-ro` 必须是 AgentOS 侧独立的 Rust stdio 二进制，首期仅接入首席助理，仅暴露单一 `memory_search` 工具。严禁包装或复用 PA 的 `projectMemory`、`projectBinding` 路径。该服务须有独立的只读访问路径和身份，本适配器不注册或启用服务。

`projectMemory` 与 `reviewMemory` 虽在同一模块导出，生产必须由独立受控进程以不同身份分别运行。只有获授权的人工审批端可调用 `memory-admin`。提案人不可自审，模型、工厂执行体和只读服务均不得调用管理命令。角色名、应用名和导出函数都不能证明身份。隔离和拒绝自审经验证前不得投产。

与首席助理的 `MEMORY.md` 零自动双写。此试点不读写或调用 `apps/personal-memory` 和 `zhixing`，后者保持停用。
