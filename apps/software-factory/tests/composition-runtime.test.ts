import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { FlowRuntime, type FlowRuntimeOptions } from "../src/compositions/runtime.js";
import type { FlowNode, FlowPlan, FlowResult } from "../src/compositions/types.js";
import { ScopeLockManager } from "../src/parallel/scope-locks.js";

const scope = { factoryId: "factory", projectId: "project" };
const target = "verify/tests";
const minute = 60_000;
const ok: FlowResult = { status: "succeeded", evidenceRef: "proof" };
const timeout: FlowResult = {
  status: "failed", evidenceRef: "timeout-log", exitCode: 124, processExited: true,
  issue: { code: "TOOL_TIMEOUT", owner: "qa", nextAction: "Check timeout." },
};

function leaf(nodePath: string, opts: Partial<FlowNode> = {}): FlowNode {
  return {
    nodePath, op: "check", needs: [], with: {}, required: true, outputs: {},
    definitionRef: "project/test@1", ...opts,
  };
}

function fixture(t: TestContext, nodes = [leaf(target)]) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-test-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const runsDir = path.join(homeDir, "runs");
  const plan: FlowPlan = {
    request: { ...scope, goal: "verify", requirementId: "r", ref: "project/test@1" },
    resolvedDefinitions: {}, planDigest: "frozen", policyDigest: "policy", nodes, outputs: {}, gaps: [],
  };
  const clock = { now: Date.UTC(2026, 1, 1) };
  const options: FlowRuntimeOptions = {
    runsDir, homeDir, now: () => clock.now, probe: () => ({ inputDigest: "same" }), execute: async () => ok,
  };
  const start = { plan, requestId: "start", maxActiveMs: 25 * minute };
  const runtime = new FlowRuntime(options);
  const restart = () => new FlowRuntime(options);
  return { runtime, restart, options, start, clock, runsDir };
}

test("reads are pure, snapshot is immutable, request keys and lookups are scoped", t => {
  const { runtime, restart, start, runsDir } = fixture(t);
  assert.deepEqual(runtime.listRuns(scope), []);
  assert.equal(fs.existsSync(runsDir), false);
  const run = runtime.start(start);
  assert.deepEqual(restart().start(start), run);
  assert.throws(() => runtime.start({ ...start, maxActiveMs: 100 }), { code: "REQUEST_CONFLICT" });
  assert.throws(() => runtime.getRun({ ...run, projectId: "second" }), { code: "RUN_NOT_FOUND" });
  assert.throws(() => runtime.getRun({ ...run, rootRunId: ".." }), { code: "RUN_NOT_FOUND" });
  start.plan.nodes.length = 0;
  assert.equal(restart().getRun(run).plan.nodes.length, 1);
  fs.writeFileSync(path.join(runsDir, ".compositions", run.rootRunId, "plan.json"), JSON.stringify(start.plan));
  assert.throws(() => runtime.getRun(run), { code: "INVALID_SNAPSHOT" });
});

test("approval wait is free, a signal cannot grant it, and one branch can continue across restart", async t => {
  const { runtime, restart, start, clock, options } = fixture(t, [leaf(target), leaf("other")]);
  let approved = false;
  const calls: string[] = [];
  options.probe = (_, node) => ({
    inputDigest: "same",
    gap: node.nodePath === target && !approved ? { status: "waiting_approval", issue: {
      code: "APPROVAL_REQUIRED", owner: "reviewer", nextAction: "Review.",
    } } : undefined,
  });
  options.execute = async (_, n) => { calls.push(n.nodePath); clock.now += minute; return ok; };
  const run = runtime.start(start);
  const waiting = await runtime.step(run);
  assert.equal(waiting.status, "waiting_approval");
  const event = { ...waiting, nodePath: target, eventId: "notify" };
  const notified = restart().signal(event);
  assert.equal(notified.status, "waiting_approval");
  assert.deepEqual(restart().signal(event), notified);
  assert.throws(() => runtime.signal({ ...event, nodePath: "other" }), { code: "REQUEST_CONFLICT" });
  assert.throws(() => runtime.signal({ ...event, eventId: "late" }), { code: "REVISION_CONFLICT" });
  clock.now += 30 * minute;
  approved = true;
  const resume = { ...notified, requestId: "resume" };
  const ready = restart().resume(resume);
  assert.deepEqual(runtime.resume(resume), ready);
  await Promise.all([runtime.step(run), restart().step(run)]);
  const done = runtime.getRun(run);
  assert.equal(done.status, "succeeded");
  assert.equal(done.activeMs, 2 * minute);
  assert.deepEqual(calls, ["other", target]);
  assert.deepEqual(done.outcomes, { local: "verified", delivery: "not_requested", live: "unknown" });
});

