# Personal Memory

独立的本地记忆服务。CLI 和 MCP 共用同一个检索、权限校验和版本回读实现。Skill 告诉 Agent 何时检索、何时补查和如何引用证据。安装不改动其他 Agent 的配置，不创建后台进程，不上传语料。包内仅含合成示例，不包含模型权重。

## 安装与首次使用

在 macOS 或 Linux 使用 Python 3.11+。在源码目录运行 `uv tool install --python 3.11 .`，或将最后的点换成本地 wheel 文件的路径。也可以在独立的虚拟环境中执行 `python -m pip install .`。用 `command -v memory` 获取 MCP 所需的绝对路径。构建离线分发包用 `uv build`，离线安装还需准备依赖。

```sh
umask 077
work="$(mktemp -d)"
home="$work/demo"
memory demo --home "$home"
memory context --home "$home" --project demo --task release-17
memory search '白杨导出器单次上限是多少？' --project demo --task release-17 --home "$home" --mode fast --compact
memory decisions --home "$home" --project demo --task release-17
memory timeline --home "$home" --project demo --task release-17
```

demo 仅创建新目录。当前上限应为 200 条，历史时间线保留被替代的 500 条。用 `memory read "$ref" --home "$home" --project demo --task release-17` 回读命中的完整章节。自己的数据用 `memory import --home "$new_home" < snapshot.json`，字段参考包内 demo.json。导入是一份全量替换，用新目录演练，后续增量更新用 patch。JSON 输入按标准输入传入，避免将敏感查询、笔记放进进程参数。原有 `python pm.py` 命令和标准输入格式继续支持。

## 自动加载、按需补查与进度交接（P7–P12）

在上面的 demo 目录创建完成后，选用已登录的本机 Codex 或 Claude Code。每次 `run` 启动一个新的前台问答会话，标准输入是问题。它会向所选模型发送任务背景、问题和实际读到的片段，请先确认该模型有权处理这些数据。

```sh
printf '%s\n' '现在单次最多能导出多少条？' |
  memory run --agent codex --home "$home" --project demo --task release-17
memory pending --home "$home" --project demo --task release-17
# 按下文的 review 流程核对并批准需要交接的进度后，再由另一端接手。
printf '%s\n' '上次确认了什么，还要核对什么？' |
  memory run --agent claude --home "$home" --project demo --task release-17
```

- 启动时自动带入该范围的有效规则、决策和已批准交接。交接存在冲突时停止。知识按需检索，提问无需指定工具。
- 默认提供同一任务库的只读检索。也可加 `--knowledge /absolute/path/to/trusted-helper`，由操作者选定另一个受信任的程序，以 `helper mcp` 启动。该程序须自行绑定允许访问的知识库、校验权限，只提供 `memory_search` 和 `memory_read`。任务进度仍存入原任务库。
- 单独运行 `memory mcp --home "$home" --project demo --task release-17` 可使用同样的限定范围接口。检索采用 fast 和 compact，默认 6 条，最多 10 条。同一会话再次返回相同片段时，仅列出 `previously_returned_refs`，仍可显式回读。新会话独立计数。
- 成功回答自动生成待审交接，进度取最终回答前 1,600 字符，沿用既有目标和约束。检查 JSON 中的 `handoff`，审核后才可跨会话恢复。报错或快照变化时检查状态，即使已有回答也可能未保存。不要把回答当成实际执行凭证。
- 只对通过该入口启动的会话生效。它不安装全局钩子，也不会替你禁用 Codex 已配置的其他 MCP。需要隔离时使用专用宿主配置和空工作目录。Claude Code 在此入口只启用指定的只读工具。

P8 在限定范围的 MCP 回包中增加 `next_step`。宿主对照用户问题检查事实、日期和适用范围是否齐全，已有充分证据时直接回答。只有关键事实仍缺失、上下文被截断或存在冲突时才定向补查。相同引用、版本和元数据下，已返回的完整连续行也可复用。显式回读始终返回原文。

同一会话连续两次没有新片段或重复回读时，服务建议停止，收到拒绝或会话额度耗尽也提示不要重试。它不会阻断后续独立问题，新的证据会重置计数。停止建议由宿主模型执行，不保证调用次数。使用独立的 `--knowledge` 程序时，需同步升级该程序所调用的 MCP 服务，才能获得上述行为。

P9 在 `memory run --agent codex` 的单次配置中将选定的 `work` 服务标为 `required`。Codex 会在首轮前等待连接。限定范围的 MCP 服务在初始化时声明资料范围和两个只读工具，静态资源列表仍可为空。连接不触发检索，不发送知识正文，是否搜索由模型决定。Claude Code 仍使用原有连接方式，能读取相同的服务说明。

启动前请检查工作库已解锁且服务可用。若必需服务启动失败，Codex 本轮会报错，不能继续无库回答。冷启动耗时计入首轮等待时间。已有进度审核、权限检查和 P8 的补查规则保持不变。

### 对话时间与历史更正（P10）

工作库使用多分片集合（collection）的 `fast` 和 `compact` 检索时，可以按消息记录的本地时间查找。例如“1 月 4 日 09:12 园区接驳车从哪里出发”侧重当时的原文，“园区接驳车最终从哪里出发”侧重更正后的记录。指定完整截止时点时，可写“截至2026年1月4日 09:12”。该形式把同一记录日截止分钟之后的材料排除在外。只给时分时，检索依赖主题词先找到候选。

检索会补充同一分片和来源、前后各最多三条且相距四分钟以内的相关消息。每条保留独立引用，可以核对前后版本。相邻时间和更正词是排序线索，不能证明某条消息必然取代另一条。确认历史结论时仍应核对日期、适用对象和实际授权。模型没在查询中保留时点、来源缺时间、讨论跨分片或跨较长时间时，精确命中和相邻补全都有局限。

