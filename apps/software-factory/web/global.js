import { sessionLabel, checkOwner } from "./session-status.js";
import { failureSummary, label, taskName } from "./labels.js";
/**
 * Global Scheduling Center (v0.7-M3 + v0.8 Parallel Swimlanes) — zero-build vanilla ES module.
 * Discovers nodes/peers dynamically from /api/v1/global/overview, never hardcodes hostnames,
 * and enforces honest cost accounting (missing costs explicitly shown as unreported).
 */
import { renderParallelDagGraph } from "./trace-graph.js";
export function createGlobalConsole({
  api,
  esc,
  fmtTime,
  showToast,
  switchMainTab,
  selectFactory,
  openProjectDelivery,
  openRequirementDelivery,
  openSession,
  openTrace,
  filterSessions,
  getSelectedFactoryId,
  refreshFactories,
}) {
  let overview = null;
  let costCoverage = null;
  let requirements = [];
  let parallelPlans = [];
  let selectedParallelPlanId = null;
  let optState = {
    readiness: null,
    profiles: null,
    policies: { activePolicyId: null, policies: [] },
    experiences: [],
    calibration: null,
    workflowAdvice: null,
  };
  let sessions = [];
  const factorySpecs = new Map();
  const titleFor = run => taskName(factorySpecs.get(run.factoryId) || [], run);
  let attentionFilter = "all";
  let countdownTimer = null;
  let refreshPending = null;
  const diagnosisCache = new Map();

  // 8-level drill-down context: Global -> Factory -> Project -> Requirement -> WorkOrder -> Run -> Trace -> Tool Call
  const drill = {
    factoryId: null,
    projectId: null,
    requirementId: null,
    specId: null,
    runId: null,
    traceId: null,
    spanId: null,
  };

  function setDrill(patch) {
    Object.assign(drill, patch);
    renderBreadcrumb();
  }

  function clearDrillBelow(level) {
    const order = ["global", "factory", "project", "requirement", "workorder", "run", "trace", "tool"];
    const idx = order.indexOf(level);
    if (idx <= 0) drill.factoryId = null;
    if (idx <= 1) drill.projectId = null;
    if (idx <= 2) drill.requirementId = null;
    if (idx <= 3) drill.specId = null;
    if (idx <= 4) drill.runId = null;
    if (idx <= 5) drill.traceId = null;
    if (idx <= 6) drill.spanId = null;
    renderBreadcrumb();
  }

  function renderBreadcrumb() {
    const el = document.getElementById("global-drill-breadcrumb");
    if (!el) return;
    const levels = [
      { key: "global", label: "全部工厂", active: true },
      ...(drill.factoryId ? [{ key: "factory", label: `工厂 ${drill.factoryId}` }] : []),
      ...(drill.projectId ? [{ key: "project", label: `项目 ${drill.projectId}` }] : []),
      ...(drill.requirementId ? [{ key: "requirement", label: `需求 ${drill.requirementId}` }] : []),
      ...(drill.specId ? [{ key: "workorder", label: `工单 ${drill.specId}` }] : []),
      ...(drill.runId ? [{ key: "run", label: "运行详情" }] : []),
      ...(drill.traceId ? [{ key: "trace", label: "执行追踪" }] : []),
      ...(drill.spanId ? [{ key: "tool", label: "调用详情" }] : []),
    ];

    el.innerHTML = levels
      .map((item, idx) => {
        const isLast = idx === levels.length - 1;
        const sep = idx > 0 ? `<span class="drill-crumb-sep" aria-hidden="true">›</span>` : "";
        return `${sep}<button type="button" class="drill-crumb ${isLast ? "current" : ""}" data-drill-level="${esc(item.key)}">${esc(item.label)}</button>`;
      })
      .join("");

    el.querySelectorAll("[data-drill-level]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const level = btn.getAttribute("data-drill-level");
        void navigateDrillLevel(level);
      });
    });
  }

  async function navigateDrillLevel(level) {
    if (level === "global") {
      clearDrillBelow("global");
      switchMainTab("global");
      return;
    }
    if (level === "factory" && drill.factoryId) {
      clearDrillBelow("factory");
      await selectFactory(drill.factoryId);
      switchMainTab("projects");
      return;
    }
    if (level === "project" && drill.factoryId && drill.projectId) {
      clearDrillBelow("project");
      await selectFactory(drill.factoryId);
      openProjectDelivery(drill.projectId);
      return;
    }
    if (level === "requirement" && drill.factoryId && drill.projectId && drill.requirementId) {
      clearDrillBelow("requirement");
      await selectFactory(drill.factoryId);
      openRequirementDelivery(drill.projectId, drill.requirementId);
      return;
    }
    if (level === "workorder" && drill.factoryId) {
      clearDrillBelow("workorder");
      await selectFactory(drill.factoryId);
      switchMainTab("config");
      return;
    }
    if (level === "run" && drill.factoryId && drill.runId) {
      clearDrillBelow("run");
      await selectFactory(drill.factoryId);
      openSession(drill.runId, drill.projectId || undefined);
      return;
    }
    if ((level === "trace" || level === "tool") && drill.factoryId && drill.runId) {
      await selectFactory(drill.factoryId);
      openTrace(drill.runId, drill.projectId || undefined);
    }
  }

  function renderTopbar(ov) {
    // 1. Dynamic Nodes / Peers status pills (no hardcoded machine names)
    const peersEl = document.getElementById("topbar-peers");
    if (peersEl) {
      const peersInfo = ov?.peers || { configured: false, online: false, peers: [] };
      const remotePeers = Array.isArray(peersInfo.peers) ? peersInfo.peers : [];
      const pills = [
        `<span class="pill pill-ok" title="本机控制面节点"><i class="dot dot-ok"></i> 本机节点</span>`,
      ];
      if (remotePeers.length > 0) {
        for (const p of remotePeers.slice(0, 4)) {
          const label = p.peer_label || p.label || p.id || "peer";
          const online = Boolean(p.online);
          pills.push(
            `<span class="pill ${online ? "pill-info" : "pill-muted"}" title="远端 Peer: ${esc(label)}"><i class="dot ${online ? "dot-ok" : "dot-muted"}"></i> ${esc(label)}</span>`
          );
        }
        if (remotePeers.length > 4) {
          pills.push(`<span class="pill pill-muted">+${remotePeers.length - 4} Peers</span>`);
        }
      } else if (peersInfo.configured) {
        pills.push(
          `<span class="pill ${peersInfo.online ? "pill-info" : "pill-warn"}" title="${esc(peersInfo.reason || "")}">Hub ${peersInfo.online ? "在线" : "离线"}</span>`
        );
      } else {
        pills.push(`<span class="pill pill-muted">单机/未连 Hub</span>`);
      }
      peersEl.innerHTML = pills.join("");
    }

    // 2. Version Coherence badge
    const verBtn = document.getElementById("version-coherence-badge");
    if (verBtn) {
      const vc = ov?.versionCoherence;
      if (!vc) {
        verBtn.textContent = "版本检查";
        verBtn.className = "pill pill-muted btn-pill";
      } else if (vc.coherent) {
        verBtn.textContent = `版本一致 v${vc.localVersion}`;
        verBtn.className = "pill pill-ok btn-pill";
      } else {
        verBtn.textContent = `版本差异 (${vc.mismatchesCount || vc.mismatches?.length || 1})`;
        verBtn.className = "pill pill-err btn-pill";
      }
    }

    // 3. Notification bell badge
    const bellCnt = document.getElementById("notifications-unread-count");
    if (bellCnt) {
      const unread = ov?.notifications?.unreadCount ?? 0;
      bellCnt.textContent = String(unread);
      const bellBtn = document.getElementById("btn-notifications-bell");
      if (bellBtn) {
        bellBtn.classList.toggle("pill-warn", unread > 0);
      }
    }

    // 4. Global tab badge
    const tabBadge = document.getElementById("tab-global-badge");
    if (tabBadge) {
      const attentionCount = (ov?.exceptions?.openCount ?? 0) + (ov?.sessions?.active ?? 0);
      tabBadge.textContent = String(attentionCount);
    }
  }

  function renderKpis(ov) {
    const el = document.getElementById("global-kpis");
    if (!el) return;
    const sess = ov?.sessions || {};
    const bySt = sess.byStatus || {};
    const running = sess.active ?? 0;
    const queued = (bySt.queued ?? 0) + (ov?.scheduler?.deferredCount ?? 0);
    const blocked = (sess.waitingInputs ?? 0) + (bySt.blocked_red_gate ?? 0);
    const approval = sess.pausedForApproval ?? 0;
    const exceptions = ov?.exceptions?.openCount ?? 0;
    const critical = ov?.exceptions?.criticalCount ?? 0;

    const cards = [
      { key: "running", label: "运行中", value: running, sub: `待核对 ${sess.ownerChecks ?? 0} · 总会话 ${sess.total ?? 0}`, cls: running > 0 ? "kpi-info" : "" },
      { key: "queued", label: "排队中", value: queued, sub: `调度器 ${ov?.scheduler?.running ? "运行" : "待机"}`, cls: "" },
      { key: "blocked", label: "阻塞", value: blocked, sub: "等待输入或触发红灯", cls: blocked > 0 ? "kpi-warn" : "" },
      { key: "approval", label: "待审批", value: approval, sub: `预览 ${sess.planPreviews ?? 0} · 待比较 ${sess.comparisonRequired ?? 0}`, cls: approval > 0 ? "kpi-warn" : "" },
      { key: "exceptions", label: "异常", value: exceptions, sub: critical > 0 ? `严重 ${critical} 项` : "异常与告警中心", cls: exceptions > 0 ? "kpi-err" : "kpi-ok" },
    ];

    el.innerHTML = cards
      .map(
        (c) => `
      <button type="button" class="kpi-card ${c.cls}" data-kpi="${esc(c.key)}">
        <span class="kpi-label"><span>${esc(c.label)}</span></span>
        <strong class="kpi-value">${esc(c.value)}</strong>
        <span class="kpi-sub">${esc(c.sub)}</span>
      </button>`
      )
      .join("");

    el.querySelectorAll("[data-kpi]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const k = btn.getAttribute("data-kpi");
        if (k === "running") {
          filterSessions("running");
        } else if (k === "blocked") {
          filterSessions("waiting_inputs");
        } else if (k === "approval") {
          attentionFilter = "approval_required";
          renderAttention(overview);
          document.getElementById("global-attention-section")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        } else if (k === "exceptions") {
          attentionFilter = "all";
          renderAttention(overview);
          document.getElementById("global-attention-section")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        } else if (k === "queued") {
          document.getElementById("global-diagnostics").open = true;
          document.getElementById("global-topology-section")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        }
      });
    });
  }

  function renderRunning() {
    const running = sessions.filter(s => s.status === "running");
    document.getElementById("global-running").hidden = !running.length;
    const body = document.getElementById("global-running-body");
    body.innerHTML = running.map((s, index) => `
      <button type="button" class="req-progress-row" data-running="${index}">
        <div class="item-box-row"><strong>${esc(titleFor(s))}</strong>
          <span class="pill ${checkOwner(s) ? "pill-warn" : "pill-info"}">${esc(checkOwner(s) ? sessionLabel(s) : label(s.currentStage))}</span></div>
        <div class="meta-text">${esc(s.factoryId)} · ${esc(fmtTime(s.updatedAt))} 更新</div>
      </button>`).join("");
    body.querySelectorAll("[data-running]").forEach(btn => {
      btn.addEventListener("click", async () => {
        const run = running[Number(btn.dataset.running)];
        await selectFactory(run.factoryId);
        if (getSelectedFactoryId() === run.factoryId) openSession(run.sessionId, run.projectId);
      });
    });
  }

  function renderGlobalTopology(ov, activeSessions) {
    const canvas = document.getElementById("global-topology-canvas");
    if (!canvas) return;

    const factories = (ov?.factories || []).filter((f) => f.enabled !== false);
    const circuits = Object.values(ov?.pool?.circuits || {});
    const leases = ov?.pool?.activeLeases || [];
    const liveRuns = (activeSessions || [])
      .filter((s) => ["running", "paused_for_approval", "waiting_inputs", "queued"].includes(s.status) || s.live)
      .slice(0, 6);

    const nodes = [];
    const edges = [];
    const colX = [18, 226, 444, 662];
    const nodeW = 180;
    const nodeH = 52;
    const gapY = 14;
    const topPad = 36;

    // Col 0: SF Control Plane
    nodes.push({
      id: "sf-core",
      col: 0,
      title: "SF 全局调度中枢",
      sub: `${ov?.scheduler?.running ? "自动调度运行中" : "手动/待机"} · ${factories.length} 工厂`,
      status: "info",
    });

    // Col 1: Factories
    const shownFactories = factories.slice(0, 6);
    if (shownFactories.length === 0) {
      nodes.push({
        id: "factory:none",
        col: 1,
        title: "暂无已注册工厂",
        sub: "点击右上角新建或注册",
        status: "muted",
      });
      edges.push({ from: "sf-core", to: "factory:none", status: "muted" });
    } else {
      for (const f of shownFactories) {
        const nid = `factory:${f.id}`;
        const st = !f.valid ? "err" : f.activeSessions > 0 ? "info" : "ok";
        nodes.push({
          id: nid,
          col: 1,
          title: f.name || f.id,
          sub: `${f.projectCount ?? 0} 项目 · ${f.activeSessions ?? 0} 运行中`,
          status: st,
          factoryId: f.id,
        });
        edges.push({ from: "sf-core", to: nid, status: st });
      }
    }

    // Col 2: Agent Pool / Circuits
    const poolKeys = new Set(circuits.map((c) => c.key));
    for (const l of leases) poolKeys.add(l.key);
    const shownKeys = [...poolKeys].slice(0, 6);
    if (shownKeys.length === 0) {
      nodes.push({
        id: "pool:idle",
        col: 2,
        title: "全局 Agent 池就绪",
        sub: `${leases.length} 活跃租约 · 0 熔断`,
        status: "ok",
      });
      for (const f of shownFactories.slice(0, 3)) {
        edges.push({ from: `factory:${f.id}`, to: "pool:idle", status: "ok" });
      }
    } else {
      for (const key of shownKeys) {
        const c = circuits.find((x) => x.key === key);
        const leaseCnt = leases.filter((l) => l.key === key).length;
        const st = c?.state === "open" ? "err" : c?.state === "half_open" ? "warn" : leaseCnt > 0 ? "info" : "ok";
        const nid = `pool:${key}`;
        nodes.push({
          id: nid,
          col: 2,
          title: key,
          sub: `${c?.state || "closed"} · ${leaseCnt} 租约`,
          status: st,
        });
        for (const f of shownFactories.slice(0, 2)) {
          edges.push({ from: `factory:${f.id}`, to: nid, status: st });
        }
      }
    }

    // Col 3: Active / Waiting Runs
    if (liveRuns.length === 0) {
      nodes.push({
        id: "run:idle",
        col: 3,
        title: "当前无在途运行",
        sub: `历史总会话 ${ov?.sessions?.total ?? 0}`,
        status: "muted",
      });
      const firstPool = shownKeys[0] ? `pool:${shownKeys[0]}` : "pool:idle";
      edges.push({ from: firstPool, to: "run:idle", status: "muted" });
    } else {
      for (const s of liveRuns) {
        const nid = `run:${s.sessionId}`;
        const st = checkOwner(s) || s.health?.status === "silent" ? "warn" : s.status === "running" || s.live ? "info" : s.status === "paused_for_approval" || s.status === "waiting_inputs" ? "warn" : "muted";
        nodes.push({
          id: nid,
          col: 3,
          title: titleFor(s),
          sub: `${label(sessionLabel(s))} · ${label(s.currentStage)}`,
          status: st,
          factoryId: s.factoryId,
          projectId: s.projectId,
          runId: s.sessionId,
        });
        const srcPool = s.providersUsed?.[0] && shownKeys.includes(s.providersUsed[0])
          ? `pool:${s.providersUsed[0]}`
          : (shownKeys[0] ? `pool:${shownKeys[0]}` : "pool:idle");
        edges.push({ from: srcPool, to: nid, status: st });
      }
    }

    const byCol = [[], [], [], []];
    for (const n of nodes) byCol[n.col].push(n);
    const maxRows = Math.max(1, ...byCol.map((arr) => arr.length));
    const svgH = Math.max(220, topPad + maxRows * (nodeH + gapY) + 18);
    const svgW = 860;

    const pos = new Map();
    byCol.forEach((arr, c) => {
      const totalH = arr.length * nodeH + Math.max(0, arr.length - 1) * gapY;
      const startY = topPad + Math.max(0, (svgH - topPad - 16 - totalH) / 2);
      arr.forEach((n, idx) => pos.set(n.id, { x: colX[c], y: startY + idx * (nodeH + gapY) }));
    });

    const headers = ["1. SF 调度中枢", "2. 活跃工厂", "3. Agent 资源池", "4. 在途 / 等待运行"];
    const headerSvg = headers
      .map((label, c) => `<text class="topo-col-label" x="${colX[c]}" y="20">${esc(label)}</text>`)
      .join("");

    const edgeSvg = edges
      .map((e) => {
        const a = pos.get(e.from);
        const b = pos.get(e.to);
        if (!a || !b) return "";
        const x1 = a.x + nodeW;
        const y1 = a.y + nodeH / 2;
        const x2 = b.x;
        const y2 = b.y + nodeH / 2;
        const dx = Math.max(28, (x2 - x1) * 0.5);
        return `<path class="topo-edge edge-${esc(e.status)}" d="M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}" />`;
      })
      .join("");

    const nodeSvg = nodes
      .map((n) => {
        const p = pos.get(n.id);
        const dotColor =
          n.status === "ok"
            ? "var(--ok)"
            : n.status === "err"
              ? "var(--err)"
              : n.status === "warn"
                ? "var(--warn)"
                : n.status === "info"
                  ? "var(--accent)"
                  : "var(--muted)";
        const t = n.title.length > 20 ? n.title.slice(0, 19) + "…" : n.title;
        const s = n.sub.length > 25 ? n.sub.slice(0, 24) + "…" : n.sub;
        return `
        <g class="topo-node status-${esc(n.status)}" data-gtopo-id="${esc(n.id)}" ${n.factoryId ? `data-gtopo-factory="${esc(n.factoryId)}"` : ""} ${n.projectId ? `data-gtopo-project="${esc(n.projectId)}"` : ""} ${n.runId ? `data-gtopo-run="${esc(n.runId)}"` : ""} transform="translate(${p.x}, ${p.y})">
          <rect width="${nodeW}" height="${nodeH}" rx="8" ry="8" />
          <circle cx="13" cy="19" r="4" fill="${dotColor}" />
          <text class="topo-node-title" x="24" y="23">${esc(t)}</text>
          <text class="topo-node-sub" x="13" y="40">${esc(s)}</text>
        </g>`;
      })
      .join("");

    canvas.innerHTML = `<svg viewBox="0 0 ${svgW} ${svgH}" role="img" aria-label="全局实时调度拓扑">${headerSvg}${edgeSvg}${nodeSvg}</svg>`;

    canvas.querySelectorAll("[data-gtopo-id]").forEach((nodeEl) => {
      nodeEl.addEventListener("click", async () => {
        const fid = nodeEl.getAttribute("data-gtopo-factory");
        const pid = nodeEl.getAttribute("data-gtopo-project");
        const rid = nodeEl.getAttribute("data-gtopo-run");
        if (rid && fid) {
          setDrill({ factoryId: fid, projectId: pid || null, runId: rid });
          await selectFactory(fid);
          openTrace(rid, pid || undefined);
        } else if (fid) {
          setDrill({ factoryId: fid, projectId: null, requirementId: null, specId: null, runId: null });
          await selectFactory(fid);
          switchMainTab("projects");
        }
      });
    });
  }

  function formatRemainingMs(untilIso) {
    if (!untilIso) return "";
    const diff = Date.parse(untilIso) - Date.now();
    if (!Number.isFinite(diff) || diff <= 0) return "冷却已到期，等待探测";
    const sec = Math.ceil(diff / 1000);
    return `冷却剩余 ${sec}s`;
  }

  function updateBreakerCountdowns() {
    document.querySelectorAll("[data-cooldown-until]").forEach((el) => {
      const iso = el.getAttribute("data-cooldown-until");
      el.textContent = formatRemainingMs(iso);
    });
  }

  function renderPool(ov) {
    const body = document.getElementById("global-pool-body");
    if (!body) return;
    const pool = ov?.pool || {};
    const circuits = Object.values(pool.circuits || {});
    const leases = pool.activeLeases || [];
    const sched = ov?.scheduler || {};

    const schedHtml = `
      <div class="item-box">
        <div class="item-box-row">
          <div class="action-group">
            <strong>调度器状态</strong>
            <span class="pill ${sched.running ? "pill-ok" : "pill-muted"}">${sched.running ? "自动调度中" : "待机"}</span>
          </div>
          <button id="btn-global-scheduler-tick" class="btn btn-sm" type="button">立即调度 Tick</button>
        </div>
        <div class="meta-text num">Ticks: ${sched.ticks ?? 0} · 已派发: ${sched.dispatchedCount ?? 0} · 已延后: ${sched.deferredCount ?? 0}${sched.lastTickAt ? ` · 上次: ${fmtTime(sched.lastTickAt)}` : ""}</div>
      </div>
    `;

    const allKeys = new Set(circuits.map((c) => c.key));
    for (const l of leases) allKeys.add(l.key);

    if (allKeys.size === 0) {
      body.innerHTML =
        schedHtml +
        `<div class="empty-state">当前所有 Provider / Model 熔断器均处于闭合健康状态，活跃租约 0。</div>`;
    } else {
      const itemsHtml = [...allKeys]
        .sort()
        .map((key) => {
          const c = circuits.find((x) => x.key === key) || {
            key,
            state: "closed",
            consecutiveFailures: 0,
            failureThreshold: 3,
            cooldownUntil: null,
            lastError: null,
          };
          const activeCount = leases.filter((l) => l.key === key).length;
          const cap = 4;
          const pct = Math.min(100, Math.round((activeCount / cap) * 100));
          const pillCls = c.state === "open" ? "pill-err" : c.state === "half_open" ? "pill-warn" : "pill-ok";
          const fillCls = c.state === "open" ? "open" : activeCount >= cap ? "full" : "";
          const showReset = c.state !== "closed" || c.consecutiveFailures > 0;
          return `
          <div class="pool-item">
            <div class="item-box-row">
              <strong class="mono">${esc(key)}</strong>
              <div class="action-group">
                <span class="pill ${pillCls}">${esc(c.state)}</span>
                ${showReset ? `<button class="btn btn-sm" data-reset-breaker="${esc(key)}" type="button">重置熔断</button>` : ""}
              </div>
            </div>
            <div class="pool-bar-track" aria-label="并发容量 ${activeCount}/${cap}">
              <div class="pool-bar-fill ${fillCls}" style="width: ${c.state === "open" ? 100 : pct}%"></div>
            </div>
            <div class="item-box-row meta-text num">
              <span>并发租约: ${activeCount}/${cap} · 连续失败: ${c.consecutiveFailures ?? 0}/${c.failureThreshold ?? 3}</span>
              ${c.cooldownUntil ? `<span data-cooldown-until="${esc(c.cooldownUntil)}">${esc(formatRemainingMs(c.cooldownUntil))}</span>` : ""}
            </div>
            ${c.lastError ? `<div class="meta-text clamp-1 error-text">${esc(c.lastError)}</div>` : ""}
          </div>`;
        })
        .join("");
      body.innerHTML = schedHtml + itemsHtml;
    }

    document.getElementById("btn-global-scheduler-tick")?.addEventListener("click", async () => {
      try {
        const res = await api("POST", "/api/v1/scheduler/tick", { waitForInFlight: false });
        showToast(`调度 Tick 完成：派发 ${res.dispatchedCount ?? 0} 项`);
        await refresh();
      } catch (err) {
        showToast(`调度 Tick 失败: ${err.message}`);
      }
    });

    body.querySelectorAll("[data-reset-breaker]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const key = btn.getAttribute("data-reset-breaker");
        if (!key) return;
        try {
          await api("POST", `/api/v1/pool/breakers/${encodeURIComponent(key)}/reset`, {});
          showToast(`已重置熔断器: ${key}`);
          await refresh();
        } catch (err) {
          showToast(`重置失败: ${err.message}`);
        }
      });
    });

    clearInterval(countdownTimer);
    if (circuits.some((c) => c.cooldownUntil)) {
      countdownTimer = setInterval(updateBreakerCountdowns, 1000);
    }
  }

  function renderRequirements(reqs) {
    const body = document.getElementById("global-requirements-body");
    const cnt = document.getElementById("global-requirements-count");
    if (cnt) cnt.textContent = String(reqs.length);
    if (!body) return;
    if (!reqs.length) {
      body.innerHTML = `<div class="empty-state">暂无需求交付记录。在「需求交付」视图创建需求或关联工单后将在此汇总显示。</div>`;
      return;
    }
    body.innerHTML = reqs
      .slice(0, 12)
      .map((r) => {
        const orders = r.workOrders || [];
        const heading = r.title && r.title !== r.requirementId ? r.title
          : orders.length === 1 ? titleFor({ ...r, specId: orders[0].specId }) : r.requirementId;
        const totalOrders = Math.max(1, orders.length);
        const passedOrders = orders.filter(w => {
          const latest = w.runs?.[0];
          return latest?.status === "passed" && !latest.stale && latest.visualAcceptance?.cleared !== false;
        }).length;
        const pct = Math.round((passedOrders / totalOrders) * 100);
        const localCls = r.local === "passed" ? "pill-ok" : r.local === "failed" ? "pill-err" : "pill-warn";
        const costText = r.costUsd == null ? "成本未上报" : `$${Number(r.costUsd).toFixed(2)}`;
        return `
        <button type="button" class="req-progress-row" data-drill-req="${esc(r.requirementId)}" data-drill-factory="${esc(r.factoryId)}" data-drill-project="${esc(r.projectId)}">
          <div class="item-box-row">
            <strong>${esc(heading)}</strong>
            <div class="action-group">
              <span class="tag">${esc(r.factoryId)} / ${esc(r.projectId)}</span>
              <span class="pill ${localCls}">${esc(label(r.local))}</span>
            </div>
          </div>
          <div class="pool-bar-track"><div class="pool-bar-fill" style="width:${pct}%"></div></div>
          <div class="item-box-row meta-text num">
            <span>工单通过 ${passedOrders}/${orders.length} (${pct}%) · 人工干预 ${r.interventionCount ?? 0} 次</span>
            <span>${esc(costText)}</span>
          </div>
        </button>`;
      })
      .join("");

    body.querySelectorAll("[data-drill-req]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const fid = btn.getAttribute("data-drill-factory");
        const pid = btn.getAttribute("data-drill-project");
        const rid = btn.getAttribute("data-drill-req");
        if (!fid || !pid || !rid) return;
        setDrill({ factoryId: fid, projectId: pid, requirementId: rid, specId: null, runId: null, traceId: null, spanId: null });
        await selectFactory(fid);
        openRequirementDelivery(pid, rid);
      });
    });
  }

  async function enrichDiagnosisHints(items) {
    const candidates = items.filter(
      (it) =>
        it.runId &&
        it.factoryId &&
        it.factoryId !== "_global" &&
        ["run_failed", "watchdog_stall", "needs_reconciliation", "blocked_wait"].includes(it.category) &&
        !diagnosisCache.has(`${it.factoryId}:${it.runId}`)
    );
    await Promise.allSettled(
      candidates.slice(0, 6).map(async (it) => {
        const key = `${it.factoryId}:${it.runId}`;
        try {
          const diag = await api(
            "GET",
            `/api/v1/factories/${encodeURIComponent(it.factoryId)}/traces/${encodeURIComponent(it.runId)}/diagnose`,
            undefined,
            { sendAuthOnGet: true }
          );
          diagnosisCache.set(key, diag);
        } catch {
          diagnosisCache.set(key, null);
        }
      })
    );
    if (candidates.length > 0) {
      renderAttention(overview, false);
    }
  }

  function renderAttention(ov, triggerEnrich = true) {
    const body = document.getElementById("global-attention-body");
    const cnt = document.getElementById("global-attention-count");
    if (!body) return;
    const allItems = ov?.exceptions?.items || [];
    if (cnt) cnt.textContent = String(allItems.length);

    document.querySelectorAll("[data-attention-filter]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(btn.getAttribute("data-attention-filter") === attentionFilter));
    });

    const filtered = attentionFilter === "all" ? allItems : allItems.filter((it) => it.category === attentionFilter);
    if (!filtered.length) {
      body.innerHTML = `<div class="empty-state">当前无需人工处理的异常或审批事项。</div>`;
      return;
    }

    const expanded = new Set([...body.querySelectorAll("details[open]")].map(el => el.dataset.diagnostic));
    body.innerHTML = filtered
      .map((item) => {
        const sevCls = item.severity === "critical" ? "pill-err" : item.severity === "warning" ? "pill-warn" : "pill-info";
        const diag = item.runId && item.factoryId ? diagnosisCache.get(`${item.factoryId}:${item.runId}`) : null;
        const run = sessions.find(s => s.factoryId === item.factoryId && s.sessionId === item.runId);
        const title = item.specId ? titleFor(item) : item.summary;
        const hint = item.metadata?.newerPassedRunId ? "同一工单已有后续运行通过本地验证，请先对比两次结果。"
          : item.category === "approval_required" && item.runId && item.metadata?.kind !== "parallel_merge_conflict"
            ? `${run ? label(run.currentStage) + "前" : ""}需要人工决定，请核对方案与审批依据。`
            : failureSummary(item.rootCauseHint);
        const diagHint = diag && !diag.healthy
          ? `自动诊断 [${diag.failureMode || "unknown"}]: ${diag.firstFailureSpan ? `${diag.firstFailureSpan.spanId} (${diag.firstFailureSpan.reason || diag.firstFailureSpan.status})` : ""} ${diag.remediationHints?.[0] ? "· " + diag.remediationHints[0] : ""}`
          : "";
        const actions = [];
        if (item.category === "approval_required" && item.metadata?.kind === "parallel_merge_conflict") {
          actions.push(
            `<button type="button" class="btn btn-sm" data-exc-parallel-plan="${esc(item.metadata.planId || "")}">定位并行泳道</button>`
          );
        } else if (item.category === "approval_required" && item.metadata?.newerPassedRunId) {
          actions.push(`<button type="button" class="btn btn-sm" data-exc-trace="${esc(item.metadata.newerPassedRunId)}" data-exc-factory="${esc(item.factoryId)}" data-exc-project="${esc(item.projectId || "")}">查看后续通过的运行</button>`);
        } else if (item.category === "approval_required" && item.runId && item.metadata?.canApprove) {
          actions.push(`<button type="button" class="btn btn-ok btn-sm" data-exc-approve="${esc(item.id)}" data-exc-run="${esc(item.runId)}" data-exc-factory="${esc(item.factoryId)}">审批决定</button>`);
        }
        if (item.category === "circuit_open" && item.metadata?.circuitKey) {
          actions.push(`<button type="button" class="btn btn-primary btn-sm" data-exc-reset-breaker="${esc(item.metadata.circuitKey)}">重置熔断</button>`);
        }
        if (item.category === "needs_reconciliation") {
          actions.push(`<button type="button" class="btn btn-danger btn-sm" data-exc-resolve="${esc(item.id)}" data-exc-action="discard_reconciliation">丢弃并标为已处理</button>`);
        }
        if (item.runId && item.factoryId && item.factoryId !== "_global") {
          actions.push(`<button type="button" class="btn btn-sm" data-exc-trace="${esc(item.runId)}" data-exc-factory="${esc(item.factoryId)}" data-exc-project="${esc(item.projectId || "")}">查看诊断</button>`);
        }
        if (!item.acknowledged) {
          actions.push(`<button type="button" class="btn btn-sm" data-exc-ack="${esc(item.id)}">确认已读</button>`);
        }
        if (item.category !== "approval_required" && item.category !== "needs_reconciliation") {
          actions.push(`<button type="button" class="btn btn-sm" data-exc-resolve="${esc(item.id)}" data-exc-action="acknowledge">关闭</button>`);
        }

        return `
        <article class="attention-item severity-${esc(item.severity)}">
          <div class="item-box-row">
            <div class="action-group">
              <span class="pill ${sevCls}">${esc(label(item.severity))}</span>
              <span class="tag">${esc(label(item.category))}</span>
              <strong>${esc(title)}</strong>
            </div>
            <span class="meta-text mono">${esc(item.factoryId)}${item.projectId ? ` / ${esc(item.projectId)}` : ""} · ${fmtTime(item.createdAt)}</span>
          </div>
          <div class="diagnosis-hint">
            <div>${esc(hint)}</div>
            <details class="meta-text" data-diagnostic="${esc(item.id)}" ${expanded.has(item.id) ? "open" : ""}>
              <summary>原始记录与诊断</summary>
              <div>${esc(item.summary)}</div><div>${esc(item.rootCauseHint)}</div>
              <div>${esc(diagHint)}</div>
            </details>
          </div>
          <div class="item-box-row">
            <span class="meta-text">${item.acknowledged ? "已确认" : "未确认"}${run ? ` · ${esc(label(run.currentStage))}` : ""}</span>
            <div class="action-group">${actions.join("")}</div>
          </div>
        </article>`;
      })
      .join("");

    body.querySelectorAll("[data-exc-ack]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-exc-ack");
        try {
          await api("POST", `/api/v1/exceptions/${encodeURIComponent(id)}/ack`, {});
          showToast("已确认异常项");
          await refresh();
        } catch (err) {
          showToast(`确认失败: ${err.message}`);
        }
      });
    });

    body.querySelectorAll("[data-exc-resolve]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-exc-resolve");
        const action = btn.getAttribute("data-exc-action");
        try {
          await api("POST", `/api/v1/exceptions/${encodeURIComponent(id)}/resolve`, { action });
          showToast(`已处理异常项 (${action})`);
          await refresh();
        } catch (err) {
          showToast(`处理失败: ${err.message}`);
        }
      });
    });

    body.querySelectorAll("[data-exc-reset-breaker]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const key = btn.getAttribute("data-exc-reset-breaker");
        try {
          await api("POST", `/api/v1/pool/breakers/${encodeURIComponent(key)}/reset`, {});
          showToast(`已重置熔断器 ${key}`);
          await refresh();
        } catch (err) {
          showToast(`重置失败: ${err.message}`);
        }
      });
    });

    body.querySelectorAll("[data-exc-trace]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const runId = btn.getAttribute("data-exc-trace");
        const fid = btn.getAttribute("data-exc-factory");
        const pid = btn.getAttribute("data-exc-project") || undefined;
        setDrill({ factoryId: fid, projectId: pid || null, runId, traceId: runId });
        await selectFactory(fid);
        openTrace(runId, pid);
      });
    });

    body.querySelectorAll("[data-exc-approve]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const runId = btn.getAttribute("data-exc-run");
        const fid = btn.getAttribute("data-exc-factory");
        void openApprovalDialog(fid, runId);
      });
    });

    body.querySelectorAll("[data-exc-parallel-plan]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pid = btn.getAttribute("data-exc-parallel-plan");
        if (pid) {
          selectedParallelPlanId = pid;
          renderParallelPlans(parallelPlans);
          document.getElementById("global-parallel-section")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        }
      });
    });

    if (triggerEnrich) {
      void enrichDiagnosisHints(filtered);
    }
  }

  async function openApprovalDialog(factoryId, runId) {
    const dialog = document.getElementById("dialog-approval-action");
    if (!dialog) return;
    try {
      const detail = await api(
        "GET",
        `/api/v1/sessions/${encodeURIComponent(runId)}?factoryId=${encodeURIComponent(factoryId)}`
      );
      const wait = detail.state?.wait;
      document.getElementById("approval-action-meta").textContent =
        [titleFor({ ...detail.summary, factoryId }), detail.state?.plan?.summary, ...(detail.state?.plan?.risks || []),
          `工厂 ${factoryId} · ${label(detail.state?.currentStage)} · 运行 ${runId} · 审批编号 ${wait?.approvalId || "无"}`].filter(Boolean).join("\n");
      const form = document.getElementById("form-approval-action");
      form.dataset.factoryId = factoryId;
      form.dataset.runId = runId;
      if (detail.summary?.actions?.kind !== "approval") throw new Error("该审批已不可用，请刷新待办。");
      form.reset();
      form.dataset.approvalId = wait?.approvalId || "";
      form.dataset.receiptDigest = detail.summary.actions.receiptDigest;
      const strict = detail.state.approvalProvenance === "strict";
      form.dataset.strict = String(strict);
      form.querySelector('label[for="approval-action-comment"]').textContent = strict ? "受信宿主授权引用（必填）" : "人工审批依据（必填）";
      form.querySelector("#approval-action-comment").placeholder = strict ? "输入本次审批的授权引用" : "说明批准或拒绝的明确依据";
      document.getElementById("approval-action-error").classList.add("hidden");
      dialog.showModal();
    } catch (err) {
      showToast(`读取审批上下文失败: ${err.message}`);
    }
  }

  function renderFooter(ov, cc, allSessions) {
    const el = document.getElementById("global-footer-summary");
    if (!el) return;
    const todayKey = new Date().toISOString().slice(0, 10);
    const deliveredToday = (allSessions || []).filter(
      (s) => s.status === "passed" && typeof s.updatedAt === "string" && s.updatedAt.slice(0, 10) === todayKey
    ).length;
    const autoRecovered = ov?.scheduler?.dispatchedCount ?? 0;
    const manualInterventions = (allSessions || []).reduce((acc, s) => acc + (s.interventionCount ?? 0), 0);

    const cov = cc || ov?.costCoverage;
    let costValue = "未上报";
    let costSub = "暂无运行数据";
    if (cov) {
      if (cov.totalRuns === 0) {
        costValue = "暂无运行";
        costSub = "0 笔运行";
      } else if (cov.reportedRuns === 0) {
        costValue = "未上报";
        costSub = `${cov.unreportedRuns} 笔未上报`;
      } else {
        costValue = `$${Number(cov.totalKnownCostUsd || 0).toFixed(2)}`;
        costSub =
          cov.unreportedRuns > 0
            ? `已上报 ${cov.reportedRuns} 笔 · ${cov.unreportedRuns} 笔未上报`
            : cov.complete ? `全部 ${cov.reportedRuns} 笔已上报` : "部分调用未上报费用";
      }
    }

    el.innerHTML = `
      <div class="footer-metric">
        <span class="footer-metric-label">今日本地通过</span>
        <strong class="footer-metric-value">${deliveredToday}</strong>
        <span class="footer-metric-sub">今日已通过 Run</span>
      </div>
      <div class="footer-metric">
        <span class="footer-metric-label">自动恢复 / 派单</span>
        <strong class="footer-metric-value">${autoRecovered}</strong>
        <span class="footer-metric-sub">调度器累计自动恢复与派单</span>
      </div>
      <div class="footer-metric">
        <span class="footer-metric-label">人工干预</span>
        <strong class="footer-metric-value">${manualInterventions}</strong>
        <span class="footer-metric-sub">跨工厂累计人工干预次数</span>
      </div>
      <div class="footer-metric">
        <span class="footer-metric-label">已知成本</span>
        <strong class="footer-metric-value">${esc(costValue)}</strong>
        <span class="footer-metric-sub">${esc(costSub)}</span>
        <span class="footer-metric-sub">${cov?.tokensReportedRuns ? `已知 Token 输入 ${esc(cov.totalKnownTokensIn)} · 输出 ${esc(cov.totalKnownTokensOut)}${cov.tokensComplete ? "" : "（部分上报）"}` : "Token 未上报"}</span>
      </div>
    `;
  }

  function renderParallelPlans(plans) {
    const body = document.getElementById("global-parallel-body");
    const cnt = document.getElementById("global-parallel-count");
    document.getElementById("global-parallel-section").hidden = !plans.length;
    if (cnt) cnt.textContent = String(plans.length);
    if (!body) return;
    if (!plans.length) {
      body.innerHTML = `<div class="empty-state">暂无并行 DAG 执行计划。通过 <code class="mono">sf parallel plan</code> 或 <code class="mono">POST /api/v1/factories/:id/parallel/plans</code> 创建后将展示泳道与合并门禁。</div>`;
      return;
    }

    if (!selectedParallelPlanId || !plans.some((p) => p.plan?.planId === selectedParallelPlanId)) {
      selectedParallelPlanId = plans[0].plan.planId;
    }
    const activePlan = plans.find((p) => p.plan?.planId === selectedParallelPlanId) || plans[0];

    const listHtml = plans
      .slice(0, 8)
      .map((rec) => {
        const p = rec.plan;
        const tasks = Object.values(rec.tasks || {});
        const passed = tasks.filter((t) => t.status === "passed").length;
        const active = p.planId === activePlan.plan.planId;
        const stCls =
          rec.status === "integrated"
            ? "pill-ok"
            : rec.status === "conflict_escalated" || rec.status === "failed" || rec.status === "qa_failed"
              ? "pill-err"
              : rec.status === "rolled_back" || rec.status === "conflict"
                ? "pill-warn"
                : "pill-info";
        return `
        <button type="button" class="parallel-plan-pill ${active ? "active" : ""}" data-select-parallel="${esc(p.planId)}">
          <span class="mono">${esc(p.planId)}</span>
          <span class="pill ${stCls}">${esc(rec.status)}</span>
          <span class="meta-text num">${passed}/${tasks.length}</span>
        </button>`;
      })
      .join("");

    body.innerHTML = `
      <div class="parallel-plan-strip">${listHtml}</div>
      <div id="global-parallel-graph"></div>
    `;

    body.querySelectorAll("[data-select-parallel]").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectedParallelPlanId = btn.getAttribute("data-select-parallel");
        renderParallelPlans(plans);
      });
    });

    const graphHost = document.getElementById("global-parallel-graph");
    if (graphHost && activePlan) {
      renderParallelDagGraph(graphHost, {
        planRecord: activePlan,
        onIntegrate: async (planId) => {
          try {
            const fid = activePlan.plan.factoryId;
            const receipt = await api(
              "POST",
              `/api/v1/factories/${encodeURIComponent(fid)}/parallel/plans/${encodeURIComponent(planId)}/integrate`,
              {}
            );
            showToast(receipt.ok ? `集成通过: ${receipt.integrationBranch}` : `集成结果: ${receipt.status}`);
            await refresh();
          } catch (err) {
            showToast(`集成失败: ${err.message}`);
          }
        },
        onRollback: async (planId, taskId) => {
          try {
            const fid = activePlan.plan.factoryId;
            const rb = await api(
              "POST",
              `/api/v1/factories/${encodeURIComponent(fid)}/parallel/plans/${encodeURIComponent(planId)}/rollback`,
              { failedTaskId: taskId, preserveWorktrees: true }
            );
            showToast(`已选择性回滚 [${(rb.rolledBackTaskIds || []).join(", ")}]`);
            await refresh();
          } catch (err) {
            showToast(`回滚失败: ${err.message}`);
          }
        },
      });
    }
  }

  async function loadAllRequirements(factories) {
    factorySpecs.clear();
    const tasks = [];
    for (const f of factories) {
      if (!f.valid || f.enabled === false) continue;
      tasks.push(
        (async () => {
          const root = `/api/v1/factories/${encodeURIComponent(f.id)}`;
          const [pData, specData] = await Promise.all([
            api("GET", root + "/projects"),
            api("GET", root + "/specs").catch(() => null),
          ]);
          factorySpecs.set(f.id, specData?.specs || []);
          const projs = pData.projects || [];
          const reqs = await Promise.allSettled(
            projs.map((p) =>
              api(
                "GET",
                `/api/v1/factories/${encodeURIComponent(f.id)}/delivery/requirements?projectId=${encodeURIComponent(p.id)}`
              )
            )
          );
          const collected = [];
          for (const res of reqs) {
            if (res.status === "fulfilled" && Array.isArray(res.value.requirements)) {
              collected.push(...res.value.requirements);
            }
          }
          return collected;
        })()
      );
    }
    const settled = await Promise.allSettled(tasks);
    const out = [];
    for (const s of settled) {
      if (s.status === "fulfilled") out.push(...s.value);
    }
    return out;
  }

  async function refresh() {
    if (refreshPending) return refreshPending;
    refreshPending = (async () => {
      try {
        const [ovRes, ccRes, sessRes, optReadRes, optProfRes, optPolRes, optExpRes, optCalRes, optAdvRes] =
          await Promise.allSettled([
            api("GET", "/api/v1/global/overview?peers=0"),
            api("GET", "/api/v1/global/cost-coverage"),
            api("GET", "/api/v1/sessions?limit=200"),
            api("GET", "/api/v1/optimization/readiness"),
            api("GET", "/api/v1/optimization/profiles"),
            api("GET", "/api/v1/optimization/policies"),
            api("GET", "/api/v1/optimization/experiences"),
            api("GET", "/api/v1/optimization/calibration"),
            api("GET", "/api/v1/optimization/workflow-advice"),
          ]);
        if (ovRes.status === "fulfilled") {
          overview = ovRes.value;
        }
        if (ccRes.status === "fulfilled") {
          costCoverage = ccRes.value;
        }
        if (sessRes.status === "fulfilled") {
          sessions = sessRes.value.sessions || [];
        }
        if (optReadRes.status === "fulfilled") optState.readiness = optReadRes.value;
        if (optProfRes.status === "fulfilled") optState.profiles = optProfRes.value;
        if (optPolRes.status === "fulfilled") optState.policies = optPolRes.value;
        if (optExpRes.status === "fulfilled") optState.experiences = optExpRes.value.experiences || [];
        if (optCalRes.status === "fulfilled") optState.calibration = optCalRes.value;
        if (optAdvRes.status === "fulfilled") optState.workflowAdvice = optAdvRes.value;
        if (overview?.factories) {
          requirements = await loadAllRequirements(overview.factories);
        }
        parallelPlans = Array.isArray(overview?.parallelPlans) ? overview.parallelPlans : [];
        renderTopbar(overview);
        renderBreadcrumb();
        renderKpis(overview);
        renderRunning();
        renderGlobalTopology(overview, sessions);
        renderPool(overview);
        renderRequirements(requirements);
        renderAttention(overview);
        renderParallelPlans(parallelPlans);
        renderOptimizationCenter(optState);
        renderFooter(overview, costCoverage, sessions);
      } catch {
        // Non-fatal UI refresh guard
      } finally {
        refreshPending = null;
      }
    })();
    return refreshPending;
  }

  function renderOptimizationCenter(opt) {
    const body = document.getElementById("global-optimization-body");
    const badge = document.getElementById("global-opt-readiness-badge");
    const readiness = opt?.readiness;
    if (badge) {
      if (!readiness) {
        badge.textContent = "未检测";
        badge.className = "pill pill-muted";
      } else if (readiness.ready) {
        badge.textContent = `ready (${readiness.validRunsCount} valid)`;
        badge.className = "pill pill-ok";
      } else {
        badge.textContent = `insufficient (${readiness.validRunsCount}/${readiness.minTotalValidSamples})`;
        badge.className = "pill pill-warn";
      }
    }
    if (!body) return;

    // 1. Data Readiness Gauge
    const validRuns = readiness?.validRunsCount ?? 0;
    const minTotal = readiness?.minTotalValidSamples ?? 10;
    const pctReady = minTotal > 0 ? Math.min(100, Math.round((validRuns / minTotal) * 100)) : 0;
    const eligibleTags = (readiness?.eligibleBuckets || []).map(
      (b) => `<span class="pill pill-ok mono">${esc(b.bucket)} (${b.validCount})</span>`
    );
    const insuffTags = (readiness?.insufficientBuckets || []).map(
      (b) => `<span class="pill pill-warn mono">${esc(b.bucket)} (${b.validCount}/${b.requiredCount})</span>`
    );
    const gaugeHtml = `
      <div class="opt-subcard" id="opt-readiness-card">
        <div class="opt-subcard-header">
          <h4>冷启动数据门禁 (Data Readiness Gauge)</h4>
          <span class="pill ${readiness?.ready ? "pill-ok" : "pill-warn"}">${readiness?.ready ? "ready" : "insufficient"}</span>
        </div>
        <div class="pool-bar-track" aria-label="数据就绪度 ${pctReady}%">
          <div class="pool-bar-fill ${readiness?.ready ? "" : "full"}" style="width: ${pctReady}%"></div>
        </div>
        <div class="opt-gauge-meta meta-text num">
          <span>有效样本: ${validRuns}/${minTotal} · 扫描: ${readiness?.totalRunsScanned ?? 0}</span>
          <span>过滤合成: ${readiness?.filteredSyntheticCount ?? 0} · 不完整: ${readiness?.filteredIncompleteCount ?? 0}</span>
        </div>
        <div class="meta-text">${esc(readiness?.reason || "尚未评估历史运行数据")}</div>
        ${eligibleTags.length || insuffTags.length ? `<div class="opt-bucket-list">${eligibleTags.join("")}${insuffTags.join("")}</div>` : ""}
      </div>
    `;

    // 2. System One Calibration & Workflow Advice Summary
    const cal = opt?.calibration;
    const adv = opt?.workflowAdvice;
    const calCostText =
      cal && cal.totalEvaluated > 0 && cal.unreportedCount < cal.totalEvaluated
        ? `$${Number(cal.totalKnownCostUsd || 0).toFixed(4)}`
        : "成本未上报";
    const calHtml = `
      <div class="opt-subcard" id="opt-calibration-card">
        <div class="opt-subcard-header">
          <h4>System One 门禁校准 &amp; 流程优化建议</h4>
          <span class="pill pill-info num">建议阈值 ${cal ? Number(cal.recommendedMinConfidence).toFixed(2) : "0.80"}</span>
        </div>
        <div class="opt-gauge-meta meta-text num">
          <span>已评估决策: ${cal?.totalEvaluated ?? 0} · 未评估: ${cal?.unevaluatedCount ?? 0}</span>
          <span>FPR: ${cal ? (cal.falsePositiveRate * 100).toFixed(1) : "0.0"}% · FNR: ${cal ? (cal.falseNegativeRate * 100).toFixed(1) : "0.0"}%</span>
          <span>已知成本: ${esc(calCostText)}</span>
        </div>
        ${(cal?.thresholdHints || []).slice(0, 2).map((h) => `<div class="meta-text">• ${esc(h)}</div>`).join("")}
        <div class="meta-text">流程瓶颈建议 (${adv?.recommendations?.length ?? 0} 项 · 只读草案不自动激活): ${(adv?.recommendations || []).slice(0, 2).map((r) => esc(r.summary)).join("；") || "暂无瓶颈或高返工节点"}</div>
      </div>
    `;

    // 3. Capability Profiles Table
    const profileList = opt?.profiles?.profiles || [];
    const profilesHtml = `
      <div class="opt-subcard" id="opt-profiles-card">
        <div class="opt-subcard-header">
          <h4>执行体能力画像 (Capability Profiles · P50/P95 &amp; 诚实成本)</h4>
          <span class="meta-text num">样本总数: ${opt?.profiles?.totalSamples ?? 0} · 画像数: ${profileList.length}</span>
        </div>
        ${
          profileList.length === 0
            ? `<div class="empty-state">暂无能力画像，点击上方「刷新能力画像」从历史 Trace 聚合生成。</div>`
            : `<div class="opt-table-wrap"><table class="opt-table">
              <thead><tr><th>Provider / Model</th><th>Role</th><th>Task</th><th>Samples</th><th>Success</th><th>FirstPass</th><th>P50 / P95</th><th>Avg Cost</th></tr></thead>
              <tbody>${profileList
                .slice(0, 12)
                .map((p) => {
                  const costStr =
                    p.avgKnownCostUsd === null || p.avgKnownCostUsd === undefined
                      ? `未上报 (${p.unreportedCostCount || p.sampleCount})`
                      : `$${Number(p.avgKnownCostUsd).toFixed(4)}`;
                  return `<tr>
                    <td class="mono">${esc(p.providerId)}${p.model ? `/${esc(p.model)}` : ""}</td>
                    <td>${esc(p.role)}</td>
                    <td>${esc(p.taskType)}</td>
                    <td class="num">${p.sampleCount}</td>
                    <td class="num">${(p.successRate * 100).toFixed(0)}%</td>
                    <td class="num">${(p.firstPassRate * 100).toFixed(0)}%</td>
                    <td class="num">${p.p50DurationMs}ms / ${p.p95DurationMs}ms</td>
                    <td class="num">${esc(costStr)}</td>
                  </tr>`;
                })
                .join("")}</tbody>
            </table></div>`
        }
      </div>
    `;

    // 4. Shadow vs Active Policy Controls
    const policyList = opt?.policies?.policies || [];
    const activePolicyId = opt?.policies?.activePolicyId || null;
    const policiesHtml = `
      <div class="opt-subcard" id="opt-policies-card">
        <div class="opt-subcard-header">
          <h4>策略灰度与切换 (Shadow vs Active Policy)</h4>
          <div class="action-group">
            <span class="meta-text mono">Active: ${esc(activePolicyId || "none (static)")}</span>
            <button type="button" class="btn btn-sm" id="btn-opt-register-default">+ 评估候选策略</button>
          </div>
        </div>
        ${
          policyList.length === 0
            ? `<div class="empty-state">暂无已注册优化策略。点击「评估候选策略」创建并离线回放评估候选路由策略。</div>`
            : policyList
                .map((rec) => {
                  const p = rec.policy;
                  const modeCls =
                    rec.mode === "active"
                      ? "pill-ok"
                      : rec.mode === "shadow"
                        ? "pill-info"
                        : rec.mode === "rolled_back"
                          ? "pill-err"
                          : "pill-muted";
                  const ev = rec.lastEvaluation;
                  const evalMeta = ev
                    ? `样本 ${ev.validSampleCount}/${ev.sampleCount} · 成功率变化 ${(ev.successRateDelta * 100).toFixed(1)}% · 延迟变化 ${ev.avgLatencyDeltaMs}ms · 成本变化 ${ev.knownCostDeltaUsd === null ? "未上报" : "$" + Number(ev.knownCostDeltaUsd).toFixed(4)}`
                    : "尚未离线评估";
                  const canActivate = Boolean(readiness?.ready);
                  return `
                  <div class="item-box" data-policy-id="${esc(p.id)}">
                    <div class="item-box-row">
                      <div class="action-group">
                        <strong class="mono">${esc(p.id)}</strong>
                        <span class="pill ${modeCls}">${esc(rec.mode)}</span>
                      </div>
                      <div class="action-group">
                        <button type="button" class="btn btn-sm" data-opt-eval="${esc(p.id)}">Evaluate</button>
                        <button type="button" class="btn btn-sm" data-opt-mode="${esc(p.id)}" data-mode="shadow">Shadow</button>
                        <button type="button" class="btn btn-ok btn-sm" data-opt-mode="${esc(p.id)}" data-mode="active" ${canActivate ? "" : "title=\"冷启动数据不足，激活将被拦截 (409)\""}>Activate</button>
                        <button type="button" class="btn btn-danger btn-sm" data-opt-rollback="${esc(p.id)}">Rollback</button>
                      </div>
                    </div>
                    <div class="meta-text num">${esc(evalMeta)}</div>
                  </div>`;
                })
                .join("")
        }
      </div>
    `;

    // 5. Candidate Experiences
    const expList = opt?.experiences || [];
    const expHtml = `
      <div class="opt-subcard" id="opt-experiences-card">
        <div class="opt-subcard-header">
          <h4>受控经验候选池 (Candidate Experiences)</h4>
          <span class="meta-text num">共 ${expList.length} 条 · 待审 ${expList.filter((e) => e.status === "pending_review").length} 条</span>
        </div>
        ${
          expList.length === 0
            ? `<div class="empty-state">暂无经验候选。点击「提取经验候选」从完整 Trace 提取（仅进入 pending_review，不自动写入 memory.md/ADR）。</div>`
            : expList
                .slice(0, 10)
                .map((c) => {
                  const stCls =
                    c.status === "approved"
                      ? "pill-ok"
                      : c.status === "pending_review"
                        ? "pill-warn"
                        : c.status === "rolled_back"
                          ? "pill-err"
                          : "pill-muted";
                  const actions = [];
                  if (c.status === "pending_review") {
                    actions.push(`<button type="button" class="btn btn-ok btn-sm" data-opt-exp-approve="${esc(c.id)}">Approve</button>`);
                    actions.push(`<button type="button" class="btn btn-danger btn-sm" data-opt-exp-reject="${esc(c.id)}">Reject</button>`);
                  } else if (c.status === "approved") {
                    actions.push(`<button type="button" class="btn btn-danger btn-sm" data-opt-exp-rollback="${esc(c.id)}">Rollback</button>`);
                  }
                  return `
                  <div class="item-box" data-exp-id="${esc(c.id)}">
                    <div class="item-box-row">
                      <div class="action-group">
                        <span class="tag">${esc(c.kind)} → ${esc(c.targetType)}</span>
                        <span class="pill ${stCls}">${esc(c.status)}</span>
                        <strong>${esc(c.summary)}</strong>
                      </div>
                      <div class="action-group">${actions.join("")}</div>
                    </div>
                    <div class="meta-text">${esc(c.ruleText)}</div>
                  </div>`;
                })
                .join("")
        }
      </div>
    `;

    body.innerHTML = `
      <div class="opt-grid">
        ${gaugeHtml}
        ${calHtml}
      </div>
      ${profilesHtml}
      <div class="opt-grid">
        ${policiesHtml}
        ${expHtml}
      </div>
    `;

    document.getElementById("btn-opt-register-default")?.addEventListener("click", async () => {
      try {
        await api("POST", "/api/v1/optimization/policies/adaptive-default/evaluate", {
          candidatePolicy: {
            id: "adaptive-default",
            name: "Adaptive Multi-Objective Router",
            minConfidence: cal?.recommendedMinConfidence ?? 0.8,
          },
        });
        showToast("已完成候选策略离线回放评估");
        await refresh();
      } catch (err) {
        showToast(`评估失败: ${err.message}`);
      }
    });

    body.querySelectorAll("[data-opt-eval]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const pid = btn.getAttribute("data-opt-eval");
        try {
          await api("POST", `/api/v1/optimization/policies/${encodeURIComponent(pid)}/evaluate`, {});
          showToast(`策略 ${pid} 离线评估完成`);
          await refresh();
        } catch (err) {
          showToast(`评估失败: ${err.message}`);
        }
      });
    });

    body.querySelectorAll("[data-opt-mode]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const pid = btn.getAttribute("data-opt-mode");
        const mode = btn.getAttribute("data-mode");
        try {
          const payload = mode === "active" ? { mode, confirm: true } : { mode };
          await api("POST", `/api/v1/optimization/policies/${encodeURIComponent(pid)}/mode`, payload);
          showToast(`策略 ${pid} 已切换为 ${mode}`);
          await refresh();
        } catch (err) {
          showToast(`切换失败: ${err.message}`);
        }
      });
    });

    body.querySelectorAll("[data-opt-rollback]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const pid = btn.getAttribute("data-opt-rollback");
        try {
          await api("POST", `/api/v1/optimization/policies/${encodeURIComponent(pid)}/rollback`, {});
          showToast(`策略 ${pid} 已回滚`);
          await refresh();
        } catch (err) {
          showToast(`回滚失败: ${err.message}`);
        }
      });
    });

    body.querySelectorAll("[data-opt-exp-approve]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-opt-exp-approve");
        try {
          await api("POST", `/api/v1/optimization/experiences/${encodeURIComponent(id)}/approve`, {});
          showToast(`已批准经验 ${id}`);
          await refresh();
        } catch (err) {
          showToast(`批准失败: ${err.message}`);
        }
      });
    });

    body.querySelectorAll("[data-opt-exp-reject]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-opt-exp-reject");
        try {
          await api("POST", `/api/v1/optimization/experiences/${encodeURIComponent(id)}/reject`, {
            reason: "Rejected in Self-Learning UI",
          });
          showToast(`已拒绝经验 ${id}`);
          await refresh();
        } catch (err) {
          showToast(`拒绝失败: ${err.message}`);
        }
      });
    });

    body.querySelectorAll("[data-opt-exp-rollback]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-opt-exp-rollback");
        try {
          await api("POST", `/api/v1/optimization/experiences/${encodeURIComponent(id)}/rollback`, {});
          showToast(`已回滚经验 ${id}`);
          await refresh();
        } catch (err) {
          showToast(`回滚失败: ${err.message}`);
        }
      });
    });
  }

  async function openVersionModal() {
    const dialog = document.getElementById("dialog-version-coherence");
    const body = document.getElementById("version-coherence-body");
    if (!dialog || !body) return;
    body.innerHTML = `<div class="meta-text">正在检测多端版本一致性…</div>`;
    dialog.showModal();
    try {
      const report = await api("GET", "/api/v1/version/check?peers=1");
      const targetsHtml = (report.targets || [])
        .map((t) => {
          const cls =
            t.status === "coherent"
              ? "pill-ok"
              : t.status === "mismatch"
                ? "pill-err"
                : t.status === "offline"
                  ? "pill-muted"
                  : "pill-warn";
          return `
          <div class="item-box">
            <div class="item-box-row">
              <strong>${esc(t.label)}</strong>
              <span class="pill ${cls}">${esc(t.status)}</span>
            </div>
            <div class="meta-text mono">version: ${esc(t.version || "unknown")}${t.buildHash ? ` · hash: ${esc(String(t.buildHash).slice(0, 12))}` : ""}</div>
            ${t.detail ? `<div class="meta-text">${esc(t.detail)}</div>` : ""}
          </div>`;
        })
        .join("");
      const mismatchesHtml = (report.mismatches || []).length
        ? `<div class="alert-box alert-err"><strong>检测到 ${report.mismatches.length} 项版本差异</strong>${report.mismatches.map((m) => `<div>• ${esc(m.reason)}</div>`).join("")}</div>`
        : `<div class="alert-box" style="border-color:color-mix(in srgb,var(--ok) 35%,transparent);">全部可达端版本一致（${esc(report.localVersion)}）。</div>`;
      body.innerHTML = mismatchesHtml + `<div class="stack">${targetsHtml}</div>`;
    } catch (err) {
      body.innerHTML = `<div class="error-text">检查失败: ${esc(err.message)}</div>`;
    }
  }

  async function openNotificationsModal() {
    const dialog = document.getElementById("dialog-notifications");
    const body = document.getElementById("notifications-modal-body");
    if (!dialog || !body) return;
    body.innerHTML = `<div class="meta-text">加载通知中…</div>`;
    dialog.showModal();
    try {
      const data = await api("GET", "/api/v1/notifications?limit=50");
      const items = data.notifications || [];
      if (!items.length) {
        body.innerHTML = `<div class="empty-state">暂无静默通知（QuietNotifier 仅上报人工干预、关键失败与完成事件）。</div>`;
        return;
      }
      body.innerHTML = items
        .map((n) => {
          const cls = n.severity === "critical" ? "pill-err" : n.severity === "warning" ? "pill-warn" : "pill-ok";
          return `
          <div class="item-box" style="${n.read ? "opacity:0.72;" : ""}">
            <div class="item-box-row">
              <div class="action-group">
                <span class="pill ${cls}">${esc(n.category)}</span>
                <strong>${esc(n.title)}</strong>
              </div>
              <div class="action-group">
                <span class="meta-text num">${fmtTime(n.createdAt)}</span>
                ${!n.read ? `<button type="button" class="btn btn-sm" data-mark-notif-read="${esc(n.id)}">标为已读</button>` : `<span class="tag">已读</span>`}
              </div>
            </div>
            <div class="meta-text">${esc(n.message)}</div>
          </div>`;
        })
        .join("");

      body.querySelectorAll("[data-mark-notif-read]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const id = btn.getAttribute("data-mark-notif-read");
          await api("POST", `/api/v1/notifications/${encodeURIComponent(id)}/read`, {});
          await openNotificationsModal();
          await refresh();
        });
      });
    } catch (err) {
      body.innerHTML = `<div class="error-text">加载失败: ${esc(err.message)}</div>`;
    }
  }

  function bindEvents() {
    document.getElementById("version-coherence-badge")?.addEventListener("click", () => {
      void openVersionModal();
    });
    document.getElementById("btn-notifications-bell")?.addEventListener("click", () => {
      void openNotificationsModal();
    });
    document.getElementById("btn-notifications-read-all")?.addEventListener("click", async () => {
      try {
        await api("POST", "/api/v1/notifications/read-all", {});
        showToast("已全部标为已读");
        await openNotificationsModal();
        await refresh();
      } catch (err) {
        showToast(`操作失败: ${err.message}`);
      }
    });
    document.getElementById("btn-global-refresh")?.addEventListener("click", () => {
      void refresh();
    });
    document.getElementById("btn-opt-refresh-profiles")?.addEventListener("click", async () => {
      try {
        await api("POST", "/api/v1/optimization/profiles/refresh", {});
        showToast("已刷新能力画像快照");
        await refresh();
      } catch (err) {
        showToast(`刷新画像失败: ${err.message}`);
      }
    });
    document.getElementById("btn-opt-extract-experiences")?.addEventListener("click", async () => {
      try {
        const res = await api("POST", "/api/v1/optimization/experiences/extract", {});
        showToast(`已提取 ${res.count ?? 0} 条待审经验候选`);
        await refresh();
      } catch (err) {
        showToast(`提取经验失败: ${err.message}`);
      }
    });
    document.querySelectorAll("[data-attention-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        attentionFilter = btn.getAttribute("data-attention-filter") || "all";
        renderAttention(overview, false);
      });
    });
    document.getElementById("form-approval-action")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const form = e.currentTarget;
      const errEl = document.getElementById("approval-action-error");
      errEl?.classList.add("hidden");
      const decision = e.submitter?.value;
      if (decision !== "approve" && decision !== "reject") return;
      const comment = document.getElementById("approval-action-comment")?.value.trim() || "";
      const strict = form.dataset.strict === "true";
      if (!comment || (strict && !/^[a-f0-9]{64}$/.test(comment))) {
        if (errEl) {
          errEl.textContent = strict ? "请输入有效的受信宿主授权引用。" : "请填写人工审批依据。";
          errEl.classList.remove("hidden");
        }
        return;
      }
      try {
        await api("POST", `/api/v1/sessions/${encodeURIComponent(form.dataset.runId)}/approve`, {
          factoryId: form.dataset.factoryId,
          approvalId: form.dataset.approvalId || undefined,
          expectedReceiptDigest: form.dataset.receiptDigest,
          decision,
          ...(strict ? { grantRef: comment } : { comment }),
          wait: false,
        });
        document.getElementById("dialog-approval-action")?.close();
        form.reset();
        showToast(`已提交审批决定: ${decision}`);
        await refreshFactories();
        await refresh();
      } catch (err) {
        if (errEl) {
          errEl.textContent = err.message;
          errEl.classList.remove("hidden");
        }
      }
    });
  }

  bindEvents();

  return {
    refresh,
    setDrill,
    clearDrillBelow,
    onWsEvent(evt) {
      if (!evt) return;
      if (evt.type !== "agent.output") {
        void refresh();
      }
    },
  };
}
