const labels = new Map(Object.entries({
  intake: "受理", plan: "方案设计", build: "开发", verify: "验证", repair: "修复", gate: "验收",
  review: "评审", planner: "方案设计", builder: "开发与修复", reviewer: "独立评审",
  paused_for_approval: "待审批", waiting_inputs: "等候输入", blocked_red_gate: "红灯阻止执行",
  failed_scope_violation: "变更超出范围", failed_exhausted: "修复次数已用尽", failed_error: "执行出错",
  running: "执行中", passed: "通过", failed: "失败", cancelled: "已取消", unknown: "待核实",
  pending: "待处理", delivered: "已交付", live: "已生效", waiting: "等待中", blocked: "已阻塞",
  waiting_human: "待人工验收", waived: "人工豁免", exempt: "无页面变更", approved: "已批准",
  approval_required: "待审批", needs_reconciliation: "待对账", run_failed: "运行失败", circuit_open: "执行器熔断",
  blocked_wait: "等待超时", watchdog_stall: "进度异常",
  critical: "严重", warning: "注意", info: "提示", skipped: "已跳过", succeeded: "已完成",
  "local-codex": "Codex", "local-claude": "Claude Code", "local-agy": "agy",
  "local-claude-build": "Claude Code", "local-claude-plan": "Claude Code",
  "local-agy-build": "agy", "local-agy-review": "agy", "gemini-4-neon-high": "Gemini 4 Neon High",
  "feature-dev": "需求开发", bugfix: "缺陷修复", release: "发布检查",
  "session.created": "已创建任务", "session.approved": "审批通过", "session.rejected": "审批驳回",
  "session.paused": "任务暂停", "session.cancelled": "已取消任务", "session.completed": "运行结束",
  "session.signal": "收到外部回执", "session.failed": "任务失败", "agent.output": "执行输出",
  "decision.completed": "决策完成", "review.completed": "评审结束", "check.completed": "检查完成",
  "run.created": "创建运行", "run.started": "开始运行", "run.completed": "运行结束",
  "stage.started": "阶段开始", "stage.completed": "阶段结束", "stage.passed": "阶段通过", "stage.failed": "阶段失败",
  "dispatch.queued": "等待派单", "dispatch.selected": "已选择执行器", "dispatch.sent": "已派单",
  "dispatch.retry": "重新派单", "dispatch.blocked": "派单受阻", "receipt.written": "回执已记录",
  "agent.started": "开始执行", "agent.completed": "执行结束", "tool.started": "调用工具", "tool.completed": "工具返回结果",
  "wait.started": "开始等待", "gate.awaiting_review": "等待评审", "gate.waiting": "等待检查",
  "stage.changed": "切换阶段", "provider.invoked": "执行器已响应",
}));

export const label = value => labels.get(value) ?? value ?? "待核实";

export function taskName(specs, run) {
  const matches = specs.filter(s => s.id === run.specId && (!run.projectId || s.projectId === run.projectId));
  return (matches.length === 1 && matches[0].title?.trim()) || run.specId || "未命名工单";
}

export function eventTitle({ type, payload: p = {} }) {
  if (type === "stage.changed" && p.stage) return "进入" + label(p.stage) + "阶段";
  if (type === "check.completed" && p.totalCount != null)
    return `检查通过 ${p.passedCount}/${p.totalCount}${p.scopePassed === false ? " · 变更超出范围" : ""}`;
  if (type === "review.completed" && typeof p.approved === "boolean")
    return p.approved ? "评审通过" : "评审未通过";
  if (type === "provider.invoked" && p.providerId)
    return [label(p.providerId), p.stage && label(p.stage), p.fallbackIndex > 0 && "备用执行器"].filter(Boolean).join(" · ");
  return [label(type), p.status && label(p.status)].filter(Boolean).join(" · ");
}

// Agent streams can contain JSON lines with tool calls interleaved with the final message.
export function outputSummary(raw) {
  let line = "";
  for (const part of raw.split(/\r?\n/)) {
    const text = part.trim();
    if (!text || text.startsWith("```")) continue;
    if (!text.startsWith("{") && !text.startsWith("[")) {
      if (!line && !/^["}\]]/.test(text)) line = text;
      continue;
    }
    try {
      const data = JSON.parse(text);
      const message = data.summary || (data.item?.type === "agent_message" && data.item.text) || data.result || data.response;
      if (typeof message === "string" && message.trim()) {
        const value = message.trim();
        if (value.startsWith("{")) {
          const inner = JSON.parse(value);
          if (typeof inner.summary === "string") line = inner.summary;
        } else line = value;
      }
    } catch { /* Partial events stay available in the raw output. */ }
  }
  return line.length > 160 ? line.slice(0, 159) + "…" : line;
}

export function failureSummary(error) {
  const text = String(error || "").trim();
  if (/Exceeded maxTotalMinutes/.test(text)) return "已超出任务总时限";
  if (/Run inputs, permissions or Git base changed/.test(text)) return "输入、权限或代码基线已变化，请重新规划";
  const cli = text.match(/^Local CLI provider '([^']+)'/);
  if (cli) {
    const reason = /timed out/.test(text) ? "响应超时"
      : /permission denied/.test(text) ? "未取得所需权限"
      : /invalid (JSON|decision|fields)/.test(text) ? "返回格式不符合要求"
      : /missing final copy/.test(text) ? "缺少写作定稿"
      : "执行失败，请查看诊断";
    return label(cli[1]) + " " + reason;
  }
  return text.split("\n")[0].slice(0, 140);
}
