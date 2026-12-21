import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import { DaemonLockError, acquireDaemonLock } from "../src/daemon/lock.js";
import { PaLedger } from "../src/pa/ledger.js";

const samples = JSON.parse(fs.readFileSync(new URL("../../docs/examples/pa-v0.11.json", import.meta.url), "utf8"));
const ops = samples.capabilities.response.body.operations;
const { scope, body } = samples.submit.request;
const id = body.requirementId;
const other = { ...scope, callerId: "other" };

function setup(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pa-ledger-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ledger = new PaLedger(root);
  const send = (body: any, owner = scope) => new PaLedger(root).handle({ ...samples.submit.request, body, scope: owner }, ops).body;
  return { ledger, send, root };
}

test("persistent writes replay before revision checks but never before authorization", t => {
  const { ledger, send } = setup(t);
  assert.deepEqual(send(body), samples.submit.response.body);
  assert.deepEqual(send(samples.revise.request.body), samples.revise.response.body);
  assert.deepEqual(ledger.handle(samples.retry.request, ops), samples.retry.response);
  assert.equal(ledger.handle(samples.retry.request, []).body.code, "forbidden");
  assert.equal(send(samples.conflict.request.body).code, "idempotency_conflict");
  assert.equal(send({ ...body, idempotencyKey: "duplicate" }).code, "revision_conflict");
  assert.equal(send({ op: "get", requirementId: id }, other).code, "not_found");
  assert.equal(ledger.get(other, id), undefined);
  assert.equal(send(body, { ...scope, projectId: "second" }).revision, 1);
  assert.equal(ledger.get(scope, id).revision, 2);
});

test("list and events bind cursors to query, owner, stream and sequence", t => {
  const { ledger, send } = setup(t);
  send(body);
  send({ ...body, requirementId: "report-2", idempotencyKey: "second" });
  const query = samples.list.request.body;
  const page = send(query);
  assert.deepEqual(page.items, samples.list.response.body.items);
  assert.equal(send({ ...query, after: page.next }).items[0].requirementId, "report-2");
  assert.equal(send({ ...query, after: page.next, limit: 2 }).code, "invalid_cursor");
  assert.equal(send({ ...query, after: page.next }, other).code, "invalid_cursor");
  const after = ledger.get(scope, id).cursor;
  send(samples.revise.request.body);
  const events = { op: "events", requirementId: id, after, limit: 1 };
  assert.equal(send(events).events[0].revision, 2);
  assert.equal(send({ ...events, after: { ...after, seq: 2 } }).code, "invalid_cursor");
  assert.equal(send({ ...events, requirementId: "report-2" }).code, "invalid_cursor");
  const next = send(events).next;
  assert.deepEqual(send({ ...events, after: next }).next, next);
  assert.equal(send({ ...query, after: page.next }).code, "cursor_expired");
});

test("claim is exclusive and cancellation requires reconciliation", t => {
  const { ledger, send } = setup(t);
  send(body);
  assert.equal(ledger.claim(other, id, 1, "r"), false);
  assert.equal(ledger.claim(scope, id, 1, "r"), true);
  assert.equal(ledger.claim(scope, id, 1, "r2"), false);
  assert.equal(send(samples.revise.request.body).code, "needs_reconciliation");
  assert.equal(send(samples.relay.request.body).code, "stale_decision");
  assert.equal(send({ ...samples.cancel.request.body, expectedRevision: 1 }).outcome, "cancel_requested");
  assert.equal(send(samples.exceptions.request.body).items[0].category, "needs_reconciliation");
  assert.equal(ledger.finish(scope, id, 1, "r", { status: "failed" }), false);
  assert.equal(ledger.finish(scope, id, 1, "r", { status: "cancelled" }), true);
  assert.deepEqual(ledger.pending(scope), []);
  assert.equal(send({ ...samples.revise.request.body, idempotencyKey: "new" }).code, "invalid_transition");
});

test("only the current owner can attach complete evidence and later reopen", t => {
  const { ledger, send } = setup(t);
  send(body);
  ledger.claim(scope, id, 1, "run-2");
  const criteria = samples.completed.response.body.criteria;
  assert.equal(ledger.finish(scope, id, 1, "run-2", { status: "completed", criteria: criteria.slice(1) }), false);
  assert.equal(ledger.finish(scope, id, 1, "run-2", { status: "completed", criteria }), true);
  assert.equal(ledger.finish(scope, id, 1, "run-2", { status: "reopened" }), true);
  assert.equal(ledger.get(scope, id).criteria[0].local.status, "unknown");
  assert.equal(send(samples.revise.request.body).revision, 2);
  assert.equal(ledger.finish(scope, id, 1, "run-2", { status: "completed", criteria }), false);
});

