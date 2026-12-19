import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it, type TestContext } from "node:test";
import { reconcileRun } from "../src/runtime/recovery.js";
import { loadRunState, saveRunState } from "../src/engine/gate.js";
import { prepareResume, resumeRun, runWorkOrder } from "../src/engine/orchestrator.js";
import { readTrace } from "../src/trace/store.js";

function fixture(t: TestContext, options: {
  mode?: "native" | "auto" | "managed" | "default";
  risk?: "yellow" | "red";
  unsupported?: boolean;
  failAfterWrite?: boolean;
  rejectReview?: boolean;
  escapeScope?: boolean;
  invalidOutput?: boolean;
  worktreeAlias?: boolean;
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-native-engine-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  if (options.worktreeAlias) {
    fs.mkdirSync(path.join(dir, "worktrees-real"));
    fs.symlinkSync(path.join(dir, "worktrees-real"), path.join(dir, "worktrees-alias"),
      process.platform === "win32" ? "junction" : "dir");
  }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, windowsHide: true, timeout: 10000 });
  git("init", "-b", "main");
  fs.writeFileSync(path.join(repo, "context.md"), "Fixture context");
  git("add", "context.md");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.com", "commit", "-m", "base");

  const write = (file: string, value: unknown) => {
    const location = path.join(dir, file);
    fs.writeFileSync(location, JSON.stringify(value));
    return location;
  };
  const log = path.join(dir, "dispatches.jsonl");
  const script = path.join(dir, "worker.cjs");
  fs.writeFileSync(script, `
    const fs = require("node:fs");
    const prompt = fs.readFileSync(0, "utf8");
    fs.appendFileSync(process.argv[2], JSON.stringify({ prompt, cwd: process.cwd(), name: process.argv[3] }) + "\\n");
    fs.writeFileSync(${JSON.stringify(options.escapeScope ? "private.txt" : "result.txt")}, ${options.invalidOutput ? '"invalid"' : '"done"'});
    if (process.argv[4]) fs.copyFileSync(process.argv[4], process.argv[4] + ".dispatched");
    process.exitCode = ${options.failAfterWrite ? 9 : 0};
  `);
  const runId = "fixture-run";
  const runDir = path.join(dir, "runs", runId);
  const worker = (name: string) => ({
    kind: "local-cli", preset: "custom", command: process.execPath, timeoutSec: 10,
    args: [script, log, name, ...(options.failAfterWrite ? [path.join(runDir, "state.json")] : [])],
  });
  const configPath = write("factory.yaml", {
    apiVersion: "software-factory/v1", kind: "FactoryConfig", metadata: { name: "native-fixture" },
    runtime: {
      runsDir: "runs", silentExecMode: "pythonw", commitMode: "verify-only",
      ...(options.worktreeAlias ? { worktreesDir: "worktrees-alias" } : {}),
    },
    decisionGates: { inspect: { downstream: "gate" } },
    providers: {
      planner: { kind: "mock" }, worker: worker("primary"), backup: worker("backup"),
      reviewer: { kind: "mock", scenarioPath: write("review.json", { review: { approved: !options.rejectReview } }) },
    },
    roles: {
      planner: { primary: "planner" },
      builder: options.unsupported ? { primary: "planner" } : { primary: "worker", fallback: ["backup"] },
      reviewer: { primary: "reviewer" },
    },
  });
  const holdout = path.join(dir, "holdout", "whole-order");
  fs.mkdirSync(holdout, { recursive: true });
  fs.writeFileSync(path.join(holdout, "verify.cjs"), `
    const text = require("node:fs").readFileSync(require("node:path").join(process.argv[2], "result.txt"), "utf8");
    require("node:assert/strict").equal(text, "done");
  `);
  const spec = {
    apiVersion: "software-factory/v1", kind: "WorkOrder",
    metadata: { id: "whole-order", title: "Whole order", riskLevel: options.risk ?? "green" },
    target: { repo, baseBranch: "main" },
    ...(options.mode === "default" ? {} : { execution: { mode: options.mode ?? "native" } }),
    intent: { goal: "Create the fixture result", requirements: ["Write result.txt"], contextFiles: ["context.md"] },
    scope: { allowedPaths: ["result.txt"] },
    gates: {
      deterministic: [{ name: "result", command: "node --version" }],
      holdout: [{ name: "hidden-contract", type: "command", command: 'node verify.cjs "{{worktree}}"' }],
      review: { enabled: true, requireApprove: true },
    },
    limits: { maxRepairRounds: 2, stepTimeoutSec: 10 },
  };
  const specPath = write("spec.yaml", spec);
  const opts = { configPath, specPath, runId, homeDir: path.join(dir, "home") };
  const dispatches = (): { name: string; cwd: string; prompt: string }[] =>
    fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split(/\r?\n/).map(row => JSON.parse(row)) : [];
  return { opts, runDir, repo, dispatches, spec, write };
}

