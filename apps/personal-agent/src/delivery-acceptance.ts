import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";

/**
 * P1-E F1 delivery-acceptance derivation (read-only).
 *
 * Pure, deterministic and fail-closed:
 * - per-item labels are closed: 通过 / 未通过 / 待验证 / 有依据的平台受限 / 待用户;
 * - a screenshot can never satisfy a real-run or real-device criterion;
 * - manual/user judgments stay `pending_user` and are never auto-passed;
 * - a missing or failed criterion rejects the deliverable with `missingItems`;
 * - technical conclusions and the owner's aesthetic judgment are separate fields;
 * - tool evidence (`sf-acceptance-receipt/v1`) is validated structurally and kept
 *   apart from product acceptance counts and verdicts.
 */

export const ACCEPTANCE_ORIGINS = ["synthetic", "real", "unknown"] as const;
export type AcceptanceOrigin = (typeof ACCEPTANCE_ORIGINS)[number];

export const ACCEPTANCE_VIEW_ORIGINS = ["synthetic", "real", "mixed", "unknown"] as const;
export type AcceptanceViewOrigin = (typeof ACCEPTANCE_VIEW_ORIGINS)[number];

export const EVIDENCE_STATUSES = ["passed", "failed", "unknown"] as const;
export type EvidenceStatus = (typeof EVIDENCE_STATUSES)[number];

export const CRITERION_RESULTS = [
  "passed",
  "failed",
  "pending_verification",
  "pending_user",
  "platform_limited_justified",
] as const;
export type CriterionResult = (typeof CRITERION_RESULTS)[number];

export const EVIDENCE_KINDS = [
  "dev_complete",
  "offline_test",
  "real_device",
  "screenshot",
  "manual",
  "platform_limit",
  "none",
] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export type DeliverableVerdict = "passed" | "rejected" | "pending_verification";

export const ITEM_REASONS = [
  "screenshot_not_real_run",
  "manual_requires_user",
  "evidence_missing",
  "platform_limit_unjustified",
  "criterion_missing",
] as const;
export type ItemReason = (typeof ITEM_REASONS)[number];

export const RESULT_LABELS: Readonly<Record<CriterionResult, string>> = {
  passed: "通过",
  failed: "未通过",
  pending_verification: "待验证",
  pending_user: "待用户",
  platform_limited_justified: "有依据的平台受限",
};

export const VERDICT_LABELS: Readonly<Record<DeliverableVerdict, string>> = {
  passed: "通过",
  rejected: "退回缺项（未通过）",
  pending_verification: "待验证",
};

export type DeliverableRecord = {
  id: string;
  title: string;
  owner: string;
  goalId: string | null;
  artifactRef: string;
  artifactKind: string;
  artifactSummary: string;
  origin: AcceptanceOrigin;
  devComplete: EvidenceStatus;
  offlineTests: EvidenceStatus;
  realDeviceVerification: EvidenceStatus;
  onlyScreenshot: boolean;
  expectedCriteria: string[];
  recordedAt: string;
};

export type DeliverableCriterionRecord = {
  id: string;
  deliverableId: string;
  title: string;
  result: CriterionResult;
  evidenceKind: EvidenceKind;
  origin: AcceptanceOrigin;
  detail: string | null;
  recordedAt: string;
};

export type AcceptanceToolReceiptRecord = {
  id: string;
  receipt: unknown;
  recordedAt: string;
};

export type DeliveryAcceptanceInputs = {
  deliverables: DeliverableRecord[];
  criteria: DeliverableCriterionRecord[];
  toolReceipts: AcceptanceToolReceiptRecord[];
};

export type ArtifactOpenMode = "synthetic_preview" | "read_only_locator" | "unavailable";
export type ArtifactOpenReason =
  | "unsafe_artifact_locator"
  | "missing_artifact_metadata"
  | "synthetic_artifact_not_materialized"
  | "artifact_out_of_root"
  | "artifact_unreachable";

export const ARTIFACT_OPEN_REASONS: readonly ArtifactOpenReason[] = [
  "unsafe_artifact_locator",
  "missing_artifact_metadata",
  "synthetic_artifact_not_materialized",
  "artifact_out_of_root",
  "artifact_unreachable",
];

/**
 * Fixed allowlisted root for relative artifact locators: `<PA_HOME>/deliveries`
 * (the same directory `deliverBundle` writes to). No user-supplied absolute
 * paths are accepted.
 */
export const ARTIFACT_ROOT_DIR = "deliveries";

export type ArtifactView = {
  ref: string;
  kind: string;
  summary: string;
  openable: boolean;
  openMode: ArtifactOpenMode;
  reason: ArtifactOpenReason | null;
  readOnly: true;
};

export type AcceptanceItemView = {
  id: string;
  title: string;
  result: CriterionResult;
  label: string;
  evidenceKind: EvidenceKind;
  evidenceOrigin: AcceptanceOrigin;
  detail: string | null;
  reason: ItemReason | null;
  source: "evidence" | "criterion";
};

