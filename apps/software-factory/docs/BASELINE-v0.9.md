# v0.9.x 三种执行方式的离线基线

工具读取本地 JSON 回执，分别统计直接 Harness（`harness`）、SF Native（`native`）和 SF Managed（`managed`）。它不启动任务、模型或服务，也不扫描本机历史或修改路由。

| 方式 | 分工 |
| --- | --- |
| 直接 Harness | 直接把整项任务交给原生工具执行 |
| SF Native | SF 将整单交给原生工具执行，并独立验证结果 |
| SF Managed | SF 分阶段编排任务、执行和验证 |

三组结果最后都由同一套外部验收条件判定。SF 内部验证消耗计入所在组的时间和费用。

[真实 Harness 实验](HARNESS-TRIAL.md)另有配套回执与复算方式。可选字段 `returnMs` 区分返回与外部复验时延，`modelCalls`、`inputTokens`、`cachedInputTokens`、`outputTokens` 分别记录完成轮次与用量。统计中 `deliverySuccessRate` 同时要求执行方宣告完成和外部验收通过。未缓存输入仅在输入总量和缓存命中数均已知时计算。

## 复跑示例

在 `apps/software-factory` 安装项目依赖后运行以下命令。

```sh
pnpm run build
node --test dist/tests/benchmark-v09.test.js
node dist/src/benchmark/cli.js benchmarks/example.synthetic.json
```

[合成回执](../benchmarks/example.synthetic.json) 包含两轮完整对照，只有一轮三方费用齐全。另有 `csv-export` 缺少 Harness 和 Managed 回执。输出中的 `real.matchedTrials` 为 0，15 个场景均缺真实对照。示例只验证统计逻辑，不能据此判断生产效果。

不传文件时按空数据集输出覆盖缺口。将示例文件参数换成经过授权、脱敏的本地回执文件即可复用。格式错误或重复记录使命令非零退出。

## 试验设计

[清单](../src/benchmark/scenarios.json) 为每个场景提供稳定编号、任务与验收条件，含 3 个 Bug、3 个功能、2 个跨模块、2 个性能、2 个跨设备、2 个调研和 1 个故障恢复场景。运行前准备相同的起始快照、输入、检查程序和独立保留答案，预先固定重复次数，轮换三种方式的执行顺序。每次从干净的隔离副本开始。失败、超时和重试都要保留，避免只记录成功样本。

每次试验每种方式提交一条 JSON 对象，文件顶层为数组。标识符使用无首尾空格的非空字符串。

| 字段 | 口径 |
| --- | --- |
| `source` | `synthetic` 或 `real`，合成回执不得转记为真实结果 |
| `scenarioId`、`trialId`、`conditions` | 清单编号、重复轮次、相同实验条件的指纹。指纹应覆盖基线版本、起始快照、输入和验收集、模型版本、工具权限、预算、超时、设备与环境 |
| `mode`、`runId`、`evidenceRef` | 执行方式、全文件唯一的执行编号、可复核的脱敏证据编号。来源和指纹由采集方核实，工具只校验格式与配对，不读取证据内容 |
| `accepted`、`completed` | 独立验收通过、执行方宣告完成，均为布尔值 |
| `durationMs`、`costUsd` | 从交付请求到终态的总毫秒数和总美元费用，含等待、失败尝试、返工与复检。费用部分缺报时填 `null` |
| `interventions`、`repairRounds`、`duplicateExecutions` | 人工介入次数、返工轮次、同一工作重复执行的额外次数，均为非负整数 |

测量字段允许缺省或为 `null`。仅在确认计数或费用为零时填 0。每次返工计入原执行的总量，不能另作独立试验。

## 读报告

按来源分开，以场景、轮次和条件指纹配对。同组同模式重复即报错。三种方式齐全才计入 `matchedTrials`。`unmatched` 列出已有部分回执的组和缺失方式，`missingScenarios` 列出尚无完整配对的场景。

每项指标独立筛选三方均有测量的轮次，`pairedTrials` 给出分母，无样本时均值与差值为 `null`。各轮等权，重复更多的场景权重更大。各数值字段给出每轮均值。验收率按验收通过计算，首通率要求验收通过且返工为零。错结案率按宣告完成且验收失败的轮数除以该项可比轮数计算。

`nativeVsHarness`、`managedVsHarness`、`managedVsNative` 均为前者减后者。比率差 0.05 表示高 5 个百分点。费用缺报时只解释可比子集，避免把部分样本外推到整个任务集。

`medianOverheadPct` 对每轮计算（SF 耗时 − 直接执行耗时）÷ 直接执行耗时 × 100，再取中位数。三方计时都要齐全，直接耗时必须大于零。数值 15 表示额外耗时 15%，负数表示节省时间。路线图的观察目标只适用于普通单项目任务，比较前先选择同类场景，并核对验收质量。
