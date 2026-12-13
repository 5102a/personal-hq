const DAEMON_TOKEN =
  document.querySelector('meta[name="sf-daemon-token"]')?.getAttribute("content") ?? "";

const STAGES = ["intake", "plan", "build", "verify", "repair", "gate"];

const state = {
  presets: [],
  factories: [],
  defaultFactoryId: null,
  selectedFactoryId: null,
  factoryConfig: null,
  projects: [],
  pipelines: [],
  specs: [],
  sessions: [],
  selectedSessionId: null,
  sessionDetail: null,
  projectFilter: "",
  statusFilter: "",
  outputStageFilter: "",
  outputAutoScroll: true,
  fallbackOutputChunks: [],
  compileRoleName: null,
  a2aViewMode: "topology",
  lastDoctor: null,
  lastAgents: null,
  topoNodesById: new Map(),
  selectedTopoNodeId: null,
  ws: null,
};

function esc(val) {
  return String(val ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function showToast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.add("hidden"), 3200);
}

async function api(method, pathname, body) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (method !== "GET" && DAEMON_TOKEN) {
    headers.Authorization = `Bearer ${DAEMON_TOKEN}`;
  }
  const resp = await fetch(pathname, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.error || `HTTP ${resp.status}`);
  }
  return data;
}

function statusPillClass(status) {
  if (status === "passed") return "pill-ok";
  if (status === "running") return "pill-info";
  if (status === "paused_for_approval") return "pill-warn";
  if (status === "cancelled") return "pill-muted";
  return "pill-err";
}

function fmtTime(iso) {
  if (!iso) return "--";
  try {
    return new Date(iso).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return iso;
  }
}

// Fallback for browsers without native <dialog closedby="any"> support
function attachLightDismissFallback(dialog) {
  if ("closedBy" in HTMLDialogElement.prototype) return;
  dialog.addEventListener("click", (event) => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    const inside =
      rect.top <= event.clientY &&
      event.clientY <= rect.top + rect.height &&
      rect.left <= event.clientX &&
      event.clientX <= rect.left + rect.width;
    if (!inside) dialog.close();
  });
}

async function refreshHealth() {
  try {
    const h = await api("GET", "/api/v1/health");
    document.getElementById("health-summary").textContent =
      `v${h.version} · ${h.factoryCount} 工厂 · ${h.sessionCount} 会话 (${h.activeSessions} 运行中)`;
  } catch (err) {
    document.getElementById("health-summary").textContent = `服务异常: ${err.message}`;
  }
}

async function loadPresets() {
  try {
    const data = await api("GET", "/api/v1/presets");
    state.presets = data.presets || [];
  } catch {
    state.presets = [];
  }
}

async function loadFactories() {
  const data = await api("GET", "/api/v1/factories");
  state.factories = data.factories || [];
  state.defaultFactoryId = data.defaultFactoryId || null;
  document.getElementById("factory-count").textContent = String(state.factories.length);
  if (!state.selectedFactoryId || !state.factories.some((f) => f.id === state.selectedFactoryId)) {
    state.selectedFactoryId = data.defaultFactoryId || state.factories[0]?.id || null;
  }
  renderFactoryList();
  if (state.selectedFactoryId) {
    await selectFactory(state.selectedFactoryId);
  }
}

function renderFactoryList() {
  const list = document.getElementById("factory-list");
  if (state.factories.length === 0) {
    list.innerHTML = `<div class="empty-state">暂无已注册工厂，请点击右上角「新建工厂」。</div>`;
    return;
  }
  list.innerHTML = state.factories
    .map((f) => {
      const active = f.id === state.selectedFactoryId ? "active" : "";
      const defaultTag = f.isDefault ? `<span class="tag tag-allow">默认</span>` : "";
      const modeTag = f.storageMode === "managed" ? `<span class="tag">托管</span>` : `<span class="tag">外部</span>`;
      const badge = f.valid
        ? f.activeSessions > 0
          ? `<span class="pill pill-info">${f.activeSessions} 运行中</span>`
          : `<span class="pill pill-ok">就绪</span>`
        : `<span class="pill pill-err">配置异常</span>`;
      return `
        <button class="factory-item ${active}" data-factory-id="${esc(f.id)}" type="button">
          <div class="factory-item-top">
            <span class="factory-item-name">${esc(f.name)}</span>
            ${badge}
          </div>
          <div class="tag-row">${defaultTag}${modeTag}${f.preset ? `<span class="tag">preset:${esc(f.preset)}</span>` : ""}</div>
          <div class="factory-item-meta">
            <span>${f.projectCount ?? 0} 项目</span>
            <span>${f.pipelineCount ?? 0} 流水线</span>
            <span>${f.sessionCount} 会话</span>
          </div>
        </button>
      `;
    })
    .join("");

  list.querySelectorAll("[data-factory-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      void selectFactory(btn.getAttribute("data-factory-id"));
    });
  });
}

async function selectFactory(factoryId) {
  state.selectedFactoryId = factoryId;
  state.selectedSessionId = null;
  state.sessionDetail = null;
  state.projectFilter = "";
  state.lastDoctor = null;
  state.lastAgents = null;
  renderFactoryList();

  const summary = state.factories.find((f) => f.id === factoryId);
  if (!summary) return;

  document.getElementById("current-factory-name").textContent = summary.name;
  const stPill = document.getElementById("current-factory-status");
  stPill.textContent = summary.valid ? "配置有效" : "配置错误";
  stPill.className = `pill ${summary.valid ? "pill-ok" : "pill-err"}`;

  const modePill = document.getElementById("current-factory-mode");
  if (modePill) {
    modePill.textContent =
      summary.storageMode === "managed"
        ? `本机托管${summary.preset ? ` · ${summary.preset}` : ""}`
        : "外部挂接";
    modePill.classList.remove("hidden");
  }
  document
    .getElementById("current-factory-default-badge")
    ?.classList.toggle("hidden", !summary.isDefault);
  document
    .getElementById("btn-set-default")
    ?.classList.toggle("hidden", Boolean(summary.isDefault));

  document.getElementById("current-factory-desc").textContent = summary.description || summary.error || "";
  document.getElementById("current-factory-path").textContent = summary.configPath;

  const [cfgRes, specsRes, projectsRes, pipelinesRes] = await Promise.allSettled([
    api("GET", `/api/v1/factories/${encodeURIComponent(factoryId)}/config`),
    api("GET", `/api/v1/factories/${encodeURIComponent(factoryId)}/specs`),
    api("GET", `/api/v1/factories/${encodeURIComponent(factoryId)}/projects`),
    api("GET", `/api/v1/factories/${encodeURIComponent(factoryId)}/pipelines`),
  ]);

  if (cfgRes.status === "fulfilled") {
    state.factoryConfig = cfgRes.value;
    renderFactoryConfig(cfgRes.value);
    renderSharedCapabilities(cfgRes.value.config?.sharedCapabilities || []);
  } else {
    document.getElementById("providers-list").innerHTML = `<p class="error-text">${esc(cfgRes.reason.message)}</p>`;
    document.getElementById("roles-list").innerHTML = "";
    document.getElementById("raw-yaml-code").textContent = "";
    renderSharedCapabilities([]);
  }

  if (projectsRes.status === "fulfilled") {
    state.projects = projectsRes.value.projects || [];
    renderProjects(state.projects);
    populateProjectFilters(state.projects);
  } else {
    state.projects = [];
    renderProjects([]);
    populateProjectFilters([]);
  }

  if (pipelinesRes.status === "fulfilled") {
    state.pipelines = pipelinesRes.value.pipelines || [];
    renderPipelines(state.pipelines);
  } else {
    state.pipelines = [];
    renderPipelines([]);
  }

  if (specsRes.status === "fulfilled") {
    state.specs = specsRes.value.specs || [];
    renderSpecs(state.specs);
  }

  await loadSessions();
}

function populateProjectFilters(projects) {
  const filterSel = document.getElementById("session-project-filter");
  if (filterSel) {
    filterSel.innerHTML =
      `<option value="">全部项目</option>` +
      projects.map((p) => `<option value="${esc(p.id)}">${esc(p.id)} · ${esc(p.name)}</option>`).join("");
    filterSel.value = state.projectFilter;
  }
}

