import scenarios from "./scenarios.json" with { type: "json" };

export { scenarios };

const modes = ["harness", "native", "managed"] as const;
type Mode = typeof modes[number];
type Source = "synthetic" | "real";

interface Observation {
  runId: string;
  source: Source;
  scenarioId: string;
  trialId: string;
  conditions: string;
  mode: Mode;
  evidenceRef: string;
  accepted?: boolean | null;
  completed?: boolean | null;
  durationMs?: number | null;
  returnMs?: number | null;
  modelCalls?: number | null;
  inputTokens?: number | null;
  cachedInputTokens?: number | null;
  outputTokens?: number | null;
  interventions?: number | null;
  repairRounds?: number | null;
  duplicateExecutions?: number | null;
  costUsd?: number | null;
}

type Triple = Record<Mode, Observation>;

function parseRow(input: unknown, index: number): Observation {
  function invalid(field: string): never {
    throw new Error(`Invalid ${field} at row ${index + 1}`);
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) invalid("observation");
  const row = input as Observation;
  if (row.source !== "synthetic" && row.source !== "real") invalid("source");
  if (!modes.includes(row.mode)) invalid("mode");
  if (!scenarios.some(s => s.id === row.scenarioId)) invalid("scenarioId");
  for (const field of ["trialId", "runId", "conditions", "evidenceRef"] as const) {
    const value = row[field];
    if (typeof value !== "string" || !value || value.trim() !== value) invalid(field);
  }
  for (const field of ["accepted", "completed"] as const) {
    if (row[field] != null && typeof row[field] !== "boolean") invalid(field);
  }
  for (const field of ["durationMs", "returnMs", "modelCalls", "inputTokens", "cachedInputTokens", "outputTokens",
    "costUsd", "interventions", "repairRounds", "duplicateExecutions"] as const) {
    const value = row[field];
    if (value == null) continue;
    if (!Number.isFinite(value) || value < 0) invalid(field);
    if (field !== "durationMs" && field !== "returnMs" && field !== "costUsd" && !Number.isSafeInteger(value)) invalid(field);
  }
  if (row.returnMs != null && row.durationMs != null && row.returnMs > row.durationMs) invalid("returnMs");
  if (row.cachedInputTokens != null && row.inputTokens != null && row.cachedInputTokens > row.inputTokens) {
    invalid("cachedInputTokens");
  }
  return row;
}

function summarize(rows: Observation[]) {
  const groups = new Map<string, Partial<Triple>>();
  for (const row of rows) {
    const key = JSON.stringify([row.scenarioId, row.trialId, row.conditions]);
    const group = groups.get(key) ?? {};
    if (group[row.mode]) throw new Error(`Duplicate mode for trial at run ${row.runId}`);
    group[row.mode] = row;
    groups.set(key, group);
  }
  const triples: Triple[] = [];
  const unmatched = [];
  for (const group of groups.values()) {
    const { harness, native, managed } = group;
    if (harness && native && managed) {
      triples.push({ harness, native, managed });
    } else {
      const { scenarioId, trialId, conditions } = (harness ?? native ?? managed)!;
      unmatched.push({ scenarioId, trialId, conditions, missingModes: modes.filter(mode => !group[mode]) });
    }
  }
  const covered = new Set(triples.map(t => t.harness.scenarioId));
  const timed = triples.filter(t => t.harness.durationMs != null && t.harness.durationMs > 0
    && t.native.durationMs != null && t.managed.durationMs != null);
  function medianOverhead(mode: "native" | "managed") {
    if (!timed.length) return null;
    const values = timed.map(t => {
      const base = t.harness.durationMs!;
      return (t[mode].durationMs! - base) / base * 100;
    }).sort((a, b) => a - b);
    const mid = Math.floor(values.length / 2);
    return values.length % 2 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
  }

  function compare(value: (row: Observation) => number | null | undefined) {
    // Compare the same trials on all three arms, even when only one arm lacks telemetry.
    const paired = triples.filter(group => modes.every(mode => value(group[mode]) != null));
    const mean = (mode: Mode) => paired.length
      ? paired.reduce((sum, group) => sum + value(group[mode])!, 0) / paired.length
      : null;
    const harness = mean("harness");
    const native = mean("native");
    const managed = mean("managed");
    return {
      pairedTrials: paired.length, harness, native, managed,
      nativeVsHarness: native === null || harness === null ? null : native - harness,
      managedVsHarness: managed === null || harness === null ? null : managed - harness,
      managedVsNative: managed === null || native === null ? null : managed - native,
    };
  }

  return {
    matchedTrials: triples.length,
    medianOverheadPct: {
      pairedTrials: timed.length,
      nativeVsHarness: medianOverhead("native"),
      managedVsHarness: medianOverhead("managed"),
    },
    unmatched,
    missingScenarios: scenarios.map(s => s.id).filter(id => !covered.has(id)),
    metrics: {
      acceptanceRate: compare(r => r.accepted == null ? null : Number(r.accepted)),
      firstPassRate: compare(r => r.accepted == null || r.repairRounds == null ? null : Number(r.accepted && r.repairRounds === 0)),
      falseClosureRate: compare(r => r.completed == null || r.accepted == null ? null : Number(r.completed && !r.accepted)),
      deliverySuccessRate: compare(r => r.completed == null || r.accepted == null ? null : Number(r.completed && r.accepted)),
      durationMs: compare(r => r.durationMs),
      returnMs: compare(r => r.returnMs),
      modelCalls: compare(r => r.modelCalls),
      inputTokens: compare(r => r.inputTokens),
      cachedInputTokens: compare(r => r.cachedInputTokens),
      uncachedInputTokens: compare(r => r.inputTokens == null || r.cachedInputTokens == null ? null : r.inputTokens - r.cachedInputTokens),
      outputTokens: compare(r => r.outputTokens),
      interventions: compare(r => r.interventions),
      repairRounds: compare(r => r.repairRounds),
      duplicateExecutions: compare(r => r.duplicateExecutions),
      costUsd: compare(r => r.costUsd),
    },
  };
}

export function evaluateBaseline(input: unknown) {
  if (!Array.isArray(input)) throw new Error("Expected an array of observations");
  const rows = input.map(parseRow);
  const ids = new Set<string>();
  for (const row of rows) {
    if (ids.has(row.runId)) throw new Error(`Duplicate runId: ${row.runId}`);
    ids.add(row.runId);
  }
  return {
    synthetic: summarize(rows.filter(r => r.source === "synthetic")),
    real: summarize(rows.filter(r => r.source === "real")),
  };
}
