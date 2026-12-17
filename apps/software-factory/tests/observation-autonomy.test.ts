import assert from "node:assert/strict";
import { test } from "node:test";
import { flowDigest } from "../src/compositions/definition.js";
import { contractOf, observe, type FlowObserver, type FlowObservation } from "../src/compositions/host.js";
import type { FlowNode, FlowRun } from "../src/compositions/types.js";
import { autonomyAdrDigest } from "../src/decision/autonomy.js";
import type { ObservationAutonomy, ObservationBinding, ObservationException } from "../src/decision/observation.js";
import type { AdrRecord, DecisionExecutionResult } from "../src/types.js";

function fixture(rule: AdrRecord["autonomyRule"] = "auto_allow") {
  const adr: AdrRecord = {
    id: "check-artifact", scope: "project", projectId: "sample", factoryId: "demo", title: "Private rule",
    trigger: "Private trigger", decision: "Private decision", autonomyRule: rule, category: "workflow",
    status: "active", source: "manual_cli", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    appliesTo: { stages: ["inspect"], roles: ["qa"], tags: ["artifact"], pipelines: ["acceptance"] },
  };
  const autonomy: ObservationAutonomy = {
    pipelineId: "acceptance", roleId: "qa", stage: "inspect", tags: ["artifact"], adrs: [adr],
    policy: { enabled: true, pins: { [adr.id]: autonomyAdrDigest(adr) } },
  };
  const scope = { factoryId: "demo", projectId: "sample", rootRunId: "root" };
  const leaf: FlowNode = {
    nodePath: "entry/proof", op: "observe", capability: "read", inputs: [], with: {}, needs: [],
    definitionRef: "project/read@1", outputs: { artifact: "ArtifactRef" }, required: true,
  };
  const run: FlowRun = {
    ...scope, revision: 1, status: "running", activeMs: 0, maxActiveMs: 120000,
    interventionCount: 0, createdAt: adr.createdAt, updatedAt: adr.updatedAt,
    outcomes: { local: "not_requested", delivery: "not_requested", live: "unknown" },
    plan: {
      planDigest: "plan", policyDigest: "policy", resolvedDefinitions: {}, outputs: {}, gaps: [],
      riskLevel: "green", request: { ...scope, goal: "inspect", ref: leaf.definitionRef, requirementId: "feature" },
      nodes: [leaf],
    },
    nodes: [{
      nodePath: leaf.nodePath, status: "running", validity: "valid", blockedBy: [], rootCauseIds: [],
      attempts: [{ attempt: 1, status: "running", inputDigest: "input", leaseEpoch: 1, startedAt: adr.createdAt }],
    }],
  };
  const response = {
    kind: "pipeline" as const, status: "succeeded" as const, environment: "example", version: "v1",
    evidenceRef: "artifact-proof", outputs: { artifact: "v1" },
  };
  const observer: FlowObserver = {
    autonomy, node: { id: "proof", kind: "pipeline", environment: "example", version: "v1" },
    contract: { available: true, inputs: {}, outputs: leaf.outputs },
    queryNode: async q => ({
      ...response, eventId: q.eventId, revision: q.revision, runId: q.runId, nodeId: q.node.id, receiptDigest: q.receiptDigest,
    }),
  };
  const check = (timeout = 1) => observe(run, leaf, observer, new AbortController().signal, timeout);
  return { adr, autonomy, run, leaf, observer, response, check };
}

function agent(config: ObservationAutonomy, confidence: number) {
  config.policy.agent = { gateId: "consistency", unitId: "judge", minConfidence: 0.9 };
  const calls: ObservationBinding[] = [];
  config.agent = async binding => {
    calls.push(binding);
    const result: DecisionExecutionResult = {
      status: "decided", gateId: "consistency", unitId: "judge", strategy: "direct", downstream: "advisory",
      decision: true, combined: true, confidence, needsReview: false, advice: "proceed", matchedAdrIds: [],
      results: [{ id: "aligned", primitive: "yes_no", status: "ok", wave: 1, unitId: "judge",
        answer: true, confidence, needsReview: false, elapsedMs: 1 }],
      callsUsed: 1, elapsedMs: 1, knownCostUsd: null, reason: "private-result", createdAt: new Date().toISOString(),
    };
    return { evidenceDigest: binding.evidenceDigest, result };
  };
  return calls;
}

function approval(binding: ObservationBinding): ObservationException {
  return { ...binding, source: "human", decision: "approved", interventionRef: "human-decision", expiresAt: new Date(Date.now() + 60_000).toISOString() };
}

test("legacy readbacks keep the same binding, policy and pinned ADR revisions are versioned without disclosing text", async () => {
  const { observer, autonomy, adr, check } = fixture();
  delete observer.autonomy;
  const legacy = contractOf(observer);
  assert.equal(legacy.version, flowDigest([observer.node, observer.contract.version, undefined, undefined, undefined]));
  assert.equal((await check()).autonomy, undefined);
  observer.autonomy = autonomy;
  const current = contractOf(observer);
  assert.notEqual(current.version, legacy.version);
  const confirmed = await check();
  assert.equal(confirmed.status, "succeeded");
  assert.equal(confirmed.autonomy?.reason, "ADR_CONFIRMED");
  assert.deepEqual(confirmed.autonomy?.matchedAdrIds, [adr.id]);
  assert.doesNotMatch(JSON.stringify([current, confirmed]), /Private/);
  autonomy.roleId = "other";
  assert.notEqual(contractOf(observer).version, current.version);
  assert.equal((await check()).status, "waiting_approval");
  autonomy.roleId = "qa";
  adr.decision = "changed";
  assert.notEqual(contractOf(observer).version, current.version);
  assert.equal((await check()).issue?.code, "ADR_VERSION_MISMATCH");
});

