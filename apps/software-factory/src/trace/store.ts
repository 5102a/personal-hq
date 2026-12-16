import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { replaceAtomicFile } from "../engine/gate.js";
import { claim, digest } from "../state/actions.js";
import { traceKinds, traceStatuses, type TraceEvent, type TraceInput, type TraceJournal } from "./model.js";

import { legacyPrefix } from "./legacy.js";
import { safeTraceId } from "./model.js";
export { safeTraceId } from "./model.js";

function timestamp(value: string): string {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)
      || !Number.isFinite(Date.parse(value))) throw new Error("Invalid trace timestamp");
  return value;
}

// Reconstruct on both sides of the disk boundary. Never spread a publisher's object.
function sanitize(raw: TraceInput) {
  if (!traceKinds.includes(raw.kind) || !traceStatuses.includes(raw.status) || !raw.type || !raw.spanId) {
    throw new Error("Invalid trace event");
  }
  const input: TraceInput & { source: string; sourceEventId: string } = {
    kind: raw.kind, status: raw.status, type: safeTraceId(raw.type), spanId: safeTraceId(raw.spanId),
    source: safeTraceId(raw.source ?? "sf"), sourceEventId: safeTraceId(raw.sourceEventId ?? randomUUID()),
  };
  if (raw.occurredAt !== undefined) input.occurredAt = timestamp(raw.occurredAt);
  for (const field of ["parentSpanId", "previousSpanId", "nodeId", "stage", "role", "providerId", "tool",
    "taskId", "reason", "local", "delivery", "live", "relatedRunId"] as const) {
    if (raw[field] !== undefined) input[field] = safeTraceId(raw[field]);
  }
  if (raw.model !== undefined) {
    const parts = raw.model.split("/");
    input.model = parts.length === 2 && parts.every(part => part && safeTraceId(part) === part)
      ? raw.model : safeTraceId(raw.model);
  }
  for (const field of ["inputDigest", "outputDigest"] as const) {
    const value = raw[field];
    if (value !== undefined) input[field] = typeof value === "string" && /^(?:sha256:)?[a-f0-9]{16,128}$/i.test(value)
      ? value : "sha256:" + digest(value);
  }
  for (const field of ["links", "evidenceRefs"] as const) {
    const values = raw[field];
    if (values !== undefined) {
      if (!Array.isArray(values) || values.length > 4096) throw new Error("Invalid trace references");
      input[field] = values.map(safeTraceId);
    }
  }
  if (typeof raw.processExited === "boolean") input.processExited = raw.processExited;
  for (const field of ["peakProcesses", "durationMs", "waitingMs", "revision", "progressRevision", "attempt", "costUsd", "tokensIn", "tokensOut", "bytes"] as const) {
    const n = raw[field];
    if (n !== undefined && n >= 0 && (field === "costUsd" || field.endsWith("Ms") ? Number.isFinite(n) : Number.isSafeInteger(n))) input[field] = n;
  }
  return input;
}

function stat(file: string, directory = false) {
  const info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (info && !(directory ? info.isDirectory() : info.isFile() && info.nlink === 1n)) {
    throw new Error("Invalid trace location");
  }
  return info;
}

