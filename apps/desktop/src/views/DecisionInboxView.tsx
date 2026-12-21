import { useState } from "react";
import { StatePanel } from "../components/StatePanel";
import type {
  PaDecisionInboxApprovalStateDto,
  PaDecisionInboxAcceptanceStateDto,
  PaDecisionInboxBucketDto,
  PaDecisionInboxDecisionDto,
  PaDecisionInboxDto,
  PaDecisionInboxExceptionKindDto,
  PaDecisionInboxItemDto,
  PaDecisionInboxMatchActionDto,
  PaDecisionInboxMatchDto,
  PaDecisionInboxMatchOutcomeDto,
  PaDecisionInboxOriginDto,
  PaDecisionInboxPriorityDto,
  PaDecisionInboxReachabilityDto,
  PaDecisionInboxRequestDto,
  PaDecisionInboxRiskDto,
  PaDecisionInboxSourceDto,
  PaDecisionInboxStateDto,
  PaDecisionInboxStatusDto,
} from "../ipc";
import { gateOnHost, type ViewState } from "./data/state";
import { useHostConnection, usePaDecisionInboxQuery } from "./hooks/useRegisteredSources";

const ORIGINS: readonly PaDecisionInboxOriginDto[] = ["synthetic", "real", "mixed", "unknown"];
const DECISION_SOURCES: readonly PaDecisionInboxSourceDto[] = [
  "user_explicit",
  "long_term_authorization",
  "supervisor_delegation",
  "rejection",
];
const ENVIRONMENTS = ["local", "production"] as const;
const RISKS: readonly PaDecisionInboxRiskDto[] = ["low", "medium", "high"];
const DECISION_STATUSES: readonly PaDecisionInboxStatusDto[] = [
  "active",
  "revoked",
  "expired",
  "rejected",
  "consumed",
];
const APPROVAL_STATES: readonly PaDecisionInboxApprovalStateDto[] = [
  "pending",
  "approved",
  "rejected",
];
const ACCEPTANCE_STATES: readonly PaDecisionInboxAcceptanceStateDto[] = [
  "pending",
  "accepted",
  "rejected",
];
const INBOX_SOURCES = ["orca", "personal_agent", "software_factory"] as const;
const INBOX_KINDS = [
  "approval_request",
  "blocker",
  "confirmation_request",
  "routine_request",
] as const;
const BUCKETS: readonly PaDecisionInboxBucketDto[] = [
  "must_user_decide",
  "await_user_confirmation",
  "autonomous",
];
const PRIORITIES: readonly PaDecisionInboxPriorityDto[] = ["high", "medium", "low"];
const REACHABILITIES: readonly PaDecisionInboxReachabilityDto[] = [
  "reachable",
  "unknown",
  "missing",
  "unreachable",
];
const INBOX_STATES: readonly PaDecisionInboxStateDto[] = [
  "pending",
  "unknown",
  "missing",
  "unreachable",
];
const MATCH_OUTCOMES: readonly PaDecisionInboxMatchOutcomeDto[] = [
  "reuse",
  "object_mismatch",
  "purpose_mismatch",
  "environment_mismatch",
  "scope_expanded",
  "permission_mismatch",
  "risk_exceeded",
  "condition_unmet",
  "not_approved",
  "revoked",
  "expired",
  "one_time_consumed",
  "rejected",
  "unknown",
];
const MATCH_ACTIONS: readonly PaDecisionInboxMatchActionDto[] = ["reuse", "ask_user", "block"];
const EXCEPTION_KINDS: readonly PaDecisionInboxExceptionKindDto[] = [
  "invalid_record",
  "duplicate_id",
  "duplicate_decision",
  "orphan_reference",
  "project_mismatch",
  "cross_project_record",
  "contradictory_record",
];

const BUCKET_LABELS: Readonly<Record<PaDecisionInboxBucketDto, string>> = {
  must_user_decide: "必须本人决定",
  await_user_confirmation: "待用户确认",
  autonomous: "常规可自行处理（不打扰本人）",
};

const PRIORITY_LABELS: Readonly<Record<PaDecisionInboxPriorityDto, string>> = {
  high: "高",
  medium: "中",
  low: "低",
};

const REACHABILITY_LABELS: Readonly<Record<PaDecisionInboxReachabilityDto, string>> = {
  reachable: "可达",
  unknown: "未知",
  missing: "缺失",
  unreachable: "不可达（失联）",
};

const STATE_LABELS: Readonly<Record<PaDecisionInboxStateDto, string>> = {
  pending: "待处理",
  unknown: "未知（待核对）",
  missing: "缺失",
  unreachable: "不可达（失联）",
};

const STATUS_LABELS: Readonly<Record<PaDecisionInboxStatusDto, string>> = {
  active: "生效中",
  revoked: "已撤回",
  expired: "已过期",
  rejected: "已拒绝",
  consumed: "已消耗",
};

