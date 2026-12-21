# HQ OKR-01 阶段收尾执行快照（2026-12-22）

- **快照时间**：2026-12-22 04:45 CST（Asia/Shanghai）
- **范围**：Personal HQ 三维度长期 OKR（`GOAL-OKR-01`）——主线 16 条 KR / 36 项验收（`HQ-MAINLINE-20261220`），并保留原 12 条 KR 历史口径
- **基线与来源**：本文件由 HQ Bot Home 执行记录脱敏整理；已核对的 `origin/main` 为 `936c19729388abe55a0c00f01f4373d5b8a16ce3`（PR #97 合并，2026-12-21T20:23:28Z）。仓库外证据、内部会话标识、机器路径、账号与进程信息均不收录
- **阶段性质**：收尾快照，**不是达标声明**。16 条 KR 全部未达标，**不创建 `OKR-GOAL-COMPLETE.md`**；后续变化以 PR/commit 增量更新本文件
- **脱敏声明**：本文只保留仓库相对路径、公开 GitHub PR/commit/run 编号与脱敏后的证据摘要；不包含个人绝对路径、邮箱、账号、令牌、进程号或内部工具地址

---

## 1. 阶段口径与 16 条 KR 当前状态

判定口径沿用首席 2026-12-21 22:25 CST 裁决：每条 KR 须按原文“测量口径”给出可核验证据闭环（测量命令、真实退出码、原始数据/报告、独立复核回执）并逐项核验阶段目标；里程碑交付与独立复核只是必要证据的一部分。数字目标为待审批初稿，provisional 结论必须标注。**全部 16 条 KR 均未达标。**