function renderProjects(projects) {
  document.getElementById("projects-count").textContent = String(projects.length);
  document.getElementById("tab-projects-count").textContent = String(projects.length);
  const el = document.getElementById("projects-list");
  if (!el) return;
  if (projects.length === 0) {
    el.innerHTML = `<div class="empty-state">该工厂尚未登记项目。点击右上角「+ 添加项目」或运行 <code class="mono">sf project add &lt;id&gt; --repo &lt;path&gt;</code>。</div>`;
    return;
  }
  el.innerHTML = projects
    .map((p) => {
      const riskCls =
        p.riskLevel === "green" ? "pill-ok" : p.riskLevel === "red" ? "pill-err" : "pill-warn";
      const repoBadge = p.repoExists
        ? `<span class="pill pill-ok">本机已就绪</span>`
        : `<span class="pill pill-muted">未检出/远端</span>`;
      const tagsHtml = (p.tags || []).map((t) => `<span class="tag">${esc(t)}</span>`).join("");
      const urlHtml = p.repositoryUrl
        ? `<a class="link-subtle mono" href="${esc(p.repositoryUrl)}" target="_blank" rel="noreferrer">${esc(p.repositoryUrl)}</a>`
        : "";
      return `
        <div class="item-box">
          <div class="item-box-row">
            <strong>${esc(p.name)} <span class="meta-text mono">(${esc(p.id)})</span></strong>
            <div class="action-group">
              ${repoBadge}
              <span class="pill ${riskCls}">${esc(p.riskLevel || "yellow")}</span>
            </div>
          </div>
          ${p.description ? `<div class="meta-text">${esc(p.description)}</div>` : ""}
          <div class="meta-text mono">${esc(p.repo)} · 分支: ${esc(p.baseBranch || "main")} · 默认流水线: ${esc(p.defaultPipeline || "feature-dev")}</div>
          ${urlHtml}
          <div class="tag-row">${tagsHtml}</div>
          <div class="item-box-row">
            <span class="meta-text mono">${esc(p.fileName)}</span>
            <div class="action-group">
              <button class="btn btn-sm" data-filter-project-sessions="${esc(p.id)}" type="button">看会话</button>
              <button class="btn btn-primary btn-sm" data-new-spec-project="${esc(p.id)}" type="button">派工单</button>
              <button class="btn btn-danger btn-sm" data-remove-project="${esc(p.id)}" type="button">移除</button>
            </div>
          </div>
        </div>
      `;
    })
    .join("");

  el.querySelectorAll("[data-filter-project-sessions]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.projectFilter = btn.getAttribute("data-filter-project-sessions") || "";
      const sel = document.getElementById("session-project-filter");
      if (sel) sel.value = state.projectFilter;
      switchMainTab("sessions");
      void loadSessions();
    });
  });

  el.querySelectorAll("[data-new-spec-project]").forEach((btn) => {
    btn.addEventListener("click", () => {
      openCreateSpecModal(btn.getAttribute("data-new-spec-project") || "");
    });
  });

  el.querySelectorAll("[data-remove-project]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const pid = btn.getAttribute("data-remove-project");
      if (!pid || !state.selectedFactoryId) return;
      try {
        await api(
          "DELETE",
          `/api/v1/factories/${encodeURIComponent(state.selectedFactoryId)}/projects/${encodeURIComponent(pid)}`
        );
        showToast(`已移除项目: ${pid}`);
        await selectFactory(state.selectedFactoryId);
      } catch (err) {
        showToast(`移除失败: ${err.message}`);
      }
    });
  });
}

function renderPipelines(pipelines) {
  document.getElementById("pipelines-count").textContent = String(pipelines.length);
  const el = document.getElementById("pipelines-list");
  if (!el) return;
  if (pipelines.length === 0) {
    el.innerHTML = `<div class="meta-text">当前工厂 pipelines/ 目录下暂无流水线模板。</div>`;
    return;
  }
  el.innerHTML = pipelines
    .map(
      (pl) => `
      <div class="item-box">
        <div class="item-box-row">
          <strong>${esc(pl.name)} <span class="meta-text mono">(${esc(pl.id)})</span></strong>
          <span class="pill ${pl.valid ? "pill-ok" : "pill-err"}">${pl.valid ? "可用" : "异常"}</span>
        </div>
        ${pl.description ? `<div class="meta-text">${esc(pl.description)}</div>` : ""}
        <div class="meta-text mono">阶段: ${esc((pl.stages || []).join(" → "))}</div>
        <div class="meta-text mono">角色: planner=${esc(pl.roles?.planner)} · builder=${esc(pl.roles?.builder)} · reviewer=${esc(pl.roles?.reviewer)}</div>
      </div>`
    )
    .join("");
}

function renderSharedCapabilities(caps) {
  document.getElementById("capabilities-count").textContent = String(caps.length);
  const el = document.getElementById("capabilities-list");
  if (!el) return;
  if (caps.length === 0) {
    el.innerHTML = `<div class="meta-text">暂无共享能力登记。可在 <code class="mono">factory.yaml</code> 的 <code class="mono">sharedCapabilities</code> 中声明工具反哺关系（如 <code class="mono">providedByProject: avs</code>）。</div>`;
    return;
  }
  el.innerHTML = caps
    .map(
      (c) => `
      <div class="item-box">
        <div class="item-box-row">
          <strong class="mono">${esc(c.id)}</strong>
          <div class="action-group">
            <span class="pill pill-info">${esc(c.kind)}</span>
            ${c.providedByProject ? `<span class="tag tag-allow">由项目 ${esc(c.providedByProject)} 提供</span>` : ""}
          </div>
        </div>
        ${c.description ? `<div class="meta-text">${esc(c.description)}</div>` : ""}
        <div class="meta-text mono">${esc(c.entry || c.mcpServer || c.skillPath || "--")}</div>
      </div>`
    )
    .join("");
}

function renderFactoryConfig(cfgView) {
  const providers = Object.entries(cfgView.config.providers || {});
  document.getElementById("providers-count").textContent = String(providers.length);
  document.getElementById("providers-list").innerHTML = providers
    .map(([id, p]) => {
      const detail =
        p.kind === "local-cli"
          ? `本机直连 · preset=${p.preset}${p.command ? ` (${p.command})` : ""}`
          : p.kind === "aether-a2a"
            ? `跨设备 A2A · peer=${p.peer ?? "local"} · agent=${p.agentId} · mode=${p.remoteMode ?? "patch"}`
            : p.kind === "openai-compatible"
              ? `HTTP · ${p.baseUrl} · model=${p.model}`
              : p.kind;
      const badgeClass = p.kind === "aether-a2a" ? "pill-info" : p.kind === "mock" ? "pill-muted" : "pill-ok";
      return `
        <div class="item-box">
          <div class="item-box-row">
            <strong class="mono">${esc(id)}</strong>
            <span class="pill ${badgeClass}">${esc(p.kind)}</span>
          </div>
          <div class="meta-text">${esc(detail)}</div>
        </div>
      `;
    })
    .join("");

  const roles = cfgView.resolvedRoles || [];
  document.getElementById("roles-count").textContent = String(roles.length);
  document.getElementById("roles-list").innerHTML = roles
    .map(({ role, providers: route, roleContext }) => {
      const cap = roleContext.capabilities;
      const allowTags = (cap.toolsAllow || []).map((t) => `<span class="tag tag-allow">+${esc(t)}</span>`).join("");
      const denyTags = (cap.toolsDeny || []).map((t) => `<span class="tag tag-deny">-${esc(t)}</span>`).join("");
      const mcpTags = [
        ...(cap.mcpAllow || []).map((m) => `<span class="tag tag-allow">mcp:${esc(m)}</span>`),
        ...(cap.mcpDeny || []).map((m) => `<span class="tag tag-deny">!mcp:${esc(m)}</span>`),
      ].join("");
      const dirInfo = `读: ${(cap.readDirs || ["**"]).join(", ")} | 写: ${(cap.writeDirs || []).join(", ") || "只读"} | 禁: ${(cap.denyDirs || []).join(", ") || "无"}`;
      return `
        <div class="item-box">
          <div class="item-box-row">
            <strong>${esc(role)} · ${esc(roleContext.persona?.title || "")}</strong>
            <button class="btn btn-sm" data-compile-role="${esc(role)}" type="button">编译预览</button>
          </div>
          <div class="meta-text">路由: <span class="mono">${esc(route.join(" → "))}</span> · 来源: ${esc(roleContext.sourceFormat || "yaml")}</div>
          <div class="meta-text">${esc(roleContext.persona?.background || "")}</div>
          <div class="tag-row">${allowTags}${denyTags}${mcpTags}</div>
          <div class="meta-text mono">${esc(dirInfo)}</div>
        </div>
      `;
    })
    .join("");

  document.getElementById("roles-list").querySelectorAll("[data-compile-role]").forEach((btn) => {
    btn.addEventListener("click", () => {
      void openCompileModal(btn.getAttribute("data-compile-role"));
    });
  });

  document.getElementById("raw-yaml-code").textContent = cfgView.rawYaml || "";
}

