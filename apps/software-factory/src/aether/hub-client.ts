import { createHash } from "node:crypto";
import { withTimeout } from "../exec/deadline.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AetherHubConfig } from "../types.js";

export interface AetherHubDescriptor {
  pid: number;
  bind_addr: string;
  base_url: string;
  auth_token: string;
  endpoint_id: string;
  device_name: string;
  app_version: string;
}

export interface AetherAgentSummary {
  id: string;
  name: string;
  description: string;
  adapter: string;
  skills: string[];
  streaming: boolean;
  auto_wake: boolean;
  available: boolean;
  model: string;
}

export interface AetherRemotePeer {
  peer_id: string;
  peer_label: string;
  discovery_enabled: boolean;
  online: boolean;
  agents: AetherAgentSummary[];
  error?: string | null;
}

export interface AetherAgentsCatalog {
  device_name: string;
  endpoint_id: string;
  gateway_url: string;
  local_agents: AetherAgentSummary[];
  remote_peers: AetherRemotePeer[];
}

export interface A2aPart {
  kind?: "text" | "data" | "file";
  type?: "text" | "data" | "file";
  text?: string;
  data?: unknown;
  file?: {
    name?: string;
    mimeType?: string;
    bytes?: string;
    uri?: string;
  };
  metadata?: unknown;
}

export interface A2aMessage {
  role: "user" | "agent";
  parts: A2aPart[];
  messageId?: string;
  contextId?: string;
  taskId?: string;
  metadata?: Record<string, unknown>;
}

export interface A2aArtifact {
  artifactId: string;
  name?: string;
  description?: string;
  parts: A2aPart[];
  metadata?: Record<string, unknown>;
}

export interface A2aTask {
  id: string;
  contextId: string;
  status: {
    state: "submitted" | "working" | "input-required" | "completed" | "failed" | "canceled";
    message?: A2aMessage;
    timestamp: string;
  };
  artifacts?: A2aArtifact[];
  history?: A2aMessage[];
  metadata?: Record<string, unknown>;
}

export type A2aTaskControl = (method: "tasks/get" | "tasks/cancel", id: string) =>
  Promise<A2aTask["status"]["state"] | undefined>;

// Bind follow-up calls to the exact Hub and peer used for this dispatch.
// Each call has its own deadline, independent of the aborted submit signal.
export function taskControl(url: string, headers: Record<string, string>, onRead?: (task: A2aTask) => void): A2aTaskControl {
  return async (method, id) => {
    const rpcId = "sf-" + crypto.randomUUID();
    try {
      const response = await fetch(url, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(1500),
        headers: { ...headers, Accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method, params: { id } }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return undefined;
      }
      const rpc = await response.json() as A2aJsonRpcResponse;
      const task = rpc.result as A2aTask | undefined;
      if (rpc.jsonrpc === "2.0" && rpc.id === rpcId && !rpc.error && task?.id === id) {
        if (method === "tasks/get") onRead?.(task);
        return task.status?.state;
      }
    } catch {
      // A lost or malformed control receipt never authorizes resubmission.
    }
    return undefined;
  };
}

export function descriptorBinding(descriptor: AetherHubDescriptor): string {
  return createHash("sha256").update(JSON.stringify([
    descriptor.endpoint_id, descriptor.base_url, descriptor.auth_token,
  ])).digest("hex");
}

export function agentRpcPath(agentId: string, peer?: string): string {
  return !peer || peer === "local"
    ? `/a2a/local/${encodeURIComponent(agentId)}/rpc`
    : `/a2a/peers/${encodeURIComponent(peer)}/${encodeURIComponent(agentId)}/rpc`;
}

interface A2aObservations {
  signal?: AbortSignal;
  onDispatch?: (method: "stream" | "send", control: A2aTaskControl, binding: string) => void;
  onTask?: (taskId?: string, state?: A2aTask["status"]["state"], timestamp?: string) => void;
}

export class AetherHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

// A contradictory receipt takes precedence over HTTP method negotiation.
// An error response containing task evidence is never proof of non-dispatch.
function hasTaskEvidence(body: string): boolean {
  try {
    const value = JSON.parse(body);
    return value?.result != null || value?.taskId != null || value?.status?.state != null;
  } catch {
    return false;
  }
}

