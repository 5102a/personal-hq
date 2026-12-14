// The projection owns causal references and their first declaration sequences.
// Geometry is computed only from that prefix, never from relative timestamps.
const relations = { dispatch: "派单", call: "调用", link: "依赖", previous: "前次尝试", parent: "归属" };
const kinds = {
  run: "调度", stage: "阶段", dispatch: "派单", agent: "执行者", tool: "工具", check: "检查",
  gate: "门禁", approval: "审批", wait: "等待", signal: "信号", decision: "决策",
  observation: "观测", intervention: "干预", artifact: "产物",
};
const statuses = {
  queued: "◷ 排队", running: "▶ 执行中", waiting: "◷ 等待", passed: "✓ 通过", failed: "× 失败",
  cancelled: "⊘ 已取消", skipped: "↷ 跳过", unknown: "? 未知", blocked: "Ⅱ 阻塞", rejected: "× 拒绝",
  confirmed: "✓ 已确认", rolled_back: "↶ 已回滚", review: "◷ 待复核", stale: "◴ 已过期",
};
const cardWidth = 174, cardHeight = 98, stepX = cardWidth + 52, stepY = cardHeight + 30, pad = 22;

function parentRelation(span, parent) {
  if (span.kind === "tool" || (span.kind === "agent" && parent?.kind === "agent")) return "call";
  if (span.kind === "agent" && parent?.kind === "dispatch") return "dispatch";
  return "parent";
}

// Visit prerequisites iteratively so even long traces or malformed cycles terminate.
// Keep bad references inspectable without drawing a fictitious node or causal arrow.
function orderNodes(nodes) {
  const ordered = [];
  for (const root of nodes.values()) {
    if (root.done) continue;
    const stack = [root];
    while (stack.length) {
      const node = stack.at(-1);
      node.visiting = true;
      const edge = node.incoming[node.cursor];
      if (!edge) {
        node.visiting = false;
        node.done = true;
        ordered.push(stack.pop());
        continue;
      }
      if (!edge.from) edge.issue = "来源未知";
      else if (edge.from.visiting) edge.issue = "循环引用";
      else if (!edge.from.done) {
        stack.push(edge.from);
        continue;
      }
      node.cursor++;
    }
  }
  return ordered;
}

// The overview uses lanes, not a timeline. Only collapse a dispatch when the
// complete run -> stage -> dispatch -> agent ancestry is actually recorded.
// Original references stay intact for the inspector and the full graph.
function overviewGraph(nodes, edges, selection, foldTools) {
  const lanes = [[], [], [], []];
  const overviewEdges = [];
  const compressed = new Set();
  const parent = node => node?.incoming.find(e => !e.issue && (e.type === "parent" || e.type === "dispatch"))?.from;
  for (const node of nodes.values()) {
    const s = node.span;
    const exceptional = !["passed", "confirmed", "skipped"].includes(s.status);
    const required = s.spanId === selection || node.incoming.some(e => e.issue);
    let lane;
    if (s.kind === "run") lane = 0;
    else if (s.kind === "agent" || (s.kind === "dispatch" && (required || exceptional))) lane = 1;
    else if ((s.kind === "tool" && (!foldTools || required)) || s.kind === "check") lane = 2;
    else if (["gate", "approval"].includes(s.kind) || (s.kind === "wait" && exceptional)) lane = 3;
    else if (required || (exceptional && !(s.kind === "tool" && foldTools))) lane = s.kind === "stage" ? 0 : 3;
    node.hidden = lane === undefined;
    if (node.hidden) continue;
    lanes[lane].push(node);
    const dispatch = parent(node);
    const stage = parent(dispatch);
    const run = parent(stage);
    if (s.kind === "agent" && dispatch?.span.kind === "dispatch" && stage?.span.kind === "stage" &&
        run?.span.kind === "run" && dispatch.span.type === "dispatch.sent") {
      if (dispatch.span.spanId === selection || dispatch.incoming.some(e => e.issue) ||
          dispatch.span.status !== "passed") continue;
      const seq = dispatch.span.seq;
      compressed.add(node);
      overviewEdges.push({ from: run, to: node, id: run.span.spanId, via: [stage.span, dispatch.span], type: "dispatch", seq });
    }
  }
  const columns = lanes.filter(column => column.length);
  const rows = Math.max(0, ...columns.map(c => c.length));
  columns.forEach((column, rank) => {
    column.forEach((node, i) => {
      node.row = Math.floor((rows - column.length) / 2) + i;
      node.rank = rank;
      node.x = pad + rank * stepX;
      node.y = pad + node.row * stepY;
    });
  });
  for (const edge of edges) {
    if (edge.issue || edge.from.hidden || edge.to.hidden) continue;
    // Containment is still available below each card. A long ownership line
    // across unrelated attempts would resemble a handoff or a gate dependency.
    if (edge.type === "parent" && edge.to.rank > edge.from.rank + 1) continue;
    if (edge.to.rank < edge.from.rank) continue;
    if (edge.type === "dispatch" && compressed.has(edge.to)) continue;
    overviewEdges.push(edge);
  }
  return { columns, overviewEdges, rows };
}

