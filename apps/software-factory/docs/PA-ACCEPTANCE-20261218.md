# P2 本地委托验收

2026-12-18 · Windows · SF 0.11.0 开发工作区 · 未发布

Personal HQ 主 Agent 通过构建出的 `sf pa` 入口发送 UTF-8 JSON。独立宿主只监听环回地址，按工厂、项目和调用方发放临时凭据。宿主预先注册范围和检查，核对已受理意图后竞争领取同一版本。执行采用本机 Native、Claude Code 和 OpenDesign Gemini 4 Neon。独立评审采用 DeepSeek V4.1 Flash。没有向 PA 配发守护进程管理凭据。使用隔离 Git 项目，未推送、发布或写入生产环境。

## 最终版本的代码交付

需求是导出 CommonJS 函数 `summarize(rows)`，计算派单、重复派单、修复次数，并依次保留尚未对账的标识。输入为 [P1 七个场景](NATIVE-RECOVERY-20261218.md)的脱敏记录。

| 观察位置 | 实测结果 |
| --- | --- |
| PA | 先查能力、列表与需求。两次同键提交都返回第 1 版，随后读到 accepted → running → completed。完成后重放仍返回原登记回执，get 仍为 completed |
| SF | 两个并发领取分别返回 true 和 false。一个运行，只产生一次 build 和一次 review 派发 |
| 工作树 | 只新增 metrics.cjs。范围检查、原始输入汇总、空数组与重复标识等边界检查均通过，独立评审批准 |
| PA 回读 | 两个 criterionId 对应同一回执的不同证据引用。local 均 passed，delivery 和 live 均 unknown，异常列表为空。从序号 1 补读到 4，无缺口 |
| 导出复验 | 核对文件摘要，重跑两项检查，并用独立算法交叉检查报告与 101 组数组，包含重复标识、零派单、结果顺序和多次调用隔离 |

回执摘要 `920e8f8d2a817e0415c75878e9d05a3b05ac52828cfe5ac519eab021ad3fe9af`。模块 SHA-256 为 `58b39ba68bbeb92efce80303fe423daee85ff85f6d2cfa7c4d5abc0dde32f66c`。

## 报告交付和异常恢复

1. 首轮验收项目将输入同时配置为必读上下文和禁止访问文件。执行体生成两份文件后，独立评审取证报 `read_denied`。PA 保持 blocked。核实原运行结束且只改动隔离工作树后，保留原失败记录。新验收项目配置只允许写两份输出，并额外核对输入未变。
2. 独立复测用新需求登记，原键改写内容返回 idempotency_conflict。范围、数字、报告检查和独立评审通过。Windows 自动转换只读输入的换行，Git 索引是 LF，工作树为 CRLF，PA 拒绝结案。修复仅对评审记录绑定的只读输入核对原始 CRLF 字节及对应 LF 基线对象，原有候选校验调用方保持原行为。内容改变或与评审字节不符均拒绝。
3. 重启宿主，刷新原账本和原运行，无需再次派发。PA 从 blocked 变为 completed，两条验收证据均通过，异常清空。序号 1 之后补读到 7，之后为空页。回执摘要 `75abaef571111fb4ae7e84ba815e75483eb02b02a6e56a4d0b8c273d696fc2ea`。导出 Markdown 和 JSON 后重新运行两项检查。
4. 另建仅用于取消的需求，修订为第 2 版。第 1 版取消返回 revision_conflict，第 2 版重复取消返回相同 cancel_requested，查询为 cancelled，未产生运行。

以上结论只覆盖本地委托。派发中取消回执丢失、授权撤销和证据改写等故障另有[集成测试](../tests/pa-delegation.test.ts)及[协议测试](../tests/pa-http.test.ts)，没有据此认定线上回滚、审批转交、跨设备或持续运行达标。见[接口与接入步骤](PA-CONTRACT-v0.11.md)。