export type MissingItemView = {
  itemId: string;
  title: string;
  detail: string | null;
};

export type TechnicalView = {
  verdict: DeliverableVerdict;
  verdictLabel: string;
  note: string;
};

export type AestheticView = {
  state: "pending_user";
  label: "待用户判断";
  decidedBy: null;
  note: string;
};

export type DeliverableEvidenceView = {
  devComplete: EvidenceStatus;
  offlineTests: EvidenceStatus;
  realDeviceVerification: EvidenceStatus;
  onlyScreenshot: boolean;
};

export type DeliverableView = {
  id: string;
  title: string;
  owner: string;
  goalId: string | null;
  origin: AcceptanceOrigin;
  artifact: ArtifactView;
  verdict: DeliverableVerdict;
  verdictLabel: string;
  missingItems: MissingItemView[];
  items: AcceptanceItemView[];
  technical: TechnicalView;
  aesthetic: AestheticView;
  evidence: DeliverableEvidenceView;
  recordedAt: string;
};

export type ReceiptSummary = {
  total: number;
  passed: number;
  failed: number;
  timeout: number;
  rollback: number;
  error: number;
  denominator: number;
};

export type ToolReceiptView = {
  id: string;
  receiptId: string | null;
  isolation: "synthetic" | "real" | "unknown";
  trials: number | null;
  valid: boolean;
  errors: string[];
  summary: ReceiptSummary | null;
  graderIndependent: boolean | null;
  manifestSha256: string | null;
  countedAsProductAcceptance: false;
  recordedAt: string;
};

export type ToolEvidenceView = {
  role: "tool_evidence";
  countedAsProductAcceptance: false;
  note: string;
  receipts: ToolReceiptView[];
};

export type DeliveryAcceptanceException = {
  kind: "unknown_deliverable" | "invalid_tool_receipt";
  identity: string;
  message: string;
};

export type DeliveryAcceptanceCounts = {
  deliverables: number;
  passed: number;
  rejected: number;
  pendingVerification: number;
  items: number;
  itemsPassed: number;
  itemsFailed: number;
  itemsPendingVerification: number;
  itemsPendingUser: number;
  itemsPlatformLimited: number;
  toolReceipts: number;
  toolReceiptsValid: number;
  toolReceiptsInvalid: number;
};

export type DeliveryAcceptanceView = {
  schema: "pa-delivery-acceptance/v1";
  origin: AcceptanceViewOrigin;
  deliverables: DeliverableView[];
  counts: DeliveryAcceptanceCounts;
  toolEvidence: ToolEvidenceView;
  exceptions: DeliveryAcceptanceException[];
};

export function isAcceptanceOrigin(value: unknown): value is AcceptanceOrigin {
  return typeof value === "string" && (ACCEPTANCE_ORIGINS as readonly string[]).includes(value);
}

export function isEvidenceStatus(value: unknown): value is EvidenceStatus {
  return typeof value === "string" && (EVIDENCE_STATUSES as readonly string[]).includes(value);
}

export function isCriterionResult(value: unknown): value is CriterionResult {
  return typeof value === "string" && (CRITERION_RESULTS as readonly string[]).includes(value);
}

export function isEvidenceKind(value: unknown): value is EvidenceKind {
  return typeof value === "string" && (EVIDENCE_KINDS as readonly string[]).includes(value);
}

/**
 * Safe artifact locator allowlist: `synthetic://artifacts/<opaque>` or a plain
 * relative POSIX path. Rejects drive letters, backslashes, leading slashes,
 * empty/`.`/`..` segments, whitespace and control characters.
 */
export function isSafeArtifactRef(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) return false;
  if (/^synthetic:\/\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value)) {
    return !value.includes("..");
  }
  if (value.includes("\\") || value.startsWith("/") || value.includes(":")) return false;
  if (/[\s\u0000-\u001f]/.test(value)) return false;
  const parts = value.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return false;
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value);
}

// ---------------------------------------------------------------------------
// Tool evidence: structural mirror of scripts/verify_acceptance_receipt.py
// ---------------------------------------------------------------------------

const RECEIPT_SCHEMA = "sf-acceptance-receipt/v1";
const MANIFEST_SCHEMA = "sf-holdout-manifest/v1";
const RECEIPT_STATUSES = ["passed", "failed", "timeout", "rollback", "error"] as const;
const RECEIPT_ISOLATIONS = ["synthetic", "real"] as const;
const ALLOWED_FLAGS = new Set(["--allow-child-process"]);
const HEX64 = /^[0-9a-f]{64}$/;
const CASE_ID = /^[a-z][a-z0-9-]{1,31}$/;
const MANIFEST_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const TOKEN = /^[a-z][a-z0-9-]{0,31}$/;
const RECEIPT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RECEIPT_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

