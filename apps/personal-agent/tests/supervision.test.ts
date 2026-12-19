import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Store, type Task } from "../src/store.ts";
import { supervise, watchStatus, type WakeEvent } from "../src/supervision.ts";

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "watch-test-"));
  const store = new Store(home);
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  store.record({ op: "goal", id: "g", title: "Produce", acceptance: "Verified" });
  store.record({ op: "task", id: "t", title: "Task", goalId: "g" });
  const config = { id: "t", intervalMinutes: 1, stalledMinutes: 3, maxWakes: 2, until: Date.now() + 3600000 };
  let calls = 0, reads = 0, now = Date.now();
  function bind() {
    store.update(store.task("t"), "reserve", { status: "running",
      delegation: { system: "acp", operationId: "original", planDigest: "private" } }, true);
  }
  const sync = async (status: string) => {
    reads++;
    return store.update(store.task("t"), "sync", { status, observedAt: new Date(now).toISOString(),
      evidence: status === "completed" ? [{ private: "do-not-forward" }] : [] });
  };
  const wake = async (e: WakeEvent) => {
    assert.doesNotMatch(JSON.stringify(e), /private|do-not-forward|original/);
    calls++;
    return { ack: e.eventId, decision: "review_delivery" };
  };
  const tick = (status = "running", notify: typeof wake = wake, poll: () => Promise<Task> = () => sync(status)) =>
    supervise(home, store, config, poll, notify, "timer", () => now);
  return { home, store, bind, config, tick, sync, wake, audit: () => watchStatus(home, "t"),
    counts: () => [reads, calls], advance: (min: number) => { now += min * 60000; } };
}

test("unbound tasks are never submitted; concurrent and subsequent ticks claim one review", async t => {
  const f = setup(t);
  await f.tick();
  assert.deepEqual(f.counts(), [0, 0]);
  f.bind();
  await f.tick();
  assert.deepEqual(f.counts(), [1, 0]);
  await Promise.all([f.tick("completed"), f.tick("completed")]);
  await f.tick("completed");
  assert.equal(f.counts()[1], 1);
  assert.equal(f.audit().wakes[0]?.state, "acked");
  assert.equal(f.store.history(0).filter(r => r.action === "reserve").length, 1);
});

test("silence and missed slots are visible; an ambiguous host reply is never re-sent", async t => {
  const f = setup(t); f.bind();
  await f.tick(); f.advance(4);
  let attempts = 0;
  await f.tick("running", async e => { attempts++; assert.equal(e.kind, "stalled"); throw Error("lost"); });
  f.advance(1); await f.tick();
  assert.equal(f.audit().missed, 3);
  assert.equal(f.audit().wakes[0]?.state, "uncertain");
  assert.equal(attempts, 1);
  assert.deepEqual(f.counts(), [3, 0]);
});

test("revocation during observation fences the host; expiration and cancellation cannot wake", async t => {
  const f = setup(t); f.bind();
  await f.tick("completed", f.wake, async () => {
    const snapshot = await f.sync("completed");
    f.store.transfer("t", 0, "other", "x".repeat(40), 60000);
    return snapshot;
  });
  await f.tick();
  assert.deepEqual(f.counts(), [1, 0]);
  assert.equal(f.audit().wakes.length, 0);
  const g = setup(t); g.bind();
  await g.tick("cancelled"); g.advance(65); await g.tick("completed");
  assert.deepEqual(g.counts(), [1, 0]);
});

test("a second observer of identical evidence cannot invalidate a genuine host ACK", async t => {
  const f = setup(t); f.bind();
  await f.tick("completed", async event => {
    await f.sync("completed");
    return f.wake(event);
  });
  assert.equal(f.audit().wakes[0]?.state, "acked");
  await f.tick("completed");
  assert.equal(f.counts()[1], 1);
});

test("recover a proven pre-launch failure, but never retry a malformed or lost host response", async t => {
  const f = setup(t); f.bind();
  await f.tick("completed", async () => { throw Error("wake_credentials"); });
  assert.equal(f.audit().wakes[0]?.state, "not_sent");
  await f.tick("completed");
  assert.equal(f.audit().wakes[0]?.state, "acked");
  assert.equal(f.counts()[1], 1);
  const g = setup(t); g.bind();
  await g.tick("completed", async () => ({ ack: "wrong", decision: "review_delivery" }));
  await g.tick("completed");
  assert.equal(g.audit().wakes[0]?.state, "uncertain");
  assert.equal(g.counts()[1], 0);
});

test("a new lease during wake prevents an old owner from confirming completion", async t => {
  const f = setup(t); f.bind();
  await f.tick("completed", async e => {
    f.store.transfer("t", 0, "successor", "a".repeat(40), 60000);
    return f.wake(e);
  });
  assert.equal(f.audit().wakes[0]?.state, "uncertain");
  await f.tick("completed");
  assert.equal(f.counts()[1], 1);
});

test("an exhausted budget blocks even a preflight retry, and an outage cannot start a retry loop", async t => {
  const f = setup(t); f.bind();
  let attempts = 0;
  const fail = async () => { attempts++; throw Error("wake_credentials"); };
  await f.tick("completed", fail);
  f.config.maxWakes = 0;
  await f.tick("completed", fail);
  assert.equal(attempts, 1);
  f.config.maxWakes = 1;
  for (let i = 0; i < 6; i++) await f.tick("completed", fail);
  assert.equal(attempts, 3);
  assert.equal(f.audit().wakes[0]?.state, "failed");
});
