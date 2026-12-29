# Personal HQ

> [!WARNING]
> **停服与只读归档预告**：本项目拟自 `2026-12-29 (UTC+8)` 起停止维护，并计划转为只读归档（Archived / Read-only）。届时不再接受新功能、缺陷修复、依赖更新或安全补丁请求，仓库仅保留只读历史供查阅与隔离复现。详见 [SECURITY.md](SECURITY.md) 与 [SUPPORT.md](SUPPORT.md)。

> 开源的 **Personal Super Agent 控制面骨架** 与 **多应用（Multi-App）AI 工程工作区**，内置首个独立应用 [`@5102a/software-factory`](apps/software-factory/README.md)（声明式智能体软件工厂）。

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

## 项目定位

`personal-hq` 采用「**薄控制面 + 独立应用仓（`apps/*`）**」架构：

1. **根控制面（纯文本治理骨架）**：提供可迁移、零框架绑定的 `AGENTS.md`、`GOALS.md`、`REGISTRY.md`、`BRIEFING_TEMPLATE.md`、离线契约校验（`scripts/verify_offline.py`、`scripts/check_pr.py`）与项目级 Agent Skills（`.agents/skills/`）。个人真实账本、每日决策单、私有账号映射与本地配置通过 `.gitignore` 严格排除在版本库之外。
2. **独立应用工作区（`apps/`）**：承载可独立构建、测试与发版的应用包。当前核心应用为 **`apps/software-factory`（`@5102a/software-factory`）**——面向 AI 时代的声明式智能体软件工厂。

## Personal Memory 独立记忆系统

[安装与接入指南](apps/personal-memory/README.md) · [通用 Skill](apps/personal-memory/skill/personal-memory/SKILL.md)

通过 `memory` 命令、stdio MCP 和 Skill 提供本地检索、证据回读、决策追溯和任务续接。运行 `memory demo --home ./demo` 在新目录创建合成快照。安装不会自动接入工作资料或修改 Agent 配置。若 Claude Code 已有同名全局 Skill，可将 `memory skill` 的输出保存为项目内的 `.claude/skills/personal-memory-p5/SKILL.md`，用 `/personal-memory-p5` 调用并核对实际来源。

## Personal Agent 本地控制面

[使用手册](apps/personal-agent/README.md) · [PA 迭代路线图](apps/personal-agent/docs/ROADMAP.md)

PA 把目标、任务依赖、决策来源、原委托和证据保存在本地 SQLite 中，供获授权的新会话接手。当前支持 SF 本地委托、ACP 隔离母带作业、AAP 本地页面核验和 AD 已知任务查询。[ACP 与 AAP 验收记录](apps/personal-agent/docs/DELEGATION-20261218.md)包含失联、重放及取消边界。

## 核心应用：`@5102a/software-factory`