it("delegates once in the worktree without a planner and keeps independent verification", async t => {
  const { opts, runDir, repo, dispatches } = fixture(t);
  const receipt = await runWorkOrder(opts);
  assert.equal(receipt.status, "passed", receipt.nextAction);
  assert.deepEqual(receipt.providersUsed, ["worker", "reviewer"]);
  assert.equal(receipt.execution?.effective, "native");
  assert.equal(loadRunState(runDir).plan, null);
  assert.equal(fs.existsSync(path.join(runDir, "plan.json")), false);
  assert.equal(fs.existsSync(path.join(repo, "result.txt")), false);
  assert.deepEqual(receipt.workspace.changedFiles, ["result.txt"]);
  assert.equal(receipt.review?.approved, true);
  assert.ok(receipt.checks.some(check => check.layer === "holdout" && check.passed));
  const calls = dispatches();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.cwd, receipt.workspace.worktreePath);
  assert.match(calls[0]!.prompt, /Fixture context/);
  assert.match(calls[0]!.prompt, /Write result.txt/);
  assert.doesNotMatch(calls[0]!.prompt, /Plan Summary|hidden-contract/);
  const { events } = readTrace(runDir);
  assert.ok(events.some(event => event.type === "execution.selected" && event.reason === "explicit_native"));
  assert.ok(!events.some(event => event.stage === "plan" && event.kind === "dispatch"));
});

for (const mode of ["default", "managed", "auto"] as const) {
  it(`keeps independent planning for ${mode} even with an available harness`, async t => {
    const { opts, dispatches } = fixture(t, { mode });
    const receipt = await runWorkOrder({ ...opts, dryRunPlanOnly: true });
    assert.equal(receipt.wait?.reason, "dry_run_plan_only");
    assert.deepEqual(receipt.providersUsed, ["planner"]);
    assert.equal(receipt.execution?.requested, mode === "default" ? "managed" : mode);
    assert.equal(receipt.execution?.effective, "managed");
    assert.deepEqual(dispatches(), []);
  });
}

it("keeps native preview, human approval and yellow approval separate across resume", async t => {
  const { opts, dispatches, spec, write } = fixture(t, { risk: "yellow" });
  write("spec.yaml", { ...spec, executionNodes: [{ kind: "approval", id: "accept" }] });
  const preview = await runWorkOrder({ ...opts, dryRunPlanOnly: true });
  assert.equal(preview.wait?.reason, "dry_run_plan_only");
  assert.deepEqual(preview.providersUsed, []);
  assert.ok(preview.warnings.some(warning => /no separate plan/i.test(warning)));
  const approve = (approvalId?: string) => resumeRun({ ...opts, approve: true, approvalId });
  const human = await approve(preview.wait?.approvalId);
  assert.equal(human.wait?.reason, "node_review");
  const yellow = await approve(human.wait?.approvalId);
  assert.equal(yellow.wait?.reason, "yellow_gate_approval");
  assert.ok(!fs.existsSync(yellow.workspace.worktreePath));
  assert.deepEqual(dispatches(), []);
  const done = await approve(yellow.wait?.approvalId);
  assert.equal(done.status, "passed", done.nextAction);
  assert.equal(done.execution?.effective, "native");
  assert.equal(dispatches().length, 1);
  await assert.rejects(() => approve(yellow.wait?.approvalId), /not waiting/);
});

it("rejects a changed native mode on resume before any provider or workspace", async t => {
  const { opts, dispatches, spec, write } = fixture(t, { risk: "yellow" });
  const receipt = await runWorkOrder(opts);
  assert.equal(receipt.wait?.reason, "yellow_gate_approval");
  write("spec.yaml", { ...spec, execution: { mode: "managed" } });
  await assert.rejects(() => resumeRun({ ...opts, approve: true }), /execution mode changed/);
  assert.deepEqual(dispatches(), []);
  assert.ok(!fs.existsSync(receipt.workspace.worktreePath));
});

