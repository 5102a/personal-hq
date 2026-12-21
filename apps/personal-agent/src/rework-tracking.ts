/**
 * KR1.4 F2 — rework under the original goal (read-only derivation + append-only
 * record contracts).
 *
 * Pure and deterministic: no I/O, no wall clock, no randomness. Every record is
 * append-only (`saveNew`); the view is derived from the record log alone.
 *
 * Core invariants (fail-closed, mirrored by the Rust IPC validator and the
 * desktop render-time validator):
 * - a failed item stays bound to its original owner, goal and acceptance
 *   standard revision (original snapshot + SHA-256); returning it never rewrites
 *   that standard;
 * - new requirements can only add a new standard revision (chained by
 *   `previousRevision` / `previousSha256`); existing revisions are immutable and
 *   any hash tamper blocks every item bound to them;
 * - the original owner submits sequential new versions (append-only chain);
 * - a fix only passes after a rerun of the SAME counterexample and the related
 *   regressions with valid machine evidence; screenshots/manual notes never
 *   substitute; failed reruns re-open the item;
 * - a recurrence reopens a previously passed item and can never leave the final
 *   result `passed`; recovery requires a new version plus a qualifying rerun and
 *   keeps the full history.
 */

import { createHash } from "node:crypto";

export const REWORK_SCHEMA = "pa-rework-tracking/v1";

export const REWORK_ORIGINS = ["synthetic", "real", "mixed", "unknown"] as const;
export type ReworkOrigin = (typeof REWORK_ORIGINS)[number];

export const REWORK_EVIDENCE_KINDS = [
  "offline_test",
  "real_device",
  "screenshot",
  "manual",
] as const;
export type ReworkEvidenceKind = (typeof REWORK_EVIDENCE_KINDS)[number];

export const REWORK_MACHINE_EVIDENCE_KINDS = ["offline_test", "real_device"] as const;
export type ReworkMachineEvidenceKind = (typeof REWORK_MACHINE_EVIDENCE_KINDS)[number];

export const REWORK_EVIDENCE_STATUSES = ["valid", "missing", "invalid"] as const;
export type ReworkEvidenceStatus = (typeof REWORK_EVIDENCE_STATUSES)[number];

export const REWORK_RESULTS = ["passed", "failed"] as const;
export type ReworkResult = (typeof REWORK_RESULTS)[number];

export const REWORK_STATUSES = ["returned", "passed", "recurred", "unknown"] as const;
export type ReworkStatus = (typeof REWORK_STATUSES)[number];

export const REWORK_RECOVERY_STATUSES = [
  "not_needed",
  "recurred",
  "recovering",
  "recovered",
  "unknown",
] as const;
export type ReworkRecoveryStatus = (typeof REWORK_RECOVERY_STATUSES)[number];

export const REWORK_FINAL_VERDICTS = ["passed", "returned", "recurred", "unknown"] as const;
export type ReworkFinalVerdict = (typeof REWORK_FINAL_VERDICTS)[number];

export const REWORK_EXCEPTION_KINDS = [
  "invalid_record",
  "duplicate_id",
  "orphan_reference",
  "project_mismatch",
  "cross_project_record",
  "owner_mismatch",
  "missing_failed_sample",
  "missing_return",
  "return_sequence_broken",
  "duplicate_return",
  "standard_missing",
  "standard_hash_mismatch",
  "standard_chain_broken",
  "duplicate_version",
  "version_chain_broken",
  "duplicate_attempt",
  "attempt_sequence_broken",
  "counterexample_mismatch",
  "missing_regression",
  "invalid_machine_evidence",
  "duplicate_recurrence",
  "recurrence_sequence_broken",
  "recurrence_without_fix",
  "recurrence_link_mismatch",
  "contradictory_record",
] as const;
export type ReworkExceptionKind = (typeof REWORK_EXCEPTION_KINDS)[number];

export const REWORK_STATUS_LABELS: Readonly<Record<ReworkStatus, string>> = {
  returned: "已退回原负责人（待返工）",
  passed: "返工后通过",
  recurred: "已复发重新打开（待恢复）",
  unknown: "未知（数据不可信，不判通过）",
};

export const REWORK_RECOVERY_LABELS: Readonly<Record<ReworkRecoveryStatus, string>> = {
  not_needed: "未发生复发",
  recurred: "已复发（尚未提交修复版本）",
  recovering: "复发后修复中（待复测通过）",
  recovered: "复发后已修复通过",
  unknown: "未知（数据不可信）",
};

export const REWORK_FINAL_LABELS: Readonly<Record<ReworkFinalVerdict, string>> = {
  passed: "通过（返工后全部达标）",
  returned: "存在待返工项（未通过）",
  recurred: "存在复发未恢复项（未通过）",
  unknown: "未知（数据不可信，不判通过）",
};

export type AcceptanceStandardRecord = {
  id: string;
  standardId: string;
  projectId: string;
  goalId: string;
  revision: number;
  previousRevision: number | null;
  previousSha256: string | null;
  title: string;
  acceptance: string;
  criteria: string[];
  changeReason: string;
  contentSha256: string;
  decider: string;
  recordedAt: string;
  synthetic: boolean;
};

export type FailedSampleRecord = {
  id: string;
  projectId: string;
  counterexampleRef: string;
  failureSummary: string;
  evidenceRef: string;
  recordedAt: string;
  synthetic: boolean;
};

export type ReworkItemRecord = {
  id: string;
  projectId: string;
  goalId: string;
  standardId: string;
  standardRevision: number;
  standardSha256: string;
  sourceDeliverableId: string | null;
  sourceItemId: string;
  title: string;
  owner: string;
  failedSampleId: string;
  relatedRegressionRefs: string[];
  openedAt: string;
  synthetic: boolean;
};

export type ReworkReturnRecord = {
  id: string;
  itemId: string;
  returnNumber: number;
  reason: string;
  failedSampleId: string;
  standardId: string;
  standardRevision: number;
  standardSha256: string;
  owner: string;
  returnedBy: string;
  returnedAt: string;
  synthetic: boolean;
};

export type ReworkVersionRecord = {
  id: string;
  itemId: string;
  projectId: string;
  owner: string;
  versionNumber: number;
  previousVersionId: string | null;
  artifactRef: string;
  evidenceRefs: string[];
  submittedAt: string;
  synthetic: boolean;
};

export type ReworkRegressionRunRecord = {
  ref: string;
  result: ReworkResult;
};

export type ReworkRetestRecord = {
  id: string;
  itemId: string;
  versionId: string;
  attempt: number;
  counterexampleRef: string;
  counterexampleResult: ReworkResult;
  regressionRuns: ReworkRegressionRunRecord[];
  evidenceKind: ReworkEvidenceKind;
  evidenceStatus: ReworkEvidenceStatus;
  evidenceRef: string;
  retestedAt: string;
  synthetic: boolean;
};

export type ReworkRecurrenceRecord = {
  id: string;
  itemId: string;
  projectId: string;
  versionId: string;
  versionNumber: number;
  failedSampleId: string;
  counterexampleRef: string;
  recurrenceNumber: number;
  afterAttempt: number;
  description: string;
  detectedBy: string;
  detectedAt: string;
  synthetic: boolean;
};

export type ReworkTrackingInputs = {
  standards: AcceptanceStandardRecord[];
  failedSamples: FailedSampleRecord[];
  items: ReworkItemRecord[];
  returns: ReworkReturnRecord[];
  versions: ReworkVersionRecord[];
  retests: ReworkRetestRecord[];
  recurrences: ReworkRecurrenceRecord[];
};

