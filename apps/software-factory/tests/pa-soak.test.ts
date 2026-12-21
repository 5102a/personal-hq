import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AUTO_PORT_MAX_ATTEMPTS, chooseSafeAutoPort, isFetchForbiddenPort, startPaServer } from "../src/pa/http.js";

const scriptUrl = new URL("../../scripts/pa-soak.mjs", import.meta.url);
const scriptPath = fileURLToPath(scriptUrl);
const {
  runSoak,
  checkedGap,
  summarizeSoak,
  SOAK_TARGET_MS,
  SOAK_INTERVAL_MS,
  MAX_GAP_MS,
  ROUND_TIMEOUT_MS,
} = await import(scriptUrl.href);
const dist = new URL("../", import.meta.url).href;

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-observer-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, maxRetries: 3 }));
  const out = path.join(dir, "evidence");
  const status = () => JSON.parse(fs.readFileSync(path.join(out, "status.json"), "utf8"));
  return { dir, out, status };
}

test("smoke reads the same in-flight sample across restarts without certifying 72 hours", { timeout: 45_000 }, async t => {
  const { out, status } = fixture(t);
  const report = await runSoak("smoke", out, dist);
  assert.deepEqual(status(), report);
  assert.equal(report.status, "passed");
  assert.equal(report.mode, "smoke");
  assert.equal(report.qualified72h, false);
  assert.equal(report.error, undefined);
  assert.ok(report.observedMs >= 1000);
  assert.ok(report.rounds >= 2);
  const rows = fs.readFileSync(path.join(out, "rounds.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(rows.length, report.rounds);
  assert.match(rows[0].anchor.digest, /^[a-f0-9]{64}$/);
  for (const [i, row] of rows.entries()) {
    assert.deepEqual(row.anchor, rows[0].anchor);
    assert.equal(row.anchor.status, "running");
    assert.equal(row.round, i + 1);
    assert.equal(row.requirementId, "probe-" + (i + 1));
    assert.ok(row.owner === "first" || row.owner === "second", "concurrent claim has exactly one winner");
    assert.equal(row.attemptsBeforeReplay, 1);
    assert.equal(row.redelivered, false);
    assert.equal(row.exception, "needs_reconciliation");
    assert.deepEqual(row.sequences, [2, 3, 4]);
    assert.equal(row.revokedStatus, 401);
  }
  await assert.rejects(runSoak("smoke", out, dist), { code: "EEXIST" });
  assert.deepEqual(status(), report);
});

test("failed worker leaves a failed report and no credited samples", async t => {
  const { dir, out, status } = fixture(t);
  const engine = path.join(dir, "src", "engine");
  fs.mkdirSync(engine, { recursive: true });
  fs.writeFileSync(path.join(engine, "gate.js"), 'exports.writeJsonAtomic = (file, data) => require("node:fs").writeFileSync(file, JSON.stringify(data));');
  await assert.rejects(runSoak("smoke", out, pathToFileURL(dir + path.sep).href), /http\.js/);
  assert.equal(status().status, "failed");
  assert.equal(status().rounds, 0);
  assert.equal(status().qualified72h, false);
  assert.match(status().error, /http\.js/);
  assert.equal(fs.readFileSync(path.join(out, "status.json"), "utf8").includes(dir), false);
});

function tempSoakRoots() {
  return new Set(fs.readdirSync(os.tmpdir()).filter(name => name.startsWith("pa-soak-")));
}

function writeFakeDist(dir: string, realDist: string, faultCondition: string) {
  const fakeDist = path.join(dir, "fake-dist");
  fs.mkdirSync(path.join(fakeDist, "src", "engine"), { recursive: true });
  fs.mkdirSync(path.join(fakeDist, "src", "pa"), { recursive: true });
  fs.writeFileSync(path.join(fakeDist, "package.json"), JSON.stringify({ type: "module" }));
  fs.writeFileSync(path.join(fakeDist, "src", "engine", "gate.js"),
    `export { writeJsonAtomic } from ${JSON.stringify(realDist + "src/engine/gate.js")};\n`);
  fs.writeFileSync(path.join(fakeDist, "src", "pa", "http.js"),
    `export { startPaServer } from ${JSON.stringify(realDist + "src/pa/http.js")};\n`);
  fs.writeFileSync(path.join(fakeDist, "src", "pa", "ledger.js"),
    `export { PaLedger } from ${JSON.stringify(realDist + "src/pa/ledger.js")};\n`);
  fs.writeFileSync(path.join(fakeDist, "src", "pa", "protocol.js"),
    `export * from ${JSON.stringify(realDist + "src/pa/protocol.js")};\n`);
  fs.writeFileSync(path.join(fakeDist, "src", "pa", "client.js"), [
    `import { createPaClient as realCreatePaClient } from ${JSON.stringify(realDist + "src/pa/client.js")};`,
    "export function createPaClient(options) {",
    "  if (options.fetch) return realCreatePaClient(options);",
    "  return realCreatePaClient({",
    "    ...options,",
    "    fetch: async (url, init) => {",
    '      const body = JSON.parse(String(init?.body ?? "{}")).body ?? {};',
    `      if (${faultCondition}) {`,
    '        throw new TypeError("fetch failed", { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) });',
    "      }",
    "      return fetch(url, init);",
    "    },",
    "  });",
    "}",
    "",
  ].join("\n"));
  return pathToFileURL(fakeDist + path.sep).href;
}

test("soak records failure context, keeps the failed round out of rounds.jsonl and cleans the temp root", { timeout: 20_000 }, async t => {
  const { dir, out, status } = fixture(t);
  const beforeRoots = tempSoakRoots();
  const fakeDist = writeFakeDist(dir, dist, "true");
  const error = await runSoak("smoke", out, fakeDist).then(() => assert.fail("expected rejection"), (err: any) => err);
  assert.match(error.message, /^PA connection interrupted/);
  assert.equal(error.code, "ECONNRESET");
  const current = status();
  assert.equal(current.status, "failed");
  assert.equal(current.qualified72h, false);
  assert.equal(current.rounds, 0);
  assert.equal(current.failedRound, 1);
  assert.equal(current.failedPhase, "anchor");
  assert.equal(current.failedOp, "capabilities");
  assert.equal(current.errorCode, "PA_CONNECTION_INTERRUPTED");
  assert.equal(current.errorCause, "ECONNRESET");
  assert.equal(current.failedAttempt, 3);
  assert.match(current.error, /^PA connection interrupted/);
  assert.equal(fs.existsSync(path.join(out, "rounds.jsonl")), false);
  const failures = fs.readFileSync(path.join(out, "failures.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(failures.length, 1);
  assert.equal(failures[0].round, 1);
  assert.equal(failures[0].phase, "anchor");
  assert.equal(failures[0].op, "capabilities");
  assert.equal(failures[0].attempt, 3);
  assert.equal(failures[0].causeCode, "ECONNRESET");
  assert.ok(Number.isFinite(Date.parse(failures[0].at)));
  assert.equal(JSON.stringify(current).includes(dir), false);
  assert.equal(JSON.stringify(failures).includes(dir), false);
  assert.deepEqual([...tempSoakRoots()].filter(name => !beforeRoots.has(name)), []);
});

test("soak appends only completed rounds and records the failing round separately", { timeout: 20_000 }, async t => {
  const { dir, out, status } = fixture(t);
  const beforeRoots = tempSoakRoots();
  const fakeDist = writeFakeDist(dir, dist, 'body.requirementId === "probe-2"');
  const error = await runSoak("smoke", out, fakeDist).then(() => assert.fail("expected rejection"), (err: any) => err);
  assert.match(error.message, /^PA connection interrupted/);
  assert.equal(error.code, "ECONNRESET");
  const current = status();
  assert.equal(current.status, "failed");
  assert.equal(current.qualified72h, false);
  assert.equal(current.rounds, 1);
  assert.equal(current.failedRound, 2);
  assert.equal(current.failedPhase, "before");
  assert.equal(current.failedOp, "get");
  assert.equal(current.errorCode, "PA_CONNECTION_INTERRUPTED");
  assert.equal(current.errorCause, "ECONNRESET");
  assert.equal(current.failedAttempt, 3);
  const rounds = fs.readFileSync(path.join(out, "rounds.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(rounds.length, 1);
  assert.equal(rounds[0].round, 1);
  const failures = fs.readFileSync(path.join(out, "failures.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(failures.length, 1);
  assert.equal(failures[0].round, 2);
  assert.equal(failures[0].phase, "before");
  assert.equal(failures[0].op, "get");
  assert.equal(failures[0].attempt, 3);
  assert.equal(failures[0].causeCode, "ECONNRESET");
  assert.ok(Number.isFinite(Date.parse(failures[0].at)));
  assert.deepEqual([...tempSoakRoots()].filter(name => !beforeRoots.has(name)), []);
});

test("soak sanitizes backtick POSIX paths and UNC paths in failure messages", async t => {
  const { dir, out, status } = fixture(t);
  const fakeDist = path.join(dir, "sanitize-dist");
  fs.mkdirSync(path.join(fakeDist, "src", "engine"), { recursive: true });
  fs.mkdirSync(path.join(fakeDist, "src", "pa"), { recursive: true });
  fs.writeFileSync(path.join(fakeDist, "package.json"), JSON.stringify({ type: "module" }));
  fs.writeFileSync(path.join(fakeDist, "src", "engine", "gate.js"),
    `export { writeJsonAtomic } from ${JSON.stringify(dist + "src/engine/gate.js")};\n`);
  fs.writeFileSync(path.join(fakeDist, "src", "pa", "client.js"),
    `export { createPaClient } from ${JSON.stringify(dist + "src/pa/client.js")};\n`);
  fs.writeFileSync(path.join(fakeDist, "src", "pa", "ledger.js"),
    `export { PaLedger } from ${JSON.stringify(dist + "src/pa/ledger.js")};\n`);
  fs.writeFileSync(path.join(fakeDist, "src", "pa", "protocol.js"),
    `export * from ${JSON.stringify(dist + "src/pa/protocol.js")};\n`);
  const message = "cannot open `/tmp/private-dir/leak.txt` or " + "\\\\server\\share\\leak2.txt";
  fs.writeFileSync(path.join(fakeDist, "src", "pa", "http.js"),
    `export async function startPaServer() { throw new Error(${JSON.stringify(message)}); }\n`);
  await assert.rejects(runSoak("smoke", out, pathToFileURL(fakeDist + path.sep).href), /private-dir/);
  const current = status();
  assert.equal(current.status, "failed");
  assert.equal(current.qualified72h, false);
  assert.match(current.error, /`\[path\]\/leak\.txt`/);
  assert.match(current.error, /\[path\]\/leak2\.txt/);
  assert.equal(current.error.includes("private-dir"), false);
  assert.equal(current.error.includes("server"), false);
  assert.equal(current.error.includes("share"), false);
});

test("fetch-forbidden port detection covers every bad port in the local dynamic range", () => {
  const dynamicBadPorts = [
    1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000,
    6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
  ];
  assert.equal(dynamicBadPorts.length, 19);
  for (const port of dynamicBadPorts) assert.equal(isFetchForbiddenPort(port), true, `expected ${port} forbidden`);
  assert.equal(isFetchForbiddenPort(1), true);
  for (const port of [80, 443, 1024, 3000, 8080, 15000, 49152, 65535]) {
    assert.equal(isFetchForbiddenPort(port), false, `expected ${port} allowed`);
  }
});

test("auto port selection closes rejected listeners and fails closed after the attempt limit", async () => {
  const opened: number[] = [];
  const closed: number[] = [];
  const scripted = [1719, 10080, 8080];
  const chosen = await chooseSafeAutoPort(async () => {
    const port = scripted.shift()!;
    opened.push(port);
    return { port, close: async () => { closed.push(port); } };
  }, 5);
  assert.equal(chosen.port, 8080);
  assert.deepEqual(opened, [1719, 10080, 8080]);
  assert.deepEqual(closed, [1719, 10080]);
  await chosen.close();

  const exhaustedClosed: number[] = [];
  let calls = 0;
  await assert.rejects(chooseSafeAutoPort(async () => {
    calls++;
    return { port: 1719, close: async () => { exhaustedClosed.push(1719); } };
  }, 3), /Unable to select a fetch-safe PA port after 3 attempts/);
  assert.equal(calls, 3);
  assert.deepEqual(exhaustedClosed, [1719, 1719, 1719]);
  assert.equal(AUTO_PORT_MAX_ATTEMPTS, 20);
});

test("startPaServer auto selection avoids fetch-forbidden ports and preserves explicit ports", async () => {
  for (let i = 0; i < 5; i++) {
    const server = await startPaServer({ grants: () => [], handle: () => ({}) });
    try {
      const port = Number(new URL(server.url).port);
      assert.ok(Number.isInteger(port) && port > 0);
      assert.equal(isFetchForbiddenPort(port), false);
    } finally {
      await server.close();
    }
  }

  const probe = await startPaServer({ grants: () => [], handle: () => ({}) });
  const explicitPort = Number(new URL(probe.url).port);
  await probe.close();
  const explicit = await startPaServer({ port: explicitPort, grants: () => [], handle: () => ({}) });
  try {
    assert.equal(new URL(explicit.url).port, String(explicitPort));
  } finally {
    await explicit.close();
  }

  let boundBadPort: number | undefined;
  for (const port of [1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000,
    6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]) {
    try {
      const server = await startPaServer({ port, grants: () => [], handle: () => ({}) });
      try {
        assert.equal(new URL(server.url).port, String(port));
        assert.equal(isFetchForbiddenPort(port), true);
        boundBadPort = port;
      } finally {
        await server.close();
      }
      break;
    } catch (error) {
      if ((error as { code?: string }).code !== "EADDRINUSE") throw error;
    }
  }
  assert.notEqual(boundBadPort, undefined, "expected a bindable forbidden port for the explicit-port check");
});

test("stalls, wall clock jumps, suspension and skipped samples cannot count as continuous observation", () => {
  const start = { wall: 100, steady: 100 };
  assert.equal(checkedGap(start, { wall: 60_100, steady: 60_099 }), 60_000);
  for (const [wall, steady] of [[100, 101], [101, 100], [99, 102], [100_000, 60_100], [60_100, 100_000]]) {
    assert.throws(() => checkedGap(start, { wall, steady }), /clock|gap/);
  }
});

function writeSyntheticRun(
  out: string,
  statusPatch: Record<string, unknown>,
  rows: Array<Record<string, unknown>>,
) {
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "status.json"), JSON.stringify(statusPatch, null, 2));
  fs.writeFileSync(
    path.join(out, "rounds.jsonl"),
    rows.map(r => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""),
  );
}

function makeSyntheticRow(round: number, atMs: number, gapMs: number, digest = "a".repeat(64)) {
  return {
    round,
    at: new Date(atMs).toISOString(),
    gapMs,
    durationMs: 120,
    anchor: { status: "running", seq: 2, owner: "original-owner", digest },
    requirementId: `probe-${round}`,
    owner: "first",
    attemptsBeforeReplay: 1,
    before: "cancel_requested",
    after: "cancel_requested",
    redelivered: false,
    exception: "needs_reconciliation",
    sequences: [2, 3, 4],
    revokedStatus: 401,
  };
}

test("CLI smoke and read-only summary verify smoke evidence without certifying 72h or mutating files", { timeout: 45_000 }, t => {
  const { out } = fixture(t);
  const rawSmoke = execFileSync(process.execPath, [scriptPath, "--mode", "smoke", "--out", out], {
    encoding: "utf8",
    windowsHide: true,
  });
  const report = JSON.parse(rawSmoke);
  assert.equal(report.mode, "smoke");
  assert.equal(report.status, "passed");
  assert.equal(report.qualified72h, false);
  assert.ok(report.rounds >= 2);
  assert.ok(report.observedMs >= 1000);
  assert.equal(typeof report.firstRoundAt, "string");
  assert.equal(typeof report.lastRoundAt, "string");

  const statusBefore = fs.readFileSync(path.join(out, "status.json"), "utf8");
  const roundsBefore = fs.readFileSync(path.join(out, "rounds.jsonl"), "utf8");

  const rawSummary = execFileSync(process.execPath, [scriptPath, "--mode", "summary", "--in", out], {
    encoding: "utf8",
    windowsHide: true,
  });
  const summary = JSON.parse(rawSummary);
  assert.equal(summary.schemaVersion, "pa-soak-summary/v1");
  assert.equal(summary.readOnly, true);
  assert.equal(summary.mode, "smoke");
  assert.equal(summary.status, "passed");
  assert.equal(summary.qualified72h, false);
  assert.equal(summary.warmupRounds, 1);
  assert.equal(summary.samples, report.rounds);
  assert.equal(summary.effectiveSamples, report.rounds - 1);
  assert.ok(summary.effectiveObservedMs >= 1000);
  assert.ok(summary.largestGapMs <= MAX_GAP_MS);
  assert.equal(summary.gapViolationCount, 0);
  assert.equal(summary.anchorConsistent, true);
  assert.equal(summary.invariantsPassed, true);
  assert.deepEqual(summary.violations, []);
  assert.equal(rawSummary.includes(out), false, "summary must not echo raw local filesystem paths");

  assert.equal(fs.readFileSync(path.join(out, "status.json"), "utf8"), statusBefore);
  assert.equal(fs.readFileSync(path.join(out, "rounds.jsonl"), "utf8"), roundsBefore);

  assert.throws(
    () => execFileSync(process.execPath, [scriptPath, "--mode", "summary", "--in", out, "--out", out + "-copy"], {
      stdio: "pipe",
      windowsHide: true,
    }),
  );
});

test("summarizeSoak certifies a complete 72h synthetic soak fixture and excludes warmup round", t => {
  const { out } = fixture(t);
  const startMs = Date.parse("2026-12-01T00:00:00.000Z");
  const intervals = SOAK_TARGET_MS / SOAK_INTERVAL_MS; // 4320 intervals -> 4321 rounds
  const rows: Array<Record<string, unknown>> = [];
  for (let i = 0; i <= intervals; i++) {
    rows.push(makeSyntheticRow(i + 1, startMs + i * SOAK_INTERVAL_MS, i === 0 ? 0 : SOAK_INTERVAL_MS));
  }
  const endMs = startMs + SOAK_TARGET_MS;
  writeSyntheticRun(
    out,
    {
      mode: "soak",
      status: "passed",
      scope: "synthetic-loopback",
      pid: 4242,
      startedAt: new Date(startMs - 500).toISOString(),
      updatedAt: new Date(endMs + 100).toISOString(),
      firstRoundAt: new Date(startMs).toISOString(),
      lastRoundAt: new Date(endMs).toISOString(),
      targetMs: SOAK_TARGET_MS,
      intervalMs: SOAK_INTERVAL_MS,
      maxGapMs: MAX_GAP_MS,
      roundTimeoutMs: ROUND_TIMEOUT_MS,
      rounds: rows.length,
      largestGapMs: SOAK_INTERVAL_MS,
      lastRoundMs: 120,
      observedMs: SOAK_TARGET_MS,
      elapsedMs: SOAK_TARGET_MS + 600,
      qualified72h: true,
    },
    rows,
  );

  const summary = summarizeSoak(out, { nowMs: endMs + 1000 });
  assert.equal(summary.status, "passed");
  assert.equal(summary.qualified72h, true);
  assert.equal(summary.warmupRounds, 1);
  assert.equal(summary.samples, intervals + 1);
  assert.equal(summary.effectiveSamples, intervals);
  assert.equal(summary.roundsWallSpanMs, SOAK_TARGET_MS);
  assert.equal(summary.effectiveObservedMs, SOAK_TARGET_MS);
  assert.equal(summary.largestGapMs, SOAK_INTERVAL_MS);
  assert.equal(summary.gapViolationCount, 0);
  assert.equal(summary.anchorConsistent, true);
  assert.equal(summary.invariantsPassed, true);
  assert.deepEqual(summary.violations, []);
});

test("summarizeSoak rejects tampered smoke, interrupted runs, gaps, clock rollbacks, and anchor drift", t => {
  const baseMs = Date.parse("2026-12-01T00:00:00.000Z");

  // 1. Tampered smoke claiming qualified72h=true
  {
    const { out } = fixture(t);
    const rows = [makeSyntheticRow(1, baseMs, 0), makeSyntheticRow(2, baseMs + 1200, 1200)];
    writeSyntheticRun(
      out,
      {
        mode: "smoke", status: "passed", scope: "synthetic-loopback",
        startedAt: new Date(baseMs).toISOString(), updatedAt: new Date(baseMs + 1300).toISOString(),
        targetMs: 1000, intervalMs: 1000, maxGapMs: MAX_GAP_MS, roundTimeoutMs: ROUND_TIMEOUT_MS,
        rounds: 2, largestGapMs: 1200, lastRoundMs: 120, observedMs: 1200, qualified72h: true,
      },
      rows,
    );
    const summary = summarizeSoak(out, { nowMs: baseMs + 2000 });
    assert.equal(summary.status, "invalid");
    assert.equal(summary.qualified72h, false);
    assert.ok(summary.violations.includes("smoke_cannot_qualify_72h"));
  }

  // 2. Interrupted soak (status=running and stale updatedAt > 90s)
  {
    const { out } = fixture(t);
    const rows = [makeSyntheticRow(1, baseMs, 0), makeSyntheticRow(2, baseMs + 60_000, 60_000)];
    writeSyntheticRun(
      out,
      {
        mode: "soak", status: "running", scope: "synthetic-loopback",
        startedAt: new Date(baseMs).toISOString(), updatedAt: new Date(baseMs + 60_000).toISOString(),
        targetMs: SOAK_TARGET_MS, intervalMs: SOAK_INTERVAL_MS, maxGapMs: MAX_GAP_MS, roundTimeoutMs: ROUND_TIMEOUT_MS,
        rounds: 2, largestGapMs: 60_000, lastRoundMs: 120, observedMs: 60_000, qualified72h: false,
      },
      rows,
    );
    const staleSummary = summarizeSoak(out, { nowMs: baseMs + 60_000 + MAX_GAP_MS + 1000 });
    assert.equal(staleSummary.status, "interrupted");
    assert.equal(staleSummary.qualified72h, false);
    assert.ok(staleSummary.violations.includes("run_interrupted_stale"));

    const activeSummary = summarizeSoak(out, { nowMs: baseMs + 60_000 + 5000 });
    assert.equal(activeSummary.status, "running");
    assert.equal(activeSummary.qualified72h, false);
    assert.ok(activeSummary.violations.includes("run_in_progress"));
  }

  // 3. Stitched gap (> 90s), spoofed observedMs, and anchor drift
  {
    const { out } = fixture(t);
    const rows = [
      makeSyntheticRow(1, baseMs, 0, "a".repeat(64)),
      makeSyntheticRow(2, baseMs + 95_000, 95_000, "b".repeat(64)),
    ];
    writeSyntheticRun(
      out,
      {
        mode: "soak", status: "passed", scope: "synthetic-loopback",
        startedAt: new Date(baseMs).toISOString(), updatedAt: new Date(baseMs + 95_000).toISOString(),
        targetMs: SOAK_TARGET_MS, intervalMs: SOAK_INTERVAL_MS, maxGapMs: MAX_GAP_MS, roundTimeoutMs: ROUND_TIMEOUT_MS,
        rounds: 2, largestGapMs: 60_000, lastRoundMs: 120, observedMs: SOAK_TARGET_MS, qualified72h: true,
      },
      rows,
    );
    const summary = summarizeSoak(out, { nowMs: baseMs + 100_000 });
    assert.equal(summary.status, "invalid");
    assert.equal(summary.qualified72h, false);
    assert.equal(summary.anchorConsistent, false);
    assert.ok(summary.gapViolationCount >= 1);
    assert.ok(summary.violations.includes("wall_gap_exceeded"));
    assert.ok(summary.violations.includes("anchor_drift"));
    assert.ok(summary.violations.includes("soak_duration_not_met"));
  }

  // 4. Clock rollback and missing directory
  {
    const { out } = fixture(t);
    const rows = [
      makeSyntheticRow(1, baseMs + 10_000, 0),
      makeSyntheticRow(2, baseMs + 5_000, 1000),
    ];
    writeSyntheticRun(
      out,
      {
        mode: "smoke", status: "passed", scope: "synthetic-loopback",
        startedAt: new Date(baseMs).toISOString(), updatedAt: new Date(baseMs + 10_000).toISOString(),
        targetMs: 1000, intervalMs: 1000, maxGapMs: MAX_GAP_MS, roundTimeoutMs: ROUND_TIMEOUT_MS,
        rounds: 2, largestGapMs: 1000, lastRoundMs: 120, observedMs: 1000, qualified72h: false,
      },
      rows,
    );
    const summary = summarizeSoak(out, { nowMs: baseMs + 20_000 });
    assert.equal(summary.status, "invalid");
    assert.equal(summary.qualified72h, false);
    assert.ok(summary.violations.includes("clock_non_monotonic"));
    assert.throws(() => summarizeSoak(path.join(out, "does-not-exist")), /does not exist/);
  }
});
