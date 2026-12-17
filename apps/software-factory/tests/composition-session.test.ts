import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createFactoryKernel } from "../src/kernel/kernel.js";
import { sessionIdFor, type FlowSessionHost } from "../src/compositions/session.js";
import type { FlowRequest, FlowRun } from "../src/compositions/types.js";
import type { CheckpointDecision, CheckpointHost, CheckpointSnapshot, CheckpointStage, FlowObserver } from "../src/kernel/index.js";
import { runWorkOrder } from "../src/engine/orchestrator.js";

const scope = { factoryId: "demo", projectId: "sample" };
const request: FlowRequest = {
  ...scope, ref: "project/build@1", goal: "develop", requirementId: "feature", specId: "feature-task",
};
const granted: FlowSessionHost = {
  authorize: binding => ({ ...binding, expiresAt: new Date(Date.now() + 120_000).toISOString() }),
};

function fixture(t: TestContext, riskLevel = "yellow", reviewer = "review", changes = true) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sf-session-test-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, "home");
  const repo = path.join(root, "repo");
  const file = (name: string, data: unknown) => {
    const dest = path.join(root, name + ".json");
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, JSON.stringify(data));
    return dest;
  };
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, windowsHide: true, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("commit", "-qm", "initial", "--allow-empty");
  const base = git("rev-parse", "HEAD");
  const scenarioPath = file("scenario", { builds: { default: {
    operations: changes ? [{ action: "write", path: "src/sample.txt", content: "example" }] : [],
  } } });
  const configPath = file("factory", {
    apiVersion: "software-factory/v1", kind: "FactoryConfig", metadata: { name: "demo" },
    runtime: { silentExecMode: "node-hidden", transportMode: "local-only", commitMode: "verify-only" },
    defaults: { maxRepairRounds: 1, maxTotalMinutes: 25 },
    providers: { build: { kind: "mock", scenarioPath }, review: { kind: "mock", scenarioPath } },
    roles: { planner: { primary: "build" }, builder: { primary: "build" }, reviewer: { primary: reviewer } },
  });
  const target = { repo, baseBranch: "main" };
  file("projects/sample", {
    apiVersion: "software-factory/v1", kind: "ProjectConfig", metadata: { id: "sample", name: "Sample" },
    target, defaults: { riskLevel }, requiredGates: { deterministic: [{ name: "unit", command: "node --version" }] },
  });
  file("pipelines/work", {
    apiVersion: "software-factory/v1", kind: "PipelineConfig", metadata: { id: "work", name: "Work" },
    stages: ["intake", "plan", "build", "verify", "repair", "gate"],
  });
  file("specs/feature-task", {
    apiVersion: "software-factory/v1", kind: "WorkOrder", project: "sample", pipeline: "work",
    metadata: { id: request.specId, requirementId: request.requirementId, title: "Example", riskLevel },
    target, intent: { goal: "Example", requirements: ["Implement the sample"] },
    scope: { allowedPaths: ["src/**"] }, gates: {},
  });
  file("compositions/projects/sample/build", {
    apiVersion: "software-factory/v2", kind: "PipelineDefinition", id: "build", revision: 1, level: "entry",
    nodes: [{ id: "work", op: "session.v1", pipeline: "work" }], outputs: { receipt: "work.receipt" },
  });
  const open = (session?: FlowSessionHost) => createFactoryKernel({
    homeDir, autoSeedDefaultFactory: false, compositionHost: { session },
  });
  const kernel = open(granted);
  const factory = kernel.factories.register({ configPath, id: scope.factoryId });
  const start = (engine = kernel) => {
    const plan = engine.compositions.preview(request);
    return engine.compositions.start({ ...request, planDigest: plan.planDigest, requestId: "start" });
  };
  const step = async (run: FlowRun, engine = kernel) => {
    await engine.tickScheduler({ waitForInFlight: true });
    return engine.compositions.getRun(run);
  };
  return { root, repo, git, base, kernel, factory, open, start, step };
}

test("a v1 approval stays on the original session and the accepted receipt survives restart", async t => {
  const { kernel, open, start, step, git, base, root } = fixture(t);
  const run = start();
  assert.equal(run.status, "ready");
  const child = sessionIdFor(run, run.plan.nodes[0]!);
  const pending = await step(run);
  assert.equal(pending.status, "waiting_approval", JSON.stringify(pending.nodes));
  const attempt = pending.nodes[0]!.attempts[0]!;
  assert.equal(attempt.sessionId, child);
  assert.ok(attempt.firstEvidenceRef);
  const restarted = open(granted);
  const notice = { ...pending, eventId: "wake", nodePath: "work" };
  const notified = restarted.compositions.signal(notice);
  assert.equal(notified.status, "waiting_approval");
  assert.deepEqual(kernel.compositions.signal(notice), notified);
  await step(run, restarted);
  assert.equal(restarted.sessions.list(scope).length, 1);
  const approved = await restarted.sessions.approve(child, { factoryId: scope.factoryId, decision: "approve" });
  assert.equal(approved.status, "passed", approved.receipt?.nextAction);
  const done = await step(run, open(granted));
  assert.equal(done.status, "succeeded", JSON.stringify(done.nodes));
  const after = done.nodes[0]!.attempts[0]!;
  assert.equal(after.firstEvidenceRef, attempt.firstEvidenceRef);
  assert.notEqual(after.evidenceRef, attempt.firstEvidenceRef);
  assert.equal(after.outputs?.receipt, after.evidenceRef);
  assert.equal(done.nodes[0]?.attempts.length, 1);
  assert.equal(done.interventionCount, 1);
  assert.equal(done.outcomes.local, "verified");
  assert.equal(done.outcomes.live, "unknown");
  assert.ok(!JSON.stringify(done).includes(root));
  assert.equal(git("rev-parse", "HEAD"), base);
  assert.equal(git("status", "--porcelain"), "");
});

