# M2-06 NSIS `unsigned-dev` 安装包、产物扫描与干净环境验收口径

- 任务：`GOAL-OKR-01 / M2-06`
- 分支：`feat/m2-06-nsis-installer`（起点 `origin/main` = `807545706e43e3893d8c153aa61922e275d3ec5d`；推送前已合并最新 `origin/main` = `1164e187b951e85fd0bf0deb076cfae5deadabef`，无冲突且保留双方改动）
- 范围：`apps/desktop/**`（`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`（未改）、`scripts/package-*.mjs`、`scripts/package-win-sandbox.ps1`、`docs/M2-06-*`、`package.json` 新增一行脚本、`.gitignore` 新增忽略目录）。**未改动 `apps/software-factory/**`、`.github/**`、治理脚本及 `scripts/bench-*.mjs`。**

## 1. 交付物

| 文件 | 作用 |
|---|---|
| `src-tauri/tauri.conf.json` | 启用**仅 Windows NSIS x64** bundle：`active=true`、`targets=["nsis"]`、`windows.nsis.installMode="currentUser"`、`createUpdaterArtifacts=false`、**无任何签名配置**（保持 `unsigned-dev`） |
| `scripts/package-win.mjs` | `pnpm --dir apps/desktop run bundle:win` 入口：构建 → 定位安装包 → SHA256 清单 + `bundle-manifest.json` → 产物扫描（fail-closed） |
| `scripts/package-win-acceptance.mjs` | 隔离环境无人值守验收脚本（安装 / 宿主进程冒烟 / 可选守护进程静默启停 / 卸载 / 残留清点 → 机器可读 JSON） |
| `scripts/package-win-sandbox.ps1` | 供 Windows Sandbox 内直接运行的原生 PowerShell 5.1 无人值守脚本（不依赖 Node/Python），无 Sandbox 时 fail-closed 退出码 3 |
| `docs/M2-06-OLD-WEB-STAGE1.md` | 旧 Web Stage 1 就绪对照表与 Stage 2/3 触发条件 |
| `package.json` | 仅新增 `"bundle:win": "node scripts/package-win.mjs"` |
| `.gitignore` | 新增 `dist-bundle/`（安装包与清单一律**不提交**入仓库） |

## 2. 打包命令与产物

```powershell
pnpm --dir apps/desktop install --frozen-lockfile
pnpm --dir apps/desktop run bundle:win          # = node scripts/package-win.mjs
node apps/desktop/scripts/package-win.mjs --skip-build   # 只重跑清单与扫描
node apps/desktop/scripts/package-win.mjs --verify-manifest apps/desktop/dist-bundle  # 独立核验清单与安装包 SHA256
```

- 安装包（本次实测）：`apps/desktop/src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/Personal HQ_0.1.0_x64-setup.exe`
  - 大小：`3,471,874` bytes
  - SHA256：`0be3fa5b6def4f7d85ef594a96a0f9b5b41bdc4ee6030e3109095fc3a669dacb`
- 清单（被 `.gitignore` 忽略，**不入库**）：
  - `apps/desktop/dist-bundle/SHA256SUMS.txt`
  - `apps/desktop/dist-bundle/bundle-manifest.json`
  - `apps/desktop/dist-bundle/tauri-build.log`
- 仓库卫生核对：`git ls-files` 无 `.exe` / `.dll` / `.msi` / `.nsi` / `.map` / `dist-bundle/` / `target/` 条目；`apps/desktop/dist-bundle/` 与 `apps/desktop/src-tauri/target/` 均被 `.gitignore` 忽略。
- 工具链来源（公开渠道，无全局安装、无私有源）：
  - Tauri CLI `2.13.1`：`node_modules/@tauri-apps/cli`（`package.json` devDependency `@tauri-apps/cli ^2.3.0` 解析所得，pnpm 公开 registry）
  - NSIS `3.13`：`github.com/tauri-apps/binary-releases`（Tauri CLI 构建时下载，带哈希校验）
  - `nsis-tauri-utils` `v0.6.1`：`github.com/tauri-apps/nsis-tauri-utils`
  - 构建实际调用：`tauri.js build --target x86_64-pc-windows-msvc --bundles nsis --no-sign`，`CI=true`，`CARGO_ENCODED_RUSTFLAGS` 注入路径脱敏参数。

