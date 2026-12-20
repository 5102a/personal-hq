import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

export const DESKTOP_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

export const RECEIPT_SCHEMA = "sf-acceptance-receipt/v1";
export const EVIDENCE_SCHEMA = "sf-acceptance-evidence/v1";
export const MANIFEST_SCHEMA = "sf-holdout-manifest/v1";
export const SUMMARY_SCHEMA = "desktop-acceptance-product-summary/v1";

export const DEFAULT_MANIFEST_RELATIVE = "scripts/acceptance/manifest.json";
export const CHECKS_DIR_RELATIVE = "scripts/acceptance/checks";
export const VITEST_CONFIG_RELATIVE = "vitest.acceptance.config.ts";
export const REPORT_FILENAME = "acceptance-product-receipt.json";
export const EVIDENCE_DIRNAME = `${REPORT_FILENAME}.evidence`;
export const SUMMARY_FILENAME = "acceptance-product-summary.json";

export const GRADER_CONTEXT = "isolated-process";
const ALLOWED_FLAGS = new Set(["--allow-child-process"]);
const CASE_ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
const TOKEN_RE = /^[a-z][a-z0-9-]{0,31}$/;
const MANIFEST_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const MANIFEST_FIELDS = [
  "schema",
  "manifestId",
  "frozenAt",
  "isolation",
  "cases",
  "contentSha256",
];
const CASE_FIELDS = [
  "id",
  "taskType",
  "complexity",
  "smokeSha256",
  "holdoutSha256",
  "checkFlags",
  "checkTimeoutSec",
];
const CHECK_KINDS = ["smoke", "holdout"];
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const FAILURE_SUMMARY_LIMIT = 1600;

export const UNVERIFIED_ITEMS = [
  "Real Tauri GUI/WebView2 window creation, rendering, lifecycle, tray, and OS integration are not exercised; checks run the React renderer under vitest/jsdom with a mocked @tauri-apps/api/core boundary.",
  "The Rust host IPC handlers (desktop_*, pa_*, sf_*) are not executed; synthetic invoke responses stand in for the host boundary.",
  "Real SF daemon, PA CLI, and AetherDesk Hub processes, sockets, and network endpoints are not contacted.",
  "No real model calls, no real blind-holdout trials: all scenarios use synthetic fixtures and isolation is reported honestly as synthetic.",
  "Failure, timeout, and missing-check paths are exercised through the injectable check runner in unit tests; the real gate run does not intentionally fail a scenario.",
  "Timing p50/p95 values are descriptive over the recorded trials on this host and are never used as a pass/fail threshold.",
];

export const UNKNOWN_ITEMS = [
  {
    area: "tauri-runtime",
    status: "unknown",
    reason: "No real WebView process is started by this harness; runtime-only facts such as tray registration or CSP enforcement stay unverified.",
  },
  {
    area: "external-services",
    status: "unknown",
    reason: "SF/PA/AetherDesk availability and credential-gated endpoints are outside the synthetic acceptance scope.",
  },
];

const USAGE = `Usage: node scripts/acceptance-product.mjs --out <repo-external-dir> [options]

Runs the frozen desktop product acceptance scenarios against the current
renderer code, writing an sf-acceptance-receipt/v1 report plus raw evidence.

Options:
  --out <dir>              Required. Output directory outside any git worktree;
                           must be missing or empty.
  --manifest <file>        Override frozen manifest path (default:
                           scripts/acceptance/manifest.json).
  --manifest-sha256 <hex>  Optional pin for the raw manifest file SHA-256.
  --trials <1..20>         Trials per scenario (default: 1).
  --help, -h               Show this help and exit.

Exit codes: 0 all samples passed, 1 receipt written with non-passed samples,
2 usage/input/manifest error (no receipt written).`;

export function roundMs(value) {
  return Math.round(value * 1000) / 1000;
}

export function normalizeLf(text) {
  return text.replace(/\r\n/g, "\n");
}

export function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalize(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === "object") {
    const ordered = {};
    for (const key of Object.keys(value).sort()) {
      ordered[key] = canonicalize(value[key]);
    }
    return ordered;
  }
  return value;
}

export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