it("preserves the native red gate even with preapproval", async t => {
  const { opts, dispatches } = fixture(t, { risk: "red" });
  const receipt = await runWorkOrder({ ...opts, approve: true });
  assert.equal(receipt.status, "blocked_red_gate");
  assert.deepEqual(receipt.providersUsed, []);
  assert.deepEqual(dispatches(), []);
  assert.ok(!fs.existsSync(receipt.workspace.worktreePath));
});

it("refuses native execution without a harness instead of using a managed builder", async t => {
  const { opts } = fixture(t, { unsupported: true });
  const receipt = await runWorkOrder(opts);
  assert.equal(receipt.status, "failed_error");
  assert.match(receipt.nextAction, /submitGoal/);
  assert.deepEqual(receipt.providersUsed, []);
  assert.ok(!fs.existsSync(receipt.workspace.worktreePath));
});

it("never offers a placeholder plan to approval decisions", async t => {
  const { opts, spec, write } = fixture(t);
  write("spec.yaml", { ...spec, executionNodes: [{ kind: "approval", id: "accept", decisionGate: "inspect" }] });
  const receipt = await runWorkOrder({ ...opts, approve: true });
  assert.equal(receipt.status, "failed_error");
  assert.match(receipt.nextAction, /cannot supply a plan/);
  assert.deepEqual(receipt.providersUsed, []);
  assert.ok(!fs.existsSync(receipt.workspace.worktreePath));
});

it("does not resend to the fallback after a CLI writes and then exits with an error", async t => {
  const { opts, dispatches, runDir } = fixture(t, { failAfterWrite: true });
  const receipt = await runWorkOrder(opts);
  assert.equal(receipt.status, "failed_error");
  assert.deepEqual(receipt.workspace.changedFiles, ["result.txt"]);
  assert.deepEqual(dispatches().map(d => d.name), ["primary"]);
  assert.ok(readTrace(runDir).events.some(event => event.reason === "effects_unconfirmed"));

  // Replay startup with the snapshot recorded during the dispatch, before the failure receipt.
  const dispatched = JSON.parse(fs.readFileSync(path.join(runDir, "state.json.dispatched"), "utf8"));
  assert.ok(dispatched.status === "running" && dispatched.currentStage === "build");
  saveRunState(runDir, dispatched);
  const recovery = await reconcileRun({ runDir });
  assert.equal(recovery.classification, "needs_reconciliation");
  assert.equal(loadRunState(runDir).execution?.effective, "native");
  await assert.rejects(() => resumeRun(opts), /not waiting/);
  assert.equal(dispatches().length, 1);
});

for (const failure of ["rejectReview", "escapeScope", "invalidOutput"] as const) {
  it(`blocks native ${failure} without a second dispatch`, async t => {
    const { opts, dispatches } = fixture(t, { [failure]: true });
    const receipt = await runWorkOrder(opts);
    assert.equal(receipt.status, failure === "escapeScope" ? "failed_scope_violation" : "failed_exhausted");
    if (failure !== "escapeScope") assert.match(receipt.nextAction, /Native verification or review failed/);
    if (failure === "rejectReview") assert.equal(receipt.review?.approved, false);
    if (failure === "escapeScope") assert.ok(receipt.workspace.scopeViolations.length);
    if (failure === "invalidOutput") assert.ok(receipt.checks.some(check => check.layer === "holdout" && !check.passed));
    assert.equal(receipt.repairRounds, 0);
    assert.equal(receipt.workspace.commitSha, null);
    assert.equal(dispatches().length, 1);
  });
}

