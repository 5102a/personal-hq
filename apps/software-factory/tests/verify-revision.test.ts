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
import { createFactoryKernel, createRemoteFactoryClient } from "../src/kernel/index.js";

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
