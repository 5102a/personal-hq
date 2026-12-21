import type { PaLeaseState, PaSyncReconciliationState } from "../ipc";

const RECONCILIATION_STATES: readonly PaSyncReconciliationState[] = [
  "reconciled",
  "pending",
  "unknown",
  "failed",
];

/**
 * Fail-closed normalization for host enum strings. An unexpected value is
 * rendered as `unknown` instead of being passed through or guessed.
 */
export function normalizeReconciliationState(value: unknown): PaSyncReconciliationState {
  return typeof value === "string" &&
    (RECONCILIATION_STATES as readonly string[]).includes(value)
    ? (value as PaSyncReconciliationState)
    : "unknown";
}

/** Only `known` proves lease evidence; everything else renders `unknown`. */
export function normalizeLeaseState(value: unknown): PaLeaseState {
  return value === "known" ? "known" : "unknown";
}

export function describeSyncGap(code: string): string {
  switch (code) {
    case "history_window_truncated":
      return "历史记录仅覆盖最新 100 条窗口，更早记录未读取（缺失租约按 unknown 处理）";
    case "brief_history_diverged":
      return "brief 与 history 序列不一致（history 出现更新条目），租约一律按 unknown 处理";
    case "history_tail_incomplete":
      return "history 窗口未覆盖到 brief.sequence，租约一律按 unknown 处理";
    default:
      return `未登记缺口码：${code}`;
  }
}

/** Defensive readers so a malformed host payload degrades to `unknown`/empty. */
export function safeArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

export function safeRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function safeFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function safeNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

