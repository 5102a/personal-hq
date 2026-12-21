import type {
  PaAcceptanceReworkDto,
  PaReworkBoundStandardDto,
  PaReworkCountsDto,
  PaReworkEvidenceKindDto,
  PaReworkEvidenceStatusDto,
  PaReworkExceptionDto,
  PaReworkExceptionKindDto,
  PaReworkFailedSampleDto,
  PaReworkFinalResultDto,
  PaReworkFinalVerdictDto,
  PaReworkItemDto,
  PaReworkOriginDto,
  PaReworkRecurrenceDto,
  PaReworkRecoveryStatusDto,
  PaReworkRegressionRunDto,
  PaReworkResultDto,
  PaReworkRetestDto,
  PaReworkReturnDto,
  PaReworkStandardDto,
  PaReworkStatusDto,
  PaReworkVersionDto,
} from "../ipc";

export const REWORK_ORIGINS: readonly PaReworkOriginDto[] = [
  "synthetic",
  "real",
  "mixed",
  "unknown",
];
export const REWORK_EVIDENCE_KINDS: readonly PaReworkEvidenceKindDto[] = [
  "offline_test",
  "real_device",
  "screenshot",
  "manual",
];
export const REWORK_EVIDENCE_STATUSES: readonly PaReworkEvidenceStatusDto[] = [
  "valid",
  "missing",
  "invalid",
];
export const REWORK_RESULTS: readonly PaReworkResultDto[] = ["passed", "failed"];
export const REWORK_STATUSES: readonly PaReworkStatusDto[] = [
  "returned",
  "passed",
  "recurred",
  "unknown",
];
export const REWORK_RECOVERY_STATUSES: readonly PaReworkRecoveryStatusDto[] = [
  "not_needed",
  "recurred",
  "recovering",
  "recovered",
  "unknown",
];
export const REWORK_FINAL_VERDICTS: readonly PaReworkFinalVerdictDto[] = [
  "passed",
  "returned",
  "recurred",
  "unknown",
];
export const REWORK_EXCEPTION_KINDS: readonly PaReworkExceptionKindDto[] = [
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
];

export const REWORK_STATUS_LABELS: Readonly<Record<PaReworkStatusDto, string>> = {
  returned: "已退回原负责人（待返工）",
  passed: "返工后通过",
  recurred: "已复发重新打开（待恢复）",
  unknown: "未知（数据不可信，不判通过）",
};

export const REWORK_RECOVERY_LABELS: Readonly<Record<PaReworkRecoveryStatusDto, string>> = {
  not_needed: "未发生复发",
  recurred: "已复发（尚未提交修复版本）",
  recovering: "复发后修复中（待复测通过）",
  recovered: "复发后已修复通过",
  unknown: "未知（数据不可信）",
};

export const REWORK_FINAL_LABELS: Readonly<Record<PaReworkFinalVerdictDto, string>> = {
  passed: "通过（返工后全部达标）",
  returned: "存在待返工项（未通过）",
  recurred: "存在复发未恢复项（未通过）",
  unknown: "未知（数据不可信，不判通过）",
};

const KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
const REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,511}$/;
const HEX64_PATTERN = /^[0-9a-f]{64}$/;
const TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/;

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
  0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
  0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
  0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
  0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
  0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
  0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

/**
 * Synchronous SHA-256 over UTF-8 text, so the renderer can independently
 * recompute the immutable standard content hash (same canonical form as PA
 * and Rust) without async WebCrypto.
 */
