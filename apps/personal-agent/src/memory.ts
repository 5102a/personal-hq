// Trusted local host adapter. Grant management remains with the AgentOS operator.
import { spawnSync } from "node:child_process";
import { isAbsolute } from "node:path";
import type { FactoryRole } from "../../software-factory/dist/src/kernel/index.js";
import { projectBinding, type HostProfile } from "./agentos.ts";
import { check } from "./store.ts";

export type RecallAction =
  | { op: "search"; query: string; deep?: boolean; allow_fallback?: boolean }
  | { op: "propose"; source: string; text: string; previous?: string }
  | { op: "resolve"; id: string }
  | { op: "status" };
export type ReviewAction =
  | { op: "pending" }
  | { op: "review"; id: string; accept: boolean; shared?: boolean; remote?: boolean }
  | { op: "forget"; id: string };

type Action = RecallAction | ReviewAction;
type Row = Record<string, unknown>;

function object(x: unknown): x is Row {
  return !!x && typeof x === "object" && !Array.isArray(x);
}

function exact(row: Row, ...keys: string[]) {
  return Object.keys(row).length === keys.length && keys.every(k => Object.hasOwn(row, k));
}

function identifier(x: unknown) {
  return typeof x === "string" && /^[a-f0-9]{32}$/.test(x);
}

function name(x: unknown) {
  return typeof x === "string" && /^[\p{Alphabetic}\p{N}_][\p{Alphabetic}\p{N}_.+-]{0,79}$/u.test(x);
}

function revision(x: unknown) {
  return typeof x === "number" && Number.isSafeInteger(x) && x >= 1;
}

function note(x: unknown): x is Row {
  return object(x) && identifier(x.id) && name(x.source) && revision(x.revision) &&
    typeof x.text === "string" && !!x.text.trim() && !x.text.includes("\0") && Buffer.byteLength(x.text) <= 4096;
}

function hit(x: unknown, scored: boolean) {
  if (!note(x) || typeof x.created !== "string" || !Number.isFinite(Date.parse(x.created)) ||
      new Date(x.created).toISOString() !== x.created) return false;
  const keys = ["id", "source", "revision", "text", "created"];
  if (!scored) return exact(x, ...keys);
  return exact(x, ...keys, "hop", "score") && (x.hop === 0 || x.hop === 1) &&
    typeof x.score === "number" && x.score >= 0.5 && x.score <= 1;
}

const fallbackReasons = new Set(["scorer_missing", "unsafe_scorer", "scorer_unavailable",
  "scoring_failed", "scoring_timeout", "score_shape", "score_count", "score_range",
  "invalid_json", "io_error", "state_error", "filesystem_refused"]);

function validData(action: Action, row: Row): boolean {
  switch (action.op) {
    case "propose":
      return exact(row, "id", "revision", "status") && identifier(row.id) &&
        revision(row.revision) && row.status === "pending";
    case "status":
      return exact(row, "active", "can_propose", "can_score") && (row.active === 0 || revision(row.active)) &&
        typeof row.can_propose === "boolean" && typeof row.can_score === "boolean";
    case "pending":
      return exact(row, "pending") && Array.isArray(row.pending) && row.pending.length <= 50 &&
        row.pending.every(x => note(x) && exact(x, "id", "source", "revision", "task", "app", "text") &&
          name(x.task) && name(x.app));
    case "review":
      return exact(row, "id", "accepted") && identifier(row.id) && row.id === action.id &&
        typeof row.accepted === "boolean" && row.accepted === action.accept;
    case "forget":
      return exact(row, "forgotten") && row.forgotten === true;
    case "resolve":
      return hit(row, false) && row.id === action.id;
    case "search": {
      const { mode, calls, hits, reason } = row;
      if (!Array.isArray(hits) || hits.length > 5 || !hits.every(x => hit(x, mode === "deep"))) return false;
      if (mode === "local_fallback") {
        return exact(row, "mode", "calls", "hits", "reason") && action.deep === true &&
          action.allow_fallback === true && (calls === 1 || calls === 2) &&
          typeof reason === "string" && fallbackReasons.has(reason);
      }
      if (!exact(row, "mode", "calls", "hits")) return false;
      if (!action.deep) return mode === "local" && calls === 0;
      return mode === "deep" && ((calls === 0 && !hits.length) || calls === 1 || calls === 2) &&
        hits.every(x => x.hop === 0 || calls === 2);
    }
  }
}