export type ReworkTrackingOptions = {
  /** When set, records tagged with another project fail closed. */
  scopeProjectId?: string | null;
};

export type ReworkStandardView = {
  standardId: string;
  projectId: string;
  goalId: string;
  revision: number;
  previousRevision: number | null;
  previousSha256: string | null;
  title: string;
  acceptance: string;
  criteria: string[];
  contentSha256: string;
  changeReason: string;
  decider: string;
  recordedAt: string;
  isOriginal: boolean;
};

export type ReworkBoundStandardView = {
  standardId: string;
  revision: number;
  contentSha256: string;
  goalId: string;
  title: string;
  acceptance: string;
  criteria: string[];
};

export type ReworkFailedSampleView = {
  id: string;
  projectId: string;
  counterexampleRef: string;
  failureSummary: string;
  evidenceRef: string;
  recordedAt: string;
};

export type ReworkReturnView = {
  id: string;
  returnNumber: number;
  reason: string;
  failedSampleId: string;
  standardId: string;
  standardRevision: number;
  standardSha256: string;
  owner: string;
  returnedBy: string;
  returnedAt: string;
};

export type ReworkVersionView = {
  id: string;
  versionNumber: number;
  previousVersionId: string | null;
  owner: string;
  artifactRef: string;
  evidenceRefs: string[];
  submittedAt: string;
};

export type ReworkRetestView = {
  id: string;
  attempt: number;
  versionId: string;
  versionNumber: number;
  counterexampleRef: string;
  counterexampleResult: ReworkResult;
  regressionRuns: ReworkRegressionRunRecord[];
  evidenceKind: ReworkEvidenceKind;
  evidenceStatus: ReworkEvidenceStatus;
  evidenceRef: string;
  retestedAt: string;
  qualified: boolean;
};

export type ReworkRecurrenceView = {
  id: string;
  recurrenceNumber: number;
  versionId: string;
  versionNumber: number;
  failedSampleId: string;
  counterexampleRef: string;
  afterAttempt: number;
  description: string;
  detectedBy: string;
  detectedAt: string;
};

export type ReworkItemView = {
  id: string;
  projectId: string;
  goalId: string;
  title: string;
  owner: string;
  origin: ReworkOrigin;
  sourceDeliverableId: string | null;
  sourceItemId: string;
  blocked: boolean;
  status: ReworkStatus;
  statusLabel: string;
  recoveryStatus: ReworkRecoveryStatus;
  recoveryLabel: string;
  boundStandard: ReworkBoundStandardView | null;
  failedSample: ReworkFailedSampleView | null;
  relatedRegressionRefs: string[];
  openedAt: string;
  passed: boolean;
  latestVersionId: string | null;
  latestVersionNumber: number | null;
  latestRetestAttempt: number | null;
  latestRetestQualified: boolean;
  returnCount: number;
  versionCount: number;
  retestCount: number;
  failedRetestCount: number;
  recurrenceCount: number;
  reopenCount: number;
  returns: ReworkReturnView[];
  versions: ReworkVersionView[];
  retests: ReworkRetestView[];
  recurrences: ReworkRecurrenceView[];
};

export type ReworkTrackingCounts = {
  items: number;
  passed: number;
  returned: number;
  recurred: number;
  unknown: number;
  standards: number;
  returns: number;
  versions: number;
  retests: number;
  failedRetests: number;
  recurrences: number;
  reopened: number;
};

export type ReworkFinalResultView = {
  verdict: ReworkFinalVerdict;
  verdictLabel: string;
  numerator: number;
  denominator: number;
  blocked: boolean;
  reopenedCount: number;
};

export type ReworkTrackingException = {
  kind: ReworkExceptionKind;
  identity: string;
  message: string;
};

export type ReworkTrackingView = {
  schema: "pa-rework-tracking/v1";
  origin: ReworkOrigin;
  scopeProjectId: string | null;
  standards: ReworkStandardView[];
  items: ReworkItemView[];
  counts: ReworkTrackingCounts;
  finalResult: ReworkFinalResultView;
  exceptions: ReworkTrackingException[];
};

const KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
const REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,511}$/;
const HEX64_PATTERN = /^[0-9a-f]{64}$/;
const TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const MACHINE_EVIDENCE_KINDS: readonly string[] = REWORK_MACHINE_EVIDENCE_KINDS;

export function isReworkOrigin(value: unknown): value is ReworkOrigin {
  return typeof value === "string" && (REWORK_ORIGINS as readonly string[]).includes(value);
}

export function isReworkEvidenceKind(value: unknown): value is ReworkEvidenceKind {
  return typeof value === "string" && (REWORK_EVIDENCE_KINDS as readonly string[]).includes(value);
}

export function isReworkEvidenceStatus(value: unknown): value is ReworkEvidenceStatus {
  return (
    typeof value === "string" && (REWORK_EVIDENCE_STATUSES as readonly string[]).includes(value)
  );
}

export function isReworkResult(value: unknown): value is ReworkResult {
  return typeof value === "string" && (REWORK_RESULTS as readonly string[]).includes(value);
}

export function isReworkMachineEvidenceKind(value: unknown): boolean {
  return typeof value === "string" && MACHINE_EVIDENCE_KINDS.includes(value);
}

export function isSafeReworkRef(value: unknown): value is string {
  return (
    typeof value === "string" &&
    REF_PATTERN.test(value) &&
    !value.includes("..")
  );
}

export function isReworkKey(value: unknown): value is string {
  return typeof value === "string" && KEY_PATTERN.test(value);
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 8192;
}

function isHex64(value: unknown): value is string {
  return typeof value === "string" && HEX64_PATTERN.test(value);
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isNullablePositiveInt(value: unknown): value is number | null {
  return value === null || isPositiveInt(value);
}

function isValidTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 64 &&
    TIMESTAMP_PATTERN.test(value) &&
    !Number.isNaN(Date.parse(value))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUniqueRefList(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) return false;
  if (!value.every(isSafeReworkRef)) return false;
  return new Set(value).size === value.length;
}

function isNonEmptyTextList(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) return false;
  if (!value.every(isText)) return false;
  return new Set(value).size === value.length;
}

function cloneRefs(refs: readonly string[]): string[] {
  return [...refs];
}

export type StandardShaInput = {
  standardId: string;
  projectId: string;
  goalId: string;
  revision: number;
  previousRevision: number | null;
  previousSha256: string | null;
  title: string;
  acceptance: string;
  criteria: readonly string[];
};

/**
 * Canonical SHA-256 over the immutable standard content. The canonical form is
 * `JSON.stringify([standardId, projectId, goalId, revision, previousRevision,
 * previousSha256, title, acceptance, criteria])`; the Rust validator mirrors
 * this byte-for-byte so a tampered snapshot/hash pair is rejected on both sides.
 */
