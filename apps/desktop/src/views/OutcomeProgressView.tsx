import { StatePanel } from "../components/StatePanel";
import type {
  PaOperatingOriginDto,
  PaOutcomeAcceptanceStateDto,
  PaOutcomeEvidenceCountsDto,
  PaOutcomeEvidenceStatusDto,
  PaOutcomeExceptionDto,
  PaOutcomeExceptionKindDto,
  PaOutcomeFinalResultDto,
  PaOutcomeFinalVerdictDto,
  PaOutcomeItemDto,
  PaOutcomeProgressCountsDto,
  PaOutcomeProgressDto,
  PaOutcomeReopenEntryDto,
  PaOutcomeReopenHistoryEntryDto,
  PaOutcomeStageDto,
  PaOutcomeStageIdDto,
} from "../ipc";
import { gateOnHost, type ViewState } from "./data/state";
import { useHostConnection, usePaOutcomeProgressQuery } from "./hooks/useRegisteredSources";

const ORIGINS: readonly PaOperatingOriginDto[] = ["synthetic", "real", "mixed", "unknown"];
const STAGE_IDS: readonly PaOutcomeStageIdDto[] = [
  "accepted",
  "development",
  "acceptance",
  "final",
];
const STAGE_LABELS: Readonly<Record<PaOutcomeStageIdDto, string>> = {
  accepted: "已接手",
  development: "开发进度",
  acceptance: "验收进度",
  final: "最终结果",
};
const EVIDENCE_STATUSES: readonly PaOutcomeEvidenceStatusDto[] = [
  "valid",
  "missing",
  "untested",
  "expired",
  "failed",
  "unreachable",
  "unknown",
];
const EVIDENCE_LABELS: Readonly<Record<PaOutcomeEvidenceStatusDto, string>> = {
  valid: "有效",
  missing: "缺失",
  expired: "已失效",
  untested: "未测",
  failed: "未通过",
  unreachable: "不可达",
  unknown: "未知",
};
const ACCEPTANCE_LABELS: Readonly<Record<PaOutcomeAcceptanceStateDto, string>> = {
  pending: "待验收",
  passed: "通过",
  reopened: "已重新打开（待复验）",
};
const FINAL_LABELS: Readonly<Record<PaOutcomeFinalVerdictDto, string>> = {
  passed: "通过",
  pending: "进行中（未全部验收通过）",
  reopened: "已重新打开（复验失败待处理）",
  unknown: "未知（数据不可信，不判通过）",
};
const EXCEPTION_KINDS: readonly PaOutcomeExceptionKindDto[] = [
  "invalid_record",
  "duplicate_id",
  "orphan_reference",
  "project_mismatch",
  "cross_project_record",
  "duplicate_attempt",
  "unreachable_evidence",
];
const EVIDENCE_COUNT_KEYS = [
  "valid",
  "missing",
  "expired",
  "untested",
  "failed",
  "unreachable",
  "unknown",
] as const;
const TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

const STAGE_KEYS = [
  "id",
  "label",
  "numerator",
  "denominator",
  "evidenceStatus",
  "evidenceLabel",
  "evidenceCounts",
  "changedAt",
  "verdict",
  "verdictLabel",
] as const;
const FINAL_RESULT_KEYS = [
  "verdict",
  "verdictLabel",
  "numerator",
  "denominator",
  "blocked",
  "reopenedCount",
  "changedAt",
] as const;
const ITEM_KEYS = [
  "id",
  "workOrderId",
  "projectId",
  "title",
  "owner",
  "origin",
  "accepted",
  "acceptedAt",
  "developmentStatus",
  "developmentCounted",
  "acceptanceState",
  "acceptanceLabel",
  "evidenceStatus",
  "evidenceLabel",
  "blocked",
  "evidenceChangedAt",
  "changedAt",
  "latestAttempt",
  "reopenCount",
  "lastReopenedAt",
  "reopens",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function isTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !TIMESTAMP_PATTERN.test(value)) return false;
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const hour = Number(value.slice(11, 13));
  const minute = Number(value.slice(14, 16));
  const second = Number(value.slice(17, 19));
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return false;
  }
  const offset = value.slice(19).replace(/^(?:\.\d{1,3})?/, "");
  if (offset === "Z") return true;
  const offsetHours = Number(offset.slice(1, 3));
  const offsetMinutes = Number(offset.slice(4, 6));
  return offsetHours <= 23 && offsetMinutes <= 59;
}