function stamp(file: string, directory = false) {
  const info = stat(file, directory);
  return info && [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(".");
}

function scopeOf(runDir: string) {
  const file = path.join(runDir, "state.json");
  if (!stat(runDir, true) || !stat(file)) throw new Error("Missing run");
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  if (state.runId !== path.basename(path.resolve(runDir)) || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(state.runId)) {
    throw new Error("Invalid trace run");
  }
  const ids: Record<string, string> = {};
  for (const name of ["factoryId", "projectId", "requirementId", "specId", "workflowVersion", "pipelineId"] as const) {
    if (state[name] !== undefined) ids[name] = safeTraceId(state[name]);
  }
  return { ...ids, runId: safeTraceId(state.runId), traceId: "trace:" + digest([ids.factoryId, ids.projectId, state.runId]) };
}
type Scope = ReturnType<typeof scopeOf>;

function paths(runDir: string) {
  const dir = path.join(runDir, "trace");
  const pending = path.join(dir, "pending");
  stat(dir, true);
  stat(pending, true);
  return {
    dir, pending, log: path.join(dir, "events.jsonl"), index: path.join(dir, "index"),
    lock: path.join(dir, "writer.lock"), issues: path.join(dir, "issues.jsonl"),
  };
}
type Paths = ReturnType<typeof paths>;

function pendingFiles(p: Paths) {
  return stat(p.pending, true) ? fs.readdirSync(p.pending).filter(name => name.endsWith(".json")).sort() : [];
}

/** An unstable run must bypass summary caching. No writes on the history path. */
export function traceStamp(runDir: string): string | undefined {
  try {
    const p = paths(runDir);
    if (!stat(runDir, true) || pendingFiles(p).length || fs.existsSync(p.lock)) return;
    return digest([stamp(path.join(runDir, "state.json")), stamp(path.join(runDir, "receipt.json")),
      stamp(path.join(runDir, "progress.json")), stamp(path.join(runDir, "signals.json")),
      stamp(path.join(runDir, "events.jsonl")), stamp(p.dir, true), stamp(p.log), stamp(p.index), stamp(p.issues)]);
  } catch { return undefined; }
}

type Input = ReturnType<typeof sanitize>;
type Intent = { scopeHash: string; input: Input; queuedAt: string };
type Row = { event: TraceEvent; fingerprint: string };

function key(input: TraceInput) {
  return digest([input.source, input.sourceEventId]);
}

function makeEvent(scope: Scope, seq: number, input: Input, ts: string, occurredAt: string): TraceEvent {
  const { occurredAt: _original, ...fields } = input;
  return { ...scope, ...fields, seq, eventId: scope.runId + ":" + seq, ts, occurredAt };
}

class ScopeMismatch extends Error {}

function decode(line: string, scope: Scope): Row {
  const raw = JSON.parse(line);
  if (!Number.isSafeInteger(raw.seq) || raw.seq < 1 || !/^[a-f0-9]{64}$/.test(raw.fingerprint)) {
    throw new Error("Invalid event");
  }
  for (const field of ["runId", "traceId", "factoryId", "projectId", "requirementId", "specId", "workflowVersion", "pipelineId"]) {
    if (raw[field] !== (scope as Record<string, string>)[field]) throw new ScopeMismatch();
  }
  const event = makeEvent(scope, raw.seq, sanitize(raw), timestamp(raw.ts), timestamp(raw.occurredAt));
  const fingerprint = raw.fingerprint as string;
  // Validate scope, metadata whitelist and checksum even for a locally modified journal.
  if (raw.checksum !== digest([event, fingerprint]) ||
      JSON.stringify({ ...event, fingerprint, checksum: raw.checksum }) !== line) throw new Error("Invalid event");
  return { event, fingerprint };
}

function readText(file: string): string {
  return stat(file) ? fs.readFileSync(file, "utf8") : "";
}

/** Each line of the rebuildable index is the source-key hash for that seq.
 * A surviving index reserves a missing event's seq and key, including tail loss. */
function scan(p: Paths, scope: Scope) {
  const issues = new Set<string>();
  const rows = new Map<string, Row>();
  const events: TraceEvent[] = [];
  const log = readText(p.log);
  const index = readText(p.index);
  const keys = index.split("\n");
  keys.pop(); // never trust a torn index entry
  if (index && !index.endsWith("\n")) issues.add("index_incomplete");
  const seen = new Set<string>();
  for (let i = 0; i < keys.length; i++) {
    const hash = keys[i]!;
    if (!/^[a-f0-9]{64}$/.test(hash) || seen.has(hash)) {
      issues.add("index_invalid");
      keys[i] = "";
    } else seen.add(hash);
  }
  let last = 0;
  for (const line of log.split("\n")) {
    if (!line) continue;
    try {
      const row = decode(line, scope);
      const { event } = row;
      const hash = key(event);
      if (event.seq <= last || rows.has(hash) || event.seq - last > 1_000_000) {
        issues.add("invalid_sequence");
        continue;
      }
      if (keys[event.seq - 1] !== hash) {
        issues.add("index_incomplete");
        keys[event.seq - 1] = hash;
      }
      seen.add(hash);
      rows.set(hash, row);
      events.push(event);
      last = event.seq;
    } catch (err) { issues.add(err instanceof ScopeMismatch ? "scope_mismatch" : "corrupt_event"); }
  }
  if (log && !log.endsWith("\n")) issues.add("incomplete_line");
  return { issues, rows, keys, events, seen };
}

export function readTrace(runDir: string): TraceJournal {
  const coverage: TraceJournal["coverage"] = {
    legacy: false, gaps: [], pending: 0, issues: [], lastSeq: 0, complete: false,
  };
  const journal: TraceJournal = { traceId: "", coverage, events: [] };
  try {
    const scope = scopeOf(runDir);
    journal.traceId = scope.traceId;
    const p = paths(runDir);
    if (!stat(p.dir, true)) {
      coverage.legacy = true;
      coverage.issues.push("legacy");
      return journal;
    }
    coverage.pending = pendingFiles(p).length;
    const { events, keys, issues } = scan(p, scope);
    journal.events = events;
    coverage.lastSeq = keys.length;
    let next = 1;
    for (const { seq } of events) {
      if (next < seq) coverage.gaps.push({ from: next, to: seq - 1 });
      next = seq + 1;
    }
    if (next <= keys.length) coverage.gaps.push({ from: next, to: keys.length });
    coverage.legacy = events.some(event => event.source === "legacy");
    if (coverage.legacy) issues.add("legacy");
    if (!events.length) issues.add("empty");
    if (coverage.pending) issues.add("pending");
    for (const line of readText(p.issues).split("\n")) {
      if (line) issues.add(line.includes('"conflict"') ? "source_conflict" : "invalid_pending");
    }
    coverage.issues = [...issues];
    coverage.complete = !issues.size && !coverage.gaps.length;
  } catch { coverage.issues.push("trace_unavailable"); }
  return journal;
}

function publish(file: string, content: string) {
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(tmp, content, { flag: "wx", mode: 0o600, flush: true });
    replaceAtomicFile(tmp, file);
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}

function append(file: string, text: string) {
  stat(file);
  fs.appendFileSync(file, text + "\n", { mode: 0o600, flush: true });
}

function writerStamp(p: Paths) {
  return [stamp(p.log), stamp(p.index)].join("|");
}

type Ledger = ReturnType<typeof scan>;
const writers = new Map<string, { stamp: string; ledger: Ledger }>();

// Only the lock holder may reuse a write index. Readers never trust this cache.
// On a restart, interrupted write, or foreign mutation rebuild from durable data.
function loadWriter(p: Paths, scope: Scope): Ledger {
  const cached = writers.get(p.dir);
  writers.delete(p.dir);
  if (cached?.stamp === digest(scope) + writerStamp(p)) return cached.ledger;
  const ledger = scan(p, scope);
  if (ledger.issues.has("scope_mismatch")) throw new ScopeMismatch();
  if (ledger.issues.has("incomplete_line")) append(p.log, "");
  if (ledger.issues.has("index_incomplete") || ledger.issues.has("index_invalid")) {
    publish(p.index, ledger.keys.length ? ledger.keys.join("\n") + "\n" : "");
  }
  return ledger;
}

function encoded(event: TraceEvent, fingerprint: string) {
  return JSON.stringify({ ...event, fingerprint, checksum: digest([event, fingerprint]) });
}

// Normal appends may import old milestones, never snapshots of possibly newer state.
// Install the prefix in one rename so a crash before rebuilding its index is safe.
function freezeLegacy(p: Paths, scope: Scope, ledger: Ledger, beforeMutation = false): Ledger {
  const runDir = path.dirname(p.dir);
  if (ledger.keys.length || stat(p.log) || (!beforeMutation && !fs.existsSync(path.join(runDir, "events.jsonl")))) return ledger;
  const rows = legacyPrefix(runDir, scope.traceId, beforeMutation);
  if (!rows.length) return ledger;
  const lines = rows.map((row, i) => {
    const input = sanitize({ ...row, source: "legacy", sourceEventId: "legacy:" + (i + 1) });
    return encoded(makeEvent(scope, i + 1, input, row.ts, row.occurredAt), digest(input));
  });
  publish(p.log, lines.join("\n") + "\n");
  return loadWriter(p, scope);
}

/** Only a caller holding the business mutation lock can attest the state is still pre-change.
 * A failed upgrade never retries a snapshot from later, possibly modified state. */
export function freezeLegacyBeforeMutation(runDir: string): boolean {
  try {
    const p = paths(runDir);
    if (stat(p.dir, true)) return true;
    const scope = scopeOf(runDir);
    const release = claim(p.lock);
    try {
      if (!pendingFiles(p).length) freezeLegacy(p, scope, loadWriter(p, scope), true);
      return true;
    } finally { release(); }
  } catch { return false; }
}

function commit(p: Paths, scope: Scope, ledger: Ledger, intent: Intent): Row | undefined {
  const { input, queuedAt } = intent;
  const hash = key(input);
  const fingerprint = digest(input);
  if (ledger.seen.has(hash)) {
    const previous = ledger.rows.get(hash);
    if (previous?.fingerprint === fingerprint) return previous;
    append(p.issues, JSON.stringify({ issue: "conflict", hash, fingerprint }));
    return undefined;
  }
  const seq = ledger.keys.length + 1;
  const event = makeEvent(scope, seq, input, new Date().toISOString(), input.occurredAt ?? queuedAt);
  append(p.log, encoded(event, fingerprint));
  append(p.index, hash);
  ledger.keys.push(hash);
  ledger.seen.add(hash);
  const row = { event, fingerprint };
  ledger.rows.set(hash, row);
  return row;
}

function lock(p: Paths) {
  const deadline = Date.now() + 1500;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try { return claim(p.lock); }
    catch (err) {
      if (Date.now() >= deadline || !(err instanceof Error && (err.message === "Target already in use" ||
          ["EEXIST", "ENOENT", "EPERM", "EBUSY"].includes((err as NodeJS.ErrnoException).code ?? "")))) throw err;
      Atomics.wait(pause, 0, 0, 5);
    }
  }
}