### 文档和补查（P11）

集合快速精简检索遇到复盘、手册、修订号等文档线索，且前列已有知识记录时，优先保留原检索顺序。明确提到对话或具体时分时仍会补充对话候选。未命中时分的对话候选排在前八个直接候选之后，再统一精排。引用权限和时间截止条件不变。

`memory run` 使用 Claude Code 时附加一条有条件的查阅建议。若决定查资料，先合并问题并等待结果，只有明确遗漏或冲突才补查。没有新增证据就说明未知。建议不会主动发起检索，也不强行截断工具调用。直接使用 MCP 时，收到第二份及后续有效结果会提示合并已有证据。

### P12 文档与台账

集合使用 `fast` 与 `compact` 时，同一请求并行取得词法候选和台账对象候选，再合并时间、上下文等线索。Base 以一条记录对应一份文档为前提。精简标题保留可唯一识别的名称、编号和章节路径，字段原文仍按所属章节分别引用。Markdown 表格在预算内带回表头。对比不同事项应分别核对记录标题，不能从同名表的其他行推断归属。原文缺少标识或有多个名称时，不猜测对象。

查日报时区分标题日和覆盖日。查原始时间先核对带时分的消息，时间范围起点不能代替事件时间。问初版或更正前的内容时，仍需核对历史版本与后来的修改。补查同一条记录时可在 `context_refs` 传入已返回的引用和缺失字段，截止时点与访问范围校验照常执行。仅对快速精简查询开头的少量查阅用语做归一，日期、否定、对象、引用和版本均保留。重复命中仍受当前快照及权限限制。宿主收到的查阅提示只用于辅助判断，核对完整性后自行决定是否继续。

升级可在独立的 Python 3.11 虚拟环境安装 0.12.0 wheel，先对合成示例验证 CLI、MCP 和 Skill，再把宿主命令切到新环境。无需迁移既有快照。回退时将宿主命令改回旧环境并重新建立会话，旧会话的临时引用不跨环境复用。

## Agent 接入

将以下配置放入宿主支持的 stdio MCP 配置中。替换两个绝对路径，服务固定到该受众的专用快照。不同宿主的配置文件格式可能不同。

```json
{
  "mcpServers": {
    "personal-memory": {
      "command": "/absolute/path/to/memory",
      "args": ["mcp", "--home", "/absolute/path/to/demo"]
    }
  }
}
```

| CLI | MCP | 用法 |
|---|---|---|
| context | memory_context | 加载当前任务、约束和交接 |
| search | memory_search | 检索，支持紧凑摘录 |
| read | memory_read | 以同一版本的 ref 回读证据 |
| decisions | memory_decisions | 当前生效决策 |
| timeline | memory_timeline | 追溯历史与冲突 |
| propose / remember、handoff、capture、feedback | memory_propose、memory_handoff、memory_capture、memory_feedback | 共享服务按凭据开放，写入候选需审核 |

在连接的 Agent 中调用 `memory_search`，或将相同参数交给 CLI。

```sh
echo '{"project":"demo","task":"release-17","query":"白杨导出器单次上限是多少？","mode":"fast","compact":true}' | memory search --home "$home"
```

- 单任务 `--home` 公开五个只读工具。跨索引 `--collection` 只开放 search、read，task 为 collection。共享服务 `--service` 按授权限制项目、任务和受众，客户端还要配置独立的 `--credential`。不要把目录选择权或凭据交给模型。
- 执行 `memory skill` 输出通用 SKILL.md。复制到宿主指定的独立技能目录，例如在空测试项目执行 `mkdir -p .agents/skills/personal-memory && memory skill > .agents/skills/personal-memory/SKILL.md`。保留已有 Skill，避免覆盖。宿主还需提供 MCP 或受限 CLI 和合法的 project、task。只有 Skill 无法连接数据库。应用不会自动拦截对话。
- `memory remember '首轮只导出摘要' --topic export --category decision --origin demo-agent --project demo --task release-17 --home "$home"` 是 propose 的简写。仅进入待审核队列。操作员用 pending 和 review 管理候选，MCP 不提供审批能力。其他写入沿用下文的标准输入 JSON 协议。
- 发现范围不符、版本失效或冲突，按 error 或 gaps 处理。单用户进程可以读取同账号下的其他文件。不要把不受信任的 Agent 放在同一系统账户下。

### 紧凑检索

传 `--compact` 或 `compact=true` 启用从 P4 提取的通用逻辑。已获准的候选章节按关键词稀有度、日期、字段、版本更正和邻近上下文重排。保留来源、版本和 ref，去重后根据问题复杂度分配 1,290 至 2,110 个字符。metrics.excerpt_chars 包含标题、日期和正文，引用、元数据和 JSON 不计入字符上限。紧凑模式仅返回最终结果，不发送未压缩的渐进预览，最多另给三个 more_refs。需要完整依据时回读 ref，常规模式仍恢复整章。

`coverage_date` 只取知识文档开头明确标注的单日覆盖日期，支持“覆盖范围”“覆盖时间”“覆盖区间”和“覆盖 + 日期”。不要把标题日期自动减一天。该信息只用于选择及解释证据，不能替代正文的具体事件日期。没有评分模型时用 fast，其他模式可能返回 partial。下文为源码、模型和运维说明。

## 运行合成示例

在 Linux 或 macOS 的本目录使用 Python 3.11 或以上和 uv。运行目录设在仓库外，依赖与全局解释器隔离。

