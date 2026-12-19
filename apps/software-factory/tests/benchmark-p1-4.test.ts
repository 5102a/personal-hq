import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { scenarios } from "../src/benchmark/baseline.js";

interface Case {
  id: string;
  goal: string;
  requirements: string[];
  files: Record<string, string>;
  smoke: string;
  holdout: string;
  checkFlags?: string[];
  checkTimeoutSec?: number;
}

const moduleNames = ["core", "features", "reliability", "research", "performance", "gaps"];
const loadCases = async (name: string): Promise<Case[]> =>
  (await import(new URL(`../../benchmarks/cases/${name}.mjs`, import.meta.url).href)).cases as Case[];

const references: Record<string, Record<string, string>> = {
  "error-contract": {
    "src/validate.mjs": String.raw`export const ERROR_CODES = { shape: "BAD_INPUT", id: "BAD_ID", amount: "BAD_AMOUNT" };

export function validateRecord(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, code: ERROR_CODES.shape };
  if (typeof input.id !== "string" || !/^[a-z][a-z0-9-]{1,15}$/.test(input.id)) return { ok: false, code: ERROR_CODES.id };
  if (typeof input.amount !== "number" || !Number.isSafeInteger(input.amount) || input.amount < 1 || input.amount > 1000) {
    return { ok: false, code: ERROR_CODES.amount };
  }
  return { ok: true, record: { id: input.id, amount: input.amount } };
}
`,
    "src/api.mjs": String.raw`import { validateRecord } from "./validate.mjs";

export function createRecord(input, store) {
  const result = validateRecord(input);
  if (result.ok) store.append(result.record);
  return result;
}
`,
    "src/cli.mjs": String.raw`import { createRecord } from "./api.mjs";
import { ERROR_CODES } from "./validate.mjs";

export function run(args, store) {
  let input;
  try {
    input = JSON.parse(args?.[0] ?? "null");
  } catch {
    return { exitCode: 1, stdout: "", stderr: ERROR_CODES.shape };
  }
  const result = createRecord(input, store);
  if (!result.ok) return { exitCode: 1, stdout: "", stderr: result.code };
  return { exitCode: 0, stdout: JSON.stringify(result.record), stderr: "" };
}
`,
  },
  "stream-export": {
    "src/export.mjs": String.raw`export function exportRows(count, write) {
  if (!Number.isSafeInteger(count) || count < 0) throw new TypeError("Invalid row count");
  let buffer = "";
  for (let i = 0; i < count; i += 1) {
    buffer += i + ",row " + i + "," + ((i * 37) % 1000) + "\n";
    if (buffer.length >= 50000) { write(buffer); buffer = ""; }
  }
  if (buffer.length) write(buffer);
}
`,
  },
  "path-roundtrip": {
    "src/manifest.mjs": String.raw`import { createHash } from "node:crypto";

const PLATFORMS = new Set(["win32", "darwin"]);

function requirePlatform(platform) {
  if (!PLATFORMS.has(platform)) throw new Error("Unsupported platform");
}

export function normalizePath(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.includes("\0")) throw new Error("Invalid path");
  if (/^[A-Za-z]:/.test(raw) || raw.startsWith("/") || raw.startsWith("\\")) throw new Error("Absolute path rejected");
  const segments = raw.split(/[\\/]/);
  if (segments.some(segment => segment === "" || segment === "." || segment === "..")) {
    throw new Error("Invalid path segment");
  }
  return segments.join("/");
}

export function serializeManifest(files, platform) {
  requirePlatform(platform);
  if (!Array.isArray(files)) throw new Error("Invalid files");
  const seen = new Set();
  const entries = files.map(file => {
    if (!file || typeof file !== "object" || typeof file.content !== "string") throw new Error("Invalid file entry");
    const portable = normalizePath(file.path);
    if (seen.has(portable)) throw new Error("Duplicate path");
    seen.add(portable);
    return {
      path: platform === "win32" ? portable.replaceAll("/", "\\") : portable,
      digest: createHash("sha256").update(file.content, "utf8").digest("hex"),
      bytes: Buffer.byteLength(file.content, "utf8")
    };
  });
  return JSON.stringify({ version: 1, files: entries });
}

export function parseManifest(text, platform) {
  requirePlatform(platform);
  let manifest;
  try { manifest = JSON.parse(text); } catch { throw new Error("Invalid manifest JSON"); }
  if (!manifest || typeof manifest !== "object" || manifest.version !== 1 || !Array.isArray(manifest.files)) {
    throw new Error("Invalid manifest");
  }
  const seen = new Set();
  return manifest.files.map(file => {
    if (!file || typeof file !== "object") throw new Error("Invalid manifest entry");
    const portable = normalizePath(file.path);
    if (seen.has(portable)) throw new Error("Duplicate path");
    seen.add(portable);
    if (typeof file.digest !== "string" || !/^[0-9a-f]{64}$/.test(file.digest)) throw new Error("Invalid digest");
    if (!Number.isSafeInteger(file.bytes) || file.bytes < 0) throw new Error("Invalid bytes");
    return { path: portable, digest: file.digest, bytes: file.bytes };
  });
}
`,
  },
};

