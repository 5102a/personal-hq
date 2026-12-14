import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  createFactoryKernel, onboardProject, type DeliveryTrace, type ExecutionNode, type SignalHost,
} from "../src/kernel/index.js";

const factoryId = "demo";
const requirementId = "theme";
const release = { kind: "pipeline", version: "build-7", environment: "test" } as const;
const evidence: ExecutionNode[] = [
  { kind: "delivery", id: "archive", target: "reports" },
  { ...release, id: "deploy" }, { ...release, id: "effective", live: true },
];

function fixture(homeDir: string) {
  const repo = path.join(homeDir, "repo");
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, windowsHide: true, stdio: "ignore" });
  git("init", "-b", "main");
  fs.writeFileSync(path.join(repo, "SOP.md"), "- 单元测试\n- 构建\n");
  fs.writeFileSync(path.join(repo, "Makefile"), "test:\n\tnode --version\nbuild:\n\tnode --version\n");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "initial");
  const scenarioPath = path.join(homeDir, "scenario.json");
  fs.writeFileSync(scenarioPath, JSON.stringify({
    builds: { default: { operations: [{ action: "write", path: "src/theme.txt", content: "dark" }] } },
  }));
  const configPath = path.join(homeDir, "factory.json");
  fs.writeFileSync(configPath, JSON.stringify({
    apiVersion: "software-factory/v1", kind: "FactoryConfig", metadata: { name: factoryId },
    runtime: { silentExecMode: "node-hidden", worktreesDir: "./trees" },
    defaults: { cleanupWorktreeOnPass: true },
    providers: { mock: { kind: "mock", scenarioPath } },
    roles: { planner: { primary: "mock" }, builder: { primary: "mock" }, reviewer: { primary: "mock" } },
  }));
  const reopen = () => createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
  const kernel = reopen();
  kernel.factories.register({ configPath });
  for (const id of ["app", "docs"]) {
    kernel.projects.upsert({ id, repo, config: {
      apiVersion: "software-factory/v1", kind: "ProjectConfig", metadata: { id, name: id },
      target: { repo, baseBranch: "main" },
      defaults: { riskLevel: "green", scope: { allowedPaths: ["src/**"] }, gates: {} },
    } }, factoryId);
    kernel.requirements.save({ projectId: id, requirementId, title: id + " theme", acceptance: ["Dark theme"] }, factoryId);
  }
  const order = (project: string, id: string, executionNodes: ExecutionNode[]) => {
    const { specPath } = kernel.factories.createSpec(factoryId, { id, requirementId, project, executionNodes });
    return { factoryId, specPath };
  };
  return { repo, kernel, reopen, order };
}

