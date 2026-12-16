import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { resumeRun, runWorkOrder, verifyRevision } from "../src/engine/orchestrator.js";
import { readTrace } from "../src/trace/store.js";
import { loadRunState } from "../src/engine/gate.js";
import { readRounds } from "../src/verifier/evidence.js";
import { fileURLToPath } from "node:url";
import { handleMcpJsonRpc } from "../src/mcp/handler.js";
import { startFactoryServer } from "../src/server/index.js";
import { bindVerifiedRun, createFactoryKernel, createRemoteFactoryClient, type ExecutionNode, type SignalHost } from "../src/kernel/index.js";

function fixture(t: TestContext, riskLevel = "green") {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-revision-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(homeDir, "repo");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.mkdirSync(path.join(homeDir, "holdout", "order"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  fs.writeFileSync(path.join(repo, "src/base.txt"), "before\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const baseSha = git("rev-parse", "HEAD");
  for (let i = 0; i < 17; i++) fs.writeFileSync(path.join(repo, "src", i + ".txt"), "change-" + i + "\n");
  git("add", ".");
  git("commit", "-qm", "candidate");
  const headSha = git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(repo, "src/0.txt"), "uncommitted");
  const configPath = path.join(homeDir, "factory.json");
  const specPath = path.join(homeDir, "spec.json");
  const scenarioPath = path.join(homeDir, "scenario.json");
  const write = (name: string, obj: unknown) => fs.writeFileSync(name, JSON.stringify(obj));
  const role = { primary: "mock" };
  const config = {
    apiVersion: "software-factory/v1", kind: "FactoryConfig", metadata: { name: "demo" },
    runtime: { silentExecMode: "node-hidden", runsDir: "./runs", worktreesDir: "./trees", commitMode: "commit", transportMode: "local-only" },
    providers: { mock: { kind: "mock", scenarioPath } }, roles: { planner: role, builder: role, reviewer: role },
  };
  const spec = {
    apiVersion: "software-factory/v1", kind: "WorkOrder", target: { repo, baseBranch: "main" },
    metadata: { id: "order", title: "Read-only", riskLevel, requirementId: "change" },
    intent: { goal: "Verify two commits", requirements: ["Verify all changed files"] },
    scope: { allowedPaths: ["src/**"] }, limits: { maxRepairRounds: 3, escalateAfterSameCause: 1 },
    gates: { review: { enabled: true, requireApprove: true } },
  };
  const scenario = { builds: { default: { operations: [{ action: "write", path: "src/written", content: "unexpected" }] } } };
  write(configPath, config);
  write(specPath, spec);
  write(scenarioPath, scenario);
  const opts = { baseSha, headSha, factoryId: "demo", unitId: "part-a", homeDir, configPath, specPath };
  const dir = (id: string) => path.join(homeDir, "runs", id);
  const journal = (id: string) => readTrace(dir(id)).events;
  const index = () => createHash("sha256").update(fs.readFileSync(path.join(repo, ".git/index"))).digest("hex");
  const before = { index: index(), branches: git("branch", "--list"), worktrees: git("worktree", "list", "--porcelain") };
  function assertReadOnly(runId: string) {
    const state = loadRunState(dir(runId));
    assert.equal(state.commitSha, null);
    assert.equal(state.repairRound, 0);
    assert.equal(git("rev-parse", "HEAD"), headSha);
    assert.equal(index(), before.index);
    assert.equal(git("branch", "--list"), before.branches);
    assert.equal(git("worktree", "list", "--porcelain"), before.worktrees);
    assert.equal(fs.readFileSync(path.join(repo, "src/0.txt"), "utf8"), "uncommitted");
    assert(!fs.existsSync(path.join(repo, "src/written")));
    assert(!fs.existsSync(state.worktreePath));
    assert(!journal(runId).some(e => e.stage === "build" || e.stage === "repair" || e.type === "workspace.patch"));
    assert(!state.nodes?.some(n => n.roleId === "builder"));
  }
  const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
  kernel.factories.register({ configPath });
  return { opts, dir, git, repo, config, spec, write, scenarioPath, assertReadOnly, journal, kernel };
}

test("a pinned review sees all 17 committed changes, never the dirty working copy, even in commit mode", async t => {
  const f = fixture(t);
  const result = await verifyRevision(f.opts);
  assert.equal(result.status, "passed", result.nextAction);
  assert.equal(result.workspace.changedFiles.length, 17);
  assert.match(result.revision!.changeDigest!, /^[a-f0-9]{64}$/);
  assert.equal(result.revision?.headSha, f.opts.headSha);
  const dir = f.dir(result.runId);
  const state = loadRunState(dir);
  const { requireReviewProof } = await import("../src/engine/review-evidence.js");
  for (const change of [{ factoryId: "other" }, { projectId: "other" }, { inputDigest: "wrong" },
    { baseSha: "a".repeat(40) }, { revision: { ...state.revision!, headSha: "b".repeat(40) } },
    { revision: { ...state.revision!, changeDigest: "c".repeat(64) } }]) {
    assert.throws(() => requireReviewProof(dir, { ...state, ...change }, 1, state.lastReview), /invalid_proof/);
  }
  const [round] = readRounds(dir, state);
  assert.equal(round?.changeDigest, result.revision?.changeDigest);
  const prompt = fs.readFileSync(path.join(dir, "logs/mock-prompts.jsonl"), "utf8");
  assert.match(prompt, /change-16/);
  assert.doesNotMatch(prompt, /uncommitted/);
  assert.deepEqual(f.journal(result.runId).filter(e => e.type === "dispatch.sent").map(e => e.stage), ["review"]);
  f.assertReadOnly(result.runId);
  await assert.rejects(f.kernel.sessions.start({ factoryId: "demo", specPath: f.opts.specPath,
    previousRunId: result.runId, wait: false }), /revision rerun/);
  const repeated = await f.kernel.sessions.verifyRevision({
    ...f.opts, previousRunId: result.runId, wait: true,
  });
  assert.equal(repeated.status, "passed");
  f.assertReadOnly(repeated.sessionId);
});

test("check failure, valid review refusal and mixed scope stop before repair or escalation", async t => {
  const f = fixture(t);
  f.write(f.opts.specPath, { ...f.spec, gates: { ...f.spec.gates, deterministic: [{ name: "test", command: "exit 7" }] } });
  const failed = await verifyRevision(f.opts);
  assert.equal(failed.status, "failed_error");
  if (process.platform === "darwin") {
    assert.match(failed.nextAction, /checks_failed/);
    assert.equal(failed.checks.at(-1)?.exitCode, 7);
  }
  assert.equal(f.journal(failed.runId).filter(e => e.type === "dispatch.sent").length, 0);
  f.assertReadOnly(failed.runId);
  f.write(f.opts.specPath, f.spec);
  f.write(f.scenarioPath, { review: { approved: false, blockers: ["process refusal"] } });
  const rejected = await verifyRevision(f.opts);
  assert.equal(rejected.status, "failed_error");
  assert.deepEqual(rejected.review?.blockers, ["process refusal"]);
  assert.match(rejected.nextAction, /review_rejected/);
  f.assertReadOnly(rejected.runId);
  f.write(f.opts.specPath, { ...f.spec, scope: { ...f.spec.scope, forbiddenPaths: ["src/12.txt"] } });
  const scope = await verifyRevision(f.opts);
  assert.equal(scope.status, "failed_scope_violation");
  assert.match(scope.workspace.scopeViolations[0]!, /12.txt/);
  f.assertReadOnly(scope.runId);
});

test("yellow verification preserves its operation across a pause, input drift cannot resume a writer", async t => {
  const f = fixture(t, "yellow");
  const paused = await verifyRevision(f.opts);
  assert.equal(paused.wait?.reason, "yellow_gate_approval");
  const dir = f.dir(paused.runId);
  const file = path.join(dir, "state.json");
  const state = loadRunState(dir);
  const resume = { configPath: f.opts.configPath, factoryId: "demo", runId: paused.runId, approve: true };
  assert(!fs.existsSync(state.worktreePath));
  f.write(file, { ...state, revision: undefined, currentStage: "build" });
  await assert.rejects(resumeRun(resume), /changed|snapshot/);
  f.write(file, { ...state, revision: { ...state.revision, headSha: f.opts.baseSha } });
  await assert.rejects(resumeRun(resume), /changed|snapshot/);
  f.write(file, state);
  const done = await resumeRun(resume);
  assert.equal(done.status, "passed", done.nextAction);
  f.assertReadOnly(paused.runId);
});

test("unknown objects, unsupported host checks and no-build stage lists fail closed", async t => {
  const f = fixture(t);
  const { inspectRevision } = await import("../src/workspace/revision.js");
  for (const subdir of ["src", ".git"]) {
    await assert.rejects(inspectRevision(path.join(f.repo, subdir), f.opts), /repository root/);
  }
  await assert.rejects(verifyRevision({ ...f.opts, headSha: "abc" }), /full Git/);
  await assert.rejects(verifyRevision({ ...f.opts, projectId: "unrelated" }), /project/);
  const missing = await verifyRevision({ ...f.opts, headSha: "a".repeat(40) });
  assert.equal(missing.status, "failed_error");
  assert.match(missing.nextAction, /Git objects/);
  f.assertReadOnly(missing.runId);
  const { headSha, baseSha, ...legacy } = f.opts;
  f.write(f.opts.specPath, { ...f.spec, pipeline: { stages: ["verify", "gate"] } });
  const blocked = await runWorkOrder(legacy);
  assert.equal(blocked.status, "failed_error");
  assert.match(blocked.nextAction, /excludes build/);
  f.assertReadOnly(blocked.runId);
  f.write(f.opts.specPath, { ...f.spec, gates: { ...f.spec.gates, holdout: [{ name: "hidden", type: "aap-recipe", recipeId: "fixture" }] } });
  const unsupported = await verifyRevision(f.opts);
  assert.equal(unsupported.status, "failed_error");
  assert.match(unsupported.nextAction, /AAP/);
  f.assertReadOnly(unsupported.runId);
});

test("real local command, holdout and CLI reviewer can write scratch only", async t => {
  const f = fixture(t);
  const guard = `
    const fs = require("node:fs"), path = require("node:path");
    const assert = require("node:assert/strict");
    for (const file of ["source", path.join(process.cwd(), ".git/index"), ${JSON.stringify(path.join(f.repo, "src/written"))}]) {
      assert.throws(() => fs.writeFileSync(file, "forbidden"));
    }
    fs.writeFileSync(path.join(process.env.TMPDIR, "result"), "permitted");
    assert(!process.env.SF_PRIVATE_SENTINEL);
  `;
  const check = path.join(f.opts.homeDir, "holdout/order/check.cjs");
  fs.writeFileSync(check, guard);
  f.write(f.opts.configPath, { ...f.config, roles: { ...f.config.roles, reviewer: { primary: "inspect" } },
    providers: { ...f.config.providers, inspect: { kind: "cli-agent", command: process.execPath, stdinPrompt: true, args: ["-e",
      guard + `process.stdin.resume();process.stdin.on("end", () => {
        assert.equal(fs.readFileSync("src/0.txt", "utf8"), "change-0\\n");
        console.log(JSON.stringify({approved:true,summary:"read-only",blockers:[],suggestions:[]}));
      })`] } } });
  f.write(f.opts.specPath, { ...f.spec, gates: { ...f.spec.gates,
    deterministic: [{ name: "test", command: 'node "' + check + '"' }],
    holdout: [{ name: "verify", type: "command", command: 'node "{{holdoutDir}}/check.cjs"' }] } });
  process.env.SF_PRIVATE_SENTINEL = "not-for-child";
  t.after(() => { delete process.env.SF_PRIVATE_SENTINEL; });
  const result = await verifyRevision(f.opts);
  if (process.platform === "darwin") {
    assert.equal(result.status, "passed", result.nextAction + JSON.stringify(result.checks));
    assert.equal(result.review?.summary, "read-only");
    assert.equal(result.checks.length, 3);
  } else if (!fs.existsSync("/usr/bin/bwrap")) {
    assert.equal(result.status, "failed_error");
    assert.match(result.nextAction, /isolation unavailable/);
  }
  f.assertReadOnly(result.runId);
});

test("rename scope includes the removed path; fail closed on an unreviewed or wrong pipeline target", async t => {
  const f = fixture(t);
  f.git("mv", "src/base.txt", "src/moved file.txt");
  f.git("commit", "-qm", "rename");
  const headSha = f.git("rev-parse", "HEAD");
  f.write(f.opts.specPath, { ...f.spec, scope: { ...f.spec.scope, forbiddenPaths: ["src/base.txt"] } });
  const result = await verifyRevision({ ...f.opts, headSha });
  assert.equal(result.status, "failed_scope_violation");
  assert(result.workspace.changedFiles.includes("src/base.txt"));
  assert(result.workspace.changedFiles.includes("src/moved file.txt"));
  f.write(f.opts.specPath, { ...f.spec, gates: { review: { enabled: false } } });
  await assert.rejects(verifyRevision(f.opts), /independent review/);
  f.write(f.opts.specPath, { ...f.spec, executionNodes: [{ id: "ci", kind: "pipeline", version: "wrong", environment: "test" }] });
  await assert.rejects(verifyRevision(f.opts), /version/);
});

test("CLI, SDK, HTTP and MCP use a separate pinned operation and cannot downgrade to start", async t => {
  const f = fixture(t);
  const { factoryId, specPath, headSha, baseSha, homeDir } = f.opts;
  const request = { specPath, baseSha, headSha, wait: true };
  const server = await startFactoryServer({ kernel: f.kernel, port: 0, writeDescriptor: false });
  t.after(() => server.close());
  const remote = createRemoteFactoryClient({ baseUrl: server.url, token: server.token });
  const call = async (name: string, args: object) => handleMcpJsonRpc(f.kernel, {
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { factoryId, ...args } },
  });
  const uri = server.url + "/api/v1/factories/demo/";
  const send = (endpoint: string, payload: object, auth = true) => fetch(uri + endpoint, {
    method: "POST", headers: { "Content-Type": "application/json", ...(auth ? { Authorization: "Bearer " + server.token } : {}) },
    body: JSON.stringify(payload),
  });
  assert.equal((await send("verify-revision", request, false)).ok, false);
  for (const payload of [{ ...request, mode: "verify" }, { specPath, mode: "verify" }, request]) {
    assert.equal((await send("sessions", payload)).ok, false);
    assert.ok((await call("sf_start_session", payload))?.error);
  }
  assert.equal((await send("verify-revision", { ...request, headSha: headSha.slice(0, 10) })).ok, false);
  assert.ok((await call("sf_verify_revision", { ...request, approve: true }))?.error);
  assert.equal(f.kernel.sessions.list().length, 0);
  const local = await f.kernel.sessions.verifyRevision({ ...request, factoryId });
  const http = await remote.sessions.verifyRevision(factoryId, request);
  const mcp = await call("sf_verify_revision", request);
  assert.ifError(mcp?.error);
  const viaMcp = (mcp!.result as { structuredContent: typeof local }).structuredContent;
  const cli = JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL("../src/cli.js", import.meta.url)),
    "verify-revision", specPath, "--home", homeDir, "--factory", factoryId, "--head-sha", headSha, "--base-sha", baseSha],
    { encoding: "utf8", windowsHide: true }));
  for (const receipt of [local.receipt!, http.receipt!, viaMcp.receipt!, cli]) {
    assert.equal(receipt.status, "passed", receipt.nextAction);
    assert.equal(receipt.revision.headSha, headSha);
    assert.equal(receipt.revision.changeDigest, local.receipt?.revision?.changeDigest);
    const detail = await f.kernel.sessions.get(receipt.runId, factoryId);
    assert.equal(detail.verificationRounds?.length, 1);
    assert.match(detail.diffSnippet!, /change-16/);
    f.assertReadOnly(receipt.runId);
  }
});

