# 支持与维护说明（Support）

## 维护边界

本项目由 `@5102a` 个人维护（无专职替补团队），按最佳努力方式响应社区反馈，不承诺商业 SLA。

## 如何获取帮助

1. **先查文档与内置体检**：
   - 根仓库概览：[README.md](README.md)
   - 软件工厂使用指南：[apps/software-factory/README.md](apps/software-factory/README.md)
   - 运行内置体检：`node apps/software-factory/dist/src/cli.js doctor`
2. **排查前先查已有记录**：在 [Issues](https://github.com/5102a/personal-hq/issues) 搜索相似问题。
3. **提交新 Issue**：使用对应的 Bug / Feature 模板，提供版本号、脱敏后的最小复现输入、执行命令与退出码。
4. **安全问题**：请勿发公开 Issue，务必按 [SECURITY.md](SECURITY.md) 走私密报告通道。

## 不在支持范围内

- 第三方 CLI（`agy` / `codex` / `claude`）或上游模型服务的账号订阅、限额与计费故障；
- 未经脱敏的私人环境排错或定制商业集成。
