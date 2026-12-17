import { renderTraceGraph } from "./trace-graph.js";

const goals = {
  verify: "本地验证", inspect: "只读诊断（不作为准出）", develop: "开发（原六阶段会话）",
  review: "核对独立评审证据", acceptance: "验收", delivery: "交付", live: "线上生效",
};
const milestones = {
  review: "独立评审", merge: "合入", artifact: "制品", deployment: "部署",
  acceptance: "验收", delivery: "交付", rollout: "发布阶段", production: "线上核验",
};
const statuses = {
  pending: "未开始", ready: "已就绪", running: "执行中", waiting_input: "等待输入",
  waiting_approval: "等待审批", reconciling: "待核对", blocked: "受阻", failed: "未通过", rolled_back: "已回滚",
  cancelled: "已取消", skipped: "已跳过", succeeded: "成功",
  valid: "有效", stale: "已过期", superseded: "已替换",
  not_requested: "未请求", unknown: "未知", verified: "已验证",
};
const recommendationLabels = {
  COMPILED: "已通过编译", STRUCTURAL_MATCH: "步骤结构匹配", REVISION_REVIEW: "版本差异待审阅",
  SOP_MAPPING: "存在 SOP 映射", WORKFLOW_NOT_BOUND: "未绑定流程", SOP_MISSING: "缺少 SOP",
  HISTORY_SUMMARY_ONLY: "仅有历史摘要", SOURCE_SNAPSHOT_ONLY: "来源仅有快照", SYNTHETIC_REPLAY: "合成回放",
  REPLAY_UNVERIFIED: "回放未验证", REPLAY_MISMATCH: "回放不一致", REPLAY_OVERLAP: "回放样本重叠",
  PARTIAL_WORKFLOW_COVERAGE: "仅匹配部分步骤", WORKFLOW_REPLAY_ONLY: "仅原流程已回放",
  WORKFLOW_INACTIVE: "流程未激活", FACTORY_DISABLED: "工厂已停用", DEFINITION_STALE: "定义已过期",
  INPUT_MISSING: "输入缺失", CAPABILITY_MISSING: "宿主能力缺失", APPROVAL_REQUIRED: "需审批",
};
const describe = codes => codes.map(code => recommendationLabels[code] ?? code).join(" · ");
const decisions = { apply: "适用", not_applicable: "不适用", waiting: "等待条件输入" };
const waiting = status => ["waiting_input", "waiting_approval", "reconciling"].includes(status);
const operation = node => node.op === "session.v1" ? "原六阶段会话 · " + node.pipeline : node.check ?? node.capability ?? "汇合";
const nodeStatus = node => node?.status === "failed" &&
  (node.issue?.code === "ROLLED_BACK" || node.issue?.observed === "rolled_back") ? "rolled_back" : node?.status;
const entries = object => Object.entries(object ?? {}).map(([k, v]) => k + " · " + v).join("，") || "无";
const seconds = ms => (ms / 1000).toLocaleString("zh-CN", { maximumFractionDigits: 2 }) + " 秒";

export function flowGraph(plan, run) {
  const states = new Map(run?.nodes.map(node => [node.nodePath, node]));
  return { spans: plan.nodes.map((node, index) => {
    const state = states.get(node.nodePath);
    const attempt = state?.attempts.at(-1);
    const status = nodeStatus(state);
    return {
      traceId: run?.rootRunId ?? plan.planDigest, spanId: node.nodePath, nodeId: node.nodePath,
      links: node.needs, startSeq: index + 1, seq: index + 1, attempt: attempt?.attempt,
      kind: node.op === "observe" ? "observation" : node.op,
      type: node.op,
      role: [milestones[node.milestone], decisions[node.condition?.decision], node.required && "必验", operation(node)].filter(Boolean).join(" · "),
      status: !run ? "preview" : waiting(status) ? "waiting" : status === "succeeded" ? "passed" : status ?? "unknown",
      reason: waiting(status) ? statuses[status] : state?.issue?.code,
      durationMs: attempt?.activeMs,
    };
  }) };
}

export function flowAliases(plan, issues) {
  const targets = new Map();
  for (const { nodePath } of [...issues, ...plan.nodes]) {
    const [alias, leaf] = nodePath.split("/");
    if (leaf && !targets.has(alias)) targets.set(alias, nodePath);
  }
  return targets;
}

export function flowProgress(run) {
  const states = new Map(run.nodes.map(node => [node.nodePath, node]));
  return run.plan.nodes.map(node => {
    const state = states.get(node.nodePath);
    const attempt = state?.attempts.at(-1);
    const current = state?.status === "running" || waiting(state?.status) || state?.status === "ready";
    const sessionStatus = state?.issue?.code === "SESSION_RUNNING" ? "running" : state?.issue?.code === "SESSION_CANCEL_PENDING" ?
      "reconciling" : attempt?.status ?? state?.status;
    return {
      path: node.nodePath, status: nodeStatus(state), milestone: milestones[node.milestone],
      current, evidenceRef: state?.evidenceRef ?? attempt?.evidenceRef, validity: state?.validity,
      sessionId: node.op === "session.v1" ? attempt?.sessionId : undefined, sessionStatus,
    };
  });
}

