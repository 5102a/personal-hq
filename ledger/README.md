# Ledger 账本规范

本目录用于存放个人实例运行期的 **Append-Only JSONL** 事实账本（例如 `software-factory-runs.jsonl`、`nas-archive-runs.jsonl` 等）。

> **隐私隔离说明**：除本说明文档外，所有 `ledger/*.jsonl`、`ledger/*.json` 与个人清点台账均已被根 `.gitignore` 忽略，不会被提交到公开仓库。

## 记录约定

1. 每行一条合法 JSON 对象（UTF-8 无 BOM），禁止覆盖历史行。
2. 必含通用字段：`ts`（ISO-8601 UTC 时间）、`kind`（记录类型）、`status`（结果状态）、`evidence`（脱敏后的可复核摘要）。
3. 严禁写入原始密钥、Token、Cookie、个人账号密码或未脱敏的外部日志。
