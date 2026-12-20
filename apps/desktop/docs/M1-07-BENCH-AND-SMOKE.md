# M1-07 启动基准与只读端到端冒烟

- 任务：`GOAL-OKR-01 / M1-07`
- 交付物：
  - `scripts/bench-startup.mjs`：已构建 release 可执行文件的冷启动基准（`desktop-bench/v1`）
  - `scripts/generate-dataset.mjs`：合成数据集生成器（`desktop-dataset/v1`）
  - `tests/smoke/desktop-smoke.mjs`：只读端到端冒烟（`desktop-smoke/v1`）
  - `tests/smoke/helpers/win_probe.py`：只读进程/窗口/PE 探针（标准库 + ctypes）
  - `tests/smoke/*.test.ts(x)`：数据集、基准、冒烟与视图渲染的单元测试
- 本轮不改动 Rust 宿主与渲染层源码：就绪判定完全在进程外部只读观测，默认 release 二进制不含任何冒烟分支。

## 1. 使用方式

```bash
# 1) 先构建 release（脚本不会自行构建或安装）
pnpm --dir apps/desktop install --frozen-lockfile
pnpm --dir apps/desktop run build

# 2) 合成数据集（可选；基准会自行生成一份）
node apps/desktop/scripts/generate-dataset.mjs --out <仓库外临时目录>

# 3) 冷启动基准：默认 N=30，报告写入仓库外路径
node apps/desktop/scripts/bench-startup.mjs --ref Ref-Dev --samples 30 --out <仓库外路径>/bench.json

# 4) 只读端到端冒烟
node apps/desktop/tests/smoke/desktop-smoke.mjs --out <仓库外路径>/smoke.json
```

`package.json` 追加两个脚本：`bench:startup`（`node scripts/bench-startup.mjs`）与 `test:smoke`（`node tests/smoke/desktop-smoke.mjs`），仅改动 `scripts` 字段，锁文件不变。

退出码约定：

| 退出码 | 含义 |
|---|---|
| `0` | 成功（基准：报告已写入并通过自校验；冒烟：全部检查项通过） |
| `1` | 运行期失败（探针失败、样本不干净、报告自校验失败、冒烟检查项未通过） |
| `2` | 参数非法或缺少已构建可执行文件（打印构建提示，不构建、不安装、不写报告） |

失败路径一律不写报告文件：报告在全部样本采集完成并通过 `validateBenchReport` 之后才以临时文件 + `rename` 原子落盘。

## 2. 合成数据集 `desktop-dataset/v1`

- 确定性：同一 `seed`（默认 `20261220`）产生逐字节相同的文件与 `manifest.json`（含每个文件的 `bytes` 与 `sha256`）。
- 默认规模：`logLines=50000`、`traceEvents=2000`、`sessions=24`、`projects=6`、`bots=8`。
- 内容：`logs/`、`traces/`、`sessions/`、`projects/`、`pipelines/`、`pa/`（brief + projects）、`bots/`，以及 `desktop-home/README.md` 与 `pa-home/README.md` 隔离目录。
- 安全约束：拒绝写入任何 git 工作树内（以祖先目录是否含 `.git` 判定），避免把生成物带进仓库；内容不含个人路径、用户名、私网地址或邮箱。
- 用途：基准与冒烟通过既有隔离环境变量 `DESKTOP_HOME` / `PA_HOME` 指向该数据集，并给每个样本分配独立的 `WEBVIEW2_USER_DATA_FOLDER`。

## 3. 就绪信号定义与局限

- 信号名：`window-visible-responsive-and-renderer-ipc`
- 起点：`CreateProcess` 之前。
- 终点：同时满足
  1. 主窗口（类名 `Tauri Window`、标题 `Personal HQ`）可见；
  2. 主窗口消息循环在 `SendMessageTimeoutW(WM_NULL, SMTO_ABORTIFHUNG)` 下及时应答（只读探活，不发送任何业务消息）；
  3. 观测到宿主只读 PA 适配器派生的首个 `node.exe` 子进程，证明渲染层已挂载并完成首次宿主 IPC。
- `startupMs` 为三者同时成立的时刻；`windowReadyMs`、`rendererIpcReadyMs` 分别单独记录。
- 轮询间隔 3 ms，因此每个样本最多带一个轮询周期的量化误差。
- 关闭方式：就绪之后向主 GUI 线程投递 `WM_QUIT`，得到退出码 `0`；**就绪之前**投递会导致宿主 panic（exit 101），因此探针严格在就绪后才请求退出。

已知局限（写入报告 `signal.limitations`）：

- 不清理 OS 文件缓存与 WebView2 组件缓存，因此这是「冷进程启动」而不是「冷开机启动」。
- 渲染层 IPC 信号依赖当前渲染层挂载行为（挂载即执行只读 PA IPC）与 PATH 中可发现 Node。
- 不度量首次有意义绘制、布局、帧节奏或 IPC 负载延迟。
- 每个样本使用全新的 WebView2 用户数据目录，包含首次 profile 初始化开销。

## 4. `desktop-bench/v1` 报告结构

