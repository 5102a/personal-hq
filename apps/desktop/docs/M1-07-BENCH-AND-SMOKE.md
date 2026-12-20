# M1-07 启动基准与只读端到端冒烟

- 任务：`GOAL-OKR-01 / M1-07`
- 交付物：
  - `scripts/bench-startup.mjs`：已构建 release 可执行文件的冷启动基准（`desktop-bench/v1`）
  - `scripts/generate-dataset.mjs`：合成数据集生成器（`desktop-dataset/v1`）
  - `tests/smoke/desktop-smoke.mjs`：只读端到端冒烟（`desktop-smoke/v1`）
  - `tests/smoke/helpers/win_probe.py`：只读进程/窗口/PE 探针（标准库 + ctypes）
  - `tests/smoke/*.test.ts(x)`：数据集、基准、冒烟、视图渲染、探针自测与 `.mjs` 换行守卫的单元测试
- 本轮不改动 Rust 宿主与渲染层源码：就绪判定完全在进程外部只读观测，默认 release 二进制不含任何冒烟分支。
- **重要（可见窗口披露）**：当前宿主在启动时会创建可见的 `Personal HQ` 主窗口并注册托盘图标，且无隐藏启动开关（`src-tauri/**` 不在本切片可改范围）。因此基准与冒烟的**默认路径一律拒绝运行**（退出码 3，不创建任何进程、不写报告），只有显式设置 `PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW=1` 才允许启动；见第 1、5 节。

## 1. 使用方式

> **可见窗口披露（默认安全行为）**
>
> 当前桌面宿主（`apps/desktop/src-tauri/tauri.conf.json` 中 `app.windows[0].visible=true`，且 `setup` 无条件调用 `setup_tray`）每次启动都会在用户桌面弹出可见的 `Personal HQ` 主窗口并注册托盘图标，且没有隐藏启动/禁用托盘的开关。由于本切片不允许修改 `src-tauri/**`，基准与冒烟**默认拒绝运行**：
>
> - 未设置 `PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW`（或值为 `0`/`false`/`no`/`off`）时，`bench-startup.mjs`、`desktop-smoke.mjs` 与 `win_probe.py` 直接以退出码 `3` 拒绝，**不创建任何进程、不弹任何窗口、不写报告**；
> - 显式 opt-in（`PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW=1`，也接受 `true`/`yes`/`on`，大小写不敏感）后才会启动被测程序：**每个样本都会在桌面上显示一个可见的 `Personal HQ` 窗口，并新增一个托盘图标**，运行结束（探针投递 `WM_QUIT`）后消失；
> - `--require-windowless` 是严格的零可见窗口模式：额外要求每个样本可见应用窗口数为 0 且托盘图标新增数为 0（托盘检测不可用时按失败处理，fail-closed）。**在当前宿主上该模式预期失败**，它用于将来宿主支持隐藏启动后的门禁验证；
> - 运行基准/冒烟前请确认当前桌面环境允许短暂弹出窗口与托盘图标；不允许时不要设置 opt-in，默认拒绝路径是安全默认。

```bash
# 1) 先构建 release（脚本不会自行构建或安装）
pnpm --dir apps/desktop install --frozen-lockfile
pnpm --dir apps/desktop run build

# 2) 合成数据集（可选；基准会自行生成一份）
node apps/desktop/scripts/generate-dataset.mjs --out <仓库外临时目录>

# 3) 默认路径（安全）：拒绝运行，退出码 3，不弹窗
node apps/desktop/scripts/bench-startup.mjs --ref Ref-Dev --samples 30 --out <仓库外路径>/bench.json

# 4) 显式 opt-in 后才会真正启动（会弹出可见窗口 + 托盘图标）
PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW=1 node apps/desktop/scripts/bench-startup.mjs --ref Ref-Dev --samples 30 --out <仓库外路径>/bench.json

# 5) 只读端到端冒烟（同样默认拒绝，opt-in 后运行）
PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW=1 node apps/desktop/tests/smoke/desktop-smoke.mjs --out <仓库外路径>/smoke.json

# 6) 将来宿主支持隐藏启动后的严格门禁
PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW=1 node apps/desktop/scripts/bench-startup.mjs --ref Ref-Dev --samples 30 --require-windowless --out <仓库外路径>/bench.json
```

PowerShell 下对应写法：`$env:PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW = "1"; node apps/desktop/scripts/bench-startup.mjs ...`。

