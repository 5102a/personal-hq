# `@personal-hq/software-factory` — 声明式智能体软件工厂

Personal HQ 多应用架构下的独立开源应用：**零模型 API Key 配置**，通过声明式 YAML/JSON 契约编排本机与跨设备异构 Agent（`agy` / `codex` / `claude`），完成「接单 → 规划 → 隔离 Worktree 编码 → 三层独立质检 → 有限自愈 → 门禁回执」端到端软件交付。

## 核心特性

1. **单轨执行传输模式（无重复本地节点）**
   - **`runtime.transportMode: aether-hub`（默认）**：本机（`peer: local`）与跨设备远端 Agent（如 `peer: remote-mac`）统一通过本机运行的 [AetherDesk](https://github.com/5102a/aether-desk) P2P A2A Hub 调度（自动发现 `%APPDATA%/AetherDesk/agent-hub.json` 或 `AETHER_CONFIG_DIR`，YAML 中零 Token）。
   - **`runtime.transportMode: local-only`**：全部角色通过本机 CLI（`kind: local-cli`）零弹窗直连执行，不依赖任何网络中转。
   - 两种模式互斥校验，防止同一工厂内混用导致出现双份本机 Agent。

2. **统一角色抽象层 & 异构 Agent 定义编译**
   - 在 [`factory.yaml`](factory.yaml) 中声明角色 `persona`、`tools.allow/deny`、`mcpServers.allow/deny`、`skills`、`directories.read/write/deny`，并支持通过 `fromFile` 复用 Claude Code / Antigravity / Codex 原生 Agent 定义；
   - 工单 [`specs/<id>.yaml`](specs/example-greet.yaml) 支持通过 `pipeline.roleOverrides` 按任务收窄目录与工具边界；
   - [`src/profiles/compiler.ts`](src/profiles/compiler.ts) 将统一角色定义自动编译为 `agy`、`codex`、`claude` 或 `aether-a2a` 原生运行参数。

3. **工程护栏与门禁**
   - 范围双保险：`WorkOrder.scope` 与 `role.capabilities.directories.write/deny` 取交集，由 `git status` 硬校验；
   - Holdout 物理隔离：编码 Agent 不可见 `gates.holdout`，失败反馈脱敏；
   - 红/黄/绿治理门禁、同根因连败自动提档、结构化 `events.jsonl` 与 `receipt.json`、Windows 静默无弹窗执行。

4. **单包多界面**
   - **内核 SDK**：`@personal-hq/software-factory/sdk`（多工厂注册表、会话生命周期、事件流、远端客户端）
   - **CLI (`sf`)**：工单校验、运行、审批、工厂注册、服务与 MCP 启动
   - **MCP Server**：Stdio JSON-RPC 2.0（`sf mcp`）与 Streamable HTTP（`POST /mcp`）
   - **HTTP REST + WebSocket/SSE 服务 & 零构建 Web 控制面板**：默认绑定 `127.0.0.1:18920`，写操作强制校验动态 Bearer Token（`~/.software-factory/daemon.json`）与同源保护，内置可交互 SVG A2A 拓扑图与结构化视图切换。

## 快速开始

```bash
pnpm install --frozen-lockfile
pnpm run test:all

# 查看执行体目录与体检
node dist/src/cli.js agents
node dist/src/cli.js doctor

# 预览角色编译结果
node dist/src/cli.js compile-role builder --target codex --stage build
node dist/src/cli.js compile-role reviewer --target claude --stage review

# 校验 / 初始化 / 运行 / 审批工单
node dist/src/cli.js validate specs/example-greet.yaml
node dist/src/cli.js init my-feature --repo /path/to/your-git-repo
node dist/src/cli.js run specs/my-feature.yaml
node dist/src/cli.js resume <run-id> --approve

# 启动常驻服务与原生 Web 控制面板（http://127.0.0.1:18920）
node dist/src/cli.js serve --port 18920

# 启动 MCP Stdio Server
node dist/src/cli.js mcp
```

## 内核 SDK（子路径导出）

```ts
import { createFactoryKernel, createRemoteFactoryClient } from "@personal-hq/software-factory/sdk";
import { startFactoryServer } from "@personal-hq/software-factory/server";
import { startMcpStdioServer } from "@personal-hq/software-factory/mcp";

const kernel = createFactoryKernel();
const factories = kernel.factories.list();
const session = await kernel.sessions.start({
  factoryId: factories[0].id,
  specPath: "example-greet",
  wait: false,
});
```

## 许可证

采用 [Apache License 2.0](LICENSE) 发布，依赖声明见 [NOTICE](NOTICE)。
