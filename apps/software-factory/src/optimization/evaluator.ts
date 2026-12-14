import fs from "node:fs";
import path from "node:path";
import { assertNoSecretLeak } from "../decision/protocols.js";
import { writeJsonAtomic } from "../engine/gate.js";
import { claim } from "../state/actions.js";
import { analyzeCriticalPath } from "../trace/analytics.js";
import type { TraceDetail } from "../trace/api.js";
import type { DecisionExecutionResult } from "../types.js";

export type PolicyLifecycleMode = "disabled" | "shadow" | "active" | "rolled_back";

export interface OptimizationPolicy {
  id: string;
  name?: string;
  version?: string;
  description?: string;
  minConfidence?: number;
  maxRepairRounds?: number;
  skipNodes?: string[];
  latencyMultiplier?: number;
  costMultiplier?: number;
  metadata?: Record<string, unknown>;
}

export interface OfflineEvalSampleObject {
  trace: TraceDetail;
  decisions?: DecisionExecutionResult[];
}

export type OfflineEvalDatasetItem = TraceDetail | OfflineEvalSampleObject;

export interface SimulatedRunOutcome {
  valid?: boolean;
  success: boolean;
  latencyMs: number;
  interventions: number;
  knownCostUsd: number | null;
  warning?: string;
}

export type SimulateRunFn = (
  sample: OfflineEvalSampleObject,
  policy: OptimizationPolicy
) => Promise<SimulatedRunOutcome> | SimulatedRunOutcome;

export interface EvaluatePolicyOfflineInput {
  dataset: OfflineEvalDatasetItem[];
  baselinePolicy: OptimizationPolicy;
  candidatePolicy: OptimizationPolicy;
  simulateRun?: SimulateRunFn;
}

export interface PolicyEvaluationReport {
  policyId: string;
  baselinePolicyId: string;
  sampleCount: number;
  validSampleCount: number;
  successRateBaseline: number;
  successRateCandidate: number;
  successRateDelta: number;
  avgLatencyDeltaMs: number;
  interventionRateDelta: number;
  knownCostDeltaUsd: number | null;
  unreportedCostCount: number;
  warnings: string[];
  evaluatedAt: string;
}

export interface ManagedPolicyRecord {
  policy: OptimizationPolicy;
  mode: PolicyLifecycleMode;
  previousActivePolicyId?: string | null;
  lastEvaluation?: PolicyEvaluationReport;
  readinessReason?: string;
  createdAt: string;
  updatedAt: string;
  shadowedAt?: string;
  activatedAt?: string;
  rolledBackAt?: string;
}

export interface PolicyStoreFile {
  apiVersion: "software-factory/v1";
  kind: "PolicyStore";
  updatedAt: string;
  activePolicyId: string | null;
  policies: Record<string, ManagedPolicyRecord>;
}

export interface SetPolicyModeOptions {
  readinessReady?: boolean;
  readinessReason?: string;
  readiness?: { ready: boolean; reason?: string };
  confirm?: boolean;
}

function isTraceDetail(item: OfflineEvalDatasetItem): item is TraceDetail {
  return "summary" in item && "projection" in item;
}

function normalizeSample(item: OfflineEvalDatasetItem): OfflineEvalSampleObject {
  return isTraceDetail(item) ? { trace: item } : item;
}

function round(val: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(val * factor) / factor;
}