| 字段 | 含义 |
|---|---|
| `schema` / `ref` / `generatedAt` | 报告版本、参考机标签（`Ref-Dev` 或 `Ref-Std`）、ISO-8601 时间 |
| `requiredSampleCount` / `sampleCount` / `meetsRequiredSampleCount` | 门槛 N=30、实际样本数、是否达标 |
| `command` | 生成该报告的命令行（相对路径，不含绝对路径） |
| `git` | `head`、`branch`、`dirty` |
| `environment` | `os`、`osVersion`、`arch`、`node`、`cpu{model,logicalCores}`、`memoryGiB` |
| `app` | `exeName`、`sizeBytes`、`pe{machine,magic,subsystem,dllCharacteristics}` |
| `signal` | 信号名、描述、起止点、`pollIntervalMs`、`limitations[]` |
| `dataset` | 数据集 `schema`、`seed`、`counts`、`manifestSha256` |
| `samples[]` | 每个样本：`startupMs`、`windowReadyMs`、`rendererIpcReadyMs`、就绪窗口标题/类名、`processAliveAtReady`、后代进程名、控制台窗口数、意外可见窗口数、控制台子进程数、`cleanExit`、`exitCode`、`leftoverDescendants` |
| `stats` | `count`、`minMs`、`maxMs`、`medianMs`、`p95Ms`、`meanMs`、`p95Method` |
| `zeroPopup` | PE 子系统、观测到的控制台窗口/意外可见窗口/控制台子进程/残留后代计数、干净退出样本数、后代进程名集合 |

统计口径：中位数为偶数样本时取中间两值均值；`p95` 为最近秩（nearest-rank）。`validateBenchReport` 会用原始样本独立重算 `stats` 并逐字段比对，同时拒绝包含个人路径、私网地址或个人邮箱的报告。

`--allow-fewer-than-30` 仅供 harness 测试使用；正式证据必须满足 N≥30。

## 5. 零弹窗与进程树证据

冒烟与基准共用的探针只做只读检查：PE 头（`machine=0x8664`、`magic=0x20B`、`subsystem=2`、`dllCharacteristics=0x8160`）、窗口枚举、进程树快照、`WM_NULL` 探活。不做截屏、输入注入、显示模式切换、HUD、键鼠锁定。

每次运行都验证：

- 控制台窗口类（`ConsoleWindowClass`、`CASCADIA_HOSTING_WINDOW_CLASS`、`PseudoConsoleWindow`）数量为 0；
- 意外的可见顶层窗口数量为 0（`Tao Thread Event Target` 属于宿主内部窗口，列入白名单；隐藏的 IME 窗口只记录不判定）；
- 控制台子进程（`conhost.exe`、`cmd.exe`、`powershell.exe`、`pwsh.exe`、`windowsterminal.exe`、`openconsole.exe`）数量为 0；
- 退出码为 0 且无残留后代进程；
- 允许的后代进程仅有 `msedgewebview2.exe` 与 `node.exe`（只读 PA 适配器）。

所有 Node 子进程以 `windowsHide: true` 启动，Python 探针以 `CREATE_NO_WINDOW` 运行；不经过 PowerShell/cmd 包装。

## 6. 渲染层只读断言

冒烟额外执行两项渲染层检查（不启动 WebView 内的脚本注入）：

1. 以 ESLint API 对 `src/**/*.{ts,tsx}` 执行现有规则，要求 `errorCount=0` 且 `no-restricted-syntax` 消息数为 0（覆盖 `fetch` 标识符/计算属性、`WebSocket`、`EventSource`、`dangerouslySetInnerHTML`）。
2. 对渲染层源码做 `dangerouslySetInnerHTML` 原文扫描，要求生产源码命中数为 0。`src/test` 下的 ESLint 规则自测夹具会故意包含该字面量，因此被排除并在报告 `renderer.dangerousSetInnerHtmlScanExcluded` 中显式列出，不隐藏排除范围。

`tests/smoke/views-smoke.test.tsx` 另在 jsdom 中逐个挂载七个导航分区的只读视图，断言只调用 `IPC_COMMAND_NAMES` 内的已注册命令、渲染层不触发 `fetch`，且不可信宿主文本以纯文本渲染（不产生 `img`/`script` 节点）。

## 7. 本轮实测（Ref-Dev，本机）

- 标签 `Ref-Dev`，N=30，`meetsRequiredSampleCount=true`
- `medianMs=530.95`、`p95Ms=695.423`、`minMs=384.687`、`maxMs=703.58`、`meanMs=539.701`（`p95Method=nearest-rank`）
- 报告 `git` 字段：`branch=feat/desktop-m1-07-bench-smoke`、`dirty=false`；`head` 为本切片代码提交（`4e2bb6ce31`），其后仅追加文档数值回填与测试夹具卫生修正提交
- 环境：Windows 10.0.26300 x64、Node v24.19.0、13th Gen Intel(R) Core(TM) i9-13900K（32 逻辑核）、95.747 GiB 内存
- 30 个样本全部 `cleanExit=true`、`exitCode=0`、控制台窗口 0、意外可见窗口 0、控制台子进程 0、残留后代 0
- 冒烟单次运行：`ok=true`，11 项检查全部通过（PE GUI 子系统、渲染层 IPC、进程存活、窗口可见且响应、零控制台窗口、零意外窗口、零控制台子进程、干净退出、零残留后代、ESLint 干净、渲染层无受限网络/标记）
- 实测证据保存在仓库外临时目录，不随 PR 提交

`Ref-Std` 标签保留给标准参考机；本轮未在参考机上实测，`Ref-Std` 数值未知。

## 8. 未验证项

- `Ref-Std` 参考机基线未测量。
- 仓库 CI 没有 `apps/desktop` 作业，桌面端测试与基准均未在 CI 中执行；本轮门禁为本地执行。
- 未度量首次绘制/帧节奏/真实 IPC 负载延迟（见第 3 节局限）。
- 未清理 OS 文件缓存与 WebView2 组件缓存。
- 渲染层 ESLint 断言为语法级，动态计算属性名（例如运行时拼出 `fetch`）无法静态拦截；运行时边界仍由 CSP 与 Tauri Rust IPC 契约保证。
