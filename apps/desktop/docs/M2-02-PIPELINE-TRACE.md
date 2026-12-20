# M2-02 组合流水线摘要与 Trace 时间轴回放（只读）

本切片为 GOAL-OKR-01 · M2-02 交付桌面前端与 Rust 宿主的只读数据路径：组合流水线 v2 摘要（`flows`、`flow-runs`、`checkpoints`）与 Trace 时间轴回放（首次异常定位、改派点、缺口 `unknown`、SSE 续读）。所有操作均为只读 `GET`，不实现任何写操作（approve / reject / resume / cancel / retry / reconcile 属 M2-01）。

改动范围严格限定在 `apps/desktop/**`，不修改 `apps/software-factory/**`、`apps/personal-agent/**`、`.github/**`、治理脚本、基准/打包脚本与既有 M2-01/M2-05/M2-06 文档。

## 1. 宿主只读代理（Rust）

新增模块 `apps/desktop/src-tauri/src/sf_readonly.rs`，并在 `lib.rs` 注册 6 个 IPC 命令（全部首参 `MainWindowGuard`，非主窗口一律拒绝，已纳入既有的 14 条非主窗口拒绝测试）。

### 1.1 固定端点与参数

路径完全由宿主根据已校验的标识符拼装，渲染层不能传入 URL、查询串或路径分隔符：

| IPC 命令 | 上游只读端点 | 说明 |
|---|---|---|
| `sf_list_flows` | `GET /api/v2/factories/:factoryId/projects/:projectId/flows` | 组合定义摘要 |
| `sf_list_flow_runs` | `GET /api/v2/factories/:factoryId/projects/:projectId/flow-runs` | 运行摘要、节点、计划缺口 |
| `sf_list_checkpoints` | `GET /api/v2/factories/:factoryId/projects/:projectId/checkpoints` | 门禁检查点三阶段与例外 |
| `sf_list_traces` | `GET /api/v1/factories/:factoryId/traces?projectId=:projectId&limit=100` | Trace 运行列表 |
| `sf_get_trace_timeline` | `GET /api/v1/factories/:factoryId/traces/:runId?projectId=:projectId`（带 `atSeq` 时使用 `/replay?...&atSeq=...`，可叠加 `afterSeq`） | 时间轴与回放投影 |
| `sf_resume_trace_stream` | `GET /api/v1/factories/:factoryId/traces/:runId/stream?afterSeq=...&projectId=:projectId`，同时携带 `Last-Event-ID` | 有界 SSE 续读批次 |

约束与实现要点：

- 标识符校验与 SF 对齐（`^[a-zA-Z0-9][a-zA-Z0-9_.-]*$`，最长 128 字节，拒绝 `..`、尾点、分隔符、控制字符）；游标必须 `<= Number.MAX_SAFE_INTEGER`；`mode` 只接受 `first_anomaly`/`live`。非法输入在任何网络请求之前 fail-closed 返回 `SF_BLOCKED`。
- 全部请求经 `SfClient` 的 `RequiredBearer` 鉴权，复用既有 loopback 校验、重定向拒绝、401 刷新一次与机密脱敏管线。
- 所有 DTO 字符串经 `sanitize_text` 处理（如 Windows 用户目录路径中的用户名替换为 `<HOME>`、`token=...` → `token=REDACTED`）；缺失字段保持 `null`，由界面显示 `unknown`。
- SSE 单批上限 `STREAM_BATCH_CAP=2000`（默认 500），`idle_ms` 夹取 `50..5000`；`SseSession` 复用 `afterSeq` + `Last-Event-ID` 续读与 `SeqCursor` 去重，`Gap` 显式返回且不丢弃紧随其后的跳跃事件。
- `next_after_seq` 始终表示批次内实际交付的最高事件序号；流关闭/截断状态分别通过 `closed`/`truncated` 明示。

### 1.2 Trace 回放语义

- `dedupe_events` 按 `seq` 升序排序并保留重复序号的首个事件。
- `locate_first_anomaly`：先找状态属于 `failed`/`blocked`/`rejected`/`stale`/`unknown` 的最小 `seq` 事件（同序号时容器优先级 `attempt < stage < run`）；其次找 `cancelled`；若运行状态为失败类但无失败事件，则回退到最早的开放 span（`running`/`waiting`/`queued`，优先非容器事件）。
- `first_anomaly` 模式：事件在宿主侧按首次异常 `seq` 截断（`seq > cutoff` 的事件不返回给渲染层），截断后的改派点仅保留 `(atSeq, kind, redacted=true)`，span/provider/model/attempt/reason 等细节全部置空；`truncated_event_count` 记录被截断事件数。
- `live` 模式：返回完整请求切片，并标记 `retry`、`provider_switch`、`model_switch`、`attempt_increment`。
- `coverage` 缺失时 fail-closed 为 `complete=false`、`issues=["coverage_missing"]`；`summary` 或 `events` 缺失则返回 `SF_PROTOCOL`。
- 缺口区间（`coverage.gaps` 与 `StreamGap`）原样保留并显式标记为 `unknown`，绝不伪造事件。