test("host grant is scoped to a single plan, and a missing or mismatched grant starts nothing", async t => {
  const { kernel, open, start, step } = fixture(t);
  const run = start(open());
  assert.equal(run.status, "waiting_input");
  const bad = open({ authorize: binding => ({ ...granted.authorize(binding)!, pipeline: "another" }) });
  assert.equal((await step(run, bad)).status, "waiting_input");
  assert.equal(kernel.sessions.list(scope).length, 0);
  assert.equal((await step(run)).status, "waiting_approval");
  assert.equal(kernel.sessions.list(scope).length, 1);
});

test("cancelling a waiting child settles the original engine exactly once", async t => {
  const { kernel, open, start, step } = fixture(t);
  const waiting = await step(start());
  const it = { ...waiting, requestId: "cancel" };
  const stopping = kernel.compositions.cancel(it);
  assert.equal(stopping.status, "reconciling");
  const stopped = await step(waiting, open(granted));
  assert.equal(stopped.status, "cancelled");
  assert.equal(stopped.interventionCount, 1);
  assert.deepEqual(kernel.compositions.cancel(it), stopped);
  assert.deepEqual(kernel.sessions.list(scope).map(s => s.status), ["cancelled"]);
});

test("a lost child receipt is reconciled without a new session and rejection cannot be retried", async t => {
  const { kernel, open, start, step, factory } = fixture(t);
  const waiting = await step(start());
  const id = waiting.nodes[0]!.attempts[0]!.sessionId!;
  const receipt = path.join(factory.runsDir, id, "receipt.json");
  fs.renameSync(receipt, receipt + ".saved");
  const uncertain = await step(waiting, open(granted));
  assert.equal(uncertain.status, "reconciling");
  assert.equal(kernel.sessions.list(scope).length, 1);
  fs.renameSync(receipt + ".saved", receipt);
  await kernel.sessions.approve(id, { factoryId: scope.factoryId, decision: "reject" });
  const rejected = await step(waiting);
  assert.equal(rejected.status, "failed");
  assert.equal(rejected.interventionCount, 1);
  assert.throws(() => kernel.compositions.previewRetry({ ...rejected, nodePath: "work" }), { code: "NOT_RETRYABLE" });
});

test("development cannot skip an independent reviewer or claim success without a source change", async t => {
  const same = fixture(t, "green", "build");
  assert.equal(same.start().nodes[0]?.issue?.code, "SESSION_POLICY");
  assert.equal(same.kernel.sessions.list(scope).length, 0);
  const empty = fixture(t, "green", "review", false);
  const done = await empty.step(empty.start());
  assert.equal(done.status, "failed");
  assert.equal(done.nodes[0]?.issue?.code, "SESSION_NO_CHANGES");
});

test("direct and composed v1 clients cannot take the same active work order", async t => {
  const { kernel, open, start, step, root } = fixture(t);
  const specPath = path.join(root, "specs", "feature-task.json");
  const input = { factoryId: scope.factoryId, specPath };
  const second = open(granted);
  const original = await kernel.sessions.start(input);
  assert.equal(original.status, "paused_for_approval");
  assert.throws(() => start(second), { code: "SPEC_CONFLICT" });
  await kernel.sessions.cancel(original.sessionId, scope.factoryId);
  const run = start(second);
  await assert.rejects(kernel.sessions.start(input), /different composition/i);
  assert.throws(() => kernel.compositions.start({
    ...request, requestId: "also", planDigest: run.plan.planDigest,
  }), { code: "SPEC_CONFLICT" });
  const race = await Promise.allSettled([step(run, second), step(run, kernel)]);
  assert.equal(race.filter(r => r.status === "fulfilled").length, 1);
  const denied = race.find(r => r.status === "rejected");
  assert.match(denied?.reason.message, /Target already in use/);
  const children = kernel.sessions.list(scope).filter(s => s.status === "paused_for_approval");
  assert.deepEqual(children.map(s => s.sessionId), [sessionIdFor(run, run.plan.nodes[0]!)]);
});

test("loss after durable child reservation does not dispatch or cancel an unknown session", async t => {
  const { kernel, open, start, step, factory, root } = fixture(t);
  const run = start();
  const child = sessionIdFor(run, run.plan.nodes[0]!);
  const runtime = new URL("../src/compositions/runtime.js", import.meta.url).href;
  const work = `
    import { FlowRuntime } from ${JSON.stringify(runtime)};
    const engine = new FlowRuntime({
      runsDir: ${JSON.stringify(factory.runsDir)}, homeDir: ${JSON.stringify(kernel.homeDir)},
      probe: () => ({ inputDigest: "reserved" }),
      execute: async () => process.exit(71),
    });
    await engine.step(${JSON.stringify({ ...scope, rootRunId: run.rootRunId })});
  `;
  assert.throws(() => execFileSync(process.execPath, ["--input-type=module", "--eval", work], {
    cwd: root, windowsHide: true, timeout: 10_000, env: { HOME: root, SF_HOME: root, SystemRoot: process.env.SystemRoot },
  }), { status: 71 });
  const recovered = await step(run, open(granted));
  assert.equal(recovered.status, "reconciling");
  assert.equal(recovered.nodes[0]?.attempts[0]?.sessionId, child);
  await step(run);
  assert.equal(kernel.sessions.list(scope).length, 0);
  const cancelling = kernel.compositions.cancel({ ...recovered, requestId: "cancel" });
  assert.equal((await step(cancelling)).status, "reconciling");
  assert.equal(kernel.sessions.list(scope).length, 0);
});

test("a grant expiring after the claim and before dispatch waits without fabricating a child", async t => {
  const { kernel, open, start, step } = fixture(t);
  let lookups = 0;
  const expires = open({ authorize: binding => ++lookups <= 2 ? granted.authorize(binding) : undefined });
  const run = start(expires);
  const blocked = await step(run, expires);
  assert.equal(blocked.status, "waiting_input");
  assert.equal(kernel.sessions.list(scope).length, 0);
  const waiting = await step(run);
  assert.equal(waiting.status, "waiting_approval");
  assert.equal(kernel.sessions.list(scope).length, 1);
});