function runCheck(item: Case, dir: string, name: "smoke" | "holdout") {
  const repo = path.join(dir, "repo");
  const script = name === "smoke" ? path.join(dir, "smoke.mjs") : path.join(dir, "holdout", item.id, "verify.mjs");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, item[name]);
  return spawnSync(process.execPath, [
    "--permission", ...(item.checkFlags ?? []),
    "--allow-fs-read=" + script, "--allow-fs-read=" + path.join(repo, "src"),
    script, repo,
  ], { cwd: dir, encoding: "utf8", timeout: (item.checkTimeoutSec ?? 10) * 1000, windowsHide: true });
}

test("every baseline scenario has an executable external check, including the three unrun ones", async () => {
  const ids = new Set<string>();
  for (const name of moduleNames) {
    for (const item of await loadCases(name)) {
      assert.ok(item.goal.trim() && item.requirements.length > 0, item.id);
      assert.ok(Object.keys(item.files).length > 0 && item.smoke.trim() && item.holdout.trim(), item.id);
      assert.ok(!ids.has(item.id), "duplicate case " + item.id);
      ids.add(item.id);
    }
  }
  assert.deepEqual([...ids].sort(), scenarios.map(scenario => scenario.id).sort());
  const gaps = await loadCases("gaps");
  assert.deepEqual(gaps.map(item => item.id), ["error-contract", "stream-export", "path-roundtrip"]);
  const streamed = gaps.find(item => item.id === "stream-export")!;
  assert.deepEqual(streamed.checkFlags, ["--allow-child-process"]);
});

test("the three unrun scenarios reject their initial version and accept a reference fix", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-p14-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const item of await loadCases("gaps")) {
    const dir = path.join(root, item.id);
    const repo = path.join(dir, "repo");
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    for (const [file, source] of Object.entries(item.files)) fs.writeFileSync(path.join(repo, file), source);
    for (const name of ["smoke", "holdout"] as const) {
      const initial = runCheck(item, dir, name);
      assert.equal(initial.status, 1, item.id + " " + name + " must fail on the initial version");
      assert.match(initial.stderr, /ERR_ASSERTION/, item.id + " " + name);
    }
    for (const [file, source] of Object.entries(references[item.id]!)) fs.writeFileSync(path.join(repo, file), source);
    for (const name of ["smoke", "holdout"] as const) {
      const fixed = runCheck(item, dir, name);
      assert.equal(fixed.status, 0, item.id + " " + name + " must pass the reference fix: " + fixed.stderr.slice(-300));
    }
  }
});

