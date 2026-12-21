import { createHmac, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { acquireDaemonLock, DaemonLockError } from "../daemon/lock.js";
import { writeJsonAtomic } from "../engine/gate.js";
import type { PaScope as Scope, PaMessage } from "./protocol.js";

const lockRetryPause = new Int32Array(new SharedArrayBuffer(4));
const foreignLockWaitMs = 1000;
// Worker threads in one process share a pid, so the cross-process daemon lock
// reports them as a live daemon. Wait longer for a same-process holder to finish.
const sameProcessLockWaitMs = 10_000;

type Revision = {
  revision: number;
  intent: any;
  status: string;
  runId?: string;
  cancellationClaimed?: boolean;
  criteria: any[];
  exceptions: any[];
};
type Entry = {
  scope: Scope;
  requirementId: string;
  versions: Revision[];
  events: { seq: number; eventId: string; revision: number; type: string }[];
};
type Store = {
  secret: string;
  entries: Entry[];
  receipts: { scope: Scope; apiVersion: string; body: any; result: any }[];
};

function current(entry: Entry) {
  return entry.versions.at(-1)!;
}

function change(entry: Entry, type: string) {
  entry.events.push({ seq: entry.events.length + 1, eventId: randomUUID(), revision: current(entry).revision, type });
}

function find(db: Store, scope: Scope, id: string) {
  return db.entries.find(e => e.requirementId === id && isDeepStrictEqual(e.scope, scope));
}

function snapshot(entry: Entry) {
  const { requirementId, events } = entry;
  const { revision, intent, criteria, status, exceptions } = current(entry);
  const nextAction = exceptions.some(e => e.category === "needs_reconciliation") ? "reconcile"
    : exceptions.length ? "check_exceptions" : ["completed", "cancelled"].includes(status) ? "none"
    : ["failed", "reopened"].includes(status) ? "revise" : "wait";
  return { requirementId, revision, intent, criteria, status, nextAction, cursor: cursor(events.at(-1)!) };
}

function cursor(event: Entry["events"][number]) {
  return { seq: event.seq, token: event.eventId };
}

function mutate(db: Store, scope: Scope, body: any) {
  const { op, requirementId, intent, expectedRevision } = body;
  let entry = find(db, scope, requirementId);
  if (op === "submit") {
    if (entry) return { code: "revision_conflict" };
    if (db.entries.some(e => e.requirementId === requirementId && e.scope.factoryId === scope.factoryId &&
        e.scope.projectId === scope.projectId)) return { code: "not_found" };
  } else {
    if (!entry) return { code: "not_found" };
    const version = current(entry);
    if (version.revision !== expectedRevision) return { code: "revision_conflict" };
    if (op === "relayDecision") return { code: "stale_decision" };
    if (["cancelled", "cancel_requested"].includes(version.status)) return { code: "invalid_transition" };
    if (op === "cancel") {
      if (["completed", "failed"].includes(version.status)) return { code: "invalid_transition" };
      if (version.runId) {
        version.exceptions = [{ id: randomUUID(), severity: "warning", category: "needs_reconciliation",
          summary: "等待运行终止及副作用核对" }];
        change(entry, "exception_changed");
      }
      version.status = "cancel_requested";
      change(entry, "cancel_requested");
      return { requirementId, revision: version.revision, outcome: version.status };
    }
    if (version.status === "running" || (version.status === "blocked" && version.runId) ||
        version.exceptions.some(e => e.category === "needs_reconciliation"))
      return { code: "needs_reconciliation" };
  }
  const ids = intent.acceptance.map((a: any) => a.criterionId);
  if (new Set(ids).size !== ids.length) return { code: "invalid_request" };
  if (!entry) {
    entry = { scope, requirementId, versions: [], events: [] };
    db.entries.push(entry);
  }
  const revision = expectedRevision + 1;
  const unknown = { status: "unknown" };
  const criteria = ids.map((criterionId: string) => ({ criterionId, local: unknown, delivery: unknown, live: unknown }));
  entry.versions.push({ revision, intent, status: "accepted", criteria, exceptions: [] });
  change(entry, op === "submit" ? "submitted" : "revised");
  return { requirementId, revision, outcome: "accepted" };
}

function list(db: Store, scope: Scope, body: any) {
  const { limit, externalRef, after } = body;
  const rows = db.entries.filter(e => isDeepStrictEqual(e.scope, scope) &&
    (externalRef === undefined || current(e).intent.externalRef === externalRef))
    .map(e => ({ requirementId: e.requirementId, revision: current(e).revision, status: current(e).status }))
    .sort((a, b) => a.requirementId < b.requirementId ? -1 : 1);
  const sign = (data: unknown) => createHmac("sha256", db.secret).update(JSON.stringify(data)).digest("base64url");
  const digest = sign(rows);
  const token = (index: number, hash: string) => [index, hash, sign(["v0.11", scope.factoryId,
    scope.projectId, scope.callerId, limit, externalRef, index, hash])].join(".");
  let start = 0;
  if (after) {
    const [offset, hash] = after.split(".");
    start = Number(offset);
    if (!Number.isSafeInteger(start) || start < 1 || after !== token(start, hash)) return { code: "invalid_cursor" };
    if (hash !== digest) return { code: "cursor_expired" };
  }
  const end = start + limit;
  return { items: rows.slice(start, end), ...(end < rows.length ? { next: token(end, digest) } : {}) };
}

type Outcome = {
  status: "blocked" | "failed" | "completed" | "reopened" | "cancelled";
  criteria?: any[];
  exceptions?: any[];
};

function evidenceMatches(v: Revision, result: Outcome, rows: any[]) {
  const ids = new Set(v.intent.acceptance.map((a: any) => a.criterionId));
  const level = v.intent.deliveryTarget.level;
  const required = ["passed", level === "local" ? "unknown" : "confirmed", level === "live" ? "confirmed" : "unknown"];
  if (result.status === "completed" && result.exceptions?.length) return false;
  return rows.every(row => ids.delete(row.criterionId) &&
    (row.runId === undefined || row.runId === v.runId) &&
    [row.local, row.delivery, row.live].every((layer, i) =>
      (layer?.status === "unknown" || (row.runId && row.receiptDigest && layer?.evidenceRef)) &&
      (result.status !== "completed" || layer.status === required[i]))) && ids.size === 0;
}

export class PaLedger {
  private file: string;
  constructor(root: string, private readonly supportedTargets: readonly string[] = ["local", "delivery", "live"]) {
    this.file = path.join(root, "pa-v0.11", "ledger.json");
  }

  private read(): Store {
    try {
      const db = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (!db.secret || !Array.isArray(db.entries) || !Array.isArray(db.receipts)) throw new Error("Invalid PA ledger");
      return db;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      return { secret: randomUUID(), entries: [], receipts: [] };
    }
  }

  private write<T>(fn: (db: Store, unchanged: () => void) => T): T {
    const startedAt = performance.now();
    let lock;
    for (;;) {
      try {
        lock = acquireDaemonLock(path.dirname(this.file), { version: "pa-v0.11" });
        break;
      } catch (err) {
        if (!(err instanceof DaemonLockError)) throw err;
        const waitMs = err.existingLock?.pid === process.pid ? sameProcessLockWaitMs : foreignLockWaitMs;
        if (performance.now() - startedAt >= waitMs) throw err;
        Atomics.wait(lockRetryPause, 0, 0, 10);
      }
    }
    try {
      const db = this.read();
      let dirty = true;
      const result = fn(db, () => { dirty = false; });
      if (dirty && result !== false) writeJsonAtomic(this.file, db);
      return result;
    } finally {
      lock.release();
    }
  }

  get(scope: Scope, requirementId: string): any {
    const entry = find(this.read(), scope, requirementId);
    return entry && { ...snapshot(entry), runId: current(entry).runId };
  }

  pending(scope: Scope) {
    return this.read().entries.filter(e => isDeepStrictEqual(e.scope, scope) &&
      (["accepted", "running", "cancel_requested", "completed"].includes(current(e).status) ||
        (current(e).status === "blocked" && current(e).runId)))
      .map(e => {
        const { revision, status, runId } = current(e);
        return { requirementId: e.requirementId, revision, status, runId };
      });
  }

  claim(scope: Scope, requirementId: string, revision: number, runId: string): boolean {
    return this.write(db => {
      const entry = find(db, scope, requirementId);
      if (!entry || !runId || db.entries.some(e => e.versions.some(v => v.runId === runId))) return false;
      const version = current(entry);
      if (version.revision !== revision || version.status !== "accepted") return false;
      version.runId = runId;
      version.status = "running";
      change(entry, "status_changed");
      return true;
    });
  }

  // Reserve before invoking the kernel. Unknown outcomes require reconciliation, never redelivery.
  claimCancellation(scope: Scope, requirementId: string, revision: number, runId: string): boolean {
    return this.write(db => {
      const entry = find(db, scope, requirementId);
      if (!entry || !runId) return false;
      const version = current(entry);
      if (version.status !== "cancel_requested" || version.revision !== revision ||
          version.runId !== runId || version.cancellationClaimed) return false;
      version.cancellationClaimed = true;
      return true;
    });
  }

  finish(scope: Scope, requirementId: string, revision: number, runId: string | undefined, result: Outcome): boolean {
    return this.write((db, unchanged) => {
      const entry = find(db, scope, requirementId);
      if (!entry) return false;
      const version = current(entry);
      if (version.revision !== revision || version.runId !== runId) return false;
      const { status, exceptions = [] } = result;
      const from = status === "cancelled" ? "cancel_requested" : status === "reopened" ? "completed" : "running";
      if (version.status !== from && !(from === "running" && runId && version.status === "blocked")) return false;
      const unknown = { status: "unknown" };
      const rows = result.criteria ?? version.criteria.map(({ criterionId }) =>
        ({ criterionId, local: unknown, delivery: unknown, live: unknown }));
      if (!evidenceMatches(version, result, rows)) return false;
      const seq = entry.events.length;
      if (!isDeepStrictEqual(rows, version.criteria)) change(entry, "evidence_changed");
      if (!isDeepStrictEqual(exceptions, version.exceptions)) change(entry, "exception_changed");
      if (version.status !== status) change(entry, status === "cancelled" || status === "reopened" ? status : "status_changed");
      if (entry.events.length === seq) unchanged();
      Object.assign(version, { status, criteria: rows, exceptions });
      return true;
    });
  }

  handle(request: PaMessage, allowed: readonly string[]): PaMessage {
    const { scope, apiVersion, requestId, body } = request;
    const { op } = body;
    const reply = (result: any) => ({ scope, apiVersion, requestId, kind: result.code ? "PAError" : "PAResult", body: { op, ...result } });
    if (!allowed.includes(op)) return reply({ code: "forbidden" });
    try {
      if (op === "capabilities") return reply({ operations: allowed.filter(x => x !== "relayDecision") });
      if (["submit", "revise", "cancel", "relayDecision"].includes(op)) {
        return this.write((db, unchanged) => {
          const prior = db.receipts.find(r => isDeepStrictEqual(scope, r.scope) && r.body.idempotencyKey === body.idempotencyKey);
          if (prior) {
            unchanged();
            return reply(prior.apiVersion === apiVersion && isDeepStrictEqual(body, prior.body)
              ? prior.result : { code: "idempotency_conflict" });
          }
          const result = body.intent && !this.supportedTargets.includes(body.intent.deliveryTarget.level)
            ? { code: "invalid_request" } : mutate(db, scope, body);
          db.receipts.push({ scope, apiVersion, body, result });
          return reply(result);
        });
      }
      const db = this.read();
      if (op === "list") return reply(list(db, scope, body));
      const entry = find(db, scope, body.requirementId);
      if (!entry) return reply({ code: "not_found" });
      if (op === "get") return reply(snapshot(entry));
      const { revision, exceptions } = current(entry);
      const head = { requirementId: entry.requirementId, revision };
      if (op === "exceptions") return reply(body.revision === revision ? { ...head, items: exceptions } : { code: "revision_conflict" });
      if (op === "events") {
        const { after, limit } = body;
        if (entry.events[after.seq - 1]?.eventId !== after.token) return reply({ code: "invalid_cursor" });
        const events = entry.events.slice(after.seq, after.seq + limit);
        return reply({ ...head, events, next: events.length ? cursor(events.at(-1)!) : after });
      }
      return reply({ code: "invalid_request" });
    } catch {
      return reply({ code: "unavailable" });
    }
  }
}
