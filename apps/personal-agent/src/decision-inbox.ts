/**
 * KR1.7 D1 + D2: read-only decision inbox and traceable/revocable decisions.
 *
 * Pure derivation: no clock, no I/O, no network. All "now"/expiry checks use the
 * explicit timestamps carried by records or synthetic requests. Timestamp
 * parsing is stricter than the store's legacy helper: invalid calendar dates
 * (e.g. 2026-02-30) and out-of-range offsets are rejected.
 */

export const DECISION_INBOX_SCHEMA = "pa-decision-inbox/v1" as const;

export const DECISION_ORIGINS = ["synthetic", "real", "mixed", "unknown"] as const;
export const DECISION_SOURCES = [
  "user_explicit",
  "long_term_authorization",
  "supervisor_delegation",
  "rejection",
] as const;
export const DECISION_ENVIRONMENTS = ["local", "production"] as const;
export const DECISION_RISKS = ["low", "medium", "high"] as const;
export const DECISION_STATUSES = ["active", "revoked", "expired", "rejected", "consumed"] as const;
export const APPROVAL_STATES = ["pending", "approved", "rejected"] as const;
export const ACCEPTANCE_STATES = ["pending", "accepted", "rejected"] as const;

export const INBOX_SOURCES = ["orca", "personal_agent", "software_factory"] as const;
export const INBOX_KINDS = [
  "approval_request",
  "blocker",
  "confirmation_request",
  "routine_request",
] as const;
export const INBOX_BUCKETS = [
  "must_user_decide",
  "await_user_confirmation",
  "autonomous",
] as const;
export const INBOX_PRIORITIES = ["high", "medium", "low"] as const;
export const INBOX_REACHABILITY = ["reachable", "unknown", "missing", "unreachable"] as const;
export const INBOX_STATES = ["pending", "unknown", "missing", "unreachable"] as const;

export const MATCH_OUTCOMES = [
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
] as const;
export const MATCH_ACTIONS = ["reuse", "ask_user", "block"] as const;

export const DECISION_EXCEPTION_KINDS = [
  "invalid_record",
  "duplicate_id",
  "duplicate_decision",
  "orphan_reference",
  "project_mismatch",
  "cross_project_record",
  "contradictory_record",
] as const;

export type DecisionOrigin = (typeof DECISION_ORIGINS)[number];
export type DecisionSource = (typeof DECISION_SOURCES)[number];
export type DecisionEnvironment = (typeof DECISION_ENVIRONMENTS)[number];
export type DecisionRisk = (typeof DECISION_RISKS)[number];
export type DecisionStatus = (typeof DECISION_STATUSES)[number];
export type ApprovalState = (typeof APPROVAL_STATES)[number];
export type AcceptanceState = (typeof ACCEPTANCE_STATES)[number];
export type InboxSource = (typeof INBOX_SOURCES)[number];
export type InboxKind = (typeof INBOX_KINDS)[number];
export type InboxBucket = (typeof INBOX_BUCKETS)[number];
export type InboxPriority = (typeof INBOX_PRIORITIES)[number];
export type InboxReachability = (typeof INBOX_REACHABILITY)[number];
export type InboxState = (typeof INBOX_STATES)[number];
export type MatchOutcome = (typeof MATCH_OUTCOMES)[number];
export type MatchAction = (typeof MATCH_ACTIONS)[number];
export type DecisionExceptionKind = (typeof DECISION_EXCEPTION_KINDS)[number];

export type DecisionRecord = {
  id: string;
  projectId: string;
  source: DecisionSource;
  sourceKey: string;
  object: string;
  purpose: string;
  scope: string[];
  environment: DecisionEnvironment;
  permissions: string[];
  risk: DecisionRisk;
  expiresAt: string | null;
  conditions: string[];
  oneTime: boolean;
  status: DecisionStatus;
  approvalState: ApprovalState;
  acceptanceState: AcceptanceState;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
  consumedAt: string | null;
  reason: string | null;
  synthetic: boolean;
};

export type DecisionRevocationRecord = {
  id: string;
  decisionId: string;
  revokedAt: string;
  reason: string;
  synthetic: boolean;
};

export type DecisionConsumptionRecord = {
  id: string;
  decisionId: string;
  consumedAt: string;
  synthetic: boolean;
};

export type DecisionExpiryRecord = {
  id: string;
  decisionId: string;
  expiredAt: string;
  synthetic: boolean;
};

export type DecisionRequestContext = {
  object: string;
  purpose: string;
  scope: string[];
  environment: DecisionEnvironment;
  permissions: string[];
  risk: DecisionRisk;
  conditionsSatisfied: string[];
  requestedAt: string;
};

export type DecisionRequestRecord = DecisionRequestContext & {
  id: string;
  projectId: string;
  decisionId: string;
  synthetic: boolean;
};

export type InboxItemRecord = {
  id: string;
  projectId: string;
  source: InboxSource;
  kind: InboxKind;
  title: string;
  owner: string;
  object: string;
  purpose: string;
  scope: string[];
  expiresAt: string | null;
  conditions: string[];
  blocking: boolean;
  priority: InboxPriority;
  locator: string;
  basis: string | null;
  decisionId: string | null;
  reachability: InboxReachability;
  recordedAt: string;
  changedAt: string;
  synthetic: boolean;
};

export type DecisionView = DecisionRecord & { blocked: boolean };

