/**
 * KR1.5 B3 — outcome-based progress derivation (read-only, deterministic).
 *
 * Four independent stages are derived from explicit work-order, acceptance and
 * evidence records:
 *
 *   1. 已接手 (accepted)     — a work order has an owner and an acceptedAt.
 *   2. 开发进度 (development) — the work order was closed. Closing a work order
 *      never counts as acceptance: this stage is independent of stage 3.
 *   3. 验收进度 (acceptance)  — latest verification passed AND evidence is valid.
 *      Items with missing/expired/untested/failed evidence stay in the
 *      denominator; they are never counted in the numerator.
 *   4. 最终结果 (final)       — `passed` only when every item passed stages 1-3
 *      and no input integrity exception exists. A failed re-verification reopens the
 *      item (`acceptanceState: "reopened"`) and the final verdict can never stay
 *      `passed`.
 *
 * The module performs no I/O and never reads the wall clock: every change time
 * comes from the input records. Malformed, forged, unreachable or cross-project
 * input fails closed (exceptions + `blocked`, never counted as passed).
 */

export const OUTCOME_EVIDENCE_STATUSES = [
  "valid",
  "missing",
  "expired",
  "untested",
  "failed",
  "unreachable",
  "unknown",
] as const;
export type OutcomeEvidenceStatus = (typeof OUTCOME_EVIDENCE_STATUSES)[number];

export const OUTCOME_RAW_EVIDENCE_STATUSES = [
  "valid",
  "missing",
  "expired",
  "untested",
  "failed",
  "unreachable",
] as const;
export type OutcomeRawEvidenceStatus = (typeof OUTCOME_RAW_EVIDENCE_STATUSES)[number];

export const OUTCOME_EVIDENCE_KINDS = [
  "dev_complete",
  "offline_test",
  "real_device",
  "screenshot",
  "manual",
] as const;
export type OutcomeEvidenceKind = (typeof OUTCOME_EVIDENCE_KINDS)[number];

export const OUTCOME_WORK_ORDER_STATUSES = ["open", "closed"] as const;
export type OutcomeWorkOrderStatus = (typeof OUTCOME_WORK_ORDER_STATUSES)[number];

export const OUTCOME_ACCEPTANCE_STATES = ["pending", "passed", "reopened"] as const;
export type OutcomeAcceptanceState = (typeof OUTCOME_ACCEPTANCE_STATES)[number];

export const OUTCOME_FINAL_VERDICTS = ["passed", "pending", "reopened", "unknown"] as const;
export type OutcomeFinalVerdict = (typeof OUTCOME_FINAL_VERDICTS)[number];

export const OUTCOME_STAGE_IDS = ["accepted", "development", "acceptance", "final"] as const;
export type OutcomeStageId = (typeof OUTCOME_STAGE_IDS)[number];

export const OUTCOME_ORIGINS = ["synthetic", "real", "mixed", "unknown"] as const;
export type OutcomeProgressOrigin = (typeof OUTCOME_ORIGINS)[number];

export const OUTCOME_EXCEPTION_KINDS = [
  "invalid_record",
  "duplicate_id",
  "orphan_reference",
  "project_mismatch",
  "cross_project_record",
  "duplicate_attempt",
  "unreachable_evidence",
] as const;
export type OutcomeExceptionKind = (typeof OUTCOME_EXCEPTION_KINDS)[number];

export const OUTCOME_EVIDENCE_LABELS: Record<OutcomeEvidenceStatus, string> = {
  valid: "有效",
  missing: "缺失",
  expired: "已失效",
  untested: "未测",
  failed: "未通过",
  unreachable: "不可达",
  unknown: "未知",
};

export const OUTCOME_ACCEPTANCE_LABELS: Record<OutcomeAcceptanceState, string> = {
  pending: "待验收",
  passed: "通过",
  reopened: "已重新打开（待复验）",
};

