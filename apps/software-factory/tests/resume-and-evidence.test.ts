import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  coordinateAction, createFactoryKernel, resumeRun, runWorkOrder, staleChecks, validateWorkOrder, watchReadySessions,
  type SignalHost, type SessionSignal, type ReadySessionResult,
  type ActionObservation, type ExecutionNode, type NodeObservation, type ProjectConfig,
} from "../src/kernel/index.js";

function temp(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-inputs-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function fixture(t: TestContext) {
  const homeDir = temp(t);
  const repo = path.join(homeDir, "repo");
  const configPath = path.join(homeDir, "factory.json");
  const specPath = path.join(homeDir, "spec.json");
  const projectPath = path.join(homeDir, "projects", "sample.json");
  fs.mkdirSync(path.dirname(projectPath));
  fs.mkdirSync(path.join(homeDir, "holdout"));
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, windowsHide: true, encoding: "utf8" }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("commit", "--allow-empty", "-m", "start");
  const scenarioPath = path.join(homeDir, "scenario.json");
  fs.writeFileSync(scenarioPath, JSON.stringify({
    builds: { default: { operations: [{ action: "write", path: "src/main.txt", content: "example" }] } },
  }));
  fs.writeFileSync(configPath, JSON.stringify({
    apiVersion: "software-factory/v1", kind: "FactoryConfig", metadata: { name: "demo" },
    runtime: { silentExecMode: "node-hidden", worktreesDir: "./trees" },
    defaults: { cleanupWorktreeOnPass: true, maxTotalMinutes: 25 },
    providers: { mock: { kind: "mock", scenarioPath } },
    roles: { planner: { primary: "mock" }, builder: { primary: "mock" }, reviewer: { primary: "mock" } },
  }));
  const spec = {
    apiVersion: "software-factory/v1", kind: "WorkOrder",
    metadata: { id: "sample-task", requirementId: "demo-1", title: "Test", riskLevel: "yellow" },
    target: { repo, baseBranch: "main" },
    intent: { goal: "Verify", requirements: ["Verify sample"] },
    scope: { allowedPaths: ["src/**"] }, gates: {},
  };
  fs.writeFileSync(specPath, JSON.stringify(spec));
  return { opts: { homeDir, specPath, configPath }, spec, git, projectPath };
}

test("rejects stale, unauthorized and duplicate resumes before any workspace write", async t => {
  const { opts, spec, git } = fixture(t);
  const paused = await runWorkOrder(opts);
  const resume = { ...opts, runId: paused.runId, approve: true };
  await assert.rejects(resumeRun({ ...resume, approve: false }), /approval required/);
  await assert.rejects(runWorkOrder(resume), /EEXIST/);
  fs.writeFileSync(opts.specPath, JSON.stringify({ ...spec, scope: { allowedPaths: ["**"] } }));
  await assert.rejects(resumeRun(resume), /Replan/);
  fs.writeFileSync(opts.specPath, JSON.stringify(spec));
  git("commit", "--allow-empty", "-m", "changed");
  await assert.rejects(resumeRun(resume), /Replan/);
  assert.equal(fs.existsSync(paused.workspace.worktreePath), false);

  const fresh = await runWorkOrder(opts);
  const next = { ...resume, runId: fresh.runId };
  const results = await Promise.allSettled([resumeRun(next), resumeRun(next)]);
  assert.equal(results.filter(r => r.status === "fulfilled" && r.value.status === "passed").length, 1);
  assert.equal(results.filter(r => r.status === "rejected").length, 1);
  await assert.rejects(resumeRun(next), /not waiting/);

  const old = await runWorkOrder(opts);
  const file = path.join(opts.homeDir, "runs", old.runId, "state.json");
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  delete state.inputDigest;
  fs.writeFileSync(file, JSON.stringify(state));
  await assert.rejects(resumeRun({ ...resume, runId: old.runId }), /Missing resume snapshot/);

  spec.metadata.riskLevel = "red";
  fs.writeFileSync(opts.specPath, JSON.stringify(spec));
  const red = await runWorkOrder(opts);
  await assert.rejects(resumeRun({ ...resume, runId: red.runId }), /not waiting/);
  assert.equal(fs.existsSync(red.workspace.worktreePath), false);
});

test("deadline and approval expiration use wall time during a pause", async t => {
  const { opts, spec } = fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  for (const key of ["deadlineAt", "approvalExpiresAt"]) {
    const expiration = new Date(Date.now() + 60_000).toISOString();
    const section = key === "deadlineAt" ? "limits" : "governance";
    fs.writeFileSync(opts.specPath, JSON.stringify({ ...spec, [section]: { [key]: expiration } }));
    const paused = await runWorkOrder(opts);
    t.mock.timers.tick(60_000);
    await assert.rejects(resumeRun({ ...opts, runId: paused.runId, approve: true }), /expired/);
    assert.equal(fs.existsSync(paused.workspace.worktreePath), false);
  }
});

test("required checks survive overrides, waiting survives a kernel restart and unrelated items continue", async t => {
  const { opts, spec, git, projectPath } = fixture(t);
  const check = { name: "unit", command: "node --version", inputs: ["artifact", "config"] };
  const project: ProjectConfig = {
    apiVersion: "software-factory/v1", kind: "ProjectConfig",
    metadata: { id: "sample", name: "Example" }, target: spec.target,
    defaults: { gates: { deterministic: [{ name: "optional", command: "node --version" }] } },
    requiredGates: {
      deterministic: [check],
      holdout: [{ name: "contract", type: "command", command: "node --version", inputs: ["approval"] }],
    },
    externalInputs: {
      artifact: { owner: "release" }, config: { owner: "release" },
      approval: { owner: "review", version: "rev-1" },
    },
  };
  const order = { ...spec, project: "sample", gates: { deterministic: [], holdout: [] } };
  const validate = (raw: unknown) => validateWorkOrder(raw, undefined, { project });
  assert.equal(validate(spec).spec?.gates.deterministic?.length, 2);
  assert.equal(validate({ ...order, gates: { deterministic: [{ ...check, command: "echo bypass" }] } }).valid, false);
  assert.equal(validate({ ...order, gates: { holdout: [{ name: "contract", type: "command", command: "echo bypass" }] } }).valid, false);
  assert.equal(validate(order).spec?.gates.deterministic?.length, 1);
  fs.writeFileSync(projectPath, JSON.stringify(project));
  fs.writeFileSync(opts.specPath, JSON.stringify(order));
  const kernel = () => createFactoryKernel({ homeDir: opts.homeDir, autoSeedDefaultFactory: false });
  const first = kernel();
  first.factories.register({ configPath: opts.configPath });
  const start = { specPath: opts.specPath, factoryId: "demo" };
  const waiting = await first.sessions.start(start);
  assert.equal(waiting.status, "waiting_inputs");
  assert.deepEqual(waiting.receipt?.wait?.gaps, [{ owner: "release", inputs: ["artifact", "config"] }]);
  const second = kernel();
  await assert.rejects(second.sessions.resume(waiting.sessionId, { wait: false }), /still missing/);
  const other = path.join(opts.homeDir, "second.json");
  fs.writeFileSync(other, JSON.stringify({ ...spec, metadata: { ...spec.metadata, id: "independent", riskLevel: "green" } }));
  const result = await second.sessions.start({ ...start, specPath: other });
  assert.equal(result.status, "passed");
  assert.equal(result.receipt?.workspace.commitSha, null);
  assert.ok(fs.existsSync(path.join(result.receipt!.workspace.worktreePath, "src/main.txt")));
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(second.sessions.byRequirement("demo-1").length, 2);
  project.externalInputs!.artifact!.version = "build-1";
  project.externalInputs!.config!.version = "v1";
  fs.writeFileSync(projectPath, JSON.stringify(project));
  const ready = await second.sessions.resume(waiting.sessionId);
  assert.equal(ready.status, "paused_for_approval");
  const approved = await second.sessions.approve(waiting.sessionId, { decision: "approve" });
  assert.equal(approved.status, "passed", approved.receipt?.nextAction);
  assert.deepEqual(approved.receipt?.checks.map(c => c.name), ["scope-boundary", "unit", "contract"]);
  assert.deepEqual(approved.receipt?.evidence, { local: "passed", delivery: "unknown", live: "unknown" });
  const pending = await second.sessions.start(start);
  project.externalInputs!.approval!.version = "rev-2";
  fs.writeFileSync(projectPath, JSON.stringify(project));
  assert.deepEqual(staleChecks(approved.receipt!.checks, project).map(c => c.name), ["contract"]);
  assert.deepEqual((await second.sessions.get(waiting.sessionId)).staleChecks, [{ layer: "holdout", name: "contract" }]);
  await assert.rejects(second.sessions.approve(pending.sessionId, { decision: "approve" }), /version changed/);
  assert.equal(second.sessions.byRequirement("demo-1").find(g => g.specId === spec.metadata.id)?.runs.length, 2);
});