for (const mode of ["native", "managed"] as const) {
  it(`preserves preview-only intent when ${mode} intake needs human confirmation first`, async t => {
    const { opts, runDir, dispatches, write } = fixture(t, { mode });
    const config = JSON.parse(fs.readFileSync(opts.configPath, "utf8"));
    config.decisionUnits = { offline: { kind: "decision-api", model: "unused", baseUrl: "https://unused.invalid" } };
    config.decisionGates.intake = { unit: "offline", downstream: "gate", onLowConfidence: "escalate_human" };
    write("factory.yaml", config);
    const intake = await runWorkOrder({ ...opts, dryRunPlanOnly: true });
    assert.equal(intake.wait?.reason, "decision_gate_escalation");
    assert.equal(loadRunState(runDir).decisions?.[0]?.callsUsed, 0);
    const waiting = loadRunState(runDir);
    const approve = () => resumeRun({ ...opts, approve: true, approvalId: intake.wait?.approvalId });
    saveRunState(runDir, { ...waiting, previewPending: undefined });
    await assert.rejects(approve, /Run inputs/);
    saveRunState(runDir, waiting);
    const preview = await approve();
    assert.equal(preview.wait?.reason, "dry_run_plan_only");
    assert.deepEqual(dispatches(), []);
    assert.ok(!fs.existsSync(preview.workspace.worktreePath));
  });
}

it("restores a native preview after a confirmed pre-dispatch owner exit", async t => {
  const { opts, runDir, repo, dispatches } = fixture(t);
  // Exit before dispatch so the lost owner is real and no waiting receipt exists.
  const engine = new URL("../src/engine/orchestrator.js", import.meta.url);
  execFileSync(process.execPath, ["--input-type=module", "-e",
    `import { runWorkOrder } from "${engine}";
     await runWorkOrder({ ...JSON.parse(process.argv[1]), dryRunPlanOnly: true,
       onEvent(type) { if (type === "session.created") process.exit(0); } });
     process.exitCode = 1;`, JSON.stringify(opts)],
    { windowsHide: true, timeout: 15000 });
  const initial = loadRunState(runDir);
  assert.ok(initial.previewPending && !initial.inputDigest);
  const request = { runDir, homeDir: opts.homeDir };
  assert.ok((await reconcileRun(request)).holds.includes("base_unconfirmed"));

  // Model the later pre-build checkpoint where intake has pinned the base.
  initial.baseSha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repo, windowsHide: true, encoding: "utf8", timeout: 10000,
  }).trim();
  initial.currentStage = "plan";
  saveRunState(runDir, initial);
  const recovery = await reconcileRun(request);
  assert.equal(recovery.classification, "safe_auto_resume", recovery.reason);
  assert.equal(recovery.applied, false);
  const applied = await reconcileRun({ ...request, dryRun: false, expectedSnapshot: recovery.snapshotDigest });
  assert.equal(applied.applied, true);
  assert.equal(loadRunState(runDir).previewPending, true);
  const preview = await resumeRun(opts);
  assert.equal(preview.wait?.reason, "dry_run_plan_only");
  assert.deepEqual(dispatches(), []);
  assert.ok(!fs.existsSync(preview.workspace.worktreePath));
});

function sessionFixture(t: TestContext, mismatch = false, exitCode = 0,
  options: { worktreeAlias?: boolean; transcriptMode?: "cwd" | "real" | "both" } = {}) {
  const setup = fixture(t, { worktreeAlias: options.worktreeAlias });
  const dir = path.dirname(setup.opts.configPath);
  const script = path.join(dir, "session.cjs");
  const log = path.join(dir, "sessions.jsonl");
  const transcriptRoots = options.transcriptMode === "real" ? ["real"] :
    options.transcriptMode === "both" ? ["cwd", "real"] : ["cwd"];
  const worktreeAlias = options.worktreeAlias ? path.join(dir, "worktrees-alias", "fixture-run") : "";
  fs.writeFileSync(script, [
    "#!/usr/bin/env node",
    'const fs = require("node:fs"), args = process.argv.slice(2);',
    'const resume = args.includes("--resume");',
    'const id = args[args.indexOf(resume ? "--resume" : "--session-id") + 1];',
    'const prompt = fs.readFileSync(0, "utf8");',
    'const path = require("node:path");',
    'const cwd = process.env.WORKTREE_ALIAS || process.cwd();',
    'const real = fs.realpathSync.native(cwd);',
    `const roots = ${JSON.stringify(transcriptRoots)};`,
    'const folders = [...new Set(roots.map(root => root === "cwd" ? cwd : real).map(root =>',
    '  path.join(process.env.CLAUDE_CONFIG_DIR, "projects", root.replace(/[^a-zA-Z0-9]/g, "-"))))];',
    'for (const folder of folders) {',
    '  fs.mkdirSync(folder, { recursive: true });',
    '  fs.appendFileSync(path.join(folder, id + ".jsonl"), JSON.stringify({sessionId:id, cwd, type:"assistant", message:{role:"assistant",content:[{type:"text",text:"finished"}]}})+"\\n");',
    '}',
    'fs.appendFileSync(process.env.CALLS, JSON.stringify({id, resume, prompt, args}) + "\\n");',
    'fs.writeFileSync("result.txt", resume ? "done" : "broken");',
    'console.log(JSON.stringify({ type:"result", subtype:"success", is_error:false, result:"finished",',
    '  session_id: process.env.WRONG === "1" ? "another-session" : id }));',
    "process.exitCode = " + exitCode,
  ].join("\n"), { mode: 0o700 });
  const command = process.platform === "win32" ? path.join(dir, "session.cmd") : script;
  if (process.platform === "win32") {
    fs.writeFileSync(command, '@"%FIXTURE_NODE%" "%~dp0session.cjs" %*\r\n');
  }
  const config = JSON.parse(fs.readFileSync(setup.opts.configPath, "utf8"));
  config.providers.worker = {
    kind: "local-cli", preset: "claude", command, claudeNativeSession: true,
    env: { CLAUDE_CONFIG_DIR: path.join(dir, "claude"), FIXTURE_NODE: process.execPath, CALLS: log, WRONG: mismatch ? "1" : "0", WORKTREE_ALIAS: worktreeAlias },
  };
  setup.write("factory.yaml", config);
  const turns = () => fs.readFileSync(log, "utf8").trim().split(/\r?\n/).map(row => JSON.parse(row));
  return { ...setup, turns };
}

