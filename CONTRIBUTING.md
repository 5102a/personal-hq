# 贡献指南（Contributing）

感谢你关注并参与 `personal-hq` 及 `@personal-hq/software-factory`。提交前请先阅读 [行为准则](CODE_OF_CONDUCT.md) 与 [安全策略](SECURITY.md)。

从 `main` 开分支，经 PR 合入。先查已有 PR、工作树和未提交改动，避免重复。
一个分支解决一个问题。CI、门禁或权限规则的变更单独提 PR，和业务修改分开审查。

## 贡献授权

本项目采用 [Apache License 2.0](LICENSE)。向本仓库提交的 Pull Request 均按 Apache-2.0 第 5 条（Submission of Contributions）条款授权并入仓库。请确保你有权提交所贡献的全部代码与文档，且不夹带任何受限第三方代码或未脱敏私密数据。

## 分支与提交

在干净工作树的仓库根目录使用 Python 3.11+。按实际主题替换示例短名。
创建入口先检查短名，再从本地的 `origin/main` 创建分支。

```text
git fetch origin main
python -I -B scripts/check_pr.py --create docs/branch-naming
```

- 分支短名用 `类型/主题`，恰好一个 ASCII 斜杠 `/`，不加工具名或作者前缀。
  主题用小写英文字母和数字，至少含一个字母，多词以单个连字符分隔。
  用 `fix/receipt-write` 或 `docs/branch-naming`。`fix/receipt/write` 多了一层，`fix/123` 缺少字母。
- 分支和提交共用类型 `feat`、`fix`、`docs`、`refactor`、`test`、`chore`、`ci`、`build`、`perf`、`style`、`revert`。
- 标题用 `type(scope): summary`，范围可省略，填写时不含空白或括号。
  破坏性变更在冒号前加 `!`。英文冒号后要有空格和非空摘要，如
  `fix(archive): 回执写入失败时返回非零退出码`。`fix(): 无范围` 不通过。
  没有治理或机器人前缀特例。只按父提交数量跳过真正的合并提交。

## 本地必跑检查

只暂存本次文件，用 `git diff --cached` 核对内容。提交后、推送和合入前，
核实 `origin/main` 已更新，当前短名、基线和 HEAD 与待审分支一致。在干净工作树运行以下命令：

```bash
# 1. 仓库分支、提交标题、差异空白与离线治理回归
python -I -B scripts/check_pr.py

# 2. 开源卫生与隐私脱敏扫描（确保无个人路径、邮箱、凭据与私密文件）
python -I -B .agents/skills/oss-hygiene-check/scripts/check_oss_hygiene.py . --require-root-governance

# 3. 涉及 apps/software-factory 变更时，运行完整类型检查、构建、单测与干净环境打包验收
pnpm --dir apps/software-factory run test:all
python -I -B .agents/skills/software-factory-ops/scripts/verify_package.py apps/software-factory
```

[本地入口](scripts/check_pr.py) 不联网，它检查实际短名、`origin/main..HEAD` 中所有非合并提交的首行、PR 差异空白及 `scripts/`、`tests/` 中有变动的脚本，并运行 `tests/test_check_pr.py` 与[离线演练](scripts/offline-checks.md)。完整 Windows 归档演练需要 Windows PowerShell 5.1、Robocopy 和本地临时目录；跳过项须在 PR 中记为未验证。

## 人工复核与隐私边界

- 标题说清可观察的变化，正文写明命令、退出码、影响范围与未验证项。
- 测试只用合成夹具，不直接操作真实生产数据、私有设备或线上账号。
- 提交、日志、截图与 PR 不得包含真实本地路径、私人账号、凭据、令牌或私有账本记录。
- 涉及安全漏洞请勿提公开 PR 或 Issue，按 [SECURITY.md](SECURITY.md) 私密上报。
