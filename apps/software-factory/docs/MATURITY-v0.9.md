# SF 0.9.x 能力成熟度与复核方法

基线来自 0.9.0 的代码及仓库试验。下表列出如何复查，不能凭测试文件存在认定通过。新增的 Native 与 PA 设计单独列出，避免把开发进展计入旧版本。真实执行、连续运行和成本收益必须另有可核对的记录。

## 证据级别

| 级别 | 最低证据 |
| --- | --- |
| implemented | 有源码入口和调用方 |
| tested | 在指定版本上运行隔离测试，记录命令、环境、时间与退出码 |
| verified | 真实目标、真实执行体及独立验收回执可关联，明确实际验证的范围 |
| production | 持续运行窗口、任务总量、失败和人工介入、恢复记录均可审计 |

级别按具体能力、版本和环境分别评定。合成任务不能证明真实可用。单次安装、一次登录或响应成功不能证明长期稳定。没有匹配记录时将更高级别记为未知。

## 现有能力证据索引

| 能力与源码 | 隔离测试（位于 tests） | 仍需核实的真实场景 |
| --- | --- | --- |
| 调度、资源租约与熔断 [runtime](../src/runtime/) | runtime-wiring-v07-m2、pool-breaker-v07 | 多任务抢占和资源耗尽，核对每个实际占用者 |
| 巡检、中断与恢复 [recovery](../src/runtime/recovery.ts) | scheduler-watchdog-recovery-v07、v07-autonomous-trial | 三端独立中断、响应丢失、无法确认副作用时停止重派 |
| 工单依赖、并行与集成 [parallel](../src/parallel/) | parallel-dag-scope-v08、parallel-integrator-v08、v08-parallel-trial | 跨设备冲突、集成后回归、保留无关分支 |
| 需求、异常和通知 [delivery](../src/delivery/) | delivery-journey-v05、exceptions-notify-decompose-v07 | 多次修订、审批过期、外部投递与实际生效读回 |
| 角色、执行体和单轨传输 [adapters](../src/adapters/) | trace-adapters、adapters-and-silent-exec | 真实执行体版本、会话能力、环境边界和失联确认 |
| 独立验收与证据 [verifier](../src/verifier/verifier.ts) | resume-and-evidence、trace-journey | 已知缺陷检出率、错误结案、证据过期 |
| 动态路由和经验 [optimization](../src/optimization/) | opt-profiler-router-v09、opt-learning-eval-v09、v09-closed-loop-trial | 同条件静态策略对照、未知成本覆盖、人工否决与回退 |

开发分支可在软件工厂目录执行 `pnpm run test:all`。测试文件后缀为 `.test.ts`。将全量结果与分别运行的失败用例都保留在验收记录里。新增测试包括 `native-config`、`native-adapter`、`native-engine`、`benchmark-v09` 和 `pa-contract-v011`。最后一项只校验草案，不能推断接口已经上线。

## 核对真实记录

1. 明确工厂、项目、运行目录和统计窗口，只在获准范围内读取。优先查 SDK 的需求、Session 和 Trace。分开登记外接目录、其他主机、旧归档和无法读取的范围。
2. 按工厂、项目、需求、工单、运行标识关联去重。校验版本、执行体、输入快照、验收证据与当前状态。拒绝把过期证据、合成测试、模拟提供方、运行中的旧回执和来自其他修订的结果混入真实样本。
3. 按本次要求分别核对本地验证、投递和生效。只统计真实可见费用，决策成本不等于执行总费用。旧回执缺少对照条件时保留历史事实，不构造配对。
4. 只将有证据的脱敏观察值放入[基线工具](BASELINE-v0.9.md)。真实账号、内部路径、任务内容和未脱敏日志保留在私有环境。缺少直接 Harness 对照时禁止推断 SF 带来的收益。

## 0.9.x 现阶段结论

[首轮真实 Harness 实验](HARNESS-RESULTS-20261217.md)已核实一个 Codex CLI 的本地补丁交付、SF Native 与 Managed 验收回执。三组在 12 个合成任务上各执行一轮。模拟重连、回执丢失和结构化报告不证明真实跨机恢复、生产稳定性或通用非 Git 交付能力。保留现有默认路由，暂不自动激活学习策略。
