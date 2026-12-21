import type {
  PaChangeBriefingDto,
  PaChangeBriefingEntryTypeDto,
  PaChangeBriefingExceptionKindDto,
} from "../ipc";

export const CHANGE_BRIEFING_ORIGINS = ["synthetic", "real", "mixed", "unknown"] as const;
export const CHANGE_BRIEFING_SOURCE_KINDS = [
  "outcome",
  "deliverable",
  "acceptance",
  "blocker",
] as const;
export const CHANGE_BRIEFING_ITEM_STATUSES = [
  "active",
  "completed",
  "withdrawn",
  "invalidated",
  "reopened",
] as const;
export const CHANGE_BRIEFING_BLOCKER_STATUSES = ["open", "resolved"] as const;
export const CHANGE_BRIEFING_SEVERITIES = ["low", "medium", "high", "critical"] as const;
export const CHANGE_BRIEFING_ENTRY_TYPES = ["new", "changed", "persistent_blocker"] as const;
export const CHANGE_BRIEFING_CHANGE_KINDS = [
  "status_changed",
  "summary_changed",
  "owner_changed",
  "severity_worsened",
  "severity_improved",
] as const;
// D3 is read-only and carries no verified external-send authorization proof.
export const CHANGE_BRIEFING_SEND_STATUSES = [
  "not_requested",
  "awaiting_separate_authorization",
  "rejected",
] as const;
export const CHANGE_BRIEFING_EXCEPTION_KINDS: readonly PaChangeBriefingExceptionKindDto[] = [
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
];
const DECISION_SOURCES = [
  "user_explicit",
  "long_term_authorization",
  "supervisor_delegation",
  "rejection",
] as const;
const DECISION_STATUSES = ["active", "revoked", "expired", "rejected", "consumed"] as const;
const APPROVAL_STATES = ["pending", "approved", "rejected"] as const;
const ACCEPTANCE_STATES = ["pending", "accepted", "rejected"] as const;
const MATCH_OUTCOMES = [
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
const MATCH_ACTIONS = ["reuse", "ask_user", "block"] as const;

const EXTERNAL_SEND_OBJECT = "change_briefing.external_send";
const EXTERNAL_SEND_PURPOSE = "external_share";
const EXTERNAL_SEND_ENVIRONMENT = "production";
const EXTERNAL_SEND_PERMISSION = "external_send";

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Rec, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && [...value].length <= 8192;
}

function isKey(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
}

function isRef(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,511}$/.test(value) &&
    !value.includes("..")
  );
}

function isHex64(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function isEnum<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

const TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/;

function timestampMillis(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = TIMESTAMP_RE.exec(value);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > daysInMonth) return null;
  const millis = match[7] === undefined ? 0 : Number(match[7].padEnd(3, "0"));
  const offset = match[8] ?? "Z";
  let offsetSeconds = 0;
  if (offset !== "Z") {
    const sign = offset.startsWith("+") ? 1 : -1;
    const hours = Number(offset.slice(1, 3));
    const minutes = Number(offset.slice(4, 6));
    if (hours > 23 || minutes > 59) return null;
    offsetSeconds = sign * (hours * 3600 + minutes * 60);
  }
  const utc = Date.UTC(year, month - 1, day, hour, minute, second, millis);
  return utc - offsetSeconds * 1000;
}

// ---- Self-contained SHA-256 (synchronous, works in the renderer) -----------------

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function utf8Bytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function sha256Hex(value: string): string {
  const bytes = utf8Bytes(value);
  const bitLength = bytes.length * 8;
  let paddedLength = bytes.length + 1;
  while (paddedLength % 64 !== 56) paddedLength += 1;
  const data = new Uint8Array(paddedLength + 8);
  data.set(bytes);
  data[bytes.length] = 0x80;
  const view = new DataView(data.buffer);
  view.setUint32(paddedLength + 4, bitLength >>> 0, false);
  view.setUint32(paddedLength, Math.floor(bitLength / 0x100000000), false);
  const state = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  const wAt = (index: number): number => w[index] as number;
  const kAt = (index: number): number => K[index] as number;
  const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));
  for (let offset = 0; offset < data.length; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      w[index] = view.getUint32(offset + index * 4, false);
    }
    for (let index = 16; index < 64; index += 1) {
      const x = wAt(index - 15);
      const y = wAt(index - 2);
      const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3);
      const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10);
      w[index] = (wAt(index - 16) + s0 + wAt(index - 7) + s1) >>> 0;
    }
    let a = state[0] as number;
    let b = state[1] as number;
    let c = state[2] as number;
    let d = state[3] as number;
    let e = state[4] as number;
    let f = state[5] as number;
    let g = state[6] as number;
    let h = state[7] as number;
    for (let index = 0; index < 64; index += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + kAt(index) + wAt(index)) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    state[0] = ((state[0] as number) + a) >>> 0;
    state[1] = ((state[1] as number) + b) >>> 0;
    state[2] = ((state[2] as number) + c) >>> 0;
    state[3] = ((state[3] as number) + d) >>> 0;
    state[4] = ((state[4] as number) + e) >>> 0;
    state[5] = ((state[5] as number) + f) >>> 0;
    state[6] = ((state[6] as number) + g) >>> 0;
    state[7] = ((state[7] as number) + h) >>> 0;
  }
  let out = "";
  for (const word of state) out += word.toString(16).padStart(8, "0");
  return out;
}