```bash
umask 077
work="$(mktemp -d)"
uv venv --python 3.11 "$work/venv"
python_bin="$work/venv/bin/python"
uv pip install --python "$python_bin" -r requirements.txt
"$python_bin" pm.py import --home "$work/demo" < demo.json
echo '{"project":"demo","task":"release-17"}' | "$python_bin" pm.py context --home "$work/demo"
echo '{"project":"demo","task":"release-17","query":"相同任务可以免除重复确认吗？","mode":"fast","limit":1}' | "$python_bin" pm.py search --home "$work/demo"
```

最后一条应命中块 b，同时带回 a、c 的批准条件，不带下一节的测试数据。当前决策应为 200 条。500 条只在历史时间线中出现，并标有 `superseded`。演练快照与回归语料相互独立。

### 真实评分与只读 MCP

有本机评分服务时，将 `PM_SOCKET` 设为已验证的私有 Unix Socket 路径。评分端应支持 `POST /v1/systemone`、stateful noul 批量评分和模型名 `liquid`、`nemotron`。已有套接字可串行运行四档。路径仅从启动参数读取，客户端不跟随重定向。以下两个入口分别用于 CLI 查询、由 MCP 客户端启动的 stdio 服务。

```bash
echo '{"project":"demo","task":"release-17","query":"白杨导出器为什么延期？"}' | "$python_bin" pm.py search --home "$work/demo" --socket "$PM_SOCKET"
"$python_bin" pm.py mcp --home "$work/demo" --socket "$PM_SOCKET"
```

在 32 个物理核心的 Linux 主机上，可同时传入 `--model-dir "$PM_MODEL_DIR"` 启用本地多进程推理。该参数允许执行指定目录内的代码，只能指向操作者验证过的离线运行目录。它需要自带 `.venv/bin/python`、SAG2 和 `local_service.fetch_local(name)`，返回可调用的本地模型，接受 state、questions 并返回与本地评分服务一致的结果。仓库不分发模型权重或该运行目录。建议复用同一 MCP 会话，CLI 每次调用都会重新加载。旧模式仍使用 `--socket`。

```bash
"$python_bin" pm.py mcp --home "$work/demo" --model-dir "$PM_MODEL_DIR" --socket "$PM_SOCKET"
```

预期证据链为台账所载的青藤批次校验和评审纪要中的上游字段缺失。MCP 客户端应以解释器为 command，脚本绝对路径和上述参数为 args。未接评分服务时省略 `--socket`，仍可用 fast 和结构化查询。stdio 进程等待客户端握手，不能当成 HTTP 服务。

| 工具 | CLI | 其他输入和行为 |
|---|---|---|
| memory_context | context | 有效规则、当前决策及交接，含 resume 续接状态 |
| memory_decisions | decisions | 排除已被替代的决策 |
| memory_timeline | timeline | 事件、交接与历史决策，按时间降序 |
| memory_search | search | 必填 query，可指定 mode、limit、progressive 和 context_refs |
| memory_read | read | 必填 ref，回读引用对应的完整章节或记录 |

所有工具必填 project 和 task，额外参数会被拒绝。只有可信操作者能通过独立 CLI 执行 import。MCP 不提供导入、删除和授权工具。技能说明在 [skill/SKILL.md](skill/SKILL.md)，安装 Skill 本身不建立连接。接入前须验证宿主的实际用户、会话、受众和工具路由。

## 上下文指代消解

对“这个 MR”“上次那个方案”等追问，宿主可将同一任务中用户提问之前已经确认的证据 ref 按从旧到新传入 `context_refs`，最多 5 个。只选当前会话和主题的可见材料。宿主负责时间顺序、话题切换和实际用户身份。服务端只接受当前快照中可回读的有效引用。不要传聊天原文或把上次所有候选都当作已确认上下文。

```python
args = dict(project="demo", task="release-17", query="这个 MR 的改动是什么？",
            context_refs=[previous_item["ref"]], mode="recall")
response = await client.call_tool("memory_search", args)
```

没有传引用时，使用当前唯一有效交接的 `focus` 或 `goal` 正文块。推荐写成 `MR !42` 或 `方案《蓝河接入》`。解析只识别有明确结构的对象和少量常见省略问法。已明确给出变更编号时不覆盖。编号被遮盖时，仅把同一变更的提交摘要、改动统计及相关测试词用作检索线索。每个快照都沿用自己的权限和历史隔离规则，旧版、被撤销或冲突的引用返回 STALE_REFERENCE。

- `metrics.resolution` 表示消解方式，`anchor_count` 表示补充线索数量。none 和 explicit 沿用原问。unresolved 表示没有可靠对象，沿用原问搜索，但不能据此断言已确认指代。change_hint 只表示间接线索。
- 遇到多个可能对象，返回 partial 和 AMBIGUOUS_REFERENCE，先请用户区分对象，停止预览和评分。检索线索不构成执行授权。
- 四档中只有补充了线索的查询才增加上下文检索。原问有命中时，每四个位置为原问保留三个，第二个位置优先补充上下文候选，按段落去重。原始命中较少时，每三段最多多取一段，不足三段向上取整。原问没有命中时可用上下文填充。推理和复排仍保留原问题文本。完整缓存与批次缓存按原问和有序引用共同隔离。

## 召回策略

| mode | SAG2 候选段落上限 | D1-3B | Nemotron 8B 复排 | 默认返回章节 |
|---|---:|---|---|---:|
| quick 快查 | 64 | 全部 | 无 | 10 |
| balanced 均衡 | 64 | 全部 | 前 16 章 | 10 |
| wide 广查 | 256 | 全部 | 无 | 20 |
| recall 高召回（默认） | 256 | 全部 | 前 32 章 | 10 |
| auto 自动选择（显式启用） | 256 | 64、128、256 分段评分 | 无、前 16 或前 32 章 | 10 |

