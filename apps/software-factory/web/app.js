import { sessionLabel, checkOwner } from "./session-status.js";
import { eventTitle, failureSummary, label, outputSummary, taskName } from "./labels.js";
import { createTraceBoard } from "./trace.js";
import { createFlowBoard } from "./compositions.js";
import { createDeliveryBoard } from "./delivery.js";
import { createGlobalConsole } from "./global.js";

const DAEMON_TOKEN =
  document.querySelector('meta[name="sf-daemon-token"]')?.getAttribute("content") ?? "";

const STAGES = ["intake", "plan", "build", "verify", "repair", "gate"];

const state = {
  presets: [],
  factories: [],
  defaultFactoryId: null,
  selectedFactoryId: new URLSearchParams(window.location.search).get("factory"),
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
  eventsIncludeOutput: false,
  summariesAllExpanded: false,
  fallbackOutputChunks: [],
  compileRoleName: null,
  a2aViewMode: "topology",
  lastDoctor: null,
  lastAgents: null,
  topoNodesById: new Map(),
  selectedTopoNodeId: null,
  selectedScope: "factory",
  selectedScopeEntityId: "",
  adrs: [],
  decisionUnits: {},
  workspaces: [],
  artifacts: [],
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

async function api(method, pathname, body, opts = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if ((method !== "GET" || pathname === "/api/v1/factories?discover=1" || opts.sendAuthOnGet) && DAEMON_TOKEN) {
    headers.Authorization = `Bearer ${DAEMON_TOKEN}`;
  }
  const resp = await fetch(pathname, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const code = pathname.startsWith("/api/v2/") && data.code ? data.code + " · " : "";
    throw new Error(code + (data.error || `HTTP ${resp.status}`));
  }
  return data;
}

function statusPillClass(status) {
  if (["passed", "succeeded", "live", "delivered"].includes(status)) return "pill-ok";
  if (status === "running") return "pill-info";
  if (["paused_for_approval", "waiting_inputs", "review", "waiting"].includes(status)) return "pill-warn";
  if (["cancelled", "blocked", "unknown"].includes(status)) return "pill-muted";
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
    await api("GET", "/api/v1/health");
    document.getElementById("health-summary").textContent = "";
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
  const data = await api("GET", DAEMON_TOKEN ? "/api/v1/factories?discover=1" : "/api/v1/factories");
  state.factories = data.factories || [];
  state.localCandidates = data.candidates || [];
  state.defaultFactoryId = data.defaultFactoryId || null;
  document.getElementById("factory-count").textContent = String(state.factories.length);
  if (!state.selectedFactoryId || !state.factories.some((f) => f.id === state.selectedFactoryId)) {
    state.selectedFactoryId = data.defaultFactoryId || state.factories[0]?.id || null;
  }
  renderFactoryList();
  if (state.selectedFactoryId) {
    await selectFactory(state.selectedFactoryId);
  } else {
    trace.reset(null);
    flows.reset(null);
    delivery.reset(null);
    delivery.setProjects([]);
  }
}

function renderFactoryList() {
  const list = document.getElementById("factory-list");
  if (!state.factories.length && !state.localCandidates?.length) {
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
          <div class="tag-row">${defaultTag}${modeTag}</div>
          <div class="factory-item-meta">
            <span>${f.projectCount ?? 0} 项目</span>
            <span>${f.pipelineCount ?? 0} 流水线</span>
            <span>${f.sessionCount} 会话</span>
          </div>
        </button>
      `;
    })
    .join("");

  if (state.localCandidates?.length) {
    list.insertAdjacentHTML("beforeend", `<div class="sidebar-header"><h2>本机发现 · 待关联</h2></div>` +
      state.localCandidates.map(c => `<button class="factory-item" data-attach="${esc(c.id)}" type="button">
        <div class="factory-item-top"><span class="factory-item-name">${esc(c.id)}</span><span class="tag">关联</span></div>
        <div class="factory-item-meta">${esc(c.projects.join(" · "))}</div>
      </button>`).join(""));
    list.querySelectorAll("[data-attach]").forEach(btn => btn.addEventListener("click", async () => {
      btn.disabled = true;
      try {
        const attached = await api("POST", "/api/v1/factories/attach", { id: btn.dataset.attach });
        state.selectedFactoryId = attached.id;
        await loadFactories();
      } catch (err) {
        showToast(err.message);
        btn.disabled = false;
      }
    }));
  }
  list.querySelectorAll("[data-factory-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      void selectFactory(btn.getAttribute("data-factory-id"));
    });
  });
}

async function selectFactory(factoryId) {
  trace.reset(factoryId);
  flows.reset(factoryId);
  delivery.reset(factoryId);
  state.selectedFactoryId = factoryId;
  state.specs = [];
  renderSpecs([]);
  state.selectedSessionId = null;
  state.sessionDetail = null;
  document.getElementById("session-detail-body").classList.add("hidden");
  document.getElementById("session-detail-empty").classList.remove("hidden");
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
        ? "本机托管"
        : "外部挂接";
    modePill.classList.remove("hidden");
  }
  document
    .getElementById("current-factory-default-badge")
    ?.classList.toggle("hidden", !summary.isDefault);
  document
    .getElementById("btn-set-default")
    ?.classList.toggle("hidden", Boolean(summary.isDefault));

  const description = document.getElementById("current-factory-desc");
  description.textContent = summary.error || summary.description || "";
  description.closest("details").open = !summary.valid;
  document.getElementById("current-factory-path").textContent = summary.configPath;

  const [cfgRes, specsRes, projectsRes, pipelinesRes] = await Promise.allSettled([
    api("GET", `/api/v1/factories/${encodeURIComponent(factoryId)}/config`),
    api("GET", `/api/v1/factories/${encodeURIComponent(factoryId)}/specs`),
    api("GET", `/api/v1/factories/${encodeURIComponent(factoryId)}/projects`),
    api("GET", `/api/v1/factories/${encodeURIComponent(factoryId)}/pipelines`),
  ]);

  if (factoryId !== state.selectedFactoryId) return;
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

  trace.setProjects(state.projects);
  flows.setProjects(state.projects);
  delivery.setProjects(state.projects);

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
  void refreshMemoryAndAdrs();
  void refreshDecisionsAndWorkspaces();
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
      const modeBadge =
        p.integrationMode === "factory-native"
          ? `<span class="pill pill-info">factory-native</span>`
          : `<span class="pill pill-muted">attached</span>`;
      const promoteBtn =
        p.integrationMode !== "factory-native" && p.repoExists
          ? `<button class="btn btn-sm" data-promote-project="${esc(p.id)}" type="button">升级原生</button>`
          : "";
      const tagsHtml = (p.tags || []).map((t) => `<span class="tag">${esc(t)}</span>`).join("");
      const urlHtml = p.repositoryUrl
        ? `<a class="link-subtle mono" href="${esc(p.repositoryUrl)}" target="_blank" rel="noreferrer">${esc(p.repositoryUrl)}</a>`
        : "";
      return `
        <div class="item-box">
          <div class="item-box-row">
            <strong>${esc(p.name)} <span class="meta-text mono">(${esc(p.id)})</span></strong>
            <div class="action-group">
              ${modeBadge}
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
              ${promoteBtn}
              <button class="btn btn-sm" data-filter-project-sessions="${esc(p.id)}" type="button">看会话</button>
              <button class="btn btn-primary btn-sm" data-new-spec-project="${esc(p.id)}" type="button">派工单</button>
              <button class="btn btn-danger btn-sm" data-remove-project="${esc(p.id)}" type="button">移除</button>
            </div>
          </div>
        </div>
      `;
    })
    .join("");

  el.querySelectorAll("[data-promote-project]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const pid = btn.getAttribute("data-promote-project");
      if (!pid || !state.selectedFactoryId) return;
      try {
        const res = await api(
          "POST",
          `/api/v1/factories/${encodeURIComponent(state.selectedFactoryId)}/projects/${encodeURIComponent(pid)}/promote`,
          {}
        );
        showToast(`项目 ${pid} 已升级为 factory-native (${res.nativeDir})`);
        await selectFactory(state.selectedFactoryId);
      } catch (err) {
        showToast(`升级失败: ${err.message}`);
      }
    });
  });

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
  const inheritedSet = new Set(cfgView.inheritedProviders || []);
  const sharedBadge = document.getElementById("shared-pool-badge");
  if (sharedBadge) {
    sharedBadge.classList.toggle("hidden", !cfgView.sharedAgentPoolPath || inheritedSet.size === 0);
    if (cfgView.sharedAgentPoolPath) {
      sharedBadge.title = cfgView.sharedAgentPoolPath;
    }
  }
  document.getElementById("providers-count").textContent = String(providers.length);
  document.getElementById("providers-list").innerHTML = providers
    .map(([id, p]) => {
      const modelPart = p.model ? ` · model=${p.model}` : "";
      const effortPart = p.reasoningEffort ? ` · effort=${p.reasoningEffort}` : "";
      const detail =
        p.kind === "local-cli"
          ? `本机直连 · preset=${p.preset}${p.command ? ` (${p.command})` : ""}${modelPart}${effortPart}`
          : p.kind === "aether-a2a"
            ? `跨设备 A2A · peer=${p.peer ?? "local"} · agent=${p.agentId} · mode=${p.remoteMode ?? "patch"}${modelPart}${effortPart}`
            : p.kind === "openai-compatible"
              ? `HTTP · ${p.baseUrl} · model=${p.model}${effortPart}`
              : p.kind;
      const badgeClass = p.kind === "aether-a2a" ? "pill-info" : p.kind === "mock" ? "pill-muted" : "pill-ok";
      const poolTag = inheritedSet.has(id) ? `<span class="tag tag-allow">共享池复用</span>` : "";
      return `
        <div class="item-box">
          <div class="item-box-row">
            <div class="action-group">
              <strong class="mono">${esc(id)}</strong>
              ${poolTag}
            </div>
            <span class="pill ${badgeClass}">${esc(p.kind)}</span>
          </div>
          <div class="meta-text mono">${esc(detail)}</div>
        </div>
      `;
    })
    .join("");

  const roles = cfgView.resolvedRoles || [];
  document.getElementById("roles-count").textContent = String(roles.length);
  document.getElementById("roles-list").innerHTML = roles
    .map(({ role, providers: route, targets, roleContext }) => {
      const cap = roleContext.capabilities;
      const resolvedTargets =
        Array.isArray(targets) && targets.length > 0
          ? targets
          : (route || []).map((p) => ({ provider: p }));
      const routeChainHtml = resolvedTargets
        .map((t, idx) => {
          const rankLabel = idx === 0 ? "主" : `备${idx}`;
          const cls = idx === 0 ? "route-step route-step-primary" : "route-step";
          const modelStr = t.model ? ` · ${label(t.model)}` : "";

          return `<span class="${cls}"><strong>${rankLabel}</strong> ${esc(label(t.provider))}${esc(modelStr)}</span>`;
        })
        .join(`<span class="route-arrow" aria-hidden="true">→</span>`);
      const allowTags = (cap.toolsAllow || []).map((t) => `<span class="tag tag-allow">+${esc(t)}</span>`).join("");
      const denyTags = (cap.toolsDeny || []).map((t) => `<span class="tag tag-deny">-${esc(t)}</span>`).join("");
      const mcpTags = [
        ...(cap.mcpAllow || []).map((m) => `<span class="tag tag-allow">mcp:${esc(m)}</span>`),
        ...(cap.mcpDeny || []).map((m) => `<span class="tag tag-deny">!mcp:${esc(m)}</span>`),
      ].join("");
      const skillTags = (cap.skills || []).map((s) => `<span class="tag">skill:${esc(s.name || s)}</span>`).join("");
      const dirInfo = `读: ${(cap.readDirs || ["**"]).join(", ")} | 写: ${(cap.writeDirs || []).join(", ") || "只读"} | 禁: ${(cap.denyDirs || []).join(", ") || "无"}`;
      return `
        <div class="item-box">
          <div class="item-box-row">
            <strong>${esc(roleContext.persona?.title || label(role))}</strong>
            <button class="btn btn-sm" data-compile-role="${esc(role)}" type="button">编译预览</button>
          </div>
          <div class="route-chain" aria-label="主备降级路由链">${routeChainHtml}</div>
          <details class="meta-text"><summary>角色说明与权限</summary>
          <div>${esc(role)} · ${esc(roleContext.persona?.background || "")}</div>
          <div>${resolvedTargets.map(t => esc([t.provider, t.model, t.reasoningEffort].filter(Boolean).join(" · "))).join(" → ")}</div>
          <div class="tag-row">${allowTags}${denyTags}${mcpTags}${skillTags}</div>
          <div class="meta-text mono">${esc(dirInfo)}</div></details>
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
            <strong>${esc(s.title || s.id)}</strong>
            <div class="action-group">
              ${s.projectId ? `<span class="tag tag-allow">project:${esc(s.projectId)}</span>` : ""}
              ${s.pipelineId ? `<span class="tag">pipeline:${esc(s.pipelineId)}</span>` : ""}
              <span class="pill ${riskCls}">${esc(s.riskLevel)}</span>
            </div>
          </div>
          <details class="meta-text"><summary>工单信息</summary>${esc(s.id)} · ${esc(s.fileName)} · ${esc(s.repo || "未配置仓库")}</details>
          <div class="meta-text">确定性门禁 ${s.deterministicChecksCount} · Holdout ${s.holdoutChecksCount} · Review ${s.reviewEnabled ? "开" : "关"}</div>
          <div class="item-box-row">

            <div class="action-group">
              <select class="select-sm" data-spec-effort="${esc(s.specPath)}" aria-label="本次执行思考强度">
                <option value="">默认思考</option>
                <option value="auto">effort: auto</option>
                <option value="low">effort: low</option>
                <option value="medium">effort: medium</option>
                <option value="high">effort: high</option>
                <option value="xhigh">effort: xhigh</option>
                <option value="max">effort: max</option>
              </select>
              <button class="btn btn-sm" data-run-spec="${esc(s.specPath)}" data-mode="plan" type="button">生成方案</button>
              <button class="btn btn-primary btn-sm" data-run-spec="${esc(s.specPath)}" data-mode="run" type="button">Run</button>
            </div>
          </div>
          <details class="verify-revision">
            <summary>只读核验已提交版本</summary>
            <form data-verify-spec="${esc(s.specPath)}" class="stack">
              <div class="meta-text">只比较两个提交并执行检查和评审，不派发开发、修复或提交。黄灯仍需单独批准。</div>
              <label class="form-field">基线 SHA<input required class="mono" name="baseSha" maxlength="64" pattern="[0-9a-f]{40}|[0-9a-f]{64}" placeholder="完整提交 SHA"></label>
              <label class="form-field">目标 SHA<input required class="mono" name="headSha" maxlength="64" pattern="[0-9a-f]{40}|[0-9a-f]{64}" placeholder="完整提交 SHA"></label>
              <button type="submit" class="btn btn-sm">开始只读核验</button>
            </form>
          </details>
        </div>
      `;
    })
    .join("");

  el.querySelectorAll("[data-verify-spec]").forEach(form => {
    form.addEventListener("submit", async event => {
      event.preventDefault();
      const button = form.querySelector("button");
      const factoryId = state.selectedFactoryId;
      if (button.disabled) return;
      button.disabled = true;
      try {
        const res = await api("POST", `/api/v1/factories/${encodeURIComponent(factoryId)}/verify-revision`,
          { specPath: form.dataset.verifySpec, ...Object.fromEntries(new FormData(form)), wait: false });
        if (state.selectedFactoryId !== factoryId) return;
        switchMainTab("sessions");
        await loadSessions();
        if (state.selectedFactoryId === factoryId) await selectSession(res.sessionId);
      } catch (error) {
        showToast(`只读核验未启动，请检查服务能力与版本。${error.message}`);
      } finally {
        button.disabled = false;
      }
    });
  });
  el.querySelectorAll("[data-run-spec]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const specPath = btn.getAttribute("data-run-spec");
      const mode = btn.getAttribute("data-mode");
      const effortSel = btn.parentElement?.querySelector("[data-spec-effort]");
      const reasoningEffort = effortSel && effortSel.value ? effortSel.value : undefined;
      try {
        const res = await api(
          "POST",
          `/api/v1/factories/${encodeURIComponent(state.selectedFactoryId)}/sessions`,
          { specPath, mode, ...(reasoningEffort ? { reasoningEffort } : {}), wait: false }
        );
        showToast(`已启动会话 ${res.sessionId} (${mode}${reasoningEffort ? ` · effort=${reasoningEffort}` : ""})`);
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
  if (state.selectedFactoryId !== qs.get("factoryId")) return;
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

function sessionPill(row) {
  return sessionLabel(row) !== row.status ? "pill-warn" : statusPillClass(row.status);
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
            <strong>${esc(taskName(state.specs, s))}</strong>
            <span class="pill ${sessionPill(s)}">${esc(label(sessionLabel(s)))}</span>
          </div>
          <div class="meta-text">${esc([s.projectId, s.pipelineId && label(s.pipelineId), label(s.currentStage), s.repairRound && "第 " + s.repairRound + " 次修复"].filter(Boolean).join(" · "))}</div>
          <div class="meta-text">${esc(fmtTime(s.health?.lastActivityAt || s.updatedAt))}</div>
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

async function selectSession(sessionId, expectedProjectId) {
  const factoryId = state.selectedFactoryId;
  if (state.selectedSessionId !== sessionId) {
    state.sessionDetail = null;
    document.getElementById("session-detail-body").classList.add("hidden");
    document.getElementById("session-detail-empty").classList.remove("hidden");
  }
  state.selectedSessionId = sessionId;
  state.fallbackOutputChunks = [];
  renderSessionsList();
  try {
    const detail = await api("GET", `/api/v1/sessions/${encodeURIComponent(sessionId)}?factoryId=${encodeURIComponent(factoryId)}`);
    if (sessionId !== state.selectedSessionId || factoryId !== state.selectedFactoryId) return;
    if (detail.summary.factoryId !== factoryId || (expectedProjectId && detail.summary.projectId !== expectedProjectId)) {
      throw new Error("会话与当前工厂或项目不匹配。");
    }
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
      model: e.payload?.model ? String(e.payload.model) : "",
      reasoningEffort: e.payload?.reasoningEffort ? String(e.payload.reasoningEffort) : "",
      stream: String(e.payload?.stream || "text"),
      text: String(e.payload?.text || ""),
    }));
  if (fromEvents.length > 0) return fromEvents;
  return state.fallbackOutputChunks || [];
}

function extractCleanSummaryFromRawText(rawText) {
  const raw = String(rawText || "").trim();
  if (!raw) return { summary: "", files: [], steps: [] };
  const tryParseJson = (str) => {
    try {
      return JSON.parse(str);
    } catch {
      return null;
    }
  };
  let parsed = tryParseJson(raw);
  if (!parsed) {
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) parsed = tryParseJson(fenced[1].trim());
  }
  if (!parsed) {
    const first = raw.indexOf("{");
    const last = raw.lastIndexOf("}");
    if (first >= 0 && last > first) parsed = tryParseJson(raw.slice(first, last + 1));
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const files = Array.isArray(parsed.operations)
      ? parsed.operations.map((o) => o && o.path).filter(Boolean)
      : Array.isArray(parsed.plannedFiles)
        ? parsed.plannedFiles.filter(Boolean)
        : [];
    const steps = Array.isArray(parsed.steps) ? parsed.steps.filter(Boolean) : [];
    const summary =
      typeof parsed.summary === "string" && parsed.summary.trim()
        ? parsed.summary.trim()
        : files.length > 0
          ? `生成 ${files.length} 项文件变更操作`
          : "";
    if (summary) return { summary, files, steps };
  }
  return { summary: outputSummary(raw), files: [], steps: [] };
}

function buildAgentSummaryItems(detail, outputEntries) {
  const { summary, state: st, receipt } = detail;
  const items = [];
  const isRunning = summary.status === "running" && !checkOwner(summary);
  const outputGroups = groupAgentOutputEntries(outputEntries, true);

  const findGroupForStage = (stages) =>
    outputGroups.filter((g) => stages.includes(g.stage) && g.stream !== "status");
  const findLatestStatusForStage = (stages) => {
    const matches = outputEntries.filter((e) => stages.includes(e.stage));
    return matches.length > 0 ? matches[matches.length - 1] : null;
  };

  // 1. PLAN entry
  const planGroups = findGroupForStage(["plan"]);
  const planLatest = findLatestStatusForStage(["plan"]);
  if (st.plan || st.currentStage === "plan" || planLatest) {
    const planRunning = isRunning && st.currentStage === "plan" && !st.plan;
    const planFailed = !st.plan && summary.status.startsWith("failed") && st.currentStage === "plan";
    const provider = st.plan?.providerId || planLatest?.providerId || "planner";
    const planModel = st.plan?.model || planLatest?.model || "";
    const planAgentLabel = [provider, planModel].filter(Boolean).map(label).join(" · ");
    const parsedFallback = planGroups.length ? extractCleanSummaryFromRawText(planGroups[planGroups.length - 1].text) : null;
    const summaryLine = st.plan?.summary
      ? st.plan.summary
      : planRunning
        ? parsedFallback?.summary || "正在分析需求并生成执行计划…"
        : parsedFallback?.summary || (st.error ? failureSummary(st.error) : "规划阶段结束");
    const metric = st.plan
      ? `${(st.plan.steps || []).length} 步 · ${(st.plan.plannedFiles || []).length} 文件`
      : planRunning
        ? "规划中"
        : "";
    const bodyParts = [];
    if (st.plan) {
      if ((st.plan.plannedFiles || []).length > 0) {
        bodyParts.push(`<div><strong>计划文件：</strong><span class="mono">${esc(st.plan.plannedFiles.join(", "))}</span></div>`);
      }
      if ((st.plan.steps || []).length > 0) {
        bodyParts.push(`<div><strong>执行步骤：</strong><ol>${st.plan.steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol></div>`);
      }
      if ((st.plan.risks || []).length > 0) {
        bodyParts.push(`<div><strong>风险与待决项（${st.plan.risks.length}）</strong><ul>${st.plan.risks.map((r) => `<li>${esc(r)}</li>`).join("")}</ul></div>`);
      }
    } else if (planLatest) {
      bodyParts.push(`<div class="meta-text mono">${esc(planLatest.text.slice(0, 600))}</div>`);
    }
    items.push({
      id: "plan",
      stage: "PLAN",
      agent: planAgentLabel,
      status: planRunning ? "running" : planFailed ? "err" : "ok",
      metric,
      text: summaryLine,
      ts: st.plan?.createdAt || planLatest?.ts || st.startedAt,
      bodyHtml: bodyParts.join("") || `<div class="meta-text">暂无更多规划细节。</div>`,
    });
  }

  // 2. BUILD / REPAIR entries
  const buildGroups = findGroupForStage(["build", "repair"]);
  const buildLatest = findLatestStatusForStage(["build", "repair"]);
  const changedFiles = receipt?.workspace?.changedFiles || [];
  if (buildGroups.length > 0) {
    buildGroups.forEach((g, idx) => {
      const parsed = extractCleanSummaryFromRawText(g.text);
      const files = parsed.files.length > 0 ? parsed.files : idx === buildGroups.length - 1 ? changedFiles : [];
      const stageLabel = g.stage === "repair" ? `修复 #${idx + 1}` : `开发 #${idx + 1}`;
      items.push({
        id: `build-${idx}`,
        stage: stageLabel,
        agent: [g.providerId, g.model].filter(Boolean).map(label).join(" · "),
        status: isRunning && idx === buildGroups.length - 1 && (st.currentStage === "build" || st.currentStage === "repair") ? "running" : "ok",
        metric: files.length > 0 ? `变更 ${files.length} 文件` : "",
        text: parsed.summary || "暂无文字摘要，可展开查看执行记录",
        ts: g.ts,
        bodyHtml:
          (files.length > 0
            ? `<div><strong>涉及文件：</strong><span class="mono">${esc(files.join(", "))}</span></div>`
            : "") +
          `<details class="output-details"><summary><span>查看本轮 Agent 原始输出（${g.text.length} 字符）</span><span class="meta-text">展开</span></summary><pre class="output-details-body">${esc(g.text)}</pre></details>`,
      });
    });
  } else if ((isRunning && (st.currentStage === "build" || st.currentStage === "repair")) || changedFiles.length > 0) {
    const activeBuild = isRunning && (st.currentStage === "build" || st.currentStage === "repair");
    items.push({
      id: "build-live",
      stage: st.repairRound > 0 ? `修复 #${st.repairRound}` : "BUILD",
      agent: label(buildLatest?.providerId || "builder"),
      status: activeBuild ? "running" : "ok",
      metric: changedFiles.length > 0 ? `变更 ${changedFiles.length} 文件` : activeBuild ? "编码中" : "",
      text: activeBuild
        ? "正在隔离工作区编写代码…"
        : `已完成代码变更（${changedFiles.length} 个文件）`,
      ts: buildLatest?.ts || st.updatedAt,
      bodyHtml:
        changedFiles.length > 0
          ? `<div><strong>变更文件：</strong><span class="mono">${esc(changedFiles.join(", "))}</span></div>`
          : `<div class="meta-text">执行中，完成后将展示变更文件列表。</div>`,
    });
  }

  // 3. VERIFY (Deterministic / Scope / Holdout gates)
  const latestChecks = receipt?.checks ?? st.lastChecks ?? [];
  const rounds = [...(detail.verificationRounds || [])];
  if (!rounds.length && latestChecks.length) rounds.push({ checks: latestChecks, complete: true });
  if (isRunning && st.currentStage === "verify" && !rounds.some(r => r.attempt === st.repairRound + 1)) {
    rounds.push({ attempt: st.repairRound + 1, checks: [], running: true });
  }
  for (const round of rounds) {
    const checks = round.checks;
    const passedCount = checks.filter((c) => c.passed).length;
    const allPassed = round.complete && checks.length > 0 && passedCount === checks.length;
    const verifyRunning = round.running;
    const summaryLine = verifyRunning
      ? "正在运行范围护栏、确定性测试与盲测门禁…"
      : checks.map((c) => `${c.name} ${c.passed ? "✓" : "✗"}`).join(" · ");
    items.push({
      id: round.attempt ? `verify-r${round.attempt}` : "verify",
      stage: round.attempt ? `VERIFY · 第 ${round.attempt} 轮` : "VERIFY",
      agent: "门禁引擎",
      status: verifyRunning ? "running" : allPassed ? "ok" : "err",
      metric: verifyRunning ? "校验中" : round.unavailable ? "证据缺失或损坏" : !round.complete ? "校验中断" : `${passedCount}/${checks.length} 通过`,
      text: summaryLine,
      ts: receipt?.finishedAt || st.updatedAt,
      bodyHtml:
        checks.length === 0
          ? `<div class="meta-text">暂无检查项输出。</div>`
          : `<div class="stack">${checks
              .map(
                (c) => `
              <div class="item-box">
                <div class="item-box-row">
                  <strong>[${esc(c.layer)}] ${esc(c.name)}</strong>
                  <span class="pill ${c.passed ? "pill-ok" : "pill-err"}">${c.passed ? "PASS" : `FAIL (${c.exitCode})`} · ${c.durationMs}ms</span>
                </div>
                <div class="meta-text">${esc(c.sanitizedSymptom)}</div>
                ${c.logDigest ? `<div class="meta-text mono check-evidence">${c.logUnavailable ? "日志缺失或长度不符" : c.layer === "holdout" ? "受限日志" : esc(c.logPath)} · SHA-256 ${esc(c.logDigest)}</div>` : ""}
              </div>`
              )
              .join("")}</div>`,
    });
  }

  // 4. REVIEW (Independent code review)
  const rev = receipt?.review ?? st.lastReview;
  const proof = receipt?.reviewProof ?? st.reviewProof;
  if (proof && !rev) {
    items.push({ id: "review", stage: "REVIEW", status: "warn", metric: "待独立核证",
      text: "评审材料或隔离证明未通过校验，未采信结论。", ts: receipt?.finishedAt || st.updatedAt,
      bodyHtml: `<div>验证第 ${esc(proof.round)} 轮 · 评审第 ${esc(proof.attempt)} 次 · ${esc(proof.invalidatedBy || proof.reason)}</div>` });
  }
  if (rev) {
    const bodyParts = [`<div>${esc(rev.summary || "(无摘要)")}</div>`];
    if (proof) {
      const outcome = proof.invalidatedBy || proof.status === "needs_verification" ? "保留拒绝，待独立核证，未派修复" :
        proof.status === "code_defect" ? "本轮代码问题" : "已核对本轮材料";
      bodyParts.push(`<div class="meta-text">验证第 ${esc(proof.round)} 轮 · 评审第 ${esc(proof.attempt)} 次 · ${outcome}</div>
        <div class="meta-text mono check-evidence">SHA-256 ${esc(proof.digest)}</div>`);
    }
    if (rev.blockers?.length) {
      bodyParts.push(`<div class="error-text"><strong>Blockers：</strong><ul>${rev.blockers.map((b) => `<li>${esc(b)}</li>`).join("")}</ul></div>`);
    }
    if (rev.suggestions?.length) {
      bodyParts.push(`<div><strong>建议：</strong><ul>${rev.suggestions.map((s) => `<li>${esc(s)}</li>`).join("")}</ul></div>`);
    }
    items.push({
      id: "review",
      stage: "REVIEW",
      agent: [rev.providerId, rev.model].filter(Boolean).map(label).join(" · "),
      status: rev.approved ? "ok" : "err",
      metric: proof?.invalidatedBy || proof?.status === "needs_verification" ? "拒绝 · 待独立核证" : `${rev.approved ? "通过" : "未通过"} · ${rev.durationMs}ms`,
      text: rev.summary || (rev.approved ? "独立代码评审通过" : "独立代码评审未通过"),
      ts: receipt?.finishedAt || st.updatedAt,
      bodyHtml: bodyParts.join(""),
    });
  }

  // 5. GATE / Final outcome
  if (summary.status !== "running") {
    const isOk = summary.status === "passed";
    const isWarn = summary.status === "paused_for_approval" || summary.status === "waiting_inputs";
    const gateText = isOk
      ? st.revision ? `只读核验通过 · ${st.revision.headSha.slice(0, 12)}` : st.commitSha
        ? `本地验证通过，分支 ${st.worktreeBranch}，版本 ${st.commitSha.slice(0, 10)}`
        : "本地验证通过，未提交，改动保留在工作树"
      : summary.status === "waiting_inputs"
        ? "等待外部输入或验证工具就绪"
        : isWarn
          ? label(sessionLabel(summary))
          : receipt?.nextAction || failureSummary(st.error) || label(summary.status);
    const visual = isOk && detail.progress?.visualAcceptance;
    const visualText = visual && `泳道实拍对照 UX · ${label(visual.status)} · ${visual.reason}`;
    const bodyParts = [`<div>${esc(visualText || summary.actions?.nextAction || receipt?.nextAction || gateText)}</div>`];
    if (st.commitSha) {
      bodyParts.push(`<div><strong>Commit：</strong><span class="mono">${esc(st.commitSha)}</span></div>`);
    }
    if (changedFiles.length > 0) {
      bodyParts.push(`<div><strong>最终变更文件 (${changedFiles.length})：</strong><span class="mono">${esc(changedFiles.join(", "))}</span></div>`);
    }
    items.push({
      id: "gate",
      stage: "GATE",
      agent: "交付门禁",
      status: visual && !visual.cleared ? "warn" : isOk ? "ok" : isWarn ? "warn" : "err",
      metric: visual ? label(visual.status) : label(sessionLabel(summary)),
      text: visual ? gateText + " · " + visualText : gateText,
      ts: receipt?.finishedAt || st.updatedAt,
      bodyHtml: bodyParts.join(""),
    });
  }

  return items;
}