- **官方开箱预设 + 本机独立托管目录**：全局安装后首次运行自动在 `~/.software-factory/factories/software-dev/` 物化一份完全可编辑的官方软件研发工厂预设（含 `feature-dev` / `bugfix` / `release` 三条标准流水线），并支持随时新增自定义工厂与 `--factory <id>` 指定派单。
- **五层声明式研发模型（Factory → Project → Pipeline → WorkOrder → Session）**：一个工厂可统一研发多个 Git 项目（`projects/*.yaml`），并通过 `sharedCapabilities` 表达工具/产品双重身份与能力反哺。
- **零模型密钥配置**：通过单一传输轨道编排异构 Agent（默认 `aether-hub` 统一经由 [AetherDesk](https://github.com/5102a/aether-desk) A2A Hub 调度本机与跨设备 Agent；或切换 `local-only` 直连本机 `agy` / `codex` / `claude` CLI）。
- **单包多界面（内核 SDK + CLI + MCP + HTTP/WS 服务 + 零构建 Web 控制台）**：支持 `@5102a/software-factory/sdk`、`/server`、`/mcp`、`/cli` 子路径导出、项目/流水线管理与原生 SVG A2A 拓扑可视化。

[0.11.0 升级说明](apps/software-factory/README.md#升级到-0110)涵盖可组合流水线（`sf flow`）、三门禁检查点、UI 强制视觉验收门禁、Claude 流式评审与脱敏诊断、以及可配置 Watchdog 静默超时（默认 `300s`）。核验已提交代码时使用 `sf verify-revision`，普通 `sf run` 仍可派发开发任务。

通过[运行追踪与历史回放](apps/software-factory/README.md#运行追踪与历史回放)查看首个失败与后续尝试。回放不会重派任务。需求看板分别展示本地核验、流水线、投递与生效的证据。

详见 [apps/software-factory/README.md](apps/software-factory/README.md)。

## 快速开始

### 前置要求

- Node.js `>= 22.0.0` 与 pnpm `>= 9`
- Python `>= 3.11`（用于离线治理校验与项目级 Skill 脚本）
- Git `>= 2.38`

### 1. 运行仓库离线治理与开源合规检查

```bash
python -I -B scripts/verify_offline.py skills
python -I -B tests/test_offline.py
python -I -B tests/test_watchdog_shadow.py
python -I -B .agents/skills/oss-hygiene-check/scripts/check_oss_hygiene.py .
```

### 2. 构建、测试并启动软件工厂控制台

```bash
pnpm --dir apps/software-factory install --frozen-lockfile
pnpm --dir apps/software-factory run build
pnpm --dir apps/software-factory run test

# 查看可用执行体与角色编译预览
node apps/software-factory/dist/src/cli.js agents
node apps/software-factory/dist/src/cli.js doctor

# 启动本地 HTTP/WS 服务与原生 Web 控制面板（默认 http://127.0.0.1:18920）
node apps/software-factory/dist/src/cli.js serve --port 18920
```

## 目录结构

```text
personal-hq/
├── AGENTS.md                         # 控制面角色分工、红黄绿权限边界与离线校验入口
├── GOALS.md                          # 目标与止损线模板（个人实例自行定制）
├── REGISTRY.md                       # 执行体与资源花名册模板（勿写入真实密钥或私密映射）
├── BRIEFING_TEMPLATE.md              # 每日决策单模板
├── .harness/skills.json              # 仓库级工程控制技能指纹清单
├── .agents/skills/                   # 项目级可复用 Agent Skills
│   ├── software-factory-ops/         # 软件工厂构建、打包试装与发版运维
│   ├── workorder-authoring/          # 声明式 WorkOrder 与 Holdout 盲测编排
│   └── oss-hygiene-check/            # 开源合规与敏感信息离线预检
├── apps/
│   ├── personal-agent/               # 个人目标与委托账本、跨会话接手 CLI
│   └── software-factory/             # 声明式智能体软件工厂（SDK / CLI / MCP / Server / Web UI）
├── ledger/                           # Append-Only 账本规范（真实数据文件由 .gitignore 忽略）
├── playbooks/                        # 可复用跨项目 SOP 与离线巡检对照
├── scripts/                          # 离线契约校验、PR 预检、Worktree 只读审计与归档演练
├── tests/                            # 离线治理脚本回归测试（仅使用合成夹具）
└── .github/                          # CI 质量门禁、软件工厂发版流水线、Issue/PR 模板
```

## 项目级 Agent Skills

本仓库在 `.agents/skills/` 沉淀了 3 个开箱即用的项目级 Skill：

| Skill | 职责 | 校验脚本 |
| --- | --- | --- |
| [`software-factory-ops`](.agents/skills/software-factory-ops/SKILL.md) | 软件工厂构建、单测、干净环境 `npm pack` 试装与发版前验收 | `scripts/verify_package.py` |
| [`workorder-authoring`](.agents/skills/workorder-authoring/SKILL.md) | 编写与审查声明式 WorkOrder、角色边界与 Holdout 盲测 | `references/spec-schema.md` |
| [`oss-hygiene-check`](.agents/skills/oss-hygiene-check/SKILL.md) | 离线扫描个人路径、邮箱、凭据模式、许可证与打包清单 | `scripts/check_oss_hygiene.py` |

## 维护状态、安全与许可证

- **停服与归档**：本项目拟自 `2026-12-29 (UTC+8)` 起停止维护并计划转为只读归档，届时不再受理新的贡献或 PR 提交；历史协作规范参见 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [行为准则](CODE_OF_CONDUCT.md)。
- **安全策略**：停服后的安全支持边界、既有私密报告安排、历史版本使用风险及本机私有数据/凭据处置要求，请阅读 [SECURITY.md](SECURITY.md)（请勿在公开渠道披露漏洞细节、个人信息、原始日志或凭据）。
- **使用支持**：维护终止与只读查阅说明参见 [SUPPORT.md](SUPPORT.md)，历史变更记录见 [CHANGELOG.md](CHANGELOG.md)。
- **开源协议**：本项目采用 [Apache License 2.0](LICENSE) 发布，第三方依赖归属见 [NOTICE](NOTICE)。
