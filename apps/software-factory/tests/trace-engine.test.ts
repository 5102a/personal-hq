import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { prepareResume, resumeRun, runWorkOrder } from "../src/engine/orchestrator.js";
import { claimTraceOwner } from "../src/trace/runtime.js";
import { projectTrace } from "../src/trace/project.js";
import { readTrace } from "../src/trace/store.js";

function fixture(t: TestContext, scenario: object = {}, riskLevel = "green") {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-trace-engine-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(homeDir, "repo");
  fs.mkdirSync(repo);
  function git(...args: string[]) {
    execFileSync("git", args, { cwd: repo, windowsHide: true, timeout: 15_000, stdio: "ignore" });
  }
  git("init", "-b", "main");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "start");
  function json(name: string, data: unknown) {
    const file = path.join(homeDir, name + ".json");
    fs.writeFileSync(file, JSON.stringify(data));
    return file;
  }
  const configPath = json("factory", {
    apiVersion: "software-factory/v1", kind: "FactoryConfig", metadata: { name: "sample" },
    runtime: { silentExecMode: "node-hidden", runsDir: "./runs", worktreesDir: "./trees" },
    providers: {
      first: { kind: "mock", scenarioPath: json("primary", scenario) },
      second: { kind: "mock", scenarioPath: json("standby", {
        builds: { default: { operations: [{ action: "write", path: "src/result.txt", content: "fallback" }] } },
      }) },
    },
    roles: {
      planner: { primary: "first" }, builder: { primary: "first", fallback: ["second"] },
      reviewer: { primary: "first" },
    },
  });
  const specPath = json("order", {
    apiVersion: "software-factory/v1", kind: "WorkOrder",
    metadata: { id: "task", title: "internal-title", riskLevel },
    target: { repo, baseBranch: "main" },
    intent: { goal: "private-goal", requirements: ["private-requirement"] },
    scope: { allowedPaths: ["src/**"] }, gates: {},
    limits: { maxRepairRounds: 1, escalateAfterSameCause: 1 },
  });
  function journal(runId: string) {
    const { events, coverage } = readTrace(path.join(homeDir, "runs", runId));
    assert.deepEqual(coverage.issues, []);
    assert.deepEqual(projectTrace(events).issues, []);
    assert.doesNotMatch(JSON.stringify(events), /private-|internal-title|result\.txt|sf-trace-engine-/);
    return events;
  }
  return { options: { homeDir, configPath, specPath }, journal };
}

test("a partial patch stops dispatch even with a configured fallback", async t => {
  const { options, journal } = fixture(t, { builds: { default: { operations: [
    { action: "write", path: "src/result.txt", content: "private-write" },
    { action: "replace", path: "src/missing.txt", target: "private-value", replacement: "new" },
  ] } } });
  const receipt = await runWorkOrder(options);
  assert.equal(receipt.status, "failed_error");
  assert.equal(fs.readFileSync(path.join(receipt.workspace.worktreePath, "src/result.txt"), "utf8"), "private-write");
  const events = journal(receipt.runId);
  assert.ok(!events.some(e => e.providerId === "second"));
  const blocked = events.find(e => e.type === "dispatch.blocked");
  assert.equal(blocked?.reason, "effects_unconfirmed");
  const attempt = events.find(e => e.type === "agent.unknown");
  assert.equal(attempt?.reason, "patch_unconfirmed");
  assert.ok(attempt && blocked?.links?.includes(attempt.spanId));
  assert.ok(events.some(e => e.parentSpanId === attempt.spanId && blocked.evidenceRefs?.includes(e.spanId)));
  assert.equal(events.at(-1)?.status, "failed");
});

test("an invalid review stops before fallback, repair and commit", async t => {
  const { options, journal } = fixture(t, { builds: { default: {
    operations: [{ action: "write", path: "src/result.txt", content: "private-write" }],
  } } });
  const config = JSON.parse(fs.readFileSync(options.configPath, "utf8"));
  config.runtime.commitMode = "commit";
  config.providers.invalid = { kind: "cli-agent", command: process.execPath,
    args: ["-e", 'console.log(JSON.stringify({approved:"false",summary:"private-review",blockers:[],suggestions:[]}))'] };
  config.roles.reviewer = { primary: "invalid", fallback: ["second"] };
  fs.writeFileSync(options.configPath, JSON.stringify(config));
  const receipt = await runWorkOrder(options);
  const events = journal(receipt.runId);
  assert.equal(receipt.status, "failed_error");
  assert.equal(events.at(-1)?.reason, "review_invalid_decision");
  assert.ok(events.some(e => e.type === "dispatch.blocked" && e.reason === "effects_unconfirmed"));
  assert.equal(events.filter(e => e.type === "dispatch.sent" && e.role === "reviewer").length, 1);
  assert.ok(!events.some(e => e.providerId === "second" || e.stage === "repair" || e.type === "gate.passed"));
  assert.equal(execFileSync("git", ["rev-list", "--count", "HEAD"], {
    cwd: receipt.workspace.worktreePath, windowsHide: true, encoding: "utf8",
  }).trim(), "1");
});