export function computeStandardContentSha256(input: StandardShaInput): string {
  const canonical = JSON.stringify([
    input.standardId,
    input.projectId,
    input.goalId,
    input.revision,
    input.previousRevision,
    input.previousSha256,
    input.title,
    input.acceptance,
    input.criteria,
  ]);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function originFromFlags(flags: readonly boolean[]): ReworkOrigin {
  if (flags.length === 0) return "unknown";
  const unique = new Set(flags);
  if (unique.size > 1) return "mixed";
  return flags[0] ? "synthetic" : "real";
}

type ItemAccumulator = {
  record: ReworkItemRecord;
  boundStandard: AcceptanceStandardRecord | null;
  failedSample: FailedSampleRecord | null;
  blocked: boolean;
  returns: ReworkReturnRecord[];
  versions: ReworkVersionRecord[];
  retests: ReworkRetestRecord[];
  recurrences: ReworkRecurrenceRecord[];
};

type RetestEvaluation = {
  record: ReworkRetestRecord;
  version: ReworkVersionRecord;
  regressionRuns: ReworkRegressionRunRecord[];
  failure: boolean;
  qualified: boolean;
};

function standardKey(standardId: string, revision: number): string {
  return `${standardId}::${revision}`;
}

function validateStandardRecord(value: Record<string, unknown>): AcceptanceStandardRecord | null {
  if (
    !isReworkKey(value.id) ||
    !isReworkKey(value.standardId) ||
    !isReworkKey(value.projectId) ||
    !isReworkKey(value.goalId) ||
    !isPositiveInt(value.revision) ||
    !isNullablePositiveInt(value.previousRevision) ||
    !(value.previousSha256 === null || isHex64(value.previousSha256)) ||
    !isText(value.title) ||
    !isText(value.acceptance) ||
    !isNonEmptyTextList(value.criteria) ||
    !isText(value.changeReason) ||
    !isHex64(value.contentSha256) ||
    !isReworkKey(value.decider) ||
    !isValidTimestamp(value.recordedAt) ||
    typeof value.synthetic !== "boolean"
  ) {
    return null;
  }
  return {
    id: value.id,
    standardId: value.standardId,
    projectId: value.projectId,
    goalId: value.goalId,
    revision: value.revision,
    previousRevision: value.previousRevision,
    previousSha256: value.previousSha256,
    title: value.title,
    acceptance: value.acceptance,
    criteria: [...value.criteria],
    changeReason: value.changeReason,
    contentSha256: value.contentSha256,
    decider: value.decider,
    recordedAt: value.recordedAt,
    synthetic: value.synthetic,
  };
}

function validateFailedSampleRecord(value: Record<string, unknown>): FailedSampleRecord | null {
  if (
    !isReworkKey(value.id) ||
    !isReworkKey(value.projectId) ||
    !isSafeReworkRef(value.counterexampleRef) ||
    !isText(value.failureSummary) ||
    !isSafeReworkRef(value.evidenceRef) ||
    !isValidTimestamp(value.recordedAt) ||
    typeof value.synthetic !== "boolean"
  ) {
    return null;
  }
  return {
    id: value.id,
    projectId: value.projectId,
    counterexampleRef: value.counterexampleRef,
    failureSummary: value.failureSummary,
    evidenceRef: value.evidenceRef,
    recordedAt: value.recordedAt,
    synthetic: value.synthetic,
  };
}

function validateItemRecord(value: Record<string, unknown>): ReworkItemRecord | null {
  const sourceDeliverableId = value.sourceDeliverableId;
  if (
    !isReworkKey(value.id) ||
    !isReworkKey(value.projectId) ||
    !isReworkKey(value.goalId) ||
    !isReworkKey(value.standardId) ||
    !isPositiveInt(value.standardRevision) ||
    !isHex64(value.standardSha256) ||
    !(
      sourceDeliverableId === null ||
      (typeof sourceDeliverableId === "string" && isReworkKey(sourceDeliverableId))
    ) ||
    !isReworkKey(value.sourceItemId) ||
    !isText(value.title) ||
    !isReworkKey(value.owner) ||
    !isReworkKey(value.failedSampleId) ||
    !isUniqueRefList(value.relatedRegressionRefs) ||
    !isValidTimestamp(value.openedAt) ||
    typeof value.synthetic !== "boolean"
  ) {
    return null;
  }
  return {
    id: value.id,
    projectId: value.projectId,
    goalId: value.goalId,
    standardId: value.standardId,
    standardRevision: value.standardRevision,
    standardSha256: value.standardSha256,
    sourceDeliverableId: sourceDeliverableId === null ? null : sourceDeliverableId,
    sourceItemId: value.sourceItemId,
    title: value.title,
    owner: value.owner,
    failedSampleId: value.failedSampleId,
    relatedRegressionRefs: [...value.relatedRegressionRefs],
    openedAt: value.openedAt,
    synthetic: value.synthetic,
  };
}

function validateReturnRecord(value: Record<string, unknown>): ReworkReturnRecord | null {
  if (
    !isReworkKey(value.id) ||
    !isReworkKey(value.itemId) ||
    !isPositiveInt(value.returnNumber) ||
    !isText(value.reason) ||
    !isReworkKey(value.failedSampleId) ||
    !isReworkKey(value.standardId) ||
    !isPositiveInt(value.standardRevision) ||
    !isHex64(value.standardSha256) ||
    !isReworkKey(value.owner) ||
    !isReworkKey(value.returnedBy) ||
    !isValidTimestamp(value.returnedAt) ||
    typeof value.synthetic !== "boolean"
  ) {
    return null;
  }
  return {
    id: value.id,
    itemId: value.itemId,
    returnNumber: value.returnNumber,
    reason: value.reason,
    failedSampleId: value.failedSampleId,
    standardId: value.standardId,
    standardRevision: value.standardRevision,
    standardSha256: value.standardSha256,
    owner: value.owner,
    returnedBy: value.returnedBy,
    returnedAt: value.returnedAt,
    synthetic: value.synthetic,
  };
}

function validateVersionRecord(value: Record<string, unknown>): ReworkVersionRecord | null {
  const previousVersionId = value.previousVersionId;
  if (
    !isReworkKey(value.id) ||
    !isReworkKey(value.itemId) ||
    !isReworkKey(value.projectId) ||
    !isReworkKey(value.owner) ||
    !isPositiveInt(value.versionNumber) ||
    !(
      previousVersionId === null ||
      (typeof previousVersionId === "string" && isReworkKey(previousVersionId))
    ) ||
    !isSafeReworkRef(value.artifactRef) ||
    !isUniqueRefList(value.evidenceRefs) ||
    !isValidTimestamp(value.submittedAt) ||
    typeof value.synthetic !== "boolean"
  ) {
    return null;
  }
  return {
    id: value.id,
    itemId: value.itemId,
    projectId: value.projectId,
    owner: value.owner,
    versionNumber: value.versionNumber,
    previousVersionId,
    artifactRef: value.artifactRef,
    evidenceRefs: [...value.evidenceRefs],
    submittedAt: value.submittedAt,
    synthetic: value.synthetic,
  };
}

function validateRegressionRuns(value: unknown): ReworkRegressionRunRecord[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) return null;
  const runs: ReworkRegressionRunRecord[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    if (!isSafeReworkRef(entry.ref) || !isReworkResult(entry.result)) return null;
    if (seen.has(entry.ref)) return null;
    seen.add(entry.ref);
    runs.push({ ref: entry.ref, result: entry.result });
  }
  return runs;
}

