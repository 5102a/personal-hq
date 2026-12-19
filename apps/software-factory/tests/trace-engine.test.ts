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
  if (process.platform === "darwin" || (process.platform === "linux" && fs.existsSync("/usr/bin/bwrap"))) {
    assert.equal(events.at(-1)?.reason, "review_invalid_decision");
    assert.ok(events.some(e => e.type === "dispatch.blocked" && e.reason === "effects_unconfirmed"));
  } else {
    assert.equal(receipt.reviewProof?.reason, "isolation_unavailable");
    assert.equal(events.at(-1)?.reason, "review_evidence_invalid");
    assert.ok(events.some(e => e.type === "dispatch.blocked" && e.reason === "review_evidence_invalid"));
  }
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

function localBuilder(t: TestContext, script: string) {
  const run = fixture(t);
  const config = JSON.parse(fs.readFileSync(run.options.configPath, "utf8"));
  config.providers.local = {
    kind: "local-cli", preset: "custom", command: process.execPath, args: ["-e", script], stdinPrompt: true,
  };
  config.roles.builder.primary = "local";
  fs.writeFileSync(run.options.configPath, JSON.stringify(config));
  return run;
}

test("a clean builder requesting input stops before checks and cannot be replayed as an approval", async t => {
  const { options, journal } = localBuilder(t, `
    const prompt = require("node:fs").readFileSync(0, "utf8");
    console.log("SF_WAITING_INPUTS\\nprivate-question");
    if (!prompt.includes("SF_WAITING_INPUTS")) process.exitCode = 2;
  `);
  const receipt = await runWorkOrder({ ...options, approve: true });
  assert.equal(receipt.status, "waiting_inputs", receipt.nextAction);
  assert.equal(receipt.wait?.reason, "builder_input");
  assert.deepEqual(receipt.checks, []);
  assert.deepEqual(receipt.workspace.changedFiles, []);
  assert.doesNotMatch(JSON.stringify(receipt), /private-question/);
  const dir = path.join(options.homeDir, "runs", receipt.runId);
  const state = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
  assert.equal(state.approved, false);
  assert.equal(state.nodes.find((n: { nodeId: string }) => n.nodeId === "build").status, "waiting_inputs");
  const events = journal(receipt.runId);
  assert.ok(events.some(e => e.type === "agent.blocked" && e.reason === "builder_input"));
  assert.ok(!events.some(e => e.providerId === "second" || e.stage === "verify" || e.stage === "review"));
  assert.equal(events.at(-1)?.status, "waiting");
  await assert.rejects(resumeRun({ ...options, runId: receipt.runId, approve: true }), /new run/i);
  assert.deepEqual(journal(receipt.runId), events);
});

test("a builder input signal cannot hide a partial write or trigger fallback", async t => {
  const { options, journal } = localBuilder(t, `
    require("node:fs").writeFileSync("partial.txt", "private-write");
    console.log("SF_WAITING_INPUTS");
  `);
  const receipt = await runWorkOrder(options);
  assert.equal(receipt.status, "failed_scope_violation");
  assert.deepEqual(receipt.workspace.changedFiles, ["partial.txt"]);
  assert.equal(receipt.workspace.scopeViolations.length, 1);
  assert.ok(!journal(receipt.runId).some(e => e.providerId === "second" || e.stage === "verify"));
});

test("a request for input after an in-scope edit retains the worktree for inspection", async t => {
  const { options } = localBuilder(t, `
    const fs = require("node:fs");
    fs.mkdirSync("src");
    fs.writeFileSync("src/result.txt", "unfinished");
    console.log("SF_WAITING_INPUTS");
  `);
  const receipt = await runWorkOrder(options);
  assert.equal(receipt.status, "failed_error");
  assert.deepEqual(receipt.workspace.changedFiles, ["src/result.txt"]);
  assert.deepEqual(receipt.checks, []);
});

test("mentioning the input marker in ordinary output does not stop a build", async t => {
  const { options, journal } = localBuilder(t, `
    const fs = require("node:fs");
    fs.mkdirSync("src");
    fs.writeFileSync("src/result.txt", "ok");
    console.log("Tests for SF_WAITING_INPUTS passed");
  `);
  const receipt = await runWorkOrder(options);
  assert.equal(receipt.status, "passed", receipt.nextAction);
  assert.ok(journal(receipt.runId).some(e => e.stage === "verify"));
});