在 `memory_search` 或 CLI 查询中传 `"mode":"auto"` 启用，省略 mode 仍走 recall。Auto 沿用 recall 的词法候选和稀疏扩展。路由只检查当前可见的证据，不读取答案标签。

- 每到一个检查点，先恢复父章节、检查可能的更正和跨章节补充，按实际返回条数和字符上限检查前十条。已解析的 MR、会议或文档必须在返回证据中找到对应对象。逐子句核对关键词，单章覆盖半数或跨章覆盖三分之二即可进入排序判断。多子句中单章至少命中两个词时，该章门槛放宽至 40%。短中文子句遇到分词歧义时，最多允许一处用同章的两个不同且不重叠的双字片段作补充。多子句检索中，词法前三与模型前十有交集时可进入精排。仅靠片段匹配不能直出 quick。这是启发式判断，不保证答案正确。
- 前三条证据支持充分、D1 分数有区分、词法与模型排名一致时可在 64 段走 quick。多问句和对象明确的追问都能提前结束。时效性问题避免仅按排名提前结束。证据已有支持、排序仍需确认时用 balanced，调用一次 8B 精排前 16 章。稀疏候选、冲突和未确认指代按 recall 处理。
- 需要更多证据时，只给新增段落评分。128 段时核对上一阶段的前三章，至少保留两章且证据充分时可用 wide 的排名融合或 balanced 的精排策略结束。仍不充分则继续到 256 段，必要时一次精排前 32 章。没有改变固定档位、模型批次或进程调度。
- `metrics.mode` 为 auto，`selected_mode` 是采用的排序策略，`checkpoint` 是结束时的候选上限。128 段使用的是内部中间结果，不能等同于单独调用同名固定档位。`checkpoints` 记录各阶段与判断原因，`route_reason` 记录最终原因。`candidates` 是词法候选数，`scored_candidates` 是实际采用的 D1 候选数，含复用。整条缓存命中不重跑检查点，保留最终策略和上限，评分数为零。可通过 `benchmark.py --mode auto` 验证，`--mode all` 沿用原有范围。

先按快照别名补充最多 8 个词，不递归。高召回档首轮仅命中 1–9 个段落时，使用 SAG2 从原始命中等权提取最多 20 个扩展词，补查一次，补到最多 10 段。保留原始命中。空匹配不进行无依据的扩展。

本地并行模式每批 4 段，D1 使用 8 进程 × 4 线程。按 D1 得分全局排序，每个父章节只取分数最高的一段作为代表。均衡档的 8B 使用 4 进程 × 8 线程，高召回档使用 8 进程 × 4 线程。两个模型按名次等权融合，公式为 `1/(10+liquid_rank) + 1/(10+nemotron_rank)`，同分沿用 D1 顺序。未复排的其余章节继续保留。score 为 D1 原分，rrf 为融合分。进程组按需启动，同会话内同一时间只执行一个评分阶段，关闭时回收。每个阶段超时 180 秒，包含排队与加载时间。每个会话独占进程组，不建议同时开启多个模型会话。

四档模型评分成功后，在同一可见快照内整理最终证据，不增加模型批次。渐进预览仍为临时结果。模型原分和名次保留，补充检索得到的未打分证据不填模型分。

- wide 在原本能放入预算的前 20 章内，用前 64 段的 D1 前 10 章与全量 D1 章序做等权倒数排名融合，分母为 10 加各自排名。按父章节匹配，缺席一路时该路贡献为零。recall 先保留模型前 8 章，把尚未出现的词法候选前两个不同父章节提前，重复位置沿用模型顺序。
- 对前 5 条中的 event，检查同一来源一天内有更正、撤回或补充信号的后续事件。相同编号或书名是关联线索。缺少明确标识时，仅允许 15 分钟内紧邻、有回指且有共同用语的记录。每次最多把一条相关更新排在原文之前，保留原文引用。识别到历史时点问法时跳过这一步。关联仅供对照，不推断替代关系，不改变时间线、冲突或授权。带章节标题的后续事件不自动拼接。
- 多问句知识查询拆出各段关键词，检查前 5 章是否覆盖，最多补排两个匹配章节。wide 仅在返回窗口内重排。其他档有空余位置时，优先补入同时匹配缺项与另一子句的章节，至少覆盖三个不同关键词。对仍缺少的长子句也可单独词法查找，要求同章逐词命中至少三个关键词。指代已展开、明确编号、文档名或历史时点查询均不额外引入新章。非缓存结果的 related 和 coverage 分别统计事件补排和多段补排次数，不能据此断言答案正确。

兼容显式指定的旧模式。fast 仅用 BM25 取 64 段，standard 用 D1 评前 16 段，deep 用 Nemotron 按每轮 64 段、10 个种子、20 个扩展词做最多两轮扩展。deep 保留最终轮和前几轮命中。standard 和 deep 评分预算分别为 20 秒和 120 秒。

按章节去重，显式 limit 可选 1–32。正文和标题合计最多 24,000 字符。未展开的候选保留在 `more_refs`，可按引用继续读取。证据不足时继续沿已证实的实体检索。metrics 中 `elapsed_ms` 是服务端查询总耗时，`lexical_ms` 是词法阶段，`liquid_ms`、`nemotron_ms` 是对应的评分阶段，已包含进程启动开销 `startup_ms`。调用端应单独计时以覆盖通信和序列化。

命中不代表事实或授权。缺少评分器或评分失败返回 `partial`，保留可用的词法或 D1 结果。不可把降级结果视作完整评分。空结果为 `empty`。作用域不符、引用失效、索引错误返回 `error`。查询中途替换快照会返回 `SNAPSHOT_CHANGED`，须重新查询。权限拒绝时停止。

