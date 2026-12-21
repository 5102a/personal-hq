// From the SF package after build:
//   node scripts/pa-soak.mjs --mode smoke|soak --out NEW_DIRECTORY
//   node scripts/pa-soak.mjs --mode summary --in EXISTING_DIRECTORY
// This observes the synthetic loopback boundary only. It never dispatches a real executor.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

const scope = { factoryId: "synthetic", projectId: "soak", callerId: "observer" };
const operations = ["capabilities", "submit", "get", "events", "exceptions", "cancel"];
const submit = requirementId => ({
  op: "submit", requirementId, idempotencyKey: requirementId, expectedRevision: 0,
  intent: { goal: "Test durable admission", constraints: ["Do not dispatch"], deliveryTarget: { level: "local" },
    acceptance: [{ criterionId: "one", text: "Only one owner" }] },
});
const get = requirementId => ({ op: "get", requirementId });
const accepted = requirementId => ({ op: "submit", requirementId, revision: 1, outcome: "accepted" });

async function observeRound(data) {
  const progress = { phase: "init", op: "import" };
  try {
    return await observeRoundBody(data, progress);
  } catch (error) {
    if (error && typeof error === "object") {
      if (typeof error.phase !== "string") error.phase = progress.phase;
      if (typeof error.op !== "string") error.op = progress.op;
    }
    throw error;
  }
}