| KR | 名称 | 唯一主责验收 | 当前状态（2026-12-22 04:45 CST） | 当前证据 / 缺口 |
| --- | --- | --- | --- | --- |
| KR1.1 | 桌面 App 成为日常主入口 | UI-01..UI-07 | 未达标；M1/M2 机制已合入 | M1（PR #41–#74）与 M2-01..M2-06（PR #77–#84）已合入；缺口：旧 Web Stage 2/3 退场未建；Windows Sandbox 干净环境验收需用户维护窗口启用并重启（pending_user）；真实可见 Tauri 窗口、键盘/双主题/安装重启验收 pending_user |
| KR1.2 | 一个个人助理，多种现有执行端 | A1/A2/A3 | 未达标；A1 机制已合入 | P1-A（PR #88，merge `31a2bc00`）交付 A1 目标/需求修订、差异/限制/决定人与方向调整预览；A2 换会话继续、A3 偏好/决定复用未验证 |
| KR1.3 | 精简 SF，固定企业必经步骤 | E1–E4、SF-01..SF-08 | 未达标；E3 本地合成为止 | P1-D（PR #89，merge `1239d073`）交付三态标签分离与本机合成 crash-recovery；真实内部平台适配器未接入（平台受限/pending）；E1/E2/E4、SF-01..08 未验证 |
| KR1.4 | 按原要求独立验收成果 | F1/F2/F3 | 未达标；工具链 + F1/F2 机制已合入 | PR #83/#86 交付验收回执校验器与盲测入口；P1-E（PR #90，merge `f07c010f`）交付 F1 交付验收页/只读代理；P1-H（PR #94，merge `65cd3047`）交付 F2 返工与版本链；真实可见窗口、外部程序打开交付物、真机、真实用户验收/审美 pending_user；F3 未验证 |
| KR1.5 | 全局目标、项目与进度 | B1/B2/B3 | 未达标；B1/B2/B3 本地合成闭环 | P1-B（PR #88）+ P2 整改交付 B1 经营首页与 B2 目标树/待归属/去重/跨项目隔离；P1-F（PR #91，merge `7069aac3`）交付 B3 按结果看进度四阶段/缺证/复验失败重开；真实来源 locator 深链、真实数据、可见 UI pending_user |
| KR1.6 | 改变优先级后能核实执行 | C1/C2/C3 | 未达标；C1/C2 本地合成闭环 | P1-A/P1-C（PR #88 + P2 整改）交付 C1 方向调整预览与 C2 三态核实（确认≠开工、原单前后对照、缺写接口待同步）；真实外部写接口未接入（pending/平台受限）；C3 控制在制工作与等待条件未开始 |
| KR1.7 | 必要例外才交给本人 | D1/D2/D3 | 未达标；D1/D2/D3 机制已合入 | P1-G（PR #93，merge `e33d83a4`）交付 D1 决策收件箱/常规分流/fail-closed 与 D2 可追溯可撤回决定；D3（PR #97，merge `936c1972`，实现 `1f1ff208`）交付按变化汇报 append-only 记录、纯派生、去重/链校验、fail-closed 外发阻断、只读 `changeBriefing` op/CLI、Rust IPC 严格重算与脱敏、Desktop 只读视图；首轮复核 FAIL 后整改，增量独立只读复核 PASS_WITH_NOTES（P0=0/P1=0/P2=2 非阻断，详见 §5）；真实平台/可见窗口/真实外发通道/人工验收 pending_user |
| KR1.8 | SDK、CLI 和 App 共用业务能力 | PORT-01/PORT-02 | 未达标；新增 P0 契约已完成、P1 跨端未建设 | 只读入口契约核实与基线对齐/新快照登记已完成；SDK/CLI/App 共用业务能力（换执行端、多入口一致）未建设 |
| KR2.1 | 冷启动与热激活 | UI-01/UI-02 | 未达标（provisional，Ref-Dev） | 冷启动基准脚本已合入，但 N=30 证据早于可见窗口门禁且门禁后未重测；热激活 N≥100 未建设；Ref-Std 未建 |
| KR2.2 | 大列表与增量响应 | B1/B2/C1/UI-03/UI-07 | 未达标（provisional，Ref-Dev） | `bench:render` 6 场景实测存在 P95 违例 4 条；Ref-Std 未建 |
| KR2.3 | 常驻资源与长时稳定 | UI-01/UI-06/E3 | 未达标（provisional/unknown） | `bench:soak` 仅有 sampler self-check；真实 App 30m/8h/72h 资源曲线 unknown |
| KR2.4 | 既有网关和执行端稳定性 | C2/E3/PORT-01 | 未达标（provisional，Ref-Dev） | 网关基准已合入（PR #75）；`stream_gap_overflow_signal` 违例另立切片；Ref-Std 未建 |
| KR3.1 | 端到端交付及证据 | E2/F1/F2/SF-08 | 部分达成 | PR #85（SF `harness:e2e` + `verify_e2e_receipts.py`，切片 A）已合入；PA 侧切片 B 与真实端到端未做 |
| KR3.2 | 换手、重启和恢复 | A2/E3/SF-06/PORT-01 | 未达标；soak r4 运行中（未满 72h） | 锁修复（PR #87）与传输层修复（PR #92）已合入；r1/r2/r3 冻结保留；r4 于 2026-12-21 15:20:44 CST 启动，预计 2026-12-24 15:20:44 CST 完成（详见 §6）；`test:recovery-contract` 未建 |
| KR3.3 | 持续集成与本地反馈 | E2/E4/SF-07 | 部分达成 | PR #76 `ci_metrics.py` 已合入；CI 登记、快/慢套件分层与 ≥20 次样本统计未完成 |
| KR3.4 | 配置、授权和回退保护 | D2/SF-05/PORT-02 | 部分达成 | PR #82 配置漂移 `--base/--head` 门禁已合入；`test:security-gates`、`test:contract-compat`、网关路由/模型映射契约与桌面退场门禁未建设 |

### 1.1 36 项验收唯一主责映射与当前状态

口径：每项验收只有 1 个产品主责 KR；O2/O3 只引用相同场景做技术与工程复验，不重复计算。合计 **12 项机制闭环、24 项未验证/pending_user**（无整改在制项）。

