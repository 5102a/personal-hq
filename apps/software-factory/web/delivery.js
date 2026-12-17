import { sessionLabel, checkOwner } from "./session-status.js";
export function createDeliveryBoard({ api, esc, fmtTime, openSession, openTrace, openCreateSpecModal, showToast }) {
  const el = id => document.getElementById(`delivery-${id}`);
  const project = el("project");
  const list = el("list");
  const detail = el("detail");
  const notice = el("notice");
  const search = el("search");
  el("new").disabled = el("refresh").disabled = true;
  const dialog = el("dialog");
  const form = el("form");
  const tabs = document.querySelectorAll("[data-delivery]");
  const headings = { requirements: "项目需求", workflows: "流程版本", approvals: "审批记录" };
  let factoryId, projectId, formScope;
  let view = "requirements";
  let selected = "";
  let generation = 0;
  let records = [];
  let specs = [];
  const pendingActions = new Set();

  const labels = new Map(Object.entries({
    "Revalidate changed inputs.": "重新验证变更的输入", "Monitor execution.": "跟踪执行进度",
    "Inspect run state.": "查看运行状态", confirmed: "已确认", passed: "通过", pending: "待处理", unknown: "未知", failed: "失败",
    review: "待复核", rolled_back: "已回滚", running: "运行中", cancelled: "已取消",
    paused_for_approval: "待审批", waiting_inputs: "等待输入", blocked_red_gate: "红灯拦截",
    failed_error: "运行出错", failed_exhausted: "重试耗尽", failed_scope_violation: "超出范围",
    legacy_approval: "历史批准", startup_preapproval: "启动预批", yellow_gate_approval: "黄灯审批", decision_gate_escalation: "裁判升级人工",
    dry_run_plan_only: "仅预览计划", builder_input: "开发执行体等待补充信息", external_inputs: "外部输入", verifier_environment: "验证环境",
    dependencies: "上游依赖", resources: "等待资源", node_review: "节点复核", observation_review: "观测复核",
    stale: "证据已失效", live: "已生效", delivered: "已交付", pipeline: "流水线", delivery: "交付",
    matched: "回放一致", mismatch: "回放不一致", unverified: "未验证",
    waiting: "等待中", blocked: "阻塞", succeeded: "成功", skipped: "已跳过",
    compare: "待比较", unavailable: "待核实",
    waiting_human: "待人工验收", waived: "人工豁免", exempt: "无页面变更", visual: "泳道实拍",
    approved: "已批准", rejected: "已拒绝", superseded: "已失效", judged: "已判断",
    model: "模型", human: "人工", host: "宿主核验", intake: "接单", plan: "规划",
    build: "构建", verify: "验证", repair: "修复", gate: "门禁",
  }));
  const label = value => labels.get(value) ?? value ?? "未知";
  const pill = value => {
    const color = ["confirmed", "passed", "matched", "approved", "succeeded"].includes(value) ? "ok"
      : ["pending", "review", "waiting", "waiting_inputs", "paused_for_approval"].includes(value) ? "warn"
      : ["failed", "mismatch", "rejected", "blocked", "rolled_back"].includes(value) ? "err"
      : value === "running" ? "info" : "muted";
    return `<span class="pill pill-${color}">${esc(label(value))}</span>`;
  };
  const duration = ms => ms == null ? "未记录" : ms < 1000 ? `${ms} ms`
    : ms < 60000 ? `${(ms / 1000).toFixed(1)} 秒` : `${Math.floor(ms / 60000)} 分 ${Math.floor(ms / 1000) % 60} 秒`;
  const time = iso => esc(fmtTime(iso));
  const meta = text => `<div class="meta-text">${esc(text)}</div>`;
  const fields = entries => `<dl class="delivery-fields">${entries.map(([k, v]) =>
    `<div><dt>${esc(k)}</dt><dd>${esc(v ?? "未记录")}</dd></div>`).join("")}</dl>`;
  const factoryPath = () => `/api/v1/factories/${encodeURIComponent(factoryId)}`;
  const url = (path, params) => `${factoryPath()}/delivery/${path}?${new URLSearchParams({ projectId, ...params })}`;
  const counts = r => `${r.workOrders.length} 个工单 · ${r.workOrders.reduce((n, w) => n + w.runs.length, 0)} 次运行`;
  const key = r => view === "requirements" ? r.requirementId : view === "workflows" ? r.version
    : JSON.stringify([r.runId, r.approvalId, r.receiptDigest, r.source, r.requestedAt, r.nodeId]);
  const current = () => records.find(r => key(r) === selected);

  function clear() {
    generation++;
    records = [];
    specs = [];
    list.replaceChildren();
    detail.replaceChildren();
    el("count").textContent = "0";
    el("new").disabled = true;
    el("refresh").disabled = !projectId;
    search.disabled = !projectId;
    notice.classList.remove("error-text");
    notice.textContent = "";
  }

  function reset(id) {
    if (factoryId !== id) {
      projectId = selected = search.value = "";
      if (dialog.open) dialog.close();
    }
    factoryId = id;
    project.replaceChildren();
    clear();
    project.disabled = el("new").disabled = el("refresh").disabled = true;
    notice.textContent = "正在读取项目…";
  }

  function setProjects(projects) {
    project.replaceChildren(...projects.map(p => new Option(`${p.name} · ${p.id}`, p.id)));
    project.disabled = !projects.length;
    if (projects.some(p => p.id === projectId)) project.value = projectId;
    if (projectId !== project.value) selected = search.value = "";
    projectId = project.value;
    if (document.getElementById("panel-delivery").classList.contains("active")) void load();
  }

  async function load() {
    clear();
    if (!factoryId || !projectId || project.disabled) {
      notice.textContent = "请先选择工厂并登记项目。";
      el("new").disabled = el("refresh").disabled = true;
      return;
    }
    const ticket = generation;
    notice.textContent = "正在读取交付记录…";
    try {
      const [data, catalog] = await Promise.all([
        api("GET", url(view)),
        view === "requirements" ? api("GET", `${factoryPath()}/specs`) : null,
      ]);
      if (ticket !== generation) return;
      records = data[view];
      if (records.some(r => r.projectId !== projectId || r.factoryId !== factoryId)) {
        records = [];
        throw new Error("返回的记录与当前工厂或项目不匹配。");
      }
      el("new").disabled = false;
      if (view === "requirements") {
        specs = catalog.specs.filter(s => s.projectId === projectId && s.valid);
      }
      if (view === "workflows" && selected && !current()) {
        list.replaceChildren();
        notice.textContent = "关联的流程版本不可用，请重新选择流程版本。";
        selected = "";
        return;
      }
      if (view === "approvals") records.sort((a, b) => Number(b.status === "pending") - Number(a.status === "pending"));
      notice.textContent = "";
      renderList();
    } catch (error) {
      if (ticket !== generation) return;
      notice.classList.add("error-text");
      notice.textContent = `看板读取失败，请刷新重试。${error.message}`;
    }
  }

  function switchView(next, id = "") {
    view = next;
    selected = id;
    search.value = "";
    el("heading").textContent = headings[view];
    el("new").hidden = view !== "requirements";
    tabs.forEach(t => t.setAttribute("aria-pressed", String(t.dataset.delivery === view)));
    void load();
  }

  function renderList() {
    const query = search.value.trim().toLowerCase();
    const rows = records.map((r, index) => {
      if (view === "requirements") return {
        r, index, title: r.title, sub: `${r.requirementId} · ${counts(r)}`,
        extra: r.workOrders.map(w => w.specId).join(" "),
      };
      if (view === "workflows") return {
        r, index, title: r.version, sub: `${r.active ? "当前启用 · " : ""}${label(r.replay.status)} · ${r.nodes.length} 个节点`,
      };
      return { r, index, title: `${label(r.status)} · ${label(r.reason)}`, sub: r.runId, extra: `${r.nodeId} ${r.approvalId}` };
    }).filter(row => `${row.title} ${row.sub} ${row.extra || ""}`.toLowerCase().includes(query));
    if (!rows.some(row => key(row.r) === selected)) selected = rows.length ? key(rows[0].r) : "";
    el("count").textContent = String(rows.length);
    list.innerHTML = rows.map(({ r, index, title, sub }) =>
      `<button type="button" data-index="${index}" aria-current="${key(r) === selected}">
        <strong>${esc(title)}</strong><span class="meta-text">${esc(sub)}</span>
      </button>`).join("");
    if (!rows.length) {
      const empty = { requirements: "这个项目还没有需求。点击「新建需求」填写目标和验收条件。",
        workflows: "还没有流程版本。请先通过 SDK 保存项目流程。", approvals: "这个项目还没有审批记录。" };
      detail.innerHTML = `<p class="empty-state">${query ? "没有匹配记录。" : empty[view]}</p>`;
    } else renderDetail();
  }

  function renderDetail() {
    const r = current();
    if (view === "requirements") detail.innerHTML = requirement(r);
    if (view === "approvals") detail.innerHTML = approval(r);
    if (view === "workflows") {
      detail.innerHTML = workflow(r);
      void compare();
    }
  }

  function evidencePanel(evidence, revision) {
    if (!evidence) return "";
    const reasons = {
      local_incomplete: "本地核验尚未通过", target_unverified: "目标未核实", target_mismatch: "目标不匹配",
      repository_mismatch: "仓库不匹配", revision_unavailable: "提交不可读取", change_mismatch: "变更内容不匹配",
      inputs_stale: "输入已失效", inputs_unavailable: "输入不可用", policy_or_target_changed: "规则或目标已变化",
      observations_unverified: "外部观测与追踪记录不符",
      checks_unverified: "检查或评审原件不可核实", receipt_unverified: "原始回执不匹配", snapshot_changed: "核对期间现场变化",
      pipeline_undeclared: "未声明流水线", pipeline_incomplete: "流水线待核验", delivery_undeclared: "未声明投递目标",
      delivery_unconfirmed: "缺少投递确认", live_undeclared: "未声明生效节点", live_unconfirmed: "缺少独立生效确认",
    };
    const identity = revision ? [revision.unitId || "按运行区分", revision.baseSha, "→", revision.headSha].join(" ") : "";
    const activity = evidence.hostActivity?.map(a => a.tool + " · " + label(a.status)).join("，");
    const registrations = evidence.artifacts?.map(a => a.kind + " · " + a.id).join("，");
    return `<div class="delivery-evidence">
      ${meta([evidence.target === "verified" ? "目标已核实" : "目标未核实", identity, evidence.environment].filter(Boolean).join(" · "))}
      <div class="delivery-metrics">
        <div>本地核验 ${pill(evidence.local)}</div><div>流水线 / PPE ${pill(evidence.pipeline)}</div>
        <div>投递 ${pill(evidence.delivery)}</div><div>生效 ${pill(evidence.live)}</div>
      </div>
      ${evidence.firstBlocker ? meta("首个阻塞节点 · " + evidence.firstBlocker) : ""}
      ${evidence.gaps?.length ? meta(evidence.gaps.map(g => reasons[g] || g).join(" · ")) : ""}
      ${activity ? meta("宿主活动 · " + activity) : ""}
      ${registrations ? meta("制品登记 · " + registrations) : ""}
      ${activity || registrations ? meta("活动和登记仅供对照，投递与生效按原生节点回执确认。") : ""}
    </div>`;
  }

  function metrics(r) {
    const cost = r.costUsd == null ? "未记录" : `${r.costUsd} USD`;
    const stages = r.verifiedStages ?? r;
    const status = r.deliveryEvidence ? evidencePanel(r.deliveryEvidence, r.revision) : `<div class="delivery-metrics">
        <div>本地核验 ${pill(stages.local)}</div><div>流水线 / PPE ${pill(stages.pipeline)}</div>
        <div>投递 ${pill(stages.delivery)}</div><div>生效 ${pill(stages.live)}</div>
      </div>`;
    return status + meta(`人工干预 ${r.interventionCount} 次 · 执行 ${duration(r.executionMs)} · 已结束的等待 ${duration(r.waitingMs)} · 决策费用 ${cost}`);
  }

  function requirement(r) {
    return `<div class="delivery-title">
        <div><h3>${esc(r.title)}</h3>${meta(`${r.requirementId} · ${counts(r)}`)}</div>
        <button class="btn btn-primary" type="button" data-create-spec>+ 关联新工单</button>
      </div>
      ${metrics(r)}
      <h4>验收条件</h4>
      ${r.acceptance.length ? `<ol>${r.acceptance.map(c => `<li>${esc(c)}</li>`).join("")}</ol>` : meta("未记录验收条件")}
      <h4>工单与运行历史</h4>
      ${r.workOrders.map(order => {
        const spec = specs.find(s => (s.requirementId ?? s.id) === r.requirementId && s.id === order.specId);
        return `<article class="item-box">
          <div class="delivery-title">
            <div><strong>${esc(order.specId)}</strong>${spec ? meta(spec.title) : ""}</div>
            ${spec ? `<button class="btn btn-sm" type="button" data-start="${esc(order.specId)}">${order.runs[0]?.revision ? "重新只读核验" : order.runs.length ? "重新运行" : "启动运行"}</button>` : meta("无匹配的有效工单文件")}
          </div>
          ${order.runs.map(runRow).join("") || meta("尚无运行记录")}
        </article>`;
      }).join("") || meta("可以关联新工单，按验收条件拆分工作。")}`;
  }

  function runRow(run) {
    const wait = run.wait;
    return `<details class="delivery-run" data-run="${esc(run.runId)}">
      <summary>${pill(sessionLabel(run))} <strong>${esc(label(run.currentStage))}</strong> · ${time(run.startedAt)}
        ${run.visualAcceptance ? `泳道实拍 ${pill(run.visualAcceptance.status)}` : ""}
        ${meta([run.runId, run.revision?.unitId, run.revision?.headSha?.slice(0, 12), run.selected === false ? "历史" : "计入汇总"].filter(Boolean).join(" · "))}
        ${run.previousRunId ? meta("前次运行 · " + run.previousRunId) : ""}
        ${run.stale ? `<div class="delivery-wait">上游输入已变更，需重新核验证据。</div>` : ""}
        ${wait ? `<div class="delivery-wait">${esc(label(wait.reason))} ${esc(wait.nodeId)}
          ${wait.gaps.map(g => `<div>${esc(g.owner)} · ${esc(g.inputs.join("、"))}</div>`).join("")}</div>` : ""}
      </summary>
      ${metrics(run)}
      ${meta(checkOwner(run) ? "先核对执行进程、资源租约和外部动作，暂勿重发。" : `下一步 · ${label(run.nextAction)}`)}
      <div class="action-group">
        <button class="btn btn-sm" type="button" data-trace="${esc(run.runId)}">执行追踪</button>
        <button class="btn btn-sm" type="button" data-session="${esc(run.runId)}">查看会话</button>
        ${run.workflowVersion ? `<button class="btn btn-sm" type="button" data-version="${esc(run.workflowVersion)}" title="${esc(run.workflowVersion)}">流程 ${esc(run.workflowVersion.slice(0, 12))}</button>` : meta("流程版本未记录")}
        ${wait?.approvalId ? `<button class="btn btn-sm" type="button" data-inbox="${esc(run.runId)}">审批待办</button>` : ""}
      </div>
      <div data-nodes role="status"></div>
    </details>`;
  }

  function nodes(items) {
    if (!items?.length) return meta("尚无节点记录");
    return `<ol class="delivery-nodes">${items.map(n => `<li>
      <div class="action-group"><strong>${esc(n.nodeId)}</strong>${pill(n.status)}${meta(label(n.kind))}</div>
      ${meta(`执行者 ${n.executor || "未记录"} · 尝试 ${n.attempts} 次 · 耗时 ${duration(n.durationMs)}`)}
      ${n.waitReason || n.waitingFor?.length ? `<div class="delivery-wait">${esc(label(n.waitReason))} ${esc(n.waitingFor?.join("、"))}</div>` : ""}
      ${n.evidenceRefs.length ? n.evidenceRefs.map(ref => `<div>证据 <code>${esc(ref)}</code></div>`).join("") : meta("暂无证据")}
    </li>`).join("")}</ol>`;
  }

  function sessionNodes({ nodeInstances, state }) {
    const target = document.getElementById("sd-nodes");
    const open = target.querySelector("details")?.open && target.dataset.run === state.runId;
    target.dataset.run = state.runId;
    target.classList.toggle("hidden", !nodeInstances?.length);
    target.innerHTML = `<details ${open ? "open" : ""}><summary>节点与证据（${nodeInstances?.length ?? 0}） · 流程 ${esc(state.workflowVersion || "未记录")}</summary>
      ${nodes(nodeInstances)}</details>`;
  }

  detail.addEventListener("toggle", async event => {
    const run = event.target;
    if (!run.open || !run.dataset.run || !detail.contains(run)) return;
    const target = run.querySelector("[data-nodes]");
    target.textContent = "正在读取节点…";
    try {
      const data = await api("GET", url("nodes", { runId: run.dataset.run }));
      target.innerHTML = nodes(data.nodes);
    } catch (error) {
      target.textContent = `无法读取节点。${error.message}`;
    }
  }, true);

  function workflow(r) {
    const others = records.filter(w => w.version !== r.version);
    const eligible = r.nodes.length && r.replay.cases.length && !r.gaps.length && r.replay.status === "matched"
      && r.replay.cases.every(c => !c.issues.length && c.matched === r.nodes.length);
    return `<div class="delivery-title">
        <div><h3>${esc(r.version)}</h3>${meta(`${fmtTime(r.createdAt)} · 流水线 ${r.pipelineId || "未指定"}`)}</div>
        ${r.active ? `<span class="pill pill-ok">当前启用</span>` : `<button class="btn btn-primary" type="button" data-activate ${eligible ? "" : "disabled"}>启用此版本</button>`}
      </div>
      ${meta(`流程摘要 ${r.treeDigest}`)}
      <div class="action-group">${pill(r.replay.status)}<strong>${esc(r.gaps.length)} 项缺口</strong></div>
      ${!eligible ? `<div class="delivery-wait">回放一致且缺口清零后才能启用。${esc(r.gaps.join(" · "))}</div>` : ""}
      ${others.length ? `<div class="action-group">
        <label for="delivery-from">比较基准</label>
        <select id="delivery-from" class="select-sm">${others.map(w => `<option value="${esc(w.version)}" ${w.active ? "selected" : ""}>${esc(w.version)}</option>`).join("")}</select>
      </div><div id="delivery-diff" role="status"></div>` : meta("暂无其他版本可比较")}
      <h4>节点依赖与来源</h4>
      <ol class="delivery-nodes">${r.nodes.map(n => `<li><strong>${esc(n.id)}</strong> · ${esc(label(n.kind))}
        ${meta(`依赖 ${n.requires.join("、") || "无"} · 来源 ${n.sources.join("、") || "未记录"}`)}</li>`).join("")}</ol>
      <details><summary>来源明细（${r.sources.length}）</summary>
        ${r.sources.map(s => meta(`${s.ref} · ${s.type} · ${s.location} ${s.step || ""}`)).join("")}
      </details>
      <h4>历史回放</h4>
      ${r.replay.cases.map(c => `<div class="item-box"><strong>${esc(c.requirementId)} · 匹配 ${esc(c.matched)} 步</strong>
        ${c.issues.map(i => meta(`${i.step} · ${i.code}${i.expected ? ` · 预期 ${i.expected}` : ""}`)).join("")}</div>`).join("") || meta("暂无回放记录")}`;
  }

  async function compare() {
    const target = el("diff");
    if (!target) return;
    const from = el("from").value;
    const to = current().version;
    target.textContent = "正在比较…";
    try {
      const d = await api("GET", url("workflows/compare", { from, to }));
      if (!target.isConnected || from !== el("from").value) return;
      target.innerHTML = fields([["新增节点", d.added.join("、") || "无"], ["移除节点", d.removed.join("、") || "无"],
        ["变更节点", d.changed.join("、") || "无"], ["回放差异", d.replayChanged.join("、") || "无"],
        ["新增缺口", d.gapsAdded.join("、") || "无"], ["已解决缺口", d.gapsResolved.join("、") || "无"],
        ["来源", d.sourcesChanged ? "已变更" : "无变更"], ["流水线", d.pipelineChanged ? "已变更" : "无变更"]]);
    } catch (error) {
      if (from === el("from")?.value) target.textContent = `无法比较版本。${error.message}`;
    }
  }

  function approval(r) {
    const expired = r.expiresAt != null && !(Date.parse(r.expiresAt) > Date.now());
    const actionable = r.status === "pending" && r.source === "human" && r.scope && r.receiptDigest && !expired;
    return `<div class="delivery-title"><h3>${esc(label(r.reason))} ${pill(r.status)}</h3>
        <button type="button" class="btn btn-sm" data-session="${esc(r.runId)}">查看会话</button>
      </div>
      ${fields([["工厂", factoryId], ["项目", projectId], ["运行", r.runId], ["节点", r.nodeId],
        ["审批 ID", r.approvalId], ["来源", label(r.source)], ["操作范围", r.scope], ["申请时间", fmtTime(r.requestedAt)],
        ["截止时间", r.expiresAt ? fmtTime(r.expiresAt) : "未指定"], ["决定时间", fmtTime(r.decidedAt)]])}
      <div>回执摘要 <code>${esc(r.receiptDigest)}</code></div>
      <div>依据 · ${esc(r.basis)}</div>
      ${r.provenance === "unverified" ? '<div class="delivery-wait">依据不详，未核实授权人</div>' : ""}
      ${r.authorization ? fields([["授权人", r.authorization.actorRef], ["转交人", r.authorization.relayRef || "无"],
        ["执行者", r.authorization.executorRef], ["授权版本", r.authorization.version], ["授权依据", r.authorization.evidenceRef],
        ["授权状态", r.authorization.revokedAt ? "已撤回" : "已核验"]]) : ""}
      ${r.requestDigest ? `<div>请求摘要 <code>${esc(r.requestDigest)}</code></div>` : ""}
      ${r.relatedRunId ? `<button class="btn btn-sm" type="button" data-session="${esc(r.relatedRunId)}">查看关联运行 ${esc(r.relatedRunId)}</button>` : ""}
      ${r.evidenceRef ? `<div>证据 <code>${esc(r.evidenceRef)}</code></div>` : ""}
      ${r.status === "pending" && expired ? `<div class="delivery-wait">审批已过期，运行仍需等待有效决定。</div>` : ""}
      ${actionable ? `<form id="delivery-decision" class="stack">
        <div class="form-field">
          <label for="delivery-basis">${r.requiresGrant ? "受信宿主授权引用" : "人工决定依据"}（必填）</label>
          ${r.requiresGrant ? '<input id="delivery-basis" name="basis" required pattern="[a-f0-9]{64}" autocomplete="off">' :
            '<textarea id="delivery-basis" name="basis" rows="3" required></textarea>'}
        </div>
        ${meta("本次决定自提交起最多有效 5 分钟，且不超过原截止时间。批准可能恢复运行，不授权外部写入。")}
        <div class="action-group">
          <button type="submit" class="btn btn-ok" value="approve">${r.reason === "observation_review" ? "确认观测" : "批准"}</button>
          <button type="submit" class="btn btn-danger" value="reject">拒绝</button>
        </div>
      </form>` : ""}`;
  }

  // Keep responses tied to the project and view that issued the request.
  async function submit(path, payload, message) {
    const actionId = JSON.stringify([path, payload.specPath, payload.runId, payload.approvalId]);
    if (pendingActions.has(actionId)) return;
    pendingActions.add(actionId);
    const ticket = generation;
    const actions = detail.querySelectorAll("button:enabled, textarea:enabled, select:enabled");
    actions.forEach(a => { a.disabled = true; });
    notice.classList.remove("error-text");
    notice.textContent = "正在提交…";
    try {
      const result = await api("POST", path, payload);
      if (ticket !== generation) return;
      showToast(result.sessionId ? `${message} · ${result.sessionId}` : message);
      await load();
    } catch (error) {
      if (ticket !== generation) return;
      notice.classList.add("error-text");
      notice.textContent = `提交未确认，请刷新核对后再操作。${error.message}`;
      actions.forEach(a => { a.disabled = false; });
    } finally {
      pendingActions.delete(actionId);
    }
  }

  detail.addEventListener("submit", event => {
    event.preventDefault();
    const r = current();
    const basis = event.target.elements.basis.value.trim();
    if (!basis) {
      notice.textContent = "请填写决定依据。";
      event.target.elements.basis.focus();
      return;
    }
    const decision = event.submitter?.value;
    if (!["approve", "reject"].includes(decision)) return;
    const action = decision === "approve" ? (r.reason === "observation_review" ? "确认观测" : "批准") : "拒绝";
    const until = Math.min(Date.now() + 5 * 60 * 1000, r.expiresAt ? Date.parse(r.expiresAt) : Infinity);
    if (!(until > Date.now())) {
      notice.textContent = "审批已过期，请刷新待办。";
      return;
    }
    if (!confirm(`确认${action}？\n${factoryId} / ${projectId}\n运行 ${r.runId}\n节点 ${r.nodeId || "未指定"}\n范围 ${r.scope}\n有效至 ${fmtTime(until)}\n依据 ${basis}`)) return;
    const { runId, nodeId, approvalId, receiptDigest, reason, scope } = r;
    void submit(url("approvals/decide"), {
      factoryId, projectId, runId, nodeId, approvalId, receiptDigest, reason, scope,
      decision, expiresAt: new Date(until).toISOString(),
      ...(r.requiresGrant ? { grantRef: basis } : { source: "human", basis }),
    }, "审批决定已提交");
  });

  detail.addEventListener("click", event => {
    const button = event.target.closest("button");
    if (!button) return;
    const data = button.dataset;
    const r = current();
    if (data.trace) openTrace(data.trace, projectId);
    if (data.session) openSession(data.session, projectId);
    if (data.version) switchView("workflows", data.version);
    if (data.inbox) {
      switchView("approvals");
      search.value = data.inbox;
    }
    if ("createSpec" in data) openCreateSpecModal(projectId, r);
    if ("activate" in data && confirm(`在 ${factoryId} / ${projectId} 启用流程 ${r.version}？\n在途运行保留原版本。`)) {
      void submit(url(`workflows/${encodeURIComponent(r.version)}/activate`), {}, "流程已启用");
    }
    if (data.start) {
      const spec = specs.find(s => (s.requirementId ?? s.id) === r.requirementId && s.id === data.start);
      const order = r.workOrders.find(w => w.specId === data.start);
      if (!spec || !order) return;
      const active = order.runs.filter(run => ["running", "paused_for_approval", "waiting_inputs"].includes(run.status));
      const warning = active.length
        ? `还有 ${active.length} 次运行未结束，最近一次为${label(sessionLabel(active[0]))}（${active[0].runId}）。\n如需处理原任务，请取消并展开该次运行，选择「查看会话」。\n\n`
        : "";
      const previousRunId = order.runs[0]?.runId;
      const revision = order.runs[0]?.revision;
      if (revision) {
        const { baseSha, headSha, unitId } = revision;
        if (!confirm(`${warning}重新只读核验 ${spec.id}？\n${baseSha} → ${headSha}\n仍需通过原有检查和独立评审，可能产生费用。`)) return;
        void submit(`${factoryPath()}/verify-revision`, {
          specPath: spec.specPath, projectId, baseSha, headSha, unitId, wait: false, previousRunId,
        }, "已申请只读核验");
        return;
      }
      const action = previousRunId ? `来源运行 ${previousRunId}。将新建独立运行，不会继续原任务。确认重新运行` : "确认启动";
      if (!confirm(`${warning}${action}工单 ${spec.id}？\n${factoryId} / ${projectId} · 需求 ${r.requirementId}\n${spec.title}\n风险等级 ${spec.riskLevel}。实际执行可能产生费用。`)) return;
      void submit(`${factoryPath()}/sessions`, { specPath: spec.specPath, mode: "run", wait: false, previousRunId }, "已启动运行");
    }
  });

  el("new").addEventListener("click", () => {
    form.reset();
    formScope = { factoryId, projectId };
    el("scope").textContent = `${factoryId} / ${projectId}`;
    el("error").textContent = "";
    dialog.showModal();
  });

  form.addEventListener("submit", async event => {
    event.preventDefault();
    const button = form.querySelector('[type="submit"]');
    if (button.disabled) return;
    const scope = formScope;
    const input = new FormData(form);
    const requirementId = input.get("requirementId").trim();
    const title = input.get("title").trim();
    const acceptance = input.get("acceptance").split("\n").map(line => line.trim()).filter(Boolean);
    const error = el("error");
    if (factoryId !== scope.factoryId || projectId !== scope.projectId) {
      error.textContent = "项目已切换，请重新创建。";
      return;
    }
    if (!requirementId || !title || !acceptance.length) {
      error.textContent = "请填写需求 ID、标题和至少一项验收条件。";
      return;
    }
    if (records.some(r => r.requirementId === requirementId)) {
      error.textContent = "当前项目下已有同名需求，请使用其他 ID。";
      return;
    }
    button.disabled = true;
    error.textContent = "";
    try {
      await api("POST", url("requirements"), { projectId, requirementId, title, acceptance });
      if (formScope !== scope || projectId !== scope.projectId || factoryId !== scope.factoryId) return;
      dialog.close();
      showToast("需求已保存");
      switchView("requirements", requirementId);
    } catch (err) {
      if (formScope === scope) error.textContent = err.message;
    } finally {
      button.disabled = false;
    }
  });

  project.addEventListener("change", () => {
    projectId = project.value;
    switchView(view);
  });
  tabs.forEach(t => t.addEventListener("click", () => switchView(t.dataset.delivery)));
  el("refresh").addEventListener("click", load);
  search.addEventListener("input", renderList);
  list.addEventListener("click", event => {
    const button = event.target.closest("button");
    if (!button) return;
    selected = key(records[Number(button.dataset.index)]);
    list.querySelectorAll("button").forEach(b => b.setAttribute("aria-current", String(b === button)));
    renderDetail();
  });
  detail.addEventListener("change", event => {
    if (event.target.id === "delivery-from") void compare();
  });
  function openProject(nextProjectId, requirementId = "") {
    if (nextProjectId && [...project.options].some((o) => o.value === nextProjectId)) {
      project.value = nextProjectId;
      projectId = nextProjectId;
    }
    switchView("requirements", requirementId);
  }
  return { load, reset, setProjects, sessionNodes, evidencePanel, openProject };
}
