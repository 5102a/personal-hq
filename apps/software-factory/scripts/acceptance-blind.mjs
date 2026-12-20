// Offline, deterministic blind-acceptance runner for frozen Holdout manifests.
//
// It reuses the repository benchmark case modules and the shared external-check
// sandbox declaration. It never calls a model, never special-cases a case id or
// fixture, and fails closed on any manifest/hash/structure mismatch.
//
// Usage:
//   node scripts/acceptance-blind.mjs --manifest <manifest.json> --out <new-outside-repo.json>
//     [--manifest-sha256 <hex>] [--candidate <dir>]
//
// Exit codes: 0 every sample passed, 1 receipt written with non-passed samples,
// 2 usage, input, manifest or candidate error (no receipt is written).
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkFlagsFor, checkTimeoutSecFor } from "../benchmarks/external-check.mjs";
import { cases as core } from "../benchmarks/cases/core.mjs";
import { cases as features } from "../benchmarks/cases/features.mjs";
import { cases as reliability } from "../benchmarks/cases/reliability.mjs";
import { cases as research } from "../benchmarks/cases/research.mjs";
import { cases as performanceCases } from "../benchmarks/cases/performance.mjs";
import { cases as gaps } from "../benchmarks/cases/gaps.mjs";

export const RECEIPT_SCHEMA = "sf-acceptance-receipt/v1";
export const MANIFEST_SCHEMA = "sf-holdout-manifest/v1";
export const EVIDENCE_SCHEMA = "sf-acceptance-evidence/v1";
export const STATUSES = ["passed", "failed", "timeout", "rollback", "error"];
export const ISOLATIONS = ["synthetic", "real"];
export const ALLOWED_FLAGS = ["--allow-child-process"];
const HEX64 = /^[0-9a-f]{64}$/;
const CASE_ID = /^[a-z][a-z0-9-]{1,31}$/;
const MANIFEST_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const TOKEN = /^[a-z][a-z0-9-]{0,31}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const SOURCE_FILE = /^src\/[a-zA-Z0-9_.-]+\.mjs$/;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function canonicalJson(value) {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (typeof value === "object") {
    const keys = Object.keys(value).sort();
    return "{" + keys.map(key => JSON.stringify(key) + ":" + canonicalJson(value[key])).join(",") + "}";
  }
  throw new Error("canonical JSON only supports JSON values");
}

function isTimestamp(value) {
  return typeof value === "string" && TIMESTAMP.test(value) && !Number.isNaN(Date.parse(value));
}

function hasExactKeys(value, expected) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every(key => Object.hasOwn(value, key));
}

export function loadCaseCatalog() {
  const catalog = new Map();
  for (const item of [...core, ...features, ...reliability, ...research, ...performanceCases, ...gaps]) {
    if (catalog.has(item.id)) throw new Error("duplicate benchmark case id " + item.id);
    catalog.set(item.id, item);
  }
  return catalog;
}

export function sealManifest(manifest) {
  const body = { ...manifest };
  delete body.contentSha256;
  return { ...body, contentSha256: sha256Hex(canonicalJson(body)) };
}

export function manifestErrors(manifest) {
  const errors = [];
  if (!hasExactKeys(manifest, ["schema", "manifestId", "frozenAt", "isolation", "cases", "contentSha256"])) {
    return ["manifest must contain exactly schema, manifestId, frozenAt, isolation, cases, contentSha256"];
  }
  if (manifest.schema !== MANIFEST_SCHEMA) errors.push("schema must be " + MANIFEST_SCHEMA);
  if (typeof manifest.manifestId !== "string" || !MANIFEST_ID.test(manifest.manifestId)) errors.push("manifestId is invalid");
  if (!isTimestamp(manifest.frozenAt)) errors.push("frozenAt must be an ISO-8601 UTC timestamp");
  if (!ISOLATIONS.includes(manifest.isolation)) errors.push("isolation must be synthetic or real");
  if (!Array.isArray(manifest.cases) || manifest.cases.length === 0) {
    errors.push("cases must be a non-empty array");
  } else {
    const seen = new Set();
    const fields = ["id", "taskType", "complexity", "smokeSha256", "holdoutSha256", "checkFlags", "checkTimeoutSec"];
    for (const [index, entry] of manifest.cases.entries()) {
      const label = "cases[" + index + "]";
      if (!hasExactKeys(entry, fields)) {
        errors.push(label + " must contain exactly " + fields.join(", "));
        continue;
      }
      if (typeof entry.id !== "string" || !CASE_ID.test(entry.id)) errors.push(label + ".id is invalid");
      else if (seen.has(entry.id)) errors.push(label + ".id duplicates " + entry.id);
      else seen.add(entry.id);
      for (const field of ["taskType", "complexity"]) {
        if (typeof entry[field] !== "string" || !TOKEN.test(entry[field])) errors.push(label + "." + field + " is invalid");
      }
      for (const field of ["smokeSha256", "holdoutSha256"]) {
        if (typeof entry[field] !== "string" || !HEX64.test(entry[field])) errors.push(label + "." + field + " must be a lowercase SHA-256 hex digest");
      }
      if (!Array.isArray(entry.checkFlags)
        || entry.checkFlags.some(flag => typeof flag !== "string" || !ALLOWED_FLAGS.includes(flag))
        || new Set(entry.checkFlags).size !== entry.checkFlags.length) {
        errors.push(label + ".checkFlags contains an unsupported or duplicate flag");
      }
      if (!Number.isInteger(entry.checkTimeoutSec) || entry.checkTimeoutSec < 1 || entry.checkTimeoutSec > 300) {
        errors.push(label + ".checkTimeoutSec must be an integer between 1 and 300");
      }
    }
  }
  if (typeof manifest.contentSha256 !== "string" || !HEX64.test(manifest.contentSha256)) {
    errors.push("contentSha256 must be a lowercase SHA-256 hex digest");
  } else {
    const body = { ...manifest };
    delete body.contentSha256;
    if (sha256Hex(canonicalJson(body)) !== manifest.contentSha256) {
      errors.push("contentSha256 does not match canonical manifest content");
    }
  }
  return errors;
}