function sha256HexUtf8(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLength = bytes.length * 8;
  const totalLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const data = new Uint8Array(totalLength);
  data.set(bytes);
  data[bytes.length] = 0x80;
  const view = new DataView(data.buffer);
  view.setUint32(totalLength - 8, Math.floor(bitLength / 0x100000000), false);
  view.setUint32(totalLength - 4, bitLength >>> 0, false);
  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  for (let offset = 0; offset < totalLength; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      w[index] = view.getUint32(offset + index * 4, false);
    }
    for (let index = 16; index < 64; index += 1) {
      const a15 = w[index - 15] ?? 0;
      const a2 = w[index - 2] ?? 0;
      const s0 = rotr(a15, 7) ^ rotr(a15, 18) ^ (a15 >>> 3);
      const s1 = rotr(a2, 17) ^ rotr(a2, 19) ^ (a2 >>> 10);
      w[index] =
        (((w[index - 16] ?? 0) + s0 + (w[index - 7] ?? 0) + s1) >>> 0) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let index = 0; index < 64; index += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 =
        (h + s1 + ch + (SHA256_K[index] ?? 0) + (w[index] ?? 0)) >>> 0;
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
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => (word >>> 0).toString(16).padStart(8, "0"))
    .join("");
}

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Rec, keys: readonly string[]): boolean {
  if (Object.keys(value).length !== keys.length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 8192;
}

function isKey(value: unknown): value is string {
  return typeof value === "string" && KEY_PATTERN.test(value);
}

function isRef(value: unknown): value is string {
  return (
    typeof value === "string" &&
    REF_PATTERN.test(value) &&
    !value.includes("..")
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

function isNullablePositiveInt(value: unknown): value is number | null {
  return value === null || isPositiveInt(value);
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

function isTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 64) return false;
  const match = TIMESTAMP_PATTERN.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return false;
  }
  const zone = match[8] ?? "";
  if (zone !== "Z") {
    const offsetHours = Number(zone.slice(1, 3));
    const offsetMinutes = Number(zone.slice(4, 6));
    if (offsetHours > 23 || offsetMinutes > 59) return false;
  }
  return !Number.isNaN(Date.parse(value));
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

function parseRefList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isRef(entry) || seen.has(entry)) return null;
    seen.add(entry);
    out.push(entry);
  }
  return out;
}

function parseTextList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isText(entry) || seen.has(entry)) return null;
    seen.add(entry);
    out.push(entry);
  }
  return out;
}

function standardKey(id: string, revision: number): string {
  return `${id}\u0000${revision}`;
}

function parseStandards(
  value: unknown,
): Map<string, PaReworkStandardDto> | null {
  if (!Array.isArray(value)) return null;
  const out = new Map<string, PaReworkStandardDto>();
  const chain = new Map<string, { revision: number; sha: string }>();
  let lastId: string | null = null;
  let lastRevision = 0;
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    if (
      !hasExactKeys(entry, [
        "standardId",
        "projectId",
        "goalId",
        "revision",
        "previousRevision",
        "previousSha256",
        "title",
        "acceptance",
        "criteria",
        "contentSha256",
        "changeReason",
        "decider",
        "recordedAt",
        "isOriginal",
      ])
    ) {
      return null;
    }
    if (
      !isKey(entry.standardId) ||
      !isKey(entry.projectId) ||
      !isKey(entry.goalId) ||
      !isPositiveInt(entry.revision) ||
      !isNullablePositiveInt(entry.previousRevision) ||
      !(entry.previousSha256 === null || isHex64(entry.previousSha256)) ||
      !isText(entry.title) ||
      !isText(entry.acceptance) ||
      !isHex64(entry.contentSha256) ||
      !isText(entry.changeReason) ||
      !isKey(entry.decider) ||
      !isTimestamp(entry.recordedAt) ||
      typeof entry.isOriginal !== "boolean"
    ) {
      return null;
    }
    const criteria = parseTextList(entry.criteria);
    if (criteria === null) return null;
    const { standardId, revision } = entry;
    if (entry.isOriginal !== (revision === 1)) return null;
    if (lastId !== null) {
      if (standardId < lastId || (standardId === lastId && revision <= lastRevision)) {
        return null;
      }
    }
    lastId = standardId;
    lastRevision = revision;
    const key = standardKey(standardId, revision);
    if (out.has(key)) return null;
    const canonical = JSON.stringify([
      standardId,
      entry.projectId,
      entry.goalId,
      revision,
      entry.previousRevision,
      entry.previousSha256,
      entry.title,
      entry.acceptance,
      criteria,
    ]);
    if (sha256HexUtf8(canonical) !== entry.contentSha256) return null;
    const previous = chain.get(standardId);
    if (revision === 1) {
      if (entry.previousRevision !== null || entry.previousSha256 !== null) return null;
    } else {
      if (
        previous === undefined ||
        revision !== previous.revision + 1 ||
        entry.previousRevision !== previous.revision ||
        entry.previousSha256 !== previous.sha
      ) {
        return null;
      }
    }
    const standard: PaReworkStandardDto = {
      standardId,
      projectId: entry.projectId,
      goalId: entry.goalId,
      revision,
      previousRevision: entry.previousRevision,
      previousSha256: entry.previousSha256,
      title: entry.title,
      acceptance: entry.acceptance,
      criteria,
      contentSha256: entry.contentSha256,
      changeReason: entry.changeReason,
      decider: entry.decider,
      recordedAt: entry.recordedAt,
      isOriginal: entry.isOriginal,
    };
    chain.set(standardId, { revision, sha: standard.contentSha256 });
    out.set(key, standard);
  }
  return out;
}

