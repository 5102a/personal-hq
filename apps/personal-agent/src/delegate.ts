import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { check, fields, key, type LocalLink, type Store, type Task } from "./store.ts";
import type { Adapter, Outcome } from "./adapter.ts";

type Resolve = (system: LocalLink["system"]) => Adapter;
const digest = (data: string) => createHash("sha256").update(data).digest("hex");
const terminal = (status: string) => ["completed", "cancelled", "failed"].includes(status);

// The caller supplies the identity. Only the trusted host supplies the allowed action.
export function loadPlan(dir: string, task: Task, system: LocalLink["system"] | "sf", adapter: Pick<Adapter, "validate">) {
  check(isAbsolute(dir) && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/.test(task.id), "plan_unavailable");
  const root = realpathSync.native(dir);
  const file = join(root, task.id + ".json");
  const stat = lstatSync(file);
  check(stat.isFile() && stat.size <= 65536 && stat.nlink === 1 &&
    dirname(realpathSync.native(file)) === root, "plan_unavailable");
  const raw = readFileSync(file, "utf8");
  const value = JSON.parse(raw);
  fields(value, ["taskId", "goalId", "system", "plan"]);
  check(value.taskId === task.id && value.goalId === task.goalId && value.system === system, "plan_mismatch");
  check(value.plan && typeof value.plan === "object" && !Array.isArray(value.plan), "plan_mismatch");
  adapter.validate(value.plan);
  return { plan: value.plan as Record<string, unknown>, planDigest: digest(raw) };
}

function observe(store: Store, task: Task, link: LocalLink, action: string, outcome: Outcome) {
  const pending = link.cancellation && ["paused", "running"].includes(outcome.status);
  const status = pending ? "cancel_requested" : outcome.status;
  const verified = outcome.evidence && Object.keys(outcome.evidence).length;
  if (terminal(status) && !verified) throw Error("missing_evidence");
  return store.update(task, action, {
    status, delegation: { ...link, receipt: verified ? outcome : link.receipt },
    evidence: verified ? [outcome.evidence] : [],
    exception: outcome.exception ?? (pending ? "needs_reconciliation" : undefined),
    observedAt: new Date().toISOString(),
  });
}

export async function delegate(store: Store, input: Record<string, unknown>, dir: string, resolve: Resolve, guard?: () => void,
  syncSf?: (parent: Task) => Promise<Task>): Promise<Task> {
  const { op } = input;
  check(op === "submit" || op === "sync" || op === "cancel");
  fields(input, op === "submit" ? ["op", "id", "system"] : ["op", "id"]);
  const task = store.task(key(input.id));
  store.assertAccess(task.id);
  const prior = task.delegation;
  const system = op === "submit" ? input.system : prior?.system;
  check(system === "acp" || system === "aap");
  check(!prior || ("operationId" in prior && prior.system === system), "scope_mismatch");
  const adapter = resolve(system);
  let prepared;
  try {
    prepared = loadPlan(dir, task, system, adapter);
    check(!prior || prepared.planDigest === prior.planDigest, "plan_mismatch");
  } catch {
    if (!prior || op !== "sync") throw Error("plan_mismatch");
    return observe(store, task, prior, "sync", { status: "paused", exception: "plan_mismatch" });
  }
  const { plan, planDigest } = prepared;
  // Stopping an existing MCP request must not depend on the upstream artifact still being available.
  if (op === "cancel" && system === "aap" && prior && !prior.cancellation && !terminal(task.status)) {
    return store.update(task, "request_cancel", { status: "cancel_requested", delegation: { ...prior, cancellation: true } });
  }
  // One supported substitution, bound to the immutable dependency graph and its verified artifact.
  if (system === "aap" && typeof plan.expected === "string" && plan.expected.includes("{{audioSha256}}")) {
    const sources = store.ancestors(task).filter(p => p.delegation?.system === "acp");
    const parent = sources[0];
    check(sources.length === 1 && parent && (parent.status === "completed" || prior?.cancellation), "dependency_pending");
    store.assertAccess(parent.id);
    // A cancelled operation can only be inspected with its original browser fingerprint.
    const old = parent.delegation?.system === "acp" ? parent.delegation.receipt?.evidence : undefined;
    const hash = (prior?.cancellation ? old : parent.evidence[0] as { audioSha256?: unknown })?.audioSha256;
    check(typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash), "dependency_pending");
    plan.expected = plan.expected.replaceAll("{{audioSha256}}", hash);
    adapter.validate(plan);
  }
  const uncertain: Outcome = { status: "paused", exception: "needs_reconciliation" };
  if (prior) {
    if (op !== "sync" && prior.receipt?.status === "cancelled") return task;
    if (op === "cancel" && !prior.cancellation && !terminal(task.status)) {
      const link: LocalLink = { ...prior, cancellation: true };
      const owner = store.update(task, "request_cancel", { status: "cancel_requested", delegation: link });
      // AAP uses the live MCP stream; its original worker polls this durable request.
      if (!adapter.cancel) return owner;
      const guard = () => store.assertAccess(owner.id);
      let outcome;
      try {
        guard();
        outcome = await adapter.cancel(plan, link.operationId, guard, link.receipt);
      } catch { outcome = uncertain; }
      return observe(store, owner, link, "cancel", outcome);
    }
    // A replay is always a lookup, even after an ambiguous transport failure.
    let result;
    try {
      const previous = prior.cancellation && !prior.receipt ? { status: "cancel_requested" as const } : prior.receipt;
      result = await adapter.inspect(plan, prior.operationId, previous);
    } catch { result = uncertain; }
    return observe(store, task, prior, "sync", result);
  }

  check(op === "submit", "not_delegated");
  const verified = new Map<string, number>();
  for (const parent of store.ancestors(task)) {
    check(parent.status === "completed" &&
      (parent.delegation?.system === "acp" || parent.delegation?.system === "aap" ||
        (parent.delegation?.system === "sf" && syncSf && guard)), "dependency_pending");
    const current = parent.delegation.system === "sf" ? await syncSf!(parent) :
      await delegate(store, { op: "sync", id: parent.id }, dir, resolve);
    check(current.id === parent.id, "scope_mismatch");
    check(current.status === "completed", "dependency_pending");
    verified.set(parent.id, current.version);
  }
  const operationId = "pa-" + digest(JSON.stringify([system, task.goalId, task.id]));
  const link: LocalLink = { system, operationId, planDigest };
  guard?.();
  store.update(task, "reserve", { status: "running", delegation: link }, true, verified);
  const controller = new AbortController();
  const access = () => {
    guard?.();
    store.assertAccess(task.id);
    const current = store.task(task.id).delegation;
    check(current && "operationId" in current && current.system === system && current.operationId === operationId, "scope_mismatch");
    if (current.cancellation) controller.abort();
    controller.signal.throwIfAborted();
  };
  const watcher = setInterval(() => {
    try { access(); } catch { controller.abort(); }
  }, 100);
  let result;
  try {
    access();
    result = await adapter.run(plan, operationId, controller.signal, access);
  } catch { result = uncertain; }
  finally { clearInterval(watcher); }

  // A concurrent sync or cancel may have advanced the version. Never replace a
  // terminal observation with a late acknowledgement of a running operation.
  const latest = store.task(task.id);
  const binding = latest.delegation;
  check(binding && "operationId" in binding && binding.system === system && binding.operationId === operationId, "scope_mismatch");
  if (terminal(latest.status)) return latest;
  return observe(store, latest, binding, "result", result);
}