function jsonString(value: string): string {
  return JSON.stringify(value);
}

function optStringJson(value: string | null): string {
  return value === null ? "null" : JSON.stringify(value);
}

function computeSourceSha256(source: SourceRow): string {
  return sha256Hex(
    `[${jsonString(source.id)},${jsonString(source.projectId)},${jsonString(source.kind)},${jsonString(
      source.title,
    )},${jsonString(source.locator)},${jsonString(source.introducedAt)}]`,
  );
}

function computeEventSha256(event: EventRow): string {
  return sha256Hex(
    `[${jsonString(event.projectId)},${jsonString(event.dedupeKey)},${jsonString(
      event.sourceId,
    )},${event.sequence},${optStringJson(event.previousEventId)},${optStringJson(
      event.previousEventSha256,
    )},${jsonString(event.status)},${jsonString(event.summary)},${jsonString(
      event.owner,
    )},${jsonString(event.severity)},${jsonString(event.observedAt)}]`,
  );
}

function computeConditionKey(
  projectId: string,
  audience: string,
  windowStart: string | null,
  filters: readonly string[],
): string {
  return sha256Hex(
    `[${jsonString(projectId)},${jsonString(audience)},${optStringJson(windowStart)},${JSON.stringify(
      filters,
    )}]`,
  );
}

// ---- Deep equality ---------------------------------------------------------------

export function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    return left.every((value, index) => deepEqual(value, right[index]));
  }
  if (typeof left === "object") {
    const a = left as Rec;
    const b = right as Rec;
    const aKeys = Object.keys(a);
    if (aKeys.length !== Object.keys(b).length) return false;
    return aKeys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && deepEqual(a[key], b[key]));
  }
  return false;
}

// ---- Parsed rows -----------------------------------------------------------------

interface SourceRow {
  id: string;
  projectId: string;
  kind: string;
  title: string;
  locator: string;
  introducedAt: string;
  contentSha256: string;
  synthetic: boolean;
}

interface EventRow {
  id: string;
  projectId: string;
  dedupeKey: string;
  sourceId: string;
  sequence: number;
  previousEventId: string | null;
  previousEventSha256: string | null;
  status: string;
  summary: string;
  owner: string;
  severity: string;
  observedAt: string;
  contentSha256: string;
  observedMs: number;
  synthetic: boolean;
}

interface BriefingRow {
  id: string;
  projectId: string;
  audience: string;
  windowStart: string | null;
  asOf: string;
  filters: string[];
  sequence: number;
  conditionKey: string;
  asOfMs: number;
  windowMs: number | null;
  synthetic: boolean;
}

interface SnapshotState {
  eventId: string;
  sequence: number;
  status: string;
  summary: string;
  owner: string;
  severity: string;
  observedAt: string;
}

interface SnapshotEntry {
  state: SnapshotState;
  firstIdx: number;
  eventIdx: number;
}

function parseSource(value: unknown): SourceRow | null {
  if (!isRecord(value)) return null;
  if (
    !exactKeys(value, [
      "id",
      "projectId",
      "kind",
      "title",
      "locator",
      "introducedAt",
      "contentSha256",
      "synthetic",
    ])
  ) {
    return null;
  }
  const { id, projectId, kind, title, locator, introducedAt, contentSha256, synthetic } = value;
  if (
    !isKey(id) ||
    !isKey(projectId) ||
    !isEnum(kind, CHANGE_BRIEFING_SOURCE_KINDS) ||
    !isText(title) ||
    !isRef(locator) ||
    timestampMillis(introducedAt) === null ||
    !isHex64(contentSha256) ||
    typeof synthetic !== "boolean"
  ) {
    return null;
  }
  const row: SourceRow = {
    id,
    projectId,
    kind,
    title,
    locator,
    introducedAt: introducedAt as string,
    contentSha256,
    synthetic,
  };
  return computeSourceSha256(row) === row.contentSha256 ? row : null;
}