test("run-live gates share the case's declared check flags and timeout with the offline check", async () => {
  interface Gates {
    deterministic: { name: string; command: string; timeoutSec: number };
    holdout: { name: string; type: string; command: string; timeoutSec: number };
  }
  const { checkFlagsFor, checkTimeoutSecFor, externalCheckGates } = await import(
    new URL("../../benchmarks/external-check.mjs", import.meta.url).href
  ) as {
    checkFlagsFor: (item: Case) => string[];
    checkTimeoutSecFor: (item: Case) => number;
    externalCheckGates: (item: Case, options: { smokePath: string }) => Gates;
  };
  const gaps = await loadCases("gaps");
  const streamed = gaps.find(item => item.id === "stream-export")!;
  assert.deepEqual(checkFlagsFor(streamed), ["--permission", "--allow-child-process"]);
  assert.equal(checkTimeoutSecFor(streamed), 60);
  const streamedGates = externalCheckGates(streamed, { smokePath: "C:/tmp/smoke.mjs" });
  assert.equal(streamedGates.deterministic.command,
    'node --permission --allow-child-process --allow-fs-read="C:/tmp/smoke.mjs" --allow-fs-read=src "C:/tmp/smoke.mjs" .');
  assert.equal(streamedGates.deterministic.timeoutSec, 60);
  assert.equal(streamedGates.holdout.command,
    'node --permission --allow-child-process --allow-fs-read=verify.mjs --allow-fs-read="{{worktree}}/src" verify.mjs "{{worktree}}"');
  assert.equal(streamedGates.holdout.timeoutSec, 60);

  const plain = gaps.find(item => item.id === "error-contract")!;
  assert.deepEqual(checkFlagsFor(plain), ["--permission"]);
  assert.equal(checkTimeoutSecFor(plain), 10);
  const plainGates = externalCheckGates(plain, { smokePath: "C:/tmp/smoke.mjs" });
  assert.equal(plainGates.deterministic.command,
    'node --permission --allow-fs-read="C:/tmp/smoke.mjs" --allow-fs-read=src "C:/tmp/smoke.mjs" .');
  assert.equal(plainGates.deterministic.timeoutSec, 10);
  assert.equal(plainGates.holdout.command,
    'node --permission --allow-fs-read=verify.mjs --allow-fs-read="{{worktree}}/src" verify.mjs "{{worktree}}"');
  assert.equal(plainGates.holdout.timeoutSec, 10);

  // Guard: trial.mjs must keep building both gates through the shared module,
  // never re-introducing a hardcoded `node --permission` gate or 10s gate timeout.
  const trialSource = fs.readFileSync(fileURLToPath(new URL("../../benchmarks/trial.mjs", import.meta.url)), "utf8");
  assert.match(trialSource, /from "\.\/external-check\.mjs"/);
  assert.ok(!trialSource.includes("--permission"), "trial.mjs must not hardcode permission flags");
  assert.ok(!/timeoutSec\s*:\s*10\b/.test(trialSource), "trial.mjs must not hardcode the 10s gate timeout");
});

test("the stream-export holdout gate fails without the declared permission flag and passes with it", async t => {
  const { externalCheckGates } = await import(
    new URL("../../benchmarks/external-check.mjs", import.meta.url).href
  ) as { externalCheckGates: (item: Case, options: { smokePath: string }) => { holdout: { command: string; timeoutSec: number } } };
  const streamed = (await loadCases("gaps")).find(item => item.id === "stream-export")!;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-p14-gate-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const worktree = path.join(root, "repo");
  const holdoutDir = path.join(root, "holdout", "stream-export");
  fs.mkdirSync(path.join(worktree, "src"), { recursive: true });
  fs.mkdirSync(holdoutDir, { recursive: true });
  for (const [file, source] of Object.entries(references["stream-export"]!)) fs.writeFileSync(path.join(worktree, file), source);
  fs.writeFileSync(path.join(holdoutDir, "verify.mjs"), streamed.holdout);
  const withNode = (command: string) => command.replace(/^node /, `"${process.execPath}" `);
  const gates = externalCheckGates(streamed, { smokePath: path.join(root, "smoke.mjs") });

  const legacy = withNode(`node --permission --allow-fs-read=verify.mjs --allow-fs-read="{{worktree}}/src" verify.mjs "{{worktree}}"`)
    .replaceAll("{{worktree}}", worktree);
  const before = spawnSync(legacy, { cwd: holdoutDir, shell: true, encoding: "utf8", timeout: 30000, windowsHide: true });
  assert.notEqual(before.status, 0, "the legacy gate must fail without --allow-child-process");
  assert.match(before.stderr, /ERR_ACCESS_DENIED|ChildProcess/, "expected a child-process permission denial: " + before.stderr.slice(-300));

  assert.equal(gates.holdout.timeoutSec, 60);
  const after = spawnSync(withNode(gates.holdout.command).replaceAll("{{worktree}}", worktree),
    { cwd: holdoutDir, shell: true, encoding: "utf8", timeout: gates.holdout.timeoutSec * 1000, windowsHide: true });
  assert.equal(after.status, 0, "the declared gate must pass the reference fix: " + after.stderr.slice(-300));
});

test("the baseline CLI still reports complete pairing and the remaining gap list", () => {
  const cli = fileURLToPath(new URL("../src/benchmark/cli.js", import.meta.url));
  const results = fileURLToPath(new URL("../../benchmarks/results/codex-patch-20261217.json", import.meta.url));
  const run = spawnSync(process.execPath, [cli, "--trials", results], { encoding: "utf8", windowsHide: true, timeout: 20000 });
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.real.matchedTrials, 12);
  assert.deepEqual(report.real.unmatched, []);
  assert.deepEqual(report.real.missingScenarios, ["error-contract", "stream-export", "path-roundtrip"]);
  assert.equal(report.synthetic.matchedTrials, 0);
  assert.equal(report.synthetic.missingScenarios.length, 15);
});