| 编号 | 名称 | 主责 KR | 当前状态 / 下一步 |
| --- | --- | --- | --- |
| A1 | 自然语言交代目标 | KR1.2 | 机制闭环（P1-A，PR #88 + P2 整改：目标/需求修订、差异/限制/决定人、方向调整预览；本地合成测试 + 异模型复核 Pass）；真实自然语言入口与可见 UI pending_user |
| A2 | 换会话继续工作 | KR1.2 | 未验证 |
| A3 | 复用个人偏好和既有决定 | KR1.2 | 未验证 |
| B1 | 经营首页 | KR1.5 | 机制闭环（P1-B，PR #88 + P2 整改：五答/来源/失联时间/重点交付/缺失 fail-closed/只读/DOM 测试 + 异模型复核 Pass）；真实来源 locator 深链与可见 UI pending_user |
| B2 | 项目与 OKR | KR1.5 | 机制闭环（P1-B，PR #88 + P2 整改：目标→项目→KR→验收→任务→产物树、待归属、稳定身份去重、跨项目同标题不合并）；真实数据端到端 pending_user |
| B3 | 按结果看进度 | KR1.5 | 机制闭环（P1-F，PR #91，merge `7069aac3`：四阶段、分子/分母/缺证/失效/未测、reopened 与历史；矛盾 payload fail-closed；两轮异模型复核 Pass）；真实数据/可见 UI pending_user |
| C1 | 调整方向与预览影响 | KR1.6 | 机制闭环（P1-A，PR #88 + P2 整改：方向调整预览/继续暂缓保留原单/恢复条件/确认/决定人）；可见 UI 走查 pending_user |
| C2 | 让决定在执行端生效 | KR1.6 | 机制闭环（P1-C，PR #88 + P2 整改：三态分别核实、确认≠开工、原单前后对照、缺写接口待同步）；真实外部写接口未接入 pending；可见 UI 走查 pending_user |
| C3 | 控制在制工作与等待条件 | KR1.6 | 未验证 |
| D1 | 集中处理需要本人判断的事 | KR1.7 | 机制闭环（P1-G，PR #93，merge `e33d83a4`：统一决策收件箱、常规分流、异常/重复/孤儿/跨项目阻断、缺失失联 fail-closed；三端一致与矛盾 payload 拒绝；异模型复核 Pass）；真实平台/真实数据/可见 UI pending_user |
| D2 | 决定可追溯、可撤回 | KR1.7 | 机制闭环（P1-G，PR #93：来源/对象/用途/范围/环境/权限/风险/有效期/一次性、命中对照、撤回过期不沿用、审批≠验收；异模型复核 Pass）；P2-1 `scopeProjectId` 运行态未暴露已文档化非阻断 |
| D3 | 按变化汇报 | KR1.7 | 机制闭环（PR #97，merge `936c1972`，实现 `1f1ff208`：append-only 简报记录、纯派生、去重/链校验、fail-closed 外发阻断、只读 `changeBriefing` op/CLI、Rust IPC 严格重算与脱敏、Desktop 只读视图；首轮 FAIL（P0=0/P1=1/P2=5）→ 单提交整改 → 增量独立只读复核 PASS_WITH_NOTES（P0=0/P1=0/P2=2 非阻断）；门禁 PA 170、Desktop 469 pass/2 skipped、Rust 341 passed/1 ignored、41/41 仓库外探针）；真实可见 Tauri 窗口、真实外发通道/平台、真机与人工验收 pending_user（详见 §5） |
| E1 | 接入已有项目 | KR1.3 | 未验证 |
| E2 | 从需求走到可验收产物 | KR1.3 | 未验证 |
| E3 | 中断恢复与原单对账 | KR1.3 | 本地合成闭环（P1-D，PR #89，merge `1239d073`：`cancel_requested`/`cancelled`/`failed` 中文标签分离、冻结验收适配重封、本地内存适配器 + 真实 SIGKILL 子进程重启、合成 loopback 演练；异模型复核 Pass）；真实内部平台接入/真实可见 Tauri pending（平台受限） |
| E4 | 把流程复用到其他项目 | KR1.3 | 未验证 |
| F1 | 看实际交付成果 | KR1.4 | 机制闭环（P1-E，PR #90，merge `f07c010f`：交付验收页/只读代理、固定只读根可达性 fail-closed、synthetic 永不可 openable、evidence 交叉不变量、逐条判定/缺项退回/截图与真机区分/技术结论与审美分离；首轮 FAIL 后整改并通过增量复核）；真实可见窗口/外部程序打开/真机/人工验收 pending_user |
| F2 | 在原目标下返工 | KR1.4 | 机制闭环（P1-H，PR #94，merge `65cd3047`，实现 `246ad64`：失败样本、原标准不可改写、版本链、同反例 + 相关回归、未达标继续退回、复发重开跟踪；独立复核 PASS，P0=0/P1=0/P2=1 非阻断）；真实可见窗口/外部程序/真机/人工验收/真实平台 pending_user |
| F3 | 看投入有没有换来结果 | KR1.4 | 未验证 |
| SF-01 | 轻量默认路径 | KR1.3 | 未验证 |
| SF-02 | 提取并冻结关键步骤 | KR1.3 | 未验证 |
| SF-03 | 复用公司内部平台 | KR1.3 | 未验证；受信连接器/只读降级样例未建 |
| SF-04 | 关键位置提供确定指引 | KR1.3 | 未验证 |
| SF-05 | 审批与实际生效 | KR1.3 | 未验证 |
| SF-06 | 内部平台故障与恢复 | KR1.3 | 未验证 |
| SF-07 | 版本和回退 | KR1.3 | 未验证 |
| SF-08 | 证明标准化值得保留 | KR1.3 | 未验证 |
| UI-01 | 独立桌面入口 | KR1.1 | 未验证；待安装/重启/工作区恢复复验 |
| UI-02 | 目标优先的首页 | KR1.1 | 未验证；待真实数据样例复验 |
| UI-03 | 项目导航与检索 | KR1.1 | 未验证 |
| UI-04 | 对话变成可核对的决定 | KR1.1 | 未验证 |
| UI-05 | 审批与验收分离 | KR1.1 | 未验证 |
| UI-06 | 异常和离线状态 | KR1.1 | 未验证 |
| UI-07 | 可读性和键盘操作 | KR1.1 | 未验证；真实可见窗口/双主题/缩放/键盘 pending_user |
| PORT-01 | 替换执行端 | KR1.8 | 未验证 |
| PORT-02 | 多入口一致 | KR1.8 | 未验证 |