function parseBoundStandard(value: unknown): PaReworkBoundStandardDto | null {
  if (!isRecord(value)) return null;
  if (
    !hasExactKeys(value, [
      "standardId",
      "revision",
      "contentSha256",
      "goalId",
      "title",
      "acceptance",
      "criteria",
    ])
  ) {
    return null;
  }
  if (
    !isKey(value.standardId) ||
    !isPositiveInt(value.revision) ||
    !isHex64(value.contentSha256) ||
    !isKey(value.goalId) ||
    !isText(value.title) ||
    !isText(value.acceptance)
  ) {
    return null;
  }
  const criteria = parseTextList(value.criteria);
  if (criteria === null) return null;
  return {
    standardId: value.standardId,
    revision: value.revision,
    contentSha256: value.contentSha256,
    goalId: value.goalId,
    title: value.title,
    acceptance: value.acceptance,
    criteria,
  };
}

function parseFailedSample(value: unknown): PaReworkFailedSampleDto | null {
  if (!isRecord(value)) return null;
  if (
    !hasExactKeys(value, [
      "id",
      "projectId",
      "counterexampleRef",
      "failureSummary",
      "evidenceRef",
      "recordedAt",
    ])
  ) {
    return null;
  }
  if (
    !isKey(value.id) ||
    !isKey(value.projectId) ||
    !isRef(value.counterexampleRef) ||
    !isText(value.failureSummary) ||
    !isRef(value.evidenceRef) ||
    !isTimestamp(value.recordedAt)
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
  };
}

function parseReturns(value: unknown): PaReworkReturnDto[] | null {
  if (!Array.isArray(value)) return null;
  const out: PaReworkReturnDto[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    if (
      !hasExactKeys(entry, [
        "id",
        "returnNumber",
        "reason",
        "failedSampleId",
        "standardId",
        "standardRevision",
        "standardSha256",
        "owner",
        "returnedBy",
        "returnedAt",
      ])
    ) {
      return null;
    }
    if (
      !isKey(entry.id) ||
      seen.has(entry.id) ||
      !isPositiveInt(entry.returnNumber) ||
      !isText(entry.reason) ||
      !isKey(entry.failedSampleId) ||
      !isKey(entry.standardId) ||
      !isPositiveInt(entry.standardRevision) ||
      !isHex64(entry.standardSha256) ||
      !isKey(entry.owner) ||
      !isKey(entry.returnedBy) ||
      !isTimestamp(entry.returnedAt)
    ) {
      return null;
    }
    seen.add(entry.id);
    out.push({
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
    });
  }
  return out;
}

function parseVersions(value: unknown): PaReworkVersionDto[] | null {
  if (!Array.isArray(value)) return null;
  const out: PaReworkVersionDto[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    if (
      !hasExactKeys(entry, [
        "id",
        "versionNumber",
        "previousVersionId",
        "owner",
        "artifactRef",
        "evidenceRefs",
        "submittedAt",
      ])
    ) {
      return null;
    }
    if (
      !isKey(entry.id) ||
      seen.has(entry.id) ||
      !isPositiveInt(entry.versionNumber) ||
      !(entry.previousVersionId === null || isKey(entry.previousVersionId)) ||
      !isKey(entry.owner) ||
      !isRef(entry.artifactRef) ||
      !isTimestamp(entry.submittedAt)
    ) {
      return null;
    }
    const evidenceRefs = parseRefList(entry.evidenceRefs);
    if (evidenceRefs === null) return null;
    seen.add(entry.id);
    out.push({
      id: entry.id,
      versionNumber: entry.versionNumber,
      previousVersionId: entry.previousVersionId,
      owner: entry.owner,
      artifactRef: entry.artifactRef,
      evidenceRefs,
      submittedAt: entry.submittedAt,
    });
  }
  return out;
}