test("external writes require live scope, serialize targets and query unknown results before retry", async t => {
  const home = temp(t);
  const action = { id: "evt", action: "deliver", target: "asset", environment: "test", scope: "one", version: "v1" };
  const grant = { ...action, expiresAt: new Date(Date.now() + 60_000).toISOString() };
  let observed: ActionObservation = "absent";
  let writes = 0;
  const adapter = {
    query: async () => observed,
    authorize: async () => grant,
    execute: async () => { writes++; observed = "unknown"; throw new Error("lost reply"); },
  };
  for (const key of Object.keys(grant)) {
    await assert.rejects(coordinateAction(home, action, { ...adapter,
      authorize: async () => ({ ...grant, [key]: key === "expiresAt" ? new Date(0).toISOString() : "other" }),
    }), /authorization/);
  }
  assert.equal(writes, 0);
  const first = coordinateAction(home, action, adapter);
  await assert.rejects(coordinateAction(home, { ...action, id: "another" }, adapter), /in use/);
  assert.equal(await first, "unknown");
  assert.equal(await coordinateAction(home, action, adapter), "unknown");
  await assert.rejects(coordinateAction(home, { ...action, id: "another" }, adapter), /Reconcile/);
  observed = "applied";
  assert.equal(await coordinateAction(home, action, adapter), "applied");
  assert.equal(await coordinateAction(home, action, adapter), "applied");
  observed = "absent";
  assert.equal(await coordinateAction(home, action, adapter), "unknown");
  assert.equal(writes, 1);
});

test("CLI resumes a persisted plan in a separate process and preserves the original checkout", t => {
  const { opts, git } = fixture(t);
  const cli = path.resolve("dist/src/cli.js");
  const run = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [
    cli, ...args, "--config", opts.configPath, "--home", opts.homeDir,
  ], { cwd: opts.homeDir, windowsHide: true, encoding: "utf8" }));
  const paused = run("run", opts.specPath);
  assert.equal(paused.status, "paused_for_approval");
  const approved = run("resume", paused.runId, "--approve");
  assert.equal(approved.status, "passed");
  assert.equal(approved.workspace.commitSha, null);
  assert.equal(git("status", "--porcelain"), "");
});

test("changed host commit permission and modified plan invalidate prior approval requests", async t => {
  const { opts } = fixture(t);
  const paused = await runWorkOrder(opts);
  const approval = { ...opts, runId: paused.runId, approve: true };
  const saved = fs.readFileSync(opts.configPath, "utf8");
  const config = JSON.parse(saved);
  config.runtime.commitMode = "commit";
  fs.writeFileSync(opts.configPath, JSON.stringify(config));
  await assert.rejects(resumeRun(approval), /permissions/);
  fs.writeFileSync(opts.configPath, saved);
  fs.writeFileSync(path.join(opts.homeDir, "runs", paused.runId, "plan.json"), "{}");
  await assert.rejects(resumeRun(approval), /Plan changed/);
  assert.equal(fs.existsSync(paused.workspace.worktreePath), false);
});

test("a process crash after a write leaves a pending action that must be queried again", async t => {
  const home = temp(t);
  const action = { id: "send", action: "deliver", target: "object", environment: "test", scope: "one", version: "v1" };
  const child = `
    import { coordinateAction } from "./dist/src/kernel/index.js";
    const action = ${JSON.stringify(action)};
    await coordinateAction(process.argv[1], action, {
      query: async () => "absent",
      authorize: async () => ({ ...action, expiresAt: new Date(Date.now() + 60000).toISOString() }),
      execute: async () => process.exit(0),
    });
    process.exit(1);`;
  execFileSync(process.execPath, ["--input-type=module", "-e", child, home], { windowsHide: true });
  let reads = 0;
  const result = await coordinateAction(home, action, {
    query: async () => { reads++; return "applied"; },
    authorize: async () => assert.fail("already applied"),
    execute: async () => assert.fail("duplicate write"),
  });
  assert.equal(reads, 1);
  assert.equal(result, "applied");
});

test("host workspace collision neither adopts nor cleans someone else's directory", async t => {
  const { opts } = fixture(t);
  const kernel = createFactoryKernel({ homeDir: opts.homeDir, autoSeedDefaultFactory: false });
  kernel.factories.register({ configPath: opts.configPath });
  const runId = "collision";
  const workspace = path.join(opts.homeDir, "trees", runId);
  fs.mkdirSync(workspace, { recursive: true });
  const file = path.join(workspace, "keep.txt");
  fs.writeFileSync(file, "keep");
  const result = await kernel.sessions.start({ specPath: opts.specPath, approve: true, runId });
  assert.equal(result.status, "failed_error");
  await assert.rejects(kernel.sessions.clean(runId), /does not own/);
  assert.equal(fs.readFileSync(file, "utf8"), "keep");
});