function isNullableTimestamp(value: unknown): value is string | null {
  return value === null || isTimestamp(value);
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

function hasExactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => actual.includes(key));
}

function evidenceIndex(status: unknown): number {
  return typeof status === "string" ? EVIDENCE_STATUSES.indexOf(status as PaOutcomeEvidenceStatusDto) : -1;
}

function isOutcomeEvidenceStatus(value: unknown): value is PaOutcomeEvidenceStatusDto {
  return isOneOf(value, EVIDENCE_STATUSES);
}

function isAcceptanceState(value: unknown): value is PaOutcomeAcceptanceStateDto {
  return isOneOf(value, ["pending", "passed", "reopened"]);
}

function isFinalVerdict(value: unknown): value is PaOutcomeFinalVerdictDto {
  return isOneOf(value, ["passed", "pending", "reopened", "unknown"]);
}

function readEvidenceCounts(value: unknown): PaOutcomeEvidenceCountsDto | null {
  if (!isRecord(value) || !hasExactKeys(value, EVIDENCE_COUNT_KEYS)) return null;
  const counts = {} as Record<PaOutcomeEvidenceStatusDto, number>;
  for (const status of EVIDENCE_STATUSES) {
    const count = value[status];
    if (!isNonNegativeInteger(count)) return null;
    counts[status] = count;
  }
  return counts as unknown as PaOutcomeEvidenceCountsDto;
}

function countsSum(counts: PaOutcomeEvidenceCountsDto): number {
  return EVIDENCE_STATUSES.reduce((sum, status) => sum + counts[status], 0);
}

function countsToArray(counts: PaOutcomeEvidenceCountsDto): number[] {
  return EVIDENCE_STATUSES.map((status) => counts[status]);
}

function worstStatus(counts: readonly number[]): PaOutcomeEvidenceStatusDto {
  for (let index = counts.length - 1; index >= 0; index -= 1) {
    if ((counts[index] ?? 0) > 0) return EVIDENCE_STATUSES[index] ?? "unknown";
  }
  return "unknown";
}

function readStage(value: unknown, index: number, denominator: number): PaOutcomeStageDto | null {
  if (!isRecord(value) || !hasExactKeys(value, STAGE_KEYS)) return null;
  const expectedId = STAGE_IDS[index];
  if (expectedId === undefined) return null;
  if (value.id !== expectedId || value.label !== STAGE_LABELS[expectedId]) return null;
  if (!isNonNegativeInteger(value.numerator) || !isNonNegativeInteger(value.denominator)) {
    return null;
  }
  if (value.numerator > value.denominator || value.denominator !== denominator) return null;
  if (!isOutcomeEvidenceStatus(value.evidenceStatus)) return null;
  if (value.evidenceLabel !== EVIDENCE_LABELS[value.evidenceStatus]) return null;
  const counts = readEvidenceCounts(value.evidenceCounts);
  if (counts === null || countsSum(counts) !== value.denominator) return null;
  if (!isNullableTimestamp(value.changedAt)) return null;
  if (denominator === 0 && value.changedAt !== null) return null;
  if (index < 3) {
    if (value.verdict !== null || value.verdictLabel !== null) return null;
  } else {
    if (!isFinalVerdict(value.verdict)) return null;
    if (value.verdictLabel !== FINAL_LABELS[value.verdict]) return null;
  }
  return value as unknown as PaOutcomeStageDto;
}

function readFinalResult(value: unknown): PaOutcomeFinalResultDto | null {
  if (!isRecord(value) || !hasExactKeys(value, FINAL_RESULT_KEYS)) return null;
  if (!isFinalVerdict(value.verdict)) return null;
  if (value.verdictLabel !== FINAL_LABELS[value.verdict]) return null;
  if (
    !isNonNegativeInteger(value.numerator) ||
    !isNonNegativeInteger(value.denominator) ||
    value.numerator > value.denominator ||
    !isNonNegativeInteger(value.reopenedCount) ||
    value.reopenedCount > value.denominator ||
    typeof value.blocked !== "boolean" ||
    !isNullableTimestamp(value.changedAt)
  ) {
    return null;
  }
  return value as unknown as PaOutcomeFinalResultDto;
}