## MCP 会话内优化

- 第一次四档查询通过范围校验后，从同一份快照按 SQLite 的规则重建 SAG2 内存倒排索引和父章节映射。每次查询独立创建 query view。快照摘要变化后重建并废弃旧评分。SQLite 继续承担版本校验、权限范围和引用回读。单次 CLI 直接使用 SQLite，避免为一次查询重建索引。
- 使用 `--model-dir` 时，D1 工作进程尝试用 oneDNN 预打包 CPU 上的 BF16 无偏置线性层，并调整本进程的 glibc 临时内存分配。没有更改模型文件、精度、批大小或其他服务的运行环境。缺少相应的 PyTorch 算子时使用原计算路径。预打包额外占用内存，关闭会话时释放。
- Nemotron 8B 仍使用 4 进程 × 8 线程或 8 进程 × 4 线程，每批 4 段，不调整窗口、候选顺序、注意力掩码、评分或融合公式。在私有 8B 工作进程中复用大块临时内存。当前 PyTorch 2.14 的 Ministral3 SDPA 路径通过 `TRANSFORMERS_SDPA_FORCE_GQA` 直接使用分组查询注意力，避免逐层显式复制键和值。每个进程最多复用 4 个固定问题后缀的分词结果，模板、内容和选项必须一致。状态正文、用户查询及非标准输入始终走原编码路径。未改动权重、系统环境或现有 Unix 套接字服务。
- 新四档在本地模型池的同一 MCP 会话内复用最近 8 个不同的原始问题，按最近使用顺序淘汰。每个问题保留最多 8 种 mode 和 limit 组合的成功完整结果、已验证的 D1 与 Nemotron 整批分数及词法候选。评分键包含模型、进程配置和有序候选 ID，ID 在同一快照内指向唯一原文。快照摘要覆盖别名和所有文档。项目、任务、快照、模型池或进程代次改变时清理查询缓存。不会合并相似问题，不写磁盘。每次仍要检查本地快照和访问范围。源端撤权需先通过发布新快照或移除快照生效。
- `cache_hit=true` 表示完整命中，直接返回最终证据，无预览或推理。只缓存 `ok` 结果，降级或失败时不写入完整结果缓存。相同问题改变条数或档位可继续复用已成功的评分批次。仅使用 Unix 套接字时无法验证模型进程代次，因此只复用 MCP 内存索引。独立 CLI 不跨进程缓存。
- `index_build_ms` 仅在构建会话索引时出现，已计入 `elapsed_ms`。`batches` 统计实际评分批数，`reused_batches` 统计复用的模型批数。`packed_layers` 是 D1 工作进程启动时成功预打包的层数。比较首次查询速度时，确认 `cache_hit=false`、`reused_batches=0` 且没有 `lexical_hit=true`。
- 首次执行耗时包括加载模型和构建索引。常用流程是在同一 MCP 连接先用 quick，确有需要时对完全相同的 query 改用 recall。此前评分的前 64 段可以省去重复计算，后 192 段继续评分，仍对 32 个不同章节复排。

## 渐进式返回

默认保留单次返回。设置 `progressive=true` 后，MCP 客户端还须提供进度令牌。Python MCP SDK 可通过 `progress_callback` 自动提供。进度消息含原始证据，只在受信任的客户端开启，禁止记入通用日志。

```python
import json

async def preview(step, total, message):
    event = json.loads(message)
    if event["provisional"]:
        show_preview(event["stage"], event["items"])  # 由客户端实现，替换上一批预览

response = await client.call_tool(
    "memory_search",
    {"project": "demo", "task": "release-17", "query": "白杨导出器为什么延期？",
     "mode": "recall", "progressive": True},
    progress_callback=preview,
)
final = response.structuredContent
```

每次预览含最多 3 个完整的父章节及引用，且不超过 limit。四档首先发送 `lexical`。超过 64 个候选时，D1 完成前 64 段后发送 `d1_64`。Auto 从 128 段继续扩展时还会发送 `d1_128`，位于原有步骤 2 与 3 之间。需要 8B 复排时，在 D1 全部完成后发送 `d1_full`。预览阶段按需跳过。预览只能用于提前阅读，最终结果以工具返回为准。若权限变化、快照被替换或请求失败，应立即撤下预览。没有进度令牌的客户端仍接收普通最终结果。

CLI 显式开启后逐行输出 JSON，最后一行包含 status。示例使用合成问题。

```bash
echo '{"project":"demo","task":"release-17","query":"白杨导出器为什么延期？","progressive":true}' | "$python_bin" pm.py search --home "$work/demo" --model-dir "$PM_MODEL_DIR"
```

## 跨会话续接

新会话先由宿主确定同一 project、task 和私有目录，再调用 `memory_context`。不自动读取聊天或新建交接，不授予执行权限。首次交接由操作者通过全量快照导入。两个独立进程可从同一个目录恢复已发布的状态。

| resume.state | 宿主行为 |
|---|---|
| available | 读取 fields、交接 ref 及 decisions 引用，结合 items 的生效规则核对下一步 |
| needs_confirmation | 冲突待确认。不要根据其中任一条继续执行，用户明确要求追溯时再读取 timeline |
| no_handoff | 没有当前交接，不从旧记录猜测下一步 |

使用 kind=handoff 的原始正文块保存续接信息。id 为 `goal`、`progress`、`blockers`、`constraints`、`next` 时分别对应目标、进度、阻塞项、限制和下一步。字段可省略，只提取明确提供的内容。未命名的旧交接可通过 ref 阅读。一个任务同时只接受一个有效交接。

### 版本、冲突和撤销

