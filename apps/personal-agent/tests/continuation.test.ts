import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { Store } from "../src/store.ts";
import { delegate } from "../src/delegate.ts";
import { continueWork, type Handoff } from "../src/continuation.ts";
import type { Adapter, Outcome } from "../src/adapter.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "continue-")), dir = join(home, "plans");
  mkdirSync(dir);
  const s = new Store(home);
  t.after(() => { s.close(); rmSync(home, { recursive: true, force: true }); });
  s.record({ op: "goal", id: "g", title: "Master", acceptance: "Two proofs" });
  const audioSha256 = sha("audio");
  const steps = (["acp", "aap"] as const).map((system, i) => {
    const id = i ? "verify" : "master";
    s.record({ op: "task", id, title: id, goalId: "g", dependsOn: i ? ["master"] : [] });
    const plan = i ? { expected: "Verified {{audioSha256}}", receiptKey: "test", provider: "ai" } : { source: "test" };
    const data = JSON.stringify({ taskId: id, goalId: "g", system, plan });
    writeFileSync(join(dir, id + ".json"), data);
    return { id, system, planDigest: sha(data) };
  });
  const cfg = { id: "master", home, planDir: dir, intervalMinutes: 1, stalledMinutes: 5, maxWakes: 2,
    until: Date.now() + 900000, continuation: { goalId: "g", steps,
      contextSha256: sha(JSON.stringify(["Master", "Two proofs", "master", "verify"])) } };
  const state = { masters: 0, clicks: 0, wakes: 0, exports: 0, lost: false, damaged: false, offline: false, before: () => {} };
  const first: Outcome = { status: "completed", evidence: { audioSha256 } };
  const second: Outcome = { status: "completed", evidence: { businessResult: "Verified " + audioSha256,
    signature: "signed", receiptId: "r", commitCount: 1 } };
  const acp: Adapter = { validate() {}, async run() { state.masters++; return first; },
    async inspect() { if (state.offline) throw Error("gone"); return first; } };
  const aap: Adapter = { validate() {}, async run(plan) {
    assert.equal((plan as any).expected, "Verified " + audioSha256);
    state.clicks++;
    if (state.lost) throw Error("lost");
    return second;
  }, async inspect() { return second; } };
  const resolve = (name: "acp" | "aap") => name === "acp" ? acp : aap;
  const start = () => delegate(s, { op: "submit", system: "acp", id: "master" }, dir, resolve);
  const run = () => continueWork(cfg, s, "timer", {
    resolve, guard() {},
    async host(c: Handoff) {
      state.wakes++;
      assert.equal(c.goal, "Master");
      assert.equal(c.acceptance, "Two proofs");
      assert.equal(c.steps[c.next - 1]?.state, "completed");
      state.before();
      return { ack: c.eventId, decision: "advance", contextDigest: sha(JSON.stringify(c)), nonce: "abc" };
    },
    async deliver(_, __, tasks, guard, verifyOnly) {
      guard();
      if (verifyOnly) {
        if (state.damaged) throw Error("missing");
        return { bundleId: sha("g"), manifestSha256: sha("package") };
      }
      assert.equal(tasks.length, 2);
      state.exports++;
      return { bundleId: sha("g"), manifestSha256: sha("package") };
    },
  });
  return { cfg, state, s, start, run, dir, resolve };
}

test("resume only a submitted root; overlapping ticks and a lost child ACK produce one final bundle", async t => {
  const f = setup(t);
  await f.run();
  assert.equal(f.state.masters, 0);
  await f.start();
  f.state.lost = true;
  await Promise.all([f.run(), f.run()]);
  assert.equal(f.state.clicks, 1);
  assert.equal(f.state.exports, 0);
  await f.run();
  await f.run();
  assert.deepEqual([f.state.masters, f.state.clicks, f.state.wakes, f.state.exports], [1, 1, 2, 1]);
  assert.equal(f.s.history(0).filter(r => r.action === "reserve").length, 2);
});

test("mutated plan at wake, revoked access and missing upstream evidence cannot advance", async t => {
  for (const fault of ["mutate", "lease", "offline"]) {
    const f = setup(t);
    await f.start();
    f.state.before = () => {
      if (fault === "mutate") writeFileSync(join(f.dir, "verify.json"), "{}");
      if (fault === "lease") f.s.transfer("master", 0, "other", "t".repeat(36), 60000);
      if (fault === "offline") f.state.offline = true;
    };
    await f.run().catch(() => {});
    assert.equal(f.state.wakes, 1);
    assert.equal(f.state.clicks + f.state.exports, 0);
    assert.equal(f.s.task("verify").delegation, undefined);
  }
});

test("a committed command survives a process loss before child reservation, without a second host", async t => {
  const f = setup(t);
  await f.start();
  f.state.before = () => { f.state.offline = true; };
  await assert.rejects(f.run());
  assert.equal(f.s.task("verify").delegation, undefined);
  f.state.before = () => {};
  f.state.offline = false;
  await f.run();
  assert.equal(f.state.wakes, 1);
  assert.equal(f.state.clicks, 1);
});

test("a completed claim is checked offline; a missing or changed package is never regenerated", async t => {
  const f = setup(t);
  await f.start();
  await f.run();
  await f.run();
  f.state.damaged = true;
  assert.equal(await f.run(), "delivery_unverified");
  assert.deepEqual([f.state.masters, f.state.clicks, f.state.wakes, f.state.exports], [1, 1, 2, 1]);
});

test("a pre-bound browser task without the matching advance command cannot skip takeover", async t => {
  const f = setup(t);
  await f.start();
  await delegate(f.s, { op: "submit", id: "verify", system: "aap" }, f.dir, f.resolve);
  assert.equal(await f.run(), "needs_reconciliation");
  assert.deepEqual([f.state.clicks, f.state.wakes, f.state.exports], [1, 0, 0]);
});

test("a definite missing host credential can be restored; ambiguous exits do not wake twice", async t => {
  for (const code of ["resume_credentials", "resume_failed"]) {
    const f = setup(t);
    await f.start();
    f.state.before = () => { throw Error(code); };
    assert.equal(await f.run(), code === "resume_credentials" ? "not_sent" : "uncertain");
    f.state.before = () => {};
    await f.run();
    assert.deepEqual([f.state.wakes, f.state.clicks], code === "resume_credentials" ? [2, 1] : [1, 0]);
  }
});