test("a successful child receipt cannot be silently replaced after its parent was verified", async t => {
  const { kernel, start, step, factory } = fixture(t, "green");
  const run = await step(start());
  assert.equal(run.status, "succeeded");
  const attempt = run.nodes[0]!.attempts[0]!;
  const file = path.join(factory.runsDir, attempt.sessionId!, "receipt.json");
  const changed = JSON.parse(fs.readFileSync(file, "utf8"));
  changed.workspace.changedFiles = ["unrelated.txt"];
  fs.writeFileSync(file, JSON.stringify(changed));
  const stale = kernel.compositions.resume({ ...run, requestId: "recheck" });
  assert.equal(stale.status, "failed");
  assert.equal(stale.nodes[0]?.validity, "stale");
  assert.equal(stale.nodes[0]?.attempts[0]?.evidenceRef, attempt.evidenceRef);
  assert.equal(stale.outcomes.local, "unknown");
});

test("v1 owns the repair budget and independent review while the parent has one attempt", async t => {
  const { root, start, step, kernel } = fixture(t, "green");
  const projectFile = path.join(root, "projects", "sample.json");
  const project = JSON.parse(fs.readFileSync(projectFile, "utf8"));
  project.requiredGates.deterministic[0].command =
    'node -e "if (require(\'fs\').readFileSync(\'src/sample.txt\', \'utf8\') !== \'fixed\') process.exit(1)"';
  fs.writeFileSync(projectFile, JSON.stringify(project));
  const write = (content: string) => ({ operations: [{ action: "write", path: "src/sample.txt", content }] });
  fs.writeFileSync(path.join(root, "scenario.json"), JSON.stringify({
    builds: { "1": write("initial"), "2": write("fixed") },
  }));
  const done = await step(start());
  assert.equal(done.status, "succeeded", JSON.stringify(done.nodes));
  assert.equal(done.nodes[0]!.attempts.length, 1);
  const child = await kernel.sessions.get(done.nodes[0]!.attempts[0]!.sessionId!, scope.factoryId, { skipExtras: true });
  assert.equal(child.receipt?.repairRounds, 1);
  assert.equal(child.receipt?.review?.providerId, "review");
  assert.equal(child.receipt?.review?.approved, true);
  assert.equal(child.receipt?.workspace.commitSha, null);
});

test("a red work order is not admitted even with a matching session grant", t => {
  const { start, kernel } = fixture(t, "red");
  assert.throws(() => start(), { code: "RED_GATE" });
  assert.equal(kernel.sessions.list(scope).length, 0);
});

test("queue ownership checks use the resolved path and the current factory only", t => {
  const { root, start } = fixture(t);
  const queue = path.join(root, "queue.json");
  const record = { specPath: root + "/specs/./feature-task.json", status: "queued" };
  fs.writeFileSync(queue, JSON.stringify([record]));
  assert.throws(() => start(), { code: "SPEC_CONFLICT" });
  fs.writeFileSync(queue, JSON.stringify([{ ...record, factoryId: "other", specId: request.specId }]));
  assert.equal(start().status, "ready");
});

test("corrupt ownership cannot silently re-dispatch the same work order", async t => {
  const { factory, start, kernel, root } = fixture(t);
  const run = start();
  fs.writeFileSync(path.join(factory.runsDir, ".compositions", run.rootRunId, "state.json"), "{}");
  await assert.rejects(kernel.sessions.start({
    factoryId: scope.factoryId, specPath: path.join(root, "specs", "feature-task.json"),
  }), { code: "INVALID_SNAPSHOT" });
  assert.equal(kernel.sessions.list(scope).length, 0);
});

for (const risk of ["green", "yellow"]) {
  test("three-gates: a standalone session cannot start development via " + risk + " preapproval", async t => {
    const { root, kernel, factory } = fixture(t, risk);
    const config = JSON.parse(fs.readFileSync(factory.configPath, "utf8"));
    config.runtime.approvalMode = "three-gates";
    fs.writeFileSync(factory.configPath, JSON.stringify(config));
    await assert.rejects(kernel.sessions.start({
      factoryId: scope.factoryId, specPath: path.join(root, "specs/feature-task.json"),
      runId: "standalone", approve: true, wait: true,
    }), /checkpoint/i);
    assert.equal(kernel.sessions.list(scope).length, 0);
  });
}

const cycle = { ...scope, requirementId: request.requirementId, cycleId: "batch" };
const head = "1".repeat(40);
const artifact = "2".repeat(64);
const mergedSha = "3".repeat(40);
const readback = { source: "readback" as const, evidenceRef: "evidence" };

