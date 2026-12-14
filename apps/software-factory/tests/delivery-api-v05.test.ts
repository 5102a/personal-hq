import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadRunState, saveRunState, writeRunReceipt } from "../src/engine/gate.js";
import { recordApprovalRequest } from "../src/delivery/approvals.js";
import type { RunState } from "../src/types.js";
import { pinWorkflow } from "../src/delivery/workflows.js";
import { createFactoryKernel } from "../src/kernel/index.js";
import { startFactoryServer } from "../src/server/index.js";

test("delivery API authenticates writes, binds projects and preserves unstarted work across restart", async t => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-delivery-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const options = { homeDir, autoSeedDefaultFactory: false };
  const kernel = createFactoryKernel(options);
  const factoryId = "fixture";
  kernel.factories.create({ id: factoryId, transportMode: "local-only" });
  for (const id of ["alpha", "beta"]) kernel.projects.upsert({ id, repo: homeDir }, factoryId);
  const server = await startFactoryServer({ kernel, port: 0, writeDescriptor: false });
  try {
    const base = server.url + "/api/v1/factories/" + factoryId + "/";
    const route = (name: string, project = "alpha") => base + "delivery/" + name + "?projectId=" + project;
    const post = (url: string, body: unknown, token = server.token) => fetch(url, {
      method: "POST", body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    });
    const input = { projectId: "alpha", requirementId: "feature-a", title: "A", acceptance: ["Pass fixture"] };
    assert.equal((await post(route("requirements"), input, "wrong")).status, 401);
    assert.equal((await post(route("requirements", "beta"), input)).status, 400);
    assert.equal((await fetch(route("requirements") + "&projectId=beta")).status, 400);
    assert.equal((await fetch(route("requirements"), { headers: { Origin: "https://example.invalid" } })).status, 403);
    assert.deepEqual(await (await fetch(route("requirements"))).json(), { requirements: [] });
    for (let i = 0; i < 2; i++) assert.deepEqual(await (await post(route("requirements"), input)).json(), input);
    kernel.factories.createSpec(factoryId, { id: "order-a", project: "alpha", requirementId: input.requirementId });
    const found = await kernel.requirements.get(input.requirementId, "alpha", factoryId);
    assert.deepEqual(found.workOrders, [{ specId: "order-a", runs: [] }]);
    assert.deepEqual(await (await fetch(route("requirements/feature-a"))).json(), found);
    assert.deepEqual(await (await fetch(route("requirements", "beta"))).json(), { requirements: [] });
    assert.deepEqual(await (await fetch(route("approvals"))).json(), { approvals: [] });
    assert.deepEqual(await (await fetch(route("workflows"))).json(), { workflows: [] });
    assert.equal((await fetch(route("nodes"))).status, 400);
    assert.equal((await fetch(route("nodes") + "&runId=absent")).status, 404);
    assert.equal((await post(route("workflows/other/activate"), {}, "wrong")).status, 401);
    assert.equal((await post(route("approvals/decide"), { factoryId, projectId: "beta", runId: "absent" })).status, 400);
    assert.deepEqual(await createFactoryKernel(options).requirements.list("alpha", factoryId), [found]);
  } finally {
    await server.close();
  }
});

test("rejection checks the stored receipt and only consumes the current human request once", async t => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-rejection-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
  const factoryId = "fixture", projectId = "alpha", runId = "run-one";
  const factory = kernel.factories.create({ id: factoryId, transportMode: "local-only" });
  kernel.projects.upsert({ id: projectId, repo: homeDir }, factoryId);
  const { specPath, spec } = kernel.factories.createSpec(factoryId, { id: "order-a", project: projectId });
  const runDir = path.join(factory.runsDir, runId);
  fs.mkdirSync(runDir, { recursive: true });
  const startedAt = new Date().toISOString();
  const state = {
    factoryId, projectId, runId, startedAt, specPath, specId: spec.metadata.id,
    configPath: factory.configPath, currentStage: "plan", status: "paused_for_approval",
    lastChecks: [], nodes: [], providersUsed: [], repairRound: 0, worktreeCreated: false,
    wait: { reason: "yellow_gate_approval", approvalId: "one", since: startedAt, gaps: [] },
  } as unknown as RunState;
  const receipt = writeRunReceipt(runDir, state, spec, [], []);
  recordApprovalRequest(state, receipt, spec);
  saveRunState(runDir, state);
  const receiptPath = path.join(runDir, "receipt.json");
  // Legacy sessions lack approval history, so a digest alone cannot establish the receipt owner.
  saveRunState(runDir, { ...state, approvalHistory: undefined });
  fs.writeFileSync(receiptPath, JSON.stringify({ ...receipt, runId: "other-run" }));
  await assert.rejects(kernel.sessions.approve(runId, {
    factoryId, approvalId: "one", decision: "reject", comment: "wrong run",
  }), /stale/i);
  saveRunState(runDir, state);
  fs.writeFileSync(receiptPath, JSON.stringify({ ...receipt, durationMs: receipt.durationMs + 1 }));
  await assert.rejects(kernel.sessions.approve(runId, {
    factoryId, approvalId: "one", decision: "reject", comment: "stale action",
  }), /stale/i);
  assert.equal(loadRunState(runDir).status, "paused_for_approval");
  assert.deepEqual(kernel.adrs.list({ factoryId, projectId }), []);
  fs.writeFileSync(receiptPath, JSON.stringify(receipt));
  const [request] = await kernel.approvals.list(projectId, factoryId);
  assert.equal(request?.status, "pending");
  const server = await startFactoryServer({ kernel, port: 0, writeDescriptor: false });
  try {
    const url = server.url + "/api/v1/factories/fixture/delivery/approvals/decide?projectId=alpha";
    const decide = (overrides = {}) => fetch(url, {
      method: "POST", headers: { Authorization: "Bearer " + server.token, "Content-Type": "application/json" },
      body: JSON.stringify({ ...request, decision: "reject", basis: "needs revision",
        expiresAt: new Date(Date.now() + 60_000).toISOString(), ...overrides }),
    });
    for (const invalid of [{ source: "model" }, { scope: "deploy" }, { expiresAt: new Date(0).toISOString() }]) {
      assert.equal((await decide(invalid)).status, 400);
    }
    assert.equal(loadRunState(runDir).status, "paused_for_approval");
    const results = await Promise.all([decide(), decide()]);
    assert.equal(results.filter(response => response.ok).length, 1);
    assert.equal(loadRunState(runDir).status, "cancelled");
    assert.deepEqual(loadRunState(runDir).operatorActions, ["reject"]);
    assert.deepEqual(kernel.adrs.list({ factoryId, projectId }), []);
    assert.equal((await kernel.approvals.list(projectId, factoryId))[0]?.status, "rejected");
  } finally {
    await server.close();
  }
});

