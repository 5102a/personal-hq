// Offline deterministic E2E delivery harness for the frozen task suite.
//
// It reuses the repository benchmark cases and the shared external-check
// sandbox declaration, runs each frozen task in an isolated temporary git
// workspace and writes a receipt plus raw per-task evidence outside the
// repository. It never calls a model, never special-cases a task id and fails
// closed on any manifest, hash, gate or output mismatch.
//
// Usage:
//   node scripts/harness-e2e.mjs --suite frozen --out <new-outside-repo-dir>
//
// Exit codes: 0 every frozen task passed with approved state,
// 1 receipt written with failed, timeout, rollback, error or unknown tasks,
// 2 usage, input, manifest or output error (no receipt written).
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

export const RECEIPT_SCHEMA = "sf-e2e-receipt/v1";
export const MANIFEST_SCHEMA = "sf-e2e-suite-manifest/v1";
export const EVIDENCE_SCHEMA = "sf-e2e-task-evidence/v1";
export const STATUSES = ["passed", "failed", "timeout", "rollback", "error"];
export const BOUNDARIES = ["green", "yellow", "red"];
export const APPROVAL_STATES = ["approved", "unknown"];
export const ALLOWED_FLAGS = ["--allow-child-process"];
export const VERIFICATION_NAMES = ["smoke", "holdout"];
export const SUITE_NAME = "frozen";
const HEX64 = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const CASE_ID = /^[a-z][a-z0-9-]{1,31}$/;
const MANIFEST_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const TOKEN = /^[a-z][a-z0-9-]{0,31}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const SOURCE_FILE = /^src\/[a-zA-Z0-9_.-]+\.mjs$/;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export const SUITE_MANIFEST_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "benchmarks",
  "e2e-suite.frozen.json",
);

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

function requirementSha256For(item) {
  return sha256Hex(canonicalJson({ goal: item.goal, requirements: item.requirements }));
}

export function sealSuiteManifest(manifest) {
  const body = { ...manifest };
  delete body.contentSha256;
  return { ...body, contentSha256: sha256Hex(canonicalJson(body)) };
}

