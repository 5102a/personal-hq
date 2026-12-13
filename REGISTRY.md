# REGISTRY — 执行体与资源花名册（模板）

> 本文件为开源结构模板。实际部署时请在本地被 `.gitignore` 忽略的 `REGISTRY.local.md` 中维护个人设备、账号与端点映射，**禁止写入任何真实密钥、Token、邮箱或内网 IP**。

## 执行体分层示例

| 逻辑名称 | 传输模式 | 角色定位 | 配置位置 |
| --- | --- | --- | --- |
| `local-agy` | `aether-hub` / `local-only` | 架构规划与只读代码审查（Planner） | `apps/software-factory/factory.yaml` |
| `local-codex` | `aether-hub` / `local-only` | 隔离 Worktree 代码实现与单测（Builder） | `apps/software-factory/factory.yaml` |
| `local-claude` | `aether-hub` / `local-only` | 独立对抗式代码审查与兜底（Reviewer） | `apps/software-factory/factory.yaml` |
| `remote-mac` | `aether-hub` | 跨设备构建节点（如 Apple 平台原生构建） | 通过 AetherDesk A2A Hub 动态发现 |

## 凭据与端点安全规范

- 所有外部服务 Token、AetherDesk `agent-hub.json` 与本地守护进程令牌（`~/.software-factory/daemon.json`）均由运行时自动发现，严禁硬编码于 YAML 或 Markdown 文档中。
- 本地守护进程默认仅绑定 `127.0.0.1`，写操作强制校验动态 Bearer Token 与同源策略。