const APPROVAL_LABELS: Readonly<Record<PaDecisionInboxApprovalStateDto, string>> = {
  pending: "待批准",
  approved: "已批准",
  rejected: "已拒绝",
};

const ACCEPTANCE_LABELS: Readonly<Record<PaDecisionInboxAcceptanceStateDto, string>> = {
  pending: "待验收",
  accepted: "已接受",
  rejected: "已拒绝",
};

const OUTCOME_LABELS: Readonly<Record<PaDecisionInboxMatchOutcomeDto, string>> = {
  reuse: "可沿用",
  object_mismatch: "对象不匹配",
  purpose_mismatch: "用途不匹配",
  environment_mismatch: "环境不匹配",
  scope_expanded: "范围扩大",
  permission_mismatch: "权限超出授权",
  risk_exceeded: "风险超出授权",
  condition_unmet: "条件未满足",
  not_approved: "尚未批准",
  revoked: "已撤回",
  expired: "已过期",
  one_time_consumed: "一次性许可已消耗",
  rejected: "已被拒绝",
  unknown: "未知（阻断）",
};

const ACTION_LABELS: Readonly<Record<PaDecisionInboxMatchActionDto, string>> = {
  reuse: "沿用决定",
  ask_user: "转问用户",
  block: "阻断",
};

const EXCEPTION_LABELS: Readonly<Record<PaDecisionInboxExceptionKindDto, string>> = {
  invalid_record: "记录非法",
  duplicate_id: "id 重复",
  duplicate_decision: "重复决定",
  orphan_reference: "孤儿引用",
  project_mismatch: "项目不匹配",
  cross_project_record: "跨项目记录",
  contradictory_record: "矛盾记录",
};

const ORIGIN_LABELS: Readonly<Record<PaDecisionInboxOriginDto, string>> = {
  synthetic: "合成数据",
  real: "真实数据",
  mixed: "合成与真实混合",
  unknown: "来源未知",
};

const ITEM_KEYS = [
  "id",
  "projectId",
  "source",
  "kind",
  "bucket",
  "title",
  "owner",
  "object",
  "purpose",
  "scope",
  "expiresAt",
  "conditions",
  "blocking",
  "blocked",
  "priority",
  "locator",
  "basis",
  "decisionId",
  "decisionStatus",
  "reachability",
  "state",
  "recordedAt",
  "changedAt",
  "synthetic",
] as const;
const DECISION_KEYS = [
  "id",
  "projectId",
  "source",
  "sourceKey",
  "object",
  "purpose",
  "scope",
  "environment",
  "permissions",
  "risk",
  "expiresAt",
  "conditions",
  "oneTime",
  "status",
  "approvalState",
  "acceptanceState",
  "createdAt",
  "updatedAt",
  "revokedAt",
  "consumedAt",
  "reason",
  "blocked",
  "synthetic",
] as const;
const REQUEST_KEYS = [
  "object",
  "purpose",
  "scope",
  "environment",
  "permissions",
  "risk",
  "conditionsSatisfied",
  "requestedAt",
] as const;
const MATCH_KEYS = [
  "requestId",
  "decisionId",
  "outcome",
  "reusable",
  "action",
  "reason",
  "request",
] as const;
const COUNT_KEYS = [
  "items",
  "mustUserDecide",
  "awaitUserConfirmation",
  "autonomous",
  "blocking",
  "blocked",
  "pending",
  "unknown",
  "missing",
  "unreachable",
  "high",
  "medium",
  "low",
  "decisions",
  "activeDecisions",
  "revokedDecisions",
  "expiredDecisions",
  "rejectedDecisions",
  "consumedDecisions",
  "matches",
  "reusableMatches",
  "askUserMatches",
  "blockedMatches",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 8192;
}

function isKey(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value);
}

function isUniqueKeyArray(value: unknown, allowEmpty: boolean): value is readonly string[] {
  if (!Array.isArray(value) || value.length > 64) return false;
  if (!allowEmpty && value.length === 0) return false;
  if (!value.every((entry) => isKey(entry))) return false;
  return new Set(value).size === value.length;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return (
    actual.length === keys.length &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(value, key))
  );
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isSafeLocator(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) return false;
  if (value.startsWith("synthetic://")) {
    const rest = value.slice("synthetic://".length);
    if (rest.length === 0 || rest.includes("..")) return false;
    return /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(rest);
  }
  if (value.includes("\\") || value.startsWith("/") || value.includes(":")) return false;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f) return false;
  }
  if (value.split("/").some((part) => part.length === 0 || part === "." || part === "..")) {
    return false;
  }
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value);
}

const TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/;

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

