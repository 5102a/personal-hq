import type {
  DecisionExecutionResult,
  NodeConfirmation,
  RunProgress,
  RunReceipt,
  RunState,
} from "../types.js";

export type CalibrationHumanOutcome = "approved" | "rejected" | "overridden" | "unknown";
export type CalibrationDownstreamOutcome =
  | "passed"
  | "confirmed"
  | "delivered"
  | "live"
  | "failed"
  | "rolled_back"
  | "unknown";

export interface CalibrationDecisionObservation {
  decision: Pick<
    DecisionExecutionResult,
    "gateId" | "unitId" | "status" | "needsReview" | "advice" | "confidence" | "elapsedMs" | "knownCostUsd" | "createdAt"
  >;
  humanOutcome?: CalibrationHumanOutcome;
  downstreamOutcome?: CalibrationDownstreamOutcome;
}

export interface CalibrationRunRecord {
  runId?: string;
  state?: Pick<
    RunState,
    "runId" | "status" | "decisions" | "confirmations" | "operatorActions" | "nodes"
  >;
  receipt?: Pick<RunReceipt, "runId" | "status" | "confirmations" | "operatorActions">;
  progress?: Pick<RunProgress, "delivery" | "live" | "observations">;
  humanOutcome?: CalibrationHumanOutcome;
  downstreamOutcome?: CalibrationDownstreamOutcome;
  decisions?: CalibrationDecisionObservation[];
}

export type ConfidenceBucketLabel = "[0.5-0.7)" | "[0.7-0.85)" | "[0.85-1.0]";

export interface ConfidenceCalibrationBucket {
  range: ConfidenceBucketLabel;
  min: number;
  max: number;
  count: number;
  accurateCount: number;
  accuracy: number;
  falsePositiveCount: number;
  falseNegativeCount: number;
  avgConfidence: number | null;
}

export interface DecisionCalibrationReport {
  totalEvaluated: number;
  unevaluatedCount: number;
  autoConfirmedCount: number;
  escalatedCount: number;
  truePositiveCount: number;
  trueNegativeCount: number;
  falsePositiveCount: number;
  falsePositiveRate: number;
  falseNegativeCount: number;
  falseNegativeRate: number;
  confidenceBuckets: ConfidenceCalibrationBucket[];
  belowMinBucketCount: number;
  missingConfidenceCount: number;
  avgElapsedMs: number;
  totalKnownCostUsd: number;
  unreportedCount: number;
  currentMinConfidence: number;
  recommendedMinConfidence: number;
  thresholdHints: string[];
  evaluatedAt: string;
}

const FAILED_RUN_STATUSES = new Set([
  "failed_error",
  "failed_exhausted",
  "failed_scope_violation",
  "blocked_red_gate",
  "cancelled",
]);

function isFiniteNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function round(val: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(val * factor) / factor;
}

function resolveActualOutcome(
  record: CalibrationRunRecord,
  gateId?: string,
  obsHuman?: CalibrationHumanOutcome,
  obsDownstream?: CalibrationDownstreamOutcome
): "positive" | "negative" | "unknown" {
  const human = obsHuman ?? record.humanOutcome;
  const downstream = obsDownstream ?? record.downstreamOutcome;

  if (downstream === "failed" || downstream === "rolled_back") return "negative";
  if (human === "rejected" || human === "overridden") return "negative";

  const confirmations: Record<string, NodeConfirmation> | undefined =
    record.state?.confirmations ?? record.receipt?.confirmations;
  if (gateId && confirmations?.[gateId]?.source === "human") {
    const conf = confirmations[gateId]!;
    if (conf.status === "rejected") return "negative";
    if (conf.status === "confirmed") return "positive";
  }

  const actions = record.state?.operatorActions ?? record.receipt?.operatorActions ?? [];
  if (actions.includes("reject") || actions.includes("cancel")) return "negative";

  const progress = record.progress;
  if (
    progress?.delivery === "failed" ||
    progress?.live === "failed" ||
    progress?.live === "rolled_back"
  ) {
    return "negative";
  }

  const runStatus = record.receipt?.status ?? record.state?.status;
  if (runStatus && FAILED_RUN_STATUSES.has(runStatus)) return "negative";

  if (human === "approved") return "positive";
  if (actions.includes("approve")) return "positive";
  if (
    downstream === "passed" ||
    downstream === "confirmed" ||
    downstream === "delivered" ||
    downstream === "live"
  ) {
    return "positive";
  }
  if (progress?.live === "confirmed" || progress?.delivery === "confirmed") return "positive";
  if (runStatus === "passed") return "positive";

  return "unknown";
}

