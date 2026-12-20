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
  probeIdempotentReplay, probeStreamGapSource,
} = await import(scriptUrl.href);

const SAMPLES_PER_CONCURRENCY = DEFAULT_ROUNDS * DEFAULT_SAMPLES_PER_ROUND;

function syntheticProbes(accepted: Record<string, number> = {}) {
  return ["unsupported_route", "unauthorized", "silent_fallback"].map(category => ({
    id: `${category}_probe`, category, expected: "rejected", accepted: (accepted[category] ?? 0) > 0,
  }));
}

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
      unsupportedRouteAccepted: 0, unauthorizedAccepted: 0, silentFallbackSuccesses: 0, tokenLeaks: 0,
      probes: syntheticProbes(),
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

  const tamperedProbe = structuredClone(base);
  tamperedProbe.hardMetrics.probes[0].accepted = true;
  assert.throws(() => analyzeResult(tamperedProbe), InvalidEvidence);

  const counterWithoutProbe = structuredClone(base);
  counterWithoutProbe.hardMetrics.unauthorizedAccepted = 1;
  assert.throws(() => analyzeResult(counterWithoutProbe), InvalidEvidence);

  const noProbes = structuredClone(base);
  noProbes.hardMetrics.probes = [];
  assert.throws(() => analyzeResult(noProbes), InvalidEvidence);
});