test("delivery journey preserves the pending run across activation, retries and a live rollback", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sf-journey-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  const { repo, kernel, reopen, order } = fixture(home);
  const trace = (requirementId: string): DeliveryTrace => ({
    requirementId, events: ["test", "build"].map(step => ({ step, status: "passed", evidenceRef: step + "-proof" })),
  });
  const options = { history: [trace("training")], replay: [trace("sample")] };
  const { tree } = await onboardProject({ repo, ...options });
  const first = await kernel.workflows.save("app", tree, options, factoryId);
  kernel.workflows.activate("app", first.version, factoryId);
  const ui = order("app", "theme-ui", [{ kind: "approval", id: "consent" }, ...evidence]);
  const css = order("app", "theme-css", evidence);
  const docs = order("docs", "theme-docs", evidence);
  const pending = await kernel.sessions.start(ui);
  assert.equal(pending.status, "paused_for_approval");
  const prior = await kernel.sessions.start(css);
  assert.equal(prior.status, "passed");
  const second = await kernel.workflows.save("app", tree, {
    ...options, replay: [...options.replay, trace("additional")],
  }, factoryId);
  assert.deepEqual(kernel.workflows.compare("app", first.version, second.version, factoryId).replayChanged, ["additional"]);
  kernel.workflows.activate("app", second.version, factoryId);

  const restarted = reopen();
  assert.equal(restarted.workflows.get("app", first.version, factoryId).active, false);
  assert.equal(restarted.workflows.get("app", second.version, factoryId).active, true);
  assert.deepEqual(restarted.workflows.list("docs", factoryId), []);
  const [request] = await restarted.approvals.list("app", factoryId);
  assert.ok(request && request.status === "pending" && request.runId === pending.sessionId);
  const consent = (await restarted.nodes.list(request.runId, "app", factoryId)).find(n => n.nodeId === "consent");
  assert.equal(consent?.status, "waiting");
  assert.equal(consent.waitReason, request.reason);
  const decision = { ...request, source: "human" as const, decision: "approve" as const, basis: "Reviewed theme scope",
    expiresAt: new Date(Date.now() + 120_000).toISOString() };
  await assert.rejects(restarted.approvals.decide({ ...decision, projectId: "docs" }), /project/i);
  await assert.rejects(restarted.approvals.decide({ ...decision, receiptDigest: "stale" }), /binding/i);
  assert.deepEqual(await reopen().approvals.list("app", factoryId), [request]);
  await restarted.approvals.decide(decision);
  // Approval may return before execution finishes. Wait on the owning kernel, never a new instance.
  const deadline = Date.now() + 60_000;
  while (restarted.sessions.list({ factoryId }).some(s => s.sessionId === request.runId && s.live)) {
    assert.ok(Date.now() < deadline, "Approved run did not finish");
    await delay(30);
  }
  assert.equal((await restarted.sessions.get(request.runId, factoryId)).summary.status, "passed");
  await assert.rejects(reopen().approvals.decide(decision), /stale/i);
  const [approval] = await reopen().approvals.list("app", factoryId);
  assert.equal(approval?.status, "approved");
  assert.equal(approval.basis, decision.basis);
  const retry = await restarted.sessions.start(css);
  const other = await restarted.sessions.start(docs);
  assert.equal(retry.status, "passed");
  assert.equal(other.status, "passed");

  const get = () => reopen().requirements.get(requirementId, "app", factoryId);
  const result = await get();
  assert.equal(result.workOrders.length, 2);
  assert.equal(result.interventionCount, 1);
  const history = (id: string) => result.workOrders.find(w => w.specId === id)?.runs.map(r => [r.runId, r.workflowVersion]);
  assert.deepEqual(history("theme-ui"), [[pending.sessionId, first.version]]);
  assert.deepEqual(history("theme-css"), [[retry.sessionId, second.version], [prior.sessionId, first.version]]);
  const isolated = await reopen().requirements.get(requirementId, "docs", factoryId);
  assert.equal(isolated.title, "docs theme");
  assert.deepEqual(isolated.workOrders.flatMap(w => w.runs.map(r => [r.runId, r.workflowVersion])), [[other.sessionId, null]]);
  assert.deepEqual([result.local, result.delivery, result.live], ["passed", "pending", "unknown"]);

  const host: SignalHost = { queryNode: async ({ node, runId, receiptDigest, eventId, revision }) => {
    const binding = { runId, receiptDigest, eventId, revision, nodeId: node.id, evidenceRef: "proof-" + node.id };
    if (node.kind === "delivery") return { ...binding, kind: "delivery", target: "reports", status: "delivered" };
    return { ...binding, ...release, status: node.id === "effective" ? "live" : "succeeded" };
  } };
  const signal = async (runId: string, nodeId: string) => ({
    factoryId, runId, nodeId, eventId: "verify-" + nodeId, trigger: "observation" as const,
    receiptDigest: (await restarted.sessions.get(runId, factoryId)).progress!.receiptDigest!,
  });
  for (const runId of [pending.sessionId, retry.sessionId]) {
    await restarted.sessions.signal(await signal(runId, "archive"), host);
    await restarted.sessions.signal(await signal(runId, "deploy"), host);
  }
  const verified = await get();
  assert.deepEqual([verified.delivery, verified.live], ["confirmed", "confirmed"]);
  const original = await signal(retry.sessionId, "deploy");
  await restarted.sessions.signal({ ...original, eventId: "rollback" }, {
    queryNode: async ({ runId, receiptDigest, eventId, revision, node }) => ({
      ...release, runId, receiptDigest, eventId, revision, nodeId: node.id, evidenceRef: "rollback-proof", status: "rolled_back",
    }),
  });
  assert.equal((await reopen().sessions.signal(original, host)).outcome, "duplicate");
  const rolledBack = await get();
  assert.deepEqual([rolledBack.local, rolledBack.delivery, rolledBack.live], ["passed", "confirmed", "rolled_back"]);
  const nodes = await reopen().nodes.list(retry.sessionId, "app", factoryId);
  const live = nodes.find(n => n.nodeId === "effective");
  assert.equal(live?.status, "blocked");
  assert.deepEqual(live.evidenceRefs, []);
  assert.equal(nodes.find(n => n.nodeId === "deploy")?.attempts, 2);
});
