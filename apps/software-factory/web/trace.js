import { label } from "./labels.js";
import { renderTraceGraph } from "./trace-graph.js";
import { TraceHistory, consumeTraceStream, traceLanes, abnormal, retryIndex, followSpan, applyLiveHealth, handleTraceKey } from "./trace-stream.js";

const statuses = new Map(Object.entries({
  queued: "排队", running: "执行中", waiting: "等待", passed: "通过", failed: "失败", cancelled: "已取消",
  skipped: "已跳过", unknown: "未知", blocked: "阻塞", rejected: "已拒绝", confirmed: "已确认",
  rolled_back: "已回滚", review: "待复核", stale: "已失效", pending: "待处理", delivered: "已交付", live: "已生效",
}));
const kinds = new Map(Object.entries({
  run: "运行", stage: "阶段", dispatch: "派单", agent: "执行者", tool: "工具", check: "验证",
  gate: "门禁", approval: "审批", wait: "等待", signal: "通知", decision: "决策",
  observation: "观测", intervention: "干预", artifact: "产物",
}));
const diagnostics = new Map(Object.entries({
  receipt_mismatch: "当前运行回执与追踪记录不一致，运行状态、本地验证、交付和线上生效均待核对",
  business_pending: "业务回执待同步，交付和线上生效待核对",
  missing_start: "缺失运行起点", missing_parent: "父调用缺失", missing_dependency: "依赖缺失",
  parent_cycle: "父调用循环", dependency_cycle: "依赖循环", parent_conflict: "父调用冲突",
  previous_conflict: "前次尝试冲突", span_conflict: "调用标识冲突", scope_mismatch: "范围不匹配",
  invalid_seq: "无效序号", invalid_sequence: "无效序号", late_after_end: "结束后仍有迟到记录",
  event_conflict: "事件冲突", sequence_conflict: "序号冲突", index_incomplete: "索引不完整",
  index_invalid: "索引异常", corrupt_event: "事件损坏", incomplete_line: "记录未写完",
  legacy: "旧运行", empty: "未记录事件", pending: "有待写入记录",
  source_conflict: "来源冲突", invalid_pending: "暂存记录异常", trace_unavailable: "记录不可用",
}));
const diagnostic = value => diagnostics.get(value) || value;
const reasons = new Map(Object.entries({
  review_evidence_invalid: "评审证据或隔离证明待独立核证，未派修复",
  yellow_gate_approval: "黄灯门禁，需要人工审批", decision_gate_escalation: "决策升级，需要人工裁定",
  blocked_red_gate: "红灯门禁阻止继续执行", node_review: "等待人工复核节点",
  dry_run_plan_only: "仅预览计划，尚未执行", builder_input: "开发执行体等待补充信息", external_inputs: "等待外部输入",
  verifier_environment: "验证环境未就绪", dependencies: "等待上游依赖", resources: "等待资源释放",
  provider_timeout: "执行者响应超时", timeout: "执行超时", provider_unavailable: "执行者不可用",
  provider_unconfirmed: "尚未确认执行结果，请先核对", execution_error: "执行出错",
  operator_cancelled: "操作人已取消", scope_violation: "超出允许的变更范围",
  failed_scope_violation: "变更超出授权范围", failed_exhausted: "修复次数已用尽",
  recovery: "已核对失联现场，等待手动恢复", needs_reconciliation: "中断后待人工核对",
  invalid_approval: "审批无效或已过期", verification: "等待验证结果", review: "等待复核",
  work_order: "核对工单输入", waiting_inputs: "等待补充输入", paused_for_approval: "等待批准",
  retry: "重新尝试", fallback: "切换备用执行者", observation: "核对外部观测",
  budget_exceeded: "总执行预算耗尽", deadline_exceeded: "工单截止时间已到", provider_interrupted: "执行进程受到中断",
  provider_rejected: "执行器拒绝请求", process_limit: "进程数超过上限", output_limit: "命令输出超过上限",
  cleanup_unconfirmed: "进程回收待核实", delivery_unconfirmed: "交付待核验", delivery_failed: "交付操作失败",
  check_failed: "检查失败", provider_error: "执行者异常", crash_unconfirmed: "运行证据待核实",
  provider_failed: "执行者返回失败", invalid_output: "执行结果不符合约定",
}));
const reasonText = value => reasons.get(value) ?? statusName(value);
const shortId = value => !value ? "未知" : (value.length > 26 ? value.slice(0, 12) + "…" + value.slice(-6) : value);
const nodeName = span => [label(span.providerId || span.role || span.tool || span.nodeId || span.stage || kinds.get(span.kind) || "执行记录"),
  span.attempt != null ? "第 " + span.attempt + " 次" : ""].filter(Boolean).join(" · ");
const pageSize = 10;
const statusName = value => statuses.get(value) ?? value ?? "未知";
const actor = e => label(e.providerId || e.role || e.tool || e.source);
const dispatch = e => e.kind === "dispatch" || Boolean(e.previousSpanId);
const stamp = t => t ? new Date(t).toLocaleString("zh-CN", { hour12: false }) : "未知";
const elapsed = value => value == null ? "未知" : value < 1000 ? `${value} 毫秒` : `${value / 1000} 秒`;
const $ = name => document.getElementById(`trace-${name}`);
const encode = encodeURIComponent;

