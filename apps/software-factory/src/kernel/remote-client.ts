import type { TraceQuery, TraceDetail, TraceSummary } from "../trace/api.js";
import WebSocket from "ws";
import type {
  FactoryEvent,
  FactoryPresetSummary,
  FactorySummary,
  PipelineConfig,
  PipelineSummary,
  ProjectConfig,
  ProjectSummary,
  ReasoningEffort,
  RunStatus,
  SessionDetail,
  SessionSummary,
  SharedAgentPoolConfig,
  SpecSummary,
  WorkOrder,
} from "../types.js";
import type {
  ApproveSessionOptions,
  CreateWorkOrderInput,
  ResumeSessionOptions,
  SanitizedFactoryConfigView,
  StartSessionOptions,
  VerifyRevisionSessionOptions,
  StartSessionResult,
  UpsertProjectInput,
} from "./kernel.js";
import type { CreateManagedFactoryInput, RegisterFactoryInput } from "./registry.js";

export interface RemoteFactoryClientOptions {
  baseUrl: string;
  token?: string;
}

export class RemoteFactoryClient {
  private readonly baseUrl: string;
  private readonly token?: string;

  constructor(opts: RemoteFactoryClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.token = opts.token;
  }

  private async request<T>(method: string, pathname: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {};
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    const resp = await fetch(`${this.baseUrl}${pathname}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await resp.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { raw: text };
    }
    if (!resp.ok) {
      const msg =
        typeof parsed === "object" && parsed !== null && "error" in parsed
          ? String((parsed as { error: unknown }).error)
          : `HTTP ${resp.status}: ${text.slice(0, 200)}`;
      throw new Error(msg);
    }
    return parsed as T;
  }

  health() {
    return this.request<Record<string, unknown>>("GET", "/api/v1/health");
  }

  readonly agentPool = {
    get: () =>
      this.request<{
        exists: boolean;
        poolPath: string;
        pool: SharedAgentPoolConfig | null;
        rawYaml: string;
      }>("GET", "/api/v1/agent-pool"),
    save: (pool: SharedAgentPoolConfig) =>
      this.request<{ poolPath: string; pool: SharedAgentPoolConfig }>(
        "PUT",
        "/api/v1/agent-pool",
        pool
      ),
  };

  readonly presets = {
    list: () => this.request<{ presets: FactoryPresetSummary[] }>("GET", "/api/v1/presets"),
  };

  readonly factories = {
    list: () =>
      this.request<{ defaultFactoryId: string | null; factories: FactorySummary[] }>(
        "GET",
        "/api/v1/factories"
      ),
    get: (factoryId: string) =>
      this.request<FactorySummary>("GET", `/api/v1/factories/${encodeURIComponent(factoryId)}`),
    create: (input: CreateManagedFactoryInput) =>
      this.request<FactorySummary>("POST", "/api/v1/factories/create", input),
    setDefault: (factoryId: string) =>
      this.request<FactorySummary>(
        "POST",
        `/api/v1/factories/${encodeURIComponent(factoryId)}/default`,
        {}
      ),
    register: (input: RegisterFactoryInput) =>
      this.request<FactorySummary>("POST", "/api/v1/factories", input),
    unregister: (factoryId: string) =>
      this.request<{ removed: boolean }>(
        "DELETE",
        `/api/v1/factories/${encodeURIComponent(factoryId)}`
      ),
    getConfig: (factoryId: string) =>
      this.request<SanitizedFactoryConfigView>(
        "GET",
        `/api/v1/factories/${encodeURIComponent(factoryId)}/config`
      ),
    listSpecs: (factoryId: string) =>
      this.request<{ specs: SpecSummary[] }>(
        "GET",
        `/api/v1/factories/${encodeURIComponent(factoryId)}/specs`
      ),
    createSpec: (factoryId: string, input: CreateWorkOrderInput) =>
      this.request<{ factoryId: string; specPath: string; spec: WorkOrder }>(
        "POST",
        `/api/v1/factories/${encodeURIComponent(factoryId)}/specs`,
        input
      ),
    discoverAgents: (factoryId: string, probeRemote = false) =>
      this.request<Record<string, unknown>>(
        "GET",
        `/api/v1/factories/${encodeURIComponent(factoryId)}/agents${probeRemote ? "?probe=1" : ""}`
      ),
    compileRole: (
      factoryId: string,
      roleName: string,
      opts?: { target?: string; stage?: string; model?: string; reasoningEffort?: ReasoningEffort }
    ) =>
      this.request<Record<string, unknown>>(
        "POST",
        `/api/v1/factories/${encodeURIComponent(factoryId)}/roles/${encodeURIComponent(roleName)}/compile`,
        opts ?? {}
      ),
    doctor: (factoryId: string, live = false) =>
      this.request<Record<string, unknown>>(
        "GET",
        `/api/v1/factories/${encodeURIComponent(factoryId)}/doctor${live ? "?live=1" : ""}`
      ),
  };

  readonly projects = {
    list: (factoryId: string) =>
      this.request<{ factoryId: string; projects: ProjectSummary[] }>(
        "GET",
        `/api/v1/factories/${encodeURIComponent(factoryId)}/projects`
      ),
    get: (factoryId: string, projectId: string) =>
      this.request<{ summary: ProjectSummary; config: ProjectConfig; rawYaml: string }>(
        "GET",
        `/api/v1/factories/${encodeURIComponent(factoryId)}/projects/${encodeURIComponent(projectId)}`
      ),
    upsert: (factoryId: string, input: UpsertProjectInput) =>
      this.request<ProjectSummary>(
        "POST",
        `/api/v1/factories/${encodeURIComponent(factoryId)}/projects`,
        input
      ),
    remove: (factoryId: string, projectId: string) =>
      this.request<{ removed: boolean; projectId: string }>(
        "DELETE",
        `/api/v1/factories/${encodeURIComponent(factoryId)}/projects/${encodeURIComponent(projectId)}`
      ),
  };

  readonly pipelines = {
    list: (factoryId: string) =>
      this.request<{ factoryId: string; pipelines: PipelineSummary[] }>(
        "GET",
        `/api/v1/factories/${encodeURIComponent(factoryId)}/pipelines`
      ),
    get: (factoryId: string, pipelineId: string) =>
      this.request<{ summary: PipelineSummary; config: PipelineConfig; rawYaml: string }>(
        "GET",
        `/api/v1/factories/${encodeURIComponent(factoryId)}/pipelines/${encodeURIComponent(pipelineId)}`
      ),
  };

  private tracePath(query: TraceQuery, runId?: string, replay = false) {
    const { factoryId } = query;
    const valid = (id: string) => typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id);
    if (!valid(factoryId) || (runId !== undefined && !valid(runId))) throw new Error("Invalid trace scope");
    const params = new URLSearchParams();
    for (const field of ["projectId", "afterSeq", "atSeq", "limit", "offset", "q", "status", "from", "to"] as const) {
      if (query[field] !== undefined) params.set(field, String(query[field]));
    }
    const base = "/api/v1/factories/" + encodeURIComponent(factoryId) + "/traces";
    const suffix = runId ? "/" + encodeURIComponent(runId) + (replay ? "/replay" : "") : "";
    return base + suffix + (params.size ? "?" + params.toString() : "");
  }

  readonly traces = {
    list: async (query: TraceQuery) =>
      (await this.request<{ traces: TraceSummary[] }>("GET", this.tracePath(query))).traces,
    get: (runId: string, query: TraceQuery) =>
      this.request<TraceDetail>("GET", this.tracePath(query, runId)),
    replay: (runId: string, query: TraceQuery) =>
      this.request<TraceDetail>("GET", this.tracePath(query, runId, true)),
  };

  readonly recovery = {
    reconcileRun: (sessionId: string, factoryId: string, opts?: { dryRun?: boolean; expectedSnapshot?: string }) =>
      this.request<import("../runtime/recovery.js").ReconcileRunResult>(
        "POST", `/api/v1/sessions/${encodeURIComponent(sessionId)}/reconcile`, { ...opts, factoryId }),
  };

  readonly sessions = {
    list: (filter?: {
      factoryId?: string;
      projectId?: string;
      status?: RunStatus;
      limit?: number;
    }) => {
      const qs = new URLSearchParams();
      if (filter?.factoryId) qs.set("factoryId", filter.factoryId);
      if (filter?.projectId) qs.set("projectId", filter.projectId);
      if (filter?.status) qs.set("status", filter.status);
      if (filter?.limit) qs.set("limit", String(filter.limit));
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      return this.request<{ sessions: SessionSummary[] }>("GET", `/api/v1/sessions${suffix}`);
    },
    get: (sessionId: string) =>
      this.request<SessionDetail>("GET", `/api/v1/sessions/${encodeURIComponent(sessionId)}`),
    getEvents: (sessionId: string, afterSeq = 0) =>
      this.request<{ events: FactoryEvent[] }>(
        "GET",
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/events?afterSeq=${afterSeq}`
      ),
    readLog: (sessionId: string, logName: string) =>
      this.request<{ name: string; content: string }>(
        "GET",
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/logs/${encodeURIComponent(logName)}`
      ),
    start: (factoryId: string, opts: Omit<StartSessionOptions, "factoryId">) =>
      this.request<StartSessionResult>(
        "POST",
        `/api/v1/factories/${encodeURIComponent(factoryId)}/sessions`,
        opts
      ),
    verifyRevision: (factoryId: string, opts: Omit<VerifyRevisionSessionOptions, "factoryId">) =>
      this.request<StartSessionResult>(
        "POST",
        `/api/v1/factories/${encodeURIComponent(factoryId)}/verify-revision`,
        opts
      ),
    resume: (sessionId: string, opts?: ResumeSessionOptions) =>
      this.request<StartSessionResult>(
        "POST",
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/resume`,
        opts ?? {}
      ),
    approve: (sessionId: string, opts: ApproveSessionOptions) =>
      this.request<StartSessionResult>(
        "POST",
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/approve`,
        opts
      ),
    cancel: (sessionId: string, factoryId?: string) =>
      this.request<{ sessionId: string; cancelled: boolean; reason?: "owner_unconfirmed" }>(
        "POST",
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/cancel`,
        { factoryId }
      ),
  };

  subscribe(
    filter: { factoryId?: string; sessionId?: string },
    onEvent: (evt: FactoryEvent) => void,
    onError?: (err: Error) => void,
    onOpen?: () => void
  ): () => void {
    const wsUrl = this.baseUrl.replace(/^http/i, "ws") + "/api/v1/ws";
    const ws = this.token
      ? new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${this.token}` } })
      : new WebSocket(wsUrl);
    ws.on("open", () => {
      onOpen?.();
      ws.send(JSON.stringify({ type: "subscribe", ...filter }));
    });
    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString("utf8")) as { type?: string; event?: FactoryEvent };
        if (msg.type === "event" && msg.event) {
          onEvent(msg.event);
        }
      } catch {
        // ignore non-event frames
      }
    });
    ws.on("error", (err) => {
      onError?.(err instanceof Error ? err : new Error(String(err)));
    });
    return () => {
      try {
        ws.close();
      } catch {
        // ignore
      }
    };
  }
}

export function createRemoteFactoryClient(opts: RemoteFactoryClientOptions): RemoteFactoryClient {
  return new RemoteFactoryClient(opts);
}
