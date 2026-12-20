# O3 KR3.4 · 配置漂移门禁（`--base`/`--head` 对比模式）

- **状态**：脚本 + 回归测试 + 文档已交付；**CI 接线未包含在本切片**（治理路径变更按 `AGENTS.md` §4.1 另开独立 PR）
- **关联**：`GOAL-OKR-01` / `O3-KR3.4`
- **规范实现**：[`scripts/check_config_drift.py`](../../scripts/check_config_drift.py)
- **计划命令别名**：[`scripts/verify_config_drift.py`](../../scripts/verify_config_drift.py)（仅转发参数到规范实现）
- **回归测试**：[`tests/test_check_config_drift.py`](../../tests/test_check_config_drift.py)

> 本文档不包含个人绝对路径、账号或凭据。对比模式只读本地 Git 对象库，不联网、不写仓库工作树或索引。

---

## 1. 两种运行模式

| 模式 | 触发方式 | 读取对象 | 既有行为 |
| --- | --- | --- | --- |
| 默认自检 | 不传 `--base`/`--head` | 当前工作树（或已跟踪文件） | 保持不变 |
| 变更前后对比 | 同时传 `--base <sha> --head <sha>` | 两个 commit 的 Git 树与 blob | 本切片新增 |

默认自检继续检查 `apps/*` 的 Dependabot / CODEOWNERS 覆盖、`factory.yaml` 的 `runtime.transportMode` 与单轨 provider 合法性，以及 YAML 中明文 `apiKey` 键。

对比模式只接受 **7–40 位十六进制 commit SHA**（不支持分支名、`HEAD~1` 等 rev 表达式），通过 `git rev-parse --verify <sha>^{commit}` 解析为完整 40 位 commit，再用 `git ls-tree -r -l -z` 与 `git cat-file blob` 读取固定清单内文件。

---

## 2. 固定清单（纳入哈希对比的路径）

清单定义在 `COMPARE_INVENTORY`，按仓库相对 POSIX glob 匹配 commit 树：

| 清单模式 | 类别 | 覆盖内容 |
| --- | --- | --- |
| `.github/workflows/*.yml` / `*.yaml` | `ci-workflow` | CI 与发布工作流 |
| `.github/dependabot.yml` | `governance-config` | 依赖更新覆盖 |
| `.github/CODEOWNERS` | `governance-config` | 评审归属边界 |
| `.harness/skills.json` | `governance-config` | 技能清单与指纹 |
| `apps/*/factory.yaml` / `*.yml` / `agents.yaml` / `agents.yml` | `factory-config` | 软件工厂运行配置、providers/roles 与模型路由映射 |
| `apps/software-factory/schemas/*.json` | `contract-schema` | PA v0.11、回执与规格契约 schema |
| `apps/software-factory/src/config/loader.ts` | `config-contract` | 配置校验契约 |
| `apps/software-factory/src/optimization/router.ts` | `gateway-routing` | 网关路由/模型选择实现 |
| `apps/software-factory/src/pa/protocol.ts` | `pa-contract` | PA 契约协议定义 |
| `apps/software-factory/package.json`、`apps/personal-agent/package.json` | `package-manifest` | 包脚本与依赖清单 |

未列入清单的路径（例如 `apps/desktop/**`、普通业务源码）不参与对比，见 §6 残余限制。

---

## 3. 命令与退出码

```bash
# 默认自检（既有行为，CI 当前使用）
python -I -B scripts/check_config_drift.py

# 变更前后对比（文本输出）
python -I -B scripts/check_config_drift.py --base <sha> --head <sha>

# 变更前后对比（机器可读 JSON）
python -I -B scripts/check_config_drift.py --base <sha> --head <sha> --json

# 计划命令别名，行为与规范实现一致
python -I -B scripts/verify_config_drift.py --base <sha> --head <sha>

# 回归测试（含对比模式与变异探针基线）
python -I -B tests/test_check_config_drift.py -v
```

| 退出码 | 含义 | 触发条件 |
| ---: | --- | --- |
| `0` | 通过 | 默认自检无 finding；或对比模式受影响文件清单为空（`conclusion: no-drift`） |
| `1` | 检出漂移 | 默认自检有 finding；或对比模式存在 `changed` / `added` / `removed` 文件（`conclusion: drift`） |
| `2` | 输入/环境错误（fail-closed） | 参数错误、非法或未知 SHA、`--root` 缺失、非 Git 仓库/非仓库根、清单为空、超限文件、非普通 blob 条目、Git 不可用或不可读 |

参数校验：`--base` 与 `--head` 必须成对出现，单独传任一个返回 `usage:base-head-pair`（退出码 2）。

---

## 4. 输出口径

### 4.1 文本输出

无漂移：

```text
config drift compare: ok base=<40-hex> head=<40-hex> files=<N> affected=0
```

有漂移：

```text
config drift compare: drift base=<40-hex> head=<40-hex> files=<N> affected=<M>
- changed: apps/software-factory/factory.yaml (factory-config) sha256 <64-hex> -> <64-hex>
- added: apps/software-factory/schemas/receipt.schema.json (contract-schema) sha256 none -> <64-hex>
- removed: .github/workflows/ci.yml (ci-workflow) sha256 <64-hex> -> none
```