async function observeRoundBody({ dist, root, anchor, round }, progress) {
  const mark = (phase, op) => { progress.phase = phase; progress.op = op; };
  const { startPaServer } = await import(dist + "src/pa/http.js");
  const { createPaClient } = await import(dist + "src/pa/client.js");
  const { PaLedger } = await import(dist + "src/pa/ledger.js");

  async function withServer(home, phase, check) {
    mark(phase, "start-server");
    const ledger = new PaLedger(home, ["local"]);
    const grant = { token: randomUUID(), scope, operations };
    let enabled = true;
    let calls = 0;
    const server = await startPaServer({
      grants: () => enabled ? [grant] : [],
      handle: (req, allowed) => { calls++; return ledger.handle(req, allowed); },
      keepAlive: false,
    });
    try {
      const options = { ...grant, url: server.url };
      const { request } = createPaClient(options);
      const send = async body => {
        mark(phase, body.op);
        const reply = await request(body);
        assert.equal(reply.kind, "PAResult", body.op + " failed: " + reply.body.code);
        assert.equal(reply.recovery, undefined, "unexpected cursor reset");
        return reply.body;
      };
      const revoke = async body => {
        mark(phase, "revoke");
        const before = calls;
        enabled = false;
        const { paPath } = await import(dist + "src/pa/protocol.js");
        const req = { apiVersion: "software-factory/pa-v0.11", kind: "PARequest", requestId: randomUUID(), scope, body };
        const res = await fetch(server.url + paPath(req), {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
          headers: { authorization: "Bearer " + grant.token, "content-type": "application/json" },
          body: JSON.stringify(req),
        });
        await res.body?.cancel();
        assert.equal(res.status, 401);
        assert.equal(calls, before, "revoked replay reached the ledger");
        return res.status;
      };
      return await check({ ledger, send, revoke, options });
    } finally {
      await server.close();
    }
  }

  // Read the original snapshot before replay. A missing ledger must never be silently reseeded.
  const original = "in-flight";
  const fixed = await withServer(path.join(root, "anchor"), "anchor", async ({ ledger, send }) => {
    if (!anchor) {
      assert.equal(round, 1);
      assert.deepEqual(await send(submit(original)), accepted(original));
      const before = await send(get(original));
      assert.equal(before.cursor.seq, 1);
      assert.equal(ledger.claim(scope, original, 1, "original-owner"), true);
      anchor = { after: before.cursor, snapshot: await send(get(original)) };
    }
    assert.deepEqual(await send(get(original)), anchor.snapshot);
    assert.equal(anchor.snapshot.status, "running");
    assert.equal(ledger.get(scope, original).runId, "original-owner");
    assert.equal(ledger.claim(scope, original, 1, "replacement"), false);
    assert.deepEqual(await send(submit(original)), accepted(original));
    const page = await send({ op: "events", requirementId: original, after: anchor.after, limit: 2 });
    assert.deepEqual(page.events.map(e => e.seq), [2]);
    assert.deepEqual(page.next, anchor.snapshot.cursor);
    return anchor;
  });

  // Keep disk usage constant. Every round has a fresh, independent race and cancellation.
  mark("before", "prepare");
  const home = fs.mkdtempSync(path.join(root, "round-"));
  const id = "probe-" + round;
  const before = await withServer(home, "before", async ({ ledger, send, options }) => {
    let attempts = 0;
    mark("before", "submit");
    const lost = createPaClient({ ...options, fetch: async (url, init) => {
      const res = await fetch(url, init);
      if (JSON.parse(init.body).body.op === "submit") {
        attempts++;
        assert.equal(res.status, 200);
        await res.body.cancel();
        throw new DOMException("synthetic lost receipt", "TimeoutError");
      }
      return res;
    } });
    const recovered = await lost.request(submit(id));
    assert.equal(recovered.body.op, "get");
    assert.equal(recovered.body.status, "accepted");
    assert.equal(attempts, 1);
    const receipt = await send(submit(id));
    assert.deepEqual(receipt, accepted(id));
    const after = recovered.body.cursor;
    assert.equal(after.seq, 1);

    mark("before", "claim");
    const contender = new Worker(new URL(import.meta.url), { execArgv: [], workerData: { task: "claim", dist, home, id } });
    try {
      await once(contender, "message");
      const result = once(contender, "message");
      contender.postMessage("start");
      const first = ledger.claim(scope, id, 1, "first");
      const [second] = await result;
      assert.deepEqual([first, second].sort(), [false, true]);
      const owner = ledger.get(scope, id).runId;
      assert.equal(owner, first ? "first" : "second");
      const cancel = { op: "cancel", requirementId: id, expectedRevision: 1, idempotencyKey: "stop" };
      const ack = await send(cancel);
      assert.equal(ack.outcome, "cancel_requested");
      assert.equal(ledger.claimCancellation(scope, id, 1, owner), true);
      const snapshot = await send(get(id));
      assert.equal(snapshot.status, "cancel_requested");
      return { owner, after, cancel, ack, snapshot, attempts };
    } finally {
      await contender.terminate();
    }
  });

  const evidence = await withServer(home, "evidence", async ({ ledger, send, revoke }) => {
    const snapshot = await send(get(id));
    assert.deepEqual(snapshot, before.snapshot);
    assert.equal(ledger.get(scope, id).runId, before.owner);
    assert.deepEqual(await send(submit(id)), accepted(id));
    assert.deepEqual(await send(before.cancel), before.ack);
    assert.equal(ledger.claim(scope, id, 1, "redelivery"), false);
    assert.equal(ledger.claimCancellation(scope, id, 1, before.owner), false);
    const alerts = await send({ op: "exceptions", requirementId: id, revision: 1 });
    assert.deepEqual(alerts.items.map(e => e.category), ["needs_reconciliation"]);
    const events = after => send({ op: "events", requirementId: id, after, limit: 2 });
    const page = await events(before.after);
    assert.deepEqual(await events(before.after), page);
    const tail = await events(page.next);
    const stream = [...page.events, ...tail.events];
    assert.deepEqual(stream.map(e => e.type), ["status_changed", "exception_changed", "cancel_requested"]);
    assert.equal(new Set(stream.map(e => e.eventId)).size, 3);
    assert.deepEqual(tail.next, snapshot.cursor);
    assert.deepEqual((await events(tail.next)).events, []);
    return {
      requirementId: id, owner: before.owner, attemptsBeforeReplay: before.attempts,
      before: before.snapshot.status, after: snapshot.status, redelivered: false,
      exception: alerts.items[0].category, sequences: stream.map(e => e.seq), revokedStatus: await revoke(submit(id)),
    };
  });
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  return { anchor: fixed, evidence };
}

export const SOAK_TARGET_MS = 72 * 60 * 60 * 1000;
export const SOAK_INTERVAL_MS = 60_000;
export const SMOKE_TARGET_MS = 1000;
export const SMOKE_INTERVAL_MS = 1000;
export const MAX_GAP_MS = 90_000;
export const ROUND_TIMEOUT_MS = 30_000;