O2/O3 复验引用（不重复计算验收）：KR2.1←UI-01/UI-02；KR2.2←B1/B2/C1/UI-03/UI-07；KR2.3←UI-01/UI-06/E3；KR2.4←C2/E3/PORT-01；KR3.1←E2/F1/F2/SF-08；KR3.2←A2/E3/SF-06/PORT-01；KR3.3←E2/E4/SF-07；KR3.4←D2/SF-05/PORT-02。

---

## 2. 已合入 main 的 HQ 主线切片汇总

以下 PR、merge commit 与 main push CI run 均已核对到 `origin/main` 历史或保留源记录；除特别注明外，独立复核均为异模型只读复核。

| 切片 / 主题 | 交付与关键验收证据摘要 | PR | merge commit | main CI run / 结论 |
| --- | --- | --- | --- | --- |
| M1 桌面基础（M1-01..M1-08） | 单窗口壳、只读首页、连接自检、PA/AD/SF/DB 状态、8 只读视图 + VirtualList、启动基准与只读冒烟脚本、Desktop CI 接入、M1-08 P1 脱敏整改；独立复核 Pass（部分经首轮 Fail→整改→增量 Pass） | #41–#74（含 #48/#50/#53/#64/#67/#68/#69/#70/#71/#72/#73/#74） | `d823835f`、`843e075c`、`e8025c9b`、`041f94cb`、`b8e93792`、`a4d17f8a`、`34f9d4d5`、`90034853`、`e5bfeba6`、`0b1314ed`、`feb83609`、`80754570`（早期合并另见 git 历史） | 对应 main push runs `50529290909`、`50532873413`、`50542595146`、`50550999612`、`50552995297`、`50557071125`、`50558470850`、`50560152849`、`50562107141`、`50570757002`、`50569347189`、`50577080547` 均 success |
| M2-06 NSIS unsigned-dev 安装包 + Sandbox 验收脚本 | Windows NSIS x64 unsigned-dev bundle、验收脚本、旧 Web Stage 1 对照表；独立复核首轮 Conditional Pass 后整改通过 | #77 | `805a4625` | `50589366491` success |
| M2-05 基准套件（`bench:render` / `bench:soak`） | 冻结数据集 6 场景渲染基准与 soak sampler self-check；独立复核 Pass | #78 | `18d6d172` | `50596292291` success |
| M2-01 桌面端会话受控写操作 | 受控写操作与窗口守卫；独立复核 Pass | #79 | `afab661a` | `50609504578` success |
| M2-02 流水线摘要 + Trace 回放 | checkpoints 与 Trace 回放只读视图；独立复核 Pass | #80 | `474794b2` | `50615069106` success |
| M2-03 Bot 配置预览 | 角色编译与字段级 Diff 预览（只读）；首轮 Fail → 整改 → 增量复核 Pass | #81 | `9e1bc8b2` | `50627902402` success |
| M2-04 PA sync 对账 + 通知抽屉 | PA sync 对账与通知抽屉；独立复核 Conditional Pass（P0=0/P1=0/P2=4 非阻断） | #84 | `6645b408` | `50635024577` success |
| O2 KR2.4 网关基准（Ref-Dev） | 网关/模型转发基准与硬指标；独立复核 Pass | #75 | `1164e187` | `50584817783` success |
| O3 KR3.3 CI 指标 | `scripts/ci_metrics.py` + 36 单测；独立复核 Conditional Pass（P0=0/P1=0/P2=7） | #76 | `fed37322` | `50582563133` success |
| O3 KR3.4 配置漂移门禁 | `--base/--head` 对比模式 + 别名脚本 + 8 新测；独立复核 Pass | #82 | `765afdd5` | 合并前 CI 10/10；该 merge 的 main push run `50625960482` 为 failure（历史记录，后续 main CI 全绿） |
| KR1.4 验收回执校验器与盲测入口 | `verify_acceptance_receipt.py` + SF `acceptance:blind` + 15 场景冻结 manifest；独立复核 Pass | #83 | `14cfcb45` | `50626626829` success |
| KR1.4 `acceptance:product` 运行器 | Desktop 验收运行器 + 冻结 manifest + 12 检查文件 + 11 测试；独立复核 Pass | #86 | `30473fa3` | `50643212649` success |
| KR3.1 切片 A：E2E 回执校验器 + SF `harness:e2e` | 冻结 manifest、畸形类型 fail-closed、rollback 纵深防御；首轮 Conditional Pass（2 P1）→ 整改 → 增量复核 Pass | #85 | `ca5588bd` | `50649351410` success |
| KR3.2 soak 锁修复 | 同进程 `daemon.lock` 争用与 release 静默吞错修复 + 回归测试；独立复核 Pass | #87 | `2c408ba2` | `50681476194` success |
| P1-A（A1）+ P1-B（B1/B2）+ P1-C（C2）链 | 目标/需求修订与方向调整预览、经营首页与目标树、三态核实（确认≠开工/原单前后对照/缺写接口待同步）；经 11 项 P2 有界整改后两轮异模型复核 Pass | #88 | `31a2bc00` | `50702082441` success（10/10） |
| P1-D（E3） | `cancel_requested`/`cancelled`/`failed` 中文标签分离 + 冻结验收重封 + 本地合成 crash-recovery（真实 SIGKILL 子进程）；首轮复核 Pass（P2=2）→ 整改 → 增量复核 Pass（P0/P1/P2=0） | #89 | `1239d073` | `50709548311` success（10/10） |
| P1-E（F1） | 交付验收页/只读代理、固定只读根可达性 fail-closed、synthetic 永不可 openable、evidence 交叉不变量、逐条判定/缺项退回/截图与真机区分；首轮 FAIL（P1 可达性）→ 整改 → 增量复核 Pass（P0/P1/P2=0） | #90 | `f07c010f` | `50720493861` success（10/10） |
| P1-F（B3） | 按结果看进度四阶段/分子分母缺证/reopened；首轮 FAIL（P1 矛盾 payload）→ 整改 squash 为 `2fb9e05` → 增量复核 Pass（P0/P1/P2=0） | #91 | `7069aac3` | `50733820802` success（10/10） |
| KR3.2 soak 传输层修复 | 保留 PA 传输 cause、读重试有界、自动选口跳过 WHATWG fetch 禁用端口；首轮 FAIL（P1 禁用端口）→ 整改 `fd3eec57` → 增量复核 Pass（阻断项 0；独立 30 次 smoke 全通过） | #92 | `5560fe0b` | `50744308986` success（10/10） |
| P1-G（D1/D2） | 统一决策收件箱、常规分流、异常/重复/孤儿/跨项目阻断、来源/范围/有效期/一次性/命中/撤回/审批≠验收；首轮 FAIL（P1 报告计数等）→ 整改 `686bbb1` → 增量复核 Pass | #93 | `e33d83a4` | `50760986836` success（10/10） |
| P1-H（F2） | 返工退回/新版本/复跑同反例 + 相关回归/复发重开/原标准不可改写与版本链；独立复核 PASS（P0=0/P1=0/P2=1 非阻断；独立门禁 PA 160、Desktop 460 pass + 2 skipped、Rust 340 passed + 1 ignored、44/44 红→绿探针） | #94 | `65cd3047` | `50773179561` success（10/10） |
| P1-I（D3） | 按变化汇报：append-only 简报记录、纯派生/去重/链校验、fail-closed 外发阻断、只读 `changeBriefing` op/CLI、Rust IPC 严格重算与脱敏、Desktop 只读视图；首轮 FAIL（P0=0/P1=1/P2=5）→ 整改单提交 `1f1ff208`（27 文件 +8497/-9）→ 增量独立只读复核 PASS_WITH_NOTES（P0=0/P1=0/P2=2 非阻断；独立门禁 PA 170、Desktop 469 pass + 2 skipped、Rust 341 passed + 1 ignored、check_pr、OSS hygiene 651 files/0 findings、41/41 仓库外探针；运行时 neon 有效，回落窗口实质命令 0） | #97 | `936c1972` | `50890968637` attempt 2 success（10/10；attempt 1 因既有 flaky `apps/desktop/src/test/m2-06-packaging-contract.test.ts` P2-5 & P2-6 5000ms 超时单点失败，其余 468 passed/2 skipped，与 D3 无关；`gh run rerun --failed` 一次后 attempt 2 全绿） |