function nodeFixture(t: TestContext) {
  const { opts, spec } = fixture(t);
  const init = () => createFactoryKernel({ homeDir: opts.homeDir, autoSeedDefaultFactory: false });
  const kernel = init();
  kernel.factories.register({ configPath: opts.configPath });
  const config = JSON.parse(fs.readFileSync(opts.configPath, "utf8"));
  const update = () => fs.writeFileSync(opts.configPath, JSON.stringify(config));
  const order = (id: string, executionNodes: ExecutionNode[] = [], extra = {}) => {
    const specPath = path.join(opts.homeDir, id + ".json");
    fs.writeFileSync(specPath, JSON.stringify({
      ...spec, metadata: { ...spec.metadata, id, riskLevel: "green" }, executionNodes, ...extra,
    }));
    return { specPath, factoryId: "demo" };
  };
  return { kernel, init, config, update, order, opts, spec };
}

test("dependencies wait before plan, pin the latest successful run and reject cycles and stale approvals", async t => {
  const { kernel, order, init, spec } = nodeFixture(t);
  const downstream = order("consume", [{ id: "ready", kind: "work_order", specId: "produce" }]);
  const wait = await kernel.sessions.start(downstream);
  assert.equal(wait.receipt?.wait?.reason, "dependencies");
  assert.deepEqual(wait.receipt?.providersUsed, []);
  const other = order("another", [], { metadata: { ...spec.metadata, id: "produce", requirementId: "another" } });
  const unrelated = await kernel.sessions.start(other);
  assert.equal(unrelated.status, "paused_for_approval");
  await kernel.sessions.approve(unrelated.sessionId, { decision: "approve" });
  await assert.rejects(kernel.sessions.resume(wait.sessionId), /not ready/);
  const upstream = order("produce");
  const produced = await kernel.sessions.start(upstream);
  const resumed = await init().sessions.resume(wait.sessionId);
  assert.equal(resumed.status, "passed", resumed.receipt?.nextAction);
  assert.equal(resumed.receipt?.dependencyRuns?.produce, produced.sessionId);
  const review = await kernel.sessions.start(order("review", [
    { id: "validate", kind: "work_order", specId: "produce" }, { id: "signoff", kind: "approval" },
  ]));
  assert.equal(review.receipt?.wait?.nodeId, "signoff");
  await kernel.sessions.start({ ...upstream, mode: "plan" });
  await assert.rejects(kernel.sessions.approve(review.sessionId, { decision: "approve", approvalId: review.receipt?.wait?.approvalId }), /Dependency run changed/);
  assert.equal((await kernel.sessions.start(downstream)).status, "waiting_inputs");
  const a = order("aa", [{ id: "require-b", kind: "work_order", specId: "bb" }]);
  const b = order("bb", [{ id: "require-a", kind: "work_order", specId: "aa" }]);
  assert.equal((await kernel.sessions.start(a)).status, "waiting_inputs");
  assert.match((await kernel.sessions.start(b)).receipt!.nextAction, /Cyclic/);
});

test("resource selection excludes expired or disabled hosts, reserves exclusively and releases after failure", async t => {
  const { config, update, order, kernel, opts } = nodeFixture(t);
  const resource: ExecutionNode = { id: "host", kind: "resource", capabilities: ["linux", "browser"] };
  const task = order("select", [resource], {
    gates: { deterministic: [{ name: "bound", command: 'node -e "process.exit(process.env.SF_RESOURCE_ID===\'available\'?0:1)"' }] },
  });
  const host = { capabilities: ["browser", "linux"] };
  config.runtime.resources = {
    disabled: { ...host, enabled: false }, expired: { ...host, expiresAt: new Date(0).toISOString() },
    partial: { capabilities: ["browser"] },
  };
  update();
  const wait = await kernel.sessions.start(task);
  assert.equal(wait.receipt?.wait?.reason, "resources");
  assert.equal(fs.existsSync(wait.receipt!.workspace.worktreePath), false);
  config.runtime.resources.available = host;
  update();
  const crash = order("fault", [resource]);
  const run = await runWorkOrder({ ...opts, specPath: crash.specPath, onEvent(type, event) {
    if (type === "stage.changed" && event.stage === "build") {
      config.runtime.resources.available.enabled = false;
      update();
    }
  } });
  assert.equal(run.status, "failed_error");
  assert.match(run.nextAction, /resource is no longer available/);
  config.runtime.resources.available.enabled = true;
  update();
  const { reserveResource } = await import("../src/engine/execution-nodes.js");
  const held = reserveResource(opts.homeDir, ["available"])!;
  try {
    assert.equal((await kernel.sessions.start(task)).receipt?.wait?.reason, "resources");
    config.runtime.resources.spare = { capabilities: [...host.capabilities, "extra"] };
    update();
    assert.equal((await kernel.sessions.start(crash)).receipt?.resourceId, "spare");
  } finally {
    held.release();
  }
  const resumed = await kernel.sessions.resume(wait.sessionId);
  assert.equal(resumed.status, "passed", resumed.receipt?.nextAction);
  assert.equal(resumed.receipt?.resourceId, "available");
  assert.ok(resumed.receipt!.waitingMs! >= 0);
});

function judgeFixture(t: TestContext) {
  const f = nodeFixture(t);
  const { config, update } = f;
  const question = { id: "ready", primitive: "yes_no", proposition: "Does the evidence meet the stated criteria?" };
  config.decisionUnits = {
    judge: { kind: "decision-api", model: "judge", baseUrl: "http://localhost" },
    llm: { kind: "openai-compatible", model: "llm", baseUrl: "http://localhost" },
  };
  config.decisionGates = {
    judge: { unit: "judge", minConfidence: 0.9, questions: [question] },
    llm: { unit: "llm", minConfidence: 0.9, questions: [question] },
    mandatory: { unit: "judge", downstream: "gate", questions: [question] },
  };
  update();
  let probability = 0.98;
  const calls = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    return Response.json(request.model === "judge"
      ? { answers: { ready: { noul: probability } } }
      : { choices: [{ message: { content: JSON.stringify({ ready: { answer: true, confidence: probability } }) } }] });
  });
  return { ...f, calls, score: (p: number) => { probability = p; } };
}