## 3. 产物扫描口径（fail-closed）

扫描覆盖**安装包外壳 + 未压缩宿主可执行文件 `personal-hq-desktop.exe` + `dist/` 前端资产**。**重要限制**：NSIS 载荷为 LZMA 压缩，脚本无法在不安装/不解包的前提下读取载荷内部字符串，因此同时扫描未压缩输入作为等效证据；**不得宣称已解包核验安装包内部**。

禁止模式（任一命中即报告写入并退出码 1）：

| id | 含义 |
|---|---|
| `absolute-windows-user-path` / `absolute-unc-user-path` / `absolute-posix-home-path` | 构建机绝对用户路径泄漏（不区分大小写，覆盖反斜杠与正斜杠 Windows 用户路径） |
| `private-key-block` | 私钥块 |
| `bearer-credential` | `Bearer <20+ 字符凭据>` |
| `sf-daemon-token` | SF Web 控制台令牌 meta 名（桌面端不应出现） |
| `auth-token-value` | `auth_token` / `auth-token` **带字面值**（字段名本身合法，见下） |
| `assigned-api-key` | `api_key` / `secret` 带字面值 |
| `inline-source-map` | 内联 source map（`sourceMappingURL=data:application/json`） |
| `source-map-url` | 外部 source map 引用（`sourceMappingURL=` 非 data URI） |
| `uac-require-administrator` / `uac-highest-available` | 需 UAC 提权的安装器清单（`requireAdministrator` / `highestAvailable`） |
| `nsis-admin-execution-level` | NSIS 脚本 `RequestExecutionLevel admin` 字面值 |

信息模式（只记录计数，不失败）：`daemon.json`、`agent-hub.json`、`Bearer`、`auth_token` 字段名——这些是配置文件名、请求头名与脱敏正则里的键名，不是凭据。

安装器执行级别判定：
- 从安装包 PE 清单提取 `requestedExecutionLevel`：本次为 **`asInvoker`**。
- 从生成的 `installer.nsi` 提取 `INSTALLMODE` 与模板分支：本次 `INSTALLMODE="currentUser"`、`ARCH="x64"`、`MAINBINARYNAME="personal-hq-desktop"`、`BUNDLEID="io.github.5102a.personal-hq.desktop"`；Tauri NSIS 模板**源码文本中同时含 `perMachine → RequestExecutionLevel admin` 与 `currentUser → RequestExecutionLevel user` 两个互斥分支**，只有 `INSTALLMODE` 选中的分支会被 NSIS 编译；`effectiveExecutionLevel` 判定为 **`user`**。因此不能用“脚本文本出现 admin 字样”误判为提权安装，而以 `INSTALLMODE`、PE 清单 `asInvoker` 与实际 `RequestExecutionLevel user` 分支为准。
- 外部 `.map` 检查：前端 `dist/` 未产出任何 `.map` 文件；`scannedTargets` 仅含 `index.html`、`index-*.css`、`index-*.js` 与宿主 exe。

构建期路径脱敏：`package-win.mjs` 通过 `CARGO_ENCODED_RUSTFLAGS`（单元分隔符 `\x1f`，可保留含空格路径）追加：
`--remap-path-prefix=<cargo home>=<redacted>`、`--remap-path-prefix=<desktop root>=<redacted>`、`--remap-path-prefix=<home>=<redacted>`，避免构建机用户名写入 panic 位置与 debuginfo（只改写记录路径，不影响文件解析）。脚本同时清除 `RUSTFLAGS` 避免空格分割破坏前缀。

## 4. 托盘与进程清理现状（本切片未改 Rust 生产代码）

