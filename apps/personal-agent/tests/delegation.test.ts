import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.ts";
import { delegate } from "../src/delegate.ts";
import type { Adapter, Outcome } from "../src/adapter.ts";

function fixture(t: TestContext, system: "aap" | "acp", adapter: Adapter) {
  const dir = mkdtempSync(join(tmpdir(), "pa-link-"));
  const plans = join(dir, "plans");
  mkdirSync(plans);
  const a = new Store(dir), b = new Store(dir);
  t.after(() => { a.close(); b.close(); rmSync(dir, { recursive: true, maxRetries: 3 }); });
  a.record({ op: "goal", id: "g", title: "Deliver", acceptance: "Proof" });
  a.record({ op: "task", id: "work", goalId: "g", title: "Render" });
  const plan = { taskId: "work", goalId: "g", system, plan: { item: 42 } };
  const publish = (value: unknown) => writeFileSync(join(plans, "work.json"), JSON.stringify(value));
  publish(plan);
  const run = (op: string, db = b) => delegate(db, { op, id: "work", ...(op === "submit" ? { system } : {}) }, plans, () => adapter);
  return { a, b, run, publish, plan, plans };
}

const completed: Outcome = { status: "completed", evidence: { digest: "verified" } };

test("commit with lost response is recovered by observation only, never by repeating submission", async t => {
  const ids: string[] = [];
  let writes = 0, valid = true;
  const f = fixture(t, "acp", {
    validate() {},
    async run(_, id) { ids.push(id); writes++; throw Error("lost"); },
    async inspect(_, id) { ids.push(id); if (!valid) throw Error("gone"); return completed; },
  });
  assert.equal((await f.run("submit", f.a)).status, "paused");
  assert.equal((await f.run("submit")).status, "completed");
  assert.equal(new Set(ids).size, 1);
  valid = false;
  const stale = await f.run("sync");
  assert.equal(stale.status, "paused");
  assert.deepEqual(stale.evidence, []);
  f.publish({ ...f.plan, plan: { item: 43 } });
  await assert.rejects(f.run("submit"));
  assert.equal(writes, 1);
});

test("concurrent browser replays and cancellations cannot dispatch twice or confirm cancellation prematurely", async t => {
  let writes = 0, signals = 0;
  const f = fixture(t, "aap", {
    validate() {},
    async run(_, id, signal, check) {
      check(); writes++;
      return new Promise<Outcome>(resolve => signal.addEventListener("abort", () => {
        signals++; resolve({ status: "cancelled", evidence: { effect: "not_dispatched" } });
      }, { once: true }));
    },
    async inspect() { return { status: "running" }; },
  });
  const job = f.run("submit", f.a);
  await f.run("submit");
  assert.equal((await f.run("cancel")).status, "cancel_requested");
  assert.equal((await f.run("cancel")).status, "cancel_requested");
  assert.equal((await job).status, "cancelled");
  assert.equal((await f.run("submit")).status, "cancelled");
  assert.deepEqual([writes, signals], [1, 1]);
});

test("a lost native cancellation acknowledgement is polled once per sync, never cancelled again", async t => {
  let cancels = 0;
  const f = fixture(t, "acp", {
    validate() {}, async run() { return { status: "running" }; },
    async cancel() { cancels++; throw Error("lost"); },
    async inspect() { return { status: "cancelled", evidence: { state: "canceled" } }; },
  });
  await f.run("submit", f.a);
  assert.equal((await f.run("cancel")).status, "cancel_requested");
  assert.equal((await f.run("cancel")).status, "cancelled");
  assert.equal(cancels, 1);
});

test("connector cannot be switched or supplied as arbitrary user input, even after a terminal result", async t => {
  let dispatched = 0;
  const adapter: Adapter = { validate() {}, async run() { dispatched++; return completed; }, async inspect() { return completed; } };
  const f = fixture(t, "aap", adapter);
  await assert.rejects(delegate(f.a, { op: "submit", id: "work", system: "aap", url: "override" }, f.plans, () => adapter));
  await f.run("submit");
  await assert.rejects(delegate(f.a, { op: "submit", id: "work", system: "acp" }, f.plans, () => adapter));
  assert.equal((await f.run("cancel")).status, "completed");
  assert.equal(dispatched, 1);
});

test("sync checks a cached cancellation against the original receipt after restart", async t => {
  let confirmed = true;
  const f = fixture(t, "acp", {
    validate() {}, async run() { return { status: "running" }; },
    async cancel() { return { status: "cancelled", evidence: { state: "canceled" } }; },
    async inspect() { if (confirmed) return { status: "cancelled", evidence: { state: "canceled" } }; throw Error("offline"); },
  });
  await f.run("submit");
  assert.equal((await f.run("cancel")).status, "cancelled");
  confirmed = false;
  const uncertain = await f.run("sync", f.a);
  assert.equal(uncertain.status, "cancel_requested");
  assert.deepEqual(uncertain.evidence, []);
  confirmed = true;
  assert.equal((await f.run("sync")).status, "cancelled");
});

test("a late cancel never claims a write was prevented and cannot trigger a replacement", async t => {
  let writes = 0;
  const f = fixture(t, "aap", {
    validate() {},
    async run() { writes++; return { status: "paused", exception: "response_lost" }; },
    async inspect() { return { status: "paused", exception: "unknown_effect" }; },
  });
  await f.run("submit");
  await f.run("cancel");
  for (const op of ["submit", "sync", "cancel"]) {
    const state = await f.run(op);
    assert.equal(state.status, "cancel_requested");
    assert.equal(state.exception, "unknown_effect");
    assert.equal(state.evidence.length, 0);
  }
  assert.equal(writes, 1);
});

test("a read-only sync after a late cancel recovers one durable commit across owners", async t => {
  let writes = 0, available = false;
  const proof: Outcome = { status: "completed", evidence: { receiptId: "once", effect: "unknown", commitCount: 1 } };
  const f = fixture(t, "aap", {
    validate() {},
    async run() { writes++; throw Error("reply_lost"); },
    async inspect() { return available ? proof : { status: "paused", exception: "unavailable" }; },
  });
  await f.run("submit", f.a);
  await f.run("cancel");
  assert.equal((await f.run("submit", f.a)).status, "cancel_requested");
  available = true;
  for (const op of ["sync", "submit", "cancel"]) {
    const recovered = await f.run(op);
    assert.equal(recovered.status, "completed");
    assert.deepEqual(recovered.evidence, [proof.evidence]);
  }
  assert.equal(writes, 1);
});