export function safeBooleanOrNull(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

export interface SyncTaskView {
  readonly taskId: string;
  readonly title: string | null;
  readonly status: string | null;
  readonly delegationSystem: string | null;
  readonly delegationFactoryId: string | null;
  readonly delegationProjectId: string | null;
  readonly exception: string | null;
  readonly observedAt: string | null;
  readonly waitingFor: readonly string[];
  readonly leaseState: PaLeaseState;
  readonly leaseEpoch: number | null;
  readonly leaseHolder: string | null;
  readonly leaseExpiresAt: number | null;
  readonly leaseTruncated: boolean | null;
  readonly reconciliation: PaSyncReconciliationState;
  readonly reconciliationReason: string | null;
  readonly latestHistorySeq: number | null;
}

export interface SyncRecordView {
  readonly seq: number | null;
  readonly kind: string | null;
  readonly taskId: string | null;
  readonly at: string | null;
  readonly action: string | null;
}

export interface SyncSnapshotView {
  readonly sequence: number | null;
  readonly historyAfterSeq: number | null;
  readonly historyWindowComplete: boolean | null;
  readonly historyEntryCount: number | null;
  readonly briefStale: boolean | null;
  readonly gaps: readonly string[];
  readonly integrityIssues: readonly string[];
  readonly tasks: readonly SyncTaskView[];
  readonly records: readonly SyncRecordView[];
  readonly counts: {
    readonly reconciled: number | null;
    readonly pending: number | null;
    readonly unknown: number | null;
    readonly failed: number | null;
  };
}

/**
 * Normalizes an untrusted `pa_get_sync_status` payload field by field. Any
 * missing/mistyped field becomes `null` / `unknown` / empty instead of being
 * coerced into a healthy-looking value.
 */
export function readSyncSnapshot(data: unknown): SyncSnapshotView {
  const root = safeRecord(data);
  const counts = safeRecord(root.counts);
  const integrityIssues: string[] = [];
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    integrityIssues.push("snapshot_malformed");
  }
  if (!Array.isArray(root.tasks)) {
    integrityIssues.push("tasks_malformed");
  }
  if (!Array.isArray(root.reconciliationRecords)) {
    integrityIssues.push("records_malformed");
  }
  if (!Array.isArray(root.gaps)) {
    integrityIssues.push("gaps_malformed");
  }
  if (safeFiniteNumber(root.sequence) === null) {
    integrityIssues.push("sequence_malformed");
  }
  if (typeof root.counts !== "object" || root.counts === null || Array.isArray(root.counts)) {
    integrityIssues.push("counts_missing");
  } else if (
    safeFiniteNumber(counts.reconciled) === null ||
    safeFiniteNumber(counts.pending) === null ||
    safeFiniteNumber(counts.unknown) === null ||
    safeFiniteNumber(counts.failed) === null
  ) {
    integrityIssues.push("counts_malformed");
  }
  const tasks = safeArray(root.tasks).map((item) => {
    const task = safeRecord(item);
    const waitingFor = safeArray(task.waitingFor)
      .map((entry) => safeNonEmptyString(entry))
      .filter((entry): entry is string => entry !== null);
    return {
      taskId: safeNonEmptyString(task.taskId) ?? "unknown",
      title: safeNonEmptyString(task.title),
      status: safeNonEmptyString(task.status),
      delegationSystem: safeNonEmptyString(task.delegationSystem),
      delegationFactoryId: safeNonEmptyString(task.delegationFactoryId),
      delegationProjectId: safeNonEmptyString(task.delegationProjectId),
      exception: safeNonEmptyString(task.exception),
      observedAt: safeNonEmptyString(task.observedAt),
      waitingFor,
      leaseState: normalizeLeaseState(task.leaseState),
      leaseEpoch: safeFiniteNumber(task.leaseEpoch),
      leaseHolder: safeNonEmptyString(task.leaseHolder),
      leaseExpiresAt: safeFiniteNumber(task.leaseExpiresAt),
      leaseTruncated: safeBooleanOrNull(task.leaseTruncated),
      reconciliation: normalizeReconciliationState(task.reconciliation),
      reconciliationReason: safeNonEmptyString(task.reconciliationReason),
      latestHistorySeq: safeFiniteNumber(task.latestHistorySeq),
    };
  });
  const records = safeArray(root.reconciliationRecords).map((item) => {
    const record = safeRecord(item);
    return {
      seq: safeFiniteNumber(record.seq),
      kind: safeNonEmptyString(record.kind),
      taskId: safeNonEmptyString(record.taskId),
      at: safeNonEmptyString(record.at),
      action: safeNonEmptyString(record.action),
    };
  });
  const gaps = safeArray(root.gaps).filter(
    (entry): entry is string => typeof entry === "string" && entry.length > 0,
  );
  return {
    sequence: safeFiniteNumber(root.sequence),
    historyAfterSeq: safeFiniteNumber(root.historyAfterSeq),
    historyWindowComplete: safeBooleanOrNull(root.historyWindowComplete),
    historyEntryCount: safeFiniteNumber(root.historyEntryCount),
    briefStale: safeBooleanOrNull(root.briefStale),
    gaps,
    integrityIssues,
    tasks,
    records,
    counts: {
      reconciled: safeFiniteNumber(counts.reconciled),
      pending: safeFiniteNumber(counts.pending),
      unknown: safeFiniteNumber(counts.unknown),
      failed: safeFiniteNumber(counts.failed),
    },
  };
}

const SYNC_TASK_STATUS_LABELS: Readonly<Record<string, string>> = {
  cancel_requested: "取消请求中，尚未确认取消",
  cancelled: "已取消",
  failed: "同步失败",
};

/**
 * Chinese label for the raw PA task statuses that must not be conflated.
 * Unknown statuses return `null` instead of being guessed or merged.
 */
export function syncTaskStatusLabel(status: string | null): string | null {
  return status === null ? null : (SYNC_TASK_STATUS_LABELS[status] ?? null);
}

/** Keeps the raw status visible next to its Chinese label. */
export function formatSyncTaskStatus(status: string | null): string {
  const raw = status ?? "unknown";
  const label = syncTaskStatusLabel(status);
  return label === null ? raw : `${raw}（${label}）`;
}

export function reconciliationLabel(
  state: PaSyncReconciliationState,
  status: string | null = null,
): string {
  switch (state) {
    case "reconciled":
      return "已对账";
    case "pending":
      return "待对账";
    case "unknown":
      return "unknown";
    case "failed":
      if (status === "cancelled") return "终态已取消";
      if (status === "failed") return "同步失败";
      if (status === "cancel_requested") return "取消请求中，尚未确认取消";
      return "终态失败（原始状态未知）";
  }
}