export const OUTCOME_FINAL_LABELS: Record<OutcomeFinalVerdict, string> = {
  passed: "通过",
  pending: "进行中（未全部验收通过）",
  reopened: "已重新打开（复验失败待处理）",
  unknown: "未知（数据不可信，不判通过）",
};

export const OUTCOME_STAGE_LABELS: Record<OutcomeStageId, string> = {
  accepted: "已接手",
  development: "开发进度",
  acceptance: "验收进度",
  final: "最终结果",
};

export type OutcomeWorkOrderRecord = {
  id: string;
  projectId: string;
  title: string;
  owner: string | null;
  acceptedAt: string | null;
  status: OutcomeWorkOrderStatus;
  changedAt: string;
  synthetic: boolean;
};

export type OutcomeItemRecord = {
  id: string;
  workOrderId: string;
  projectId: string;
  title: string;
  requiresRealDevice: boolean;
  changedAt: string;
  synthetic: boolean;
};

export type OutcomeEvidenceRecord = {
  id: string;
  itemId: string;
  kind: OutcomeEvidenceKind;
  status: OutcomeRawEvidenceStatus;
  recordedAt: string;
  changedAt: string;
  synthetic: boolean;
};

export type OutcomeVerificationRecord = {
  id: string;
  itemId: string;
  attempt: number;
  result: "passed" | "failed";
  verifiedAt: string;
  synthetic: boolean;
};

export type OutcomeProgressInputs = {
  workOrders: OutcomeWorkOrderRecord[];
  items: OutcomeItemRecord[];
  evidence: OutcomeEvidenceRecord[];
  verifications: OutcomeVerificationRecord[];
};

export type OutcomeProgressOptions = {
  /** When set, records tagged with another project fail closed. */
  scopeProjectId?: string | null;
};

export type OutcomeReopenEntryView = {
  attempt: number;
  verifiedAt: string;
};

export type OutcomeItemView = {
  id: string;
  workOrderId: string;
  projectId: string;
  title: string;
  owner: string | null;
  origin: OutcomeProgressOrigin;
  accepted: boolean;
  acceptedAt: string | null;
  developmentStatus: OutcomeWorkOrderStatus | "unknown";
  developmentCounted: boolean;
  acceptanceState: OutcomeAcceptanceState;
  acceptanceLabel: string;
  evidenceStatus: OutcomeEvidenceStatus;
  evidenceLabel: string;
  blocked: boolean;
  evidenceChangedAt: string | null;
  changedAt: string | null;
  latestAttempt: number | null;
  reopenCount: number;
  lastReopenedAt: string | null;
  reopens: OutcomeReopenEntryView[];
};

export type OutcomeStageView = {
  id: OutcomeStageId;
  label: string;
  numerator: number;
  denominator: number;
  evidenceStatus: OutcomeEvidenceStatus;
  evidenceLabel: string;
  evidenceCounts: Record<OutcomeEvidenceStatus, number>;
  changedAt: string | null;
  verdict: OutcomeFinalVerdict | null;
  verdictLabel: string | null;
};

export type OutcomeFinalResultView = {
  verdict: OutcomeFinalVerdict;
  verdictLabel: string;
  numerator: number;
  denominator: number;
  blocked: boolean;
  reopenedCount: number;
  changedAt: string | null;
};

export type OutcomeProgressCounts = {
  items: number;
  accepted: number;
  developmentDone: number;
  acceptancePassed: number;
  reopened: number;
};

export type OutcomeProgressException = {
  kind: OutcomeExceptionKind;
  identity: string;
  message: string;
};

export type OutcomeProgressView = {
  schema: "pa-outcome-progress/v1";
  origin: OutcomeProgressOrigin;
  scopeProjectId: string | null;
  stages: OutcomeStageView[];
  finalResult: OutcomeFinalResultView;
  items: OutcomeItemView[];
  reopenHistory: { itemId: string; attempt: number; verifiedAt: string }[];
  counts: OutcomeProgressCounts;
  exceptions: OutcomeProgressException[];
};

const TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

const EVIDENCE_SEVERITY: Record<OutcomeEvidenceStatus, number> = {
  valid: 0,
  missing: 1,
  untested: 2,
  expired: 3,
  failed: 4,
  unreachable: 5,
  unknown: 6,
};

export function isOutcomeEvidenceKind(value: unknown): value is OutcomeEvidenceKind {
  return typeof value === "string" && (OUTCOME_EVIDENCE_KINDS as readonly string[]).includes(value);
}

export function isOutcomeRawEvidenceStatus(value: unknown): value is OutcomeRawEvidenceStatus {
  return (
    typeof value === "string" && (OUTCOME_RAW_EVIDENCE_STATUSES as readonly string[]).includes(value)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isValidTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 64 &&
    TIMESTAMP_PATTERN.test(value) &&
    !Number.isNaN(Date.parse(value))
  );
}

function maxTimestamp(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return Date.parse(b) > Date.parse(a) ? b : a;
}

function worstStatus(statuses: readonly OutcomeEvidenceStatus[]): OutcomeEvidenceStatus {
  let worst: OutcomeEvidenceStatus = "valid";
  let found = false;
  for (const status of statuses) {
    if (!found || EVIDENCE_SEVERITY[status] > EVIDENCE_SEVERITY[worst]) {
      worst = status;
      found = true;
    }
  }
  return found ? worst : "unknown";
}

function emptyEvidenceCounts(): Record<OutcomeEvidenceStatus, number> {
  const counts = {} as Record<OutcomeEvidenceStatus, number>;
  for (const status of OUTCOME_EVIDENCE_STATUSES) counts[status] = 0;
  return counts;
}

function originFromFlags(flags: readonly boolean[]): OutcomeProgressOrigin {
  if (flags.length === 0) return "unknown";
  const unique = new Set(flags);
  if (unique.size > 1) return "mixed";
  return flags[0] ? "synthetic" : "real";
}

type ParsedWorkOrder = OutcomeWorkOrderRecord;
type ParsedItem = OutcomeItemRecord;
type ParsedEvidence = OutcomeEvidenceRecord;
type ParsedVerification = OutcomeVerificationRecord;

type ItemAccumulator = {
  record: ParsedItem;
  workOrder: ParsedWorkOrder | null;
  workOrderValid: boolean;
  blocked: boolean;
  corruptEvidence: boolean;
  evidence: ParsedEvidence[];
  verifications: ParsedVerification[];
};