export function buildTraceGraph(projection, foldTools = false, focusId, overviewSelection) {
  const nodes = new Map(), edges = [];
  for (const span of projection.spans) {
    nodes.set(span.spanId, {
      span, rank: 0, cursor: 0, incoming: [], outgoing: [], hidden: foldTools && span.kind === "tool",
    });
  }
  for (const to of nodes.values()) {
    const s = to.span;
    function add(id, seq, type) {
      if (!id) return;
      const from = nodes.get(id);
      const edge = { id, from, to, seq, type };
      edges.push(edge);
      to.incoming.push(edge);
      from?.outgoing.push(edge);
    }
    add(s.parentSpanId, s.parentSeq, parentRelation(s, nodes.get(s.parentSpanId)?.span));
    add(s.previousSpanId, s.previousSeq, "previous");
    s.links?.forEach((id, i) => add(id, s.linkSeqs?.[i], "link"));
  }
  const ordered = orderNodes(nodes);
  if (overviewSelection) {
    const { columns, rows, overviewEdges } = overviewGraph(nodes, edges, overviewSelection, foldTools);
    return layout(nodes, edges, columns, rows, overviewEdges);
  }
  const focus = nodes.get(focusId);
  if (focus) {
    const adjacent = new Set([focus, ...focus.incoming.map(e => e.from), ...focus.outgoing.map(e => e.to)]);
    for (const node of ordered) node.hidden = node !== focus && (node.hidden || !adjacent.has(node));
  }
  const columns = [];
  let rows = 0;
  for (const node of ordered) {
    if (node.hidden) continue;
    // Folding omits edges; it never reparents descendants to a visible ancestor.
    const sources = node.incoming.filter(e => !e.issue && !e.from.hidden).map(e => e.from);
    node.rank = sources.reduce((n, src) => Math.max(n, src.rank + 1), 0);
    const column = columns[node.rank] ??= [];
    rows = Math.max(rows, column.push(node));
  }
  // Adjacent branches retain their upstream order. Keep every rank on a common
  // row grid so long dependency lines can travel through the gaps between rows.
  for (const column of columns) {
    for (const node of column) {
      const sources = node.incoming.filter(e => !e.issue && !e.from.hidden);
      node.anchor = sources.reduce((n, e) => n + e.from.row, 0) / (sources.length || 1);
    }
    column.sort((a, b) => a.anchor - b.anchor || a.span.startSeq - b.span.startSeq);
    column.forEach((node, i) => {
      node.row = Math.round((rows - column.length) / 2) + i;
      node.x = pad + node.rank * stepX;
      node.y = pad + node.row * stepY;
    });
  }
  return layout(nodes, edges, columns, rows);
}

function layout(nodes, edges, columns, rows, overviewEdges) {
  return {
    nodes, edges, columns, overviewEdges,
    width: columns.length * stepX - (stepX - cardWidth) + 2 * pad,
    height: rows * stepY - (stepY - cardHeight) + 2 * pad,
  };
}

