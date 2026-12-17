import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  CheckpointStore, listCheckpointStates, type CheckpointDecision, type CheckpointRecord,
  type CheckpointScope, type CheckpointStage,
} from "../src/delivery/checkpoint-store.js";
import { digest } from "../src/state/actions.js";

const scope = { factoryId: "factory", projectId: "sample", requirementId: "feature", cycleId: "first" };
const stages = ["development", "merge", "release"] as const;
const future = (ms = 60_000) => new Date(Date.now() + ms).toISOString();

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-checkpoint-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const runs = path.join(root, "runs");
  const open = (overrides: Partial<CheckpointScope> = {}) => new CheckpointStore(runs, { ...scope, ...overrides });
  return { root, runs, open, store: open() };
}

function decision(row: CheckpointRecord, choice: "approved" | "rejected" = "approved"): CheckpointDecision {
  const { stage, subjectDigest, requestId } = row;
  return {
    ...scope, stage, subjectDigest, requestId, source: "human", decision: choice,
    actorId: "reviewer", evidenceRef: "proof-" + requestId, expiresAt: future(),
  };
}

function request(store: CheckpointStore, stage: CheckpointStage, version = "one") {
  return store.request(stage, digest([stage, version]), stage + " " + version).current[stage]!;
}

function complete(store: CheckpointStore, stage: CheckpointStage) {
  const row = request(store, stage);
  store.decide(decision(row));
  return store.complete(stage, row.requestId, row.subjectDigest);
}

test("ordered checkpoints persist a single human decision, and completion consumes it before advancing", t => {
  const { store, open, runs } = fixture(t);
  assert.equal(store.read().revision, 0);
  assert.deepEqual(listCheckpointStates(runs, scope), []);
  assert.equal(fs.existsSync(runs), false);
  assert.throws(() => request(store, "merge"));
  const row = request(store, "development");
  assert.deepEqual(request(open(), "development"), row);
  assert.throws(() => store.complete(row.stage, row.requestId, row.subjectDigest));
  const vote = decision(row);
  const approved = store.decide(vote);
  assert.equal(approved.current.development?.status, "approved");
  assert.equal(approved.interventionCount, 1);
  assert.deepEqual(open().decide(vote), approved);
  assert.throws(() => request(open(), "merge"));
  assert.throws(() => store.complete(row.stage, "wrong", row.subjectDigest));
  assert.throws(() => store.complete(row.stage, row.requestId, digest("other")));
  const done = store.complete(row.stage, row.requestId, row.subjectDigest);
  assert.equal(done.current.development?.status, "completed");
  assert.ok(done.current.development?.completedAt);
  assert.deepEqual(open().complete(row.stage, row.requestId, row.subjectDigest), done);
  assert.deepEqual(open().decide(vote), done);
  assert.throws(() => request(open(), "release"));
  complete(store, "merge");
  const all = complete(open(), "release");
  assert.deepEqual(all.history.map(row => row.status), stages.flatMap(() => ["pending", "approved", "completed"]));
  assert.equal(all.interventionCount, 3);
  assert.deepEqual(listCheckpointStates(runs, scope), [all]);
});

test("changed subjects invalidate only their own stage and successors, even when reverting to an old version", t => {
  const { store, open } = fixture(t);
  for (const stage of stages) complete(store, stage);
  const old = store.read().current;
  const next = request(store, "merge", "two");
  assert.deepEqual(store.read().current, { development: old.development, merge: next });
  assert.deepEqual(store.read().history.filter(r => r.status === "invalidated").map(r => r.stage), ["merge", "release"]);
  assert.throws(() => open().decide(old.merge!.decision!));
  assert.throws(() => store.decide({ ...decision(next), evidenceRef: old.merge!.decision!.evidenceRef }));
  assert.throws(() => store.decide(old.release!.decision!));
  const reverted = request(open(), "merge");
  assert.notEqual(reverted.requestId, old.merge!.requestId);
  assert.throws(() => open().invalidate("merge", old.merge!.requestId), { code: "CHECKPOINT_CONFLICT" });
  assert.equal(store.read().current.merge?.requestId, reverted.requestId);
  assert.equal(reverted.status, "pending");
  assert.throws(() => store.decide(old.merge!.decision!));
  const invalidated = store.invalidate("development", old.development!.requestId);
  assert.deepEqual(invalidated.current, {});
  assert.deepEqual(open().invalidate("development"), invalidated);
  assert.equal(invalidated.interventionCount, 3);
});