function parseStrictTimestampMillis(value: unknown): number | null {
  if (typeof value !== "string" || value.length > 64) return null;
  const match = TIMESTAMP_PATTERN.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] ?? "";
  const millis = fraction.length > 0 ? Number(fraction.padEnd(3, "0")) : 0;
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  let offsetMinutes = 0;
  if (match[8] !== "Z") {
    const offsetHour = Number(match[10]);
    const offsetMinute = Number(match[11]);
    if (offsetHour > 23 || offsetMinute > 59) return null;
    const sign = match[9] === "+" ? 1 : -1;
    offsetMinutes = sign * (offsetHour * 60 + offsetMinute);
  }
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, millis);
  return date.getTime() - offsetMinutes * 60_000;
}

function bucketForKind(kind: string): PaDecisionInboxBucketDto | null {
  switch (kind) {
    case "approval_request":
    case "blocker":
      return "must_user_decide";
    case "confirmation_request":
      return "await_user_confirmation";
    case "routine_request":
      return "autonomous";
    default:
      return null;
  }
}

function stateForReachability(reachability: PaDecisionInboxReachabilityDto): PaDecisionInboxStateDto {
  return reachability === "reachable" ? "pending" : reachability;
}

function readDecision(value: unknown): value is PaDecisionInboxDecisionDto {
  if (!isRecord(value) || !hasExactKeys(value, DECISION_KEYS)) return false;
  if (
    !isKey(value.id) ||
    !isKey(value.projectId) ||
    !isOneOf(value.source, DECISION_SOURCES) ||
    !isKey(value.sourceKey) ||
    !isKey(value.object) ||
    !isKey(value.purpose) ||
    !isUniqueKeyArray(value.scope, false) ||
    !isOneOf(value.environment, ENVIRONMENTS) ||
    !isUniqueKeyArray(value.permissions, false) ||
    !isOneOf(value.risk, RISKS) ||
    !(value.expiresAt === null || parseStrictTimestampMillis(value.expiresAt) !== null) ||
    !isUniqueKeyArray(value.conditions, true) ||
    typeof value.oneTime !== "boolean" ||
    !isOneOf(value.status, DECISION_STATUSES) ||
    !isOneOf(value.approvalState, APPROVAL_STATES) ||
    !isOneOf(value.acceptanceState, ACCEPTANCE_STATES) ||
    typeof value.synthetic !== "boolean"
  ) {
    return false;
  }
  const createdMs = parseStrictTimestampMillis(value.createdAt);
  const updatedMs = parseStrictTimestampMillis(value.updatedAt);
  const expiresMs =
    value.expiresAt === null ? null : parseStrictTimestampMillis(value.expiresAt);
  const revokedMs =
    value.revokedAt === null ? null : parseStrictTimestampMillis(value.revokedAt);
  const consumedMs =
    value.consumedAt === null ? null : parseStrictTimestampMillis(value.consumedAt);
  if (createdMs === null || updatedMs === null || updatedMs < createdMs) return false;
  if (value.expiresAt !== null && expiresMs === null) return false;
  if (value.revokedAt !== null && revokedMs === null) return false;
  if (value.consumedAt !== null && consumedMs === null) return false;
  if (value.reason !== null && !isNonEmptyString(value.reason)) return false;

  const status = value.status;
  const approval = value.approvalState;
  const acceptance = value.acceptanceState;
  if ((value.source === "rejection") !== (status === "rejected")) return false;
  if ((approval === "rejected") !== (status === "rejected")) return false;
  if (acceptance !== "pending" && approval !== "approved") return false;
  if (status === "rejected") {
    if (acceptance !== "pending" || revokedMs !== null || consumedMs !== null) return false;
    if (value.reason === null) return false;
  }
  if (status !== "revoked" && revokedMs !== null) return false;
  if (status === "revoked") {
    if (revokedMs === null || revokedMs < createdMs || revokedMs > updatedMs) return false;
    if (consumedMs !== null) return false;
    if (value.reason === null) return false;
  }
  if (status !== "consumed" && consumedMs !== null) return false;
  if (status === "consumed") {
    if (value.oneTime !== true) return false;
    if (consumedMs === null || consumedMs < createdMs || consumedMs > updatedMs) return false;
    if (approval !== "approved") return false;
    if (revokedMs !== null) return false;
  }
  if (status === "expired") {
    if (expiresMs === null) return false;
    if (updatedMs < expiresMs) return false;
    if (revokedMs !== null || consumedMs !== null) return false;
    if (approval === "rejected") return false;
  }
  if (status === "active") {
    if (revokedMs !== null || consumedMs !== null) return false;
    if (expiresMs !== null && updatedMs >= expiresMs) return false;
  }
  if (status === "revoked" && approval === "rejected") return false;
  if (status === "consumed" && value.source === "rejection") return false;
  return true;
}