function parseEvent(value: unknown): EventRow | null {
  if (!isRecord(value)) return null;
  if (
    !exactKeys(value, [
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
    ])
  ) {
    return null;
  }
  const {
    id,
    projectId,
    dedupeKey,
    sourceId,
    sequence,
    previousEventId,
    previousEventSha256,
    status,
    summary,
    owner,
    severity,
    observedAt,
    contentSha256,
    synthetic,
  } = value;
  if (
    !isKey(id) ||
    !isKey(projectId) ||
    !isKey(dedupeKey) ||
    !isKey(sourceId) ||
    !isPositiveInt(sequence) ||
    !(previousEventId === null || isKey(previousEventId)) ||
    !(previousEventSha256 === null || isHex64(previousEventSha256)) ||
    (previousEventId === null) !== (previousEventSha256 === null) ||
    !(
      isEnum(status, CHANGE_BRIEFING_ITEM_STATUSES) ||
      isEnum(status, CHANGE_BRIEFING_BLOCKER_STATUSES)
    ) ||
    !isText(summary) ||
    !isKey(owner) ||
    !isEnum(severity, CHANGE_BRIEFING_SEVERITIES) ||
    !isHex64(contentSha256) ||
    typeof synthetic !== "boolean"
  ) {
    return null;
  }
  const observedMs = timestampMillis(observedAt);
  if (observedMs === null) return null;
  const row: EventRow = {
    id,
    projectId,
    dedupeKey,
    sourceId,
    sequence,
    previousEventId: previousEventId as string | null,
    previousEventSha256: previousEventSha256 as string | null,
    status,
    summary,
    owner,
    severity,
    observedAt: observedAt as string,
    contentSha256,
    observedMs,
    synthetic,
  };
  return computeEventSha256(row) === row.contentSha256 ? row : null;
}

function parseBriefing(value: unknown, index: number): BriefingRow | null {
  if (!isRecord(value)) return null;
  if (
    !exactKeys(value, [
      "id",
      "projectId",
      "audience",
      "windowStart",
      "asOf",
      "filters",
      "sequence",
      "conditionKey",
      "baseline",
      "entries",
      "summary",
      "synthetic",
    ])
  ) {
    return null;
  }
  const {
    id,
    projectId,
    audience,
    windowStart,
    asOf,
    filters,
    sequence,
    conditionKey,
    baseline,
    entries,
    summary,
    synthetic,
  } = value;
  if (
    !isKey(id) ||
    !isKey(projectId) ||
    !isKey(audience) ||
    !(windowStart === null || timestampMillis(windowStart) !== null) ||
    !isHex64(conditionKey) ||
    !isPositiveInt(sequence) ||
    sequence !== index + 1 ||
    !Array.isArray(filters) ||
    filters.length > 64 ||
    !isRecord(baseline) ||
    !Array.isArray(entries) ||
    !isRecord(summary) ||
    typeof synthetic !== "boolean"
  ) {
    return null;
  }
  const asOfMs = timestampMillis(asOf);
  if (asOfMs === null) return null;
  const parsedFilters: string[] = [];
  for (const entry of filters) {
    if (!isKey(entry)) return null;
    if (parsedFilters.length > 0 && !((parsedFilters[parsedFilters.length - 1] as string) < entry)) {
      return null;
    }
    parsedFilters.push(entry);
  }
  let windowMs: number | null = null;
  if (windowStart !== null) {
    windowMs = timestampMillis(windowStart);
    if (windowMs === null || !(windowMs < asOfMs)) return null;
  }
  const expectedKey = computeConditionKey(
    projectId,
    audience,
    windowStart as string | null,
    parsedFilters,
  );
  if (expectedKey !== conditionKey) return null;
  return {
    id,
    projectId,
    audience,
    windowStart: windowStart as string | null,
    asOf: asOf as string,
    filters: parsedFilters,
    sequence,
    conditionKey,
    asOfMs,
    windowMs,
    synthetic,
  };
}

function parseExceptions(value: unknown): number | null {
  if (!Array.isArray(value)) return null;
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    if (!exactKeys(entry, ["kind", "identity", "message"])) return null;
    if (!isEnum(entry.kind, CHANGE_BRIEFING_EXCEPTION_KINDS)) return null;
    if (typeof entry.identity !== "string" || entry.identity.length === 0 || entry.identity.length > 128) {
      return null;
    }
    if (!isText(entry.message)) return null;
  }
  return value.length;
}

function scopeAllows(scope: string | null, project: string, series: { value: string | null }): boolean {
  if (scope !== null) return project === scope;
  if (series.value !== null) return project === series.value;
  series.value = project;
  return true;
}