function parseRetests(value: unknown): PaReworkRetestDto[] | null {
  if (!Array.isArray(value)) return null;
  const out: PaReworkRetestDto[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    if (
      !hasExactKeys(entry, [
        "id",
        "attempt",
        "versionId",
        "versionNumber",
        "counterexampleRef",
        "counterexampleResult",
        "regressionRuns",
        "evidenceKind",
        "evidenceStatus",
        "evidenceRef",
        "retestedAt",
        "qualified",
      ])
    ) {
      return null;
    }
    if (
      !isKey(entry.id) ||
      seen.has(entry.id) ||
      !isPositiveInt(entry.attempt) ||
      !isKey(entry.versionId) ||
      !isPositiveInt(entry.versionNumber) ||
      !isRef(entry.counterexampleRef) ||
      !oneOf(entry.counterexampleResult, REWORK_RESULTS) ||
      !oneOf(entry.evidenceKind, REWORK_EVIDENCE_KINDS) ||
      !oneOf(entry.evidenceStatus, REWORK_EVIDENCE_STATUSES) ||
      !isRef(entry.evidenceRef) ||
      !isTimestamp(entry.retestedAt) ||
      typeof entry.qualified !== "boolean"
    ) {
      return null;
    }
    if (
      !Array.isArray(entry.regressionRuns) ||
      entry.regressionRuns.length === 0 ||
      entry.regressionRuns.length > 64
    ) {
      return null;
    }
    const runs: PaReworkRegressionRunDto[] = [];
    const seenRuns = new Set<string>();
    for (const run of entry.regressionRuns) {
      if (!isRecord(run) || !hasExactKeys(run, ["ref", "result"])) return null;
      if (
        !isRef(run.ref) ||
        !oneOf(run.result, REWORK_RESULTS) ||
        seenRuns.has(run.ref)
      ) {
        return null;
      }
      seenRuns.add(run.ref);
      runs.push({ ref: run.ref, result: run.result });
    }
    seen.add(entry.id);
    out.push({
      id: entry.id,
      attempt: entry.attempt,
      versionId: entry.versionId,
      versionNumber: entry.versionNumber,
      counterexampleRef: entry.counterexampleRef,
      counterexampleResult: entry.counterexampleResult,
      regressionRuns: runs,
      evidenceKind: entry.evidenceKind,
      evidenceStatus: entry.evidenceStatus,
      evidenceRef: entry.evidenceRef,
      retestedAt: entry.retestedAt,
      qualified: entry.qualified,
    });
  }
  return out;
}

function parseRecurrences(value: unknown): PaReworkRecurrenceDto[] | null {
  if (!Array.isArray(value)) return null;
  const out: PaReworkRecurrenceDto[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    if (
      !hasExactKeys(entry, [
        "id",
        "recurrenceNumber",
        "versionId",
        "versionNumber",
        "failedSampleId",
        "counterexampleRef",
        "afterAttempt",
        "description",
        "detectedBy",
        "detectedAt",
      ])
    ) {
      return null;
    }
    if (
      !isKey(entry.id) ||
      seen.has(entry.id) ||
      !isPositiveInt(entry.recurrenceNumber) ||
      !isKey(entry.versionId) ||
      !isPositiveInt(entry.versionNumber) ||
      !isKey(entry.failedSampleId) ||
      !isRef(entry.counterexampleRef) ||
      !isPositiveInt(entry.afterAttempt) ||
      !isText(entry.description) ||
      !isKey(entry.detectedBy) ||
      !isTimestamp(entry.detectedAt)
    ) {
      return null;
    }
    seen.add(entry.id);
    out.push({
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
    });
  }
  return out;
}

interface ItemSummary {
  readonly blocked: boolean;
  readonly status: PaReworkStatusDto;
  readonly returnCount: number;
  readonly versionCount: number;
  readonly retestCount: number;
  readonly failedRetestCount: number;
  readonly recurrenceCount: number;
  readonly reopenCount: number;
}