function validateRetestRecord(value: Record<string, unknown>): ReworkRetestRecord | null {
  if (
    !isReworkKey(value.id) ||
    !isReworkKey(value.itemId) ||
    !isReworkKey(value.versionId) ||
    !isPositiveInt(value.attempt) ||
    !isSafeReworkRef(value.counterexampleRef) ||
    !isReworkResult(value.counterexampleResult) ||
    !isReworkEvidenceKind(value.evidenceKind) ||
    !isReworkEvidenceStatus(value.evidenceStatus) ||
    !isSafeReworkRef(value.evidenceRef) ||
    !isValidTimestamp(value.retestedAt) ||
    typeof value.synthetic !== "boolean"
  ) {
    return null;
  }
  const regressionRuns = validateRegressionRuns(value.regressionRuns);
  if (regressionRuns === null) return null;
  return {
    id: value.id,
    itemId: value.itemId,
    versionId: value.versionId,
    attempt: value.attempt,
    counterexampleRef: value.counterexampleRef,
    counterexampleResult: value.counterexampleResult,
    regressionRuns,
    evidenceKind: value.evidenceKind,
    evidenceStatus: value.evidenceStatus,
    evidenceRef: value.evidenceRef,
    retestedAt: value.retestedAt,
    synthetic: value.synthetic,
  };
}

function validateRecurrenceRecord(value: Record<string, unknown>): ReworkRecurrenceRecord | null {
  if (
    !isReworkKey(value.id) ||
    !isReworkKey(value.itemId) ||
    !isReworkKey(value.projectId) ||
    !isReworkKey(value.versionId) ||
    !isPositiveInt(value.versionNumber) ||
    !isReworkKey(value.failedSampleId) ||
    !isSafeReworkRef(value.counterexampleRef) ||
    !isPositiveInt(value.recurrenceNumber) ||
    !isPositiveInt(value.afterAttempt) ||
    !isText(value.description) ||
    !isReworkKey(value.detectedBy) ||
    !isValidTimestamp(value.detectedAt) ||
    typeof value.synthetic !== "boolean"
  ) {
    return null;
  }
  return {
    id: value.id,
    itemId: value.itemId,
    projectId: value.projectId,
    versionId: value.versionId,
    versionNumber: value.versionNumber,
    failedSampleId: value.failedSampleId,
    counterexampleRef: value.counterexampleRef,
    recurrenceNumber: value.recurrenceNumber,
    afterAttempt: value.afterAttempt,
    description: value.description,
    detectedBy: value.detectedBy,
    detectedAt: value.detectedAt,
    synthetic: value.synthetic,
  };
}