export interface A2aJsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: A2aTask | Record<string, unknown>;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export function resolveAetherDescriptorPath(cfg?: AetherHubConfig): string {
  if (cfg?.descriptorPath && cfg.descriptorPath.trim()) {
    return path.resolve(cfg.descriptorPath);
  }
  const envDir = process.env.AETHER_CONFIG_DIR?.trim();
  if (envDir) {
    return path.join(envDir, "agent-hub.json");
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "AetherDesk", "agent-hub.json");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "AetherDesk", "agent-hub.json");
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(xdg, "aether-desk", "agent-hub.json");
}

export function loadAetherHubDescriptor(cfg?: AetherHubConfig): {
  descriptorPath: string;
  descriptor: AetherHubDescriptor | null;
} {
  const descriptorPath = resolveAetherDescriptorPath(cfg);
  if (!fs.existsSync(descriptorPath)) {
    return { descriptorPath, descriptor: null };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(descriptorPath, "utf8")) as AetherHubDescriptor;
    if (!parsed.base_url || !parsed.auth_token) {
      return { descriptorPath, descriptor: null };
    }
    return { descriptorPath, descriptor: parsed };
  } catch {
    return { descriptorPath, descriptor: null };
  }
}

export function extractTextFromA2aTask(task: A2aTask): string {
  const chunks: string[] = [];
  const collectParts = (parts?: A2aPart[]) => {
    if (!parts) return;
    for (const part of parts) {
      const kind = part.kind ?? part.type;
      if (kind === "text" && typeof part.text === "string" && part.text.trim()) {
        chunks.push(part.text);
      } else if (kind === "data" && part.data !== undefined) {
        chunks.push(JSON.stringify(part.data, null, 2));
      }
    }
  };

  if (task.artifacts && task.artifacts.length > 0) {
    for (const art of task.artifacts) {
      collectParts(art.parts);
    }
  }
  if (chunks.length === 0 && task.status?.message) {
    collectParts(task.status.message.parts);
  }
  if (chunks.length === 0 && task.history) {
    for (let i = task.history.length - 1; i >= 0; i--) {
      const msg = task.history[i];
      if (msg?.role === "agent") {
        collectParts(msg.parts);
        if (chunks.length > 0) break;
      }
    }
  }
  return chunks.join("\n\n");
}

export class AetherHubClient {
  constructor(private readonly cfg?: AetherHubConfig) {}

  private requireDescriptor(): AetherHubDescriptor {
    const { descriptorPath, descriptor } = loadAetherHubDescriptor(this.cfg);
    if (!descriptor) {
      throw new Error(
        `AetherDesk Agent Hub is not running or descriptor not found at '${descriptorPath}'. Start AetherDesk or 'aether-host daemon' first.`
      );
    }
    return descriptor;
  }

  private async requestJson<T>(
    endpointPath: string,
    opts: {
      method?: "GET" | "POST";
      body?: unknown;
      auth?: boolean;
      timeoutSec?: number;
      signal?: AbortSignal;
      headers?: Record<string, string>;
      descriptor?: AetherHubDescriptor;
    } = {}
  ): Promise<T> {
    const desc = opts.descriptor ?? this.requireDescriptor();
    const url = `${desc.base_url.replace(/\/+$/, "")}${endpointPath}`;
    const headers: Record<string, string> = {
      ...(opts.headers ?? {}),
    };
    if (opts.auth !== false) {
      headers.Authorization = `Bearer ${desc.auth_token}`;
    }
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const resp = await fetch(url, {
      method: opts.method ?? "GET",
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: withTimeout(opts.signal, (opts.timeoutSec ?? 15) * 1000),
    });
    if (!resp.ok) {
      const txt = await resp.text();
      if (endpointPath.startsWith("/a2a/") && hasTaskEvidence(txt)) {
        throw new Error("AetherDesk Hub returned conflicting task evidence");
      }
      throw new AetherHttpError(resp.status, `AetherDesk Hub HTTP ${resp.status} on ${endpointPath}: ${txt.slice(0, 300)}`);
    }
    return (await resp.json()) as T;
  }