---

## 3. pending_user / 未验证项（不得视为已达标）

- **真实可见 Tauri 窗口与桌面捕获/输入**：GUI 视觉、布局、双主题、键盘操作、真实系统通知、真实桌面捕获均未验收（现有证据以 DOM/组件测试、静态校验与 Web 构建为主）。
- **外部程序实际打开交付物**：F1 仅验证固定只读根内可达性与只读代理 fail-closed，未在真实桌面调用外部程序打开成果。
- **真实设备/真机**：未进行真机与运营环境验收。
- **真实平台写入/内部平台适配器/外发通道**：E3 仅本地合成/内存/loopback 适配器与真实 SIGKILL crash-recovery；D3 无真实外发通道（`sent` 恒为 false）；真实公司内部平台读写接口、受信连接器与真实外发通道未接入，按授权边界不得伪造或借用权限。
- **真实用户验收/审美**：技术结论与审美分离已建模，但真实用户逐条判定、缺项退回与审美判断 pending_user。
- **运行时模型 provider 侧自证**：configured/runtime 记录可在部分复核中核对，但 provider/网关侧独立证明缺失，保留 `unknown`。
- **Windows Sandbox 干净环境验收**：M2-06 安装/卸载/静默启停仅在脚本与判定口径层交付；M2-06 干净环境验收需用户在 72h soak 完成后的维护窗口启用 Windows Sandbox 并重启，pending_user。
- **真实 72h soak 未满**：r4 运行中，未满 72h 不宣称达标（见 §6）。
- **真实自然语言入口**：A1 机制闭环基于本地合成与只读派生，真实自然语言入口与可见 UI pending_user。
- **其他未验证验收**：A2/A3、C3、E1/E2/E4、F3、SF-01..SF-08、UI-01..UI-07、PORT-01/PORT-02（见 §1.1）；KR2.1 门禁后冷启动重测与热激活、KR2.2 P95 违例收敛、KR2.3 真实 App 30m/8h/72h 资源曲线、KR2.4 `stream_gap` 切片、KR3.1 PA 侧切片 B、KR3.2 `test:recovery-contract`、KR3.3 CI 登记/快慢分层/≥20 次统计、KR3.4 security-gates/contract-compat/网关契约/桌面退场门禁均未完成。