export function firstFailure(run) {
  return run.nodes.flatMap(node => node.attempts.filter(a => a.status === "failed")
    .map(attempt => ({ ...attempt, nodePath: node.nodePath })))
    .sort((a, b) => Date.parse(a.finishedAt ?? a.startedAt) - Date.parse(b.finishedAt ?? b.startedAt))[0];
}

const checkpointStages = [
  ["development", "开发前", "范围、Spec、验收标准、前置依赖"],
  ["merge", "合码前", "实际改动、验收、候选提交"],
  ["release", "上线前", "制品、环境、灰度、回滚"],
];
const checkpointLabels = {
  pending: "待人工决策", approved: "已批准", completed: "已确认完成",
  rejected: "已拒绝", expired: "已过期", invalidated: "已失效",
};

const checkpointReasons = {
  ADR_NO_MATCHING_ADR: "没有匹配的决策规则", ADR_LOW_CONFIDENCE: "裁判置信度不足",
  ADR_AGENT_UNAVAILABLE: "裁判不可用", ADR_AGENT_REVIEW_REQUIRED: "裁判需要复核",
  ADR_VERSION_MISMATCH: "规则版本不一致", ADR_CONFLICT: "规则冲突", ADR_HUMAN_REQUIRED: "需人工决策",
  ADR_MANUAL_RULE_REQUIRED: "需人工确认规则", ADR_EXCEPTION_INVALID: "例外决定无效",
  ADR_HUMAN_REJECTED: "人工已拒绝", ADR_DENIED: "规则拒绝", ADR_DENIED_CONFLICT: "冲突规则中包含拒绝项",
};

export function checkpointMarkup(records, esc, fmtTime) {
  if (!records.length) return "";
  let pending = 0, exceptions = 0;
  const priority = record => Object.values(record.current).some(item => item?.status === "pending")
    ? 0 : record.exceptions.length ? 1 : 2;
  const rows = [...records].sort((a, b) => priority(a) - priority(b)).map(record => {
    const progress = [];
    exceptions += record.exceptions.length;
    const stages = checkpointStages.map(([stage, name, materials]) => {
      const item = record.current[stage];
      const status = item?.status;
      if (status === "pending") pending++;
      const tone = status === "completed" ? "ok" : status === "approved" ? "info" :
        status === "pending" ? "warn" : status ? "err" : "muted";
      const label = item ? esc(checkpointLabels[status] ?? "未知") : "待准备";
      if (item) progress.push(`<span class="pill pill-${tone}">${name} · ${label}</span>`);
      const dates = item ? [["申请", item.requestedAt], ["决策", item.decidedAt], ["有效期至", item.expiresAt],
        ["确认完成", item.completedAt]].filter(([, date]) => date) : [];
      return `<li class="stack">
        <div class="delivery-title"><strong>${name}</strong>
          <span class="pill pill-${tone}">${label}</span></div>
        <span class="meta-text">${materials}</span>
        ${item ? `<p>${esc(item.summary)}</p>
          <span class="meta-text">${dates.map(([label, date]) => label + " " + esc(fmtTime(date))).join(" · ")}</span>
          <details><summary>材料摘要值</summary><code>${esc(item.subjectDigest)}</code></details>` : ""}
      </li>`;
    }).join("");
    return `<details class="flow-checkpoint">
      <summary><strong>${esc(record.requirementId)}</strong> · 周期 ${esc(record.cycleId)}
        ${progress.join("")}
        ${record.exceptions.length ? `<span class="pill pill-warn">${record.exceptions.length} 组例外</span>` : ""}
        <span class="meta-text">人工干预 ${esc(record.interventionCount)} 次</span>
      </summary>
      <ol class="flow-checkpoint-stages">${stages}</ol>
      ${record.exceptions.map(item => `<p class="flow-issue">
        ${esc(checkpointReasons[item.reason] ?? "例外")} · ${esc(item.reason)}　${esc(item.nodes.join("、"))}</p>`).join("")}
    </details>`;
  });
  return `<div class="card-header"><h3>需求审批进度 · ${records.length} 项</h3>
    <span class="meta-text">固定关口 ${pending} 项待人工决策 · ${exceptions} 组例外</span></div>
    <div class="card-body stack"><p class="meta-text">此处只读。三个关口由受信宿主核验人工决策，其余节点自动判断。</p>
      ${rows.join("")}</div>`;
}

