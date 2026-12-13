---
name: workorder-authoring
description: 编写、审查与校验软件工厂声明式 WorkOrder（specs/*.yaml）、角色能力覆盖与独立 Holdout 盲测脚本。排除直接手工改业务代码。
---

# 声明式 WorkOrder 与 Holdout 编排

本技能用于为 `apps/software-factory` 编写安全、边界清晰、可独立验证的声明式工单与盲测脚本。

## Use When

- 需要新增或修改 `apps/software-factory/specs/*.yaml` 工单。
- 需要为工单设计 `scope.allowedPaths`、`scope.forbiddenPaths` 与 `pipeline.roleOverrides` 的交集约束。
- 需要编写放在 `apps/software-factory/holdout/<spec-id>/` 下、对编码 Agent 物理不可见的独立验收脚本。

## Do Not Use When

- 需要直接运行打包、发布或 CI 流水线（改用 `software-factory-ops`）。
- 仅修改软件工厂内核代码而非工单契约。

## Standard Flow

1. **核对字段与路径边界**：阅读 [WorkOrder 契约与防线](references/spec-schema.md)，确认通过 `project` 引用已登记项目（`projects/<id>.yaml`）或显式设置 `target.repo` 指向真实 Git 仓库，且 `scope.allowedPaths` 覆盖且仅覆盖任务最小修改范围。
2. **编写工单**：优先使用 `sf init <id> --factory <fid> --project <pid> --pipeline <pl>` 或基于 [工单模板](assets/templates/workorder.yaml) 创建 `specs/<id>.yaml`，同步设置 `pipeline.roleOverrides.builder.capabilities.directories.write` 与 `scope.allowedPaths` 对齐，确保 `holdout/**` 与 `.env*` 位于 `forbiddenPaths` 和 `deny`（合并规则保证 `forbiddenPaths` 与 `deny` 只增不减）。
3. **编写独立 Holdout（如适用）**：在 `holdout/<id>/verify.mjs` 中编写不依赖外部私有环境的确定性验证，并对失败输出启用 `redactOutputOnFailure: true`。
4. **静态校验与预演**：执行以下命令确认工单 schema 与目标仓合法：
   ```bash
   node apps/software-factory/dist/src/cli.js validate apps/software-factory/specs/<id>.yaml
   ```

## Verification Checklist

- `sf validate` 退出码为 `0` 且无 schema 报错。
- `scope.allowedPaths` 与 `roleOverrides.builder.capabilities.directories.write` 无冲突且无越界通配。
- `gates.deterministic` 命令在目标平台可无交互独立运行，不依赖全局私有路径或密钥。
- `gates.holdout` 路径被显式加入 `forbiddenPaths` 与角色 `deny`，编码 Agent 不可读取。
