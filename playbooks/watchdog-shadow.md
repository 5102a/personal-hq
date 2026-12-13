# 外派任务巡检的本地对照

先按 AGENTS.md 核对原会话和业务回执，独立记录原判断。明确故障、等待人工按原规程立即处理。对照不延迟处理，不影响连续次数、提醒去重、启停或结案。出现冲突交总管核实。

在仓库根目录运行以下命令。程序只读指定文件、向标准输出打印 JSON，不接入 Orca，不发请求。对照失败、缺失或超时都继续使用原规程。

~~~text
python -I -B scripts/watchdog_shadow.py INPUT.json
python -I -B scripts/watchdog_shadow.py INPUT.json --receipts RECEIPTS.json
python -I -B tests/test_watchdog_shadow.py
~~~

每份输入只对应一个任务的一对相邻观察。合成示例见下。

~~~json
{
  "task": "fixture",
  "version": "v1",
  "previous": {
    "task": "fixture",
    "version": "v1",
    "minute": 100,
    "receipt": "a",
    "artifact": "x",
    "tests": "x"
  },
  "current": {
    "task": "fixture",
    "version": "v1",
    "minute": 130,
    "receipt": "b",
    "artifact": "x",
    "tests": "x"
  },
  "fault": false,
  "waiting": false,
  "stalled_checks": 1,
  "export": {
    "approved": true,
    "source": "synthetic",
    "goal": "确认所有分片均可读取",
    "before": "只检查过首个分片，第二个尚未确认。",
    "after": "第二个分片也已读通，还剩第三个。"
  }
}
~~~

- task 和 version 是本地任务代号和需求版本。minute 为同一时基的整数分钟。receipt 用排除轮询时间等噪声后的回执内容指纹，artifact 和 tests 是产物与验证结果的稳定摘要。没有可靠数据时跳过。两次不足 30 分钟、同回执、产物或测试变化均留给本地核验。
- stalled_checks 为本次之前连续无进展的巡检次数。可带上同任务同版本的 reminder（task、version、minute、issue）和当前 issue。两次问题代号相同、上次提醒距今至少 30 分钟或本次尚不可能达到第二次无进展时，省去同因问题。不同代号仅代表待比较，不证明根因不同。
- export 由获准人员逐份审阅，approved 必须为 true，source 限 synthetic 或 redacted。只提供可外发的目标、前后观察，需比较同因时另附 prior_issue 和 new_issue。程序不负责脱敏，不能确认时不填 export。不得传账号、原文、完整会话或本地文件。审批仅覆盖此次内容，修改后重新核准。
- 仅当 requests 非空且具备外发授权时，外部调用者可按原样使用其中的 tool 和 arguments。只发一次，保留原 request 与对应 MCP 回复，回放文件是单元素数组，元素为 {"request": 原请求, "reply": {"isError": false, "structuredContent": 原始批量结果}}。回放使用当前输入，任务版本、摘要或提问变化均不复用。哈希校验关联性，不能鉴别伪造回执。
- verdict 为 pending 时尚无判断。progress、stalled 仅供对照，阻塞、矛盾、低置信或无效回执返回 review。只有 stalled 且询问过同因才读 cause 的 same 或 distinct。任何输出均不可据以压制提醒、修改任务状态或关闭任务。以独立复核为准，分开统计错提醒、漏提醒、重复提醒、阻塞发现时间及调用延迟和费用。合成验证不代表真实巡检效果。