function coverageText(c) {
  const issues = [];
  if (c.legacy) issues.push("旧运行，调用记录不完整");
  if (c.gaps.length) issues.push(`缺失 ${c.gaps.map(g => g.from === g.to ? `#${g.from}` : `#${g.from}–${g.to}`).join("、")}`);
  if (c.pending) issues.push(`${c.pending} 条待写入`);
  if (c.issues.length) issues.push(c.issues.map(diagnostic).join("、"));
  return issues.join(" · ") || (c.complete ? "事件序号连续" : "部分记录不可用");
}

export function createTraceBoard({ token, esc, onDrillChange, titleFor }) {
  const panel = document.getElementById("panel-trace");
  const views = panel.querySelectorAll("[data-trace-view]");
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  let factoryId, history, projectTrace, active = false;
  let view = "archive", archivePage = 0, archiveRows = [], queryId = 0;
  let live = true, manual = false, selected, pinned, snapshot = [], cursor = -1, eventPage = 0, proof = false;
  let stream, timer, playTimer, retryTimer, paintFrame, loading, reconnects = 0;
  let analyticsMode = null;

  function badge(value) {
    const style = ["confirmed", "passed", "delivered", "live"].includes(value) ? "ok"
      : ["rolled_back", "rejected", "failed", "blocked"].includes(value) ? "err"
      : ["waiting", "review", "stale", "pending"].includes(value) ? "warn"
      : value === "running" ? "info" : "muted";
    return `<span class="pill pill-${style}">${esc(statusName(value))}</span>`;
  }

  function path(runId, suffix = "", params = {}) {
    const base = `/api/v1/factories/${encode(factoryId)}/traces`;
    const query = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== ""));
    return `${base}${runId ? `/${encode(runId)}` : ""}${suffix}?${query}`;
  }

  async function read(url, signal) {
    const response = await fetch(url, { headers, signal, cache: "no-store", redirect: "error" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  }

  function note(text) {
    $("note").hidden = !text;
    $("note").textContent = text;
  }

  function stopPlay() {
    clearTimeout(playTimer);
    playTimer = undefined;
  }

  function disconnect() {
    stream?.abort();
    clearTimeout(timer);
    clearTimeout(retryTimer);
    cancelAnimationFrame(paintFrame);
    paintFrame = undefined;
    stream = undefined;
    $("link").textContent = "";
    $("reconnect").hidden = true;
  }

  function reset(id) {
    if (factoryId === id) return;
    factoryId = id;
    stopPlay();
    disconnect();
    loading?.abort();
    queryId++;
    history = undefined;
    archiveRows = [];
    snapshot = [];
    view = "archive";
    analyticsMode = null;
    $("query").reset();
    $("results").replaceChildren();
    $("project").replaceChildren(new Option("全部项目", ""));
    for (const name of ["context", "outcomes", "map", "inspector", "rows", "lanes", "coverage", "gap", "current", "analytics-panel"]) {
      $(name)?.replaceChildren();
    }
    if ($("analytics-panel")) $("analytics-panel").hidden = true;
    if (active) show("archive");
  }

  function setProjects(projects) {
    const value = $("project").value;
    $("project").replaceChildren(new Option("全部项目", ""), ...projects.map(p => new Option(`${p.name} · ${p.id}`, p.id)));
    if (projects.some(p => p.id === value)) $("project").value = value;
  }

  function toggle(enabled, runId, projectId) {
    active = enabled;
    if (!enabled) {
      stopPlay();
      disconnect();
      loading?.abort();
      queryId++;
    } else if (runId) {
      void open(runId, projectId);
    } else {
      show(history ? view : "archive");
      if (history) void connect(true);
    }
  }

  function show(next) {
    view = next;
    note("");
    $("archive").hidden = view !== "archive";
    $("run").hidden = view === "archive" || !history;
    $("range").hidden = view === "archive" || !history;
    $("live").hidden = !history || live || view === "archive";
    const hideAnalytics = view === "archive" || !history;
    for (const key of ["btn-compare", "btn-critical", "btn-diagnose"]) {
      const btn = $(key);
      if (btn) btn.hidden = hideAnalytics;
    }
    updateAnalyticsButtons();
    for (const button of views) {
      button.setAttribute("aria-pressed", String(button.dataset.traceView === view));
      button.disabled = !history && button.dataset.traceView !== "archive";
    }
    if (view === "archive") {
      loading?.abort();
      stopPlay();
      void search(archivePage);
    } else if (history) {
      paint(true);
    }
  }

  function pager(target, page, more) {
    $(target).innerHTML = `<span class="meta-text">第 ${page + 1} 页</span>
      <div class="action-group">
        <button class="btn btn-sm" type="button" data-page="${page - 1}" ${page ? "" : "disabled"}>上一页</button>
        <button class="btn btn-sm" type="button" data-page="${page + 1}" ${more ? "" : "disabled"}>下一页</button>
      </div>`;
    $(target).hidden = !page && !more;
  }

  async function search(page = 0) {
    const id = ++queryId;
    const params = Object.fromEntries(new FormData($("query")));
    archiveRows = [];
    $("results").replaceChildren();
    $("archive-pages").hidden = true;
    if (!factoryId) return note("请先选择工厂。");
    if (params.from && params.to && new Date(params.from) > new Date(params.to)) return note("起始时间不能晚于截止时间。");
    for (const k of ["from", "to"]) if (params[k]) params[k] = new Date(params[k]).toISOString();
    note("正在回捞记录…");
    try {
      const { traces } = await read(path(null, "", { ...params, q: params.q.trim(), offset: page * pageSize, limit: pageSize + 1 }));
      if (id !== queryId || view !== "archive") return;
      if (traces.some(r => r.factoryId !== factoryId || (params.projectId && r.projectId !== params.projectId))) {
        return note("记录与所选工厂或项目不匹配。");
      }
      archivePage = page;
      archiveRows = traces.slice(0, pageSize);
      note(archiveRows.length ? "" : "没有匹配的运行，请检查项目和筛选条件。");
      $("results").innerHTML = archiveRows.map((r, i) => `<article class="trace-record">
        <div><strong>${esc(titleFor(r))}</strong><div>${esc(r.projectId || "无项目")}</div></div>
        <details><summary>运行信息</summary>
          <div>工单 ${esc(r.specId)} · 需求 ${esc(r.requirementId || "未记录")}</div>
          <div>运行 ${esc(r.runId)} · 追踪 ${esc(r.traceId)}</div>
          <div>流程版本 ${esc(r.workflowVersion || "未知")}</div>
          ${r.previousRunId ? `<div>源自 ${esc(r.previousRunId)}</div>` : ""}</details>
        <div>${badge(r.liveness === "unconfirmed" ? "unknown" : r.status)}<div>${esc(coverageText(r.coverage))}${r.liveness === "unconfirmed" ? " · 进程待核对" : ""}</div></div>
        <div>${esc(stamp(r.startedAt))}<div>${esc(r.stopReason ? reasonText(r.stopReason) : "")}</div></div>
        <div class="action-group">
          <button type="button" class="btn btn-sm" data-record="${i}" aria-label="查看 ${esc(r.runId)}">查看</button>
          <button type="button" class="btn btn-primary btn-sm" data-record="${i}" data-replay aria-label="回放 ${esc(r.runId)}">回放</button>
        </div>
      </article>`).join("");
      pager("archive-pages", page, traces.length > pageSize);
    } catch {
      if (id === queryId && view === "archive") note("回捞失败，请检查服务连接和查看权限后重新查询。");
    }
  }


  function matches(summary, runId, projectId) {
    return summary.factoryId === factoryId && summary.runId === runId &&
      (!projectId || summary.projectId === projectId);
  }

  async function open(runId, projectId, replay = false) {
    stopPlay();
    disconnect();
    loading?.abort();
    const request = loading = new AbortController();
    queryId++;
    history = undefined;
    snapshot = [];
    manual = false;
    selected = pinned = undefined;
    proof = false;
    analyticsMode = null;
    if ($("analytics-panel")) {
      $("analytics-panel").hidden = true;
      $("analytics-panel").replaceChildren();
    }
    eventPage = reconnects = 0;
    $("filter").value = "all";
    $("coverage").hidden = true;
    $("range").setAttribute("aria-expanded", "false");
    show("graph");
    note("正在读取执行追踪…");
    try {
      const [module, data] = await Promise.all([
        import("/trace-project.js"),
        read(path(runId, "", { projectId }), request.signal),
      ]);
      if (request.signal.aborted) return;
      if (!matches(data.summary, runId, projectId)) throw new Error("Scope mismatch");
      projectTrace = module.projectTrace;
      history = new TraceHistory(data.summary);
      history.merge(data.events);
      history.coverage = data.coverage;
      snapshot = history.ordered();
      live = !replay || !snapshot.length;
      cursor = live ? snapshot.length - 1 : 0;
      show("graph");
      if (replay && snapshot.length > 1) play();
      void connect(Boolean(history.recoveryKey()));
    } catch {
      if (request.signal.aborted) return;
      history = undefined;
      show("graph");
      note("无法打开这次运行。请核对工厂、项目、查看权限和服务版本，或从历史回捞重新选择。");
    }
  }

  function queuePaint() {
    if (paintFrame != null) return;
    paintFrame = requestAnimationFrame(() => {
      paintFrame = undefined;
      if (view === "archive" || !history) return;
      if (live) paint();
      else player();
    });
  }

  async function connect(recover = false) {
    disconnect();
    if (!active || !history) return;
    const channel = stream = new AbortController();
    const { signal } = channel;
    const journal = history;
    const { runId, projectId, traceId } = journal.summary;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => channel.abort(), 35000);
    };
    arm();
    $("link").textContent = recover ? "正在补读…" : "正在连接…";
    let repaired = "";
    try {
      if (recover) {
        const data = await read(path(runId, "", { projectId, afterSeq: journal.contiguous }), signal);
        if (signal.aborted || !matches(data.summary, runId, projectId) || data.summary.traceId !== traceId) {
          throw new Error("Invalid trace recovery");
        }
        journal.merge(data.events);
        journal.coverage = data.coverage;
        repaired = journal.recoveryKey();
        queuePaint();
      }
      const response = await fetch(path(runId, "/stream", { projectId, afterSeq: journal.contiguous }), {
        headers, signal, cache: "no-store", redirect: "error",
      });
      if (!response.ok || signal.aborted) throw new Error("Stream unavailable");
      $("link").textContent = "实时已连接";
      let needsRepair = false;
      await consumeTraceStream(response, (type, data) => {
        if (signal.aborted) return;
        if (type === "trace") {
          if (!journal.merge([data])) return;
        } else journal.coverage = data;
        queuePaint();
        // A gap can persist after a successful read. Retry once per new frontier.
        const key = journal.recoveryKey();
        if (key && repaired !== key && !needsRepair) {
          needsRepair = true;
          queueMicrotask(() => {
            const current = journal.recoveryKey();
            if (!signal.aborted && current && repaired !== current) void connect(true);
            else needsRepair = false;
          });
        }
      }, () => {
        if (signal.aborted) return;
        reconnects = 0;
        arm();
      });
    } catch {
      // Transport failures and the idle watchdog share the same bounded reconnect path.
    } finally {
      if (stream === channel) {
        clearTimeout(timer);
        channel.abort();
        $("link").textContent = "连接中断 · 现场数据可能延迟";
        $("reconnect").hidden = false;
        retryTimer = setTimeout(() => void connect(true), Math.min(15000, 1000 * 2 ** reconnects++));
      }
    }
  }

  function context(projection, events) {
    const s = history.summary;
    const coverage = history.coverage;
    const current = events.at(-1);
    const expanded = $("context").querySelector("details")?.open;
    $("context").innerHTML = `<div class="action-group">
        <h3>${esc(titleFor(s))}</h3>${badge(projection.status)}
        <span class="pill pill-info">${live ? "跟随现场" : playTimer ? "历史回放中" : "历史快照"}</span>
        ${s.previousRunId ? `<button class="btn btn-sm" type="button" data-origin>查看上一次运行</button>` : ""}
      </div>
      <div class="meta-text">${esc(factoryId)} / ${esc(s.projectId || "无项目")} · 开始于 ${esc(stamp(s.startedAt))}</div>
      <details class="trace-tech" ${expanded ? "open" : ""}><summary>运行编号与流程版本</summary>
        <div>工单 ${esc(s.specId)} · 需求 ${esc(s.requirementId || "未记录")}</div>
        ${s.previousRunId ? `<div>上次运行 ${esc(s.previousRunId)}</div>` : ""}
        <div>运行 ID ${esc(s.runId)}</div><div>流程版本 ${esc(s.workflowVersion || "未知")}</div><div>Trace ID ${esc(s.traceId)}</div></details>`;
    $("outcomes").innerHTML = `回执记录 · 本地验证 ${badge(projection.local)} 投递 ${badge(projection.delivery)} 生效 ${badge(projection.live)}
      <div class="meta-text">这里保留当时的记录，当前版本与证据有效性请看会话详情。</div>`;
    if (projection.deliveryActivity?.length) {
      const actions = projection.deliveryActivity.map(a =>
        `<span class="tag">${esc(a.tool)} · ${esc(statusName(a.status))}${a.failures ? ` · ${esc(a.failures)} 次失败` : ""}</span>`);
      $("outcomes").insertAdjacentHTML("beforeend", `<div class="meta-text">宿主上报的操作 · 交付和生效以独立回执为准</div><div class="action-group">${actions.join("")}</div>`);
    }
    const issues = new Set(projection.issues.map(diagnostic));
    if (live && history.conflict) issues.add("事件标识冲突，已保留首次记录");
    const prefix = projection.gaps.map(g => `#${g.from}–${g.to}`).join("、");
    if (prefix) issues.add(`缺失 ${prefix}`);
    if (live && (!coverage.complete || coverage.issues.length)) issues.add(coverageText(coverage));
    if (live && coverage.liveness === "unconfirmed") issues.add("执行进程待核对，切勿自动重发");
    if (!live && events.some(e => e.source === "legacy")) issues.add("旧运行，调用记录不完整");
    if (!live && events.length && (events[0].seq !== 1 || events[0].type !== "run.created")) issues.add("缺失运行起点");
    if (!events.length) issues.add("暂无可回放事件");
    $("gap").hidden = !issues.size;
    $("gap").textContent = `仅能部分还原 · ${[...issues].join(" · ")}`;
    $("range").textContent = `${events.length} 条事件 · 记录范围`;
    const spans = projection.spans;
    $("coverage").innerHTML = `<div><strong>入库窗口</strong><div>${esc(stamp(events[0]?.ts))} 至 ${esc(stamp(current?.ts))}</div>
        <div>${live ? esc(coverageText(coverage)) : `仅展示截至 #${projection.seq} 的记录`}</div></div>
      <div><strong>可还原内容</strong><div>派单 ${spans.filter(s => s.kind === "dispatch").length} · 工具 ${spans.filter(s => s.kind === "tool").length} · 证据引用 ${new Set(spans.flatMap(s => s.evidenceRefs || [])).size}</div>
        <div>最后连续确认 #${projection.gaps.length ? Math.max(0, projection.gaps[0].from - 1) : projection.seq}</div></div>
      <div><strong>数据边界</strong><div>仅展示已上报的脱敏信息和证据引用。序号连续不代表全部调用均已采集。</div></div>`;
  }

  function paint(focus = false) {
    if (!history || view === "archive") return;
    if (live) {
      snapshot = history.ordered();
      cursor = snapshot.length - 1;
    }
    const events = snapshot.slice(0, cursor + 1);
    const raw = projectTrace(events, live ? Math.max(history.high, history.coverage.lastSeq) : undefined);
    const projection = applyLiveHealth(raw, history.coverage, live);
    const spans = projection.spans;
    if (live && !manual) selected = followSpan(spans, raw.status)?.spanId;
    if (!spans.some(s => s.spanId === selected)) selected = events.at(-1)?.spanId;
    const span = spans.find(s => s.spanId === selected);
    context(projection, events);
    $("map").hidden = view !== "graph";
    $("stream").hidden = view !== "events";
    if (view === "graph") {
      renderTraceGraph($("map"), { projection, events, selectedSpanId: selected, onSelect: select, onJump: jump, reasonText, focus });
    } else {
      eventList(projection, events, focus);
    }
    inspect(span, spans, events);
    player();
  }

  function select(spanId) {
    stopPlay();
    manual = true;
    selected = spanId;
    pinned = undefined;
    proof = false;
    onDrillChange?.({ spanId });
    paint(true);
  }

  function jump(seq, spanId) {
    const index = snapshot.findIndex(e => e.seq === seq);
    if (index < 0) return;
    stopPlay();
    live = false;
    cursor = index;
    selected = spanId ?? snapshot[index].spanId;
    pinned = seq;
    paint(true);
  }

  function related(spans, span) {
    const ids = new Set([span?.spanId, span?.parentSpanId, span?.previousSpanId, ...(span?.links || [])]);
    if (span) for (const item of spans) {
      if (item.parentSpanId === span.spanId || item.previousSpanId === span.spanId ||
          item.links?.includes(span.spanId)) ids.add(item.spanId);
    }
    return ids;
  }

  function inspect(span, spans, events) {
    const box = $("inspector");
    if (!span) {
      box.textContent = "暂无可查看的调用。";
      return;
    }
    const record = events.find(e => e.seq === pinned && e.spanId === selected) || span;
    const info = pairs => `<dl>${pairs.map(([name, v]) => `<dt>${esc(name)}</dt><dd>${esc(v ?? "未知")}</dd>`).join("")}</dl>`;
    const byId = new Map(spans.map(s => [s.spanId, s]));
    const reference = (name, id, seq) => {
      const target = byId.get(id);
      if (!target) return `<div>${esc(name)} · ${id ? "未找到关联记录" : "未知"}</div>`;
      return `<div class="action-group">${esc(name)}
        <button type="button" class="trace-text" data-span="${esc(id)}" title="${esc(id)}">${esc(nodeName(target))}</button>
        ${seq ? `<button type="button" class="trace-text" data-jump="${seq}">声明 #${seq}</button>` : ""}</div>`;
    };
    const children = spans.filter(s => s.parentSpanId === selected);
    const next = spans.filter(s => s.previousSpanId === selected);
    const attempts = spans.filter(s => s.attempt != null && s.kind === span.kind &&
      (s.spanId === selected || s.previousSpanId === selected || s.spanId === span.previousSpanId ||
        (span.nodeId && s.nodeId === span.nodeId && s.parentSpanId === span.parentSpanId)));
    const proofRefs = [...new Set(span.evidenceRefs || [])];
    const brief = [];
    const reason = record.reason ?? span.reason;
    if (span.previousSpanId && !abnormal(record)) {
      brief.push(["改派缘由", reason === "provider_failed" ? "前次执行失败" : reasonText(reason)]);
    } else if (reason || ["failed", "blocked", "waiting", "review"].includes(record.status)) {
      brief.push(["原因", reasonText(reason)]);
    }
    if (span.nodeId) brief.push(["节点", shortId(span.nodeId)]);
    if (span.role) brief.push(["角色", span.role]);
    if (span.providerId || ["agent", "dispatch"].includes(span.kind)) brief.push(["执行者", span.providerId]);
    if (span.model) brief.push(["模型", span.model]);
    if (span.tool || span.kind === "tool") brief.push(["工具", span.tool]);
    if (span.waitingMs != null || ["wait", "approval"].includes(span.kind)) brief.push(["等待", elapsed(span.waitingMs)]);
    if (span.durationMs != null || ["tool", "agent", "stage", "check", "run"].includes(span.kind)) brief.push(["耗时", elapsed(span.durationMs)]);
    const refs = [
      span.previousSpanId && reference("前次尝试", span.previousSpanId, span.previousSeq),
      ...next.map(c => reference("后续尝试", c.spanId, c.previousSeq)),
      ...(span.links || []).map((id, i) => reference("依赖", id, span.linkSeqs[i])),
      span.kind !== "run" && reference("父调用", span.parentSpanId, span.parentSeq),
      ...children.map(c => reference("子调用", c.spanId, c.parentSeq)),
    ].filter(Boolean);
    const same = box.dataset.span === selected;
    const expanded = same && box.querySelector(".trace-tech")?.open;
    const focusKey = box.contains(document.activeElement) ? JSON.stringify(document.activeElement.dataset) : null;
    const scroll = same ? box.scrollTop : 0;
    box.dataset.span = selected;
    const technical = [["调用 ID", selected], ["原始类型", record.type], ["原因码", reason], ["节点 ID", span.nodeId],
      ["阶段", span.stage], ["宿主任务", span.taskId], ["发生时间", record.occurredAt], ["入库时间", record.ts],
      ["来源", record.source], ["事件 ID", record.eventId], ["来源事件", record.sourceEventId],
      ["父调用 ID", span.parentSpanId], ["前次调用", span.previousSpanId], ["修订", span.revision]];
    box.innerHTML = `<div class="trace-bar"><strong>${esc(kinds.get(span.kind))} · ${esc(nodeName(span))}</strong>${badge(span.status)}</div>
      ${span.superseded ? `<div class="trace-warn">旧版本记录，已被新证据替代。</div>` : ""}
      <div class="action-group">
        <button type="button" class="btn btn-sm" data-inspect="info" aria-pressed="${!proof}">${view === "graph" ? "调度" : "事件"}</button>
        <button type="button" class="btn btn-sm" data-inspect="proof" aria-pressed="${proof}">输入与证据 · ${proofRefs.length}</button>
      </div>
      ${proof ? `<strong>证据引用</strong>
        ${proofRefs.map(ref => `<div><code>${esc(ref)}</code></div>`).join("") || "未上报证据引用"}
        ${info([["输入摘要", span.inputDigest], ["输出摘要", span.outputDigest],
          ...(span.kind === "agent" || span.tokensIn != null || span.tokensOut != null ?
            [["输入令牌", span.tokensIn], ["输出令牌", span.tokensOut]] : []),
          ...(span.bytes != null ? [["字节", span.bytes]] : []),
          ...(span.peakProcesses != null ? [["采样进程峰值", span.peakProcesses], ["进程回收", span.processExited ? "已核对" : "待核对"]] : []),
          ["费用", span.costUsd == null ? "未知" : `${span.costUsd} USD`]])}`
      : `${info(brief)}
        ${attempts.length > 1 ? `<div class="action-group">${attempts.map(a =>
          `<button class="btn btn-sm" type="button" data-span="${esc(a.spanId)}" aria-pressed="${a.spanId === selected}">${esc(nodeName(a))}</button>`).join("")}</div>` : ""}
        <div class="trace-relations">${refs.slice(0, 4).join("")}
          ${refs.length > 4 ? `<details><summary>其余关联（${refs.length - 4}）</summary>${refs.slice(4).join("")}</details>` : ""}</div>`}
      <div class="action-group">
        <button class="btn btn-sm" type="button" data-related>${view === "graph" ? "查看关联事件" : "在拓扑中定位"}</button>
        <button class="btn btn-sm" type="button" data-jump="${span.startSeq}">首次记录 #${span.startSeq}</button>
      </div>
      <details class="trace-tech" ${expanded ? "open" : ""}><summary>技术详情 · #${record.seq}</summary>
        ${info(technical.filter(([, value]) => value != null))}</details>`;
    if (focusKey) [...box.querySelectorAll("button")].find(b => JSON.stringify(b.dataset) === focusKey)?.focus({ preventScroll: true });
    box.scrollTop = scroll;
  }

  function timeline(events, chosen) {
    const { lanes, duration, start } = traceLanes(events);
    const percent = value => `${(100 * value).toFixed(4)}%`;
    const axis = duration ? [0, .25, .5, .75, 1] : [0];
    $("lanes").innerHTML = `<div class="trace-bar">
      <strong>全程入库时序 · ${elapsed(duration)}</strong>
      <span class="meta-text">● 事件　<span class="trace-fault">▲ 异常</span>　<span class="trace-reassigned">◆ 改派</span></span>
      </div>
      <div class="trace-axis">
        <span title="${esc(stamp(start))}">执行者</span>
        <div>${axis.map(f => `<span style="left:${percent(f)}">${elapsed(Math.round(duration * f))}</span>`).join("")}</div>
      </div>
      ${lanes.map(({ actor, groups }) => `<div class="trace-lane">
        <span title="${esc(actor)}">${esc(actor)}</span>
        <div>${groups.map(({ at, items }) => {
          const index = items.findIndex(e => e.seq === chosen);
          const e = items[(index + 1) % items.length];
          const label = items.length > 1 ? `${items.length} 条密集记录，点击依次定位。` : "";
          const error = items.some(abnormal);
          const retry = items.some(item => item.previousSpanId);
          const title = `${actor} · ${label}#${e.seq} ${e.type} · ${e.ts}`;
          return `<button type="button" style="left:${percent(at)}" data-jump="${e.seq}" title="${esc(title)}"
            aria-pressed="${index >= 0}" aria-label="${esc(title)}">
            ${error ? '<span class="trace-fault">▲</span>' : ""}${retry ? '<span class="trace-reassigned">◆</span>' : ""}
            ${!error && !retry ? "●" : ""}${items.length > 1 ? `<small>${items.length}</small>` : ""}
          </button>`;
        }).join("")}</div>
      </div>`).join("")}`;
  }

  function eventList(projection, events, focus) {
    const span = projection.spans.find(s => s.spanId === selected);
    const ids = related(projection.spans, span);
    const filters = {
      related: e => ids.has(e.spanId),
      dispatch,
      errors: abnormal,
      proof: e => ["gate", "check", "approval", "observation", "artifact"].includes(e.kind),
    };
    const filter = filters[$("filter").value];
    const rows = filter ? events.filter(filter) : events;
    const chosen = pinned ?? span?.seq;
    const target = rows.findIndex(e => e.seq === chosen);
    if (focus && target >= 0) eventPage = Math.floor(target / pageSize);
    eventPage = Math.min(eventPage, Math.max(0, Math.ceil(rows.length / pageSize) - 1));
    const page = rows.slice(eventPage * pageSize, (eventPage + 1) * pageSize);
    timeline(snapshot, chosen);
    $("count").textContent = `事件序列 · ${rows.length} 条`;
    $("rows").innerHTML = page.map(e => `<button type="button" class="trace-row" data-jump="${e.seq}" aria-pressed="${e.seq === chosen}">
      <code>#${e.seq}</code><time title="${esc(e.ts)}">${esc(stamp(e.ts))}</time>
      <strong>${esc(actor(e))}</strong><span>${esc(label(e.type))}${e.previousSpanId ? " · 改派" : ""}${e.reason ? ` · ${esc(e.previousSpanId && e.reason === "provider_failed" ? "前次执行失败" : reasonText(e.reason))}` : ""}</span>${badge(e.status)}</button>`).join("")
      || `<div class="empty-state">当前范围没有匹配的事件。</div>`;
    pager("event-pages", eventPage, (eventPage + 1) * pageSize < rows.length);
    if (focus) {
      const row = $("rows").querySelector('[aria-pressed="true"]');
      if (row) {
        const viewport = $("stream");
        const bounds = viewport.getBoundingClientRect();
        const item = row.getBoundingClientRect();
        if (item.top < bounds.top) viewport.scrollTop += item.top - bounds.top;
        else if (item.bottom > bounds.bottom) viewport.scrollTop += item.bottom - bounds.bottom;
      }
    }
  }

  function player() {
    const e = snapshot[cursor];
    $("live").hidden = live && !manual;
    $("live").textContent = live ? "跟随当前任务" : `回到现场 · #${history.high}`;
    $("ticks").innerHTML = snapshot.map((item, index) => {
      if (!item.previousSpanId && !abnormal(item)) return "";
      const pos = 100 * index / Math.max(1, snapshot.length - 1);
      return `<span class="${item.previousSpanId ? "trace-reassigned" : "trace-fault"}" style="left:${pos}%">${item.previousSpanId ? "◆" : "▲"}</span>`;
    }).join("");
    $("seek").max = String(Math.max(0, snapshot.length - 1));
    $("seek").value = String(Math.max(0, cursor));
    $("seek").disabled = !e;
    $("seek").setAttribute("aria-valuetext", e ? `#${e.seq} ${stamp(e.ts)}` : "暂无事件");
    $("current").innerHTML = e ? `<strong>截至 #${e.seq}</strong> <span class="trace-moment" title="${esc(e.ts)} · ${esc(e.type)}">${esc(stamp(e.ts))} · ${esc(e.type)}</span> ${badge(e.status)}` : "尚无记录";
    $("play").textContent = playTimer ? "暂停" : cursor === snapshot.length - 1 ? "从头回放" : "播放";
    $("play").disabled = snapshot.length < 2;
    $("prev").disabled = $("start").disabled = cursor <= 0;
    $("next").disabled = cursor >= snapshot.length - 1;
    $("problem").disabled = !snapshot.some(abnormal);
    $("retry").disabled = !snapshot.some(item => item.previousSpanId);
  }

  function seek(index) {
    const e = snapshot[index];
    if (e) jump(e.seq);
  }

  function play() {
    if (playTimer) {
      stopPlay();
      paint();
      return;
    }
    if (cursor >= snapshot.length - 1) seek(0);
    live = false;
    const tick = () => {
      const next = snapshot[cursor + 1];
      if (!next) {
        stopPlay();
        paint(true);
        return;
      }
      const speed = Number($("rate").value);
      const delta = Math.max(0, Date.parse(next.ts) - Date.parse(snapshot[cursor].ts));
      const wait = speed ? ($("skip").checked ? Math.min(delta, 3000) : delta) / speed : 850;
      const advance = remaining => {
        // Browser timeouts are signed 32-bit. Preserve long historical gaps.
        const block = Math.min(remaining, 2147483647);
        playTimer = setTimeout(() => {
          if (remaining > block) return advance(remaining - block);
          cursor++;
          selected = next.spanId;
          pinned = next.seq;
          tick();
        }, block);
      };
      advance(wait);
      paint(true);
    };
    tick();
  }

  $("status").replaceChildren(new Option("全部结果", ""), new Option("含超时", "timeout"),
    new Option("记录有缺口", "gap"), ...[...statuses].slice(0, 14).map(([id, name]) => new Option(name, id)));
  $("query").addEventListener("submit", e => { e.preventDefault(); void search(); });
  $("query").addEventListener("reset", () => {
    archivePage = 0;
    queueMicrotask(() => { if (active && view === "archive") void search(); });
  });
  $("filter").addEventListener("change", () => {
    eventPage = 0;
    paint();
  });
  $("seek").addEventListener("keydown", event => {
    const slider = event.currentTarget;
    handleTraceKey(event, cursor, snapshot.length, index => {
      seek(index);
      if (document.activeElement !== slider) slider.focus({ preventScroll: true });
    });
  });
  $("seek").addEventListener("input", e => {
    const index = Number(e.target.value);
    if (index !== cursor) seek(index);
  });
  $("play").addEventListener("click", play);
  for (const name of ["rate", "skip"]) {
    $(name).addEventListener("change", () => {
      if (playTimer) {
        stopPlay();
        play();
      }
    });
  }
  $("start").addEventListener("click", () => seek(0));
  $("prev").addEventListener("click", () => seek(cursor - 1));
  $("next").addEventListener("click", () => seek(cursor + 1));
  $("problem").addEventListener("click", () => seek(snapshot.findIndex(abnormal)));
  $("retry").addEventListener("click", () => {
    seek(retryIndex(snapshot, cursor));
  });
  function updateAnalyticsButtons() {
    for (const [id, mode] of [["btn-compare", "compare"], ["btn-critical", "critical"], ["btn-diagnose", "diagnose"]]) {
      $(id)?.setAttribute("aria-pressed", String(analyticsMode === mode));
    }
  }

  function fmtCostHonest(usd) {
    return usd == null ? "未上报" : `$${Number(usd).toFixed(4)}`;
  }

  function fmtDeltaMs(ms) {
    if (ms == null) return "未上报";
    return `${ms >= 0 ? "+" : ""}${ms} ms`;
  }

  async function toggleAnalytics(mode) {
    const box = $("analytics-panel");
    if (!box || !history) return;
    if (analyticsMode === mode) {
      analyticsMode = null;
      box.hidden = true;
      box.replaceChildren();
      updateAnalyticsButtons();
      return;
    }
    analyticsMode = mode;
    updateAnalyticsButtons();
    box.hidden = false;
    box.innerHTML = `<div class="meta-text">正在计算 ${esc(mode)} 分析…</div>`;

    const { runId, projectId, previousRunId } = history.summary;
    try {
      if (mode === "diagnose") {
        const d = await read(path(runId, "/diagnose", { projectId }));
        if (analyticsMode !== "diagnose") return;
        box.innerHTML = `
          <div class="trace-bar">
            <strong>自动故障诊断 (Auto Diagnosis)</strong>
            <span class="pill ${d.healthy ? "pill-ok" : d.failureMode ? "pill-err" : "pill-info"}">${d.healthy ? "通过" : esc(reasonText(d.stopReason || d.failureMode || d.status))}</span>
          </div>
          ${d.healthy
            ? `<div class="meta-text">本地执行已通过，交付和线上状态请查看独立回执。</div>`
            : !d.failureMode && d.status === "waiting" ? `<div class="meta-text">等待人工审批，请先核对同一需求的后续运行。</div>`
            : `<div class="trace-analytics-grid">
                <div class="trace-analytics-card">
                  <strong>首个故障点</strong>
                  ${d.firstFailureSpan
                    ? `<div><button type="button" class="trace-text" data-span="${esc(d.firstFailureSpan.spanId)}">${esc(nodeName(d.firstFailureSpan))}</button> · ${esc(statusName(d.firstFailureSpan.status))}${d.firstFailureSpan.reason ? ` (${esc(reasonText(d.firstFailureSpan.reason))})` : ""}</div>
                       <div class="meta-text">阶段: ${esc(label(d.firstFailureSpan.stage || "--"))} · 执行者: ${esc(label(d.firstFailureSpan.providerId || d.firstFailureSpan.role || "--"))}</div>`
                    : `<div class="meta-text">未定位到具体失败 Span</div>`}
                </div>
                <div class="trace-analytics-card">
                  <strong>重试与降级链 (${d.retryChain.length})</strong>
                  <div class="meta-text">${d.fallbackAttempted ? "已触发降级/重试" : "未触发降级"}</div>
                  ${d.retryChain.map(s => `<div class="mono">#${esc(s.attempt ?? "-")} ${esc(s.spanId)} → ${esc(s.status)}${s.providerId ? ` (${esc(s.providerId)})` : ""}</div>`).join("") || `<div class="meta-text">无重试链</div>`}
                </div>
                <div class="trace-analytics-card">
                  <strong>影响面与修复建议</strong>
                  <div class="meta-text">受影响节点: ${esc(d.affectedNodeIds.join(", ") || "无")} · 受影响 Span: ${d.affectedSpans.length}</div>
                  <ul style="margin:0;padding-left:16px;">${d.remediationHints.map(h => `<li>${esc(h)}</li>`).join("") || "<li>无额外建议</li>"}</ul>
                </div>
              </div>`}`;
        return;
      }

      if (mode === "critical") {
        const cp = await read(path(runId, "/critical-path", { projectId }));
        if (analyticsMode !== "critical") return;
        const total = Math.max(1, cp.totalDurationMs || 0);
        const activePct = Math.round(((cp.activeExecutionMs || 0) / total) * 100);
        const waitPct = 100 - activePct;
        box.innerHTML = `
          <div class="trace-bar">
            <strong>关键路径耗时分析 (Critical Path)</strong>
            <span class="meta-text num">总耗时 ${elapsed(cp.totalDurationMs)} · 有效执行 ${elapsed(cp.activeExecutionMs)} · 等待 ${elapsed(cp.waitingMs)} (${Math.round((cp.waitRatio || 0) * 100)}%)</span>
          </div>
          <div class="trace-timing-bar" title="有效执行 ${activePct}% / 等待 ${waitPct}%">
            <div class="trace-timing-active" style="width:${activePct}%"></div>
            <div class="trace-timing-wait" style="width:${waitPct}%"></div>
          </div>
          <div class="trace-analytics-grid">
            <div class="trace-analytics-card">
              <strong>关键路径 Span (Top ${cp.criticalPath.spans.length})</strong>
              ${cp.criticalPath.spans.slice(0, 6).map(s =>
                `<div class="item-box-row">
                  <button type="button" class="trace-text" data-span="${esc(s.spanId)}" title="${esc(s.spanId)}">${esc(nodeName(s))}</button>
                  <span class="num">${elapsed(s.totalMs)} (${Math.round((s.shareOfCriticalPath || 0) * 100)}%)</span>
                </div>`).join("") || `<div class="meta-text">暂无计时 Span</div>`}
            </div>
            <div class="trace-analytics-card">
              <strong>最慢节点 (Top Nodes)</strong>
              ${cp.slowestNodes.slice(0, 5).map(n =>
                `<div class="item-box-row"><span class="mono">${esc(n.nodeId)}</span><span class="num">${elapsed(n.totalMs)} (exec ${elapsed(n.activeMs)} / wait ${elapsed(n.waitingMs)})</span></div>`
              ).join("") || `<div class="meta-text">暂无节点统计</div>`}
            </div>
            <div class="trace-analytics-card">
              <strong>最慢阶段 (Top Stages)</strong>
              ${cp.slowestStages.slice(0, 5).map(st =>
                `<div class="item-box-row"><span class="mono">${esc(st.stage)}</span><span class="num">${elapsed(st.totalMs)}</span></div>`
              ).join("") || `<div class="meta-text">暂无阶段统计</div>`}
            </div>
          </div>`;
        return;
      }

      if (mode === "compare") {
        let candidates = archiveRows;
        if (!candidates.length) {
          const data = await read(path(null, "", { projectId, limit: 25 }));
          candidates = data.traces || [];
        }
        const others = candidates.filter(r => r.runId !== runId);
        const defaultRunA = previousRunId && others.some(r => r.runId === previousRunId)
          ? previousRunId
          : others[0]?.runId;
        if (!defaultRunA) {
          box.innerHTML = `<div class="trace-bar"><strong>跨运行对比 (Run Diff)</strong></div><div class="meta-text">当前工厂/项目下暂无其他运行可供对比。</div>`;
          return;
        }
        await renderCompareResult(box, defaultRunA, runId, projectId, others);
      }
    } catch (err) {
      box.innerHTML = `<div class="error-text">分析失败: ${esc(err.message)}</div>`;
    }
  }

  async function renderCompareResult(box, runA, runB, projectId, others) {
    const diff = await read(path(null, "/compare", { runA, runB, projectId }));
    if (analyticsMode !== "compare") return;
    const options = others.map(r =>
      `<option value="${esc(r.runId)}" ${r.runId === runA ? "selected" : ""}>${esc(titleFor(r))} · ${esc(stamp(r.startedAt))} (${esc(statusName(r.status))})</option>`
    ).join("");
    box.innerHTML = `
      <div class="trace-bar">
        <strong>跨运行对比 (Run Diff)</strong>
        <div class="action-group">
          <label class="meta-text">基准 Run A:
            <select id="trace-compare-run-a" class="select-sm">${options}</select>
          </label>
          <span class="meta-text mono">vs 当前 Run B: ${esc(runB)}</span>
        </div>
      </div>
      <div class="trace-analytics-grid">
        <div class="trace-analytics-card">
          <strong>状态与耗时变化</strong>
          <div>结果: ${badge(diff.statusTransition.from)} → ${badge(diff.statusTransition.to)}</div>
          <div class="num">总耗时变化: ${esc(fmtDeltaMs(diff.durationDeltaMs))} (A: ${elapsed(diff.durationMsA)} / B: ${elapsed(diff.durationMsB)})</div>
          <div class="num">已知费用: A ${esc(fmtCostHonest(diff.knownCostUsdA))} · B ${esc(fmtCostHonest(diff.knownCostUsdB))} · 差值 ${diff.knownCostDeltaUsd == null ? "未上报" : `$${diff.knownCostDeltaUsd.toFixed(4)}`}</div>
        </div>
        <div class="trace-analytics-card">
          <strong>首个分歧点 &amp; 路由变化</strong>
          ${diff.firstDivergence
            ? `<div>分歧 Span: <button type="button" class="trace-text" data-span="${esc(diff.firstDivergence.spanId)}">${esc(diff.firstDivergence.spanId)}</button> (${esc(diff.firstDivergence.reason)})</div>`
            : `<div class="meta-text">未检测到分歧点</div>`}
          ${diff.routeDeltas.map(rd => `<div class="mono">${esc(rd.role || rd.spanIdB || rd.spanIdA)}: ${esc(rd.providerFrom)}/${esc(rd.modelFrom)} → ${esc(rd.providerTo)}/${esc(rd.modelTo)}</div>`).join("") || `<div class="meta-text">模型与路由无变化</div>`}
        </div>
        <div class="trace-analytics-card">
          <strong>验证项变化 (${diff.checkDiffs.length})</strong>
          ${diff.checkDiffs.map(cd => `<div class="item-box-row"><span class="mono">${esc(cd.nodeId || cd.key)}</span><span class="pill ${cd.outcome === "fixed" ? "pill-ok" : cd.outcome === "regressed" ? "pill-err" : "pill-muted"}">${esc(cd.outcome)}</span></div>`).join("") || `<div class="meta-text">无验证项差异</div>`}
        </div>
      </div>`;

    document.getElementById("trace-compare-run-a")?.addEventListener("change", (e) => {
      void renderCompareResult(box, e.target.value, runB, projectId, others);
    });
  }

  $("btn-compare")?.addEventListener("click", () => void toggleAnalytics("compare"));
  $("btn-critical")?.addEventListener("click", () => void toggleAnalytics("critical"));
  $("btn-diagnose")?.addEventListener("click", () => void toggleAnalytics("diagnose"));
  $("range").addEventListener("click", () => {
    $("coverage").hidden = !$("coverage").hidden;
    $("range").setAttribute("aria-expanded", String(!$("coverage").hidden));
  });
  $("reconnect").addEventListener("click", () => void connect(true));
  $("live").addEventListener("click", () => {
    stopPlay();
    live = true;
    manual = false;
    selected = pinned = undefined;
    $("filter").value = "all";
    paint(true);
    void connect(true);
  });
  panel.addEventListener("click", event => {
    const button = event.target.closest("button");
    if (!button || $("map").contains(button)) return;
    const data = button.dataset;
    if (data.traceView) show(data.traceView);
    if (data.record != null) {
      const record = archiveRows[Number(data.record)];
      void open(record.runId, record.projectId, "replay" in data);
    }
    if (data.page != null) {
      if (view === "archive") void search(Number(data.page));
      else {
        eventPage = Number(data.page);
        paint();
      }
    }
    if ("origin" in data) void open(history.summary.previousRunId, history.summary.projectId);
    if ("related" in data) {
      $("filter").value = "related";
      show(view === "graph" ? "events" : "graph");
    }
    if (data.span) select(data.span);
    if (data.jump) jump(Number(data.jump));
    if (data.inspect) {
      proof = data.inspect === "proof";
      paint();
    }
  });
  window.addEventListener("pagehide", disconnect);
  window.addEventListener("pageshow", event => { if (event.persisted && active) void connect(true); });
  return { reset, setProjects, toggle };
}
