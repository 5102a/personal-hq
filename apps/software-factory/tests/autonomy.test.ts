import assert from "node:assert/strict";
import { test } from "node:test";
import { autonomyAdrDigest, evaluateAutonomy, type AutonomyInput } from "../src/decision/autonomy.js";
import { executeDecisionGate } from "../src/decision/engine.js";
import { parseAdrMarkdown, renderAdrMarkdown } from "../src/state/adr-store.js";
import type { AdrRecord, DecisionExecutionResult } from "../src/types.js";

const facts: AutonomyInput = {
  factoryId: "factory", projectId: "sample", pipelineId: "verify", stage: "verify", roleId: "qa",
  tags: ["local", "repeat", "other"], riskLevel: "green", boundary: "ordinary", evidence: "passed",
  evidenceDigest: "a".repeat(64),
};
const rule: AdrRecord = {
  id: "evidence-check", scope: "project", factoryId: "factory", projectId: "sample",
  status: "active", source: "manual_api", title: "Routine checks", category: "verification",
  autonomyRule: "auto_allow", trigger: "Inspect an existing receipt.", decision: "Confirm a matching result.",
  appliesTo: { pipelines: ["verify", "review"], roles: ["qa"], stages: ["verify"], tags: ["local", "repeat"] },
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
};
const agentPolicy = { gateId: "semantic", unitId: "judge", minConfidence: 0.9 };

function pinned(...adrs: AdrRecord[]): AutonomyInput {
  const pins = Object.fromEntries(adrs.map(adr => [adr.id, autonomyAdrDigest(adr)]));
  return { ...facts, adrs, policy: { enabled: true, pins } };
}

async function semantic(fallback = false): Promise<AutonomyInput> {
  const input = pinned(rule);
  input.policy!.agent = agentPolicy;
  const result = await executeDecisionGate({
    gate: {
      id: agentPolicy.gateId, unit: agentPolicy.unitId, minConfidence: agentPolicy.minConfidence,
      questions: [{ id: "same", primitive: "yes_no", proposition: "Is the explanation consistent?" }],
    },
    units: { judge: { kind: "decision-api", fallback: ["other"] }, other: { kind: "decision-api" } },
    state: "synthetic observation",
    transport: async (unitId, _unit, _state, questions, wave) => {
      if (fallback && unitId === "judge") throw new Error("Synthetic outage");
      return questions.map(q => ({
        id: q.id, primitive: q.primitive, status: "ok", wave, unitId, answer: true,
        confidence: 0.9, needsReview: false, elapsedMs: 1,
      }));
    },
  });
  return { ...input, agent: { evidenceDigest: input.evidenceDigest!, result } };
}

test("deterministic evidence leads and ordinary nodes do not need a model by default", async () => {
  assert.deepEqual(evaluateAutonomy(facts), { status: "allow", reason: "EVIDENCE_PASSED", matchedAdrIds: [] });
  const trusted = await semantic();
  for (const input of [facts, pinned(rule), trusted]) {
    for (const [evidence, status] of [["missing", "wait"], ["failed", "deny"], ["conflict", "human"]] as const) {
      const actual = evaluateAutonomy({ ...input, evidence });
      assert.equal(actual.status, status);
      assert.deepEqual(actual.matchedAdrIds, []);
    }
  }
});

test("development, merge, release and other protected boundaries never accept an ADR or agent approval", async () => {
  const trusted = await semantic();
  for (const input of [facts, pinned(rule), trusted]) {
    for (const boundary of ["development", "merge", "release", "human_gate", "permission_expansion", "write_authorization"] as const) {
      assert.deepEqual(evaluateAutonomy({ ...input, boundary }), { status: "human", reason: "PROTECTED_GATE", matchedAdrIds: [] });
    }
    assert.equal(evaluateAutonomy({ ...input, riskLevel: "red" }).status, "deny");
  }
});

test("only manually registered active revisions apply, independent of storage location or prose overlap", () => {
  const text = renderAdrMarkdown({ ...rule, decision: "Check the service.\nLimit to local staging." });
  const multiline = parseAdrMarkdown(text)!;
  assert.equal(multiline.decision, "Check the service.\nLimit to local staging.");
  const edited = parseAdrMarkdown(text.replace("local staging", "all targets"))!;
  assert.equal(evaluateAutonomy({ ...pinned(multiline), adrs: [edited] }).reason, "ADR_VERSION_MISMATCH");
  const parsed = parseAdrMarkdown(renderAdrMarkdown(rule), "rule.md")!;
  const input = pinned(parsed);
  assert.equal(autonomyAdrDigest(parsed), autonomyAdrDigest({ ...parsed, filePath: "moved.md" }));
  assert.equal(autonomyAdrDigest(parsed), autonomyAdrDigest(JSON.parse(JSON.stringify(parsed))));
  assert.deepEqual(evaluateAutonomy(input), { status: "allow", reason: "ADR_CONFIRMED", matchedAdrIds: [rule.id] });
  for (const changed of [
    { ...parsed, updatedAt: "2026-01-02T00:00:00Z" }, { ...parsed, decision: "Changed" },
    { ...parsed, appliesTo: {} }, { ...parsed, id: "same-words" },
  ]) {
    assert.equal(evaluateAutonomy({ ...input, adrs: [changed] }).reason, "ADR_VERSION_MISMATCH");
  }
  assert.equal(evaluateAutonomy({ ...input, adrs: [parsed, parsed] }).status, "human");
  assert.equal(evaluateAutonomy({ ...input, policy: { enabled: false, pins: input.policy!.pins } }).status, "human");
  assert.equal(evaluateAutonomy({ ...input, policy: { enabled: true, pins: {} } }).status, "human");
  for (const status of ["deprecated", "superseded"] as const) {
    assert.equal(evaluateAutonomy(pinned({ ...rule, status })).status, "human");
  }
  assert.equal(evaluateAutonomy(pinned({ ...rule, supersededBy: "new" })).status, "human");
  for (const source of ["human_approval", "review_feedback"] as const) {
    assert.equal(evaluateAutonomy(pinned({ ...rule, source, sourceRunId: "earlier" })).reason, "ADR_MANUAL_RULE_REQUIRED");
  }
});