export function deriveReworkTracking(
  inputs: ReworkTrackingInputs,
  options: ReworkTrackingOptions = {},
): ReworkTrackingView {
  const exceptions: ReworkTrackingException[] = [];
  const pushException = (kind: ReworkExceptionKind, identity: string, message: string) => {
    exceptions.push({ kind, identity, message });
  };

  let scopeProjectId: string | null = null;
  if (options.scopeProjectId !== undefined && options.scopeProjectId !== null) {
    if (isNonEmptyString(options.scopeProjectId)) {
      scopeProjectId = options.scopeProjectId;
    } else {
      pushException("invalid_record", "scopeProjectId", "范围项目标识非法，按无范围处理但不判通过");
    }
  }

  const raw: Record<string, unknown> = isRecord(inputs) ? inputs : {};
  if (!isRecord(inputs)) {
    pushException("invalid_record", "inputs", "返工跟踪输入不是对象，按空输入 fail-closed");
  }
  const arrayOf = (field: string): unknown[] => {
    const value = raw[field];
    if (Array.isArray(value)) return value;
    pushException("invalid_record", field, `输入字段 ${field} 不是数组，按空数组 fail-closed`);
    return [];
  };
  const standardValues = arrayOf("standards");
  const sampleValues = arrayOf("failedSamples");
  const itemValues = arrayOf("items");
  const returnValues = arrayOf("returns");
  const versionValues = arrayOf("versions");
  const retestValues = arrayOf("retests");
  const recurrenceValues = arrayOf("recurrences");

  const originFlags: boolean[] = [];

  // ---- Standards -----------------------------------------------------------------
  const standardsByKey = new Map<string, AcceptanceStandardRecord>();
  const standardsByStandard = new Map<string, AcceptanceStandardRecord[]>();
  const excludedStandardKeys = new Map<string, string>();
  const seenStandardKeys = new Set<string>();
  for (let index = 0; index < standardValues.length; index += 1) {
    const value = standardValues[index];
    const identity =
      isRecord(value) && isNonEmptyString(value.standardId)
        ? isRecord(value) && isPositiveInt(value.revision)
          ? standardKey(value.standardId, value.revision)
          : value.standardId
        : `standards[${index}]`;
    if (!isRecord(value)) {
      pushException("invalid_record", identity, "验收标准记录不是对象，不得作为原标准引用");
      continue;
    }
    const record = validateStandardRecord(value);
    if (record === null) {
      pushException("invalid_record", identity, "验收标准记录缺字段或字段非法，不得作为原标准引用");
      continue;
    }
    if (scopeProjectId !== null && record.projectId !== scopeProjectId) {
      pushException("cross_project_record", record.id, `验收标准属于其他项目：${record.projectId}`);
      continue;
    }
    originFlags.push(record.synthetic);
    const expectedSha = computeStandardContentSha256(record);
    const key = standardKey(record.standardId, record.revision);
    if (record.contentSha256 !== expectedSha) {
      pushException(
        "standard_hash_mismatch",
        key,
        "验收标准内容与记录的 SHA-256 不一致，按被篡改处理并阻断引用项",
      );
      excludedStandardKeys.set(key, "standard_hash_mismatch");
      continue;
    }
    if (seenStandardKeys.has(key)) {
      pushException("duplicate_id", key, "验收标准同一修订出现重复记录，按重复标识阻断");
      continue;
    }
    seenStandardKeys.add(key);
    const list = standardsByStandard.get(record.standardId) ?? [];
    list.push(record);
    standardsByStandard.set(record.standardId, list);
  }

  const usableStandards: AcceptanceStandardRecord[] = [];
  for (const [standardId, list] of [...standardsByStandard.entries()].sort((left, right) =>
    left[0].localeCompare(right[0]),
  )) {
    list.sort((left, right) => left.revision - right.revision);
    let previous: AcceptanceStandardRecord | null = null;
    let broken = false;
    for (const record of list) {
      const expectedRevision = previous === null ? 1 : previous.revision + 1;
      const chainOk =
        record.revision === expectedRevision &&
        (previous === null
          ? record.previousRevision === null && record.previousSha256 === null
          : record.previousRevision === previous.revision &&
            record.previousSha256 === previous.contentSha256);
      if (broken || !chainOk) {
        if (!broken) {
          pushException(
            "standard_chain_broken",
            standardId,
            `验收标准修订链在修订 ${record.revision} 处不连续或前序哈希不一致`,
          );
          broken = true;
        }
        excludedStandardKeys.set(standardKey(record.standardId, record.revision), "standard_chain_broken");
        continue;
      }
      previous = record;
      standardsByKey.set(standardKey(record.standardId, record.revision), record);
      usableStandards.push(record);
    }
  }
  usableStandards.sort((left, right) => {
    const byStandard = left.standardId.localeCompare(right.standardId);
    return byStandard !== 0 ? byStandard : left.revision - right.revision;
  });

  // ---- Failed samples ------------------------------------------------------------
  const samplesById = new Map<string, FailedSampleRecord>();
  for (let index = 0; index < sampleValues.length; index += 1) {
    const value = sampleValues[index];
    const identity =
      isRecord(value) && isNonEmptyString(value.id) ? value.id : `failedSamples[${index}]`;
    if (!isRecord(value)) {
      pushException("invalid_record", identity, "失败样本记录不是对象，不得作为返工依据");
      continue;
    }
    const record = validateFailedSampleRecord(value);
    if (record === null) {
      pushException("invalid_record", identity, "失败样本记录缺字段或字段非法，不得作为返工依据");
      continue;
    }
    if (scopeProjectId !== null && record.projectId !== scopeProjectId) {
      pushException("cross_project_record", record.id, `失败样本属于其他项目：${record.projectId}`);
      continue;
    }
    if (samplesById.has(record.id)) {
      pushException("duplicate_id", record.id, "失败样本标识重复，重复记录被忽略");
      continue;
    }
    samplesById.set(record.id, record);
    originFlags.push(record.synthetic);
  }

  // ---- Rework items --------------------------------------------------------------
  const items: ItemAccumulator[] = [];
  const itemsById = new Map<string, ItemAccumulator>();
  for (let index = 0; index < itemValues.length; index += 1) {
    const value = itemValues[index];
    const identity = isRecord(value) && isNonEmptyString(value.id) ? value.id : `items[${index}]`;
    if (!isRecord(value)) {
      pushException("invalid_record", identity, "返工项记录不是对象，不得判通过");
      continue;
    }
    const record = validateItemRecord(value);
    if (record === null) {
      pushException("invalid_record", identity, "返工项记录缺字段或字段非法，不得判通过");
      continue;
    }
    if (scopeProjectId !== null && record.projectId !== scopeProjectId) {
      pushException("cross_project_record", record.id, `返工项属于其他项目：${record.projectId}`);
      continue;
    }
    if (itemsById.has(record.id)) {
      pushException("duplicate_id", record.id, "返工项标识重复，重复记录被忽略");
      continue;
    }
    originFlags.push(record.synthetic);
    let blocked = false;

    const standardKeyValue = standardKey(record.standardId, record.standardRevision);
    const standard = standardsByKey.get(standardKeyValue) ?? null;
    let boundStandard: AcceptanceStandardRecord | null = null;
    if (standard === null) {
      const excluded = excludedStandardKeys.get(standardKeyValue);
      if (excluded === "standard_hash_mismatch") {
        pushException(
          "standard_hash_mismatch",
          record.id,
          `返工项绑定的原验收标准 ${standardKeyValue} 哈希校验失败`,
        );
      } else if (excluded === "standard_chain_broken") {
        pushException(
          "standard_chain_broken",
          record.id,
          `返工项绑定的原验收标准 ${standardKeyValue} 修订链断裂`,
        );
      } else {
        pushException(
          "standard_missing",
          record.id,
          `返工项引用了不存在的原验收标准：${standardKeyValue}`,
        );
      }
      blocked = true;
    } else if (standard.contentSha256 !== record.standardSha256) {
      pushException(
        "standard_hash_mismatch",
        record.id,
        `返工项绑定的原标准哈希 ${record.standardSha256} 与修订快照不一致`,
      );
      blocked = true;
    } else if (standard.projectId !== record.projectId) {
      pushException(
        "project_mismatch",
        record.id,
        `返工项项目 ${record.projectId} 与原标准项目 ${standard.projectId} 不一致`,
      );
      blocked = true;
    } else if (standard.goalId !== record.goalId) {
      pushException(
        "contradictory_record",
        record.id,
        `返工项目标 ${record.goalId} 与原标准目标 ${standard.goalId} 不一致`,
      );
      blocked = true;
    } else {
      boundStandard = standard;
    }

    const sample = samplesById.get(record.failedSampleId) ?? null;
    let failedSample: FailedSampleRecord | null = null;
    if (sample === null) {
      pushException(
        "missing_failed_sample",
        record.id,
        `返工项缺少失败样本引用：${record.failedSampleId}`,
      );
      blocked = true;
    } else if (sample.projectId !== record.projectId) {
      pushException(
        "project_mismatch",
        record.id,
        `失败样本项目 ${sample.projectId} 与返工项项目 ${record.projectId} 不一致`,
      );
      blocked = true;
    } else {
      failedSample = sample;
    }

    const acc: ItemAccumulator = {
      record,
      boundStandard,
      failedSample,
      blocked,
      returns: [],
      versions: [],
      retests: [],
      recurrences: [],
    };
    items.push(acc);
    itemsById.set(record.id, acc);
  }

  // ---- Returns -------------------------------------------------------------------
  const seenReturnIds = new Set<string>();
  for (let index = 0; index < returnValues.length; index += 1) {
    const value = returnValues[index];
    const identity =
      isRecord(value) && isNonEmptyString(value.id) ? value.id : `returns[${index}]`;
    if (!isRecord(value)) {
      pushException("invalid_record", identity, "退回记录不是对象，不得计入返工跟踪");
      continue;
    }
    const record = validateReturnRecord(value);
    if (record === null) {
      pushException("invalid_record", identity, "退回记录缺字段或字段非法，不得计入返工跟踪");
      const linked =
        isNonEmptyString(value.itemId) && itemsById.has(value.itemId)
          ? itemsById.get(value.itemId)
          : null;
      if (linked) linked.blocked = true;
      continue;
    }
    if (seenReturnIds.has(record.id)) {
      pushException("duplicate_id", record.id, "退回记录标识重复，重复记录被忽略");
      const linked = itemsById.get(record.itemId);
      if (linked) linked.blocked = true;
      continue;
    }
    seenReturnIds.add(record.id);
    const acc = itemsById.get(record.itemId);
    if (!acc) {
      pushException("orphan_reference", record.id, `退回记录引用了不存在的返工项：${record.itemId}`);
      continue;
    }
    originFlags.push(record.synthetic);
    acc.returns.push(record);
  }

  // ---- Versions ------------------------------------------------------------------
  const seenVersionIds = new Set<string>();
  for (let index = 0; index < versionValues.length; index += 1) {
    const value = versionValues[index];
    const identity =
      isRecord(value) && isNonEmptyString(value.id) ? value.id : `versions[${index}]`;
    if (!isRecord(value)) {
      pushException("invalid_record", identity, "版本记录不是对象，不得计入返工跟踪");
      continue;
    }
    const record = validateVersionRecord(value);
    if (record === null) {
      pushException("invalid_record", identity, "版本记录缺字段或字段非法，不得计入返工跟踪");
      const linked =
        isNonEmptyString(value.itemId) && itemsById.has(value.itemId)
          ? itemsById.get(value.itemId)
          : null;
      if (linked) linked.blocked = true;
      continue;
    }
    if (seenVersionIds.has(record.id)) {
      pushException("duplicate_id", record.id, "版本记录标识重复，重复记录被忽略");
      const linked = itemsById.get(record.itemId);
      if (linked) linked.blocked = true;
      continue;
    }
    seenVersionIds.add(record.id);
    const acc = itemsById.get(record.itemId);
    if (!acc) {
      pushException("orphan_reference", record.id, `版本记录引用了不存在的返工项：${record.itemId}`);
      continue;
    }
    if (scopeProjectId !== null && record.projectId !== scopeProjectId) {
      pushException("cross_project_record", record.id, `版本记录属于其他项目：${record.projectId}`);
      acc.blocked = true;
      continue;
    }
    originFlags.push(record.synthetic);
    acc.versions.push(record);
  }

  // ---- Retests -------------------------------------------------------------------
  const seenRetestIds = new Set<string>();
  for (let index = 0; index < retestValues.length; index += 1) {
    const value = retestValues[index];
    const identity =
      isRecord(value) && isNonEmptyString(value.id) ? value.id : `retests[${index}]`;
    if (!isRecord(value)) {
      pushException("invalid_record", identity, "复测记录不是对象，不得计入返工跟踪");
      continue;
    }
    const record = validateRetestRecord(value);
    if (record === null) {
      pushException("invalid_record", identity, "复测记录缺字段或字段非法，不得计入返工跟踪");
      const linked =
        isNonEmptyString(value.itemId) && itemsById.has(value.itemId)
          ? itemsById.get(value.itemId)
          : null;
      if (linked) linked.blocked = true;
      continue;
    }
    if (seenRetestIds.has(record.id)) {
      pushException("duplicate_id", record.id, "复测记录标识重复，重复记录被忽略");
      const linked = itemsById.get(record.itemId);
      if (linked) linked.blocked = true;
      continue;
    }
    seenRetestIds.add(record.id);
    const acc = itemsById.get(record.itemId);
    if (!acc) {
      pushException("orphan_reference", record.id, `复测记录引用了不存在的返工项：${record.itemId}`);
      continue;
    }
    originFlags.push(record.synthetic);
    acc.retests.push(record);
  }

  // ---- Recurrences ---------------------------------------------------------------
  const seenRecurrenceIds = new Set<string>();
  for (let index = 0; index < recurrenceValues.length; index += 1) {
    const value = recurrenceValues[index];
    const identity =
      isRecord(value) && isNonEmptyString(value.id) ? value.id : `recurrences[${index}]`;
    if (!isRecord(value)) {
      pushException("invalid_record", identity, "复发记录不是对象，不得计入返工跟踪");
      continue;
    }
    const record = validateRecurrenceRecord(value);
    if (record === null) {
      pushException("invalid_record", identity, "复发记录缺字段或字段非法，不得计入返工跟踪");
      const linked =
        isNonEmptyString(value.itemId) && itemsById.has(value.itemId)
          ? itemsById.get(value.itemId)
          : null;
      if (linked) linked.blocked = true;
      continue;
    }
    if (seenRecurrenceIds.has(record.id)) {
      pushException("duplicate_id", record.id, "复发记录标识重复，重复记录被忽略");
      const linked = itemsById.get(record.itemId);
      if (linked) linked.blocked = true;
      continue;
    }
    seenRecurrenceIds.add(record.id);
    const acc = itemsById.get(record.itemId);
    if (!acc) {
      pushException(
        "orphan_reference",
        record.id,
        `复发记录引用了不存在的返工项：${record.itemId}`,
      );
      continue;
    }
    if (scopeProjectId !== null && record.projectId !== scopeProjectId) {
      pushException("cross_project_record", record.id, `复发记录属于其他项目：${record.projectId}`);
      acc.blocked = true;
      continue;
    }
    originFlags.push(record.synthetic);
    acc.recurrences.push(record);
  }

  // ---- Per-item validation + derivation ------------------------------------------
  const itemViews: ReworkItemView[] = [];
  for (const acc of items) {
    const { record } = acc;
    const block = () => {
      acc.blocked = true;
    };

    // Returns: sequence + binding to the original owner/standard/sample.
    const returns = acc.returns.slice().sort((left, right) => left.returnNumber - right.returnNumber);
    const returnNumbers = new Set<number>();
    let previousReturnNumber = 0;
    for (const entry of returns) {
      if (returnNumbers.has(entry.returnNumber)) {
        pushException(
          "duplicate_return",
          entry.id,
          `返工项 ${record.id} 的退回序号 ${entry.returnNumber} 重复`,
        );
        block();
        continue;
      }
      returnNumbers.add(entry.returnNumber);
      if (entry.returnNumber !== previousReturnNumber + 1) {
        pushException(
          "return_sequence_broken",
          entry.id,
          `返工项 ${record.id} 的退回序号不连续：期望 ${previousReturnNumber + 1}，实际 ${entry.returnNumber}`,
        );
        block();
      }
      previousReturnNumber = Math.max(previousReturnNumber, entry.returnNumber);
      if (entry.owner !== record.owner) {
        pushException(
          "owner_mismatch",
          entry.id,
          `退回负责人 ${entry.owner} 与原负责人 ${record.owner} 不一致`,
        );
        block();
      }
      if (entry.failedSampleId !== record.failedSampleId) {
        pushException(
          "contradictory_record",
          entry.id,
          `退回记录引用的失败样本与返工项不一致：${entry.failedSampleId}`,
        );
        block();
      }
      if (
        entry.standardId !== record.standardId ||
        entry.standardRevision !== record.standardRevision ||
        entry.standardSha256 !== record.standardSha256
      ) {
        pushException(
          "standard_hash_mismatch",
          entry.id,
          "退回记录引用的原标准快照与返工项绑定不一致",
        );
        block();
      }
    }
    if (returns.length === 0) {
      pushException("missing_return", record.id, "返工项缺少退回记录，无法追溯退回动作");
      block();
    }

    // Versions: sequential version chain.
    const versions = acc.versions.slice().sort((left, right) => left.versionNumber - right.versionNumber);
    const versionNumbers = new Set<number>();
    const versionsById = new Map<string, ReworkVersionRecord>();
    let previousVersion: ReworkVersionRecord | null = null;
    for (const entry of versions) {
      if (versionNumbers.has(entry.versionNumber)) {
        pushException(
          "duplicate_version",
          entry.id,
          `返工项 ${record.id} 的版本号 ${entry.versionNumber} 重复，不得判通过`,
        );
        block();
        continue;
      }
      versionNumbers.add(entry.versionNumber);
      const expectedNumber = previousVersion === null ? 1 : previousVersion.versionNumber + 1;
      if (entry.versionNumber !== expectedNumber) {
        pushException(
          "version_chain_broken",
          entry.id,
          `返工项 ${record.id} 的版本链不连续：期望版本号 ${expectedNumber}，实际 ${entry.versionNumber}`,
        );
        block();
      }
      const expectedPreviousId = previousVersion === null ? null : previousVersion.id;
      if (entry.previousVersionId !== expectedPreviousId) {
        pushException(
          "version_chain_broken",
          entry.id,
          `返工项 ${record.id} 的版本 ${entry.versionNumber} 前序版本引用不一致`,
        );
        block();
      }
      if (entry.projectId !== record.projectId) {
        pushException(
          "project_mismatch",
          entry.id,
          `版本项目 ${entry.projectId} 与返工项项目 ${record.projectId} 不一致`,
        );
        block();
      }
      if (entry.owner !== record.owner) {
        pushException(
          "owner_mismatch",
          entry.id,
          `版本提交人 ${entry.owner} 与原负责人 ${record.owner} 不一致`,
        );
        block();
      }
      if (!versionsById.has(entry.id)) versionsById.set(entry.id, entry);
      previousVersion = entry;
    }

    // Retests: sequential attempts, same counterexample, related regressions,
    // valid machine evidence.
    const retests = acc.retests.slice().sort((left, right) => left.attempt - right.attempt);
    const attemptNumbers = new Set<number>();
    const retestsByAttempt = new Map<number, ReworkRetestRecord>();
    const retestEvaluations: RetestEvaluation[] = [];
    let previousAttempt = 0;
    for (const entry of retests) {
      if (attemptNumbers.has(entry.attempt)) {
        pushException(
          "duplicate_attempt",
          entry.id,
          `返工项 ${record.id} 的复测轮次 ${entry.attempt} 重复，不得判通过`,
        );
        block();
        continue;
      }
      attemptNumbers.add(entry.attempt);
      if (entry.attempt !== previousAttempt + 1) {
        pushException(
          "attempt_sequence_broken",
          entry.id,
          `返工项 ${record.id} 的复测轮次不连续：期望 ${previousAttempt + 1}，实际 ${entry.attempt}`,
        );
        block();
      }
      previousAttempt = Math.max(previousAttempt, entry.attempt);
      const version = versionsById.get(entry.versionId) ?? null;
      if (version === null) {
        pushException(
          "orphan_reference",
          entry.id,
          `复测引用了不存在或不属于该返工项的版本：${entry.versionId}`,
        );
        block();
        continue;
      }
      const sample = acc.failedSample;
      const sameCounterexample =
        sample !== null && entry.counterexampleRef === sample.counterexampleRef;
      if (!sameCounterexample) {
        pushException(
          "counterexample_mismatch",
          entry.id,
          `复测未复跑原反例：期望 ${sample ? sample.counterexampleRef : "（失败样本缺失）"}，实际 ${entry.counterexampleRef}`,
        );
        block();
      }
      const requiredRefs = record.relatedRegressionRefs;
      const runByRef = new Map<string, ReworkRegressionRunRecord>();
      let duplicateRegression = false;
      for (const run of entry.regressionRuns) {
        if (runByRef.has(run.ref)) duplicateRegression = true;
        runByRef.set(run.ref, run);
      }
      if (duplicateRegression) {
        pushException("invalid_record", entry.id, "复测的相关回归引用重复，不得计入通过");
        block();
      }
      const missingRegressions = requiredRefs.filter((ref) => !runByRef.has(ref));
      if (missingRegressions.length > 0) {
        pushException(
          "missing_regression",
          entry.id,
          `复测漏跑相关回归：${missingRegressions.join(", ")}`,
        );
        block();
      }
      const machineEvidenceOk =
        isReworkMachineEvidenceKind(entry.evidenceKind) &&
        entry.evidenceStatus === "valid" &&
        isSafeReworkRef(entry.evidenceRef);
      if (!machineEvidenceOk) {
        pushException(
          "invalid_machine_evidence",
          entry.id,
          `复测缺少有效机器证据（${entry.evidenceKind}/${entry.evidenceStatus}），截图或人工证据不可替代`,
        );
        block();
      }
      const hasFailedResult =
        entry.counterexampleResult === "failed" ||
        entry.regressionRuns.some((run) => run.result === "failed");
      const qualified =
        sample !== null &&
        sameCounterexample &&
        !duplicateRegression &&
        missingRegressions.length === 0 &&
        machineEvidenceOk &&
        entry.counterexampleResult === "passed" &&
        entry.regressionRuns.every((run) => run.result === "passed") &&
        requiredRefs.every((ref) => runByRef.get(ref)?.result === "passed");
      retestsByAttempt.set(entry.attempt, entry);
      retestEvaluations.push({
        record: entry,
        version,
        regressionRuns: entry.regressionRuns.map((run) => ({ ...run })),
        failure: hasFailedResult,
        qualified,
      });
    }

    // Recurrences: only after a qualified pass, linked to original sample/version.
    const recurrences = acc.recurrences
      .slice()
      .sort((left, right) => left.recurrenceNumber - right.recurrenceNumber);
    const recurrenceNumbers = new Set<number>();
    let previousRecurrence: ReworkRecurrenceRecord | null = null;
    let recurrenceOrdinal = 0;
    for (const entry of recurrences) {
      recurrenceOrdinal += 1;
      if (recurrenceNumbers.has(entry.recurrenceNumber)) {
        pushException(
          "duplicate_recurrence",
          entry.id,
          `返工项 ${record.id} 的复发序号 ${entry.recurrenceNumber} 重复`,
        );
        block();
        continue;
      }
      recurrenceNumbers.add(entry.recurrenceNumber);
      if (entry.recurrenceNumber !== recurrenceOrdinal || entry.recurrenceNumber !== (previousRecurrence?.recurrenceNumber ?? 0) + 1) {
        pushException(
          "recurrence_sequence_broken",
          entry.id,
          `返工项 ${record.id} 的复发序号不连续：期望 ${(previousRecurrence?.recurrenceNumber ?? 0) + 1}，实际 ${entry.recurrenceNumber}`,
        );
        block();
      }
      if (entry.projectId !== record.projectId) {
        pushException(
          "project_mismatch",
          entry.id,
          `复发记录项目 ${entry.projectId} 与返工项项目 ${record.projectId} 不一致`,
        );
        block();
      }
      const version = versionsById.get(entry.versionId) ?? null;
      const sample = acc.failedSample;
      if (version === null) {
        pushException(
          "orphan_reference",
          entry.id,
          `复发记录引用了不存在或不属于该返工项的版本：${entry.versionId}`,
        );
        block();
      } else if (entry.versionNumber !== version.versionNumber) {
        pushException(
          "recurrence_link_mismatch",
          entry.id,
          `复发记录的版本号 ${entry.versionNumber} 与版本记录 ${version.versionNumber} 不一致`,
        );
        block();
      }
      if (entry.failedSampleId !== record.failedSampleId) {
        pushException(
          "recurrence_link_mismatch",
          entry.id,
          `复发记录未关联原失败样本：${entry.failedSampleId}`,
        );
        block();
      }
      if (sample !== null && entry.counterexampleRef !== sample.counterexampleRef) {
        pushException(
          "recurrence_link_mismatch",
          entry.id,
          `复发记录未关联原反例：${entry.counterexampleRef}`,
        );
        block();
      }
      if (previousRecurrence !== null) {
        if (entry.afterAttempt <= previousRecurrence.afterAttempt) {
          pushException(
            "recurrence_link_mismatch",
            entry.id,
            "同一返工项的复发必须发生在上一次复发之后且基于新的通过复测",
          );
          block();
        }
        if (entry.versionNumber <= previousRecurrence.versionNumber) {
          pushException(
            "recurrence_link_mismatch",
            entry.id,
            "复发后再次复发前必须提交并验证新版本",
          );
          block();
        }
      }
      const retestAt = retestsByAttempt.get(entry.afterAttempt) ?? null;
      const evaluated = retestEvaluations.find(
        (item) => item.record.attempt === entry.afterAttempt,
      );
      if (
        retestAt === null ||
        evaluated === undefined ||
        evaluated.record.versionId !== entry.versionId ||
        !evaluated.qualified
      ) {
        pushException(
          "recurrence_without_fix",
          entry.id,
          `复发记录必须链接到该版本已通过的复测轮次 ${entry.afterAttempt}`,
        );
        block();
      }
      previousRecurrence = entry;
    }

    const latestVersion = versions.length > 0 ? (versions[versions.length - 1] ?? null) : null;
    const latestRetest = retests.length > 0 ? (retests[retests.length - 1] ?? null) : null;
    const latestEvaluation =
      retestEvaluations.length > 0
        ? (retestEvaluations[retestEvaluations.length - 1] ?? null)
        : null;
    const latestRecurrence =
      recurrences.length > 0 ? (recurrences[recurrences.length - 1] ?? null) : null;

    const failedRetestCount = retestEvaluations.filter((item) => item.failure).length;
    const recurrenceCount = recurrences.length;
    const postRecurrenceFix =
      latestRecurrence === null ||
      (latestVersion !== null &&
        latestRetest !== null &&
        latestVersion.versionNumber > latestRecurrence.versionNumber &&
        latestRetest.attempt > latestRecurrence.afterAttempt);
    const passedNow =
      !acc.blocked &&
      latestVersion !== null &&
      latestRetest !== null &&
      latestEvaluation !== null &&
      latestEvaluation.qualified &&
      latestRetest.versionId === latestVersion.id &&
      postRecurrenceFix;

    let status: ReworkStatus;
    let recoveryStatus: ReworkRecoveryStatus;
    if (acc.blocked) {
      status = "unknown";
      recoveryStatus = "unknown";
    } else if (passedNow) {
      status = "passed";
      recoveryStatus = recurrenceCount === 0 ? "not_needed" : "recovered";
    } else if (recurrenceCount > 0) {
      status = "recurred";
      const activityAfterRecurrence =
        latestRecurrence !== null &&
        (versions.some(
          (entry) => entry.versionNumber > latestRecurrence.versionNumber,
        ) ||
          retests.some((entry) => entry.attempt > latestRecurrence.afterAttempt));
      recoveryStatus = activityAfterRecurrence ? "recovering" : "recurred";
    } else {
      status = "returned";
      recoveryStatus = "not_needed";
    }

    const boundStandardView: ReworkBoundStandardView | null = acc.boundStandard
      ? {
          standardId: acc.boundStandard.standardId,
          revision: acc.boundStandard.revision,
          contentSha256: acc.boundStandard.contentSha256,
          goalId: acc.boundStandard.goalId,
          title: acc.boundStandard.title,
          acceptance: acc.boundStandard.acceptance,
          criteria: cloneRefs(acc.boundStandard.criteria),
        }
      : null;
    const failedSampleView: ReworkFailedSampleView | null = acc.failedSample
      ? {
          id: acc.failedSample.id,
          projectId: acc.failedSample.projectId,
          counterexampleRef: acc.failedSample.counterexampleRef,
          failureSummary: acc.failedSample.failureSummary,
          evidenceRef: acc.failedSample.evidenceRef,
          recordedAt: acc.failedSample.recordedAt,
        }
      : null;

    const itemFlags: boolean[] = [record.synthetic];
    for (const entry of returns) itemFlags.push(entry.synthetic);
    for (const entry of versions) itemFlags.push(entry.synthetic);
    for (const entry of acc.retests) itemFlags.push(entry.synthetic);
    for (const entry of recurrences) itemFlags.push(entry.synthetic);
    for (const entry of acc.retests) void entry;

    const retestViews: ReworkRetestView[] = retestEvaluations.map((evaluation) => ({
      id: evaluation.record.id,
      attempt: evaluation.record.attempt,
      versionId: evaluation.record.versionId,
      versionNumber: evaluation.version.versionNumber,
      counterexampleRef: evaluation.record.counterexampleRef,
      counterexampleResult: evaluation.record.counterexampleResult,
      regressionRuns: evaluation.regressionRuns.map((run) => ({ ...run })),
      evidenceKind: evaluation.record.evidenceKind,
      evidenceStatus: evaluation.record.evidenceStatus,
      evidenceRef: evaluation.record.evidenceRef,
      retestedAt: evaluation.record.retestedAt,
      qualified: evaluation.qualified,
    }));

    itemViews.push({
      id: record.id,
      projectId: record.projectId,
      goalId: record.goalId,
      title: record.title,
      owner: record.owner,
      origin: originFromFlags(itemFlags),
      sourceDeliverableId: record.sourceDeliverableId,
      sourceItemId: record.sourceItemId,
      blocked: acc.blocked,
      status,
      statusLabel: REWORK_STATUS_LABELS[status],
      recoveryStatus,
      recoveryLabel: REWORK_RECOVERY_LABELS[recoveryStatus],
      boundStandard: boundStandardView,
      failedSample: failedSampleView,
      relatedRegressionRefs: cloneRefs(record.relatedRegressionRefs),
      openedAt: record.openedAt,
      passed: status === "passed",
      latestVersionId: latestVersion ? latestVersion.id : null,
      latestVersionNumber: latestVersion ? latestVersion.versionNumber : null,
      latestRetestAttempt: latestRetest ? latestRetest.attempt : null,
      latestRetestQualified: latestEvaluation ? latestEvaluation.qualified : false,
      returnCount: returns.length,
      versionCount: versions.length,
      retestCount: retestEvaluations.length,
      failedRetestCount,
      recurrenceCount,
      reopenCount: failedRetestCount + recurrenceCount,
      returns: returns.map((entry) => ({
        id: entry.id,
        returnNumber: entry.returnNumber,
        reason: entry.reason,
        failedSampleId: entry.failedSampleId,
        standardId: entry.standardId,
        standardRevision: entry.standardRevision,
        standardSha256: entry.standardSha256,
        owner: entry.owner,
        returnedBy: entry.returnedBy,
        returnedAt: entry.returnedAt,
      })),
      versions: versions.map((entry) => ({
        id: entry.id,
        versionNumber: entry.versionNumber,
        previousVersionId: entry.previousVersionId,
        owner: entry.owner,
        artifactRef: entry.artifactRef,
        evidenceRefs: cloneRefs(entry.evidenceRefs),
        submittedAt: entry.submittedAt,
      })),
      retests: retestViews,
      recurrences: recurrences.map((entry) => ({
        id: entry.id,
        recurrenceNumber: entry.recurrenceNumber,
        versionId: entry.versionId,
        versionNumber: entry.versionNumber,
        failedSampleId: entry.failedSampleId,
        counterexampleRef: entry.counterexampleRef,
        afterAttempt: entry.afterAttempt,
        description: entry.description,
        detectedBy: entry.detectedBy,
        detectedAt: entry.detectedAt,
      })),
    });
  }

  const standardViews: ReworkStandardView[] = usableStandards.map((record) => ({
    standardId: record.standardId,
    projectId: record.projectId,
    goalId: record.goalId,
    revision: record.revision,
    previousRevision: record.previousRevision,
    previousSha256: record.previousSha256,
    title: record.title,
    acceptance: record.acceptance,
    criteria: cloneRefs(record.criteria),
    contentSha256: record.contentSha256,
    changeReason: record.changeReason,
    decider: record.decider,
    recordedAt: record.recordedAt,
    isOriginal: record.revision === 1,
  }));

  const counts: ReworkTrackingCounts = {
    items: itemViews.length,
    passed: 0,
    returned: 0,
    recurred: 0,
    unknown: 0,
    standards: standardViews.length,
    returns: 0,
    versions: 0,
    retests: 0,
    failedRetests: 0,
    recurrences: 0,
    reopened: 0,
  };
  for (const item of itemViews) {
    if (item.status === "passed") counts.passed += 1;
    else if (item.status === "returned") counts.returned += 1;
    else if (item.status === "recurred") counts.recurred += 1;
    else counts.unknown += 1;
    counts.returns += item.returnCount;
    counts.versions += item.versionCount;
    counts.retests += item.retestCount;
    counts.failedRetests += item.failedRetestCount;
    counts.recurrences += item.recurrenceCount;
    counts.reopened += item.reopenCount;
  }

  const blocked =
    exceptions.length > 0 || itemViews.length === 0 || itemViews.some((item) => item.blocked);
  let verdict: ReworkFinalVerdict;
  if (blocked) {
    verdict = "unknown";
  } else if (counts.passed === itemViews.length) {
    verdict = "passed";
  } else if (counts.recurred > 0) {
    verdict = "recurred";
  } else {
    verdict = "returned";
  }

  return {
    schema: REWORK_SCHEMA,
    origin: originFromFlags(originFlags),
    scopeProjectId,
    standards: standardViews,
    items: itemViews,
    counts,
    finalResult: {
      verdict,
      verdictLabel: REWORK_FINAL_LABELS[verdict],
      numerator: counts.passed,
      denominator: counts.items,
      blocked,
      reopenedCount: counts.reopened,
    },
    exceptions,
  };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
