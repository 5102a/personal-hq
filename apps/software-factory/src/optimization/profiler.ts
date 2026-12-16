import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "../engine/gate.js";
import { defaultFactoryHomeDir } from "../kernel/registry.js";
import { diagnoseTrace } from "../trace/analytics.js";
import type { TraceDetail, TraceSummary } from "../trace/api.js";
import type { TraceSpan } from "../trace/project.js";

export interface RoleLedgerProfilerEntry {
  role?: string;
  roleId?: string;
  runId: string;
  nodeId?: string;
  stage?: string;
  pipelineId?: string;
  taskType?: string;
  providerId: string;
  model?: string;
  success: boolean;
  firstPass?: boolean;
  repairRounds?: number;
  durationMs?: number;
  costUsd?: number | null;
  error?: string;
  failureMode?: string;
  synthetic?: boolean;
  specId?: string;
  coverageComplete?: boolean;
  ts?: string;
}

export interface CapabilityProfilerInputs {
  roleLedgerEntries?: RoleLedgerProfilerEntry[];
  traces?: TraceDetail[];
  traceSummaries?: TraceSummary[];
  repairRoundsByRunId?: Record<string, number>;
}

export interface BuildCapabilityProfilesOptions {
  homeDir?: string;
  filePath?: string;
  persist?: boolean;
  excludeSynthetic?: boolean;
  excludeIncomplete?: boolean;
  now?: string;
}

export interface CapabilityProfile {
  key: string;
  providerId: string;
  model: string | null;
  role: string;
  taskType: string;
  sampleCount: number;
  successCount: number;
  failureCount: number;
  successRate: number;
  firstPassCount: number;
  firstPassRate: number;
  avgRepairRounds: number;
  p50DurationMs: number;
  p95DurationMs: number;
  avgKnownCostUsd: number | null;
  totalKnownCostUsd: number;
  reportedCostCount: number;
  unreportedCostCount: number;
  failureModes: Record<string, number>;
  updatedAt: string;
}

export interface CapabilityProfilesSnapshot {
  apiVersion: "software-factory/v1";
  kind: "CapabilityProfiles";
  updatedAt: string;
  totalSamples: number;
  profiles: CapabilityProfile[];
}

interface NormalizedSample {
  providerId: string;
  model: string | null;
  role: string;
  taskType: string;
  success: boolean;
  firstPass: boolean;
  repairRounds: number;
  durationMs: number | null;
  costUsd: number | null;
  failureMode: string | null;
}

const SYNTHETIC_SPEC_PATTERN = /(?:^|[-_:.])(synthetic|mock|fixture)(?:$|[-_:.])/i;

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function capabilityProfileKey(
  providerId: string,
  model: string | null | undefined,
  role: string,
  taskType = "default"
): string {
  const cleanProvider = providerId.trim();
  const cleanModel = model?.trim() || "";
  const cleanRole = role.trim() || "default";
  const cleanTask = taskType.trim() || "default";
  return cleanModel
    ? `${cleanProvider}::${cleanModel}::${cleanRole}::${cleanTask}`
    : `${cleanProvider}::${cleanRole}::${cleanTask}`;
}

/**
 * Computes an exact percentile using linear interpolation (R-7) on sorted samples.
 */
export function computePercentile(values: readonly number[], percentile: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0]!;
  const clampedP = Math.max(0, Math.min(100, percentile));
  const pos = (clampedP / 100) * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  const weight = pos - lo;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * weight;
}

function classifyErrorMessage(error?: string): string {
  const text = (error ?? "").toLowerCase();
  if (!text) return "unknown";
  if (/timeout|timed_out|deadline/.test(text)) return "timeout";
  if (/scope_violation|forbidden_path|outside_allowed/.test(text)) return "scope_violation";
  if (/approval_expired|approval\.stale/.test(text)) return "approval_expired";
  if (/dependency|blocked_by/.test(text)) return "dependency_blocked";
  if (/resource|lease|quota|capacity|rate.?limit|429/.test(text)) return "resource_unavailable";
  if (/check_failed|holdout|deterministic|verification|test failed/.test(text)) return "check_failed";
  if (/provider|adapter|model|auth|network|econn|5\d\d/.test(text)) return "provider_error";
  return "unknown";
}