function readRequest(value: unknown): value is PaDecisionInboxRequestDto {
  if (!isRecord(value) || !hasExactKeys(value, REQUEST_KEYS)) return false;
  return (
    isKey(value.object) &&
    isKey(value.purpose) &&
    isUniqueKeyArray(value.scope, false) &&
    isOneOf(value.environment, ENVIRONMENTS) &&
    isUniqueKeyArray(value.permissions, false) &&
    isOneOf(value.risk, RISKS) &&
    isUniqueKeyArray(value.conditionsSatisfied, true) &&
    parseStrictTimestampMillis(value.requestedAt) !== null
  );
}

const RISK_RANK: Readonly<Record<PaDecisionInboxRiskDto, number>> = { low: 1, medium: 2, high: 3 };

function expectedOutcome(
  decision: PaDecisionInboxDecisionDto,
  request: PaDecisionInboxRequestDto,
): PaDecisionInboxMatchOutcomeDto {
  const requestedAtMs = parseStrictTimestampMillis(request.requestedAt) as number;
  if (decision.blocked) return "unknown";
  if (decision.source === "rejection" || decision.status === "rejected") return "rejected";
  if (decision.status === "revoked") return "revoked";
  if (decision.status === "consumed" || (decision.oneTime && decision.consumedAt !== null)) {
    return "one_time_consumed";
  }
  if (decision.status === "expired") return "expired";
  if (decision.expiresAt !== null) {
    const expiresAtMs = parseStrictTimestampMillis(decision.expiresAt);
    if (expiresAtMs === null) return "unknown";
    if (requestedAtMs >= expiresAtMs) return "expired";
  }
  if (decision.approvalState !== "approved") return "not_approved";
  if (decision.object !== request.object) return "object_mismatch";
  if (decision.purpose !== request.purpose) return "purpose_mismatch";
  if (decision.environment !== request.environment) return "environment_mismatch";
  for (const scopeItem of request.scope) {
    if (!decision.scope.includes(scopeItem)) return "scope_expanded";
  }
  for (const permission of request.permissions) {
    if (!decision.permissions.includes(permission)) return "permission_mismatch";
  }
  if (RISK_RANK[request.risk] > RISK_RANK[decision.risk]) return "risk_exceeded";
  for (const condition of decision.conditions) {
    if (!request.conditionsSatisfied.includes(condition)) return "condition_unmet";
  }
  return "reuse";
}

function readMatch(
  value: unknown,
  decisionsById: ReadonlyMap<string, PaDecisionInboxDecisionDto>,
  scopeProjectId: string | null,
): value is PaDecisionInboxMatchDto {
  if (!isRecord(value) || !hasExactKeys(value, MATCH_KEYS)) return false;
  if (
    !isKey(value.requestId) ||
    !isKey(value.decisionId) ||
    !isOneOf(value.outcome, MATCH_OUTCOMES) ||
    typeof value.reusable !== "boolean" ||
    !isOneOf(value.action, MATCH_ACTIONS) ||
    !isNonEmptyString(value.reason) ||
    !readRequest(value.request)
  ) {
    return false;
  }
  const decision = decisionsById.get(value.decisionId);
  if (decision === undefined) return false;
  if (scopeProjectId !== null && decision.projectId !== scopeProjectId) return false;
  const outcome = expectedOutcome(decision, value.request);
  if (value.outcome !== outcome) return false;
  if (value.reusable !== (outcome === "reuse")) return false;
  const action = outcome === "reuse" ? "reuse" : outcome === "unknown" ? "block" : "ask_user";
  return value.action === action;
}