---

## 4. P2 / 残余风险清单（各切片已文档化项）

以下均为非阻断 P2/残余观察，不改变各切片已通过独立复核与已合入 main 的事实；未验证项仍以 §3 为准。

- **P1-A（A1/C1）**：备注级 P2——极长 `goalId` 时幂等键可能触及 PA 128 字符上限（概率极低、不阻断）。
- **P1-B（B1/B2）**：重点交付标题未在首页展示；来源点入仅快照元数据、无真实 locator；双向登记同一关联被判为重复引用；Rust 校验器未钉死 `strategy`/例外 `kind` 字面量；`unassignedTask` 拒绝显式 `goalId: null`。
- **P1-C（C2）**：原单更新未绑定 `baseRevision→resultRevision`；Rust 未校验 before/after 差异及 item 关联；新错误码 `unknown_adjustment`/`goal_mismatch` 未登记 CLI known/Rust 白名单；PA `checkedAt` 对日历非法时间沿袭 `Date.parse` 归一化；报告变异数与实现方行号/lint 1 warning 披露不完整（P2 整改轮已逐项处置或收窄口径）。
- **P1-D（E3）**：整改后 P0/P1/P2=0；记录 2 项既有非切片问题（Desktop eol-guard 在负载下超时 flake；既有 O2 冻结验收 `write-ops-failclosed` holdout 漂移）。
- **P1-E（F1）**：整改后 P0/P1/P2=0；2 条非阻塞观察：`realpath→open` TOCTOU 未在文档单列；TS 缺 `passed` 且 `openable: false` 的独立伪造用例。
- **P1-F（B3）**：首轮 P1-1/P2-1..3 整改后增量复核 P0/P1/P2=0。
- **P1-G（D1/D2）**：P2-1 `scopeProjectId` 跨项目隔离只在 PA 纯函数可触发；CLI 不接收 scope 参数，Rust/Desktop 运行态始终传 `null`，页面无法触发 `cross_project_record`（`project_mismatch` 仍会阻断）；已文档化为非阻断后续项。
- **P1-H（F2）**：P2=1——实现报告 §2 仅列部分 Rust 测试计数，未列全量合计（复核实测 340 passed / 0 failed / 1 ignored）；数据无矛盾，属报告摘要不完整。
- **D3**：增量独立只读复核 P2=2（非阻断）：(1) P2-1a PA 记录哈希未覆盖 `synthetic` 标记，派生层翻转该标记不会 fail-closed；阻断视图 `origin` 无法按空 records 重算（保留阻断前计数）。(2) P2-3a Rust/TS 对 `decisionSource=user_explicit` 且 `matchOutcome=unknown/not_approved` 时未校验 `decisionStatus`，revoked/expired/consumed 与 awaiting_separate_authorization 矛盾组合可通过二级校验。详见 §5。
- **KR3.2 soak 传输层修复**：P2-1 超时链残余经复核接受为残余（非阻断）；自动选口跳过 WHATWG 82 项 fetch 禁用端口，显式 port 语义不变。
- **历史 M1/M2 切片**：M1-00b 安全复核残余 P2（socket 清理/测试覆盖等）、M1-02 R4 4 项非阻断 P2、M1-08 整改后残留 P2（导航白名单 scheme/端口、`detected_node` 脱敏覆盖、ESLint 动态成员名、key fail-closed 可用性风险等）均保留记录，不阻断后续阶段。