function extractObservations(record: CalibrationRunRecord): CalibrationDecisionObservation[] {
  if (record.decisions && record.decisions.length > 0) {
    return record.decisions;
  }

  const out: CalibrationDecisionObservation[] = [];
  const seenKeys = new Set<string>();

  const pushDecision = (d: DecisionExecutionResult) => {
    const key = `${d.gateId ?? ""}|${d.unitId}|${d.createdAt}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    out.push({
      decision: d,
      humanOutcome: record.humanOutcome,
      downstreamOutcome: record.downstreamOutcome,
    });
  };

  for (const d of record.state?.decisions ?? []) {
    pushDecision(d);
  }
  for (const node of record.state?.nodes ?? []) {
    if (node.decisionResult) pushDecision(node.decisionResult);
  }

  // Also include model/evidence node confirmations that carry embedded decision summaries
  // if no matching DecisionExecutionResult was already recorded.
  const confirmations = record.state?.confirmations ?? record.receipt?.confirmations ?? {};
  for (const [nodeId, conf] of Object.entries(confirmations)) {
    if (!conf.decision || conf.source === "human") continue;
    const alreadyRecorded = out.some(
      (o) =>
        (o.decision.gateId === nodeId || o.decision.unitId === conf.decision!.unitId) &&
        o.decision.status === conf.decision!.status
    );
    if (alreadyRecorded) continue;
    out.push({
      decision: {
        gateId: nodeId,
        unitId: conf.decision.unitId,
        status: conf.decision.status,
        needsReview: conf.status !== "confirmed",
        advice: conf.status === "confirmed" ? "proceed" : "human_review",
        confidence: conf.decision.confidence,
        elapsedMs: 0,
        knownCostUsd: null,
        createdAt: "",
      },
      humanOutcome: record.humanOutcome,
      downstreamOutcome: record.downstreamOutcome,
    });
  }

  return out;
}

function isAutoConfirmed(d: CalibrationDecisionObservation["decision"]): boolean {
  if (d.needsReview) return false;
  if (d.status !== "decided" && d.status !== "short_circuited") return false;
  return d.advice === "proceed";
}

function bucketForConfidence(confidence: number): ConfidenceBucketLabel | null {
  if (confidence >= 0.5 && confidence < 0.7) return "[0.5-0.7)";
  if (confidence >= 0.7 && confidence < 0.85) return "[0.7-0.85)";
  if (confidence >= 0.85 && confidence <= 1.0) return "[0.85-1.0]";
  return null;
}

/**
 * Joins historical DecisionExecutionResult records (`state.decisions` + `confirmations`)
 * against final delivery and human-override outcomes to compute FPR/FNR, confidence buckets,
 * latency/cost accounting, and recommended `minConfidence` threshold adjustments.
 */
export function calibrateDecisions(
  input:
    | CalibrationRunRecord[]
    | { runs: CalibrationRunRecord[]; currentMinConfidence?: number }
): DecisionCalibrationReport {
  const runs = Array.isArray(input) ? input : input.runs;
  const currentMinConfidence = Array.isArray(input)
    ? 0.8
    : (input.currentMinConfidence ?? 0.8);

  const bucketDefs: Array<{ range: ConfidenceBucketLabel; min: number; max: number }> = [
    { range: "[0.5-0.7)", min: 0.5, max: 0.7 },
    { range: "[0.7-0.85)", min: 0.7, max: 0.85 },
    { range: "[0.85-1.0]", min: 0.85, max: 1.0 },
  ];
  const bucketMap = new Map<
    ConfidenceBucketLabel,
    {
      def: { range: ConfidenceBucketLabel; min: number; max: number };
      count: number;
      accurateCount: number;
      fp: number;
      fn: number;
      confSum: number;
    }
  >();
  for (const def of bucketDefs) {
    bucketMap.set(def.range, { def, count: 0, accurateCount: 0, fp: 0, fn: 0, confSum: 0 });
  }

  let totalEvaluated = 0;
  let unevaluatedCount = 0;
  let autoConfirmedCount = 0;
  let escalatedCount = 0;
  let truePositiveCount = 0;
  let trueNegativeCount = 0;
  let falsePositiveCount = 0;
  let falseNegativeCount = 0;
  let belowMinBucketCount = 0;
  let missingConfidenceCount = 0;
  let elapsedSum = 0;
  let elapsedCount = 0;
  let totalKnownCostUsd = 0;
  let unreportedCount = 0;

  const confSamples: Array<{ confidence: number; actualPositive: boolean }> = [];

  for (const run of runs) {
    const observations = extractObservations(run);
    for (const obs of observations) {
      const outcome = resolveActualOutcome(
        run,
        obs.decision.gateId,
        obs.humanOutcome,
        obs.downstreamOutcome
      );
      if (outcome === "unknown") {
        unevaluatedCount++;
        continue;
      }

      totalEvaluated++;
      const autoPass = isAutoConfirmed(obs.decision);
      const actualPositive = outcome === "positive";
      const isFP = autoPass && !actualPositive;
      const isFN = !autoPass && actualPositive;
      const accurate = !isFP && !isFN;

      if (autoPass) autoConfirmedCount++;
      else escalatedCount++;

      if (isFP) falsePositiveCount++;
      else if (isFN) falseNegativeCount++;
      else if (autoPass) truePositiveCount++;
      else trueNegativeCount++;

      if (isFiniteNum(obs.decision.elapsedMs)) {
        elapsedSum += obs.decision.elapsedMs;
        elapsedCount++;
      }
      if (isFiniteNum(obs.decision.knownCostUsd)) {
        totalKnownCostUsd = Number((totalKnownCostUsd + obs.decision.knownCostUsd).toFixed(6));
      } else {
        unreportedCount++;
      }

      const conf = obs.decision.confidence;
      if (isFiniteNum(conf)) {
        confSamples.push({ confidence: conf, actualPositive });
        const label = bucketForConfidence(conf);
        if (label) {
          const b = bucketMap.get(label)!;
          b.count++;
          if (accurate) b.accurateCount++;
          if (isFP) b.fp++;
          if (isFN) b.fn++;
          b.confSum += conf;
        } else {
          belowMinBucketCount++;
        }
      } else {
        missingConfidenceCount++;
      }
    }
  }

  const confidenceBuckets: ConfidenceCalibrationBucket[] = bucketDefs.map((def) => {
    const b = bucketMap.get(def.range)!;
    return {
      range: def.range,
      min: def.min,
      max: def.max,
      count: b.count,
      accurateCount: b.accurateCount,
      accuracy: b.count > 0 ? round(b.accurateCount / b.count) : 0,
      falsePositiveCount: b.fp,
      falseNegativeCount: b.fn,
      avgConfidence: b.count > 0 ? round(b.confSum / b.count) : null,
    };
  });

  const falsePositiveRate =
    totalEvaluated > 0 ? round(falsePositiveCount / totalEvaluated) : 0;
  const falseNegativeRate =
    totalEvaluated > 0 ? round(falseNegativeCount / totalEvaluated) : 0;
  const avgElapsedMs = elapsedCount > 0 ? Math.round(elapsedSum / elapsedCount) : 0;

  // Threshold recommendation: minimize asymmetric loss (2.5 * FP + 1.0 * FN) over candidate cutoffs
  let recommendedMinConfidence = currentMinConfidence;
  const thresholdHints: string[] = [];

  if (totalEvaluated === 0) {
    thresholdHints.push(
      `No evaluated decision outcomes available; keep minConfidence=${currentMinConfidence.toFixed(2)}.`
    );
  } else if (falsePositiveCount === 0 && falseNegativeCount === 0) {
    thresholdHints.push(
      `Current minConfidence (${currentMinConfidence.toFixed(2)}) achieved 0 false positives and 0 false negatives across ${totalEvaluated} decision(s).`
    );
  } else if (confSamples.length > 0) {
    const candidates = [0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95];
    let bestThreshold = currentMinConfidence;
    let bestLoss = Infinity;
    let bestDist = Infinity;

    for (const t of candidates) {
      let simFp = 0;
      let simFn = 0;
      for (const s of confSamples) {
        const autoPass = s.confidence >= t;
        if (autoPass && !s.actualPositive) simFp++;
        if (!autoPass && s.actualPositive) simFn++;
      }
      const loss = 2.5 * simFp + 1.0 * simFn;
      const dist = Math.abs(t - currentMinConfidence);
      if (loss < bestLoss - 1e-9 || (Math.abs(loss - bestLoss) <= 1e-9 && dist < bestDist)) {
        bestLoss = loss;
        bestThreshold = t;
        bestDist = dist;
      }
    }

    recommendedMinConfidence = bestThreshold;
    if (recommendedMinConfidence > currentMinConfidence) {
      thresholdHints.push(
        `Raise minConfidence from ${currentMinConfidence.toFixed(2)} to ${recommendedMinConfidence.toFixed(2)} to reduce false-positive auto-confirmations (FPR=${(falsePositiveRate * 100).toFixed(1)}%).`
      );
    } else if (recommendedMinConfidence < currentMinConfidence) {
      thresholdHints.push(
        `Lower minConfidence from ${currentMinConfidence.toFixed(2)} to ${recommendedMinConfidence.toFixed(2)} to reduce unnecessary human escalations (FNR=${(falseNegativeRate * 100).toFixed(1)}%).`
      );
    } else {
      thresholdHints.push(
        `Keep minConfidence=${currentMinConfidence.toFixed(2)}; inspect miscalibrated cases (FP=${falsePositiveCount}, FN=${falseNegativeCount}).`
      );
    }
  } else {
    thresholdHints.push(
      `Confidence scores missing on evaluated decisions; instrument confidence reporting before tuning minConfidence.`
    );
  }

  for (const bucket of confidenceBuckets) {
    if (bucket.count >= 2 && bucket.accuracy < 0.75) {
      thresholdHints.push(
        `Confidence bucket ${bucket.range} accuracy is ${(bucket.accuracy * 100).toFixed(0)}% (${bucket.falsePositiveCount} FP, ${bucket.falseNegativeCount} FN); consider requiring review in this band.`
      );
    }
  }

  return {
    totalEvaluated,
    unevaluatedCount,
    autoConfirmedCount,
    escalatedCount,
    truePositiveCount,
    trueNegativeCount,
    falsePositiveCount,
    falsePositiveRate,
    falseNegativeCount,
    falseNegativeRate,
    confidenceBuckets,
    belowMinBucketCount,
    missingConfidenceCount,
    avgElapsedMs,
    totalKnownCostUsd,
    unreportedCount,
    currentMinConfidence,
    recommendedMinConfidence,
    thresholdHints,
    evaluatedAt: new Date().toISOString(),
  };
}