- 关闭窗口 → 最小化到托盘：`src-tauri/src/lib.rs` 的 `on_window_event` 在 `CloseRequested` 时调用 `api.prevent_close()` + `window.hide()`；托盘菜单提供 `Show / Hide to Tray / Quit`，`Quit` 调用 `dispatch_tray_quit`（`mark_exit_allowed` + `app.exit(0)`）。
- 退出时释放托管子进程：`src-tauri/src/proc.rs` 使用 `CREATE_NO_WINDOW` + `CREATE_SUSPENDED` 启动子进程，创建 JobObject 并设置 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`，在恢复运行前 `AssignProcessToJobObject`；超时/取消/正常退出走 `terminate_tree` / `cleanup`。
- 证据：本轮已实跑 `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml`（失败 0；具体统计见第 7 节），并在 `src-tauri/src/lib.rs` 只更新了 Tauri 配置断言以匹配新的 `bundle.active=true` / `targets=["nsis"]` / `installMode="currentUser"`，未改任何托盘/退出/进程清理生产逻辑。既有 `scripts/m1-01-tray-smoke.py` 与 `src/test/tray-*` 未在本切片重跑（碰触用户真实桌面/托盘，按红线禁止）。

## 5. 干净环境安装 / 卸载 / 静默启停验收

### 5.1 隔离环境只读判定（实测，不启用不重启）

| 检查（全部只读） | 结果 |
|---|---|
| `Get-WindowsOptionalFeature -Online -FeatureName Containers-DisposableClientVM` | 需提权，未在当前权限下执行成功；**未自行启用、未重启主机**；按首席裁决，由用户本人在 KR3.2 72h soak 结束后维护窗口启用并重启 |
| `C:\Windows\System32\WindowsSandbox.exe` | 当前主机不可用（未启用 Windows Sandbox） |
| `Get-VM`（Hyper-V） | cmdlet 不存在（未安装 Hyper-V 角色） |
| `docker` | 未安装 |
| `wsl -l -v` | 仅有 WSL2 Linux 发行版，无法运行 Windows NSIS 安装器验收 |

结论：**当前没有可用且已启用的 Windows 隔离环境**。按任务红线、首席裁决与协调方批复（方案 A），**未在真实主机安装/卸载、未启用 Windows Sandbox、未创建本地账户、未弹出真实桌面窗口或托盘**。

### 5.2 验收状态

> **干净环境安装 / 卸载 / 静默启停验收：未验证。**
>
> 所需环境：Windows Sandbox（由用户本人启用）或等价的 Windows 11 隔离 VM。
> 复跑入口：`apps/desktop/scripts/package-win-sandbox.ps1`（Windows Sandbox 内一键无人值守，原生 PowerShell）或 `apps/desktop/scripts/package-win-acceptance.mjs`（Node 版，适用于带 Node 的隔离 VM）。

### 5.3 Windows Sandbox 一键复跑方法（推荐）

在启用 Windows Sandbox 后，将 `apps\desktop` 目录结构映射进 Sandbox（脚本按自身位置解析 `..\src-tauri\tauri.conf.json`），并映射安装包与证据目录。`.wsb` 映射示例：

```xml
<Configuration>
  <MappedFolders>
    <MappedFolder>
      <HostFolder>C:\path\to\repo\apps\desktop</HostFolder>
      <SandboxFolder>C:\M2-06\apps\desktop</SandboxFolder>
      <ReadOnly>true</ReadOnly>
    </MappedFolder>
    <MappedFolder>
      <HostFolder>C:\path\to\m2-06-artifacts</HostFolder>
      <SandboxFolder>C:\M2-06\artifacts</SandboxFolder>
      <ReadOnly>false</ReadOnly>
    </MappedFolder>
  </MappedFolders>
  <LogonCommand>
    <Command>powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File C:\M2-06\apps\desktop\scripts\package-win-sandbox.ps1 -Installer "C:\M2-06\artifacts\Personal HQ_0.1.0_x64-setup.exe" -Sha256SumsFile "C:\M2-06\artifacts\SHA256SUMS.txt" -EvidenceDir "C:\M2-06\artifacts\evidence" -AllowIsolatedHost</Command>
  </LogonCommand>
</Configuration>
```

（注：`LogonCommand` 仅在一次性 Windows Sandbox 内部执行，并已显式加 `-WindowStyle Hidden`。）

或进入 Sandbox 后手动执行：

```powershell
powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File .\package-win-sandbox.ps1 `
  -Installer 'C:\M2-06\artifacts\Personal HQ_0.1.0_x64-setup.exe' `
  -Sha256SumsFile 'C:\M2-06\artifacts\SHA256SUMS.txt' `
  -EvidenceDir 'C:\M2-06\artifacts\evidence' -AllowIsolatedHost
```