function renderSpecs(specs) {
  document.getElementById("specs-count").textContent = String(specs.length);
  const el = document.getElementById("specs-list");
  if (specs.length === 0) {
    el.innerHTML = `<div class="meta-text">当前工厂 specs 目录下暂无工单。</div>`;
    return;
  }
  el.innerHTML = specs
    .map((s) => {
      const riskCls = s.riskLevel === "green" ? "pill-ok" : s.riskLevel === "yellow" ? "pill-warn" : "pill-err";
      return `
        <div class="item-box">
          <div class="item-box-row">
            <strong>${esc(s.id)}</strong>
            <div class="action-group">
              ${s.projectId ? `<span class="tag tag-allow">project:${esc(s.projectId)}</span>` : ""}
              ${s.pipelineId ? `<span class="tag">pipeline:${esc(s.pipelineId)}</span>` : ""}
              <span class="pill ${riskCls}">${esc(s.riskLevel)}</span>
            </div>
          </div>
          <div class="meta-text">${esc(s.title)}</div>
          <div class="meta-text mono">目标仓: ${esc(s.repo || "(未配置)")}</div>
          <div class="meta-text">确定性门禁 ${s.deterministicChecksCount} · Holdout ${s.holdoutChecksCount} · Review ${s.reviewEnabled ? "开" : "关"}</div>
          <div class="item-box-row">
            <span class="meta-text mono">${esc(s.fileName)}</span>
            <div class="action-group">
              <button class="btn btn-sm" data-run-spec="${esc(s.specPath)}" data-mode="plan" type="button">Plan</button>
              <button class="btn btn-primary btn-sm" data-run-spec="${esc(s.specPath)}" data-mode="run" type="button">Run</button>
            </div>
          </div>
        </div>
      `;
    })
    .join("");

  el.querySelectorAll("[data-run-spec]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const specPath = btn.getAttribute("data-run-spec");
      const mode = btn.getAttribute("data-mode");
      try {
        const res = await api(
          "POST",
          `/api/v1/factories/${encodeURIComponent(state.selectedFactoryId)}/sessions`,
          { specPath, mode, wait: false }
        );
        showToast(`已启动会话 ${res.sessionId} (${mode})`);
        switchMainTab("sessions");
        await loadSessions();
        await selectSession(res.sessionId);
      } catch (err) {
        showToast(`启动失败: ${err.message}`);
      }
    });
  });
}

async function loadSessions() {
  if (!state.selectedFactoryId) return;
  const qs = new URLSearchParams({ factoryId: state.selectedFactoryId });
  if (state.projectFilter) qs.set("projectId", state.projectFilter);
  if (state.statusFilter) qs.set("status", state.statusFilter);
  const data = await api("GET", `/api/v1/sessions?${qs.toString()}`);
  state.sessions = data.sessions || [];
  document.getElementById("tab-sessions-count").textContent = String(state.sessions.length);
  renderSessionsList();

  if (state.selectedSessionId && state.sessions.some((s) => s.sessionId === state.selectedSessionId)) {
    await selectSession(state.selectedSessionId);
  } else if (!state.selectedSessionId && state.sessions.length > 0) {
    await selectSession(state.sessions[0].sessionId);
  } else if (state.sessions.length === 0) {
    document.getElementById("session-detail-empty").classList.remove("hidden");
    document.getElementById("session-detail-body").classList.add("hidden");
  }
}

function renderSessionsList() {
  const el = document.getElementById("sessions-list");
  if (state.sessions.length === 0) {
    el.innerHTML = `<div class="empty-state">该工厂暂无会话记录。</div>`;
    return;
  }
  el.innerHTML = state.sessions
    .map((s) => {
      const active = s.sessionId === state.selectedSessionId ? "active" : "";
      return `
        <button class="session-card ${active}" data-session-id="${esc(s.sessionId)}" type="button">
          <div class="item-box-row">
            <strong class="mono">${esc(s.specId)}</strong>
            <span class="pill ${statusPillClass(s.status)}">${esc(s.status)}</span>
          </div>
          ${s.projectId || s.pipelineId ? `<div class="tag-row">${s.projectId ? `<span class="tag tag-allow">project:${esc(s.projectId)}</span>` : ""}${s.pipelineId ? `<span class="tag">pipeline:${esc(s.pipelineId)}</span>` : ""}</div>` : ""}
          <div class="meta-text mono">${esc(s.sessionId)}</div>
          <div class="meta-text">阶段: ${esc(s.currentStage)} · 修复轮次: ${s.repairRound} · ${esc(fmtTime(s.updatedAt))}</div>
        </button>
      `;
    })
    .join("");

  el.querySelectorAll("[data-session-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      void selectSession(btn.getAttribute("data-session-id"));
    });
  });
}

async function selectSession(sessionId) {
  state.selectedSessionId = sessionId;
  state.fallbackOutputChunks = [];
  renderSessionsList();
  try {
    const detail = await api("GET", `/api/v1/sessions/${encodeURIComponent(sessionId)}`);
    state.sessionDetail = detail;
    renderSessionDetail(detail);
    // For historical sessions without agent.output events, synthesize readable text from saved logs
    const hasStreamEvents = (detail.events || []).some((e) => e.type === "agent.output");
    if (!hasStreamEvents && (detail.logs || []).length > 0) {
      void loadFallbackAgentOutputFromLogs(sessionId, detail.logs);
    }
  } catch (err) {
    showToast(`加载会话详情失败: ${err.message}`);
  }
}