function spanDurationMs(span: TraceSpan): number | null {
  const explicit = finiteNumber(span.durationMs);
  if (explicit !== null && explicit >= 0) return explicit;
  if (span.startedAt && span.finishedAt) {
    const start = Date.parse(span.startedAt);
    const end = Date.parse(span.finishedAt);
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
      return end - start;
    }
  }
  return null;
}

function spanKnownCostUsd(span: TraceSpan, allSpans: readonly TraceSpan[]): number | null {
  const direct = finiteNumber(span.costUsd);
  let total = 0;
  let hasCost = false;
  if (direct !== null && direct >= 0) {
    total += direct;
    hasCost = true;
  }
  for (const child of allSpans) {
    if (child.superseded || child.parentSpanId !== span.spanId || child.kind !== "tool") continue;
    const childCost = finiteNumber(child.costUsd);
    if (childCost !== null && childCost >= 0) {
      total += childCost;
      hasCost = true;
    }
  }
  return hasCost ? total : null;
}

function countTraceRepairRounds(detail: TraceDetail): number {
  const spans = detail.projection.spans.filter(s => !s.superseded);
  const repairStages = spans.filter(s => s.kind === "stage" && s.stage === "repair");
  if (repairStages.length > 0) return repairStages.length;

  let maxAttempt = 0;
  for (const s of spans) {
    if ((s.kind === "agent" || s.kind === "dispatch") && typeof s.attempt === "number" && s.attempt > maxAttempt) {
      maxAttempt = s.attempt;
    }
  }
  if (maxAttempt > 1) return maxAttempt - 1;

  const repairAgents = spans.filter(
    s => (s.kind === "agent" || s.kind === "dispatch") && s.stage === "repair"
  );
  return repairAgents.length;
}

function isSyntheticEntry(providerId?: string, specId?: string, syntheticFlag?: boolean): boolean {
  if (syntheticFlag === true) return true;
  if (providerId && providerId.trim().toLowerCase() === "mock") return true;
  if (specId && (SYNTHETIC_SPEC_PATTERN.test(specId) || specId.toLowerCase().includes("synthetic"))) {
    return true;
  }
  return false;
}

function isTraceSynthetic(detail: TraceDetail): boolean {
  if (isSyntheticEntry(undefined, detail.summary.specId, undefined)) return true;
  for (const s of detail.projection.spans) {
    if (!s.superseded && s.providerId?.trim().toLowerCase() === "mock") return true;
  }
  return false;
}

