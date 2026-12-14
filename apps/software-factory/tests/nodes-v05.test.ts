import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { decorateNodes, nodeInstances } from "../src/delivery/nodes.js";
import { loadRunState, writeJsonAtomic } from "../src/engine/gate.js";
import { digest } from "../src/state/actions.js";
import { runProgress, updateProgress } from "../src/state/progress.js";
import type { FactoryConfig, NodeObservation, RunReceipt, RunState } from "../src/types.js";

const config = {} as FactoryConfig;

function sampleState(): RunState {
  return {
    apiVersion: "software-factory/v1", kind: "RunState", runId: "sample", specId: "order",
    specPath: "order.json", configPath: "factory.json", status: "passed", currentStage: "gate",
    approved: false, startedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:01.000Z",
    targetRepo: "repo", baseBranch: "main", worktreeBranch: "test", worktreePath: "tree", plan: null,
    repairRound: 0, consecutiveSameCauseFailures: 0, lastFailureFingerprint: null, builderRouteIndex: 0,
    providersUsed: [], lastChecks: [], lastReview: null, commitSha: null, warnings: [], error: null,
  };
}

test("node queries survive restart, deduplicate readbacks and hide obsolete downstream evidence", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-nodes-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const executionNodes = [
    { id: "deploy", kind: "pipeline", version: "v1", environment: "test" },
    { id: "live", kind: "pipeline", version: "v1", environment: "test", live: true },
  ];
  const receipt = { runId: "sample", status: "passed", executionNodes } as RunReceipt;
  writeJsonAtomic(path.join(dir, "state.json"), receipt);
  writeJsonAtomic(path.join(dir, "receipt.json"), receipt);
  const read = () => {
    const state = loadRunState(dir);
    return nodeInstances(state, runProgress(dir, state, receipt));
  };
  const event = (nodeId: string, revision: number, status: "live" | "succeeded" | "rolled_back"): NodeObservation => ({
    nodeId, runId: "sample", revision, status, kind: "pipeline", version: "v1", environment: "test",
    eventId: "event-" + revision, evidenceRef: "proof-" + revision, receiptDigest: digest(receipt),
  });
  await updateProgress(dir, config, { observation: event("deploy", 1, "succeeded") });
  const live = { observation: event("live", 2, "live") };
  await updateProgress(dir, config, live);
  const before = read();
  await updateProgress(dir, config, live);
  assert.deepEqual(read(), before);
  assert.equal(before[1]?.attempts, 1);
  assert.equal(before[1]?.executor, "host");
  assert.ok(Number.isFinite(before[1]?.durationMs));
  assert.deepEqual(before[1]?.evidenceRefs, ["proof-2"]);
  await updateProgress(dir, config, { observation: event("deploy", 3, "rolled_back") });
  assert.equal(read()[1]?.status, "blocked");
  await updateProgress(dir, config, { observation: event("deploy", 4, "succeeded") });
  assert.deepEqual(read()[1]?.evidenceRefs, []);
  assert.equal(read()[1]?.status, "waiting");
  await updateProgress(dir, config, { observation: event("live", 5, "live") });
  assert.deepEqual(read()[1]?.evidenceRefs, ["proof-5"]);
  assert.equal(read()[1]?.attempts, 2);
});

test("legacy wait and role records retain owners, timings and attempt counts without exposing local paths", () => {
  const state = {
    runId: "waiting", status: "waiting_inputs", currentStage: "build",
    wait: { reason: "resources", nodeId: "linux", gaps: [{ owner: "host", inputs: ["linux"] }] },
    executionNodes: [{ id: "linux", kind: "resource", capabilities: ["linux"] }],
    nodes: [{
      nodeId: "plan", kind: "agent", roleId: "planner", status: "passed", assignedProvider: "mock",
      startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:00:01.000Z",
      attempts: [{ attempt: 1, artifactDir: "private-directory" }],
    }],
  } as RunState;
  const [plan, resource] = nodeInstances(state);
  assert.equal(plan?.attempts, 1);
  assert.equal(plan?.durationMs, 1000);
  assert.equal(plan?.executor, "mock");
  assert.deepEqual(plan?.evidenceRefs, ["roles/planner/attempt-1/result.json"]);
  assert.equal(resource?.waitReason, "resources");
  assert.deepEqual(resource?.waitingFor, ["host"]);
  assert.equal(resource?.attempts, 0);
  assert.equal(resource?.durationMs, undefined);
});

test("superseded upstream work invalidates current delivery while retaining the historical binding", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-upstream-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state: RunState = {
    ...sampleState(), runId: "child", specId: "child-order", status: "passed", dependencyRuns: { parent: "previous" },
    executionNodes: [{ id: "up", kind: "work_order", specId: "parent" }, { id: "ack", kind: "delivery", target: "test" }],
  };
  writeJsonAtomic(path.join(root, "replacement", "state.json"), {
    ...sampleState(), runId: "replacement", specId: "parent", status: "running",
  });
  const detail: Parameters<typeof decorateNodes>[0] = {
    state, progress: { delivery: "confirmed", live: "unknown", observations: [], interventionCount: 0, interventions: [] },
  };
  decorateNodes(detail, path.join(root, "child"), config);
  assert.equal(detail.evidenceStale, true);
  assert.equal(detail.progress?.delivery, "unknown");
  assert.deepEqual(detail.nodeInstances?.map(n => n.status), ["stale", "stale"]);
  assert.equal(state.dependencyRuns?.parent, "previous");
});