test("an invalid async verification cannot report a phantom session or adopt a different project repository", async t => {
  const f = fixture(t);
  const { specPath, homeDir, baseSha, headSha } = f.opts;
  const request = { factoryId: "demo", specPath, baseSha, headSha, wait: false };
  f.write(specPath, { ...f.spec, gates: { review: { enabled: false } } });
  await assert.rejects(f.kernel.sessions.verifyRevision(request), /independent review/);
  fs.mkdirSync(path.join(homeDir, "projects"));
  f.write(path.join(homeDir, "projects", "sample.json"), {
    apiVersion: "software-factory/v1", kind: "ProjectConfig", metadata: { id: "sample", name: "Sample" },
    target: { repo: homeDir, baseBranch: "main" },
  });
  f.write(specPath, { ...f.spec, project: "sample" });
  await assert.rejects(f.kernel.sessions.verifyRevision({ ...request, projectId: "sample" }), /repository/);
  assert.equal(f.kernel.sessions.list().length, 0);
});

test("changing a private check invalidates the waiting verification before checkout", async t => {
  const f = fixture(t, "yellow");
  const file = path.join(f.opts.homeDir, "holdout", "order", "check.cjs");
  fs.writeFileSync(file, "process.exit(0)");
  f.write(f.opts.specPath, { ...f.spec, gates: { ...f.spec.gates,
    holdout: [{ type: "command", name: "private", command: 'node "{{holdoutDir}}/check.cjs"' }] } });
  const paused = await verifyRevision(f.opts);
  assert.equal(paused.status, "paused_for_approval");
  fs.writeFileSync(file, "process.exit(1)");
  await assert.rejects(f.kernel.sessions.approve(paused.runId, { decision: "approve" }), /changed/);
  assert.equal(loadRunState(f.dir(paused.runId)).status, "paused_for_approval");
  f.assertReadOnly(paused.runId);
});