function parseIntent(text: string, scope: Scope): Intent | undefined {
  try {
    const raw = JSON.parse(text);
    const intent = { scopeHash: digest(scope), input: sanitize(raw.input), queuedAt: timestamp(raw.queuedAt) };
    if (JSON.stringify({ ...intent, checksum: digest(intent) }) === text) return intent;
  } catch { /* quarantine malformed input without copying its contents */ }
}

/** Match business outbox entries to the same pending publication without exposing the event. */
export function pendingKeys(runDir: string): Set<string> {
  const result = new Set<string>();
  try {
    const scope = scopeOf(runDir);
    const p = paths(runDir);
    for (const name of pendingFiles(p)) {
      const intent = parseIntent(readText(path.join(p.pending, name)), scope);
      if (intent) result.add(key(intent.input));
    }
  } catch { /* Unreadable rows cannot safely be deduplicated. */ }
  return result;
}

function drain(p: Paths, scope: Scope, requested?: Input): TraceEvent | undefined {
  // Background recovery must not wait for active writers on the service thread.
  const release = requested ? lock(p) : claim(p.lock);
  try {
    let ledger = loadWriter(p, scope);
    for (const name of pendingFiles(p)) {
      const file = path.join(p.pending, name);
      const text = readText(file);
      const intent = parseIntent(text, scope);
      if (!intent) append(p.issues, JSON.stringify({ issue: "invalid_pending", hash: digest(text) }));
      else {
        if (!ledger.keys.length && intent.input.type !== "run.created") ledger = freezeLegacy(p, scope, ledger);
        commit(p, scope, ledger, intent);
      }
      // Both event and source index (or the quarantine marker) have been flushed.
      fs.unlinkSync(file);
    }
    if (writers.size >= 8) writers.delete(writers.keys().next().value!);
    writers.set(p.dir, { stamp: digest(scope) + writerStamp(p), ledger });
    if (requested) {
      // A competing writer may already have acknowledged our pending file.
      const row = ledger.rows.get(key(requested));
      if (row?.fingerprint === digest(requested)) return structuredClone(row.event);
    }
  } finally { release(); }
}