1. 新记录使用新的 id、更晚的 at 及 `supersedes` 指向同类旧记录。合并多条冲突时可传旧 ID 数组。被替代记录只在明确调用 `memory_timeline` 时展示，标记 superseded，不带可打开的 ref。
2. 同一任务中，多份没有明确替代关系的交接都标为 conflict。规则和决策可指定稳定的 `topic`，同类型同 topic 有多条当前记录也按冲突处理。未指定 topic 的规则或决策保持旧版行为。冲突检测基于明确的版本和主题关系，不判断任意自由文本是否矛盾。
3. 当前搜索、上下文、决策查询针对相关冲突返回 partial 和 CONFLICT。冲突正文不进入索引、模型输入、预览或普通回读。时间线可查看冲突内容。删除冲突其中一方不会直接采用另一方。应另发一份已核实的解决记录。
4. 从下一份快照省略文档表示撤销。撤销的原件不再可见，在同一索引的后续版本中禁止重用该 ID，重新获准后用新 ID 导入。索引保留被撤销 ID 的摘要以防回放。撤销当前交接不会恢复旧交接。保留旧版对决策、规则的保护，撤销生效版本时必须同时移除其被替代链，或以新的有效记录明确替代。
5. 新快照发布会使旧引用失效，下次查询时丢弃旧缓存。已交付给客户端的内容、外部原件和备份不在本地撤销范围。旧版格式仍可读，旧索引同时含多条未关联交接时，搜索返回 REINDEX_REQUIRED。请在新目录使用明确的替代关系重建，保留原版索引以供回滚。旧读端不支持 2.1 的索引格式，不要让两个版本共用写入目录。

## 快照与版本

[demo.json](demo.json) 是规范化输入样例。顶层固定 project、task、递增 generation、可选 aliases 以及 documents。每条文档保留稳定 ID、revision、来源、带时区的时间、类型和块序列。level 1–9 是标题，0 或省略为正文。列表、表头及必需条件应在输入阶段保存在同一节内。id 表示原始锚点。每块最多 1,600 字符，每节含标题最多 4,000 字符，超限拒绝导入，避免拆断规则。

每次 import 提交完整快照，最多 500 条文档、4 MiB 输入。相同内容重复导入跳过，变更文档须增加 revision。以 supersedes 明确关联旧交接、旧决策或旧规则，保留旧记录做时间线。删除关联时应一同移除不再有效的旧记录，避免误激活旧规则。导入在私有目录暂存并检查新 SQLite 索引，串行切换。构建失败仍保留旧库。**新快照省略的记录停止可见，所有旧引用随换版失效。** 该演练采用全量重建，尚未实现真实 Drive 增量同步、源 ACL 和备份撤销。数据库文件未做应用层加密。

## 测试与复测

```bash
"$python_bin" -B -m unittest -v
"$python_bin" benchmark.py --mode fast
PM_TEST_SOCKET="$PM_SOCKET" "$python_bin" -B -m unittest -v
"$python_bin" benchmark.py --model-dir "$PM_MODEL_DIR" --socket "$PM_SOCKET"
```

没有 PM_TEST_SOCKET 时跳过真套接字测试。可另设 PM_TEST_MODEL_DIR 指向离线评分运行目录，使两次独立 MCP 会话的续接测试同时覆盖 D1 和 8B、渐进通知及缓存失效。完整回归使用 [recall.json](recall.json) 的 46 条合成记录、12 个问题、22 条必需证据，固定顺序种子 41。complete 是前 K 个结果找全证据的题数，recalled 是命中必需证据的总条数。recall 省略 mode 以检查默认路由。recall 和旧 deep 的 Top10 任一题漏证据即非零退出。只传 --model-dir 时运行四档。模型缺失、超时或降级不得计入模型成绩。样本只用于回归，不代表真实知识库的召回率。

## v3.0 · 多客户端只读服务

原来的 `--home`、默认 recall、四档与 Auto 保持兼容。新增 Linux 常驻进程 `pm.py daemon`，每个客户端通过自己的 stdio MCP 或 CLI 连接同一私有 Unix Socket。Mac 可用 SSH 启动 Linux 上的受限 stdio 命令。服务不监听 TCP，不修改宿主配置。默认只读，额外工具见下文授权配置。

### 信任边界

服务目录和快照目录须为运行用户独占（0700），策略文件、凭据、套接字和数据库为 0600。服务端和客户端都校验 Linux 对端 UID。每个受信启动器使用独立的 32 字节随机凭据，受众以服务端授权表为准。同一受众代表完全相同的资料权限与接收范围，每份快照只含该受众获准看到的记录。不要将不同可见范围的资料放入一份快照。

本实现信任本机执行账户和启动器。能以该用户运行任意命令的程序可直接读取文件，不能用它隔离不受信的同账号进程。没有原始提问人、会话和返回目标绑定的共享设备不得接入私人语料。远程连接应由操作者绑定固定命令，限制可执行路径和参数，禁止在工具参数中指定目录或凭据。服务只识别已发布快照与授权表，无法主动感知外部系统撤权。

### 两个独立客户端的合成演练

在本节示例中使用上文的 Linux 解释器和私有临时目录。演练不需要联网。可在启动 daemon 时追加上文的 `--model-dir` 和 `--socket` 以测试双模型。没有模型时用 context 或 fast 验证通道，模型检索会返回 partial。