function deliveryFixture(t: TestContext, env = "ppe-a") {
  const f = fixture(t);
  const projectId = "sample", requirementId = "change";
  const { homeDir, factoryId, headSha, baseSha, unitId } = f.opts;
  const projectPath = path.join(homeDir, "projects", "sample.json");
  fs.mkdirSync(path.dirname(projectPath));
  const project = { apiVersion: f.spec.apiVersion, kind: "ProjectConfig", metadata: { id: projectId, name: "Sample" },
    target: f.spec.target, externalInputs: { data: { owner: "host", version: "version-1" } } };
  f.write(projectPath, project);
  const nodes = [
    { id: "ci", kind: "pipeline", version: headSha, environment: env },
    { id: "release", kind: "pipeline", version: headSha, environment: env, ...(env === "production" && { live: true }) },
    { id: "send", kind: "delivery", target: "inbox" },
  ] satisfies ExecutionNode[];
  const order = { ...f.spec, project: projectId, executionNodes: nodes };
  f.write(f.opts.specPath, order);
  const verify = (overrides = {}) => f.kernel.sessions.verifyRevision({ ...f.opts, projectId, wait: true, ...overrides });
  const prepare = async (overrides = {}) => {
    const result = await verify(overrides);
    assert.equal(result.status, "passed", result.receipt?.nextAction);
    const runId = result.sessionId;
    const detail = () => f.kernel.sessions.get(runId, factoryId);
    const before = await detail();
    assert.equal(before.deliveryEvidence?.target, "verified", before.deliveryEvidence?.reason);
    const receiptDigest = before.progress!.receiptDigest!;
    const binding = { factoryId, projectId, requirementId, unitId, baseSha, headSha, runId, nodes };
    const signal = (eventId: string, nodeId: string) => ({ factoryId, runId, receiptDigest, trigger: "observation" as const, eventId, nodeId });
    const connect = (host: SignalHost) => bindVerifiedRun(f.kernel, binding, async () => ({
      recover: () => f.kernel.sessions.recoverSignals(runId, factoryId, host),
      onEvent: event => f.kernel.sessions.signal(signal(event.eventId, event.nodeId), host),
    }));
    return { result, runId, detail, binding, signal, connect, receiptDigest };
  };
  return { ...f, verify, prepare, nodes, order, project, projectId, projectPath, requirementId };
}

