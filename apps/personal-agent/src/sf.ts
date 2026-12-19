import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import { assertPaRequest, type PaScope } from "../../software-factory/dist/src/pa/protocol.js";
import type { PaReply } from "../../software-factory/dist/src/pa/client.js";
import { check, fields, key, type SfLink, type Store, type Task } from "./store.ts";

type Request = (body: unknown, beforeSend?: () => void) => Promise<PaReply>;
export function assertCompleted(link: SfLink, criteria: PaReply["body"][]) {
  const required = new Set((link.intent.acceptance as { criterionId: string }[]).map(c => c.criterionId));
  const proof = /^[a-f0-9]{64}$/;
  const refs = new Set<string>();
  for (const row of criteria) {
    check(required.delete(row.criterionId) && row.local?.status === "passed" &&
      row.delivery?.status === "unknown" && row.live?.status === "unknown" &&
      row.runId && row.runId === criteria[0]!.runId && proof.test(row.receiptDigest) &&
      row.receiptDigest === criteria[0]!.receiptDigest && proof.test(row.local.evidenceRef) &&
      !refs.has(row.local.evidenceRef), "invalid_evidence");
    refs.add(row.local.evidenceRef);
  }
  check(criteria.length && !required.size, "missing_evidence");
}

// A snapshot is usable only if the stream and exception list still refer to that snapshot.
// An old host cannot advance this cursor after another process has updated the task.
async function observe(link: SfLink, request: Request) {
  const { requirementId, revision, cursor } = link;
  const read = async (body: Record<string, unknown>) => {
    const result = await request({ requirementId, ...body });
    check(result.kind === "PAResult" && result.body.op === body.op && !result.recovery &&
      result.body.revision === revision && result.body.requirementId === requirementId, "unconfirmed");
    return result.body;
  };
  const snapshot = await read({ op: "get" });
  check(same(snapshot.intent, link.intent), "intent_changed");
  const { status, criteria } = snapshot;
  const alerts = await read({ op: "exceptions", revision });
  let after = cursor ?? snapshot.cursor;
  check(after.seq <= snapshot.cursor.seq && snapshot.cursor.seq - after.seq <= 10000, "cursor_gap");
  while (after.seq < snapshot.cursor.seq) {
    const page = await read({ op: "events", after, limit: 100 });
    check(page.next.seq > after.seq && page.next.seq <= snapshot.cursor.seq, "stream_moved");
    after = page.next;
  }
  check(same(after, snapshot.cursor), "cursor_changed");
  const tail = await read({ op: "events", after, limit: 1 });
  check(!tail.events.length && same(tail.next, after), "stream_moved");
  if (status === "completed") {
    check(!alerts.items.length, "unresolved_exception");
    assertCompleted(link, criteria);
  }
  return {
    status, delegation: { ...link, cursor: snapshot.cursor },
    evidence: status === "completed" ? criteria : [],
    exception: alerts.items.map((e: { category: string }) => e.category).join(",") || undefined,
    observedAt: new Date().toISOString(),
  };
}

export async function runSf(store: Store, input: Record<string, unknown>, scope: PaScope, send: Request, profileDigest?: string): Promise<Task> {
  const { op } = input;
  check(op === "submit" || op === "sync" || op === "cancel");
  fields(input, op === "submit" ? ["op", "id", "intent"] : ["op", "id"]);
  let task = store.task(key(input.id));
  const checkHost = () => store.assertAccess(task.id);
  checkHost();
  const request = (body: unknown) => {
    checkHost();
    return send(body, checkHost);
  };
  const prior = task.delegation;
  let link: SfLink;
  if (!prior) {
    check(op === "submit", "not_delegated");
    const intent = input.intent;
    check(intent && typeof intent === "object" && !Array.isArray(intent));
    const identity = [scope.factoryId, scope.projectId, scope.callerId, task.goalId, task.id];
    const requirementId = "hq-" + createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    link = { system: "sf", scope, ...(profileDigest ? { profileDigest } : {}), requirementId, revision: 1, idempotencyKey: requirementId,
      intent: intent as Record<string, unknown> };
    const body = { op, requirementId, expectedRevision: 0, idempotencyKey: link.idempotencyKey, intent };
    assertPaRequest({ kind: "PARequest", apiVersion: "software-factory/pa-v0.11", requestId: randomUUID(), scope, body });
    check(same(link.intent.deliveryTarget, { level: "local" }), "local_only");
    const caps = await request({ op: "capabilities" });
    check(caps.kind === "PAResult" && ["submit", "get", "events", "exceptions"]
      .every(operation => caps.body.operations.includes(operation)), "missing_capability");
    // Persist the exact original key before the first possible side effect. No network inside SQLite transactions.
    const verified = new Map<string, number>();
    for (const dependency of store.ancestors(task)) {
      check(dependency.status === "completed" && dependency.delegation?.system === "sf" &&
        same(dependency.delegation.scope, scope), "dependency_pending");
      const fresh = await runSf(store, { op: "sync", id: dependency.id }, scope, send, profileDigest);
      check(fresh.status === "completed", "dependency_pending");
      verified.set(dependency.id, fresh.version);
    }
    task = store.update(task, "reserve", { status: "sending", delegation: link }, true, verified);
  } else {
    check(prior.system === "sf" && same(prior.scope, scope), "scope_mismatch");
    check(prior.profileDigest === profileDigest, "project_conflict");
    if (op === "submit") {
      check(same(prior.intent, input.intent), "intent_conflict");
    }
    link = prior;
  }

  let result: Parameters<Store["update"]>[2];
  try {
    if (!prior) {
      const found = await request({ op: "get", requirementId: link.requirementId });
      if (found.kind === "PAError" && found.body.op === "get" && found.body.code === "not_found") {
        const receipt = await request({ op: "submit", requirementId: link.requirementId,
          expectedRevision: 0, idempotencyKey: link.idempotencyKey, intent: link.intent });
        check(receipt.kind === "PAResult" && receipt.body.revision === link.revision, "submit_uncertain");
      } else check(found.kind === "PAResult", "lookup_failed");
    }
    if (op === "cancel" && !link.cancelKey) {
      const seen = await observe(link, request);
      check(["accepted", "running", "blocked", "cancel_requested", "cancelled"].includes(seen.status));
      if (seen.status !== "cancel_requested" && seen.status !== "cancelled") {
        link = { ...seen.delegation, cancelKey: "cancel-" + link.requirementId };
        task = store.update(task, "request_cancel", { ...seen, status: "cancel_requested", delegation: link });
        const ack = await request({ op, requirementId: link.requirementId, expectedRevision: link.revision,
          idempotencyKey: link.cancelKey });
        check(ack.kind === "PAResult" && ack.body.outcome === "cancel_requested", "cancel_uncertain");
      }
    }
    const observed = await observe(link, request);
    check(!link.cancelKey || ["cancel_requested", "cancelled"].includes(observed.status), "cancel_uncertain");
    result = observed;
  } catch {
    // Absence after a lost response is not permission to issue a new order.
    result = { status: "paused", exception: "needs_reconciliation", evidence: [], observedAt: new Date().toISOString() };
  }
  return store.update(task, op, result);
}