export function createFlowBoard({ api, esc, fmtTime, canWrite, openSession }) {
  const get = url => api("GET", url, undefined, { sendAuthOnGet: true });
  const el = id => document.getElementById("flow-" + id);
  const project = el("project"), notice = el("notice"), list = el("list"), detail = el("detail");
  const views = document.querySelectorAll("[data-flow-view]");
  const checkpoints = el("checkpoints");
  let checkpointTicket = 0;
  let factoryId, projectId, selected, selectedNode, revisionSeen, timer;
  let writing = false;
  let view = "flows", epoch = 0;
  const base = () => `/api/v2/factories/${encodeURIComponent(factoryId)}/projects/${encodeURIComponent(project.value)}`;
  const active = () => document.getElementById("panel-flows").classList.contains("active");
  const runUrl = id => base() + "/flow-runs/" + encodeURIComponent(id);
  const sameScope = record => record.factoryId === factoryId && record.projectId === project.value;
  const fields = pairs => `<dl class="delivery-fields">${pairs.map(([label, value]) =>
    `<div><dt>${esc(label)}</dt><dd>${esc(value ?? "未记录")}</dd></div>`).join("")}</dl>`;
  const pill = status => {
    const tone = status === "succeeded" ? "ok" : ["failed", "rolled_back"].includes(status) ? "err" : waiting(status) ? "warn"
      : status === "running" ? "info" : "muted";
    return `<span class="pill pill-${tone}">${esc(statuses[status] ?? status)}</span>`;
  };
  const key = item => item.rootRunId ?? item.ref;
  const note = (message = "", error = false) => {
    notice.classList.toggle("error-text", error);
    notice.textContent = message;
  };

  async function loadCheckpoints(ticket) {
    try {
      const data = await get(base() + "/checkpoints");
      if (ticket !== checkpointTicket) return;
      if (data.checkpoints.some(record => !sameScope(record))) throw new Error("Checkpoint scope mismatch");
      checkpoints.innerHTML = checkpointMarkup(data.checkpoints, esc, fmtTime);
      checkpoints.hidden = !data.checkpoints.length;
    } catch {
      if (ticket !== checkpointTicket) return;
      checkpoints.innerHTML = '<p class="card-body error-text">暂时无法读取审批进度，请刷新。</p>';
      checkpoints.hidden = false;
    }
  }

  function clear() {
    epoch++;
    checkpointTicket++;
    if (checkpoints) {
      checkpoints.hidden = true;
      checkpoints.replaceChildren();
    }
    clearTimeout(timer);
    detail.replaceChildren();
    list.replaceChildren();
    el("count").textContent = "0";
    note();
  }

  function reset(id) {
    clear();
    if (id !== factoryId) projectId = selected = selectedNode = undefined;
    factoryId = id;
    project.replaceChildren();
    project.disabled = el("refresh").disabled = true;
    note(id ? "正在读取项目…" : "请先选择工厂。");
  }

  function setProjects(projects) {
    project.replaceChildren(...projects.map(p => new Option(p.name + " · " + p.id, p.id)));
    if (projects.some(item => item.id === projectId)) project.value = projectId;
    if (projectId !== project.value) selected = selectedNode = undefined;
    projectId = project.value;
    project.disabled = el("refresh").disabled = !projects.length;
    if (active()) void load();
  }

  function showView(name, id, warning, draft) {
    view = name;
    selected = id;
    selectedNode = undefined;
    for (const button of views) button.setAttribute("aria-pressed", String(button.dataset.flowView === view));
    el("heading").textContent = view === "flows" ? "可复用流水线" : view === "recommend" ? "推荐结果" : "运行记录";
    return load(warning, draft);
  }

  async function load(warning, draft) {
    clear();
    if (!factoryId || !project.value) return note("请先选择工厂并登记项目。");
    const ticket = epoch;
    if (checkpoints) void loadCheckpoints(checkpointTicket);
    note("正在读取…");
    try {
      const result = await get(base() + "/" + (view === "recommend" ? "flows" : view));
      if (ticket !== epoch) return;
      if (view === "recommend") {
        note();
        return showRecommendations(result.flows);
      }
      const catalog = view === "flows";
      const records = catalog ? result.flows : result.runs;
      if (!catalog && records.some(run => !sameScope(run))) throw new Error("运行与当前项目不匹配。");
      note(warning, !!warning);
      if (!records.length) {
        detail.textContent = catalog ? "此项目尚未登记组合流水线。" : "此项目还没有运行记录。";
        return;
      }
      el("count").textContent = String(records.length);
      list.innerHTML = records.map(item => `<button type="button" data-record="${esc(key(item))}">
        ${catalog ? `<strong>${esc(item.ref)}</strong><span class="meta-text">${item.definition.level === "entry" ? "入口" : "子流程"} · ${item.definition.nodes.length} 个节点</span>`
          : `<span class="delivery-title"><strong>${esc(item.plan.request.requirementId)}</strong>${pill(item.status)}</span>
            <span>${esc(item.plan.request.ref)}</span>
            <span class="meta-text">${esc(fmtTime(item.updatedAt))} · ${esc(item.rootRunId.slice(0, 13))}</span>`}
        </button>`).join("");
      const buttons = list.querySelectorAll("button");
      const choose = (index, message, values) => {
        const record = records[index];
        clearTimeout(timer);
        epoch++;
        note(message, !!message);
        detail.replaceChildren();
        if (selected !== key(record)) selectedNode = undefined;
        selected = key(record);
        revisionSeen = record.revision;
        buttons.forEach((button, i) => button.setAttribute("aria-current", String(i === index)));
        if (catalog) showDefinition(record, records, values);
        else void showRun(record);
      };
      buttons.forEach((button, i) => { button.onclick = () => choose(i); });
      const index = selected ? records.findIndex(record => key(record) === selected) : 0;
      if (index === -1) return note("已选记录不可用，请从列表中重新选择。", true);
      choose(index, warning, draft);
    } catch (error) {
      if (ticket === epoch) note(error.message, true);
    }
  }

  async function mutate(button, url, body) {
    if (writing) return;
    writing = true;
    const ticket = epoch;
    clearTimeout(timer);
    button.disabled = true;
    note("正在提交请求…");
    let run;
    try {
      run = await api("POST", url, { ...body, requestId: crypto.randomUUID() });
      if (ticket !== epoch) return;
      if (!sameScope(run)) throw new Error("响应与当前项目不匹配。");
    } catch (error) {
      if (ticket !== epoch) return;
      return showView("flow-runs", view === "flow-runs" ? selected : undefined,
        error.message + " 请核对运行记录，未自动重试。");
    } finally {
      writing = false;
    }
    await showView("flow-runs", run.rootRunId);
  }

  function queryForm(inputs, draft = {}, recommend = false) {
    const ports = inputs.map(([name, type]) => `<label class="form-field">${esc(name)} · ${esc(type)}
      <input name="input.${esc(name)}" value="${esc(draft.inputs?.[name] ?? "")}" placeholder="非敏感引用标识"></label>`).join("");
    return `<form class="stack" autocomplete="off">
      <h4>${recommend ? "按目标查找组合" : "编排预览"}</h4>
      <div class="flow-inputs">
        <label class="form-field">需求 ID<input name="requirementId" required value="${esc(draft.requirementId ?? "")}"></label>
        <label class="form-field">目标<select name="goal">${Object.entries(goals).map(([id, label]) =>
          `<option value="${id}" ${draft.goal === id ? "selected" : ""}>${label}</option>`).join("")}</select></label>
        <label class="form-field">工单 ID（开发必填）<input name="specId" value="${esc(draft.specId ?? "")}" ${draft.goal === "develop" ? "required" : ""}></label>
        ${recommend ? '<label class="form-field">流程版本（可选）<input name="workflowVersion" placeholder="默认使用已激活版本"></label>' : ports}
      </div>
      ${recommend && ports ? `<details><summary>按需填写输入引用</summary><div class="flow-inputs">${ports}</div></details>` : ""}
      <div class="action-group"><button class="btn btn-primary" type="submit" ${canWrite ? "" : "disabled"}>${recommend ? "查询推荐" : "预览依赖图"}</button>
        <span class="meta-text">${!canWrite ? "当前连接仅可查看记录。" : recommend ?
          "仅对比已登记版本，不会启动任务或激活流程。" : "预览不会启动任务或申请审批。"}</span></div>
    </form>`;
  }

  function readForm(form, inputs) {
    const data = new FormData(form);
    const provided = inputs.map(([name]) => [name, data.get("input." + name).trim()]).filter(([, v]) => v);
    return {
      goal: data.get("goal"), requirementId: data.get("requirementId").trim(),
      specId: data.get("specId").trim() || undefined,
      inputs: provided.length ? Object.fromEntries(provided) : undefined,
    };
  }

  function showRecommendations(records) {
    const ports = new Map();
    for (const { definition } of records) {
      for (const [name, type] of Object.entries(definition.inputs ?? {})) {
        ports.set(name, ports.has(name) && ports.get(name) !== type ? "依定义而定" : type);
      }
    }
    const inputs = [...ports];
    detail.innerHTML = queryForm(inputs, {}, true) + '<div id="flow-recommendation" class="stack"></div>';
    const form = detail.querySelector("form");
    const target = el("recommendation");
    function resetResults() {
      epoch++;
      list.innerHTML = '<p class="card-body meta-text">填写需求和目标后，点击「查询推荐」。</p>';
      el("count").textContent = "0";
      target.replaceChildren();
      note();
    }
    resetResults();
    form.oninput = () => {
      form.elements.specId.required = form.elements.goal.value === "develop";
      resetResults();
    };
    form.onsubmit = async event => {
      event.preventDefault();
      resetResults();
      const ticket = epoch;
      const request = readForm(form, inputs);
      const workflowVersion = form.elements.workflowVersion.value.trim() || undefined;
      note("正在比对已登记的组合…");
      try {
        const { recommendations } = await api("POST", base() + "/flows/recommend", { ...request, workflowVersion });
        if (ticket !== epoch) return;
        note();
        const labels = { candidate: "待审阅", blocked: "受阻", retired: "已退役" };
        const replay = { matched: "一致", mismatch: "不一致", unverified: "未验证" };
        el("count").textContent = String(recommendations.length);
        list.innerHTML = recommendations.map(row => `<button type="button">
          <strong>${esc(row.ref)}</strong><span>${esc(labels[row.status])} · ${esc(row.gaps.length)} 项缺口</span>
          <span class="meta-text">步骤匹配 ${esc(row.matchedSteps)} / ${esc(row.totalSteps)}</span></button>`).join("");
        target.textContent = recommendations.length ? "选择一项查看依据。流程回放仅用于参考，组合仍需独立验证。" : "没有可供比较的已登记版本。";
        const buttons = list.querySelectorAll("button");
        buttons.forEach((button, index) => {
          button.onclick = () => {
            const row = recommendations[index];
            const { impact, workflowChanges } = row;
            buttons.forEach((b, i) => b.setAttribute("aria-current", String(i === index)));
            target.innerHTML = `<h4>${esc(row.ref)} · ${esc(labels[row.status])}</h4>
              ${fields([["必验节点", row.planDigest ? row.nodeCount : "未编译"], ["步骤匹配", row.matchedSteps + " / " + row.totalSteps],
                ["流程版本", row.workflowVersion ? row.workflowVersion + (row.workflowActive ? " · 已激活" : " · 未激活") : "未绑定"],
                ["原流程回放", replay[row.replay] + " · " + row.replayCases + " 例"],
                ["SOP 来源", row.sopSources], ["历史来源", row.historySources]])}
              <p>依据　${esc(describe(row.reasons) || "未记录")}</p>
              <p class="delivery-wait">缺口　${esc(describe(row.gaps) || "未发现")}</p>
              ${impact ? `<details><summary>相较 ${esc(impact.from)} 的版本差异</summary>${diffFields(impact)}</details>` : ""}
              ${workflowChanges ? fields([["流程新增", workflowChanges.added], ["移除", workflowChanges.removed],
                ["变更", workflowChanges.changed], ["回放变更", workflowChanges.replayChanged],
                ["来源变化", workflowChanges.sourcesChanged ? "是" : "否"], ["流水线变化", workflowChanges.pipelineChanged ? "是" : "否"]]) : ""}
              <details><summary>版本与计划摘要</summary>${fields([["定义", row.digest], ["计划", row.planDigest],
                ...Object.entries(row.resolvedDefinitions)])}</details>
              <p class="meta-text">仅列出候选依据。原流程的回放结果不能证明组合已通过验收。</p>
              ${row.status !== "retired" ? '<div><button type="button" class="btn">带入参数并查看定义</button></div>' : ""}`;
            const use = target.querySelector("button");
            if (use) use.onclick = () => showView("flows", row.ref, undefined, request);
          };
        });
      } catch (error) {
        if (ticket === epoch) note(error.message, true);
      }
    };
  }

  function diffFields(diff) {
    return fields([["新增", diff.added.join("，") || "无"], ["移除", diff.removed.join("，") || "无"],
      ["变更", diff.changed.join("，") || "无"], ["输入", diff.inputsChanged ? "有变化" : "不变"],
      ["输出", diff.outputsChanged ? "有变化" : "不变"], ["受影响的引用方", diff.affected.join("，") || "无"]]);
  }

  function showDefinition({ ref, definition, referencedBy, digest }, records, draft) {
    const versions = records.filter(item => item.ref !== ref && item.ref.split("@")[0] === ref.split("@")[0]);
    const inputs = Object.entries(definition.inputs ?? {});
    const uses = definition.nodes.filter(n => n.uses).map(n => n.id + " → " + n.uses);
    const expired = definition.expiresAt && Date.parse(definition.expiresAt) <= Date.now();
    detail.innerHTML = `<div class="delivery-title"><h3>${esc(ref)}</h3>
        ${expired ? '<span class="pill pill-warn">已过期</span>' : '<span class="pill pill-muted">已登记</span>'}</div>
      ${fields([["输入", entries(definition.inputs)], ["输出", entries(definition.outputs)],
        ["调用", uses.join("，") || "无"], ["被引用", referencedBy?.join("，") || "无"]])}
      <details><summary>定义摘要与节点</summary><p class="mono">${esc(digest)}</p>
        <ol>${definition.nodes.map(n => `<li>${esc(n.id)} · ${esc(n.uses ?? operation(n))}</li>`).join("")}</ol></details>
      ${versions.length ? `<label class="action-group">对比版本<select id="flow-compare" class="select-sm">
        <option value="">选择要对比的版本</option>
        ${versions.map(v => `<option value="${esc(v.ref)}">${esc(v.ref)}</option>`).join("")}</select></label>
        <div id="flow-diff" role="status"></div>` : ""}
      ${queryForm(inputs, draft)}<div id="flow-plan" class="stack"></div>`;
    const compare = el("compare");
    if (compare) compare.onchange = async () => {
      const from = compare.value, target = el("diff");
      target.textContent = "";
      if (!from) return;
      try {
        const diff = await get(base() + "/flows/diff?" + new URLSearchParams({ from, to: ref }));
        if (compare.value === from) target.innerHTML = diffFields(diff);
      } catch (error) {
        if (compare.value === from) target.textContent = error.message;
      }
    };
    const form = detail.querySelector("form");
    const target = el("plan");
    form.oninput = () => {
      epoch++;
      form.elements.specId.required = form.elements.goal.value === "develop";
      target.replaceChildren();
      note();
    };
    form.onsubmit = async event => {
      event.preventDefault();
      const ticket = ++epoch;
      target.replaceChildren();
      const request = { ref, ...readForm(form, inputs) };
      note("正在编译…");
      try {
        const plan = await api("POST", base() + "/flows/preview", request);
        if (ticket !== epoch) return;
        if (!sameScope(plan.request) || plan.request.ref !== ref) throw new Error("预览与当前项目或版本不匹配。");
        note();
        const blocked = plan.gaps.some(g => g.code === "RED_GATE");
        const missing = plan.gaps.some(g => g.owner === "requester" && g.code === "INPUT_MISSING");
        target.innerHTML = `<div class="delivery-title"><h4>依赖图 · 未运行</h4>
          <span>${plan.nodes.length} 个节点 · ${plan.nodes.filter(n => n.required).length} 项必验</span></div>
          ${plan.gaps.map(g => `<div class="flow-issue">${esc(g.code)} · ${esc([g.nodePath, g.input].filter(Boolean).join(" · ") || ref)}
            <p>${esc(g.owner)} · ${esc(g.nextAction)}</p></div>`).join("")}
          ${missing ? '<p class="delivery-wait">启动时会固定本次输入。若需补充请求参数，请修改后重新预览。</p>' : ""}
          ${planDetails(plan)}<div id="flow-map"></div><div id="flow-node" class="stack"></div>
          ${blocked ? '<p class="delivery-wait">补齐缺口后请重新预览。</p>' :
            `<div><button type="button" class="btn btn-primary" id="flow-start">${plan.gaps.length ? "启动并等待缺失条件" : "启动本次计划"}</button></div>`}`;
        graph(plan);
        const start = el("start");
        if (start) start.onclick = () => {
          if (ticket === epoch) void mutate(start, base() + "/flows/start", { ...request, planDigest: plan.planDigest });
        };
      } catch (error) {
        if (ticket === epoch) note(error.message, true);
      }
    };
  }

  function planDetails(plan) {
    const session = plan.nodes.find(node => node.op === "session.v1");
    return `${session ? `<p>原会话 · ${esc(session.pipeline)} · 工单 ${esc(plan.request.specId)}<br>
      仅受信宿主可以关联此工单。黄灯审批在原会话处理，不会自动提交。<br>Git 版本　<code>${esc(plan.sourceRevision ?? "未确认")}</code></p>` : ""}
      ${plan.request.goal === "review" ? '<p>仅读取独立评审证据，不会调用评审模型。</p>' : ""}
      ${plan.request.goal === "inspect" ? '<p class="delivery-wait">只读诊断（不作为准出）</p>' : ""}
      ${plan.nodes.some(n => n.op === "check") ?
      `<p>仅验证已提交的项目基线，不含本地未提交改动。<br>Git 版本　<code>${esc(plan.sourceRevision ?? "未确认")}</code></p>` : ""}
      <details><summary>固定版本与计划摘要</summary>
      ${fields([["风险", plan.riskLevel], ["截止", fmtTime(plan.deadlineAt)], ["计划", plan.planDigest], ["策略", plan.policyDigest], ["候选", plan.candidateDigest],
        ["输入引用", entries(plan.request.inputs)], ...Object.entries(plan.resolvedDefinitions)])}</details>`;
  }

  function problem(issue) {
    return `<strong>${esc(issue.code)}</strong> · ${esc(issue.owner)}
      ${issue.expected ? `<p>预期　${esc(issue.expected)}</p>` : ""}
      ${issue.observed ? `<p>实际　${esc(issue.observed)}</p>` : ""}
      <p>下一步　${esc(issue.nextAction)}</p>`;
  }

  async function showRun(run) {
    const ticket = epoch;
    const { rootRunId, revision, status, plan, outcomes } = run;
    const url = runUrl(rootRunId);
    try {
      const report = await get(url + "/explain");
      if (ticket !== epoch) return;
      if (report.rootRunId !== rootRunId || !sameScope(report)) throw new Error("诊断与当前运行不匹配。");
      if (report.revision !== revision) {
        note("运行状态已更新，正在重新读取…");
        timer = setTimeout(load, 500);
        return;
      }
      const first = firstFailure(run);
      const ended = status === "cancelled" || status === "succeeded";
      const progress = flowProgress(run);
      const session = progress.find(node => node.sessionId);
      const resume = !ended && !run.cancelRequested && (run.nodes.some(node =>
        waiting(node.status) && node.issue?.code !== "SESSION_APPROVAL") || ["ready", "pending"].includes(status));
      const current = progress.filter(node => node.current);
      const stages = progress.filter(node => node.milestone);
      const { requirementId, ref, specId, goal } = plan.request;
      detail.innerHTML = `<div class="delivery-title"><h3>${esc(requirementId)} · ${esc(ref)}</h3>${pill(status)}</div>
        <p class="meta-text mono">${esc(rootRunId)} · r${esc(revision)}</p>
        ${fields([["目标", goals[goal]], ["工单", specId ?? "未指定"], ["人工干预", run.interventionCount == null ? "未记录" : run.interventionCount + " 次"],
          ["执行用时 / 预算", seconds(run.activeMs) + " / " + seconds(run.maxActiveMs)],
          ["本地验证", statuses[outcomes.local]], ["交付", statuses[outcomes.delivery]], ["线上生效", statuses[outcomes.live]]])}
        ${planDetails(plan)}
        ${run.cancelRequested && !ended ? '<p class="delivery-wait">已请求取消，正在核对原任务是否停止。</p>' : ""}
        ${session ? `<div class="action-group"><button type="button" class="btn" id="flow-session">查看原会话</button>
          <code>${esc(session.sessionId)}</code>${pill(session.sessionStatus)}</div>` : ""}
        ${current.length ? `<div class="action-group">当前节点
          ${current.map(n => `<button type="button" class="btn btn-sm" data-jump="${esc(n.path)}">${esc(n.path)} · ${esc(statuses[n.status])}</button>`).join("")}</div>` : ""}
        ${stages.length ? `<div class="stack"><h4>阶段回执</h4>${stages.map(n => `<div class="action-group">
          <button type="button" class="btn btn-sm" data-jump="${esc(n.path)}">${esc(n.milestone)} · ${esc(n.path)}</button>
          ${pill(n.status)} <span class="meta-text">${n.evidenceRef ? esc(n.evidenceRef) + " · " + esc(statuses[n.validity]) : "无回执"}</span>
        </div>`).join("")}</div>` : ""}
        ${first ? `<div class="action-group"><button class="btn btn-sm" type="button" data-jump="${esc(first.nodePath)}">定位首次失败</button>
          <span>${esc(first.nodePath)} · 第 ${esc(first.attempt)} 次 · ${esc(first.issue?.code ?? "失败")} · 首证 ${esc(first.firstEvidenceRef ?? first.evidenceRef ?? "未记录")}</span></div>` : ""}
        ${report.issues.map(i => `<div class="flow-issue" data-status="${esc(run.nodes.find(n => n.nodePath === i.nodePath)?.status)}">
          <button type="button" class="btn btn-sm" data-jump="${esc(i.nodePath)}">${esc(i.nodePath)}</button>
          ${problem(i)}<p>受阻节点　${esc(i.blockedNodes.join("，") || "无")}</p></div>`).join("")}
        ${!ended && !run.cancelRequested && canWrite ? `<div class="action-group">
          ${resume ? '<button type="button" class="btn btn-primary" id="flow-resume">复核并恢复</button>' : ""}
          <button type="button" class="btn" id="flow-cancel">取消运行</button></div>` : ""}
        <div id="flow-map"></div><div id="flow-node" class="stack"></div>`;
      if (session) el("session").onclick = () => openSession(session.sessionId, run.projectId);
      const resumeButton = el("resume"), cancel = el("cancel");
      if (resumeButton) resumeButton.onclick = () => mutate(resumeButton, url + "/resume", { revision });
      if (cancel) cancel.onclick = () => {
        if (window.confirm("取消本次运行？已完成的尝试和证据仍会保留。")) void mutate(cancel, url + "/cancel", { revision });
      };
      graph(plan, run, report.issues);
      if (!ended && (current.length || run.cancelRequested)) {
        const check = async () => {
          if (ticket !== epoch || !active()) return;
          try {
            const fresh = await get(url);
            if (ticket !== epoch || writing) return;
            if (fresh.revision !== revision) return load();
            timer = setTimeout(check, 15000);
          } catch (error) {
            if (ticket === epoch) note(error.message + " 请刷新运行记录。", true);
          }
        };
        timer = setTimeout(check, 15000);
      }
    } catch (error) {
      if (ticket === epoch) note(error.message, true);
    }
  }

  function graph(plan, run, issues = []) {
    const projection = flowGraph(plan, run);
    const aliases = flowAliases(plan, issues);
    if (aliases.size) {
      el("map").insertAdjacentHTML("beforebegin", `<div class="action-group"><span>定位子流程</span>
        ${[...aliases].map(([alias, path]) => `<button type="button" class="btn btn-sm" data-jump="${esc(path)}">${esc(alias)}</button>`).join("")}</div>`);
    }
    const onSelect = path => {
      if (run) selectedNode = path;
      const node = plan.nodes.find(n => n.nodePath === path);
      const state = run?.nodes.find(n => n.nodePath === path);
      const condition = node.condition;
      const issue = issues.find(i => i.nodePath === path);
      const retry = canWrite && !run?.cancelRequested && node.op !== "session.v1" && run?.status !== "cancelled" && ["retry", "readback_only"].includes(issue?.retryMode);
      renderTraceGraph(el("map"), { projection, dependenciesOnly: true, selectedSpanId: path, onSelect });
      const info = el("node");
      info.innerHTML = `<div class="delivery-title"><h4>${esc(node.nodePath)}</h4>${state ? pill(nodeStatus(state)) : ""}</div>
        ${fields([["来源", node.definitionRef], ["操作", operation(node)], ...(node.milestone ? [["阶段", milestones[node.milestone]]] : []), ["依赖", node.needs.join("，") || "无"],
          ["输入", [...(node.inputs ?? []), ...Object.values(node.with)].join("，") || "无"], ["输出", entries(node.outputs)]])}
        ${condition ? fields([["条件参数", condition.input], ["预期", condition.equals],
          [run ? "启动时的输入" : "本次输入", plan.request.inputs?.[condition.input] ?? "未提供"],
          ["判定", decisions[condition.decision]]]) : ""}
        ${state?.skipReason ? `<p>跳过原因　${esc(state.skipReason)}</p>` : ""}
        ${state?.rootCauseIds.filter(id => id !== path).length ? `<div class="action-group">受阻原因
          ${state.rootCauseIds.map(id => `<button type="button" class="btn btn-sm" data-jump="${esc(id)}">${esc(id)}</button>`).join("")}</div>` : ""}
        ${issue ? `<div class="flow-issue" data-status="${esc(state.status)}">${problem(issue)}
          <p>首证　${esc(issue.firstEvidenceRef ?? "未记录")} · 最新证据　${esc(issue.latestEvidenceRef ?? "未记录")}</p>
          ${issue.retryMode === "replan" ? "<p>请重新预览计划。</p>" : ""}</div>` : ""}
        ${retry ? `<div><button type="button" class="btn" id="flow-retry-preview">${issue.retryMode === "readback_only" ? "预览重新读回" : "预览重试"}</button></div>
          <div id="flow-retry" class="stack"></div>` : ""}
        ${state ? `<h4>尝试记录 · ${state.attempts.length} 次 ${state.attempts.at(-1)?.evidenceRef ? "· 最新证据" + esc(statuses[state.validity]) : ""}</h4>
          ${state.attempts.map((a, index) => `<details class="delivery-run" ${index === state.attempts.length - 1 ? "open" : ""}>
            <summary>第 ${esc(a.attempt)} 次　${pill(nodeStatus(a))}　${esc(fmtTime(a.startedAt))}　${esc(a.evidenceRef ?? "无证据引用")}</summary>
            ${a.issue ? problem(a.issue) : ""}
            ${a.observations?.length ? `<details><summary>等待期间的读回 · ${a.observations.length} 次</summary>
              <ol>${a.observations.map(o => `<li>${esc(fmtTime(o.observedAt))} · ${esc(o.evidenceRef)}</li>`).join("")}</ol></details>` : ""}
            ${fields([["结束", fmtTime(a.finishedAt)], ["执行用时", a.activeMs == null ? undefined : seconds(a.activeMs)],
              ["退出码", a.exitCode], ["首证", a.firstEvidenceRef], ["证据", a.evidenceRef],
              ["有效期至", fmtTime(a.expiresAt)], ["输出", entries(a.outputs)], ["输入摘要", a.inputDigest]])}</details>`).join("")}` : ""}`;
      detail.querySelectorAll("[data-jump]").forEach(button => {
        button.onclick = () => {
          onSelect(button.dataset.jump);
          el("map").querySelector('[aria-pressed="true"].tg-card')?.focus();
        };
      });
      const preview = el("retry-preview");
      if (preview) preview.onclick = () => previewRetry(run, path, preview);
    };
    onSelect(run && plan.nodes.some(n => n.nodePath === selectedNode) ? selectedNode :
      issues.find(i => run.nodes.find(n => n.nodePath === i.nodePath)?.status === "failed")?.nodePath ??
      issues[0]?.nodePath ?? run?.nodes.find(n => n.status === "running" || n.status === "ready")?.nodePath ??
      plan.nodes[0].nodePath);
  }

  async function previewRetry(run, nodePath, button) {
    const url = runUrl(run.rootRunId);
    button.disabled = true;
    const target = el("retry");
    target.replaceChildren();
    try {
      const result = await api("POST", url + "/preview-retry", { nodePath });
      if (!button.isConnected) return;
      if (result.rootRunId !== run.rootRunId || result.nodePath !== nodePath || result.revision !== run.revision) {
        return load("运行已变化，请核对后重新预览。");
      }
      target.innerHTML = fields([["重做", result.redo], ["保留", result.keep], ["等待", result.waiting], ["受阻", result.blocked]]
        .map(([k, paths]) => [k, paths.join("，") || "无"])) +
        '<div><button type="button" class="btn btn-primary">按预览范围重试</button></div>';
      const retry = target.querySelector("button");
      retry.onclick = () => mutate(retry, url + "/retry", {
        nodePath, revision: result.revision, retryDigest: result.retryDigest,
      });
    } catch (error) {
      if (button.isConnected) note(error.message, true);
    } finally {
      button.disabled = false;
    }
  }

  function onUpdate(event) {
    if (writing || view !== "flow-runs" || !active()) return;
    if (event && (event.factoryId !== factoryId || event.payload?.projectId !== projectId ||
        (selected && selected !== event.payload.rootRunId) || event.payload.revision <= revisionSeen)) return;
    clearTimeout(timer);
    timer = setTimeout(load, 150);
  }

  project.onchange = () => { projectId = project.value; return showView(view); };
  el("refresh").onclick = () => load();
  for (const button of views) button.onclick = () => showView(button.dataset.flowView);
  return { reset, setProjects, load, onUpdate };
}