  async checkHealth(): Promise<{
    online: boolean;
    descriptorPath: string;
    baseUrl?: string;
    deviceName?: string;
    endpointId?: string;
    appVersion?: string;
    error?: string;
  }> {
    const { descriptorPath, descriptor } = loadAetherHubDescriptor(this.cfg);
    if (!descriptor) {
      return { online: false, descriptorPath, error: "agent-hub.json not found" };
    }
    try {
      const data = await this.requestJson<{
        ok: boolean;
        device_name: string;
        endpoint_id: string;
        app_version: string;
      }>("/health", { auth: false, timeoutSec: 4 });
      return {
        online: Boolean(data.ok),
        descriptorPath,
        baseUrl: descriptor.base_url,
        deviceName: data.device_name,
        endpointId: data.endpoint_id,
        appVersion: data.app_version,
      };
    } catch (err) {
      return {
        online: false,
        descriptorPath,
        baseUrl: descriptor.base_url,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async listAgents(): Promise<AetherAgentsCatalog> {
    return this.requestJson<AetherAgentsCatalog>("/hub/v1/agents", { timeoutSec: 8 });
  }

  async discoverPeers(timeoutSec = 25): Promise<AetherRemotePeer[]> {
    return this.requestJson<AetherRemotePeer[]>("/hub/v1/discover", {
      method: "POST",
      body: {},
      timeoutSec,
      headers: {
        "X-Aether-Caller-Agent": this.cfg?.callerAgent ?? "software-factory",
      },
    });
  }

  async sendMessageStream(opts: A2aObservations & {
    peer?: string;
    agentId: string;
    text: string;
    metadata?: Record<string, unknown>;
    traceId?: string;
    timeoutSec?: number;
    onDelta?: (delta: { text: string; state?: string; isFinal: boolean }) => void;
  }): Promise<A2aTask> {
    const desc = this.requireDescriptor();
    const rpcPath = agentRpcPath(opts.agentId, opts.peer);
    const url = `${desc.base_url.replace(/\/+$/, "")}${rpcPath}`;

    const rpcBody = {
      jsonrpc: "2.0",
      id: `sf-${Date.now()}`,
      method: "message/stream",
      params: {
        message: {
          role: "user",
          parts: [{ kind: "text", text: opts.text }],
          metadata: opts.metadata,
        },
      },
    };

    const headers: Record<string, string> = {
      Authorization: `Bearer ${desc.auth_token}`,
      "Content-Type": "application/json",
      Accept: "text/event-stream, application/json",
      "X-Aether-Caller-Agent": this.cfg?.callerAgent ?? "software-factory",
    };
    if (opts.traceId) {
      headers["X-Aether-Trace-Id"] = opts.traceId;
    }

    opts.signal?.throwIfAborted();
    opts.onDispatch?.("stream", taskControl(url, headers), descriptorBinding(desc));
    const resp = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(rpcBody),
      signal: withTimeout(opts.signal, (opts.timeoutSec ?? 600) * 1000),
    });

    if (!resp.ok) {
      const txt = await resp.text();
      if (hasTaskEvidence(txt) || resp.headers.get("content-type")?.includes("text/event-stream")) {
        throw new Error("AetherDesk Hub returned conflicting task evidence");
      }
      if (resp.status === 404 || resp.status === 405 || resp.status === 501) {
        return this.sendMessage(opts);
      }
      throw new AetherHttpError(resp.status, `AetherDesk Hub HTTP ${resp.status} on ${rpcPath}: ${txt.slice(0, 300)}`);
    }

    const contentType = (resp.headers.get("content-type") ?? "").toLowerCase();
    if (!contentType.includes("text/event-stream") || !resp.body) {
      const jsonResp = (await resp.json()) as A2aJsonRpcResponse;
      if (jsonResp.error?.code === -32601 && jsonResp.result == null) {
        return this.sendMessage(opts);
      }
      if (jsonResp.error) {
        throw new Error(
          `AetherDesk A2A RPC error (${opts.peer ?? "local"}:${opts.agentId}) [${jsonResp.error.code}]: ${jsonResp.error.message}`
        );
      }
      const task = jsonResp.result as A2aTask | undefined;
      if (!task || !task.status) {
        throw new Error(`AetherDesk A2A RPC returned malformed result without task status`);
      }
      opts.onTask?.(task.id, task.status.state, task.status.timestamp);
      if (task.status.state === "failed" || task.status.state === "canceled") {
        const detail = extractTextFromA2aTask(task);
        throw new Error(
          `Remote A2A task ${task.id} (${opts.peer ?? "local"}:${opts.agentId}) ended in '${task.status.state}': ${detail.slice(0, 400)}`
        );
      }
      return task;
    }

    // Parse SSE stream frames (`data: <JSON-RPC 2.0 event>\n\n`)
    const reader = resp.body.getReader();
    const decoder = new TextDecoder("utf8");
    let buffer = "";
    let streamedText = "";
    let lastTask: A2aTask | null = null;
    let taskId: string | undefined;
    let contextId = opts.traceId ?? "";
    let finalState: A2aTask["status"]["state"] | undefined;
    let finalMessage: A2aMessage | undefined;
    const collectedArtifacts: A2aArtifact[] = [];

    const extractPartsText = (parts?: A2aPart[]): string => {
      if (!Array.isArray(parts)) return "";
      let out = "";
      for (const p of parts) {
        if (typeof p.text === "string") out += p.text;
      }
      return out;
    };

    const handleSseData = (rawData: string) => {
      const trimmed = rawData.trim();
      if (!trimmed || trimmed === "[DONE]") return;
      let parsed: A2aJsonRpcResponse;
      try {
        parsed = JSON.parse(trimmed) as A2aJsonRpcResponse;
      } catch {
        return;
      }
      if (parsed.error) {
        throw new Error(
          `AetherDesk A2A stream error (${opts.peer ?? "local"}:${opts.agentId}) [${parsed.error.code}]: ${parsed.error.message}`
        );
      }
      const res = parsed.result as Record<string, unknown> | undefined;
      if (!res) return;

      const observedId = res.taskId ?? res.id;
      if (typeof observedId === "string" && observedId) {
        if (taskId && taskId !== observedId) throw new Error("AetherDesk stream changed task ID");
        taskId = observedId;
      }
      if (typeof res.contextId === "string") contextId = res.contextId;

      const kind = typeof res.kind === "string" ? res.kind : undefined;
      const isFinal = Boolean(res.final);
      const statusObj = res.status as A2aTask["status"] | undefined;
      opts.onTask?.(taskId, statusObj?.state, statusObj?.timestamp);
      if (statusObj?.state) {
        finalState = statusObj.state;
      }
      if (statusObj?.message) {
        finalMessage = statusObj.message;
      }
      if (Array.isArray(res.artifacts)) {
        for (const art of res.artifacts as A2aArtifact[]) {
          collectedArtifacts.push(art);
        }
      }
      if (res.artifact && typeof res.artifact === "object") {
        const art = res.artifact as A2aArtifact;
        collectedArtifacts.push(art);
        const artText = extractPartsText(art.parts);
        if (artText) {
          streamedText += artText;
          opts.onDelta?.({ text: artText, state: statusObj?.state, isFinal });
        }
      }

      const statusText = extractPartsText(statusObj?.message?.parts);
      if (kind === "status-update") {
        if (statusText) {
          if (!isFinal && !statusText.startsWith("Waking ")) {
            streamedText += statusText;
          }
          opts.onDelta?.({ text: statusText, state: statusObj?.state, isFinal });
        }
      } else if (statusObj && !kind) {
        // Full A2aTask payload delivered on the stream
        lastTask = res as unknown as A2aTask;
        const fullText = extractTextFromA2aTask(lastTask);
        if (fullText && !streamedText) {
          streamedText = fullText;
          opts.onDelta?.({ text: fullText, state: lastTask.status.state, isFinal: true });
        }
      }
    };

    let currentDataLines: string[] = [];
    const flushFrame = () => {
      if (currentDataLines.length === 0) return;
      const joined = currentDataLines.join("\n");
      currentDataLines = [];
      handleSseData(joined);
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line === "") {
          flushFrame();
        } else if (line.startsWith("data:")) {
          currentDataLines.push(line.slice(5).trimStart());
        }
      }
    }
    if (buffer.startsWith("data:")) {
      currentDataLines.push(buffer.slice(5).trimStart());
    }
    flushFrame();