function governed(t: TestContext, pair = false) {
  const base = fixture(t);
  const { root, factory } = base;
  const config = JSON.parse(fs.readFileSync(factory.configPath, "utf8"));
  config.runtime.approvalMode = "three-gates";
  fs.writeFileSync(factory.configPath, JSON.stringify(config));
  const specPath = path.join(root, "specs/feature-task.json");
  if (pair) {
    const order = JSON.parse(fs.readFileSync(specPath, "utf8"));
    order.metadata.id = "second";
    order.executionNodes = [{ id: "first", kind: "work_order", specId: request.specId }];
    fs.writeFileSync(path.join(root, "specs/second.json"), JSON.stringify(order));
  }
  const approvals = new Map<string, CheckpointDecision>();
  const snapshot: CheckpointSnapshot = {
    ...cycle, source: "readback", baseSha: base.base, runs: { "feature-task": "run-first" },
    prerequisites: [{ ...readback, id: "environment", ready: true, version: "v1" }],
  };
  if (pair) snapshot.runs.second = "run-second";
  const host: CheckpointHost = {
    approverId: "owner", snapshot: () => snapshot,
    readDecision: r => approvals.get(r.requestId),
  };
  const observers: Record<string, FlowObserver> = {};
  const open = () => createFactoryKernel({
    homeDir: path.join(root, "home"), autoSeedDefaultFactory: false,
    checkpointHost: host, compositionHost: { session: granted, observers: () => observers },
  });
  const kernel = open();
  const acceptance = ["The sample renders"];
  const requirement = { ...cycle, title: "Sample", acceptance, specIds: Object.keys(snapshot.runs) };
  kernel.requirements.save(requirement, scope.factoryId);
  const sync = () => open().checkpoints.sync(cycle);
  function sign(stage: CheckpointStage, overrides: Partial<CheckpointDecision> = {}) {
    const row = kernel.checkpoints.get(cycle).current[stage]!;
    assert.equal(row.status, "pending");
    const proof: CheckpointDecision = {
      ...cycle, stage, requestId: row.requestId, subjectDigest: row.subjectDigest, decision: "approved",
      source: "human", actorId: "owner", evidenceRef: "review-" + row.requestId,
      expiresAt: new Date(Date.now() + 120_000).toISOString(), ...overrides,
    };
    approvals.set(row.requestId, proof);
    return proof;
  }
  function candidate() {
    const check = { ...readback, headSha: head, passed: true };
    snapshot.candidate = {
      ...readback, baseSha: base.base, headSha: head, targetBranch: "main", readyForRelease: true,
      files: [{ path: "src/sample.txt", digest: createHash("sha256").update("example").digest("hex"), executable: false }],
      ci: check, review: { ...check, authorId: "author", reviewerId: "reviewer", unresolved: 0 },
      acceptance: [{ ...check, criterion: acceptance[0]! }],
    };
    return snapshot.candidate;
  }
  function merged(proof: CheckpointDecision) {
    snapshot.merged = {
      ...readback, requestId: proof.requestId, approvalEvidenceRef: proof.evidenceRef,
      executedAt: new Date().toISOString(), headSha: head, targetBranch: "main", mergedSha,
    };
    snapshot.release = {
      ...readback, mergedSha, artifactDigest: artifact, environment: "production", releaseId: "release-id",
      rollout: [5, 50, 100], rollbackRef: "last-stable", checksPassed: true,
    };
  }
  const runFirst = () => open().sessions.start({ ...scope, specPath, runId: "run-first", wait: true });
  return { ...base, open, host, kernel, approvals, sync, sign, runFirst, candidate, merged, snapshot, specPath, observers, requirement };
}

test("three-gates: one human reviews both specs, the exact merge candidate and the production plan", async t => {
  const x = governed(t, true);
  const { snapshot, sync, sign, kernel, open, git, base } = x;
  snapshot.prerequisites[0]!.ready = false;
  assert.equal(sync().reason, "PREREQUISITES_MISSING");
  assert.deepEqual(kernel.checkpoints.list(scope), []);
  snapshot.prerequisites[0]!.ready = true;
  const development = sync();
  assert.equal(development.status, "pending");
  assert.ok(development.material && "orders" in development.material);
  assert.deepEqual(development.material.orders.map(o => o.id), ["feature-task", "second"]);
  assert.deepEqual(development.material.orders[0]!.scope.allowedPaths, ["src/**"]);
  assert.deepEqual(development.material.acceptance, x.requirement.acceptance);
  assert.deepEqual(sync(), development);
  await assert.rejects(x.runFirst(), /checkpoint/i);
  await assert.rejects(kernel.sessions.start({ ...scope, specPath: x.specPath, wait: false, approve: true }), /checkpoint/i);
  const grantedDev = sign("development");
  assert.equal(sync().state.current.development?.status, "approved");
  const child = await open().sessions.start({ ...scope, specPath: "second.json", runId: "run-second" });
  assert.equal(child.status, "waiting_inputs");
  const first = await x.runFirst();
  assert.equal(first.status, "passed", first.receipt?.nextAction);
  const second = await open().sessions.resume("run-second", { ...scope, wait: true });
  assert.equal(second.status, "passed", second.receipt?.nextAction);
  for (const result of [first, second]) {
    assert.equal(result.receipt?.checkpoint?.requestId, grantedDev.requestId);
    assert.deepEqual(result.receipt?.operatorActions, []);
  }
  assert.equal(sync().reason, "CANDIDATE_NOT_READY");
  const c = x.candidate();
  const reviewed = sync();
  assert.equal(reviewed.status, "pending", reviewed.reason);
  assert.equal(reviewed.stage, "merge");
  assert.equal(reviewed.state.interventionCount, 1);
  c.review.unresolved++;
  assert.equal(sync().reason, "CI_OR_REVIEW_INCOMPLETE");
  c.review.unresolved--;
  const next = sync();
  assert.notEqual(next.state.current.merge!.requestId, reviewed.state.current.merge!.requestId);
  assert.equal(next.state.current.development!.requestId, grantedDev.requestId);
  const merge = sign("merge");
  const mergeTarget = { ...merge, stage: "merge" as const, headSha: head, targetBranch: "main" };
  assert.equal(open().checkpoints.ready(mergeTarget), false);
  assert.equal(sync().reason, "MERGE_UNCONFIRMED");
  assert.equal(open().checkpoints.ready(mergeTarget), true);
  assert.equal(open().checkpoints.ready({ ...mergeTarget, targetBranch: "another" }), false);
  assert.equal(open().checkpoints.ready({ ...mergeTarget, headSha: mergedSha }), false);
  x.merged(merge);
  const release = sync();
  assert.equal(open().checkpoints.ready(mergeTarget), false);
  assert.equal(release.stage, "release");
  assert.equal(release.status, "pending", release.reason);
  const before = release.state.current.release!.requestId;
  snapshot.release!.rollout = [10, 100];
  const revised = sync();
  assert.notEqual(revised.state.current.release!.requestId, before);
  assert.equal(revised.state.current.merge!.requestId, merge.requestId);
  const launch = sign("release");
  const target = { ...launch, stage: "release" as const, releaseId: "release-id", artifactDigest: artifact,
    environment: "production", rollout: [10, 100], rollbackRef: "last-stable" };
  assert.equal(open().checkpoints.ready(target), false);
  assert.equal(sync().status, "approved");
  assert.equal(open().checkpoints.ready(target), true);
  for (const patch of [{ environment: "other" }, { rollout: [100] }, { rollbackRef: "different" },
    { releaseId: "other" }, { artifactDigest: "1".repeat(64) }, { cycleId: "other" }]) {
    assert.equal(open().checkpoints.ready({ ...target, ...patch }), false);
  }
  const live: NonNullable<CheckpointSnapshot["production"]> = {
    ...readback, requestId: launch.requestId, approvalEvidenceRef: launch.evidenceRef, executedAt: new Date().toISOString(),
    releaseId: "release-id", artifactDigest: artifact, environment: "production", status: "live", percent: 100,
    runtimeEvidenceRef: "observed-version",
  };
  snapshot.production = live;
  const done = sync();
  assert.equal(done.status, "completed");
  assert.equal(open().checkpoints.ready(target), false);
  assert.equal(done.state.interventionCount, 3);
  assert.deepEqual(sync().state, done.state);
  assert.equal(open().checkpoints.list(scope)[0]?.interventionCount, 3);
  assert.equal((await open().requirements.get(cycle.requirementId, scope.projectId, scope.factoryId)).interventionCount, 3);
  assert.equal(git("rev-parse", "HEAD"), base);
  assert.equal(git("status", "--porcelain"), "");
  delete snapshot.production;
  assert.equal(sync().reason, "LIVE_UNCONFIRMED");
  assert.equal(sync().state.interventionCount, 3);
  snapshot.production = live;
  live.status = "rolled_back";
  assert.equal(sync().reason, "ROLLED_BACK");
  assert.equal(kernel.checkpoints.get(cycle).current.release, undefined);
  assert.equal(kernel.checkpoints.get(cycle).current.merge?.status, "completed");
});