function heading(span) {
  switch (span.kind) {
    case "run": return "Software Factory";
    case "tool": return span.tool || span.type;
    case "artifact": return span.type === "receipt.written" ? "运行回执" : span.type;
    case "gate": return span.stage === "gate" ? "流程门禁" : span.nodeId || span.type;
    case "decision":
      if (span.type === "dispatch.retry") return "重新派单";
      if (span.type === "dispatch.blocked") return "暂停派单";
      return span.nodeId || span.type;
    case "agent":
    case "dispatch": return span.providerId || "执行者未知";
    default: return span.nodeId || span.stage || span.type;
  }
}

function duration(ms) {
  if (ms == null) return "耗时未知";
  if (ms < 1000) return ms + "ms";
  if (ms < 60000) return +(ms / 1000).toFixed(1) + "s";
  return Math.floor(ms / 60000) + "m " + Math.floor(ms % 60000 / 1000) + "s";
}

function element(tag, className, text) {
  const el = document.createElement(tag);
  el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

function button(label, action, title = label) {
  const el = element("button", "tg-button", label);
  el.type = "button";
  el.title = title;
  el.setAttribute("aria-label", title);
  el.onclick = action;
  return el;
}

function card(node, selected, onSelect, reasonText) {
  const s = node.span;
  const el = element("button", "tg-card");
  el.type = "button";
  el.style.left = node.x + "px";
  el.style.top = node.y + "px";
  el.style.width = cardWidth + "px";
  el.style.height = cardHeight + "px";
  el.dataset.spanId = s.spanId;
  el.dataset.status = s.status;
  el.setAttribute("aria-pressed", String(selected));
  el.onclick = () => onSelect(s.spanId);

  const top = element("span", "tg-row");
  const attempt = s.attempt != null ? " · 第 " + s.attempt + " 次" : "";
  const category = s.kind === "agent" && s.role ? s.role : kinds[s.kind];
  top.append(element("span", "tg-detail", category + attempt), element("span", "tg-seq", "#" + s.startSeq));
  const reason = s.reason || "";
  let status = statuses[s.status];
  if (/timeout|timed_out/i.test(reason) && s.status === "failed") status = "× 超时";
  if (s.type === "dispatch.sent") status = "✓ 已发出";
  if (s.type === "dispatch.selected") status = "▶ 已选定";
  const elapsed = s.durationMs == null && s.waitingMs != null ? "等待 " + duration(s.waitingMs) : duration(s.durationMs);
  const bottom = element("span", "tg-row");
  bottom.append(element("strong", "tg-status", status), element("span", "", elapsed));
  const evidence = s.evidenceRefs?.length ? "证据 " + s.evidenceRefs.length : "";
  const previous = node.incoming.find(e => e.type === "previous" && !e.issue)?.from;
  const handoff = previous ? (previous.span.providerId && s.providerId && previous.span.providerId !== s.providerId
    ? "改派自 " + heading(previous.span) : "前次 #" + previous.span.startSeq) : "";
  const meta = s.kind === "run" ? s.specId : s.role || s.stage || s.model;
  const issue = node.incoming.find(e => e.issue)?.issue;
  const why = s.previousSpanId && reason === "provider_failed" ? "前次执行失败"
    : reason && reason !== s.status ? reasonText?.(reason) || reason : "";
  const title = heading(s);
  const detail = [issue, s.superseded ? "旧修订" : "", handoff, meta, why, evidence]
    .filter(item => item && item !== title && item !== category && item !== s.status);
  const subtitle = [...new Set(detail)].join(" · ");
  const fallback = s.kind === "agent" ? s.model || kinds[s.kind] : s.type === title ? "事件 #" + s.seq : s.type;
  el.append(top, element("b", "tg-name", title), element("span", "tg-detail", subtitle || fallback), bottom);
  el.title = [top.textContent, title, subtitle || fallback, status, elapsed, s.spanId].join(" · ");
  return el;
}

function svg(tag, attributes = {}) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes)) el.setAttribute(name, String(value));
  return el;
}