test("missing, invalid, failed or simulated evidence invokes neither the agent nor the exception callback", async () => {
  const { observer, autonomy, check } = fixture();
  const calls = agent(autonomy, 1);
  let lookups = 0;
  autonomy.exception = binding => { lookups++; return approval(binding); };
  const original = observer.queryNode;
  for (const patch of [
    { status: "failed" }, { status: "unknown" }, { status: "rolled_back" }, { status: "running" }, { mock: true },
    { synthetic: true }, { source: "simulation" }, { outputs: {} }, { eventId: "other" }, { evidenceRef: "../unsafe" },
  ] satisfies Partial<FlowObservation>[]) {
    observer.queryNode = async q => {
      const proof = await original(q);
      assert.equal(proof?.kind, "pipeline");
      return { ...proof, ...patch };
    };
    const result = await check();
    assert.notEqual(result.status, "succeeded");
    assert.equal(result.autonomy, undefined);
  }
  observer.queryNode = async () => undefined;
  assert.equal((await check()).status, "waiting_input");
  assert.equal(calls.length, 0);
  assert.equal(lookups, 0);
});

test("a pending semantic decision is stable across polls but cannot follow a changed observation", async () => {
  const { run, autonomy, check, response } = fixture();
  const calls = agent(autonomy, 0.7);
  const first = await check();
  assert.equal(first.status, "waiting_approval");
  assert.equal(first.issue?.code, "ADR_LOW_CONFIDENCE");
  assert.equal(first.outputs, undefined);
  assert.doesNotMatch(JSON.stringify(first), /private-result/);
  const decision = approval(calls[0]!);
  run.nodes[0]!.attempts[0]!.autonomy = structuredClone(first.autonomy);
  run.revision++;
  autonomy.exception = () => decision;
  const accepted = await check();
  assert.equal(calls.length, 1);
  assert.equal(accepted.status, "succeeded");
  assert.equal(accepted.interventionRef, decision.interventionRef);
  assert.equal(accepted.expiresAt, decision.expiresAt);
  assert.equal(accepted.evidenceRef, response.evidenceRef);
  response.outputs.artifact = "v2";
  const changed = await check();
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0]!.evidenceDigest, calls[1]!.evidenceDigest);
  assert.equal(changed.issue?.code, "ADR_EXCEPTION_INVALID");
  assert.equal(changed.interventionRef, undefined);
});

test("a host exception must match the current scope, attempt, evidence and expiry, and rejection is terminal", async () => {
  const { autonomy, check } = fixture("ask_human");
  let original!: ObservationException;
  autonomy.exception = binding => { original = approval(binding); return original; };
  assert.equal((await check()).status, "succeeded");
  for (const patch of [
    { factoryId: "different" }, { projectId: "other" }, { attempt: 2 }, { planDigest: "old" },
    { evidenceDigest: "old" }, { evidenceRef: "other" }, { nodePath: "other" }, { rootRunId: "other" },
    { interventionRef: "../private" }, { expiresAt: "2000-01-01T00:00:00Z" }, { source: "model" },
  ]) {
    autonomy.exception = () => Object.assign({}, original, patch);
    const invalid = await check();
    assert.equal(invalid.status, "waiting_approval");
    assert.equal(invalid.interventionRef, undefined);
    assert.equal(invalid.outputs, undefined);
  }
  autonomy.exception = binding => ({ ...approval(binding), decision: "rejected" });
  const denied = await check();
  assert.equal(denied.status, "failed");
  assert.equal(denied.issue?.code, "ADR_HUMAN_REJECTED");
  assert.equal(denied.interventionRef, original.interventionRef);
});

test("a denial cannot be overwritten by a trusted exception, and protected milestones reject automation", async () => {
  const { autonomy, observer, check } = fixture("auto_deny");
  let lookups = 0;
  autonomy.exception = binding => { lookups++; return approval(binding); };
  const calls = agent(autonomy, 1);
  assert.equal((await check()).issue?.code, "ADR_DENIED");
  assert.equal(lookups, 0);
  assert.equal(calls.length, 0);
  observer.review = { authorId: "author", reviewerId: "reviewer", baseSha: "b".repeat(40), candidateDigest: "a".repeat(64) };
  observer.release = { releaseId: "release", targetPercent: 100 };
  for (const milestone of ["review", "merge", "rollout", "production"] as const) {
    observer.contract.milestone = milestone;
    observer.node = {
      kind: "pipeline", id: "milestone", environment: "sample", live: milestone === "production",
      version: milestone === "review" ? observer.review.candidateDigest : "b".repeat(40),
    };
    assert.throws(() => contractOf(observer), /ordinary observation/);
    delete observer.autonomy;
    assert.equal(contractOf(observer).milestone, milestone);
    observer.autonomy = autonomy;
  }
});

test("a positive bound decision succeeds, a stuck agent times out to a human without an approval", async () => {
  const { autonomy, check } = fixture();
  const calls = agent(autonomy, 0.91);
  assert.equal((await check()).autonomy?.reason, "AGENT_CONFIRMED");
  assert.equal(calls.length, 1);
  autonomy.agent = async () => new Promise(() => {});
  const decision = await check(0.01);
  assert.equal(decision.status, "waiting_approval");
  assert.equal(decision.issue?.code, "ADR_AGENT_UNAVAILABLE");
});