/** Returns the manifest with a freshly computed contentSha256. */
export function sealManifest(content) {
  const body = {
    schema: content.schema,
    manifestId: content.manifestId,
    frozenAt: content.frozenAt,
    isolation: content.isolation,
    cases: (content.cases ?? []).map((entry) => ({
      id: entry.id,
      taskType: entry.taskType,
      complexity: entry.complexity,
      smokeSha256: entry.smokeSha256,
      holdoutSha256: entry.holdoutSha256,
      checkFlags: [...(entry.checkFlags ?? [])],
      checkTimeoutSec: entry.checkTimeoutSec,
    })),
  };
  const digest = sha256Hex(canonicalJson(body));
  return {
    ...body,
    contentSha256: digest,
  };
}

function checkExactKeys(value, expected, label, errors) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    errors.push(`${label} must be an object`);
    return false;
  }
  const keys = new Set(Object.keys(value));
  const missing = expected.filter((key) => !keys.has(key));
  const unknown = [...keys].filter((key) => !expected.includes(key)).sort();
  if (missing.length > 0) {
    errors.push(`${label} missing field(s): ${missing.join(", ")}`);
  }
  if (unknown.length > 0) {
    errors.push(`${label} unknown field(s): ${unknown.join(", ")}`);
  }
  return missing.length === 0 && unknown.length === 0;
}

function isHex64(value) {
  return typeof value === "string" && HEX64_RE.test(value);
}

function isTimestamp(value) {
  return (
    typeof value === "string" &&
    TIMESTAMP_RE.test(value) &&
    !Number.isNaN(Date.parse(value))
  );
}

/** Pure fail-closed manifest validation mirroring verify_acceptance_receipt.py. */
export function manifestErrors(manifest) {
  const errors = [];
  if (!checkExactKeys(manifest, MANIFEST_FIELDS, "manifest", errors)) {
    return errors;
  }
  if (manifest.schema !== MANIFEST_SCHEMA) {
    errors.push(`manifest.schema must be ${MANIFEST_SCHEMA}`);
  }
  if (
    typeof manifest.manifestId !== "string" ||
    !MANIFEST_ID_RE.test(manifest.manifestId)
  ) {
    errors.push("manifest.manifestId is invalid");
  }
  if (!isTimestamp(manifest.frozenAt)) {
    errors.push("manifest.frozenAt must be an ISO-8601 UTC timestamp");
  }
  if (manifest.isolation !== "synthetic" && manifest.isolation !== "real") {
    errors.push("manifest.isolation must be synthetic or real");
  }
  if (!Array.isArray(manifest.cases) || manifest.cases.length === 0) {
    errors.push("manifest.cases must be a non-empty array");
  } else {
    const seen = new Set();
    manifest.cases.forEach((entry, index) => {
      const label = `manifest.cases[${index}]`;
      if (!checkExactKeys(entry, CASE_FIELDS, label, errors)) {
        return;
      }
      if (typeof entry.id !== "string" || !CASE_ID_RE.test(entry.id)) {
        errors.push(`${label}.id is invalid`);
      } else if (seen.has(entry.id)) {
        errors.push(`${label}.id duplicates ${entry.id}`);
      } else {
        seen.add(entry.id);
      }
      for (const field of ["taskType", "complexity"]) {
        if (typeof entry[field] !== "string" || !TOKEN_RE.test(entry[field])) {
          errors.push(`${label}.${field} is invalid`);
        }
      }
      if (!isHex64(entry.smokeSha256)) {
        errors.push(`${label}.smokeSha256 must be a lowercase SHA-256 hex digest`);
      }
      if (!isHex64(entry.holdoutSha256)) {
        errors.push(`${label}.holdoutSha256 must be a lowercase SHA-256 hex digest`);
      }
      if (
        !Array.isArray(entry.checkFlags) ||
        entry.checkFlags.some(
          (flag) => typeof flag !== "string" || !ALLOWED_FLAGS.has(flag),
        )
      ) {
        errors.push(`${label}.checkFlags contains an unsupported flag`);
      } else if (new Set(entry.checkFlags).size !== entry.checkFlags.length) {
        errors.push(`${label}.checkFlags contains duplicates`);
      }
      if (
        !Number.isInteger(entry.checkTimeoutSec) ||
        entry.checkTimeoutSec < 1 ||
        entry.checkTimeoutSec > 300
      ) {
        errors.push(`${label}.checkTimeoutSec must be an integer between 1 and 300`);
      }
    });
  }
  if (isHex64(manifest.contentSha256)) {
    const { contentSha256, ...body } = manifest;
    if (sha256Hex(canonicalJson(body)) !== contentSha256) {
      errors.push("manifest.contentSha256 does not match canonical manifest content");
    }
  } else {
    errors.push("manifest.contentSha256 must be a lowercase SHA-256 hex digest");
  }
  return errors;
}

