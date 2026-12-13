# 软件工厂发版前验收回执

- **结论**：`PASS | FAIL`
- **包与版本**：`@personal-hq/software-factory@<version>`
- **基线提交**：`<git-sha>`

## 验证记录

| 检查项 | 命令 | 退出码 | 关键摘要 |
| --- | --- | ---: | --- |
| 类型检查与单测 | `pnpm --dir apps/software-factory run test:all` | `0` | `<passed>/<total>` |
| 打包与消费方试装 | `python -I -B .agents/skills/software-factory-ops/scripts/verify_package.py apps/software-factory` | `0` | `tarball + sha256` |
| 开源卫生扫描 | `python -I -B .agents/skills/oss-hygiene-check/scripts/check_oss_hygiene.py .` | `0` | `0 findings` |

## 未验证项与风险说明

- 列出本次未执行的平台或外部渠道验证（无则写“无”）。