---

## 5. D3（按变化汇报，KR1.7）已合入状态（2026-12-22 04:45 CST）

- **对象与提交**：分支 `5102a/hq-p1-i-d3`，基线 `65cd3047`，整改提交 `1f1ff2082835424f194ad0a8e07fc649390c7ae7`（27 文件，+8497/-9，仅 `apps/personal-agent/**` 与 `apps/desktop/**`）；PR #97，merge commit `936c19729388abe55a0c00f01f4373d5b8a16ce3`（2026-12-21T20:23:28Z），状态 **已合入 main**。
- **复核轨迹**：
  - 初轮独立只读复核 **FAIL（P0=0、P1=1、P2=5）**：唯一 P1 为 Rust/TS 二次校验接受伪造 `authorized_not_sent`（无真实发送路径，`sent` 仍为 false）；P2 为 `origin` 篡改、`scopeProjectId` 跨端一致性、`rejection` 映射、已解除阻塞仍保留 `durationMs`、`requestId`/`acceptanceState` 跨端不一致。
  - 整改为单提交 `1f1ff208` 后，增量独立只读复核 **PASS_WITH_NOTES（P0=0、P1=0、P2=2）**：P1-1 与 P2-2/P2-4/P2-5 闭环，P2-1/P2-3 主路径闭环并留有 2 项非阻断残余。
  - **复核有效性**：独立复核全部实质验证在 neon 运行时完成，回落窗口内实质命令数为 0，已按 2026-12-21 22:25 CST 修订判据裁定有效并完整披露。
- **独立复跑门禁**：PA 170 pass；Desktop 469 pass / 2 skipped；Rust 341 passed / 1 ignored；`check_pr.py` 通过；OSS hygiene 651 files / 0 findings；仓库外红→绿探针 41/41。
- **合并与 CI**：PR #97 在 10/10 required checks 全绿后普通 merge；main push CI run `50890968637` attempt 1 因既有 flaky 用例 `apps/desktop/src/test/m2-06-packaging-contract.test.ts` P2-5 & P2-6 5000ms 超时单点失败（其余 468 passed/2 skipped，与 D3 无关），`gh run rerun --failed` 一次后 attempt 2 completed/conclusion=success（10/10 jobs，含 Desktop (Windows) 与 CI Complete，2026-12-21T20:35:34Z）。
- **残余 P2（非阻断，如实保留）**：
  - **P2-1a**：PA 记录哈希未覆盖 `synthetic` 标记，派生层翻转该标记不会 fail-closed；阻断视图 `origin` 无法按空 records 重算（文档已披露保留阻断前计数）。仅影响来源元数据标签/审计，不影响来源内容哈希、条目回溯或外发授权。
  - **P2-3a**：Rust/TS 对 `decisionSource=user_explicit` 且 `matchOutcome=unknown/not_approved` 时未校验 `decisionStatus`，`revoked`/`expired`/`consumed` 与 `awaiting_separate_authorization` 矛盾组合可通过二级校验；PA 自身映射正确；不显示“已授权/已发送”，不触发真实外发。
- **未验证 / pending_user（不变）**：真实可见 Tauri 窗口、真实外发通道/平台、真机与人工验收、运行时模型 provider 侧自证 `unknown`。

---

## 6. KR3.2 soak r4 状态

- **启动**：2026-12-21 15:20:44 CST，仓库外独立输出目录 `pa-soak-72h-20261221-r4`，以作业外单实例、无可见窗口方式运行；复用与已合入 main `5560fe0b` 一致的已复核 `dist`（0 次构建）。
- **当前状态**：运行中，**未满 72h，不宣称达标**。
- **预计完成**：2026-12-24 15:20:44 CST 自然完成；2026-12-24 15:35 CST 一次性复核自动化保持启用，届时只读核对 `status.json`、`summary`、`rounds` 总数、最大间隔、单实例与违规项，未完成则如实记录。
- **历史轮次**：r1/r2/r3 输出与证据冻结保留、未改动；r3 曾因 `PA connection interrupted` 失败并触发锁修复/传输层修复与独立复核；r4 是新目录从零重启，不拼接旧记录。