test("an expired deadline and actual budget exhaustion stop execution", async t => {
  const { runtime, start, clock, options } = fixture(t);
  const paused = runtime.start({ ...start, deadlineAt: new Date(clock.now + minute).toISOString() });
  clock.now += 30 * minute;
  assert.equal((await runtime.step(paused)).nodes[0]?.issue?.code, "DEADLINE_EXPIRED");
  options.execute = async () => { clock.now += 100; return ok; };
  const short = runtime.start({ ...start, requestId: "short", maxActiveMs: 99 });
  assert.equal((await runtime.step(short)).nodes[0]?.issue?.code, "BUDGET_EXHAUSTED");
  assert.throws(() => runtime.previewRetry({ ...short, nodePath: target }), { code: "NOT_RETRYABLE" });
});

test("failure chain, first receipt and retry scope survive restart without rerunning valid siblings", async t => {
  const { runtime, restart, start, options } = fixture(t, [
    leaf(target), leaf("lint"), leaf("report", { op: "join", needs: [target, "lint"] }),
    leaf("deliver", { op: "join", needs: ["report"] }),
  ]);
  let version = "v1";
  options.probe = () => ({ inputDigest: version });
  options.execute = async (_, n) => n.nodePath === target ? timeout : ok;
  const run = runtime.start(start);
  await runtime.step(run);
  const failed = await restart().step(run);
  assert.equal(failed.status, "failed");
  const issue = runtime.explain({ ...run, nodePath: "deliver" }).issues[0]!;
  assert.equal(issue.code, "TOOL_TIMEOUT");
  assert.equal(issue.firstEvidenceRef, "timeout-log");
  assert.deepEqual(issue.blockedNodes, ["report", "deliver"]);
  const preview = runtime.previewRetry({ ...run, nodePath: target });
  assert.deepEqual(preview.redo, [target]);
  assert.deepEqual(preview.keep, ["lint"]);
  assert.deepEqual(preview.blocked, ["report", "deliver"]);
  assert.deepEqual(runtime.getRun(run), failed);
  const input = { ...scope, ...preview, requestId: "retry" };
  version = "v2";
  assert.throws(() => runtime.retry(input), { code: "RETRY_CHANGED" });
  version = "v1";
  const ready = restart().retry(input);
  assert.deepEqual(runtime.retry(input), ready);
  assert.throws(() => runtime.retry({ ...input, requestId: "again" }), { code: "REVISION_CONFLICT" });
  options.execute = async () => ok;
  await runtime.step(run);
  await runtime.step(run);
  const done = await runtime.step(run);
  assert.equal(done.status, "succeeded");
  assert.deepEqual(done.nodes.map(n => n.attempts.length), [2, 1, 1, 1]);
  assert.equal(done.nodes[0]?.attempts[0]?.exitCode, 124);
});

test("re-observation uses one attempt, and output changes invalidate only consumers", async t => {
  const { runtime, restart, options, clock, start } = fixture(t, [
    leaf("origin", { op: "observe", outputs: { artifact: "Artifact" } }),
    leaf("verify", { needs: ["origin"], with: { source: "origin.artifact" } }),
    leaf("independent", { needs: ["origin"] }),
  ]);
  let version = "1";
  let output = "A";
  let samples = 0;
  options.probe = (_, n) => ({ inputDigest: n.nodePath === "origin" ? version : "other" });
  options.execute = async (_, n) => n.nodePath !== "origin" ? ok :
    ++samples === 1 ? { status: "waiting_input", evidenceRef: "initial" } : { ...ok, outputs: { artifact: output } };
  const run = runtime.start(start);
  await runtime.step(run);
  await restart().step(run);
  assert.equal(samples, 1);
  clock.now += 31_000;
  await restart().step(run);
  await runtime.step(run);
  const first = await runtime.step(run);
  assert.equal(first.status, "succeeded");
  assert.deepEqual(first.nodes.map(n => n.attempts.length), [1, 1, 1]);
  assert.deepEqual(first.nodes[0]?.attempts[0]?.observations, [{
    evidenceRef: "initial", observedAt: new Date(clock.now - 31_000).toISOString(), leaseEpoch: 1,
  }]);
  version = "2";
  assert.equal((await restart().step(run)).status, "succeeded");
  version = "3";
  output = "B";
  assert.equal((await restart().step(run)).status, "ready");
  const done = await runtime.step(run);
  assert.deepEqual(done.nodes.map(n => n.attempts.length), [3, 2, 1]);
});

