import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { createFactoryKernel, createRemoteFactoryClient, AutonomousScheduler } from "../src/kernel/index.js";
import { startFactoryServer } from "../src/server/index.js";
import { handleMcpJsonRpc } from "../src/mcp/handler.js";
import { loadRunState, saveRunState } from "../src/engine/gate.js";
import { resourceLockPath, reserveResource } from "../src/engine/execution-nodes.js";
import { recordTrace, readTrace } from "../src/trace/store.js";
import { writeRunHeartbeat } from "../src/runtime/watchdog.js";
import { upsertWorkspaceRecord } from "../src/state/workspace-ledger.js";
import { digest } from "../src/state/actions.js";

function fixture(t: TestContext, mode?: "inspect" | "startup") {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-lost-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(homeDir, "repo");
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true }).trim();
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base");
  const baseSha = git("rev-parse", "HEAD");
  const role = { primary: "mock" };
  const configPath = path.join(homeDir, "factory.json");
  fs.writeFileSync(configPath, JSON.stringify({
    apiVersion: "software-factory/v1", kind: "FactoryConfig", metadata: { name: "sample" },
    runtime: { silentExecMode: "node-hidden", runsDir: "./runs", recoveryMode: mode },
    providers: { mock: { kind: "mock" } }, roles: { planner: role, builder: role, reviewer: role },
  }));
  const specPath = path.join(homeDir, "order.json");
  fs.writeFileSync(specPath, JSON.stringify({
    apiVersion: "software-factory/v1", kind: "WorkOrder", metadata: { id: "task", title: "Check", riskLevel: "yellow" },
    target: { repo, baseBranch: "main" }, intent: { goal: "Check", requirements: ["Check"] },
    scope: { allowedPaths: ["src/**"] }, gates: {},
  }));
  const open = () => createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
  const kernel = open();
  const { id: factoryId, runsDir } = kernel.factories.register({ configPath });
  const seed = (runId: string, partial: object = {}) => {
    const dir = path.join(runsDir, runId);
    fs.mkdirSync(dir, { recursive: true });
    const startedAt = new Date().toISOString();
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({
      apiVersion: "software-factory/v1", kind: "RunState", runId, factoryId, specId: "task", specPath, configPath,
      startedAt, updatedAt: startedAt, targetRepo: repo, baseSha, baseBranch: "main", status: "running", currentStage: "plan",
      worktreePath: path.join(dir, "worktree"), worktreeBranch: "factory/" + runId, worktreeCreated: false, plan: null,
      approved: false, repairRound: 0, builderRouteIndex: 0, consecutiveSameCauseFailures: 0, lastFailureFingerprint: null,
      lastChecks: [], lastReview: null, nodes: [], providersUsed: [], warnings: [], error: null, commitSha: null, ...partial,
    }));
    const claim = new URL("../src/trace/runtime.js", import.meta.url);
    const pid = Number(execFileSync(process.execPath, ["--input-type=module", "-e",
      `import {claimTraceOwner} from "${claim}"; claimTraceOwner(process.argv[1]); console.log(process.pid)`, dir],
    { windowsHide: true, encoding: "utf8" }));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    recordTrace(dir, { kind: "run", type: "run.created", spanId: "run", status: "running", source: "engine" });
    return { dir, owner: path.join(dir, "trace-owner.json"), pid };
  };
  const inspect = (id: string) => kernel.recovery.reconcileRun(id, factoryId);
  const apply = (id: string, snapshot?: string) => open().recovery.reconcileRun(id, factoryId, { dryRun: false, expectedSnapshot: snapshot });
  return { homeDir, seed, inspect, apply, kernel, open, factoryId, git, specPath };
}

function files(dir: string) {
  return fs.readdirSync(dir, { recursive: true, encoding: "utf8" }).sort().map(f => {
    const p = path.join(dir, f);
    return [f, fs.lstatSync(p).isFile() ? digest(fs.readFileSync(p)) : null];
  });
}

