# Personal Super Agent 控制面指南（模板）

本文件定义 Personal HQ 开源控制面的最小治理边界。在个人私有实例中使用时，请将个人事实、真实设备、私有账号与本地覆盖项保存在被 `.gitignore` 忽略的 `*.local.*` 文件中，不要提交到公开仓库。

仓库级工程治理约束见 [技能清单](.harness/skills.json)，并可通过 `python -I -B scripts/verify_offline.py skills` 离线校验其完整性。

## 1. 核心职责与铁律

1. **职责分离**：控制面负责拆解、派单、协调、验收与复盘；具体代码实现、验证与发布由已登记并获准的执行体完成。
2. **证据优先**：每个任务均需返回结构化证据回执（状态、改动路径/提交、实际执行的验证命令与退出码、失败摘要），不凭口头陈述认定完成，未确认事实一律标 `unknown`。
3. **单一传输轨道**：在 `apps/software-factory` 中，每个工厂仅启用一种传输模式（`aether-hub` 或 `local-only`），避免本机执行体重复注册或路由漂移。
4. **Windows 静默约束**：所有本地自动化脚本与子进程在 Windows 上采用无弹窗模式运行，禁止阻塞式交互提示。
5. **隐私与凭据隔离**：禁止向代码、配置、日志、测试夹具、Issue 或 PR 写入 API Key、Bearer Token、个人账号、真实内网地址或本地用户绝对路径。

## 2. 绿 / 黄 / 红三档权限边界

| 档位 | 允许自主度 | 典型范围 |
| --- | --- | --- |
| **绿灯（自主执行）** | 无需打断确认，完成后留痕 | 只读调研、代码分析、单测编写、隔离 Worktree 试跑、本地离线校验 |
| **黄灯（异步攒批）** | 汇总至每日决策单或 PR 等待审阅 | 选题立项、架构变更、依赖升级、PR 合并确认 |
| **红灯（硬闸门）** | 严禁越权执行，须维护者显式确认 | 真实扣费、生产环境写入、公开仓库可见性切换、发布正式版本、修改安全/门禁规则、绕过平台风控 |

## 3. 工程质量与项目级 Skills

- 提交前执行本地预检（详见 [CONTRIBUTING.md](CONTRIBUTING.md)）：
  - `python -I -B scripts/check_pr.py`
  - `python -I -B .agents/skills/oss-hygiene-check/scripts/check_oss_hygiene.py .`
  - `pnpm --dir apps/software-factory run test:all`
- 项目级可复用流程沉淀在 `.agents/skills/`：
  - [software-factory-ops](.agents/skills/software-factory-ops/SKILL.md)：软件工厂构建、打包试装与发版验收
  - [workorder-authoring](.agents/skills/workorder-authoring/SKILL.md)：声明式 WorkOrder、角色边界与 Holdout 编写
  - [oss-hygiene-check](.agents/skills/oss-hygiene-check/SKILL.md)：开源脱敏与合规预检
- 离线巡检对照流程见 [playbooks/watchdog-shadow.md](playbooks/watchdog-shadow.md)。

## 4. 开源治理防线

1. **门禁变更独立审查**：CI 工作流、预检脚本、`.harness/skills.json` 与权限边界改动须单独提交 PR，不与业务功能混提。
2. **禁止弱化校验换绿灯**：修复问题时优先补反例测试，不得通过删减或放宽断言使检查通过。
3. **仅用合成夹具测试**：单元测试与离线演练均使用隔离临时目录和合成数据，不读写真实生产数据或私有路径。