function renderAgentSummaryList() {
  const listEl = document.getElementById("sd-summary-list");
  const badgeEl = document.getElementById("sd-summary-badge");
  const captionEl = document.getElementById("sd-summary-caption");
  if (!listEl || !state.sessionDetail) return;

  // Preserve which summary items the user currently has expanded across live updates
  const openIds = new Set();
  listEl.querySelectorAll("details.summary-item[open]").forEach((el) => {
    const sid = el.getAttribute("data-summary-id");
    if (sid) openIds.add(sid);
  });

  const entries = getAgentOutputEntries();
  const items = buildAgentSummaryItems(state.sessionDetail, entries);
  if (badgeEl) badgeEl.textContent = String(items.length);
  if (captionEl) {
    captionEl.textContent =
      items.length > 0
        ? `共 ${items.length} 条阶段摘要 · 点击任意条目展开细节`
        : "等待 Agent 开始执行并汇报摘要…";
  }

  if (items.length === 0) {
    listEl.innerHTML = `<div class="empty-state">会话已启动，等待 Agent 返回第一条执行摘要…</div>`;
    return;
  }

  listEl.innerHTML = items
    .map((item) => {
      const dotCls =
        item.status === "ok"
          ? "dot-ok"
          : item.status === "running"
            ? "dot-info dot-pulse"
            : item.status === "warn"
              ? "dot-warn"
              : "dot-err";
      const isOpen = state.summariesAllExpanded || openIds.has(item.id);
      return `
        <details class="summary-item" data-summary-id="${esc(item.id)}"${isOpen ? " open" : ""}>
          <summary>
            <div class="summary-lead">
              <i class="dot ${dotCls}" aria-hidden="true"></i>
              <span class="summary-stage-chip">${esc(label(item.stage.toLowerCase()))}</span>
            </div>
            <div class="summary-main">
              <div class="summary-title-line">
                <span class="summary-agent mono">${esc(item.agent)}</span>
                ${item.metric ? `<span class="summary-metric num">${esc(item.metric)}</span>` : ""}
              </div>
              <div class="summary-text clamp-2">${esc(item.text)}</div>
            </div>
            <div class="summary-right">
              <span class="num">${esc(fmtTime(item.ts).split(" ").pop() || "")}</span>
              <span class="summary-chevron" aria-hidden="true">▸</span>
            </div>
          </summary>
          <div class="summary-body">${item.bodyHtml}</div>
        </details>
      `;
    })
    .join("");
}

