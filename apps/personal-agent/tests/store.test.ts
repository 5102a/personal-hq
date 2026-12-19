import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.ts";

function home(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pa-goals-"));
  const stores: Store[] = [];
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return () => { const store = new Store(dir); stores.push(store); return store; };
}
const goal = { op: "goal", id: "g", title: "Deliver a report", acceptance: "Verified totals" };
const task = { op: "task", id: "work", goalId: "g", title: "Compute", owner: "primary" };

test("a fresh session can recover a goal, dependencies and a decision without storing authority", t => {
  const open = home(t);
  const a = open();
  a.record(goal);
  a.record(task);
  a.record({ ...task, id: "check", dependsOn: ["work"] });
  a.record({ op: "decision", id: "d", goalId: "g", summary: "Review before dispatch", sourceRef: "review-1" });

  const b = open();

  const brief = b.brief();
  assert.equal(brief.goals[0]?.acceptance, "Verified totals");
  assert.equal(brief.tasks.find(x => x.id === "work")?.owner, "primary");
  assert.deepEqual(brief.tasks.find(x => x.id === "check")?.waitingFor, ["work"]);
  assert.equal(brief.decisions[0]?.sourceRef, "review-1");
  assert.equal(brief.sequence, 4);
  b.record(goal);
  assert.equal(b.brief().sequence, 4);
  assert.throws(() => b.record({ ...goal, title: "Changed" }));
  assert.throws(() => b.record({ ...task, id: "loop", dependsOn: ["loop"] }));
  assert.throws(() => b.record({ ...task, id: "bad", dependsOn: ["missing"] }));
  assert.throws(() => b.record({ ...task, id: "secret", token: "excluded" }));
  assert.throws(() => b.record({ op: "decision", goalId: "g", id: "b", summary: "x", sourceRef: "x", approved: true }));
  assert.equal(b.brief().sequence, 4);
});

test("a task cannot bypass dependencies and late observations cannot overwrite newer versions", t => {
  const open = home(t);
  const a = open();
  const b = open();

  a.record(goal);
  a.record(task);
  a.record({ ...task, id: "second", dependsOn: ["work"] });
  const original = b.task("work");
  assert.throws(() => a.update(a.task("second"), "submit", { status: "sending" }, true));
  a.update(a.task("work"), "sync", { status: "paused", exception: "unavailable" });
  assert.throws(() => b.update(original, "sync", { status: "completed" }));
  assert.equal(b.task("work").status, "paused");
  assert.equal(b.brief().goals[0]?.status, "open");
  assert.equal(b.brief().sequence, 4);
});

test("history survives a new client and only returns the requested changes", t => {
  const open = home(t);
  const a = open();
  a.record(goal);
  a.record(task);
  a.update(a.task("work"), "sync", { status: "paused" });
  assert.deepEqual(open().history(1).map(row => [row.seq, row.id, row.action, row.data.status]),
    [[2, "work", "created", "ready"], [3, "work", "sync", "paused"]]);
  assert.throws(() => a.history(-1));
});

test("a reopened ancestor invalidates the entire chain and blocks the next claim", t => {
  const db = home(t)();
  db.record(goal);
  db.record(task);
  db.record({ ...task, id: "b", dependsOn: ["work"] });
  db.record({ ...task, id: "c", dependsOn: ["b"] });
  for (const id of ["work", "b"]) db.update(db.task(id), "sync", { status: "completed" });
  db.update(db.task("work"), "sync", { status: "reopened" });
  assert.deepEqual(db.brief().tasks.find(row => row.id === "c")?.waitingFor, ["b"]);
  assert.throws(() => db.update(db.task("c"), "reserve", { status: "sending" }, true), /dependency_pending/);
});