async function loadFallbackAgentOutputFromLogs(sessionId, logs) {
  const candidates = logs.filter((f) =>
    /^(aether-|local-cli-|cli-|plan-|build-|review-)/i.test(f.name)
  );
  if (candidates.length === 0) return;
  const chunks = [];
  for (const log of candidates.slice(0, 8)) {
    try {
      const data = await api(
        "GET",
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/logs/${encodeURIComponent(log.name)}`
      );
      let text = data.content || "";
      if (log.name.endsWith(".json")) {
        try {
          const parsed = JSON.parse(text);
          if (typeof parsed.extractedText === "string" && parsed.extractedText.trim()) {
            text = parsed.extractedText;
          }
        } catch {
          // keep raw text
        }
      }
      if (!text.trim()) continue;
      const stageMatch = log.name.match(/(plan|build|review)/i);
      const stage = stageMatch ? (stageMatch[1].toLowerCase() === "review" ? "verify" : stageMatch[1].toLowerCase()) : "plan";
      chunks.push({
        ts: log.updatedAt,
        stage,
        providerId: log.name.replace(/\.(json|log|txt)$/i, ""),
        stream: "text",
        text,
      });
    } catch {
      // ignore individual log read errors
    }
  }
  if (state.selectedSessionId !== sessionId) return;
  state.fallbackOutputChunks = chunks;
  renderAgentOutputStream();
}

function getAgentOutputEntries() {
  const events = state.sessionDetail?.events || [];
  const fromEvents = events
    .filter((e) => e.type === "agent.output")
    .map((e) => ({
      ts: e.ts,
      stage: String(e.payload?.stage || "plan"),
      role: e.payload?.role ? String(e.payload.role) : "",
      providerId: String(e.payload?.providerId || "agent"),
      stream: String(e.payload?.stream || "text"),
      text: String(e.payload?.text || ""),
    }));
  if (fromEvents.length > 0) return fromEvents;
  return state.fallbackOutputChunks || [];
}

function groupAgentOutputEntries(entries) {
  const groups = [];
  for (const entry of entries) {
    if (state.outputStageFilter && entry.stage !== state.outputStageFilter) continue;
    const prev = groups[groups.length - 1];
    const sameBucket =
      prev &&
      prev.stage === entry.stage &&
      prev.providerId === entry.providerId &&
      prev.stream === entry.stream &&
      entry.stream !== "status";
    if (sameBucket) {
      prev.text += entry.text;
      prev.ts = entry.ts;
    } else {
      groups.push({ ...entry });
    }
  }
  return groups;
}

function renderAgentOutputStream() {
  const entries = getAgentOutputEntries();
  const badge = document.getElementById("sd-output-badge");
  if (badge) badge.textContent = String(entries.length);

  const container = document.getElementById("sd-agent-output");
  const previewCard = document.getElementById("sd-live-output-card");
  const previewPre = document.getElementById("sd-live-output-preview");
  const status = state.sessionDetail?.summary?.status;

  if (previewCard && previewPre) {
    if (entries.length > 0 || status === "running") {
      previewCard.classList.remove("hidden");
      const tail = entries
        .slice(-16)
        .map((e) =>
          e.stream === "status"
            ? `[${e.stage} · ${e.providerId}] ${e.text}`
            : e.text
        )
        .join("\n");
      previewPre.textContent = tail.trim() || "等待 Agent 输出流...";
      if (state.outputAutoScroll) {
        previewPre.scrollTop = previewPre.scrollHeight;
      }
    } else {
      previewCard.classList.add("hidden");
    }
  }

  if (!container) return;
  const groups = groupAgentOutputEntries(entries);
  if (groups.length === 0) {
    container.innerHTML = `<div class="meta-text">${
      status === "running"
        ? "Agent 正在思考/执行中，收到文本输出后将实时流式显示在这里..."
        : "当前会话暂无 Agent 文本输出。"
    }</div>`;
    return;
  }

  container.innerHTML = groups
    .map(
      (g) => `
      <div class="output-block stream-${esc(g.stream)}">
        <div class="output-block-header">
          <span class="output-block-chip">[${esc(g.stage)}${g.role ? ` / ${esc(g.role)}` : ""}] ${esc(g.providerId)}${g.stream !== "text" ? ` (${esc(g.stream)})` : ""}</span>
          <span>${esc(fmtTime(g.ts))}</span>
        </div>
        <pre class="output-block-text">${esc(g.text)}</pre>
      </div>`
    )
    .join("");

  if (state.outputAutoScroll) {
    container.scrollTop = container.scrollHeight;
  }
}

function switchSessionSubtab(target) {
  document.querySelectorAll(".subtab").forEach((b) => {
    b.classList.toggle("active", b.getAttribute("data-subtab") === target);
  });
  document.querySelectorAll(".subpanel").forEach((p) => {
    p.classList.toggle("active", p.id === `subpanel-${target}`);
  });
}

function renderSessionDetail(detail) {
  document.getElementById("session-detail-empty").classList.add("hidden");
  document.getElementById("session-detail-body").classList.remove("hidden");

  const { summary, state: st, receipt, events, logs, diffSnippet } = detail;
  document.getElementById("sd-id").textContent = summary.sessionId;
  const stEl = document.getElementById("sd-status");
  stEl.textContent = summary.status;
  stEl.className = `pill ${statusPillClass(summary.status)}`;
  document.getElementById("sd-meta").textContent =
    `${summary.projectId ? `Project: ${summary.projectId} · ` : ""}${summary.pipelineId ? `Pipeline: ${summary.pipelineId} · ` : ""}Spec: ${summary.specId} · 开始: ${fmtTime(summary.startedAt)} · 分支: ${st.worktreeBranch}${st.commitSha ? ` · Commit: ${st.commitSha.slice(0, 10)}` : ""}`;

  // Action buttons
  const actions = [];
  if (summary.status === "paused_for_approval") {
    actions.push(`<button class="btn btn-ok btn-sm" id="act-approve" type="button">批准继续</button>`);
    actions.push(`<button class="btn btn-danger btn-sm" id="act-reject" type="button">拒绝</button>`);
  }
  if (summary.status === "running" || summary.status === "paused_for_approval") {
    actions.push(`<button class="btn btn-danger btn-sm" id="act-cancel" type="button">取消</button>`);
  }
  if (summary.status === "failed_error" || summary.status === "failed_exhausted") {
    actions.push(`<button class="btn btn-primary btn-sm" id="act-resume" type="button">断点恢复</button>`);
  }
  const actBox = document.getElementById("sd-actions");
  actBox.innerHTML = actions.join("");
  actBox.querySelector("#act-approve")?.addEventListener("click", () => handleSessionAction("approve", { decision: "approve", wait: false }));
  actBox.querySelector("#act-reject")?.addEventListener("click", () => handleSessionAction("approve", { decision: "reject", wait: true }));
  actBox.querySelector("#act-cancel")?.addEventListener("click", () => handleSessionAction("cancel", {}));
  actBox.querySelector("#act-resume")?.addEventListener("click", () => handleSessionAction("resume", { wait: false }));

  // Stages bar
  const curIdx = STAGES.indexOf(st.currentStage);
  document.getElementById("sd-stages").innerHTML = STAGES.map((stage, i) => {
    const cls =
      summary.status === "passed" || i < curIdx ? "done" : i === curIdx ? "current" : "";
    return `<li class="stage-step ${cls}">${esc(stage)}</li>`;
  }).join("");

  // Alerts: surface error & warnings prominently at top of Overview
  const alertEl = document.getElementById("sd-alert");
  const alertBlocks = [];
  if (st.error) {
    alertBlocks.push(
      `<div class="alert-box alert-err"><strong>执行失败原因（阶段：${esc(st.currentStage)}）</strong><div class="mono">${esc(st.error)}</div></div>`
    );
  }
  if (receipt?.nextAction && summary.status !== "passed") {
    alertBlocks.push(
      `<div class="alert-box alert-warn"><strong>建议下一步</strong><div>${esc(receipt.nextAction)}</div></div>`
    );
  }
  if (st.warnings && st.warnings.length > 0) {
    alertBlocks.push(
      `<div class="alert-box alert-warn"><strong>运行警告 (${st.warnings.length})</strong>${st.warnings.map((w) => `<div>• ${esc(w)}</div>`).join("")}</div>`
    );
  }
  if (alertBlocks.length > 0) {
    alertEl.innerHTML = `<div class="stack">${alertBlocks.join("")}</div>`;
    alertEl.classList.remove("hidden");
  } else {
    alertEl.innerHTML = "";
    alertEl.classList.add("hidden");
  }

  // Plan
  const planEl = document.getElementById("sd-plan");
  if (st.plan) {
    planEl.innerHTML = `
      <h4>执行计划 (${esc(st.plan.providerId)})</h4>
      <div class="item-box">
        <div><strong>${esc(st.plan.summary)}</strong></div>
        <div class="meta-text">计划文件: ${esc((st.plan.plannedFiles || []).join(", ") || "无")}</div>
        <ol>${(st.plan.steps || []).map((step) => `<li>${esc(step)}</li>`).join("")}</ol>
      </div>
    `;
  } else {
    planEl.innerHTML = `<h4>执行计划</h4><div class="meta-text">尚未生成计划。</div>`;
  }

  // Checks
  const checks = receipt?.checks ?? st.lastChecks ?? [];
  const checksEl = document.getElementById("sd-checks");
  checksEl.innerHTML = `<h4>门禁验证 (${checks.length})</h4>` + (
    checks.length === 0
      ? `<div class="meta-text">暂无检查记录。</div>`
      : `<div class="stack">${checks
          .map(
            (c) => `
          <div class="item-box">
            <div class="item-box-row">
              <strong>[${esc(c.layer)}] ${esc(c.name)}</strong>
              <span class="pill ${c.passed ? "pill-ok" : "pill-err"}">${c.passed ? "PASS" : `FAIL (exit ${c.exitCode})`} · ${c.durationMs}ms</span>
            </div>
            <div class="meta-text">${esc(c.sanitizedSymptom)}</div>
          </div>`
          )
          .join("")}</div>`
  );

  // Review
  const rev = receipt?.review ?? st.lastReview;
  const revEl = document.getElementById("sd-review");
  revEl.innerHTML = `<h4>独立 Review</h4>` + (
    rev
      ? `<div class="item-box">
          <div class="item-box-row">
            <strong>${esc(rev.providerId)}</strong>
            <span class="pill ${rev.approved ? "pill-ok" : "pill-err"}">${rev.approved ? "APPROVED" : "REJECTED"} · ${rev.durationMs}ms</span>
          </div>
          <div>${esc(rev.summary)}</div>
          ${rev.blockers?.length ? `<div class="error-text">Blockers: ${esc(rev.blockers.join(" ; "))}</div>` : ""}
        </div>`
      : `<div class="meta-text">暂无独立评审记录。</div>`
  );

  // Render live/historical Agent output stream
  renderAgentOutputStream();

  // Events
  const eventsEl = document.getElementById("sd-events");
  eventsEl.innerHTML =
    events.length === 0
      ? `<div class="meta-text">暂无结构化事件（可能是早期 CLI 直接运行的会话）。</div>`
      : events
          .map(
            (e) => `
        <div class="event-row">
          <div class="item-box-row">
            <strong class="mono">#${e.seq} ${esc(e.type)}</strong>
            <span class="meta-text">${esc(fmtTime(e.ts))}</span>
          </div>
          <div class="meta-text mono">${esc(JSON.stringify(e.payload))}</div>
        </div>`
          )
          .join("");

  // Diff & Receipt
  document.getElementById("sd-diff").textContent = diffSnippet || "(暂无未提交 Diff 或 Worktree 已清理)";
  document.getElementById("sd-receipt").textContent = receipt
    ? JSON.stringify(receipt, null, 2)
    : "(会话进行中，尚未生成最终 Receipt)";

  // Logs
  const logListEl = document.getElementById("sd-log-files");
  const logViewer = document.getElementById("sd-log-content");
  if (!logs || logs.length === 0) {
    logListEl.innerHTML = `<div class="meta-text">暂无日志文件</div>`;
    logViewer.textContent = "";
  } else {
    logListEl.innerHTML = logs
      .map(
        (f) => `<button class="log-file-btn mono" data-log-name="${esc(f.name)}" type="button">${esc(f.name)} (${f.sizeBytes}B)</button>`
      )
      .join("");
    logListEl.querySelectorAll("[data-log-name]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        logListEl.querySelectorAll(".log-file-btn").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        const name = btn.getAttribute("data-log-name");
        try {
          const data = await api(
            "GET",
            `/api/v1/sessions/${encodeURIComponent(summary.sessionId)}/logs/${encodeURIComponent(name)}`
          );
          logViewer.textContent = data.content || "(空日志)";
        } catch (err) {
          logViewer.textContent = `读取失败: ${err.message}`;
        }
      });
    });
  }
}

async function handleSessionAction(action, body) {
  if (!state.selectedSessionId) return;
  try {
    await api("POST", `/api/v1/sessions/${encodeURIComponent(state.selectedSessionId)}/${action}`, body);
    showToast(`操作 ${action} 已提交`);
    await loadSessions();
    if (state.selectedSessionId) await selectSession(state.selectedSessionId);
  } catch (err) {
    showToast(`操作失败: ${err.message}`);
  }
}

async function openCompileModal(roleName) {
  state.compileRoleName = roleName;
  document.getElementById("dialog-compile-title").textContent = `异构角色编译预览 · ${roleName}`;
  const dialog = document.getElementById("dialog-compile");
  dialog.showModal();
  await runCompilePreview();
}

async function runCompilePreview() {
  if (!state.selectedFactoryId || !state.compileRoleName) return;
  const target = document.getElementById("compile-target").value;
  const stage = document.getElementById("compile-stage").value;
  const out = document.getElementById("compile-output");
  out.textContent = "编译中...";
  try {
    const res = await api(
      "POST",
      `/api/v1/factories/${encodeURIComponent(state.selectedFactoryId)}/roles/${encodeURIComponent(state.compileRoleName)}/compile`,
      { target, stage }
    );
    out.textContent = JSON.stringify(res, null, 2);
  } catch (err) {
    out.textContent = `编译失败: ${err.message}`;
  }
}

function switchA2aView(mode) {
  state.a2aViewMode = mode;
  document.querySelectorAll("[data-a2a-view]").forEach((btn) => {
    const active = btn.getAttribute("data-a2a-view") === mode;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });
  document.getElementById("a2a-view-topology")?.classList.toggle("active", mode === "topology");
  document.getElementById("a2a-view-structured")?.classList.toggle("active", mode === "structured");
}

function selectTopoNode(nodeId) {
  state.selectedTopoNodeId = nodeId;
  document.querySelectorAll(".topo-node").forEach((el) => {
    el.classList.toggle("selected", el.getAttribute("data-node-id") === nodeId);
  });
  const node = state.topoNodesById.get(nodeId);
  const box = document.getElementById("a2a-node-inspector");
  if (!node || !box) return;

  const statusCls =
    node.status === "ok"
      ? "pill-ok"
      : node.status === "err"
        ? "pill-err"
        : node.status === "info"
          ? "pill-info"
          : "pill-muted";

  box.innerHTML = `
    <div class="item-box-row">
      <h4>${esc(node.title)}</h4>
      <span class="pill ${statusCls}">${esc(node.statusLabel)}</span>
    </div>
    <div class="meta-text">${esc(node.subtitle)}</div>
    <div class="kv-list">
      ${Object.entries(node.details || {})
        .map(
          ([k, v]) => `
        <div class="kv-row">
          <span class="kv-key">${esc(k)}</span>
          <span class="mono">${esc(typeof v === "string" ? v : JSON.stringify(v))}</span>
        </div>`
        )
        .join("")}
    </div>
  `;
}

function buildTopologyGraph(doctor, agents) {
  const nodes = [];
  const edges = [];
  const addNode = (n) => {
    nodes.push(n);
    return n;
  };

  const factoryName = agents?.factory || doctor?.factory || state.selectedFactoryId || "Software Factory";
  const transportMode = agents?.transportMode || doctor?.transportMode || "auto";
  const roles = agents?.roles || [];
  const providerChecks = new Map((doctor?.providers || []).map((p) => [p.id, p]));
  const providers = agents?.providers || [];
  const hub = agents?.aetherHub || doctor?.aetherHub || { online: false };
  const catalog = hub.catalog && !hub.catalog.error ? hub.catalog : null;

  const isLocalOnly = transportMode === "local-only";

  // Column 0: Factory Core
  const coreId = "factory-core";
  addNode({
    id: coreId,
    col: 0,
    title: factoryName.length > 22 ? factoryName.slice(0, 21) + "…" : factoryName,
    subtitle: `${transportMode} · ${roles.length} 角色`,
    status: "info",
    statusLabel: isLocalOnly ? "LOCAL-ONLY" : "AETHER-HUB",
    details: {
      factoryId: agents?.factoryId || state.selectedFactoryId,
      transportMode,
      nodeVersion: doctor?.nodeVersion || "--",
      git: doctor?.git || "--",
      silentExecMode: doctor?.silentExecMode || "--",
      roles: roles.map((r) => `${r.role} (${r.providers.join("→")})`).join(" | "),
    },
  });

  if (isLocalOnly) {
    const localProviders = providers.filter((p) => p.kind === "local-cli" || p.kind === "cli-agent");
    for (const p of localProviders) {
      const chk = providerChecks.get(p.id);
      const ready = chk?.status === "ready";
      const nid = `local:${p.id}`;
      addNode({
        id: nid,
        col: 1,
        title: p.id,
        subtitle: `本机直连 · ${p.preset || p.kind}`,
        status: ready ? "ok" : "err",
        statusLabel: ready ? "READY" : "MISSING",
        details: {
          track: "Local Direct CLI (单机直连模式)",
          preset: p.preset || p.kind,
          command: chk?.command || p.preset || "--",
          binaryPath: chk?.path || "未找到",
          boundRoles: roles.filter((r) => r.providers.includes(p.id)).map((r) => r.role).join(", ") || "无",
        },
      });
      edges.push({ from: coreId, to: nid, status: ready ? "ok" : "err" });
    }
    return {
      nodes,
      edges,
      colHeaders: ["1. 软件工厂中枢", "2. 本机直连 CLI Agents"],
      colCount: 2,
    };
  }

  // Unified AetherDesk A2A Hub mode: single gateway for both local host and remote peers (no duplicate local track)
  const hubId = "aether-hub";
  addNode({
    id: hubId,
    col: 1,
    title: "AetherDesk A2A Hub",
    subtitle: hub.online ? hub.baseUrl || "统一网关在线" : "离线 / 未发现",
    status: hub.online ? "info" : "err",
    statusLabel: hub.online ? "ONLINE" : "OFFLINE",
    details: {
      role: "全网唯一执行网关（本机 + 远端同构）",
      protocol: "A2A v0.3.0 JSON-RPC 2.0",
      baseUrl: hub.baseUrl || "未连接",
      descriptorPath: hub.descriptorPath || "--",
      localAgentsCount: catalog?.local_agents?.length ?? 0,
      remotePeersCount: catalog?.remote_peers?.length ?? 0,
    },
  });
  edges.push({ from: coreId, to: hubId, status: hub.online ? "info" : "err" });

  // Column 2: Devices (Local Host + Remote Peers on equal footing) & Column 3: A2A Agents
  const a2aProviders = providers.filter((p) => p.kind === "aether-a2a");
  const localA2aProviders = a2aProviders.filter((p) => !p.peer || p.peer === "local");
  const localA2aAgents = catalog?.local_agents || [];
  const localAgentIds = new Set([
    ...localA2aAgents.map((a) => a.id),
    ...localA2aProviders.map((p) => p.agentId),
  ]);

  if (localAgentIds.size > 0) {
    const localDeviceId = "device:local";
    addNode({
      id: localDeviceId,
      col: 2,
      title: "本机 Host (local)",
      subtitle: `${localAgentIds.size} 个本地 A2A Agents`,
      status: hub.online ? "ok" : "muted",
      statusLabel: hub.online ? "LOCAL ONLINE" : "OFFLINE",
      details: {
        device: "Local Host via AetherDesk Hub",
        rpcPrefix: "/a2a/local/{agent}/rpc",
        configuredProviders: localA2aProviders.map((p) => `${p.id} -> ${p.agentId}`).join(" | ") || "无",
      },
    });
    edges.push({ from: hubId, to: localDeviceId, status: hub.online ? "ok" : "muted" });

    for (const agId of localAgentIds) {
      const liveAg = localA2aAgents.find((a) => a.id === agId);
      const bound = localA2aProviders.filter((p) => p.agentId === agId);
      const boundRoles = roles.filter((r) => bound.some((b) => r.providers.includes(b.id))).map((r) => r.role);
      const avail = hub.online && (liveAg ? liveAg.available !== false : false);
      const agNodeId = `agent:local:${agId}`;
      addNode({
        id: agNodeId,
        col: 3,
        title: bound.length ? `${bound[0].id} (${agId})` : `local / ${agId}`,
        subtitle: boundRoles.length ? `角色: ${boundRoles.join(",")}` : "AetherDesk 本地 A2A",
        status: avail ? "ok" : "err",
        statusLabel: avail ? "READY" : "UNAVAILABLE",
        details: {
          peer: "local",
          agentId: agId,
          rpcRoute: `/a2a/local/${agId}/rpc`,
          available: avail,
          factoryProviders: bound.map((b) => `${b.id} (${b.remoteMode || "patch"})`).join(", ") || "未绑定",
          boundRoles: boundRoles.join(", ") || "无",
        },
      });
      edges.push({ from: localDeviceId, to: agNodeId, status: avail ? "ok" : "err" });
    }
  }

  // Merge remote peers from live AetherDesk catalog + configured factory.yaml aether-a2a peers
  const peerMap = new Map();
  for (const rp of catalog?.remote_peers || []) {
    peerMap.set(rp.peer_label, {
      label: rp.peer_label,
      endpointId: rp.endpoint_id || "",
      online: Boolean(rp.online),
      agents: rp.agents || [],
    });
  }
  for (const ap of a2aProviders) {
    if (!ap.peer || ap.peer === "local") continue;
    if (!peerMap.has(ap.peer)) {
      peerMap.set(ap.peer, { label: ap.peer, endpointId: "", online: false, agents: [] });
    }
  }

  for (const peer of peerMap.values()) {
    const devId = `device:${peer.label}`;
    const boundForPeer = a2aProviders.filter((p) => p.peer === peer.label);
    const agentIds = new Set([
      ...(peer.agents || []).map((a) => a.id),
      ...boundForPeer.map((b) => b.agentId),
    ]);
    addNode({
      id: devId,
      col: 2,
      title: peer.label,
      subtitle: peer.online ? `跨设备在线 · ${agentIds.size} Agent` : `远端离线 · ${boundForPeer.length} 映射`,
      status: peer.online ? "ok" : "muted",
      statusLabel: peer.online ? "PEER ONLINE" : "PEER OFFLINE",
      details: {
        peerLabel: peer.label,
        endpointId: peer.endpointId || "(尚未连接或未发现)",
        online: peer.online,
        configuredProviders: boundForPeer.map((b) => `${b.id} -> ${b.agentId} (${b.remoteMode || "patch"})`).join(" | ") || "无",
      },
    });
    edges.push({ from: hubId, to: devId, status: peer.online ? "info" : "muted" });

    for (const agId of agentIds) {
      const liveAg = (peer.agents || []).find((a) => a.id === agId);
      const bound = boundForPeer.filter((b) => b.agentId === agId);
      const boundRoles = roles.filter((r) => bound.some((b) => r.providers.includes(b.id))).map((r) => r.role);
      const agNodeId = `agent:${peer.label}:${agId}`;
      const isOnline = peer.online && (liveAg ? liveAg.available !== false : true);
      addNode({
        id: agNodeId,
        col: 3,
        title: bound.length ? `${bound[0].id} (${agId})` : `${peer.label} / ${agId}`,
        subtitle: boundRoles.length
          ? `角色: ${boundRoles.join(",")}`
          : bound.length
            ? `模式: ${bound[0].remoteMode || "patch"}`
            : "已发现远端 Agent",
        status: isOnline ? "info" : "muted",
        statusLabel: isOnline ? "READY" : "OFFLINE",
        details: {
          peer: peer.label,
          agentId: agId,
          rpcRoute: `/a2a/peers/${peer.label}/${agId}/rpc`,
          factoryProviders: bound.map((b) => `${b.id} (${b.remoteMode || "patch"})`).join(", ") || "未绑定",
          boundRoles: boundRoles.join(", ") || "无",
          peerOnline: peer.online,
        },
      });
      edges.push({ from: devId, to: agNodeId, status: isOnline ? "info" : "muted" });
    }
  }

  return {
    nodes,
    edges,
    colHeaders: ["1. 软件工厂中枢", "2. AetherDesk 唯一网关", "3. 本机与远端设备", "4. 设备 A2A Agents"],
    colCount: 4,
  };
}

function renderA2aTopology(doctor, agents) {
  const canvas = document.getElementById("a2a-topo-canvas");
  if (!canvas) return;
  const { nodes, edges, colHeaders, colCount } = buildTopologyGraph(doctor, agents);
  state.topoNodesById = new Map(nodes.map((n) => [n.id, n]));

  const colX = colCount === 2 ? [40, 320] : [24, 240, 470, 690];
  const nodeW = 186;
  const nodeH = 56;
  const gapY = 18;
  const topPad = 42;

  const byCol = Array.from({ length: colCount }, () => []);
  for (const n of nodes) byCol[n.col]?.push(n);

  const maxRows = Math.max(1, ...byCol.map((arr) => arr.length));
  const svgH = Math.max(340, topPad + maxRows * (nodeH + gapY) + 24);
  const svgW = colCount === 2 ? 560 : 900;

  const pos = new Map();
  byCol.forEach((colNodes, c) => {
    const colTotalH = colNodes.length * nodeH + Math.max(0, colNodes.length - 1) * gapY;
    const startY = topPad + Math.max(0, (svgH - topPad - 20 - colTotalH) / 2);
    colNodes.forEach((n, idx) => {
      pos.set(n.id, { x: colX[c], y: startY + idx * (nodeH + gapY) });
    });
  });

  const edgeSvg = edges
    .map((e) => {
      const a = pos.get(e.from);
      const b = pos.get(e.to);
      if (!a || !b) return "";
      const x1 = a.x + nodeW;
      const y1 = a.y + nodeH / 2;
      const x2 = b.x;
      const y2 = b.y + nodeH / 2;
      const dx = Math.max(36, (x2 - x1) * 0.5);
      return `<path class="topo-edge edge-${e.status}" d="M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}" />`;
    })
    .join("");

  const headerSvg = colHeaders
    .map((label, c) => `<text class="topo-col-label" x="${colX[c]}" y="22">${esc(label)}</text>`)
    .join("");

  const nodeSvg = nodes
    .map((n) => {
      const p = pos.get(n.id);
      const dotColor =
        n.status === "ok"
          ? "var(--ok)"
          : n.status === "err"
            ? "var(--err)"
            : n.status === "info"
              ? "var(--accent)"
              : "var(--muted)";
      const title = n.title.length > 22 ? n.title.slice(0, 21) + "…" : n.title;
      const sub = n.subtitle.length > 26 ? n.subtitle.slice(0, 25) + "…" : n.subtitle;
      return `
        <g class="topo-node status-${n.status}" data-node-id="${esc(n.id)}" transform="translate(${p.x}, ${p.y})">
          <rect width="${nodeW}" height="${nodeH}" rx="8" ry="8" />
          <circle cx="14" cy="20" r="4.5" fill="${dotColor}" />
          <text class="topo-node-title" x="26" y="24">${esc(title)}</text>
          <text class="topo-node-sub" x="14" y="42">${esc(sub)}</text>
        </g>
      `;
    })
    .join("");

  canvas.innerHTML = `<svg viewBox="0 0 ${svgW} ${svgH}" role="img" aria-label="Software Factory A2A 拓扑图">${headerSvg}${edgeSvg}${nodeSvg}</svg>`;

  canvas.querySelectorAll(".topo-node").forEach((el) => {
    el.addEventListener("click", () => {
      selectTopoNode(el.getAttribute("data-node-id"));
    });
  });

  if (state.selectedTopoNodeId && state.topoNodesById.has(state.selectedTopoNodeId)) {
    selectTopoNode(state.selectedTopoNodeId);
  } else if (state.topoNodesById.has("aether-hub")) {
    selectTopoNode("aether-hub");
  }
}

function renderA2aStructured(doctor, agents) {
  const box = document.getElementById("a2a-structured-cards");
  if (!box) return;
  const hub = agents?.aetherHub || doctor?.aetherHub || { online: false };
  const catalog = hub.catalog && !hub.catalog.error ? hub.catalog : null;

  const localRuntimeHtml = `
    <div class="item-box">
      <div class="item-box-row">
        <strong>本机运行环境</strong>
        <span class="pill pill-info">${esc(doctor?.transportMode || "auto")}</span>
      </div>
      <div class="meta-text mono">Node: ${esc(doctor?.nodeVersion || "--")} · Git: ${esc(doctor?.git || "--")}</div>
      <div class="meta-text mono">Pythonw: ${esc(doctor?.pythonw || "--")}</div>
      <div class="meta-text mono">SilentMode: ${esc(doctor?.silentExecMode || "--")}</div>
    </div>
  `;

  const providersHtml = `
    <div class="item-box">
      <div class="item-box-row">
        <strong>Provider 连通检查</strong>
        <span class="count-badge">${(doctor?.providers || []).length}</span>
      </div>
      ${(doctor?.providers || [])
        .map((p) => {
          const ok = p.status === "ready" || p.status === "hub-online";
          return `<div class="item-box-row"><span class="mono">${esc(p.id)} (${esc(p.kind)})</span><span class="pill ${ok ? "pill-ok" : "pill-err"}">${esc(p.status)}</span></div>`;
        })
        .join("")}
    </div>
  `;

  const localA2aHtml = `
    <div class="item-box">
      <div class="item-box-row">
        <strong>AetherDesk Hub 本地注册 Agents</strong>
        <span class="pill ${hub.online ? "pill-ok" : "pill-err"}">${hub.online ? "ONLINE" : "OFFLINE"}</span>
      </div>
      <div class="meta-text mono">${esc(hub.baseUrl || "未连接")}</div>
      ${
        catalog?.local_agents?.length
          ? catalog.local_agents
              .map(
                (a) => `<div class="item-box-row"><span class="mono">${esc(a.id)}</span><span class="pill ${a.available ? "pill-ok" : "pill-err"}">${a.available ? "available" : "unavailable"}</span></div>`
              )
              .join("")
          : `<div class="meta-text">暂无本地 A2A Agent</div>`
      }
    </div>
  `;

  const peersHtml = `
    <div class="item-box">
      <div class="item-box-row">
        <strong>跨设备 Remote Peers</strong>
        <span class="count-badge">${catalog?.remote_peers?.length ?? 0}</span>
      </div>
      ${
        catalog?.remote_peers?.length
          ? catalog.remote_peers
              .map(
                (p) => `
              <div class="item-box-row">
                <strong class="mono">${esc(p.peer_label)}</strong>
                <span class="pill ${p.online ? "pill-ok" : "pill-muted"}">${p.online ? "ONLINE" : "OFFLINE"}</span>
              </div>
              <div class="meta-text mono">Agents: ${(p.agents || []).map((a) => a.id).join(", ") || "无（离线未上报）"}</div>`
              )
              .join("")
          : `<div class="meta-text">未发现已配置远端 Peer。</div>`
      }
    </div>
  `;

  box.innerHTML = localRuntimeHtml + providersHtml + localA2aHtml + peersHtml;
  document.getElementById("doctor-output").textContent = JSON.stringify({ doctor, agents }, null, 2);
}

async function runDoctor(opts = {}) {
  if (!state.selectedFactoryId) return;
  const probe = Boolean(opts.probe);
  if (opts.switchTab !== false) switchMainTab("doctor");
  const pill = document.getElementById("a2a-hub-pill");
  if (pill) {
    pill.textContent = probe ? "全网发现中..." : "探测中...";
    pill.className = "pill pill-info";
  }
  try {
    const [doctor, agents] = await Promise.all([
      api("GET", `/api/v1/factories/${encodeURIComponent(state.selectedFactoryId)}/doctor`),
      api("GET", `/api/v1/factories/${encodeURIComponent(state.selectedFactoryId)}/agents${probe ? "?probe=1" : ""}`),
    ]);
    state.lastDoctor = doctor;
    state.lastAgents = agents;
    const online = Boolean(agents?.aetherHub?.online);
    if (pill) {
      pill.textContent = online
        ? `AetherDesk Hub 在线 (${agents.aetherHub.baseUrl || ""})`
        : "AetherDesk Hub 离线";
      pill.className = `pill ${online ? "pill-ok" : "pill-err"}`;
    }
    renderA2aTopology(doctor, agents);
    renderA2aStructured(doctor, agents);
    if (probe) showToast("已完成 AetherDesk 跨设备 A2A 实时发现");
  } catch (err) {
    if (pill) {
      pill.textContent = "探测失败";
      pill.className = "pill pill-err";
    }
    document.getElementById("doctor-output").textContent = `探测失败: ${err.message}`;
  }
}

function switchMainTab(name) {
  document.querySelectorAll(".tab").forEach((t) => {
    const active = t.getAttribute("data-tab") === name;
    t.classList.toggle("active", active);
    t.setAttribute("aria-selected", String(active));
  });
  document.querySelectorAll(".tab-panel").forEach((p) => {
    p.classList.toggle("active", p.id === `panel-${name}`);
  });
  if (name === "doctor" && !state.lastDoctor) {
    void runDoctor({ switchTab: false });
  }
}

function connectWebSocket() {
  const badge = document.getElementById("ws-badge");
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/api/v1/ws`);
  state.ws = ws;

  ws.addEventListener("open", () => {
    badge.textContent = "WS 实时已连";
    badge.className = "pill pill-ok";
    ws.send(JSON.stringify({ type: "subscribe" }));
  });

  ws.addEventListener("message", (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === "event" && msg.event) {
        const evt = msg.event;
        void refreshHealth();
        if (
          evt.type === "factory.registered" ||
          evt.type === "factory.unregistered" ||
          evt.type === "factory.created" ||
          evt.type === "factory.default_changed"
        ) {
          void loadFactories();
          return;
        }
        if (
          (evt.type === "project.upserted" || evt.type === "project.removed") &&
          evt.factoryId === state.selectedFactoryId
        ) {
          void selectFactory(state.selectedFactoryId);
          return;
        }
        if (evt.factoryId === state.selectedFactoryId) {
          if (evt.type === "agent.output") {
            if (evt.sessionId && evt.sessionId === state.selectedSessionId && state.sessionDetail) {
              state.sessionDetail.events = state.sessionDetail.events || [];
              state.sessionDetail.events.push(evt);
              renderAgentOutputStream();
            }
            return;
          }
          void loadSessions();
          if (evt.sessionId && evt.sessionId === state.selectedSessionId) {
            void selectSession(evt.sessionId);
          }
        }
      }
    } catch {
      // ignore
    }
  });

  ws.addEventListener("close", () => {
    badge.textContent = "WS 断开，重连中";
    badge.className = "pill pill-warn";
    setTimeout(connectWebSocket, 2500);
  });
}

