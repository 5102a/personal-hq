// From the SF package after build: node scripts/pa-soak.mjs --mode smoke|soak --out NEW_DIRECTORY
// This observes the synthetic loopback boundary only. It never dispatches a real executor.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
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

async function observeRound({ dist, root, anchor, round }) {
  const { startPaServer } = await import(dist + "src/pa/http.js");
  const { createPaClient } = await import(dist + "src/pa/client.js");
  const { PaLedger } = await import(dist + "src/pa/ledger.js");

  async function withServer(home, check) {
    const ledger = new PaLedger(home, ["local"]);
    const grant = { token: randomUUID(), scope, operations };
    let enabled = true;
    let calls = 0;
    const server = await startPaServer({
      grants: () => enabled ? [grant] : [],
      handle: (req, allowed) => { calls++; return ledger.handle(req, allowed); },
    });
    try {
      const options = { ...grant, url: server.url };
      const { request } = createPaClient(options);
      const send = async body => {
        const reply = await request(body);
        assert.equal(reply.kind, "PAResult", body.op + " failed: " + reply.body.code);
        assert.equal(reply.recovery, undefined, "unexpected cursor reset");
        return reply.body;
      };
      const revoke = async body => {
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
  const fixed = await withServer(path.join(root, "anchor"), async ({ ledger, send }) => {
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
  const home = fs.mkdtempSync(path.join(root, "round-"));
  const id = "probe-" + round;
  const before = await withServer(home, async ({ ledger, send, options }) => {
    let attempts = 0;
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

  const evidence = await withServer(home, async ({ ledger, send, revoke }) => {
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
  fs.rmSync(home, { recursive: true, maxRetries: 3 });
  return { anchor: fixed, evidence };
}

const roundTimeoutMs = 30_000;
const maxGapMs = 90_000;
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
        timer = setTimeout(() => reject(Error("round made no progress within 30 seconds")), roundTimeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

export async function runSoak(mode, out, dist = new URL("../dist/", import.meta.url).href) {
  if (!["smoke", "soak"].includes(mode) || !out) throw Error("expected --mode smoke|soak --out NEW_DIRECTORY");
  const { writeJsonAtomic } = await import(dist + "src/engine/gate.js");
  fs.mkdirSync(out); // Exclusive reservation. Never resume, merge or overwrite an earlier observation.
  const targetMs = mode === "soak" ? 72 * 60 * 60 * 1000 : 1000;
  const intervalMs = mode === "soak" ? 60_000 : 1000;
  const start = now();
  const report = {
    mode, status: "running", scope: "synthetic-loopback", pid: process.pid,
    startedAt: new Date(start.wall).toISOString(), targetMs, intervalMs, maxGapMs, roundTimeoutMs,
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
      report.lastRoundMs = checkedGap(begin, end, roundTimeoutMs);
      const gapMs = previous ? checkedGap(previous, end) : 0;
      report.largestGapMs = Math.max(report.largestGapMs, gapMs);
      first ??= end;
      previous = end;
      anchor ??= result.anchor;
      report.observedMs = Math.floor(Math.min(end.wall - first.wall, end.steady - first.steady));
      fs.appendFileSync(path.join(out, "rounds.jsonl"), JSON.stringify({
        round, at: new Date(end.wall).toISOString(), gapMs, durationMs: report.lastRoundMs,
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
    report.qualified72h = mode === "soak";
    publish();
    return report;
  } catch (error) {
    report.status = "failed";
    report.qualified72h = false;
    report.error = error.message;
    publish();
    throw error;
  } finally {
    if (root) fs.rmSync(root, { recursive: true, maxRetries: 3 });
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
} else if (isMainThread && process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { values } = parseArgs({ options: { mode: { type: "string" }, out: { type: "string" } } });
  console.log(JSON.stringify(await runSoak(values.mode, values.out)));
}
