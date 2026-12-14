import type { TraceDetail, TraceSummary } from "../trace/api.js";

export interface DataReadinessCoverage {
  complete?: boolean;
  rate?: number;
  gaps?: Array<{ from: number; to: number }>;
  issues?: string[];
  lastSeq?: number;
}

export interface DataReadinessRecord {
  runId?: string;
  specId?: string;
  pipelineId?: string;
  taskType?: string;
  role?: string;
  roleId?: string;
  roles?: string[];
  providerId?: string;
  providersUsed?: string[];
  synthetic?: boolean;
  isSynthetic?: boolean;
  isTest?: boolean;
  environment?: string;
  mode?: string;
  tags?: string[];
  coverage?: DataReadinessCoverage;
  coverageRate?: number;
  coverageRatio?: number;
  status?: string;
}

export type DataReadinessInput = TraceDetail | TraceSummary | DataReadinessRecord;

export interface DataReadinessOptions {
  minSamplesPerBucket?: number;
  minTotalValidSamples?: number;
  minCoverageRate?: number;
  requiredBuckets?: string[];
  requireAllObservedBuckets?: boolean;
}

export interface EligibleBucketSummary {
  bucket: string;
  role: string;
  taskType: string;
  validCount: number;
  coverageRate: number;
}

export interface InsufficientBucketSummary {
  bucket: string;
  role: string;
  taskType: string;
  validCount: number;
  requiredCount: number;
}

export interface DataReadinessReport {
  ready: boolean;
  totalRunsScanned: number;
  validRunsCount: number;
  filteredSyntheticCount: number;
  filteredIncompleteCount: number;
  minSamplesPerBucket: number;
  minTotalValidSamples: number;
  minCoverageRate: number;
  eligibleBuckets: EligibleBucketSummary[];
  insufficientBuckets: InsufficientBucketSummary[];
  reason: string;
}

export const DEFAULT_MIN_SAMPLES_PER_BUCKET = 10;
export const DEFAULT_MIN_TOTAL_VALID_SAMPLES = 10;
export const DEFAULT_MIN_COVERAGE_RATE = 0.8;

const SYNTHETIC_SPEC_PATTERN = /(?:^|[-_:.])(synthetic|mock|fixture)(?:$|[-_:.])/i;
const SYNTHETIC_PROVIDER_IDS = new Set(["mock", "synthetic", "test-mock"]);

export function formatReadinessBucket(role: string, taskType = "default"): string {
  const cleanRole = role.trim() || "default";
  const cleanTask = taskType.trim() || "default";
  return `${cleanRole}::${cleanTask}`;
}

function isTraceDetail(input: DataReadinessInput): input is TraceDetail {
  return (
    typeof input === "object" &&
    input !== null &&
    "summary" in input &&
    "projection" in input &&
    "coverage" in input
  );
}

function isTraceSummary(input: DataReadinessInput): input is TraceSummary {
  return (
    typeof input === "object" &&
    input !== null &&
    "traceId" in input &&
    "runId" in input &&
    "coverage" in input &&
    !("projection" in input)
  );
}

function isSyntheticSpecId(specId?: string): boolean {
  if (!specId) return false;
  const trimmed = specId.trim();
  if (!trimmed) return false;
  return SYNTHETIC_SPEC_PATTERN.test(trimmed) || trimmed.toLowerCase().includes("synthetic");
}

function isSyntheticProvider(providerId?: string): boolean {
  if (!providerId) return false;
  return SYNTHETIC_PROVIDER_IDS.has(providerId.trim().toLowerCase());
}