function failedRetest(retest: PaReworkRetestDto): boolean {
  return (
    retest.counterexampleResult === "failed" ||
    retest.regressionRuns.some((run) => run.result === "failed")
  );
}

function retestLocalQualified(
  retest: PaReworkRetestDto,
  relatedRefs: readonly string[],
): boolean {
  if (retest.counterexampleResult !== "passed") return false;
  if (!retest.regressionRuns.every((run) => run.result === "passed")) return false;
  const runRefs = new Set(retest.regressionRuns.map((run) => run.ref));
  return relatedRefs.every((ref) => runRefs.has(ref));
}

function validateItem(
  value: unknown,
  standards: ReadonlyMap<string, PaReworkStandardDto>,
  seenItemIds: Set<string>,
  seenRecordIds: Set<string>,
): ItemSummary | null {
  if (!isRecord(value)) return null;
  if (
    !hasExactKeys(value, [
      "id",
      "projectId",
      "goalId",
      "title",
      "owner",
      "origin",
      "sourceDeliverableId",
      "sourceItemId",
      "blocked",
      "status",
      "statusLabel",
      "recoveryStatus",
      "recoveryLabel",
      "boundStandard",
      "failedSample",
      "relatedRegressionRefs",
      "openedAt",
      "passed",
      "latestVersionId",
      "latestVersionNumber",
      "latestRetestAttempt",
      "latestRetestQualified",
      "returnCount",
      "versionCount",
      "retestCount",
      "failedRetestCount",
      "recurrenceCount",
      "reopenCount",
      "returns",
      "versions",
      "retests",
      "recurrences",
    ])
  ) {
    return null;
  }
  const {
    id,
    projectId,
    goalId,
    title,
    owner,
    origin,
    sourceDeliverableId,
    sourceItemId,
    blocked,
    status,
    statusLabel,
    recoveryStatus,
    recoveryLabel,
    passed,
    latestVersionId,
    latestVersionNumber,
    latestRetestAttempt,
    latestRetestQualified,
    returnCount,
    versionCount,
    retestCount,
    failedRetestCount,
    recurrenceCount,
    reopenCount,
  } = value;
  if (
    !isKey(id) ||
    seenItemIds.has(id) ||
    !isKey(projectId) ||
    !isKey(goalId) ||
    !isText(title) ||
    !isKey(owner) ||
    !oneOf(origin, REWORK_ORIGINS) ||
    !(sourceDeliverableId === null || isKey(sourceDeliverableId)) ||
    !isKey(sourceItemId) ||
    typeof blocked !== "boolean" ||
    !oneOf(status, REWORK_STATUSES) ||
    statusLabel !== REWORK_STATUS_LABELS[status] ||
    !oneOf(recoveryStatus, REWORK_RECOVERY_STATUSES) ||
    recoveryLabel !== REWORK_RECOVERY_LABELS[recoveryStatus] ||
    !isTimestamp(value.openedAt) ||
    typeof passed !== "boolean" ||
    !(latestVersionId === null || isKey(latestVersionId)) ||
    !isNullablePositiveInt(latestVersionNumber) ||
    !isNullablePositiveInt(latestRetestAttempt) ||
    typeof latestRetestQualified !== "boolean" ||
    !isNonNegativeInt(returnCount) ||
    !isNonNegativeInt(versionCount) ||
    !isNonNegativeInt(retestCount) ||
    !isNonNegativeInt(failedRetestCount) ||
    !isNonNegativeInt(recurrenceCount) ||
    !isNonNegativeInt(reopenCount)
  ) {
    return null;
  }
  seenItemIds.add(id);

  const relatedRegressionRefs = parseRefList(value.relatedRegressionRefs);
  if (relatedRegressionRefs === null) return null;

  let boundStandard: PaReworkBoundStandardDto | null = null;
  if (value.boundStandard !== null) {
    const bound = parseBoundStandard(value.boundStandard);
    if (bound === null) return null;
    const standard = standards.get(standardKey(bound.standardId, bound.revision));
    if (
      standard === undefined ||
      standard.projectId !== projectId ||
      standard.contentSha256 !== bound.contentSha256 ||
      standard.goalId !== bound.goalId ||
      standard.title !== bound.title ||
      standard.acceptance !== bound.acceptance ||
      standard.criteria.join("\u0000") !== bound.criteria.join("\u0000")
    ) {
      return null;
    }
    boundStandard = bound;
  }

  let failedSample: PaReworkFailedSampleDto | null = null;
  if (value.failedSample !== null) {
    const sample = parseFailedSample(value.failedSample);
    if (sample === null || sample.projectId !== projectId) return null;
    failedSample = sample;
  }

  const returns = parseReturns(value.returns);
  const versions = parseVersions(value.versions);
  const retests = parseRetests(value.retests);
  const recurrences = parseRecurrences(value.recurrences);
  if (returns === null || versions === null || retests === null || recurrences === null) {
    return null;
  }
  for (const record of [...returns, ...versions, ...retests, ...recurrences]) {
    if (seenRecordIds.has(record.id)) return null;
    seenRecordIds.add(record.id);
  }

  const failedRetests = retests.filter(failedRetest).length;
  if (
    returnCount !== returns.length ||
    versionCount !== versions.length ||
    retestCount !== retests.length ||
    failedRetestCount !== failedRetests ||
    recurrenceCount !== recurrences.length ||
    reopenCount !== failedRetests + recurrences.length
  ) {
    return null;
  }
  const lastVersion: PaReworkVersionDto | null =
    versions.length > 0 ? (versions[versions.length - 1] ?? null) : null;
  if (
    latestVersionId !== (lastVersion?.id ?? null) ||
    latestVersionNumber !== (lastVersion?.versionNumber ?? null)
  ) {
    return null;
  }
  const lastRetest: PaReworkRetestDto | null =
    retests.length > 0 ? (retests[retests.length - 1] ?? null) : null;
  if (
    latestRetestAttempt !== (lastRetest?.attempt ?? null) ||
    latestRetestQualified !== (lastRetest?.qualified ?? false)
  ) {
    return null;
  }

  if (blocked) {
    if (status !== "unknown" || recoveryStatus !== "unknown" || passed) return null;
    return {
      blocked,
      status,
      returnCount,
      versionCount,
      retestCount,
      failedRetestCount,
      recurrenceCount,
      reopenCount,
    };
  }
  if (status === "unknown" || recoveryStatus === "unknown") return null;
  if (boundStandard === null || failedSample === null || returns.length === 0) return null;

  for (const [index, entry] of returns.entries()) {
    if (
      entry.returnNumber !== index + 1 ||
      entry.owner !== owner ||
      entry.failedSampleId !== failedSample.id ||
      entry.standardId !== boundStandard.standardId ||
      entry.standardRevision !== boundStandard.revision ||
      entry.standardSha256 !== boundStandard.contentSha256
    ) {
      return null;
    }
  }

  const versionById = new Map<string, PaReworkVersionDto>();
  for (const [index, entry] of versions.entries()) {
    if (entry.versionNumber !== index + 1 || entry.owner !== owner) return null;
    const previous = index === 0 ? null : (versions[index - 1] ?? null);
    if (index > 0 && previous === null) return null;
    const expectedPrevious = previous === null ? null : previous.id;
    if (entry.previousVersionId !== expectedPrevious) return null;
    versionById.set(entry.id, entry);
  }

  const retestQualified: boolean[] = [];
  for (const [index, entry] of retests.entries()) {
    if (entry.attempt !== index + 1) return null;
    const version = versionById.get(entry.versionId);
    if (version === undefined || entry.versionNumber !== version.versionNumber) return null;
    if (entry.counterexampleRef !== failedSample.counterexampleRef) return null;
    if (
      (entry.evidenceKind !== "offline_test" && entry.evidenceKind !== "real_device") ||
      entry.evidenceStatus !== "valid" ||
      !isRef(entry.evidenceRef)
    ) {
      return null;
    }
    const runRefs = new Set(entry.regressionRuns.map((run) => run.ref));
    if (!relatedRegressionRefs.every((ref) => runRefs.has(ref))) return null;
    const qualified = retestLocalQualified(entry, relatedRegressionRefs);
    if (entry.qualified !== qualified) return null;
    retestQualified.push(qualified);
  }

  let previousRecurrence: PaReworkRecurrenceDto | null = null;
  for (const [index, entry] of recurrences.entries()) {
    if (entry.recurrenceNumber !== index + 1) return null;
    const version = versionById.get(entry.versionId);
    if (
      version === undefined ||
      entry.versionNumber !== version.versionNumber ||
      entry.failedSampleId !== failedSample.id ||
      entry.counterexampleRef !== failedSample.counterexampleRef
    ) {
      return null;
    }
    if (
      previousRecurrence !== null &&
      (entry.afterAttempt <= previousRecurrence.afterAttempt ||
        entry.versionNumber <= previousRecurrence.versionNumber)
    ) {
      return null;
    }
    const retest = retests[entry.afterAttempt - 1];
    if (
      retest === undefined ||
      retest.versionId !== entry.versionId ||
      retestQualified[entry.afterAttempt - 1] !== true
    ) {
      return null;
    }
    previousRecurrence = entry;
  }

  const latestRecurrence: PaReworkRecurrenceDto | null =
    recurrences.length > 0 ? (recurrences[recurrences.length - 1] ?? null) : null;
  const postRecurrenceFix =
    latestRecurrence === null ||
    (lastVersion !== null &&
      lastVersion.versionNumber > latestRecurrence.versionNumber &&
      lastRetest !== null &&
      lastRetest.attempt > latestRecurrence.afterAttempt);
  const latestQualified =
    lastRetest !== null && retestQualified[retests.length - 1] === true;
  const passedNow =
    lastVersion !== null &&
    lastRetest !== null &&
    latestQualified &&
    lastRetest.versionId === lastVersion.id &&
    postRecurrenceFix;

  const expectedStatus: PaReworkStatusDto = passedNow
    ? "passed"
    : recurrences.length > 0
      ? "recurred"
      : "returned";
  let expectedRecovery: PaReworkRecoveryStatusDto;
  if (recurrences.length === 0) {
    expectedRecovery = "not_needed";
  } else if (passedNow) {
    expectedRecovery = "recovered";
  } else {
    const recurrence = latestRecurrence as PaReworkRecurrenceDto;
    const activityAfter =
      versions.some((entry) => entry.versionNumber > recurrence.versionNumber) ||
      retests.some((entry) => entry.attempt > recurrence.afterAttempt);
    expectedRecovery = activityAfter ? "recovering" : "recurred";
  }
  if (status !== expectedStatus || recoveryStatus !== expectedRecovery || passed !== passedNow) {
    return null;
  }
  return {
    blocked,
    status,
    returnCount,
    versionCount,
    retestCount,
    failedRetestCount,
    recurrenceCount,
    reopenCount,
  };
}