test("the engine also stops an invalid review returned by a synthetic provider", async t => {
  const { options, journal } = fixture(t, { review: { approved: "false" } });
  const receipt = await runWorkOrder(options);
  assert.equal(receipt.status, "failed_error");
  assert.equal(journal(receipt.runId).at(-1)?.reason, "review_invalid_decision");
});

test("a rejected review records the cause and every repair round keeps its own gate", async t => {
  const { options, journal } = fixture(t, { review: { approved: false, summary: "private-review" } });
  const receipt = await runWorkOrder(options);
  assert.equal(receipt.status, "failed_exhausted", receipt.nextAction);
  const events = journal(receipt.runId);
  const gates = events.filter(e => e.type === "gate.failed");
  assert.equal(gates.length, 2);
  assert.notEqual(gates[0]!.spanId, gates[1]!.spanId);
  assert.ok(gates.every(g => g.reason === "review_rejected" &&
    events.some(e => e.type === "agent.rejected" && g.links?.includes(e.spanId))));
  const repair = events.find(e => e.type === "agent.started" && e.stage === "repair");
  assert.equal(repair?.providerId, "second");
  assert.equal(repair?.reason, "same_cause_escalation");
  assert.ok(events.some(e => e.stage === "build" && e.type === "agent.passed" && e.spanId === repair.previousSpanId));
  const decision = events.find(e => repair.links?.includes(e.spanId) && e.kind === "decision");
  assert.ok(decision?.links?.includes(gates[0]!.spanId));
  const cursor = events.find(e => e.type === "agent.started" && e.stage === "review")!.seq;
  const replay = projectTrace(events, cursor);
  assert.equal(replay.spans.find(s => s.kind === "gate")?.status, "waiting");
  assert.equal(replay.local, "pending");
  assert.ok(!replay.spans.some(s => s.stage === "repair"));
});

test("preview and yellow approval consume distinct waits, with scoped reruns only", async t => {
  const { options, journal } = fixture(t, { builds: { default: { operations: [
    { action: "write", path: "src/result.txt", content: "private-write" },
  ] } } }, "yellow");
  const { runId } = await runWorkOrder({ ...options, dryRunPlanOnly: true });
  const resume = { configPath: options.configPath, runId, approve: true };
  assert.equal((await resumeRun(resume)).wait?.reason, "yellow_gate_approval");
  assert.equal((await resumeRun(resume)).status, "passed");
  const events = journal(runId);
  const starts = events.filter(e => e.type === "wait.started").map(e => e.spanId);
  assert.equal(new Set(starts).size, 2);
  assert.deepEqual(events.filter(e => e.type === "wait.passed").map(e => e.spanId), starts);
  assert.equal(events.filter(e => e.type === "run.resumed").length, 2);
  assert.equal(events.filter(e => e.type === "agent.started" && e.stage === "plan").length, 1);
  assert.equal(events.at(-1)?.local, "passed");
  const rerun = await runWorkOrder({ ...options, previousRunId: runId, dryRunPlanOnly: true });
  const related = journal(rerun.runId);
  assert.equal(related[0]?.relatedRunId, runId);
  assert.notEqual(related[0]?.traceId, events[0]?.traceId);
  await assert.rejects(runWorkOrder({ ...options, previousRunId: runId, factoryId: "other" }), /previous run/);
  assert.deepEqual(journal(runId), events);
});

test("cancellation before an invocation leaves no phantom provider attempts", async t => {
  const { options, journal } = fixture(t);
  const controller = new AbortController();
  const result = await runWorkOrder({ ...options, signal: controller.signal, onEvent(type, payload) {
    if (type === "stage.changed" && payload.stage === "plan") controller.abort();
  } });
  const events = journal(result.runId);
  assert.equal(result.status, "cancelled");
  assert.ok(events.some(e => e.type === "stage.cancelled" && e.stage === "plan"));
  assert.ok(!events.some(e => e.kind === "dispatch" || e.kind === "agent"));
  assert.equal(events.at(-1)?.status, "cancelled");
});