export function buildManifest(caseItems, { manifestId, frozenAt, isolation = "synthetic", classification }) {
  if (!Array.isArray(caseItems) || caseItems.length === 0) throw new Error("cases must be a non-empty array");
  const entries = caseItems.map(item => {
    const meta = classification?.[item.id];
    if (!meta || typeof meta.taskType !== "string" || typeof meta.complexity !== "string") {
      throw new Error("missing taskType/complexity classification for " + item.id);
    }
    return {
      id: item.id,
      taskType: meta.taskType,
      complexity: meta.complexity,
      smokeSha256: sha256Hex(item.smoke),
      holdoutSha256: sha256Hex(item.holdout),
      checkFlags: [...(item.checkFlags ?? [])],
      checkTimeoutSec: checkTimeoutSecFor(item),
    };
  });
  return sealManifest({ schema: MANIFEST_SCHEMA, manifestId, frozenAt, isolation, cases: entries });
}

export function loadManifest(manifestPath) {
  let raw;
  try {
    raw = fs.readFileSync(manifestPath);
  } catch {
    throw new Error("manifest is missing or unreadable");
  }
  let manifest;
  try {
    manifest = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new Error("manifest is not valid JSON");
  }
  const errors = manifestErrors(manifest);
  if (errors.length) throw new Error("manifest rejected: " + errors.join("; "));
  return { manifest, raw, sha256: sha256Hex(raw) };
}

export function verifyManifestAgainstCases(manifest, catalog) {
  const errors = [];
  for (const entry of manifest.cases) {
    const item = catalog.get(entry.id);
    if (!item) {
      errors.push("unknown benchmark case " + entry.id);
      continue;
    }
    if (sha256Hex(item.smoke) !== entry.smokeSha256) errors.push("smoke script hash mismatch for " + entry.id);
    if (sha256Hex(item.holdout) !== entry.holdoutSha256) errors.push("holdout script hash mismatch for " + entry.id);
    const declaredFlags = [...(item.checkFlags ?? [])];
    if (JSON.stringify(declaredFlags) !== JSON.stringify(entry.checkFlags)) {
      errors.push("checkFlags mismatch for " + entry.id);
    }
    if (checkTimeoutSecFor(item) !== entry.checkTimeoutSec) errors.push("checkTimeoutSec mismatch for " + entry.id);
  }
  if (manifest.isolation !== "synthetic") {
    errors.push("this offline runner only accepts synthetic manifests; real blind runs are unsupported");
  }
  return errors;
}

export function runNodeCheck({ workspace, scriptPath, repoPath, flags, timeoutMs }) {
  const started = performance.now();
  const result = spawnSync(process.execPath, [
    "--permission",
    ...flags,
    "--allow-fs-read=" + scriptPath,
    "--allow-fs-read=" + path.join(repoPath, "src"),
    scriptPath,
    repoPath,
  ], {
    cwd: workspace,
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: MAX_OUTPUT_BYTES,
  });
  const timedOut = Boolean(result.error && result.error.code === "ETIMEDOUT");
  const spawnError = result.error && !timedOut ? String(result.error.code ?? "spawn-failed") : null;
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  const stderr = typeof result.stderr === "string" ? result.stderr : "";
  return {
    exitCode: typeof result.status === "number" ? result.status : null,
    timedOut,
    durationMs: Math.round((performance.now() - started) * 1000) / 1000,
    stdout,
    stderr,
    spawnError,
  };
}

