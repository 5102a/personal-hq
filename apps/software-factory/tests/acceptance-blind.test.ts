import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

interface CaseItem {
  id: string;
  files: Record<string, string>;
  smoke: string;
  holdout: string;
  checkFlags?: string[];
  checkTimeoutSec?: number;
}

interface ManifestCase {
  id: string;
  taskType: string;
  complexity: string;
  smokeSha256: string;
  holdoutSha256: string;
  checkFlags: string[];
  checkTimeoutSec: number;
}

interface Manifest {
  schema: string;
  manifestId: string;
  frozenAt: string;
  isolation: string;
  cases: ManifestCase[];
  contentSha256: string;
}

interface BlindModule {
  sha256Hex(data: string | Buffer): string;
  canonicalJson(value: unknown): string;
  loadCaseCatalog(): Map<string, CaseItem>;
  sealManifest(manifest: Manifest): Manifest;
  buildManifest(items: CaseItem[], options: {
    manifestId: string;
    frozenAt: string;
    isolation?: string;
    classification: Record<string, { taskType: string; complexity: string }>;
  }): Manifest;
  manifestErrors(manifest: unknown): string[];
  loadManifest(manifestPath: string): { manifest: Manifest; sha256: string };
  verifyManifestAgainstCases(manifest: Manifest, catalog: Map<string, CaseItem>): string[];
  runNodeCheck(options: {
    workspace: string;
    scriptPath: string;
    repoPath: string;
    flags: string[];
    timeoutMs: number;
  }): { exitCode: number | null; timedOut: boolean; durationMs: number; stdout: string; stderr: string; spawnError: string | null };
}

const scriptUrl = new URL("../../scripts/acceptance-blind.mjs", import.meta.url);
const scriptPath = fileURLToPath(scriptUrl);
const packageRoot = path.resolve(path.dirname(scriptPath), "..");
const repoRoot = path.resolve(packageRoot, "..", "..");
const validatorPath = path.join(repoRoot, "scripts", "verify_acceptance_receipt.py");
const pythonExe = process.env.PYTHON ?? (process.platform === "win32" ? "python" : "python3");
const mod = await import(scriptUrl.href) as BlindModule;

const pageEndClassification = { "page-end": { taskType: "bugfix", complexity: "low" } };

function pageEndManifest(overrides: { isolation?: string; manifestId?: string } = {}): Manifest {
  const catalog = mod.loadCaseCatalog();
  const item = catalog.get("page-end");
  assert.ok(item);
  return mod.buildManifest([item], {
    manifestId: overrides.manifestId ?? "fixture-page-end",
    frozenAt: "2026-12-20T00:00:00Z",
    isolation: overrides.isolation ?? "synthetic",
    classification: pageEndClassification,
  });
}

function runCli(args: string[]) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 60000,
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-acceptance-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function writeJson(file: string, value: unknown): void {
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function writeCandidatePageEnd(root: string): string {
  const candidate = path.join(root, "candidate");
  fs.mkdirSync(path.join(candidate, "page-end", "src"), { recursive: true });
  fs.writeFileSync(path.join(candidate, "page-end", "src", "main.mjs"), `export function pages(rows, pageSize) {
  if (!Number.isInteger(pageSize) || pageSize < 1) throw new RangeError('size');
  const out = [];
  for (let i = 0; i < rows.length; i += pageSize) {
    out.push(rows.slice(i, i + pageSize));
  }
  return out;
}
`, "utf8");
  return candidate;
}

test("manifest canonical hash binds every case and tampering fails closed", () => {
  const manifest = pageEndManifest();
  assert.deepEqual(mod.manifestErrors(manifest), []);
  const body = { ...manifest } as Record<string, unknown>;
  delete body.contentSha256;
  assert.equal(manifest.contentSha256, mod.sha256Hex(mod.canonicalJson(body)));

  const tampered = structuredClone(manifest);
  tampered.cases[0]!.holdoutSha256 = "0".repeat(64);
  assert.ok(mod.manifestErrors(tampered).some(error => error.includes("contentSha256")));

  const missingHash = { ...manifest } as Record<string, unknown>;
  delete missingHash.contentSha256;
  assert.ok(mod.manifestErrors(missingHash).length > 0);

  const emptyCases = mod.sealManifest({ ...manifest, cases: [] });
  assert.ok(mod.manifestErrors(emptyCases).some(error => error.includes("cases")));

  const resealed = mod.sealManifest(tampered);
  assert.deepEqual(mod.manifestErrors(resealed), []);
  const catalog = mod.loadCaseCatalog();
  assert.ok(mod.verifyManifestAgainstCases(resealed, catalog).some(error => error.includes("holdout script hash mismatch")));

  const realManifest = pageEndManifest({ isolation: "real" });
  assert.deepEqual(mod.manifestErrors(realManifest), []);
  assert.ok(mod.verifyManifestAgainstCases(realManifest, catalog).some(error => error.includes("synthetic")));
});

test("committed frozen holdout manifest matches the current benchmark cases", () => {
  const manifestPath = path.join(packageRoot, "benchmarks", "holdout-manifest.baseline-v0.9.json");
  const loaded = mod.loadManifest(manifestPath);
  assert.equal(loaded.manifest.schema, "sf-holdout-manifest/v1");
  assert.equal(loaded.manifest.isolation, "synthetic");
  assert.equal(loaded.manifest.cases.length, 15);
  const catalog = mod.loadCaseCatalog();
  assert.deepEqual(mod.verifyManifestAgainstCases(loaded.manifest, catalog), []);
  assert.equal(loaded.sha256, mod.sha256Hex(fs.readFileSync(manifestPath)));
});

test("baseline blind run records failed samples and the python validator accepts then rejects tampering", t => {
  const root = makeScratch(t);
  const manifestPath = path.join(root, "manifest.json");
  writeJson(manifestPath, pageEndManifest());
  const outPath = path.join(root, "receipt.json");
  const run = runCli(["--manifest", manifestPath, "--out", outPath]);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  const receipt = JSON.parse(fs.readFileSync(outPath, "utf8"));
  assert.equal(receipt.schema, "sf-acceptance-receipt/v1");
  assert.equal(receipt.isolation, "synthetic");
  assert.equal(receipt.grader.independent, true);
  assert.deepEqual(receipt.summary, { total: 1, passed: 0, failed: 1, timeout: 0, rollback: 0, error: 0, denominator: 1 });
  assert.equal(receipt.manifest.sha256, mod.sha256Hex(fs.readFileSync(manifestPath)));
  assert.equal(receipt.samples.length, 1);
  assert.equal(receipt.samples[0].status, "failed");
  const evidencePath = path.join(root, receipt.samples[0].evidence.path);
  assert.equal(receipt.samples[0].evidence.sha256, mod.sha256Hex(fs.readFileSync(evidencePath)));

  const valid = runValidator([outPath]);
  assert.equal(valid.status, 0, valid.stdout + valid.stderr);
  assert.equal(JSON.parse(valid.stdout).ok, true);

  const deleted = structuredClone(receipt);
  deleted.samples = [];
  deleted.summary.failed = 0;
  deleted.summary.total = 0;
  const tamperedPath = path.join(root, "tampered.json");
  writeJson(tamperedPath, deleted);
  const rejected = runValidator([tamperedPath]);
  assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);
  assert.equal(JSON.parse(rejected.stdout).ok, false);
});

