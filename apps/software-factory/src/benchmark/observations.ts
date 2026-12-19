import { createHash } from "node:crypto";

interface TrialRecord {
  row: {
    runId: string; trialId: string; scenarioId: string; mode: string; conditions: string;
    evidenceRef: string; durationMs: number; accepted: boolean; completed: boolean; repairRounds: number;
  };
  detail: {
    runId: string; conditions: string; verifiedMs: number; returnMs: number; scoped: boolean; status: string;
    verdict: { smoke: {ok: boolean}; holdout: {ok: boolean} } | null;
    stageMs: Array<{ stage: string; ms: number }>;
    calls: Array<{ input_tokens: number; cached_input_tokens?: number; output_tokens: number }>;
  };
}

/** Detect accidental log/row mismatches. The digest does not attest who ran the experiment. */
export function observationFromTrial({row, detail}: TrialRecord) {
  const digest = createHash("sha256").update(JSON.stringify(detail)).digest("hex");
  if (digest !== row.evidenceRef) throw new Error("Trial evidence digest mismatch");
  const accepted = Boolean(detail.scoped && detail.verdict?.smoke.ok && detail.verdict?.holdout.ok);
  const completed = detail.status === (row.mode === "harness" ? "returned" : "passed");
  if (row.runId !== [row.trialId, row.scenarioId, row.mode].join("-") ||
      row.runId !== detail.runId || row.conditions !== detail.conditions ||
      row.durationMs !== detail.verifiedMs || row.completed !== completed || row.accepted !== accepted) {
    throw new Error("Trial observation and evidence disagree");
  }
  // A review retry can replace a prior stage log. Do not sum an incomplete series.
  const { calls, stageMs } = detail;
  const stages = stageMs.map(s => s.stage).sort().join(",");
  const expected = row.mode === "managed" ? "build,plan,review" : "build";
  const complete = calls.length === stageMs.length && stages === expected && row.repairRounds === 0;
  function sum(key: keyof TrialRecord["detail"]["calls"][number]) {
    if (!complete || calls.some(c => c[key] == null)) return null;
    return calls.reduce((n, c) => {
      const value = c[key]!;
      if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid trial usage");
      return n + value;
    }, 0);
  }
  return { ...row, returnMs: detail.returnMs, modelCalls: complete ? calls.length : null,
    inputTokens: sum("input_tokens"), cachedInputTokens: sum("cached_input_tokens"), outputTokens: sum("output_tokens") };
}
