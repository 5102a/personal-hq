import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { check, key, type Store, type Task } from "./store.ts";

type Policy = { id: string; intervalMinutes: number; until: number; stalledMinutes: number; maxWakes: number; purpose?: string };
export type WakeEvent = { eventId: string; system: string; status: string; kind: string; evidenceCount: number };
type Receipt = { ack: string; decision: string; requests?: number; costUsd?: number; inputTokens?: number; outputTokens?: number };
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const terminal = (s: string) => ["cancelled", "completed", "failed"].includes(s);
const minute = 60000;

function signalOf({ status, exception, evidence, delegation }: Task) {
  return digest([status, exception, evidence, delegation?.system === "sf" ? delegation.cursor?.seq : null]);
}

export function deliveryEvent(task: Task, purpose: string) {
  return digest([task.goalId, task.id, task.delegation?.system, "delivery", signalOf(task), purpose]);
}

function open(home: string) {
  const db = new DatabaseSync(join(home, "pa.local.sqlite"), { timeout: 5000 });
  db.exec(`PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS watch_ticks(
      seq INTEGER PRIMARY KEY, task TEXT NOT NULL, source TEXT NOT NULL, started INTEGER NOT NULL,
      finished INTEGER, missed INTEGER NOT NULL, outcome TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS watch_time ON watch_ticks(task,source,started);
    CREATE TABLE IF NOT EXISTS watch_progress(
      task TEXT PRIMARY KEY, version INTEGER NOT NULL, fingerprint TEXT NOT NULL, since INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS watch_retries(event TEXT PRIMARY KEY, retries INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS watch_wakes(
      event TEXT PRIMARY KEY, task TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL,
      claimed INTEGER NOT NULL, finished INTEGER, receipt TEXT, error TEXT);
  `);
  return db;
}

function atomic<T>(db: DatabaseSync, fn: () => T) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = fn();
    db.exec("COMMIT");
    return value;
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

export function watchStatus(home: string, id: string) {
  const db = open(home);
  try {
    const counts = db.prepare(`SELECT count(*) ticks, coalesce(sum(missed),0) missed,
      coalesce(sum(finished IS NULL),0) unfinished, min(started) firstAt, max(started) lastAt
      FROM watch_ticks WHERE task=?`).get(id)!;
    const latest = db.prepare("SELECT source,started,finished,outcome FROM watch_ticks WHERE task=? ORDER BY seq DESC LIMIT 1").get(id);
    const wakes = db.prepare("SELECT * FROM watch_wakes WHERE task=? ORDER BY claimed").all(id)
      .map(({receipt, ...row}) => ({ ...row, state: row.state, receipt: receipt ? JSON.parse(String(receipt)) : undefined }));
    return { ...counts, missed: Number(counts.missed), latest, wakes };
  } finally { db.close(); }
}