export type InboxItemView = InboxItemRecord & {
  bucket: InboxBucket;
  state: InboxState;
  blocked: boolean;
  decisionStatus: DecisionStatus | "unknown" | null;
};

export type DecisionMatchView = {
  requestId: string;
  decisionId: string;
  outcome: MatchOutcome;
  reusable: boolean;
  action: MatchAction;
  reason: string;
  request: DecisionRequestContext;
};

export type DecisionInboxCounts = {
  items: number;
  mustUserDecide: number;
  awaitUserConfirmation: number;
  autonomous: number;
  blocking: number;
  blocked: number;
  pending: number;
  unknown: number;
  missing: number;
  unreachable: number;
  high: number;
  medium: number;
  low: number;
  decisions: number;
  activeDecisions: number;
  revokedDecisions: number;
  expiredDecisions: number;
  rejectedDecisions: number;
  consumedDecisions: number;
  matches: number;
  reusableMatches: number;
  askUserMatches: number;
  blockedMatches: number;
};

export type DecisionException = {
  kind: DecisionExceptionKind;
  identity: string;
  message: string;
};

export type DecisionInboxView = {
  schema: typeof DECISION_INBOX_SCHEMA;
  origin: DecisionOrigin;
  scopeProjectId: string | null;
  items: InboxItemView[];
  decisions: DecisionView[];
  matches: DecisionMatchView[];
  counts: DecisionInboxCounts;
  exceptions: DecisionException[];
};

export type DecisionInboxInputs = {
  decisions?: readonly unknown[];
  revocations?: readonly unknown[];
  consumptions?: readonly unknown[];
  expiries?: readonly unknown[];
  inboxItems?: readonly unknown[];
  requests?: readonly unknown[];
};

export type DecisionInboxOptions = {
  scopeProjectId?: string | null;
};

export type DecisionMatchEvaluation = {
  outcome: MatchOutcome;
  reusable: boolean;
  action: MatchAction;
  reason: string;
};

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

const DECISION_RECORD_KEYS = [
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
  "synthetic",
] as const;
const REVOCATION_KEYS = ["id", "decisionId", "revokedAt", "reason", "synthetic"] as const;
const CONSUMPTION_KEYS = ["id", "decisionId", "consumedAt", "synthetic"] as const;
const EXPIRY_KEYS = ["id", "decisionId", "expiredAt", "synthetic"] as const;
const REQUEST_CONTEXT_KEYS = [
  "object",
  "purpose",
  "scope",
  "environment",
  "permissions",
  "risk",
  "conditionsSatisfied",
  "requestedAt",
] as const;
const REQUEST_KEYS = [
  "id",
  "projectId",
  "decisionId",
  "object",
  "purpose",
  "scope",
  "environment",
  "permissions",
  "risk",
  "conditionsSatisfied",
  "requestedAt",
  "synthetic",
] as const;
const INBOX_ITEM_KEYS = [
  "id",
  "projectId",
  "source",
  "kind",
  "title",
  "owner",
  "object",
  "purpose",
  "scope",
  "expiresAt",
  "conditions",
  "blocking",
  "priority",
  "locator",
  "basis",
  "decisionId",
  "reachability",
  "recordedAt",
  "changedAt",
  "synthetic",
] as const;

const TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/;

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/**
 * Strict RFC3339 timestamp parser (UTC `Z` or `±HH:MM`, 1-3 fractional digits).
 * Rejects invalid calendar dates and out-of-range offsets; returns epoch millis.
 */
