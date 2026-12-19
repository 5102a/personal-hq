import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { evaluateBaseline } from "../src/benchmark/baseline.js";
import { observationFromTrial } from "../src/benchmark/observations.js";

function fixture() {
  const detail = {
    runId: "trial-page-end-native", conditions: "fixed", verifiedMs: 100, returnMs: 90,
    base: "fixture", scoped: true, status: "passed", stageMs: [{stage: "build", ms: 60}],
    calls: [{input_tokens: 40, cached_input_tokens: 10, output_tokens: 20}],
    verdict: {smoke:{ok:true},holdout:{ok:true}},
  };
  const row = {
    source:"synthetic", runId: detail.runId, trialId: "trial", conditions: detail.conditions,
    scenarioId: "page-end", mode: "native", durationMs: 100, completed:true, accepted:true, repairRounds: 0,
    evidenceRef: createHash("sha256").update(JSON.stringify(detail)).digest("hex"),
  };
  return {row, detail};
}

test("receipt digest binds telemetry, status, timing and external acceptance to one run", () => {
  const sample = fixture();
  const record = observationFromTrial(sample);
  assert.equal(record.inputTokens, 40);
  assert.equal(record.cachedInputTokens, 10);
  assert.equal(record.modelCalls, 1);
  assert.equal(record.outputTokens, 20);
  assert.equal(record.returnMs, 90);
  assert.equal(evaluateBaseline([record]).synthetic.unmatched.length, 1);
  for (const change of [{completed:false},{accepted:false},{durationMs:99},{conditions:"different"},{mode:"managed"}]) {
    assert.throws(() => observationFromTrial({row:{...sample.row,...change},detail:sample.detail}));
  }
  sample.detail.calls[0]!.input_tokens = 20;
  assert.throws(() => observationFromTrial(sample), /digest/);
});

test("an unreported turn prevents partial token accounting", () => {
  const sample = fixture();
  sample.detail.calls = [];
  sample.row.evidenceRef = createHash("sha256").update(JSON.stringify(sample.detail)).digest("hex");
  const record = observationFromTrial(sample);
  assert.equal(record.inputTokens, null);
  assert.equal(record.modelCalls, null);
});

test("a successful managed run cannot lose an entire planner or reviewer log and still claim complete usage", () => {
  const sample = fixture();
  sample.row.mode = "managed";
  sample.row.runId = sample.detail.runId = "trial-page-end-managed";
  const usage = () => {
    sample.row.evidenceRef = createHash("sha256").update(JSON.stringify(sample.detail)).digest("hex");
    return observationFromTrial(sample).modelCalls;
  };
  assert.equal(usage(), null);
  for (const stage of ["plan", "review"]) {
    sample.detail.stageMs.push({stage, ms: 10});
    sample.detail.calls.push({...sample.detail.calls[0]!});
    assert.equal(usage(), stage === "review" ? 3 : null);
  }
});
