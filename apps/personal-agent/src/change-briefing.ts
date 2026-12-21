/**
 * KR1.7 D3 — change briefing ("按变化汇报"): read-only derivation + append-only
 * record contracts.
 *
 * Pure and deterministic: no I/O, no wall clock, no randomness. Every snapshot
 * (briefing #1, #2, ...) has an explicit `asOf`; durations are derived from the
 * explicit first-discovery timestamp and that `asOf`, never from `Date.now()`.
 *
 * Core invariants (fail-closed, mirrored by the Rust IPC validator and the
 * desktop render-time validator):
 * - two briefings are comparable only under the same condition key
 *   (projectId / audience / windowStart / filters); different conditions block
 *   instead of claiming "no change";
 * - only new or changed results are surfaced; unchanged items are counted in
 *   the baseline / unchanged summary and never re-announced as changes;
 * - an unresolved blocker is shown as `persistent_blocker` with its first-seen
 *   timestamp and duration (`asOf - firstSeenAt`), not as a new item;
 * - every raw event is hash-chained per source (sequence + previous id/hash)
 *   and deduplicated by `dedupeKey`; duplicate deliveries are counted once and
 *   remain auditable in the dedupe records; conflicts, orphans, cross-project
 *   references and hash/chain tampering block the whole view;
 * - every entry is traceable to its source record (kind/id/locator/SHA-256) and
 *   raw event reference chain;
 * - the briefing is local-view only; an external send requires a separately
 *   recorded explicit user authorization matching the send request. This slice
 *   never sends (`sent` is always false) and approval is never acceptance.
 */

import { createHash } from "node:crypto";
import {
  deriveDecisionInbox,
  evaluateDecisionMatch,
  parseStrictTimestampMillis,
  type DecisionEnvironment,
  type DecisionRisk,
  type DecisionSource,
  type DecisionStatus,
  type ApprovalState,
  type AcceptanceState,
  type MatchOutcome,
  type MatchAction,
  type DecisionRequestContext,
} from "./decision-inbox.ts";

export const CHANGE_BRIEFING_SCHEMA = "pa-change-briefing/v1" as const;

export const BRIEFING_ORIGINS = ["synthetic", "real", "mixed", "unknown"] as const;
export type BriefingOrigin = (typeof BRIEFING_ORIGINS)[number];

export const BRIEFING_SOURCE_KINDS = ["outcome", "deliverable", "acceptance", "blocker"] as const;
export type BriefingSourceKind = (typeof BRIEFING_SOURCE_KINDS)[number];

export const BRIEFING_ITEM_STATUSES = [
  "active",
  "completed",
  "withdrawn",
  "invalidated",
  "reopened",
] as const;
export const BRIEFING_BLOCKER_STATUSES = ["open", "resolved"] as const;
export const BRIEFING_STATUSES = [...BRIEFING_ITEM_STATUSES, ...BRIEFING_BLOCKER_STATUSES] as const;
export type BriefingStatus = (typeof BRIEFING_STATUSES)[number];

export const BRIEFING_SEVERITIES = ["low", "medium", "high", "critical"] as const;
export type BriefingSeverity = (typeof BRIEFING_SEVERITIES)[number];

export const BRIEFING_ENTRY_TYPES = ["new", "changed", "persistent_blocker"] as const;
export type BriefingEntryType = (typeof BRIEFING_ENTRY_TYPES)[number];

export const BRIEFING_CHANGE_KINDS = [
  "status_changed",
  "summary_changed",
  "owner_changed",
  "severity_worsened",
  "severity_improved",
] as const;
export type BriefingChangeKind = (typeof BRIEFING_CHANGE_KINDS)[number];

// D3 is a read-only view with no verified external-send authorization proof.
// "authorized_not_sent" is deliberately not a representable status.
export const BRIEFING_SEND_STATUSES = [
  "not_requested",
  "awaiting_separate_authorization",
  "rejected",
] as const;
export type BriefingSendStatus = (typeof BRIEFING_SEND_STATUSES)[number];

export const EXTERNAL_SEND_OBJECT = "change_briefing.external_send";
export const EXTERNAL_SEND_PURPOSE = "external_share";
export const EXTERNAL_SEND_ENVIRONMENT = "production";
export const EXTERNAL_SEND_PERMISSION = "external_send";

export const BRIEFING_EXCEPTION_KINDS = [
  "invalid_record",
  "duplicate_id",
  "source_missing",
  "source_hash_mismatch",
  "event_hash_mismatch",
  "event_chain_broken",
  "event_time_order_broken",
  "conflicting_event",
  "duplicate_briefing_sequence",
  "briefing_sequence_broken",
  "condition_mismatch",
  "as_of_order_broken",
  "invalid_time_range",
  "orphan_reference",
  "project_mismatch",
  "cross_project_record",
  "missing_previous_state",
  "contradictory_record",
] as const;
export type BriefingExceptionKind = (typeof BRIEFING_EXCEPTION_KINDS)[number];

// ---- Append-only record contracts ------------------------------------------------

export type BriefingSourceRecord = {
  id: string;
  projectId: string;
  kind: BriefingSourceKind;
  title: string;
  locator: string;
  introducedAt: string;
  contentSha256: string;
  synthetic: boolean;
};

export type BriefingEventRecord = {
  id: string;
  projectId: string;
  dedupeKey: string;
  sourceId: string;
  sequence: number;
  previousEventId: string | null;
  previousEventSha256: string | null;
  status: BriefingStatus;
  summary: string;
  owner: string;
  severity: BriefingSeverity;
  observedAt: string;
  contentSha256: string;
  synthetic: boolean;
};

export type BriefingRunRecord = {
  id: string;
  projectId: string;
  audience: string;
  windowStart: string | null;
  asOf: string;
  filters: string[];
  sequence: number;
  synthetic: boolean;
};

export type BriefingSendRequestRecord = {
  id: string;
  projectId: string;
  briefingId: string;
  decisionId: string | null;
  object: string;
  purpose: string;
  scope: string[];
  environment: DecisionEnvironment;
  permissions: string[];
  risk: DecisionRisk;
  conditionsSatisfied: string[];
  requestedAt: string;
  synthetic: boolean;
};

// ---- Derived view contracts ------------------------------------------------------

export type BriefingSourceView = {
  id: string;
  projectId: string;
  kind: BriefingSourceKind;
  title: string;
  locator: string;
  introducedAt: string;
  contentSha256: string;
  synthetic: boolean;
};