test("three-gates: admission fails closed on forged human identity, wrong snapshot, unrelated run and changed order", async t => {
  const x = governed(t);
  const { host, kernel, sync, sign, specPath, factory, root } = x;
  const initial = sync();
  const row = initial.state.current.development!;
  sign("development", { actorId: "other" });
  assert.equal(sync().reason, "WRONG_APPROVER");
  sign("development", { cycleId: "sibling" });
  assert.throws(sync, /checkpoint/i);
  sign("development", { source: "model" as "human" });
  assert.throws(sync, /checkpoint/i);
  const decision = sign("development");
  sync();
  await assert.rejects(kernel.sessions.start({ ...scope, specPath, runId: "wrong", approve: true }), /checkpoint/i);
  await assert.rejects(runWorkOrder({
    ...scope, specPath, configPath: factory.configPath, runId: "run-first", approve: true,
  }), /checkpoint/i);
  const copy = path.join(root, "alternate.json");
  fs.copyFileSync(specPath, copy);
  await assert.rejects(kernel.sessions.start({ ...scope, specPath: copy, runId: "run-first" }), /checkpoint/i);
  x.approvals.clear();
  await assert.rejects(x.runFirst(), /checkpoint/i);
  x.approvals.set(row.requestId, decision);
  const order = JSON.parse(fs.readFileSync(specPath, "utf8"));
  order.scope.allowedPaths.push("other/**");
  fs.writeFileSync(specPath, JSON.stringify(order));
  await assert.rejects(x.runFirst(), /checkpoint/i);
  assert.notEqual(sync().state.current.development!.requestId, row.requestId);
  assert.equal(kernel.sessions.list(scope).length, 0);
  host.snapshot = () => undefined;
  await assert.rejects(x.runFirst(), /checkpoint/i);
});

test("three-gates: the old flow grant cannot bypass the requirement checkpoint, restart does not ask again", async t => {
  const x = governed(t);
  const run = x.start(x.kernel);
  assert.equal(run.status, "waiting_input");
  assert.equal(run.nodes[0]!.issue?.code, "DEVELOPMENT_CHECKPOINT");
  x.snapshot.runs[request.specId!] = sessionIdFor(run, run.plan.nodes[0]!);
  assert.equal(x.kernel.checkpoints.list(scope).length, 0);
  assert.equal((await x.step(run, x.open())).status, "waiting_approval");
  assert.equal(x.kernel.checkpoints.get(cycle).current.development!.status, "pending");
  assert.equal(x.kernel.sessions.list(scope).length, 0);
  x.sign("development");
  const done = await x.step(run, x.open());
  assert.equal(done.status, "succeeded", JSON.stringify(done.nodes));
  assert.equal(x.kernel.checkpoints.list(scope)[0]!.interventionCount, 1);
  assert.equal(x.kernel.sessions.list(scope).length, 1);
});

test("three-gates: no direct queue or custom parallel executor can start unreviewed work", async t => {
  const x = governed(t);
  const { kernel, git } = x;
  const plan = await kernel.requirements.decompose({
    ...scope, requirementId: "another", autoEnqueue: true,
    tasks: [{ id: "small", goal: "first", riskLevel: "green" }, { id: "large", goal: "second", riskLevel: "yellow" }],
  });
  assert.equal(plan.requiresApproval, true);
  assert.deepEqual(plan.queued, []);
  assert.deepEqual(plan.candidates, []);
  assert.deepEqual(plan.specs.map(row => row.status), ["created", "created"]);
  const parallel = await kernel.parallel.plan({
    ...cycle, nodes: [{ id: "other", dependsOn: [], allowedPaths: ["src/**"] }],
  });
  const before = git("worktree", "list", "--porcelain");
  let calls = 0;
  await assert.rejects(kernel.parallel.step(parallel.plan.planId, scope.factoryId, {
    approve: true, taskExecutor() { calls++; return { ok: true }; },
  }), /checkpoint/i);
  assert.equal(calls, 0);
  assert.equal(git("worktree", "list", "--porcelain"), before);
});