export type ReceiptValidation = {
  valid: boolean;
  errors: string[];
  receiptId: string | null;
  isolation: "synthetic" | "real" | "unknown";
  trials: number | null;
  graderIndependent: boolean | null;
  manifestSha256: string | null;
  summary: ReceiptSummary | null;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isReceiptText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isReceiptTimestamp(value: unknown): value is string {
  return typeof value === "string" && RECEIPT_TIMESTAMP.test(value) && !Number.isNaN(Date.parse(value));
}

function isSafeRelativePath(value: unknown): value is string {
  if (!isReceiptText(value)) return false;
  if (value.includes("\\") || value.startsWith("/") || value.includes(":")) return false;
  return value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256Hex(data: string): string {
  return createHash("sha256").update(data, "utf8").digest("hex");
}

function checkKeys(
  value: unknown,
  expected: readonly string[],
  label: string,
  errors: string[],
): value is Record<string, unknown> {
  if (!isPlainObject(value)) {
    errors.push(`${label} must be an object`);
    return false;
  }
  const keys = Object.keys(value);
  const missing = expected.filter((key) => !keys.includes(key)).sort();
  const unknown = keys.filter((key) => !expected.includes(key)).sort();
  if (missing.length > 0) errors.push(`${label} missing field(s): ${missing.join(", ")}`);
  if (unknown.length > 0) errors.push(`${label} unknown field(s): ${unknown.join(", ")}`);
  return missing.length === 0 && unknown.length === 0;
}

function checkHash(value: unknown, label: string, errors: string[]): value is string {
  if (typeof value !== "string" || !HEX64.test(value)) {
    errors.push(`${label} must be a lowercase SHA-256 hex digest`);
    return false;
  }
  return true;
}

function validateManifest(content: unknown, errors: string[]): string[] | null {
  const label = "manifest.content";
  const expected = ["schema", "manifestId", "frozenAt", "isolation", "cases", "contentSha256"];
  if (!checkKeys(content, expected, label, errors)) return null;
  if (content.schema !== MANIFEST_SCHEMA) errors.push(`${label}.schema must be ${MANIFEST_SCHEMA}`);
  if (typeof content.manifestId !== "string" || !MANIFEST_ID.test(content.manifestId)) {
    errors.push(`${label}.manifestId is invalid`);
  }
  if (!isReceiptTimestamp(content.frozenAt)) {
    errors.push(`${label}.frozenAt must be an ISO-8601 UTC timestamp`);
  }
  if (
    typeof content.isolation !== "string" ||
    !(RECEIPT_ISOLATIONS as readonly string[]).includes(content.isolation)
  ) {
    errors.push(`${label}.isolation must be one of ${RECEIPT_ISOLATIONS.join(", ")}`);
  }
  let caseIds: string[] | null = null;
  if (!Array.isArray(content.cases) || content.cases.length === 0) {
    errors.push(`${label}.cases must be a non-empty array`);
  } else {
    const caseIdList: string[] = [];
    const seen = new Set<string>();
    content.cases.forEach((entry, index) => {
      const itemLabel = `${label}.cases[${index}]`;
      const fields = [
        "id",
        "taskType",
        "complexity",
        "smokeSha256",
        "holdoutSha256",
        "checkFlags",
        "checkTimeoutSec",
      ];
      if (!checkKeys(entry, fields, itemLabel, errors)) return;
      const caseId = entry.id;
      if (typeof caseId !== "string" || !CASE_ID.test(caseId)) {
        errors.push(`${itemLabel}.id is invalid`);
      } else if (seen.has(caseId)) {
        errors.push(`${itemLabel}.id duplicates ${caseId}`);
      } else {
        seen.add(caseId);
        caseIdList.push(caseId);
      }
      for (const field of ["taskType", "complexity"]) {
        const value = entry[field];
        if (typeof value !== "string" || !TOKEN.test(value)) {
          errors.push(`${itemLabel}.${field} is invalid`);
        }
      }
      checkHash(entry.smokeSha256, `${itemLabel}.smokeSha256`, errors);
      checkHash(entry.holdoutSha256, `${itemLabel}.holdoutSha256`, errors);
      const flags = entry.checkFlags;
      if (
        !Array.isArray(flags) ||
        flags.some((flag) => typeof flag !== "string" || !ALLOWED_FLAGS.has(flag))
      ) {
        errors.push(`${itemLabel}.checkFlags contains an unsupported flag`);
      } else if (new Set(flags).size !== flags.length) {
        errors.push(`${itemLabel}.checkFlags contains duplicates`);
      }
      const timeout = entry.checkTimeoutSec;
      if (
        typeof timeout !== "number" ||
        !Number.isSafeInteger(timeout) ||
        timeout < 1 ||
        timeout > 300
      ) {
        errors.push(`${itemLabel}.checkTimeoutSec must be an integer between 1 and 300`);
      }
    });
    caseIds = caseIdList;
  }
  if (checkHash(content.contentSha256, `${label}.contentSha256`, errors)) {
    const body: Record<string, unknown> = {};
    for (const key of Object.keys(content)) {
      if (key !== "contentSha256") body[key] = content[key];
    }
    if (sha256Hex(canonicalJson(body)) !== content.contentSha256) {
      errors.push(`${label}.contentSha256 does not match canonical manifest content`);
    }
  }
  return caseIds;
}

/**
 * Validates the receipt document structure and internal consistency with the
 * same rules as `scripts/verify_acceptance_receipt.py` (schema, exact fields,
 * canonical manifest digest, sample/summary consistency, safe relative paths).
 *
 * Evidence file bytes and their on-disk digests are NOT checked here: the PA
 * read-only proxy never reads arbitrary files. That boundary is documented and
 * enforced by the repository validator script.
 */
export function validateAcceptanceReceipt(value: unknown): ReceiptValidation {
  const errors: string[] = [];
  const result: ReceiptValidation = {
    valid: false,
    errors,
    receiptId: null,
    isolation: "unknown",
    trials: null,
    graderIndependent: null,
    manifestSha256: null,
    summary: null,
  };
  const fields = [
    "schema",
    "receiptId",
    "generatedAt",
    "trials",
    "isolation",
    "grader",
    "manifest",
    "summary",
    "samples",
  ];
  if (!checkKeys(value, fields, "receipt", errors)) {
    result.valid = false;
    return result;
  }
  if (value.schema !== RECEIPT_SCHEMA) errors.push(`receipt.schema must be ${RECEIPT_SCHEMA}`);
  if (typeof value.receiptId === "string" && RECEIPT_ID.test(value.receiptId)) {
    result.receiptId = value.receiptId;
  } else {
    errors.push("receipt.receiptId is invalid");
  }
  if (!isReceiptTimestamp(value.generatedAt)) {
    errors.push("receipt.generatedAt must be an ISO-8601 UTC timestamp");
  }
  const trials = value.trials;
  if (typeof trials !== "number" || !Number.isSafeInteger(trials) || trials < 1 || trials > 20) {
    errors.push("receipt.trials must be an integer between 1 and 20");
  } else {
    result.trials = trials;
  }
  const isolation = value.isolation;
  if (
    typeof isolation !== "string" ||
    !(RECEIPT_ISOLATIONS as readonly string[]).includes(isolation)
  ) {
    errors.push(`receipt.isolation must be one of ${RECEIPT_ISOLATIONS.join(", ")}`);
  } else {
    result.isolation = isolation as "synthetic" | "real";
  }
  const grader = value.grader;
  if (checkKeys(grader, ["independent", "context"], "receipt.grader", errors)) {
    if (typeof grader.independent === "boolean") result.graderIndependent = grader.independent;
    if (grader.independent !== true) {
      errors.push("receipt.grader.independent must be true");
    }
    if (typeof grader.context !== "string" || !TOKEN.test(grader.context)) {
      errors.push("receipt.grader.context is invalid");
    }
  }
  let caseIds: string[] | null = null;
  const manifest = value.manifest;
  if (checkKeys(manifest, ["sha256", "content"], "receipt.manifest", errors)) {
    if (checkHash(manifest.sha256, "receipt.manifest.sha256", errors)) {
      result.manifestSha256 = manifest.sha256;
    }
    caseIds = validateManifest(manifest.content, errors);
    if (isPlainObject(manifest.content)) {
      const contentIsolation = manifest.content.isolation;
      if (
        typeof contentIsolation === "string" &&
        (RECEIPT_ISOLATIONS as readonly string[]).includes(contentIsolation) &&
        typeof isolation === "string" &&
        (RECEIPT_ISOLATIONS as readonly string[]).includes(isolation) &&
        contentIsolation !== isolation
      ) {
        errors.push("receipt.isolation must match manifest.content.isolation");
      }
    }
  }
  const summaryFields = [
    "total",
    "passed",
    "failed",
    "timeout",
    "rollback",
    "error",
    "denominator",
  ];
  let summaryOk = checkKeys(value.summary, summaryFields, "receipt.summary", errors);
  if (summaryOk && isPlainObject(value.summary)) {
    for (const field of summaryFields) {
      if (!isNonNegativeInt(value.summary[field])) {
        errors.push(`receipt.summary.${field} must be a non-negative integer`);
        summaryOk = false;
      }
    }
    if (summaryOk) {
      const summary = value.summary;
      result.summary = {
        total: summary.total as number,
        passed: summary.passed as number,
        failed: summary.failed as number,
        timeout: summary.timeout as number,
        rollback: summary.rollback as number,
        error: summary.error as number,
        denominator: summary.denominator as number,
      };
    }
  }
  let samples: unknown[] = [];
  if (!Array.isArray(value.samples)) {
    errors.push("receipt.samples must be an array");
  } else {
    samples = value.samples;
  }
  const sampleFields = [
    "caseId",
    "trial",
    "status",
    "source",
    "graderIndependent",
    "durationMs",
    "evidence",
  ];
  const seenPairs = new Set<string>();
  const counts: Record<string, number> = {
    passed: 0,
    failed: 0,
    timeout: 0,
    rollback: 0,
    error: 0,
  };
  samples.forEach((sample, index) => {
    const label = `receipt.samples[${index}]`;
    if (!checkKeys(sample, sampleFields, label, errors)) return;
    const caseId = sample.caseId;
    if (typeof caseId === "string" && caseIds !== null && !caseIds.includes(caseId)) {
      errors.push(`${label}.caseId is not listed in the manifest`);
    }
    const trial = sample.trial;
    if (
      typeof trial !== "number" ||
      !Number.isSafeInteger(trial) ||
      result.trials === null ||
      trial < 1 ||
      trial > result.trials
    ) {
      errors.push(`${label}.trial is out of range`);
    } else if (typeof caseId === "string") {
      const pair = `${caseId}/${trial}`;
      if (seenPairs.has(pair)) {
        errors.push(`${label} duplicates sample ${caseId}/${trial}`);
      }
      seenPairs.add(pair);
    }
    const status = sample.status;
    if (typeof status !== "string" || !(RECEIPT_STATUSES as readonly string[]).includes(status)) {
      errors.push(`${label}.status is unsupported`);
    } else {
      counts[status] = (counts[status] ?? 0) + 1;
    }
    const source = sample.source;
    if (typeof source !== "string" || !(RECEIPT_ISOLATIONS as readonly string[]).includes(source)) {
      errors.push(`${label}.source is invalid`);
    } else if (
      typeof isolation === "string" &&
      (RECEIPT_ISOLATIONS as readonly string[]).includes(isolation) &&
      source !== isolation
    ) {
      errors.push(`${label}.source must match receipt isolation`);
    }
    if (sample.graderIndependent !== true) {
      errors.push(`${label}.graderIndependent must be true`);
    }
    const duration = sample.durationMs;
    if (
      typeof duration !== "number" ||
      !Number.isFinite(duration) ||
      duration < 0
    ) {
      errors.push(`${label}.durationMs must be a non-negative finite number`);
    }
    const evidence = sample.evidence;
    if (checkKeys(evidence, ["path", "sha256"], `${label}.evidence`, errors)) {
      checkSafeRelativePath(evidence.path, `${label}.evidence.path`, errors);
      checkHash(evidence.sha256, `${label}.evidence.sha256`, errors);
    }
  });
  if (caseIds !== null && result.trials !== null) {
    const manifestCaseIds: string[] = caseIds;
    const expectedPairs = new Set<string>();
    for (const caseId of manifestCaseIds) {
      for (let trial = 1; trial <= result.trials; trial += 1) {
        expectedPairs.add(`${caseId}/${trial}`);
      }
    }
    const missing = [...expectedPairs].filter((pair) => !seenPairs.has(pair)).sort();
    if (missing.length > 0) {
      errors.push(
        `receipt.samples is missing ${missing.length} expected case/trial sample(s)`,
      );
    }
    if (samples.length !== expectedPairs.size) {
      errors.push("receipt.samples length does not equal manifest cases times trials");
    }
    if (summaryOk && result.summary !== null) {
      if (result.summary.denominator !== expectedPairs.size) {
        errors.push("receipt.summary.denominator must equal manifest cases times trials");
      }
      if (result.summary.total !== samples.length) {
        errors.push("receipt.summary.total must equal the sample count");
      }
      for (const status of RECEIPT_STATUSES) {
        if (result.summary[status] !== counts[status]) {
          errors.push(`receipt.summary.${status} does not match the recorded samples`);
        }
      }
      const totalCounted =
        result.summary.passed +
        result.summary.failed +
        result.summary.timeout +
        result.summary.rollback +
        result.summary.error;
      if (totalCounted !== result.summary.total) {
        errors.push("receipt.summary status counts do not sum to total");
      }
    }
  }
  result.valid = errors.length === 0;
  return result;
}

function checkSafeRelativePath(value: unknown, label: string, errors: string[]): void {
  if (!isSafeRelativePath(value)) {
    errors.push(`${label} must be a plain relative POSIX path`);
  }
}

// ---------------------------------------------------------------------------
// Derivation
// ---------------------------------------------------------------------------

const TECHNICAL_NOTE = "技术结论由交付证据与逐条判定派生，不包含本人审美判断。";
const AESTHETIC_NOTE = "审美判断由本人给出；技术结论不替代本人审美判断。";
const TOOL_EVIDENCE_NOTE =
  "工具证据来自验收运行器与回执校验器（sf-acceptance-receipt/v1），仅作工具链参考；不计入产品验收页的交付物判定与计数，证据文件字节校验仍由 scripts/verify_acceptance_receipt.py 完成。";

type ArtifactReachability = {
  openable: boolean;
  openMode: ArtifactOpenMode;
  reason: ArtifactOpenReason | null;
};

const ARTIFACT_REACHABLE: ArtifactReachability = {
  openable: true,
  openMode: "read_only_locator",
  reason: null,
};
const ARTIFACT_UNREACHABLE: ArtifactReachability = {
  openable: false,
  openMode: "unavailable",
  reason: "artifact_unreachable",
};
const ARTIFACT_OUT_OF_ROOT: ArtifactReachability = {
  openable: false,
  openMode: "unavailable",
  reason: "artifact_out_of_root",
};

function isWithinRoot(root: string, target: string): boolean {
  const prefix = root.endsWith(sep) ? root : root + sep;
  return process.platform === "win32"
    ? target.toLowerCase().startsWith(prefix.toLowerCase())
    : target.startsWith(prefix);
}

/**
 * Read-only reachability probe for a relative artifact ref inside the fixed
 * allowlisted root. It canonicalizes the root and candidate (blocking lexical
 * traversal and symlink/junction escapes), requires a regular file, and opens
 * it read-only only to prove readability. It never reads file bytes, never
 * writes, never spawns processes, and never returns paths or file contents.
 */
function artifactReachability(
  ref: string,
  artifactRoot: string | null | undefined,
): ArtifactReachability {
  if (typeof artifactRoot !== "string" || artifactRoot.length === 0) return ARTIFACT_UNREACHABLE;
  let root: string;
  try {
    root = realpathSync.native(artifactRoot);
    if (!statSync(root).isDirectory()) return ARTIFACT_UNREACHABLE;
  } catch {
    return ARTIFACT_UNREACHABLE;
  }
  let candidate: string;
  try {
    candidate = resolve(root, ...ref.split("/"));
  } catch {
    return ARTIFACT_UNREACHABLE;
  }
  if (!isWithinRoot(root, candidate)) return ARTIFACT_OUT_OF_ROOT;
  let target: string;
  try {
    target = realpathSync.native(candidate);
  } catch {
    return ARTIFACT_UNREACHABLE;
  }
  if (!isWithinRoot(root, target)) return ARTIFACT_OUT_OF_ROOT;
  let fd: number;
  try {
    fd = openSync(target, "r");
  } catch {
    return ARTIFACT_UNREACHABLE;
  }
  try {
    if (!fstatSync(fd).isFile()) return ARTIFACT_UNREACHABLE;
  } catch {
    return ARTIFACT_UNREACHABLE;
  } finally {
    closeSync(fd);
  }
  return ARTIFACT_REACHABLE;
}

function artifactView(record: DeliverableRecord, artifactRoot: string | null): ArtifactView {
  const ref = typeof record.artifactRef === "string" ? record.artifactRef : "";
  const kind = typeof record.artifactKind === "string" ? record.artifactKind : "";
  const summary = typeof record.artifactSummary === "string" ? record.artifactSummary : "";
  const base = { ref, kind, summary, readOnly: true as const };
  if (!isSafeArtifactRef(ref)) {
    return {
      ...base,
      openable: false,
      openMode: "unavailable",
      reason: "unsafe_artifact_locator",
    };
  }
  if (kind.trim().length === 0 || summary.trim().length === 0) {
    return {
      ...base,
      openable: false,
      openMode: "unavailable",
      reason: "missing_artifact_metadata",
    };
  }
  if (ref.startsWith("synthetic://")) {
    // Synthetic locators are not materialized files: keep explicit synthetic
    // semantics and never claim real reachability.
    return {
      ...base,
      openable: false,
      openMode: "synthetic_preview",
      reason: "synthetic_artifact_not_materialized",
    };
  }
  return { ...base, ...artifactReachability(ref, artifactRoot) };
}

function evidenceItem(
  id: string,
  title: string,
  status: EvidenceStatus,
  kind: EvidenceKind,
  origin: AcceptanceOrigin,
  onlyScreenshot: boolean,
): AcceptanceItemView {
  let result: CriterionResult;
  let reason: ItemReason | null = null;
  let detail: string | null = null;
  if (kind === "real_device" && onlyScreenshot) {
    result = "pending_verification";
    reason = "screenshot_not_real_run";
    detail = "仅有截图，不能替代真实运行验证";
  } else if (status === "passed") {
    result = "passed";
  } else if (status === "failed") {
    if (kind === "dev_complete") {
      // "开发未完成" is a pending state, not a failed acceptance item.
      result = "pending_verification";
      detail = "开发尚未完成，待补齐后再验收";
    } else {
      result = "failed";
      detail = "离线测试未通过，需修复后重验";
    }
  } else {
    result = "pending_verification";
    detail = kind === "real_device" ? "尚未取得真机验证结果，保持待验证" : "证据状态未知，保持待验证";
  }
  return {
    id,
    title,
    result,
    label: RESULT_LABELS[result],
    evidenceKind: kind === "real_device" && onlyScreenshot ? "screenshot" : kind,
    evidenceOrigin: origin,
    detail,
    reason,
    source: "evidence",
  };
}

function criterionItem(criterion: DeliverableCriterionRecord): AcceptanceItemView {
  const origin = isAcceptanceOrigin(criterion.origin) ? criterion.origin : "unknown";
  const kind = isEvidenceKind(criterion.evidenceKind) ? criterion.evidenceKind : "none";
  let result: CriterionResult = isCriterionResult(criterion.result)
    ? criterion.result
    : "pending_verification";
  let reason: ItemReason | null = null;
  let detail =
    typeof criterion.detail === "string" && criterion.detail.trim().length > 0
      ? criterion.detail
      : null;
  if (result === "passed") {
    if (kind === "screenshot") {
      result = "pending_verification";
      reason = "screenshot_not_real_run";
      detail = detail ?? "仅有截图，不能替代真实运行验证";
    } else if (kind === "manual") {
      result = "pending_user";
      reason = "manual_requires_user";
      detail = detail ?? "需要本人判断，机器不自动判定通过";
    } else if (kind === "dev_complete" || kind === "offline_test" || kind === "real_device") {
      // Supported machine evidence kinds: keep the passed verdict.
    } else {
      result = "pending_verification";
      reason = "evidence_missing";
      detail = detail ?? "缺少可核验证据，不能判定通过";
    }
  } else if (result === "platform_limited_justified") {
    if (detail === null) {
      result = "failed";
      reason = "platform_limit_unjustified";
      detail = "平台受限缺少依据，不能视为通过";
    }
  } else if (result === "failed") {
    reason = null;
  }
  return {
    id: criterion.id,
    title: typeof criterion.title === "string" ? criterion.title : "",
    result,
    label: RESULT_LABELS[result],
    evidenceKind: kind,
    evidenceOrigin: origin,
    detail,
    reason,
    source: "criterion",
  };
}

function deriveDeliverable(
  record: DeliverableRecord,
  criteria: DeliverableCriterionRecord[],
  artifactRoot: string | null,
): DeliverableView {
  const origin = isAcceptanceOrigin(record.origin) ? record.origin : "unknown";
  const onlyScreenshot = record.onlyScreenshot === true;
  const devComplete = isEvidenceStatus(record.devComplete) ? record.devComplete : "unknown";
  const offlineTests = isEvidenceStatus(record.offlineTests) ? record.offlineTests : "unknown";
  const realDeviceVerification = isEvidenceStatus(record.realDeviceVerification)
    ? record.realDeviceVerification
    : "unknown";

  const items: AcceptanceItemView[] = [
    evidenceItem(
      "dev_complete",
      "开发完成",
      devComplete,
      "dev_complete",
      origin,
      onlyScreenshot,
    ),
    evidenceItem(
      "offline_test",
      "离线测试",
      offlineTests,
      "offline_test",
      origin,
      onlyScreenshot,
    ),
    evidenceItem(
      "real_device",
      "真实设备验证",
      realDeviceVerification,
      "real_device",
      origin,
      onlyScreenshot,
    ),
  ];

  const expected = Array.isArray(record.expectedCriteria)
    ? record.expectedCriteria.filter((title): title is string => typeof title === "string")
    : [];
  const ownCriteria = criteria.filter((criterion) => criterion.deliverableId === record.id);
  const recordedTitles = new Set(ownCriteria.map((criterion) => criterion.title));
  let missingIndex = 0;
  for (const title of expected) {
    if (recordedTitles.has(title)) continue;
    missingIndex += 1;
    items.push({
      id: `missing-criterion-${missingIndex}`,
      title,
      result: "failed",
      label: RESULT_LABELS.failed,
      evidenceKind: "none",
      evidenceOrigin: origin,
      detail: "缺项：未提供该验收项的判定证据",
      reason: "criterion_missing",
      source: "evidence",
    });
  }
  for (const criterion of ownCriteria) items.push(criterionItem(criterion));

  const missingItems: MissingItemView[] = items
    .filter((item) => item.result === "failed")
    .map((item) => ({ itemId: item.id, title: item.title, detail: item.detail }));

  let verdict: DeliverableVerdict;
  if (missingItems.length > 0) {
    verdict = "rejected";
  } else if (
    items.some(
      (item) => item.result === "pending_verification" || item.result === "pending_user",
    )
  ) {
    verdict = "pending_verification";
  } else {
    verdict = "passed";
  }
  const artifact = artifactView(record, artifactRoot);
  // Fail closed: a screenshot-only or unopenable deliverable can never pass.
  if (verdict === "passed" && (onlyScreenshot || !artifact.openable)) {
    verdict = "pending_verification";
  }

  return {
    id: record.id,
    title: record.title,
    owner: record.owner,
    goalId: record.goalId ?? null,
    origin,
    artifact,
    verdict,
    verdictLabel: VERDICT_LABELS[verdict],
    missingItems,
    items,
    technical: {
      verdict,
      verdictLabel: VERDICT_LABELS[verdict],
      note: TECHNICAL_NOTE,
    },
    aesthetic: {
      state: "pending_user",
      label: "待用户判断",
      decidedBy: null,
      note: AESTHETIC_NOTE,
    },
    evidence: {
      devComplete,
      offlineTests,
      realDeviceVerification,
      onlyScreenshot,
    },
    recordedAt: record.recordedAt,
  };
}

function deriveViewOrigin(origins: AcceptanceOrigin[]): AcceptanceViewOrigin {
  if (origins.length === 0) return "unknown";
  const unique = new Set(origins);
  if (unique.size === 1) return origins[0] ?? "unknown";
  return "mixed";
}

export type DeliveryAcceptanceOptions = {
  /**
   * Fixed allowlisted root for relative artifact reachability checks. When
   * omitted, relative artifacts fail closed as `artifact_unreachable`.
   */
  artifactRoot?: string | null;
};

export function deriveDeliveryAcceptance(
  inputs: DeliveryAcceptanceInputs,
  options: DeliveryAcceptanceOptions = {},
): DeliveryAcceptanceView {
  const exceptions: DeliveryAcceptanceException[] = [];
  const deliverableIds = new Set(inputs.deliverables.map((item) => item.id));
  const criteriaByDeliverable = new Map<string, DeliverableCriterionRecord[]>();
  for (const criterion of inputs.criteria) {
    if (!deliverableIds.has(criterion.deliverableId)) {
      exceptions.push({
        kind: "unknown_deliverable",
        identity: criterion.id,
        message: `验收项引用了不存在的交付物：${criterion.deliverableId}`,
      });
      continue;
    }
    const list = criteriaByDeliverable.get(criterion.deliverableId) ?? [];
    list.push(criterion);
    criteriaByDeliverable.set(criterion.deliverableId, list);
  }

  const artifactRoot = options.artifactRoot ?? null;
  const deliverables = inputs.deliverables.map((record) =>
    deriveDeliverable(record, criteriaByDeliverable.get(record.id) ?? [], artifactRoot),
  );

  const counts: DeliveryAcceptanceCounts = {
    deliverables: deliverables.length,
    passed: 0,
    rejected: 0,
    pendingVerification: 0,
    items: 0,
    itemsPassed: 0,
    itemsFailed: 0,
    itemsPendingVerification: 0,
    itemsPendingUser: 0,
    itemsPlatformLimited: 0,
    toolReceipts: inputs.toolReceipts.length,
    toolReceiptsValid: 0,
    toolReceiptsInvalid: 0,
  };
  for (const deliverable of deliverables) {
    if (deliverable.verdict === "passed") counts.passed += 1;
    else if (deliverable.verdict === "rejected") counts.rejected += 1;
    else counts.pendingVerification += 1;
    for (const item of deliverable.items) {
      counts.items += 1;
      if (item.result === "passed") counts.itemsPassed += 1;
      else if (item.result === "failed") counts.itemsFailed += 1;
      else if (item.result === "pending_verification") counts.itemsPendingVerification += 1;
      else if (item.result === "pending_user") counts.itemsPendingUser += 1;
      else counts.itemsPlatformLimited += 1;
    }
  }

  const receipts: ToolReceiptView[] = inputs.toolReceipts.map((record) => {
    const validation = validateAcceptanceReceipt(record.receipt);
    if (validation.valid) counts.toolReceiptsValid += 1;
    else {
      counts.toolReceiptsInvalid += 1;
      exceptions.push({
        kind: "invalid_tool_receipt",
        identity: record.id,
        message: `工具证据回执无效：${validation.errors[0] ?? "unknown"}`,
      });
    }
    return {
      id: record.id,
      receiptId: validation.receiptId,
      isolation: validation.isolation,
      trials: validation.trials,
      valid: validation.valid,
      errors: validation.errors,
      summary: validation.summary,
      graderIndependent: validation.graderIndependent,
      manifestSha256: validation.manifestSha256,
      countedAsProductAcceptance: false,
      recordedAt: record.recordedAt,
    };
  });

  const origins: AcceptanceOrigin[] = [];
  for (const deliverable of deliverables) {
    origins.push(deliverable.origin);
    for (const item of deliverable.items) origins.push(item.evidenceOrigin);
  }

  return {
    schema: "pa-delivery-acceptance/v1",
    origin: deriveViewOrigin(origins),
    deliverables,
    counts,
    toolEvidence: {
      role: "tool_evidence",
      countedAsProductAcceptance: false,
      note: TOOL_EVIDENCE_NOTE,
      receipts,
    },
    exceptions,
  };
}
