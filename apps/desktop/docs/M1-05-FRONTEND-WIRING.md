# M1-05 前端接线说明

- `src/App.tsx` 直接挂载 `src/layout/ShellWorkbench.tsx`；旧的 `src/ipc/skeleton.ts` 离线桥接层已移除，DTO 类型统一来自 `src/ipc/dto.ts`，IPC 调用统一经由 `src/ipc/client.ts` 的类型化客户端。
- `src/main.tsx` 通过 `createDesktopQueryClient()` 创建唯一的 `QueryClient`，不再内联 `new QueryClient(...)`。项目作用域切换/清空时由 `ShellWorkbench` 调用 `isolateProjectScope()` / `clearScopedProjectCaches()` 清除 scoped 缓存，保留全局缓存。
- 错误呈现统一走 `src/ipc/errors.ts` 的 `presentIpcError()`。`DESKTOP_DB_WAL_UNSUPPORTED` 归类为 `blocked`、`allowsManualRetry: false`，界面只读展示标题、错误码和 fail-closed 说明，不提供自动改写或迁移用户库的操作。
- ESLint 的 `no-restricted-syntax` 规则除拦截字面量/模板字符串回环地址外，还拒绝任何 `fetch` 标识符（覆盖 `const url = ...; fetch(url)`、`const f = fetch; f(url)` 与 `window.fetch`）以及计算属性的 `["fetch"]` 访问。
- 语法级 lint 的残余边界：通过动态计算属性名（例如 `window[key]`，`key` 在运行时拼出 `fetch`）或反射无法在静态阶段证明目标，因而无法可靠拦截；运行时边界仍由 CSP `connect-src ipc: http://ipc.localhost` 与 Tauri Rust IPC 契约保证。
