import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { confirmExecutionNode, nodeDecisionSpanId } from "../src/engine/execution-nodes.js";
import { resumeRun, runWorkOrder } from "../src/engine/orchestrator.js";
import { execSilent } from "../src/exec/silent-exec.js";
import { digest } from "../src/state/actions.js";
import { appendTrace, readTrace } from "../src/trace/store.js";
import type { FactoryConfig } from "../src/types.js";
import { runVerificationSuite, type VerifyOptions } from "../src/verifier/verifier.js";

async function fixture(t: TestContext): Promise<VerifyOptions & { trace: NonNullable<VerifyOptions["trace"]> }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-verify-trace-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runId = "run-verifier";
  const runDir = path.join(root, runId);
  const logsDir = path.join(runDir, "logs");
  const holdoutBaseDir = path.join(root, "private-holdout");
  const worktreePath = path.join(root, "private-worktree");
  for (const dir of [logsDir, holdoutBaseDir, worktreePath]) fs.mkdirSync(dir, { recursive: true });
  const init = await execSilent({ command: "git", args: ["init", "-q"], cwd: worktreePath, mode: "auto", timeoutSec: 10 });
  assert.equal(init.exitCode, 0);
  fs.writeFileSync(path.join(runDir, "state.json"), JSON.stringify({
    apiVersion: "software-factory/v1", kind: "RunState", factoryId: "sandbox", projectId: "demo",
    specId: "verify", runId, status: "running", startedAt: new Date().toISOString(),
  }));
  const trace = { runDir, parentSpanId: "stage:verify-r1", nodeId: "verify-r1", attempt: 1 };
  appendTrace(runDir, { type: "run.started", kind: "run", spanId: "run", status: "running" });
  appendTrace(runDir, {
    type: "stage.started", kind: "stage", spanId: trace.parentSpanId, parentSpanId: "run", status: "running",
  });
  return {
    runId, worktreePath, logsDir, holdoutBaseDir, trace, defaultTimeoutSec: 10, silentExecMode: "auto",
    checkExecution: () => {}, inputVersions: { "private-input": "private-version" },
    spec: {
      apiVersion: "software-factory/v1", kind: "WorkOrder",
      metadata: { id: "verify", title: "test", riskLevel: "green" },
      target: { repo: worktreePath }, intent: { goal: "test", requirements: ["test"] },
      scope: { allowedPaths: ["src/**"] }, gates: {},
    },
  };
}

test("verification links blocked checks without launching them, runs independent checks and shields holdouts", async t => {
  const opts = await fixture(t);
  opts.spec.gates = {
    deterministic: [
      { name: "private-first", command: "node -e \"console.log('private-output');process.exit(7)\"", inputs: ["private-input"] },
      { name: "private-dependent", command: "node --version", requires: ["private-first"] },
      { name: "private-independent", command: "node --version" },
    ],
    holdout: [{
      name: "private-holdout", type: "command", redactOutputOnFailure: false,
      command: "node -e \"console.error('private-diagnostic');process.exit(1)\"",
    }],
  };
  const result = await runVerificationSuite(opts);
  assert.deepEqual(result.checks.map(c => c.exitCode), [0, 7, -1, 0, 1]);
  const { events } = readTrace(opts.trace.runDir);
  const starts = events.filter(e => e.type === "check.started");
  assert.equal(starts.length, 5);
  const results = events.filter(e => e.kind === "check" && e.status !== "running");
  assert.deepEqual(results.map(e => e.outputDigest), result.checks.map(digest));
  assert.ok(results.every(e => e.evidenceRefs?.includes("check:" + e.outputDigest)));
  assert.deepEqual(result.traceLinks, starts.map(e => e.spanId));
  assert.ok(starts.every(e => e.parentSpanId === opts.trace.parentSpanId && e.attempt === 1));
  const [scope, failed, blocked, independent] = starts;
  assert.match(failed!.inputDigest!, /^[a-f0-9]{64}$/);
  assert.deepEqual(blocked?.links, [scope!.spanId, failed!.spanId]);
  assert.deepEqual(independent?.links, [scope!.spanId]);
  assert.equal(events.find(e => e.type === "check.blocked")?.spanId, blocked!.spanId);
  assert.equal(events.filter(e => e.parentSpanId === blocked!.spanId).length, 0);
  assert.equal(events.filter(e => e.type === "tool.started").length, 4);
  assert.equal(events.filter(e => e.type === "tool.failed").length, 2);
  assert.equal(events.filter(e => e.type === "tool.passed").length, 2);
  assert.doesNotMatch(JSON.stringify(events), /private-|console\.|process.exit|node --version|sf-verify-trace-/);
});

test("scope failure and cancellation close only entered checks without inventing subprocesses", async t => {
  const opts = await fixture(t);
  opts.spec.gates.deterministic = [{ name: "private-check", command: "node --version" }];
  const file = path.join(opts.worktreePath, "private-scope.txt");
  fs.writeFileSync(file, "private-data");
  const scope = await runVerificationSuite(opts);
  assert.equal(scope.scopePassed, false);
  assert.equal(scope.traceLinks?.length, 1);
  fs.unlinkSync(file);
  opts.trace = { ...opts.trace, attempt: 2 };
  opts.checkExecution = () => { throw Object.assign(new Error("private-interruption"), { name: "AbortError" }); };
  await assert.rejects(runVerificationSuite(opts), /private-interruption/);
  const { events } = readTrace(opts.trace.runDir);
  assert.ok(events.some(e => e.reason === "scope_violation" && e.status === "failed"));
  assert.ok(events.some(e => e.attempt === 2 && e.type === "check.cancelled"));
  assert.equal(events.filter(e => e.kind === "tool" && e.tool !== "git-status").length, 0);
  assert.doesNotMatch(JSON.stringify(events), /private-/);
});