test("all structured restrictions must be established, across global, factory and project rules", () => {
  const input = pinned(rule);
  for (const missing of ["pipelineId", "roleId", "stage", "tags"] as const) {
    assert.equal(evaluateAutonomy({ ...input, [missing]: undefined }).reason, "NO_MATCHING_ADR");
  }
  for (const patch of [
    { pipelineId: "different" }, { roleId: "builder" }, { stage: "gate" }, { tags: ["local"] },
    { tags: [] }, { projectId: "other" }, { factoryId: "another" },
  ]) {
    assert.equal(evaluateAutonomy({ ...input, ...patch }).reason, "NO_MATCHING_ADR");
  }
  const global = { ...rule, scope: "global" as const, projectId: undefined, factoryId: undefined };
  assert.equal(evaluateAutonomy({ ...pinned(global), projectId: "other", factoryId: "other" }).status, "allow");
  assert.equal(evaluateAutonomy(pinned({ ...global, projectId: "other" })).status, "human");
  assert.equal(evaluateAutonomy(pinned({ ...global, scope: "factory" })).status, "human");
  assert.equal(evaluateAutonomy(pinned({ ...global, scope: "factory", factoryId: "factory" })).status, "allow");
  assert.equal(evaluateAutonomy(pinned({ ...rule, projectId: undefined })).status, "human");
  assert.equal(evaluateAutonomy(pinned({ ...rule, appliesTo: { tags: [], stages: ["verify"] } })).status, "human");
});

test("explicit human rules and conflicts never grant access and denial wins regardless of record order", async () => {
  const ask: AdrRecord = { ...rule, id: "ask", autonomyRule: "ask_human" };
  const deny: AdrRecord = { ...rule, id: "deny", autonomyRule: "auto_deny" };
  assert.equal(evaluateAutonomy(pinned(ask)).status, "human");
  assert.equal(evaluateAutonomy(pinned({ ...ask, autonomyRule: "escalate_human" })).status, "human");
  assert.equal(evaluateAutonomy(pinned(rule, ask)).reason, "ADR_CONFLICT");
  assert.equal(evaluateAutonomy(pinned(deny)).reason, "ADR_DENIED");
  const trusted = await semantic();
  const conflict = { ...pinned(rule, deny), agent: trusted.agent };
  const actual = evaluateAutonomy(conflict);
  assert.deepEqual(actual, { status: "deny", reason: "ADR_DENIED_CONFLICT", matchedAdrIds: ["deny", rule.id] });
  assert.deepEqual(evaluateAutonomy({ ...conflict, adrs: [deny, rule] }), actual);
  assert.doesNotMatch(JSON.stringify(actual), /Routine checks|synthetic observation|Inspect an existing/);
});

test("semantic gates require a trusted, bound, high-confidence positive decision and reject fallback units", async () => {
  const input = await semantic();
  const proof = input.agent!;
  const verdict = (patch: Partial<DecisionExecutionResult>) =>
    evaluateAutonomy({ ...input, agent: { ...proof, result: { ...proof.result, ...patch } } });
  assert.equal(evaluateAutonomy({ ...input, agent: undefined }).status, "agent");
  assert.equal(evaluateAutonomy(input).reason, "AGENT_CONFIRMED");
  assert.equal(evaluateAutonomy({ ...input, evidenceDigest: "b".repeat(64) }).reason, "AGENT_BINDING_MISMATCH");
  assert.equal(evaluateAutonomy({ ...input, evidenceDigest: undefined }).reason, "UNBOUND_EVIDENCE");
  assert.equal(evaluateAutonomy({ ...pinned(rule), agent: proof }).status, "human");
  for (const patch of [
    { gateId: "other" }, { unitId: "other" }, { downstream: "gate" }, { status: "short_circuited" },
    { decision: "yes" }, { decision: false }, { combined: false }, { needsReview: true }, { callsUsed: 0 },
    { status: "error" }, { advice: "human_review" }, { status: "review" }, { batchResults: [] },
    { results: [] }, { results: [{ ...proof.result.results[0]!, status: "not_applicable" }] },
    { confidence: 0.89 }, { confidence: 1.1 }, { confidence: NaN }, { confidence: undefined },
    { results: [{ ...proof.result.results[0]!, answer: false }] },
    { results: [{ ...proof.result.results[0]!, confidence: 0.3 }] },
  ] satisfies Partial<DecisionExecutionResult>[]) assert.equal(verdict(patch).status, "human");
  for (const minConfidence of [0, NaN, Infinity, 1.1]) {
    assert.equal(evaluateAutonomy({
      ...input, policy: { ...input.policy!, agent: { ...agentPolicy, minConfidence } },
    }).reason, "INVALID_AGENT_POLICY");
  }
  const fallback = await semantic(true);
  assert.equal(fallback.agent!.result.unitId, "judge");
  assert.equal(fallback.agent!.result.results[0]?.unitId, "other");
  assert.equal(evaluateAutonomy(fallback).status, "human");
});