function processEvidence(result) {
  return {
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    durationMs: result.durationMs,
    stdoutSha256: sha256Hex(result.stdout),
    stderrSha256: sha256Hex(result.stderr),
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function writeExclusive(file, content) {
  fs.writeFileSync(file, content, { flag: "wx" });
}

function loadCandidate(candidateRoot, manifest, catalog) {
  const root = path.resolve(candidateRoot);
  let stat;
  try {
    stat = fs.statSync(root);
  } catch {
    throw new Error("candidate directory is missing or unreadable");
  }
  if (!stat.isDirectory()) throw new Error("candidate path must be a directory");
  const filesByCase = new Map();
  for (const entry of manifest.cases) {
    const item = catalog.get(entry.id);
    const caseDir = path.join(root, entry.id);
    let caseStat;
    try {
      caseStat = fs.lstatSync(caseDir);
    } catch {
      throw new Error("candidate is missing case directory " + entry.id);
    }
    if (!caseStat.isDirectory() || caseStat.isSymbolicLink()) {
      throw new Error("candidate case entry must be a real directory: " + entry.id);
    }
    const expected = Object.keys(item.files).sort();
    const actual = [];
    const contents = new Map();
    const walk = (directory, prefix) => {
      for (const name of fs.readdirSync(directory).sort()) {
        const full = path.join(directory, name);
        const info = fs.lstatSync(full);
        if (info.isSymbolicLink()) throw new Error("candidate must not contain links: " + entry.id);
        const relative = prefix ? prefix + "/" + name : name;
        if (info.isDirectory()) walk(full, relative);
        else if (info.isFile()) {
          actual.push(relative);
          contents.set(relative, fs.readFileSync(full, "utf8"));
        } else {
          throw new Error("candidate contains an unsupported entry: " + entry.id);
        }
      }
    };
    walk(caseDir, "");
    actual.sort();
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error("candidate files for " + entry.id + " must be exactly " + expected.join(", "));
    }
    filesByCase.set(entry.id, contents);
  }
  return filesByCase;
}

export function runSample({ entry, item, trial, source, candidateMode, candidateFiles, evidenceDir, evidencePrefix }) {
  const started = performance.now();
  let workspace = null;
  let status;
  let errorCode = null;
  let smoke = null;
  let holdout = null;
  try {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), "sf-acceptance-"));
    const repoPath = path.join(workspace, "repo");
    const files = candidateFiles ?? new Map(Object.entries(item.files));
    for (const [relative, content] of files) {
      if (!SOURCE_FILE.test(relative)) throw new Error("unsupported fixture path " + relative);
      const target = path.join(repoPath, ...relative.split("/"));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, { encoding: "utf8" });
    }
    const smokePath = path.join(workspace, "smoke.mjs");
    const holdoutPath = path.join(workspace, "holdout.mjs");
    fs.writeFileSync(smokePath, item.smoke, { encoding: "utf8" });
    fs.writeFileSync(holdoutPath, item.holdout, { encoding: "utf8" });
    const flags = checkFlagsFor(item).slice(1);
    const timeoutMs = checkTimeoutSecFor(item) * 1000;
    const smokeResult = runNodeCheck({ workspace, scriptPath: smokePath, repoPath, flags, timeoutMs });
    const holdoutResult = runNodeCheck({ workspace, scriptPath: holdoutPath, repoPath, flags, timeoutMs });
    if (smokeResult.spawnError || holdoutResult.spawnError) {
      status = "error";
      errorCode = "spawn-failed";
    } else {
      smoke = processEvidence(smokeResult);
      holdout = processEvidence(holdoutResult);
      if (smoke.timedOut || holdout.timedOut) status = "timeout";
      else if (smoke.exitCode === 0 && holdout.exitCode === 0) status = "passed";
      else status = "failed";
    }
  } catch {
    status = "rollback";
    errorCode = "workspace-prepare-failed";
    smoke = null;
    holdout = null;
  } finally {
    if (workspace) {
      try {
        fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // A leftover temporary directory does not change the recorded result.
      }
    }
  }
  const durationMs = Math.round((performance.now() - started) * 1000) / 1000;
  const evidence = {
    schema: EVIDENCE_SCHEMA,
    caseId: entry.id,
    trial,
    status,
    source,
    candidate: candidateMode,
    smoke,
    holdout,
    errorCode,
  };
  const evidenceName = entry.id + "--trial-" + trial + ".json";
  const evidencePath = path.join(evidenceDir, evidenceName);
  const evidenceBytes = Buffer.from(JSON.stringify(evidence, null, 2) + "\n", "utf8");
  writeExclusive(evidencePath, evidenceBytes);
  const sample = {
    caseId: entry.id,
    trial,
    status,
    source,
    graderIndependent: true,
    durationMs,
    evidence: { path: evidencePrefix + "/" + evidenceName, sha256: sha256Hex(evidenceBytes) },
  };
  return sample;
}