function openCreateSpecModal(preselectProjectId = "") {
  if (!state.selectedFactoryId) return;
  const projSel = document.getElementById("spec-project");
  const plSel = document.getElementById("spec-pipeline");
  projSel.innerHTML =
    `<option value="">(不绑定项目，手动指定)</option>` +
    state.projects.map((p) => `<option value="${esc(p.id)}">${esc(p.id)} · ${esc(p.name)}</option>`).join("");
  if (preselectProjectId) projSel.value = preselectProjectId;

  plSel.innerHTML =
    `<option value="">(使用项目默认流水线)</option>` +
    state.pipelines.map((pl) => `<option value="${esc(pl.id)}">${esc(pl.id)} · ${esc(pl.name)}</option>`).join("");

  document.getElementById("spec-error").classList.add("hidden");
  document.getElementById("dialog-create-spec").showModal();
}

function initEventBindings() {
  document.querySelectorAll("dialog").forEach(attachLightDismissFallback);
  document.querySelectorAll("[data-close-dialog]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.getElementById(btn.getAttribute("data-close-dialog"))?.close();
    });
  });

  document.querySelectorAll(".tab").forEach((t) => {
    t.addEventListener("click", () => switchMainTab(t.getAttribute("data-tab")));
  });

  document.querySelectorAll(".subtab").forEach((st) => {
    st.addEventListener("click", () => {
      switchSessionSubtab(st.getAttribute("data-subtab"));
    });
  });

  document.getElementById("btn-jump-full-output")?.addEventListener("click", () => {
    switchSessionSubtab("output");
  });

  document.getElementById("output-stage-filter")?.addEventListener("change", (e) => {
    state.outputStageFilter = e.target.value;
    renderAgentOutputStream();
  });

  document.getElementById("output-autoscroll")?.addEventListener("change", (e) => {
    state.outputAutoScroll = Boolean(e.target.checked);
  });

  document.getElementById("btn-copy-output")?.addEventListener("click", async () => {
    const groups = groupAgentOutputEntries(getAgentOutputEntries());
    const text = groups
      .map((g) => `[${g.stage} · ${g.providerId}]\n${g.text}`)
      .join("\n\n");
    if (!text.trim()) {
      showToast("暂无可复制的输出");
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      showToast("已复制 Agent 输出文本");
    } catch {
      showToast("复制失败，请手动选中复制");
    }
  });

  document.getElementById("session-project-filter")?.addEventListener("change", (e) => {
    state.projectFilter = e.target.value;
    void loadSessions();
  });

  document.getElementById("session-status-filter").addEventListener("change", (e) => {
    state.statusFilter = e.target.value;
    void loadSessions();
  });

  document.getElementById("btn-refresh-all").addEventListener("click", () => {
    void refreshHealth();
    void loadFactories();
  });

  document.getElementById("btn-set-default")?.addEventListener("click", async () => {
    if (!state.selectedFactoryId) return;
    try {
      await api("POST", `/api/v1/factories/${encodeURIComponent(state.selectedFactoryId)}/default`, {});
      showToast(`已设默认工厂: ${state.selectedFactoryId}`);
      await loadFactories();
    } catch (err) {
      showToast(`设置失败: ${err.message}`);
    }
  });

  document.querySelectorAll("[data-a2a-view]").forEach((btn) => {
    btn.addEventListener("click", () => switchA2aView(btn.getAttribute("data-a2a-view")));
  });

  document.getElementById("btn-doctor").addEventListener("click", () => void runDoctor({ probe: false }));
  document.getElementById("btn-run-doctor").addEventListener("click", () => void runDoctor({ probe: false }));
  document.getElementById("btn-discover").addEventListener("click", () => void runDoctor({ probe: true }));
  document.getElementById("btn-probe-a2a").addEventListener("click", () => void runDoctor({ probe: true }));
  document.getElementById("btn-recompile").addEventListener("click", () => void runCompilePreview());

  document.getElementById("btn-open-create-factory")?.addEventListener("click", () => {
    document.getElementById("cf-error").classList.add("hidden");
    document.getElementById("dialog-create-factory").showModal();
  });

  document.getElementById("form-create-factory")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = document.getElementById("cf-error");
    const submitBtn = document.getElementById("btn-submit-create-factory");
    errEl.classList.add("hidden");
    const fd = new FormData(e.target);
    const id = String(fd.get("id") || "").trim();
    const name = String(fd.get("name") || "").trim() || undefined;
    const preset = String(fd.get("preset") || "software-dev");
    const transportMode = String(fd.get("transportMode") || "aether-hub");
    const setDefault = Boolean(fd.get("setDefault"));
    submitBtn.disabled = true;
    try {
      const created = await api("POST", "/api/v1/factories/create", {
        id,
        name,
        preset,
        transportMode,
        setDefault,
      });
      document.getElementById("dialog-create-factory").close();
      e.target.reset();
      showToast(`已创建托管工厂: ${created.id}`);
      state.selectedFactoryId = created.id;
      await loadFactories();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove("hidden");
    } finally {
      submitBtn.disabled = false;
    }
  });

  document.getElementById("btn-open-add-project")?.addEventListener("click", () => {
    document.getElementById("proj-error").classList.add("hidden");
    document.getElementById("dialog-add-project").showModal();
  });

  document.getElementById("form-add-project")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!state.selectedFactoryId) return;
    const errEl = document.getElementById("proj-error");
    const submitBtn = document.getElementById("btn-submit-add-project");
    errEl.classList.add("hidden");
    const fd = new FormData(e.target);
    const tagsRaw = String(fd.get("tags") || "").trim();
    const payload = {
      id: String(fd.get("id") || "").trim(),
      name: String(fd.get("name") || "").trim() || undefined,
      repo: String(fd.get("repo") || "").trim(),
      repositoryUrl: String(fd.get("repositoryUrl") || "").trim() || undefined,
      testCommand: String(fd.get("testCommand") || "").trim() || undefined,
      riskLevel: String(fd.get("riskLevel") || "yellow"),
      tags: tagsRaw ? tagsRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
    };
    submitBtn.disabled = true;
    try {
      const created = await api(
        "POST",
        `/api/v1/factories/${encodeURIComponent(state.selectedFactoryId)}/projects`,
        payload
      );
      document.getElementById("dialog-add-project").close();
      e.target.reset();
      showToast(`已保存项目: ${created.id}`);
      await selectFactory(state.selectedFactoryId);
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove("hidden");
    } finally {
      submitBtn.disabled = false;
    }
  });

  document.getElementById("btn-open-create-spec")?.addEventListener("click", () => {
    openCreateSpecModal("");
  });

  document.getElementById("form-create-spec")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!state.selectedFactoryId) return;
    const errEl = document.getElementById("spec-error");
    const submitBtn = document.getElementById("btn-submit-create-spec");
    errEl.classList.add("hidden");
    const fd = new FormData(e.target);
    const payload = {
      id: String(fd.get("id") || "").trim(),
      project: String(fd.get("project") || "").trim() || undefined,
      pipeline: String(fd.get("pipeline") || "").trim() || undefined,
      title: String(fd.get("title") || "").trim(),
      goal: String(fd.get("goal") || "").trim(),
    };
    submitBtn.disabled = true;
    try {
      const created = await api(
        "POST",
        `/api/v1/factories/${encodeURIComponent(state.selectedFactoryId)}/specs`,
        payload
      );
      document.getElementById("dialog-create-spec").close();
      e.target.reset();
      showToast(`已生成工单: ${created.spec.metadata.id}`);
      await selectFactory(state.selectedFactoryId);
      switchMainTab("config");
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove("hidden");
    } finally {
      submitBtn.disabled = false;
    }
  });

  document.getElementById("btn-open-register").addEventListener("click", () => {
    document.getElementById("reg-error").classList.add("hidden");
    document.getElementById("dialog-register").showModal();
  });

  document.getElementById("form-register").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = document.getElementById("reg-error");
    errEl.classList.add("hidden");
    const configPath = document.getElementById("reg-config-path").value.trim();
    const id = document.getElementById("reg-id").value.trim() || undefined;
    const tagsRaw = document.getElementById("reg-tags").value.trim();
    const tags = tagsRaw ? tagsRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
    try {
      const created = await api("POST", "/api/v1/factories", { configPath, id, tags });
      document.getElementById("dialog-register").close();
      e.target.reset();
      showToast(`已注册工厂: ${created.name}`);
      state.selectedFactoryId = created.id;
      await loadFactories();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove("hidden");
    }
  });
}

initEventBindings();
connectWebSocket();
void loadPresets();
void refreshHealth();
void loadFactories();
