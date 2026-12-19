import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual as same } from "node:util";
import { check, fields, key, type Store, type Task } from "./store.ts";
import { delegate, loadPlan } from "./delegate.ts";
import { readHandoff } from "./sf-handoff.ts";
import { deliveryEvent, supervise, watchStatus } from "./supervision.ts";
import type { deliverBundle } from "./bundle.ts";
import type { resumeHost } from "./resume-host.ts";

export type Handoff = Parameters<typeof resumeHost>[1];
type Step = { id: string; system: "sf" | "acp" | "aap"; planDigest: string };
type Policy = { home: string; id: string; planDir: string; handoffDir?: string; intervalMinutes: number; stalledMinutes: number;
  until: number; maxWakes: number; continuation: { goalId: string; contextSha256: string; steps: Step[] } };
type Services = { resolve: Parameters<typeof delegate>[3]; guard: () => void;
  host(context: Handoff): Promise<{ ack: string; decision: string; contextDigest: string; nonce: string }>;
  syncSf?(task: Task): Promise<Task>;
  deliver: typeof deliverBundle };
const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");

function journal(home: string) {
  const db = new DatabaseSync(join(home, "pa.local.sqlite"), { timeout: 5000 });
  db.exec(`PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS continuations(
      root TEXT PRIMARY KEY, definition TEXT NOT NULL, owner TEXT, expires INTEGER,
      outcome TEXT NOT NULL, result TEXT);
    CREATE TABLE IF NOT EXISTS continuation_resources(
      resource TEXT PRIMARY KEY, root TEXT NOT NULL, stage TEXT NOT NULL);`);
  return db;
}

export function continuationStatus(home: string, id: string) {
  const db = journal(home);
  try {
    const row = db.prepare("SELECT outcome,expires,result FROM continuations WHERE root=?").get(id);
    if (row) return { outcome: row.outcome, expires: row.expires, result: row.outcome === "delivered" && row.result ? JSON.parse(String(row.result)) : undefined };
  } finally { db.close(); }
}

function proof(task: Task) {
  return digest([task.id, task.status, task.evidence, task.delegation]);
}