function extractTraceSamples(
  detail: TraceDetail,
  repairRoundsByRunId?: Record<string, number>
): NormalizedSample[] {
  const spans = detail.projection.spans.filter(s => !s.superseded);
  const taskType = detail.summary.pipelineId?.trim() || "default";
  const diagnosis = diagnoseTrace(detail);
  const repairRounds =
    finiteNumber(repairRoundsByRunId?.[detail.summary.runId]) ?? countTraceRepairRounds(detail);

  const agentSpans = spans.filter(s => s.kind === "agent" && Boolean(s.providerId));
  const dispatchFallback =
    agentSpans.length > 0
      ? agentSpans
      : spans.filter(s => s.kind === "dispatch" && Boolean(s.providerId));

  if (dispatchFallback.length === 0) return [];

  const failSpan = diagnosis.firstFailureSpan;
  const samples: NormalizedSample[] = [];

  for (const span of dispatchFallback) {
    const providerId = span.providerId!.trim();
    const model = span.model?.trim() || null;
    const role = span.role?.trim() || "default";
    const spanFailed =
      span.status === "failed" ||
      span.status === "blocked" ||
      span.status === "rejected" ||
      span.status === "stale" ||
      span.status === "unknown";
    const spanPassed = span.status === "passed" || span.status === "confirmed";
    const success = spanPassed ? true : spanFailed ? false : detail.summary.status === "passed";
    const firstPass = success && repairRounds === 0 && span.stage !== "repair";
    const durationMs = spanDurationMs(span);
    const costUsd = spanKnownCostUsd(span, spans);

    let failureMode: string | null = null;
    if (!success) {
      const matchedFailureSpan =
        failSpan &&
        (failSpan.spanId === span.spanId ||
          (failSpan.providerId === span.providerId &&
            (failSpan.role ?? "default") === role));
      if (matchedFailureSpan && diagnosis.failureMode) {
        failureMode = diagnosis.failureMode;
      } else if (span.reason) {
        failureMode = classifyErrorMessage(span.reason);
      } else {
        failureMode = diagnosis.failureMode ?? "unknown";
      }
    }

    samples.push({
      providerId,
      model,
      role,
      taskType,
      success,
      firstPass,
      repairRounds: Math.max(0, repairRounds),
      durationMs,
      costUsd,
      failureMode,
    });
  }

  // If the overall run failed at a check/gate span while the agent span itself was "passed",
  // record the downstream check/gate failure mode on the last matching agent sample for the role.
  if (detail.summary.status !== "passed" && !diagnosis.healthy && diagnosis.failureMode && failSpan && failSpan.kind !== "agent" && failSpan.kind !== "dispatch") {
    const targetIdx = samples.findLastIndex(
      s => !failSpan.role || s.role === failSpan.role
    );
    if (targetIdx >= 0 && samples[targetIdx]!.failureMode === null) {
      samples[targetIdx]!.failureMode = diagnosis.failureMode;
    }
  }

  return samples;
}

function normalizeInputs(
  inputs: CapabilityProfilerInputs | readonly RoleLedgerProfilerEntry[] | readonly TraceDetail[]
): CapabilityProfilerInputs {
  if (Array.isArray(inputs)) {
    if (inputs.length === 0) return {};
    const first = inputs[0] as Record<string, unknown>;
    if ("summary" in first && "projection" in first) {
      return { traces: inputs as TraceDetail[] };
    }
    return { roleLedgerEntries: inputs as RoleLedgerProfilerEntry[] };
  }
  return inputs as CapabilityProfilerInputs;
}

export function resolveCapabilityProfilesPath(homeDir?: string): string {
  return path.join(path.resolve(homeDir ?? defaultFactoryHomeDir()), "optimization", "profiles.json");
}

/**
 * Persists a capability profiles snapshot atomically to `<homeDir>/optimization/profiles.json`.
 */
export function saveCapabilityProfiles(
  snapshot: CapabilityProfilesSnapshot,
  options: { homeDir?: string; filePath?: string } = {}
): string {
  const filePath = options.filePath
    ? path.resolve(options.filePath)
    : resolveCapabilityProfilesPath(options.homeDir);
  writeJsonAtomic(filePath, snapshot);
  return filePath;
}

/**
 * Loads the persisted capability profiles snapshot if present and valid.
 */
export function loadCapabilityProfiles(
  options: { homeDir?: string; filePath?: string } = {}
): CapabilityProfilesSnapshot | null {
  const filePath = options.filePath
    ? path.resolve(options.filePath)
    : resolveCapabilityProfilesPath(options.homeDir);
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<CapabilityProfilesSnapshot>;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.profiles)) {
      return null;
    }
    return {
      apiVersion: "software-factory/v1",
      kind: "CapabilityProfiles",
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
      totalSamples: typeof parsed.totalSamples === "number" ? parsed.totalSamples : parsed.profiles.length,
      profiles: parsed.profiles,
    };
  } catch {
    return null;
  }
}

/**
 * Aggregates Role Ledger entries and Trace details/summaries (including `diagnoseTrace` failure modes)
 * into auditable per-`(providerId, model, role, taskType)` capability profiles.
 */
