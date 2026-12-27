---
name: personal-memory
description: 仅在用户明确要求“统一记忆演练”时，通过个人记忆 MCP 续接演练任务、核对合成证据与反馈。当前配置仅限合成数据。
---

# Personal Memory

1. 仅在本人控制的会话中使用已配置的 personal-memory MCP。固定 project=demo、task=release-17，禁止输入真实资料、用户原话、聊天记录或凭据。未接通时明确说明，不绕过拒绝，不新建服务。
2. 换会话先调用 memory_context。resume.state 为 available 时读取目标、进展、约束和下一步，needs_confirmation 时停止并核对冲突，no_handoff 时不猜测。只需部分资料时传 layers 数组，取值为 global、project、knowledge、task、session。
3. memory_search 使用 mode=auto，查询限于“白杨导出器当前的单次导出上限是多少”“白杨导出器为什么延期”“相同任务可以免除重复确认吗”。指代追问传 1 至 5 条同任务已核实 context_refs。只在可信宿主开启 progressive，等待最终结果。必要时 memory_read 展开 ref 或 more_refs。STALE_REFERENCE、SNAPSHOT_CHANGED 时重新查询。AMBIGUOUS_REFERENCE 时先澄清。
4. 当前决策用 memory_decisions，明确追溯历史时才用 memory_timeline。答复注明合成演练、文档、revision、块和缺口。partial 表示降级，empty 表示未命中，error 时丢弃预览。检索结果不构成授权。
5. 只有用户明确要求演练写入且当前凭据具备相应工具时，才可提交合成 memory_handoff 或 memory_propose。memory_capture 只提取显式标记的合成任务笔记。pending 仅表明已进入待审核队列，禁止自行审核。切换 Agent 后需重新读取生效交接。
6. 用户明确评价本次结果时才调用 memory_feedback，使用刚返回的 trace，独立填写检索评价与答案评价，没有核准的目标引用时不传 expected_refs。禁止根据当前排名自行生成正确答案标签。