test("a cancellation on provider selection cannot fall through to adapter dispatch", async t => {
  const { options, journal } = fixture(t);
  const controller = new AbortController();
  const result = await runWorkOrder({ ...options, signal: controller.signal, onEvent(type, payload) {
    if (type === "agent.output" && payload.stream === "status") controller.abort();
  } });
  const events = journal(result.runId);
  assert.equal(result.status, "cancelled");
  assert.ok(events.some(e => e.kind === "dispatch" && e.status === "cancelled"));
  assert.ok(!events.some(e => e.type === "dispatch.sent" || e.kind === "agent"));
});

test("an owner is exclusive and its release cannot remove a different nonce", t => {
  const { options } = fixture(t);
  const file = path.join(options.homeDir, "trace-owner.json");
  const release = claimTraceOwner(options.homeDir);
  assert.throws(() => claimTraceOwner(options.homeDir), /held by an active execution/);
  const replacement = JSON.stringify({ pid: process.pid, nonce: "replacement" });
  fs.writeFileSync(file, replacement);
  release();
  assert.equal(fs.readFileSync(file, "utf8"), replacement);
});

test("pause releases the owner, claimed resume is single-use and leaves no owner on failure", async t => {
  const { options, journal } = fixture(t, {}, "yellow");
  const runId = "owned";
  const file = path.join(options.homeDir, "runs", runId, "trace-owner.json");
  let owner: { pid: number; nonce: string } | undefined;
  const paused = await runWorkOrder({ ...options, runId, onEvent(type) {
    if (type === "session.created") owner = JSON.parse(fs.readFileSync(file, "utf8"));
  } });
  assert.equal(paused.status, "paused_for_approval");
  assert.equal(owner?.pid, process.pid);
  assert.equal(fs.existsSync(file), false);
  const controller = new AbortController();
  const execute = await prepareResume({ ...options, runId, approve: true, signal: controller.signal });
  const next = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.notEqual(next.nonce, owner!.nonce);
  controller.abort();
  assert.equal((await execute()).status, "cancelled");
  assert.equal(fs.existsSync(file), false);
  const events = journal(runId);
  assert.ok(!JSON.stringify(events).includes(next.nonce));
  await assert.rejects(execute(), /already consumed/);
  assert.deepEqual(journal(runId), events);
});

test("an aborted process leaves ownership evidence and an unresumable running snapshot", async t => {
  const { options, journal } = fixture(t);
  const runId = "interrupted";
  const module = new URL("../src/engine/orchestrator.js", import.meta.url);
  const script = 'import { runWorkOrder } from ' + JSON.stringify(module.href) + ';' +
    'await runWorkOrder({...JSON.parse(process.argv[1]),onEvent(type,payload){' +
    'if(type==="stage.changed" && payload.stage==="plan") process.exit(77);}})';
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, JSON.stringify({ ...options, runId })],
    { windowsHide: true, encoding: "utf8", timeout: 20_000 });
  assert.equal(child.status, 77, child.stderr);
  const dir = path.join(options.homeDir, "runs", runId);
  const owner = JSON.parse(fs.readFileSync(path.join(dir, "trace-owner.json"), "utf8"));
  assert.equal(owner.pid, child.pid);
  const events = journal(runId);
  await assert.rejects(resumeRun({ ...options, runId, approve: true }), /not waiting/);
  assert.deepEqual(journal(runId), events);
  assert.equal(fs.existsSync(path.join(dir, "receipt.json")), false);
});

