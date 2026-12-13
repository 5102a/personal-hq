# WorkOrder 契约与安全边界

## 关键字段规范

1. **`target`**：
   - `repo`：相对于工单文件或绝对 Git 仓库路径；示例工单须使用相对路径，避免硬编码个人盘符。
   - `baseBranch`：隔离 Worktree 的基线分支（通常为 `main`）。
   - `branchPrefix`：默认 `factory/`，永不直接在基线分支写入。
2. **`scope` 与 `pipeline.roleOverrides` 双保险**：
   - 软件工厂会对 `WorkOrder.scope.allowedPaths` 与 `builder` 角色的 `directories.write` 取交集。
   - 若目标文件不在角色默认 `src/**` / `tests/**` 内（例如位于子目录 `apps/demo/src/**`），必须在 `pipeline.roleOverrides.builder.capabilities.directories.write` 显式授权。
3. **`gates.deterministic` 与 `gates.holdout`**：
   - 确定性检查须支持跨平台退出码判断，禁止使用仅限单一 Shell 的未转义管道。
   - Holdout 脚本放在 `holdout/<id>/`，并通过 `{{holdoutDir}}` 与 `{{worktree}}` 占位符调用，绝不能被 `allowedPaths` 覆盖。
4. **`governance` 风险档位**：
   - `green`：满足全部门禁后仅提交到隔离分支（默认 `autoMergeOnGreen: false`）。
   - `yellow`：规划后暂停等待人工审批（`onYellow: pause_for_approval`）。
   - `red`：直接阻断自动执行（`onRed: block`）。