function edgeLabel(edge) {
  const path = [edge.id, ...(edge.via || []).map(s => s.spanId), edge.to.span.spanId].join(" → ");
  return [relations[edge.type], path, edge.issue,
    edge.seq ? "声明事件 #" + edge.seq : ""].filter(Boolean).join(" ");
}

function wire(edge, active, onJump) {
  const { from, to, type, seq } = edge;
  const x = from.x + cardWidth, y = from.y + cardHeight / 2;
  const endX = to.x - 1, endY = to.y + cardHeight / 2;
  let d = `M${x} ${y}`;
  let arrow = `M${endX - 8} ${endY - 4} l8 4 -8 4Z`;
  if (to.rank === from.rank) {
    // Keep retry and child calls in their own lane. Use the outside gutter
    // for non-adjacent rows so arrows never pass through intervening cards.
    const down = to.row > from.row;
    const stop = to.y + (down ? -1 : cardHeight + 1);
    const start = from.y + (down ? cardHeight : 0);
    const mid = x - cardWidth / 2, dir = down ? 1 : -1;
    d = `M${mid} ${start} V${start + dir * 12}`;
    if (Math.abs(to.row - from.row) > 1) d += ` H${x + 13} V${stop - dir * 12} H${mid}`;
    d += ` V${stop - dir * 6}`;
    arrow = `M${mid - 4} ${stop - dir * 8} l4 ${dir * 8} 4 ${-dir * 8}Z`;
  } else if (to.rank === from.rank + 1) {
    d += ` C${x + 28} ${y} ${endX - 32} ${endY} ${endX - 6} ${endY}`;
  } else {
    // Skip ranks via inter-row gutters. Separate tracks for parallel references.
    const lane = (to.rank + to.row) % 5 - 2;
    const mid = y + (endY < y ? -1 : 1) * stepY / 2 + lane * 4;
    d += ` H${x + 15 + lane * 3} V${mid} H${endX - 18 + lane * 3} V${endY} H${endX - 6}`;
  }
  const group = svg("g", { class: "tg-" + type + (active ? " tg-active" : "") });
  const title = svg("title");
  title.textContent = edgeLabel(edge);
  group.append(title, svg("path", { d, class: "tg-line" }),
    svg("path", { d: arrow, fill: "currentColor" }));
  if (onJump && seq) {
    group.append(svg("path", { d, class: "tg-hit" }));
    group.onclick = () => onJump(seq, edge.via?.at(-1).spanId ?? to.span.spanId);
  }
  return group;
}

function neighbors(node, choose, onJump, overviewEdges) {
  const panel = element("div", "tg-neighbors");
  const routes = overviewEdges?.filter(e => e.via && (e.from === node || e.to === node)) ?? [];
  const related = new Set([...routes, ...node.incoming, ...node.outgoing]);
  if (!related.size) panel.textContent = "当前节点暂无已声明的关联";
  for (const edge of related) {
    const upstream = edge.to === node;
    const other = upstream ? edge.from : edge.to;
    const label = (upstream ? "← " : "→ ") + relations[edge.type];
    const name = other ? "#" + other.span.startSeq + " " + heading(other.span) : edge.id;
    const item = element("span", "tg-relation tg-" + edge.type);
    const select = button(label + " · " + name, () => choose(other), edgeLabel(edge));
    select.disabled = !other;
    item.append(select);
    if (edge.issue) item.append(element("span", "tg-warning", edge.issue));
    if (edge.seq && onJump) {
      const source = edge.via?.at(-1) || edge.to.span;
      item.append(button((edge.via ? "发出 #" : "声明 #") + edge.seq, () => onJump(edge.seq, source.spanId),
        "跳到" + edgeLabel(edge)));
    }
    panel.append(item);
  }
  return panel;
}

const instances = new WeakMap();