test("real owner exit: preflight and startup are read-only, exactly one confirmed takeover, explicit resume keeps yellow gate", async t => {
  const { seed, kernel, factoryId, inspect, apply } = fixture(t);
  const { dir } = seed("lost");
  const before = files(dir);
  const plan = await inspect("lost");
  assert.equal(plan.canApply, true, plan.reason);
  assert.equal(plan.proposedStatus, "waiting_inputs");
  assert.equal(plan.newStatus, "running");
  assert.equal(plan.applied, false);
  assert.equal((await kernel.recovery.reconcileAll()).safeAutoResume[0]?.applied, false);
  assert.deepEqual(files(dir), before);
  await assert.rejects(apply("lost"), /snapshot required/);
  const attempts = await Promise.allSettled([apply("lost", plan.snapshotDigest), apply("lost", plan.snapshotDigest)]);
  assert.equal(attempts.filter(r => r.status === "fulfilled" && r.value.applied).length, 1);
  assert.equal(attempts.filter(r => r.status === "rejected").length, 1);
  const after = files(dir);
  await assert.rejects(apply("lost", plan.snapshotDigest), /Stale/);
  assert.deepEqual(files(dir), after);
  assert.equal(loadRunState(dir).wait?.reason, "recovery");
  assert.equal(readTrace(dir).events.filter(e => e.source === "recovery").length, 1);
  const tick = await new AutonomousScheduler({ kernel }).tickOnce();
  assert.equal(tick.dispatched.length, 0);
  const resumed = await kernel.sessions.resume("lost", { factoryId });
  assert.equal(resumed.status, "paused_for_approval", resumed.receipt?.nextAction);
  assert.equal(resumed.receipt?.wait?.reason, "yellow_gate_approval");
  assert(!fs.existsSync(resumed.receipt!.workspace.worktreePath));
});

test("owner changes, a heartbeat, event, plan, base or state version invalidate confirmation without touching evidence", async t => {
  const { seed, inspect, apply, git, kernel, factoryId } = fixture(t);
  for (const change of ["nonce", "pid", "heartbeat", "trace", "state", "plan", "progress", "base"]) {
    const { dir, owner, pid } = seed(change);
    const plan = await inspect(change);
    if (change === "nonce" || change === "pid") fs.writeFileSync(owner, JSON.stringify({
      pid: change === "pid" ? process.pid : pid, nonce: randomUUID(),
    }));
    if (change === "heartbeat") writeRunHeartbeat(dir, { pid });
    if (change === "trace") recordTrace(dir, { kind: "stage", type: "stage.started", spanId: "stage:1", status: "running" });
    if (change === "state") saveRunState(dir, { ...loadRunState(dir), currentStage: "build" });
    if (change === "plan") fs.writeFileSync(path.join(dir, "plan.json"), "{}");
    if (change === "progress") fs.writeFileSync(path.join(dir, "events.jsonl"), '{"seq":1}\n');
    if (change === "base") git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "move");
    const before = files(dir);
    await assert.rejects(apply(change, plan.snapshotDigest), /Stale/);
    assert.deepEqual(files(dir), before);
  }
  const { dir, pid } = seed("during");
  const before = await inspect("during");
  await assert.rejects(kernel.recovery.reconcileRun("during", factoryId, {
    dryRun: false, expectedSnapshot: before.snapshotDigest, now: () => { writeRunHeartbeat(dir, { pid }); return new Date(); },
  }), /Stale/);
  assert.equal(loadRunState(dir).status, "running");
  assert(!fs.existsSync(path.join(dir, "receipt.json")));
});

test("missing, corrupt, silent or reused owners and unconfirmed effects keep every scheduling slot", async t => {
  const { seed, inspect, apply, kernel, homeDir, factoryId } = fixture(t);
  for (const kind of ["missing", "malformed", "live", "reuse", "child", "remote", "host", "effects", "lease", "pool", "dispatch"]) {
    const { dir, owner, pid } = seed(kind, kind === "lease" ? { resourceId: "slot" } : {});
    if (kind === "missing") fs.unlinkSync(owner);
    if (kind === "malformed") fs.writeFileSync(owner, "{}");
    if (kind === "live" || kind === "reuse") {
      fs.writeFileSync(owner, JSON.stringify({ pid: process.pid, nonce: randomUUID() }));
      writeRunHeartbeat(dir, { pid: process.pid, updatedAt: new Date(0).toISOString() });
      if (kind === "reuse") fs.utimesSync(owner, new Date(0), new Date(0));
    }
    if (["child", "remote", "host"].includes(kind)) {
      recordTrace(dir, { kind: "tool", spanId: "tool:open", parentSpanId: "run", type: "tool.started",
        source: kind === "host" ? "host" : "adapter", status: "running", tool: kind === "remote" ? "aether.message.stream" : "cli-agent" });
    }
    if (kind === "dispatch") recordTrace(dir, { kind: "dispatch", type: "dispatch.sent", status: "passed", spanId: "dispatch:1" });
    if (kind === "effects") fs.writeFileSync(path.join(dir, "side-effects.json"), JSON.stringify([
      { runId: kind, factoryId, kind: "external_action" },
    ]));
    if (kind === "lease") {
      const lock = resourceLockPath(homeDir, "slot");
      fs.mkdirSync(path.dirname(lock), { recursive: true });
      fs.writeFileSync(lock, pid + "-" + randomUUID());
      assert.equal(reserveResource(homeDir, ["slot"]), undefined);
      assert(fs.existsSync(lock));
    }
    if (kind === "pool") assert(kernel.pool.acquireLease({ key: "provider", factoryId, runId: kind }).acquired);
    const before = files(dir);
    const result = await inspect(kind);
    assert.equal(result.canApply, false, kind);
    if (kind === "live") assert.equal(result.classification, "skipped_live");
    else {
      assert(result.holds.length, kind);
      await assert.rejects(apply(kind, result.snapshotDigest), /Unconfirmed/);
    }
    assert.deepEqual(files(dir), before);
  }
  const tick = await new AutonomousScheduler({ kernel }).tickOnce();
  assert.equal(tick.activeCount, 1);
  assert.equal(tick.heldCount, 10);
  assert.equal(tick.runningCount, 11);
  assert.equal(tick.dispatched.length, 0);
  assert.equal(kernel.pool.getSnapshot().activeLeases.length, 1);
  assert.equal(kernel.traces.diagnose("dispatch", { factoryId }).failureMode, "crash_unconfirmed");
});