test("rejected and expired requests cannot silently reopen or authorize a successor", t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 1, 1) });
  const { store, open } = fixture(t);
  const original = request(store, "development");
  const reject = decision(original, "rejected");
  const denied = store.decide(reject);
  assert.deepEqual(open().decide(reject), denied);
  assert.throws(() => store.decide(decision(original)));
  assert.equal(request(store, "development").status, "rejected");
  assert.throws(() => request(store, "merge"));
  store.invalidate("development");
  const replacement = request(store, "development");
  const approve = decision(replacement);
  store.decide(approve);
  t.mock.timers.tick(60_000);
  assert.equal(open().read().current.development?.status, "expired");
  assert.throws(() => open().complete(replacement.stage, replacement.requestId, replacement.subjectDigest));
  assert.throws(() => store.decide({ ...approve, expiresAt: future() }));
  assert.equal(request(store, "development").status, "expired");
  store.invalidate("development");
  complete(store, "development");
  t.mock.timers.tick(60_000);
  assert.equal(open().read().current.development?.status, "completed");
  const merge = store.request("merge", digest("version"), "Merge", future(1_000)).current.merge!;
  assert.throws(() => store.decide(decision(merge)));
  t.mock.timers.tick(1_000);
  assert.equal(store.read().current.merge?.status, "expired");
  assert.throws(() => store.decide(decision(merge)));
  assert.equal(store.read().current.development?.status, "completed");
});

test("human approval is bound to the full identity, request, version, expiry and credential reference", t => {
  const { store, open } = fixture(t);
  const row = request(store, "development");
  const vote = decision(row);
  const snapshot = store.read();
  for (const key of ["factoryId", "projectId", "requirementId", "cycleId", "stage", "subjectDigest", "requestId"]) {
    assert.throws(() => store.decide({ ...vote, [key]: "different" }));
  }
  for (const bad of [
    { approved: true }, { ...vote, source: "model" }, { ...vote, decision: true }, { ...vote, approved: true },
    { ...vote, actorId: "bot" }, { ...vote, actorId: "" }, { ...vote, evidenceRef: "../escape" },
    { ...vote, evidenceRef: "" }, { ...vote, actorId: undefined }, { ...vote, source: undefined },
  ]) assert.throws(() => open().decide(bad as CheckpointDecision));
  for (const expiresAt of [
    new Date().toISOString(), "", "bad", "2099-02-29T12:00:00Z", "2099-04-31T12:00:00Z",
    "2099-01-01T24:00:00Z", "2099-01-01T12:00:00", "2099-01-01T12:00:00+24:00",
  ]) {
    assert.throws(() => store.decide({ ...vote, expiresAt }));
    assert.throws(() => store.request("development", digest("updated"), "Update", expiresAt));
  }
  for (const summary of ["", "a".repeat(1025), "password=" + "example", "authorization: invalid"]) {
    assert.throws(() => store.request("development", digest("updated"), summary));
  }
  assert.throws(() => store.request("development", "short", "Truncated"));
  assert.throws(() => store.request("development", row.subjectDigest, "Other summary"));
  assert.deepEqual(store.read(), snapshot);
  const another = open({ cycleId: "second" });
  request(another, "development");
  assert.throws(() => another.decide(vote));
  assert.equal(another.read().interventionCount, 0);
});