- 受影响文件清单按路径排序，仅列 `status != unchanged` 的条目。
- 每项包含状态（`changed` / `added` / `removed`）、路径、类别、前后 SHA-256（缺失侧为 `none`）。
- 只输出路径、类别、哈希与结论，**不回显文件内容**。

### 4.2 JSON 输出

成功或检出漂移时（退出码 0/1）：

```json
{
  "ok": false,
  "errors": [],
  "findings": [],
  "mode": "compare",
  "base": "<40-hex>",
  "head": "<40-hex>",
  "conclusion": "drift",
  "affected": ["apps/software-factory/factory.yaml"],
  "files": [
    {
      "path": "apps/software-factory/factory.yaml",
      "category": "factory-config",
      "status": "changed",
      "before_sha256": "<64-hex>",
      "after_sha256": "<64-hex>"
    }
  ]
}
```

- `files` 包含清单内全部文件（含 `unchanged`），按路径排序；`before_sha256`/`after_sha256` 在文件不存在于对应 commit 时为 `null`。
- 错误路径（退出码 2）保持既有错误结构：`{"ok": false, "errors": ["<code>"], "findings": []}`。
- 默认模式 JSON 结构保持既有契约：`{"ok": ..., "errors": [...], "findings": [...]}`，不新增字段。

---

## 5. 只读与 fail-closed 约束

- 对比模式只执行 `git rev-parse`、`git ls-tree`、`git cat-file`，并过滤 `GIT_DIR`/`GIT_WORK_TREE`/`GIT_INDEX_FILE` 等重定向环境变量、设置 `GIT_OPTIONAL_LOCKS=0`，不写工作树、索引或对象库。
- 可对比带有未提交改动的脏工作树：哈希取自两个 commit 树，而不是工作树文件。
- 以下输入一律非零退出且不输出疑似内容：
  - `--base`/`--head` 缺失成对参数、非十六进制或长度不在 7–40；
  - SHA 不存在、指向非 commit 对象（例如 tree/blob）；
  - `--root` 不存在、不是 Git 仓库或不是仓库根；
  - 两个 commit 的清单并集为空（`inventory-empty`）；
  - 清单条目不是普通 blob（如符号链接 `120000`、子模块 `160000`）或超过 `MAX_COMPARE_BYTES`（4 MiB）；
  - blob 读取失败或字节数与树记录不一致。

---

## 6. 残余限制

1. **仅哈希变更检测，不含语义判定与审批白名单**：清单内文件只要字节变化即 `drift`，无法区分无害改动与风险改动，也不提供"已批准漂移"豁免机制。
2. **清单是固定子集**：未覆盖 `apps/desktop/**`、所有业务源码、锁文件与未列入的配置文件；新增需纳入的路径必须改脚本清单并走治理评审。
3. **不联网、不取远端**：两个 commit 必须已存在于本地对象库，不执行 `git fetch`；浅克隆中缺失的父提交按未知 commit 失败。
4. **对比模式不解析 YAML/JSON 内容**：只做 Git blob 哈希；配置合法性/契约测试仍由默认自检与各包测试承担。
5. **默认模式与对比模式读取面不同**：默认模式扫描当前工作树/已跟踪文件；对比模式只读取两个 commit 对象。
6. **未接入 CI**：本切片未修改 `.github/workflows/ci.yml`（治理路径独立 PR 规则）。PR 检查若要使用 `--base/--head` 仍需独立治理变更并配合漂移白名单/审批口径。
7. **非 blob/超大文件 fail-closed**：遇到符号链接、子模块或 > 4 MiB 清单文件直接退出 2，不做内容跟踪。
8. **未做签名/来源校验**：只校验本地 Git 对象内容哈希，不验证 commit 签名或远端来源可信度。

---

## 7. CI 接线评估（本切片未改）

现有 `.github/workflows/ci.yml` 的 `repo-governance` 作业运行默认自检与 `tests/test_check_config_drift.py -v`，本切片新增测试位于同一测试文件，会被既有步骤自动覆盖，无需修改 CI。

评估结论：暂不在本切片把 `--base/--head` 接入 PR 检查。

1. 现有漂移门禁对清单内文件**任何合法变更**都会返回退出码 1。直接接入 PR 会让所有触及清单条目的正常 PR 变红；上线前需先定义基线或审批白名单口径，否则会迫使用户绕过门禁。
2. `.github/workflows/ci.yml` 属于治理路径，按 `AGENTS.md` §4.1 须与业务功能分开走独立治理 PR 评审。
3. 后续治理 PR 可基于 `github.base_ref`/`github.sha`（或 PR base/head SHA）调用 `python -I -B scripts/check_config_drift.py --base <base-sha> --head <head-sha> --json`，并明确漂移失败是否阻断、如何登记已批准变更；本切片只提供已验证的只读脚本、测试与输出契约。