// A trusted, bounded linear plan. The root must already have been submitted by the original host.
export async function continueWork(cfg: Policy, store: Store, source: "timer" | "event", service: Services) {
  const { home, id, continuation, planDir } = cfg;
  fields(continuation, ["goalId", "contextSha256", "steps"]);
  const { goalId, steps, contextSha256 } = continuation;
  check(Array.isArray(steps) && steps.length >= 2 && steps.length <= 8 && steps[0]?.id === id);
  const engineering = steps[0]!.system === "sf";
  const masterIndex = engineering ? 1 : 0;
  if (engineering) check(steps.length >= 3 && cfg.handoffDir && service.syncSf, "missing_capability");
  const goal = store.goal(key(goalId));
  const planFor = (task: Task, step: Step) => loadPlan(planDir, task, step.system,
    step.system === "sf" ? { validate(input) { fields(input, ["scope", "intent"]); } } : service.resolve(step.system));
  const validate = (reconciling = false) => {
    service.guard();
    check(Date.now() < cfg.until, "expired");
    const tasks = steps.map((step, i) => {
      fields(step, ["id", "system", "planDigest"]);
      check(step.system === (i < masterIndex ? "sf" : i === masterIndex ? "acp" : "aap"));
      store.assertAccess(key(step.id));
      const task = store.task(step.id), link = task.delegation;
      check(task.goalId === goalId && same(task.dependsOn, i ? [steps[i - 1]!.id] : []), "dependency_pending");
      const { plan, planDigest } = planFor(task, step);
      check(planDigest === step.planDigest, "plan_mismatch");
      if (step.system === "sf") {
        check(!link || (link.system === "sf" && (reconciling || !link.cancelKey) && link.revision === 1 &&
          same(link.scope, plan.scope) && same(link.intent, plan.intent) &&
          same(link.intent.deliveryTarget, { level: "local" })), "continuation_stopped");
      } else {
        check(!link || (link.system === step.system && "planDigest" in link &&
          link.planDigest === step.planDigest && (reconciling || !link.cancellation)), "continuation_stopped");
      }
      if (step.system === "aap") check(plan.provider === "ai" && plan.receiptKey &&
        typeof plan.expected === "string" && plan.expected.includes("{{audioSha256}}"), "plan_mismatch");
      return task;
    });
    check(digest([goal.title, goal.acceptance, ...tasks.map(t => t.title)]) === contextSha256, "context_changed");
    return tasks;
  };
  if (!store.task(id).delegation) return "unbound";
  const definition = digest(continuation);
  const owner = randomUUID(), expires = Math.min(Date.now() + 150000, cfg.until);
  const db = journal(home);
  let outcome = "interrupted";
  try {
    // The time limit bounds a dead owner. A later process can reconcile the original reservations.
    const won = db.prepare(`INSERT INTO continuations VALUES (?,?,?,?,'active',NULL)
      ON CONFLICT(root) DO UPDATE SET owner=excluded.owner, expires=excluded.expires, outcome='active'
      WHERE definition=excluded.definition AND (owner IS NULL OR expires<=?)`)
      .run(id, definition, owner, expires, Date.now());
    if (!won.changes) {
      const row = db.prepare("SELECT definition,result FROM continuations WHERE root=?").get(id);
      check(row?.definition === definition, "plan_mismatch");
      return "busy";
    }
    const guard = (reconciling = false) => {
      const tasks = validate(reconciling);
      check(Date.now() < expires && db.prepare("SELECT 1 FROM continuations WHERE root=? AND owner=?").get(id, owner), "lease_expired");
      return tasks;
    };
    const snapshotFor = (tasks: Task[], next: number, eventId: string): Handoff => {
      const stages: Handoff["steps"] = tasks.map((t, i) => ({
        name: t.title, system: steps[i]!.system, state: i < next ? t.status : "ready",
        proof: i < next ? proof(t) : "",
      }));
      stages.push({ name: "Export verified local delivery", system: "local", state: "ready", proof: "" });
      return { eventId, goal: goal.title, acceptance: goal.acceptance, steps: stages, next };
    };
    const hasCommand = (taskId: string, snapshot: Handoff) => {
      const record = watchStatus(home, taskId).wakes.find(w => w.receipt?.ack === snapshot.eventId);
      return record?.state === "acked" && record.receipt.decision === "advance" && record.receipt.nonce &&
        record.receipt.contextDigest === digest(snapshot);
    };
    // SF proves the exact original bytes. The approved ACP plan is an independent allowlist.
    const handoff = () => {
      if (!engineering) return;
      const tasks = guard();
      try {
        const candidate = readHandoff(cfg.handoffDir!, tasks[0]!);
        check(same(candidate.plan, planFor(tasks[1]!, steps[1]!).plan), "plan_mismatch");
        return candidate;
      } catch { throw Error("handoff_pending"); }
    };
    const sync = async (task: Task) => {
      if (task.delegation?.system !== "sf")
        return delegate(store, { op: "sync", id: task.id }, planDir, service.resolve);
      guard();
      const observed = await service.syncSf!(task);
      check(observed.id === id && observed.version === store.task(id).version, "observation_superseded");
      if (observed.status === "completed") handoff();
      return observed;
    };
    // A stop is sticky. Inspect only the original operation until its effect is known.
    const stopping = guard(true).filter(t => {
      const link = t.delegation;
      return link?.system === "sf" ? link.cancelKey : link && "cancellation" in link && link.cancellation;
    });
    if (stopping.length) {
      for (const task of stopping) {
        guard(true);
        if (["completed", "failed", "cancelled"].includes(task.status)) continue;
        if (task.delegation?.system === "sf") await service.syncSf!(task);
        else await delegate(store, { op: "sync", id: task.id }, planDir, service.resolve);
      }
      return outcome = "continuation_stopped";
    }
    const saved = db.prepare("SELECT result FROM continuations WHERE root=?").get(id)?.result;
    if (saved) {
      // P3 also checks the live systems, so a revoked proof hides a previously valid bundle.
      // Never recreate a removed package or overwrite a modified one on replay.
      try {
        if (engineering) {
          for (const task of guard()) {
            guard();
            if ((await sync(task)).status !== "completed") return outcome = "delivery_unverified";
          }
        }
        const previous = guard();
        const verify = () => check(same(previous.map(proof), guard().map(proof)), "observation_superseded");
        const bundle = await service.deliver(home, goalId, previous, verify, true, handoff());
        verify();
        check(same(bundle, JSON.parse(String(saved))), "bundle_conflict");
        return outcome = "delivered";
      } catch { return outcome = "delivery_unverified"; }
    }
    const tasks = guard();
    const gap = tasks.findIndex(t => !t.delegation);
    const next = gap < 0 ? tasks.length : gap;
    check(next > 0 && tasks.slice(next).every(t => t.status === "ready" && !t.delegation), "dependency_pending");
    const current = tasks[next - 1]!;
    // Reconcile earlier stages before transferring the current stage to a fresh host.
    for (const parent of tasks.slice(0, next - 1)) {
      guard();
      if ((await sync(parent)).status !== "completed") return outcome = "dependency_pending";
    }
    const checked = guard();
    const previous = checked.slice(0, next - 1).map(proof);
    // A pre-existing sibling submission cannot stand in for a command from a recovered host.
    for (let index = 1; index < next; index++) {
      const parent = checked[index - 1]!;
      const scope = digest([definition, index, previous.slice(0, index - 1)]);
      const event = deliveryEvent(parent, scope);
      if (!hasCommand(parent.id, snapshotFor(checked, index, event))) return outcome = "needs_reconciliation";
    }
    const purpose = digest([definition, next, previous]);
    const context = (eventId: string): Handoff => {
      const latest = guard();
      handoff();
      check(latest.slice(0, next).every(t => t.status === "completed") &&
        same(latest.slice(0, next - 1).map(proof), previous) &&
        latest.slice(next).every(t => t.status === "ready" && !t.delegation), "observation_superseded");
      return snapshotFor(latest, next, eventId);
    };
    const result = await supervise(home, store, { ...cfg, id: current.id, purpose }, () => sync(current), async event => {
      handoff();
      const snapshot = context(event.eventId);
      const receipt = await service.host(snapshot);
      check(receipt.decision === "advance" && receipt.contextDigest === digest(snapshot) && receipt.nonce &&
        same(context(event.eventId), snapshot), "resume_response");
      return receipt;
    }, source);
    if (result !== "acked" && result !== "completed") return outcome = result;
    const fresh = guard()[next - 1]!;
    const eventId = deliveryEvent(fresh, purpose);
    // An ACK is durable before any external write. Revalidate the exact context after model latency.
    const authorized = context(eventId);
    if (!hasCommand(current.id, authorized)) return outcome = "needs_reconciliation";
    const access = () => {
      const latest = guard();
      check(latest.slice(0, next).every((t, i) => t.status === "completed" && proof(t) === authorized.steps[i]!.proof),
        "observation_superseded");
    };
    const child = steps[next];
    if (child) {
      access();
      check(child.system !== "sf");
      const candidate = handoff();
      if (engineering) {
        // Keep a resource reserved across process exits and uncertain submissions.
        const { plan } = planFor(store.task(child.id), child);
        const resource = digest(child.system === "acp" ? ["acp", plan.projectId, plan.nodeId] :
          ["aap", plan.provider, new URL(String(plan.startUrl)).href]);
        db.prepare("INSERT OR IGNORE INTO continuation_resources VALUES (?,?,?)").run(resource, id, child.id);
        const held = db.prepare("SELECT root,stage FROM continuation_resources WHERE resource=?").get(resource);
        if (held?.root !== id || held?.stage !== child.id) return outcome = "resource_busy";
      }
      const resolve: Services["resolve"] = system => {
        const adapter = service.resolve(system);
        if (!candidate || system !== "acp") return adapter;
        return { ...adapter, run(input, operation, signal, checkAccess) {
          check(same(input, candidate.plan), "plan_mismatch");
          return adapter.run(candidate.plan, operation, signal, checkAccess);
        } };
      };
      const seen = await delegate(store, { op: "submit", id: child.id, system: child.system },
        planDir, resolve, access, engineering ? sync : undefined);
      return outcome = seen.status === "completed" ? "advanced" : seen.status;
    }
    for (const task of guard()) {
      access();
      if ((await sync(task)).status !== "completed") return outcome = "dependency_pending";
    }
    access();
    const bundle = await service.deliver(home, goalId, guard(), access, false, handoff());
    access();
    check(db.prepare("UPDATE continuations SET result=? WHERE root=? AND owner=?").run(JSON.stringify(bundle), id, owner).changes === 1);
    return outcome = "delivered";
  } catch (error) {
    if (engineering && error instanceof Error && ["handoff_pending", "dependency_pending", "continuation_stopped", "plan_mismatch"].includes(error.message))
      return outcome = error.message;
    throw error;
  } finally {
    try {
      if (engineering && db.prepare("SELECT 1 FROM continuations WHERE root=? AND owner=?").get(id, owner)) {
        for (const { stage } of db.prepare("SELECT stage FROM continuation_resources WHERE root=?").all(id)) {
          const task = store.task(String(stage));
          if (!task.delegation || ["completed", "failed", "cancelled"].includes(task.status))
            db.prepare("DELETE FROM continuation_resources WHERE root=? AND stage=?").run(id, stage!);
        }
      }
      db.prepare("UPDATE continuations SET owner=NULL,expires=NULL,outcome=? WHERE root=? AND owner=?").run(outcome, id, owner);
    } finally { db.close(); }
  }
}