const roundTimeoutMs = ROUND_TIMEOUT_MS;
const maxGapMs = MAX_GAP_MS;
const now = () => ({ wall: Date.now(), steady: performance.now() });

// Sleep or a clock adjustment must not turn a short observation into a pass.
export function checkedGap(previous, current, limit = maxGapMs) {
  const wall = current.wall - previous.wall;
  const steady = current.steady - previous.steady;
  if (Math.min(wall, steady) <= 0) throw Error("observation clock did not advance");
  if (Math.max(wall, steady) > limit) throw Error("observation gap exceeded limit");
  return Math.ceil(Math.max(wall, steady));
}

async function boundedRound(data) {
  const worker = new Worker(new URL(import.meta.url), { execArgv: [], workerData: { task: "observe", ...data } });
  let timer;
  try {
    return await Promise.race([
      once(worker, "message").then(([value]) => value),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = Error("round made no progress within 30 seconds");
          error.code = "ROUND_TIMEOUT";
          error.phase = "round";
          error.op = "timeout";
          reject(error);
        }, roundTimeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

const SAFE_FAILURE_PHASES = new Set(["init", "anchor", "before", "evidence", "round"]);
const SAFE_ERROR_CODE = /^[A-Z][A-Z0-9_]{1,47}$/;
const SAFE_CAUSE_CODE = /^(?:[A-Z][A-Z0-9_]{1,47}|TimeoutError|AbortError|stream_terminated|TypeError|unknown)$/;
const SAFE_OP = /^[a-z][a-z0-9-]{0,39}$/;

function basenameOf(value) {
  return value.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "file";
}

// Keep failure diagnostics useful without echoing local paths or credentials.
function sanitizeErrorMessage(message) {
  if (typeof message !== "string" || !message) return "unknown error";
  return message
    .replace(/file:\/\/\/[^\s'"`]+/gi, value => "[path]/" + basenameOf(value.replace(/^file:\/\/\//i, "")))
    .replace(/\\\\[^\s'"`)]+/g, value => "[path]/" + basenameOf(value))
    .replace(/\b[A-Za-z]:[\\/][^\s'"`]+/g, value => "[path]/" + basenameOf(value))
    .replace(/(^|[\s'"`(])(\/(?:[^\s'"`)]+\/)+[^\s'"`)]+)/g, (_, prefix, value) => prefix + "[path]/" + basenameOf(value));
}

function causeCodeOf(error) {
  const seen = new Set();
  let current = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object" && !seen.has(current); depth++) {
    seen.add(current);
    if (typeof current.code === "string" && SAFE_CAUSE_CODE.test(current.code)) return current.code;
    if (current.name === "TimeoutError" || current.name === "AbortError") return current.name;
    current = current.cause;
  }
  return "none";
}

function describeFailure(error) {
  const object = error && typeof error === "object" ? error : {};
  const phase = typeof object.phase === "string" && SAFE_FAILURE_PHASES.has(object.phase) ? object.phase : "unknown";
  const op = typeof object.op === "string" && SAFE_OP.test(object.op) ? object.op : "unknown";
  const attempt = Number.isInteger(object.attempts) && object.attempts > 0 && object.attempts <= 10 ? object.attempts : null;
  let errorCode;
  let errorCause;
  if (object.name === "Interrupted") {
    errorCode = "PA_CONNECTION_INTERRUPTED";
    errorCause = typeof object.code === "string" && SAFE_CAUSE_CODE.test(object.code) ? object.code : "unknown";
  } else {
    if (typeof object.code === "string" && SAFE_ERROR_CODE.test(object.code)) errorCode = object.code;
    else if (typeof object.name === "string" && object.name !== "Error" && /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(object.name)) errorCode = object.name;
    else errorCode = "ERROR";
    errorCause = causeCodeOf(error);
  }
  return { phase, op, attempt, errorCode, errorCause };
}

export async function runSoak(mode, out, dist = new URL("../dist/", import.meta.url).href) {
  if (!["smoke", "soak"].includes(mode) || !out) throw Error("expected --mode smoke|soak --out NEW_DIRECTORY");
  const { writeJsonAtomic } = await import(dist + "src/engine/gate.js");
  fs.mkdirSync(out); // Exclusive reservation. Never resume, merge or overwrite an earlier observation.
  const targetMs = mode === "soak" ? SOAK_TARGET_MS : SMOKE_TARGET_MS;
  const intervalMs = mode === "soak" ? SOAK_INTERVAL_MS : SMOKE_INTERVAL_MS;
  const start = now();
  const report = {
    mode, status: "running", scope: "synthetic-loopback", pid: process.pid,
    startedAt: new Date(start.wall).toISOString(), firstRoundAt: null, lastRoundAt: null,
    targetMs, intervalMs, maxGapMs, roundTimeoutMs,
    rounds: 0, largestGapMs: 0, lastRoundMs: 0, observedMs: 0, qualified72h: false,
  };
  function publish() {
    report.updatedAt = new Date().toISOString();
    report.elapsedMs = Math.floor(performance.now() - start.steady);
    writeJsonAtomic(path.join(out, "status.json"), report);
  }
  let root, first, previous, anchor;
  try {
    publish();
    root = fs.mkdtempSync(path.join(os.tmpdir(), "pa-soak-"));
    for (;;) {
      const begin = now();
      if (previous) checkedGap(previous, begin);
      const round = report.rounds + 1;
      const result = await boundedRound({ dist, root, anchor, round });
      const end = now();
      const roundAt = new Date(end.wall).toISOString();
      report.lastRoundMs = checkedGap(begin, end, roundTimeoutMs);
      const gapMs = previous ? checkedGap(previous, end) : 0;
      report.largestGapMs = Math.max(report.largestGapMs, gapMs);
      if (!first) {
        first = end;
        report.firstRoundAt = roundAt;
      }
      report.lastRoundAt = roundAt;
      previous = end;
      anchor ??= result.anchor;
      report.observedMs = Math.floor(Math.min(end.wall - first.wall, end.steady - first.steady));
      fs.appendFileSync(path.join(out, "rounds.jsonl"), JSON.stringify({
        round, at: roundAt, gapMs, durationMs: report.lastRoundMs,
        anchor: { status: anchor.snapshot.status, seq: anchor.snapshot.cursor.seq, owner: "original-owner",
          digest: createHash("sha256").update(JSON.stringify(result.anchor)).digest("hex") },
        ...result.evidence,
      }) + "\n");
      report.rounds = round;
      if (report.observedMs >= targetMs) break;
      publish();
      await delay(intervalMs);
    }
    report.status = "passed";
    report.qualified72h =
      mode === "soak" &&
      report.observedMs >= SOAK_TARGET_MS &&
      report.rounds >= 2 &&
      report.largestGapMs <= maxGapMs;
    publish();
    return report;
  } catch (error) {
    const failedRound = report.rounds + 1;
    const failure = describeFailure(error);
    report.status = "failed";
    report.qualified72h = false;
    report.error = sanitizeErrorMessage(error instanceof Error ? error.message : String(error));
    report.failedRound = failedRound;
    report.failedPhase = failure.phase;
    report.failedOp = failure.op;
    report.errorCode = failure.errorCode;
    report.errorCause = failure.errorCause;
    if (failure.attempt !== null) report.failedAttempt = failure.attempt;
    fs.appendFileSync(path.join(out, "failures.jsonl"), JSON.stringify({
      round: failedRound, at: new Date().toISOString(), phase: failure.phase, op: failure.op,
      ...(failure.attempt !== null ? { attempt: failure.attempt } : {}),
      causeCode: failure.errorCause,
    }) + "\n");
    publish();
    throw error;
  } finally {
    if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function isValidAnchor(anchor) {
  return Boolean(
    anchor &&
    typeof anchor === "object" &&
    anchor.status === "running" &&
    anchor.owner === "original-owner" &&
    typeof anchor.seq === "number" &&
    Number.isInteger(anchor.seq) &&
    anchor.seq >= 1 &&
    typeof anchor.digest === "string" &&
    /^[a-f0-9]{64}$/.test(anchor.digest),
  );
}

function anchorsEqual(a, b) {
  return Boolean(a && b) &&
    a.status === b.status &&
    a.seq === b.seq &&
    a.owner === b.owner &&
    a.digest === b.digest;
}

function hasValidEvidence(row) {
  return (
    row.requirementId === "probe-" + row.round &&
    row.attemptsBeforeReplay === 1 &&
    row.redelivered === false &&
    row.exception === "needs_reconciliation" &&
    Array.isArray(row.sequences) &&
    row.sequences.length === 3 &&
    row.sequences[0] === 2 &&
    row.sequences[1] === 3 &&
    row.sequences[2] === 4 &&
    row.revokedStatus === 401
  );
}

// Strictly read-only audit of an observation directory. Never writes, mutates, or echoes raw local paths.
export function summarizeSoak(dir, options = {}) {
  if (!dir || typeof dir !== "string") {
    throw Error("expected --mode summary --in EXISTING_DIRECTORY");
  }
  let stat;
  try {
    stat = fs.statSync(dir);
  } catch {
    throw Error("observation directory does not exist");
  }
  if (!stat.isDirectory()) {
    throw Error("observation path is not a directory");
  }

  const nowMs = typeof options.nowMs === "number" && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const violations = [];
  const addViolation = code => {
    if (!violations.includes(code)) violations.push(code);
  };

  let status = null;
  const statusPath = path.join(dir, "status.json");
  if (!fs.existsSync(statusPath)) {
    addViolation("missing_status_json");
  } else {
    try {
      const parsed = JSON.parse(fs.readFileSync(statusPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        status = parsed;
      } else {
        addViolation("invalid_status_json");
      }
    } catch {
      addViolation("invalid_status_json");
    }
  }

  const mode = status?.mode === "smoke" || status?.mode === "soak" ? status.mode : "unknown";
  const scope = typeof status?.scope === "string" && status.scope ? status.scope : "unknown";
  const reportedStatus = typeof status?.status === "string" ? status.status : null;
  const reportedTargetMs = typeof status?.targetMs === "number" && Number.isFinite(status.targetMs) ? status.targetMs : null;
  const reportedIntervalMs = typeof status?.intervalMs === "number" && Number.isFinite(status.intervalMs) ? status.intervalMs : null;
  const reportedMaxGapMs = typeof status?.maxGapMs === "number" && Number.isFinite(status.maxGapMs) ? status.maxGapMs : null;
  const reportedRoundTimeoutMs = typeof status?.roundTimeoutMs === "number" && Number.isFinite(status.roundTimeoutMs) ? status.roundTimeoutMs : null;
  const reportedObservedMs = typeof status?.observedMs === "number" && Number.isFinite(status.observedMs) ? status.observedMs : 0;
  const reportedRounds = typeof status?.rounds === "number" && Number.isInteger(status.rounds) && status.rounds >= 0 ? status.rounds : null;
  const reportedLargestGapMs = typeof status?.largestGapMs === "number" && Number.isFinite(status.largestGapMs) ? status.largestGapMs : 0;

  if (reportedMaxGapMs !== null && (reportedMaxGapMs <= 0 || reportedMaxGapMs > MAX_GAP_MS)) {
    addViolation("invalid_max_gap_config");
  }
  if (reportedRoundTimeoutMs !== null && (reportedRoundTimeoutMs <= 0 || reportedRoundTimeoutMs > ROUND_TIMEOUT_MS)) {
    addViolation("invalid_round_timeout_config");
  }

  const effectiveMaxGapMs = reportedMaxGapMs !== null && reportedMaxGapMs > 0 ? Math.min(reportedMaxGapMs, MAX_GAP_MS) : MAX_GAP_MS;
  const effectiveRoundTimeoutMs = reportedRoundTimeoutMs !== null && reportedRoundTimeoutMs > 0 ? Math.min(reportedRoundTimeoutMs, ROUND_TIMEOUT_MS) : ROUND_TIMEOUT_MS;

  const roundsPath = path.join(dir, "rounds.jsonl");
  let samples = 0;
  let firstRoundAt = null;
  let lastRoundAt = null;
  let firstRoundAtMs = null;
  let lastRoundAtMs = null;
  let prevAtMs = null;
  let maxRecordedGapMs = 0;
  let maxWallGapMs = 0;
  let maxRoundDurationMs = 0;
  let gapViolationCount = 0;
  let firstAnchor = null;
  let anchorConsistent = true;
  let invariantsPassed = true;

  if (!fs.existsSync(roundsPath)) {
    if ((reportedRounds !== null && reportedRounds > 0) || reportedStatus === "passed") {
      addViolation("missing_rounds_jsonl");
      anchorConsistent = false;
      invariantsPassed = false;
    }
  } else {
    const raw = fs.readFileSync(roundsPath, "utf8");
    const lines = raw.trim().length === 0 ? [] : raw.replace(/\r?\n$/, "").split(/\r?\n/);
    for (const line of lines) {
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        addViolation("malformed_round_line");
        anchorConsistent = false;
        invariantsPassed = false;
        continue;
      }
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        addViolation("malformed_round_line");
        anchorConsistent = false;
        invariantsPassed = false;
        continue;
      }
      samples++;
      if (row.round !== samples) {
        addViolation("non_sequential_round");
      }

      const atMs = typeof row.at === "string" ? Date.parse(row.at) : Number.NaN;
      if (!Number.isFinite(atMs)) {
        addViolation("invalid_round_timestamp");
      } else {
        if (firstRoundAtMs === null) {
          firstRoundAtMs = atMs;
          firstRoundAt = row.at;
        }
        lastRoundAtMs = atMs;
        lastRoundAt = row.at;
        if (prevAtMs !== null) {
          const wallDeltaMs = atMs - prevAtMs;
          if (wallDeltaMs <= 0) {
            addViolation("clock_non_monotonic");
          } else {
            maxWallGapMs = Math.max(maxWallGapMs, Math.ceil(wallDeltaMs));
            if (wallDeltaMs > effectiveMaxGapMs) {
              gapViolationCount++;
              addViolation("wall_gap_exceeded");
            }
          }
        }
        prevAtMs = atMs;
      }

      if (typeof row.durationMs !== "number" || !Number.isFinite(row.durationMs) || row.durationMs <= 0 || row.durationMs > effectiveRoundTimeoutMs) {
        addViolation("round_duration_out_of_bounds");
      } else {
        maxRoundDurationMs = Math.max(maxRoundDurationMs, row.durationMs);
      }

      if (samples === 1) {
        if (row.gapMs !== 0) {
          gapViolationCount++;
          addViolation("warmup_round_nonzero_gap");
        }
      } else if (typeof row.gapMs !== "number" || !Number.isFinite(row.gapMs) || row.gapMs <= 0) {
        gapViolationCount++;
        addViolation("recorded_gap_invalid");
      } else {
        maxRecordedGapMs = Math.max(maxRecordedGapMs, row.gapMs);
        if (row.gapMs > effectiveMaxGapMs) {
          gapViolationCount++;
          addViolation("recorded_gap_exceeded");
        }
      }

      if (firstAnchor === null) {
        if (!isValidAnchor(row.anchor)) {
          anchorConsistent = false;
          addViolation("invalid_anchor");
        } else {
          firstAnchor = row.anchor;
        }
      } else if (!isValidAnchor(row.anchor) || !anchorsEqual(firstAnchor, row.anchor)) {
        anchorConsistent = false;
        addViolation("anchor_drift");
      }

      if (!hasValidEvidence(row)) {
        invariantsPassed = false;
        addViolation("evidence_invariant_failed");
      }
    }
  }

  if (samples === 0) {
    anchorConsistent = false;
    invariantsPassed = false;
  }

  const warmupRounds = samples > 0 ? 1 : 0;
  const effectiveSamples = Math.max(0, samples - warmupRounds);
  const roundsWallSpanMs =
    samples >= 2 && firstRoundAtMs !== null && lastRoundAtMs !== null
      ? Math.max(0, Math.floor(lastRoundAtMs - firstRoundAtMs))
      : 0;
  const effectiveObservedMs = samples >= 2 ? Math.max(0, Math.min(reportedObservedMs, roundsWallSpanMs)) : 0;
  const largestGapMs = Math.max(reportedLargestGapMs, maxRecordedGapMs, maxWallGapMs);

  if (reportedRounds !== null && samples !== reportedRounds) {
    addViolation("round_count_mismatch");
  }
  if (largestGapMs > effectiveMaxGapMs) {
    addViolation("gap_limit_exceeded");
  }
  if (mode === "smoke" && status?.qualified72h === true) {
    addViolation("smoke_cannot_qualify_72h");
  }
  if (status && mode === "unknown") {
    addViolation("unknown_mode");
  }

  let derivedStatus;
  if (!status) {
    derivedStatus = "invalid";
  } else if (reportedStatus === "running") {
    const updatedMs = typeof status.updatedAt === "string" ? Date.parse(status.updatedAt) : Number.NaN;
    if (!Number.isFinite(updatedMs) || nowMs - updatedMs > effectiveMaxGapMs) {
      derivedStatus = "interrupted";
      addViolation("run_interrupted_stale");
    } else {
      derivedStatus = "running";
      addViolation("run_in_progress");
    }
  } else if (reportedStatus === "failed") {
    derivedStatus = "failed";
    addViolation("run_failed");
  } else if (reportedStatus === "passed") {
    if (samples < 2) {
      addViolation("insufficient_samples");
    }
    if (mode === "smoke" && effectiveObservedMs < SMOKE_TARGET_MS) {
      addViolation("smoke_duration_not_met");
    }
    if (mode === "soak") {
      if (reportedTargetMs === null || reportedTargetMs < SOAK_TARGET_MS) {
        addViolation("soak_target_below_72h");
      }
      if (effectiveObservedMs < SOAK_TARGET_MS) {
        addViolation("soak_duration_not_met");
      }
      if (status.qualified72h !== true) {
        addViolation("status_not_qualified_72h");
      }
    }
    derivedStatus = violations.length === 0 ? "passed" : "invalid";
  } else {
    addViolation("unknown_status");
    derivedStatus = "invalid";
  }

  const qualified72h =
    mode === "soak" &&
    derivedStatus === "passed" &&
    status?.qualified72h === true &&
    reportedTargetMs !== null &&
    reportedTargetMs >= SOAK_TARGET_MS &&
    effectiveObservedMs >= SOAK_TARGET_MS &&
    samples >= 2 &&
    samples === reportedRounds &&
    largestGapMs <= MAX_GAP_MS &&
    gapViolationCount === 0 &&
    anchorConsistent &&
    invariantsPassed &&
    violations.length === 0;

  return {
    schemaVersion: "pa-soak-summary/v1",
    readOnly: true,
    mode,
    scope,
    status: derivedStatus,
    reportedStatus,
    startedAt: typeof status?.startedAt === "string" ? status.startedAt : null,
    updatedAt: typeof status?.updatedAt === "string" ? status.updatedAt : null,
    firstRoundAt,
    lastRoundAt,
    targetMs: reportedTargetMs,
    intervalMs: reportedIntervalMs,
    maxGapMs: reportedMaxGapMs,
    roundTimeoutMs: reportedRoundTimeoutMs,
    reportedObservedMs,
    roundsWallSpanMs,
    effectiveObservedMs,
    warmupRounds,
    samples,
    effectiveSamples,
    reportedRounds,
    largestGapMs,
    maxRecordedGapMs,
    maxWallGapMs,
    maxRoundDurationMs,
    gapViolationCount,
    anchorDigest: firstAnchor?.digest ?? null,
    anchorConsistent,
    invariantsPassed,
    qualified72h,
    violations,
  };
}

function isEntrypoint() {
  if (!isMainThread || !process.argv[1]) return false;
  try {
    return pathToFileURL(fs.realpathSync(process.argv[1])).href === pathToFileURL(fs.realpathSync(fileURLToPath(import.meta.url))).href;
  } catch {
    return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
  }
}

if (!isMainThread && workerData?.task === "claim") {
  const { dist, home, id } = workerData;
  const { PaLedger } = await import(dist + "src/pa/ledger.js");
  const ledger = new PaLedger(home);
  const start = once(parentPort, "message");
  parentPort.postMessage("ready");
  await start;
  parentPort.postMessage(ledger.claim(scope, id, 1, "second"));
} else if (!isMainThread && workerData?.task === "observe") {
  parentPort.postMessage(await observeRound(workerData));
} else if (isEntrypoint()) {
  const { values } = parseArgs({
    options: {
      mode: { type: "string" },
      out: { type: "string" },
      in: { type: "string" },
    },
  });
  if (values.mode === "summary") {
    if (values.out) throw Error("summary mode is read-only; pass --in EXISTING_DIRECTORY without --out");
    console.log(JSON.stringify(summarizeSoak(values.in)));
  } else {
    console.log(JSON.stringify(await runSoak(values.mode, values.out)));
  }
}