function readItem(
  value: unknown,
  decisionsById: ReadonlyMap<string, PaDecisionInboxDecisionDto>,
  scopeProjectId: string | null,
): value is PaDecisionInboxItemDto {
  if (!isRecord(value) || !hasExactKeys(value, ITEM_KEYS)) return false;
  if (
    !isKey(value.id) ||
    !isKey(value.projectId) ||
    !isOneOf(value.source, INBOX_SOURCES) ||
    !isOneOf(value.kind, INBOX_KINDS) ||
    !isNonEmptyString(value.title) ||
    !isKey(value.owner) ||
    !isKey(value.object) ||
    !isKey(value.purpose) ||
    !isUniqueKeyArray(value.scope, false) ||
    !(value.expiresAt === null || parseStrictTimestampMillis(value.expiresAt) !== null) ||
    !isUniqueKeyArray(value.conditions, true) ||
    typeof value.blocking !== "boolean" ||
    typeof value.blocked !== "boolean" ||
    !isOneOf(value.priority, PRIORITIES) ||
    !isSafeLocator(value.locator) ||
    !(value.basis === null || isNonEmptyString(value.basis)) ||
    !(value.decisionId === null || isKey(value.decisionId)) ||
    !(
      value.decisionStatus === null ||
      value.decisionStatus === "unknown" ||
      isOneOf(value.decisionStatus, DECISION_STATUSES)
    ) ||
    !isOneOf(value.reachability, REACHABILITIES) ||
    !isOneOf(value.state, INBOX_STATES) ||
    typeof value.synthetic !== "boolean"
  ) {
    return false;
  }
  if (scopeProjectId !== null && value.projectId !== scopeProjectId) return false;
  const recordedMs = parseStrictTimestampMillis(value.recordedAt);
  const changedMs = parseStrictTimestampMillis(value.changedAt);
  if (recordedMs === null || changedMs === null || changedMs < recordedMs) return false;
  if (value.bucket !== bucketForKind(value.kind)) return false;
  if (value.state !== stateForReachability(value.reachability)) return false;

  if (value.decisionId === null) {
    if (value.decisionStatus !== null) return false;
  } else {
    if (value.decisionStatus === null) return false;
    const linked = decisionsById.get(value.decisionId);
    if (
      linked !== undefined &&
      linked.projectId === value.projectId &&
      !linked.blocked
    ) {
      if (value.decisionStatus !== linked.status) return false;
    } else if (value.decisionStatus !== "unknown") {
      return false;
    }
  }
  const expectedBlocked =
    value.blocking ||
    value.state !== "pending" ||
    (value.decisionId !== null && value.decisionStatus !== "active");
  return value.blocked === expectedBlocked;
}

function readDecisionInbox(data: unknown): PaDecisionInboxDto | null {
  if (!isRecord(data)) return null;
  if (
    !hasExactKeys(data, [
      "schema",
      "origin",
      "scopeProjectId",
      "items",
      "decisions",
      "matches",
      "counts",
      "exceptions",
    ]) ||
    data.schema !== "pa-decision-inbox/v1" ||
    !isOneOf(data.origin, ORIGINS) ||
    !(data.scopeProjectId === null || isKey(data.scopeProjectId)) ||
    !Array.isArray(data.items) ||
    !Array.isArray(data.decisions) ||
    !Array.isArray(data.matches) ||
    !isRecord(data.counts) ||
    !Array.isArray(data.exceptions)
  ) {
    return null;
  }
  const scopeProjectId = data.scopeProjectId as string | null;
  const decisionsById = new Map<string, PaDecisionInboxDecisionDto>();
  const seenSourceKeys = new Set<string>();
  const statusCounts: Record<PaDecisionInboxStatusDto, number> = {
    active: 0,
    revoked: 0,
    expired: 0,
    rejected: 0,
    consumed: 0,
  };
  for (const candidate of data.decisions) {
    if (!readDecision(candidate)) return null;
    if (decisionsById.has(candidate.id)) return null;
    if (scopeProjectId !== null && candidate.projectId !== scopeProjectId) return null;
    const sourceKey = `${candidate.source}\u0000${candidate.sourceKey}`;
    if (seenSourceKeys.has(sourceKey)) return null;
    seenSourceKeys.add(sourceKey);
    statusCounts[candidate.status] += 1;
    decisionsById.set(candidate.id, candidate);
  }

  const seenItemIds = new Set<string>();
  for (const candidate of data.items) {
    if (!readItem(candidate, decisionsById, scopeProjectId)) return null;
    if (seenItemIds.has(candidate.id)) return null;
    seenItemIds.add(candidate.id);
  }
  const items = data.items as readonly PaDecisionInboxItemDto[];
  const decisions = data.decisions as readonly PaDecisionInboxDecisionDto[];

  const seenRequestIds = new Set<string>();
  for (const candidate of data.matches) {
    if (!readMatch(candidate, decisionsById, scopeProjectId)) return null;
    if (seenRequestIds.has(candidate.requestId)) return null;
    seenRequestIds.add(candidate.requestId);
  }
  const matches = data.matches as readonly PaDecisionInboxMatchDto[];

  const countsRaw = data.counts;
  if (!hasExactKeys(countsRaw, COUNT_KEYS)) return null;
  if (!COUNT_KEYS.every((key) => isNonNegativeInteger(countsRaw[key]))) return null;
  const counts = countsRaw as Record<(typeof COUNT_KEYS)[number], number>;
  const count = (predicate: (item: PaDecisionInboxItemDto) => boolean) =>
    items.reduce((total, item) => total + (predicate(item) ? 1 : 0), 0);
  const expectedCounts: readonly (readonly [string, number])[] = [
    ["items", items.length],
    ["mustUserDecide", count((item) => item.bucket === "must_user_decide")],
    ["awaitUserConfirmation", count((item) => item.bucket === "await_user_confirmation")],
    ["autonomous", count((item) => item.bucket === "autonomous")],
    ["blocking", count((item) => item.blocking)],
    ["blocked", count((item) => item.blocked)],
    ["pending", count((item) => item.state === "pending")],
    ["unknown", count((item) => item.state === "unknown")],
    ["missing", count((item) => item.state === "missing")],
    ["unreachable", count((item) => item.state === "unreachable")],
    ["high", count((item) => item.priority === "high")],
    ["medium", count((item) => item.priority === "medium")],
    ["low", count((item) => item.priority === "low")],
    ["decisions", decisions.length],
    ["activeDecisions", statusCounts.active],
    ["revokedDecisions", statusCounts.revoked],
    ["expiredDecisions", statusCounts.expired],
    ["rejectedDecisions", statusCounts.rejected],
    ["consumedDecisions", statusCounts.consumed],
    ["matches", matches.length],
    ["reusableMatches", matches.filter((match) => match.reusable).length],
    ["askUserMatches", matches.filter((match) => match.action === "ask_user").length],
    ["blockedMatches", matches.filter((match) => match.action === "block").length],
  ];
  if (!expectedCounts.every(([key, value]) => counts[key as keyof typeof counts] === value)) {
    return null;
  }

  for (const candidate of data.exceptions) {
    if (
      !isRecord(candidate) ||
      !hasExactKeys(candidate, ["kind", "identity", "message"]) ||
      !isOneOf(candidate.kind, EXCEPTION_KINDS) ||
      !isNonEmptyString(candidate.identity) ||
      !isNonEmptyString(candidate.message)
    ) {
      return null;
    }
  }
  const hasOriginData = items.length > 0 || decisions.length > 0 || matches.length > 0;
  if (hasOriginData === (data.origin === "unknown")) return null;
  return data as unknown as PaDecisionInboxDto;
}