test("inspection-only policy disables both explicit and startup writes", async t => {
  const { kernel, seed, inspect, apply } = fixture(t, "inspect");
  const { dir } = seed("readonly");
  const before = files(dir);
  const plan = await inspect("readonly");
  assert(plan.holds.includes("writes_disabled"));
  await assert.rejects(apply("readonly", plan.snapshotDigest), /Unconfirmed/);
  await kernel.recovery.reconcileAll({ dryRun: false });
  assert.deepEqual(files(dir), before);
});

test("CLI, HTTP, RemoteClient and MCP use the same recovery preflight and stale digest guard", async t => {
  const { kernel, seed, factoryId, homeDir } = fixture(t);
  const { dir } = seed("cross", { currentStage: "build" });
  const before = files(dir);
  const server = await startFactoryServer({ kernel, port: 0, writeDescriptor: false, enableAutonomy: false });
  t.after(() => server.close());
  const remote = createRemoteFactoryClient({ baseUrl: server.url, token: server.token });
  const call = (args: object) => handleMcpJsonRpc(kernel, { jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "sf_reconcile_run", arguments: { factoryId, sessionId: "cross", ...args } } });
  const cli = JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL("../src/cli.js", import.meta.url)),
    "session", "reconcile", "cross", "--factory", factoryId, "--home", homeDir], { windowsHide: true, encoding: "utf8" }));
  const host = await remote.recovery.reconcileRun("cross", factoryId);
  const rpc = await call({});
  assert.ifError(rpc?.error);
  assert.equal(cli.snapshotDigest, host.snapshotDigest);
  assert.equal((rpc!.result as { structuredContent: typeof host }).structuredContent.snapshotDigest, host.snapshotDigest);
  assert.equal(cli.proposedStatus, "failed_error");
  assert((await call({ dryRun: false }))?.error);
  const unauth = await fetch(server.url + "/api/v1/sessions/cross/reconcile", { method: "POST",
    body: JSON.stringify({ factoryId, dryRun: false, expectedSnapshot: host.snapshotDigest }) });
  assert.equal(unauth.status, 401);
  assert.deepEqual(files(dir), before);
  const outcome = await remote.recovery.reconcileRun("cross", factoryId, { dryRun: false, expectedSnapshot: host.snapshotDigest });
  assert.equal(outcome.newStatus, "failed_error");
  assert.equal(loadRunState(dir).status, "failed_error");
  assert((await call({ dryRun: false, expectedSnapshot: cli.snapshotDigest }))?.error);
  assert.equal(readTrace(dir).events.filter(e => e.type === "recovery.confirmed").length, 1);
  assert.equal(readTrace(dir).events.some(e => e.type === "dispatch.sent"), false);
});