```bash
umask 077
root="$(mktemp -d)"
"$python_bin" pm.py import --home "$root/demo" < demo.json
"$python_bin" -IB - "$root" <<'PY'
import hashlib, json, os, sys
from pathlib import Path
root = Path(sys.argv[1])
grants = {}
for name in ("first", "second"):
    key = os.urandom(32)
    with (root / name).open("xb") as f:
        f.write(key)
    grants[hashlib.sha256(key).hexdigest()] = dict(
        home="demo", project="demo", task="release-17", audience="demo-owner")
with (root / "grants.json").open("x") as f:
    json.dump(grants, f)
PY
"$python_bin" pm.py daemon --service "$root" &
broker=$!
while [ ! -S "$root/memory.sock" ]; do kill -0 "$broker" || exit 1; sleep 0.1; done
for name in first second; do
  echo '{"project":"demo","task":"release-17"}' | "$python_bin" pm.py context --service "$root" --credential "$root/$name"
done
```

每个 MCP 宿主分别把解释器设为 command，args 依次为脚本绝对路径、`mcp`、`--service`、服务根目录、`--credential`、为该宿主分配的凭据文件路径。五个工具沿用上文契约。使用 [共享 Skill](skill/personal-memory/SKILL.md) 规范调用，原始 [合成演练 Skill](skill/SKILL.md) 保留其固定范围。验证时分别完成握手、列工具、一次真实查询与一次越界拒绝。结束演练用 `kill -TERM "$broker"` 和 `wait "$broker"` 停止该实例。原独立模式可显式选用，权限失败时不会回落到独立数据库。

### 调度、缓存和失效

- 全部连接共用一套模型池。每轮最多 16 个原始批次，每批 4 个候选。长请求分轮让出队列，新评分阶段最多越过两个队列序号。不会减少候选或改动批次内顺序。最多同时接收 32 个调用，超额拒绝，服务端请求限时 410 秒，模型阶段沿用原有超时。最后一个订阅者断开才取消在途计算。
- 同一授权范围和快照内合并相同的在途请求。订阅者只接收加入后的预览。`metrics.coalesced` 标注共享在途结果，区别于已完成的 `cache_hit`。每个范围继续使用原有内存索引、词法候选、整批分数与完整结果缓存，最多保留 8 个范围，每个范围 8 个精确问题。完整结果只复用成功查询，落在不同上下文、档位或返回数量的结果互不替换。
- 授权表以凭据摘要为键。撤销时原子替换 0600 的 grants.json，移除相应条目。服务在请求、预览及最终交付时校验策略和快照。策略变化清空会话缓存，发布新快照或模型池代次变化后不再命中旧版本。已返回的资料不能追回。只读客户端不能 import，交接沿用已发布的 handoff，未新增自动写入或同步。

## v3.1–3.4 · 增量、接入、审核与反馈

以下操作沿用单个受众、项目和任务的私有目录，默认仍只向 MCP 暴露五个读取工具。仅支持已锁定的 SAG2 0.4.0、SQLite schema 1。先在新私有目录使用 demo.json 演练。没有后台扫描聊天、联网同步资料或修改其他宿主的功能。

### 分层与增量发布

文档可声明 layer。全局规则 global、项目资料 project、知识库 knowledge、任务交接 task 和会话事件 session 都受同一授权范围约束。未标明时由 kind、source 推断。memory_context 不传 layers 时仍返回当前规则、决策和交接，传入层名数组后只加载指定层的有效内容。全局层不会自动跨账号、任务或设备传播，层名也不授予新权限。

```bash
echo '{"project":"demo","task":"release-17","base_generation":2,"upsert":[{"id":"extra","title":"演练补充","kind":"knowledge","revision":1,"source":"docx","at":"2026-01-11T00:00:00Z","blocks":[{"id":"note","text":"补充说明"}]}],"remove":[]}' | "$python_bin" pm.py patch --home "$root/demo"
```

upsert 为完整文档，remove 为明确要撤销的 ID。仅 patch 保留未列出的文档和未变化的有效引用，import 仍为全量替换。版本不符、同 ID 重复、撤销后复用和旧 revision 都会拒绝。沿用原索引文件副本，在私有暂存目录更新改动文档和可见性变化所影响的倒排项，修正位置和统计，检查后原子替换。仍需复制 SQLite、遍历快照并刷新会话缓存，不承诺常数时间更新。单份快照仍有 500 文档限制，每次输入上限 4 MiB。升级时新旧目录分开，不让旧程序编辑新格式。回退前核对撤销和审批记录，不恢复已经失效的授权。

### 宿主接入

Codex、Claude Code 和 agy 使用各自的 stdio 启动器和独立凭据。[宿主使用说明](skill/personal-memory/SKILL.md) 随分发包提供。配对设备的启动器和授权配置由使用者在仓库外单独维护。不能确认原始用户与结果去向时停止。只允许向可信账户下的专用启动器发放凭据。拥有同账户任意命令权限的程序可以绕过应用层隔离。

授权表每条记录可增加 allow 数组，分别授权 handoff、propose、capture、feedback。默认空数组，变更需重新握手以更新工具列表，每次调用仍检查权限。审核、增量发布与质量统计只向本地操作者提供。独立 MCP 仍只读。服务连续空闲约 15 分钟后释放模型池和内存缓存。

### 候选与人工审核

贡献请求包含 project、task 和来源标识 origin。memory_handoff 提交 goal、progress、constraints、next 及可选 blockers。memory_propose 提交 category（experience、decision、preference）、topic 和 text。memory_capture 的 notes 与交接 progress 会逐行提取“已验证经验[topic]：内容”“已确认决策[topic]：内容”“本人偏好[topic]：内容”。topic 限定为短 ASCII 标识。未标记的自由文本不自动变成事实。提交者声称的来源和验证状态需要操作者复核。仅允许合成演练或经单独授权的内容，输入检测不能替代人工筛查。