test("cross-root resource ownership survives a paused process and late results cannot publish", async t => {
  const { restart, options, start, clock } = fixture(t);
  options.leaseMs = 1_000;
  options.probe = () => ({ inputDigest: "v", resourceKey: "shared" });
  let release!: (r: FlowResult) => void;
  let calls = 0;
  options.execute = async () => { calls++; return new Promise(resolve => { release = resolve; }); };
  const runtime = restart();
  const first = runtime.start(start);
  const second = runtime.start({ ...start, requestId: "second" });
  const work = runtime.step(first);
  assert.equal((await restart().step(first)).status, "running");
  clock.now += 2_000;
  assert.equal((await restart().step(second)).status, "ready");
  assert.equal(calls, 1);
  const manager = new ScopeLockManager(options.homeDir);
  const newer = { key: "shared", ownerRunId: "new-owner", taskId: "new", nowMs: clock.now };
  assert.equal(manager.acquireScopeLock(newer).acquired, true);
  release(ok);
  const denied = await work;
  assert.equal(denied.nodes[0]?.issue?.code, "LEASE_LOST");
  assert.equal(denied.nodes[0]?.attempts[0]?.evidenceRef, undefined);
  assert.equal(manager.renewScopeLock(newer).renewed, true);
  manager.releaseScopeLock(newer);
  options.execute = async () => ok;
  assert.equal((await runtime.step(second)).status, "succeeded");
});

test("unknown execution blocks re-entry and other roots until host confirms exit", async t => {
  const { runtime, restart, options, start } = fixture(t);
  let previousExited = false;
  options.probe = () => ({ inputDigest: "v", previousExited });
  options.execute = async () => { throw new Error("executor disconnected"); };
  const run = runtime.start(start);
  const unknown = await runtime.step(run);
  assert.equal(unknown.status, "reconciling");
  assert.throws(() => runtime.previewRetry({ ...run, nodePath: target }), { code: "NOT_RETRYABLE" });
  const other = runtime.start({ ...start, requestId: "other" });
  assert.equal((await restart().step(other)).status, "ready");
  previousExited = true;
  assert.equal(restart().resume({ ...unknown, requestId: "confirmed" }).status, "failed");
  options.execute = async () => ok;
  assert.equal((await restart().step(other)).status, "succeeded");
});

test("cancellation is idempotent and a running leaf cannot override it", async t => {
  const { runtime, restart, options, start } = fixture(t);
  let complete!: (result: FlowResult) => void;
  options.execute = () => new Promise(resolve => { complete = resolve; });
  const run = runtime.start(start);
  const work = runtime.step(run);
  const cancel = { ...restart().getRun(run), requestId: "cancel" };
  runtime.cancel(cancel);
  complete(ok);
  const done = await work;
  assert.equal(done.status, "cancelled");
  assert.deepEqual(restart().cancel(cancel), done);
  assert.equal((await runtime.step(run)).status, "cancelled");
});

test("heartbeat renews both leases and root budget counts overlapping execution only once", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { restart, options, start, clock } = fixture(t, [leaf("one"), leaf("two")]);
  options.leaseMs = 3_000;
  options.probe = (_, n) => ({ inputDigest: "v", resourceKey: n.nodePath });
  const exits: Array<(result: FlowResult) => void> = [];
  options.execute = () => new Promise(resolve => exits.push(resolve));
  const runtime = restart();
  const run = runtime.start(start);
  const first = runtime.step(run);
  const tick = () => { clock.now += 1_000; t.mock.timers.tick(1_000); };
  tick();
  const second = restart().step(run);
  for (let i = 0; i < 4; i++) tick();
  const manager = new ScopeLockManager(options.homeDir);
  assert.equal(manager.listActiveLocks(clock.now).length, 2);
  exits[0]!(ok);
  await first;
  tick();
  exits[1]!(ok);
  const done = await second;
  assert.equal(done.status, "succeeded");
  assert.equal(done.activeMs, 6_000);
  assert.deepEqual(done.nodes.map(n => n.attempts[0]?.activeMs), [5_000, 5_000]);
  assert.equal(manager.listActiveLocks(clock.now).length, 0);
});

