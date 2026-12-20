import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const scriptUrl = new URL("../../scripts/gateway-bench.mjs", import.meta.url);
const scriptPath = fileURLToPath(scriptUrl);
const repoRoot = path.resolve(path.dirname(scriptPath), "..", "..", "..");
const {
  SCHEMA_VERSION, PROFILE, CONCURRENCIES, P95_LIMITS_MS, DEFAULT_ROUNDS, DEFAULT_SAMPLES_PER_ROUND,
  InvalidEvidence, percentile, summarizeSamples, analyzeResult, runGatewayBench,
} = await import(scriptUrl.href);

const SAMPLES_PER_CONCURRENCY = DEFAULT_ROUNDS * DEFAULT_SAMPLES_PER_ROUND;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function syntheticResult(overrides: Record<string, unknown> = {}): any {
  const samples = Array.from({ length: SAMPLES_PER_CONCURRENCY }, (_unused, index) => ({
    ms: 1 + (index % 5), ok: true, error: null,
  }));
  const byConcurrency: Record<string, unknown> = {};
  for (const concurrency of CONCURRENCIES) {
    byConcurrency[String(concurrency)] = { samples, elapsedMs: 1000, summary: summarizeSamples(samples, 1000) };
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    profile: PROFILE,
    provisional: true,
    notFormalRefStd: true,
    generatedAt: "2026-01-01T00:00:00.000Z",
    environment: { node: "v24.0.0", platform: "win32", arch: "x64", cpus: 4 },
    config: {
      concurrencies: CONCURRENCIES,
      p95LimitsMs: P95_LIMITS_MS,
      rounds: DEFAULT_ROUNDS,
      samplesPerRound: DEFAULT_SAMPLES_PER_ROUND,
      requestTimeoutMs: 2000,
      warmupRequests: 5,
      integrityWrites: 20,
      retryProbes: 10,
    },
    components: {
      gateway: { byConcurrency },
      modelForwarding: { byConcurrency },
      routing: { byConcurrency },
    },
    routing: { circuit: { recovered: true, recoveryMs: 210, probeAttempts: 12 } },
    reassembly: {
      protocol: { literalStreamGapEventPresent: false },
      slowConsumer: { lost: 0, duplicates: 0 },
      cursorCatchup: { lost: 0, duplicates: 0, resumedAll: true },
      gapSignal: { gapDetected: true, cursorResumeDelivered: true },
      paCursor: { lost: 0, duplicates: 0, staleCursorRejected: true },
      overflowInducedGapImplemented: true,
    },
    stability: {
      retryAmplification: { healthy: 1, singleFault: 2 },
      integrity: { lost: 0, duplicates: 0, nonContiguousEventSequences: 0, idempotentReplay: true },
    },
    hardMetrics: {
      unsupportedRouteAccepted: 0, unauthorizedAccepted: 0, silentFallbackSuccesses: 0, tokenLeaks: 0, probes: [],
    },
    gaps: [],
    ...overrides,
  };
}

function cli(args: string[]) {
  return spawnSync(process.execPath, [scriptPath, ...args], { encoding: "utf8", windowsHide: true, timeout: 120_000 });
}

