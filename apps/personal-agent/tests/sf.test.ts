import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { Store } from "../src/store.ts";
import { runSf } from "../src/sf.ts";

const scope = { factoryId: "factory", projectId: "project", callerId: "hq" };
const intent = { goal: "Total", constraints: ["Only text"], deliveryTarget: { level: "local" },
  acceptance: [{ criterionId: "count", text: "Check the count" }] };
const submit = { op: "submit", id: "a", intent };
const sync = { op: "sync", id: "a" };
function setup() {
  const home = mkdtempSync(join(tmpdir(), "pa-sf-"));
  const store = new Store(home);
  store.record({ op: "goal", id: "g", title: "Totals", acceptance: "Correct" });
  store.record({ op: "task", id: "a", goalId: "g", title: "Total" });
  let status = "accepted";
  let seq = 1;
  let calls = 0, cancels = 0;
  let revision = 1;
  const request = async (b: any) => {
    const body = { op: b.op, requirementId: b.requirementId, revision };
    const reply = (fields: object) => ({ kind: "PAResult", body: { ...body, ...fields }, apiVersion: "software-factory/pa-v0.11", scope, requestId: "req" });
    if (b.op === "capabilities") return reply({ operations: ["submit", "get", "events", "exceptions", "cancel"] });
    if (b.op === "submit") { calls++; throw Error("response lost"); }
    if (b.op === "cancel") { cancels++; seq++; status = "cancel_requested"; throw Error("response lost"); }
    if (b.op === "get" && !calls) return { ...reply({ code: "not_found" }), kind: "PAError" };
    if (b.op === "events") return reply({ events: b.after.seq === seq ? [] : [{ seq, eventId: "c" + seq }],
      next: { seq, token: "c" + seq } });
    if (b.op === "exceptions") return reply({ items: [] });
    return reply({ intent, status, criteria: [], cursor: { seq, token: "c" + seq } });
  };
  return { store, request, setRevision() { revision++; }, complete() { status = "completed"; seq++; },
    counts: () => [calls, cancels], close() { store.close(); rmSync(home, { recursive: true, force: true }); } };
}

test("lost submit and cancel responses reconcile without resending or accepting a different revision", async t => {
  const f = setup();
  t.after(f.close);
  const run = (input: Record<string, unknown>) => runSf(f.store, input, scope, f.request);
  assert.equal((await run(submit)).status, "paused");
  assert.equal((await run(sync)).status, "accepted");
  await assert.rejects(run({ ...submit, intent: { ...intent, goal: "changed" } }));
  assert.equal((await run({ op: "cancel", id: "a" })).status, "paused");
  assert.equal((await run({ op: "cancel", id: "a" })).status, "cancel_requested");
  f.setRevision();
  assert.equal((await run(sync)).status, "paused");
  assert.deepEqual(f.counts(), [1, 1]);
});

test("untrusted fields, caller drift and incomplete completed evidence cannot be accepted", async t => {
  const f = setup();
  t.after(f.close);
  await assert.rejects(runSf(f.store, { ...submit, intent: { ...intent, command: "unexpected" } }, scope, f.request));
  assert.equal(f.store.task("a").status, "ready");
  await runSf(f.store, submit, scope, f.request);
  await assert.rejects(runSf(f.store, sync, { ...scope, callerId: "other" }, f.request));
  f.complete();
  assert.equal((await runSf(f.store, sync, scope, f.request)).status, "paused");
  assert.deepEqual(f.counts(), [1, 0]);
});

test("new submissions recheck upstream evidence even when a previous session recorded completion", async t => {
  const f = setup();
  t.after(f.close);
  const paused = await runSf(f.store, submit, scope, f.request);
  f.store.update(paused, "old-observation", { status: "completed" });
  f.store.record({ op: "task", goalId: "g", id: "b", title: "Next", dependsOn: ["a"] });
  await assert.rejects(runSf(f.store, { ...submit, id: "b" }, scope, f.request), /dependency_pending/);
  assert.equal(f.store.task("b").delegation, undefined);
  assert.equal(f.store.task("a").status, "accepted");
  assert.deepEqual(f.counts(), [1, 0]);
});

test("retry after a crash between reservation and send only looks up the original requirement", async t => {
  const f = setup();
  t.after(f.close);
  f.store.update(f.store.task("a"), "reserve", { status: "sending", delegation: {
    system: "sf", scope, intent, requirementId: "missing", revision: 1, idempotencyKey: "first" } });
  assert.equal((await runSf(f.store, submit, scope, f.request)).status, "paused");
  assert.deepEqual(f.counts(), [0, 0]);
});

test("catalog tasks cannot switch to a different profile or the single-project fallback on recovery", async t => {
  const f = setup();
  t.after(f.close);
  const pinned = "a".repeat(64);
  assert.equal((await runSf(f.store, submit, scope, f.request, pinned)).status, "paused");
  const noNetwork = async () => { throw Error("unexpected send"); };
  await assert.rejects(runSf(f.store, sync, scope, noNetwork), /project_conflict/);
  await assert.rejects(runSf(f.store, submit, scope, noNetwork, "b".repeat(64)), /project_conflict/);
  assert.equal((await runSf(f.store, sync, scope, f.request, pinned)).status, "accepted");
  assert.deepEqual(f.counts(), [1, 0]);
});
