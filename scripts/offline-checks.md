# 离线核对任务与归档回执

使用 Python 3.11+ 标准库。命令在仓库根目录运行，也可以从空目录使用脚本路径。
用 `python -I -B scripts/verify_offline.py skills` 检查仓库内的技能清单、指纹格式和固定引用。
成功退出 0，清单缺失、损坏或断链退出 2。此命令无需联网或安装外部技能，不核验上游版本或客户端实际加载。

回执演练只接受下列合成场景名，不接受文件、网址、账户或目标位置。
演练不接入调度器，不保存状态，也不授予权限。

```text
python -I -B scripts/verify_offline.py
python -I -B scripts/verify_offline.py retry
python -I -B scripts/verify_offline.py denied
python -I -B tests/test_offline.py ReceiptTests
```

| 场景 | 判别 | 模拟执行次数 | 退出码 |
| --- | --- | ---: | ---: |
| normal（默认） | simulate | 1 | 0 |
| retry | duplicate | 1 | 0 |
| corrupt | invalid | 1 | 2 |
| missing | invalid | 0 | 2 |
| timeout / unknown | hold | 0 | 3 |
| denied | denied | 0 | 4 |

场景以合成任务的 `task_id` 关联结果，用 `status` 表示发起方所见状态。
这两个字段属于演练，未假设存量归档记录包含任务标识。
结果取归档摘要中的 `kind`、`mode`、`ok`、`sqlite_backup` 和 `robocopy_exit_code`。
重试示例模拟首次成功但应答丢失，先比对同一操作的结果，再判断是否需要执行。
损坏示例把首次模拟结果改成自相矛盾的成功回执，第二次必须停止。
未知、失败、缺失或不匹配的证据均不能证明可以重做。多个进程之间的去重未覆盖。

交接只记录版本、场景、判别、模拟次数和退出码。缺证时由原负责人查明结果，
避免复制业务输入、原始路径或完整日志。回退离线示例只需还原本次代码，无数据迁移。

## 当前版本归档恢复演练

在 Windows 本地固定磁盘使用 Windows PowerShell 5.1、自带的 Robocopy 和 Python。
确保 TEMP 位于本地普通目录。使用 `python -I -B tests/test_offline.py` 跑全部检查。
非 Windows 只跑回执用例，跳过的归档测试不能作为通过证据。

测试在专用临时目录生成入口副本，去掉部署默认值与共享盘探测，用临时文件替换
来源、目标、日志和回执位置。保留真实扫描、SQLite、Robocopy、结果及回执代码。
不要直接执行部署脚本来验证。测试结束自动清理。

- 默认演练可以写临时日志和探针，不应创建目标或回执。损坏或空数据库应失败。
- 显式同步把 WAL 中已提交的记录恢复到新目录，验证完整性和素材 SHA-256。
  重复同步不再复制不变素材。每次显式成功仍各有一条回执。
- 锁住旧快照模拟替换中断，核对原快照和回执未变、临时文件已清理，解除后再试。
- 归档退出 2 表示前置条件、快照、摘要或回执失败，3 表示复制工具失败。
  回执失败时复制可能已经完成，必须先核对目标。单个数据库替换有原子性，
  素材复制、数据库和回执之间没有整体事务。强制终止、网络共享与实机恢复未覆盖。