export function deriveOutcomeProgress(
  inputs: OutcomeProgressInputs,
  options: OutcomeProgressOptions = {},
): OutcomeProgressView {
  const exceptions: OutcomeProgressException[] = [];
  const pushException = (kind: OutcomeExceptionKind, identity: string, message: string) => {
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
    pushException("invalid_record", "inputs", "结果进度输入不是对象，按空输入 fail-closed");
  }
  const arrayOf = (field: string): unknown[] => {
    const value = raw[field];
    if (Array.isArray(value)) return value;
    pushException("invalid_record", field, `输入字段 ${field} 不是数组，按空数组 fail-closed`);
    return [];
  };
  const workOrderValues = arrayOf("workOrders");
  const itemValues = arrayOf("items");
  const evidenceValues = arrayOf("evidence");
  const verificationValues = arrayOf("verifications");

  const originFlags: boolean[] = [];
  const workOrders = new Map<string, ParsedWorkOrder>();

  for (let index = 0; index < workOrderValues.length; index += 1) {
    const value = workOrderValues[index];
    const identity =
      isRecord(value) && isNonEmptyString(value.id) ? value.id : `workOrders[${index}]`;
    if (
      !isRecord(value) ||
      !isNonEmptyString(value.id) ||
      !isNonEmptyString(value.projectId) ||
      !isNonEmptyString(value.title) ||
      !(value.owner === null || isNonEmptyString(value.owner)) ||
      !(value.acceptedAt === null || isValidTimestamp(value.acceptedAt)) ||
      !(
        typeof value.status === "string" &&
        (OUTCOME_WORK_ORDER_STATUSES as readonly string[]).includes(value.status)
      ) ||
      !isValidTimestamp(value.changedAt) ||
      typeof value.synthetic !== "boolean"
    ) {
      pushException("invalid_record", identity, "工单记录缺字段或字段非法，不得计入任何通过分子");
      continue;
    }
    if (workOrders.has(value.id)) {
      pushException("duplicate_id", value.id, "工单标识重复，重复记录被忽略");
      continue;
    }
    if (scopeProjectId !== null && value.projectId !== scopeProjectId) {
      pushException("cross_project_record", value.id, `工单属于其他项目：${value.projectId}`);
      continue;
    }
    workOrders.set(value.id, {
      id: value.id,
      projectId: value.projectId,
      title: value.title,
      owner: value.owner,
      acceptedAt: value.acceptedAt,
      status: value.status as OutcomeWorkOrderStatus,
      changedAt: value.changedAt,
      synthetic: value.synthetic,
    });
    originFlags.push(value.synthetic);
  }

  const items: ItemAccumulator[] = [];
  const itemsById = new Map<string, ItemAccumulator>();

  for (let index = 0; index < itemValues.length; index += 1) {
    const value = itemValues[index];
    const identity = isRecord(value) && isNonEmptyString(value.id) ? value.id : `items[${index}]`;
    if (
      !isRecord(value) ||
      !isNonEmptyString(value.id) ||
      !isNonEmptyString(value.workOrderId) ||
      !isNonEmptyString(value.projectId) ||
      !isNonEmptyString(value.title) ||
      typeof value.requiresRealDevice !== "boolean" ||
      !isValidTimestamp(value.changedAt) ||
      typeof value.synthetic !== "boolean"
    ) {
      pushException("invalid_record", identity, "验收项记录缺字段或字段非法，不得计入任何通过分子");
      continue;
    }
    if (itemsById.has(value.id)) {
      pushException("duplicate_id", value.id, "验收项标识重复，重复记录被忽略");
      continue;
    }
    if (scopeProjectId !== null && value.projectId !== scopeProjectId) {
      pushException("cross_project_record", value.id, `验收项属于其他项目：${value.projectId}`);
      continue;
    }
    const record: ParsedItem = {
      id: value.id,
      workOrderId: value.workOrderId,
      projectId: value.projectId,
      title: value.title,
      requiresRealDevice: value.requiresRealDevice,
      changedAt: value.changedAt,
      synthetic: value.synthetic,
    };
    const workOrder = workOrders.get(record.workOrderId) ?? null;
    let blocked = false;
    let workOrderValid = false;
    if (workOrder === null) {
      blocked = true;
      pushException(
        "orphan_reference",
        record.id,
        `验收项引用了不存在或不可用的工单：${record.workOrderId}`,
      );
    } else if (workOrder.projectId !== record.projectId) {
      blocked = true;
      pushException(
        "project_mismatch",
        record.id,
        `验收项项目 ${record.projectId} 与工单项目 ${workOrder.projectId} 不一致`,
      );
    } else {
      workOrderValid = true;
    }
    const accumulator: ItemAccumulator = {
      record,
      workOrder: workOrderValid ? workOrder : null,
      workOrderValid,
      blocked,
      corruptEvidence: false,
      evidence: [],
      verifications: [],
    };
    items.push(accumulator);
    itemsById.set(record.id, accumulator);
    originFlags.push(record.synthetic);
  }

  const markBlocked = (acc: ItemAccumulator, corrupt: boolean) => {
    acc.blocked = true;
    if (corrupt) acc.corruptEvidence = true;
  };

  const evidenceIds = new Set<string>();
  for (let index = 0; index < evidenceValues.length; index += 1) {
    const value = evidenceValues[index];
    const identity = isRecord(value) && isNonEmptyString(value.id) ? value.id : `evidence[${index}]`;
    const linkedItemId =
      isRecord(value) && isNonEmptyString(value.itemId) ? value.itemId : null;
    if (
      !isRecord(value) ||
      !isNonEmptyString(value.id) ||
      !isNonEmptyString(value.itemId) ||
      !isOutcomeEvidenceKind(value.kind) ||
      !isOutcomeRawEvidenceStatus(value.status) ||
      !isValidTimestamp(value.recordedAt) ||
      !isValidTimestamp(value.changedAt) ||
      typeof value.synthetic !== "boolean"
    ) {
      pushException("invalid_record", identity, "证据记录缺字段或字段非法，不得计入通过");
      if (linkedItemId !== null) {
        const acc = itemsById.get(linkedItemId);
        if (acc) markBlocked(acc, true);
      }
      continue;
    }
    if (evidenceIds.has(value.id)) {
      pushException("duplicate_id", value.id, "证据标识重复，重复记录被忽略");
      const acc = itemsById.get(value.itemId);
      if (acc) markBlocked(acc, true);
      continue;
    }
    evidenceIds.add(value.id);
    const acc = itemsById.get(value.itemId);
    if (!acc) {
      pushException("orphan_reference", value.id, `证据引用了不可用的验收项：${value.itemId}`);
      continue;
    }
    const record: ParsedEvidence = {
      id: value.id,
      itemId: value.itemId,
      kind: value.kind,
      status: value.status,
      recordedAt: value.recordedAt,
      changedAt: value.changedAt,
      synthetic: value.synthetic,
    };
    acc.evidence.push(record);
    originFlags.push(record.synthetic);
    if (record.status === "unreachable") {
      pushException("unreachable_evidence", record.id, "证据不可达，不得计入通过");
      markBlocked(acc, false);
    }
  }

  const verificationIds = new Set<string>();
  const attemptsByItem = new Map<string, Set<number>>();
  for (let index = 0; index < verificationValues.length; index += 1) {
    const value = verificationValues[index];
    const identity =
      isRecord(value) && isNonEmptyString(value.id) ? value.id : `verifications[${index}]`;
    const linkedItemId =
      isRecord(value) && isNonEmptyString(value.itemId) ? value.itemId : null;
    if (
      !isRecord(value) ||
      !isNonEmptyString(value.id) ||
      !isNonEmptyString(value.itemId) ||
      typeof value.attempt !== "number" ||
      !Number.isSafeInteger(value.attempt) ||
      value.attempt < 1 ||
      !(value.result === "passed" || value.result === "failed") ||
      !isValidTimestamp(value.verifiedAt) ||
      typeof value.synthetic !== "boolean"
    ) {
      pushException("invalid_record", identity, "复验记录缺字段或字段非法，不得计入通过");
      if (linkedItemId !== null) {
        const acc = itemsById.get(linkedItemId);
        if (acc) markBlocked(acc, true);
      }
      continue;
    }
    if (verificationIds.has(value.id)) {
      pushException("duplicate_id", value.id, "复验标识重复，重复记录被忽略");
      const acc = itemsById.get(value.itemId);
      if (acc) markBlocked(acc, true);
      continue;
    }
    verificationIds.add(value.id);
    const acc = itemsById.get(value.itemId);
    if (!acc) {
      pushException("orphan_reference", value.id, `复验引用了不可用的验收项：${value.itemId}`);
      continue;
    }
    const seenAttempts = attemptsByItem.get(value.itemId) ?? new Set<number>();
    if (seenAttempts.has(value.attempt)) {
      pushException(
        "duplicate_attempt",
        value.id,
        `验收项 ${value.itemId} 的复验轮次 ${value.attempt} 重复，不得判通过`,
      );
      markBlocked(acc, true);
      continue;
    }
    seenAttempts.add(value.attempt);
    attemptsByItem.set(value.itemId, seenAttempts);
    const record: ParsedVerification = {
      id: value.id,
      itemId: value.itemId,
      attempt: value.attempt,
      result: value.result,
      verifiedAt: value.verifiedAt,
      synthetic: value.synthetic,
    };
    acc.verifications.push(record);
    originFlags.push(record.synthetic);
  }

  const views: OutcomeItemView[] = [];
  const acceptedEvidence: OutcomeEvidenceStatus[] = [];
  const developmentEvidence: OutcomeEvidenceStatus[] = [];
  const acceptanceEvidence: OutcomeEvidenceStatus[] = [];
  const finalEvidence: OutcomeEvidenceStatus[] = [];
  let acceptedChangedAt: string | null = null;
  let developmentChangedAt: string | null = null;
  let acceptanceChangedAtStage: string | null = null;
  let finalChangedAt: string | null = null;
  let acceptedCount = 0;
  let developmentDoneCount = 0;
  let acceptancePassedCount = 0;
  let reopenedCount = 0;
  const reopenHistory: { itemId: string; attempt: number; verifiedAt: string }[] = [];

  for (const acc of items) {
    const { record, workOrder } = acc;
    const workOrderUsable = acc.workOrderValid && workOrder !== null;
    const owner = workOrderUsable && workOrder ? workOrder.owner : null;
    const acceptedAt = workOrderUsable && workOrder ? workOrder.acceptedAt : null;
    const accepted = workOrderUsable && owner !== null && acceptedAt !== null;
    const developmentStatus: OutcomeWorkOrderStatus | "unknown" = workOrderUsable && workOrder
      ? workOrder.status
      : "unknown";
    const developmentCounted = workOrderUsable && workOrder ? workOrder.status === "closed" : false;

    const statuses: OutcomeEvidenceStatus[] = [];
    let usableValidMachineEvidence = false;
    for (const evidence of acc.evidence) {
      if (evidence.status === "valid") {
        if (evidence.kind === "screenshot" || evidence.kind === "manual") {
          // Screenshots/manual notes never substitute for machine-verifiable evidence.
          continue;
        }
        usableValidMachineEvidence = true;
        statuses.push("valid");
      } else {
        statuses.push(evidence.status);
      }
    }
    if (record.requiresRealDevice) {
      const realRecords = acc.evidence.filter((evidence) => evidence.kind === "real_device");
      if (realRecords.length === 0) {
        statuses.push("missing");
      }
    }
    if (!usableValidMachineEvidence || statuses.length === 0) {
      statuses.push("missing");
    }
    let evidenceStatus: OutcomeEvidenceStatus = worstStatus(statuses);
    if (acc.corruptEvidence) {
      // Malformed/duplicate evidence or verification records make the item fail closed.
      evidenceStatus = "unknown";
    }

    const attempts = acc.verifications.slice().sort((left, right) => left.attempt - right.attempt);
    const failedAttempts = attempts.filter((attempt) => attempt.result === "failed");
    const latest: ParsedVerification | null =
      attempts.length > 0 ? (attempts[attempts.length - 1] ?? null) : null;
    let acceptanceState: OutcomeAcceptanceState;
    if (acc.blocked) {
      acceptanceState = "pending";
    } else if (latest !== null && latest.result === "failed") {
      acceptanceState = "reopened";
    } else if (latest !== null && latest.result === "passed" && evidenceStatus === "valid") {
      acceptanceState = "passed";
    } else {
      acceptanceState = "pending";
    }

    const reopens: OutcomeReopenEntryView[] = failedAttempts.map((attempt) => ({
      attempt: attempt.attempt,
      verifiedAt: attempt.verifiedAt,
    }));
    for (const entry of reopens) {
      reopenHistory.push({ itemId: record.id, attempt: entry.attempt, verifiedAt: entry.verifiedAt });
    }
    const lastReopen = reopens.length > 0 ? (reopens[reopens.length - 1] ?? null) : null;
    const lastReopenedAt = lastReopen !== null ? lastReopen.verifiedAt : null;

    let evidenceChangedAt: string | null = null;
    for (const evidence of acc.evidence) {
      evidenceChangedAt = maxTimestamp(evidenceChangedAt, evidence.recordedAt);
      evidenceChangedAt = maxTimestamp(evidenceChangedAt, evidence.changedAt);
    }
    let verificationChangedAt: string | null = null;
    for (const verification of acc.verifications) {
      verificationChangedAt = maxTimestamp(verificationChangedAt, verification.verifiedAt);
    }

    const workOrderChangedAt = workOrderUsable && workOrder ? workOrder.changedAt : record.changedAt;
    const acceptanceItemChangedAt = maxTimestamp(
      record.changedAt,
      maxTimestamp(evidenceChangedAt, verificationChangedAt),
    );
    const changedAt = maxTimestamp(workOrderChangedAt, acceptanceItemChangedAt);

    const itemFlags: boolean[] = [record.synthetic];
    if (workOrderUsable && workOrder) itemFlags.push(workOrder.synthetic);
    for (const evidence of acc.evidence) itemFlags.push(evidence.synthetic);
    for (const verification of acc.verifications) itemFlags.push(verification.synthetic);
    const itemOrigin = originFromFlags(itemFlags);

    const acceptedEvidenceStatus: OutcomeEvidenceStatus = workOrderUsable
      ? accepted
        ? "valid"
        : "missing"
      : "unknown";
    const developmentEvidenceStatus: OutcomeEvidenceStatus = workOrderUsable
      ? developmentCounted
        ? "valid"
        : "missing"
      : "unknown";
    const finalEvidenceStatus: OutcomeEvidenceStatus =
      acceptanceState === "passed"
        ? "valid"
        : acc.blocked
          ? "unknown"
          : evidenceStatus;

    acceptedEvidence.push(acceptedEvidenceStatus);
    developmentEvidence.push(developmentEvidenceStatus);
    acceptanceEvidence.push(evidenceStatus);
    finalEvidence.push(finalEvidenceStatus);
    acceptedChangedAt = maxTimestamp(acceptedChangedAt, workOrderChangedAt);
    developmentChangedAt = maxTimestamp(developmentChangedAt, workOrderChangedAt);
    acceptanceChangedAtStage = maxTimestamp(acceptanceChangedAtStage, acceptanceItemChangedAt);
    finalChangedAt = maxTimestamp(finalChangedAt, changedAt);

    if (accepted) acceptedCount += 1;
    if (developmentCounted) developmentDoneCount += 1;
    if (acceptanceState === "passed") acceptancePassedCount += 1;
    if (acceptanceState === "reopened") reopenedCount += 1;

    views.push({
      id: record.id,
      workOrderId: record.workOrderId,
      projectId: record.projectId,
      title: record.title,
      owner,
      origin: itemOrigin,
      accepted,
      acceptedAt,
      developmentStatus,
      developmentCounted,
      acceptanceState,
      acceptanceLabel: OUTCOME_ACCEPTANCE_LABELS[acceptanceState],
      evidenceStatus,
      evidenceLabel: OUTCOME_EVIDENCE_LABELS[evidenceStatus],
      blocked: acc.blocked,
      evidenceChangedAt,
      changedAt,
      latestAttempt: latest ? latest.attempt : null,
      reopenCount: reopens.length,
      lastReopenedAt,
      reopens,
    });
  }

  const denominator = views.length;
  const blocked =
    exceptions.length > 0 || views.length === 0 || views.some((item) => item.blocked);
  let finalVerdict: OutcomeFinalVerdict;
  if (blocked) {
    finalVerdict = "unknown";
  } else if (
    acceptedCount === denominator &&
    developmentDoneCount === denominator &&
    acceptancePassedCount === denominator
  ) {
    finalVerdict = "passed";
  } else if (reopenedCount > 0) {
    finalVerdict = "reopened";
  } else {
    finalVerdict = "pending";
  }

  const buildEvidenceCounts = (
    statuses: readonly OutcomeEvidenceStatus[],
  ): Record<OutcomeEvidenceStatus, number> => {
    const counts = emptyEvidenceCounts();
    for (const status of statuses) counts[status] += 1;
    return counts;
  };
  const stageEvidenceStatus = (
    statuses: readonly OutcomeEvidenceStatus[],
    forceUnknown = false,
  ): OutcomeEvidenceStatus => {
    if (forceUnknown || statuses.length === 0) return "unknown";
    return worstStatus(statuses);
  };

  const acceptedStatus = stageEvidenceStatus(acceptedEvidence);
  const developmentStatus = stageEvidenceStatus(developmentEvidence);
  const acceptanceStatus = stageEvidenceStatus(acceptanceEvidence);
  const finalStatus = stageEvidenceStatus(finalEvidence, blocked);

  const stages: OutcomeStageView[] = [
    {
      id: "accepted",
      label: OUTCOME_STAGE_LABELS.accepted,
      numerator: acceptedCount,
      denominator,
      evidenceStatus: acceptedStatus,
      evidenceLabel: OUTCOME_EVIDENCE_LABELS[acceptedStatus],
      evidenceCounts: buildEvidenceCounts(acceptedEvidence),
      changedAt: denominator === 0 ? null : acceptedChangedAt,
      verdict: null,
      verdictLabel: null,
    },
    {
      id: "development",
      label: OUTCOME_STAGE_LABELS.development,
      numerator: developmentDoneCount,
      denominator,
      evidenceStatus: developmentStatus,
      evidenceLabel: OUTCOME_EVIDENCE_LABELS[developmentStatus],
      evidenceCounts: buildEvidenceCounts(developmentEvidence),
      changedAt: denominator === 0 ? null : developmentChangedAt,
      verdict: null,
      verdictLabel: null,
    },
    {
      id: "acceptance",
      label: OUTCOME_STAGE_LABELS.acceptance,
      numerator: acceptancePassedCount,
      denominator,
      evidenceStatus: acceptanceStatus,
      evidenceLabel: OUTCOME_EVIDENCE_LABELS[acceptanceStatus],
      evidenceCounts: buildEvidenceCounts(acceptanceEvidence),
      changedAt: denominator === 0 ? null : acceptanceChangedAtStage,
      verdict: null,
      verdictLabel: null,
    },
    {
      id: "final",
      label: OUTCOME_STAGE_LABELS.final,
      numerator: acceptancePassedCount,
      denominator,
      evidenceStatus: finalStatus,
      evidenceLabel: OUTCOME_EVIDENCE_LABELS[finalStatus],
      evidenceCounts: buildEvidenceCounts(finalEvidence),
      changedAt: denominator === 0 ? null : finalChangedAt,
      verdict: finalVerdict,
      verdictLabel: OUTCOME_FINAL_LABELS[finalVerdict],
    },
  ];

  return {
    schema: "pa-outcome-progress/v1",
    origin: originFromFlags(originFlags),
    scopeProjectId,
    stages,
    finalResult: {
      verdict: finalVerdict,
      verdictLabel: OUTCOME_FINAL_LABELS[finalVerdict],
      numerator: acceptancePassedCount,
      denominator,
      blocked,
      reopenedCount,
      changedAt: denominator === 0 ? null : finalChangedAt,
    },
    items: views,
    reopenHistory,
    counts: {
      items: denominator,
      accepted: acceptedCount,
      developmentDone: developmentDoneCount,
      acceptancePassed: acceptancePassedCount,
      reopened: reopenedCount,
    },
    exceptions,
  };
}