test("three-gates: an unverified merge cannot hide a changed base and an old approval cannot follow the new scope", t => {
  const x = governed(t);
  x.sync();
  x.sign("development");
  x.sync();
  x.git("commit", "-qm", "updated", "--allow-empty");
  x.snapshot.merged = {
    ...readback, executedAt: new Date().toISOString(), approvalEvidenceRef: "unknown", requestId: "unknown",
    headSha: head, targetBranch: "main", mergedSha,
  };
  const result = x.sync();
  assert.equal(result.reason, "BASE_CHANGED");
  assert.equal(result.state.current.development, undefined);
});

test("three-gates: review rejects an altered candidate, wrong acceptance, stale CI and changed worktree", async t => {
  const x = governed(t);
  x.sync();
  x.sign("development");
  x.sync();
  const dev = await x.runFirst();
  const c = x.candidate();
  c.files[0]!.digest = "4".repeat(64);
  assert.equal(x.sync().reason, "CANDIDATE_DIFF_MISMATCH");
  x.candidate().ci.headSha = mergedSha;
  assert.equal(x.sync().reason, "CI_OR_REVIEW_INCOMPLETE");
  x.candidate().acceptance[0]!.criterion = "different goal";
  assert.equal(x.sync().reason, "ACCEPTANCE_INCOMPLETE");
  x.candidate();
  x.sync();
  x.sign("merge");
  x.sync();
  fs.writeFileSync(path.join(dev.receipt!.workspace.worktreePath, "src/extra.txt"), "new");
  const stale = x.sync();
  assert.equal(stale.reason, "LOCAL_DIFF_CHANGED");
  assert.equal(stale.state.current.merge, undefined);
  assert.equal(stale.state.current.development?.status, "completed");
});

test("three-gates: an ordinary read runs automatically but production requires the bound human approval and runtime proof", async t => {
  const x = governed(t);
  const calls: string[] = [];
  for (const id of ["preflight", "production"]) {
    const live = id === "production";
    x.observers[id] = {
      node: { id, kind: "pipeline", environment: "production", version: artifact, live },
      contract: { inputs: {}, outputs: {}, available: true, ...(live ? { proves: "live" as const } : {}) },
      release: live ? { releaseId: "release-id", targetPercent: 100 } : undefined,
      async queryNode(q) {
        calls.push(id);
        return {
          ...readback, nodeId: id, kind: "pipeline", version: artifact, environment: "production",
          runId: q.runId, receiptDigest: q.receiptDigest, eventId: q.eventId, revision: q.revision,
          status: live ? "live" : "succeeded", release: { releaseId: "release-id", percent: 100, runtimeEvidenceRef: "real" },
        };
      },
    };
  }
  fs.writeFileSync(path.join(x.root, "compositions/projects/sample/live.json"), JSON.stringify({
    apiVersion: "software-factory/v2", kind: "PipelineDefinition", id: "live", revision: 1, level: "entry",
    nodes: [{ id: "ready", op: "observe", capability: "preflight" },
      { id: "live", op: "observe", capability: "production", needs: ["ready"] }],
  }));
  const flow: FlowRequest = { ...scope, goal: "live", ref: "project/live@1", requirementId: request.requirementId };
  const plan = x.kernel.compositions.preview(flow);
  const start = x.kernel.compositions.start({ ...flow, requestId: "monitor", planDigest: plan.planDigest });
  assert.equal((await x.step(start, x.kernel)).outcomes.live, "unknown");
  assert.deepEqual(calls, ["preflight"]);
  x.sync();
  x.sign("development");
  x.sync();
  await x.runFirst();
  x.candidate();
  x.sync();
  const merge = x.sign("merge");
  x.sync();
  x.merged(merge);
  const release = x.sync();
  assert.equal(release.status, "pending");
  const scopeNow = x.kernel.compositions.getRun(start);
  x.kernel.compositions.signal({ ...scopeNow, nodePath: "live", eventId: "approved" });
  const waiting = await x.step(start, x.open());
  assert.equal(waiting.status, "waiting_approval");
  assert.deepEqual(calls, ["preflight"]);
  const proof = x.sign("release");
  x.sync();
  x.snapshot.production = {
    ...readback, requestId: proof.requestId, approvalEvidenceRef: proof.evidenceRef, executedAt: new Date().toISOString(),
    releaseId: "release-id", artifactDigest: artifact, environment: "production", status: "live", percent: 100,
    runtimeEvidenceRef: "real",
  };
  x.snapshot.production.artifactDigest = "4".repeat(64);
  assert.equal((await x.step(start, x.open())).outcomes.live, "unknown");
  assert.deepEqual(calls, ["preflight"]);
  x.snapshot.production.artifactDigest = artifact;
  x.sync();
  const done = await x.step(start, x.open());
  assert.equal(done.outcomes.live, "verified", JSON.stringify(done.nodes));
  assert.deepEqual(calls, ["preflight", "production"]);
  x.snapshot.production.status = "rolled_back";
  x.sync();
  const changed = x.kernel.compositions.signal({ ...done, nodePath: "live", eventId: "rollback" });
  assert.equal(changed.outcomes.live, "unknown");
});

test("three-gates: revocation between scheduling and builder invocation never starts a write", async t => {
  const x = governed(t);
  x.sync();
  x.sign("development");
  x.sync();
  const stages: unknown[] = [];
  const stop = x.kernel.eventBus.subscribe({ types: ["stage.changed"] }, event => {
    stages.push(event.payload.stage);
    if (event.payload.stage === "build") x.approvals.clear();
  });
  const run = await x.kernel.sessions.start({ ...scope, runId: "run-first", specPath: x.specPath });
  stop();
  assert.ok(stages.includes("build"));
  assert.equal(run.status, "failed_error");
  assert.equal(fs.existsSync(path.join(run.receipt!.workspace.worktreePath, "src/sample.txt")), false);
  assert.equal(stages.includes("verify"), false);
});