export function parseStrictTimestampMillis(value: unknown): number | null {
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  if (actual.length !== keys.length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 8192;
}

function isKey(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value);
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

function isUniqueKeyArray(value: unknown, allowEmpty: boolean): value is string[] {
  if (!Array.isArray(value) || value.length > 64) return false;
  if (!allowEmpty && value.length === 0) return false;
  if (!value.every((entry) => isKey(entry))) return false;
  return new Set(value).size === value.length;
}

/** Safe text locator: mirrors the delivery artifact locator grammar (no URLs/HTML). */
export function isSafeInboxLocator(value: unknown): value is string {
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

function fail<T>(error: string): ParseResult<T> {
  return { ok: false, error };
}

export function parseDecisionRecord(value: unknown): ParseResult<DecisionRecord> {
  if (!isRecord(value) || !hasExactKeys(value, DECISION_RECORD_KEYS)) {
    return fail("决定记录字段集合不符合约定");
  }
  if (
    !isKey(value.id) ||
    !isKey(value.projectId) ||
    !isOneOf(value.source, DECISION_SOURCES) ||
    !isKey(value.sourceKey) ||
    !isKey(value.object) ||
    !isKey(value.purpose) ||
    !isUniqueKeyArray(value.scope, false) ||
    !isOneOf(value.environment, DECISION_ENVIRONMENTS) ||
    !isUniqueKeyArray(value.permissions, false) ||
    !isOneOf(value.risk, DECISION_RISKS) ||
    !(value.expiresAt === null || parseStrictTimestampMillis(value.expiresAt) !== null) ||
    !isUniqueKeyArray(value.conditions, true) ||
    typeof value.oneTime !== "boolean" ||
    !isOneOf(value.status, DECISION_STATUSES) ||
    !isOneOf(value.approvalState, APPROVAL_STATES) ||
    !isOneOf(value.acceptanceState, ACCEPTANCE_STATES) ||
    typeof value.synthetic !== "boolean"
  ) {
    return fail("决定记录字段类型或枚举非法");
  }
  const createdAtMs = parseStrictTimestampMillis(value.createdAt);
  const updatedAtMs = parseStrictTimestampMillis(value.updatedAt);
  const expiresAtMs =
    value.expiresAt === null ? null : parseStrictTimestampMillis(value.expiresAt);
  const revokedAtMs =
    value.revokedAt === null ? null : parseStrictTimestampMillis(value.revokedAt);
  const consumedAtMs =
    value.consumedAt === null ? null : parseStrictTimestampMillis(value.consumedAt);
  if (createdAtMs === null || updatedAtMs === null || updatedAtMs < createdAtMs) {
    return fail("createdAt/updatedAt 非法或倒序");
  }
  if (value.expiresAt !== null && expiresAtMs === null) return fail("expiresAt 时间非法");
  if (value.revokedAt !== null && revokedAtMs === null) return fail("revokedAt 时间非法");
  if (value.consumedAt !== null && consumedAtMs === null) return fail("consumedAt 时间非法");
  if (value.reason !== null && !isNonEmptyString(value.reason)) return fail("reason 非法");

  const status = value.status;
  const approval = value.approvalState;
  const acceptance = value.acceptanceState;
  if ((value.source === "rejection") !== (status === "rejected")) {
    return fail("rejection 来源与 rejected 状态必须一一对应");
  }
  if ((approval === "rejected") !== (status === "rejected")) {
    return fail("approvalState=rejected 只能对应 status=rejected");
  }
  if (acceptance !== "pending" && approval !== "approved") {
    return fail("验收状态非 pending 时必须已批准（批准与验收分离，不得互相冒充）");
  }
  if (status === "rejected") {
    if (acceptance !== "pending" || revokedAtMs !== null || consumedAtMs !== null) {
      return fail("拒绝决定不得带撤回/消耗/验收状态");
    }
    if (value.reason === null) return fail("拒绝决定必须记录原因");
  }
  if (status !== "revoked" && revokedAtMs !== null) {
    return fail("非撤回状态不得带 revokedAt（active 但已撤销属矛盾）");
  }
  if (status === "revoked") {
    if (revokedAtMs === null || revokedAtMs < createdAtMs || revokedAtMs > updatedAtMs) {
      return fail("撤回状态必须带合法 revokedAt 且不早于创建、不晚于更新");
    }
    if (consumedAtMs !== null) return fail("撤回决定不得同时带 consumedAt");
    if (value.reason === null) return fail("撤回决定必须记录原因");
  }
  if (status !== "consumed" && consumedAtMs !== null) {
    return fail("非消耗状态不得带 consumedAt");
  }
  if (status === "consumed") {
    if (value.oneTime !== true) return fail("一次性许可不成立时不得出现 consumed 状态");
    if (consumedAtMs === null || consumedAtMs < createdAtMs || consumedAtMs > updatedAtMs) {
      return fail("消耗状态必须带合法 consumedAt 且不早于创建、不晚于更新");
    }
    if (approval !== "approved") return fail("消耗状态必须已批准");
    if (revokedAtMs !== null) return fail("已消耗决定不得同时撤回");
  }
  if (status === "expired") {
    if (expiresAtMs === null) return fail("过期状态必须带 expiresAt");
    if (updatedAtMs < expiresAtMs) return fail("过期状态要求 updatedAt 不早于 expiresAt");
    if (revokedAtMs !== null || consumedAtMs !== null) {
      return fail("过期决定不得同时撤回或消耗");
    }
    if (approval === "rejected") return fail("过期决定不得为拒绝审批");
  }
  if (status === "active") {
    if (revokedAtMs !== null || consumedAtMs !== null) return fail("active 但已撤销/已消耗属矛盾");
    if (expiresAtMs !== null && updatedAtMs >= expiresAtMs) {
      return fail("active 但已过期属矛盾");
    }
  }
  if (status === "revoked" && approval === "rejected") {
    return fail("撤回决定不得为拒绝审批");
  }
  if (status === "consumed" && value.source === "rejection") {
    return fail("拒绝来源不得被消耗为许可");
  }
  return { ok: true, value: value as unknown as DecisionRecord };
}

export function parseDecisionRevocation(value: unknown): ParseResult<DecisionRevocationRecord> {
  if (!isRecord(value) || !hasExactKeys(value, REVOCATION_KEYS)) {
    return fail("撤回记录字段集合不符合约定");
  }
  if (
    !isKey(value.id) ||
    !isKey(value.decisionId) ||
    !isNonEmptyString(value.reason) ||
    typeof value.synthetic !== "boolean" ||
    parseStrictTimestampMillis(value.revokedAt) === null
  ) {
    return fail("撤回记录字段非法");
  }
  return { ok: true, value: value as unknown as DecisionRevocationRecord };
}

export function parseDecisionConsumption(value: unknown): ParseResult<DecisionConsumptionRecord> {
  if (!isRecord(value) || !hasExactKeys(value, CONSUMPTION_KEYS)) {
    return fail("消耗记录字段集合不符合约定");
  }
  if (
    !isKey(value.id) ||
    !isKey(value.decisionId) ||
    typeof value.synthetic !== "boolean" ||
    parseStrictTimestampMillis(value.consumedAt) === null
  ) {
    return fail("消耗记录字段非法");
  }
  return { ok: true, value: value as unknown as DecisionConsumptionRecord };
}

export function parseDecisionExpiry(value: unknown): ParseResult<DecisionExpiryRecord> {
  if (!isRecord(value) || !hasExactKeys(value, EXPIRY_KEYS)) {
    return fail("过期记录字段集合不符合约定");
  }
  if (
    !isKey(value.id) ||
    !isKey(value.decisionId) ||
    typeof value.synthetic !== "boolean" ||
    parseStrictTimestampMillis(value.expiredAt) === null
  ) {
    return fail("过期记录字段非法");
  }
  return { ok: true, value: value as unknown as DecisionExpiryRecord };
}

function parseRequestContextFields(value: Record<string, unknown>): ParseResult<DecisionRequestContext> {
  if (
    !isKey(value.object) ||
    !isKey(value.purpose) ||
    !isUniqueKeyArray(value.scope, false) ||
    !isOneOf(value.environment, DECISION_ENVIRONMENTS) ||
    !isUniqueKeyArray(value.permissions, false) ||
    !isOneOf(value.risk, DECISION_RISKS) ||
    !isUniqueKeyArray(value.conditionsSatisfied, true) ||
    parseStrictTimestampMillis(value.requestedAt) === null
  ) {
    return fail("请求上下文字段非法");
  }
  return {
    ok: true,
    value: {
      object: value.object,
      purpose: value.purpose,
      scope: [...value.scope],
      environment: value.environment,
      permissions: [...value.permissions],
      risk: value.risk,
      conditionsSatisfied: [...value.conditionsSatisfied],
      requestedAt: value.requestedAt as string,
    },
  };
}

export function parseRequestContext(value: unknown): ParseResult<DecisionRequestContext> {
  if (!isRecord(value) || !hasExactKeys(value, REQUEST_CONTEXT_KEYS)) {
    return fail("请求上下文字段集合不符合约定");
  }
  return parseRequestContextFields(value);
}

export function parseDecisionRequest(value: unknown): ParseResult<DecisionRequestRecord> {
  if (!isRecord(value) || !hasExactKeys(value, REQUEST_KEYS)) {
    return fail("请求记录字段集合不符合约定");
  }
  if (
    !isKey(value.id) ||
    !isKey(value.projectId) ||
    !isKey(value.decisionId) ||
    typeof value.synthetic !== "boolean"
  ) {
    return fail("请求记录标识字段非法");
  }
  const context = parseRequestContextFields(value);
  if (!context.ok) return context;
  return {
    ok: true,
    value: {
      id: value.id,
      projectId: value.projectId,
      decisionId: value.decisionId,
      ...context.value,
      synthetic: value.synthetic,
    },
  };
}

export function parseInboxItem(value: unknown): ParseResult<InboxItemRecord> {
  if (!isRecord(value) || !hasExactKeys(value, INBOX_ITEM_KEYS)) {
    return fail("收件箱条目字段集合不符合约定");
  }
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
    !isOneOf(value.priority, INBOX_PRIORITIES) ||
    !isSafeInboxLocator(value.locator) ||
    !(value.basis === null || isNonEmptyString(value.basis)) ||
    !(value.decisionId === null || isKey(value.decisionId)) ||
    !isOneOf(value.reachability, INBOX_REACHABILITY) ||
    typeof value.synthetic !== "boolean"
  ) {
    return fail("收件箱条目字段类型或枚举非法");
  }
  const recordedMs = parseStrictTimestampMillis(value.recordedAt);
  const changedMs = parseStrictTimestampMillis(value.changedAt);
  if (recordedMs === null || changedMs === null || changedMs < recordedMs) {
    return fail("收件箱条目时间非法或倒序");
  }
  return { ok: true, value: value as unknown as InboxItemRecord };
}

export function bucketForInboxKind(kind: InboxKind): InboxBucket {
  switch (kind) {
    case "approval_request":
    case "blocker":
      return "must_user_decide";
    case "confirmation_request":
      return "await_user_confirmation";
    case "routine_request":
      return "autonomous";
  }
}

export function stateForInboxReachability(reachability: InboxReachability): InboxState {
  return reachability === "reachable" ? "pending" : reachability;
}

const MATCH_REASON: Readonly<Record<MatchOutcome, string>> = {
  reuse: "命中：对象、用途、范围、环境、权限与风险均在决定授权内，且条件已满足。",
  object_mismatch: "对象不匹配，不可沿用，需转问用户。",
  purpose_mismatch: "用途不匹配，不可沿用，需转问用户。",
  environment_mismatch: "环境不匹配，不可沿用，需转问用户。",
  scope_expanded: "范围扩大，超出原决定授权范围，不命中，需转问用户。",
  permission_mismatch: "权限超出原决定授权，不命中，需转问用户。",
  risk_exceeded: "风险级别超出原决定授权，不命中，需转问用户。",
  condition_unmet: "附加条件未满足，不命中，需转问用户。",
  not_approved: "决定尚未批准，不可沿用，需转问用户。",
  revoked: "决定已撤回，不可沿用，需转问用户。",
  expired: "决定已过期，不可沿用，需转问用户。",
  one_time_consumed: "一次性许可已消耗，不延续，需转问用户。",
  rejected: "决定已被拒绝，不得当作允许，需转问用户。",
  unknown: "未知或缺失字段，按 fail-closed 阻断。",
};

function matchEvaluation(outcome: MatchOutcome): DecisionMatchEvaluation {
  const action: MatchAction =
    outcome === "reuse" ? "reuse" : outcome === "unknown" ? "block" : "ask_user";
  return {
    outcome,
    reusable: outcome === "reuse",
    action,
    reason: MATCH_REASON[outcome],
  };
}

const RISK_RANK: Readonly<Record<DecisionRisk, number>> = { low: 1, medium: 2, high: 3 };

function isValidDecisionForMatch(value: unknown): value is DecisionView {
  if (!isRecord(value)) return false;
  if (typeof value.blocked !== "boolean") return false;
  const { blocked: _blocked, ...rest } = value;
  return parseDecisionRecord(rest).ok;
}

/**
 * Pure hit matrix: given a recorded decision and a synthetic request context,
 * decide whether the decision may be reused. Anything missing, contradictory or
 * out of scope fails closed (`unknown` / `block`) or asks the user again.
 */
export function evaluateDecisionMatch(
  decision: DecisionView | null | undefined,
  request: DecisionRequestContext | null | undefined,
): DecisionMatchEvaluation {
  if (!isValidDecisionForMatch(decision)) return matchEvaluation("unknown");
  const parsedRequest = parseRequestContext(request);
  if (!parsedRequest.ok) return matchEvaluation("unknown");
  const context = parsedRequest.value;
  const requestedAtMs = parseStrictTimestampMillis(context.requestedAt);
  if (requestedAtMs === null) return matchEvaluation("unknown");
  if (decision.blocked) return matchEvaluation("unknown");
  if (decision.source === "rejection" || decision.status === "rejected") {
    return matchEvaluation("rejected");
  }
  if (decision.status === "revoked") return matchEvaluation("revoked");
  if (decision.status === "consumed" || (decision.oneTime && decision.consumedAt !== null)) {
    return matchEvaluation("one_time_consumed");
  }
  if (decision.status === "expired") return matchEvaluation("expired");
  if (decision.expiresAt !== null) {
    const expiresAtMs = parseStrictTimestampMillis(decision.expiresAt);
    if (expiresAtMs === null) return matchEvaluation("unknown");
    if (requestedAtMs >= expiresAtMs) return matchEvaluation("expired");
  }
  if (decision.approvalState !== "approved") return matchEvaluation("not_approved");
  if (decision.object !== context.object) return matchEvaluation("object_mismatch");
  if (decision.purpose !== context.purpose) return matchEvaluation("purpose_mismatch");
  if (decision.environment !== context.environment) return matchEvaluation("environment_mismatch");
  for (const scopeItem of context.scope) {
    if (!decision.scope.includes(scopeItem)) return matchEvaluation("scope_expanded");
  }
  for (const permission of context.permissions) {
    if (!decision.permissions.includes(permission)) return matchEvaluation("permission_mismatch");
  }
  if (RISK_RANK[context.risk] > RISK_RANK[decision.risk]) return matchEvaluation("risk_exceeded");
  for (const condition of decision.conditions) {
    if (!context.conditionsSatisfied.includes(condition)) return matchEvaluation("condition_unmet");
  }
  return matchEvaluation("reuse");
}

type ParsedDecisionState = {
  record: DecisionRecord;
  createdMs: number;
  updatedMs: number;
  expiresMs: number | null;
  revocations: { record: DecisionRevocationRecord; revokedAtMs: number }[];
  consumptions: { record: DecisionConsumptionRecord; consumedAtMs: number }[];
  expiries: { record: DecisionExpiryRecord; expiredAtMs: number }[];
  blocked: boolean;
};

function exceptionIdentity(value: unknown): string {
  if (isRecord(value) && typeof value.id === "string" && value.id.trim().length > 0) {
    return value.id.slice(0, 128);
  }
  return "unknown";
}

function originFromFlags(flags: boolean[]): DecisionOrigin {
  if (flags.length === 0) return "unknown";
  if (flags.every((flag) => flag)) return "synthetic";
  if (flags.every((flag) => !flag)) return "real";
  return "mixed";
}

const BUCKET_RANK: Readonly<Record<InboxBucket, number>> = {
  must_user_decide: 0,
  await_user_confirmation: 1,
  autonomous: 2,
};
const PRIORITY_RANK: Readonly<Record<InboxPriority, number>> = { high: 0, medium: 1, low: 2 };

/** Pure derivation of the read-only decision inbox + decision ledger views. */
export function deriveDecisionInbox(
  inputs: DecisionInboxInputs,
  options: DecisionInboxOptions = {},
): DecisionInboxView {
  const exceptions: DecisionException[] = [];
  const addException = (kind: DecisionExceptionKind, identity: string, message: string) => {
    exceptions.push({ kind, identity: identity.length > 0 ? identity.slice(0, 128) : "unknown", message });
  };
  const originFlags: boolean[] = [];

  let scopeProjectId: string | null = null;
  if (options.scopeProjectId !== undefined && options.scopeProjectId !== null) {
    if (isKey(options.scopeProjectId)) scopeProjectId = options.scopeProjectId;
    else addException("invalid_record", "scopeProjectId", "scopeProjectId 非法，已忽略范围过滤");
  }

  const safeInputs = isRecord(inputs) ? inputs : {};
  if (!isRecord(inputs)) {
    addException("invalid_record", "inputs", "输入不是对象，按空输入处理");
  }
  const arrayInput = (field: keyof DecisionInboxInputs): unknown[] => {
    const value = safeInputs[field];
    if (value === undefined) return [];
    if (Array.isArray(value)) return value;
    addException("invalid_record", String(field), `输入字段 ${field} 不是数组，按空输入处理`);
    return [];
  };
  const decisionInputs = arrayInput("decisions");
  const revocationInputs = arrayInput("revocations");
  const consumptionInputs = arrayInput("consumptions");
  const expiryInputs = arrayInput("expiries");
  const inboxInputs = arrayInput("inboxItems");
  const requestInputs = arrayInput("requests");

  const decisions = new Map<string, ParsedDecisionState>();
  const decisionOrder: string[] = [];
  const sourceKeys = new Map<string, string>();

  for (const raw of decisionInputs) {
    const parsed = parseDecisionRecord(raw);
    if (!parsed.ok) {
      addException("invalid_record", exceptionIdentity(raw), `决定记录非法：${parsed.error}`);
      continue;
    }
    const record = parsed.value;
    if (decisions.has(record.id)) {
      addException("duplicate_id", record.id, "决定记录 id 重复，后续记录已忽略");
      continue;
    }
    if (scopeProjectId !== null && record.projectId !== scopeProjectId) {
      addException("cross_project_record", record.id, "决定记录 projectId 超出当前项目范围，已忽略");
      continue;
    }
    const composite = `${record.source}\u0000${record.sourceKey}`;
    const priorId = sourceKeys.get(composite);
    if (priorId !== undefined) {
      addException(
        "duplicate_decision",
        record.id,
        `与决定 ${priorId} 同来源同 sourceKey（${record.source}/${record.sourceKey}），重复转发不重复计数`,
      );
      continue;
    }
    const createdMs = parseStrictTimestampMillis(record.createdAt) as number;
    const updatedMs = parseStrictTimestampMillis(record.updatedAt) as number;
    const expiresMs =
      record.expiresAt === null ? null : parseStrictTimestampMillis(record.expiresAt);
    decisions.set(record.id, {
      record,
      createdMs,
      updatedMs,
      expiresMs,
      revocations: [],
      consumptions: [],
      expiries: [],
      blocked: false,
    });
    decisionOrder.push(record.id);
    sourceKeys.set(composite, record.id);
    originFlags.push(record.synthetic);
  }

  const markBlocked = (state: ParsedDecisionState, identity: string, message: string) => {
    state.blocked = true;
    addException("contradictory_record", identity, message);
  };
  const eventIds = new Set<string>();

  for (const raw of revocationInputs) {
    const parsed = parseDecisionRevocation(raw);
    if (!parsed.ok) {
      addException("invalid_record", exceptionIdentity(raw), `撤回记录非法：${parsed.error}`);
      continue;
    }
    const event = parsed.value;
    if (eventIds.has(event.id)) {
      addException("duplicate_id", event.id, "状态事件 id 重复，后续记录已忽略");
      continue;
    }
    eventIds.add(event.id);
    const state = decisions.get(event.decisionId);
    if (!state) {
      addException("orphan_reference", event.id, `撤回记录引用的决定 ${event.decisionId} 不存在`);
      continue;
    }
    originFlags.push(event.synthetic);
    const revokedAtMs = parseStrictTimestampMillis(event.revokedAt) as number;
    if (revokedAtMs < state.createdMs) {
      markBlocked(state, event.decisionId, "撤回时间早于创建时间，决定已阻断");
      continue;
    }
    if (state.record.status !== "active") {
      markBlocked(state, event.decisionId, "只能撤回 active 决定，当前状态矛盾，已阻断");
      continue;
    }
    if (state.revocations.length > 0) {
      markBlocked(state, event.decisionId, "同一决定出现多条撤回记录，矛盾，已阻断");
      continue;
    }
    state.revocations.push({ record: event, revokedAtMs });
  }

  for (const raw of consumptionInputs) {
    const parsed = parseDecisionConsumption(raw);
    if (!parsed.ok) {
      addException("invalid_record", exceptionIdentity(raw), `消耗记录非法：${parsed.error}`);
      continue;
    }
    const event = parsed.value;
    if (eventIds.has(event.id)) {
      addException("duplicate_id", event.id, "状态事件 id 重复，后续记录已忽略");
      continue;
    }
    eventIds.add(event.id);
    const state = decisions.get(event.decisionId);
    if (!state) {
      addException("orphan_reference", event.id, `消耗记录引用的决定 ${event.decisionId} 不存在`);
      continue;
    }
    originFlags.push(event.synthetic);
    const consumedAtMs = parseStrictTimestampMillis(event.consumedAt) as number;
    if (consumedAtMs < state.createdMs) {
      markBlocked(state, event.decisionId, "消耗时间早于创建时间，决定已阻断");
      continue;
    }
    if (state.record.status !== "active") {
      markBlocked(state, event.decisionId, "只能消耗 active 决定，当前状态矛盾，已阻断");
      continue;
    }
    if (state.record.oneTime !== true) {
      markBlocked(state, event.decisionId, "非一次性决定不可消耗，矛盾，已阻断");
      continue;
    }
    if (state.consumptions.length > 0) {
      markBlocked(state, event.decisionId, "同一一次性决定出现多条消耗记录，矛盾，已阻断");
      continue;
    }
    state.consumptions.push({ record: event, consumedAtMs });
  }

  for (const raw of expiryInputs) {
    const parsed = parseDecisionExpiry(raw);
    if (!parsed.ok) {
      addException("invalid_record", exceptionIdentity(raw), `过期记录非法：${parsed.error}`);
      continue;
    }
    const event = parsed.value;
    if (eventIds.has(event.id)) {
      addException("duplicate_id", event.id, "状态事件 id 重复，后续记录已忽略");
      continue;
    }
    eventIds.add(event.id);
    const state = decisions.get(event.decisionId);
    if (!state) {
      addException("orphan_reference", event.id, `过期记录引用的决定 ${event.decisionId} 不存在`);
      continue;
    }
    originFlags.push(event.synthetic);
    const expiredAtMs = parseStrictTimestampMillis(event.expiredAt) as number;
    if (state.record.status !== "active") {
      markBlocked(state, event.decisionId, "只能使 active 决定过期，当前状态矛盾，已阻断");
      continue;
    }
    if (state.expiresMs === null) {
      markBlocked(state, event.decisionId, "决定缺少 expiresAt，不可声明过期，矛盾，已阻断");
      continue;
    }
    if (expiredAtMs < state.expiresMs) {
      markBlocked(state, event.decisionId, "过期时间早于 expiresAt，矛盾，已阻断");
      continue;
    }
    if (state.expiries.length > 0) {
      markBlocked(state, event.decisionId, "同一决定出现多条过期记录，矛盾，已阻断");
      continue;
    }
    state.expiries.push({ record: event, expiredAtMs });
  }

  const decisionViews: DecisionView[] = [];
  const decisionViewById = new Map<string, DecisionView>();
  for (const id of decisionOrder) {
    const state = decisions.get(id);
    if (!state) continue;
    const attachedTypes =
      state.revocations.length + state.consumptions.length + state.expiries.length;
    if (!state.blocked && attachedTypes > 1) {
      state.revocations = [];
      state.consumptions = [];
      state.expiries = [];
      markBlocked(state, id, "同一决定同时出现撤回/消耗/过期事件，矛盾，已阻断");
    }
    const base = state.record;
    let status: DecisionStatus = base.status;
    let revokedAt = base.revokedAt;
    let consumedAt = base.consumedAt;
    let reason = base.reason;
    let updatedAt = base.updatedAt;
    let updatedMs = state.updatedMs;
    if (!state.blocked) {
      const rev = state.revocations[0];
      const con = state.consumptions[0];
      const exp = state.expiries[0];
      if (rev) {
        status = "revoked";
        revokedAt = rev.record.revokedAt;
        reason = rev.record.reason;
        if (rev.revokedAtMs > updatedMs) {
          updatedMs = rev.revokedAtMs;
          updatedAt = rev.record.revokedAt;
        }
      } else if (con) {
        status = "consumed";
        consumedAt = con.record.consumedAt;
        if (con.consumedAtMs > updatedMs) {
          updatedMs = con.consumedAtMs;
          updatedAt = con.record.consumedAt;
        }
      } else if (exp) {
        status = "expired";
        if (exp.expiredAtMs > updatedMs) {
          updatedMs = exp.expiredAtMs;
          updatedAt = exp.record.expiredAt;
        }
      }
    }
    const view: DecisionView = {
      ...base,
      status,
      revokedAt,
      consumedAt,
      reason,
      updatedAt,
      blocked: state.blocked,
    };
    decisionViews.push(view);
    decisionViewById.set(view.id, view);
  }

  const itemViews: InboxItemView[] = [];
  const seenItemIds = new Set<string>();
  for (const raw of inboxInputs) {
    const parsed = parseInboxItem(raw);
    if (!parsed.ok) {
      addException("invalid_record", exceptionIdentity(raw), `收件箱条目非法：${parsed.error}`);
      continue;
    }
    const item = parsed.value;
    if (seenItemIds.has(item.id)) {
      addException("duplicate_id", item.id, "收件箱条目 id 重复，后续记录已忽略");
      continue;
    }
    if (scopeProjectId !== null && item.projectId !== scopeProjectId) {
      addException("cross_project_record", item.id, "收件箱条目 projectId 超出当前项目范围，已忽略");
      continue;
    }
    seenItemIds.add(item.id);
    originFlags.push(item.synthetic);

    let decisionStatus: DecisionStatus | "unknown" | null = null;
    if (item.decisionId !== null) {
      const linked = decisionViewById.get(item.decisionId);
      if (!linked) {
        addException("orphan_reference", item.id, `收件箱条目引用的决定 ${item.decisionId} 不存在`);
        decisionStatus = "unknown";
      } else if (linked.projectId !== item.projectId) {
        addException(
          "project_mismatch",
          item.id,
          `收件箱条目项目 ${item.projectId} 与决定项目 ${linked.projectId} 不匹配`,
        );
        decisionStatus = "unknown";
      } else if (linked.blocked) {
        decisionStatus = "unknown";
      } else {
        decisionStatus = linked.status;
      }
    }
    const bucket = bucketForInboxKind(item.kind);
    const state = stateForInboxReachability(item.reachability);
    const blocked =
      item.blocking ||
      state !== "pending" ||
      (item.decisionId !== null && (decisionStatus === null || decisionStatus !== "active"));
    const view: InboxItemView = {
      id: item.id,
      projectId: item.projectId,
      source: item.source,
      kind: item.kind,
      bucket,
      title: item.title,
      owner: item.owner,
      object: item.object,
      purpose: item.purpose,
      scope: item.scope,
      expiresAt: item.expiresAt,
      conditions: item.conditions,
      blocking: item.blocking,
      blocked,
      priority: item.priority,
      locator: item.locator,
      basis: item.basis,
      decisionId: item.decisionId,
      decisionStatus,
      reachability: item.reachability,
      state,
      recordedAt: item.recordedAt,
      changedAt: item.changedAt,
      synthetic: item.synthetic,
    };
    itemViews.push(view);
  }

  itemViews.sort((left, right) => {
    const bucketDelta = BUCKET_RANK[left.bucket] - BUCKET_RANK[right.bucket];
    if (bucketDelta !== 0) return bucketDelta;
    const blockedDelta = Number(right.blocked) - Number(left.blocked);
    if (blockedDelta !== 0) return blockedDelta;
    const priorityDelta = PRIORITY_RANK[left.priority] - PRIORITY_RANK[right.priority];
    if (priorityDelta !== 0) return priorityDelta;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });

  const matchViews: DecisionMatchView[] = [];
  const seenRequestIds = new Set<string>();
  for (const raw of requestInputs) {
    const parsed = parseDecisionRequest(raw);
    if (!parsed.ok) {
      addException("invalid_record", exceptionIdentity(raw), `请求记录非法：${parsed.error}`);
      continue;
    }
    const request = parsed.value;
    if (seenRequestIds.has(request.id)) {
      addException("duplicate_id", request.id, "请求记录 id 重复，后续记录已忽略");
      continue;
    }
    if (scopeProjectId !== null && request.projectId !== scopeProjectId) {
      addException("cross_project_record", request.id, "请求记录 projectId 超出当前项目范围，已忽略");
      continue;
    }
    seenRequestIds.add(request.id);
    const decision = decisionViewById.get(request.decisionId);
    if (!decision) {
      addException("orphan_reference", request.id, `请求引用的决定 ${request.decisionId} 不存在`);
      continue;
    }
    if (decision.projectId !== request.projectId) {
      addException(
        "project_mismatch",
        request.id,
        `请求项目 ${request.projectId} 与决定项目 ${decision.projectId} 不匹配`,
      );
      continue;
    }
    originFlags.push(request.synthetic);
    const context: DecisionRequestContext = {
      object: request.object,
      purpose: request.purpose,
      scope: request.scope,
      environment: request.environment,
      permissions: request.permissions,
      risk: request.risk,
      conditionsSatisfied: request.conditionsSatisfied,
      requestedAt: request.requestedAt,
    };
    const evaluation = evaluateDecisionMatch(decision, context);
    matchViews.push({
      requestId: request.id,
      decisionId: request.decisionId,
      outcome: evaluation.outcome,
      reusable: evaluation.reusable,
      action: evaluation.action,
      reason: evaluation.reason,
      request: context,
    });
  }

  const countItems = (predicate: (item: InboxItemView) => boolean) =>
    itemViews.reduce((total, item) => total + (predicate(item) ? 1 : 0), 0);
  const countDecisions = (predicate: (decision: DecisionView) => boolean) =>
    decisionViews.reduce((total, decision) => total + (predicate(decision) ? 1 : 0), 0);
  const counts: DecisionInboxCounts = {
    items: itemViews.length,
    mustUserDecide: countItems((item) => item.bucket === "must_user_decide"),
    awaitUserConfirmation: countItems((item) => item.bucket === "await_user_confirmation"),
    autonomous: countItems((item) => item.bucket === "autonomous"),
    blocking: countItems((item) => item.blocking),
    blocked: countItems((item) => item.blocked),
    pending: countItems((item) => item.state === "pending"),
    unknown: countItems((item) => item.state === "unknown"),
    missing: countItems((item) => item.state === "missing"),
    unreachable: countItems((item) => item.state === "unreachable"),
    high: countItems((item) => item.priority === "high"),
    medium: countItems((item) => item.priority === "medium"),
    low: countItems((item) => item.priority === "low"),
    decisions: decisionViews.length,
    activeDecisions: countDecisions((decision) => decision.status === "active"),
    revokedDecisions: countDecisions((decision) => decision.status === "revoked"),
    expiredDecisions: countDecisions((decision) => decision.status === "expired"),
    rejectedDecisions: countDecisions((decision) => decision.status === "rejected"),
    consumedDecisions: countDecisions((decision) => decision.status === "consumed"),
    matches: matchViews.length,
    reusableMatches: matchViews.reduce((total, match) => total + (match.reusable ? 1 : 0), 0),
    askUserMatches: matchViews.reduce(
      (total, match) => total + (match.action === "ask_user" ? 1 : 0),
      0,
    ),
    blockedMatches: matchViews.reduce(
      (total, match) => total + (match.action === "block" ? 1 : 0),
      0,
    ),
  };

  return {
    schema: DECISION_INBOX_SCHEMA,
    origin: originFromFlags(originFlags),
    scopeProjectId,
    items: itemViews,
    decisions: decisionViews,
    matches: matchViews,
    counts,
    exceptions,
  };
}