function isInside(target, root) {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function parseCliArgs(argv) {
  const options = { manifest: null, out: null, candidate: null, manifestSha256: null };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--help") return { help: true };
    const names = { "--manifest": "manifest", "--out": "out", "--candidate": "candidate", "--manifest-sha256": "manifestSha256" };
    if (!Object.hasOwn(names, flag)) throw new Error("unknown argument " + flag);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error("missing value for " + flag);
    const key = names[flag];
    if (options[key] !== null) throw new Error("duplicate argument " + flag);
    options[key] = value;
    index += 1;
  }
  if (!options.manifest) throw new Error("--manifest is required");
  if (!options.out) throw new Error("--out is required");
  if (options.manifestSha256 !== null && !HEX64.test(options.manifestSha256)) {
    throw new Error("--manifest-sha256 must be a lowercase SHA-256 hex digest");
  }
  return options;
}

export function runBlind({ manifestPath, outPath, manifestSha256, candidateRoot, repoRoot }) {
  const manifestResolved = path.resolve(manifestPath);
  const { manifest, sha256 } = loadManifest(manifestResolved);
  if (manifestSha256 !== undefined && manifestSha256 !== null && manifestSha256 !== sha256) {
    throw new Error("manifest file SHA-256 does not match --manifest-sha256");
  }
  const catalog = loadCaseCatalog();
  const caseErrors = verifyManifestAgainstCases(manifest, catalog);
  if (caseErrors.length) throw new Error("manifest rejected: " + caseErrors.join("; "));
  const outResolved = path.resolve(outPath);
  if (isInside(outResolved, repoRoot)) throw new Error("--out must be outside the repository");
  const parent = path.dirname(outResolved);
  let parentStat;
  try {
    parentStat = fs.statSync(parent);
  } catch {
    throw new Error("--out parent directory does not exist");
  }
  if (!parentStat.isDirectory()) throw new Error("--out parent must be a directory");
  if (fs.existsSync(outResolved)) throw new Error("--out already exists");
  const evidenceDir = outResolved + ".evidence";
  if (fs.existsSync(evidenceDir)) throw new Error("evidence directory already exists");
  const candidate = candidateRoot ? loadCandidate(candidateRoot, manifest, catalog) : null;
  fs.mkdirSync(evidenceDir);
  const evidencePrefix = path.basename(outResolved) + ".evidence";
  const samples = [];
  try {
    for (const entry of manifest.cases) {
      const item = catalog.get(entry.id);
      const files = candidate ? candidate.get(entry.id) : null;
      const sample = runSample({
        entry,
        item,
        trial: 1,
        source: manifest.isolation,
        candidateMode: candidate ? "provided" : "baseline",
        candidateFiles: files,
        evidenceDir,
        evidencePrefix,
      });
      samples.push(sample);
    }
    const summary = { total: samples.length, passed: 0, failed: 0, timeout: 0, rollback: 0, error: 0, denominator: manifest.cases.length };
    for (const sample of samples) summary[sample.status] += 1;
    const receipt = {
      schema: RECEIPT_SCHEMA,
      receiptId: "blind-" + crypto.randomUUID(),
      generatedAt: new Date().toISOString(),
      trials: 1,
      isolation: manifest.isolation,
      grader: { independent: true, context: "isolated-process" },
      manifest: { sha256, content: manifest },
      summary,
      samples,
    };
    writeExclusive(outResolved, JSON.stringify(receipt, null, 2) + "\n");
    return { receipt, exitCode: summary.passed === summary.total ? 0 : 1 };
  } catch (error) {
    try {
      fs.rmSync(evidenceDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of evidence written before the failure.
    }
    throw error;
  }
}

const USAGE = `Usage: node scripts/acceptance-blind.mjs --manifest <manifest.json> --out <new-outside-repo.json>
       [--manifest-sha256 <hex>] [--candidate <dir>]

Exit codes: 0 every sample passed, 1 receipt written with non-passed samples,
2 usage, input, manifest or candidate error (no receipt written).`;

function main() {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  let options;
  try {
    options = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error("usage error: " + (error instanceof Error ? error.message : String(error)));
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    console.log(USAGE);
    return;
  }
  try {
    const { receipt, exitCode } = runBlind({
      manifestPath: options.manifest,
      outPath: options.out,
      manifestSha256: options.manifestSha256,
      candidateRoot: options.candidate,
      repoRoot,
    });
    console.log(JSON.stringify({
      receipt: path.resolve(options.out),
      receiptId: receipt.receiptId,
      summary: receipt.summary,
    }));
    process.exitCode = exitCode;
  } catch (error) {
    console.error("input error: " + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