test("project reads ignore unrelated scopes and fail closed on corrupt state", t => {
  const { store, runs, open } = fixture(t);
  request(store, "development");
  const directory = path.join(runs, ".checkpoints");
  const own = path.join(directory, fs.readdirSync(directory)[0]!);
  const file = path.join(own, fs.readdirSync(own).find(name => name.endsWith(".json"))!);
  const other = open({ projectId: "other" });
  request(other, "development");
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  data.current.development.status = "completed";
  fs.writeFileSync(file, JSON.stringify(data));
  assert.deepEqual(listCheckpointStates(runs, { ...scope, projectId: "other" }), [other.read()]);
  assert.throws(() => listCheckpointStates(runs, scope), { code: "INVALID_CHECKPOINT_STATE" });
  assert.throws(() => request(store, "merge"), { code: "INVALID_CHECKPOINT_STATE" });
  assert.throws(() => store.invalidate("development"), { code: "INVALID_CHECKPOINT_STATE" });
});

test("concurrent local processes converge on one request and cannot replace each other's decision", async t => {
  const { root, runs, store } = fixture(t);
  const module = new URL("../src/delivery/checkpoint-store.js", import.meta.url).href;
  const launch = async (operation: string) => {
    const code = `
      import { CheckpointStore } from ${JSON.stringify(module)};
      const store = new CheckpointStore(${JSON.stringify(runs)}, ${JSON.stringify(scope)});
      try { console.log(JSON.stringify(${operation}.current.development)); }
      catch (err) { if (err.code !== "CHECKPOINT_CONFLICT") throw err; console.log("null"); }
    `;
    const child = await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", code], {
      cwd: root, windowsHide: true, timeout: 15_000, env: { HOME: root, SF_HOME: root, SystemRoot: process.env.SystemRoot },
    });
    return JSON.parse(child.stdout) as CheckpointRecord | null;
  };
  const requestCode = 'store.request("development", "' + digest("scope") + '", "Development")';
  const created = await Promise.all([launch(requestCode), launch(requestCode), launch(requestCode)]);
  assert.ok(created[0]);
  assert.equal(new Set(created.map(r => r!.requestId)).size, 1);
  const race = await Promise.all((["approved", "rejected"] as const).map(choice =>
    launch("store.decide(" + JSON.stringify(decision(created[0]!, choice)) + ")")));
  assert.equal(race.filter(Boolean).length, 1);
  assert.equal(store.read().interventionCount, 1);
  assert.equal(store.read().revision, 2);
});

test("an interrupted atomic replacement keeps the original pending request and a restart reclaims its dead writer", async t => {
  const { root, runs, store, open } = fixture(t);
  const vote = decision(request(store, "development"));
  const before = store.read();
  const module = new URL("../src/delivery/checkpoint-store.js", import.meta.url).href;
  const code = `
    import fs from "node:fs";
    import { CheckpointStore } from ${JSON.stringify(module)};
    const store = new CheckpointStore(${JSON.stringify(runs)}, ${JSON.stringify(scope)});
    fs.renameSync = () => process.exit(71);
    store.decide(${JSON.stringify(vote)});
  `;
  await assert.rejects(promisify(execFile)(process.execPath, ["--input-type=module", "--eval", code], {
    cwd: root, windowsHide: true, timeout: 15_000, env: { HOME: root, SF_HOME: root, SystemRoot: process.env.SystemRoot },
  }), { code: 71 });
  assert.deepEqual(listCheckpointStates(runs, scope), [before]);
  const resumed = open().decide(vote);
  assert.equal(resumed.current.development?.status, "approved");
  assert.equal(resumed.interventionCount, 1);
  assert.deepEqual(store.decide(vote), resumed);
});