可选参数：`-ExpectedSha256` / `-Sha256SumsFile`（执行安装器前预校验 SHA256，不匹配即 fail-closed 退出码 1）、`-InstallDir`（默认 `%LOCALAPPDATA%\Personal HQ`，经 `GetFullPath` 规范化并强制为 `LOCALAPPDATA` 严格子目录，防前缀碰撞与路径穿越）、`-AppExe`、`-AppRunMs`、`-TimeoutMs`、`-PollMs`、`-DaemonExe` + `-DaemonArgs`（JSON 数组）+ `-DaemonStopExe` + `-DaemonStopArgs` + `-DaemonExpectedExe` + `-DaemonIdentify` + `-DaemonGraceMs`（真实 SF daemon 还需显式 `-AllowRealSfDaemon`）、`-SkipUninstall`、`-DoNotDeleteAppData`。

脚本行为（fail-closed）：
1. 除非当前账户为 `WDAGUtilityAccount` 且传入 `-AllowIsolatedHost`（或环境变量 `PERSONAL_HQ_M2_06_ISOLATED_HOST=1`），否则立即写 `status: "not-verified"` JSON 并以退出码 **3** 退出，**不启动安装器、应用、守护进程或卸载器**。若传入 `-ExpectedSha256` / `-Sha256SumsFile` 且哈希不匹配，同样在启动安装器前 fail-closed 退出码 **1**。
2. 安装：按 NSIS 官方规范以末位无引号参数 `installer /S /D=<InstallDir>` 执行静默当前用户安装；`Wait-ProcessExit` 与 `Wait-WithPolling` 在安装、宿主运行 `AppRunMs`、守护进程启停与卸载全阶段按 `$PollMs` 持续轮询 `Update-Watcher`，任何瞬态 `cmd.exe` / `powershell.exe` / `pwsh.exe` / `conhost.exe` 或 `consent.exe` 出现即记录并判失败（fail-closed）。
3. 宿主进程冒烟：隐藏启动安装后的 `personal-hq-desktop.exe`，确认运行与子进程树；**本验收为进程级冒烟，使用 `taskkill /F /T` 强制清理，不宣称驱动了托盘 Quit 或关闭窗口优雅路径**（该路径由 Rust 单测覆盖，真实窗口验收仅在隔离环境内由人工/后续冒烟脚本完成）。
4. 可选守护进程：隐藏启动并检测根进程/子进程树；有 `-DaemonStopExe` 时走显式停止命令，否则先优雅 `taskkill /PID` 再超时回退 `taskkill /F /T`；统计残留进程并判定 `treeCleaned`。
5. 卸载：`uninstall.exe /S /DELETEAPPDATA`，随后核对卸载退出码、安装目录/文件、宿主与守护进程残留、HKCU/HKLM `Uninstall` 与 `Run` 项、`%LOCALAPPDATA%\<identifier>` 与 `%APPDATA%\<identifier>`。
6. 输出：`<EvidenceDir>\m2-06-sandbox-acceptance.json`；全部判定通过 `exit 0`，任一失败 `exit 1`，未隔离拒绝 `exit 3`。

### 5.4 Node 版复跑方法（需 Node 的隔离 VM）

```powershell
$env:PERSONAL_HQ_M2_06_ISOLATED_HOST = '1'
node apps/desktop/scripts/package-win-acceptance.mjs `
  --allow-isolated-host `
  --installer "<path-to-setup.exe>" `
  --install-dir "C:\Users\<sandbox-user>\AppData\Local\Personal HQ" `
  --app-run-ms 8000 --timeout-ms 180000 --poll-ms 100 `
  --out "<evidence-dir>\m2-06-acceptance-report.json"