function groupAgentOutputEntries(entries, ignoreFilter = false) {
  const groups = [];
  for (const entry of entries) {
    if (!ignoreFilter && state.outputStageFilter && entry.stage !== state.outputStageFilter) continue;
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
  renderAgentSummaryList();

  const entries = getAgentOutputEntries();
  const groups = groupAgentOutputEntries(entries);
  const badge = document.getElementById("sd-output-badge");
  if (badge) badge.textContent = String(groups.length);

  const container = document.getElementById("sd-agent-output");
  const status = state.sessionDetail?.summary?.status;
  if (!container) return;

  if (groups.length === 0) {
    container.innerHTML = `<div class="empty-state">${
      status === "running"
        ? "Agent 正在执行中，收到输出后将按阶段折叠显示在这里。"
        : "当前会话暂无原始输出记录。"
    }</div>`;
    return;
  }

  const openIdxSet = new Set();
  container.querySelectorAll("details.output-details[open]").forEach((el) => {
    openIdxSet.add(el.getAttribute("data-out-idx"));
  });

  container.innerHTML = groups
    .map((g, idx) => {
      const preview = extractCleanSummaryFromRawText(g.text).summary;
      const shouldOpen =
        openIdxSet.has(String(idx)) || (status === "running" && idx === groups.length - 1);
      return `
      <details class="output-details" data-out-idx="${idx}"${shouldOpen ? " open" : ""}>
        <summary>
          <div class="action-group">
            <span class="summary-stage-chip">${esc(g.stage)}</span>
            <strong class="mono">${esc(g.providerId)}</strong>
            <span class="meta-text clamp-1">${esc(preview.slice(0, 72))}</span>
          </div>
          <span class="meta-text num">${g.text.length} 字符 · ${esc(fmtTime(g.ts).split(" ").pop() || "")}</span>
        </summary>
        <pre class="output-details-body">${esc(g.text)}</pre>
      </details>`;
    })
    .join("");

  if (state.outputAutoScroll) {
    const openPre = container.querySelector("details.output-details[open]:last-of-type .output-details-body");
    if (openPre) openPre.scrollTop = openPre.scrollHeight;
  }
}

function renderEventsTimeline() {
  const eventsEl = document.getElementById("sd-events");
  if (!eventsEl || !state.sessionDetail) return;
  const rawEvents = state.sessionDetail.events || [];
  const filtered = state.eventsIncludeOutput
    ? rawEvents
    : rawEvents.filter((e) => e.type !== "agent.output");
  eventsEl.innerHTML =
    filtered.length === 0
      ? `<div class="empty-state">暂无结构化事件。</div>`
      : filtered
          .map(
            (e) => `
        <div class="event-row">
          <details>
            <summary><strong>${esc(eventTitle(e))}</strong> · <span class="meta-text num">${esc(fmtTime(e.ts))}</span></summary>
            <div class="meta-text mono">#${esc(e.seq)} ${esc(e.type)}</div>
            <pre class="code-block">${esc(JSON.stringify(e.payload, null, 2))}</pre>
          </details>
        </div>`
          )
          .join("");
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
  document.getElementById("sd-id").textContent = taskName(state.specs, summary);
  const info = document.getElementById("sd-info");
  if (info.dataset.run !== summary.sessionId) info.open = false;
  info.dataset.run = summary.sessionId;
  document.getElementById("sd-tech").textContent =
    [summary.sessionId, summary.specId, st.worktreeBranch, st.commitSha].filter(Boolean).join(" · ");
  const stEl = document.getElementById("sd-status");
  stEl.textContent = label(sessionLabel(summary));
  stEl.className = `pill ${sessionPill(summary)}`;
  document.getElementById("sd-meta").textContent =
    [summary.projectId, summary.pipelineId && label(summary.pipelineId), "开始于 " + fmtTime(summary.startedAt)].filter(Boolean).join(" · ");

  if (st.revision) {
    document.getElementById("sd-meta").textContent +=
      ` · 只读核验 ${st.revision.baseSha.slice(0, 12)} → ${st.revision.headSha.slice(0, 12)}`;
  }
  if (summary.health) {
    const h = summary.health;
    document.getElementById("sd-meta").textContent +=
      ` · 最后进展 ${h.lastActivityAt ? fmtTime(h.lastActivityAt) : "未知"} · #${h.lastSeq}` +
      (h.resourceLease ? ` · 租约 ${h.resourceLease}` : "") +
      (checkOwner(summary) ? " · 原状态 running，先核对进程、租约和外部动作，请勿重发" : "");
  }

  delivery.sessionNodes(detail);
  // Action buttons
  if (detail.progress) {
    const { interventionCount } = detail.progress;
    const { delivery, live } = detail.deliveryEvidence ?? detail.progress;
    document.getElementById("sd-meta").textContent +=
      ` · 人工干预 ${interventionCount} 次 · 投递 ${label(delivery)} · 生效 ${label(live)}`;
  }
  const actions = ['<button class="btn btn-sm" type="button" id="act-trace">执行追踪</button>'];
  const available = summary.actions;
  const strict = st.approvalProvenance === "strict";
  const last = st.approvalHistory?.findLast(row => ["approved", "rejected"].includes(row.status));
  if (last) document.getElementById("sd-meta").textContent += last.authorization
    ? ` · 已核验授权 ${last.authorization.actorRef} · ${last.scope}` : " · 审批依据不详";
  if (available?.kind === "preview" && available.receiptDigest) {
    actions.push(`<button class="btn btn-primary btn-sm" id="act-continue-plan" type="button">申请进入执行</button>`);
  }
  if (available?.relatedRunId) {
    actions.push(`<button class="btn btn-sm" id="act-related" type="button">查看关联运行</button>`);
  }
  if (available?.kind === "approval") {
    if (strict) actions.push(`<input id="act-grant" class="mono" aria-label="受信宿主授权引用" placeholder="受信宿主授权引用" required pattern="[a-f0-9]{64}" autocomplete="off">`);
    actions.push(`<button class="btn btn-ok btn-sm" id="act-approve" type="button">批准继续</button>`);
    actions.push(`<button class="btn btn-danger btn-sm" id="act-reject" type="button">拒绝</button>`);
  }
  if (checkOwner(summary) && summary.status === "running") {
    actions.push(`<button class="btn btn-sm" id="act-reconcile" type="button">核对失联现场</button>`);
  }
  if (!checkOwner(summary) && available?.kind !== "superseded" && ["running", "paused_for_approval", "waiting_inputs"].includes(summary.status)) {
    actions.push(`<button class="btn btn-danger btn-sm" id="act-cancel" type="button">取消</button>`);
  }
  if (summary.status === "waiting_inputs" && st.wait?.reason !== "builder_input") {
    actions.push(`<button class="btn btn-primary btn-sm" id="act-resume" type="button">断点恢复</button>`);
  }
  const actBox = document.getElementById("sd-actions");
  actBox.innerHTML = actions.join("");
  actBox.querySelector("#act-trace").addEventListener("click", () => openTrace(summary.sessionId, summary.projectId));
  actBox.querySelector("#act-related")?.addEventListener("click", () => selectSession(available.relatedRunId));
  actBox.querySelector("#act-continue-plan")?.addEventListener("click", () => {
    if (confirm("申请将当前计划提交执行准入？绿灯任务可能立即开始，黄灯仍需独立批准。")) {
      void handleSessionAction("resume", { continuePlan: true, approvalId: st.wait?.approvalId,
        expectedReceiptDigest: available.receiptDigest, wait: false });
    }
  });
  for (const decision of ["approve", "reject"]) {
    actBox.querySelector("#act-" + decision)?.addEventListener("click", () => {
      const grant = actBox.querySelector("#act-grant");
      if (strict && !grant?.reportValidity()) return;
      void handleSessionAction("approve", { approvalId: st.wait?.approvalId, expectedReceiptDigest: available.receiptDigest,
        decision, grantRef: grant?.value.trim(), wait: decision === "reject" });
    });
  }
  actBox.querySelector("#act-reconcile")?.addEventListener("click", async event => {
    const button = event.currentTarget;
    button.disabled = true;
    const { factoryId, sessionId } = summary;
    try {
      const url = `/api/v1/sessions/${encodeURIComponent(sessionId)}/reconcile`;
      const result = await api("POST", url, { factoryId, dryRun: true });
      if (state.selectedSessionId !== sessionId || state.selectedFactoryId !== factoryId || !button.isConnected) return;
      if (!result.canApply) {
        showToast("保留原状态和占位。请核对 " + (result.holds.join("、") || result.reason));
        return;
      }
      const action = result.proposedStatus === "waiting_inputs"
        ? "转为等待手动恢复，本次不会执行工单" : "标记为失败待核对，保留工作树和现场，不重派";
      if (!confirm(`确认处理运行 ${sessionId}？\n${result.reason}\n${action}。`)) return;
      await api("POST", url, { factoryId, dryRun: false, expectedSnapshot: result.snapshotDigest });
      showToast("已按核对结果更新，未重新派单。");
      await loadSessions();
    } catch (error) { showToast("核对未完成，请刷新后重查。" + error.message); }
    finally { button.disabled = false; }
  });
  actBox.querySelector("#act-cancel")?.addEventListener("click", () => handleSessionAction("cancel", {}));
  actBox.querySelector("#act-resume")?.addEventListener("click", () => handleSessionAction("resume", { wait: false }));

  // Stages bar
  const curIdx = STAGES.indexOf(st.currentStage);
  document.getElementById("sd-stages").innerHTML = STAGES.map((stage, i) => {
    const cls =
      stage === "gate" && detail.progress?.visualAcceptance?.cleared === false ? "current"
      : summary.status === "passed" || i < curIdx ? "done" : i === curIdx ? "current" : "";
    return `<li class="stage-step ${cls}">${esc(label(stage))}</li>`;
  }).join("");

  const external = document.getElementById("sd-external");
  if (external) {
    const pipeline = detail.progress?.pipeline ?? [];
    const facts = delivery.evidencePanel(detail.deliveryEvidence, st.revision);
    external.classList.toggle("hidden", !pipeline.length && !facts);
    external.innerHTML = facts + (pipeline.length ? `<h4>${detail.deliveryEvidence?.target === "verified" ? "原生节点" : "原生节点历史"}</h4>` + pipeline.map(node =>
      `<div class="item-box-row"><span class="mono">${esc(node.nodeId)}</span>
        <span class="meta-text">${esc(node.evidenceRef || "")}</span>
        <span class="pill ${statusPillClass(node.status)}">${esc(node.status)}</span></div>`).join("") : "");
  }

  // Alerts: surface error & warnings prominently at top of Overview
  const alertEl = document.getElementById("sd-alert");
  const alertBlocks = [];
  if (st.error) {
    alertBlocks.push(
      `<div class="alert-box alert-err"><strong>执行失败原因（阶段：${esc(label(st.currentStage))}）</strong><div>${esc(failureSummary(st.error))}</div><details><summary>原始错误</summary><pre class="code-block">${esc(st.error)}</pre></details></div>`
    );
  }
  if (detail.staleChecks?.length) {
    const names = detail.staleChecks.map(check => check.name).join("、");
    alertBlocks.push(`<div class="alert-box alert-warn">外部输入已变化或不可用，需重新验证 ${esc(names)}</div>`);
  }
  if ((available?.nextAction || receipt?.nextAction) && summary.status !== "passed" && summary.status !== "running") {
    alertBlocks.push(
      `<div class="alert-box alert-warn"><strong>建议下一步</strong><div>${esc(available?.nextAction || receipt?.nextAction)}</div></div>`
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

  // Render concise Agent Summary list + collapsible raw output + filtered events
  renderAgentOutputStream();
  renderEventsTimeline();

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
    const result = await api("POST", `/api/v1/sessions/${encodeURIComponent(state.selectedSessionId)}/${action}`, { ...body, factoryId: state.selectedFactoryId });
    if (action === "cancel" && result.cancelled === false) {
      showToast("取消未确认，无法证明执行进程已停止。请先核对，勿直接重发。");
    } else {
      showToast(`操作 ${action} 已提交`);
    }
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
  const reasoningEffort = document.getElementById("compile-effort")?.value || undefined;
  const out = document.getElementById("compile-output");
  out.textContent = "编译中...";
  try {
    const res = await api(
      "POST",
      `/api/v1/factories/${encodeURIComponent(state.selectedFactoryId)}/roles/${encodeURIComponent(state.compileRoleName)}/compile`,
      { target, stage, ...(reasoningEffort ? { reasoningEffort } : {}) }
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

async function refreshMemoryAndAdrs() {
  if (!state.selectedFactoryId) return;
  syncScopeEntitySelector();
  await Promise.allSettled([loadCurrentScope(), loadAdrs()]);
}

function syncScopeEntitySelector() {
  const scope = state.selectedScope;
  const sel = document.getElementById("scope-entity-selector");
  if (!sel) return;
  if (scope === "global" || scope === "factory") {
    sel.classList.add("hidden");
    state.selectedScopeEntityId = "";
    return;
  }
  let options = [];
  if (scope === "project") {
    options = state.projects.map((p) => ({ id: p.id, label: `${p.id} · ${p.name}` }));
  } else if (scope === "pipeline") {
    options = state.pipelines.map((p) => ({ id: p.id, label: `${p.id} · ${p.name}` }));
  } else if (scope === "role") {
    const roles = Object.keys(state.factoryConfig?.config?.roles || {});
    options = roles.map((r) => ({ id: r, label: r }));
  }
  sel.classList.remove("hidden");
  if (options.length === 0) {
    sel.innerHTML = `<option value="">(无可用实体)</option>`;
    state.selectedScopeEntityId = "";
    return;
  }
  if (!options.some((o) => o.id === state.selectedScopeEntityId)) {
    state.selectedScopeEntityId = options[0].id;
  }
  sel.innerHTML = options.map((o) => `<option value="${esc(o.id)}">${esc(o.label)}</option>`).join("");
  sel.value = state.selectedScopeEntityId;
}

async function loadCurrentScope() {
  const scope = state.selectedScope;
  const editor = document.getElementById("scope-memory-editor");
  const pathInfo = document.getElementById("scope-path-info");
  const statePreview = document.getElementById("scope-state-preview");
  const modeBadge = document.getElementById("scope-mode-badge");
  const bridgedEl = document.getElementById("scope-bridged-guides");
  if (!editor || !pathInfo) return;
  if ((scope === "project" || scope === "pipeline" || scope === "role") && !state.selectedScopeEntityId) {
    editor.value = "";
    pathInfo.textContent = "请先选择一个实体";
    if (statePreview) statePreview.textContent = "{}";
    return;
  }
  const q = new URLSearchParams();
  if (scope !== "global" && state.selectedFactoryId) q.set("factoryId", state.selectedFactoryId);
  if (state.selectedScopeEntityId) q.set("id", state.selectedScopeEntityId);
  try {
    const snap = await api("GET", `/api/v1/scopes/${encodeURIComponent(scope)}?${q.toString()}`);
    editor.value = snap.memory || "";
    pathInfo.textContent = snap.memoryPath || "--";
    if (modeBadge) {
      if (snap.integrationMode) {
        modeBadge.textContent = snap.integrationMode;
        modeBadge.className = `pill ${snap.integrationMode === "factory-native" ? "pill-info" : "pill-muted"}`;
        modeBadge.classList.remove("hidden");
      } else {
        modeBadge.classList.add("hidden");
      }
    }
    if (bridgedEl) {
      if (snap.bridgedGuides?.length) {
        bridgedEl.textContent = `自动桥接仓库规范: ${snap.bridgedGuides.join(" , ")}`;
        bridgedEl.classList.remove("hidden");
      } else {
        bridgedEl.classList.add("hidden");
      }
    }
    if (statePreview) {
      statePreview.textContent = JSON.stringify(
        { state: snap.state, context: snap.context, recentLedgerCount: snap.recentLedger?.length || 0 },
        null,
        2
      );
    }
  } catch (err) {
    pathInfo.textContent = `加载失败: ${err.message}`;
  }
}

async function loadAdrs() {
  if (!state.selectedFactoryId) return;
  const q = new URLSearchParams({ factoryId: state.selectedFactoryId });
  if (state.projects.length === 1) q.set("projectId", state.projects[0].id);
  try {
    const data = await api("GET", `/api/v1/adrs?${q.toString()}`);
    state.adrs = data.adrs || [];
    renderAdrs(state.adrs);
  } catch {
    state.adrs = [];
    renderAdrs([]);
  }
}

function renderAdrs(adrs) {
  const cnt = String(adrs.filter((a) => a.status === "active").length);
  const b1 = document.getElementById("adrs-count");
  const b2 = document.getElementById("tab-adrs-count");
  if (b1) b1.textContent = cnt;
  if (b2) b2.textContent = cnt;
  const el = document.getElementById("adrs-list");
  if (!el) return;
  if (!adrs.length) {
    el.innerHTML = `<div class="empty-state">暂无 ADR 决策偏好记录。点击「+ 记录 ADR」或在审批挂起会话时填写意见，将自动沉淀偏好并喂给快决策与 Agent。</div>`;
    return;
  }
  el.innerHTML = adrs
    .map((a) => {
      const ruleCls =
        a.autonomyRule === "auto_allow"
          ? "pill-ok"
          : a.autonomyRule === "escalate_human" || a.autonomyRule === "auto_deny"
            ? "pill-err"
            : "pill-warn";
      const statusCls = a.status === "active" ? "tag-allow" : "";
      const supBtn =
        a.status === "active"
          ? `<button class="btn btn-sm" data-supersede-adr="${esc(a.id)}" data-adr-scope="${esc(a.scope)}" data-adr-project="${esc(a.projectId || "")}" type="button">标为过时</button>`
          : "";
      return `
        <div class="item-box">
          <div class="item-box-row">
            <strong>${esc(a.title)}</strong>
            <div class="action-group">
              <span class="tag ${statusCls}">${esc(a.scope)} · ${esc(a.status)}</span>
              <span class="pill ${ruleCls}">${esc(a.autonomyRule)}</span>
            </div>
          </div>
          <div class="meta-text"><strong>触发:</strong> ${esc(a.trigger)}</div>
          <div class="meta-text"><strong>偏好:</strong> ${esc(a.decision)}</div>
          <div class="item-box-row">
            <span class="meta-text mono">${esc(a.id)} · ${esc(a.source)}</span>
            ${supBtn}
          </div>
        </div>
      `;
    })
    .join("");
  el.querySelectorAll("[data-supersede-adr]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const adrId = btn.getAttribute("data-supersede-adr");
      const scope = btn.getAttribute("data-adr-scope");
      const projectId = btn.getAttribute("data-adr-project") || undefined;
      try {
        await api("POST", `/api/v1/adrs/${encodeURIComponent(adrId)}/supersede`, {
          scope,
          factoryId: state.selectedFactoryId,
          projectId,
        });
        showToast(`ADR ${adrId} 已标记为 superseded`);
        await loadAdrs();
      } catch (err) {
        showToast(`操作失败: ${err.message}`);
      }
    });
  });
}

async function refreshDecisionsAndWorkspaces() {
  if (!state.selectedFactoryId) return;
  const fid = encodeURIComponent(state.selectedFactoryId);
  const [duRes, wsRes, artRes] = await Promise.allSettled([
    api("GET", `/api/v1/factories/${fid}/decision-units`),
    api("GET", `/api/v1/factories/${fid}/workspaces`),
    api("GET", `/api/v1/factories/${fid}/artifacts?limit=50`),
  ]);
  if (duRes.status === "fulfilled") {
    state.decisionUnits = duRes.value.decisionUnits || {};
    renderDecisionUnits(state.decisionUnits);
  }
  if (wsRes.status === "fulfilled") {
    state.workspaces = wsRes.value.workspaces || [];
    renderWorkspaces(state.workspaces);
  }
  if (artRes.status === "fulfilled") {
    state.artifacts = artRes.value.artifacts || [];
    renderArtifacts(state.artifacts);
  }
}

function renderDecisionUnits(units) {
  const entries = Object.entries(units || {});
  const cntEl = document.getElementById("decision-units-count");
  if (cntEl) cntEl.textContent = String(entries.length);
  const sel = document.getElementById("decide-unit");
  if (sel) {
    sel.innerHTML = entries.length
      ? entries.map(([id, u]) => `<option value="${esc(id)}">${esc(id)} (${esc(u.model || u.kind)})</option>`).join("")
      : `<option value="">(未配置 DecisionUnit)</option>`;
  }
  const el = document.getElementById("decision-units-list");
  if (!el) return;
  if (!entries.length) {
    el.innerHTML = `<div class="empty-state">尚未配置快决策单元。可在 <code class="mono">~/.software-factory/agents.yaml</code> 的 <code class="mono">decisionUnits</code> 中声明。</div>`;
    return;
  }
  el.innerHTML = entries
    .map(([id, u]) => {
      const fb = (u.fallback || []).length ? `降级链: ${u.fallback.join(" → ")}` : "无降级链";
      return `
        <div class="item-box">
          <div class="item-box-row">
            <strong class="mono">${esc(id)}</strong>
            <div class="action-group">
              <span class="tag">${esc(u.kind)}</span>
              ${u.reasoningEffort ? `<span class="pill pill-info">effort:${esc(u.reasoningEffort)}</span>` : ""}
            </div>
          </div>
          <div class="meta-text mono">${esc(u.model || "--")} · ${esc(fb)}</div>
        </div>
      `;
    })
    .join("");
}

function renderWorkspaces(workspaces) {
  const activeCount = workspaces.filter((w) => w.status === "active" || w.status === "awaiting_merge").length;
  const b1 = document.getElementById("workspaces-count");
  const b2 = document.getElementById("tab-workspaces-count");
  if (b1) b1.textContent = String(workspaces.length);
  if (b2) b2.textContent = String(activeCount);
  const el = document.getElementById("workspaces-list");
  if (!el) return;
  if (!workspaces.length) {
    el.innerHTML = `<div class="empty-state">暂无 Worktree 登记记录。运行工单后会自动登记工作树、分支与归属角色。</div>`;
    return;
  }
  el.innerHTML = workspaces
    .map((w) => {
      const cls =
        w.status === "active"
          ? "pill-info"
          : w.status === "awaiting_merge"
            ? "pill-warn"
            : w.status === "pruned"
              ? "pill-muted"
              : "pill-ok";
      return `
        <div class="item-box">
          <div class="item-box-row">
            <strong class="mono">${esc(w.worktreeBranch)}</strong>
            <span class="pill ${cls}">${esc(w.status)}</span>
          </div>
          <div class="meta-text mono">项目: ${esc(w.projectId || "--")} · 角色: ${esc((w.ownerRoles || []).join(", "))} · 磁盘: ${w.existsOnDisk ? "存在" : "已清理"}</div>
          <div class="meta-text mono clamp-1">${esc(w.worktreePath)}</div>
        </div>
      `;
    })
    .join("");
}

function renderArtifacts(artifacts) {
  const cntEl = document.getElementById("artifacts-count");
  if (cntEl) cntEl.textContent = String(artifacts.length);
  const el = document.getElementById("artifacts-list");
  if (!el) return;
  if (!artifacts.length) {
    el.innerHTML = `<div class="empty-state">暂无副作用产物记录。</div>`;
    return;
  }
  el.innerHTML = artifacts
    .slice(0, 30)
    .map(
      (a) => `
      <div class="item-box">
        <div class="item-box-row">
          <span class="tag">${esc(a.kind)}</span>
          <span class="meta-text mono">${esc(a.roleId || a.nodeId || "--")} · ${fmtTime(a.ts)}</span>
        </div>
        <div class="meta-text">${esc(a.summary)}</div>
      </div>`
    )
    .join("");
}

function switchMainTab(name, runId, projectId) {
  document.querySelectorAll(".tab").forEach((t) => {
    const active = t.getAttribute("data-tab") === name;
    t.classList.toggle("active", active);
    t.setAttribute("aria-selected", String(active));
    if (active) {
      t.scrollIntoView({ block: "nearest", inline: "nearest", container: "nearest" });
    }
  });
  document.querySelectorAll(".tab-panel").forEach((p) => {
    p.classList.toggle("active", p.id === `panel-${name}`);
  });
  trace.toggle(name === "trace", runId, projectId);
  if (name === "global") {
    void globalConsole.refresh();
  } else if (name === "flows") {
    void flows.load();
  } else if (name === "delivery") {
    void delivery.load();
  } else if (name === "memory") {
    void refreshMemoryAndAdrs();
  } else if (name === "decisions") {
    void refreshDecisionsAndWorkspaces();
  } else if (name === "doctor" && !state.lastDoctor) {
    void runDoctor({ switchTab: false });
  }
}

let wsReconnectAttempt = 0;
let wsReconnectTimer = null;

async function connectWebSocket() {
  const badge = document.getElementById("ws-badge");
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  let ticketData;
  try {
    ticketData = await api("POST", "/api/v1/ws-ticket", {});
  } catch {
    scheduleWsReconnect();
    return;
  }
  const ws = new WebSocket(`${proto}//${location.host}/api/v1/ws`, [
    "sf-ws",
    `sf-ws-ticket.${ticketData.ticket}`,
  ]);
  state.ws = ws;

  ws.addEventListener("open", () => {
    wsReconnectAttempt = 0;
    badge.textContent = "实时更新";
    badge.className = "pill pill-ok";
    ws.send(JSON.stringify({ type: "subscribe" }));
    flows.onUpdate();
  });

  ws.addEventListener("message", (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === "event" && msg.event) {
        const evt = msg.event;
        if (evt.type === "flow.updated") return flows.onUpdate(evt);
        void refreshHealth();
        globalConsole.onWsEvent(evt);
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
    badge.textContent = "更新中断，重连中";
    badge.className = "pill pill-warn";
    scheduleWsReconnect();
  });
}

function scheduleWsReconnect() {
  if (wsReconnectTimer) return;
  const delay = Math.min(30000, 1000 * 2 ** Math.min(wsReconnectAttempt, 5));
  wsReconnectAttempt += 1;
  wsReconnectTimer = setTimeout(() => {
    wsReconnectTimer = null;
    void connectWebSocket();
  }, delay);
}

function openCreateSpecModal(preselectProjectId = "", requirement) {
  if (!state.selectedFactoryId) return;
  const projSel = document.getElementById("spec-project");
  const plSel = document.getElementById("spec-pipeline");
  const req = document.getElementById("spec-requirement");
  req.value = requirement?.requirementId || "";
  req.readOnly = projSel.disabled = Boolean(requirement);
  const form = document.getElementById("form-create-spec");
  form.dataset.factory = state.selectedFactoryId;
  form.dataset.project = preselectProjectId;
  if (requirement || form.dataset.linked) {
    form.elements.namedItem("id").value = "";
    form.elements.title.value = requirement?.title || "";
    form.elements.goal.value = requirement?.acceptance.join("\n") || "";
  }
  form.dataset.linked = requirement ? "yes" : "";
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

  document.getElementById("btn-toggle-expand-summaries")?.addEventListener("click", (e) => {
    state.summariesAllExpanded = !state.summariesAllExpanded;
    e.currentTarget.textContent = state.summariesAllExpanded ? "全部收起" : "全部展开";
    document.querySelectorAll("#sd-summary-list details.summary-item").forEach((el) => {
      el.open = state.summariesAllExpanded;
    });
  });

  document.getElementById("events-include-output")?.addEventListener("change", (e) => {
    state.eventsIncludeOutput = Boolean(e.target.checked);
    renderEventsTimeline();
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
    void globalConsole.refresh();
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
    const { factory, project, linked } = e.target.dataset;
    if (factory !== state.selectedFactoryId) {
      errEl.textContent = "工厂已切换，请重新打开工单。";
      errEl.classList.remove("hidden");
      return;
    }
    const submitBtn = document.getElementById("btn-submit-create-spec");
    errEl.classList.add("hidden");
    const fd = new FormData(e.target);
    const payload = {
      id: String(fd.get("id") || "").trim(),
      project: linked ? project : String(fd.get("project") || "").trim() || undefined,
      requirementId: String(fd.get("requirementId") || "").trim() || undefined,
      pipeline: String(fd.get("pipeline") || "").trim() || undefined,
      reasoningEffort: String(fd.get("reasoningEffort") || "").trim() || undefined,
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
      if (factory !== state.selectedFactoryId) return;
      await selectFactory(factory);
      if (!linked && factory === state.selectedFactoryId) switchMainTab("config");
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove("hidden");
    } finally {
      submitBtn.disabled = false;
    }
  });

  document.getElementById("scope-selector")?.addEventListener("change", (e) => {
    state.selectedScope = e.target.value;
    syncScopeEntitySelector();
    void loadCurrentScope();
  });

  document.getElementById("scope-entity-selector")?.addEventListener("change", (e) => {
    state.selectedScopeEntityId = e.target.value;
    void loadCurrentScope();
  });

  document.getElementById("btn-save-scope-memory")?.addEventListener("click", async () => {
    const scope = state.selectedScope;
    const memory = document.getElementById("scope-memory-editor")?.value ?? "";
    try {
      await api("PUT", `/api/v1/scopes/${encodeURIComponent(scope)}`, {
        factoryId: scope === "global" ? undefined : state.selectedFactoryId,
        id: state.selectedScopeEntityId || undefined,
        memory,
      });
      showToast(`已保存 ${scope} 维度记忆`);
      await loadCurrentScope();
    } catch (err) {
      showToast(`保存失败: ${err.message}`);
    }
  });

  document.getElementById("btn-open-add-adr")?.addEventListener("click", () => {
    const projSel = document.getElementById("adr-project");
    if (projSel) {
      projSel.innerHTML =
        `<option value="">(不指定项目)</option>` +
        state.projects.map((p) => `<option value="${esc(p.id)}">${esc(p.id)} · ${esc(p.name)}</option>`).join("");
    }
    document.getElementById("adr-error")?.classList.add("hidden");
    document.getElementById("dialog-add-adr")?.showModal();
  });

  document.getElementById("form-add-adr")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = document.getElementById("adr-error");
    errEl?.classList.add("hidden");
    const fd = new FormData(e.target);
    const scope = String(fd.get("scope") || "factory");
    try {
      await api("POST", "/api/v1/adrs", {
        scope,
        factoryId: scope === "global" ? undefined : state.selectedFactoryId,
        projectId: scope === "project" ? String(fd.get("projectId") || "") || undefined : undefined,
        title: String(fd.get("title") || "").trim(),
        trigger: String(fd.get("trigger") || "").trim(),
        decision: String(fd.get("decision") || "").trim(),
        autonomyRule: String(fd.get("autonomyRule") || "ask_human"),
      });
      document.getElementById("dialog-add-adr")?.close();
      e.target.reset();
      showToast("已记录新的 ADR 决策偏好");
      await loadAdrs();
    } catch (err) {
      if (errEl) {
        errEl.textContent = err.message;
        errEl.classList.remove("hidden");
      }
    }
  });

  document.getElementById("form-quick-decide")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!state.selectedFactoryId) return;
    const outEl = document.getElementById("decide-output");
    const btn = document.getElementById("btn-run-decide");
    const unit = document.getElementById("decide-unit")?.value;
    const strategy = document.getElementById("decide-strategy")?.value || "direct";
    const stateText = document.getElementById("decide-state")?.value.trim() || "";
    const qText = document.getElementById("decide-question")?.value.trim() || "";
    const optsRaw = document.getElementById("decide-options")?.value.trim() || "";
    const list = optsRaw ? optsRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
    const primitive =
      strategy === "exclusive_route"
        ? "choose_one"
        : strategy === "anchor_ranking"
          ? "score_levels"
          : "yes_no";
    if (!unit) {
      showToast("请先在 agents.yaml 配置快决策单元");
      return;
    }
    btn.disabled = true;
    outEl.classList.remove("hidden");
    outEl.textContent = "快决策执行中...";
    try {
      const res = await api(
        "POST",
        `/api/v1/factories/${encodeURIComponent(state.selectedFactoryId)}/decide`,
        {
          state: stateText,
          gate: {
            id: "console-playground",
            unit,
            strategy,
            downstream: "advisory",
            adrScopes: ["global", "factory", "project"],
            questions: [
              {
                id: "q1",
                primitive,
                ...(primitive === "yes_no" ? { proposition: qText } : { question: qText }),
                ...(primitive === "choose_one" && list ? { options: list } : {}),
                ...(primitive === "score_levels" && list ? { levels: list } : {}),
              },
            ],
          },
        }
      );
      outEl.textContent = JSON.stringify(res, null, 2);
    } catch (err) {
      outEl.textContent = `执行失败: ${err.message}`;
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById("btn-prune-workspaces")?.addEventListener("click", async () => {
    if (!state.selectedFactoryId) return;
    try {
      const res = await api(
        "POST",
        `/api/v1/factories/${encodeURIComponent(state.selectedFactoryId)}/workspaces/prune`,
        {}
      );
      showToast(`已清理 ${res.pruned.length} 个 Worktree（跳过 ${res.skipped.length} 个）`);
      await refreshDecisionsAndWorkspaces();
    } catch (err) {
      showToast(`清理失败: ${err.message}`);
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

const trace = createTraceBoard({
  token: DAEMON_TOKEN,
  titleFor: run => taskName(run.factoryId === state.selectedFactoryId ? state.specs : [], run),
  esc,
  onDrillChange(patch) {
    globalConsole.setDrill(patch);
  },
});
function openTrace(runId, projectId) {
  globalConsole.setDrill({
    ...(state.selectedFactoryId ? { factoryId: state.selectedFactoryId } : {}),
    ...(projectId ? { projectId } : {}),
    runId,
    traceId: runId,
  });
  switchMainTab("trace", runId, projectId);
}

function openProjectSession(runId, projectId) {
  globalConsole.setDrill({
    ...(state.selectedFactoryId ? { factoryId: state.selectedFactoryId } : {}),
    ...(projectId ? { projectId } : {}),
    runId,
  });
  switchMainTab("sessions");
  void selectSession(runId, projectId);
}

const flows = createFlowBoard({ api, esc, fmtTime, canWrite: !!DAEMON_TOKEN, openSession: openProjectSession });

const delivery = createDeliveryBoard({
  openTrace, openSession: openProjectSession,
  api, esc, fmtTime, showToast, openCreateSpecModal,
});

const globalConsole = createGlobalConsole({
  api,
  esc,
  fmtTime,
  showToast,
  switchMainTab,
  selectFactory,
  openProjectDelivery(projectId) {
    switchMainTab("delivery");
    delivery.openProject(projectId);
  },
  openRequirementDelivery(projectId, requirementId) {
    switchMainTab("delivery");
    delivery.openProject(projectId, requirementId);
  },
  openSession(runId, projectId) {
    switchMainTab("sessions");
    void selectSession(runId, projectId);
  },
  openTrace,
  filterSessions(status) {
    state.statusFilter = status || "";
    const sel = document.getElementById("session-status-filter");
    if (sel) sel.value = state.statusFilter;
    switchMainTab("sessions");
    void loadSessions();
  },
  getSelectedFactoryId: () => state.selectedFactoryId,
  refreshFactories: loadFactories,
});

initEventBindings();
void connectWebSocket();
void loadPresets();
void refreshHealth();
void loadFactories();
void globalConsole.refresh();