test("the total execution budget interrupts an in-flight CLI without a second dispatch", async t => {
  const { options, journal } = fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
  let budgetController: AbortController | undefined;
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    if (ms <= 2400) {
      budgetController = new AbortController();
      return budgetController.signal;
    }
    return originalTimeout(ms);
  });
  const config = JSON.parse(fs.readFileSync(options.configPath, "utf8"));
  config.providers.first = {
    kind: "local-cli", preset: "custom", command: process.execPath, timeoutSec: 12,
    args: ["-e", "console.log('started');setTimeout(()=>console.log('slow'), 7500)"],
  };
  config.roles.planner.fallback = ["second"];
  config.defaults = { maxTotalMinutes: 0.04 };
  fs.writeFileSync(options.configPath, JSON.stringify(config));
  const receipt = await runWorkOrder({ ...options, onEvent(type, payload) {
    if (type === "agent.output" && payload.stream === "stdout") {
      t.mock.timers.tick(2400);
      budgetController?.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    }
  } });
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

function changedText(content: string) {
  return { builds: { default: { operations: [{ action: "write", path: "src/result.txt", content }] } } };
}

test("parallel reviewers see only their complete snapshot, caller and private scratch", {
  skip: process.platform !== "darwin" && !fs.existsSync("/usr/bin/bwrap"),
}, async t => {
  const tasks = ["YES", "NO"].map(value => fixture(t, changedText("x".repeat(26_000) + "$&{{worktree}}" + value)));
  const runs = tasks.map(({ options }, index) => {
    const { configPath, specPath, homeDir } = options;
    const other = tasks[1 - index]!.options.homeDir;
    const result = index ? "NO" : "YES";
    const outside = path.join(homeDir, "outside");
    fs.writeFileSync(outside, "private-hidden");
    const repo = path.join(homeDir, "repo");
    fs.writeFileSync(path.join(repo, "caller.txt"), "caller-" + result);
    fs.writeFileSync(path.join(repo, "unlisted"), "private-hidden");
    for (const args of [["add", "."], ["-c", "user.name=Tester", "-c", "user.email=test@example.invalid", "commit", "-m", "context"]]) {
      execFileSync("git", args, { cwd: repo, windowsHide: true, stdio: "ignore" });
    }
    const spec = JSON.parse(fs.readFileSync(specPath, "utf8"));
    spec.intent.contextFiles = ["caller.txt"];
    fs.writeFileSync(specPath, JSON.stringify(spec));
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    config.providers.guard = { kind: "cli-agent", command: process.execPath, stdinPrompt: true, args: ["-e", `
      const fs = require("fs"), assert = require("assert/strict");
      const prompt = fs.readFileSync(0, "utf8"), expected = "${result}";
      assert(prompt.endsWith("$&{{" + "worktree}}" + expected));
      assert(!prompt.includes("private-hidden"));
      assert.equal(fs.readFileSync("caller.txt", "utf8"), "caller-" + expected);
      assert(fs.readFileSync("src/result.txt", "utf8").endsWith(expected));
      for (const file of ${JSON.stringify([outside, path.join(other, "outside"), "unlisted", ".git", "../other"])}) {
        assert.throws(() => fs.readFileSync(file));
      }
      assert.throws(() => fs.writeFileSync("caller.txt", "changed"));
      fs.writeFileSync(process.env.TMPDIR + "/result.txt", expected, {flag:"wx"});
      console.log(JSON.stringify({approved:expected==="YES",summary:expected,
        blockers:expected==="YES"?[]:["PROCESS [E00] conflicting basis"],suggestions:[]}));
    `] };
    config.roles.reviewer = { primary: "guard", fallback: ["second"],
      capabilities: { skills: [{ name: "hidden", path: outside }] } };
    fs.writeFileSync(configPath, JSON.stringify(config));
    return runWorkOrder({ ...options, factoryId: "test" });
  });
  const [yes, no] = await Promise.all(runs);
  assert.equal(yes!.status, "passed", yes!.nextAction);
  assert.equal(yes!.review?.summary, "YES");
  assert.equal(no!.status, "failed_error");
  assert.equal(no!.review?.summary, "NO", no!.nextAction);
  assert.deepEqual(no!.review?.blockers, ["PROCESS [E00] conflicting basis"]);
  assert.equal(no!.reviewProof?.status, "needs_verification");
  assert.equal(no!.repairRounds, 0);
  const proofs = [yes!, no!].map(({ runId, reviewProof }, i) => {
    const proof = JSON.parse(fs.readFileSync(path.join(tasks[i]!.options.homeDir, "runs", runId, reviewProof!.ref), "utf8"));
    assert.equal(proof.binding.runId, runId);
    assert.equal(proof.confirmed, "sandbox");
    assert(!JSON.stringify(proof).includes("private-hidden"));
    return proof;
  });
  assert.notEqual(proofs[0].supplied[1].id, proofs[1].supplied[1].id);
});