test("reference candidate passes and bad inputs fail closed without writing a receipt", t => {
  const root = makeScratch(t);
  const manifestPath = path.join(root, "manifest.json");
  writeJson(manifestPath, pageEndManifest());
  const candidate = writeCandidatePageEnd(root);
  const outPath = path.join(root, "receipt.json");
  const passed = runCli(["--manifest", manifestPath, "--out", outPath, "--candidate", candidate]);
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
  const receipt = JSON.parse(fs.readFileSync(outPath, "utf8"));
  assert.equal(receipt.summary.passed, 1);
  assert.equal(receipt.samples[0].status, "passed");
  assert.equal(runValidator([outPath]).status, 0);

  const existing = runCli(["--manifest", manifestPath, "--out", outPath]);
  assert.equal(existing.status, 2);

  const tamperedManifest = pageEndManifest();
  tamperedManifest.cases[0]!.holdoutSha256 = "0".repeat(64);
  const resealed = mod.sealManifest(tamperedManifest);
  const tamperedManifestPath = path.join(root, "tampered-manifest.json");
  writeJson(tamperedManifestPath, resealed);
  const tamperedOut = path.join(root, "tampered-receipt.json");
  const tamperedRun = runCli(["--manifest", tamperedManifestPath, "--out", tamperedOut]);
  assert.equal(tamperedRun.status, 2);
  assert.match(tamperedRun.stderr, /holdout script hash mismatch/);
  assert.equal(fs.existsSync(tamperedOut), false);

  const wrongPinOut = path.join(root, "wrong-pin.json");
  const wrongPin = runCli(["--manifest", manifestPath, "--out", wrongPinOut, "--manifest-sha256", "0".repeat(64)]);
  assert.equal(wrongPin.status, 2);
  assert.equal(fs.existsSync(wrongPinOut), false);

  const realManifestPath = path.join(root, "real-manifest.json");
  writeJson(realManifestPath, pageEndManifest({ isolation: "real", manifestId: "fixture-real" }));
  const realRun = runCli(["--manifest", realManifestPath, "--out", path.join(root, "real.json")]);
  assert.equal(realRun.status, 2);
  assert.match(realRun.stderr, /synthetic/);

  const insideOut = path.join(repoRoot, "kr14-outside-repo-must-fail.json");
  const insideRun = runCli(["--manifest", manifestPath, "--out", insideOut]);
  assert.equal(insideRun.status, 2);
  assert.match(insideRun.stderr, /outside the repository/);
  assert.equal(fs.existsSync(insideOut), false);

  const missing = runCli(["--manifest", path.join(root, "missing.json"), "--out", path.join(root, "missing.json.out")]);
  assert.equal(missing.status, 2);
  assert.equal(runCli(["--help"]).status, 0);
  assert.equal(runCli([]).status, 2);
});

test("runNodeCheck reports timeout for a hanging permission-sandboxed script", t => {
  const root = makeScratch(t);
  const repoPath = path.join(root, "repo");
  fs.mkdirSync(path.join(repoPath, "src"), { recursive: true });
  const hanging = path.join(root, "hang.mjs");
  fs.writeFileSync(hanging, "setInterval(() => {}, 1000);\n", "utf8");
  const timedOut = mod.runNodeCheck({ workspace: root, scriptPath: hanging, repoPath, flags: [], timeoutMs: 500 });
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.spawnError, null);

  const ok = path.join(root, "ok.mjs");
  fs.writeFileSync(ok, "console.log('ok');\n", "utf8");
  const passed = mod.runNodeCheck({ workspace: root, scriptPath: ok, repoPath, flags: [], timeoutMs: 5000 });
  assert.equal(passed.timedOut, false);
  assert.equal(passed.exitCode, 0);
  assert.equal(passed.stdout.trim(), "ok");
});