export function renderTraceGraph(target, options) {
  const { projection, selectedSpanId, onSelect, onJump, focus } = options;
  instances.get(target)?.observer?.disconnect();
  if (!projection.spans.length) {
    target.replaceChildren(element("p", "tg-empty", "截至此刻还没有可展示的调度记录"));
    instances.delete(target);
    return;
  }
  const traceId = projection.spans[0].traceId;
  let state = instances.get(target);
  if (state?.traceId !== traceId) {
    state = { traceId, fold: false };
    instances.set(target, state);
  }
  const old = state.viewport;
  const scroll = old && [old.scrollLeft, old.scrollTop];
  const activeElement = target.contains(document.activeElement) ? document.activeElement : null;
  const refresh = () => renderTraceGraph(target, { ...options, focus: false });
  const tools = projection.spans.filter(s => s.kind === "tool");
  const running = projection.spans.filter(s => !s.superseded &&
    ["running", "waiting", "queued", "review"].includes(s.status))
    .sort((a, b) => b.seq - a.seq);
  const current = running.find(s => s.kind !== "run" && s.kind !== "stage") || running[0];
  const selection = projection.spans.find(s => s.spanId === selectedSpanId) || current || projection.spans[0];
  if (selection.kind === "tool") state.fold = false;
  const overview = !state.full && !state.nearby;
  const graph = buildTraceGraph(projection, state.fold, state.nearby ? selection.spanId : undefined,
    overview ? selection.spanId : undefined);
  const visible = graph.columns.flat();
  const selected = graph.nodes.get(selection.spanId);

  const shell = element("section", "tg-shell");
  const toolbar = element("div", "tg-toolbar");
  const modes = element("div", "tg-modes");
  for (const [name, full] of [["调度概览", false], ["完整链路", true]]) {
    const mode = button(name, () => {
      state.full = full;
      state.nearby = false;
      state.zoom = undefined;
      refresh();
    });
    mode.setAttribute("aria-pressed", String(!state.nearby && !!state.full === full));
    modes.append(mode);
  }
  const legend = element("div", "tg-legend");
  const actions = element("div", "tg-actions");
  const viewport = element("div", "tg-viewport");
  viewport.tabIndex = 0;
  viewport.setAttribute("role", "group");
  viewport.setAttribute("aria-label", "调度拓扑，可滚动。聚焦节点后按左右键查看上游、下游，按上下键浏览同列");
  const bounds = element("div", "tg-bounds");
  const canvas = element("div", "tg-canvas");
  canvas.style.width = graph.width + "px";
  canvas.style.height = graph.height + "px";
  const lines = svg("svg", { width: graph.width, height: graph.height, "aria-hidden": true });
  canvas.append(lines);
  const drawn = graph.overviewEdges || graph.edges.filter(e => !e.issue && !e.from.hidden && !e.to.hidden);
  const highlighted = e => e.from === selected || e.to === selected;
  for (const [key, label] of Object.entries(relations)) {
    if (drawn.some(edge => edge.type === key)) legend.append(element("span", "tg-" + key, label));
  }
  if (overview && visible.length < projection.spans.length) {
    legend.append(element("small", "tg-collapsed", "已折叠 " + (projection.spans.length - visible.length) + " 个节点"));
  }
  const problems = graph.edges.filter(e => e.issue);
  const choose = node => onSelect(node.span.spanId);
  if (problems.length) {
    const index = problems.findIndex(e => e.to === selected);
    const next = problems[(index + 1) % problems.length];
    legend.append(button(problems.length + " 条引用异常", () => choose(next.to),
      "定位异常引用 · " + edgeLabel(next)));
  }
  for (const edge of drawn.sort((a, b) => Number(highlighted(a)) - Number(highlighted(b)))) {
    lines.append(wire(edge, highlighted(edge), onJump));
  }
  const buttons = new Map();
  for (const node of visible) {
    const el = card(node, node === selected, onSelect, options.reasonText);
    buttons.set(node.span.spanId, el);
    canvas.append(el);
  }
  bounds.append(canvas);
  viewport.append(bounds);
  toolbar.append(modes, actions, legend);
  shell.append(toolbar, viewport, neighbors(selected, choose, onJump, graph.overviewEdges));
  target.replaceChildren(shell);

  function center(node) {
    viewport.scrollLeft = (node.x + cardWidth / 2) * state.scale - viewport.clientWidth / 2;
    viewport.scrollTop = (node.y + cardHeight / 2) * state.scale - viewport.clientHeight / 2;
  }
  function locate(node) {
    buttons.get(node.span.spanId)?.focus({ preventScroll: true });
    center(node);
  }
  canvas.onkeydown = event => {
    const node = graph.nodes.get(event.target.dataset.spanId);
    if (!node) return;
    const column = graph.columns[node.rank];
    const directions = {
      ArrowLeft: () => drawn.find(e => e.to === node && e.from.rank < node.rank)?.from,
      ArrowRight: () => drawn.find(e => e.from === node && e.to.rank > node.rank)?.to,
      ArrowUp: () => column[column.indexOf(node) - 1],
      ArrowDown: () => column[column.indexOf(node) + 1],
      Home: () => visible[0],
      End: () => visible.at(-1),
    };
    if (!Object.hasOwn(directions, event.key)) return;
    event.preventDefault();
    const next = directions[event.key]();
    if (next) locate(next);
  };
  const zoom = delta => {
    state.zoom = Math.min(1.6, Math.max(0.45, state.scale + delta));
    refresh();
  };
  const nearby = button(state.nearby ? "显示全部" : "只看相邻", () => {
    state.nearby = !state.nearby;
    refresh();
  }, "切换全部节点与选中节点的直接关联");
  nearby.setAttribute("aria-pressed", String(!!state.nearby));
  actions.append(nearby);
  if (tools.length) {
    const fold = button((state.fold ? "展开工具 " : "收起工具 ") + tools.length, () => {
      state.fold = !state.fold;
      refresh();
    });
    fold.disabled = selected.span.kind === "tool";
    if (fold.disabled) fold.title = "先选择工具以外的节点即可收起工具";
    actions.append(fold);
  }
  if (current) {
    actions.append(button("当前执行", () => {
      if (selected === graph.nodes.get(current.spanId)) locate(selected);
      else onSelect(current.spanId);
    }, "定位当前执行或等待的节点 · " + heading(current)));
  }
  const zoomLabel = button("", () => { state.zoom = 1; refresh(); }, "恢复 100% 缩放");
  actions.append(button("定位", () => locate(selected), "定位选中节点"),
    button("−", () => zoom(-0.15), "缩小拓扑"), zoomLabel, button("+", () => zoom(0.15), "放大拓扑"),
    button("全览", () => { state.zoom = "fit"; refresh(); }, "缩放至完整拓扑"));

  const oldScale = state.scale;
  state.viewport = viewport;
  function resize() {
    const fit = Math.min(1, viewport.clientWidth / graph.width, viewport.clientHeight / graph.height) || 1;
    const scale = state.zoom === "fit" ? fit : state.zoom ?? Math.max(0.94, fit);
    state.scale = scale;
    bounds.style.width = graph.width * scale + "px";
    bounds.style.height = graph.height * scale + "px";
    canvas.style.transform = "scale(" + scale + ")";
    zoomLabel.textContent = Math.round(scale * 100) + "%";
  }
  resize();
  let lastWidth = viewport.offsetWidth, lastHeight = viewport.offsetHeight;
  if (typeof ResizeObserver !== "undefined") {
    state.observer = new ResizeObserver(() => {
      if (!viewport.offsetWidth || lastWidth === viewport.offsetWidth && lastHeight === viewport.offsetHeight) return;
      lastWidth = viewport.offsetWidth;
      lastHeight = viewport.offsetHeight;
      resize();
      center(selected);
    });
    state.observer.observe(viewport);
  }
  const changed = state.selection !== selected.span.spanId || state.nearby !== state.lastNearby ||
    state.fold !== state.lastFold || state.full !== state.lastFull;
  state.lastFull = state.full;
  state.selection = selected.span.spanId;
  state.lastNearby = state.nearby;
  state.lastFold = state.fold;
  if (focus || changed || oldScale !== state.scale || !old) center(selected);
  else if (old) {
    [viewport.scrollLeft, viewport.scrollTop] = scroll;
  }
  if (activeElement) {
    const restore = buttons.get(activeElement.dataset.spanId) ||
      [...shell.querySelectorAll("button")].find(el => el.title && el.title === activeElement.title);
    (restore || viewport).focus({ preventScroll: true });
  }
}