    // EOF alone is not a completion receipt. Aether can send a status update,
    // a full final task, or both. Never use a stale earlier snapshot as the result.
    if (!finalState) throw new Error("AetherDesk stream ended without task status");
    const finalTextFromMsg = extractPartsText(finalMessage?.parts);
    const mergedText = finalTextFromMsg.trim() ? finalTextFromMsg : streamedText;
    const snapshot: A2aTask | null = lastTask as A2aTask | null;
    const task: A2aTask = snapshot?.status.state === finalState ? snapshot : {
      id: taskId ?? "",
      contextId,
      status: {
        state: finalState,
        timestamp: new Date().toISOString(),
        ...(mergedText
          ? { message: { role: "agent", parts: [{ kind: "text", text: mergedText }] } }
          : finalMessage
            ? { message: finalMessage }
            : {}),
      },
      ...(collectedArtifacts.length > 0 ? { artifacts: collectedArtifacts } : {}),
    };

    if (task.status.state === "failed" || task.status.state === "canceled") {
      const detail = extractTextFromA2aTask(task) || mergedText;
      throw new Error(
        `Remote A2A task ${task.id} (${opts.peer ?? "local"}:${opts.agentId}) ended in '${task.status.state}': ${detail.slice(0, 400)}`
      );
    }
    return task;
  }

  async sendMessage(opts: A2aObservations & {
    peer?: string;
    agentId: string;
    text: string;
    metadata?: Record<string, unknown>;
    traceId?: string;
    timeoutSec?: number;
  }): Promise<A2aTask> {
    const rpcPath = agentRpcPath(opts.agentId, opts.peer);

    const rpcBody = {
      jsonrpc: "2.0",
      id: `sf-${Date.now()}`,
      method: "message/send",
      params: {
        message: {
          role: "user",
          parts: [{ kind: "text", text: opts.text }],
          metadata: opts.metadata,
        },
      },
    };

    const headers: Record<string, string> = {
      "X-Aether-Caller-Agent": this.cfg?.callerAgent ?? "software-factory",
    };
    if (opts.traceId) {
      headers["X-Aether-Trace-Id"] = opts.traceId;
    }

    opts.signal?.throwIfAborted();
    const descriptor = this.requireDescriptor();
    const url = descriptor.base_url.replace(/\/+$/, "") + rpcPath;
    opts.onDispatch?.("send", taskControl(url, {
      ...headers, Authorization: "Bearer " + descriptor.auth_token, "Content-Type": "application/json",
    }), descriptorBinding(descriptor));
    const resp = await this.requestJson<A2aJsonRpcResponse>(rpcPath, {
      descriptor,
      method: "POST",
      body: rpcBody,
      timeoutSec: opts.timeoutSec ?? 600,
      signal: opts.signal,
      headers,
    });

    if (resp.error) {
      throw new Error(
        `AetherDesk A2A RPC error (${opts.peer ?? "local"}:${opts.agentId}) [${resp.error.code}]: ${resp.error.message}`
      );
    }

    const task = resp.result as A2aTask | undefined;
    if (!task || !task.status) {
      throw new Error(`AetherDesk A2A RPC returned malformed result without task status`);
    }
    opts.onTask?.(task.id, task.status.state, task.status.timestamp);
    if (task.status.state === "failed" || task.status.state === "canceled") {
      const detail = extractTextFromA2aTask(task);
      throw new Error(
        `Remote A2A task ${task.id} (${opts.peer ?? "local"}:${opts.agentId}) ended in '${task.status.state}': ${detail.slice(0, 400)}`
      );
    }
    return task;
  }

  async stageArtifact(
    filename: string,
    mimeType: string,
    content: Buffer | string
  ): Promise<{ artifact_id: string; uri: string; blake3_hex: string; size_bytes: number }> {
    const desc = this.requireDescriptor();
    const url = `${desc.base_url.replace(/\/+$/, "")}/hub/v1/artifacts`;
    const bodyBytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${desc.auth_token}`,
        "Content-Type": mimeType,
        "X-Aether-Filename": filename,
      },
      body: new Uint8Array(bodyBytes),
      signal: AbortSignal.timeout(30_000),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => "");
      throw new Error(`Failed staging AetherDesk artifact (${resp.status}): ${txt.slice(0, 300)}`);
    }
    return (await resp.json()) as {
      artifact_id: string;
      uri: string;
      blake3_hex: string;
      size_bytes: number;
    };
  }
}