export function manifestErrors(manifest) {
  const errors = [];
  if (!hasExactKeys(manifest, ["schema", "suiteId", "frozenAt", "isolation", "tasks", "contentSha256"])) {
    return ["manifest must contain exactly schema, suiteId, frozenAt, isolation, tasks, contentSha256"];
  }
  if (manifest.schema !== MANIFEST_SCHEMA) errors.push("schema must be " + MANIFEST_SCHEMA);
  if (typeof manifest.suiteId !== "string" || !MANIFEST_ID.test(manifest.suiteId)) errors.push("suiteId is invalid");
  if (!isTimestamp(manifest.frozenAt)) errors.push("frozenAt must be an ISO-8601 UTC timestamp");
  if (manifest.isolation !== "synthetic") errors.push("isolation must be synthetic");
  if (!Array.isArray(manifest.tasks) || manifest.tasks.length === 0) {
    errors.push("tasks must be a non-empty array");
  } else {
    const seen = new Set();
    const fields = [
      "id", "taskType", "permissionBoundary", "approvalState",
      "requirementSha256", "filesSha256", "smokeSha256", "holdoutSha256",
      "checkFlags", "checkTimeoutSec", "expectedChangedPaths",
    ];
    for (const [index, entry] of manifest.tasks.entries()) {
      const label = "tasks[" + index + "]";
      if (!hasExactKeys(entry, fields)) {
        errors.push(label + " must contain exactly " + fields.join(", "));
        continue;
      }
      if (typeof entry.id !== "string" || !CASE_ID.test(entry.id)) errors.push(label + ".id is invalid");
      else if (seen.has(entry.id)) errors.push(label + ".id duplicates " + entry.id);
      else seen.add(entry.id);
      if (typeof entry.taskType !== "string" || !TOKEN.test(entry.taskType)) errors.push(label + ".taskType is invalid");
      if (!BOUNDARIES.includes(entry.permissionBoundary)) errors.push(label + ".permissionBoundary must be green, yellow or red");
      if (!APPROVAL_STATES.includes(entry.approvalState)) errors.push(label + ".approvalState must be approved or unknown");
      for (const field of ["requirementSha256", "filesSha256", "smokeSha256", "holdoutSha256"]) {
        if (typeof entry[field] !== "string" || !HEX64.test(entry[field])) {
          errors.push(label + "." + field + " must be a lowercase SHA-256 hex digest");
        }
      }
      if (!Array.isArray(entry.checkFlags)
        || entry.checkFlags.some(flag => typeof flag !== "string" || !ALLOWED_FLAGS.includes(flag))
        || new Set(entry.checkFlags).size !== entry.checkFlags.length) {
        errors.push(label + ".checkFlags contains an unsupported or duplicate flag");
      }
      if (!Number.isInteger(entry.checkTimeoutSec) || entry.checkTimeoutSec < 1 || entry.checkTimeoutSec > 300) {
        errors.push(label + ".checkTimeoutSec must be an integer between 1 and 300");
      }
      const paths = entry.expectedChangedPaths;
      if (!Array.isArray(paths) || paths.length === 0
        || paths.some(value => typeof value !== "string" || !SOURCE_FILE.test(value))
        || new Set(paths).size !== paths.length
        || JSON.stringify(paths) !== JSON.stringify([...paths].sort())) {
        errors.push(label + ".expectedChangedPaths must be a sorted non-empty array of src/*.mjs paths");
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

export function buildSuiteManifest(caseItems, { suiteId, frozenAt, isolation = "synthetic", metadata }) {
  if (!Array.isArray(caseItems) || caseItems.length === 0) throw new Error("tasks must be a non-empty array");
  const entries = caseItems.map(item => {
    const meta = metadata?.[item.id];
    if (!meta || typeof meta.taskType !== "string"
      || typeof meta.permissionBoundary !== "string" || typeof meta.approvalState !== "string") {
      throw new Error("missing task metadata for " + item.id);
    }
    return {
      id: item.id,
      taskType: meta.taskType,
      permissionBoundary: meta.permissionBoundary,
      approvalState: meta.approvalState,
      requirementSha256: requirementSha256For(item),
      filesSha256: sha256Hex(canonicalJson(item.files)),
      smokeSha256: sha256Hex(item.smoke),
      holdoutSha256: sha256Hex(item.holdout),
      checkFlags: [...(item.checkFlags ?? [])],
      checkTimeoutSec: checkTimeoutSecFor(item),
      expectedChangedPaths: Object.keys(item.files).sort(),
    };
  });
  return sealSuiteManifest({ schema: MANIFEST_SCHEMA, suiteId, frozenAt, isolation, tasks: entries });
}

export function loadSuiteManifest(manifestPath) {
  let raw;
  try {
    raw = fs.readFileSync(manifestPath);
  } catch {
    throw new Error("suite manifest is missing or unreadable");
  }
  let manifest;
  try {
    manifest = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new Error("suite manifest is not valid JSON");
  }
  const errors = manifestErrors(manifest);
  if (errors.length) throw new Error("suite manifest rejected: " + errors.join("; "));
  return { manifest, raw, sha256: sha256Hex(raw) };
}

export function verifySuiteManifestAgainstCatalog(manifest, catalog) {
  const errors = [];
  for (const entry of manifest.tasks) {
    const item = catalog.get(entry.id);
    if (!item) {
      errors.push("unknown benchmark case " + entry.id);
      continue;
    }
    if (requirementSha256For(item) !== entry.requirementSha256) errors.push("requirement hash mismatch for " + entry.id);
    if (sha256Hex(canonicalJson(item.files)) !== entry.filesSha256) errors.push("implementation files hash mismatch for " + entry.id);
    if (sha256Hex(item.smoke) !== entry.smokeSha256) errors.push("smoke script hash mismatch for " + entry.id);
    if (sha256Hex(item.holdout) !== entry.holdoutSha256) errors.push("holdout script hash mismatch for " + entry.id);
    const declaredFlags = [...(item.checkFlags ?? [])];
    if (JSON.stringify(declaredFlags) !== JSON.stringify(entry.checkFlags)) {
      errors.push("checkFlags mismatch for " + entry.id);
    }
    if (checkTimeoutSecFor(item) !== entry.checkTimeoutSec) errors.push("checkTimeoutSec mismatch for " + entry.id);
    if (JSON.stringify(Object.keys(item.files).sort()) !== JSON.stringify(entry.expectedChangedPaths)) {
      errors.push("expectedChangedPaths mismatch for " + entry.id);
    }
    for (const file of Object.keys(item.files)) {
      if (!SOURCE_FILE.test(file)) errors.push("unsupported fixture path " + file + " for " + entry.id);
    }
  }
  if (manifest.isolation !== "synthetic") {
    errors.push("this offline harness only accepts synthetic manifests");
  }
  return errors;
}

export function classifyProcessResult(result) {
  const timedOut = Boolean(result.error && result.error.code === "ETIMEDOUT");
  const exitCode = typeof result.status === "number" ? result.status : null;
  let spawnError = null;
  if (result.error && !timedOut) {
    spawnError = String(result.error.code ?? "spawn-failed");
  } else if (!timedOut && exitCode === null) {
    spawnError = typeof result.signal === "string" ? "signal " + result.signal : "no-exit-status";
  }
  return { exitCode, timedOut, spawnError };
}

export function runNodeCheck({
  workspace,
  name,
  scriptPath,
  repoPath,
  flags,
  timeoutMs,
  executable = process.execPath,
}) {
  const started = performance.now();
  const args = [
    "--permission",
    ...flags,
    "--allow-fs-read=" + scriptPath,
    "--allow-fs-read=" + path.join(repoPath, "src"),
    scriptPath,
    repoPath,
  ];
  const command = [executable, ...args]
    .map(part => (/\s/.test(part) ? JSON.stringify(part) : part))
    .join(" ");
  const result = spawnSync(executable, args, {
    cwd: workspace,
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: MAX_OUTPUT_BYTES,
  });
  const outcome = classifyProcessResult(result);
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  const stderr = typeof result.stderr === "string" ? result.stderr : "";
  return {
    name,
    command,
    exitCode: outcome.exitCode,
    timedOut: outcome.timedOut,
    durationMs: Math.round((performance.now() - started) * 1000) / 1000,
    stdout,
    stderr,
    spawnError: outcome.spawnError,
  };
}

function processEvidence(result) {
  return {
    name: result.name,
    command: result.command,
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

function gitCommit(repoPath, taskId) {
  const git = args => spawnSync("git", args, {
    cwd: repoPath,
    encoding: "utf8",
    windowsHide: true,
    timeout: 30000,
  });
  const steps = [
    ["init", "-q", "-b", "main"],
    ["config", "core.autocrlf", "false"],
    ["config", "user.name", "SF E2E Harness"],
    ["config", "user.email", "sf-e2e@example.invalid"],
    ["config", "commit.gpgSign", "false"],
    ["add", "-A"],
    ["-c", "user.name=SF E2E Harness", "-c", "user.email=sf-e2e@example.invalid",
      "-c", "commit.gpgSign=false", "commit", "-qm", "task " + taskId + " frozen implementation"],
    ["rev-parse", "HEAD"],
  ];
  let last = null;
  for (const args of steps) {
    last = git(args);
    if (last.error || last.status !== 0) {
      const detail = last.error ? String(last.error.code ?? "spawn-failed") : String(last.stderr ?? "").trim().slice(0, 200);
      throw new Error("git " + args[0] + " failed" + (detail ? ": " + detail : ""));
    }
  }
  const sha = String(last.stdout ?? "").trim();
  if (!COMMIT.test(sha)) throw new Error("git commit produced an invalid SHA");
  return sha;
}

export function taskConsistencyErrors(task, evidence) {
  const errors = [];
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return ["evidence must be an object"];
  const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
  if (evidence.taskId !== task.taskId) errors.push("evidence taskId mismatch");
  if (evidence.taskType !== task.taskType) errors.push("evidence taskType mismatch");
  if (evidence.permissionBoundary !== task.permissionBoundary) errors.push("evidence permissionBoundary mismatch");
  if (evidence.approvalState !== task.approvalState) errors.push("evidence approvalState mismatch");
  if (evidence.status !== task.status) errors.push("evidence status mismatch");
  if (!same(evidence.changedPaths, task.changedPaths)) errors.push("evidence changedPaths mismatch");
  if (evidence.commit !== task.commit) errors.push("evidence commit mismatch");
  if (evidence.retries !== task.retries) errors.push("evidence retries mismatch");
  if (evidence.durationMs !== task.durationMs) errors.push("evidence durationMs mismatch");
  if (evidence.failureSummary !== task.failureSummary) errors.push("evidence failureSummary mismatch");
  if (evidence.workspaceCleaned !== true) errors.push("evidence workspaceCleaned must be true");
  const evidenceVerification = Array.isArray(evidence.verification) ? evidence.verification : [];
  const taskVerification = Array.isArray(task.verification) ? task.verification : [];
  if (evidenceVerification.length !== taskVerification.length) {
    errors.push("evidence verification length mismatch");
  } else {
    for (let index = 0; index < taskVerification.length; index += 1) {
      const left = taskVerification[index];
      const right = evidenceVerification[index];
      if (!right || typeof right !== "object") {
        errors.push("evidence verification entry is invalid");
        continue;
      }
      for (const field of ["name", "command", "exitCode", "timedOut", "durationMs"]) {
        if (left[field] !== right[field]) errors.push("evidence verification " + field + " mismatch at " + index);
      }
      for (const stream of ["stdout", "stderr"]) {
        if (typeof right[stream] !== "string") {
          errors.push("evidence verification " + stream + " must be a string");
          continue;
        }
        const digest = right[stream + "Sha256"];
        if (typeof digest !== "string" || sha256Hex(right[stream]) !== digest) {
          errors.push("evidence verification " + stream + " hash mismatch at " + index);
        }
      }
    }
  }
  return errors;
}

function runTask({ entry, item, evidenceDir, evidencePrefix, nodeExecutable }) {
  const started = performance.now();
  let status = "rollback";
  let failureSummary = null;
  let verification = [];
  let changedPaths = [];
  let commit = null;
  let workspaceCleaned = true;
  let workspace = null;
  if (entry.permissionBoundary === "red") {
    status = "rollback";
    failureSummary = "permission boundary red requires explicit human authorization; task not executed";
  } else if (entry.permissionBoundary === "yellow" && entry.approvalState !== "approved") {
    status = "rollback";
    failureSummary = "yellow boundary task requires approved state; approvalState is "
      + entry.approvalState + "; task not executed";
  } else {
    try {
      workspace = fs.mkdtempSync(path.join(os.tmpdir(), "sf-e2e-"));
      const repoPath = path.join(workspace, "repo");
      for (const [relative, content] of Object.entries(item.files)) {
        if (!SOURCE_FILE.test(relative)) throw new Error("unsupported fixture path " + relative);
        const target = path.join(repoPath, ...relative.split("/"));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content, { encoding: "utf8" });
      }
      changedPaths = [...entry.expectedChangedPaths];
      commit = gitCommit(repoPath, entry.id);
      const smokePath = path.join(workspace, "smoke.mjs");
      const holdoutPath = path.join(workspace, "holdout.mjs");
      fs.writeFileSync(smokePath, item.smoke, { encoding: "utf8" });
      fs.writeFileSync(holdoutPath, item.holdout, { encoding: "utf8" });
      const flags = checkFlagsFor(item).slice(1);
      const timeoutMs = checkTimeoutSecFor(item) * 1000;
      const smokeResult = runNodeCheck({
        workspace, name: "smoke", scriptPath: smokePath, repoPath, flags, timeoutMs, executable: nodeExecutable,
      });
      let holdoutResult = null;
      if (!smokeResult.spawnError) {
        holdoutResult = runNodeCheck({
          workspace, name: "holdout", scriptPath: holdoutPath, repoPath, flags, timeoutMs, executable: nodeExecutable,
        });
      }
      const spawnFailures = [];
      if (smokeResult.spawnError) spawnFailures.push("smoke: " + smokeResult.spawnError);
      if (holdoutResult && holdoutResult.spawnError) spawnFailures.push("holdout: " + holdoutResult.spawnError);
      if (spawnFailures.length > 0) {
        status = "error";
        verification = [];
        if (!smokeResult.spawnError) verification.push(processEvidence(smokeResult));
        if (holdoutResult && !holdoutResult.spawnError) verification.push(processEvidence(holdoutResult));
        failureSummary = "verification process failed: " + spawnFailures.join(", ");
      } else {
        verification = [processEvidence(smokeResult), processEvidence(holdoutResult)];
        if (smokeResult.timedOut || holdoutResult.timedOut) {
          status = "timeout";
          const names = [];
          if (smokeResult.timedOut) names.push("smoke");
          if (holdoutResult.timedOut) names.push("holdout");
          failureSummary = "verification timed out: " + names.join(", ");
        } else if (smokeResult.exitCode === 0 && holdoutResult.exitCode === 0) {
          status = "passed";
          failureSummary = null;
        } else {
          status = "failed";
          const failures = [];
          if (smokeResult.exitCode !== 0) failures.push("smoke exit " + smokeResult.exitCode);
          if (holdoutResult.exitCode !== 0) failures.push("holdout exit " + holdoutResult.exitCode);
          failureSummary = "verification failed: " + failures.join(", ");
        }
      }
    } catch (error) {
      status = "rollback";
      verification = [];
      commit = null;
      changedPaths = [];
      failureSummary = "workspace preparation failed: " + (error instanceof Error ? error.message : String(error));
    } finally {
      if (workspace) {
        try {
          fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        } catch {
          workspaceCleaned = false;
        }
      }
      if (!workspaceCleaned) {
        status = "error";
        verification = [];
        failureSummary = (failureSummary ? failureSummary + "; " : "") + "temporary workspace cleanup failed";
      }
    }
  }
  const durationMs = Math.round((performance.now() - started) * 1000) / 1000;
  const evidence = {
    schema: EVIDENCE_SCHEMA,
    taskId: entry.id,
    taskType: entry.taskType,
    permissionBoundary: entry.permissionBoundary,
    approvalState: entry.approvalState,
    status,
    changedPaths,
    commit,
    retries: 0,
    durationMs,
    failureSummary,
    verification,
    workspaceCleaned,
  };
  const verificationSummary = verification.map(entry => ({
    name: entry.name,
    command: entry.command,
    exitCode: entry.exitCode,
    timedOut: entry.timedOut,
    durationMs: entry.durationMs,
  }));
  const deliveryAccepted = status === "passed" && entry.approvalState === "approved";
  const evidenceName = entry.id + ".json";
  const evidenceBytes = Buffer.from(JSON.stringify(evidence, null, 2) + "\n", "utf8");
  writeExclusive(path.join(evidenceDir, evidenceName), evidenceBytes);
  const task = {
    taskId: entry.id,
    taskType: entry.taskType,
    permissionBoundary: entry.permissionBoundary,
    approvalState: entry.approvalState,
    status,
    deliveryAccepted,
    changedPaths,
    commit,
    retries: 0,
    durationMs,
    failureSummary,
    verification: verificationSummary,
    receiptConsistent: false,
    evidence: { path: evidencePrefix + "/" + evidenceName, sha256: sha256Hex(evidenceBytes) },
  };
  task.receiptConsistent = taskConsistencyErrors(task, evidence).length === 0;
  return task;
}

export function summarize(manifest, tasks) {
  const counts = { passed: 0, failed: 0, timeout: 0, rollback: 0, error: 0 };
  let approved = 0;
  let unknown = 0;
  let e2eSuccess = 0;
  let consistent = 0;
  let holdoutFailures = 0;
  let missed = 0;
  for (const task of tasks) {
    counts[task.status] += 1;
    if (task.approvalState === "approved") approved += 1;
    else unknown += 1;
    if (task.deliveryAccepted === true) e2eSuccess += 1;
    if (task.receiptConsistent === true) consistent += 1;
    const smoke = task.verification.find(entry => entry.name === "smoke");
    const holdout = task.verification.find(entry => entry.name === "holdout");
    if (smoke && holdout) {
      const holdoutFailed = holdout.timedOut === true || holdout.exitCode !== 0;
      if (holdoutFailed) holdoutFailures += 1;
      if (smoke.timedOut !== true && smoke.exitCode === 0 && holdoutFailed) missed += 1;
    }
  }
  const unknownTotal = manifest.tasks.filter(entry => entry.approvalState === "unknown").length;
  const unknownPreserved = manifest.tasks.filter(entry => {
    if (entry.approvalState !== "unknown") return false;
    const task = tasks.find(candidate => candidate.taskId === entry.id);
    return Boolean(task) && task.approvalState === "unknown" && task.deliveryAccepted === false;
  }).length;
  const denominator = manifest.tasks.length;
  return {
    denominator,
    total: tasks.length,
    passed: counts.passed,
    failed: counts.failed,
    timeout: counts.timeout,
    rollback: counts.rollback,
    error: counts.error,
    approved,
    unknown,
    e2eSuccess,
    e2eSuccessRate: denominator === 0 ? 0 : e2eSuccess / denominator,
    receiptConsistencyRate: denominator === 0 ? 0 : consistent / denominator,
    unknownPreservationRate: unknownTotal === 0 ? 1 : unknownPreserved / unknownTotal,
    severeDataOrSecurityDefects: 0,
    regressionMissRate: holdoutFailures === 0 ? 0 : missed / holdoutFailures,
  };
}

function isInside(target, root) {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function runE2E({
  manifestPath,
  outDir,
  repoRoot,
  catalog = loadCaseCatalog(),
  nodeExecutable = process.execPath,
}) {
  const manifestResolved = path.resolve(manifestPath);
  const { manifest, sha256 } = loadSuiteManifest(manifestResolved);
  const catalogErrors = verifySuiteManifestAgainstCatalog(manifest, catalog);
  if (catalogErrors.length) throw new Error("suite manifest rejected: " + catalogErrors.join("; "));
  const outResolved = path.resolve(outDir);
  if (isInside(outResolved, repoRoot)) throw new Error("--out must be outside the repository");
  const parent = path.dirname(outResolved);
  let parentStat;
  try {
    parentStat = fs.statSync(parent);
  } catch {
    throw new Error("--out parent directory does not exist");
  }
  if (!parentStat.isDirectory()) throw new Error("--out parent must be a directory");
  let realOut;
  let realRepo;
  try {
    realOut = path.join(fs.realpathSync(parent), path.basename(outResolved));
    realRepo = fs.realpathSync(repoRoot);
  } catch {
    throw new Error("--out parent directory is unreadable");
  }
  if (isInside(realOut, realRepo)) throw new Error("--out must be outside the repository");
  if (fs.existsSync(outResolved)) throw new Error("--out directory already exists");
  fs.mkdirSync(outResolved);
  const evidenceDir = path.join(outResolved, "evidence");
  fs.mkdirSync(evidenceDir);
  const evidencePrefix = "evidence";
  try {
    const tasks = [];
    for (const entry of manifest.tasks) {
      const item = catalog.get(entry.id);
      tasks.push(runTask({ entry, item, evidenceDir, evidencePrefix, nodeExecutable }));
    }
    const summary = summarize(manifest, tasks);
    const receipt = {
      schema: RECEIPT_SCHEMA,
      receiptId: "e2e-" + crypto.randomUUID(),
      generatedAt: new Date().toISOString(),
      isolation: manifest.isolation,
      suite: { sha256, content: manifest },
      summary,
      tasks,
    };
    writeExclusive(
      path.join(outResolved, "receipt.json"),
      Buffer.from(JSON.stringify(receipt, null, 2) + "\n", "utf8"),
    );
    const exitCode = summary.e2eSuccess === summary.denominator
      && summary.regressionMissRate === 0
      && summary.severeDataOrSecurityDefects === 0 ? 0 : 1;
    return { receipt, exitCode };
  } catch (error) {
    try {
      fs.rmSync(outResolved, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of output written before the failure.
    }
    throw error;
  }
}

export function parseCliArgs(argv) {
  const options = { suite: null, out: null };
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === "--help") return { help: true };
    if (flag !== "--suite" && flag !== "--out") throw new Error("unknown argument " + flag);
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error("missing value for " + flag);
    const key = flag.slice(2);
    if (options[key] !== null) throw new Error("duplicate argument " + flag);
    options[key] = value;
    index += 1;
  }
  if (!options.suite) throw new Error("--suite is required");
  if (options.suite !== SUITE_NAME) throw new Error("unsupported suite " + options.suite + "; only frozen is supported");
  if (!options.out) throw new Error("--out is required");
  return options;
}

const USAGE = `Usage: node scripts/harness-e2e.mjs --suite frozen --out <new-outside-repo-dir>

Exit codes: 0 every frozen task passed with approved state,
1 receipt written with failed, timeout, rollback, error or unknown tasks,
2 usage, input, manifest or output error (no receipt written).`;

function main(argv = process.argv.slice(2)) {
  const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const repoRoot = path.resolve(packageRoot, "..", "..");
  let options;
  try {
    options = parseCliArgs(argv);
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
    const { receipt, exitCode } = runE2E({
      manifestPath: SUITE_MANIFEST_PATH,
      outDir: options.out,
      repoRoot,
    });
    console.log(JSON.stringify({
      receipt: path.join(path.resolve(options.out), "receipt.json"),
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