`package.json` 追加两个脚本：`bench:startup`（`node scripts/bench-startup.mjs`）与 `test:smoke`（`node tests/smoke/desktop-smoke.mjs`），仅改动 `scripts` 字段，锁文件不变。

退出码约定：

| 退出码 | 含义 |
|---|---|
| `0` | 成功（基准：报告已写入并通过自校验；冒烟：全部检查项通过） |
| `1` | 运行期失败（探针失败、样本不干净、报告自校验失败、冒烟检查项未通过） |
| `2` | 参数非法或缺少已构建可执行文件（打印构建提示，不构建、不安装、不写报告） |
| `3` | 拒绝运行：未显式 opt-in 可见窗口（`visible-window-opt-in-required`），不创建任何进程、不写报告 |

失败路径一律不写报告文件：报告在全部样本采集完成并通过 `validateBenchReport` 之后才以临时文件 + `rename` 原子落盘。

## 2. 合成数据集 `desktop-dataset/v1`

- 确定性：同一 `seed`（默认 `20261220`）产生逐字节相同的文件与 `manifest.json`（含每个文件的 `bytes` 与 `sha256`）。
- 默认规模：`logLines=50000`、`traceEvents=2000`、`sessions=24`、`projects=6`、`bots=8`。
- 内容：`logs/`、`traces/`、`sessions/`、`projects/`、`pipelines/`、`pa/`（brief + projects）、`bots/`，以及 `desktop-home/README.md` 与 `pa-home/README.md` 隔离目录。
- 安全约束：拒绝写入任何 git 工作树内（以祖先目录是否含 `.git` 判定），避免把生成物带进仓库；内容不含个人路径、用户名、私网地址或邮箱。
- 用途：基准与冒烟通过既有隔离环境变量 `DESKTOP_HOME` / `PA_HOME` 指向该数据集，并给每个样本分配独立的 `WEBVIEW2_USER_DATA_FOLDER`。

## 3. 就绪信号定义与局限

- 信号名：`window-created-responsive-and-renderer-ipc`
- 起点：`CreateProcess` 之前。
- 终点：同时满足
  1. 应用窗口已创建（类名 `Tauri Window` 或标题 `Personal HQ`）——**不要求可见**，可见性仅作为证据记录；
  2. 应用窗口消息循环在 `SendMessageTimeoutW(WM_NULL, SMTO_ABORTIFHUNG)` 下及时应答（只读探活，不发送任何业务消息）；
  3. 观测到宿主只读 PA 适配器派生的首个 `node.exe` 子进程，证明渲染层已挂载并完成首次宿主 IPC。
- `startupMs` 为三者同时成立的时刻；`windowReadyMs`、`rendererIpcReadyMs` 分别单独记录。
- 轮询间隔 3 ms，因此每个样本最多带一个轮询周期的量化误差。
- 关闭方式：就绪之后向主 GUI 线程投递 `WM_QUIT`，得到退出码 `0`；**就绪之前**投递会导致宿主 panic（exit 101），因此探针严格在就绪后才请求退出。
- 退出语义：`WM_QUIT` 直接结束宿主消息循环，绕过了应用正常的用户退出路径，因此 `cleanExit=true`/`exitCode=0` 只表示「探针请求退出后进程干净结束」，**不是**对正常用户关闭流程的断言。

已知局限（写入报告 `signal.limitations`）：

- 不清理 OS 文件缓存与 WebView2 组件缓存，因此这是「冷进程启动」而不是「冷开机启动」。
- 渲染层 IPC 信号依赖当前渲染层挂载行为（挂载即执行只读 PA IPC）与 PATH 中可发现 Node。
- 不度量首次有意义绘制、布局、帧节奏或 IPC 负载延迟。
- 每个样本使用全新的 WebView2 用户数据目录，包含首次 profile 初始化开销。
- 窗口可见性与托盘图标注册只作为证据记录，不参与就绪或通过判定。
- 零弹窗证据是快照式的（启动前窗口/进程基线、就绪时 ppid 链进程树快照、退出后后代等待）；在快照前已退出或被重新挂靠父进程的短命辅助进程不会被发现；托盘计数为 best-effort，找不到通知区域工具栏时报告不可用。
- opt-in 运行时每个样本都会在桌面显示可见窗口并新增托盘图标。