function readReopenEntry(value: unknown): PaOutcomeReopenEntryDto | null {
  if (!isRecord(value) || !hasExactKeys(value, ["attempt", "verifiedAt"])) return null;
  if (!isPositiveInteger(value.attempt) || !isTimestamp(value.verifiedAt)) return null;
  return value as unknown as PaOutcomeReopenEntryDto;
}

function readItem(
  value: unknown,
): { readonly item: PaOutcomeItemDto; readonly reopenAttempts: readonly number[] } | null {
  if (!isRecord(value) || !hasExactKeys(value, ITEM_KEYS)) return null;
  if (
    !isNonEmptyString(value.id) ||
    !isNonEmptyString(value.workOrderId) ||
    !isNonEmptyString(value.projectId) ||
    !isNonEmptyString(value.title) ||
    !(value.owner === null || isNonEmptyString(value.owner)) ||
    !isOneOf(value.origin, ORIGINS) ||
    typeof value.accepted !== "boolean" ||
    !isNullableTimestamp(value.acceptedAt) ||
    !isOneOf(value.developmentStatus, ["open", "closed", "unknown"]) ||
    typeof value.developmentCounted !== "boolean" ||
    !isAcceptanceState(value.acceptanceState) ||
    value.acceptanceLabel !== ACCEPTANCE_LABELS[value.acceptanceState] ||
    !isOutcomeEvidenceStatus(value.evidenceStatus) ||
    value.evidenceLabel !== EVIDENCE_LABELS[value.evidenceStatus] ||
    typeof value.blocked !== "boolean" ||
    !isNullableTimestamp(value.evidenceChangedAt) ||
    !isTimestamp(value.changedAt) ||
    !(
      value.latestAttempt === null ||
      isPositiveInteger(value.latestAttempt)
    ) ||
    !isNonNegativeInteger(value.reopenCount) ||
    !isNullableTimestamp(value.lastReopenedAt) ||
    !Array.isArray(value.reopens)
  ) {
    return null;
  }
  if (value.developmentCounted !== (value.developmentStatus === "closed")) return null;
  if (
    value.accepted !== (value.owner !== null && value.acceptedAt !== null)
  ) {
    return null;
  }
  if (
    value.developmentStatus === "unknown" &&
    (value.accepted || value.owner !== null || value.acceptedAt !== null)
  ) {
    return null;
  }
  if (value.blocked && value.acceptanceState !== "pending") return null;
  if (
    value.acceptanceState === "passed" &&
    (value.blocked || value.evidenceStatus !== "valid" || value.latestAttempt === null)
  ) {
    return null;
  }
  const reopenAttempts: number[] = [];
  let previousAttempt = 0;
  let lastReopen: PaOutcomeReopenEntryDto | null = null;
  for (const raw of value.reopens) {
    const entry = readReopenEntry(raw);
    if (entry === null || entry.attempt <= previousAttempt) return null;
    previousAttempt = entry.attempt;
    reopenAttempts.push(entry.attempt);
    lastReopen = entry;
  }
  if (reopenAttempts.length !== value.reopenCount) return null;
  if (value.reopenCount === 0) {
    if (value.lastReopenedAt !== null) return null;
  } else {
    if (lastReopen === null || value.lastReopenedAt !== lastReopen.verifiedAt) return null;
    const latest = value.latestAttempt as number | null;
    if (latest === null || latest < lastReopen.attempt) return null;
    if (value.acceptanceState === "reopened" && latest !== lastReopen.attempt) return null;
    if (value.acceptanceState === "passed" && latest <= lastReopen.attempt) return null;
  }
  if (value.acceptanceState === "reopened" && value.reopenCount === 0) return null;
  return { item: value as unknown as PaOutcomeItemDto, reopenAttempts };
}

function readReopenHistoryEntry(value: unknown): PaOutcomeReopenHistoryEntryDto | null {
  if (!isRecord(value) || !hasExactKeys(value, ["itemId", "attempt", "verifiedAt"])) {
    return null;
  }
  if (
    !isNonEmptyString(value.itemId) ||
    !isPositiveInteger(value.attempt) ||
    !isTimestamp(value.verifiedAt)
  ) {
    return null;
  }
  return value as unknown as PaOutcomeReopenHistoryEntryDto;
}