function readback(options: { rollback?: boolean; wrongEnv?: boolean; live?: boolean; calls?: string[] } = {}): SignalHost {
  return { queryNode: async ({ node, runId, receiptDigest, eventId, revision }) => {
    options.calls?.push(node.id);
    const base = { runId, receiptDigest, eventId, revision, nodeId: node.id, evidenceRef: node.id + "-proof" };
    if (node.kind === "delivery") return { ...base, kind: "delivery", target: node.target, status: "delivered" };
    return { ...base, kind: "pipeline", version: node.version, environment: options.wrongEnv ? "other" : node.environment,
      status: node.id === "ci" && options.rollback ? "rolled_back" : node.live && options.live ? "live" : "succeeded" };
  } };
}

test("current Git proof separates pipeline, delivery, live, registered artifacts and host activity", async t => {
  const f = deliveryFixture(t);
  const { runId, result, detail, connect, binding } = await f.prepare();
  const original = fs.readFileSync(path.join(f.dir(runId), "receipt.json"));
  assert.match(result.receipt!.targetProof!.subjectDigest, /^[0-9a-f]{64}$/);
  const parent = f.journal(runId).find(e => e.type === "agent.passed")!;
  f.kernel.traces.recordTool(runId, binding, { parentSpanId: parent.spanId, spanId: "host:1",
    tool: "mr.draft", status: "passed", sourceEventId: "host:1:done" });
  const { recordSideEffect } = await import("../src/state/workspace-ledger.js");
  recordSideEffect(f.opts.homeDir, f.dir(runId), { factoryId: binding.factoryId, projectId: f.projectId,
    runId, kind: "build_artifact", summary: "Registration only", path: "private-path" });
  const initial = (await detail()).deliveryEvidence!;
  assert.equal(initial.hostActivity.at(0)?.tool, "mr.draft");
  assert.equal(initial.artifacts.length, 1);
  assert(!JSON.stringify(initial).includes("private-path"));
  assert.deepEqual([initial.pipeline, initial.delivery, initial.live, initial.firstBlocker], ["pending", "pending", "unknown", "ci"]);
  let adapterCalls = 0;
  for (const change of [{ projectId: "other" }, { headSha: "1".repeat(40) }, { baseSha: "2".repeat(40) },
    { unitId: "other" }, { requirementId: "wrong" }, { nodes: binding.nodes.slice(1) }]) {
    await assert.rejects(bindVerifiedRun(f.kernel, { ...binding, ...change }, async () => { adapterCalls++; throw new Error(); }), /binding/);
  }
  assert.equal(adapterCalls, 0);
  const options = { calls: [] as string[], rollback: false };
  const host = await connect(readback(options));
  await assert.rejects(host.onEvent({ eventId: "noise", nodeId: "ci", text: "passed" } as never), /notification/);
  const ready = { eventId: "ready", nodeId: "release" };
  assert.equal((await host.onEvent(ready)).outcome, "advanced");
  assert.deepEqual(options.calls, ["ci", "release"]);
  assert.equal((await host.onEvent(ready)).outcome, "duplicate");
  assert.equal(options.calls.length, 2);
  const valid = (await detail()).deliveryEvidence!;
  assert.deepEqual([valid.pipeline, valid.delivery, valid.live], ["confirmed", "pending", "unknown"]);
  await host.onEvent({ eventId: "sent", nodeId: "send" });
  assert.equal((await detail()).deliveryEvidence?.delivery, "confirmed");
  options.rollback = true;
  await host.onEvent({ eventId: "refresh", nodeId: "release" });
  assert.equal(options.calls.at(-1), "ci");
  const rolled = await detail();
  assert.equal(rolled.deliveryEvidence?.pipeline, "rolled_back");
  assert.equal(rolled.deliveryEvidence?.firstBlocker, "ci");
  assert.equal(rolled.deliveryEvidence?.live, "unknown");
  assert.equal(rolled.progress!.pipeline?.at(-1)?.status, "blocked");
  assert.equal(rolled.progress!.observations.length, 4);
  assert.deepEqual(fs.readFileSync(path.join(f.dir(runId), "receipt.json")), original);
  assert.equal(f.journal(runId).filter(e => e.stage === "build" || e.stage === "repair").length, 0);
});

