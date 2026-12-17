import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { autonomyAdrDigest } from "../src/decision/autonomy.js";
import type { ObservationAutonomy, ObservationBinding, ObservationException } from "../src/decision/observation.js";
import { createFactoryKernel, type FlowObserver, type FlowRequest, type FlowRunScope } from "../src/kernel/index.js";
import type { AdrRecord } from "../src/types.js";

function fixture(t: TestContext) {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sf-adr-observe-")));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const scope = { factoryId: "factory", projectId: "sample" };
  const request: FlowRequest = { ...scope, goal: "inspect", ref: "project/inspect@1", requirementId: "case" };
  const allow: AdrRecord = {
    id: "allow", ...scope, scope: "project", status: "active", source: "manual_cli",
    title: "Internal guidance", trigger: "Private context", decision: "Inspect", category: "flow",
    autonomyRule: "auto_allow", appliesTo: { stages: ["inspect"] },
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  };
  const ask: AdrRecord = { ...allow, id: "ask", autonomyRule: "ask_human" };
  const pending = new Map<string, ObservationBinding>();
  const proofs = new Map<string, ObservationException>();
  const calls: string[] = [];
  const policy: ObservationAutonomy = {
    policy: { enabled: true, pins: { allow: autonomyAdrDigest(allow), ask: autonomyAdrDigest(ask) } },
    adrs: [ask, allow], stage: "inspect",
    exception(binding) {
      pending.set(binding.nodePath, binding);
      return proofs.get(binding.nodePath);
    },
  };
  function observer(id: string, autonomy?: ObservationAutonomy): FlowObserver {
    return {
      contract: { inputs: {}, outputs: {}, available: true }, autonomy,
      node: { id, kind: "pipeline", version: "candidate", environment: "test" },
      async queryNode(q) {
        calls.push(q.nodePath);
        return {
          kind: "pipeline", status: "succeeded", version: "candidate", environment: "test", evidenceRef: id + "-proof",
          nodeId: id, runId: q.runId, eventId: q.eventId, revision: q.revision, receiptDigest: q.receiptDigest,
        };
      },
    };
  }
  function open() {
    return createFactoryKernel({
      homeDir, autoSeedDefaultFactory: false,
      compositionHost: { observers: () => ({ read: observer("read", policy), stable: observer("stable") }) },
    });
  }
  const kernel = open();
  const factory = kernel.factories.create({ id: scope.factoryId, preset: "minimal", transportMode: "local-only" });
  const repo = path.join(homeDir, "source");
  fs.mkdirSync(repo);
  kernel.projects.upsert({
    id: scope.projectId, repo, config: {
      apiVersion: "software-factory/v1", kind: "ProjectConfig", metadata: { id: scope.projectId, name: "Sample" },
      target: { repo }, defaults: { riskLevel: "green" },
    },
  }, scope.factoryId);
  const dir = path.join(factory.rootDir, "compositions", "projects", scope.projectId);
  fs.mkdirSync(dir, { recursive: true });
  const common = { apiVersion: "software-factory/v2", kind: "PipelineDefinition", revision: 1 };
  fs.writeFileSync(path.join(dir, "read.json"), JSON.stringify({
    ...common, id: "read", level: "component", nodes: [{ id: "source", op: "observe", capability: "read" }],
  }));
  fs.writeFileSync(path.join(dir, "entry.json"), JSON.stringify({
    ...common, id: "inspect", level: "entry",
    nodes: [
      { id: "left", uses: "project/read@1" }, { id: "right", uses: "project/read@1" },
      { id: "sibling", op: "observe", capability: "stable" },
      { id: "finish", op: "join", needs: ["left", "right", "sibling"] },
    ],
  }));
  function start() {
    const { planDigest } = kernel.compositions.preview(request);
    assert.equal(calls.length, 0);
    return kernel.compositions.start({ ...request, planDigest, requestId: "begin" });
  }
  async function progress(run: FlowRunScope) {
    const restarted = open();
    for (let tick = 0; tick < 8; tick++) {
      if (!(await restarted.tickScheduler({ waitForInFlight: true })).dispatched.length) break;
    }
    return restarted.compositions.getRun(run);
  }
  function decide(nodePath: string, decision: "approved" | "rejected", interventionRef: string) {
    const binding = pending.get(nodePath)!;
    proofs.set(nodePath, { ...binding, source: "human", decision, interventionRef, expiresAt: new Date(Date.now() + 60000).toISOString() });
  }
  return { open, start, progress, decide, pending, proofs, calls, policy };
}