test("a decision reports the review boundary and keeps private facts and raw node labels out of trace", async t => {
  const { trace } = await fixture(t);
  const node = { kind: "approval", id: "private-label/with spaces" } as const;
  const context = { ...trace, nodeId: node.id, parentSpanId: "run" };
  const result = await confirmExecutionNode(node, {} as FactoryConfig, { goal: "private-goal" }, context);
  assert.deepEqual(result, { status: "review", source: "human" });
  const { events } = readTrace(trace.runDir);
  const decisions = events.filter(e => e.kind === "decision");
  assert.deepEqual(decisions.map(e => e.status), ["running", "review"]);
  assert.equal(decisions[1]?.spanId, nodeDecisionSpanId(node.id, trace.attempt));
  assert.equal(decisions[1]?.reason, "human_required");
  assert.equal(decisions[1]?.costUsd, undefined);
  assert.doesNotMatch(JSON.stringify(events), /private-|with spaces/);
});

test("a resumed work order binds its upstream run, verification and local gate without an event callback", async t => {
  const { worktreePath: repo, spec } = await fixture(t);
  const homeDir = path.dirname(repo);
  const commit = await execSilent({
    command: "git", cwd: repo, timeoutSec: 10, mode: "auto",
    args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "fixture"],
  });
  assert.equal(commit.exitCode, 0);
  function save(name: string, data: object) {
    const file = path.join(homeDir, name + ".json");
    fs.writeFileSync(file, JSON.stringify(data));
    return file;
  }
  const role = { primary: "mock" };
  const configPath = save("factory", {
    apiVersion: "software-factory/v1", kind: "FactoryConfig", metadata: { name: "trace" },
    runtime: { silentExecMode: "auto", runsDir: "./runs", worktreesDir: "./trees" },
    roles: { planner: role, builder: role, reviewer: role },
    providers: { mock: { kind: "mock", scenarioPath: save("scenario", {
      builds: { default: { operations: [{ action: "write", path: "src/file.txt", content: "private-text" }] } },
    }) } },
  });
  const common = { configPath, homeDir, factoryId: "sandbox" };
  const order = (id: string) => ({ ...spec, metadata: { ...spec.metadata, id, requirementId: "feature" } });
  const child = save("downstream", {
    ...order("downstream"), executionNodes: [{ kind: "work_order", id: "required", specId: "upstream" }],
    gates: { deterministic: [{ name: "private-check", command: "node --version" }] },
  });
  const wait = await runWorkOrder({ ...common, specPath: child });
  assert.equal(wait.wait?.reason, "dependencies");
  const dir = path.join(homeDir, "runs", wait.runId);
  const before = readTrace(dir);
  const missing = before.events.find(e => e.type === "dependency.checked" && e.status === "blocked");
  assert.ok(missing);
  assert.ok(before.events.some(e => e.type === "wait.started" && e.links?.includes(missing.spanId)));
  assert.ok(!before.events.some(e => e.kind === "agent"));
  const parent = await runWorkOrder({ ...common, specPath: save("upstream", order("upstream")) });
  assert.equal(parent.status, "passed", parent.nextAction);
  const done = await resumeRun({ ...common, runId: wait.runId });
  assert.equal(done.status, "passed", done.nextAction);
  const { traceId, events } = readTrace(dir);
  assert.equal(traceId, before.traceId);
  const ready = events.find(e => e.type === "dependency.checked" && e.relatedRunId === parent.runId);
  assert.ok(ready && ready.status === "passed");
  assert.ok(events.some(e => e.type === "decision.confirmed" && e.links?.includes(ready.spanId)));
  const check = events.find(e => e.type === "check.passed" && e.spanId.includes("deterministic"));
  const gate = events.find(e => e.type === "gate.passed");
  assert.ok(check && gate && gate.seq > check.seq && gate.links?.includes(check.spanId));
  assert.ok(events.some(e => e.type === "gate.waiting" && e.seq < check.seq && e.spanId === gate.spanId));
  assert.doesNotMatch(JSON.stringify(events), /private-|node --version|sf-verify-trace-/);
});

test("verification cancels a running shell and stops before the next check", async t => {
  const opts = await fixture(t);
  const controller = new AbortController();
  opts.signal = controller.signal;
  opts.spec.gates.deterministic = [
    { name: "slow", command: 'node -e "setTimeout(()=>{},8000)"' },
    { name: "next", command: "node --version" },
  ];
  opts.checkExecution = () => { setTimeout(() => controller.abort(), 500); };
  const start = Date.now();
  await assert.rejects(runVerificationSuite(opts), { name: "AbortError" });
  const events = readTrace(opts.trace.runDir).events;
  assert.ok(Date.now() - start < 6500);
  assert.equal(events.filter(e => e.tool === "shell" && e.type === "tool.started").length, 1);
  assert.equal(events.at(-1)?.type, "check.cancelled");
});