export function buildCapabilityProfiles(
  rawInputs: CapabilityProfilerInputs | readonly RoleLedgerProfilerEntry[] | readonly TraceDetail[],
  options: BuildCapabilityProfilesOptions = {}
): CapabilityProfilesSnapshot {
  const inputs = normalizeInputs(rawInputs);
  const now = options.now ?? new Date().toISOString();
  const excludeSynthetic = options.excludeSynthetic === true;
  const excludeIncomplete = options.excludeIncomplete === true;

  const traceByRunId = new Map<string, TraceDetail>();
  for (const trace of inputs.traces ?? []) {
    traceByRunId.set(trace.summary.runId, trace);
  }

  const summaryByRunId = new Map<string, TraceSummary>();
  for (const summary of inputs.traceSummaries ?? []) {
    summaryByRunId.set(summary.runId, summary);
  }

  const coveredTraceRuns = new Set<string>();
  const samples: NormalizedSample[] = [];

  // Track which runs already consumed trace-level cost so multiple ledger entries on the same run
  // don't double-count span costs when ledger entries omit direct `costUsd`.
  const consumedTraceCostKeys = new Set<string>();

  for (const entry of inputs.roleLedgerEntries ?? []) {
    const trace = traceByRunId.get(entry.runId);
    const summary = summaryByRunId.get(entry.runId) ?? trace?.summary;
    const specId = entry.specId ?? summary?.specId;

    if (excludeSynthetic && (isSyntheticEntry(entry.providerId, specId, entry.synthetic) || (trace && isTraceSynthetic(trace)))) {
      continue;
    }
    if (excludeIncomplete) {
      const covComplete = entry.coverageComplete ?? summary?.coverage?.complete ?? true;
      if (!covComplete) continue;
    }

    const providerId = entry.providerId.trim();
    const model = entry.model?.trim() || null;
    const role = (entry.role ?? entry.roleId)?.trim() || "default";
    const taskType = (entry.taskType ?? entry.pipelineId ?? summary?.pipelineId ?? "default").trim() || "default";

    if (trace) {
      coveredTraceRuns.add(`${entry.runId}::${providerId}::${model ?? ""}::${role}`);
    }

    const repairRounds =
      finiteNumber(entry.repairRounds) ??
      finiteNumber(inputs.repairRoundsByRunId?.[entry.runId]) ??
      (trace ? countTraceRepairRounds(trace) : entry.stage === "repair" ? 1 : 0);

    const firstPass =
      typeof entry.firstPass === "boolean"
        ? entry.firstPass
        : entry.success && repairRounds === 0 && entry.stage !== "repair";

    const durationMs = finiteNumber(entry.durationMs);

    let costUsd = finiteNumber(entry.costUsd);
    if (costUsd === null && trace) {
      const spans = trace.projection.spans.filter(s => !s.superseded);
      const matchingSpan = spans.find(
        s =>
          (s.kind === "agent" || s.kind === "dispatch") &&
          s.providerId === providerId &&
          (s.model ?? null) === model &&
          ((s.role ?? "default") === role)
      );
      if (matchingSpan) {
        const costKey = `${entry.runId}::${matchingSpan.spanId}`;
        if (!consumedTraceCostKeys.has(costKey)) {
          const spanCost = spanKnownCostUsd(matchingSpan, spans);
          if (spanCost !== null) {
            costUsd = spanCost;
            consumedTraceCostKeys.add(costKey);
          }
        }
      }
    }

    let failureMode: string | null = null;
    if (!entry.success) {
      if (entry.failureMode && entry.failureMode.trim()) {
        failureMode = entry.failureMode.trim();
      } else if (trace) {
        const diag = diagnoseTrace(trace);
        failureMode = diag.failureMode ?? classifyErrorMessage(entry.error);
      } else {
        failureMode = classifyErrorMessage(entry.error);
      }
    }

    samples.push({
      providerId,
      model,
      role,
      taskType,
      success: entry.success,
      firstPass,
      repairRounds: Math.max(0, repairRounds),
      durationMs: durationMs !== null && durationMs >= 0 ? durationMs : null,
      costUsd: costUsd !== null && costUsd >= 0 ? costUsd : null,
      failureMode,
    });
  }

  for (const trace of inputs.traces ?? []) {
    if (excludeSynthetic && isTraceSynthetic(trace)) continue;
    if (excludeIncomplete && trace.coverage.complete === false) continue;

    const extracted = extractTraceSamples(trace, inputs.repairRoundsByRunId);
    for (const s of extracted) {
      const dedupKey = `${trace.summary.runId}::${s.providerId}::${s.model ?? ""}::${s.role}`;
      if (coveredTraceRuns.has(dedupKey)) continue;
      samples.push(s);
    }
  }

  const buckets = new Map<
    string,
    {
      providerId: string;
      model: string | null;
      role: string;
      taskType: string;
      samples: NormalizedSample[];
    }
  >();

  for (const sample of samples) {
    const key = capabilityProfileKey(sample.providerId, sample.model, sample.role, sample.taskType);
    const bucket = buckets.get(key) ?? {
      providerId: sample.providerId,
      model: sample.model,
      role: sample.role,
      taskType: sample.taskType,
      samples: [],
    };
    bucket.samples.push(sample);
    buckets.set(key, bucket);
  }

  const profiles: CapabilityProfile[] = [];
  for (const [key, bucket] of buckets.entries()) {
    const sampleCount = bucket.samples.length;
    let successCount = 0;
    let failureCount = 0;
    let firstPassCount = 0;
    let totalRepairRounds = 0;
    const durations: number[] = [];
    let totalKnownCostUsd = 0;
    let reportedCostCount = 0;
    let unreportedCostCount = 0;
    const failureModes: Record<string, number> = {};

    for (const s of bucket.samples) {
      if (s.success) successCount += 1;
      else failureCount += 1;
      if (s.firstPass) firstPassCount += 1;
      totalRepairRounds += s.repairRounds;
      if (s.durationMs !== null) durations.push(s.durationMs);
      if (s.costUsd !== null) {
        totalKnownCostUsd += s.costUsd;
        reportedCostCount += 1;
      } else {
        unreportedCostCount += 1;
      }
      if (s.failureMode) {
        failureModes[s.failureMode] = (failureModes[s.failureMode] ?? 0) + 1;
      }
    }

    profiles.push({
      key,
      providerId: bucket.providerId,
      model: bucket.model,
      role: bucket.role,
      taskType: bucket.taskType,
      sampleCount,
      successCount,
      failureCount,
      successRate: Number((successCount / sampleCount).toFixed(4)),
      firstPassCount,
      firstPassRate: Number((firstPassCount / sampleCount).toFixed(4)),
      avgRepairRounds: Number((totalRepairRounds / sampleCount).toFixed(4)),
      p50DurationMs: Number(computePercentile(durations, 50).toFixed(2)),
      p95DurationMs: Number(computePercentile(durations, 95).toFixed(2)),
      avgKnownCostUsd:
        reportedCostCount > 0 ? Number((totalKnownCostUsd / reportedCostCount).toFixed(6)) : null,
      totalKnownCostUsd: Number(totalKnownCostUsd.toFixed(6)),
      reportedCostCount,
      unreportedCostCount,
      failureModes,
      updatedAt: now,
    });
  }

  profiles.sort((a, b) => a.key.localeCompare(b.key));

  const snapshot: CapabilityProfilesSnapshot = {
    apiVersion: "software-factory/v1",
    kind: "CapabilityProfiles",
    updatedAt: now,
    totalSamples: samples.length,
    profiles,
  };

  if (options.persist !== false && (options.homeDir || options.filePath || options.persist === true)) {
    saveCapabilityProfiles(snapshot, {
      homeDir: options.homeDir,
      filePath: options.filePath,
    });
  }

  return snapshot;
}
