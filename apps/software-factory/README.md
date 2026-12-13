# `@5102a/software-factory` — 声明式智能体软件工厂

Personal HQ 多应用架构下的独立开源应用：**零模型 API Key 配置**，通过声明式 YAML/JSON 契约编排本机与跨设备异构 Agent（`agy` / `codex` / `claude`），完成「接单 → 规划 → 隔离 Worktree 编码 → 三层独立质检 → 有限自愈 → 门禁回执」端到端软件交付。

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
   - **CLI (`sf`)**：`preset`、`factory`、`project`、`pipeline`、`init/validate/run/resume`、`session`、`serve`、`mcp`
   - **MCP Server**：Stdio JSON-RPC 2.0（`sf mcp`）与 Streamable HTTP（`POST /mcp`），支持 Personal HQ 个人总管按项目一键建单派活
   - **HTTP REST + WebSocket/SSE 服务 & 零构建 Web 控制面板**：默认绑定 `127.0.0.1:18920`，写操作强制校验动态 Bearer Token（`~/.software-factory/daemon.json`）与同源保护，内置项目/流水线/共享能力管理、按项目筛选会话与可交互 SVG A2A 拓扑图。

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

## 许可证

采用 [Apache License 2.0](LICENSE) 发布，依赖声明见 [NOTICE](NOTICE)。