test("no Git target can be inferred from a self-consistent remote SHA or an old local success", async t => {
  const f = deliveryFixture(t);
  const fake = "b".repeat(40);
  const nodes = f.nodes.map(n => n.kind === "pipeline" ? { ...n, version: fake } : n);
  f.write(f.opts.specPath, { ...f.order, executionNodes: nodes });
  f.write(f.opts.configPath, { ...f.config, runtime: { ...f.config.runtime, commitMode: "verify-only" } });
  const { sessionId, receipt } = await f.kernel.sessions.start({ factoryId: "demo", specPath: f.opts.specPath, wait: true });
  assert.equal(receipt?.status, "passed");
  assert(!receipt.targetProof);
  const detail = await f.kernel.sessions.get(sessionId);
  assert.equal(detail.deliveryEvidence?.target, "unverified");
  assert.equal(detail.deliveryEvidence?.local, "passed");
  assert.equal(detail.deliveryEvidence?.pipeline, "unknown");
  const calls: string[] = [];
  await assert.rejects(f.kernel.sessions.signal({ factoryId: "demo", runId: sessionId, receiptDigest: detail.progress!.receiptDigest!,
    eventId: "external", nodeId: "release", trigger: "observation" }, readback({ calls })), /stale/i);
  assert.deepEqual(calls, []);
  const missing = await f.verify({ headSha: fake });
  assert.equal(missing.status, "failed_error");
  assert(!missing.receipt?.targetProof);
  assert.equal(fs.existsSync(path.join(f.dir(sessionId), "progress.json")), false);
});

