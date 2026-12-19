import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { Store, type Task } from "../src/store.ts";
import { continueWork, continuationStatus } from "../src/continuation.ts";
import { delegate } from "../src/delegate.ts";
import type { Adapter, Outcome } from "../src/adapter.ts";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const digest = (x: unknown) => hash(JSON.stringify(x));

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "pa-cross-")), store = new Store(home);
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  const counts = { jobs: 0, clicks: 0, bundles: 0, wakes: 0, reads: 0 };
  const state = { offline: false, handoff: true, replaced: false, lost: false, onWake() {} };
  const plan = { projectId: "p", nodeId: "master", sourceId: "track", sourceSha256: hash("music") };
  const scope = { factoryId: "f", projectId: "p", callerId: "caller" };
  const checks = [{ criterionId: "tested", name: "tested", layer: "deterministic" }];
  const intent = { deliveryTarget: { level: "local" }, acceptance: [{ criterionId: "tested" }] };
  const audioSha256 = hash("result");
  const finished: Outcome = { status: "completed", evidence: { ...plan, audioSha256 } };
  const accepted: Outcome = { status: "completed", evidence: { commitCount: 1, signature: "signed", businessResult: "Accepted " + audioSha256 } };
  const acp: Adapter = { validate() {}, async inspect() { return finished; },
    async run(input, _, __, guard) {
      guard(); assert.deepEqual(input, plan); counts.jobs++;
      if (state.lost) throw Error("no ack");
      return finished;
    } };
  const aap: Adapter = { validate() {}, async inspect() { return accepted; },
    async run(input, _, __, guard) {
      guard(); counts.clicks++;
      assert.equal((input as any).expected, "Accepted " + audioSha256);
      return accepted;
    } };
  const resolve = (system: "aap" | "acp") => system === "aap" ? aap : acp;
  function chain(goalId: string, url?: string) {
    const ids = ["sf", "master", "check"].map(x => goalId + "-" + x);
    store.record({ op: "goal", id: goalId, title: "Produce", acceptance: "Bundle" });
    const steps = (["sf", "acp", "aap"] as const).map((system, i) => {
      const id = ids[i]!;
      store.record({ op: "task", id, goalId, title: id, dependsOn: i ? [ids[i - 1]] : [] });
      const data = JSON.stringify({ taskId: id, goalId, system, plan: i === 0 ? { scope, intent } : i === 1 ? plan :
        { provider: "ai", startUrl: url ?? "http://127.0.0.1:34567/" + id, receiptKey: "test", expected: "Accepted {{audioSha256}}" } });
      writeFileSync(join(home, id + ".json"), data);
      return { id, system, planDigest: hash(data) };
    });
    const id = ids[0]!, identity = ["f", "p", "caller"], requirementId = "hq-" + digest([...identity, goalId, id]);
    const runId = "pa-" + digest([...identity, requirementId, 1]).slice(0, 40);
    const receiptDigest = digest("SF"), raw = JSON.stringify(plan), visual = null;
    const candidate = [{ path: "master-plan.json", digest: hash(raw), executable: false }];
    const evidenceRef = digest([scope, requirementId, 1, intent, receiptDigest, candidate, checks[0], visual]);
    const evidence = [{ criterionId: "tested", runId, receiptDigest, local: { status: "passed", evidenceRef },
      delivery: { status: "unknown" }, live: { status: "unknown" } }];
    const file = join(home, runId + ".json");
    const publish = () => writeFileSync(file, JSON.stringify({ runId, receiptDigest, raw, checks, visual }));
    store.update(store.task(id), "reserve", { status: "sending", delegation:
      { system: "sf", requirementId, idempotencyKey: requirementId, revision: 1, scope, intent } }, true);
    const cfg = { id, home, planDir: home, handoffDir: home, until: Date.now() + 600000,
      maxWakes: 1, intervalMinutes: 1, stalledMinutes: 2, continuation: { goalId, steps,
        contextSha256: digest(["Produce", "Bundle", ...ids]) } };
    const tick = () => continueWork(cfg, store, "timer", {
      resolve, guard() {},
      async syncSf(task: Task) {
        counts.reads++;
        return store.update(task, "sync", state.offline ? { status: "paused", evidence: [] } :
          { status: "completed", evidence: state.replaced ? [{ ...evidence[0], receiptDigest: hash("different") }] : evidence });
      },
      async host(c) {
        counts.wakes++; state.onWake();
        return { ack: c.eventId, decision: "advance", contextDigest: digest(c), nonce: "test" };
      },
      async deliver(_, __, tasks, guard, verifyOnly, handoff) {
        guard(); assert.equal(tasks.length, 3); assert.deepEqual(handoff?.plan, plan);
        if (!verifyOnly) counts.bundles++;
        return { bundleId: digest("bundle"), manifestSha256: digest("manifest") };
      },
    });
    return { tick, id, ids, publish, file };
  }
  return { state, counts, home, store, resolve, chain };
}