test("the scheduler reconciles two same-reason exceptions separately and counts a batched human intervention once", async t => {
  const { open, start, progress, decide, pending, proofs, calls } = fixture(t);
  const waiting = await progress(start());
  assert.equal(waiting.status, "waiting_approval");
  assert.equal(waiting.interventionCount, 0);
  assert.deepEqual(calls, ["left/source", "right/source", "sibling"]);
  const client = open().compositions;
  const issues = client.explain({ ...waiting, nodePath: "finish" }).issues;
  assert.deepEqual(issues.map(n => [n.nodePath, n.code]), [["left/source", "ADR_CONFLICT"], ["right/source", "ADR_CONFLICT"]]);
  assert.notEqual(pending.get("left/source")!.evidenceDigest, pending.get("right/source")!.evidenceDigest);
  for (const n of waiting.nodes.slice(0, 2)) assert.deepEqual(n.attempts[0]!.autonomy?.matchedAdrIds, ["allow", "ask"]);
  decide("left/source", "approved", "batch");
  proofs.set("right/source", proofs.get("left/source")!);
  const event = { ...waiting, nodePath: "left/source", eventId: "refresh" };
  const first = client.signal(event);
  assert.deepEqual(open().compositions.signal(event), first);
  const left = await progress(first);
  assert.equal(left.interventionCount, 1);
  assert.equal(left.nodes[0]!.status, "succeeded");
  const stale = await progress(client.signal({ ...left, nodePath: "right/source", eventId: "second" }));
  assert.equal(stale.nodes[1]!.issue?.code, "ADR_EXCEPTION_INVALID");
  assert.equal(stale.interventionCount, 1);
  decide("right/source", "approved", "batch");
  const done = await progress(open().compositions.resume({ ...stale, requestId: "finish" }));
  assert.equal(done.status, "succeeded");
  assert.equal(done.interventionCount, 1);
  assert.deepEqual(done.nodes.map(n => n.attempts.length), [1, 1, 1, 1]);
  assert.deepEqual(calls, ["left/source", "right/source", "sibling", "left/source", "right/source", "right/source"]);
  assert.equal(done.nodes[2]!.attempts[0]!.evidenceRef, "stable-proof");
  assert.doesNotMatch(JSON.stringify(done), /Internal guidance|Private context/);
});

test("a rejected observation cannot be retried or approved by reusing an event", async t => {
  const { start, progress, decide, open, calls } = fixture(t);
  const waiting = await progress(start());
  decide("left/source", "rejected", "refusal");
  decide("right/source", "approved", "consent");
  const request = { ...waiting, requestId: "recheck" };
  const rejected = await progress(open().compositions.resume(request));
  assert.equal(rejected.status, "failed");
  assert.equal(rejected.nodes[0]!.issue?.code, "ADR_HUMAN_REJECTED");
  assert.equal(rejected.nodes[1]!.status, "succeeded");
  assert.equal(rejected.interventionCount, 2);
  const client = open().compositions;
  assert.throws(() => client.previewRetry({ ...rejected, nodePath: "left/source" }), { code: "NOT_RETRYABLE" });
  decide("left/source", "approved", "another");
  assert.deepEqual(client.resume(request), rejected);
  const final = await progress(client.signal({ ...rejected, nodePath: "left/source", eventId: "new" }));
  assert.equal(final.status, "failed");
  assert.equal(final.interventionCount, 2);
  assert.equal(calls.filter(path => path === "sibling").length, 1);
  assert.equal(calls.filter(path => path === "left/source").length, 2);
});

test("a low-confidence result cannot be silently replaced after restart, and new ADR contents invalidate the plan", async t => {
  const { policy, start, progress, open, decide, calls } = fixture(t);
  delete policy.policy.pins.ask;
  policy.policy.agent = { gateId: "explain", unitId: "judge" };
  const agentCalls: string[] = [];
  policy.agent = async binding => {
    agentCalls.push(binding.nodePath);
    return {
      evidenceDigest: binding.evidenceDigest,
      result: {
        status: "decided", gateId: "explain", unitId: "judge", strategy: "direct", downstream: "advisory",
        decision: true, confidence: agentCalls.length > 2 ? 1 : 0.6, needsReview: false, advice: "proceed", matchedAdrIds: [],
        results: [], callsUsed: 1, elapsedMs: 1, knownCostUsd: null, reason: "advisory", createdAt: new Date().toISOString(),
      },
    };
  };
  const first = await progress(start());
  assert.equal(first.status, "waiting_approval");
  assert.deepEqual(agentCalls, ["left/source", "right/source"]);
  const waiting = await progress(open().compositions.resume({ ...first, requestId: "poll" }));
  assert.equal(waiting.nodes[0]!.issue?.code, "ADR_LOW_CONFIDENCE");
  assert.equal(waiting.nodes[1]!.issue?.code, "ADR_LOW_CONFIDENCE");
  assert.equal(waiting.interventionCount, 0);
  assert.deepEqual(agentCalls, ["left/source", "right/source"]);
  decide("left/source", "approved", "current-advice");
  const partial = await progress(open().compositions.resume({ ...waiting, requestId: "one-resolution" }));
  assert.equal(partial.nodes[0]!.status, "succeeded");
  assert.equal(partial.interventionCount, 1);
  const beforeChange = calls.length;
  policy.adrs = policy.adrs.map(a => a.id === "allow" ? { ...a, decision: "New revision" } : a);
  const stale = await progress(open().compositions.resume({ ...partial, requestId: "changed-policy" }));
  assert.equal(stale.status, "failed");
  assert.equal(stale.nodes[0]!.issue?.code, "BINDING_CHANGED");
  assert.equal(stale.nodes[1]!.issue?.code, "BINDING_CHANGED");
  assert.equal(stale.nodes[2]!.status, "succeeded");
  assert.equal(calls.length, beforeChange);
  assert.equal(agentCalls.length, 2);
});