test("only a current, independent host read can close an outstanding effect, never replay it or release a lease", async t => {
  const { homeDir, seed, inspect, factoryId, kernel } = fixture(t);
  const { dir } = seed("remote");
  recordTrace(dir, { kind: "tool", spanId: "tool:remote", parentSpanId: "run", type: "tool.started",
    source: "adapter", status: "running", tool: "aether.message.stream" });
  const unresolved = await inspect("remote");
  assert.deepEqual(unresolved.holds, ["remote_task_unconfirmed"]);
  const expiresAt = new Date(Date.now() + 120_000).toISOString();
  let proof = "wrong";
  let reads = 0;
  const host = createFactoryKernel({ homeDir, recoveryHost: {
    readSettlement: async request => {
      reads++;
      assert.equal(request.runId, "remote");
      assert.deepEqual(request.holds, unresolved.holds);
      return { settled: true, snapshotDigest: proof === "wrong" ? "" : request.snapshotDigest,
        evidenceRef: "recheck-1", expiresAt: proof === "expired" ? new Date(0).toISOString() : expiresAt };
    },
  } });
  const check = (expectedSnapshot?: string) => host.recovery.reconcileRun("remote", factoryId,
    expectedSnapshot ? { dryRun: false, expectedSnapshot } : undefined);
  const before = files(dir);
  assert.equal((await check()).canApply, false);
  proof = "valid";
  const plan = await check();
  assert.equal(plan.canApply, true);
  assert.equal(plan.proposedStatus, "failed_error");
  assert.equal(plan.report?.settlementRef, "recheck-1");
  proof = "expired";
  await assert.rejects(check(plan.snapshotDigest), /Stale/);
  assert.deepEqual(files(dir), before);
  proof = "valid";
  assert.equal((await check(plan.snapshotDigest)).applied, true);
  assert.equal(readTrace(dir).events.find(e => e.type === "recovery.confirmed")?.evidenceRefs?.[0], "recheck-1");
  assert.equal(readTrace(dir).events.some(e => e.kind === "dispatch"), false);
  assert.equal(loadRunState(dir).status, "failed_error");
  seed("leased");
  assert(kernel.pool.acquireLease({ factoryId, runId: "leased", key: "provider" }).acquired);
  assert.equal((await host.recovery.reconcileRun("leased", factoryId)).canApply, false);
  assert.equal(reads, 4);
});

test("running and partially recovered executions cannot be cancelled, pruned or re-dispatched via the queue", async t => {
  const { homeDir, seed, kernel, factoryId, specPath } = fixture(t);
  const { dir } = seed("held");
  const state = loadRunState(dir);
  upsertWorkspaceRecord(homeDir, { workspaceId: "ws", factoryId, runId: "held", specId: "task", ownerRoles: [],
    targetRepo: state.targetRepo, baseBranch: "main", worktreePath: state.worktreePath, worktreeBranch: "temp", status: "active" });
  const scheduler = new AutonomousScheduler({ kernel, maxConcurrentRuns: 8, listQueuedCandidates: () => [{ runId: "held", specPath }] });
  for (const partial of [false, true]) {
    if (partial) {
      fs.writeFileSync(path.join(dir, "recovery.pending.json"), "{}");
      saveRunState(dir, { ...state, status: "failed_error" });
    }
    const before = files(dir);
    assert.equal((await kernel.sessions.cancel("held", factoryId)).cancelled, false);
    await assert.rejects(kernel.sessions.clean("held", { factoryId }), /unconfirmed/);
    const cleanup = kernel.workspaces.prune({ factoryId, includeActive: true });
    assert.equal(cleanup.pruned.length, 0);
    assert.match(cleanup.skipped[0]!.reason, /unconfirmed/);
    const tick = await scheduler.tickOnce();
    assert.equal(tick.heldCount, 1);
    assert.equal(tick.dispatched.length, 0);
    assert.equal(tick.deferred[0]?.runId, "held");
    assert.deepEqual(files(dir), before);
  }
});

test("a new base during confirmation or malformed local evidence blocks recovery", async t => {
  const { kernel, seed, inspect, git, homeDir, factoryId } = fixture(t);
  const { dir } = seed("busy");
  const plan = await inspect("busy");
  await assert.rejects(kernel.recovery.reconcileRun("busy", factoryId, {
    dryRun: false, expectedSnapshot: plan.snapshotDigest, now: () => {
      git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "move");
      return new Date();
    },
  }), /Stale/);
  assert.equal(loadRunState(dir).status, "running");
  for (const file of ["progress.json", "signals.json", "side-effects.json", "heartbeat.json", "pool-runtime.json"]) {
    const p = path.join(file === "pool-runtime.json" ? homeDir : dir, file);
    fs.writeFileSync(p, "null");
    assert.equal((await inspect("busy")).canApply, false, file);
    fs.unlinkSync(p);
  }
  recordTrace(dir, { kind: "run", type: "run.passed", spanId: "run", source: "engine", status: "passed" });
  assert((await inspect("busy")).holds.includes("trace_unconfirmed"));
});

test("persisted native attempts prevent replay even before the dispatch trace is flushed", async t => {
  const { seed, inspect } = fixture(t);
  for (const state of ["submitted", "cancel_requested", "unconfirmed"]) {
    seed(state, { nativeAttempt: { providerId: "worker", round: 1, state, taskRef: "task:" + "a".repeat(64) } });
    const result = await inspect(state);
    assert.equal(result.canApply, false);
    assert.ok(result.holds.includes("remote_task_unconfirmed"));
  }
  seed("local", { nativeAttempt: { providerId: "worker", round: 1, state: "unconfirmed", sessionDigest: "b".repeat(64) } });
  assert.ok((await inspect("local")).holds.includes("child_unconfirmed"));
});