export type BriefingEventView = {
  id: string;
  projectId: string;
  dedupeKey: string;
  sourceId: string;
  sequence: number;
  previousEventId: string | null;
  previousEventSha256: string | null;
  status: BriefingStatus;
  summary: string;
  owner: string;
  severity: BriefingSeverity;
  observedAt: string;
  contentSha256: string;
  synthetic: boolean;
};

export type BriefingSnapshotView = {
  eventId: string;
  sequence: number;
  status: BriefingStatus;
  summary: string;
  owner: string;
  severity: BriefingSeverity;
  observedAt: string;
};

export type BriefingEventRefView = {
  eventId: string;
  sequence: number;
  contentSha256: string;
  observedAt: string;
};

export type BriefingEntryView = {
  entryType: BriefingEntryType;
  sourceKind: BriefingSourceKind;
  sourceId: string;
  sourceTitle: string;
  sourceLocator: string;
  sourceSha256: string;
  owner: string;
  occurredAt: string;
  before: BriefingSnapshotView | null;
  after: BriefingSnapshotView;
  eventRefs: BriefingEventRefView[];
  changeKinds: BriefingChangeKind[];
  firstSeenAt: string | null;
  durationMs: number | null;
};

export type BriefingBaselineView = {
  items: number;
  blockers: number;
};

export type BriefingSummaryView = {
  newCount: number;
  changedCount: number;
  persistentBlockerCount: number;
  unchangedCount: number;
};

export type BriefingView = {
  id: string;
  projectId: string;
  audience: string;
  windowStart: string | null;
  asOf: string;
  filters: string[];
  sequence: number;
  conditionKey: string;
  baseline: BriefingBaselineView;
  entries: BriefingEntryView[];
  summary: BriefingSummaryView;
  synthetic: boolean;
};

export type BriefingDedupeView = {
  dedupeKey: string;
  canonicalEventId: string;
  rawEventIds: string[];
  duplicateEventIds: string[];
  eventCount: number;
  duplicateCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  coveredByBriefingId: string | null;
  coveredBySequence: number | null;
};

export type BriefingSendContextView = {
  object: string;
  purpose: string;
  scope: string[];
  environment: DecisionEnvironment;
  permissions: string[];
  risk: DecisionRisk;
  conditionsSatisfied: string[];
  requestedAt: string;
};

export type BriefingExternalSendView = {
  status: BriefingSendStatus;
  sent: false;
  localViewIsNotAuthorization: true;
  approvalIsNotAcceptance: true;
  requestId: string | null;
  briefingId: string | null;
  request: BriefingSendContextView | null;
  decisionId: string | null;
  decisionSource: DecisionSource | null;
  decisionStatus: DecisionStatus | null;
  approvalState: ApprovalState | null;
  acceptanceState: AcceptanceState | null;
  matchOutcome: MatchOutcome | null;
  matchAction: MatchAction | null;
};

export type ChangeBriefingCounts = {
  briefings: number;
  sources: number;
  rawEvents: number;
  uniqueEvents: number;
  duplicateEvents: number;
  dedupeKeys: number;
  coveredDedupeKeys: number;
  newEntries: number;
  changedEntries: number;
  persistentBlockerEntries: number;
  exceptions: number;
};

export type BriefingException = {
  kind: BriefingExceptionKind;
  identity: string;
  message: string;
};

export type BriefingOriginEvidence = {
  syntheticRecords: number;
  realRecords: number;
};

export type ChangeBriefingView = {
  schema: typeof CHANGE_BRIEFING_SCHEMA;
  origin: BriefingOrigin;
  originEvidence: BriefingOriginEvidence;
  scopeProjectId: string | null;
  blocked: boolean;
  briefings: BriefingView[];
  sources: BriefingSourceView[];
  events: BriefingEventView[];
  dedupe: BriefingDedupeView[];
  externalSend: BriefingExternalSendView | null;
  counts: ChangeBriefingCounts;
  exceptions: BriefingException[];
};

export type ChangeBriefingInputs = {
  sources?: readonly unknown[];
  events?: readonly unknown[];
  briefings?: readonly unknown[];
  sendRequests?: readonly unknown[];
  decisions?: readonly unknown[];
  revocations?: readonly unknown[];
  consumptions?: readonly unknown[];
  expiries?: readonly unknown[];
};

export type ChangeBriefingOptions = {
  scopeProjectId?: string | null;
};

// ---- Primitive validators --------------------------------------------------------

const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,511}$/;
const HEX64_PATTERN = /^[0-9a-f]{64}$/;

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Rec, keys: readonly string[]): boolean {
  if (Object.keys(value).length !== keys.length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 8192;
}

function isKey(value: unknown): value is string {
  return typeof value === "string" && KEY_PATTERN.test(value);
}

function isRef(value: unknown): value is string {
  return (
    typeof value === "string" && REF_PATTERN.test(value) && !value.includes("..")
  );
}

function isHex64(value: unknown): value is string {
  return typeof value === "string" && HEX64_PATTERN.test(value);
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isTimestamp(value: unknown): value is string {
  return parseStrictTimestampMillis(value) !== null;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

function isUniqueKeyList(value: unknown, max: number): value is string[] {
  if (!Array.isArray(value) || value.length > max) return false;
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isKey(entry) || seen.has(entry)) return false;
    seen.add(entry);
  }
  return true;
}

function isSortedUniqueKeyList(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length > 64) return false;
  let previous: string | null = null;
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isKey(entry) || seen.has(entry)) return false;
    if (previous !== null && !(previous < entry)) return false;
    previous = entry;
    seen.add(entry);
  }
  return true;
}

export function statusAllowedForKind(
  kind: BriefingSourceKind,
  status: BriefingStatus,
): boolean {
  return kind === "blocker"
    ? (BRIEFING_BLOCKER_STATUSES as readonly string[]).includes(status)
    : (BRIEFING_ITEM_STATUSES as readonly string[]).includes(status);
}

function severityRank(severity: BriefingSeverity): number {
  return BRIEFING_SEVERITIES.indexOf(severity);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function originEvidenceFromFlags(flags: boolean[]): BriefingOriginEvidence {
  const syntheticRecords = flags.filter(Boolean).length;
  return { syntheticRecords, realRecords: flags.length - syntheticRecords };
}

function originFromEvidence(evidence: BriefingOriginEvidence): BriefingOrigin {
  if (evidence.syntheticRecords === 0 && evidence.realRecords === 0) return "unknown";
  if (evidence.realRecords === 0) return "synthetic";
  if (evidence.syntheticRecords === 0) return "real";
  return "mixed";
}

function exceptionIdentity(value: unknown): string {
  if (isRecord(value) && typeof value.id === "string" && value.id.trim().length > 0) {
    return value.id.slice(0, 128);
  }
  return "unknown";
}

// ---- Canonical content hashes ----------------------------------------------------

export function computeBriefingSourceSha256(input: {
  id: string;
  projectId: string;
  kind: BriefingSourceKind;
  title: string;
  locator: string;
  introducedAt: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        input.id,
        input.projectId,
        input.kind,
        input.title,
        input.locator,
        input.introducedAt,
      ]),
    )
    .digest("hex");
}