test("late binding creates a new pinned run, handles interrupted reads and an independently declared live endpoint", async t => {
  const f = deliveryFixture(t, "production");
  const earlier = path.join(f.opts.homeDir, "old.json");
  f.write(earlier, { ...f.spec, project: f.projectId });
  const first = await f.kernel.sessions.verifyRevision({ ...f.opts, projectId: f.projectId, specPath: earlier, wait: true });
  assert.equal(first.status, "passed");
  const before = fs.readFileSync(path.join(f.dir(first.sessionId), "receipt.json"));
  const { runId, connect, detail, result } = await f.prepare({ previousRunId: first.sessionId });
  assert.notEqual(first.sessionId, runId);
  assert.notEqual(result.receipt!.targetProof!.subjectDigest, first.receipt!.targetProof!.subjectDigest);
  const interrupted = await connect({ queryNode: async () => { throw new Error("offline"); } });
  await assert.rejects(interrupted.onEvent({ eventId: "retry", nodeId: "release" }), /offline/);
  const options = { live: false };
  const next = await connect(readback(options));
  assert.equal(next.recovered.length, 1);
  assert.equal(next.recovered[0]?.outcome, "waiting");
  assert.equal((await detail()).deliveryEvidence?.live, "unknown");
  options.live = true;
  await next.onEvent({ eventId: "live", nodeId: "release" });
  assert.equal((await detail()).deliveryEvidence?.live, "confirmed");
  const wrong = await connect(readback({ wrongEnv: true }));
  await assert.rejects(wrong.onEvent({ eventId: "cross-env", nodeId: "ci" }), /environment/);
  assert.deepEqual(fs.readFileSync(path.join(f.dir(first.sessionId), "receipt.json")), before);
  const earlierDetail = await f.kernel.sessions.get(first.sessionId);
  assert.equal(earlierDetail.deliveryEvidence?.live, "unknown");
  assert.equal(earlierDetail.progress!.observations.length, 0);
  const { factoryId, homeDir, configPath } = f.opts;
  const server = await startFactoryServer({ kernel: f.kernel, port: 0, writeDescriptor: false, enableAutonomy: false });
  t.after(() => server.close());
  const remote = createRemoteFactoryClient({ baseUrl: server.url, token: server.token });
  const remoteEvidence = (await remote.sessions.get(runId)).deliveryEvidence;
  assert.deepEqual(remoteEvidence, (await detail()).deliveryEvidence);
  for (const args of [["--config", configPath], ["--factory", factoryId]]) {
    const status = JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL("../src/cli.js", import.meta.url)),
      "status", runId, "--home", homeDir, ...args], { encoding: "utf8", windowsHide: true }));
    assert.deepEqual(status.deliveryEvidence, remoteEvidence);
  }
});

