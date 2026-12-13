---
name: software-factory-ops
description: 软件工厂（apps/software-factory）的构建、单测、干净环境打包试装、单轨 A2A 配置验收与发版前检查。排除通用业务需求拆解或单文件代码问答。
---

# 软件工厂构建与发版运维

本技能适用于 `apps/software-factory`（`@personal-hq/software-factory`）的日常验证、打包验收、控制面板回归与发版前检查。

## Use When

- 修改 `apps/software-factory` 的 SDK、CLI、MCP Server、HTTP/WS 服务、Web 控制台或 `factory.yaml` 契约后需要完整回归验证。
- 准备发布 `@personal-hq/software-factory` 新版本，需要验证 `npm pack` 打包清单、干净环境消费方安装、子路径导入与 `sf` 命令可用性。
- 排查 A2A 拓扑重复节点、`transportMode` 互斥配置、守护进程鉴权或 Web 控制台接口异常。

## Do Not Use When

- 仅编写单个业务工单 YAML（改用 `workorder-authoring`）。
- 仅执行根仓库开源脱敏扫描（改用 `oss-hygiene-check`）。
- 未获维护者授权时，不得推送 Tag、创建 GitHub Release 或发布到 npm。

## Standard Flow

1. **读取契约与基线**：检查 `apps/software-factory/package.json` 版本号、`exports`、`files` 与 `factory.yaml` 的 `runtime.transportMode`（仅允许 `aether-hub` 或 `local-only` 单轨），详细检查点见 [架构与发版门禁](references/architecture-gates.md)。
2. **源码级验证**：在 `apps/software-factory` 运行 `pnpm run test:all`（含 `typecheck`、`build` 与全部单测）。
3. **消费方打包验收**：运行隔离临时目录打包试装脚本：
   ```bash
   python -I -B .agents/skills/software-factory-ops/scripts/verify_package.py apps/software-factory
   ```
   脚本会执行 `npm pack`，校验 tarball 内不含 `runs/`、`tests/` 或 `.env*`，并在独立临时目录安装打包产物，验证 `@personal-hq/software-factory/sdk`、`/server`、`/mcp` 子路径导出及 `sf --help`。
4. **汇总交付回执**：使用 [发版前验收模板](assets/templates/release-check.md) 汇总命令、退出码、打包摘要与未验证项。

## Verification Checklist

- `pnpm --dir apps/software-factory run test:all` 退出码为 `0`。
- `verify_package.py` 返回 `"status": "pass"` 且临时目录已清理。
- `factory.yaml` 严格符合单轨传输模式，无重复本机执行体，无硬编码 Token 或私人路径。
- `package.json` 含有效 `license`、`files` 与对应版本号，且未在未授权状态下执行外部发布。
