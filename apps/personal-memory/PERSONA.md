# Personal Memory → Persona · P1

这是 Persona 0.24.0 的只读 `memory_sources` 扩展。运行在私有 Unix Socket，使用 Persona 原生 `remote:rpc` 协议。没有修改 Persona，也不接管对话历史、压缩、工具状态、审批和写入。只在独立测试 Hub 上验证过。

## 最小演练

使用本目录依赖和 Python 3.11+，在空的私有目录中生成合成资料。以下命令在本目录执行。

```sh
umask 077
root="$(mktemp -d)"
python -B -c 'from pathlib import Path; import sys; from test_persona_adapter import fixture; fixture(Path(sys.argv[1]))' "$root"
python -B persona_adapter.py "$root"
```

另开终端，沿用该目录的实际路径。先用 `personad extension list` 核对指定的隔离测试 Hub。把以下变量限定到该测试实例。勿指向日用实例。

```sh
personad extension install "remote:rpc=$root/persona.sock" --expect-home "$test_home" --expect-hub "$test_host_port"
personad extension show personal-memory
```

在已建立的主会话输入「白杨导出器限额」，确认交接、决策与规则。检查「雪松看板备份」的材料不混入。调用 `decisions_query` 时可传 `{"tag":"白杨导出器","project":"demo","domain":"work","layers":["fact"]}`。同一轮自动附带的内容可能会被 Persona 去重。先禁用扩展再停止进程，保留同一 Socket 地址以便重启。

```sh
personad extension disable personal-memory --expect-home "$test_home" --expect-hub "$test_host_port"
python -B -m unittest -v test_persona_adapter
```

## 共享范围

- 根目录是专用的单项目、单受众集合，结构沿用 README 中的 `indexes.json` 和 `indexes/<task>/memory.sqlite`。新加同级私有文件 `persona.json`。例如以下配置仅发布 demo 项目中 cap 的第 1 版。

```json
{"project":"demo","entries":{"cap":{"revision":1,"subjects":["白杨导出器","PineAtlas"],"domain":"work","layer":"fact"}}}
```

- 仅发布有效、已列名且版本吻合的整份短文档。新版本必须重新列入。每份最多 4096 字符，每个集合最多列出 6250 个 ID。会话层文档不发布，只有全局规则能设 `standing: true`。每次发布先完成索引，再原子替换清单和共享文件。每秒检查变化并通知 `memory.changed`。历史对话中已经送出的内容无法撤回。
- `subjects` 用于 Persona 自己做实体匹配。常规读取返回分页的已批准条目，带查询的场景使用集合 fast 候选，再按允许清单、项目、领域和层级筛选。最终可见性、字节预算、匹配与去重由 Persona 决定。首次查询可能包含索引预热时间。
- P1 只适用于可供此测试 Hub 广泛使用的非敏感合成资料。条目以主空间一般内容发布，项目标签用于相关性筛选，无法隔离受众。未过滤请求会把全部已批准条目交给宿主，可能进入其他会话、派发或收件箱。不要导入私人资料、真实工作记录或使用共享设备。Unix 权限不隔离同一系统用户下的其他进程。不要将多个不同权限的集合合并。
- 建议先创建空主会话，等其成为主会话后再发送首问。独立查询的完整率不能代表模型自动补查率。切换数据集时应先禁用并停止，保持扩展安装来源稳定。
