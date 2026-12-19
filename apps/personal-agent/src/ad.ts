import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface AdTarget {
  agentId: string;
  taskId: string;
  /** Use an endpoint ID, never a mutable saved-host label. */
  peer?: string;
}

const states = ["submitted", "working", "input-required", "completed", "failed", "canceled"] as const;
export type AdObservation =
  | { state: typeof states[number] }
  | { state: "unknown"; reason: "invalid_target" | "hub_unavailable" | "transport_error"
      | "task_missing" | "rpc_error" | "invalid_receipt" | "target_mismatch" };

function defaultDescriptorPath(): string {
  const dir = process.env.AETHER_CONFIG_DIR?.trim();
  if (dir) return join(dir, "agent-hub.json");
  if (process.platform === "win32") {
    return join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "AetherDesk", "agent-hub.json");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "AetherDesk", "agent-hub.json");
  }
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "aether-desk", "agent-hub.json");
}

const isEndpoint = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/i.test(v);
const isId = (v: unknown): v is string => typeof v === "string" && /^[a-z0-9_-][a-z0-9_.-]{0,255}$/i.test(v);

export function isAdTarget(target: AdTarget): boolean {
  return isId(target?.taskId) && isId(target.agentId)
    && (target.peer === undefined || target.peer === "local" || isEndpoint(target.peer));
}

async function loadHub(path: string) {
  try {
    const { base_url, auth_token, endpoint_id } = JSON.parse(await readFile(path, "utf8"));
    // The AD gateway binds IPv4 loopback only. Never send its token to a configurable origin.
    if (typeof base_url === "string" && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(base_url)
        && typeof auth_token === "string" && /^[!-~]+$/.test(auth_token) && isEndpoint(endpoint_id)) {
      return { origin: new URL(base_url).origin, token: auth_token, endpoint: endpoint_id };
    }
  } catch {
    // A stopped Hub or malformed descriptor has no usable identity.
  }
}

/** Observe one existing AD task. Even completed only describes the remote process. */
export async function readAdTask(
  target: AdTarget,
  options: { descriptorPath?: string; fetch?: typeof fetch } = {},
): Promise<AdObservation> {
  if (!isAdTarget(target)) return { state: "unknown", reason: "invalid_target" };
  const { taskId, agentId, peer = "local" } = target;
  const hub = await loadHub(options.descriptorPath ?? defaultDescriptorPath());
  if (!hub) return { state: "unknown", reason: "hub_unavailable" };

  const endpoint = (peer === "local" ? hub.endpoint : peer).toLowerCase();
  const route = peer === "local" ? "local" : "peers/" + endpoint;
  const id = "pa-" + randomUUID();
  try {
    const response = await (options.fetch ?? fetch)(`${hub.origin}/a2a/${route}/${agentId}/rpc`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: {
        Authorization: "Bearer " + hub.token,
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Aether-Caller-Agent": "personal-agent",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tasks/get", params: { id: taskId } }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { state: "unknown", reason: "transport_error" };
    }
    const rpc = await response.json();
    if (rpc?.jsonrpc !== "2.0" || rpc.id !== id || ("error" in rpc) === ("result" in rpc)) {
      return { state: "unknown", reason: "invalid_receipt" };
    }
    if ("error" in rpc) {
      if (!Number.isInteger(rpc.error?.code) || typeof rpc.error.message !== "string") {
        return { state: "unknown", reason: "invalid_receipt" };
      }
      return { state: "unknown", reason: rpc.error.code === -32002 ? "task_missing" : "rpc_error" };
    }
    // AD indexes tasks across all agents by task ID. The request route alone is insufficient.
    const task = rpc.result;
    if (task?.id !== taskId || task.metadata?.agentId !== agentId || task.metadata.endpointId !== endpoint) {
      return { state: "unknown", reason: "target_mismatch" };
    }
    const state = states.find(s => s === task.status?.state);
    return state ? { state } : { state: "unknown", reason: "invalid_receipt" };
  } catch (error) {
    return { state: "unknown", reason: error instanceof SyntaxError ? "invalid_receipt" : "transport_error" };
  }
}
