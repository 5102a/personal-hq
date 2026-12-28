import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { isAbsolute } from "node:path";
import type { CompiledStage } from "../profiles/compiler.js";
import type { LocalCliProviderConfig } from "../types.js";

export const agencyRoles = { plan: "planner", build: "builder", review: "reviewer" } as const;
export type FactoryRole = typeof agencyRoles[CompiledStage];
export type AgentOsBinding = {
  binary: string;
  home?: string;
  app: string;
  space: string;
  role: FactoryRole;
  candidates: string[];
  required?: string;
};

function identifier(x: unknown): x is string {
  return typeof x === "string" && /^[a-zA-Z0-9_][a-zA-Z0-9_.+-]{0,79}$/.test(x);
}

export function validBinding(x: unknown): x is AgentOsBinding {
  if (!x || typeof x !== "object") return false;
  const b = x as AgentOsBinding;
  return Object.keys(b).every(k => ["binary","home","app","space","role","candidates","required"].includes(k)) &&
    typeof b.binary === "string" && isAbsolute(b.binary) &&
    (b.home === undefined || (typeof b.home === "string" && isAbsolute(b.home))) &&
    identifier(b.app) && identifier(b.space) && Object.values(agencyRoles).includes(b.role) &&
    Array.isArray(b.candidates) && b.candidates.length > 0 && b.candidates.length <= 5 &&
    b.candidates.every(identifier) && new Set(b.candidates).size === b.candidates.length &&
    (b.required === undefined || b.candidates.includes(b.required));
}

export function managedProvider(binding: AgentOsBinding): LocalCliProviderConfig {
  if (!validBinding(binding)) throw new Error("invalid_agentos_binding");
  // Codex patch is a response contract. Only the operator runtime selects and starts a client.
  return { kind: "local-cli", preset: "codex", codexBuildMode: "patch", timeoutSec: 270, agentOs: binding };
}

type Operation = { operation: "plan" | "probe" } | { operation: "run"; tool: string } |
  { operation: "prompt"; prompt: string };

export function agentOsInvocation(b: AgentOsBinding, task: string, attempt: string, cwd: string, op: Operation) {
  if (!validBinding(b) || !isAbsolute(cwd) || !task || !attempt) throw new Error("invalid_agentos_request");
  // The public JS API must reject extra fields even if the caller bypasses TypeScript.
  if (!op || !["plan", "probe", "run", "prompt"].includes(op.operation) ||
      (op.operation === "run" && !identifier(op.tool)) ||
      (op.operation === "prompt" && (typeof op.prompt !== "string" || !op.prompt.trim())) ||
      Object.keys(op).some(k => k !== "operation" &&
        !(op.operation === "run" && k === "tool") && !(op.operation === "prompt" && k === "prompt"))) {
    throw new Error("invalid_agentos_operation");
  }
  const hash = (parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
  const request = hash([b.app, b.space, b.role, task, attempt, op.operation]);
  const args = [...(b.home ? ["--home", b.home] : []), "app-call"];
  if (op.operation === "prompt") args.push("--text");
  const stdin = JSON.stringify({ version: 1, app: b.app, space: b.space, role: b.role,
    candidates: b.candidates, required: b.required, task: identifier(task) ? task : hash([task]), request, cwd, ...op });
  return { command: b.binary, args, stdin, request };
}

// Operator-side preflight, version probe and pinned offline checks. No command strings.
export function checkAgentOs(b: AgentOsBinding, task: string, attempt: string, cwd: string,
  op: Exclude<Operation, { operation: "prompt" }>) {
  if (!op || !["plan", "probe", "run"].includes(op.operation)) throw new Error("invalid_agentos_operation");
  const call = agentOsInvocation(b, task, attempt, cwd, op);
  const result = spawnSync(call.command, call.args, { input: call.stdin, cwd, timeout: 45000,
    encoding: "utf8", maxBuffer: 1048576, shell: false, windowsHide: true });
  if (result.error || result.status !== 0) {
    let reason = "unavailable";
    try {
      const e = JSON.parse(result.stderr);
      if (identifier(e.error)) reason = e.error;
    } catch { /* never echo arbitrary diagnostics */ }
    throw new Error("agentos_" + reason);
  }
  let row;
  try { row = JSON.parse(result.stdout); }
  catch { throw new Error("invalid_agentos_receipt"); }
  if (!row || row.version !== 1 || row.request !== call.request || !b.candidates.includes(row.agent) ||
      (b.required && row.agent !== b.required) || row.status !== (op.operation === "plan" ? "planned" : "ok") ||
      (op.operation !== "plan" && typeof row.run !== "string")) throw new Error("invalid_agentos_receipt");
  return { agent: String(row.agent), status: String(row.status), request: call.request, run: row.run as string | undefined,
    native: row.native === true, replayed: row.replayed === true, childRun: row.child_run as string | undefined };
}