## 2. 渲染层（TypeScript / React）

- `src/ipc/dto.ts`、`commands.ts`、`client.ts`：新增 6 个命令的 DTO、参数类型与 wrapper。
- `src/ipc/errors.ts`：新增 7 个宿主错误码映射 —— `SF_UNAVAILABLE`（offline）、`SF_AUTH_STALE`（degraded）、`SF_BLOCKED`（blocked，不可手动重试）、`SF_NOT_FOUND`（unavailable）、`SF_UPSTREAM`（degraded）、`SF_PROTOCOL`（degraded）、`STREAM_GAP`（gap）；`RECONCILE_REQUIRED` 等仍保留为 reserved。
- `src/views/hooks/useSfReadonly.ts`：基于 React Query 的只读 hooks，查询键全部使用 `scopedQueryKey`（项目级或运行级），仅在 `host.connected && scope !== null` 时启用；无选中项目/离线时零新增 IPC 调用，不触碰既有 `ViewSources` 默认 unavailable 语义。
- `src/views/traceReplay.ts`：与 Rust 语义等价的纯函数回放层（`dedupeTraceEvents`、`locateFirstTraceAnomaly`、`locateTraceReassignments`、`buildTraceReplay`、`mergeTraceStreamBatch`、`applyTraceStreamBatch`）。
- `src/views/ProjectsView.tsx`：追加 `flows`、`flow-runs`、`checkpoints` 只读卡片；缺失节点、`outcomes`、阶段显示 `unknown`（未报告节点显示 `nodes=unknown（未报告节点）`，缺失检查点阶段显示 `unknown（未请求或省略）`）。
- `src/views/TraceListView.tsx`：保留既有 Trace 列表卡片与状态测试标识，新增 `trace-replay-card` 回放面板：运行选择、模式切换（`first_anomaly`/`live`）、首次异常详情、截断提示、改派点列表（脱敏行标记 `data-redacted="true"`）、缺口与覆盖问题面板、时间轴可见事件列表、SSE 续读按钮与结果提示。渲染层额外按 `truncatedAfterSeq` 过滤可见事件，作为宿主投影回归时的纵深防御。
- 跨项目切换：`ShellWorkbench` 既有的 `isolateProjectScope` / `clearScopedProjectCaches` 会清除旧项目的 scoped 缓存；`TraceListSection` 中已选运行与流式状态按 `scopeKey` 重置，切换项目后不会用旧 `runId` 请求新项目。

## 3. 错误映射

| Rust 侧来源 | 渲染层错误码 | 类型 |
|---|---|---|
| `Timeout` / `ConnectFailed` / `ConnectionClosed` / `Cancelled` / `DnsResolutionFailed` | `SF_UNAVAILABLE` | offline |
| `Unauthorized` / 凭据缺失、格式或失效 | `SF_AUTH_STALE` | degraded |
| `Forbidden` / `Conflict` / 重定向或非 loopback / 非法路径与输入 | `SF_BLOCKED` | blocked |
| `NotFound` | `SF_NOT_FOUND` | unavailable |
| `RateLimited` / `UpstreamServer` / `HttpFailure` | `SF_UPSTREAM` | degraded |
| `Protocol` / `BufferRejected` / 响应结构缺失 | `SF_PROTOCOL` | degraded |
| SSE `StreamGap` | `STREAM_GAP` | gap |

`SfIpcCode::code()` 保留字面量字符串，`src/ipc/errors.hostContract.test.ts` 会从 Rust 源码反推宿主错误码并与 `src/ipc/errors.ts` 双向核对。

## 4. 测试与验证

### 4.1 新增测试

