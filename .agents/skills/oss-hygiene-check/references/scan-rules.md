# 开源卫生扫描规则与脱敏约束

## 规则分类

1. **高危凭据模式（阻断）**：检测常见 API Key、GitHub Token、云访问密钥及私钥 PEM 头。命中仅记录文件、行号与规则名，绝不打印匹配原文。
2. **个人路径与私密环境标识（阻断）**：检测常见 Windows/macOS 个人主目录路径、私有工作盘示例路径、个人邮箱域名与私有局域网 IP（测试夹具中合法合成地址如 `127.0.0.1`、`example.invalid` 除外）。
3. **禁止入库的私密运行路径（阻断）**：检测 `inbox/daily/*.md`、`inbox/collect/**`、`ledger/*.jsonl`、`ledger/publishing-accounts.*`、`apps/*/runs/**`、`*.local.*` 与 `.env*` 是否被 Git 跟踪。
4. **分发元数据与许可证（按开关检查）**：检查包目录是否包含 `LICENSE`、`NOTICE`；启用 `--require-root-governance` 时同步检查根 `LICENSE`、`NOTICE`、`SECURITY.md`、`CODE_OF_CONDUCT.md` 与 `CONTRIBUTING.md`。

## 局限说明

- 本脚本默认扫描 Git 已跟踪文件（或指定目录内的非忽略文件），**不替代全 Git 历史与远端 PR/Release 附件扫描**。
- “未发现命中”不等于“绝对无敏感信息”，重大公开变更仍须配合人工抽检与完整公开准入审查。