export function computeBriefingEventSha256(input: {
  projectId: string;
  dedupeKey: string;
  sourceId: string;
  sequence: number;
  previousEventId: string | null;
  previousEventSha256: string | null;
  status: BriefingStatus;
  summary: string;
  owner: string;
  severity: BriefingSeverity;
  observedAt: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        input.projectId,
        input.dedupeKey,
        input.sourceId,
        input.sequence,
        input.previousEventId,
        input.previousEventSha256,
        input.status,
        input.summary,
        input.owner,
        input.severity,
        input.observedAt,
      ]),
    )
    .digest("hex");
}

export function computeBriefingConditionKey(input: {
  projectId: string;
  audience: string;
  windowStart: string | null;
  filters: readonly string[];
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([input.projectId, input.audience, input.windowStart, [...input.filters]]),
    )
    .digest("hex");
}

// ---- Record parsers (shared by store write validation and derivation) ------------

const SOURCE_RECORD_KEYS = [
  "id",
  "projectId",
  "kind",
  "title",
  "locator",
  "introducedAt",
  "contentSha256",
  "synthetic",
] as const;
const EVENT_RECORD_KEYS = [
  "id",
  "projectId",
  "dedupeKey",
  "sourceId",
  "sequence",
  "previousEventId",
  "previousEventSha256",
  "status",
  "summary",
  "owner",
  "severity",
  "observedAt",
  "contentSha256",
  "synthetic",
] as const;
const RUN_RECORD_KEYS = [
  "id",
  "projectId",
  "audience",
  "windowStart",
  "asOf",
  "filters",
  "sequence",
  "synthetic",
] as const;
const SEND_REQUEST_RECORD_KEYS = [
  "id",
  "projectId",
  "briefingId",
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

export function parseBriefingSourceRecord(value: unknown): BriefingSourceRecord | null {
  if (!isRecord(value) || !hasExactKeys(value, SOURCE_RECORD_KEYS)) return null;
  if (
    !isKey(value.id) ||
    !isKey(value.projectId) ||
    !oneOf(value.kind, BRIEFING_SOURCE_KINDS) ||
    !isText(value.title) ||
    !isRef(value.locator) ||
    !isTimestamp(value.introducedAt) ||
    !isHex64(value.contentSha256) ||
    typeof value.synthetic !== "boolean"
  ) {
    return null;
  }
  const record: BriefingSourceRecord = {
    id: value.id,
    projectId: value.projectId,
    kind: value.kind,
    title: value.title,
    locator: value.locator,
    introducedAt: value.introducedAt,
    contentSha256: value.contentSha256,
    synthetic: value.synthetic,
  };
  if (computeBriefingSourceSha256(record) !== record.contentSha256) return null;
  return record;
}

export function parseBriefingEventRecord(value: unknown): BriefingEventRecord | null {
  if (!isRecord(value) || !hasExactKeys(value, EVENT_RECORD_KEYS)) return null;
  if (
    !isKey(value.id) ||
    !isKey(value.projectId) ||
    !isKey(value.dedupeKey) ||
    !isKey(value.sourceId) ||
    !isPositiveInt(value.sequence) ||
    !(
      value.previousEventId === null ||
      isKey(value.previousEventId)
    ) ||
    !(value.previousEventSha256 === null || isHex64(value.previousEventSha256)) ||
    (value.previousEventId === null) !== (value.previousEventSha256 === null) ||
    !oneOf(value.status, BRIEFING_STATUSES) ||
    !isText(value.summary) ||
    !isKey(value.owner) ||
    !oneOf(value.severity, BRIEFING_SEVERITIES) ||
    !isTimestamp(value.observedAt) ||
    !isHex64(value.contentSha256) ||
    typeof value.synthetic !== "boolean"
  ) {
    return null;
  }
  const record: BriefingEventRecord = {
    id: value.id,
    projectId: value.projectId,
    dedupeKey: value.dedupeKey,
    sourceId: value.sourceId,
    sequence: value.sequence,
    previousEventId: value.previousEventId,
    previousEventSha256: value.previousEventSha256,
    status: value.status,
    summary: value.summary,
    owner: value.owner,
    severity: value.severity,
    observedAt: value.observedAt,
    contentSha256: value.contentSha256,
    synthetic: value.synthetic,
  };
  if (computeBriefingEventSha256(record) !== record.contentSha256) return null;
  return record;
}

export function parseBriefingRunRecord(value: unknown): BriefingRunRecord | null {
  if (!isRecord(value) || !hasExactKeys(value, RUN_RECORD_KEYS)) return null;
  if (
    !isKey(value.id) ||
    !isKey(value.projectId) ||
    !isKey(value.audience) ||
    !(value.windowStart === null || isTimestamp(value.windowStart)) ||
    !isTimestamp(value.asOf) ||
    !isSortedUniqueKeyList(value.filters) ||
    !isPositiveInt(value.sequence) ||
    typeof value.synthetic !== "boolean"
  ) {
    return null;
  }
  const asOfMs = parseStrictTimestampMillis(value.asOf) as number;
  if (value.windowStart !== null) {
    const windowMs = parseStrictTimestampMillis(value.windowStart) as number;
    if (!(windowMs < asOfMs)) return null;
  }
  return {
    id: value.id,
    projectId: value.projectId,
    audience: value.audience,
    windowStart: value.windowStart,
    asOf: value.asOf,
    filters: [...value.filters],
    sequence: value.sequence,
    synthetic: value.synthetic,
  };
}

export function parseBriefingSendRequestRecord(
  value: unknown,
): BriefingSendRequestRecord | null {
  if (!isRecord(value) || !hasExactKeys(value, SEND_REQUEST_RECORD_KEYS)) return null;
  if (
    !isKey(value.id) ||
    !isKey(value.projectId) ||
    !isKey(value.briefingId) ||
    !(value.decisionId === null || isKey(value.decisionId)) ||
    value.object !== EXTERNAL_SEND_OBJECT ||
    value.purpose !== EXTERNAL_SEND_PURPOSE ||
    value.environment !== EXTERNAL_SEND_ENVIRONMENT ||
    !Array.isArray(value.scope) ||
    value.scope.length !== 1 ||
    value.scope[0] !== value.projectId ||
    !Array.isArray(value.permissions) ||
    value.permissions.length !== 1 ||
    value.permissions[0] !== EXTERNAL_SEND_PERMISSION ||
    !oneOf(value.risk, ["low", "medium", "high"] as const) ||
    !isUniqueKeyList(value.conditionsSatisfied, 64) ||
    !isTimestamp(value.requestedAt) ||
    typeof value.synthetic !== "boolean"
  ) {
    return null;
  }
  return {
    id: value.id,
    projectId: value.projectId,
    briefingId: value.briefingId,
    decisionId: value.decisionId,
    object: EXTERNAL_SEND_OBJECT,
    purpose: EXTERNAL_SEND_PURPOSE,
    scope: [value.projectId],
    environment: EXTERNAL_SEND_ENVIRONMENT,
    permissions: [EXTERNAL_SEND_PERMISSION],
    risk: value.risk,
    conditionsSatisfied: [...value.conditionsSatisfied],
    requestedAt: value.requestedAt,
    synthetic: value.synthetic,
  };
}

// ---- Derivation helpers ----------------------------------------------------------

type ParsedEvent = { record: BriefingEventRecord; observedMs: number };
type ParsedBriefing = {
  record: BriefingRunRecord;
  asOfMs: number;
  windowMs: number | null;
  conditionKey: string;
};
type SnapshotState = {
  eventId: string;
  sequence: number;
  status: BriefingStatus;
  summary: string;
  owner: string;
  severity: BriefingSeverity;
  observedAt: string;
  observedMs: number;
};

const ZERO_COUNTS: ChangeBriefingCounts = {
  briefings: 0,
  sources: 0,
  rawEvents: 0,
  uniqueEvents: 0,
  duplicateEvents: 0,
  dedupeKeys: 0,
  coveredDedupeKeys: 0,
  newEntries: 0,
  changedEntries: 0,
  persistentBlockerEntries: 0,
  exceptions: 0,
};

const ENTRY_TYPE_RANK: Readonly<Record<BriefingEntryType, number>> = {
  new: 0,
  changed: 1,
  persistent_blocker: 2,
};

function toSourceView(record: BriefingSourceRecord): BriefingSourceView {
  return {
    id: record.id,
    projectId: record.projectId,
    kind: record.kind,
    title: record.title,
    locator: record.locator,
    introducedAt: record.introducedAt,
    contentSha256: record.contentSha256,
    synthetic: record.synthetic,
  };
}

function toEventView(record: BriefingEventRecord): BriefingEventView {
  return {
    id: record.id,
    projectId: record.projectId,
    dedupeKey: record.dedupeKey,
    sourceId: record.sourceId,
    sequence: record.sequence,
    previousEventId: record.previousEventId,
    previousEventSha256: record.previousEventSha256,
    status: record.status,
    summary: record.summary,
    owner: record.owner,
    severity: record.severity,
    observedAt: record.observedAt,
    contentSha256: record.contentSha256,
    synthetic: record.synthetic,
  };
}

function toSnapshot(state: SnapshotState): BriefingSnapshotView {
  return {
    eventId: state.eventId,
    sequence: state.sequence,
    status: state.status,
    summary: state.summary,
    owner: state.owner,
    severity: state.severity,
    observedAt: state.observedAt,
  };
}

function statesEqual(before: SnapshotState, after: SnapshotState): boolean {
  return (
    before.status === after.status &&
    before.summary === after.summary &&
    before.owner === after.owner &&
    before.severity === after.severity
  );
}

function computeChangeKinds(
  before: SnapshotState,
  after: SnapshotState,
): BriefingChangeKind[] {
  const kinds: BriefingChangeKind[] = [];
  if (before.status !== after.status) kinds.push("status_changed");
  if (before.summary !== after.summary) kinds.push("summary_changed");
  if (before.owner !== after.owner) kinds.push("owner_changed");
  const beforeRank = severityRank(before.severity);
  const afterRank = severityRank(after.severity);
  if (afterRank > beforeRank) kinds.push("severity_worsened");
  else if (afterRank < beforeRank) kinds.push("severity_improved");
  return kinds;
}

function notRequestedSend(): BriefingExternalSendView {
  return {
    status: "not_requested",
    sent: false,
    localViewIsNotAuthorization: true,
    approvalIsNotAcceptance: true,
    requestId: null,
    briefingId: null,
    request: null,
    decisionId: null,
    decisionSource: null,
    decisionStatus: null,
    approvalState: null,
    acceptanceState: null,
    matchOutcome: null,
    matchAction: null,
  };
}

function blockedView(
  originEvidence: BriefingOriginEvidence,
  scopeProjectId: string | null,
  exceptions: BriefingException[],
): ChangeBriefingView {
  return {
    schema: CHANGE_BRIEFING_SCHEMA,
    origin: originFromEvidence(originEvidence),
    originEvidence,
    scopeProjectId,
    blocked: true,
    briefings: [],
    sources: [],
    events: [],
    dedupe: [],
    externalSend: null,
    counts: { ...ZERO_COUNTS },
    exceptions,
  };
}

/**
 * Pure derivation of the read-only change briefing view from append-only
 * records. Any integrity or comparability violation blocks the whole view
 * (no partial data is rendered).
 */
export function deriveChangeBriefing(
  inputs: ChangeBriefingInputs,
  options: ChangeBriefingOptions = {},
): ChangeBriefingView {
  const exceptions: BriefingException[] = [];
  const addException = (kind: BriefingExceptionKind, identity: string, message: string) => {
    exceptions.push({
      kind,
      identity: identity.length > 0 ? identity.slice(0, 128) : "unknown",
      message: message.length > 0 ? message.slice(0, 8192) : kind,
    });
  };
  const originFlags: boolean[] = [];

  const safeInputs = isRecord(inputs) ? inputs : {};
  if (!isRecord(inputs)) {
    addException("invalid_record", "inputs", "输入不是对象，按空输入处理");
  }
  const arrayInput = (field: keyof ChangeBriefingInputs): unknown[] => {
    const value = safeInputs[field];
    if (value === undefined) return [];
    if (Array.isArray(value)) return value;
    addException("invalid_record", String(field), `输入字段 ${field} 不是数组，按空输入处理`);
    return [];
  };

  const rawSources = arrayInput("sources");
  const rawEvents = arrayInput("events");
  const rawBriefings = arrayInput("briefings");
  const rawSendRequests = arrayInput("sendRequests");
  const rawDecisions = arrayInput("decisions");
  const rawRevocations = arrayInput("revocations");
  const rawConsumptions = arrayInput("consumptions");
  const rawExpiries = arrayInput("expiries");

  let explicitScope: string | null = null;
  if (options.scopeProjectId !== undefined && options.scopeProjectId !== null) {
    if (isKey(options.scopeProjectId)) explicitScope = options.scopeProjectId;
    else addException("invalid_record", "scopeProjectId", "scopeProjectId 非法，已忽略范围过滤");
  }

  // Phase 1: parse each record shape + content hashes.
  const parsedSources: BriefingSourceRecord[] = [];
  for (const raw of rawSources) {
    const parsed = parseBriefingSourceRecord(raw);
    if (parsed === null) {
      addException("invalid_record", exceptionIdentity(raw), "来源记录非法或内容哈希不匹配");
      continue;
    }
    originFlags.push(parsed.synthetic);
    parsedSources.push(parsed);
  }
  const parsedEvents: ParsedEvent[] = [];
  for (const raw of rawEvents) {
    const parsed = parseBriefingEventRecord(raw);
    if (parsed === null) {
      addException("invalid_record", exceptionIdentity(raw), "原始事件记录非法或内容哈希不匹配");
      continue;
    }
    originFlags.push(parsed.synthetic);
    parsedEvents.push({
      record: parsed,
      observedMs: parseStrictTimestampMillis(parsed.observedAt) as number,
    });
  }
  const parsedBriefings: ParsedBriefing[] = [];
  for (const raw of rawBriefings) {
    const parsed = parseBriefingRunRecord(raw);
    if (parsed === null) {
      addException("invalid_record", exceptionIdentity(raw), "简报运行记录非法");
      continue;
    }
    originFlags.push(parsed.synthetic);
    parsedBriefings.push({
      record: parsed,
      asOfMs: parseStrictTimestampMillis(parsed.asOf) as number,
      windowMs:
        parsed.windowStart === null
          ? null
          : (parseStrictTimestampMillis(parsed.windowStart) as number),
      conditionKey: computeBriefingConditionKey(parsed),
    });
  }
  const parsedSendRequests: BriefingSendRequestRecord[] = [];
  for (const raw of rawSendRequests) {
    const parsed = parseBriefingSendRequestRecord(raw);
    if (parsed === null) {
      addException("invalid_record", exceptionIdentity(raw), "外发请求记录非法");
      continue;
    }
    parsedSendRequests.push(parsed);
  }

  // Phase 2: project scope. Without an explicit scope all records must agree.
  let scopeProjectId: string | null = explicitScope;
  let sources = parsedSources;
  let events = parsedEvents;
  let briefings = parsedBriefings;
  let sendRequests = parsedSendRequests;
  if (scopeProjectId !== null) {
    const filterScope = <T>(
      records: T[],
      projectOf: (record: T) => string,
      idOf: (record: T) => string,
      label: string,
    ): T[] =>
      records.filter((record) => {
        const projectId = projectOf(record);
        if (projectId === scopeProjectId) return true;
        addException(
          "cross_project_record",
          idOf(record),
          `${label}记录 projectId=${projectId} 超出当前项目范围 ${scopeProjectId}`,
        );
        return false;
      });
    sources = filterScope(
      sources,
      (record) => record.projectId,
      (record) => record.id,
      "来源",
    );
    events = filterScope(
      events,
      (record) => record.record.projectId,
      (record) => record.record.id,
      "事件",
    );
    briefings = filterScope(
      briefings,
      (record) => record.record.projectId,
      (record) => record.record.id,
      "简报",
    );
    sendRequests = filterScope(
      sendRequests,
      (record) => record.projectId,
      (record) => record.id,
      "外发请求",
    );
  } else {
    const projectIds = new Set<string>();
    for (const record of parsedSources) projectIds.add(record.projectId);
    for (const record of parsedEvents) projectIds.add(record.record.projectId);
    for (const record of parsedBriefings) projectIds.add(record.record.projectId);
    for (const record of parsedSendRequests) projectIds.add(record.projectId);
    if (projectIds.size === 1) {
      scopeProjectId = [...projectIds][0] ?? null;
    } else if (projectIds.size > 1) {
      addException("cross_project_record", "scope", "记录跨越多个项目且未指定范围，已阻断");
    }
  }

  if (
    exceptions.length === 0 &&
    sources.length === 0 &&
    events.length === 0 &&
    briefings.length === 0 &&
    sendRequests.length === 0
  ) {
    scopeProjectId = null;
  }

  // Phase 3: sources (duplicates, kind/hash already parsed).
  const sourceById = new Map<string, BriefingSourceRecord>();
  for (const source of sources) {
    if (sourceById.has(source.id)) {
      addException("duplicate_id", source.id, "来源记录 id 重复，后续记录已忽略");
      continue;
    }
    sourceById.set(source.id, source);
  }
  const uniqueSources = [...sourceById.values()];

  // Phase 4: events (ids, source references, dedupe, chain, kind/status).
  const eventById = new Map<string, ParsedEvent>();
  const orderedEvents: ParsedEvent[] = [];
  for (const event of events) {
    if (eventById.has(event.record.id)) {
      addException("duplicate_id", event.record.id, "原始事件 id 重复，后续记录已忽略");
      continue;
    }
    eventById.set(event.record.id, event);
    orderedEvents.push(event);
  }

  for (const event of orderedEvents) {
    const source = sourceById.get(event.record.sourceId);
    if (!source) {
      addException(
        "source_missing",
        event.record.id,
        `事件引用的来源 ${event.record.sourceId} 不存在`,
      );
      continue;
    }
    if (source.projectId !== event.record.projectId) {
      addException(
        "project_mismatch",
        event.record.id,
        "事件 projectId 与来源记录不一致",
      );
    }
    if (!statusAllowedForKind(source.kind, event.record.status)) {
      addException(
        "invalid_record",
        event.record.id,
        `事件状态 ${event.record.status} 不适用于来源类型 ${source.kind}`,
      );
    }
  }

  // Dedupe groups in first-appearance order; duplicates must match the canonical hash.
  const dedupeGroups = new Map<string, ParsedEvent[]>();
  for (const event of orderedEvents) {
    const bucket = dedupeGroups.get(event.record.dedupeKey);
    if (bucket) bucket.push(event);
    else dedupeGroups.set(event.record.dedupeKey, [event]);
  }
  const canonicalEvents: ParsedEvent[] = [];
  const duplicateEventIds = new Set<string>();
  for (const [dedupeKey, group] of dedupeGroups) {
    const canonical = group[0];
    if (!canonical) continue;
    canonicalEvents.push(canonical);
    for (const event of group.slice(1)) {
      if (event.record.contentSha256 !== canonical.record.contentSha256) {
        addException(
          "conflicting_event",
          dedupeKey,
          `同一 dedupeKey 下事件 ${event.record.id} 与规范事件 ${canonical.record.id} 内容不一致`,
        );
      } else {
        duplicateEventIds.add(event.record.id);
      }
    }
  }

  // Per-source chain validation over canonical events (in append order).
  const canonicalBySource = new Map<string, ParsedEvent[]>();
  for (const event of canonicalEvents) {
    const chain = canonicalBySource.get(event.record.sourceId);
    if (chain) chain.push(event);
    else canonicalBySource.set(event.record.sourceId, [event]);
  }
  for (const [sourceId, chain] of canonicalBySource) {
    let previous: ParsedEvent | null = null;
    for (const event of chain) {
      const expectedSequence = previous ? previous.record.sequence + 1 : 1;
      const expectedPreviousId = previous ? previous.record.id : null;
      const expectedPreviousSha = previous ? previous.record.contentSha256 : null;
      if (event.record.sequence !== expectedSequence) {
        addException(
          "event_chain_broken",
          event.record.id,
          `来源 ${sourceId} 的事件序号应为 ${expectedSequence}，实际为 ${event.record.sequence}`,
        );
      } else if (
        event.record.previousEventId !== expectedPreviousId ||
        event.record.previousEventSha256 !== expectedPreviousSha
      ) {
        addException(
          "event_chain_broken",
          event.record.id,
          `来源 ${sourceId} 的事件前序引用与上一事件不一致`,
        );
      } else if (previous && event.observedMs < previous.observedMs) {
        addException(
          "event_time_order_broken",
          event.record.id,
          "事件 observedAt 早于同一来源上一事件",
        );
      }
      previous = event;
    }
  }

  // Phase 5: briefings (ids, sequence, same condition, asOf order).
  const briefingById = new Map<string, ParsedBriefing>();
  const briefingList: ParsedBriefing[] = [];
  for (const briefing of briefings) {
    if (briefingById.has(briefing.record.id)) {
      addException("duplicate_id", briefing.record.id, "简报 id 重复，后续记录已忽略");
      continue;
    }
    briefingById.set(briefing.record.id, briefing);
    briefingList.push(briefing);
  }
  briefingList.sort((left, right) => left.record.sequence - right.record.sequence);
  if (briefingList.length > 0) {
    const first = briefingList[0] as ParsedBriefing;
    if (first.record.sequence !== 1) {
      addException(
        "briefing_sequence_broken",
        first.record.id,
        `首个简报序号应为 1，实际为 ${first.record.sequence}`,
      );
    }
    for (let index = 1; index < briefingList.length; index += 1) {
      const previous = briefingList[index - 1] as ParsedBriefing;
      const current = briefingList[index] as ParsedBriefing;
      if (current.record.sequence === previous.record.sequence) {
        addException(
          "duplicate_briefing_sequence",
          current.record.id,
          `简报序号 ${current.record.sequence} 重复`,
        );
      } else if (current.record.sequence !== previous.record.sequence + 1) {
        addException(
          "briefing_sequence_broken",
          current.record.id,
          `简报序号应从 ${previous.record.sequence + 1} 连续递增，实际为 ${current.record.sequence}`,
        );
      }
      if (current.record.projectId !== first.record.projectId) {
        addException(
          "project_mismatch",
          current.record.id,
          "简报 projectId 与同系列首个简报不一致",
        );
      }
      if (current.conditionKey !== first.conditionKey) {
        addException(
          "condition_mismatch",
          current.record.id,
          "简报条件（项目/受众/窗口/过滤）与前一简报不一致，不能比较",
        );
      }
      if (!(current.asOfMs > previous.asOfMs)) {
        addException(
          "as_of_order_broken",
          current.record.id,
          "简报 asOf 必须严格晚于前一简报",
        );
      }
    }
  }

  // Phase 6: a single external-send request is allowed.
  const sendRequestIds = new Set<string>();
  for (const request of sendRequests) {
    if (sendRequestIds.has(request.id)) {
      addException("duplicate_id", request.id, "外发请求 id 重复");
    }
    sendRequestIds.add(request.id);
  }
  if (sendRequests.length > 1) {
    addException("contradictory_record", "sendRequests", "仅允许一条外发请求记录");
  }

  // Anything detected so far blocks the view before deriving entries.
  if (exceptions.length > 0) {
    return blockedView(originEvidenceFromFlags(originFlags), scopeProjectId, exceptions);
  }

  // ---- Snapshots -------------------------------------------------------------
  type Snapshot = {
    state: SnapshotState;
    source: BriefingSourceRecord;
    first: ParsedEvent;
  };
  const snapshotAt = (briefing: ParsedBriefing): Map<string, Snapshot> => {
    const snapshot = new Map<string, Snapshot>();
    for (const source of uniqueSources) {
      const chain = canonicalBySource.get(source.id) ?? [];
      if (chain.length === 0) continue;
      const eligible = chain.filter(
        (event) =>
          event.observedMs <= briefing.asOfMs &&
          (briefing.windowMs === null || event.observedMs >= briefing.windowMs),
      );
      const latest = eligible[eligible.length - 1];
      const first = chain[0];
      if (!latest || !first) continue;
      if (first.observedMs > briefing.asOfMs) continue;
      snapshot.set(source.id, {
        state: {
          eventId: latest.record.id,
          sequence: latest.record.sequence,
          status: latest.record.status,
          summary: latest.record.summary,
          owner: latest.record.owner,
          severity: latest.record.severity,
          observedAt: latest.record.observedAt,
          observedMs: latest.observedMs,
        },
        source,
        first,
      });
    }
    return snapshot;
  };
  const snapshots = briefingList.map((briefing) => snapshotAt(briefing));

  // A source present in the previous briefing must still be present later.
  for (let index = 1; index < briefingList.length; index += 1) {
    const previousSnapshot = snapshots[index - 1] as Map<string, Snapshot>;
    const currentSnapshot = snapshots[index] as Map<string, Snapshot>;
    for (const [sourceId] of previousSnapshot) {
      if (!currentSnapshot.has(sourceId)) {
        addException(
          "missing_previous_state",
          sourceId,
          "前一简报中的来源在当前快照中缺失，非撤回状态且无法解释",
        );
      }
    }
  }
  if (exceptions.length > 0) {
    return blockedView(originEvidenceFromFlags(originFlags), scopeProjectId, exceptions);
  }

  // ---- Entries per briefing --------------------------------------------------
  const briefingViews: BriefingView[] = [];
  for (let index = 0; index < briefingList.length; index += 1) {
    const briefing = briefingList[index] as ParsedBriefing;
    const currentSnapshot = snapshots[index] as Map<string, Snapshot>;
    const previousSnapshot = index > 0 ? (snapshots[index - 1] as Map<string, Snapshot>) : null;
    const entries: BriefingEntryView[] = [];
    let unchangedCount = 0;

    const buildEntry = (
      entryType: BriefingEntryType,
      current: Snapshot,
      before: Snapshot | null,
      changeKinds: BriefingChangeKind[],
    ): BriefingEntryView => {
      const refs: ParsedEvent[] = [];
      if (before) {
        const beforeEvent = eventById.get(before.state.eventId);
        if (beforeEvent) refs.push(beforeEvent);
      }
      const afterEvent = eventById.get(current.state.eventId);
      if (afterEvent && !refs.some((event) => event.record.id === afterEvent.record.id)) {
        refs.push(afterEvent);
      }
      const isPersistentBlocker = entryType === "persistent_blocker";
      const firstSeenMs = current.first.observedMs;
      const durationMs = isPersistentBlocker ? briefing.asOfMs - firstSeenMs : null;
      if (durationMs !== null && durationMs < 0) {
        addException(
          "contradictory_record",
          current.source.id,
          "阻塞持续时间为负，首次发现时间晚于 asOf",
        );
      }
      return {
        entryType,
        sourceKind: current.source.kind,
        sourceId: current.source.id,
        sourceTitle: current.source.title,
        sourceLocator: current.source.locator,
        sourceSha256: current.source.contentSha256,
        owner: current.state.owner,
        occurredAt: current.state.observedAt,
        before: before ? toSnapshot(before.state) : null,
        after: toSnapshot(current.state),
        eventRefs: refs.map((event) => ({
          eventId: event.record.id,
          sequence: event.record.sequence,
          contentSha256: event.record.contentSha256,
          observedAt: event.record.observedAt,
        })),
        changeKinds: [...changeKinds],
        firstSeenAt: isPersistentBlocker ? current.first.record.observedAt : null,
        durationMs,
      };
    };

    const sourceIds = [...new Set([...currentSnapshot.keys(), ...(previousSnapshot?.keys() ?? [])])].sort(
      compareText,
    );

    for (const sourceId of sourceIds) {
      const current = currentSnapshot.get(sourceId);
      const before = previousSnapshot?.get(sourceId) ?? null;
      if (!current) continue;
      if (previousSnapshot === null) {
        // Baseline briefing: only unresolved blockers are surfaced, as persistent.
        if (current.source.kind === "blocker" && current.state.status === "open") {
          entries.push(buildEntry("persistent_blocker", current, null, []));
        }
        continue;
      }
      if (!before) {
        entries.push(buildEntry("new", current, null, []));
        continue;
      }
      if (statesEqual(before.state, current.state)) {
        if (
          current.source.kind === "blocker" &&
          before.state.status === "open" &&
          current.state.status === "open"
        ) {
          // Counted as persistent, not "unchanged": summary buckets partition.
          entries.push(buildEntry("persistent_blocker", current, before, []));
        } else {
          unchangedCount += 1;
        }
        continue;
      }
      entries.push(
        buildEntry("changed", current, before, computeChangeKinds(before.state, current.state)),
      );
    }

    entries.sort((left, right) => {
      const rank =
        ENTRY_TYPE_RANK[left.entryType] - ENTRY_TYPE_RANK[right.entryType];
      return rank !== 0 ? rank : compareText(left.sourceId, right.sourceId);
    });

    let items = 0;
    let blockers = 0;
    for (const snapshot of currentSnapshot.values()) {
      if (snapshot.source.kind === "blocker") blockers += 1;
      else items += 1;
    }
    const summary: BriefingSummaryView = {
      newCount: entries.filter((entry) => entry.entryType === "new").length,
      changedCount: entries.filter((entry) => entry.entryType === "changed").length,
      persistentBlockerCount: entries.filter((entry) => entry.entryType === "persistent_blocker")
        .length,
      unchangedCount,
    };
    briefingViews.push({
      id: briefing.record.id,
      projectId: briefing.record.projectId,
      audience: briefing.record.audience,
      windowStart: briefing.record.windowStart,
      asOf: briefing.record.asOf,
      filters: [...briefing.record.filters],
      sequence: briefing.record.sequence,
      conditionKey: briefing.conditionKey,
      baseline: { items, blockers },
      entries,
      summary,
      synthetic: briefing.record.synthetic,
    });
  }

  if (exceptions.length > 0) {
    return blockedView(originEvidenceFromFlags(originFlags), scopeProjectId, exceptions);
  }

  // ---- Dedupe records + briefing coverage ------------------------------------
  const eventToDedupeKey = new Map<string, string>();
  for (const event of orderedEvents) {
    eventToDedupeKey.set(event.record.id, event.record.dedupeKey);
  }
  const coverage = new Map<string, { briefingId: string; sequence: number }>();
  for (const briefingView of briefingViews) {
    for (const entry of briefingView.entries) {
      for (const ref of entry.eventRefs) {
        const dedupeKey = eventToDedupeKey.get(ref.eventId);
        if (dedupeKey === undefined) continue;
        if (!coverage.has(dedupeKey)) {
          coverage.set(dedupeKey, {
            briefingId: briefingView.id,
            sequence: briefingView.sequence,
          });
        }
      }
    }
  }
  const dedupeViews: BriefingDedupeView[] = [];
  for (const [dedupeKey, group] of dedupeGroups) {
    const canonical = group[0] as ParsedEvent;
    const rawEventIds = group.map((event) => event.record.id);
    const duplicateIds = rawEventIds.filter((id) => duplicateEventIds.has(id));
    const covered = coverage.get(dedupeKey);
    dedupeViews.push({
      dedupeKey,
      canonicalEventId: canonical.record.id,
      rawEventIds,
      duplicateEventIds: duplicateIds,
      eventCount: rawEventIds.length,
      duplicateCount: duplicateIds.length,
      firstSeenAt: canonical.record.observedAt,
      lastSeenAt: canonical.record.observedAt,
      coveredByBriefingId: covered?.briefingId ?? null,
      coveredBySequence: covered?.sequence ?? null,
    });
  }

  // ---- Separate external-send authorization ----------------------------------
  let externalSend: BriefingExternalSendView = notRequestedSend();
  if (sendRequests.length === 1) {
    const request = sendRequests[0] as BriefingSendRequestRecord;
    const briefing = briefingById.get(request.briefingId);
    if (!briefing) {
      addException(
        "orphan_reference",
        request.id,
        `外发请求引用的简报 ${request.briefingId} 不存在`,
      );
    } else if (briefing.record.projectId !== request.projectId) {
      addException("project_mismatch", request.id, "外发请求 projectId 与简报不一致");
    } else {
      const context: BriefingRequestContext = {
        object: request.object,
        purpose: request.purpose,
        scope: [...request.scope],
        environment: request.environment,
        permissions: [...request.permissions],
        risk: request.risk,
        conditionsSatisfied: [...request.conditionsSatisfied],
        requestedAt: request.requestedAt,
      };
      const base: BriefingExternalSendView = {
        status: "awaiting_separate_authorization",
        sent: false,
        localViewIsNotAuthorization: true,
        approvalIsNotAcceptance: true,
        requestId: request.id,
        briefingId: request.briefingId,
        request: context,
        decisionId: request.decisionId,
        decisionSource: null,
        decisionStatus: null,
        approvalState: null,
        acceptanceState: null,
        matchOutcome: null,
        matchAction: "ask_user",
      };
      if (request.decisionId === null) {
        externalSend = base;
      } else {
        const decisionId = request.decisionId;
        const matchingDecisions = rawDecisions.filter(
          (raw) => isRecord(raw) && raw.id === decisionId,
        );
        if (matchingDecisions.length === 0) {
          addException(
            "orphan_reference",
            decisionId,
            `外发请求绑定的授权决定 ${decisionId} 不存在`,
          );
        } else {
          const referencesDecision = (raw: unknown): boolean =>
            isRecord(raw) && raw.decisionId === decisionId;
          const inbox = deriveDecisionInbox(
            {
              decisions: matchingDecisions,
              revocations: rawRevocations.filter(referencesDecision),
              consumptions: rawConsumptions.filter(referencesDecision),
              expiries: rawExpiries.filter(referencesDecision),
            },
            { scopeProjectId: null },
          );
          for (const issue of inbox.exceptions) {
            const mapped: BriefingExceptionKind =
              issue.kind === "duplicate_decision"
                ? "contradictory_record"
                : issue.kind === "duplicate_id"
                  ? "duplicate_id"
                  : issue.kind === "orphan_reference"
                    ? "orphan_reference"
                    : issue.kind === "project_mismatch"
                      ? "project_mismatch"
                      : issue.kind === "cross_project_record"
                        ? "cross_project_record"
                        : issue.kind === "contradictory_record"
                          ? "contradictory_record"
                          : "invalid_record";
            addException(mapped, issue.identity, issue.message);
          }
          const decisionView = inbox.decisions.find((entry) => entry.id === decisionId);
          if (!decisionView) {
            if (inbox.exceptions.length === 0) {
              addException(
                "orphan_reference",
                decisionId,
                `外发请求绑定的授权决定 ${decisionId} 无法解析`,
              );
            }
          } else if (decisionView.projectId !== scopeProjectId) {
            addException("project_mismatch", decisionId, "授权决定 projectId 与当前项目不一致");
          } else if (decisionView.acceptanceState === "accepted") {
            addException(
              "contradictory_record",
              decisionId,
              "外发尚未发送，授权决定不得标记为已验收",
            );
          } else {
            const evaluation = evaluateDecisionMatch(decisionView, context);
            let outcome: MatchOutcome = evaluation.outcome;
            let action: MatchAction = evaluation.action;
            let status: BriefingSendStatus;
            if (decisionView.source !== "user_explicit") {
              if (
                outcome === "rejected" ||
                outcome === "revoked" ||
                outcome === "expired" ||
                outcome === "one_time_consumed"
              ) {
                status = "rejected";
              } else {
                outcome = "unknown";
                action = "block";
                status = "awaiting_separate_authorization";
              }
            } else {
              status =
                outcome === "reuse" || outcome === "not_approved" || outcome === "unknown"
                  ? "awaiting_separate_authorization"
                  : "rejected";
            }
            externalSend = {
              ...base,
              status,
              decisionSource: decisionView.source,
              decisionStatus: decisionView.status,
              approvalState: decisionView.approvalState,
              acceptanceState: decisionView.acceptanceState,
              matchOutcome: outcome,
              matchAction: action,
            };
          }
        }
      }
    }
  }

  if (exceptions.length > 0) {
    return blockedView(originEvidenceFromFlags(originFlags), scopeProjectId, exceptions);
  }

  // ---- Final view ------------------------------------------------------------
  const sourceViews = uniqueSources.map(toSourceView);
  const eventViews = orderedEvents.map((event) => toEventView(event.record));
  let newEntries = 0;
  let changedEntries = 0;
  let persistentBlockerEntries = 0;
  for (const briefingView of briefingViews) {
    newEntries += briefingView.summary.newCount;
    changedEntries += briefingView.summary.changedCount;
    persistentBlockerEntries += briefingView.summary.persistentBlockerCount;
  }
  const coveredDedupeKeys = dedupeViews.filter(
    (entry) => entry.coveredByBriefingId !== null,
  ).length;
  const counts: ChangeBriefingCounts = {
    briefings: briefingViews.length,
    sources: sourceViews.length,
    rawEvents: eventViews.length,
    uniqueEvents: dedupeViews.length,
    duplicateEvents: dedupeViews.reduce((sum, entry) => sum + entry.duplicateCount, 0),
    dedupeKeys: dedupeViews.length,
    coveredDedupeKeys,
    newEntries,
    changedEntries,
    persistentBlockerEntries,
    exceptions: 0,
  };
  const originEvidence = originEvidenceFromFlags(originFlags);
  return {
    schema: CHANGE_BRIEFING_SCHEMA,
    origin: originFromEvidence(originEvidence),
    originEvidence,
    scopeProjectId,
    blocked: false,
    briefings: briefingViews,
    sources: sourceViews,
    events: eventViews,
    dedupe: dedupeViews,
    externalSend,
    counts,
    exceptions: [],
  };
}

type BriefingRequestContext = DecisionRequestContext;