同范围同内容只创建一个候选。pending 查看待审列表、当前 generation 与候选 ID。review 要求相同 project、task、generation、candidate 和 decision（approve 或 reject）。替代现行交接或同主题结论时必须在 replaces 中明确列齐当前 ID。批准后新版本才可检索，拒绝不改快照，两者都清除待审正文。偏好默认只在本项目任务内生效。审批只改变记忆，不推进外部任务，不赋予执行权限。候选与评价存放在私有目录的 review.sqlite，未作应用层加密。不得跨任务复用已存放记录的目录。

### 效果评估

仅具 feedback 权限的调用者会得到 search 的 trace。memory_feedback 传 trace、retrieval（useful、wrong、missing）、answer（correct、incorrect、unknown）。每个 trace 限原凭据和版本，一次评价可幂等重放。可选 expected_refs 仅使用事先核准的正确段落引用，按父章节去重，多个目标必须全部命中。quality 统计最近至多 10000 次已记录查询的服务端耗时、缓存、各模式、状态、检索和答案评价，并给出 labelled 与 complete 的 Top 3/10 分子。无标签时召回率未知。未评分不能计为正确，反馈不会自动修改排序。检索轨迹保留父章节标识摘要与数字，不保存原始问题、答案或证据正文。

```bash
echo '{"project":"demo","task":"release-17"}' | "$python_bin" pm.py pending --home "$root/demo"
echo '{"project":"demo","task":"release-17"}' | "$python_bin" pm.py quality --home "$root/demo"
```

## v3.5 · 只读跨索引检索

在同一受众、同一项目已经核准的快照集合上使用 `--collection`。不自动发现其他目录，不改变原有单库、服务和客户端配置。清单由操作者在可信目录里指定，每个条目包含 task、documents、passages 和已发布的 corpus_digest（字段名 digest）。各库位于清单同级的 `indexes/<task>/memory.sqlite`。目录及文件须为当前账户独占。读取期间清单或任意库改变时请求失败，重新打开已发布的新清单后才可继续。

```bash
echo '{"project":"demo","task":"collection","query":"发版前要核对哪些记录？","mode":"auto"}' | "$python_bin" pm.py search --collection "$root/indexes.json" --model-dir "$PM_MODEL_DIR"
"$python_bin" pm.py mcp --collection "$root/indexes.json" --model-dir "$PM_MODEL_DIR"
```

- 入口仅提供 search 和 read，task 固定为 collection，project 来自清单内同一项目。支持 fast、原四档和 Auto。客户端不能更换清单。正文从各分区恢复，index_task 给出原始分区，ref 绑定整份清单，不与单库引用混用。清单内文档 ID 必须唯一。不同项目、歧义别名、失效引用、重复来源和未处理的版本冲突将被拒绝。清单摘要用于版本绑定，清单本身必须来自信任的发布者。
- 会话首次检索时，统一构建词法索引。候选来自原问题、分句、显式标识符、稀有实体的关联段落及已传入的上下文。事件时间邻域只在原分区内跟进，使用最多一小时的后续记录，纯提问回声不作为独立证据。分句需要补充证据时检查同文相邻章节。按排名加权合并后沿用原档位预算，在前十条内保留模型前列与互补证据。分数、命中位置、发布时间均不代表最终事实。
- 当前状态问题对相近候选加入有限时间权重，提示废止的候选靠后并标记。明确询问历史时保留语料中的旧口径。支持“截至 2026-01-03”或“截止到2026年1月3日”按已存记录日期过滤，并拒绝晚于截止日的上下文。只有导入时间的材料无法据此还原真实发生时间。结构化撤销或已被替代的内容不通过普通检索恢复。需要追溯原始版本链时仍使用原任务的 timeline。
- 集合内的来源须具有完全相同的授权边界。该入口只用于本机已核准的数据集合，不接入现有多用户网关。合成验证见 test_collection.py。

## v3.6 · 集合检索的上下文补全与自适应精排

沿用只读 `--collection` 入口、原双模型和响应结构。已有单库、网关和四个固定档位的评分预算保持原样。

- 对“昨天那个需求”“之前那个方案”等指代，优先解析显式对象和传入的 `context_refs`。没有前文时从可见记录的标题和前四块寻找具名对象。“昨天”按 UTC+8 自然日，“之前”取最近一个有记录的匹配日，带截止日期时以该日为基准。多个名称返回 `AMBIGUOUS_REFERENCE`，缺少线索返回 `UNRESOLVED_REFERENCE`。记录时间可能只有导入时间。日界线变化会使这类查询的旧缓存失效。
- 通过需求及工单编号、文档引用和链接继续查找其他来源，最多四跳、16 个候选，跳过关联超过 12 份资料的通用标识。无引用的同名标题不能单独发起跳转。关联只表示有引用线索，仍需核查原文。
- 研发术语按本地概念词表匹配中英文近义表达，同一概念每段只计一次，最多补入 16 个候选，与原有多路检索合并。适用于词表覆盖的表达，未引入向量模型。可以通过 `metrics.routes` 的 inferred、semantic、hops 观察命中候选数和关联深度。
- 集合 Auto 仍取至多 256 个候选。默认先用 D1 评估 32 个候选，按证据覆盖、排序一致性和上下文确定是否扩到 64、128 或 256 个。32 个候选后仍需继续时增加 `d1_32` 进度事件。请求超过 10 条时仍从 64 开始。首轮 balanced 精排前 8 条，后续 balanced 为 16 条，recall 为 32 条。只有集合 Auto 使用评分摘要，取标题至多 96 字、正文至多 192 字，包含开头与相关词最密集的窗口。评分可能遗漏长段其他信息，返回和回读仍用完整父章节。按需使用显式 recall 复核。

指代补全会保留推断对象的原始记录作为候选。显式书名引用优先向目标文档查找，并保留下一级引用所在的正文段，避免反向提及、同名资料或首页摘要挤掉引用依据。存在同名文档时仍需核对来源。