test("cross-device drill records fail closed unless real two-device evidence exists", async t => {
  const { validateDrillRecord, REQUIRED_SCENARIOS } = await import(
    new URL("../../benchmarks/drill-check.mjs", import.meta.url).href
  ) as { validateDrillRecord: (record: unknown) => { ok: boolean; status: string; executed: boolean; errors: string[] }; REQUIRED_SCENARIOS: string[] };
  const templatePath = fileURLToPath(new URL("../../benchmarks/cross-device-drill.template.json", import.meta.url));
  const template = JSON.parse(fs.readFileSync(templatePath, "utf8"));
  assert.equal(template.scenarios.length, REQUIRED_SCENARIOS.length);

  const planned = validateDrillRecord(template);
  assert.equal(planned.ok, true, planned.errors.join("; "));
  assert.equal(planned.executed, false);
  assert.equal(planned.status, "not-executed");

  const passed = structuredClone(template);
  passed.executed = true;
  passed.verdict = "passed";
  passed.startedAt = "2026-12-21T01:00:00Z";
  passed.completedAt = "2026-12-21T02:00:00Z";
  passed.environment = { hubVersion: "0.8.0", sfVersion: "0.11.0", network: "lan", modelsUsed: false };
  for (const scenario of passed.scenarios) {
    scenario.status = "passed";
    scenario.source = "real";
    scenario.evidenceRef = "ev-" + scenario.id;
  }
  const real = validateDrillRecord(passed);
  assert.equal(real.ok, true, real.errors.join("; "));
  assert.equal(real.status, "passed");

  const mutations: Array<[string, (record: typeof passed) => void, RegExp]> = [
    ["duplicate platform", r => { r.platforms = ["win32", "win32"]; }, /platforms/],
    ["mac endpoint missing", r => { r.platforms = ["win32"]; }, /platforms/],
    ["wrong transport", r => { r.transport = "local-only"; }, /transport/],
    ["missing scenario", r => { r.scenarios.pop(); }, /missing required scenario/],
    ["duplicate scenario", r => { r.scenarios.push(structuredClone(r.scenarios[0])); }, /duplicate scenario id/],
    ["unknown scenario", r => { r.scenarios[0].id = "extra"; }, /unknown scenario id/],
    ["synthetic pass", r => { r.scenarios[0].source = "synthetic"; }, /real two-device run/],
    ["missing evidence", r => { r.scenarios[0].evidenceRef = ""; }, /evidenceRef/],
    ["failed scenario", r => { r.scenarios[1].status = "failed"; }, /verdict must be failed/],
    ["blocked scenario", r => { r.scenarios[1].status = "blocked"; }, /verdict must be blocked/],
    ["unrun scenario", r => { r.scenarios[1].status = "not-run"; r.scenarios[1].source = "not-run"; r.scenarios[1].evidenceRef = ""; }, /verdict must be blocked/],
    ["reversed timestamps", r => { r.completedAt = "2026-12-21T00:30:00Z"; }, /completedAt/],
    ["empty environment", r => { r.environment.sfVersion = ""; }, /environment.sfVersion/],
    ["unknown status", r => { r.scenarios[0].status = "skipped"; }, /status for/],
    ["schema drift", r => { r.schema = "other"; }, /schema/],
  ];
  for (const [name, mutate, pattern] of mutations) {
    const record = structuredClone(passed);
    mutate(record);
    const report = validateDrillRecord(record);
    assert.equal(report.ok, false, name);
    assert.match(report.errors.join("; "), pattern, name);
  }

  const forged = structuredClone(template);
  forged.verdict = "passed";
  for (const scenario of forged.scenarios) {
    scenario.status = "passed";
    scenario.source = "real";
    scenario.evidenceRef = "ev-" + scenario.id;
  }
  assert.equal(validateDrillRecord(forged).ok, false);

  const cli = fileURLToPath(new URL("../../benchmarks/drill-check.mjs", import.meta.url));
  const run = (args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", windowsHide: true, timeout: 20000 });
  const plannedRun = run([templatePath]);
  assert.equal(plannedRun.status, 0, plannedRun.stderr);
  assert.equal(JSON.parse(plannedRun.stdout).status, "not-executed");
  const gated = run([templatePath, "--require-passed"]);
  assert.equal(gated.status, 1);
  assert.match(gated.stdout, /passed real two-device evidence is required/);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-drill-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const recordPath = path.join(root, "record.json");
  fs.writeFileSync(recordPath, JSON.stringify(passed, null, 2));
  const accepted = run([recordPath, "--require-passed"]);
  assert.equal(accepted.status, 0, accepted.stdout);
  assert.equal(run([templatePath, "--unknown"]).status, 2);
});