test("concurrent writers produce one acceptance and only one run owner", { timeout: 15000 }, async t => {
  const { root, ledger, send } = setup(t);
  const moduleUrl = new URL("../src/pa/ledger.js", import.meta.url).href;
  const workers = Array.from({ length: 4 }, (_, index) => new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const { moduleUrl, request, root, ops, index } = workerData;
    import(moduleUrl).then(({ PaLedger }) => {
      const ledger = new PaLedger(root);
      parentPort.once("message", () => {
        const result = ledger.handle(request, ops);
        const claimed = ledger.claim(request.scope, request.body.requirementId, 1, "owner-" + index);
        parentPort.once("message", owner => {
          parentPort.postMessage(ledger.claimCancellation(request.scope, request.body.requirementId, 1, owner));
        });
        parentPort.postMessage({ result, claimed });
      });
      parentPort.postMessage("ready");
    });
  `, { eval: true, workerData: { moduleUrl, root, request: samples.submit.request, ops, index } }));
  t.after(async () => { await Promise.all(workers.map(worker => worker.terminate())); });
  const receive = (worker: Worker) => new Promise<any>((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
  });
  await Promise.all(workers.map(receive));
  const responses = Promise.all(workers.map(receive));
  for (const worker of workers) worker.postMessage("start");
  const results = await responses;
  for (const item of results) assert.deepEqual(item.result, samples.submit.response);
  assert.equal(results.filter(item => item.claimed).length, 1);
  assert.equal(ledger.get(scope, id).cursor.seq, 2);
  const owner = ledger.get(scope, id).runId;
  send({ ...samples.cancel.request.body, expectedRevision: 1 });
  const cancellations = Promise.all(workers.map(receive));
  for (const worker of workers) worker.postMessage(owner);
  assert.equal((await cancellations).filter(Boolean).length, 1);
  assert.equal(new PaLedger(root).claimCancellation(scope, id, 1, owner), false);
});

test("unclaimed cancellation and ledger corruption both prevent new dispatch", t => {
  const { root, ledger, send } = setup(t);
  send(body);
  send({ ...samples.cancel.request.body, expectedRevision: 1 });
  assert.equal(ledger.claim(scope, id, 1, "late"), false);
  assert.equal(ledger.finish(scope, id, 1, undefined, { status: "cancelled" }), true);
  const file = path.join(root, "pa-v0.11", "ledger.json");
  fs.writeFileSync(file, "{");
  assert.equal(send(body).code, "unavailable");
  assert.equal(fs.readFileSync(file, "utf8"), "{");
});

test("blocked work is rechecked by the same owner without dispatch or duplicate events", t => {
  const { ledger, send } = setup(t);
  send(body);
  ledger.claim(scope, id, 1, "run-2");
  const blocked = { status: "blocked" as const, exceptions: [{ id: "check", category: "needs_reconciliation",
    severity: "warning", summary: "待核对" }] };
  assert.equal(ledger.finish(scope, id, 1, "run-2", blocked), true);
  const cursor = ledger.get(scope, id).cursor;
  assert.equal(ledger.finish(scope, id, 1, "run-2", blocked), true);
  assert.deepEqual(ledger.get(scope, id).cursor, cursor);
  assert.equal(ledger.pending(scope)[0]?.runId, "run-2");
  assert.equal(ledger.claim(scope, id, 1, "again"), false);
  assert.equal(send(samples.revise.request.body).code, "needs_reconciliation");
  const complete = { status: "completed" as const, criteria: samples.completed.response.body.criteria };
  assert.equal(ledger.finish(scope, id, 1, "again", complete), false);
  assert.equal(ledger.finish(scope, id, 1, "run-2", complete), true);
});

test("a resumable run blocks revision until terminal, cancellation is scoped to the current owner", t => {
  const { root, ledger, send } = setup(t);
  send(body);
  assert.equal(ledger.claim(scope, id, 1, "first"), true);
  assert.equal(ledger.finish(scope, id, 1, "first", { status: "blocked", exceptions: [
    { id: "pending", category: "blocked_wait", severity: "warning", summary: "等待审批" },
  ] }), true);
  assert.equal(send(samples.revise.request.body).code, "needs_reconciliation");
  assert.equal(ledger.finish(scope, id, 1, "first", { status: "failed" }), true);
  assert.equal(send({ ...samples.revise.request.body, idempotencyKey: "revised" }).revision, 2);
  assert.equal(ledger.claim(scope, id, 2, "second"), true);
  assert.equal(ledger.claimCancellation(scope, id, 2, "second"), false);
  const cancel = samples.cancel.request.body;
  assert.equal(send(cancel).outcome, "cancel_requested");
  assert.equal(ledger.claimCancellation(other, id, 2, "second"), false);
  assert.equal(ledger.claimCancellation(scope, id, 1, "first"), false);
  assert.equal(ledger.claimCancellation(scope, id, 2, "first"), false);
  assert.equal(ledger.claimCancellation(scope, id, 2, "second"), true);
  assert.equal(send(cancel).outcome, "cancel_requested");
  assert.equal(new PaLedger(root).claimCancellation(scope, id, 2, "second"), false);
  assert.equal(ledger.finish(scope, id, 1, "first", { status: "cancelled" }), false);
  assert.equal(ledger.finish(scope, id, 2, "second", { status: "cancelled" }), true);
  assert.equal(ledger.claimCancellation(scope, id, 2, "second"), false);
});

test("same-process lock holder longer than one second is waited for instead of failing as a daemon conflict", { timeout: 15000 }, async t => {
  const { root, ledger, send } = setup(t);
  send(body);
  const lockPath = path.join(root, "pa-v0.11", "daemon.lock");
  const holder = {
    pid: process.pid,
    nonce: "same-process-holder",
    startedAt: new Date().toISOString(),
    version: "pa-v0.11",
  };
  fs.writeFileSync(lockPath, JSON.stringify(holder, null, 2) + "\n", "utf8");
  const releaser = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const fs = require("node:fs");
    setTimeout(() => {
      try { fs.unlinkSync(workerData.lockPath); parentPort.postMessage("released"); }
      catch (error) { parentPort.postMessage({ error: String(error && error.message || error) }); }
    }, workerData.holdMs);
  `, { eval: true, workerData: { lockPath, holdMs: 1300 } });
  t.after(async () => { await releaser.terminate(); });
  const released = new Promise<any>((resolve, reject) => {
    releaser.once("message", resolve);
    releaser.once("error", reject);
  });
  assert.equal(ledger.claim(scope, id, 1, "owner-after-wait"), true);
  assert.equal(await released, "released");
  assert.equal(ledger.get(scope, id).runId, "owner-after-wait");
  assert.equal(fs.existsSync(lockPath), false);
});