it("repairs in the same native Claude session without replaying the goal or leaking the holdout", async t => {
  const { opts, turns, dispatches, runDir } = sessionFixture(t);
  const receipt = await runWorkOrder(opts);
  assert.equal(receipt.status, "passed", JSON.stringify([receipt.nextAction, loadRunState(runDir).error]));
  assert.equal(receipt.repairRounds, 1);
  assert.equal(receipt.nativeAttempt?.state, "completed");
  assert.equal(receipt.nativeAttempt?.round, 2);
  assert.match(receipt.nativeAttempt?.sessionDigest ?? "", /^[a-f0-9]{64}$/);
  assert.deepEqual(receipt.nativeAttempt, loadRunState(runDir).nativeAttempt);
  const calls = turns();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(c => c.resume), [false, true]);
  assert.match(calls[0].id, /^[0-9a-f-]{36}$/);
  assert.equal(calls[0].id, calls[1].id);
  assert.match(calls[1].prompt, /verification/i);
  assert.doesNotMatch(calls[1].prompt, /hidden-contract|verify.cjs|Write result.txt|Fixture context/);
  assert.ok(receipt.checks.some(c => c.layer === "holdout" && c.passed));
  assert.equal(receipt.review?.approved, true);
  assert.equal(JSON.stringify(receipt).includes(calls[0].id), false);
  assert.deepEqual(dispatches(), []);
});

it("does not resume or fall back after a mismatched native session receipt", async t => {
  const { opts, turns, dispatches } = sessionFixture(t, true);
  const receipt = await runWorkOrder(opts);
  assert.equal(receipt.status, "failed_error");
  assert.equal(receipt.nativeAttempt?.state, "unconfirmed");
  assert.match(receipt.nextAction, /reconcile/i);
  await assert.rejects(runWorkOrder({ ...opts, runId: "again", previousRunId: opts.runId }), /reconcile/i);
  assert.equal(turns().length, 1);
  assert.deepEqual(dispatches(), []);
});

for (const mode of ["native", "managed"] as const) {
  for (const outcome of ["pass", "rejectReview", "escapeScope", "invalidOutput"] as const) {
    it(`applies the same delivery gates to ${mode}: ${outcome}`, async t => {
      const { opts, spec, write, dispatches, repo } = fixture(t, { mode, [outcome]: true });
      write("spec.yaml", { ...spec, limits: { ...spec.limits, maxRepairRounds: 0 } });
      const receipt = await runWorkOrder(opts);
      const expected = outcome === "pass" ? "passed" :
        outcome === "escapeScope" ? "failed_scope_violation" : "failed_exhausted";
      assert.equal(receipt.status, expected, receipt.nextAction);
      assert.equal(receipt.execution?.effective, mode);
      assert.equal(receipt.evidence?.local, outcome === "pass" ? "passed" : "failed");
      assert.equal(receipt.evidence?.delivery, "unknown");
      assert.equal(receipt.evidence?.live, "unknown");
      assert.equal(receipt.workspace.commitSha, null);
      assert.equal(dispatches().length, 1);
      assert.ok(!fs.existsSync(path.join(repo, "result.txt")));
      if (outcome === "rejectReview") assert.equal(receipt.review?.approved, false);
      if (outcome === "escapeScope") assert.ok(receipt.workspace.scopeViolations.length);
      if (outcome === "invalidOutput") assert.ok(receipt.checks.some(c => c.layer === "holdout" && !c.passed));
    });
  }
}