function ItemCard({ item }: { readonly item: PaDecisionInboxItemDto }) {
  const [basisOpen, setBasisOpen] = useState(false);
  return (
    <article className="hq-wb-card" data-testid={`pa-decision-inbox-item-${item.id}`}>
      <h4 className="hq-wb-card-title">
        {item.title}{" "}
        <span data-testid={`pa-decision-inbox-item-state-${item.id}`}>
          {STATE_LABELS[item.state]}
        </span>
      </h4>
      <p className="hq-wb-muted">
        id={item.id} · 来源={item.source} · 类型={item.kind} · 项目={item.projectId}
      </p>
      <p className="hq-wb-muted">
        负责人={item.owner} · 对象={item.object} · 用途={item.purpose} · 范围=
        {item.scope.join(", ")}
      </p>
      <p className="hq-wb-muted">
        到期时间={item.expiresAt ?? "无"} · 条件=
        {item.conditions.length > 0 ? item.conditions.join(", ") : "无"} · 优先级=
        {PRIORITY_LABELS[item.priority]}（{item.priority}）
      </p>
      <p className="hq-wb-muted">
        阻断性={item.blocking ? "阻塞" : "非阻塞"} · 当前阻断=
        {item.blocked ? "是（fail-closed）" : "否"} · 可达性=
        {REACHABILITY_LABELS[item.reachability]}（{item.reachability}）
      </p>
      <p className="hq-wb-muted">
        安全定位（纯文本，不渲染链接）=
        <code data-testid={`pa-decision-inbox-locator-${item.id}`}>{item.locator}</code>
      </p>
      <p className="hq-wb-muted">
        关联决定={item.decisionId ?? "无"} · 决定状态=
        {item.decisionStatus === null
          ? "无"
          : item.decisionStatus === "unknown"
            ? "未知（待核对）"
            : `${STATUS_LABELS[item.decisionStatus]}（${item.decisionStatus}）`}
      </p>
      <p className="hq-wb-muted">
        记录时间={item.recordedAt} · 变更时间={item.changedAt} · 数据来源=
        {item.synthetic ? "合成" : "真实"}
      </p>
      <button
        type="button"
        className="hq-wb-btn"
        data-testid={`pa-decision-inbox-basis-toggle-${item.id}`}
        aria-expanded={basisOpen}
        onClick={() => setBasisOpen((open) => !open)}
      >
        {basisOpen ? "收起决定依据" : "查看决定依据"}
      </button>
      {basisOpen && (
        <div className="hq-view-banner" data-testid={`pa-decision-inbox-basis-${item.id}`}>
          <p className="hq-wb-card-title">决定依据（只读）</p>
          <p>{item.basis ?? "无决定依据（未知，不得视为已授权）。"}</p>
        </div>
      )}
    </article>
  );
}