test("three-gates: late arrival of an already executed merge does not reopen approval or older checks", async t => {
  const x = governed(t);
  x.sync();
  x.sign("development");
  x.sync();
  await x.runFirst();
  const expiry = Date.now() + 10_000;
  x.candidate().ci.expiresAt = new Date(expiry - 1).toISOString();
  x.sync();
  const merge = x.sign("merge", { expiresAt: new Date(expiry).toISOString() });
  assert.equal(x.sync().state.current.merge!.status, "approved");
  x.merged(merge);
  const releaseExpiry = expiry + 20_000;
  x.snapshot.release!.expiresAt = new Date(releaseExpiry).toISOString();
  let now = expiry + 1;
  t.mock.method(Date, "now", () => now);
  const lateMerge = x.snapshot.merged!;
  delete x.snapshot.merged;
  assert.equal(x.sync().state.current.merge?.requestId, merge.requestId);
  x.snapshot.merged = lateMerge;
  const delayed = x.sync();
  assert.equal(delayed.state.current.merge!.status, "completed", delayed.reason);
  assert.equal(delayed.state.current.merge!.requestId, merge.requestId);
  x.snapshot.candidate!.ci.expiresAt = new Date(expiry - 1).toISOString();
  const still = x.sync();
  assert.equal(still.stage, "release");
  assert.equal(still.state.current.merge!.status, "completed");
  assert.equal(still.state.interventionCount, 2);
  const launch = x.sign("release");
  assert.equal(x.sync().status, "approved");
  now = releaseExpiry + 1;
  assert.equal(x.sync().state.current.release?.requestId, launch.requestId);
  x.snapshot.production = {
    ...readback, requestId: launch.requestId, approvalEvidenceRef: launch.evidenceRef,
    executedAt: new Date(releaseExpiry - 1).toISOString(), releaseId: "release-id", artifactDigest: artifact,
    environment: "production", status: "live", percent: 100, runtimeEvidenceRef: "runtime",
  };
  assert.equal(x.sync().status, "completed");
  x.snapshot.production.requestId = "stale";
  x.snapshot.production.status = "rolled_back";
  assert.equal(x.sync().state.current.release!.status, "completed");
});

test("three-gates: a merge executed after the CI deadline or for a different head cannot settle an approval", async t => {
  const x = governed(t);
  x.sync();
  x.sign("development");
  x.sync();
  await x.runFirst();
  const expiry = Date.now() + 10_000;
  x.candidate().ci.expiresAt = new Date(expiry).toISOString();
  x.sync();
  const merge = x.sign("merge");
  x.sync();
  x.merged(merge);
  x.snapshot.merged!.headSha = "8".repeat(40);
  assert.equal(x.sync().reason, "MERGE_UNCONFIRMED");
  x.snapshot.merged!.headSha = head;
  x.snapshot.merged!.executedAt = new Date(expiry).toISOString();
  t.mock.method(Date, "now", () => expiry + 1);
  const late = x.sync();
  assert.equal(late.reason, "MERGE_UNCONFIRMED");
  assert.equal(late.state.current.release, undefined);
  assert.equal(late.state.current.merge?.requestId, merge.requestId);
});

test("three-gates: expiry requires a fresh decision and an applied or ambiguous merge is never reauthorized", async t => {
  const x = governed(t);
  x.sync();
  x.sign("development");
  x.sync();
  const result = await x.kernel.sessions.start({ ...scope, specPath: x.specPath });
  assert.equal(result.status, "passed");
  assert.equal(result.sessionId, "run-first");
  x.candidate();
  x.sync();
  const expiry = Date.now() + 10_000;
  const merge = x.sign("merge", { expiresAt: new Date(expiry).toISOString() });
  x.sync();
  const target = { ...merge, stage: "merge" as const, headSha: head, targetBranch: "main" };
  assert.equal(x.kernel.checkpoints.ready(target), true);
  t.mock.method(Date, "now", () => expiry + 1);
  assert.equal(x.kernel.checkpoints.ready(target), false);
  assert.equal(x.sync().status, "expired");
  x.snapshot.unapplied = { ...readback, stage: "merge", status: "absent", requestId: "other" };
  assert.equal(x.sync().status, "expired");
  x.snapshot.unapplied.requestId = merge.requestId;
  const pending = x.sync();
  assert.equal(pending.status, "pending");
  assert.notEqual(pending.state.current.merge?.requestId, merge.requestId);
  assert.equal(pending.state.current.development?.status, "completed");
  assert.equal(pending.state.interventionCount, 2);
  assert.equal(x.kernel.checkpoints.ready(target), false);
});

test("three-gates: a hostless preview diagnoses the missing reader, never starts or writes", t => {
  const x = governed(t);
  const unbound = createFactoryKernel({ homeDir: path.join(x.root, "home"), autoSeedDefaultFactory: false });
  const plan = unbound.compositions.preview(request);
  assert.ok(plan.gaps.some(g => g.code === "CHECKPOINT_HOST_MISSING"));
  assert.throws(() => unbound.compositions.start({ ...request, planDigest: plan.planDigest, requestId: "no-host" }),
    { code: "CHECKPOINT_HOST_MISSING" });
  assert.deepEqual(unbound.checkpoints.list(scope), []);
  assert.deepEqual(unbound.compositions.listRuns(scope), []);
});