it("does not continue a live session after a changed work order", async t => {
  const { opts, turns, spec, write } = sessionFixture(t);
  const receipt = await runWorkOrder({ ...opts, onEvent(type) {
    if (type === "check.completed") write("spec.yaml", { ...spec, intent: { ...spec.intent, goal: "Changed" } });
  } });
  assert.equal(receipt.status, "failed_error");
  assert.equal(turns().length, 1);
});

it("does not leak a valid session envelope if the process subsequently exits nonzero", async t => {
  const { opts, turns, runDir } = sessionFixture(t, false, 9);
  const observed: unknown[] = [];
  const receipt = await runWorkOrder({ ...opts, onEvent: (type, payload) => observed.push([type, payload]) });
  assert.equal(receipt.status, "failed_error");
  const id = turns()[0].id;
  assert.ok(!JSON.stringify([receipt, loadRunState(runDir), readTrace(runDir), observed]).includes(id));
  assert.equal(receipt.nativeAttempt?.state, "unconfirmed");
});

it("a completed native turn does not permit a linked retry during independent verification", async t => {
  const { opts, turns } = sessionFixture(t);
  let retry: Promise<string> | undefined;
  const receipt = await runWorkOrder({ ...opts, onEvent(type) {
    if (type === "check.completed" && !retry) {
      retry = runWorkOrder({ ...opts, runId: "concurrent", previousRunId: opts.runId })
        .then(() => "accepted", err => String(err));
    }
  } });
  assert.equal(receipt.status, "passed");
  assert.match(await retry ?? "", /still running/);
  assert.equal(turns().length, 2);
});

it("safe fallback after a missing executable does not inherit a stale session status", async t => {
  const { opts, write, dispatches } = fixture(t);
  const config = JSON.parse(fs.readFileSync(opts.configPath, "utf8"));
  config.providers.worker = {
    kind: "local-cli", preset: "claude", claudeNativeSession: true,
    command: path.join(path.dirname(opts.configPath), "missing-executable"),
  };
  write("factory.yaml", config);
  const receipt = await runWorkOrder(opts);
  assert.equal(receipt.status, "passed", receipt.nextAction);
  assert.deepEqual(dispatches().map(d => d.name), ["backup"]);
  assert.equal(receipt.nativeAttempt, undefined);
  assert.doesNotMatch(receipt.nextAction, /unconfirmed/);
});

async function interruptedSession(t: TestContext, phase: "verify" | "repair",
  options: { worktreeAlias?: boolean; transcriptMode?: "cwd" | "real" | "both" } = {}) {
  const setup = sessionFixture(t, false, 0, options);
  const engine = new URL("../src/engine/orchestrator.js", import.meta.url);
  execFileSync(process.execPath, ["--input-type=module", "-e",
    `import {runWorkOrder} from "${engine}";
     await runWorkOrder({...JSON.parse(process.argv[1]), onEvent(type, event) {
       if (type === "native.checkpoint" && event.phase === process.argv[2]) process.exit(0);
     }});
     process.exitCode=2;`, JSON.stringify(setup.opts), phase], { windowsHide: true, timeout: 30000 });
  const request = { runDir: setup.runDir, homeDir: setup.opts.homeDir };
  const plan = await reconcileRun(request);
  assert.equal(plan.canApply, true, plan.reason);
  assert.equal(plan.proposedStatus, "waiting_inputs", plan.reason);
  assert.equal(plan.classification, "native_resume_ready");
  assert.equal(plan.continuation, phase);
  assert.equal(setup.turns().length, 1);
  const apply = () => reconcileRun({ ...request, dryRun: false, expectedSnapshot: plan.snapshotDigest });
  return { ...setup, request, apply };
}