test("replay integrity re-reads the ledger after the replay request", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-bench-replay-"));
  try {
    const ledgerFile = path.join(dir, "ledger.json");
    const ids = ["bench-write-0", "bench-write-1"];
    const baseEntries = ids.map(id => ({ requirementId: id, events: [{ seq: 1 }] }));
    const writeLedger = (entries: unknown[]) => fs.writeFileSync(ledgerFile, JSON.stringify({ entries }));
    writeLedger(baseEntries);

    const healthy = await probeIdempotentReplay({
      sendReplay: async () => ({ status: 200 }),
      ledgerFile, requirementId: "bench-write-0", requirementIds: ids,
    });
    assert.equal(healthy.idempotentReplay, true);
    assert.equal(healthy.entriesBeforeReplay, 2);
    assert.equal(healthy.entriesAfterReplay, 2);
    assert.equal(healthy.replayedEntryCount, 1);

    const duplicated = await probeIdempotentReplay({
      sendReplay: async () => {
        writeLedger([...baseEntries, { requirementId: "bench-write-0", events: [{ seq: 1 }] }]);
        return { status: 200 };
      },
      ledgerFile, requirementId: "bench-write-0", requirementIds: ids,
    });
    assert.equal(duplicated.idempotentReplay, false);
    assert.equal(duplicated.entriesBeforeReplay, 2);
    assert.equal(duplicated.entriesAfterReplay, 3);
    assert.equal(duplicated.replayedEntryCount, 2);

    const rejected = await probeIdempotentReplay({
      sendReplay: async () => ({ status: 409 }),
      ledgerFile, requirementId: "bench-write-0", requirementIds: ids,
    });
    assert.equal(rejected.idempotentReplay, false);
    assert.equal(rejected.replayStatus, 409);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("stream gap source probe reports a literal gap event only when the source declares one", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-bench-source-"));
  try {
    fs.mkdirSync(path.join(dir, "trace"), { recursive: true });
    fs.writeFileSync(path.join(dir, "trace", "http.ts"), "const event = \"progress\";\n");
    assert.deepEqual(probeStreamGapSource(dir), { found: false, scanned: ["trace/http.ts"] });
    fs.writeFileSync(path.join(dir, "trace", "store.ts"), "const event = \"stream_gap\";\n");
    assert.deepEqual(probeStreamGapSource(dir), { found: true, scanned: ["trace/http.ts", "trace/store.ts"] });
    assert.deepEqual(probeStreamGapSource(path.join(dir, "missing")), { found: false, scanned: [] });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the gate fails closed on hard metrics, missing overflow signal and inconsistent reports", () => {
  const leaked = analyzeResult(syntheticResult({
    hardMetrics: {
      unsupportedRouteAccepted: 0, unauthorizedAccepted: 1, silentFallbackSuccesses: 0, tokenLeaks: 0,
      probes: syntheticProbes({ unauthorized: 1 }),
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
      unsupportedRouteAccepted: 1, unauthorizedAccepted: 0, silentFallbackSuccesses: 0, tokenLeaks: 0,
      probes: syntheticProbes({ unsupported_route: 1 }),
    },
    gate: { status: "pass" },
  }));
  assert.equal(misreported.gate.status, "fail");
  assert.ok(misreported.gate.violations.includes("reported_gate_mismatch"));
});

test("the gate fails closed when gateway or model-forwarding P95 exceeds its limit", () => {
  const slowGateway = syntheticResult();
  const gatewayByConcurrency = structuredClone(slowGateway.components.gateway.byConcurrency);
  const gatewaySection = gatewayByConcurrency["1"];
  gatewaySection.samples = gatewaySection.samples.map((sample: { ms: number; ok: boolean; error: null }) => ({ ...sample, ms: 100 }));
  gatewaySection.summary = summarizeSamples(gatewaySection.samples, gatewaySection.elapsedMs);
  slowGateway.components = { ...slowGateway.components, gateway: { ...slowGateway.components.gateway, byConcurrency: gatewayByConcurrency } };
  const gatewayAnalysis = analyzeResult(slowGateway);
  assert.equal(gatewayAnalysis.gate.status, "fail");
  assert.equal(gatewayAnalysis.gate.measuredStatus, "fail");
  assert.deepEqual(gatewayAnalysis.gate.violations, ["gateway_p95_c1"]);
  const gatewayCheck = gatewayAnalysis.gate.checks.find((check: { id: string }) => check.id === "gateway_p95_c1");
  assert.equal(gatewayCheck.passed, false);
  assert.equal(gatewayCheck.observed, 100);
  assert.equal(gatewayCheck.expected, P95_LIMITS_MS[1]);

  const slowForwarding = syntheticResult();
  const forwardingByConcurrency = structuredClone(slowForwarding.components.modelForwarding.byConcurrency);
  const forwardingSection = forwardingByConcurrency["10"];
  forwardingSection.samples = forwardingSection.samples.map((sample: { ms: number; ok: boolean; error: null }) => ({ ...sample, ms: 90 }));
  forwardingSection.summary = summarizeSamples(forwardingSection.samples, forwardingSection.elapsedMs);
  slowForwarding.components = {
    ...slowForwarding.components,
    modelForwarding: { ...slowForwarding.components.modelForwarding, byConcurrency: forwardingByConcurrency },
  };
  const forwardingAnalysis = analyzeResult(slowForwarding);
  assert.equal(forwardingAnalysis.gate.status, "fail");
  assert.equal(forwardingAnalysis.gate.measuredStatus, "fail");
  assert.deepEqual(forwardingAnalysis.gate.violations, ["modelForwarding_p95_c10"]);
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
        unsupportedRouteAccepted: 0, unauthorizedAccepted: 0, silentFallbackSuccesses: 1, tokenLeaks: 0,
        probes: syntheticProbes({ silent_fallback: 1 }),
      },
    })));
    const failRun = cli(["--analyze", failing]);
    assert.equal(failRun.status, 1, failRun.stderr);
    assert.match(failRun.stdout, /gate status=fail/);

    const inconsistent = structuredClone(syntheticResult());
    inconsistent.hardMetrics.probes[0].accepted = true;
    inconsistent.reassembly.overflowInducedGapImplemented = true;
    const inconsistentFile = path.join(dir, "inconsistent.json");
    fs.writeFileSync(inconsistentFile, JSON.stringify(inconsistent));
    const inconsistentRun = cli(["--analyze", inconsistentFile]);
    assert.equal(inconsistentRun.status, 2, inconsistentRun.stdout);
    assert.match(inconsistentRun.stderr, /does not match accepted probes/);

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
  assert.equal(result.stability.integrity.replayStatus, 200);
  assert.equal(result.stability.integrity.entriesBeforeReplay, 20);
  assert.equal(result.stability.integrity.entriesAfterReplay, 20);
  assert.equal(result.stability.integrity.replayedEntryCount, 1);
  assert.equal(result.stability.retryAmplification.healthy, 1);
  assert.equal(result.hardMetrics.probes.length, 14);
  assert.equal(result.reassembly.protocol.literalStreamGapEventPresent, false);
  assert.equal(result.reassembly.protocol.sourceProbe.found, false);
  assert.ok(result.reassembly.protocol.sourceProbe.scanned.length > 0);
  assert.equal(result.reassembly.overflowInducedGapImplemented, false);
  assert.match(text, /"idempotentReplay": true/);

  const failed = analysis.gate.checks
    .filter((check: { id: string; passed: boolean }) => !check.passed)
    .map((check: { id: string }) => check.id)
    .sort();
  // Plan and protocol violations are deterministic for a reduced run. P95 checks are timing-sensitive on
  // loaded CI runners, so they may fail here too; the gate must still report them and keep measuredStatus
  // consistent with them. That a P95 overage fails the gate is pinned by the synthetic slow-sample test.
  const timingSensitive = /^(gateway|modelForwarding)_p95_c(1|10|50)$/;
  assert.deepEqual(
    failed.filter((id: string) => !timingSensitive.test(id)),
    ["plan_rounds", "plan_samples_per_round", "stream_gap_overflow_signal"],
  );
  assert.equal(analysis.gate.measuredStatus,
    failed.some((id: string) => id !== "stream_gap_overflow_signal") ? "fail" : "pass");
  const analyzed = analyzeResult(JSON.parse(text));
  assert.deepEqual(analyzed.gate.violations.sort(), failed);
  assert.equal(analyzed.gate.measuredStatus, analysis.gate.measuredStatus);
});