test("three-gates: unresolved acceptance exceptions are grouped and cannot be bypassed by a green candidate", async t => {
  const x = governed(t);
  x.sync();
  x.sign("development");
  x.sync();
  await x.runFirst();
  let resolved = false;
  x.observers.accept = {
    node: { id: "check", kind: "pipeline", environment: "test", version: head },
    contract: { inputs: {}, outputs: {}, available: true, proves: "acceptance" },
    autonomy: {
      policy: { enabled: true, pins: {} }, adrs: [],
      exception: binding => resolved ? { ...binding, source: "human", decision: "approved",
        interventionRef: "batch-one", expiresAt: new Date(Date.now() + 120000).toISOString() } : undefined,
    },
    async queryNode(q) {
      return { ...readback, kind: "pipeline", status: "succeeded", version: head, environment: "test", nodeId: q.node.id,
        runId: q.runId, eventId: q.eventId, receiptDigest: q.receiptDigest, revision: q.revision };
    },
  };
  fs.writeFileSync(path.join(x.root, "compositions/projects/sample/evidence.json"), JSON.stringify({
    apiVersion: "software-factory/v2", kind: "PipelineDefinition", id: "evidence", revision: 1, level: "entry",
    nodes: ["first", "second"].map(id => ({ id, op: "observe", capability: "accept" })),
  }));
  const flow: FlowRequest = { ...scope, goal: "acceptance", ref: "project/evidence@1", requirementId: cycle.requirementId };
  const plan = x.kernel.compositions.preview(flow);
  const start = x.kernel.compositions.start({ ...flow, requestId: "checks", planDigest: plan.planDigest });
  await x.step(start, x.open());
  const pending = await x.step(start, x.open());
  assert.equal(pending.status, "waiting_approval");
  assert.deepEqual(x.kernel.checkpoints.list(scope)[0]!.exceptions, [
    { reason: "ADR_NO_MATCHING_ADR", nodes: ["first", "second"] },
  ]);
  x.candidate();
  assert.equal(x.sync().reason, "UNRESOLVED_EXCEPTIONS");
  assert.equal(x.kernel.checkpoints.get(cycle).current.merge, undefined);
  resolved = true;
  x.kernel.compositions.resume({ ...pending, requestId: "answered" });
  await x.step(start, x.open());
  const passed = await x.step(start, x.open());
  assert.equal(passed.status, "succeeded");
  assert.equal(x.sync().state.current.merge?.status, "pending");
  assert.deepEqual(x.kernel.checkpoints.list(scope)[0]!.exceptions, []);
  assert.equal(x.kernel.checkpoints.list(scope)[0]!.interventionCount, 2);
  assert.equal((await x.kernel.requirements.get(cycle.requirementId, scope.projectId, scope.factoryId)).interventionCount, 2);
});

test("three-gates: a registered parallel task defers and automatically uses the approved run on the next scheduler step", async t => {
  const x = governed(t);
  const { kernel } = x;
  const plan = await kernel.parallel.plan({
    ...cycle, nodes: [{ id: "build", specId: "feature-task", specPath: x.specPath, dependsOn: [], allowedPaths: ["src/**"] }],
  });
  const first = await kernel.parallel.step(plan.plan.planId, scope.factoryId);
  assert.deepEqual(first.deferredTaskIds, ["build"]);
  assert.deepEqual(first.failedTaskIds, []);
  assert.equal(kernel.sessions.list(scope).length, 0);
  assert.equal(kernel.checkpoints.get(cycle).current.development?.status, "pending");
  x.sign("development");
  const result = await x.open().parallel.step(plan.plan.planId, scope.factoryId);
  assert.deepEqual(result.completedTaskIds, ["build"]);
  assert.equal(result.record.tasks.build?.sessionId, "run-first");
  assert.equal(kernel.checkpoints.get(cycle).interventionCount, 1);
});

test("three-gates: passing another acceptance target cannot clear a rejection via previousRunId", async t => {
  const x = governed(t);
  x.sync();
  x.sign("development");
  x.sync();
  await x.runFirst();
  let approved = false;
  x.observers.accept = {
    node: { id: "check", kind: "pipeline", environment: "test", version: head },
    contract: { inputs: { target: "Target" }, outputs: {}, available: true, proves: "acceptance" },
    autonomy: {
      policy: { enabled: true, pins: {} }, adrs: [],
      exception: binding => ({ ...binding, source: "human", decision: approved ? "approved" : "rejected",
        interventionRef: "proof-" + binding.rootRunId.slice(-12), expiresAt: new Date(Date.now() + 120000).toISOString() }),
    },
    async queryNode(q) {
      return { ...readback, kind: "pipeline", status: "succeeded", version: head, environment: "test", nodeId: q.node.id,
        runId: q.runId, eventId: q.eventId, receiptDigest: q.receiptDigest, revision: q.revision };
    },
  };
  fs.writeFileSync(path.join(x.root, "compositions/projects/sample/targets.json"), JSON.stringify({
    apiVersion: "software-factory/v2", kind: "PipelineDefinition", id: "targets", revision: 1, level: "entry",
    inputs: { target: "Target" }, nodes: [{id: "verify", op: "observe", capability: "accept", with: {target: "input.target"}}],
  }));
  async function replay(target: string, requestId: string, previousRunId?: string) {
    const flow: FlowRequest = { ...scope, goal: "acceptance", ref: "project/targets@1", inputs: { target },
      requirementId: cycle.requirementId };
    const plan = x.kernel.compositions.preview(flow);
    const run = x.kernel.compositions.start({ ...flow, previousRunId, requestId, planDigest: plan.planDigest });
    return x.step(run, x.open());
  }
  const rejected = await replay("left", "initial");
  assert.equal(rejected.status, "failed");
  approved = true;
  const other = await replay("right", "other", rejected.rootRunId);
  assert.equal(other.status, "succeeded");
  x.candidate();
  assert.equal(x.sync().reason, "UNRESOLVED_EXCEPTIONS");
  assert.equal(x.kernel.checkpoints.list(scope)[0]!.exceptions[0]!.reason, "ADR_HUMAN_REJECTED");
  const corrected = await replay("left", "correct", rejected.rootRunId);
  assert.equal(corrected.status, "succeeded");
  assert.equal(x.sync().state.current.merge?.status, "pending");
});