test("a changed repository, check, or deployment binding cannot inherit a previous confirmation", async t => {
  const f = deliveryFixture(t);
  const { runId, detail, connect } = await f.prepare();
  const observer = await connect(readback());
  await observer.onEvent({ eventId: "ready", nodeId: "ci" });
  const file = path.join(f.dir(runId), "progress.json");
  const before = fs.readFileSync(file);
  const stale = async (reason: string) => {
    const current = await detail();
    assert.equal(current.deliveryEvidence?.reason, reason);
    assert.equal(current.deliveryEvidence?.target, "stale");
    assert.equal(current.deliveryEvidence?.pipeline, "unknown");
    assert.equal(current.progress!.pipeline![0]?.status, "blocked");
    assert.equal(current.progress!.observations.length, 2);
    await assert.rejects(observer.onEvent({ eventId: "changed", nodeId: "ci" }), /stale/i);
    assert.deepEqual(fs.readFileSync(file), before);
  };
  f.write(f.projectPath, { ...f.project, target: { ...f.project.target, repo: f.opts.homeDir } });
  await stale("repository_mismatch");
  f.write(f.projectPath, f.project);
  f.write(f.opts.specPath, { ...f.order, executionNodes: f.nodes.map(n => n.kind === "pipeline" ? { ...n, environment: "ppe-b" } : n) });
  await stale("policy_or_target_changed");
  f.write(f.opts.specPath, f.order);
  const ref = (await detail()).state.nodes!.find(n => n.nodeId === "verify-r1")!.verificationRef!;
  fs.writeFileSync(path.join(f.dir(runId), ref), "{}");
  await stale("checks_unverified");
});