for (const phase of ["verify", "repair"] as const) {
  it("restores the original Claude session in a new process before " + phase, async t => {
    const { opts, turns, apply, runDir } = await interruptedSession(t, phase);
    assert.equal((await apply()).applied, true);
    await assert.rejects(apply());
    assert.equal(turns().length, 1);
    await assert.rejects(runWorkOrder({ ...opts, runId: "linked-replay", previousRunId: opts.runId }), /reconcile/i);
    const results = await Promise.allSettled([resumeRun(opts), resumeRun(opts)]);
    const passed = results.filter(r => r.status === "fulfilled");
    assert.equal(passed.length, 1, JSON.stringify(results.map(r => r.status === "rejected" ? String(r.reason) : r.status)));
    assert.equal(passed[0]!.value.status, "passed", loadRunState(runDir).error ?? "");
    assert.equal(passed[0]!.value.repairRounds, 1);
    assert.deepEqual(turns().map(c => c.resume), [false, true]);
    assert.equal(turns()[0].id, turns()[1].id);
    assert.ok(!JSON.stringify(loadRunState(runDir)).includes(turns()[0].id));
    await assert.rejects(resumeRun(opts));
  });
}

it("refuses a changed Claude transcript after recovery preflight without dispatch", async t => {
  const { opts, apply, turns, runDir } = await interruptedSession(t, "repair");
  const project = loadRunState(runDir).worktreePath.replace(/[^a-zA-Z0-9]/g, "-");
  const file = path.join(path.dirname(opts.configPath), "claude", "projects", project, turns()[0].id + ".jsonl");
  fs.appendFileSync(file, "{}\n");
  await assert.rejects(apply());
  assert.equal(turns().length, 1);
});

it("blocks a changed workspace between native recovery and resume", async t => {
  const { opts, apply, turns, runDir } = await interruptedSession(t, "verify");
  await apply();
  fs.writeFileSync(path.join(loadRunState(runDir).worktreePath, "result.txt"), "changed");
  await assert.rejects(resumeRun(opts), /checkpoint|workspace/i);
  assert.equal(turns().length, 1);
});

it("rechecks transcript after claiming a resume and before dispatching feedback", async t => {
  const { opts, apply, turns, runDir } = await interruptedSession(t, "repair");
  await apply();
  const start = await prepareResume(opts);
  const folder = loadRunState(runDir).worktreePath.replace(/[^a-zA-Z0-9]/g, "-");
  const transcript = path.join(path.dirname(opts.configPath), "claude", "projects", folder, turns()[0].id + ".jsonl");
  fs.appendFileSync(transcript, "{}\n");
  const result = await start();
  assert.equal(result.status, "failed_error");
  assert.equal(turns().length, 1);
});

it("restores a native Claude session recorded under a worktree path alias", async t => {
  const { opts, apply, turns, runDir } = await interruptedSession(t, "verify",
    { worktreeAlias: true, transcriptMode: "cwd" });
  const state = loadRunState(runDir);
  assert.notEqual(state.worktreePath, fs.realpathSync.native(state.worktreePath));
  assert.equal((await apply()).applied, true);
  const passed = await resumeRun(opts);
  assert.equal(passed.status, "passed", passed.nextAction);
  assert.equal(turns().length, 2);
});

it("rejects ambiguous Claude transcripts across worktree path aliases", async t => {
  const { opts, turns, runDir } = await interruptedSession(t, "repair",
    { worktreeAlias: true, transcriptMode: "cwd" });
  const state = loadRunState(runDir);
  const root = path.join(path.dirname(opts.configPath), "claude", "projects");
  const aliasFolder = state.worktreePath.replace(/[^a-zA-Z0-9]/g, "-");
  const canonicalFolder = fs.realpathSync.native(state.worktreePath).replace(/[^a-zA-Z0-9]/g, "-");
  assert.notEqual(aliasFolder, canonicalFolder);
  fs.mkdirSync(path.join(root, canonicalFolder), { recursive: true });
  fs.copyFileSync(path.join(root, aliasFolder, turns()[0].id + ".jsonl"),
    path.join(root, canonicalFolder, turns()[0].id + ".jsonl"));
  const plan = await reconcileRun({ runDir, homeDir: opts.homeDir });
  assert.equal(plan.canApply, false);
  assert.ok(plan.holds.includes("native_checkpoint_invalid"));
  assert.equal(turns().length, 1);
});