test("a copied citation cannot authorize another run or a later round, even on an advisory gate", async t => {
  const { options, journal } = fixture(t, { ...changedText("same"), review: { approved: false } });
  const dir = path.join(options.homeDir, "runs", "bound-review");
  const scenario = path.join(options.homeDir, "primary.json");
  const first = await runWorkOrder({ ...options, runId: "bound-review", onEvent(type) {
    if (type !== "review.completed" || !fs.existsSync(path.join(dir, "reviews"))) return;
    const proof = fs.readdirSync(path.join(dir, "reviews")).find(name => name.startsWith("r1-"))!;
    const record = JSON.parse(fs.readFileSync(path.join(dir, "reviews", proof), "utf8"));
    fs.writeFileSync(scenario, JSON.stringify({ ...changedText("same"),
      review: { approved: false, blockers: ["CODE [" + record.cited[0] + "] wrong attempt"] } }));
  } });
  assert.equal(first.repairRounds, 1);
  assert.equal(first.reviewProof?.reason, "unknown_reference", first.nextAction);
  assert.equal(first.review?.approved, false);
  assert.equal(journal(first.runId).at(-1)?.reason, "review_evidence_invalid");
  const spec = JSON.parse(fs.readFileSync(options.specPath, "utf8"));
  spec.gates.review = { requireApprove: false };
  fs.writeFileSync(options.specPath, JSON.stringify(spec));
  const next = await runWorkOrder(options);
  assert.equal(next.reviewProof?.reason, "unknown_reference");
  assert.equal(next.repairRounds, 0);
  assert.equal(next.status, "failed_error");
  fs.writeFileSync(scenario, JSON.stringify({ review: { approved: true, summary: "Checked [E05] from /tmp/latest_native" } }));
  const fake = await runWorkOrder(options);
  assert.equal(fake.status, "failed_error");
  assert.equal(fake.review, null);
  assert.equal(fake.reviewProof?.status, "unconfirmed");
});

test("same-size check log tampering and post-check changes invalidate a review before dispatch", async t => {
  for (const change of ["log", "source"]) {
    const { options, journal } = fixture(t, changedText("before"));
    const spec = JSON.parse(fs.readFileSync(options.specPath, "utf8"));
    spec.gates.deterministic = [{ name: "check", command: 'node -e "console.log(1)"' }];
    fs.writeFileSync(options.specPath, JSON.stringify(spec));
    const dir = path.join(options.homeDir, "runs", "altered");
    const result = await runWorkOrder({ ...options, runId: "altered", onEvent(type) {
      if (type !== "check.completed") return;
      const logs = path.join(dir, "logs");
      const state = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
      const file = change === "log" ? path.join(logs, fs.readdirSync(logs).find(n => n.startsWith("det-"))!)
        : path.join(state.worktreePath, "src/result.txt");
      fs.writeFileSync(file, "x".repeat(fs.statSync(file).size));
    } });
    assert.equal(result.status, "failed_error");
    assert.equal(result.reviewProof?.reason, "stale_checks", result.nextAction);
    assert.equal(result.workspace.commitSha, null);
    assert(!journal(result.runId).some(e => e.kind === "tool" && e.nodeId === "review-r1"));
  }
});

test("symlinks, incomplete context and an unisolated fallback never deliver an approval", async t => {
  for (const problem of ["symlink", "missing", "fallback"]) {
    if (problem === "symlink" && process.platform === "win32") continue;
    const { options, journal } = fixture(t, changedText("source"));
    const config = JSON.parse(fs.readFileSync(options.configPath, "utf8"));
    if (problem === "fallback") {
      config.providers.absent = { kind: "mock", scenarioPath: "./missing.json" };
      config.providers.insecure = { kind: "cli-agent", command: "nonexistent-isolation-provider", args: ["{{prompt}}"] };
      config.roles.reviewer = { primary: "absent", fallback: ["insecure", "second"] };
      fs.writeFileSync(options.configPath, JSON.stringify(config));
    } else if (problem === "missing") {
      const spec = JSON.parse(fs.readFileSync(options.specPath, "utf8"));
      spec.intent.contextFiles = ["caller.missing"];
      fs.writeFileSync(options.specPath, JSON.stringify(spec));
    }
    const dir = path.join(options.homeDir, "runs", "isolation");
    const run = await runWorkOrder({ ...options, runId: "isolation", onEvent(type, data) {
      if (problem !== "symlink" || type !== "stage.changed" || data?.stage !== "verify") return;
      const state = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
      fs.symlinkSync(options.configPath, path.join(state.worktreePath, "src/link"));
    } });
    assert.equal(run.status, "failed_error", problem + " " + run.nextAction);
    assert.equal(run.repairRounds, 0);
    assert.equal(run.review, null);
    assert.equal(journal(run.runId).at(-1)?.reason, "review_evidence_invalid");
    if (problem === "fallback") {
      assert.equal(run.reviewProof?.attempt, 2);
      assert.equal(run.reviewProof?.reason, "isolation_unavailable");
      assert.equal(fs.readdirSync(path.join(dir, "reviews")).length, 2);
    }
  }
});