export function recordTrace(runDir: string, raw: TraceInput): TraceEvent {
  let event: TraceEvent | undefined;
  try {
    const scope = scopeOf(runDir);
    const input = sanitize(raw);
    const p = paths(runDir);
    fs.mkdirSync(p.pending, { recursive: true, mode: 0o700 });
    const intent = { scopeHash: digest(scope), input, queuedAt: new Date().toISOString() };
    // Break millisecond ties by the monotonic clock, never by a random UUID.
    const order = process.hrtime.bigint().toString().padStart(20, "0");
    const file = path.join(p.pending, Date.now() + "-" + order + "-" + randomUUID() + ".json");
    publish(file, JSON.stringify({ ...intent, checksum: digest(intent) }));
    event = drain(p, scope, input);
  } catch { throw new Error("Trace write unavailable"); }
  if (!event) throw new Error("Trace source event conflict");
  return event;
}

/** Instrumentation never changes execution or retries a business operation. */
export function appendTrace(runDir: string, input: TraceInput): TraceEvent | undefined {
  try { return recordTrace(runDir, input); }
  catch { return undefined; }
}

export function recoverTrace(runDir: string): boolean {
  try {
    const scope = scopeOf(runDir);
    const p = paths(runDir);
    if (pendingFiles(p).length) drain(p, scope);
    return true;
  } catch { return false; } // Keep pending writes visible for later recovery.
}