test("late execution proof consumes an expired decision without restoring authorization", t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 2, 1) });
  const { store, open } = fixture(t);
  complete(store, "development");
  const row = request(store, "merge");
  const vote = decision(row);
  const approved = store.decide(vote);
  const evidence = { digest: digest("merge receipt"), executedAt: future(59_999) };
  const finish = (proof?: typeof evidence) => open().complete(row.stage, row.requestId, row.subjectDigest, proof);
  assert.throws(() => finish(evidence));
  t.mock.timers.tick(90_000);
  const expired = open().read();
  assert.equal(expired.current.merge?.status, "expired");
  assert.throws(() => finish());
  assert.throws(() => store.decide(vote));
  assert.throws(() => request(store, "release"));
  for (const executedAt of [
    new Date(Date.parse(approved.current.merge!.decidedAt!) - 1).toISOString(), vote.expiresAt, future(),
    "2026-02-29T00:00:01Z", "2026-02-28T24:00:00Z", "2026-03-01T00:00:01", "invalid",
  ]) assert.throws(() => finish({ ...evidence, executedAt }));
  for (const bad of ["a".repeat(63), "z".repeat(64), "a".repeat(65)]) {
    assert.throws(() => finish({ ...evidence, digest: bad }));
  }
  assert.deepEqual(open().read(), expired);
  const settled = finish(evidence);
  assert.equal(settled.current.merge?.completionDigest, evidence.digest);
  assert.equal(settled.current.merge?.completedAt, new Date().toISOString());
  assert.equal(settled.interventionCount, approved.interventionCount);
  assert.deepEqual(settled.history.filter(r => r.stage === "merge").map(r => r.status),
    ["pending", "approved", "expired", "completed"]);
  assert.deepEqual(finish(evidence), settled);
  assert.throws(() => finish());
  assert.throws(() => finish({ ...evidence, digest: digest("new receipt") }));
  assert.equal(request(store, "release").status, "pending");
});

test("completion evidence needs the current original approval and cannot backfill a prior completion", t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 2, 1) });
  const { store, open } = fixture(t);
  const first = store.request("development", digest("base"), "Development", future(1000)).current.development!;
  const evidence = { digest: digest("evidence"), executedAt: new Date().toISOString() };
  const finish = (r: CheckpointRecord) => store.complete(r.stage, r.requestId, r.subjectDigest, evidence);
  assert.throws(() => finish(first));
  t.mock.timers.tick(1_000);
  assert.throws(() => finish(first));
  const rejected = request(store, "development", "denied");
  store.decide(decision(rejected, "rejected"));
  assert.throws(() => finish(rejected));
  const approved = request(store, "development", "current");
  const state = store.decide(decision(approved));
  evidence.executedAt = state.current.development!.decidedAt!;
  assert.equal(finish(approved).current.development?.status, "completed");
  const withoutProof = complete(open(), "merge").current.merge!;
  assert.throws(() => finish(withoutProof));
  store.invalidate("development", approved.requestId);
  assert.throws(() => finish(approved));
});

test("request CAS rejects stale changed content and tolerates an exact idempotent replay", t => {
  const { store, open } = fixture(t);
  const original = store.request("development", digest("first"), "First", undefined, 0);
  const changed = open().request("development", digest("second"), "Second", undefined, original.revision);
  assert.throws(() => store.request("development", digest("first"), "First", undefined, original.revision),
    { code: "CHECKPOINT_CONFLICT" });
  assert.throws(() => store.request("development", digest("second"), "Other summary", undefined, original.revision));
  assert.throws(() => store.request("development", digest("second"), "Second", future(), original.revision));
  assert.deepEqual(open().request("development", digest("second"), "Second", undefined, original.revision), changed);
  assert.deepEqual(store.read(), changed);
  const next = open().decide(decision(changed.current.development!));
  assert.deepEqual(store.request("development", digest("second"), "Second", undefined, 0), next);
  assert.throws(() => store.request("development", digest("third"), "Third", undefined, changed.revision));
  assert.deepEqual(open().read(), next);
});