function extractCoverageInfo(
  input: DataReadinessInput
): { complete: boolean; rate: number } {
  if (isTraceDetail(input)) {
    const complete = input.coverage?.complete !== false && input.summary.coverage?.complete !== false;
    const explicitRate = (input as unknown as DataReadinessRecord).coverageRate
      ?? (input as unknown as DataReadinessRecord).coverageRatio;
    if (typeof explicitRate === "number" && Number.isFinite(explicitRate)) {
      return { complete, rate: Math.max(0, Math.min(1, explicitRate)) };
    }
    return { complete, rate: complete ? 1 : 0 };
  }

  if (isTraceSummary(input)) {
    const complete = input.coverage?.complete !== false;
    const explicitRate = (input as unknown as DataReadinessRecord).coverageRate
      ?? (input as unknown as DataReadinessRecord).coverageRatio;
    if (typeof explicitRate === "number" && Number.isFinite(explicitRate)) {
      return { complete, rate: Math.max(0, Math.min(1, explicitRate)) };
    }
    return { complete, rate: complete ? 1 : 0 };
  }

  const cov = input.coverage;
  const complete = cov?.complete !== false;
  const numericRate =
    typeof input.coverageRate === "number" && Number.isFinite(input.coverageRate)
      ? input.coverageRate
      : typeof input.coverageRatio === "number" && Number.isFinite(input.coverageRatio)
        ? input.coverageRatio
        : typeof cov?.rate === "number" && Number.isFinite(cov.rate)
          ? cov.rate
          : undefined;

  if (numericRate !== undefined) {
    return { complete, rate: Math.max(0, Math.min(1, numericRate)) };
  }
  return { complete, rate: complete ? 1 : 0 };
}

function isSyntheticRecord(input: DataReadinessInput): boolean {
  if (isTraceDetail(input)) {
    const extra = input as unknown as DataReadinessRecord;
    if (extra.synthetic === true || extra.isSynthetic === true || extra.isTest === true) {
      return true;
    }
    if (isSyntheticSpecId(input.summary.specId)) return true;
    if (isSyntheticProvider(extra.providerId)) return true;
    if (Array.isArray(extra.providersUsed) && extra.providersUsed.some(isSyntheticProvider)) {
      return true;
    }
    if (Array.isArray(extra.tags) && extra.tags.some(t => isSyntheticProvider(t))) {
      return true;
    }
    for (const span of input.projection.spans) {
      if (span.superseded) continue;
      if (isSyntheticProvider(span.providerId) || isSyntheticProvider(span.source)) {
        return true;
      }
    }
    return false;
  }

  if (isTraceSummary(input)) {
    const extra = input as unknown as DataReadinessRecord;
    if (extra.synthetic === true || extra.isSynthetic === true || extra.isTest === true) {
      return true;
    }
    if (isSyntheticSpecId(input.specId)) return true;
    if (isSyntheticProvider(extra.providerId)) return true;
    if (Array.isArray(extra.providersUsed) && extra.providersUsed.some(isSyntheticProvider)) {
      return true;
    }
    return false;
  }

  if (input.synthetic === true || input.isSynthetic === true || input.isTest === true) {
    return true;
  }
  if (input.environment === "test" || input.mode === "test") {
    return true;
  }
  if (isSyntheticSpecId(input.specId)) return true;
  if (isSyntheticProvider(input.providerId)) return true;
  if (Array.isArray(input.providersUsed) && input.providersUsed.some(isSyntheticProvider)) {
    return true;
  }
  if (Array.isArray(input.tags) && input.tags.some(t => isSyntheticProvider(t))) {
    return true;
  }
  return false;
}

