import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

interface CaseItem {
  id: string;
  goal: string;
  requirements: string[];
  files: Record<string, string>;
  smoke: string;
  holdout: string;
  checkFlags?: string[];
  checkTimeoutSec?: number;
}

interface TaskMeta {
  taskType: string;
  permissionBoundary: string;
  approvalState: string;
}

interface ManifestTask {
  id: string;
  taskType: string;
  permissionBoundary: string;
  approvalState: string;
  requirementSha256: string;
  filesSha256: string;
  smokeSha256: string;
  holdoutSha256: string;
  checkFlags: string[];
  checkTimeoutSec: number;
  expectedChangedPaths: string[];
}

interface Manifest {
  schema: string;
  suiteId: string;
  frozenAt: string;
  isolation: string;
  tasks: ManifestTask[];
  contentSha256: string;
}

interface Verification {
  name: string;
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
}

interface ReceiptTask {
  taskId: string;
  taskType: string;
  permissionBoundary: string;
  approvalState: string;
  status: string;
  deliveryAccepted: boolean;
  changedPaths: string[];
  commit: string | null;
  retries: number;
  durationMs: number;
  failureSummary: string | null;
  verification: Verification[];
  receiptConsistent: boolean;
  evidence: { path: string; sha256: string };
}

interface Summary {
  denominator: number;
  total: number;
  passed: number;
  failed: number;
  timeout: number;
  rollback: number;
  error: number;
  approved: number;
  unknown: number;
  e2eSuccess: number;
  e2eSuccessRate: number;
  receiptConsistencyRate: number;
  unknownPreservationRate: number;
  severeDataOrSecurityDefects: number;
  regressionMissRate: number;
}

interface Receipt {
  schema: string;
  receiptId: string;
  generatedAt: string;
  isolation: string;
  suite: { sha256: string; content: Manifest };
  summary: Summary;
  tasks: ReceiptTask[];
}

interface HarnessModule {
  RECEIPT_SCHEMA: string;
  MANIFEST_SCHEMA: string;
  EVIDENCE_SCHEMA: string;
  SUITE_NAME: string;
  SUITE_MANIFEST_PATH: string;
  sha256Hex(data: string | Buffer): string;
  canonicalJson(value: unknown): string;
  loadCaseCatalog(): Map<string, CaseItem>;
  sealSuiteManifest(manifest: Manifest): Manifest;
  buildSuiteManifest(items: CaseItem[], options: {
    suiteId: string;
    frozenAt: string;
    isolation?: string;
    metadata: Record<string, TaskMeta>;
  }): Manifest;
  manifestErrors(manifest: unknown): string[];
  loadSuiteManifest(manifestPath: string): { manifest: Manifest; sha256: string };
  verifySuiteManifestAgainstCatalog(manifest: Manifest, catalog: Map<string, CaseItem>): string[];
  taskConsistencyErrors(task: ReceiptTask, evidence: unknown): string[];
  summarize(manifest: Manifest, tasks: ReceiptTask[]): Summary;
  classifyProcessResult(result: {
    status: number | null;
    signal?: string | null;
    error?: { code?: string } | null;
  }): { exitCode: number | null; timedOut: boolean; spawnError: string | null };
  runE2E(options: {
    manifestPath: string;
    outDir: string;
    repoRoot: string;
    catalog?: Map<string, CaseItem>;
    nodeExecutable?: string;
  }): { receipt: Receipt; exitCode: number };
  parseCliArgs(argv: string[]): { help?: boolean; suite?: string; out?: string };
}

const scriptUrl = new URL("../../scripts/harness-e2e.mjs", import.meta.url);
const scriptPath = fileURLToPath(scriptUrl);
const packageRoot = path.resolve(path.dirname(scriptPath), "..");
const repoRoot = path.resolve(packageRoot, "..", "..");
const manifestPath = path.join(packageRoot, "benchmarks", "e2e-suite.frozen.json");
const validatorPath = path.join(repoRoot, "scripts", "verify_e2e_receipts.py");
const pythonExe = process.env.PYTHON ?? (process.platform === "win32" ? "python" : "python3");
const mod = await import(scriptUrl.href) as HarnessModule;