- Rust 单测：`sf_readonly.rs` 内 11 条（路径与游标校验、DTO 投影与脱敏、首次异常截断/改派脱敏、live 模式标记、去重、缺 coverage fail-closed、错误码全量映射）。
- Rust 集成测试 `src-tauri/tests/sf_readonly_contract.rs` 6 条：固定路径与 Bearer 头、`flows/flow-runs/checkpoints` 投影与 `unknown`、非法输入零网络调用、401 刷新一次与 404/403/409/500/302/坏 JSON/连接失败的 IPC 错误映射、`first_anomaly` 与 `live` 对比（含重复 seq 去重）、5,000 事件 SSE 三段续读（`afterSeq` + `Last-Event-ID` 0/2000/4000，无重复无跳号）与跳跃缺口显式上报且重复事件丢弃。
- 前端纯函数测试 `tests/trace-replay.test.ts` 6 条：5,000 事件乱序去重保留首条、`first_anomaly` 截断与后续改派全字段脱敏、`live` 全量标记、失败/取消/开放 span 分类、3000+2000（重叠 500 重复）续读合并无缺口、gap 显式保留且不伪造事件并重新应用截断。
- 前端组件测试 `tests/pipeline-trace.test.tsx` 4 条：流水线摘要渲染与 `unknown` 字段、`first_anomaly` DOM 不含截断后事件且 `live` 可见、SSE 续读提示与缺口展示、跨项目 scoped 缓存隔离。

### 4.2 提交前门禁（实测）

在 Windows Git Bash、无弹窗模式下执行（均以最终代码为准）：

| 命令 | 结果 |
|---|---|
| `pnpm --dir apps/desktop run typecheck` | 通过，退出码 0 |
| `pnpm --dir apps/desktop run lint` | 通过，退出码 0 |
| `pnpm --dir apps/desktop run test` | 通过：34 个测试文件通过、1 个跳过（35）；271 条通过、2 条跳过 |
| `pnpm --dir apps/desktop run build:web` | 通过，退出码 0 |
| `RUST_TEST_THREADS=1 cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml` | 通过：lib 166 passed（1 ignored）；集成测试 15+15+16+3+6+10+12+6+6 = 89 passed；0 failed |
| `cargo fmt --manifest-path apps/desktop/src-tauri/Cargo.toml --all -- --check` | 通过，退出码 0 |
| `git diff --check` | 通过，退出码 0 |
| `python -I -B scripts/check_pr.py` | 通过，退出码 0（干净工作树提交后复跑） |
| `python -I -B .agents/skills/oss-hygiene-check/scripts/check_oss_hygiene.py . --require-root-governance` | 通过，退出码 0 |

### 4.3 关键门禁变异探针（红 → 恢复 → 绿，临时改动未入库）

1. **Rust 宿主截断**：临时把 `sf_readonly::build_replay` 的 `let truncate = mode == "first_anomaly";` 改为 `let truncate = false;`：
   - 单测 `sf_readonly::tests::first_anomaly_truncates_later_attempts_and_redacts_their_markers` 失败（`left: [1, 2, 3, 4, 5, 6]`, `right: [1, 2, 3]`），11 条中 1 条失败；
   - 集成测试 `trace_timeline_first_anomaly_truncates_and_redacts_later_attempts_but_live_mode_does_not` 失败（`left: [1, 2, 3, 4]`, `right: [1, 2]`），6 条中 1 条失败。
   - 恢复后单测 11 passed，集成测试 6 passed。
2. **前端回放截断**：临时把 `traceReplay.ts` 的可见事件过滤改为 `event.seq <= cutoff + 100`：
   - `tests/trace-replay.test.ts` 2 条失败 / 4 条通过（`truncates events after the first anomaly...` 与 `keeps gaps explicit... re-applies truncation`）。
   - 恢复后 `tests/trace-replay.test.ts` 6 passed，`tests/pipeline-trace.test.tsx` 4 passed。

## 5. 与 OKR 的对应

- KR1.3（流水线执行/门禁）：只读展示 `flows` 定义摘要、`flow-runs` 运行/节点/计划缺口、`checkpoints` 三阶段审批与例外状态，字段缺失均显式 `unknown`。
- KR1.1 / KR2（Trace 可观测性）：按事件序定位首次异常/改派，`first_anomaly` 模式确保后续尝试在宿主与渲染层均不可见；缺口与覆盖不完整显式标记并给出 SSE 续读游标。
- M2-01 边界：本切片不包含写命令，保留 M2-01 已注册的写操作接口（若 PR #79 尚未合入，后续合入时仅需按既有命令注册顺序合并 `generate_handler!` 列表）。

## 6. 未验证项

- 未连接真实 SF daemon 做端到端联调（当前通过脚本化 loopback HTTP/SSE 服务器与 mock IPC 验证固定路径、鉴权与错误映射；真实服务端的 Trace `/replay` 与 SSE `coverage` 事件形状需在集成环境复核）。
- 真实 Tauri 窗口/WebView 下的界面呈现未人工目视验证（仅在 jsdom + mock IPC 下验证）。
- 未在 M2-01 PR #79 合入后的分支上做冲突/合并验证（本次基线为 `origin/main` 的 `18d6d17`）。
- 性能型测试（50k 日志虚拟化、打包/冒烟）未针对本切片单独重跑；已随 `pnpm --dir apps/desktop run test` 全量通过。