function parse(raw: string): unknown {
  try { return JSON.parse(raw); }
  catch { return undefined; }
}

// The current v1 CLI prints the action object directly. An envelope must be complete.
export function memoryResponse(action: Action, result: {
  status: number | null; stdout: string; stderr: string; error?: Error;
}): Row {
  if (result.error || result.status === null) throw new Error("memory_unavailable");
  if (result.status !== 0) {
    const failure = parse(result.stderr);
    if (object(failure) && exact(failure, "error")) {
      switch (failure.error) {
        case "memory_read_denied": throw new Error("memory_read_denied");
        case "remote_scorer_disabled": throw new Error("remote_scorer_disabled");
        case "external_scoring_denied": throw new Error("external_scoring_denied");
        case "memory_missing": throw new Error("memory_missing");
        case "memory_unavailable": case "io_error": case "state_error": throw new Error("memory_unavailable");
        case "memory_invalid_response": case "memory_version": case "invalid_json":
          throw new Error("memory_invalid_response");
      }
    }
    throw new Error("memory_denied");
  }
  const reply = parse(result.stdout);
  check(object(reply), "memory_invalid_response");
  let data = reply;
  if (Object.hasOwn(reply, "version") || Object.hasOwn(reply, "data")) {
    check(exact(reply, "version", "data") && reply.version === 1 && object(reply.data), "memory_invalid_response");
    data = reply.data;
  }
  check(validData(action, data), "memory_invalid_response");
  return data;
}

function snapshot<T extends Action>(action: T): T {
  let safe: unknown;
  try { safe = JSON.parse(JSON.stringify(action)); }
  catch { throw new Error("memory_operation_denied"); }
  check(object(safe), "memory_operation_denied");
  return safe as T;
}

type Host = Pick<HostProfile, "app" | "binary" | "home" | "projects" | "factoryHome">;
function invoke(host: Host, catalog: string, project: string, role: FactoryRole, task: string,
    action: RecallAction | ReviewAction, admin: boolean) {
  let route;
  try { route = projectBinding(catalog, host.factoryHome, project, role); }
  catch { throw new Error("memory_binding_changed"); }
  const { p, binding } = route;
  const target = Object.hasOwn(host.projects, project) && host.projects[project];
  check(target && binding.space === target.space && binding.app === host.app &&
    binding.binary === host.binary && binding.home === host.home && isAbsolute(host.binary) &&
    (!host.home || isAbsolute(host.home)), "memory_binding_changed");
  const args = [...(host.home ? ["--home", host.home] : []), admin ? "memory-admin" : "memory"];
  const input = JSON.stringify({ version: 1, app: host.app, space: target.space, cwd: p.repo, role, task, action });
  check(Buffer.byteLength(input) <= 16384, "memory_input_too_large");
  let result;
  try {
    result = spawnSync(host.binary, args, { input, cwd: p.repo, encoding: "utf8",
      timeout: 60000, maxBuffer: 1048576, shell: false, windowsHide: true });
  } catch {
    throw new Error("memory_unavailable");
  }
  return { project, factoryId: p.factoryId, role, task, data: memoryResponse(action, result) };
}

// The host sets project, role and task from the active work order. Never pass a
// user-controlled profile or return evidence as executable shell instructions.
export function projectMemory(host: Host, catalog: string, project: string, role: FactoryRole,
    task: string, action: RecallAction) {
  // Serialize once before checking policy, rejecting runtime objects that can change on serialization.
  const safe = snapshot(action);
  check(["status", "search", "resolve", "propose"].includes(safe.op), "memory_operation_denied");
  check(role !== "reviewer" || safe.op !== "search" || !safe.deep, "review_offline");
  return invoke(host, catalog, project, role, task, safe, false);
}

// Expose only to the operator, never to factory workers or model tools.
export function reviewMemory(host: Host, catalog: string, project: string, action: ReviewAction) {
  const safe = snapshot(action);
  check(["pending", "review", "forget"].includes(safe.op), "memory_operation_denied");
  return invoke(host, catalog, project, "planner", "memory-review", safe, true);
}