test("gate and repair both re-read proof after the reviewer returns", async t => {
  for (const approved of [true, false]) {
    const { options, journal } = fixture(t, { ...changedText("candidate"), review: { approved } });
    const dir = path.join(options.homeDir, "runs", "proof-swap");
    const result = await runWorkOrder({ ...options, runId: "proof-swap", onEvent(type) {
      if (type !== "review.completed") return;
      const folder = path.join(dir, approved ? "checks" : "reviews");
      const sealed = path.join(folder, fs.readdirSync(folder)[0]!);
      fs.writeFileSync(sealed, "{}");
    } });
    assert.equal(result.status, "failed_error", result.nextAction);
    assert.equal(result.reviewProof?.invalidatedBy, approved ? "stale_checks" : "invalid_proof");
    if (approved) assert.equal(result.review, null);
    else assert.equal(result.review?.approved, false);
    assert.equal(result.repairRounds, 0);
    assert(!journal(result.runId).some(event => event.type === "gate.passed" || event.stage === "repair"));
  }
});

test("a CLI cannot report a denied read and silently approve through a fallback", {
  skip: process.platform !== "darwin" && !fs.existsSync("/usr/bin/bwrap"),
}, async t => {
  const { options, journal } = fixture(t, changedText("scoped"));
  const config = JSON.parse(fs.readFileSync(options.configPath, "utf8"));
  config.providers.restricted = { kind: "cli-agent", command: process.execPath, stdinPrompt: true, args: ["-e", `
    require("fs").readFileSync(0);
    try {require("fs").readFileSync(${JSON.stringify(options.configPath)})}
    catch (error) {console.error("permission denied",error.code)}
    console.log(JSON.stringify({approved:true,summary:"approved",blockers:[],suggestions:[]}));
  `] };
  config.roles.reviewer = { primary: "restricted", fallback: ["second"] };
  fs.writeFileSync(options.configPath, JSON.stringify(config));
  const result = await runWorkOrder(options);
  assert.equal(result.status, "failed_error");
  assert.equal(result.review, null);
  assert.equal(result.reviewProof?.reason, "read_denied", result.nextAction);
  assert.equal(result.reviewProof?.attempt, 1);
  const file = path.join(options.homeDir, "runs", result.runId, result.reviewProof!.ref);
  const raw = fs.readFileSync(file, "utf8");
  assert.equal(JSON.parse(raw).denied, "read_denied");
  assert(!raw.includes(options.homeDir));
  assert(!journal(result.runId).some(e => e.stage === "repair" || e.providerId === "second"));
});

test("review timeout closes the gate even if the wrapper emitted a partial approval", {
  skip: process.platform !== "darwin" && !fs.existsSync("/usr/bin/bwrap"),
}, async t => {
  const { options, journal } = fixture(t);
  const config = JSON.parse(fs.readFileSync(options.configPath, "utf8"));
  config.providers.reader = {
    kind: "local-cli", preset: "custom", command: process.execPath,
    args: ["-e", 'console.log(JSON.stringify({approved:true}));console.error("x".repeat(500));console.error("review_timeout_exhausted");process.exitCode=124'],
  };
  config.roles.reviewer = { primary: "reader", fallback: ["second"] };
  fs.writeFileSync(options.configPath, JSON.stringify(config));
  const receipt = await runWorkOrder(options);
  assert.equal(receipt.status, "failed_error");
  assert.equal(receipt.review, null);
  assert.match(receipt.nextAction, /review_timeout_exhausted/);
  const events = journal(receipt.runId);
  assert.ok(events.some(e => e.reason === "provider_timeout"));
  assert.ok(!events.some(e => e.type === "gate.passed" || e.providerId === "second"));
});