test("external inputs must be current and checked under enforced isolation", async t => {
  const f = deliveryFixture(t);
  const order = { ...f.order, gates: { ...f.order.gates,
    deterministic: [{ name: "input", command: "node --version", inputs: ["data"] }] } };
  f.write(f.opts.specPath, order);
  if (process.platform !== "darwin" && !fs.existsSync("/usr/bin/bwrap")) {
    const blocked = await f.verify();
    assert.equal(blocked.status, "failed_error");
    assert.match(blocked.receipt!.nextAction, /isolation unavailable/);
    assert(!blocked.receipt?.targetProof);
    return;
  }
  const first = await f.prepare();
  const host = await first.connect(readback());
  await host.onEvent({ eventId: "ready", nodeId: "ci" });
  assert.equal((await first.detail()).deliveryEvidence?.pipeline, "confirmed");
  f.write(f.projectPath, { ...f.project, externalInputs: { data: { owner: "host", version: "version-2" } } });
  assert.equal((await first.detail()).deliveryEvidence?.reason, "inputs_stale");
  await assert.rejects(host.onEvent({ eventId: "late", nodeId: "release" }), /stale/i);
  f.write(f.projectPath, { ...f.project, externalInputs: { data: { owner: "host", version: "version-1",
    expiresAt: new Date(0).toISOString() } } });
  assert.equal((await first.detail()).deliveryEvidence?.reason, "inputs_stale");
});

test("a missing pinned object and a same-tree new commit do not inherit readback", async t => {
  const f = deliveryFixture(t);
  const { headSha, baseSha } = f.opts;
  const order = f.order;
  const first = await f.prepare();
  const host = await first.connect(readback());
  await host.onEvent({ eventId: "ready", nodeId: "ci" });
  assert.equal((await first.detail()).deliveryEvidence?.pipeline, "confirmed");
  f.git("commit", "--allow-empty", "-qm", "same tree, separate target");
  const newHead = f.git("rev-parse", "HEAD");
  assert.notEqual(newHead, headSha);
  const nextPath = path.join(f.opts.homeDir, "new-target.json");
  f.write(nextPath, { ...order, executionNodes: order.executionNodes.map(n => n.kind === "pipeline" ? { ...n, version: newHead } : n) });
  const newer = await f.prepare({ headSha: newHead, baseSha, specPath: nextPath });
  assert.equal(newer.result.receipt?.revision?.changeDigest, first.result.receipt?.revision?.changeDigest);
  assert.notEqual(newer.result.receipt?.targetProof?.subjectDigest, first.result.receipt?.targetProof?.subjectDigest);
  assert.equal((await newer.detail()).deliveryEvidence?.pipeline, "pending");
  assert.equal((await first.detail()).deliveryEvidence?.pipeline, "confirmed");
  const object = path.join(f.repo, ".git", "objects", headSha.slice(0, 2), headSha.slice(2));
  const away = object + ".offline";
  fs.renameSync(object, away);
  try {
    assert.equal((await first.detail()).deliveryEvidence?.reason, "revision_unavailable");
    assert.equal((await first.detail()).deliveryEvidence?.pipeline, "unknown");
  } finally { fs.renameSync(away, object); }
});

test("a changed, reordered, missing or malformed observation cannot inherit an accepted receipt", async t => {
  const f = deliveryFixture(t, "production");
  const { runId, detail, connect } = await f.prepare();
  const host = await connect(readback({ live: true }));
  await host.onEvent({ eventId: "ready", nodeId: "release" });
  await host.onEvent({ eventId: "delivered", nodeId: "send" });
  const file = path.join(f.dir(runId), "progress.json");
  const raw = fs.readFileSync(file, "utf8");
  for (const kind of ["wrongEnvironment", "wrongTarget", "unconfirmed", "drop", "reorder", "malformed"]) {
    const data = JSON.parse(raw);
    if (kind === "wrongEnvironment") data.observations[1].event.environment = "other";
    if (kind === "wrongTarget") data.observations[2].event.target = "wrong";
    if (kind === "unconfirmed") delete data.observations[1].confirmation;
    if (kind === "drop") data.observations.pop();
    if (kind === "reorder") data.observations.reverse();
    const text = kind === "malformed" ? "{" : JSON.stringify(data);
    fs.writeFileSync(file, text);
    const current = await detail();
    assert.equal(current.deliveryEvidence?.reason, "observations_unverified", kind);
    assert.equal(current.deliveryEvidence?.live, "unknown");
    assert.equal(current.deliveryEvidence?.delivery, "unknown");
    assert.equal(current.progress?.pipeline?.at(-1)?.status, "blocked");
    assert(f.kernel.sessions.list().some(s => s.sessionId === runId));
    await assert.rejects(host.onEvent({ eventId: "next", nodeId: "ci" }));
    assert.equal(fs.readFileSync(file, "utf8"), text);
  }
  fs.writeFileSync(file, raw);
  assert.equal((await detail()).deliveryEvidence?.live, "confirmed");
  assert.equal((await detail()).deliveryEvidence?.delivery, "confirmed");
});