test("resume freezes a v0.5 waiting snapshot without an event bus or a second plan", async t => {
  const { options } = fixture(t, { builds: { default: { operations: [
    { action: "write", path: "src/result.txt", content: "private-write" },
  ] } } }, "yellow");
  const { runId } = await runWorkOrder(options);
  const dir = path.join(options.homeDir, "runs", runId);
  const state = () => JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
  const waiting = state();
  const traceDir = path.join(dir, "trace");
  // Downgrade only this synthetic paused run to the old direct CLI disk layout.
  fs.renameSync(traceDir, path.join(dir, "original-trace"));
  assert.equal(fs.existsSync(path.join(dir, "events.jsonl")), false);
  assert.equal(readTrace(dir).coverage.legacy, true);
  const request = { configPath: options.configPath, runId };
  await assert.rejects(resumeRun(request), /approval required/);
  assert.equal(fs.existsSync(traceDir), false);
  assert.deepEqual(state(), waiting);
  const result = await resumeRun({ ...request, approve: true });
  assert.equal(result.status, "passed", result.nextAction);
  const { events, coverage } = readTrace(dir);
  assert.equal(coverage.legacy, true);
  assert.equal(coverage.complete, false);
  assert.deepEqual(events.filter(e => e.source === "legacy").map(e => [e.type, e.occurredAt]), [
    ["run.created", waiting.startedAt], ["run.snapshot", waiting.updatedAt],
  ]);
  assert.equal(projectTrace(events, 2).status, "waiting");
  assert.equal(projectTrace(events).status, "passed");
  assert.ok(events.findIndex(e => e.type === "approval.approved") > 1);
  const prompts = fs.readFileSync(path.join(dir, "logs", "mock-prompts.jsonl"), "utf8");
  assert.equal(prompts.trim().split("\n").filter(row => JSON.parse(row).stage === "plan").length, 1);
  assert.equal(events.filter(e => e.type === "agent.started" && e.stage === "build").length, 1);
  await assert.rejects(resumeRun({ ...request, approve: true }), /not waiting/);
  assert.deepEqual(readTrace(dir).events, events);
});

test("the total execution budget interrupts an in-flight CLI without a second dispatch", async t => {
  const { options, journal } = fixture(t);
  const config = JSON.parse(fs.readFileSync(options.configPath, "utf8"));
  config.providers.first = {
    kind: "local-cli", preset: "custom", command: process.execPath, timeoutSec: 12,
    args: ["-e", "setTimeout(()=>console.log('slow'), 7500)"],
  };
  config.roles.planner.fallback = ["second"];
  config.defaults = { maxTotalMinutes: 0.04 };
  fs.writeFileSync(options.configPath, JSON.stringify(config));
  const receipt = await runWorkOrder(options);
  const events = journal(receipt.runId);
  assert.equal(receipt.status, "failed_error");
  assert.match(receipt.nextAction, /maxTotalMinutes/);
  assert.equal(events.at(-1)?.reason, "budget_exceeded");
  assert.ok(events.some(e => e.type === "tool.unknown" && e.reason === "provider_timeout"));
  assert.equal(events.filter(e => e.type === "dispatch.sent").length, 1);
  assert.ok(receipt.durationMs < 7000);
});

test("an unavailable local executable can use a configured fallback without replaying a completed write", async t => {
  const { options, journal } = fixture(t);
  const config = JSON.parse(fs.readFileSync(options.configPath, "utf8"));
  config.providers.unavailable = { kind: "local-cli", preset: "custom",
    command: path.join(options.homeDir, "missing-executable"), args: [] };
  config.roles.builder.primary = "unavailable";
  fs.writeFileSync(options.configPath, JSON.stringify(config));
  const result = await runWorkOrder(options);
  assert.equal(result.status, "passed", result.nextAction);
  const events = journal(result.runId);
  assert.equal(events.filter(e => e.type === "dispatch.retry" && e.reason === "provider_unavailable").length, 1);
  assert.equal(events.filter(e => e.type === "agent.started" && e.providerId === "second").length, 1);
});

test("operator cancellation stops the active CLI and leaves no provider cooldown or fallback", async t => {
  const { options, journal } = fixture(t);
  const controller = new AbortController();
  const config = JSON.parse(fs.readFileSync(options.configPath, "utf8"));
  config.providers.first = {
    kind: "local-cli", preset: "custom", command: process.execPath, timeoutSec: 10,
    args: ["-e", "console.log('started');setTimeout(()=>{},8000)"],
  };
  config.roles.planner.fallback = ["second"];
  fs.writeFileSync(options.configPath, JSON.stringify(config));
  const receipt = await runWorkOrder({ ...options, signal: controller.signal, onEvent(type, payload) {
    if (type === "agent.output" && payload.stream === "stdout") controller.abort();
  } });
  assert.equal(receipt.status, "cancelled");
  const events = journal(receipt.runId);
  assert.equal(events.filter(e => e.type === "dispatch.sent").length, 1);
  assert.ok(events.some(e => e.type === "tool.cancelled"));
  const pool = JSON.parse(fs.readFileSync(path.join(options.homeDir, "pool-runtime.json"), "utf8"));
  assert.equal(pool.leases.length, 0);
  assert.ok(Object.values<{consecutiveFailures: number}>(pool.circuits).every(c => c.consecutiveFailures === 0));
});
