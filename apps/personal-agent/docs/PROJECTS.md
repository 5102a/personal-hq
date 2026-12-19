# 用 PA 和 SF 迭代一个 Git 项目

每个项目声明代码来源、固定版本、写入范围和验收命令。PA 保存需求与证据，SF 在独立工作树执行并评审。普通工程任务到本地补丁即可结束。需要创作或浏览器交付时再接 [跨系统流程](CROSS-SYSTEM.md)。

## 1　准备项目

先按 [运行说明](../README.md#运行) 构建 SF。以下 TypeScript 片段使用 `apps/personal-agent` 为工作目录，运行在受信任的 Node 24 宿主。用私有配置提供绝对路径及完整提交 SHA。只使用获准在本机执行检查的仓库。独立 Git 目录不会隔离恶意代码的系统权限。

```ts
import { snapshotProject } from "./src/project-snapshot.ts";

await snapshotProject(sourceRepo, destination, baseSha);
```

源目录、目标目录均使用绝对路径。目标的父目录须已存在且位于源仓库外。每轮指定新目录，已存在的目录不会被替换。只提取固定提交，不复制未提交改动、远端配置、凭据目录或共享对象库。副本使用 `core.autocrlf=false`，仍遵循仓库的属性规则。子模块、LFS、依赖和跨平台的构建条件需按项目单独验证。

把下列合成示例保存为 `projects.local.json`，替换 SHA、相对目录和检查命令。多个项目直接增加数组项。单工厂可沿用顶层 `factoryId`，多工厂可在每个项目填写 `factoryId` 并省略顶层值。项目 ID 在整个目录内唯一，每项可以声明 `riskLevel`，应与受信任的审批策略一致。旧目录未填写时沿用 green。每个检查都要有独立名称，命令按工作树根目录运行。

```json
{
  "schema": "pa-projects-v1",
  "factoryId": "engineering",
  "callerId": "hq",
  "projects": [{
    "id": "sample",
    "repo": "snapshots/sample",
    "riskLevel": "yellow",
    "baseSha": "1111111111111111111111111111111111111111",
    "guide": "AGENTS.md",
    "allowedPaths": ["src/**", "tests/**"],
    "checks": [
      { "name": "suite", "command": "node --test tests/parser.test.mjs", "timeoutSec": 90 }
    ]
  }]
}
```

## 2　登记并启动受限委托

在 SF 中先登记目录引用的各个工厂，使用 `verify-only`、保留工作树、独立评审和一种传输方式。Windows 使用静默执行器并指定 `PA_PYTHONW`。工程宿主从受控来源读取项目目录和凭据。下面的 `kernel` 使用固定的 SF 状态目录。`tokens` 是每个项目对应的独立随机令牌，令牌轮换时重启宿主。用私有参数传入，避免把整组令牌传给构建进程。

```ts
import { createFactoryKernel } from "../software-factory/dist/src/kernel/index.js";
import { openProjectHost } from "./src/project-host.ts";
import { Store } from "./src/store.ts";

const kernel = createFactoryKernel({ homeDir: sfHome, autoSeedDefaultFactory: false });
// 仅首次登记时调用，已有工厂直接复用。
// kernel.factories.register({ id: "engineering", configPath: factoryFile });
const auth = { SF_PA_PROJECT_TOKENS: JSON.stringify(tokens) };
const host = await openProjectHost(kernel, catalogFile, auth);
const store = new Store(paHome);
```

`catalogFile` 为绝对路径。宿主预检版本，登记并读回配置。已存在的同名项目配置不同会中止。更换基线或检查策略时用新项目 ID 和新副本，旧配置保留供原任务对账。登记不启动构建。

## 3　由 PA 提交，受信宿主确认后才执行

给 PA 子进程设置 `PA_HOME=paHome`、`SF_PA_URL=host.url` 及 `SF_PA_PROJECT_TOKENS`。默认目录为账本目录下的 `software-projects/projects.local.json`，可用 `PA_PROJECTS_FILE=catalogFile` 显式指定。后者只需包含该调用方获准使用的项目。按顺序每次向 `node src/cli.ts` 标准输入写入一行并结束输入。

```jsonl
{"op":"projects"}
{"op":"goal","id":"parser","title":"修复解析器","acceptance":"边界值保留，原测试全过"}
{"op":"task","goalId":"parser","id":"parser-zero","title":"保留数值零"}
{"op":"submit","id":"parser-zero","projectId":"sample","intent":{"goal":"解析器保留显式零值","constraints":["只修改解析器和对应测试"],"acceptance":[{"criterionId":"suite","text":"零值、缺失值分开处理，原测试与新增回归全部通过"}],"deliveryTarget":{"level":"local"}}}
```

`projects` 可离线读取项目 ID、工厂 ID、风险级别、基线和检查名称。`criterionId` 必须覆盖登记的全部检查。需求不能指定仓库路径、执行命令或授权范围。按以下步骤逐单操作，受信宿主先核实目标、修订、检查、路径和授权，再选择已受理的任务快照。

```ts
const approved = store.task("parser-zero");
// 仅在核实该快照后调用。返回 true 表示取得执行权，结果须另行核对。
await host.dispatch(approved);
await host.refresh(approved);
```

PA 用 `{"op":"sync","id":"parser-zero"}` 核对状态和原单证据。失联后先恢复相同的账本、工厂和项目配置，由宿主 `refresh`，PA 再 `sync`。只有受理且尚未领取的委托可派发。同一任务更换工厂、项目或更改验收条件会失败。黄灯任务在 SF 等待授权，宿主派发和检查通过都不代表人工批准。`cancel` 使用原任务 ID。多项目共用一个入口，既有同项目依赖检查仍生效。跨项目依赖由主 Agent 核实上游交付后再授权下游。

## 4　从 Trace 提取改进项

```ts
const report = await host.feedback(store.task("parser-zero"));
store.close();
await host.close();
```

- `coverage=complete` 和 `receipt=matched` 分别表示轨迹完整、原回执匹配。两者应同时核对。构建、评审、修复和重试分别计数。未完成的 Trace 不报告零次失败。
- `receipt_gap` 表示 SF 已通过，PA 仍缺有效回执。核对原版本、文件和回执，修复根因后刷新原单。`owner_unconfirmed` 表示执行归属未确认，先核实原进程和迟到写入。禁止据此自动重派或把原单改为成功。
- 按 `fingerprint` 去重，保留证据序号。用合成数据复现并在责任模块补失败测试，修改后复跑同一测试、原业务验收和新补丁回放。新发现的业务缺陷另开任务，绑定已核实的新基线，保留原单。
- 反馈只生成候选问题，无权自行调整门禁、合并或发布。`completed` 仅确认本地验收，不证明已经上线。

## 首轮观察

两个不同技术栈的仓库分别暴露了 Windows Git 文件模式误报、宿主退出时的开放调用。前者在 SF 修正后用原回执结案。后者保留失联原单，固定迟到补丁后单独修复新发现的空白输入缺陷，用新旧用例一起复验。Windows 的只读版本验证缺少所需隔离支持，失败记录保留。两个最终补丁均从最初的干净基线重新应用、测试并逐文件核对。该结果不覆盖所有技术栈或跨设备故障。