test("legacy wait rejects a swapped approval receipt before direct resume", async t => {
  const { opts } = fixture(t);
  const first = await runWorkOrder(opts);
  const other = await runWorkOrder(opts);
  const dir = path.join(opts.homeDir, "runs", first.runId);
  const statePath = path.join(dir, "state.json");
  const receiptPath = path.join(dir, "receipt.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  delete state.approvalHistory;
  fs.writeFileSync(statePath, JSON.stringify(state));
  fs.writeFileSync(receiptPath, JSON.stringify(other));
  const resume = { ...opts, runId: first.runId, approve: true };
  await assert.rejects(resumeRun(resume), /Stale waiting receipt/);
  assert.deepEqual(JSON.parse(fs.readFileSync(statePath, "utf8")), state);
  assert.equal(fs.existsSync(first.workspace.worktreePath), false);
  fs.writeFileSync(receiptPath, JSON.stringify(first));
  assert.equal((await resumeRun(resume)).status, "passed");
});

test("active workflow rejects a relative project target resolving to a different work order repository", async t => {
  const { kernel, opts, spec } = nodeFixture(t);
  const repo = spec.target.repo;
  fs.writeFileSync(path.join(repo, "SOP.md"), "- 单元测试\n- 构建");
  fs.writeFileSync(path.join(repo, "Makefile"), "test:\n\tfixture\nbuild:\n\tfixture\n");
  fs.writeFileSync(path.join(opts.homeDir, "projects", "sample.json"), JSON.stringify({
    apiVersion: "software-factory/v1", kind: "ProjectConfig", metadata: { id: "sample", name: "Sample" },
    target: { repo: "repo", baseBranch: "main" },
  }));
  const trace = (requirementId: string) => ({
    requirementId, events: ["test", "build"].map(step => ({ step, status: "passed" as const, evidenceRef: "proof" })),
  });
  const options = { history: [trace("train")], replay: [trace("heldout")] };
  const { tree } = await kernel.projects.onboard("sample", options, "demo");
  const workflow = await kernel.workflows.save("sample", tree, options, "demo");
  kernel.workflows.activate("sample", workflow.version, "demo");
  const nested = path.join(opts.homeDir, "nested");
  fs.mkdirSync(path.join(nested, "repo"), { recursive: true });
  const specPath = path.join(nested, "order.json");
  fs.writeFileSync(specPath, JSON.stringify({ ...spec, project: "sample", target: undefined }));
  const run = { specPath, factoryId: "demo", runId: "relative-target" };
  await assert.rejects(kernel.sessions.start(run), /repository mismatch/);
  assert.equal(fs.existsSync(path.join(opts.homeDir, "runs", run.runId)), false);
  fs.writeFileSync(specPath, JSON.stringify({ ...spec, project: "sample", target: { repo: "../repo" } }));
  const paused = await kernel.sessions.start(run);
  assert.equal(paused.receipt?.workflowVersion, workflow.version);
  assert.equal(paused.receipt?.wait?.reason, "yellow_gate_approval");
});

test("expired node approval waits for renewal without repeating valid confirmations or planning", async t => {
  const { kernel, init, order } = nodeFixture(t);
  const first = await kernel.sessions.start(order("renew", [
    { kind: "approval", id: "aa" }, { kind: "approval", id: "bb" },
  ]));
  const id = first.sessionId;
  const approval = { decision: "approve" as const, approvalId: first.receipt!.wait!.approvalId };
  const expires = Date.now() + 60_000;
  const second = await kernel.sessions.approve(id, { ...approval, approvalExpiresAt: new Date(expires).toISOString() });
  assert.equal(second.receipt?.wait?.nodeId, "bb");
  const realNow = Date.now;
  t.mock.method(Date, "now", () => realNow() + 61_000);
  const renewed = await init().sessions.approve(id, { decision: "approve", approvalId: second.receipt!.wait!.approvalId });
  assert.equal(renewed.receipt?.wait?.nodeId, "aa");
  assert.equal(renewed.receipt?.confirmations?.aa?.status, "review");
  assert.equal(renewed.receipt?.confirmations?.bb?.status, "confirmed");
  assert.equal(fs.existsSync(renewed.receipt!.workspace.worktreePath), false);
  await assert.rejects(init().sessions.approve(id, approval), /stale approval/);
  const done = await init().sessions.approve(id, { decision: "approve", approvalId: renewed.receipt!.wait!.approvalId });
  assert.equal(done.status, "passed", done.receipt?.nextAction);
  const detail = await init().sessions.get(id);
  assert.deepEqual(detail.state.approvalHistory?.map(row => row.nodeId), ["aa", "bb", "aa"]);
  assert.equal(detail.nodeInstances?.find(n => n.nodeId === "plan")?.attempts, 1);
  assert.equal(detail.nodeInstances?.find(n => n.nodeId === "build")?.attempts, 1);
});

test("intake approval cannot approve the yellow gate or replay after restart", async t => {
  const { kernel, order, init, config, update, score, spec } = judgeFixture(t);
  config.decisionGates.intake = { ...config.decisionGates.judge, onLowConfidence: "escalate_human" };
  update();
  score(0.55);
  const intake = await kernel.sessions.start(order("intake-review", [], {
    metadata: { ...spec.metadata, id: "intake-review" },
  }));
  const id = intake.sessionId;
  assert.equal(intake.receipt?.wait?.reason, "decision_gate_escalation");
  const first = { decision: "approve" as const, approvalId: intake.receipt?.wait?.approvalId };
  assert.ok(first.approvalId);
  const yellow = await init().sessions.approve(id, first);
  assert.equal(yellow.receipt?.wait?.reason, "yellow_gate_approval");
  assert.notEqual(yellow.receipt?.wait?.approvalId, first.approvalId);
  assert.equal(fs.existsSync(yellow.receipt!.workspace.worktreePath), false);
  await assert.rejects(init().sessions.approve(id, first), /stale approval/);
  const waiting = await init().sessions.get(id);
  assert.equal(waiting.nodeInstances?.find(n => n.nodeId === "decision:intake")?.status, "passed");
  assert.equal(waiting.nodeInstances?.find(n => n.nodeId === "plan")?.attempts, 1);
  assert.equal(waiting.progress?.interventionCount, 1);
  const second = { decision: "approve" as const, approvalId: yellow.receipt!.wait!.approvalId };
  const done = await init().sessions.approve(id, second);
  assert.equal(done.status, "passed", done.receipt?.nextAction);
  await assert.rejects(init().sessions.approve(id, second), /not 'paused_for_approval'/);
  const final = await init().sessions.get(id);
  assert.equal(final.progress?.interventionCount, 2);
  assert.equal(final.nodeInstances?.find(n => n.nodeId === "build")?.attempts, 1);
  assert.deepEqual(final.state.approvalHistory?.map(row => row.scope), ["resume:intake", "resume:yellow-gate"]);
});

test("factory decision gates confirm individual nodes without substituting for a human or yellow gate", async t => {
  const { order, kernel, init, opts, calls, spec, score } = judgeFixture(t);
  const shared = path.join(opts.homeDir, "pipelines");
  fs.mkdirSync(shared);
  fs.writeFileSync(path.join(shared, "flow.json"), JSON.stringify({
    apiVersion: "software-factory/v1", kind: "PipelineConfig", metadata: { id: "flow", name: "Flow" },
    executionNodes: [{ kind: "approval", id: "judge-check", decisionGate: "judge" }],
  }));
  const task = order("judge-order", [
    { kind: "approval", id: "llm-check", decisionGate: "llm" },
    { kind: "approval", id: "required", decisionGate: "mandatory" },
  ], { pipeline: "flow", metadata: { ...spec.metadata, id: "judge-order" } });
  const first = await kernel.sessions.start(task);
  assert.equal(first.receipt?.wait?.nodeId, "required");
  assert.equal(first.receipt?.confirmations?.["judge-check"]?.source, "model");
  assert.equal(first.receipt?.confirmations?.["llm-check"]?.status, "confirmed");
  assert.equal(calls.mock.callCount(), 2);
  const approval = { decision: "approve" as const, approvalId: first.receipt?.wait?.approvalId };
  const second = await init().sessions.approve(first.sessionId, approval);
  await assert.rejects(kernel.sessions.approve(first.sessionId, approval), /stale approval/);
  assert.equal(second.receipt?.wait?.reason, "yellow_gate_approval");
  assert.equal(calls.mock.callCount(), 2);
  const done = await kernel.sessions.approve(first.sessionId, { decision: "approve", approvalId: second.receipt?.wait?.approvalId });
  assert.equal(done.status, "passed", done.receipt?.nextAction);
  assert.equal((await kernel.sessions.get(first.sessionId)).progress?.interventionCount, 2);
  score(0.65);
  const unsure = await kernel.sessions.start(order("unsure", [], { pipeline: "flow" }));
  assert.equal(unsure.receipt?.wait?.reason, "node_review");
  assert.equal(unsure.receipt?.confirmations?.["judge-check"]?.decision?.confidence, 0.65);
  await kernel.sessions.approve(unsure.sessionId, { decision: "reject", approvalId: unsure.receipt?.wait?.approvalId });
  assert.equal((await kernel.sessions.get(unsure.sessionId)).progress?.interventionCount, 1);
  score(0.01);
  const negative = await kernel.sessions.start(order("negative", [], { pipeline: "flow" }));
  assert.equal(negative.status, "paused_for_approval");
  await kernel.sessions.cancel(negative.sessionId);
  assert.equal((await kernel.sessions.get(negative.sessionId)).progress?.interventionCount, 1);
  score(0.98);
  const auto = await kernel.sessions.start(order("auto", [], { pipeline: "flow" }));
  assert.equal(auto.status, "passed");
  assert.equal((await kernel.sessions.get(auto.sessionId)).progress?.interventionCount, 0);
});

test("versioned host observations survive restart, deduplicate and separate delivery from live evidence", async t => {
  const { order, kernel, init, calls, score } = judgeFixture(t);
  const release = { kind: "pipeline", version: "build-7", environment: "demo" } as const;
  const task = order("ship", [
    { kind: "delivery", id: "evidence", target: "reports", decisionGate: "llm" },
    { ...release, id: "deploy", decisionGate: "judge" },
    { ...release, id: "effective", live: true },
  ]);
  const { sessionId, receipt } = await kernel.sessions.start(task);
  assert.equal(receipt?.status, "passed");
  const initial = (await kernel.sessions.get(sessionId)).progress!;
  assert.equal(initial.delivery, "pending");
  assert.equal(initial.live, "unknown");
  const binding = { runId: sessionId, receiptDigest: initial.receiptDigest!, evidenceRef: "ref-001" };
  const delivery: NodeObservation = {
    ...binding, eventId: "d1", nodeId: "evidence", kind: "delivery", target: "reports", revision: 1, status: "delivered",
  };
  const observe = (event: NodeObservation) => init().sessions.observe(sessionId, async () => event);
  await assert.rejects(observe({ ...delivery, target: "wrong" }), /target/);
  await assert.rejects(observe({ ...delivery, receiptDigest: "wrong" }), /binding/);
  await assert.rejects(observe({ ...delivery, runId: "wrong" }), /binding/);
  assert.equal(calls.mock.callCount(), 0);
  score(0.6);
  assert.equal((await observe(delivery)).delivery, "review");
  assert.equal((await observe(delivery)).observations.length, 1);
  assert.equal(calls.mock.callCount(), 1);
  await assert.rejects(observe({ ...delivery, status: "failed" }), /Conflicting/);
  const confirmed = await kernel.sessions.reviewObservation(sessionId, "d1", "confirm");
  assert.equal(confirmed.delivery, "confirmed");
  assert.equal(confirmed.live, "unknown");
  assert.equal((await init().sessions.reviewObservation(sessionId, "d1", "confirm")).interventionCount, 1);
  const deployed: NodeObservation = {
    ...binding, ...release, eventId: "p1", nodeId: "deploy", revision: 2, status: "succeeded",
  };
  const live: NodeObservation = { ...deployed, nodeId: "effective", eventId: "p2", revision: 3, status: "live" };
  await assert.rejects(observe({ ...live, version: "old" }), /version/);
  await assert.rejects(observe({ ...live, environment: "other" }), /environment/);
  await assert.rejects(observe({ ...deployed, status: "live" }), /status/);
  score(0.99);
  assert.equal((await observe(live)).live, "unknown");
  assert.equal((await observe(deployed)).live, "confirmed");
  assert.equal(calls.mock.callCount(), 2);
  assert.equal((await observe({ ...deployed, status: "rolled_back", revision: 4, eventId: "p3" })).live, "rolled_back");
  await assert.rejects(observe({ ...deployed, revision: 1, eventId: "old" }), /Stale/);
  assert.equal((await observe({ ...deployed, revision: 5, eventId: "p4" })).live, "unknown");
  const action = { id: "manual-1", kind: "unblock" } as const;
  await kernel.sessions.recordIntervention(sessionId, action);
  const counted = await init().sessions.recordIntervention(sessionId, action);
  assert.equal(counted.interventionCount, 2);
  assert.equal(kernel.sessions.byRequirement("demo-1")[0]?.interventionCount, 2);
  const updated = await init().sessions.get(sessionId);
  assert.deepEqual(updated.receipt?.evidence, { local: "passed", delivery: "unknown", live: "unknown" });
  assert.equal(updated.progress?.delivery, "confirmed");
  assert.equal(updated.progress?.observations.length, 5);
});

test("invalid node policies fail closed and cannot shadow an inherited approval", t => {
  const { spec } = fixture(t);
  for (const node of [
    { id: "bad", kind: "approval", decisionGate: "" },
    { id: "bad", kind: "resource", capabilities: [] },
    { id: "bad", kind: "work_order", specId: spec.metadata.id },
    { id: "bad", kind: "pipeline", version: "v1" },
    { id: "bad", kind: "delivery" },
    { id: "bad", kind: "missing" }, null,
  ]) assert.equal(validateWorkOrder({ ...spec, executionNodes: [node] }).valid, false);
  assert.equal(validateWorkOrder({
    ...spec, executionNodes: [{ id: "check", kind: "approval", decisionGate: "judge" }],
  }, undefined, { pipeline: {
    apiVersion: "software-factory/v1", kind: "PipelineConfig", metadata: { id: "demo", name: "Demo" },
    executionNodes: [{ id: "check", kind: "approval" }],
  } }).valid, false);
});

test("SDK and CLI processes sharing a resource cannot build at the same time", async t => {
  const { config, update, order, opts } = nodeFixture(t);
  config.runtime.resources = { worker: { capabilities: ["one"] } };
  update();
  const node: ExecutionNode = { kind: "resource", id: "exclusive", capabilities: ["one"] };
  const first = order("first", [node]);
  const next = order("second", [node]);
  let other: { runId: string; status: string; wait: { reason: string } } | undefined;
  const result = await runWorkOrder({ ...opts, specPath: first.specPath, onEvent(type, event) {
    if (type !== "stage.changed" || event.stage !== "build") return;
    const output = execFileSync(process.execPath, [
      path.resolve("dist/src/cli.js"), "run", next.specPath, "--config", opts.configPath, "--home", opts.homeDir,
    ], { cwd: opts.homeDir, windowsHide: true, encoding: "utf8", timeout: 15_000 });
    other = JSON.parse(output);
  } });
  assert.equal(result.status, "passed");
  assert.equal(other?.status, "waiting_inputs");
  assert.equal(other.wait.reason, "resources");
  assert.equal((await resumeRun({ ...opts, runId: other.runId })).status, "passed");
});

test("changing a judge after local completion cannot confirm evidence under a different policy", async t => {
  const { order, kernel, config, update, calls } = judgeFixture(t);
  const start = await kernel.sessions.start(order("policy", [
    { id: "delivery", kind: "delivery", target: "archive", decisionGate: "mandatory" },
  ]));
  config.decisionGates.mandatory = config.decisionGates.judge;
  update();
  const { progress } = await kernel.sessions.get(start.sessionId);
  const after = await kernel.sessions.observe(start.sessionId, async () => ({
    eventId: "evt", runId: start.sessionId, nodeId: "delivery", kind: "delivery", target: "archive",
    receiptDigest: progress!.receiptDigest!, evidenceRef: "ref", revision: 1, status: "delivered",
  }));
  assert.equal(after.delivery, "review");
  assert.equal(calls.mock.callCount(), 0);
});

test("local event subscription checks the right dependency on startup and resumes a chain without polling", async t => {
  const { kernel, init, order } = nodeFixture(t);
  const rows: ReadySessionResult[] = [];
  const downstream = await kernel.sessions.start(order("last-task", [{ id: "middle", kind: "work_order", specId: "middle-task" }]));
  const middle = await kernel.sessions.start(order("middle-task", [{ id: "first", kind: "work_order", specId: "first-task" }]));
  const restarted = init();
  const watcher = watchReadySessions(restarted, "demo", r => rows.push(r));
  t.after(() => watcher.stop());
  await watcher.idle();
  assert.deepEqual(rows.map(r => r.result?.outcome), ["waiting", "waiting"]);
  const unrelated = await restarted.sessions.start(order("unrelated-task"));
  assert.equal(unrelated.status, "passed");
  await watcher.idle();
  assert.equal(rows.length, 2);
  await restarted.sessions.start(order("first-task"));
  await watcher.idle();
  for (const id of [middle.sessionId, downstream.sessionId]) {
    const detail = await restarted.sessions.get(id);
    assert.equal(detail.state.status, "passed", JSON.stringify(rows));
    assert.equal(detail.progress?.interventionCount, 0);
    assert.equal(rows.filter(r => r.runId === id && r.result?.outcome === "resumed").length, 1);
  }
});

test("approval signals require a fresh host decision bound to the waiting receipt, never a payload flag", async t => {
  const { kernel, init, order } = nodeFixture(t);
  const { sessionId } = await kernel.sessions.start(order("approval-task", [{ id: "consent", kind: "approval" }]));
  const first = await kernel.sessions.get(sessionId);
  const signal: SessionSignal = { factoryId: "demo", runId: sessionId, trigger: "approval",
    eventId: "ask", receiptDigest: first.progress!.receiptDigest! };
  const proof: SignalHost["readApproval"] = async req => ({
    ...req, decision: "approved", expiresAt: new Date(Date.now() + 60000).toISOString(), evidenceRef: "decision-1",
  });
  await assert.rejects(kernel.sessions.signal({ ...signal, ...{ approve: true } }), /Invalid session/);
  assert.equal((await kernel.sessions.signal(signal)).outcome, "waiting");
  assert.equal((await init().sessions.signal(signal, { readApproval: proof })).outcome, "duplicate");
  for (const [index, change] of [{ expiresAt: new Date(0).toISOString() }, { nodeId: "other" },
    { approvalId: "stale" }, { receiptDigest: "old" }, { factoryId: "wrong" }].entries()) {
    await assert.rejects(kernel.sessions.signal({ ...signal, eventId: "bad-" + index }, {
      readApproval: async req => ({ ...(await proof(req))!, ...change }),
    }), /approval binding/);
  }
  assert.equal(fs.existsSync(first.state.worktreePath), false);
  const approved = { ...signal, eventId: "accept" };
  const result = await kernel.sessions.signal(approved, { readApproval: proof });
  assert.equal(result.status, "passed");
  assert.equal((await init().sessions.signal(approved)).outcome, "duplicate");
  assert.equal((await kernel.sessions.get(sessionId)).progress?.interventionCount, 1);
  await assert.rejects(kernel.sessions.signal({ ...approved, eventId: "again" }), /Stale/);
});

test("node signals persist across interruption, bind fresh evidence, deduplicate and stop after rollback", async t => {
  const { kernel, init, order } = nodeFixture(t);
  const stage = { kind: "pipeline", environment: "test", version: "v9" } as const;
  const { sessionId } = await kernel.sessions.start(order("pipeline-event", [
    { ...stage, id: "check" }, { ...stage, id: "preview" }, { ...stage, id: "observe", live: true },
  ]));
  const { progress } = await kernel.sessions.get(sessionId);
  const signal: SessionSignal = { eventId: "initial", factoryId: "demo", runId: sessionId,
    receiptDigest: progress!.receiptDigest!, trigger: "observation", nodeId: "check" };
  const calls: string[] = [];
  let mode: "crash" | "running" | "passed" | "rollback" = "crash";
  const host: SignalHost = { queryNode: async ({ node, revision, eventId, runId, receiptDigest }) => {
    calls.push(node.id);
    if (mode === "crash" && node.id === "preview") throw new Error("interrupted");
    return { ...stage, nodeId: node.id, runId, receiptDigest, eventId, revision, evidenceRef: "proof-" + revision,
      status: mode === "rollback" ? "rolled_back" : mode === "running" && node.id === "preview" ? "running"
        : node.id === "observe" ? "live" : "succeeded" };
  } };
  await assert.rejects(kernel.sessions.signal(signal, host), /interrupted/);
  assert.deepEqual(calls, ["check", "preview"]);
  mode = "running";
  const next = init();
  const recovered = await next.sessions.recoverSignals(sessionId, "demo", host);
  assert.equal(recovered[0]?.nodeId, "preview");
  assert.deepEqual(calls, ["check", "preview", "preview"]);
  assert.equal((await next.sessions.signal(signal, host)).outcome, "duplicate");
  assert.equal(calls.length, 3);
  await assert.rejects(next.sessions.signal({ ...signal, nodeId: "observe" }, host), /Conflicting/);
  mode = "passed";
  const ready = { ...signal, nodeId: "preview", eventId: "updated" };
  assert.equal((await next.sessions.signal(ready, host)).outcome, "advanced");
  assert.deepEqual(calls.slice(3), ["preview", "observe"]);
  assert.equal((await next.sessions.get(sessionId)).progress?.live, "confirmed");
  mode = "rollback";
  const rollback = await next.sessions.signal({ ...signal, eventId: "rollback" }, host);
  assert.equal(rollback.nodeId, "check");
  assert.deepEqual(calls.slice(5), ["check"]);
  assert.equal((await init().sessions.get(sessionId)).progress?.live, "rolled_back");
  assert.deepEqual((await init().sessions.get(sessionId)).progress?.pipeline?.map(n => n.status),
    ["rolled_back", "blocked", "blocked"]);
  assert.equal((await next.sessions.signal(ready, host)).outcome, "duplicate");
  assert.equal((await next.sessions.get(sessionId)).progress?.live, "rolled_back");
});

test("foreground signals accept only readiness hints and recheck resources and factory scope", async t => {
  const { kernel, order, config, update, opts } = nodeFixture(t);
  const resource: ExecutionNode = { kind: "resource", id: "host", capabilities: ["linux"] };
  const pending = await kernel.sessions.start(order("queue-test", [resource]));
  const runId = pending.sessionId;
  const { progress } = await kernel.sessions.get(runId);
  const msg = { factoryId: "demo", runId, receiptDigest: progress!.receiptDigest!, trigger: "resources" };
  const invoke = (rows: unknown[]) => execFileSync(process.execPath, [
    path.resolve("dist/src/cli.js"), "signals", "--factory", "demo", "--home", opts.homeDir,
  ], { cwd: opts.homeDir, windowsHide: true, encoding: "utf8", input: rows.map(r => JSON.stringify(r)).join("\n"), stdio: "pipe" });
  assert.throws(() => invoke([{ ...msg, eventId: "foreign", factoryId: "other" }]));
  assert.throws(() => invoke([{ ...msg, eventId: "flag", approve: true }]));
  assert.throws(() => invoke([{ ...msg, eventId: "grant", trigger: "approval" }]));
  assert.equal(JSON.parse(invoke([{ ...msg, eventId: "missing" }])).outcome, "waiting");
  config.runtime.resources = { worker: { capabilities: ["linux"] } };
  update();
  const ready = { ...msg, eventId: "ready" };
  assert.deepEqual(invoke([ready, ready]).trim().split("\n").map(s => JSON.parse(s).outcome), ["resumed", "duplicate"]);
  const done = await kernel.sessions.get(runId);
  assert.equal(done.state.status, "passed");
  assert.equal(done.progress?.interventionCount, 0);
  assert.equal(done.events.filter(e => e.type === "session.signal").length, 2);
});

test("project input event resumes a ready order and a stale observation cannot reuse expired inputs", async t => {
  const { kernel, order, spec } = nodeFixture(t);
  const project: ProjectConfig = {
    apiVersion: "software-factory/v1", kind: "ProjectConfig", metadata: { id: "sample", name: "Demo" }, target: spec.target,
    externalInputs: { artifact: { owner: "host" } },
    requiredGates: { deterministic: [{ name: "unit", command: "node --version", inputs: ["artifact"] }] },
  };
  const save = () => kernel.projects.upsert({ id: "sample", repo: spec.target.repo, config: project }, "demo");
  save();
  const { sessionId } = await kernel.sessions.start(order("needs-artifact", [{ kind: "delivery", id: "archive", target: "tests" }], { project: "sample" }));
  const seen: ReadySessionResult[] = [];
  const watcher = watchReadySessions(kernel, "demo", r => seen.push(r));
  t.after(() => watcher.stop());
  await watcher.idle();
  assert.equal(seen[0]?.result?.outcome, "waiting");
  project.externalInputs!.artifact!.version = "r1";
  save();
  await watcher.idle();
  const updated = await kernel.sessions.get(sessionId);
  assert.equal(updated.state.status, "passed", JSON.stringify(seen));
  const msg: SessionSignal = { factoryId: "demo", runId: sessionId, eventId: "seen", nodeId: "archive", trigger: "observation",
    receiptDigest: updated.progress!.receiptDigest! };
  const queryNode: SignalHost["queryNode"] = async ({ runId, receiptDigest, revision, eventId }) => ({
    eventId, revision, runId, receiptDigest, nodeId: "archive", kind: "delivery", target: "tests", status: "delivered", evidenceRef: "ack",
  });
  await kernel.sessions.signal(msg, { queryNode });
  await kernel.sessions.signal({ ...msg, eventId: "again" }, { queryNode });
  assert.equal((await kernel.sessions.get(sessionId)).progress?.observations.length, 1);
  project.externalInputs!.artifact!.version = "r2";
  save();
  await assert.rejects(kernel.sessions.signal({ ...msg, eventId: "late" }, { queryNode }), /Stale verification/);
  assert.equal((await kernel.sessions.get(sessionId)).progress?.observations.length, 1);
});

test("concurrent delivery, plan-only, and a changed branch cannot grant a second execution", async t => {
  const { kernel, init, order, spec } = nodeFixture(t);
  const task = order("event-guard", [], { metadata: spec.metadata });
  const pending = await kernel.sessions.start(task);
  const signalFor = async (runId: string): Promise<SessionSignal> => ({
    factoryId: "demo", runId, trigger: "approval", eventId: "ev", receiptDigest: (await kernel.sessions.get(runId)).progress!.receiptDigest!,
  });
  const readApproval: SignalHost["readApproval"] = async req => ({
    ...req, evidenceRef: "proof", expiresAt: new Date(Date.now() + 60000).toISOString(), decision: "approved",
  });
  const first = await signalFor(pending.sessionId);
  const concurrent = await Promise.allSettled([kernel, init()].map(k => k.sessions.signal(first, { readApproval })));
  assert.equal(concurrent.filter(r => r.status === "fulfilled" && r.value.outcome === "resumed").length, 1);
  assert.equal((await init().sessions.get(first.runId)).progress?.interventionCount, 1);
  const dry = await kernel.sessions.start({ ...task, mode: "plan" });
  await assert.rejects(kernel.sessions.signal(await signalFor(dry.sessionId), { readApproval }), /does not match/);
  const changed = await kernel.sessions.start(task);
  const old = await signalFor(changed.sessionId);
  execFileSync("git", ["commit", "--allow-empty", "-m", "change"], { cwd: spec.target.repo, windowsHide: true });
  await assert.rejects(init().sessions.signal(old, { readApproval }), /base changed/);
  assert.equal(fs.existsSync(changed.receipt!.workspace.worktreePath), false);
  assert.equal((await kernel.sessions.get(changed.sessionId)).progress?.interventionCount, 0);
});

test("a process exit between adapter reads recovers only the outstanding checkpoint", async t => {
  const { kernel, order, init, opts } = nodeFixture(t);
  const stage = { kind: "pipeline", version: "r4", environment: "test" } as const;
  const { sessionId } = await kernel.sessions.start(order("crash-event", [
    { ...stage, id: "package" }, { ...stage, id: "accept" },
  ]));
  const signal: SessionSignal = {
    runId: sessionId, factoryId: "demo", eventId: "crash-event", trigger: "observation", nodeId: "package",
    receiptDigest: (await kernel.sessions.get(sessionId)).progress!.receiptDigest!,
  };
  const child = `
    import { createFactoryKernel } from "./dist/src/kernel/index.js";
    const kernel = createFactoryKernel({homeDir:process.argv[1]});
    await kernel.sessions.signal(JSON.parse(process.argv[2]), {
      queryNode: async ({ node, eventId, revision, runId, receiptDigest }) => {
        if(node.id==="accept") process.exit(0);
        return {eventId,revision,runId,receiptDigest,nodeId:node.id,version:node.version,environment:node.environment,
          kind:node.kind,status:"succeeded",evidenceRef:"first"};
      }
    });
    process.exit(1);`;
  execFileSync(process.execPath, ["--input-type=module", "-e", child, opts.homeDir, JSON.stringify(signal)], { windowsHide: true });
  const restarted = init();
  const calls: string[] = [];
  const results = await restarted.sessions.recoverSignals(sessionId, "demo", {
    queryNode: async ({ node, eventId, revision, runId, receiptDigest }) => {
      calls.push(node.id);
      return { ...stage, eventId, revision, runId, receiptDigest, nodeId: node.id, status: "succeeded", evidenceRef: "next" };
    },
  });
  assert.deepEqual(calls, ["accept"]);
  assert.equal(results[0]?.outcome, "advanced");
  assert.deepEqual(await restarted.sessions.recoverSignals(sessionId, "demo"), []);
  assert.deepEqual((await restarted.sessions.get(sessionId)).progress?.observations.map(o => o.event.evidenceRef), ["first", "next"]);
});

test("a signal cannot execute a different adapter node, supply raw data or clear a human gate", async t => {
  const { kernel, order } = nodeFixture(t);
  const stage = { kind: "pipeline", version: "v5", environment: "test" } as const;
  const start = await kernel.sessions.start(order("wrong-reader", [{ ...stage, id: "preview" }, { ...stage, id: "next" }]));
  const msg: SessionSignal = { runId: start.sessionId, factoryId: "demo", eventId: "trigger", trigger: "observation",
    nodeId: "preview", receiptDigest: (await kernel.sessions.get(start.sessionId)).progress!.receiptDigest! };
  await assert.rejects(kernel.sessions.signal({ ...msg, ...{ command: "untrusted" } }), /Invalid session/);
  await assert.rejects(kernel.sessions.signal({ ...msg, nodeId: "undeclared" }), /Invalid signal node/);
  for (const [index, bad] of [{ nodeId: "next" }, { version: "old" }, { environment: "other" }, { eventId: "forged" },
    { receiptDigest: "other" }, { revision: 90 }, { rawData: "private" }].entries()) {
    await assert.rejects(kernel.sessions.signal({ ...msg, eventId: "bad-" + index }, {
      queryNode: async ({ runId, receiptDigest, eventId, revision }) => ({
        ...stage, runId, receiptDigest, eventId, revision, status: "succeeded", nodeId: "preview", evidenceRef: "e", ...bad,
      }),
    }), /binding|mismatch|Unexpected/);
  }
  assert.equal((await kernel.sessions.get(start.sessionId)).progress?.observations.length, 0);
});

test("preview, compared yellow wait, host replacement and actual approval have distinct actions", async t => {
  const { opts, spec, projectPath } = fixture(t);
  fs.writeFileSync(projectPath, JSON.stringify({
    apiVersion: "software-factory/v1", kind: "ProjectConfig", metadata: { id: "sample", name: "Sample" }, target: spec.target,
  }));
  fs.writeFileSync(opts.specPath, JSON.stringify({ ...spec, project: "sample" }));
  const init = () => createFactoryKernel({ homeDir: opts.homeDir, autoSeedDefaultFactory: false });
  const kernel = init();
  const { runsDir } = kernel.factories.register({ configPath: opts.configPath });
  const start = { specPath: opts.specPath, factoryId: "demo" };
  const prior = await kernel.sessions.start({ ...start, mode: "plan" });
  const preview = await kernel.sessions.start({ ...start, mode: "plan", previousRunId: prior.sessionId });
  assert.doesNotMatch(preview.receipt!.nextAction, /--approve/);
  const sessions = () => init().sessions.list(start);
  assert(sessions().every(row => row.actions?.kind === "preview"));
  assert.deepEqual(kernel.exceptions.list({ category: "approval_required" }), []);
  const approvalList = () => init().approvals.list("sample", "demo");
  assert(!(await approvalList()).some(a => a.status === "pending"));
  await assert.rejects(kernel.sessions.approve(preview.sessionId, { decision: "approve" }), /preview/);
  const old = await kernel.sessions.get(prior.sessionId);
  const replacement = await kernel.sessions.get(preview.sessionId);
  const link = path.join(runsDir, prior.sessionId, "supersession.json");
  fs.writeFileSync(link, JSON.stringify({ runId: prior.sessionId, receiptDigest: old.progress!.receiptDigest,
    replacementRunId: preview.sessionId, replacementReceiptDigest: replacement.progress!.receiptDigest, evidenceRef: "decision-1" }));
  assert.equal(sessions().find(r => r.sessionId === prior.sessionId)?.actions?.kind, "superseded");
  await assert.rejects(kernel.sessions.resume(prior.sessionId, { continuePlan: true }), /superseded/);
  await assert.rejects(kernel.sessions.cancel(prior.sessionId), /read-only/);
  const pending = await init().sessions.resume(preview.sessionId, { continuePlan: true,
    expectedReceiptDigest: replacement.progress!.receiptDigest });
  assert.equal(pending.receipt?.wait?.reason, "yellow_gate_approval");
  assert(!pending.receipt?.operatorActions?.includes("approve"));
  assert.equal((await approvalList()).filter(a => a.status === "pending").length, 1);
  await assert.rejects(kernel.sessions.resume(preview.sessionId, { continuePlan: true }), /preview/);
  const success = await kernel.sessions.start({ ...start, approve: true });
  assert.equal(success.status, "passed");
  const compare = (await kernel.sessions.get(preview.sessionId)).summary.actions;
  assert.equal(compare?.kind, "compare");
  assert.equal(compare?.relatedRunId, success.sessionId);
  assert(!(await approvalList()).some(a => a.status === "pending"));
  assert((await approvalList()).some(a => a.status === "compare" && a.relatedRunId === success.sessionId));
  await assert.rejects(init().sessions.approve(preview.sessionId, { decision: "approve" }), /Compare newer/);
  await assert.rejects(init().sessions.resume(preview.sessionId, { approve: true, comparedRunId: "other" }), /Compare newer/);
  const released = await init().sessions.resume(preview.sessionId, { approve: true, comparedRunId: success.sessionId });
  assert.equal(released.status, "passed");
  assert.equal((await kernel.sessions.get(prior.sessionId)).summary.actions?.kind, "unavailable");
});

test("only explicit plan continuation can start green execution", async t => {
  const { kernel, order } = nodeFixture(t);
  const preview = await kernel.sessions.start({ ...order("green-preview"), mode: "plan" });
  await assert.rejects(kernel.sessions.resume(preview.sessionId, { approve: true }), /continue-plan/);
  await assert.rejects(kernel.sessions.resume(preview.sessionId, { continuePlan: true, approve: true }), /preview/);
  assert(!fs.existsSync(preview.receipt!.workspace.worktreePath));
  const run = await kernel.sessions.resume(preview.sessionId, { continuePlan: true });
  assert.equal(run.status, "passed");
  assert(!run.receipt?.operatorActions?.includes("approve"));
});