function readException(value: unknown): PaOutcomeExceptionDto | null {
  if (!isRecord(value) || !hasExactKeys(value, ["kind", "identity", "message"])) return null;
  if (
    !isOneOf(value.kind, EXCEPTION_KINDS) ||
    !isNonEmptyString(value.identity) ||
    !isNonEmptyString(value.message)
  ) {
    return null;
  }
  return value as unknown as PaOutcomeExceptionDto;
}

function readOutcomeProgress(data: unknown): PaOutcomeProgressDto | null {
  if (!isRecord(data)) return null;
  if (
    !hasExactKeys(data, [
      "schema",
      "origin",
      "scopeProjectId",
      "stages",
      "finalResult",
      "items",
      "reopenHistory",
      "counts",
      "exceptions",
    ]) ||
    data.schema !== "pa-outcome-progress/v1" ||
    !isOneOf(data.origin, ORIGINS) ||
    !(data.scopeProjectId === null || isNonEmptyString(data.scopeProjectId)) ||
    !Array.isArray(data.stages) ||
    data.stages.length !== 4 ||
    !Array.isArray(data.items) ||
    !Array.isArray(data.reopenHistory) ||
    !Array.isArray(data.exceptions)
  ) {
    return null;
  }
  const denominator = data.items.length;
  const stages: PaOutcomeStageDto[] = [];
  for (let index = 0; index < 4; index += 1) {
    const stage = readStage(data.stages[index], index, denominator);
    if (stage === null) return null;
    stages.push(stage);
  }
  const finalStage = stages[3];
  if (finalStage === undefined) return null;
  const finalResult = readFinalResult(data.finalResult);
  if (finalResult === null) return null;

  const items: PaOutcomeItemDto[] = [];
  const itemReopens = new Map<string, readonly number[]>();
  const expectedCounts: number[][] = [[0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0]];
  let acceptedCount = 0;
  let developmentDone = 0;
  let acceptancePassed = 0;
  let reopenedCount = 0;
  let anyItemBlocked = false;
  for (const raw of data.items) {
    const parsed = readItem(raw);
    if (parsed === null) return null;
    const { item, reopenAttempts } = parsed;
    if (itemReopens.has(item.id)) return null;
    itemReopens.set(item.id, reopenAttempts);
    items.push(item);
    if (item.accepted) acceptedCount += 1;
    if (item.developmentCounted) developmentDone += 1;
    if (item.acceptanceState === "passed") acceptancePassed += 1;
    if (item.acceptanceState === "reopened") reopenedCount += 1;
    if (item.blocked) anyItemBlocked = true;

    const acceptedStatus =
      item.developmentStatus === "unknown"
        ? "unknown"
        : item.accepted
          ? "valid"
          : "missing";
    const developmentStatus =
      item.developmentStatus === "unknown"
        ? "unknown"
        : item.developmentCounted
          ? "valid"
          : "missing";
    const finalStatus =
      item.acceptanceState === "passed"
        ? "valid"
        : item.blocked
          ? "unknown"
          : item.evidenceStatus;
    const statuses = [acceptedStatus, developmentStatus, item.evidenceStatus, finalStatus];
    statuses.forEach((status, stageIndex) => {
      const statusIndex = evidenceIndex(status);
      const row = expectedCounts[stageIndex];
      if (row !== undefined && statusIndex >= 0) row[statusIndex] = (row[statusIndex] ?? 0) + 1;
    });
  }
  if (
    stages[0]?.numerator !== acceptedCount ||
    stages[1]?.numerator !== developmentDone ||
    stages[2]?.numerator !== acceptancePassed ||
    stages[3]?.numerator !== acceptancePassed
  ) {
    return null;
  }
  for (let index = 0; index < 4; index += 1) {
    const stage = stages[index];
    const expected = expectedCounts[index];
    if (stage === undefined || expected === undefined) return null;
    if (
      JSON.stringify(countsToArray(stage.evidenceCounts)) !== JSON.stringify(expected)
    ) {
      return null;
    }
    const forceUnknown = index === 3 && (anyItemBlocked || data.exceptions.length > 0);
    const expectedStatus = forceUnknown ? "unknown" : worstStatus(expected);
    if (stage.evidenceStatus !== expectedStatus) return null;
  }

  if (
    finalResult.numerator !== stages[3].numerator ||
    finalResult.denominator !== denominator ||
    finalResult.verdict !== finalStage.verdict ||
    finalResult.verdictLabel !== finalStage.verdictLabel ||
    finalResult.changedAt !== finalStage.changedAt ||
    finalResult.reopenedCount !== reopenedCount
  ) {
    return null;
  }
  if (denominator === 0 && finalResult.changedAt !== null) return null;

  if (!isRecord(data.counts) || !hasExactKeys(data.counts, [
    "items",
    "accepted",
    "developmentDone",
    "acceptancePassed",
    "reopened",
  ])) {
    return null;
  }
  const counts = data.counts;
  if (
    counts.items !== denominator ||
    counts.accepted !== acceptedCount ||
    counts.developmentDone !== developmentDone ||
    counts.acceptancePassed !== acceptancePassed ||
    counts.reopened !== reopenedCount ||
    !isNonNegativeInteger(counts.items) ||
    !isNonNegativeInteger(counts.accepted) ||
    !isNonNegativeInteger(counts.developmentDone) ||
    !isNonNegativeInteger(counts.acceptancePassed) ||
    !isNonNegativeInteger(counts.reopened)
  ) {
    return null;
  }

  const historyTally = new Map<string, number>();
  const seenHistory = new Set<string>();
  for (const raw of data.reopenHistory) {
    const entry = readReopenHistoryEntry(raw);
    if (entry === null) return null;
    const attempts = itemReopens.get(entry.itemId);
    if (attempts === undefined || !attempts.includes(entry.attempt)) return null;
    const key = `${entry.itemId}:${entry.attempt}`;
    if (seenHistory.has(key)) return null;
    seenHistory.add(key);
    historyTally.set(entry.itemId, (historyTally.get(entry.itemId) ?? 0) + 1);
  }
  const totalReopens = [...itemReopens.values()].reduce((sum, attempts) => sum + attempts.length, 0);
  if (data.reopenHistory.length !== totalReopens) return null;
  for (const [itemId, attempts] of itemReopens) {
    if ((historyTally.get(itemId) ?? 0) !== attempts.length) return null;
  }

  const exceptions: PaOutcomeExceptionDto[] = [];
  for (const raw of data.exceptions) {
    const exception = readException(raw);
    if (exception === null) return null;
    exceptions.push(exception);
  }

  const computedBlocked =
    exceptions.length > 0 || items.length === 0 || anyItemBlocked;
  if (finalResult.blocked !== computedBlocked) return null;
  if (computedBlocked) {
    if (finalResult.verdict !== "unknown" || finalStage.evidenceStatus !== "unknown") return null;
  } else {
    if (denominator === 0) return null;
    const stagesComplete = stages.every((stage) => stage.numerator === denominator);
    if (finalResult.verdict === "passed") {
      if (
        !stagesComplete ||
        acceptancePassed !== denominator ||
        reopenedCount !== 0 ||
        finalResult.numerator !== denominator
      ) {
        return null;
      }
    } else if (finalResult.verdict === "reopened") {
      if (stagesComplete || reopenedCount === 0) return null;
    } else if (finalResult.verdict === "pending") {
      if (stagesComplete || reopenedCount !== 0) return null;
    } else {
      return null;
    }
  }

  return {
    schema: "pa-outcome-progress/v1",
    origin: data.origin,
    scopeProjectId: data.scopeProjectId,
    stages,
    finalResult,
    items,
    reopenHistory: data.reopenHistory as readonly PaOutcomeReopenHistoryEntryDto[],
    counts: {
      items: counts.items,
      accepted: counts.accepted,
      developmentDone: counts.developmentDone,
      acceptancePassed: counts.acceptancePassed,
      reopened: counts.reopened,
    } as PaOutcomeProgressCountsDto,
    exceptions,
  };
}

