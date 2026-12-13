# 软件工厂架构与发版门禁

## 1. 单包多子路径契约

`@personal-hq/software-factory` 以单包多子路径方式暴露全部接口，每次发版必须验证以下入口在干净消费方目录均可正常 `import`：

- `@personal-hq/software-factory` / `@personal-hq/software-factory/sdk`：导出 `createFactoryKernel`、`createRemoteFactoryClient`
- `@personal-hq/software-factory/server`：导出 `startFactoryServer`
- `@personal-hq/software-factory/mcp`：导出 `startMcpStdioServer`
- CLI 入口 `sf`（`dist/src/cli.js`）：`sf --help` 返回 `0`

## 2. 打包内容白名单与黑名单

Tarball 必须包含：

- `package/dist/src/cli.js`
- `package/dist/src/kernel/index.js`
- `package/web/index.html`、`package/web/app.js`、`package/web/styles.css`
- `package/LICENSE`、`package/NOTICE`、`package/README.md`

Tarball 严禁包含：

- `runs/` 工作区与日志
- `node_modules/`、`dist/tests/`
- `.env`、`daemon.json`、`agent-hub.json` 或任何本地凭据文件

## 3. 单轨传输模式约束

- `runtime.transportMode: aether-hub` 时，禁止配置 `kind: local-cli` Provider，本机与跨设备执行体统一经由 AetherDesk A2A Hub 路由。
- `runtime.transportMode: local-only` 时，禁止配置 `kind: aether-a2a` Provider，仅直连本机 CLI。
- 守护进程默认仅监听 `127.0.0.1`，写端点必须验证动态 Bearer Token 与同源策略。