function finiteNum(val: unknown): number | undefined {
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function defaultSimulateRun(
  sample: OfflineEvalSampleObject,
  policy: OptimizationPolicy
): SimulatedRunOutcome {
  const { trace, decisions } = sample;
  if (
    trace.coverage.issues.includes("receipt_mismatch") ||
    trace.projection.spans.length === 0
  ) {
    return {
      valid: false,
      success: false,
      latencyMs: 0,
      interventions: 0,
      knownCostUsd: null,
      warning: `Run '${trace.summary.runId}' excluded due to incomplete/mismatched trace coverage.`,
    };
  }

  const spans = trace.projection.spans.filter((s) => !s.superseded);
  const crit = analyzeCriticalPath(trace);
  let latencyMs = crit.totalDurationMs;
  let success = trace.summary.status === "passed";

  let interventions = spans.filter(
    (s) =>
      s.kind === "intervention" ||
      s.kind === "approval" ||
      s.kind === "wait" ||
      (s.kind === "decision" && s.status === "review")
  ).length;

  let knownCostSum = 0;
  let costReportedSpans = 0;
  for (const s of spans) {
    const c = finiteNum(s.costUsd);
    if (c !== undefined) {
      knownCostSum += c;
      costReportedSpans++;
    }
  }
  let knownCostUsd: number | null = costReportedSpans > 0 ? knownCostSum : null;

  let warning: string | undefined;

  if (policy.skipNodes && policy.skipNodes.length > 0) {
    const skipSet = new Set(policy.skipNodes);
    for (const s of spans) {
      if (!s.nodeId || !skipSet.has(s.nodeId)) continue;
      if (s.status === "failed" || s.status === "blocked") {
        warning = `Policy '${policy.id}' skips failing node '${s.nodeId}' in run '${trace.summary.runId}'.`;
        continue;
      }
      const spanDur = (finiteNum(s.durationMs) ?? 0) + (finiteNum(s.waitingMs) ?? 0);
      latencyMs = Math.max(0, latencyMs - spanDur);
      if (s.kind === "approval" || s.kind === "wait") {
        interventions = Math.max(0, interventions - 1);
      }
      const c = finiteNum(s.costUsd);
      if (c !== undefined && knownCostUsd !== null) {
        knownCostUsd = Math.max(0, Number((knownCostUsd - c).toFixed(6)));
      }
    }
  }

  if (policy.maxRepairRounds !== undefined) {
    const maxAttempt = spans
      .filter((s) => s.kind === "agent" && typeof s.attempt === "number")
      .reduce((max, s) => Math.max(max, s.attempt!), 1);
    const repairRoundsUsed = Math.max(0, maxAttempt - 1);
    if (success && repairRoundsUsed > policy.maxRepairRounds) {
      success = false;
    } else if (!success && repairRoundsUsed >= 1 && policy.maxRepairRounds > repairRoundsUsed) {
      warning = `Policy '${policy.id}' increases maxRepairRounds above ${repairRoundsUsed}; historical failure cannot be assumed to pass offline.`;
    }
  }

  if (policy.minConfidence !== undefined && decisions && decisions.length > 0) {
    let deltaInterventions = 0;
    for (const d of decisions) {
      const wasReview = d.needsReview;
      const conf = finiteNum(d.confidence);
      if (conf === undefined) continue;
      const wouldReview = conf < policy.minConfidence;
      if (!wasReview && wouldReview) deltaInterventions++;
      else if (wasReview && !wouldReview) deltaInterventions--;
    }
    interventions = Math.max(0, interventions + deltaInterventions);
  }

  if (finiteNum(policy.latencyMultiplier) !== undefined) {
    latencyMs = Math.max(0, Math.round(latencyMs * policy.latencyMultiplier!));
  }
  if (finiteNum(policy.costMultiplier) !== undefined && knownCostUsd !== null) {
    knownCostUsd = Number((knownCostUsd * policy.costMultiplier!).toFixed(6));
  }

  return {
    valid: true,
    success,
    latencyMs,
    interventions,
    knownCostUsd,
    warning,
  };
}

/**
 * Replays a historical Trace dataset offline under `baselinePolicy` vs `candidatePolicy`.
 * Strictly read-only: never touches live workspaces, git repositories, or external APIs.
 */
export async function evaluatePolicyOffline(
  input: EvaluatePolicyOfflineInput
): Promise<PolicyEvaluationReport> {
  const { dataset, baselinePolicy, candidatePolicy, simulateRun } = input;
  const warnings: string[] = [];

  if (!dataset || dataset.length === 0) {
    warnings.push("Empty evaluation dataset.");
    return {
      policyId: candidatePolicy.id,
      baselinePolicyId: baselinePolicy.id,
      sampleCount: 0,
      validSampleCount: 0,
      successRateBaseline: 0,
      successRateCandidate: 0,
      successRateDelta: 0,
      avgLatencyDeltaMs: 0,
      interventionRateDelta: 0,
      knownCostDeltaUsd: null,
      unreportedCostCount: 0,
      warnings,
      evaluatedAt: new Date().toISOString(),
    };
  }

  let validSampleCount = 0;
  let baseSuccessCount = 0;
  let candSuccessCount = 0;
  let baseLatencySum = 0;
  let candLatencySum = 0;
  let baseInterventionSum = 0;
  let candInterventionSum = 0;
  let unreportedCostCount = 0;
  let matchedCostPairs = 0;
  let baseMatchedCostSum = 0;
  let candMatchedCostSum = 0;

  const runner = simulateRun ?? defaultSimulateRun;

  for (const item of dataset) {
    const sample = normalizeSample(item);
    const baseOut = await runner(sample, baselinePolicy);
    const candOut = await runner(sample, candidatePolicy);

    if (baseOut.warning) warnings.push(baseOut.warning);
    if (candOut.warning) warnings.push(candOut.warning);

    if (baseOut.valid === false || candOut.valid === false) {
      continue;
    }

    validSampleCount++;
    if (baseOut.success) baseSuccessCount++;
    if (candOut.success) candSuccessCount++;
    baseLatencySum += baseOut.latencyMs;
    candLatencySum += candOut.latencyMs;
    baseInterventionSum += baseOut.interventions;
    candInterventionSum += candOut.interventions;

    const baseCost = finiteNum(baseOut.knownCostUsd);
    const candCost = finiteNum(candOut.knownCostUsd);
    if (baseCost === undefined || candCost === undefined) {
      unreportedCostCount++;
    } else {
      matchedCostPairs++;
      baseMatchedCostSum += baseCost;
      candMatchedCostSum += candCost;
    }
  }

  if (unreportedCostCount > 0) {
    warnings.push(
      `${unreportedCostCount} valid sample(s) omitted cost telemetry; knownCostDeltaUsd reflects only reported pairs.`
    );
  }

  const successRateBaseline =
    validSampleCount > 0 ? round(baseSuccessCount / validSampleCount) : 0;
  const successRateCandidate =
    validSampleCount > 0 ? round(candSuccessCount / validSampleCount) : 0;
  const successRateDelta = round(successRateCandidate - successRateBaseline);
  const avgLatencyDeltaMs =
    validSampleCount > 0
      ? Math.round((candLatencySum - baseLatencySum) / validSampleCount)
      : 0;
  const interventionRateDelta =
    validSampleCount > 0
      ? round((candInterventionSum - baseInterventionSum) / validSampleCount)
      : 0;
  const knownCostDeltaUsd =
    matchedCostPairs > 0
      ? Number((candMatchedCostSum - baseMatchedCostSum).toFixed(6))
      : null;

  return {
    policyId: candidatePolicy.id,
    baselinePolicyId: baselinePolicy.id,
    sampleCount: dataset.length,
    validSampleCount,
    successRateBaseline,
    successRateCandidate,
    successRateDelta,
    avgLatencyDeltaMs,
    interventionRateDelta,
    knownCostDeltaUsd,
    unreportedCostCount,
    warnings: Array.from(new Set(warnings)),
    evaluatedAt: new Date().toISOString(),
  };
}

/**
 * Persists optimization policies at `<homeDir>/optimization/policies.json` with
 * `disabled -> shadow -> active` and `rolled_back` lifecycle governance.
 * Enforces cold-start readiness gate and explicit maintenance confirmation before activation.
 */
export class PolicyManager {
  readonly homeDir: string;
  readonly filePath: string;

  constructor(homeDir: string) {
    this.homeDir = path.resolve(homeDir);
    this.filePath = path.join(this.homeDir, "optimization", "policies.json");
  }

  private readRaw(): PolicyStoreFile {
    if (!fs.existsSync(this.filePath)) {
      return {
        apiVersion: "software-factory/v1",
        kind: "PolicyStore",
        updatedAt: new Date(0).toISOString(),
        activePolicyId: null,
        policies: {},
      };
    }
    const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<PolicyStoreFile>;
    return {
      apiVersion: "software-factory/v1",
      kind: "PolicyStore",
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
      activePolicyId: typeof parsed.activePolicyId === "string" ? parsed.activePolicyId : null,
      policies:
        parsed.policies && typeof parsed.policies === "object" && !Array.isArray(parsed.policies)
          ? parsed.policies
          : {},
    };
  }

  private withLock<T>(fn: (store: PolicyStoreFile) => { result: T; changed: boolean }): T {
    const release = claim(this.filePath + ".lock");
    try {
      const store = this.readRaw();
      const { result, changed } = fn(store);
      if (changed) {
        store.updatedAt = new Date().toISOString();
        assertNoSecretLeak(store);
        writeJsonAtomic(this.filePath, store);
      }
      return result;
    } finally {
      release();
    }
  }

  getState(): PolicyStoreFile {
    return structuredClone(this.readRaw());
  }

  listPolicies(): ManagedPolicyRecord[] {
    return structuredClone(Object.values(this.readRaw().policies));
  }

  getPolicy(policyId: string): ManagedPolicyRecord | undefined {
    const rec = this.readRaw().policies[policyId];
    return rec ? structuredClone(rec) : undefined;
  }

  getActivePolicy(): ManagedPolicyRecord | undefined {
    const raw = this.readRaw();
    if (!raw.activePolicyId) return undefined;
    const rec = raw.policies[raw.activePolicyId];
    return rec && rec.mode === "active" ? structuredClone(rec) : undefined;
  }

  registerPolicy(policy: OptimizationPolicy): ManagedPolicyRecord {
    if (!policy.id?.trim()) {
      throw new Error("OptimizationPolicy requires a non-empty id.");
    }
    return this.withLock((store) => {
      const now = new Date().toISOString();
      const existing = store.policies[policy.id];
      const next: ManagedPolicyRecord = existing
        ? {
            ...existing,
            policy: structuredClone(policy),
            updatedAt: now,
          }
        : {
            policy: structuredClone(policy),
            mode: "disabled",
            previousActivePolicyId: null,
            createdAt: now,
            updatedAt: now,
          };
      store.policies[policy.id] = next;
      return { result: structuredClone(next), changed: true };
    });
  }

  recordEvaluation(policyId: string, report: PolicyEvaluationReport): ManagedPolicyRecord {
    return this.withLock((store) => {
      const existing = store.policies[policyId];
      if (!existing) {
        throw new Error(`Policy '${policyId}' is not registered.`);
      }
      const next: ManagedPolicyRecord = {
        ...existing,
        lastEvaluation: structuredClone(report),
        updatedAt: new Date().toISOString(),
      };
      store.policies[policyId] = next;
      return { result: structuredClone(next), changed: true };
    });
  }

  setMode(
    policyId: string,
    nextMode: PolicyLifecycleMode,
    opts: SetPolicyModeOptions = {}
  ): ManagedPolicyRecord {
    if (nextMode === "rolled_back") {
      return this.rollback(policyId);
    }

    return this.withLock((store) => {
      const current = store.policies[policyId];
      if (!current) {
        throw new Error(`Policy '${policyId}' is not registered.`);
      }

      const readinessReady = opts.readinessReady ?? opts.readiness?.ready;
      const readinessReason = opts.readinessReason ?? opts.readiness?.reason;

      if (nextMode === "active") {
        if (readinessReady !== true) {
          throw new Error(
            `Cannot activate policy '${policyId}': optimization readiness gate is not ready` +
              (readinessReason ? ` (${readinessReason})` : ".")
          );
        }
        if (opts.confirm !== true) {
          throw new Error(
            `Cannot activate policy '${policyId}': explicit maintenance confirmation (confirm: true) is required.`
          );
        }
      }

      const now = new Date().toISOString();
      const updated: ManagedPolicyRecord = {
        ...current,
        mode: nextMode,
        updatedAt: now,
        ...(readinessReason ? { readinessReason } : {}),
      };

      if (nextMode === "shadow") {
        updated.shadowedAt = now;
        if (store.activePolicyId === policyId) {
          store.activePolicyId = null;
        }
      } else if (nextMode === "disabled") {
        if (store.activePolicyId === policyId) {
          store.activePolicyId = null;
        }
      } else if (nextMode === "active") {
        const prevActiveId =
          store.activePolicyId && store.activePolicyId !== policyId
            ? store.activePolicyId
            : null;
        updated.previousActivePolicyId = prevActiveId;
        updated.activatedAt = now;

        if (prevActiveId && store.policies[prevActiveId]) {
          store.policies[prevActiveId] = {
            ...store.policies[prevActiveId]!,
            mode: "disabled",
            updatedAt: now,
          };
        }
        store.activePolicyId = policyId;
      }

      store.policies[policyId] = updated;
      return { result: structuredClone(updated), changed: true };
    });
  }

  /**
   * Instantly rolls back the specified (or currently active) policy, restoring
   * `previousActivePolicyId` to `"active"` or reverting to no active policy (`"disabled"`).
   */
  rollback(policyId?: string): ManagedPolicyRecord {
    return this.withLock((store) => {
      const targetId = policyId ?? store.activePolicyId ?? undefined;
      if (!targetId) {
        throw new Error("No active policy available to roll back.");
      }
      const target = store.policies[targetId];
      if (!target) {
        throw new Error(`Policy '${targetId}' is not registered.`);
      }

      const now = new Date().toISOString();
      const prevId = target.previousActivePolicyId ?? null;
      const rolledBack: ManagedPolicyRecord = {
        ...target,
        mode: "rolled_back",
        rolledBackAt: now,
        updatedAt: now,
      };
      store.policies[targetId] = rolledBack;

      if (store.activePolicyId === targetId) {
        if (prevId && prevId !== targetId && store.policies[prevId]) {
          store.policies[prevId] = {
            ...store.policies[prevId]!,
            mode: "active",
            activatedAt: now,
            updatedAt: now,
          };
          store.activePolicyId = prevId;
        } else {
          store.activePolicyId = null;
        }
      }

      return { result: structuredClone(rolledBack), changed: true };
    });
  }
}