function parseExceptions(value: unknown): PaReworkExceptionDto[] | null {
  if (!Array.isArray(value)) return null;
  const out: PaReworkExceptionDto[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || !hasExactKeys(entry, ["kind", "identity", "message"])) {
      return null;
    }
    if (
      !oneOf(entry.kind, REWORK_EXCEPTION_KINDS) ||
      !isString(entry.identity) ||
      entry.identity.length === 0 ||
      entry.identity.length > 512 ||
      !isText(entry.message)
    ) {
      return null;
    }
    out.push({ kind: entry.kind, identity: entry.identity, message: entry.message });
  }
  return out;
}

/**
 * Render-time fail-closed validator for the `acceptanceRework` payload.
 *
 * Recomputes the immutable standard content SHA-256, every duplicated hash
 * agreement, and every derived status, label, recovery state, count, and final
 * verdict. Anything inconsistent returns null and the view renders an explicit
 * invalid state (never "passed").
 */
export function readAcceptanceRework(data: unknown): PaAcceptanceReworkDto | null {
  if (!isRecord(data)) return null;
  if (
    !hasExactKeys(data, [
      "schema",
      "origin",
      "scopeProjectId",
      "standards",
      "items",
      "counts",
      "finalResult",
      "exceptions",
    ])
  ) {
    return null;
  }
  if (
    data.schema !== "pa-rework-tracking/v1" ||
    !oneOf(data.origin, REWORK_ORIGINS) ||
    !(
      data.scopeProjectId === null ||
      (isString(data.scopeProjectId) &&
        data.scopeProjectId.length > 0 &&
        data.scopeProjectId.length <= 8192)
    )
  ) {
    return null;
  }
  if (!Array.isArray(data.standards) || !Array.isArray(data.items)) return null;
  const standards = parseStandards(data.standards);
  if (standards === null) return null;
  const seenItemIds = new Set<string>();
  const seenRecordIds = new Set<string>();
  const summaries: ItemSummary[] = [];
  for (const item of data.items) {
    const summary = validateItem(item, standards, seenItemIds, seenRecordIds);
    if (summary === null) return null;
    summaries.push(summary);
  }
  const exceptions = parseExceptions(data.exceptions);
  if (exceptions === null) return null;

  if (!isRecord(data.counts)) return null;
  if (
    !hasExactKeys(data.counts, [
      "items",
      "passed",
      "returned",
      "recurred",
      "unknown",
      "standards",
      "returns",
      "versions",
      "retests",
      "failedRetests",
      "recurrences",
      "reopened",
    ])
  ) {
    return null;
  }
  const counts = data.counts;
  const countKeys = [
    "items",
    "passed",
    "returned",
    "recurred",
    "unknown",
    "standards",
    "returns",
    "versions",
    "retests",
    "failedRetests",
    "recurrences",
    "reopened",
  ] as const;
  if (!countKeys.every((key) => isNonNegativeInt(counts[key]))) return null;
  const computed: PaReworkCountsDto = {
    items: summaries.length,
    passed: summaries.filter((summary) => summary.status === "passed").length,
    returned: summaries.filter((summary) => summary.status === "returned").length,
    recurred: summaries.filter((summary) => summary.status === "recurred").length,
    unknown: summaries.filter((summary) => summary.status === "unknown").length,
    standards: standards.size,
    returns: summaries.reduce((sum, summary) => sum + summary.returnCount, 0),
    versions: summaries.reduce((sum, summary) => sum + summary.versionCount, 0),
    retests: summaries.reduce((sum, summary) => sum + summary.retestCount, 0),
    failedRetests: summaries.reduce((sum, summary) => sum + summary.failedRetestCount, 0),
    recurrences: summaries.reduce((sum, summary) => sum + summary.recurrenceCount, 0),
    reopened: summaries.reduce((sum, summary) => sum + summary.reopenCount, 0),
  };
  for (const key of countKeys) {
    if (counts[key] !== computed[key]) return null;
  }

  const blocked =
    exceptions.length > 0 ||
    summaries.length === 0 ||
    summaries.some((summary) => summary.blocked);
  let verdict: PaReworkFinalVerdictDto;
  if (blocked) {
    verdict = "unknown";
  } else if (computed.passed === summaries.length) {
    verdict = "passed";
  } else if (computed.recurred > 0) {
    verdict = "recurred";
  } else {
    verdict = "returned";
  }
  if (!isRecord(data.finalResult)) return null;
  if (
    !hasExactKeys(data.finalResult, [
      "verdict",
      "verdictLabel",
      "numerator",
      "denominator",
      "blocked",
      "reopenedCount",
    ])
  ) {
    return null;
  }
  const finalResult = data.finalResult;
  if (
    finalResult.verdict !== verdict ||
    finalResult.verdictLabel !== REWORK_FINAL_LABELS[verdict] ||
    finalResult.numerator !== computed.passed ||
    finalResult.denominator !== summaries.length ||
    finalResult.blocked !== blocked ||
    finalResult.reopenedCount !== computed.reopened
  ) {
    return null;
  }
  const typedFinal: PaReworkFinalResultDto = {
    verdict,
    verdictLabel: REWORK_FINAL_LABELS[verdict],
    numerator: computed.passed,
    denominator: summaries.length,
    blocked,
    reopenedCount: computed.reopened,
  };

  // Every shape and cross-field invariant has been validated above, including
  // exact key sets at every level and recomputed derived fields.
  const items = data.items as unknown as readonly PaReworkItemDto[];
  return {
    schema: "pa-rework-tracking/v1",
    origin: data.origin,
    scopeProjectId: data.scopeProjectId,
    standards: data.standards as unknown as readonly PaReworkStandardDto[],
    items,
    counts: computed,
    finalResult: typedFinal,
    exceptions,
  };
}