// One authorized delegation per timer. Event hints are only a request to read the original system.
export async function supervise(home: string, store: Store, policy: Policy, sync: () => Promise<Task>,
  wake: (event: WakeEvent) => Promise<Receipt>, source: "timer" | "event", now = Date.now) {
  const { id, until, intervalMinutes, stalledMinutes, maxWakes } = policy;
  key(id);
  check([until, intervalMinutes, stalledMinutes, maxWakes].every(Number.isSafeInteger) &&
    intervalMinutes > 0 && stalledMinutes >= intervalMinutes && maxWakes >= 0 && maxWakes <= 100);
  const db = open(home);
  const guard = () => {
    check(now() < until, "expired");
    store.assertAccess(id);
    return store.task(id);
  };
  const start = now();
  let seq: number | bigint | undefined;
  let outcome = "interrupted";
  try {
    seq = atomic(db, () => {
      const prev = db.prepare("SELECT max(started) at FROM watch_ticks WHERE task=? AND source='timer'").get(id)!.at;
      const missed = source === "timer" && prev != null
        ? Math.max(0, Math.round((start - Number(prev)) / (minute * intervalMinutes)) - 1) : 0;
      db.prepare("UPDATE watch_wakes SET state='uncertain',error='interrupted' WHERE task=? AND state='claimed' AND claimed<?")
        .run(id, start - 150000);
      return db.prepare("INSERT INTO watch_ticks(task,source,started,missed,outcome) VALUES (?,?,?,?,'started')")
        .run(id, source, start, missed).lastInsertRowid;
    });
    const current = guard();
    if (!current.delegation) return outcome = "unbound";
    const last = db.prepare("SELECT version FROM watch_progress WHERE task=?").get(id);
    if (!policy.purpose && terminal(current.status) && last?.version === current.version &&
      !db.prepare("SELECT 1 FROM watch_wakes WHERE task=? AND state='not_sent'").get(id)) return outcome = "settled";
    const task = await sync();
    const event = atomic(db, (): WakeEvent | undefined => {
      const latest = guard();
      check(task.id === id && task.version === latest.version && latest.delegation, "observation_superseded");
      const { status, delegation: link, exception, evidence } = latest;
      const fingerprint = signalOf(latest);
      const progress = db.prepare("SELECT fingerprint,since FROM watch_progress WHERE task=?").get(id);
      const since = progress?.fingerprint === fingerprint ? Number(progress.since) : now();
      const stalled = now() - since >= stalledMinutes * minute;
      const kind = status === "completed" && evidence.length ? "delivery" :
        status === "failed" || status === "blocked" || exception === "verify_artifact" || exception === "review_outcome" ? "attention" :
        !terminal(status) && stalled ? "stalled" : undefined;
      outcome = status;
      db.prepare("INSERT OR REPLACE INTO watch_progress VALUES (?,?,?,?)").run(id, latest.version, fingerprint, since);
      if (!kind || (policy.purpose && kind !== "delivery")) return;
      const eventId = policy.purpose ? deliveryEvent(latest, policy.purpose) : digest([latest.goalId, id, link.system, kind, fingerprint]);
      const existing = db.prepare("SELECT state FROM watch_wakes WHERE event=?").get(eventId);
      if (existing?.state === "not_sent") {
        if (!maxWakes) { outcome = "budget_exhausted"; return; }
        db.prepare("INSERT INTO watch_retries VALUES (?,1) ON CONFLICT(event) DO UPDATE SET retries=retries+1").run(eventId);
        db.prepare("UPDATE watch_wakes SET state='claimed',claimed=?,finished=NULL,error=NULL WHERE event=?").run(now(), eventId);
        return { eventId, system: link.system, kind, status, evidenceCount: evidence.length };
      }
      if (existing) return;
      if (Number(db.prepare("SELECT count(*) n FROM watch_wakes WHERE task=?").get(id)!.n) >= maxWakes) {
        outcome = "budget_exhausted";
        return;
      }
      // Commit before the external call. Never retry a claim whose delivery is ambiguous.
      db.prepare("INSERT INTO watch_wakes(event,task,kind,state,claimed) VALUES (?,?,?,'claimed',?)")
        .run(eventId, id, kind, now());
      return { eventId, system: link.system, kind, status, evidenceCount: evidence.length };
    });
    if (!event) return outcome;
    // Another reader may advance the version without changing the evidence or ownership.
    const stillCurrent = () => check(signalOf(guard()) === signalOf(task), "observation_superseded");
    try {
      stillCurrent();
      const result = await wake(event);
      check(result.ack === event.eventId, "wake_response");
      atomic(db, () => {
        stillCurrent();
        const saved = db.prepare("UPDATE watch_wakes SET state='acked',finished=?,receipt=? WHERE event=? AND state='claimed'")
          .run(now(), JSON.stringify(result), event.eventId);
        check(saved.changes === 1, "unconfirmed");
      });
      return outcome = "acked";
    } catch (error) {
      const code = error instanceof Error && /^(?:wake|resume)_(failed|response|credentials|config|context|event|timeout|output)$/.test(error.message)
        ? error.message : "unconfirmed";
      // Only local validation and credential loading can prove no host was started.
      const safe = ["wake_credentials", "wake_config", "wake_event", "resume_credentials", "resume_config", "resume_context"].includes(code);
      const retries = db.prepare("SELECT retries FROM watch_retries WHERE event=?").get(event.eventId);
      const state = !safe ? "uncertain" : Number(retries?.retries ?? 0) >= 2 ? "failed" : "not_sent";
      db.prepare("UPDATE watch_wakes SET state=?,finished=?,error=? WHERE event=? AND state='claimed'")
        .run(state, now(), code, event.eventId);
      return outcome = state === "failed" ? "wake_failed" : state;
    }
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (["expired", "lease_expired", "lease_invalid", "lease_required", "observation_superseded"].includes(code)) return outcome = code;
    outcome = "check_failed";
    throw error;
  } finally {
    try {
      if (seq !== undefined) db.prepare("UPDATE watch_ticks SET finished=?,outcome=? WHERE seq=?").run(now(), outcome, seq);
    } finally { db.close(); }
  }
}