function extractRolesAndTaskType(input: DataReadinessInput): { roles: string[]; taskType: string } {
  if (isTraceDetail(input)) {
    const extra = input as unknown as DataReadinessRecord;
    const taskType = (extra.taskType ?? input.summary.pipelineId ?? "default").trim() || "default";
    const roleSet = new Set<string>();
    const explicitRole = (extra.role ?? extra.roleId)?.trim();
    if (explicitRole) roleSet.add(explicitRole);
    if (Array.isArray(extra.roles)) {
      for (const r of extra.roles) {
        if (typeof r === "string" && r.trim()) roleSet.add(r.trim());
      }
    }
    if (roleSet.size === 0) {
      for (const span of input.projection.spans) {
        if (!span.superseded && span.role && span.role.trim()) {
          roleSet.add(span.role.trim());
        }
      }
    }
    if (roleSet.size === 0) roleSet.add("default");
    return { roles: [...roleSet], taskType };
  }

  if (isTraceSummary(input)) {
    const extra = input as unknown as DataReadinessRecord;
    const taskType = (extra.taskType ?? input.pipelineId ?? "default").trim() || "default";
    const roleSet = new Set<string>();
    const explicitRole = (extra.role ?? extra.roleId)?.trim();
    if (explicitRole) roleSet.add(explicitRole);
    if (Array.isArray(extra.roles)) {
      for (const r of extra.roles) {
        if (typeof r === "string" && r.trim()) roleSet.add(r.trim());
      }
    }
    if (roleSet.size === 0) roleSet.add("default");
    return { roles: [...roleSet], taskType };
  }

  const taskType = (input.taskType ?? input.pipelineId ?? "default").trim() || "default";
  const roleSet = new Set<string>();
  const explicitRole = (input.role ?? input.roleId)?.trim();
  if (explicitRole) roleSet.add(explicitRole);
  if (Array.isArray(input.roles)) {
    for (const r of input.roles) {
      if (typeof r === "string" && r.trim()) roleSet.add(r.trim());
    }
  }
  if (roleSet.size === 0) roleSet.add("default");
  return { roles: [...roleSet], taskType };
}

/**
 * Evaluates whether real, high-coverage historical execution data is sufficient
 * to unlock automated optimization/routing activation.
 *
 * Hard invariant: when `ready === false`, auto-activation callers MUST remain blocked.
 */