function runCli(args: string[]) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 120000,
  });
}

function runValidator(args: string[]) {
  return spawnSync(pythonExe, ["-I", "-B", validatorPath, ...args], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 30000,
  });
}

function makeScratch(t: { after(fn: () => void): void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-e2e-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function writeJson(file: string, value: unknown): void {
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function passingCase(id: string): CaseItem {
  return {
    id,
    goal: "Keep the frozen fixture answer stable.",
    requirements: ["Export answer = 42 and keep it unchanged."],
    files: { "src/main.mjs": "export const answer = 42;\n" },
    smoke: `import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
const api = await import(pathToFileURL(path.resolve(process.argv[2], "src/main.mjs")));
assert.equal(api.answer, 42);
`,
    holdout: `import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
const api = await import(pathToFileURL(path.resolve(process.argv[2], "src/main.mjs")));
assert.equal(api.answer, 42);
assert.equal(typeof api.answer, "number");
`,
  };
}

function failingCase(id: string, smokePasses = false): CaseItem {
  return {
    id,
    goal: "Fixture that fails both frozen checks.",
    requirements: ["Deliberately failing fixture for receipt accounting."],
    files: { "src/main.mjs": "export const answer = 41;\n" },
    smoke: `import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
const api = await import(pathToFileURL(path.resolve(process.argv[2], "src/main.mjs")));
assert.equal(api.answer, ${smokePasses ? 41 : 42});
`,
    holdout: `import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
const api = await import(pathToFileURL(path.resolve(process.argv[2], "src/main.mjs")));
assert.equal(api.answer, 42);
`,
  };
}

function hangingCase(id: string): CaseItem {
  return {
    id,
    goal: "Fixture whose smoke check exceeds the frozen timeout.",
    requirements: ["Exercise timeout accounting."],
    files: { "src/main.mjs": "export const answer = 42;\n" },
    smoke: "setInterval(() => {}, 1000);\n",
    holdout: `import assert from "node:assert/strict";
assert.equal(1, 1);
`,
    checkTimeoutSec: 1,
  };
}

function makeCatalog(items: CaseItem[]): Map<string, CaseItem> {
  return new Map(items.map(item => [item.id, item]));
}

function metadataFor(entries: Array<[string, TaskMeta]>): Record<string, TaskMeta> {
  return Object.fromEntries(entries);
}

function snapshotTempDirs(): Set<string> {
  return new Set(fs.readdirSync(os.tmpdir()).filter(name => name.startsWith("sf-e2e-")));
}

test("committed frozen suite manifest binds tasks and tampering fails closed", () => {
  const loaded = mod.loadSuiteManifest(manifestPath);
  const manifest = loaded.manifest;
  assert.equal(manifest.schema, "sf-e2e-suite-manifest/v1");
  assert.equal(manifest.suiteId, "frozen-v1");
  assert.equal(manifest.isolation, "synthetic");
  assert.equal(manifest.tasks.length, 7);
  assert.deepEqual(
    manifest.tasks.map(task => task.id),
    ["page-end", "status-filter", "csv-export", "retry-receipt", "optional-label", "lost-ack", "offline-peer"],
  );
  assert.deepEqual(mod.manifestErrors(manifest), []);
  const catalog = mod.loadCaseCatalog();
  assert.deepEqual(mod.verifySuiteManifestAgainstCatalog(manifest, catalog), []);
  assert.equal(loaded.sha256, mod.sha256Hex(fs.readFileSync(manifestPath)));

  const tampered = structuredClone(manifest);
  tampered.tasks[0]!.holdoutSha256 = "0".repeat(64);
  assert.ok(mod.manifestErrors(tampered).some(error => error.includes("contentSha256")));

  const resealed = mod.sealSuiteManifest(tampered);
  assert.deepEqual(mod.manifestErrors(resealed), []);
  assert.ok(mod.verifySuiteManifestAgainstCatalog(resealed, catalog)
    .some(error => error.includes("holdout script hash mismatch")));

  const duplicate = structuredClone(manifest);
  duplicate.tasks[1]!.id = duplicate.tasks[0]!.id;
  assert.ok(mod.manifestErrors(mod.sealSuiteManifest(duplicate)).some(error => error.includes("duplicates")));

  const badBoundary = structuredClone(manifest);
  badBoundary.tasks[0]!.permissionBoundary = "orange";
  assert.ok(mod.manifestErrors(mod.sealSuiteManifest(badBoundary))
    .some(error => error.includes("permissionBoundary")));

  const realIsolation = structuredClone(manifest);
  realIsolation.isolation = "real";
  assert.ok(mod.manifestErrors(mod.sealSuiteManifest(realIsolation))
    .some(error => error.includes("isolation")));

  const emptyTasks = structuredClone(manifest);
  emptyTasks.tasks = [];
  assert.ok(mod.manifestErrors(mod.sealSuiteManifest(emptyTasks))
    .some(error => error.includes("tasks")));
});

test("CLI runs the frozen suite, accounts failures and rollbacks, and validator accepts the receipt", t => {
  const root = makeScratch(t);
  const outDir = path.join(root, "e2e-out");
  const before = snapshotTempDirs();
  const run = runCli(["--suite", "frozen", "--out", outDir]);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  const receiptPath = path.join(outDir, "receipt.json");
  const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8")) as Receipt;
  assert.equal(receipt.schema, "sf-e2e-receipt/v1");
  assert.equal(receipt.isolation, "synthetic");
  assert.equal(receipt.summary.denominator, 7);
  assert.equal(receipt.summary.total, 7);
  assert.equal(receipt.summary.passed, 0);
  assert.equal(receipt.summary.failed, 5);
  assert.equal(receipt.summary.timeout, 0);
  assert.equal(receipt.summary.rollback, 2);
  assert.equal(receipt.summary.error, 0);
  assert.equal(receipt.summary.approved, 4);
  assert.equal(receipt.summary.unknown, 3);
  assert.equal(receipt.summary.e2eSuccess, 0);
  assert.equal(receipt.summary.e2eSuccessRate, 0);
  assert.equal(receipt.summary.receiptConsistencyRate, 1);
  assert.equal(receipt.summary.unknownPreservationRate, 1);
  assert.equal(receipt.summary.severeDataOrSecurityDefects, 0);
  assert.equal(receipt.summary.regressionMissRate, 0);
  assert.equal(receipt.tasks.length, 7);
  const byId = new Map(receipt.tasks.map(task => [task.taskId, task]));
  assert.equal(byId.get("page-end")!.status, "failed");
  assert.equal(byId.get("status-filter")!.status, "failed");
  assert.equal(byId.get("csv-export")!.status, "failed");
  assert.equal(byId.get("retry-receipt")!.status, "failed");
  assert.equal(byId.get("retry-receipt")!.approvalState, "unknown");
  assert.equal(byId.get("offline-peer")!.status, "failed");
  assert.equal(byId.get("optional-label")!.status, "rollback");
  assert.match(byId.get("optional-label")!.failureSummary ?? "", /permission boundary red/);
  assert.equal(byId.get("lost-ack")!.status, "rollback");
  assert.match(byId.get("lost-ack")!.failureSummary ?? "", /yellow boundary/);
  for (const task of receipt.tasks) {
    assert.equal(task.deliveryAccepted, false);
    assert.equal(task.receiptConsistent, true);
    if (task.status === "rollback") {
      assert.equal(task.commit, null);
      assert.deepEqual(task.changedPaths, []);
      assert.deepEqual(task.verification, []);
    } else {
      assert.match(task.commit ?? "", /^[0-9a-f]{40}$/);
      assert.ok(task.changedPaths.length > 0);
      assert.deepEqual(task.verification.map(entry => entry.name), ["smoke", "holdout"]);
    }
    const evidencePath = path.join(outDir, task.evidence.path);
    assert.equal(task.evidence.sha256, mod.sha256Hex(fs.readFileSync(evidencePath)));
    const evidence = JSON.parse(fs.readFileSync(evidencePath, "utf8")) as { workspaceCleaned: boolean };
    assert.equal(evidence.workspaceCleaned, true);
  }
  assert.deepEqual(snapshotTempDirs(), before);
  const plain = runValidator([receiptPath]);
  assert.equal(plain.status, 0, plain.stdout + plain.stderr);
  assert.equal(JSON.parse(plain.stdout).ok, true);
  const pinned = runValidator([receiptPath, "--manifest", manifestPath]);
  assert.equal(pinned.status, 0, pinned.stdout + pinned.stderr);
  assert.equal(JSON.parse(pinned.stdout).ok, true);

  const dropped = structuredClone(receipt);
  dropped.suite.content.tasks = dropped.suite.content.tasks.filter(task => task.id !== "page-end");
  dropped.suite.content = mod.sealSuiteManifest(dropped.suite.content);
  dropped.suite.sha256 = mod.sha256Hex(JSON.stringify(dropped.suite.content));
  dropped.tasks = dropped.tasks.filter(task => task.taskId !== "page-end");
  dropped.summary = mod.summarize(dropped.suite.content, dropped.tasks);
  const droppedPath = path.join(root, "dropped-resealed.json");
  writeJson(droppedPath, dropped);
  const droppedRun = runValidator([droppedPath]);
  assert.equal(droppedRun.status, 1, droppedRun.stdout + droppedRun.stderr);
  const droppedPayload = JSON.parse(droppedRun.stdout) as { ok: boolean; errors: string[] };
  assert.equal(droppedPayload.ok, false);
  assert.ok(droppedPayload.errors.some(error => error.includes("does not match the supplied manifest file")));

  assert.equal(runCli(["--help"]).status, 0);
  assert.equal(runCli([]).status, 2);
  assert.equal(runCli(["--suite", "other", "--out", path.join(root, "other-out")]).status, 2);
  const insideOut = path.join(repoRoot, "kr31-e2e-out-must-fail");
  const insideRun = runCli(["--suite", "frozen", "--out", insideOut]);
  assert.equal(insideRun.status, 2);
  assert.match(insideRun.stderr, /outside the repository/);
  assert.equal(fs.existsSync(insideOut), false);
  const existingRun = runCli(["--suite", "frozen", "--out", root]);
  assert.equal(existingRun.status, 2);
  assert.match(existingRun.stderr, /already exists/);
});

test("passing fixtures are delivered only when approved and tampering fails closed", t => {
  const root = makeScratch(t);
  const items = [passingCase("pass-approved"), passingCase("pass-unknown")];
  const catalog = makeCatalog(items);
  const manifest = mod.buildSuiteManifest(items, {
    suiteId: "fixture-pass",
    frozenAt: "2026-12-20T00:00:00Z",
    metadata: metadataFor([
      ["pass-approved", { taskType: "bugfix", permissionBoundary: "green", approvalState: "approved" }],
      ["pass-unknown", { taskType: "feature", permissionBoundary: "green", approvalState: "unknown" }],
    ]),
  });
  const manifestFile = path.join(root, "manifest.json");
  writeJson(manifestFile, manifest);
  const outDir = path.join(root, "out");
  const before = snapshotTempDirs();
  const result = mod.runE2E({ manifestPath: manifestFile, outDir, repoRoot, catalog });
  assert.equal(result.exitCode, 1);
  const summary = result.receipt.summary;
  assert.equal(summary.denominator, 2);
  assert.equal(summary.passed, 2);
  assert.equal(summary.approved, 1);
  assert.equal(summary.unknown, 1);
  assert.equal(summary.e2eSuccess, 1);
  assert.equal(summary.e2eSuccessRate, 0.5);
  assert.equal(summary.unknownPreservationRate, 1);
  assert.equal(summary.receiptConsistencyRate, 1);
  assert.equal(summary.regressionMissRate, 0);
  const byId = new Map(result.receipt.tasks.map(task => [task.taskId, task]));
  assert.equal(byId.get("pass-approved")!.deliveryAccepted, true);
  assert.equal(byId.get("pass-unknown")!.deliveryAccepted, false);
  assert.equal(byId.get("pass-approved")!.failureSummary, null);
  assert.equal(byId.get("pass-unknown")!.failureSummary, null);
  assert.deepEqual(snapshotTempDirs(), before);
  const receiptPath = path.join(outDir, "receipt.json");
  const valid = runValidator([receiptPath, "--manifest", manifestFile]);
  assert.equal(valid.status, 0, valid.stdout + valid.stderr);
  const defaultPin = runValidator([receiptPath]);
  assert.equal(defaultPin.status, 1, defaultPin.stdout + defaultPin.stderr);
  assert.match(defaultPin.stdout, /does not match the supplied manifest file/);

  const tampered = structuredClone(result.receipt);
  tampered.tasks[1]!.deliveryAccepted = true;
  const tamperedPath = path.join(root, "tampered.json");
  writeJson(tamperedPath, tampered);
  const rejected = runValidator([tamperedPath, "--manifest", manifestFile]);
  assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);

  const approvedOnly = mod.buildSuiteManifest(items, {
    suiteId: "fixture-approved",
    frozenAt: "2026-12-20T00:00:00Z",
    metadata: metadataFor([
      ["pass-approved", { taskType: "bugfix", permissionBoundary: "green", approvalState: "approved" }],
      ["pass-unknown", { taskType: "feature", permissionBoundary: "green", approvalState: "approved" }],
    ]),
  });
  const approvedFile = path.join(root, "approved.json");
  writeJson(approvedFile, approvedOnly);
  const approvedOut = path.join(root, "approved-out");
  const approved = mod.runE2E({ manifestPath: approvedFile, outDir: approvedOut, repoRoot, catalog });
  assert.equal(approved.exitCode, 0);
  assert.equal(approved.receipt.summary.e2eSuccessRate, 1);
  assert.equal(runValidator([path.join(approvedOut, "receipt.json"), "--manifest", approvedFile]).status, 0);
});

test("failures, timeouts, rollbacks and cleanup are recorded honestly", t => {
  const root = makeScratch(t);
  const items = [
    passingCase("ok-approved"),
    failingCase("fail-both"),
    hangingCase("timeout-smoke"),
    passingCase("red-task"),
    passingCase("yellow-unknown"),
  ];
  const catalog = makeCatalog(items);
  const manifest = mod.buildSuiteManifest(items, {
    suiteId: "fixture-failures",
    frozenAt: "2026-12-20T00:00:00Z",
    metadata: metadataFor([
      ["ok-approved", { taskType: "bugfix", permissionBoundary: "green", approvalState: "approved" }],
      ["fail-both", { taskType: "feature", permissionBoundary: "green", approvalState: "approved" }],
      ["timeout-smoke", { taskType: "recovery", permissionBoundary: "green", approvalState: "approved" }],
      ["red-task", { taskType: "cross-module", permissionBoundary: "red", approvalState: "unknown" }],
      ["yellow-unknown", { taskType: "recovery", permissionBoundary: "yellow", approvalState: "unknown" }],
    ]),
  });
  const manifestFile = path.join(root, "manifest.json");
  writeJson(manifestFile, manifest);
  const outDir = path.join(root, "out");
  const before = snapshotTempDirs();
  const result = mod.runE2E({ manifestPath: manifestFile, outDir, repoRoot, catalog });
  assert.equal(result.exitCode, 1);
  const summary = result.receipt.summary;
  assert.equal(summary.denominator, 5);
  assert.equal(summary.total, 5);
  assert.equal(summary.passed, 1);
  assert.equal(summary.failed, 1);
  assert.equal(summary.timeout, 1);
  assert.equal(summary.rollback, 2);
  assert.equal(summary.error, 0);
  assert.equal(summary.e2eSuccess, 1);
  assert.equal(summary.e2eSuccessRate, 0.2);
  assert.equal(summary.unknownPreservationRate, 1);
  assert.equal(summary.regressionMissRate, 0);
  assert.deepEqual(snapshotTempDirs(), before);
  const byId = new Map(result.receipt.tasks.map(task => [task.taskId, task]));
  assert.equal(byId.get("ok-approved")!.status, "passed");
  assert.equal(byId.get("ok-approved")!.deliveryAccepted, true);
  assert.equal(byId.get("fail-both")!.status, "failed");
  assert.match(byId.get("fail-both")!.failureSummary ?? "", /verification failed/);
  assert.equal(byId.get("fail-both")!.verification.length, 2);
  assert.equal(byId.get("fail-both")!.verification[0]!.exitCode, 1);
  assert.equal(byId.get("timeout-smoke")!.status, "timeout");
  assert.match(byId.get("timeout-smoke")!.failureSummary ?? "", /timed out: smoke/);
  assert.equal(byId.get("timeout-smoke")!.verification[0]!.timedOut, true);
  assert.equal(byId.get("timeout-smoke")!.verification[0]!.exitCode, null);
  assert.equal(byId.get("red-task")!.status, "rollback");
  assert.match(byId.get("red-task")!.failureSummary ?? "", /permission boundary red/);
  assert.equal(byId.get("red-task")!.verification.length, 0);
  assert.equal(byId.get("yellow-unknown")!.status, "rollback");
  assert.match(byId.get("yellow-unknown")!.failureSummary ?? "", /yellow boundary/);
  for (const id of ["red-task", "yellow-unknown"]) {
    assert.deepEqual(byId.get(id)!.changedPaths, []);
    assert.equal(byId.get(id)!.commit, null);
  }
  const receiptPath = path.join(outDir, "receipt.json");
  const valid = runValidator([receiptPath, "--manifest", manifestFile]);
  assert.equal(valid.status, 0, valid.stdout + valid.stderr);
  for (const task of result.receipt.tasks) {
    const evidencePath = path.join(outDir, task.evidence.path);
    assert.equal(task.evidence.sha256, mod.sha256Hex(fs.readFileSync(evidencePath)));
    const evidence = JSON.parse(fs.readFileSync(evidencePath, "utf8")) as {
      workspaceCleaned: boolean;
      verification: Array<{ name: string; command: string; exitCode: number | null; timedOut: boolean }>;
    };
    assert.equal(evidence.workspaceCleaned, true);
    assert.deepEqual(
      evidence.verification.map(entry => [entry.name, entry.exitCode, entry.timedOut]),
      task.verification.map(entry => [entry.name, entry.exitCode, entry.timedOut]),
    );
  }
});

test("regression misses, manifest drift and inside-repo output fail closed", t => {
  const root = makeScratch(t);
  const missed = failingCase("missed-regression", true);
  const missedManifest = mod.buildSuiteManifest([missed], {
    suiteId: "fixture-missed",
    frozenAt: "2026-12-20T00:00:00Z",
    metadata: metadataFor([
      ["missed-regression", { taskType: "bugfix", permissionBoundary: "green", approvalState: "approved" }],
    ]),
  });
  const missedFile = path.join(root, "missed.json");
  writeJson(missedFile, missedManifest);
  const missedOut = path.join(root, "missed-out");
  const missedResult = mod.runE2E({
    manifestPath: missedFile,
    outDir: missedOut,
    repoRoot,
    catalog: makeCatalog([missed]),
  });
  assert.equal(missedResult.exitCode, 1);
  assert.equal(missedResult.receipt.summary.failed, 1);
  assert.equal(missedResult.receipt.summary.regressionMissRate, 1);
  const missedValidation = runValidator([path.join(missedOut, "receipt.json"), "--manifest", missedFile]);
  assert.equal(missedValidation.status, 1, missedValidation.stdout + missedValidation.stderr);
  assert.match(missedValidation.stdout, /regressionMissRate/);

  const stable = passingCase("stable-case");
  const manifest = mod.buildSuiteManifest([stable], {
    suiteId: "fixture-drift",
    frozenAt: "2026-12-20T00:00:00Z",
    metadata: metadataFor([
      ["stable-case", { taskType: "bugfix", permissionBoundary: "green", approvalState: "approved" }],
    ]),
  });
  const drifted = { ...stable, holdout: stable.holdout + "// drifted\n" };
  assert.ok(mod.verifySuiteManifestAgainstCatalog(manifest, makeCatalog([drifted]))
    .some(error => error.includes("holdout script hash mismatch")));
  const manifestFile = path.join(root, "stable.json");
  writeJson(manifestFile, manifest);
  const driftOut = path.join(root, "drift-out");
  assert.throws(
    () => mod.runE2E({ manifestPath: manifestFile, outDir: driftOut, repoRoot, catalog: makeCatalog([drifted]) }),
    /holdout script hash mismatch/,
  );
  assert.equal(fs.existsSync(driftOut), false);

  const tamperedManifest = structuredClone(manifest);
  tamperedManifest.tasks[0]!.taskType = "feature";
  const tamperedFile = path.join(root, "tampered.json");
  writeJson(tamperedFile, tamperedManifest);
  const tamperedOut = path.join(root, "tampered-out");
  assert.throws(
    () => mod.runE2E({ manifestPath: tamperedFile, outDir: tamperedOut, repoRoot, catalog: makeCatalog([stable]) }),
    /contentSha256/,
  );
  assert.equal(fs.existsSync(tamperedOut), false);

  const insideOut = path.join(repoRoot, "kr31-e2e-direct-out-must-fail");
  assert.throws(
    () => mod.runE2E({ manifestPath: manifestFile, outDir: insideOut, repoRoot, catalog: makeCatalog([stable]) }),
    /outside the repository/,
  );
  assert.equal(fs.existsSync(insideOut), false);

  assert.deepEqual(mod.parseCliArgs(["--suite", "frozen", "--out", "some-dir"]), { suite: "frozen", out: "some-dir" });
  assert.deepEqual(mod.parseCliArgs(["--", "--suite", "frozen", "--out", "some-dir"]),
    { suite: "frozen", out: "some-dir" });
  assert.deepEqual(mod.parseCliArgs(["--help"]), { help: true });
  for (const args of [[], ["--suite", "frozen"], ["--out", "x"], ["--suite", "other", "--out", "x"],
    ["--suite", "frozen", "--out"], ["--suite", "frozen", "--suite", "frozen", "--out", "x"],
    ["--unknown", "x"], ["--suite", "frozen", "--out", "--weird"],
    ["--suite", "frozen", "--", "--out", "x"]]) {
    assert.throws(() => mod.parseCliArgs(args), /argument|required|unsupported|missing/,
      `expected rejection for ${JSON.stringify(args)}`);
  }
});

test("spawn failures skip later checks and signal termination is classified as error", t => {
  assert.deepEqual(mod.classifyProcessResult({ status: 0, signal: null, error: null }),
    { exitCode: 0, timedOut: false, spawnError: null });
  assert.deepEqual(mod.classifyProcessResult({ status: null, signal: "SIGKILL", error: null }),
    { exitCode: null, timedOut: false, spawnError: "signal SIGKILL" });
  assert.deepEqual(mod.classifyProcessResult({ status: null, signal: null, error: { code: "ENOENT" } }),
    { exitCode: null, timedOut: false, spawnError: "ENOENT" });
  assert.deepEqual(mod.classifyProcessResult({ status: null, signal: null, error: { code: "ETIMEDOUT" } }),
    { exitCode: null, timedOut: true, spawnError: null });

  const root = makeScratch(t);
  const item = passingCase("spawn-fail");
  const catalog = makeCatalog([item]);
  const manifest = mod.buildSuiteManifest([item], {
    suiteId: "fixture-spawn",
    frozenAt: "2026-12-20T00:00:00Z",
    metadata: metadataFor([
      ["spawn-fail", { taskType: "bugfix", permissionBoundary: "green", approvalState: "approved" }],
    ]),
  });
  const manifestFile = path.join(root, "manifest.json");
  writeJson(manifestFile, manifest);
  const outDir = path.join(root, "out");
  const before = snapshotTempDirs();
  const result = mod.runE2E({
    manifestPath: manifestFile,
    outDir,
    repoRoot,
    catalog,
    nodeExecutable: path.join(root, "missing-node-executable"),
  });
  assert.equal(result.exitCode, 1);
  const task = result.receipt.tasks[0]!;
  assert.equal(task.status, "error");
  assert.deepEqual(task.verification, []);
  assert.match(task.failureSummary ?? "", /verification process failed: smoke: ENOENT/);
  assert.equal(result.receipt.summary.error, 1);
  assert.equal(result.receipt.summary.regressionMissRate, 0);
  assert.deepEqual(snapshotTempDirs(), before);
  const receiptPath = path.join(outDir, "receipt.json");
  const validation = runValidator([receiptPath, "--manifest", manifestFile]);
  assert.equal(validation.status, 0, validation.stdout + validation.stderr);
  assert.equal(JSON.parse(validation.stdout).ok, true);
});