---

## 7. 无遗留清点（截至 2026-12-22 04:45 CST）

- **main 与 worktree**：`origin/main` = `936c19729388abe55a0c00f01f4373d5b8a16ce3`（PR #97 merge）；已核对本地与远端引用。当前无 HQ 在制重型 worker（D3 已合入收口；KR3.2 r4 soak 为独立后台任务，运行中未满 72h）。
- **未合入 main 的本地分支（12 条）**：

| 分支 | 未合入原因 / 处置 |
| --- | --- |
| `5102a/goal-okr-m0-arch-rereview` | M0-01 架构复核 R2.1 报告快照（仅 review 文档，未合入；保留现场） |
| `5102a/goal-okr-m0-arch-review` | M0-01 独立复核报告快照（仅 review 文档，未合入） |
| `5102a/goal-okr-m0-desktop-arch` | M0 架构方案文档分支（未合入 main；仅文档快照） |
| `5102a/goal-okr-m0-o3-baseline` | O3 工程基线报告快照（未合入） |
| `5102a/hq-m1-01-review` | 旧 M1-01 复核报告快照（未合入） |
| `5102a/hq-p1-f-b3-review` | B3 复核快照（头 `94f6d0e`，已被 PR #91 实现提交 `2fb9e05` 与 merge `7069aac3` 取代） |
| `5102a/hq-win-ci-fix-review-4e4721e` | Windows CI 复核报告快照（未合入） |
| `archive/private-main` | 历史私有 main 归档分支（明确归档保留，不合入） |
| `docs/review-m1-00b` | M1-00b R2 安全复核记录（仅 review 文档快照） |
| `factory/example-greet-20261213143345-9b08e6` | 工厂示例 WIP 分支（非主线，未复核） |
| `factory/example-greet-20261213144147-f6c616` | 工厂示例 WIP 分支（非主线，未复核） |
| `feat/runtime-trace-replay` | 运行 trace 回放 WIP（未完成复核/未提 PR，不属本阶段主线） |

- **未复核或未通过改动未混入 main**：上述本地分支均未合入；D3 已通过增量独立只读复核（P2=2 非阻断）并随 PR #97 合入 main，原 FAIL 实现提交 `eab7ebe` 未单独进入 main。`origin` 上另有 9 个 Dependabot 依赖升级 Open PR 与若干历史 `feat/*` 远端分支，非本阶段主线交付，未纳入本次 12 条本地分支清点。
- **旧 review/审计 worktree**：仅存在未跟踪的复核报告笔记（主要为 `docs/reviews/*.md`，另有少量根目录审计报告），均未提交、未合入、**不删除，保留现场**。其余已登记主线 worktree 工作树干净（D3 已合入收口，临时复核分支与探针改动未污染仓库）。
- **本阶段收尾文档**：本次仅更新本快照文档，不改代码、不写评测、不创建 `OKR-GOAL-COMPLETE.md`。

---

## 8. 如何更新与验证

- 本文件是 **2026-12-22 04:45 CST 阶段收尾快照**（PR #97 后更新）；后续进展以 PR/commit 增量更新本文件或新增同目录快照，不覆盖历史结论。
- **下一步（暂停待命）**：D3 收口后阶段进入暂停待命，不新开主线切片、不创建 `OKR-GOAL-COMPLETE.md`、不代签 pending_user；待 KR3.2 r4 soak 自然完成（预计 2026-12-24 15:20:44 CST，未满 72h 不宣称达标）后由一次性复核自动化只读核对，并在用户维护窗口处理 Windows Sandbox 干净环境验收等 pending_user 项。
- 更新前先核对：`origin/main` 最新提交、相关 PR 的 required checks 与 main push CI 结论、独立复核报告是否 Pass 且 P0/P1 已闭环；任何未复核或未通过的改动不得写入“已合入/已验收”。
- 提交前在仓库根目录运行：
  ```bash
  python -I -B scripts/check_pr.py
  python -I -B .agents/skills/oss-hygiene-check/scripts/check_oss_hygiene.py . --require-root-governance
  git diff --check
  ```
- 任何新增证据摘要须先脱敏：不得包含个人绝对路径、邮箱、账号、令牌、进程号或内部地址。
