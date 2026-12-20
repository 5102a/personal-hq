# M1-06 只读视图说明

`src/views/ViewRouter.tsx` 将七个导航分区映射到 M1-06 的八个只读视图，内容列由 `src/layout/ShellWorkbench.tsx` 直接渲染：

| 导航分区 | 视图 | 数据来源 |
|---|---|---|
| `overview` | `OverviewView` | `desktop_get_status`、`pa_get_brief`、`pa_get_projects`、`ad_probe_hub`、`desktop_get_db_status` |
| `projects` | `ProjectsView` | `pa_get_projects` + `ViewSources.pipelines` |
| `sessions` | `SessionDetailView`（含 `VirtualizedLogsView`） | `ViewSources.sessions`、`ViewSources.logs` |
| `traces` | `TraceListView` | `ViewSources.traces` |
| `bots` | `BotDirectoryView` | `ViewSources.bots` |
| `pa` | `PaReconciliationView` | `pa_get_projects`、`pa_get_brief` |
| `doctor` | `HealthCheckView` | 上述全部已注册命令 + `HOST_ERROR_CODES` 目录 |

## 数据来源诚实性

- M1-06 的只读视图使用八个 IPC 命令：`desktop_get_status`、`desktop_window_hide`、`desktop_app_quit`、`pa_get_brief`、`pa_get_history`、`pa_get_projects`、`ad_probe_hub`、`desktop_get_db_status`；M2-01 另注册受控写命令 `sf_write_preflight` / `sf_write_confirm`（见 [M2-01-WRITE-OPS.md](M2-01-WRITE-OPS.md)）。SF 的流水线、会话、日志、Trace、Bot 目录只读代理尚未实现。
- 这些视图通过 `src/views/data/sources.ts` 的 `ViewSources` 接口取数。生产默认 `DEFAULT_VIEW_SOURCES` 将未实现的来源标记为 `available: false`，界面展示 `unavailable` 状态并说明“只读代理尚未注册，unavailable”，不会伪造数据，也不会调用未注册命令；直接调用默认来源会 reject。
- 测试通过 `ViewSourcesProvider` 注入合成夹具（`tests/fixtures/viewFixtures.ts`）。视图不包含 `fetch` / `WebSocket` / `EventSource`，也不使用 `dangerouslySetInnerHTML`，宿主文本一律按纯文本渲染。
- 已注册命令复用 `ShellWorkbench` 的全局查询键（`desktop-status`、`pa-brief`、`pa-projects`、`ad-hub`、`desktop-db-status`），共享查询缓存且不产生重复 IPC 调用。

## unknown 语义与作用域隔离

- `src/views/format.ts` 的 `formatUnknown` 将 `null` / `undefined` / 空白字符串显示为字面量 `unknown`，`0`、`false` 等真实值原样保留。会话退出码、PA 任务版本/租约字段、项目元数据、StreamGap 边界与 Bot 模型字段均按此规则呈现。
- 项目级流水线查询使用 `scopedQueryKey`；切换或清空项目时，`ShellWorkbench` 既有的 `isolateProjectScope` / `clearScopedProjectCaches` 会清除上一个项目的 scoped 快照并保留全局缓存。

## 日志虚拟化与 Trace 游标

- `src/components/virtualWindow.ts` 的 `computeVirtualWindow` 按固定行高（默认 20px）和视口高度（默认 320px）加 4 行 overscan 计算可见窗口；`VirtualList` 只挂载该窗口内的行。
- 50,000 行合成日志测试中实际挂载 20 个 DOM 行（上限断言 `<= 32`），首次渲染耗时记录于测试输出的 `[M1-06] 50k virtualization:` 行；滚动到 500,000px 后窗口移动到 24,996 行附近，挂载行数保持有界。
- 日志与 Trace 视图对 `stream_gap` 显示 `fromSeq` / `toSeq` / `lastContinuousSeq` / `observedSeq` / `resumeAfterSeq`（缺失时为 `unknown`）及原因；提供 `resumeAfterSeq` 时显示恢复按钮并以其作为 `afterSeq` 重新加载。
- Trace 列表明确标注 `afterSeq` 为半开游标：仅返回 `seq > afterSeq` 的事件，并显示当前游标与下一页游标。

## 测试覆盖

- `tests/virtual-window.test.ts`：空列表、50k 列表窗口、滚动尾部夹取、退化输入。
- `tests/virtualized-logs-view.test.tsx`：50k 虚拟化、`stream_gap` 与恢复、缺失边界显示 `unknown`、下一页游标、空/加载/离线/不可用/错误状态、不可信文本按纯文本渲染。
- `tests/traces-view.test.tsx`：半开 `afterSeq` 语义、缺口恢复、状态覆盖、不可信文本、夹具来源游标续读。
- `tests/bot-directory-view.test.tsx`：Bot 目录、`unknown` 默认值、错误契约、生产默认来源 unavailable。
- `tests/session-detail-view.test.tsx`：`unknown` 与真实 `0` 的区分、会话切换、日志会话联动、状态覆盖。
- `tests/pa-reconciliation-view.test.tsx`：项目/目标/决策/任务与租约 `unknown`、真实 `0` 保留、空状态、已注册命令读取。
- `tests/overview-view.test.tsx`：离线横幅与 `unknown` 可达性、错误分类（含 `DESKTOP_DB_WAL_UNSUPPORTED`）、无 Tauri 运行时零 IPC 调用、宿主 WAL 错误呈现。
- `tests/health-check-view.test.tsx`：宿主/依赖/AD Hub/SQLite 事实、活动错误、错误码目录、状态覆盖。
- `tests/projects-view.test.tsx`：项目元数据 `unknown`、跨项目 scoped 缓存清理与全局缓存保留、生产默认来源 unavailable。
- `tests/views-offline.test.tsx`：无 Tauri 运行时逐个导航分区显示离线状态且零 IPC 调用。
- `tests/view-sources.test.ts`：默认来源均不可用、直接调用 reject、夹具来源显式可用。

## 未验证项

- 真实 Tauri 窗口运行时下的视图渲染（本次仅在 jsdom + mock IPC 下验证）。
- 未实现 SF 只读代理的真实数据路径（当前生产默认来源为 unavailable）。
- `test:tray`、`test:release-security` 等仓库既有脚本不在本次改动范围内，未重新运行。
- 仓库 CI 已有 `desktop` 作业（`.github/workflows/ci.yml`，`windows-latest`），依次执行 `install --frozen-lockfile`、`typecheck`、`lint`、`test`、`build:web`、`cargo fmt --all -- --check` 与 `cargo test`，并作为 `CI Complete` 的依赖项；本前端构建与测试已在 PR 必需检查覆盖范围内。