export function checkRelativePath(caseId, check) {
  return `${CHECKS_DIR_RELATIVE}/${caseId}.${check}.check.tsx`;
}

function readManifestFile(manifestPath) {
  let raw;
  try {
    raw = readFileSync(manifestPath);
  } catch (error) {
    throw new Error(`manifest is missing or unreadable: ${error.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch (error) {
    throw new Error(`manifest is not valid JSON: ${error.message}`);
  }
  const errors = manifestErrors(parsed);
  if (errors.length > 0) {
    throw new Error(`manifest validation failed: ${errors.join("; ")}`);
  }
  return { raw, manifest: parsed, sha256: sha256Hex(raw) };
}

/**
 * Verifies each case's smoke/holdout check file against the frozen digests.
 * Check file line endings are normalized to LF before hashing so a Windows
 * CRLF checkout does not break the frozen manifest.
 */
export function verifyManifestChecks(
  manifest,
  desktopRoot = DESKTOP_ROOT,
  { readFile = readFileSync } = {},
) {
  const results = [];
  for (const entry of manifest.cases) {
    for (const check of CHECK_KINDS) {
      const relative = checkRelativePath(entry.id, check);
      const absolute = path.join(desktopRoot, ...relative.split("/"));
      const expected = entry[`${check}Sha256`];
      let status = "ok";
      let actualSha256 = null;
      let detail = null;
      try {
        const text = readFile(absolute, "utf8");
        actualSha256 = sha256Hex(normalizeLf(text));
        if (actualSha256 !== expected) {
          status = "mismatch";
          detail = `expected ${expected} but found ${actualSha256}`;
        }
      } catch (error) {
        status = "missing";
        detail = error.message;
      }
      results.push({
        caseId: entry.id,
        check,
        file: relative,
        expectedSha256: expected,
        actualSha256,
        status,
        detail,
      });
    }
  }
  return results;
}

export function parseCliArgs(argv) {
  const parsed = {
    help: false,
    outDir: null,
    manifestPath: null,
    manifestSha256: null,
    trials: 1,
  };
  const takeValue = (flag, inline, index) => {
    if (inline !== undefined) {
      if (inline.length === 0) {
        throw new Error(`${flag} requires a value`);
      }
      return [inline, index];
    }
    if (index + 1 >= argv.length) {
      throw new Error(`${flag} requires a value`);
    }
    return [argv[index + 1], index + 1];
  };
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (raw === "--help" || raw === "-h") {
      parsed.help = true;
      continue;
    }
    if (raw === "--") {
      continue;
    }
    if (!raw.startsWith("--")) {
      throw new Error(`unexpected positional argument: ${raw}`);
    }
    const eq = raw.indexOf("=");
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    const inline = eq === -1 ? undefined : raw.slice(eq + 1);
    if (flag === "--out") {
      const [value, next] = takeValue(flag, inline, index);
      index = next;
      parsed.outDir = value;
    } else if (flag === "--manifest") {
      const [value, next] = takeValue(flag, inline, index);
      index = next;
      parsed.manifestPath = value;
    } else if (flag === "--manifest-sha256") {
      const [value, next] = takeValue(flag, inline, index);
      index = next;
      parsed.manifestSha256 = value;
    } else if (flag === "--trials") {
      const [value, next] = takeValue(flag, inline, index);
      index = next;
      if (!/^\d+$/.test(value)) {
        throw new Error("--trials must be an integer between 1 and 20");
      }
      parsed.trials = Number(value);
    } else {
      throw new Error(`unknown option: ${flag}`);
    }
  }
  if (parsed.help) {
    return parsed;
  }
  if (parsed.outDir === null) {
    throw new Error("--out is required");
  }
  if (
    !Number.isInteger(parsed.trials) ||
    parsed.trials < 1 ||
    parsed.trials > 20
  ) {
    throw new Error("--trials must be an integer between 1 and 20");
  }
  if (parsed.manifestSha256 !== null && !isHex64(parsed.manifestSha256)) {
    throw new Error("--manifest-sha256 must be a lowercase SHA-256 hex digest");
  }
  return parsed;
}

export function assertOutsideRepository(dir) {
  let current = path.resolve(dir);
  for (;;) {
    if (existsSync(path.join(current, ".git"))) {
      throw new Error("--out must be outside the repository");
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return;
    }
    current = parent;
  }
}

function tokenizeErrorCode(code) {
  const cleaned = String(code ?? "spawn-failed")
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28);
  if (cleaned.length === 0) {
    return "spawn-failed";
  }
  return /^[a-z]/.test(cleaned) ? cleaned : `spawn-${cleaned}`;
}

function logicalCommand(checkFile) {
  return `node <vitest/vitest.mjs> run --config ${VITEST_CONFIG_RELATIVE} --reporter=basic ${checkFile}`;
}

/** Runs one check file in an isolated vitest process (zero visible windows). */
export function runCheckProcess({
  desktopRoot = DESKTOP_ROOT,
  checkFile,
  timeoutMs = 60,
  spawnFn = spawnSync,
}) {
  const command = logicalCommand(checkFile);
  let vitestEntry;
  try {
    const requireFromDesktop = createRequire(path.join(desktopRoot, "package.json"));
    vitestEntry = requireFromDesktop.resolve("vitest/vitest.mjs");
  } catch (error) {
    return {
      checkFile,
      command,
      exitCode: null,
      timedOut: false,
      durationMs: 0,
      stdout: "",
      stderr: "",
      spawnError: "vitest-unavailable",
      detail: error.message,
    };
  }
  const args = [
    vitestEntry,
    "run",
    "--config",
    VITEST_CONFIG_RELATIVE,
    "--reporter=basic",
    checkFile,
  ];
  const started = performance.now();
  const result = spawnFn(process.execPath, args, {
    cwd: desktopRoot,
    encoding: "utf8",
    timeout: timeoutMs * 1000,
    killSignal: "SIGKILL",
    windowsHide: true,
    maxBuffer: MAX_OUTPUT_BYTES,
    env: {
      ...process.env,
      CI: "1",
      NO_COLOR: "1",
      FORCE_COLOR: "0",
    },
  });
  const durationMs = roundMs(performance.now() - started);
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  const stderr = typeof result.stderr === "string" ? result.stderr : "";
  const timedOut = result.error?.code === "ETIMEDOUT";
  if (result.error !== undefined && result.error !== null && !timedOut) {
    return {
      checkFile,
      command,
      exitCode: null,
      timedOut: false,
      durationMs,
      stdout,
      stderr,
      spawnError: "spawn-failed",
      detail: `${result.error.code ?? "error"}: ${result.error.message}`,
    };
  }
  if (!timedOut && !Number.isInteger(result.status)) {
    return {
      checkFile,
      command,
      exitCode: null,
      timedOut: false,
      durationMs,
      stdout,
      stderr,
      spawnError: "spawn-failed",
      detail: `check process ended without an exit code (signal=${String(result.signal)})`,
    };
  }
  return {
    checkFile,
    command,
    exitCode: timedOut ? (Number.isInteger(result.status) ? result.status : null) : result.status,
    timedOut,
    durationMs,
    stdout,
    stderr,
    spawnError: null,
    detail: null,
  };
}

function normalizeRunnerResult(result, fallback) {
  if (result === null || typeof result !== "object") {
    throw new Error(`${fallback.checkFile} check runner returned an invalid result`);
  }
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  const stderr = typeof result.stderr === "string" ? result.stderr : "";
  const timedOut = result.timedOut === true;
  const spawnError =
    result.spawnError === undefined || result.spawnError === null || result.spawnError === ""
      ? null
      : tokenizeErrorCode(result.spawnError);
  let exitCode = result.exitCode === undefined ? null : result.exitCode;
  if (exitCode !== null && !Number.isInteger(exitCode)) {
    exitCode = null;
  }
  if (!spawnError && !timedOut && exitCode === null) {
    return {
      ...fallback,
      exitCode: null,
      timedOut: false,
      durationMs: Number.isFinite(result.durationMs) ? Math.max(0, result.durationMs) : 0,
      stdout,
      stderr,
      spawnError: "spawn-failed",
      detail: "check runner result is missing an integer exitCode",
    };
  }
  return {
    ...fallback,
    exitCode,
    timedOut,
    durationMs:
      Number.isFinite(result.durationMs) && result.durationMs >= 0
        ? Math.round(result.durationMs * 1000) / 1000
        : 0,
    stdout,
    stderr,
    spawnError,
    detail: typeof result.detail === "string" ? result.detail : null,
  };
}

function processEvidence(run) {
  return {
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    durationMs: run.durationMs,
    stdoutSha256: sha256Hex(run.stdout),
    stderrSha256: sha256Hex(run.stderr),
    stdout: run.stdout,
    stderr: run.stderr,
  };
}

function tail(text, limit = FAILURE_SUMMARY_LIMIT) {
  const trimmed = text.trim();
  if (trimmed.length <= limit) {
    return trimmed;
  }
  return `…${trimmed.slice(trimmed.length - limit)}`;
}

function failureSummaryForRun(run, timeoutMs) {
  if (run.spawnError !== null) {
    return tail(run.detail ?? run.spawnError);
  }
  if (run.timedOut) {
    return `timed out after ${timeoutMs}s`;
  }
  if (run.exitCode === 0) {
    return null;
  }
  const stream = run.stderr.trim().length > 0 ? run.stderr : run.stdout;
  return tail(`exitCode=${run.exitCode}: ${stream}`);
}

function checkSummary(check, file, run, integrityEntry, timeoutMs) {
  if (integrityEntry.status !== "ok") {
    return {
      checkFile: file,
      command: null,
      exitCode: null,
      timedOut: false,
      durationMs: null,
      failureSummary: `${integrityEntry.status}: ${integrityEntry.detail}`,
    };
  }
  if (run === null) {
    return {
      checkFile: file,
      command: null,
      exitCode: null,
      timedOut: false,
      durationMs: null,
      failureSummary: `${check} check was not executed`,
    };
  }
  return {
    checkFile: file,
    command: run.command,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    durationMs: run.durationMs,
    failureSummary: failureSummaryForRun(run, timeoutMs),
  };
}

function nearestRank(sorted, percentile) {
  const index = Math.max(0, Math.ceil(percentile * sorted.length) - 1);
  return sorted[index];
}

export function summarizeDurations(values) {
  const finite = values.filter(
    (value) => typeof value === "number" && Number.isFinite(value) && value >= 0,
  );
  if (finite.length === 0) {
    return null;
  }
  const sorted = [...finite].sort((left, right) => left - right);
  const total = finite.reduce((sum, value) => sum + value, 0);
  return {
    count: finite.length,
    minMs: roundMs(sorted[0]),
    p50Ms: roundMs(nearestRank(sorted, 0.5)),
    p95Ms: roundMs(nearestRank(sorted, 0.95)),
    maxMs: roundMs(sorted[sorted.length - 1]),
    meanMs: roundMs(total / finite.length),
    method: "nearest-rank",
  };
}

function prepareOutDir(outDir) {
  assertOutsideRepository(outDir);
  const resolved = path.resolve(outDir);
  if (existsSync(resolved)) {
    if (!statSync(resolved).isDirectory()) {
      throw new Error("--out exists and is not a directory");
    }
    if (readdirSync(resolved).length > 0) {
      throw new Error("--out directory must be empty when it already exists");
    }
  } else {
    mkdirSync(resolved, { recursive: true });
  }
  const receiptPath = path.join(resolved, REPORT_FILENAME);
  const evidenceDir = path.join(resolved, EVIDENCE_DIRNAME);
  const summaryPath = path.join(resolved, SUMMARY_FILENAME);
  for (const target of [receiptPath, evidenceDir, summaryPath]) {
    if (existsSync(target)) {
      throw new Error(`output target already exists: ${path.basename(target)}`);
    }
  }
  return { outDir: resolved, receiptPath, evidenceDir, summaryPath };
}

function writeExclusive(filePath, content) {
  writeFileSync(filePath, content, { encoding: "utf8", flag: "wx" });
}

function manifestLabelFor(manifestPath, desktopRoot) {
  const relative = path.relative(desktopRoot, manifestPath);
  if (
    relative.length > 0 &&
    !relative.startsWith("..") &&
    !path.isAbsolute(relative)
  ) {
    return relative.split(path.sep).join("/");
  }
  return path.basename(manifestPath);
}

/**
 * Runs the frozen product acceptance scenarios and writes the receipt,
 * evidence files, and companion summary.
 */
export function runProductAcceptance({
  outDir,
  desktopRoot = DESKTOP_ROOT,
  manifestPath = null,
  manifestSha256 = null,
  trials = 1,
  checkRunner = null,
  now = () => new Date().toISOString(),
  receiptId = null,
} = {}) {
  if (typeof outDir !== "string" || outDir.length === 0) {
    throw new Error("--out is required");
  }
  if (!Number.isInteger(trials) || trials < 1 || trials > 20) {
    throw new Error("--trials must be an integer between 1 and 20");
  }
  if (manifestSha256 !== null && !isHex64(manifestSha256)) {
    throw new Error("--manifest-sha256 must be a lowercase SHA-256 hex digest");
  }
  const resolvedManifestPath =
    manifestPath === null
      ? path.join(desktopRoot, ...DEFAULT_MANIFEST_RELATIVE.split("/"))
      : path.resolve(manifestPath);
  const manifestInfo = readManifestFile(resolvedManifestPath);
  if (manifestSha256 !== null && manifestInfo.sha256 !== manifestSha256) {
    throw new Error(
      `manifest sha256 mismatch: expected ${manifestSha256} but found ${manifestInfo.sha256}`,
    );
  }
  const { manifest } = manifestInfo;
  const integrity = verifyManifestChecks(manifest, desktopRoot);
  const integrityByKey = new Map(
    integrity.map((entry) => [`${entry.caseId}:${entry.check}`, entry]),
  );
  const { receiptPath, evidenceDir, summaryPath } = prepareOutDir(outDir);
  mkdirSync(evidenceDir, { recursive: false });

  const generatedAt = now();
  const id = receiptId ?? `product-${randomUUID()}`;
  const samples = [];
  const scenarios = [];
  const failures = [];

  try {
    for (let trial = 1; trial <= trials; trial += 1) {
      for (const entry of manifest.cases) {
        const started = performance.now();
        const timeoutMs = entry.checkTimeoutSec;
        const smokeEntry = integrityByKey.get(`${entry.id}:smoke`);
        const holdoutEntry = integrityByKey.get(`${entry.id}:holdout`);
        const brokenEntry = [smokeEntry, holdoutEntry].find(
          (item) => item.status !== "ok",
        );

        let status;
        let errorCode = null;
        let smokeRecord = null;
        let holdoutRecord = null;
        let smokeRun = null;
        let holdoutRun = null;
        let errorDetail = null;

        if (brokenEntry !== undefined) {
          status = "error";
          errorCode =
            brokenEntry.status === "missing"
              ? "check-missing"
              : "check-hash-mismatch";
          errorDetail = `${brokenEntry.file}: ${brokenEntry.detail}`;
        } else {
          const invoke = (check, checkFile, checkEntry) => {
            const fallback = {
              checkFile,
              command: logicalCommand(checkFile),
              exitCode: null,
              timedOut: false,
              durationMs: 0,
              stdout: "",
              stderr: "",
              spawnError: null,
              detail: null,
            };
            if (checkRunner === null) {
              return runCheckProcess({ desktopRoot, checkFile, timeoutMs });
            }
            return normalizeRunnerResult(
              checkRunner({
                caseId: entry.id,
                check,
                checkFile,
                timeoutMs,
                desktopRoot,
              }),
              fallback,
            );
          };
          smokeRun = invoke(
            "smoke",
            checkRelativePath(entry.id, "smoke"),
            smokeEntry,
          );
          holdoutRun = invoke(
            "holdout",
            checkRelativePath(entry.id, "holdout"),
            holdoutEntry,
          );
          const failedSpawn = [smokeRun, holdoutRun].find(
            (run) => run.spawnError !== null,
          );
          if (failedSpawn !== undefined) {
            status = "error";
            errorCode = failedSpawn.spawnError;
            errorDetail = failedSpawn.detail;
          } else {
            smokeRecord = processEvidence(smokeRun);
            holdoutRecord = processEvidence(holdoutRun);
            if (smokeRecord.timedOut || holdoutRecord.timedOut) {
              status = "timeout";
            } else if (
              smokeRecord.exitCode === 0 &&
              holdoutRecord.exitCode === 0
            ) {
              status = "passed";
            } else {
              status = "failed";
            }
          }
        }

        const durationMs = roundMs(performance.now() - started);
        const evidence = {
          schema: EVIDENCE_SCHEMA,
          caseId: entry.id,
          trial,
          status,
          source: manifest.isolation,
          candidate: "baseline",
          smoke: status === "error" ? null : smokeRecord,
          holdout: status === "error" ? null : holdoutRecord,
          errorCode,
        };
        const evidenceText = `${JSON.stringify(evidence, null, 2)}\n`;
        const relativeEvidencePath = `${EVIDENCE_DIRNAME}/${entry.id}--trial-${trial}.json`;
        writeExclusive(
          path.join(evidenceDir, `${entry.id}--trial-${trial}.json`),
          evidenceText,
        );
        const sample = {
          caseId: entry.id,
          trial,
          status,
          source: manifest.isolation,
          graderIndependent: true,
          durationMs,
          evidence: {
            path: relativeEvidencePath,
            sha256: sha256Hex(evidenceText),
          },
        };
        samples.push(sample);

        const smokeSummary = checkSummary(
          "smoke",
          checkRelativePath(entry.id, "smoke"),
          smokeRun,
          smokeEntry,
          timeoutMs,
        );
        const holdoutSummary = checkSummary(
          "holdout",
          checkRelativePath(entry.id, "holdout"),
          holdoutRun,
          holdoutEntry,
          timeoutMs,
        );
        let failureSummary = null;
        if (status !== "passed") {
          if (status === "error") {
            failureSummary = errorDetail ?? errorCode;
          } else {
            const pieces = [
              smokeSummary.failureSummary,
              holdoutSummary.failureSummary,
            ].filter((piece) => typeof piece === "string" && piece.length > 0);
            failureSummary = tail(pieces.join("\n---\n"));
          }
        }
        const scenario = {
          caseId: entry.id,
          taskType: entry.taskType,
          complexity: entry.complexity,
          trial,
          status,
          durationMs,
          errorCode,
          smoke: smokeSummary,
          holdout: holdoutSummary,
          failureSummary,
        };
        scenarios.push(scenario);
        if (status !== "passed") {
          failures.push(scenario);
        }
      }
    }

    const counts = {
      passed: 0,
      failed: 0,
      timeout: 0,
      rollback: 0,
      error: 0,
    };
    for (const sample of samples) {
      counts[sample.status] += 1;
    }
    const summary = {
      total: samples.length,
      passed: counts.passed,
      failed: counts.failed,
      timeout: counts.timeout,
      rollback: counts.rollback,
      error: counts.error,
      denominator: manifest.cases.length * trials,
    };
    const exitCode =
      summary.passed === summary.total && summary.total === summary.denominator ? 0 : 1;
    const receipt = {
      schema: RECEIPT_SCHEMA,
      receiptId: id,
      generatedAt,
      trials,
      isolation: manifest.isolation,
      grader: { independent: true, context: GRADER_CONTEXT },
      manifest: { sha256: manifestInfo.sha256, content: manifest },
      summary,
      samples,
    };
    const receiptText = `${JSON.stringify(receipt, null, 2)}\n`;
    const receiptSha256 = sha256Hex(receiptText);
    writeExclusive(receiptPath, receiptText);

    const checks = scenarios.flatMap((scenario) =>
      [scenario.smoke, scenario.holdout]
        .map((item) => item.durationMs)
        .filter((value) => typeof value === "number"),
    );
    const firstTrial = scenarios.filter((scenario) => scenario.trial === 1);
    const firstRunStats = summarizeDurations(
      firstTrial.map((scenario) => scenario.durationMs),
    );
    const companion = {
      schema: SUMMARY_SCHEMA,
      generatedAt,
      receiptId: id,
      exitCode,
      receipt: { file: REPORT_FILENAME, sha256: receiptSha256 },
      manifest: {
        file: manifestLabelFor(resolvedManifestPath, desktopRoot),
        sha256: manifestInfo.sha256,
        manifestId: manifest.manifestId,
        frozenAt: manifest.frozenAt,
        caseCount: manifest.cases.length,
      },
      trials,
      isolation: manifest.isolation,
      counts: summary,
      timing: {
        method: "nearest-rank",
        scope:
          "descriptive host-local timings for synthetic checks; never used as a pass/fail threshold",
        firstRun: {
          trial: 1,
          byScenarioMs: Object.fromEntries(
            firstTrial.map((scenario) => [scenario.caseId, scenario.durationMs]),
          ),
          ...(firstRunStats ?? {
            count: 0,
            minMs: null,
            p50Ms: null,
            p95Ms: null,
            maxMs: null,
            meanMs: null,
            method: "nearest-rank",
          }),
        },
        sampleDurationMs: summarizeDurations(
          scenarios.map((scenario) => scenario.durationMs),
        ),
        checkDurationMs: summarizeDurations(checks),
      },
      commandContract: {
        workingDirectory: "apps/desktop",
        invocation:
          "pnpm --dir apps/desktop run acceptance:product -- --out <repo-external-dir>",
        checkCommandTemplate: `node <vitest/vitest.mjs> run --config ${VITEST_CONFIG_RELATIVE} --reporter=basic <checkFile>`,
        checkFiles: scenarios.map((scenario) => ({
          caseId: scenario.caseId,
          trial: scenario.trial,
          smoke: scenario.smoke.checkFile,
          holdout: scenario.holdout.checkFile,
        })),
      },
      scenarios,
      failures,
      unverified: UNVERIFIED_ITEMS,
      unknowns: UNKNOWN_ITEMS,
    };
    const companionText = `${JSON.stringify(companion, null, 2)}\n`;
    writeExclusive(summaryPath, companionText);
    return {
      exitCode,
      receipt,
      receiptPath,
      receiptSha256,
      evidenceDir,
      summary: companion,
      summaryPath,
      summarySha256: sha256Hex(companionText),
    };
  } catch (error) {
    rmSync(evidenceDir, { recursive: true, force: true });
    for (const target of [receiptPath, summaryPath]) {
      rmSync(target, { force: true });
    }
    throw error;
  }
}

export function main(
  argv = process.argv.slice(2),
  { stdout = process.stdout, stderr = process.stderr } = {},
) {
  let args;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    stderr.write(`error: ${error.message}\n\n${USAGE}\n`);
    return 2;
  }
  if (args.help) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  try {
    const manifestPath =
      args.manifestPath === null ? null : path.resolve(args.manifestPath);
    const result = runProductAcceptance({
      outDir: args.outDir,
      manifestPath,
      manifestSha256: args.manifestSha256,
      trials: args.trials,
    });
    const { summary } = result;
    stdout.write(
      `acceptance:product ${result.exitCode === 0 ? "PASS" : "FAIL"} ` +
        `scenarios=${summary.counts.denominator} passed=${summary.counts.passed} ` +
        `failed=${summary.counts.failed} timeout=${summary.counts.timeout} ` +
        `error=${summary.counts.error} receipt=${result.receiptPath} ` +
        `summary=${result.summaryPath}\n`,
    );
    return result.exitCode;
  } catch (error) {
    stderr.write(`error: ${error.message}\n`);
    return 2;
  }
}

const invokedDirectly =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]).toLowerCase() ===
    path.resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (invokedDirectly) {
  process.exitCode = main();
}
