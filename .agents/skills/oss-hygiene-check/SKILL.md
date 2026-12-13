---
name: oss-hygiene-check
description: 在提交、PR、合并或发版前执行开源卫生与脱敏预检，扫描个人路径、私密文件、凭据模式与许可证/打包合规性。排除直接修改业务代码或改写 Git 历史。
---

# 开源卫生与隐私脱敏预检

本技能提供确定性的只读离线扫描，确保公开仓库的工作树与已跟踪文件不混入个人隐私、本机绝对路径、私密账本或高危凭据模式。

## Use When

- 每次向公开仓库提交代码、开启 PR、合入主分支或准备发版前。
- 仓库新增应用、配置模板、示例工单或测试夹具，需要核对是否意外携带本机路径、内网 IP 或个人邮箱。
- 在 CI 中作为开源准入基础防线执行。

## Do Not Use When

- 首次公开已有私有仓库需要全历史扫描与 14 项公开准入审查（改用 `open-source-maintainer` 完整公开门禁）。
- 发现有效凭据泄露后的事件响应（应立即吊销/轮换凭据并按 `SECURITY.md` 处理，不得把命中值粘贴到日志或聊天中）。

## Standard Flow

1. **查看规则与豁免边界**：按需阅读 [扫描规则与脱敏约束](references/scan-rules.md)。
2. **执行只读扫描**：在仓库根目录运行：
   ```bash
   python -I -B .agents/skills/oss-hygiene-check/scripts/check_oss_hygiene.py .
   ```
   发版或全仓治理验收时附加 `--require-root-governance` 同时校验根许可证与安全/行为准则文档。
3. **判读结果**：仅关注 `status`、`findings` 中的文件路径、行号与规则代号（脚本绝不回显敏感原文）。存在任一命中即阻断提交与合入。
4. **交付回执**：按 [卫生预检报告模板](assets/templates/hygiene-report.md) 记录范围、规则版本、退出码与处置动作。

## Verification Checklist

- `check_oss_hygiene.py` 返回退出码 `0` 且 `findings` 为空。
- 输出与报告中未回显任何疑似凭据或原始个人信息。
- 被 `.gitignore` 忽略的本地运行文件未被意外 `git add -f` 纳入跟踪。
- 扫描结果仅代表当前受检范围，未扫描 Git 历史时不得将其等价为全历史清白。