```

可选参数：`--expected-sha256 <64-hex>`、`--sha256-sums <SHA256SUMS.txt>`（执行前预校验安装包哈希，不匹配即 fail-closed 退出码 1）、`--isolation-evidence <file>`（须含 `personal-hq-m2-06-isolated`）、`--app-exe`、`--app-env KEY=VALUE`、`--daemon-cmd <exe> [args...]`、`--daemon-stop-grace-ms`、`--daemon-expected-exe`、`--daemon-identify`、`--daemon-stop-mode sigterm|taskkill`、`--daemon-stop-cmd <exe> [args...]`、`--skip-uninstall`、`--no-uninstall-delete-appdata`。安装器以 `windowsVerbatimArguments: true` 传入无引号末位 `/D=<dir>`，并在全阶段等待期间按 `--poll-ms` 持续轮询 `watcher.poll()`。默认无隔离证据直接退出码 3 并输出 `not-verified` 报告。

### 5.5 判定口径（报告 `verdict` 字段）

| 字段 | 判定 |
|---|---|
| `installerIntegrity` | 传入预期哈希或 `SHA256SUMS.txt` 时，安装器 SHA256 与预期一致（不匹配在启动前即 fail-closed；未传时为 `null`） |
| `installSucceeded` | 静默安装退出码 0、无超时、安装目录存在宿主 exe 与卸载器 |
| `userScopeInstall` | 安装目录经规范化后为 `%LOCALAPPDATA%` 严格子目录（用户级，不写 HKLM） |
| `noUacPrompt` | 安装包 PE 清单非 `requireAdministrator`/`highestAvailable`、NSIS 生效分支为 `user`、运行期间未观测到 `consent.exe` |
| `noConsoleFlash` | 安装/启动/守护进程/卸载全程轮询未出现基线之外新增的 `cmd.exe` / `powershell.exe` / `pwsh.exe` / `conhost.exe`（`detailsUnavailable` 视为失败） |
| `daemonSilent` | 守护进程隐藏启动成功、停止后整棵进程树无残留（未提供 `--daemon-cmd` 时为 `null`，不计失败） |
| `uninstallClean` | 卸载退出码 0、安装目录不存在、无残留进程/文件/注册表项/AppData（`/DELETEAPPDATA` 时） |

### 5.6 已知口径限制（如实记录）

- 安装包载荷为 LZMA 压缩，脚本无法在不安装/不解包前提下校验载荷内部；内部字符串由第 3 节对未压缩宿主 exe 与前端资产的扫描覆盖。
- 进程级宿主冒烟用 `taskkill /F /T` 强杀，不验证托盘菜单“Quit”/窗口关闭最小化的真实 UI 路径；该路径由 Rust 单元测试覆盖（`on_window_event`、`dispatch_tray_quit`、JobObject 清理），真实桌面窗口验收仅在 Sandbox 内执行。
- 桌面宿主**尚未实现** SF daemon 生命周期 IPC 命令（旧 Web 的 `/api/v1/daemon/shutdown` 未覆盖，见对照表第 28 行）；验收脚本验证的是“外部守护进程命令零控制台 + 进程树清理”契约，宿主自身 JobObject 由 `proc.rs` 单测覆盖。
- 安装包为 `unsigned-dev`，Windows SmartScreen 会提示未知发布者；正式代码签名证书不在本切片范围。

## 6. 缺口与后续建议

1. **正式代码签名**：不在本切片范围，需用户/首席另行批准；当前安装包保持 `unsigned-dev`，SmartScreen 会提示未知发布者。
2. **升级通道**：`createUpdaterArtifacts=false`，无自动更新；版本一致性检查与升级（对照表第 2–3 行）需单独切片。
3. **干净环境验收**：需用户在 KR3.2 72h soak 后的维护窗口启用 Windows Sandbox 或等价 Windows 11 VM，并复跑第 5.3 节脚本；在此之前验收如实标为**未验证**。
4. **Stage 2 / Stage 3**：触发条件与待报清单见 `M2-06-OLD-WEB-STAGE1.md`，Stage 3 清单为初稿，待首席确认；本切片未改动旧 Web。
5. **宿主 daemon 生命周期**：桌面端尚无 SF daemon 启停命令，需在后续 SD 中定义 IPC 契约并接入 `proc.rs` JobObject。

## 7. 门禁实测

| 命令 | 退出码 | 结果摘要 |
|---|---|---|
| `pnpm --dir apps/desktop install --frozen-lockfile` | `0` | 依赖解析一致（公开 registry） |
| `pnpm --dir apps/desktop run typecheck` | `0` | `tsc -p tsconfig.json --noEmit` 无错误 |
| `pnpm --dir apps/desktop run lint` | `0` | `eslint .` 无错误 |
| `pnpm --dir apps/desktop run test` | `0` | **30 test files passed，220 tests passed**（Vitest，含 `m2-06-packaging-contract.test.ts` 6 项 P1/P2 回归测试） |
| `pnpm --dir apps/desktop run build:web` | `0` | `dist/index.html` 0.41 kB、CSS 8.26 kB、JS 320.65 kB |
| `cargo fmt --manifest-path apps/desktop/src-tauri/Cargo.toml --all -- --check` | `0` | rustfmt 检查通过 |
| `$env:RUST_TEST_THREADS='1'; cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml` | `0` | lib **155 passed, 0 failed, 1 ignored**；8 个集成测试二进制（`ad_probe_contract` 15 + `desktop_db_contract` 15 + `pa_client_contract` 16 + `pa_dto_sanitize_contract` 3 + `sanitize_contract` 6 + `sf_client_rest_contract` 10 + `sf_client_ws_sse_contract` 12 + `stream_buffer_contract` 6）= **83 passed, 0 failed**；doc-test 0；合计 **238 passed, 0 failed, 1 ignored** |
| `pnpm --dir apps/desktop run bundle:win` | `0` | 生成安装包 3,471,874 bytes，SHA256 `0be3fa5b6def4f7d85ef594a96a0f9b5b41bdc4ee6030e3109095fc3a669dacb`；扫描 5 个 artifact 通过 |
| `node apps/desktop/scripts/package-win.mjs --skip-build` | `0` | 强化扫描正则后重跑清单与扫描 5 个 artifact 通过（`forbidden=[]`） |
| `node apps/desktop/scripts/package-win.mjs --verify-manifest apps/desktop/dist-bundle` | `0` | 独立校验 `bundle-manifest.json`、`SHA256SUMS.txt` 与安装包 SHA256/字节数一致（`ok: true`） |
| `node --check apps/desktop/scripts/package-win.mjs` | `0` | 语法通过 |
| `node --check apps/desktop/scripts/package-win-acceptance.mjs` | `0` | 语法通过 |
| PowerShell Parser (`package-win-sandbox.ps1`) | `0` | `PS_PARSER_ERRORS=0`（UTF-8 BOM `EF BB BF`，PS 5.1 中文提示无乱码） |
| `node apps/desktop/scripts/package-win-acceptance.mjs --allow-isolated-host ... --out ...` | `3` | 真机 fail-closed：`status:"not-verified"`，未安装/启动/卸载任何内容 |
| `powershell ... package-win-sandbox.ps1 ... -AllowIsolatedHost` | `3` | 真机 fail-closed：`not Windows Sandbox account (WDAGUtilityAccount)`，未安装/启动/卸载任何内容 |
| `git diff --check` | `0` | 无空白/冲突标记问题 |
| `python -I -B scripts/check_pr.py` | `0` | 当前 PR 分支（已合并 `origin/main`）离线门禁与 PR 检查通过 |
| `python -I -B .agents/skills/oss-hygiene-check/scripts/check_oss_hygiene.py .` | `0` | `scanned_files=535, finding_count=0`（git-tracked-and-unignored；安装包在忽略路径） |

补充核对：
- `git ls-files` 不含任何 `.exe` / `.dll` / `.msi` / `.nsi` / `.map` / `dist-bundle/` / `target/` 条目。
- `dist/` 与 `src-tauri/target/.../bundle/nsis/` 均被 `.gitignore` 忽略；安装包与清单只存在于本机工作区，未入库。
- 本机全局代理 `HTTP_PROXY/HTTPS_PROXY/ALL_PROXY=http://127.0.0.1:7890` 指向已关闭代理；执行 cargo/pnpm 网络命令时仅在当前 shell 临时清除这些环境变量，未修改全局配置。
