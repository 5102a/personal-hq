## 变更摘要

- 请简述本次可观察变更与影响范围

## 验证命令与结果

> 仅列出实际执行的命令与真实退出码；未执行的项请明确标为 `未验证`。

- [ ] `python -I -B scripts/check_pr.py`
- [ ] `python -I -B .agents/skills/oss-hygiene-check/scripts/check_oss_hygiene.py . --require-root-governance`
- [ ] `pnpm --dir apps/software-factory run test:all`（若涉及软件工厂）
- [ ] `python -I -B .agents/skills/software-factory-ops/scripts/verify_package.py apps/software-factory`（若涉及软件工厂打包或导出面）

## 开源合规与风险自检

- [ ] 本次改动遵循单一意图；CI / 门禁 / 权限规则变更已与业务改动分 PR 提交。
- [ ] 提交内容、测试夹具与日志均已脱敏，不含凭据、个人路径、私人账号或真实生产数据。
- [ ] 如涉及公开契约或默认行为变更，已同步更新文档与 `CHANGELOG.md`。