## 4. `desktop-bench/v1` 报告结构

| 字段 | 含义 |
|---|---|
| `schema` / `ref` / `generatedAt` | 报告版本、参考机标签（`Ref-Dev` 或 `Ref-Std`）、ISO-8601 时间 |
| `requiredSampleCount` / `sampleCount` / `meetsRequiredSampleCount` | 门槛 N=30、实际样本数、是否达标 |
| `command` | 生成该报告的命令行（相对路径，不含绝对路径） |
| `git` | `head`、`branch`、`dirty` |
| `environment` | `os`、`osVersion`、`arch`、`node`、`cpu{model,logicalCores}`、`memoryGiB` |
| `app` | `exeName`、`sizeBytes`、被测二进制 `sha256`、`pe{machine,magic,subsystem,dllCharacteristics}` |
| `signal` | 信号名、描述、起止点、`pollIntervalMs`、`limitations[]` |
| `dataset` | 数据集 `schema`、`seed`、`counts`、`manifestSha256` |
| `samples[]` | 每个样本：`startupMs`、`windowReadyMs`、`rendererIpcReadyMs`、就绪窗口标题/类名、`readyWindowVisible`、`windowResponsive`、`visibleAppWindows`、`trayIconsAdded`、`trayCheckAvailable`、`processAliveAtReady`、后代进程名、控制台窗口数、意外可见窗口数、控制台子进程数、`cleanExit`、`exitCode`、`leftoverDescendants` |
| `stats` | `count`、`minMs`、`maxMs`、`medianMs`、`p95Ms`、`meanMs`、`p95Method` |
| `zeroPopup` | PE 子系统、观测到的控制台窗口/意外可见窗口/控制台子进程/残留后代计数、干净退出样本数、后代进程名集合 |
| `userVisibleArtifacts` | `optInEnvVar`、`requireWindowless`、有可见窗口的样本数、可见应用窗口观测总数、托盘图标新增总数（不可用时为 `null`）、托盘检测可用样本数 |

统计口径：中位数为偶数样本时取中间两值均值；`p95` 为最近秩（nearest-rank）。`validateBenchReport` 用**独立的统计重算实现**（不复用 `computeStats`）对原始样本重算 `stats` 并逐字段比对，同时校验 `app.sha256`、`userVisibleArtifacts`（`requireWindowless=true` 时要求可见窗口样本数与托盘新增数均为 0），并拒绝包含个人路径、私网地址或个人邮箱的报告。

`--allow-fewer-than-30` 仅供 harness 测试使用；正式证据必须满足 N≥30。

## 5. 零弹窗、可见性证据与进程树

冒烟与基准共用的探针只做只读检查：PE 头（`machine=0x8664`、`magic=0x20B`、`subsystem=2`、`dllCharacteristics=0x8160`，可选头长度守卫 `>=72`）、窗口枚举、进程树快照、`WM_NULL` 探活、通知区域按钮计数（`Shell_TrayWnd → TrayNotifyWnd → SysPager → ToolbarWindow32` 上的 `TB_BUTTONCOUNT`，无指针消息、500 ms 超时）。不做截屏、输入注入、显示模式切换、HUD、键鼠锁定。

**默认路径（未 opt-in）**：探针在 `Popen` 之前就返回 `{"ok":false,"refused":"visible-window-opt-in-required"}`（退出码 3），不读 PE、不建基线、不创建任何进程。

**opt-in 路径**每次运行都验证（不依赖可见性）：

- 控制台窗口类（`ConsoleWindowClass`、`CASCADIA_HOSTING_WINDOW_CLASS`、`PseudoConsoleWindow`）数量为 0；
- **新出现的**意外可见顶层窗口数量为 0：启动前先记录全部可见顶层窗口句柄作为基线，就绪后只把「新增可见且类名既不是 `Tauri Window` 也不是 `Tao Thread Event Target`」的窗口判为意外；
- 控制台子进程（`conhost.exe`、`cmd.exe`、`powershell.exe`、`pwsh.exe`、`windowsterminal.exe`、`openconsole.exe`）数量为 0；
- 退出码为 0 且无残留后代进程；
- 允许的后代进程仅有 `msedgewebview2.exe` 与 `node.exe`（只读 PA 适配器）；
- 窗口可见性（`window.visible`）、窗口应答（`windowResponsive`）、可见应用窗口列表（`visibleAppWindows`）、托盘图标新增数（`tray.added`）与退出后新出现进程（`postExitNewProcesses`）**只作证据记录**，不参与通过判定；
- `--require-windowless` 时才额外要求：可见应用窗口数为 0、托盘图标新增数为 0（托盘检测不可用即失败，fail-closed）。