export function evaluateDataReadiness(
  records: readonly DataReadinessInput[],
  options: DataReadinessOptions = {}
): DataReadinessReport {
  const minSamplesPerBucket = Math.max(
    1,
    Math.floor(options.minSamplesPerBucket ?? DEFAULT_MIN_SAMPLES_PER_BUCKET)
  );
  const minTotalValidSamples = Math.max(
    1,
    Math.floor(options.minTotalValidSamples ?? DEFAULT_MIN_TOTAL_VALID_SAMPLES)
  );
  const minCoverageRate = Math.max(
    0,
    Math.min(1, options.minCoverageRate ?? DEFAULT_MIN_COVERAGE_RATE)
  );

  let validRunsCount = 0;
  let filteredSyntheticCount = 0;
  let filteredIncompleteCount = 0;

  const bucketAcc = new Map<
    string,
    { role: string; taskType: string; validCount: number; coverageSum: number }
  >();

  for (const record of records) {
    if (isSyntheticRecord(record)) {
      filteredSyntheticCount += 1;
      continue;
    }

    const cov = extractCoverageInfo(record);
    if (!cov.complete || cov.rate < minCoverageRate) {
      filteredIncompleteCount += 1;
      continue;
    }

    validRunsCount += 1;
    const { roles, taskType } = extractRolesAndTaskType(record);
    for (const role of roles) {
      const bucket = formatReadinessBucket(role, taskType);
      const entry = bucketAcc.get(bucket) ?? {
        role,
        taskType,
        validCount: 0,
        coverageSum: 0,
      };
      entry.validCount += 1;
      entry.coverageSum += cov.rate;
      bucketAcc.set(bucket, entry);
    }
  }

  const eligibleBuckets: EligibleBucketSummary[] = [];
  const insufficientBuckets: InsufficientBucketSummary[] = [];

  for (const [bucket, info] of bucketAcc.entries()) {
    if (info.validCount >= minSamplesPerBucket) {
      eligibleBuckets.push({
        bucket,
        role: info.role,
        taskType: info.taskType,
        validCount: info.validCount,
        coverageRate: Number((info.coverageSum / info.validCount).toFixed(4)),
      });
    } else {
      insufficientBuckets.push({
        bucket,
        role: info.role,
        taskType: info.taskType,
        validCount: info.validCount,
        requiredCount: minSamplesPerBucket,
      });
    }
  }

  if (options.requiredBuckets && options.requiredBuckets.length > 0) {
    for (const reqBucket of options.requiredBuckets) {
      if (!bucketAcc.has(reqBucket)) {
        const [role = reqBucket, taskType = "default"] = reqBucket.split("::");
        insufficientBuckets.push({
          bucket: reqBucket,
          role,
          taskType,
          validCount: 0,
          requiredCount: minSamplesPerBucket,
        });
      }
    }
  }

  eligibleBuckets.sort((a, b) => b.validCount - a.validCount || a.bucket.localeCompare(b.bucket));
  insufficientBuckets.sort((a, b) => b.validCount - a.validCount || a.bucket.localeCompare(b.bucket));

  const eligibleSet = new Set(eligibleBuckets.map(b => b.bucket));
  const requiredBucketsOk =
    !options.requiredBuckets ||
    options.requiredBuckets.every(b => eligibleSet.has(b));
  const allObservedOk =
    !options.requireAllObservedBuckets || insufficientBuckets.length === 0;

  const ready =
    validRunsCount >= minTotalValidSamples &&
    eligibleBuckets.length > 0 &&
    requiredBucketsOk &&
    allObservedOk;

  let reason: string;
  if (ready) {
    reason =
      `Data readiness satisfied: ${validRunsCount} valid runs across ` +
      `${eligibleBuckets.length} eligible bucket(s) (minSamplesPerBucket=${minSamplesPerBucket}).`;
  } else if (records.length === 0) {
    reason = `Data readiness blocked: 0 runs scanned (need at least ${minTotalValidSamples} valid runs).`;
  } else if (validRunsCount === 0) {
    reason =
      `Data readiness blocked: 0 valid runs after filtering ` +
      `${filteredSyntheticCount} synthetic and ${filteredIncompleteCount} incomplete run(s).`;
  } else if (validRunsCount < minTotalValidSamples) {
    reason =
      `Data readiness blocked: ${validRunsCount} valid run(s) below minTotalValidSamples=${minTotalValidSamples}.`;
  } else if (eligibleBuckets.length === 0) {
    reason =
      `Data readiness blocked: no role×taskType bucket reached minSamplesPerBucket=${minSamplesPerBucket} ` +
      `(max valid bucket count=${insufficientBuckets[0]?.validCount ?? 0}).`;
  } else if (!requiredBucketsOk) {
    const missing = (options.requiredBuckets ?? []).filter(b => !eligibleSet.has(b));
    reason = `Data readiness blocked: required bucket(s) below threshold: ${missing.join(", ")}.`;
  } else {
    reason =
      `Data readiness blocked: ${insufficientBuckets.length} observed bucket(s) remain below ` +
      `minSamplesPerBucket=${minSamplesPerBucket}.`;
  }

  return {
    ready,
    totalRunsScanned: records.length,
    validRunsCount,
    filteredSyntheticCount,
    filteredIncompleteCount,
    minSamplesPerBucket,
    minTotalValidSamples,
    minCoverageRate,
    eligibleBuckets,
    insufficientBuckets,
    reason,
  };
}

/**
 * Checks whether a specific `(role, taskType)` bucket is ready for active optimization.
 */
export function isBucketReady(
  report: DataReadinessReport,
  role: string,
  taskType = "default"
): boolean {
  if (!report.ready) return false;
  const target = formatReadinessBucket(role, taskType);
  return report.eligibleBuckets.some(b => b.bucket === target);
}

/**
 * Hard-invariant guard for any auto-activation caller.
 */
export function assertDataReadinessForActivation(report: DataReadinessReport): void {
  if (!report.ready) {
    throw new Error(`Auto-activation blocked by Data Readiness Gate: ${report.reason}`);
  }
}