function originLabel(origin: PaOperatingOriginDto): string {
  switch (origin) {
    case "synthetic":
      return "合成数据";
    case "real":
      return "真实数据";
    case "mixed":
      return "合成与真实混合";
    default:
      return "来源未知";
  }
}

function OutcomeProgressContent({ view }: { readonly view: PaOutcomeProgressDto }) {
  return (
    <>
      <p className="hq-wb-muted" data-testid="pa-outcome-progress-note">
        四阶段相互独立：工单关闭不代表验收通过；缺证、失效、未测项仍保留在分母中，不计入分子。
      </p>
      <p className="hq-wb-muted" data-testid="pa-outcome-progress-origin">
        数据来源：{originLabel(view.origin)}（{view.origin}） · 项目作用域：
        {view.scopeProjectId ?? "全部"}
      </p>

      <div className="hq-view-cards" data-testid="pa-outcome-progress-stages">
        {view.stages.map((stage) => (
          <article
            key={stage.id}
            className="hq-wb-card"
            data-testid={`pa-outcome-progress-stage-${stage.id}`}
          >
            <h4 className="hq-wb-card-title">{stage.label}</h4>
            <p data-testid={`pa-outcome-progress-stage-${stage.id}-fraction`}>
              进度：{stage.numerator} / {stage.denominator}
            </p>
            <p data-testid={`pa-outcome-progress-stage-${stage.id}-evidence`}>
              证据状态：{stage.evidenceLabel}（{stage.evidenceStatus}）
            </p>
            <p className="hq-wb-muted" data-testid={`pa-outcome-progress-stage-${stage.id}-changed-at`}>
              变更时间：{stage.changedAt ?? "未知"}
            </p>
            {stage.verdict !== null && (
              <p data-testid={`pa-outcome-progress-stage-${stage.id}-verdict`}>
                结论：{stage.verdictLabel}（{stage.verdict}）
              </p>
            )}
            <p className="hq-wb-muted" data-testid={`pa-outcome-progress-stage-${stage.id}-counts`}>
              证据分布：
              {EVIDENCE_STATUSES.map(
                (status) => `${EVIDENCE_LABELS[status]} ${stage.evidenceCounts[status]}`,
              ).join(" · ")}
            </p>
          </article>
        ))}
      </div>

      <section className="hq-wb-card" data-testid="pa-outcome-progress-final">
        <h4 className="hq-wb-card-title">最终结果</h4>
        <p data-testid="pa-outcome-progress-final-verdict">
          {view.finalResult.verdictLabel}（{view.finalResult.verdict}） · 已验收通过{" "}
          {view.finalResult.numerator} / {view.finalResult.denominator}
        </p>
        <p className="hq-wb-muted" data-testid="pa-outcome-progress-final-meta">
          阻断：{view.finalResult.blocked ? "是" : "否"} · 已重新打开：
          {view.finalResult.reopenedCount} · 变更时间：
          {view.finalResult.changedAt ?? "未知"}
        </p>
      </section>

      <section className="hq-wb-card" data-testid="pa-outcome-progress-items">
        <h4 className="hq-wb-card-title">验收项（分子/分母与证据状态）</h4>
        {view.items.length === 0 ? (
          <p className="hq-wb-muted" data-testid="pa-outcome-progress-items-empty">
            暂无验收项（分母为 0，最终结果不判通过）。
          </p>
        ) : (
          <ul className="hq-view-list">
            {view.items.map((item) => (
              <li key={item.id} data-testid={`pa-outcome-progress-item-${item.id}`}>
                <strong>{item.title}</strong> · id={item.id} · workOrderId={item.workOrderId} ·
                projectId={item.projectId} · 负责人={item.owner ?? "未接手"} · 来源=
                {originLabel(item.origin)}
                <div data-testid={`pa-outcome-progress-item-${item.id}-accepted`}>
                  已接手：{item.accepted ? "是" : "否"} · acceptedAt={item.acceptedAt ?? "尚未接手"}
                </div>
                <div data-testid={`pa-outcome-progress-item-${item.id}-development`}>
                  开发进度：工单 {item.developmentStatus}
                  {item.developmentCounted ? "（计入开发完成）" : "（不计入开发完成）"}
                </div>
                <div data-testid={`pa-outcome-progress-item-${item.id}-acceptance`}>
                  验收进度：{item.acceptanceLabel}（{item.acceptanceState}） · 最新复验轮次=
                  {item.latestAttempt ?? "无"}
                </div>
                <div data-testid={`pa-outcome-progress-item-${item.id}-evidence`}>
                  证据状态：{item.evidenceLabel}（{item.evidenceStatus}） · 证据变更=
                  {item.evidenceChangedAt ?? "无"} · 项变更={item.changedAt}
                </div>
                {item.blocked && (
                  <div data-testid={`pa-outcome-progress-item-${item.id}-blocked`}>
                    该项因数据异常被阻断，保持待验收，不判通过。
                  </div>
                )}
                {item.acceptanceState === "reopened" && (
                  <div data-testid={`pa-outcome-progress-reopened-${item.id}`}>
                    已重新打开（复验失败待处理） · 重开次数={item.reopenCount} · 最近重开=
                    {item.lastReopenedAt ?? "未知"}
                  </div>
                )}
                {item.reopens.length > 0 && (
                  <ul data-testid={`pa-outcome-progress-reopens-${item.id}`}>
                    {item.reopens.map((reopen) => (
                      <li key={reopen.attempt}>
                        复验 attempt={reopen.attempt} 失败 · {reopen.verifiedAt}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="hq-wb-card" data-testid="pa-outcome-progress-reopen-history">
        <h4 className="hq-wb-card-title">重新打开历史</h4>
        {view.reopenHistory.length === 0 ? (
          <p className="hq-wb-muted" data-testid="pa-outcome-progress-reopen-history-empty">
            暂无复验失败重开记录。
          </p>
        ) : (
          <ul className="hq-view-list">
            {view.reopenHistory.map((entry) => (
              <li key={`${entry.itemId}:${entry.attempt}`}>
                {entry.itemId} · attempt={entry.attempt} · {entry.verifiedAt}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="hq-wb-card" data-testid="pa-outcome-progress-exceptions">
        <h4 className="hq-wb-card-title">数据异常</h4>
        {view.exceptions.length === 0 ? (
          <p className="hq-wb-muted" data-testid="pa-outcome-progress-exceptions-empty">
            无数据异常。
          </p>
        ) : (
          <ul className="hq-view-list">
            {view.exceptions.map((exception, index) => (
              <li key={`${exception.identity}:${index}`} data-testid={`pa-outcome-progress-exception-${index}`}>
                {exception.kind} · {exception.identity} · {exception.message}
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

function OutcomeProgressBody({
  state,
  onRetry,
}: {
  readonly state: ViewState<PaOutcomeProgressDto>;
  readonly onRetry?: () => void;
}) {
  if (state.status !== "ok") {
    return <StatePanel testId="pa-outcome-progress-state" state={state} onRetry={onRetry} />;
  }
  const view = readOutcomeProgress(state.data);
  if (view === null) {
    return (
      <div className="hq-view-error" data-testid="pa-outcome-progress-invalid">
        <p className="hq-wb-error-title">
          PA 按结果看进度数据格式不合法，已 fail-closed。
        </p>
        <p className="hq-wb-muted">
          不渲染部分或伪造进度；四阶段与验收项保持未知，等待重新读取。
        </p>
        {onRetry !== undefined && (
          <button
            type="button"
            className="hq-wb-btn"
            data-testid="pa-outcome-progress-invalid-retry"
            onClick={onRetry}
          >
            重试
          </button>
        )}
      </div>
    );
  }
  return <OutcomeProgressContent view={view} />;
}

export function OutcomeProgressCard({
  state,
  onRetry,
  testId = "pa-outcome-progress-card",
}: {
  readonly state: ViewState<PaOutcomeProgressDto>;
  readonly onRetry?: () => void;
  readonly testId?: string;
}) {
  return (
    <section className="hq-wb-card" data-testid={testId}>
      <h3 className="hq-wb-card-title">按结果看进度（KR1.5 B3）</h3>
      <OutcomeProgressBody state={state} onRetry={onRetry} />
    </section>
  );
}

export function OutcomeProgressView({
  state,
  onRetry,
}: {
  readonly state: ViewState<PaOutcomeProgressDto>;
  readonly onRetry?: () => void;
}) {
  return (
    <section className="hq-view" data-testid="pa-outcome-progress-view">
      <section className="hq-wb-card" data-testid="pa-outcome-progress-card">
        <h3 className="hq-wb-card-title">按结果看进度（KR1.5 B3）</h3>
        <OutcomeProgressBody state={state} onRetry={onRetry} />
      </section>
    </section>
  );
}

export default function OutcomeProgressSection() {
  const host = useHostConnection();
  const query = usePaOutcomeProgressQuery(host.connected);
  const state = gateOnHost(host.state, query);
  return <OutcomeProgressView state={state} onRetry={() => void query.refetch()} />;
}