function DecisionCard({ decision }: { readonly decision: PaDecisionInboxDecisionDto }) {
  const { id } = decision;
  return (
    <article className="hq-wb-card" data-testid={`pa-decision-inbox-decision-${id}`}>
      <h4 className="hq-wb-card-title">
        决定 {id}{" "}
        <span data-testid={`pa-decision-inbox-decision-status-${id}`}>
          {STATUS_LABELS[decision.status]}（{decision.status}）
        </span>
      </h4>
      <p className="hq-wb-muted">
        项目={decision.projectId} · 来源={decision.source} · sourceKey={decision.sourceKey} ·
        合成={decision.synthetic ? "是" : "否"}
      </p>
      <p className="hq-wb-muted">
        对象={decision.object} · 用途={decision.purpose} · 范围={decision.scope.join(", ")} ·
        环境={decision.environment} · 权限={decision.permissions.join(", ")} · 风险=
        {decision.risk}
      </p>
      <p className="hq-wb-muted">
        到期时间={decision.expiresAt ?? "无"} · 条件=
        {decision.conditions.length > 0 ? decision.conditions.join(", ") : "无"} · 一次性=
        {decision.oneTime ? "是" : "否"}
      </p>
      <p className="hq-wb-muted">
        批准状态（独立）=
        <span data-testid={`pa-decision-inbox-decision-approval-${id}`}>
          {APPROVAL_LABELS[decision.approvalState]}（{decision.approvalState}）
        </span>{" "}
        · 验收状态（独立）=
        <span data-testid={`pa-decision-inbox-decision-acceptance-${id}`}>
          {ACCEPTANCE_LABELS[decision.acceptanceState]}（{decision.acceptanceState}）
        </span>
      </p>
      <p className="hq-wb-muted">
        创建={decision.createdAt} · 更新={decision.updatedAt} · 撤回时间=
        {decision.revokedAt ?? "无"} · 消耗时间={decision.consumedAt ?? "无"} · 原因=
        {decision.reason ?? "无"}
      </p>
      <p className="hq-wb-muted">
        记录阻断=
        {decision.blocked ? "是（矛盾/未知，禁止沿用）" : "否"}
      </p>
    </article>
  );
}

function MatchCard({ match }: { readonly match: PaDecisionInboxMatchDto }) {
  return (
    <li data-testid={`pa-decision-inbox-match-${match.requestId}`}>
      <p>
        请求 {match.requestId} → 决定 {match.decisionId} · 命中结果=
        {OUTCOME_LABELS[match.outcome]}（{match.outcome}） · 可沿用=
        {match.reusable ? "是" : "否"} · 动作={ACTION_LABELS[match.action]}（{match.action}）
      </p>
      <p className="hq-wb-muted">{match.reason}</p>
      <p className="hq-wb-muted">
        请求对象={match.request.object} · 用途={match.request.purpose} · 范围=
        {match.request.scope.join(", ")} · 环境={match.request.environment} · 权限=
        {match.request.permissions.join(", ")} · 风险={match.request.risk} · 已满足条件=
        {match.request.conditionsSatisfied.length > 0
          ? match.request.conditionsSatisfied.join(", ")
          : "无"}{" "}
        · 请求时间={match.request.requestedAt}
      </p>
    </li>
  );
}