function withTempDir<T>(run: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-bench-test-"));
  try {
    return run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("percentiles use nearest rank and failed samples stay in the distribution", () => {
  assert.equal(percentile([1, 2, 3, 4], 50), 2);
  assert.equal(percentile([1, 2, 3, 4], 95), 4);
  assert.equal(percentile([], 95), null);
  const summary = summarizeSamples([
    { ms: 1, ok: true, error: null },
    { ms: 2, ok: false, error: "timeout" },
    { ms: 100, ok: false, error: "connection" },
  ], 1000);
  assert.equal(summary.samples, 3);
  assert.equal(summary.failed, 2);
  assert.equal(summary.errorRate, 0.6667);
  assert.equal(summary.connectionErrorRate, 0.3333);
  assert.equal(summary.p95Ms, 100);
  assert.equal(summary.maxMs, 100);
  assert.equal(summary.throughputPerSec, 3);
});

test("analysis recomputes summaries and rejects unusable evidence", () => {
  const base = syntheticResult();
  const analysis = analyzeResult(base);
  assert.equal(analysis.gate.status, "pass");
  assert.deepEqual(analysis.gate.violations, []);

  const missingSample = structuredClone(base);
  missingSample.components.gateway.byConcurrency["1"].samples.pop();
  assert.throws(() => analyzeResult(missingSample), InvalidEvidence);

  const tamperedSummary = structuredClone(base);
  tamperedSummary.components.modelForwarding.byConcurrency["10"].summary.p95Ms = 0.0001;
  assert.throws(() => analyzeResult(tamperedSummary), InvalidEvidence);

  const badSample = structuredClone(base);
  badSample.components.routing.byConcurrency["50"].samples[0].ms = Number.NaN;
  assert.throws(() => analyzeResult(badSample), InvalidEvidence);

  assert.throws(() => analyzeResult({ ...base, profile: "ref-std" }), InvalidEvidence);
  assert.throws(() => analyzeResult({ ...base, provisional: false }), InvalidEvidence);
  assert.throws(() => analyzeResult({ ...base, schemaVersion: "gateway-bench/v0" }), InvalidEvidence);
  assert.throws(() => analyzeResult({
    ...base,
    reassembly: { ...base.reassembly, slowConsumer: { lost: 0, duplicates: -1 } },
  }), InvalidEvidence);
});

test("the gate fails closed on hard metrics, missing overflow signal and inconsistent reports", () => {
  const leaked = analyzeResult(syntheticResult({
    hardMetrics: {
      unsupportedRouteAccepted: 0, unauthorizedAccepted: 1, silentFallbackSuccesses: 0, tokenLeaks: 0, probes: [],
    },
  }));
  assert.equal(leaked.gate.status, "fail");
  assert.ok(leaked.gate.violations.includes("unauthorized_rejected"));

  const noOverflow = analyzeResult(syntheticResult({
    reassembly: { ...syntheticResult().reassembly, overflowInducedGapImplemented: false },
  }));
  assert.equal(noOverflow.gate.status, "fail");
  assert.deepEqual(noOverflow.gate.violations, ["stream_gap_overflow_signal"]);
  assert.equal(noOverflow.gate.measuredStatus, "pass");

  const misreported = analyzeResult(syntheticResult({
    hardMetrics: {
      unsupportedRouteAccepted: 1, unauthorizedAccepted: 0, silentFallbackSuccesses: 0, tokenLeaks: 0, probes: [],
    },
    gate: { status: "pass" },
  }));
  assert.equal(misreported.gate.status, "fail");
  assert.ok(misreported.gate.violations.includes("reported_gate_mismatch"));
});

test("the analyze CLI separates pass, threshold failure and unusable evidence", () => {
  withTempDir(dir => {
    const passing = path.join(dir, "pass.json");
    fs.writeFileSync(passing, JSON.stringify(syntheticResult()));
    const passRun = cli(["--analyze", passing]);
    assert.equal(passRun.status, 0, passRun.stderr);

    const failing = path.join(dir, "fail.json");
    fs.writeFileSync(failing, JSON.stringify(syntheticResult({
      hardMetrics: {
        unsupportedRouteAccepted: 0, unauthorizedAccepted: 0, silentFallbackSuccesses: 1, tokenLeaks: 0, probes: [],
      },
    })));
    const failRun = cli(["--analyze", failing]);
    assert.equal(failRun.status, 1, failRun.stderr);
    assert.match(failRun.stdout, /gate status=fail/);

    const broken = path.join(dir, "broken.json");
    fs.writeFileSync(broken, "{ not json");
    assert.equal(cli(["--analyze", broken]).status, 2);
    assert.equal(cli(["--analyze", path.join(dir, "missing.json")]).status, 2);
    assert.equal(cli(["--analyze", passing, "--out", path.join(dir, "out")]).status, 2);
    assert.equal(cli([]).status, 2);
  });
});

test("the run CLI refuses evidence directories inside the repository and existing directories", () => {
  const insideRepo = path.join(repoRoot, ".gateway-bench-refused");
  const refused = cli(["--out", insideRepo]);
  assert.equal(refused.status, 2);
  assert.equal(fs.existsSync(insideRepo), false);

  withTempDir(dir => {
    const existing = path.join(dir, "existing");
    fs.mkdirSync(existing);
    assert.equal(cli(["--out", existing]).status, 2);
  });
});

test("a reduced real run keeps every hard metric at zero and analyses cleanly", { timeout: 180_000 }, async () => {
  const { result, analysis, text } = await runGatewayBench({ rounds: 1, samplesPerRound: 2 });
  assert.equal(result.profile, PROFILE);
  assert.equal(result.provisional, true);
  assert.equal(result.notFormalRefStd, true);
  assert.deepEqual([
    result.hardMetrics.unsupportedRouteAccepted,
    result.hardMetrics.unauthorizedAccepted,
    result.hardMetrics.silentFallbackSuccesses,
    result.hardMetrics.tokenLeaks,
  ], [0, 0, 0, 0]);
  assert.ok(result.hardMetrics.scannedFiles > 0);
  assert.deepEqual([
    result.reassembly.slowConsumer.lost,
    result.reassembly.slowConsumer.duplicates,
    result.reassembly.cursorCatchup.lost,
    result.reassembly.cursorCatchup.duplicates,
    result.reassembly.paCursor.lost,
    result.reassembly.paCursor.duplicates,
  ], [0, 0, 0, 0, 0, 0]);
  assert.equal(result.reassembly.gapSignal.gapDetected, true);
  assert.equal(result.reassembly.cursorCatchup.resumedAll, true);
  assert.equal(result.reassembly.paCursor.staleCursorRejected, true);
  assert.equal(result.routing.circuit.recovered, true);
  assert.deepEqual([
    result.stability.integrity.lost,
    result.stability.integrity.duplicates,
    result.stability.integrity.nonContiguousEventSequences,
  ], [0, 0, 0]);
  assert.equal(result.stability.integrity.idempotentReplay, true);
  assert.equal(result.stability.retryAmplification.healthy, 1);

  const failed = analysis.gate.checks
    .filter((check: { id: string; passed: boolean }) => !check.passed)
    .map((check: { id: string }) => check.id)
    .sort();
  assert.deepEqual(failed, ["plan_rounds", "plan_samples_per_round", "stream_gap_overflow_signal"]);
  assert.deepEqual(analyzeResult(JSON.parse(text)).gate.violations.sort(), failed);
});
