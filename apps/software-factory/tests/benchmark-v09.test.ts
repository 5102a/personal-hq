import assert from "node:assert/strict";
import test from "node:test";
import example from "../benchmarks/example.synthetic.json" with { type: "json" };
import { scenarios, evaluateBaseline } from "../src/benchmark/baseline.js";

test("the baseline fixes the task mix and records an acceptance check for every case", () => {
  assert.equal(new Set(scenarios.map(s => s.id)).size, 15);
  const counts: Record<string, number> = {};
  for (const scenario of scenarios) {
    counts[scenario.category] = (counts[scenario.category] ?? 0) + 1;
    assert.ok(scenario.task.trim() && scenario.check.trim());
  }
  assert.deepEqual(counts, {
    bug: 3, feature: 3, crossModule: 2, performance: 2, crossDevice: 2, research: 2, recovery: 1,
  });
});

function triple(trialId: string, scenarioId = "page-end") {
  return ["harness", "native", "managed"].map((mode, i) => ({
    scenarioId, trialId, source: "synthetic", mode, conditions: "fixed-v1",
    runId: trialId + "-" + mode, evidenceRef: "check-" + trialId + "-" + mode,
    accepted: i !== 1, completed: true, durationMs: 100 + i * 20,
    interventions: i, repairRounds: i, duplicateExecutions: i === 0 ? 1 : 0,
    costUsd: i,
  }));
}

test("only complete, matched triples contribute, including failures and false closures", () => {
  const a = triple("a");
  const b = triple("b", "zero-cost");
  b[0]!.accepted = false;
  b[0]!.completed = false;
  b[2]!.durationMs = 80;
  const { synthetic, real } = evaluateBaseline([...a, ...b.reverse()]);
  assert.equal(synthetic.matchedTrials, 2);
  assert.equal(synthetic.missingScenarios.length, 13);
  assert.equal(synthetic.metrics.acceptanceRate.harness, 0.5);
  assert.equal(synthetic.metrics.acceptanceRate.native, 0);
  assert.equal(synthetic.metrics.acceptanceRate.managedVsHarness, 0.5);
  assert.equal(synthetic.metrics.acceptanceRate.managedVsNative, 1);
  assert.equal(synthetic.metrics.falseClosureRate.native, 1);
  assert.equal(synthetic.metrics.falseClosureRate.harness, 0);
  assert.equal(synthetic.metrics.firstPassRate.managed, 0);
  assert.equal(synthetic.metrics.durationMs.managedVsHarness, 10);
  assert.equal(synthetic.metrics.interventions.nativeVsHarness, 1);
  assert.equal(synthetic.metrics.repairRounds.managed, 2);
  assert.equal(synthetic.metrics.duplicateExecutions.managedVsHarness, -1);
  assert.equal(synthetic.metrics.costUsd.harness, 0);
  assert.equal(real.matchedTrials, 0);
  assert.equal(real.missingScenarios.length, 15);
  assert.equal(real.metrics.acceptanceRate.harness, null);
  assert.equal(real.metrics.costUsd.managedVsHarness, null);
});

test("one missing measurement excludes that entire triple from that metric only", () => {
  const [h, n, m] = triple("a");
  const partial = [{ ...h, costUsd: 1000 }, { ...n, costUsd: null }, { ...m, repairRounds: undefined }];
  const { metrics } = evaluateBaseline([...partial, ...triple("b")]).synthetic;
  assert.equal(metrics.costUsd.pairedTrials, 1);
  assert.equal(metrics.costUsd.harness, 0);
  assert.equal(metrics.costUsd.nativeVsHarness, 1);
  assert.equal(metrics.repairRounds.managed, 2);
  assert.equal(metrics.durationMs.harness, 100);
  const missing = evaluateBaseline(partial).synthetic.metrics;
  assert.equal(missing.costUsd.managedVsHarness, null);
  assert.equal(missing.costUsd.managedVsNative, null);
  assert.equal(missing.firstPassRate.native, null);
  assert.equal(missing.acceptanceRate.managed, 1);
});