function snapshotJson(state: SnapshotState): Rec {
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

function stateEquals(left: SnapshotState, right: SnapshotState): boolean {
  return (
    left.status === right.status &&
    left.summary === right.summary &&
    left.owner === right.owner &&
    left.severity === right.severity
  );
}

const SEVERITY_RANK: Readonly<Record<string, number>> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

function changeKinds(before: SnapshotState, after: SnapshotState): string[] {
  const kinds: string[] = [];
  if (before.status !== after.status) kinds.push("status_changed");
  if (before.summary !== after.summary) kinds.push("summary_changed");
  if (before.owner !== after.owner) kinds.push("owner_changed");
  const beforeRank = SEVERITY_RANK[before.severity] ?? 0;
  const afterRank = SEVERITY_RANK[after.severity] ?? 0;
  if (afterRank > beforeRank) kinds.push("severity_worsened");
  else if (afterRank < beforeRank) kinds.push("severity_improved");
  return kinds;
}

const ENTRY_RANK: Readonly<Record<PaChangeBriefingEntryTypeDto, number>> = {
  new: 0,
  changed: 1,
  persistent_blocker: 2,
};

interface SnapshotEntryWithFirst extends SnapshotEntry {
  firstIdx: number;
}

function buildEntry(
  entryType: PaChangeBriefingEntryTypeDto,
  source: SourceRow,
  events: EventRow[],
  briefing: BriefingRow,
  current: SnapshotEntryWithFirst,
  before: SnapshotEntryWithFirst | null,
  kinds: readonly string[],
): { value: Rec; refs: number[] } | null {
  const refs: number[] = [];
  if (before !== null) refs.push(before.eventIdx);
  if (refs[refs.length - 1] !== current.eventIdx) refs.push(current.eventIdx);
  const isPersistentBlocker = entryType === "persistent_blocker";
  const first = events[current.firstIdx];
  if (first === undefined) return null;
  let durationMs: number | null = null;
  if (isPersistentBlocker) {
    const duration = briefing.asOfMs - first.observedMs;
    if (duration < 0) return null;
    durationMs = duration;
  }
  const eventRefs = [];
  for (const index of refs) {
    const event = events[index];
    if (event === undefined) return null;
    eventRefs.push({
      eventId: event.id,
      sequence: event.sequence,
      contentSha256: event.contentSha256,
      observedAt: event.observedAt,
    });
  }
  const value: Rec = {
    entryType,
    sourceKind: source.kind,
    sourceId: source.id,
    sourceTitle: source.title,
    sourceLocator: source.locator,
    sourceSha256: source.contentSha256,
    owner: current.state.owner,
    occurredAt: current.state.observedAt,
    before: before === null ? null : snapshotJson(before.state),
    after: snapshotJson(current.state),
    eventRefs,
    changeKinds: [...kinds],
    firstSeenAt: isPersistentBlocker ? first.observedAt : null,
    durationMs,
  };
  return { value, refs };
}

function validateExternalSend(
  value: unknown,
  scope: string | null,
  briefings: readonly BriefingRow[],
): boolean {
  if (!isRecord(value)) return false;
  if (
    !exactKeys(value, [
      "status",
      "sent",
      "localViewIsNotAuthorization",
      "approvalIsNotAcceptance",
      "requestId",
      "briefingId",
      "request",
      "decisionId",
      "decisionSource",
      "decisionStatus",
      "approvalState",
      "acceptanceState",
      "matchOutcome",
      "matchAction",
    ])
  ) {
    return false;
  }
  if (
    !isEnum(value.status, CHANGE_BRIEFING_SEND_STATUSES) ||
    value.sent !== false ||
    value.localViewIsNotAuthorization !== true ||
    value.approvalIsNotAcceptance !== true
  ) {
    return false;
  }
  const nullableKey = (input: unknown): input is string | null => input === null || isKey(input);
  const nullableEnum = <T extends string>(input: unknown, allowed: readonly T[]): input is T | null =>
    input === null || isEnum(input, allowed);
  if (
    !nullableKey(value.requestId) ||
    !nullableKey(value.briefingId) ||
    !nullableKey(value.decisionId) ||
    !nullableEnum(value.decisionSource, DECISION_SOURCES) ||
    !nullableEnum(value.decisionStatus, DECISION_STATUSES) ||
    !nullableEnum(value.approvalState, APPROVAL_STATES) ||
    !nullableEnum(value.acceptanceState, ACCEPTANCE_STATES) ||
    !nullableEnum(value.matchOutcome, MATCH_OUTCOMES) ||
    !nullableEnum(value.matchAction, MATCH_ACTIONS)
  ) {
    return false;
  }
  if (value.request === null) {
    return (
      value.status === "not_requested" &&
      value.requestId === null &&
      value.briefingId === null &&
      value.decisionId === null &&
      value.decisionSource === null &&
      value.decisionStatus === null &&
      value.approvalState === null &&
      value.acceptanceState === null &&
      value.matchOutcome === null &&
      value.matchAction === null
    );
  }
  if (value.status === "not_requested") return false;
  if (value.requestId === null) return false;
  const briefingId = value.briefingId;
  if (briefingId === null) return false;
  const briefing = briefings.find((entry) => entry.id === briefingId);
  if (briefing === undefined) return false;
  if (scope !== briefing.projectId) return false;
  if (!isRecord(value.request)) return false;
  const request = value.request;
  if (
    !exactKeys(request, [
      "object",
      "purpose",
      "scope",
      "environment",
      "permissions",
      "risk",
      "conditionsSatisfied",
      "requestedAt",
    ])
  ) {
    return false;
  }
  if (
    request.object !== EXTERNAL_SEND_OBJECT ||
    request.purpose !== EXTERNAL_SEND_PURPOSE ||
    request.environment !== EXTERNAL_SEND_ENVIRONMENT ||
    !Array.isArray(request.scope) ||
    request.scope.length !== 1 ||
    request.scope[0] !== briefing.projectId ||
    !Array.isArray(request.permissions) ||
    request.permissions.length !== 1 ||
    request.permissions[0] !== EXTERNAL_SEND_PERMISSION ||
    !isEnum(request.risk, ["low", "medium", "high"] as const) ||
    !Array.isArray(request.conditionsSatisfied) ||
    request.conditionsSatisfied.length > 64 ||
    timestampMillis(request.requestedAt) === null
  ) {
    return false;
  }
  const seenConditions = new Set<string>();
  for (const condition of request.conditionsSatisfied) {
    if (!isKey(condition) || seenConditions.has(condition)) return false;
    seenConditions.add(condition);
  }
  const {
    decisionId,
    decisionSource,
    decisionStatus,
    approvalState,
    acceptanceState,
    matchOutcome,
    matchAction,
    status,
  } = value;
  if (decisionId === null) {
    return (
      decisionSource === null &&
      decisionStatus === null &&
      approvalState === null &&
      acceptanceState === null &&
      matchOutcome === null &&
      matchAction === "ask_user" &&
      status === "awaiting_separate_authorization"
    );
  }
  if (
    decisionSource === null ||
    decisionStatus === null ||
    approvalState === null ||
    acceptanceState === null ||
    matchOutcome === null ||
    matchAction === null
  ) {
    return false;
  }
  if (acceptanceState === "accepted") return false;
  const rejectionSource = decisionSource === "rejection";
  const rejectedStatus = decisionStatus === "rejected";
  if (rejectionSource !== rejectedStatus) return false;
  if (rejectedStatus !== (approvalState === "rejected")) return false;
  const expectedAction =
    matchOutcome === "reuse" ? "reuse" : matchOutcome === "unknown" ? "block" : "ask_user";
  if (matchAction !== expectedAction) return false;
  const expectedStatus =
    matchOutcome === "reuse" || matchOutcome === "not_approved" || matchOutcome === "unknown"
      ? "awaiting_separate_authorization"
      : "rejected";
  if (status !== expectedStatus) return false;
  if (decisionSource !== "user_explicit") {
    if (decisionSource === "rejection") {
      return (
        matchOutcome === "rejected" &&
        decisionStatus === "rejected" &&
        approvalState === "rejected"
      );
    }
    return (
      matchOutcome === "unknown" ||
      (matchOutcome === "revoked" && decisionStatus === "revoked") ||
      (matchOutcome === "expired" &&
        (decisionStatus === "expired" || decisionStatus === "active")) ||
      (matchOutcome === "one_time_consumed" && decisionStatus === "consumed")
    );
  }
  switch (matchOutcome) {
    case "reuse":
      return decisionStatus === "active" && approvalState === "approved";
    case "not_approved":
      return approvalState !== "approved";
    case "unknown":
      return true;
    case "revoked":
      return decisionStatus === "revoked";
    case "expired":
      return decisionStatus === "expired" || decisionStatus === "active";
    case "one_time_consumed":
      return decisionStatus === "consumed";
    case "object_mismatch":
    case "purpose_mismatch":
    case "environment_mismatch":
    case "scope_expanded":
    case "permission_mismatch":
    case "risk_exceeded":
    case "condition_unmet":
      return decisionStatus === "active" && approvalState === "approved";
    default:
      return false;
  }
}

/**
 * Render-time fail-closed validation of the `changeBriefing` IPC payload.
 * Mirrors the PA derivation and the Rust host validator; returns `null` on any
 * mismatch so the view renders only the frozen error state.
 */
export function readChangeBriefing(data: unknown): PaChangeBriefingDto | null {
  if (!isRecord(data)) return null;
  if (
    !exactKeys(data, [
      "schema",
      "origin",
      "originEvidence",
      "scopeProjectId",
      "blocked",
      "briefings",
      "sources",
      "events",
      "dedupe",
      "externalSend",
      "counts",
      "exceptions",
    ])
  ) {
    return null;
  }
  if (data.schema !== "pa-change-briefing/v1") return null;
  if (!isEnum(data.origin, CHANGE_BRIEFING_ORIGINS)) return null;
  const originEvidence = data.originEvidence;
  if (
    !isRecord(originEvidence) ||
    !exactKeys(originEvidence, ["syntheticRecords", "realRecords"]) ||
    !isNonNegativeInt(originEvidence.syntheticRecords) ||
    !isNonNegativeInt(originEvidence.realRecords)
  ) {
    return null;
  }
  const syntheticRecords = originEvidence.syntheticRecords;
  const realRecords = originEvidence.realRecords;
  const expectedOrigin =
    syntheticRecords === 0 && realRecords === 0
      ? "unknown"
      : realRecords === 0
        ? "synthetic"
        : syntheticRecords === 0
          ? "real"
          : "mixed";
  if (data.origin !== expectedOrigin) return null;
  if (!(data.scopeProjectId === null || isKey(data.scopeProjectId))) return null;
  if (typeof data.blocked !== "boolean") return null;
  const exceptionCount = parseExceptions(data.exceptions);
  if (exceptionCount === null) return null;
  if (
    !Array.isArray(data.briefings) ||
    !Array.isArray(data.sources) ||
    !Array.isArray(data.events) ||
    !Array.isArray(data.dedupe) ||
    !isRecord(data.counts)
  ) {
    return null;
  }
  const zeroCounts = {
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
  if (
    !exactKeys(data.counts, [
      "briefings",
      "sources",
      "rawEvents",
      "uniqueEvents",
      "duplicateEvents",
      "dedupeKeys",
      "coveredDedupeKeys",
      "newEntries",
      "changedEntries",
      "persistentBlockerEntries",
      "exceptions",
    ])
  ) {
    return null;
  }
  if (data.blocked) {
    if (
      exceptionCount === 0 ||
      data.briefings.length > 0 ||
      data.sources.length > 0 ||
      data.events.length > 0 ||
      data.dedupe.length > 0 ||
      data.externalSend !== null ||
      !deepEqual(data.counts, zeroCounts)
    ) {
      return null;
    }
    return data as unknown as PaChangeBriefingDto;
  }
  if (exceptionCount !== 0) return null;

  const scope = data.scopeProjectId as string | null;
  const series = { value: null as string | null };
  const sources: SourceRow[] = [];
  const seenSources = new Set<string>();
  for (const value of data.sources) {
    const source = parseSource(value);
    if (source === null || seenSources.has(source.id)) return null;
    if (!scopeAllows(scope, source.projectId, series)) return null;
    seenSources.add(source.id);
    sources.push(source);
  }
  const events: EventRow[] = [];
  const seenEvents = new Set<string>();
  for (const value of data.events) {
    const event = parseEvent(value);
    if (event === null || seenEvents.has(event.id)) return null;
    if (!scopeAllows(scope, event.projectId, series)) return null;
    seenEvents.add(event.id);
    events.push(event);
  }
  const briefings: BriefingRow[] = [];
  for (let index = 0; index < data.briefings.length; index += 1) {
    const briefing = parseBriefing(data.briefings[index], index);
    if (briefing === null) return null;
    if (!scopeAllows(scope, briefing.projectId, series)) return null;
    briefings.push(briefing);
  }
  const visibleRecords = [...sources, ...events, ...briefings];
  const actualSynthetic = visibleRecords.filter((record) => record.synthetic).length;
  const actualReal = visibleRecords.length - actualSynthetic;
  if (syntheticRecords !== actualSynthetic || realRecords !== actualReal) return null;
  const recordProjects = [
    ...sources.map((source) => source.projectId),
    ...events.map((event) => event.projectId),
    ...briefings.map((briefing) => briefing.projectId),
  ];
  if (recordProjects.length === 0) {
    if (scope !== null) return null;
  } else if (scope === null || recordProjects.some((projectId) => projectId !== scope)) {
    return null;
  }
  if (briefings.length > 0) {
    const first = briefings[0] as BriefingRow;
    for (let index = 0; index < briefings.length; index += 1) {
      const briefing = briefings[index] as BriefingRow;
      if (briefing.projectId !== first.projectId || briefing.conditionKey !== first.conditionKey) {
        return null;
      }
      if (index > 0 && !(briefing.asOfMs > (briefings[index - 1] as BriefingRow).asOfMs)) {
        return null;
      }
    }
  }

  const sourceById = new Map(sources.map((source) => [source.id, source]));
  for (const event of events) {
    const source = sourceById.get(event.sourceId);
    if (source === undefined || source.projectId !== event.projectId) return null;
    const statusAllowed =
      source.kind === "blocker"
        ? isEnum(event.status, CHANGE_BRIEFING_BLOCKER_STATUSES)
        : isEnum(event.status, CHANGE_BRIEFING_ITEM_STATUSES);
    if (!statusAllowed) return null;
  }

  interface Group {
    key: string;
    indices: number[];
  }
  const groupIndex = new Map<string, number>();
  const groups: Group[] = [];
  events.forEach((event, index) => {
    const slot = groupIndex.get(event.dedupeKey);
    if (slot !== undefined) {
      (groups[slot] as Group).indices.push(index);
    } else {
      groupIndex.set(event.dedupeKey, groups.length);
      groups.push({ key: event.dedupeKey, indices: [index] });
    }
  });
  for (const group of groups) {
    const canonical = events[group.indices[0] as number];
    if (canonical === undefined) return null;
    for (const index of group.indices.slice(1)) {
      const duplicate = events[index];
      if (duplicate === undefined || duplicate.contentSha256 !== canonical.contentSha256) {
        return null;
      }
    }
  }
  const canonicalBySource = new Map<string, number[]>();
  for (const group of groups) {
    const index = group.indices[0] as number;
    const canonical = events[index];
    if (canonical === undefined) return null;
    const sourceId = canonical.sourceId;
    const chain = canonicalBySource.get(sourceId);
    if (chain === undefined) canonicalBySource.set(sourceId, [index]);
    else chain.push(index);
  }
  for (const chain of canonicalBySource.values()) {
    let previous: EventRow | null = null;
    for (const index of chain) {
      const event = events[index];
      if (event === undefined) return null;
      if (previous === null) {
        if (
          event.sequence !== 1 ||
          event.previousEventId !== null ||
          event.previousEventSha256 !== null
        ) {
          return null;
        }
      } else if (
        event.sequence !== previous.sequence + 1 ||
        event.previousEventId !== previous.id ||
        event.previousEventSha256 !== previous.contentSha256 ||
        event.observedMs < previous.observedMs
      ) {
        return null;
      }
      previous = event;
    }
  }

  const snapshots: Array<Map<string, SnapshotEntryWithFirst>> = [];
  for (const briefing of briefings) {
    const map = new Map<string, SnapshotEntryWithFirst>();
    for (const source of sources) {
      const chain = canonicalBySource.get(source.id);
      if (chain === undefined || chain.length === 0) continue;
      const firstIdx = chain[0] as number;
      const firstEvent = events[firstIdx];
      if (firstEvent === undefined) continue;
      if (firstEvent.observedMs > briefing.asOfMs) continue;
      let latest = -1;
      for (const index of chain) {
        const event = events[index];
        if (event === undefined) return null;
        if (event.observedMs > briefing.asOfMs) continue;
        if (briefing.windowMs !== null && event.observedMs < briefing.windowMs) continue;
        latest = index;
      }
      if (latest >= 0) {
        const event = events[latest] as EventRow;
        map.set(source.id, {
          state: {
            eventId: event.id,
            sequence: event.sequence,
            status: event.status,
            summary: event.summary,
            owner: event.owner,
            severity: event.severity,
            observedAt: event.observedAt,
          },
          firstIdx,
          eventIdx: latest,
        });
      }
    }
    snapshots.push(map);
  }
  for (let index = 1; index < snapshots.length; index += 1) {
    const earlier = snapshots[index - 1] as Map<string, SnapshotEntryWithFirst>;
    const later = snapshots[index] as Map<string, SnapshotEntryWithFirst>;
    for (const sourceId of earlier.keys()) {
      if (!later.has(sourceId)) return null;
    }
  }

  const expectedBriefings: Rec[] = [];
  const refsPerBriefing: number[][] = [];
  let totalNew = 0;
  let totalChanged = 0;
  let totalPersistent = 0;
  for (let index = 0; index < briefings.length; index += 1) {
    const briefing = briefings[index] as BriefingRow;
    const current = snapshots[index] as Map<string, SnapshotEntryWithFirst>;
    const previous =
      index === 0 ? null : (snapshots[index - 1] as Map<string, SnapshotEntryWithFirst>);
    const entries: Array<{
      value: Rec;
      refs: number[];
      entryType: PaChangeBriefingEntryTypeDto;
      sourceId: string;
    }> = [];
    let unchanged = 0;
    const sourceIds = new Set<string>(current.keys());
    if (previous !== null) for (const key of previous.keys()) sourceIds.add(key);
    for (const sourceId of [...sourceIds].sort()) {
      const source = sourceById.get(sourceId);
      if (source === undefined) return null;
      const currentEntry = current.get(sourceId);
      const beforeEntry = previous === null ? undefined : previous.get(sourceId);
      if (previous === null) {
        if (currentEntry === undefined) continue;
        if (source.kind === "blocker" && currentEntry.state.status === "open") {
          const built = buildEntry(
            "persistent_blocker",
            source,
            events,
            briefing,
            currentEntry,
            null,
            [],
          );
          if (built === null) return null;
          entries.push({ ...built, entryType: "persistent_blocker", sourceId });
        }
        continue;
      }
      if (currentEntry === undefined) return null;
      if (beforeEntry === undefined) {
        const built = buildEntry("new", source, events, briefing, currentEntry, null, []);
        if (built === null) return null;
        entries.push({ ...built, entryType: "new", sourceId });
        continue;
      }
      if (stateEquals(beforeEntry.state, currentEntry.state)) {
        if (
          source.kind === "blocker" &&
          beforeEntry.state.status === "open" &&
          currentEntry.state.status === "open"
        ) {
          const built = buildEntry(
            "persistent_blocker",
            source,
            events,
            briefing,
            currentEntry,
            beforeEntry,
            [],
          );
          if (built === null) return null;
          entries.push({ ...built, entryType: "persistent_blocker", sourceId });
        } else {
          unchanged += 1;
        }
        continue;
      }
      const kinds = changeKinds(beforeEntry.state, currentEntry.state);
      const built = buildEntry(
        "changed",
        source,
        events,
        briefing,
        currentEntry,
        beforeEntry,
        kinds,
      );
      if (built === null) return null;
      entries.push({ ...built, entryType: "changed", sourceId });
    }
    entries.sort((left, right) => {
      const rank = ENTRY_RANK[left.entryType] - ENTRY_RANK[right.entryType];
      if (rank !== 0) return rank;
      return left.sourceId < right.sourceId ? -1 : left.sourceId > right.sourceId ? 1 : 0;
    });
    let newCount = 0;
    let changedCount = 0;
    let persistentCount = 0;
    const refs: number[] = [];
    for (const entry of entries) {
      if (entry.entryType === "new") newCount += 1;
      else if (entry.entryType === "changed") changedCount += 1;
      else persistentCount += 1;
      refs.push(...entry.refs);
    }
    totalNew += newCount;
    totalChanged += changedCount;
    totalPersistent += persistentCount;
    refsPerBriefing.push(refs);
    let items = 0;
    let blockers = 0;
    for (const sourceId of current.keys()) {
      const source = sourceById.get(sourceId);
      if (source === undefined) return null;
      if (source.kind === "blocker") blockers += 1;
      else items += 1;
    }
    expectedBriefings.push({
      id: briefing.id,
      projectId: briefing.projectId,
      audience: briefing.audience,
      windowStart: briefing.windowStart,
      asOf: briefing.asOf,
      filters: briefing.filters,
      sequence: briefing.sequence,
      conditionKey: briefing.conditionKey,
      baseline: { items, blockers },
      entries: entries.map((entry) => entry.value),
      summary: {
        newCount,
        changedCount,
        persistentBlockerCount: persistentCount,
        unchangedCount: unchanged,
      },
      synthetic: briefing.synthetic,
    });
  }

  const coverage = new Map<string, { briefingId: string; sequence: number }>();
  for (let index = 0; index < briefings.length; index += 1) {
    const briefing = briefings[index] as BriefingRow;
    for (const eventIndex of refsPerBriefing[index] ?? []) {
      const event = events[eventIndex];
      if (event === undefined) return null;
      const key = event.dedupeKey;
      if (!coverage.has(key)) {
        coverage.set(key, { briefingId: briefing.id, sequence: briefing.sequence });
      }
    }
  }
  const expectedDedupe: Rec[] = [];
  let duplicateEvents = 0;
  for (const group of groups) {
    const canonical = events[group.indices[0] as number];
    if (canonical === undefined) return null;
    const rawIds: string[] = [];
    const duplicateIds: string[] = [];
    for (const index of group.indices) {
      const event = events[index];
      if (event === undefined) return null;
      rawIds.push(event.id);
    }
    for (const index of group.indices.slice(1)) {
      const event = events[index];
      if (event === undefined) return null;
      duplicateIds.push(event.id);
    }
    duplicateEvents += duplicateIds.length;
    const covered = coverage.get(group.key);
    expectedDedupe.push({
      dedupeKey: group.key,
      canonicalEventId: canonical.id,
      rawEventIds: rawIds,
      duplicateEventIds: duplicateIds,
      eventCount: rawIds.length,
      duplicateCount: duplicateIds.length,
      firstSeenAt: canonical.observedAt,
      lastSeenAt: canonical.observedAt,
      coveredByBriefingId: covered === undefined ? null : covered.briefingId,
      coveredBySequence: covered === undefined ? null : covered.sequence,
    });
  }

  const expectedSources = sources.map((source) => ({ ...source }));
  const expectedEvents = events.map((event) => ({
    id: event.id,
    projectId: event.projectId,
    dedupeKey: event.dedupeKey,
    sourceId: event.sourceId,
    sequence: event.sequence,
    previousEventId: event.previousEventId,
    previousEventSha256: event.previousEventSha256,
    status: event.status,
    summary: event.summary,
    owner: event.owner,
    severity: event.severity,
    observedAt: event.observedAt,
    contentSha256: event.contentSha256,
    synthetic: event.synthetic,
  }));
  if (
    !deepEqual(data.briefings, expectedBriefings) ||
    !deepEqual(data.sources, expectedSources) ||
    !deepEqual(data.events, expectedEvents) ||
    !deepEqual(data.dedupe, expectedDedupe)
  ) {
    return null;
  }
  const expectedCounts = {
    briefings: briefings.length,
    sources: sources.length,
    rawEvents: events.length,
    uniqueEvents: groups.length,
    duplicateEvents,
    dedupeKeys: groups.length,
    coveredDedupeKeys: coverage.size,
    newEntries: totalNew,
    changedEntries: totalChanged,
    persistentBlockerEntries: totalPersistent,
    exceptions: 0,
  };
  if (!deepEqual(data.counts, expectedCounts)) return null;
  if (!validateExternalSend(data.externalSend, scope, briefings)) return null;
  return data as unknown as PaChangeBriefingDto;
}