test("approval rejection is final for this run and keeps its evidence through restarts", async t => {
  const { runtime, restart, options, start } = fixture(t);
  options.probe = () => ({ inputDigest: "v", gap: {
    status: "failed", evidenceRef: "review",
    issue: { code: "APPROVAL_REJECTED", owner: "approver", nextAction: "Replan." },
  } });
  const run = runtime.start(start);
  options.probe = () => ({ inputDigest: "v" });
  const resumed = restart().resume({ ...run, requestId: "resume" });
  assert.equal(resumed.status, "failed");
  assert.equal(runtime.explain(run).issues[0]?.firstEvidenceRef, "review");
  assert.equal((await runtime.step(run)).nodes[0]?.attempts.length, 0);
});

test("factory scan skips a corrupt snapshot and attempt traces omit opaque inputs and outputs", async t => {
  const { runtime, restart, options, start, runsDir } = fixture(t, [leaf("host", {
    op: "observe", with: { request: "input.input" }, outputs: { artifact: "Artifact" },
  })]);
  start.plan.request.inputs = { input: "private-input" };
  options.execute = async () => ({ ...ok, outputs: { artifact: "private-output" } });
  const damaged = runtime.start(start);
  const run = runtime.start({ ...start, requestId: "healthy" });
  fs.writeFileSync(path.join(runsDir, ".compositions", damaged.rootRunId, "state.json"), "{");
  assert.throws(() => runtime.getRun(damaged), { code: "INVALID_SNAPSHOT" });
  assert.deepEqual(runtime.listRuns(scope), [run]);
  await runtime.step(run);
  const { trace } = runtime.explain(run);
  assert.equal(trace.length, 1);
  assert.equal(trace[0]?.status, "succeeded");
  assert.doesNotMatch(JSON.stringify(trace), /private-/);
  assert.deepEqual(restart().explain(run).trace, trace);
});