冒烟报告新增 `userVisibleArtifacts`（可见应用窗口数、新增可见窗口数、托盘检测是否可用、托盘图标新增数）、`windowResponsive`、`exeSha256` 与 `postExitNewProcesses`；检查项 `mainWindowVisibleAndResponsive` 已被 `appWindowCreatedAndResponsive` 取代，不再要求窗口可见。

所有 Node 子进程以 `windowsHide: true` 启动，Python 探针以 `CREATE_NO_WINDOW` 运行；不经过 PowerShell/cmd 包装。

## 6. 渲染层只读断言

冒烟额外执行两项渲染层检查（不启动 WebView 内的脚本注入）：

1. 以 ESLint API 对 `src/**/*.{ts,tsx}` 执行现有规则，要求 `errorCount=0` 且 `no-restricted-syntax` 消息数为 0（覆盖 `fetch` 标识符/计算属性、`WebSocket`、`EventSource`、`dangerouslySetInnerHTML`）。
2. 对渲染层源码做 `dangerouslySetInnerHTML` 原文扫描，要求生产源码命中数为 0。`src/test` 下的 ESLint 规则自测夹具会故意包含该字面量，因此被排除并在报告 `renderer.dangerousSetInnerHtmlScanExcluded` 中显式列出，不隐藏排除范围。

`tests/smoke/views-smoke.test.tsx` 另在 jsdom 中逐个挂载七个导航分区的只读视图，断言只调用 `IPC_COMMAND_NAMES` 内的已注册命令、渲染层不触发 `fetch`，且不可信宿主文本以纯文本渲染（不产生 `img`/`script` 节点）。

## 7. 历史实测（Ref-Dev，本机；**早于可见窗口门禁**）

> 以下 N=30 证据采集于可见窗口 opt-in 门禁与信号改名之前（当时探针要求主窗口可见，宿主也确实弹出了可见窗口与托盘图标）。门禁之后**没有重新实测**：opt-in 运行会在桌面显示可见窗口并新增托盘图标，本机不允许在无人值守时这样做。该证据仅作历史参考，不代表门禁后的默认路径行为。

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
- **门禁后的真实 exe 运行未复测**：本轮只验证默认拒绝路径（退出码 3、不创建进程）、探针 `self-test`、探针逻辑单测与注入假探针的基准/冒烟测试；opt-in 真实运行会弹出可见窗口与托盘图标，留给复核者在允许弹窗的窗口期执行。
- 托盘计数（`TB_BUTTONCOUNT`）与启动前窗口基线在真实 exe 上的行为未实测（未启动 exe）；`tray.available=false` 时托盘新增数为 `null`，`--require-windowless` 会 fail-closed。
- `windowResponsive` 在冒烟摘要中作为独立检查项，但 `WM_NULL` 探活只反映消息循环应答，不反映渲染层绘制完成。

## 9. `.mjs` 换行与 shebang 守卫（P1-1）

Windows 上系统级 `core.autocrlf=true` 会让新检出的 `.mjs` 变成 CRLF；若文件以 `#!` shebang 开头，Vite/Vitest 的模块转换会把 `#!...\r` 解析成非法 token，导致 3 个测试文件收集失败（23 个测试不执行）。修复方式：

- 删除 `scripts/bench-startup.mjs`、`scripts/generate-dataset.mjs`、`tests/smoke/desktop-smoke.mjs` 的 shebang（它们一直以 `node <file>.mjs` 调用，shebang 不必要）；
- 新增 `tests/smoke/eol-guard.test.ts`（node 环境，随 `pnpm test` 运行）：
  - 字节级断言 `scripts/**` 与 `tests/smoke/**` 下所有 `.mjs` 的前两字节不是 `#!`（CRLF+shebang 重现即失败）；
  - 断言仅 CRLF（无 shebang）的副本仍能被 `node --check` 解析；
  - 记录 Node 自身容忍 shebang+CRLF 的事实，说明守卫必须在字节级而不是依赖 Node 解析。
- 不使用 `.gitattributes`：它位于仓库根目录，超出本切片的写入边界。
@@
