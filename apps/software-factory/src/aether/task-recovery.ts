import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AetherHubConfig } from "../types.js";
import {
  agentRpcPath, extractTextFromA2aTask, descriptorBinding, loadAetherHubDescriptor, taskControl, type A2aTask,
} from "./hub-client.js";

export interface AetherTaskRecoveryRequest {
  runId: string;
  /** The opaque task:<sha256> from onNativeStatus, never a host handle. */
  taskId: string;
  agentId: string;
  peer?: string;
  hub?: AetherHubConfig;
  action?: "inspect" | "cancel";
}

export interface AetherTaskRecoveryResult {
  state: "unconfirmed" | "completed" | "failed" | "cancel_confirmed";
  hostState?: A2aTask["status"]["state"];
  /** This invocation claimed and attempted cancellation. Does not attest to delivery. */
  cancelRequested: boolean;
  reason?: string;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function location(req: AetherTaskRecoveryRequest) {
  const { descriptor, descriptorPath } = loadAetherHubDescriptor(req.hub);
  if (!descriptor?.endpoint_id?.trim() || !req.runId?.trim() || !req.agentId?.trim() ||
      !/^task:[a-f0-9]{64}$/.test(req.taskId)) return;
  const base = descriptor.base_url.replace(/\/+$/, "");
  const route = agentRpcPath(req.agentId, req.peer);
  const caller = req.hub?.callerAgent ?? "software-factory";
  const binding = descriptorBinding(descriptor);
  const directory = path.join(path.dirname(fs.realpathSync(descriptorPath)), ".software-factory-recovery");
  const identity = JSON.stringify(["a2a-v1", binding, route, caller, req.runId, req.taskId]);
  const key = createHmac("sha256", descriptor.auth_token).update(identity).digest();
  const file = path.join(directory, digest(identity));
  return { descriptor, binding, base, route, caller, directory, key, file };
}

// Never remove a claim after a timeout or crash. A lost response must not repeat a write.
function claim(file: string): boolean {
  try {
    fs.writeFileSync(file + ".cancel", "", { flag: "wx", mode: 0o600, flush: true });
    return true;
  } catch {
    return false;
  }
}

/** @internal Only called on first observation from a live, bound submission. */
export function rememberAetherTask(
  req: Omit<AetherTaskRecoveryRequest, "taskId" | "action">,
  id: string, binding: string, excluded: string[]
): (() => boolean) | undefined {
  try {
    const loc = location({ ...req, taskId: "task:" + digest(id) });
    if (!loc || loc.binding !== binding) return;
    for (const root of excluded) {
      const rel = path.relative(fs.realpathSync(root), loc.directory);
      if (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep)) return;
    }
    fs.mkdirSync(loc.directory, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(loc.directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (process.platform !== "win32" && (stat.mode & 0o077))) return;
    // On Windows inherit the descriptor directory ACL. Also encrypt and authenticate the handle.
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", loc.key, iv);
    const body = Buffer.concat([cipher.update(id, "utf8"), cipher.final()]);
    if (!fs.existsSync(loc.file)) {
      fs.writeFileSync(loc.file, Buffer.concat([iv, cipher.getAuthTag(), body]),
        { flag: "wx", mode: 0o600, flush: true });
    }
    return () => claim(loc.file);
  } catch {
    // If the record already exists, avoid racing another owner's cancellation.
    return () => false;
  }
}

/** Read only unless explicitly asked to cancel a still-active, previously observed task. */
export async function recoverAetherTask(req: AetherTaskRecoveryRequest): Promise<AetherTaskRecoveryResult> {
  return readBoundTask(req);
}

// Internal only. Do not expose raw Hub responses or user prompts to status callers.
export async function readCompletedPatch(req: Omit<AetherTaskRecoveryRequest, "action">) {
  let text: string | undefined;
  const result = await readBoundTask({ ...req, action: "inspect" }, task => {
    if (task.status.state === "completed") text = extractTextFromA2aTask({ ...task, history: undefined });
  });
  return result.state === "completed" && text?.trim() ? text : undefined;
}

async function readBoundTask(req: AetherTaskRecoveryRequest, onRead?: (task: A2aTask) => void): Promise<AetherTaskRecoveryResult> {
  let cancelRequested = false;
  const unknown = (reason: string): AetherTaskRecoveryResult => ({ state: "unconfirmed", cancelRequested, reason });
  try {
    const loc = location(req);
    if (!loc || !fs.lstatSync(loc.directory).isDirectory() || !fs.lstatSync(loc.file).isFile()) {
      return unknown("binding_unavailable");
    }
    const bytes = fs.readFileSync(loc.file);
    const cipher = createDecipheriv("aes-256-gcm", loc.key, bytes.subarray(0, 12));
    cipher.setAuthTag(bytes.subarray(12, 28));
    const id = Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString("utf8");
    if ("task:" + digest(id) !== req.taskId) return unknown("binding_unavailable");
    const response = await fetch(loc.base + "/health", { redirect: "error", signal: AbortSignal.timeout(1500) });
    const health = await response.json() as { ok?: boolean; endpoint_id?: string };
    if (!response.ok || health.ok !== true || health.endpoint_id !== loc.descriptor.endpoint_id) {
      return unknown("endpoint_mismatch");
    }
    const control = taskControl(loc.base + loc.route, {
      Authorization: "Bearer " + loc.descriptor.auth_token, "Content-Type": "application/json",
      "X-Aether-Caller-Agent": loc.caller, "X-Aether-Trace-Id": req.runId,
    }, onRead);
    let hostState = await control("tasks/get", id);
    if (req.action === "cancel" &&
        (hostState === "working" || hostState === "submitted" || hostState === "input-required") &&
        claim(loc.file)) {
      cancelRequested = true;
      await control("tasks/cancel", id);
      hostState = await control("tasks/get", id);
    }
    switch (hostState) {
      case "completed": case "failed": return { state: hostState, hostState, cancelRequested };
      case "canceled": return { state: "cancel_confirmed", hostState, cancelRequested };
      case "working": case "submitted": case "input-required":
        return { state: "unconfirmed", hostState, cancelRequested };
      default: return unknown("readback_unavailable");
    }
  } catch {
    return unknown("binding_unavailable");
  }
}