test("a crashed process leaves a durable claim, host readback unlocks only its exact attempt", async t => {
  const { runtime, restart, options, start, runsDir } = fixture(t);
  const run = runtime.start(start);
  const moduleUrl = new URL("../src/compositions/runtime.js", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import { FlowRuntime } from ${JSON.stringify(moduleUrl)};
    const runtime = new FlowRuntime({
      runsDir: ${JSON.stringify(runsDir)}, homeDir: ${JSON.stringify(options.homeDir)},
      now: () => ${options.now!()},
      probe: () => ({ inputDigest: "same" }),
      execute: async () => process.exit(71),
    });
    await runtime.step(${JSON.stringify({ ...scope, rootRunId: run.rootRunId })});
  `], {
    windowsHide: true, encoding: "utf8", timeout: 10_000, cwd: options.homeDir,
    env: { HOME: options.homeDir, SF_HOME: options.homeDir, SystemRoot: process.env.SystemRoot },
  });
  assert.equal(child.status, 71, child.stderr);
  const lost = await restart().step(run);
  assert.equal(lost.status, "reconciling");
  assert.equal(lost.nodes[0]?.attempts.length, 1);
  options.probe = () => ({ inputDigest: "same", previousExited: true });
  runtime.resume({ ...lost, requestId: "confirm" });
  const preview = runtime.previewRetry({ ...run, nodePath: target });
  runtime.retry({ ...scope, ...preview, requestId: "retry" });
  const done = await restart().step(run);
  assert.equal(done.status, "succeeded");
  assert.deepEqual(done.nodes[0]?.attempts.map(a => a.leaseEpoch), [1, 2]);
});

test("timeout without a confirmed exit and a successful command with live children both require readback", async t => {
  for (const receipt of [{ ...timeout, processExited: undefined }, { ...ok, processExited: false }]) {
    const { runtime, options, start, restart } = fixture(t);
    options.execute = async () => receipt;
    const run = runtime.start(start);
    const uncertain = await runtime.step(run);
    assert.equal(uncertain.status, "reconciling");
    assert.equal(uncertain.nodes[0]?.attempts[0]?.exitCode, receipt.exitCode);
    assert.equal(runtime.explain(run).issues[0]?.firstEvidenceRef, receipt.evidenceRef);
    assert.throws(() => runtime.previewRetry({ ...run, nodePath: target }), { code: "NOT_RETRYABLE" });
    options.probe = () => ({ inputDigest: "same", previousExited: true });
    const confirmed = restart().resume({ ...uncertain, requestId: "confirm" });
    assert.equal(confirmed.status, "failed");
    assert.deepEqual(restart().previewRetry({ ...run, nodePath: target }).redo, [target]);
  }
});

test("resuming a later approval gap cannot retry a failure or change an accepted retry's input", async t => {
  const { runtime, start, options, restart } = fixture(t);
  let approved = true;
  let version = "original";
  options.probe = () => ({
    inputDigest: version, gap: approved ? undefined : {
      status: "waiting_approval", issue: { code: "APPROVAL_REQUIRED", owner: "qa", nextAction: "Confirm." },
    },
  });
  options.execute = async () => timeout;
  const run = runtime.start(start);
  await runtime.step(run);
  approved = false;
  const waiting = await runtime.step(run);
  assert.equal(waiting.status, "waiting_approval");
  approved = true;
  const resumed = restart().resume({ ...waiting, requestId: "resume" });
  assert.equal(resumed.status, "failed");
  const preview = runtime.previewRetry({ ...run, nodePath: target });
  runtime.retry({ ...scope, ...preview, requestId: "retry" });
  version = "changed";
  const rejected = await runtime.step(run);
  assert.equal(rejected.status, "failed");
  assert.equal(rejected.nodes[0]?.attempts.length, 1);
  const fresh = runtime.previewRetry({ ...run, nodePath: target });
  runtime.retry({ ...scope, ...fresh, requestId: "retry-new" });
  approved = false;
  assert.equal((await runtime.step(run)).status, "waiting_approval");
  approved = true;
  options.execute = async () => ok;
  assert.equal((await restart().step(run)).status, "succeeded");
});

test("budget abort cannot turn an unconfirmed exit into a retryable failure", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { options, start, clock, restart } = fixture(t);
  const runtime = restart();
  let claims = 0;
  options.execute = (_, __, signal) => new Promise<FlowResult>(resolve => {
    signal.addEventListener("abort", () => resolve({ ...timeout, processExited: undefined }), { once: true });
  });
  const run = runtime.start({ ...start, maxActiveMs: 1_000 });
  const work = runtime.step(run, () => claims++);
  assert.equal(claims, 1);
  clock.now += 1_000;
  t.mock.timers.tick(1_000);
  const result = await work;
  assert.equal(result.status, "reconciling");
  assert.equal(result.nodes[0]?.attempts[0]?.evidenceRef, "timeout-log");
  await runtime.step(run, () => claims++);
  assert.equal(claims, 1);
  assert.throws(() => runtime.previewRetry({ ...run, nodePath: target }), { code: "NOT_RETRYABLE" });
  options.probe = () => ({ inputDigest: "same", previousExited: true });
  assert.equal((await restart().step(run)).nodes[0]?.issue?.code, "BUDGET_EXHAUSTED");
});

test("optional observations skip only with frozen evidence and allow ordering edges without occupying a slot", async t => {
  const optional = leaf("extra", {
    op: "observe", required: false, condition: { input: "flag", equals: "true", decision: "not_applicable" },
  });
  const { runtime, restart, options, start } = fixture(t, [optional, leaf(target, { needs: ["extra"] })]);
  start.plan.request.inputs = { flag: "false" };
  options.probe = (_, node) => {
    assert.notEqual(node.nodePath, optional.nodePath);
    return { inputDigest: "v" };
  };
  options.execute = async () => timeout;
  const run = runtime.start(start);
  assert.equal(run.nodes[0]?.status, "skipped");
  assert.match(run.nodes[0]?.skipReason ?? "", /flag/);
  const claims: string[] = [];
  await restart().step(run, n => claims.push(n.nodePath));
  assert.deepEqual(claims, [target]);
  const preview = runtime.previewRetry({ ...run, nodePath: target });
  assert.deepEqual(preview.keep, ["extra"]);
  runtime.retry({ ...scope, ...preview, requestId: "redo" });
  options.execute = async () => ok;
  const done = await restart().step(run);
  assert.equal(done.status, "succeeded");
  assert.equal(done.nodes[0]?.attempts.length, 0);
  assert.equal(done.nodes[0]?.status, "skipped");
  for (const overrides of [{ required: true }, { op: "check" as const }]) {
    assert.throws(() => runtime.start({
      ...start, requestId: "forged", plan: { ...start.plan, nodes: [{ ...optional, ...overrides }] },
    }), { code: "INVALID_CONDITION" });
  }
  assert.throws(() => runtime.start({ ...start, requestId: "consumer", plan: {
    ...start.plan, nodes: [optional, leaf("use", { needs: ["extra"], with: { proof: "extra.out" } })],
  } }), { code: "INVALID_CONDITION" });
});

test("a missing condition remains waiting through notifications while an affirmative condition executes", async t => {
  const { runtime, restart, start } = fixture(t, [leaf("conditional", {
    op: "observe", condition: { input: "flag", equals: "true", decision: "waiting" },
  })]);
  const run = runtime.start(start);
  assert.equal(run.status, "waiting_input");
  const signalled = restart().signal({ ...run, nodePath: "conditional", eventId: "update" });
  const waiting = await runtime.step(signalled, () => assert.fail("waiting node claimed a slot"));
  assert.equal(waiting.status, "waiting_input");
  assert.equal(waiting.nodes[0]?.attempts.length, 0);
  start.plan.request.inputs = { flag: "true" };
  start.plan.nodes[0]!.condition!.decision = "apply";
  const selected = runtime.start({ ...start, requestId: "selected", previousRunId: run.rootRunId });
  assert.equal((await restart().step(selected)).status, "succeeded");
});

test("only trusted decisions, applied retries and cancellation count once across restarts", async t => {
  const { runtime, restart, start, options } = fixture(t, [leaf("lint"), leaf(target)]);
  let proof = "first-approval";
  options.probe = () => ({ inputDigest: "v", approval: { decision: "approved", evidenceRef: proof } });
  const run = runtime.start(start);
  assert.equal(run.interventionCount, 1);
  assert.equal((await restart().step(run)).interventionCount, 1);
  options.execute = async () => timeout;
  const failed = await runtime.step(run);
  const preview = runtime.previewRetry({ ...failed, nodePath: target });
  assert.equal(restart().getRun(run).interventionCount, 1);
  proof = "second-approval";
  assert.throws(() => runtime.retry({ ...scope, ...preview, requestId: "stale" }), { code: "RETRY_CHANGED" });
  assert.deepEqual(restart().getRun(run), failed);
  const refreshed = runtime.resume({ ...failed, requestId: "refresh" });
  assert.equal(refreshed.interventionCount, 2);
  const retry = { ...scope, ...runtime.previewRetry({ ...run, nodePath: target }), requestId: "retry" };
  const ready = restart().retry(retry);
  assert.equal(ready.interventionCount, 3);
  assert.deepEqual(runtime.retry(retry), ready);
  const cancel = { ...ready, requestId: "cancel" };
  const cancelled = restart().cancel(cancel);
  assert.equal(cancelled.interventionCount, 4);
  assert.deepEqual(runtime.cancel(cancel), cancelled);
  assert.equal(runtime.cancel({ ...cancelled, requestId: "another" }).interventionCount, 4);
  options.probe = () => ({ inputDigest: "v", approval: { decision: "rejected", evidenceRef: "reject" }, gap: {
    status: "failed", issue: { code: "APPROVAL_REJECTED", owner: "approver", nextAction: "Replan." },
  } });
  const rejected = restart().start({ ...start, requestId: "rejected" });
  assert.equal(rejected.interventionCount, 1);
  assert.equal((await runtime.step(rejected)).interventionCount, 1);
});

test("a duplicated observation event after restart cannot invalidate fresh evidence twice", async t => {
  const { runtime, restart, start, options } = fixture(t, [leaf("read", { op: "observe" })]);
  let calls = 0;
  options.execute = async () => ({ ...ok, evidenceRef: "sample-" + ++calls });
  const run = runtime.start(start);
  const done = await runtime.step(run);
  const event = { ...done, nodePath: "read", eventId: "refresh" };
  assert.equal(runtime.signal(event).status, "ready");
  const fresh = await restart().step(run);
  assert.equal(fresh.nodes[0]?.attempts[1]?.evidenceRef, "sample-2");
  assert.deepEqual(restart().signal(event), fresh);
  assert.deepEqual(await runtime.step(run), fresh);
  assert.equal(fresh.interventionCount, 0);
  assert.equal(calls, 2);
});