export function DecisionInboxView({
  state,
  onRetry,
}: {
  readonly state: ViewState<PaDecisionInboxDto>;
  readonly onRetry?: () => void;
}) {
  if (state.status !== "ok") {
    return (
      <section className="hq-view" data-testid="pa-decision-inbox-view">
        <section className="hq-wb-card" data-testid="pa-decision-inbox-card">
          <h3 className="hq-wb-card-title">决策收件箱（KR1.7 D1 / D2）</h3>
          <StatePanel testId="pa-decision-inbox-state" state={state} onRetry={onRetry} />
        </section>
      </section>
    );
  }
  const view = readDecisionInbox(state.data);
  if (view === null) {
    return (
      <section className="hq-view" data-testid="pa-decision-inbox-view">
        <section className="hq-wb-card" data-testid="pa-decision-inbox-card">
          <h3 className="hq-wb-card-title">决策收件箱（KR1.7 D1 / D2）</h3>
          <div className="hq-view-error" data-testid="pa-decision-inbox-invalid">
            <p className="hq-wb-error-title">PA 决策收件箱数据格式不合法，已 fail-closed。</p>
            <p className="hq-wb-muted">
              不渲染部分条目或伪造的授权决定；所有决定保持未知，等待重新读取。
            </p>
            {onRetry !== undefined && (
              <button
                type="button"
                className="hq-wb-btn"
                data-testid="pa-decision-inbox-invalid-retry"
                onClick={onRetry}
              >
                重试
              </button>
            )}
          </div>
        </section>
      </section>
    );
  }

  const grouped = (bucket: PaDecisionInboxBucketDto) =>
    view.items.filter((item) => item.bucket === bucket);

  return (
    <section className="hq-view" data-testid="pa-decision-inbox-view">
      <section className="hq-wb-card" data-testid="pa-decision-inbox-card">
        <h3 className="hq-wb-card-title">决策收件箱（KR1.7 D1 / D2）</h3>
        <p className="hq-wb-muted" data-testid="pa-decision-inbox-note">
          只读统一收件箱：常规请求分流到“常规可自行处理”，不打扰本人；缺失、失联、不可达或未知条目一律
          fail-closed 标记为阻断；决定可撤回、可消耗、可过期，历史记录只追加不覆盖。
        </p>
        <p className="hq-wb-muted" data-testid="pa-decision-inbox-origin">
          数据来源：{ORIGIN_LABELS[view.origin]}（{view.origin}） · 项目范围=
          {view.scopeProjectId ?? "全部"}
        </p>
        <dl className="hq-wb-kv" data-testid="pa-decision-inbox-counts">
          {COUNT_KEYS.map((key) => (
            <div key={key}>
              <dt>{key}</dt>
              <dd data-testid={`pa-decision-inbox-count-${key}`}>{view.counts[key]}</dd>
            </div>
          ))}
        </dl>
        <p className="hq-wb-muted" data-testid="pa-decision-inbox-counts-summary">
          条目 {view.counts.items} · 必须本人决定 {view.counts.mustUserDecide} · 待用户确认{" "}
          {view.counts.awaitUserConfirmation} · 常规可自行处理 {view.counts.autonomous} · 阻断{" "}
          {view.counts.blocked}
        </p>
      </section>

      {view.items.length === 0 ? (
        <section className="hq-wb-card" data-testid="pa-decision-inbox-empty">
          <h3 className="hq-wb-card-title">待处理事项</h3>
          <p className="hq-wb-muted">
            当前没有待本人判断事项；空态不代表已批准任何决定，历史决定仍见下方决定记录。
          </p>
        </section>
      ) : (
        BUCKETS.map((bucket) => {
          const entries = grouped(bucket);
          return (
            <section
              key={bucket}
              className="hq-wb-card"
              data-testid={`pa-decision-inbox-group-${bucket}`}
            >
              <h3 className="hq-wb-card-title">
                {BUCKET_LABELS[bucket]}（{bucket}） · {entries.length} 项
              </h3>
              {entries.length === 0 ? (
                <p
                  className="hq-wb-muted"
                  data-testid={`pa-decision-inbox-group-empty-${bucket}`}
                >
                  本组暂无事项。
                </p>
              ) : (
                entries.map((item) => <ItemCard key={item.id} item={item} />)
              )}
            </section>
          );
        })
      )}

      <section className="hq-wb-card" data-testid="pa-decision-inbox-decisions">
        <h3 className="hq-wb-card-title">决定记录（append-only，可撤回/可消耗/可过期）</h3>
        {view.decisions.length === 0 ? (
          <p className="hq-wb-muted" data-testid="pa-decision-inbox-decisions-empty">
            暂无决定记录。
          </p>
        ) : (
          view.decisions.map((decision) => (
            <DecisionCard key={decision.id} decision={decision} />
          ))
        )}
      </section>

      <section className="hq-wb-card" data-testid="pa-decision-inbox-matches">
        <h3 className="hq-wb-card-title">决定命中核对（不扩大授权）</h3>
        {view.matches.length === 0 ? (
          <p className="hq-wb-muted" data-testid="pa-decision-inbox-matches-empty">
            暂无命中核对记录。
          </p>
        ) : (
          <ul className="hq-view-list">
            {view.matches.map((match) => (
              <MatchCard key={match.requestId} match={match} />
            ))}
          </ul>
        )}
      </section>

      <section className="hq-wb-card" data-testid="pa-decision-inbox-exceptions">
        <h3 className="hq-wb-card-title">数据异常（已忽略并留痕，不静默丢弃）</h3>
        {view.exceptions.length === 0 ? (
          <p className="hq-wb-muted" data-testid="pa-decision-inbox-exceptions-empty">
            无数据异常。
          </p>
        ) : (
          <ul className="hq-view-list">
            {view.exceptions.map((exception, index) => (
              <li
                key={`${exception.identity}-${index}`}
                data-testid={`pa-decision-inbox-exception-${index}`}
              >
                {EXCEPTION_LABELS[exception.kind]}（{exception.kind}） · {exception.identity} ·{" "}
                {exception.message}
              </li>
            ))}
          </ul>
        )}
      </section>
    </section>
  );
}

export default function DecisionInboxSection() {
  const host = useHostConnection();
  const query = usePaDecisionInboxQuery(host.connected);
  const state = gateOnHost(host.state, query);
  return <DecisionInboxView state={state} onRetry={() => void query.refetch()} />;
}