test("reviewing delivery evidence changes the observation only and cannot be replayed", async t => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-observe-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
  const factoryId = "fixture", projectId = "alpha", runId = "run-observed";
  const factory = kernel.factories.create({ id: factoryId, transportMode: "local-only" });
  kernel.projects.upsert({ id: projectId, repo: homeDir }, factoryId);
  const { specPath, spec } = kernel.factories.createSpec(factoryId, { id: "order-a", project: projectId });
  const runDir = path.join(factory.runsDir, runId);
  fs.mkdirSync(runDir, { recursive: true });
  const state = {
    factoryId, projectId, runId, startedAt: new Date().toISOString(), specPath, specId: spec.metadata.id,
    configPath: factory.configPath, currentStage: "gate", status: "passed", worktreeCreated: false,
    executionNodes: [{ kind: "delivery", id: "package", target: "fixture", decisionGate: "manual" }],
    lastChecks: [], nodes: [], providersUsed: [], repairRound: 0,
  } as unknown as RunState;
  saveRunState(runDir, state);
  writeRunReceipt(runDir, state, spec, [], []);
  const receiptDigest = (await kernel.sessions.get(runId, factoryId)).progress!.receiptDigest!;
  await kernel.sessions.observe(runId, async () => ({
    eventId: "obs-a", nodeId: "package", runId, receiptDigest, revision: 1, evidenceRef: "artifact-a",
    kind: "delivery", target: "fixture", status: "delivered",
  }), factoryId);
  const [request] = await kernel.approvals.list(projectId, factoryId);
  assert.equal(request?.reason, "observation_review");
  const approval = { ...request!, source: "human", decision: "approve", basis: "verified artifact",
    expiresAt: new Date(Date.now() + 60_000).toISOString() } as const;
  await assert.rejects(kernel.approvals.decide({ ...approval, nodeId: "other" }), /binding/i);
  assert.equal((await kernel.approvals.decide(approval)).status, "passed");
  await assert.rejects(kernel.approvals.decide(approval), /stale/i);
  const detail = await kernel.sessions.get(runId, factoryId);
  assert.equal(detail.progress?.delivery, "confirmed");
  assert.equal(detail.progress?.interventionCount, 1);
  assert.equal(detail.progress?.receiptDigest, receiptDigest);
  assert.equal((await kernel.approvals.list(projectId, factoryId))[0]?.basis, "verified artifact");
});

test("generated work orders inherit the registered repository without changing legacy or explicit paths", async t => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-relative-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
  const factoryId = "fixture", project = "alpha";
  const factory = kernel.factories.create({ id: factoryId, transportMode: "local-only" });
  const repo = path.join(factory.rootDir, "repo");
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, "SOP.md"), "- 单元测试\n- 构建");
  fs.writeFileSync(path.join(repo, "Makefile"), "test:\n\tfixture\nbuild:\n\tfixture\n");
  kernel.projects.upsert({ id: project, repo: "repo" }, factoryId);
  const trace = (requirementId: string) => ({
    requirementId, events: ["test", "build"].map(step => ({ step, status: "passed" as const, evidenceRef: "proof" })),
  });
  const options = { history: [trace("train")], replay: [trace("heldout")] };
  const { tree } = await kernel.projects.onboard(project, options, factoryId);
  const workflow = await kernel.workflows.save(project, tree, options, factoryId);
  kernel.workflows.activate(project, workflow.version, factoryId);
  const generated = kernel.factories.createSpec(factoryId, { project, id: "inherited" });
  const pin = (specPath: string) => {
    const { spec, pipeline } = kernel.factories.resolveSpec(factoryId, specPath);
    const targetRepo = path.resolve(path.dirname(specPath), spec.target.repo);
    return pinWorkflow(factory.rootDir, factoryId, project, pipeline, { targetRepo, registeredRepo: "repo", spec });
  };
  assert.equal(fs.existsSync(path.join(factory.specsDir, "repo")), false);
  assert.equal(pin(generated.specPath), workflow.version);

  fs.mkdirSync(path.join(factory.specsDir, "repo"));
  const explicit = kernel.factories.createSpec(factoryId, { project, id: "explicit", repo: "repo" });
  const legacy = path.join(factory.specsDir, "legacy.json");
  fs.writeFileSync(legacy, JSON.stringify({ ...generated.spec, project, target: undefined }));
  assert.equal(kernel.factories.resolveSpec(factoryId, legacy).spec.target.repo, "repo");
  assert.throws(() => pin(legacy), /repository mismatch/);
  assert.throws(() => pin(explicit.specPath), /repository mismatch/);
  assert.equal(pin(generated.specPath), workflow.version);
});