test("SF proof and its actual artifact are required before dispatch; lost job response is read once", async t => {
  const f = fixture(t), a = f.chain("g");
  assert.equal(await a.tick(), "handoff_pending");
  assert.equal(f.counts.wakes, 0);
  a.publish(); f.state.lost = true;
  await Promise.all([a.tick(), a.tick()]);
  assert.equal(f.counts.jobs, 1);
  f.state.offline = true;
  await a.tick(); assert.equal(f.counts.clicks, 0);
  f.state.offline = false;
  await a.tick(); await a.tick();
  assert.equal(continuationStatus(f.home, a.id)?.outcome, "delivered");
  f.state.replaced = true;
  assert.notEqual(await a.tick(), "delivered");
  assert.equal(continuationStatus(f.home, a.id)?.result, undefined);
  f.state.replaced = false;
  assert.equal(await a.tick(), "delivered");
  assert.deepEqual([f.counts.jobs, f.counts.clicks, f.counts.wakes, f.counts.bundles], [1, 1, 3, 1]);
});

test("an ordinary submit cannot cross the SF boundary; lost approval during takeover stops the child", async t => {
  const f = fixture(t), a = f.chain("g"); a.publish();
  f.state.onWake = () => { f.state.offline = true; };
  await a.tick().catch(() => {});
  assert.equal(f.counts.wakes, 1);
  await assert.rejects(delegate(f.store, { op: "submit", id: a.ids[1], system: "acp" }, f.home, f.resolve));
  assert.equal(f.counts.jobs, 0);
  assert.equal(f.store.task(a.ids[1]!).delegation, undefined);
});

test("two goals cannot concurrently reserve one ACP project and node when the first response is lost", async t => {
  const f = fixture(t), a = f.chain("g"), b = f.chain("h");
  a.publish(); b.publish(); f.state.lost = true;
  await a.tick();
  assert.equal(await b.tick(), "resource_busy");
  assert.equal(f.counts.jobs, 1);
  await a.tick();
  await b.tick();
  assert.equal(f.counts.jobs, 2);
});

test("a requested cancel is reconciled on the original operation before its resource is released", async t => {
  const f = fixture(t), a = f.chain("g"), b = f.chain("h");
  a.publish(); b.publish(); f.state.lost = true;
  await a.tick();
  const cancel = await delegate(f.store, { op: "cancel", id: a.ids[1] }, f.home, f.resolve);
  assert.equal(cancel.status, "cancel_requested");
  assert.equal(await b.tick(), "resource_busy");
  f.resolve("acp").inspect = async () => ({ status: "cancelled", evidence: { jobId: "old" } });
  assert.equal(await a.tick(), "continuation_stopped");
  assert.equal(f.store.task(a.ids[1]!).status, "cancelled");
  await b.tick();
  assert.equal(f.counts.jobs, 2);
  assert.equal(f.counts.clicks, 0);
});

test("an existing AAP write can be cancelled even when its upstream proof is withdrawn", async t => {
  const f = fixture(t), a = f.chain("g");
  a.publish();
  await a.tick();
  f.resolve("aap").run = async () => ({ status: "running" });
  await a.tick();
  const master = f.store.task(a.ids[1]!);
  f.store.update(master, "sync", { status: "paused", evidence: [] });
  const cancel = await delegate(f.store, { op: "cancel", id: a.ids[2] }, f.home, f.resolve);
  assert.equal(cancel.status, "cancel_requested");
  f.resolve("aap").inspect = async () => ({ status: "cancelled", evidence: { effect: "not_dispatched" } });
  await a.tick();
  assert.equal(f.store.task(a.ids[2]!).status, "cancelled");
  assert.equal(f.counts.bundles, 0);
});

test("equivalent AAP targets cannot be held by two goals when one click is uncertain", async t => {
  const f = fixture(t);
  const a = f.chain("g", "http://127.0.0.1:34567"), b = f.chain("h", "http://127.0.0.1:34567/");
  a.publish(); b.publish();
  await a.tick(); await b.tick();
  f.resolve("aap").run = async () => { f.counts.clicks++; throw Error("lost"); };
  await a.tick();
  assert.equal(await b.tick(), "resource_busy");
  assert.equal(f.counts.clicks, 1);
});

test("corruption of the SF export cannot be mistaken for permission to continue", async t => {
  const f = fixture(t), a = f.chain("g"); a.publish();
  writeFileSync(a.file, "{}");
  assert.equal(await a.tick(), "handoff_pending");
  assert.equal(f.counts.wakes + f.counts.jobs + f.counts.clicks, 0);
});