test("rejects malformed or duplicate observations instead of silently picking a winner", () => {
  const rows = triple("same");
  const first = rows[0]!;
  for (const change of [
    { mode: "other" }, { source: undefined }, { source: "production" }, { runId: "" },
    { scenarioId: "unknown" }, { conditions: " " }, { trialId: null }, { evidenceRef: "" },
    { costUsd: -1 }, { costUsd: "0" }, { durationMs: Infinity }, { interventions: 1.5 },
    { repairRounds: -1 }, { duplicateExecutions: false }, { accepted: 0 }, { completed: "true" },
  ]) {
    assert.throws(() => evaluateBaseline([{ ...first, ...change }]), /Invalid/);
  }
  assert.throws(() => evaluateBaseline({}), /array/);
  assert.throws(() => evaluateBaseline([null]), /Invalid/);
  assert.throws(() => evaluateBaseline([...rows, { ...first, trialId: "different" }]), /Duplicate runId/);
  assert.throws(() => evaluateBaseline([...rows, { ...first, runId: "other" }]), /Duplicate mode/);
});

test("mismatched conditions and split provenance remain visible but never pair", () => {
  const a = triple("a");
  a[0]!.conditions = "changed-budget";
  const b = triple("b");
  b[1]!.source = "real";
  const c = triple("c");
  c[1]!.trialId = "other-trial";
  c[2]!.scenarioId = "csv-export";
  const report = evaluateBaseline([...a, ...b, ...c]);
  assert.equal(report.real.matchedTrials, 0);
  assert.equal(report.synthetic.matchedTrials, 0);
  assert.equal(report.real.missingScenarios.length, 15);
  assert.deepEqual(report.real.unmatched, [{
    scenarioId: "page-end", trialId: "b", conditions: "fixed-v1", missingModes: ["harness", "managed"],
  }]);
  assert.equal(report.synthetic.unmatched.length, 6);
  assert.equal(report.synthetic.metrics.durationMs.native, null);
});

test("the offline example contains only synthetic data and exposes gaps", () => {
  const { real, synthetic } = evaluateBaseline(example);
  assert.equal(real.matchedTrials, 0);
  assert.equal(real.unmatched.length, 0);
  assert.equal(synthetic.matchedTrials, 2);
  assert.equal(synthetic.unmatched.length, 1);
  assert.equal(synthetic.metrics.durationMs.nativeVsHarness, 30);
  assert.equal(synthetic.metrics.costUsd.pairedTrials, 1);
  assert.equal(synthetic.metrics.costUsd.nativeVsHarness, 0.125);
  assert.equal(synthetic.metrics.falseClosureRate.managed, 0.5);
});

test("paired timing uses a median of per-trial ratios and skips zero or missing denominators", () => {
  const trials = [[100, 125, 95], [200, 210, 240], [0, 10, 10], [300, 310, null]];
  const rows = trials.flatMap((durations, i) =>
    triple(String(i)).map((row, j) => ({ ...row, durationMs: durations[j] })));
  const result = evaluateBaseline(rows);
  assert.deepEqual(result.synthetic.medianOverheadPct, {
    pairedTrials: 2, nativeVsHarness: 15, managedVsHarness: 7.5,
  });
  assert.equal(result.real.medianOverheadPct.nativeVsHarness, null);
  const odd = evaluateBaseline([...rows, ...triple("outlier").map((row, i) => ({
    ...row, durationMs: i ? 100000 : 1,
  }))]);
  assert.equal(odd.synthetic.medianOverheadPct.nativeVsHarness, 25);
});

test("compares return latency, delivery success and tokens without counting unreported usage as zero", () => {
  const rows = triple("usage").map((row, index) => ({
    ...row, returnMs: 80 + index, modelCalls: index + 1,
    inputTokens: 100 + index, cachedInputTokens: index === 2 ? null : index, outputTokens: 9,
  }));
  rows[2]!.completed = false;
  const { metrics } = evaluateBaseline(rows).synthetic;
  assert.equal(metrics.deliverySuccessRate.managed, 0);
  assert.equal(metrics.acceptanceRate.managed, 1);
  assert.equal(metrics.returnMs.nativeVsHarness, 1);
  assert.equal(metrics.modelCalls.managedVsNative, 1);
  assert.equal(metrics.inputTokens.managed, 102);
  assert.equal(metrics.outputTokens.harness, 9);
  assert.equal(metrics.cachedInputTokens.pairedTrials, 0);
  assert.equal(metrics.uncachedInputTokens.native, null);
  rows[2]!.cachedInputTokens = 2;
  assert.equal(evaluateBaseline(rows).synthetic.metrics.uncachedInputTokens.managed, 100);
  for (const change of [{ modelCalls: .5 }, { cachedInputTokens: 200 }, { returnMs: 999 }, { outputTokens: -1 }]) {
    assert.throws(() => evaluateBaseline([{ ...rows[0], ...change }]), /Invalid/);
  }
});