test("release retries transient unlink failures and removes its own lock", t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-lock-release-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const lock = acquireDaemonLock(path.join(tmp, "home"), { version: "pa-v0.11" });
  const lockPath = lock.lockPath;
  const originalUnlink = fs.unlinkSync;
  let attempts = 0;
  fs.unlinkSync = ((target: Parameters<typeof originalUnlink>[0]) => {
    if (String(target) === lockPath && attempts++ < 3) {
      const error = new Error("simulated sharing violation") as NodeJS.ErrnoException;
      error.code = "EBUSY";
      throw error;
    }
    return originalUnlink(target);
  }) as typeof fs.unlinkSync;
  t.after(() => { fs.unlinkSync = originalUnlink; });
  try {
    lock.release();
  } finally {
    fs.unlinkSync = originalUnlink;
  }
  assert.equal(attempts, 4);
  assert.equal(fs.existsSync(lockPath), false);
});

test("persistent release failure raises a clear DaemonLockError instead of silently leaving a live self-lock", t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-lock-release-fail-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const lock = acquireDaemonLock(path.join(tmp, "home"), { version: "pa-v0.11" });
  const lockPath = lock.lockPath;
  const originalUnlink = fs.unlinkSync;
  let attempts = 0;
  fs.unlinkSync = ((target: Parameters<typeof originalUnlink>[0]) => {
    if (String(target) === lockPath) {
      attempts++;
      const error = new Error("simulated persistent sharing violation") as NodeJS.ErrnoException;
      error.code = "EPERM";
      throw error;
    }
    return originalUnlink(target);
  }) as typeof fs.unlinkSync;
  try {
    assert.throws(() => lock.release(), (err: unknown) =>
      err instanceof DaemonLockError &&
      /Failed to release daemon lock/.test(err.message) &&
      /EPERM/.test(err.message));
  } finally {
    fs.unlinkSync = originalUnlink;
  }
  assert.ok(attempts > 1, "release must retry transient unlink failures");
  assert.equal(fs.existsSync(lockPath), true, "lock remains while the filesystem rejects removal");
  const record = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  assert.equal(record.pid, process.pid);
  // A later release retry clears the lock once the filesystem recovers.
  lock.release();
  assert.equal(fs.existsSync(lockPath), false);
});

test("ledger write survives a transient release failure and leaves no self-pid lock", t => {
  const { root, ledger, send } = setup(t);
  send(body);
  const lockPath = path.join(root, "pa-v0.11", "daemon.lock");
  const originalUnlink = fs.unlinkSync;
  let failed = 0;
  fs.unlinkSync = ((target: Parameters<typeof originalUnlink>[0]) => {
    if (String(target) === lockPath && failed < 2) {
      failed++;
      const error = new Error("simulated transient sharing violation") as NodeJS.ErrnoException;
      error.code = "EACCES";
      throw error;
    }
    return originalUnlink(target);
  }) as typeof fs.unlinkSync;
  try {
    assert.equal(ledger.claim(scope, id, 1, "owner"), true);
  } finally {
    fs.unlinkSync = originalUnlink;
  }
  assert.equal(failed, 2);
  assert.equal(fs.existsSync(lockPath), false);
});
