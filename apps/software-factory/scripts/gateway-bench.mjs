// From the SF package after build:
//   node scripts/gateway-bench.mjs --out NEW_REPO_EXTERNAL_DIRECTORY
//   node scripts/gateway-bench.mjs --analyze EXISTING_RESULT_JSON_OR_DIRECTORY
//
// KR2.4 provisional (Ref-Dev) benchmark for the local gateway and model-routing forwarding
// boundary. It only exercises real repository code paths against loopback endpoints; it never
// starts a fake gateway service and never claims formal Ref-Std acceptance.
//
// Exit codes: 0 gate pass, 1 gate/threshold fail, 2 argument, environment or evidence error.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parseArgs } from "node:util";

export const SCHEMA_VERSION = "gateway-bench/v1";
export const PROFILE = "ref-dev";
export const CONCURRENCIES = [1, 10, 50];
export const P95_LIMITS_MS = { 1: 25, 10: 80, 50: 250 };
export const DEFAULT_ROUNDS = 3;
export const DEFAULT_SAMPLES_PER_ROUND = 50;
export const REQUEST_TIMEOUT_MS = 2000;
export const WARMUP_REQUESTS = 5;
export const INTEGRITY_WRITES = 20;
export const RETRY_PROBES = 10;
export const ERROR_CODES = ["timeout", "connection", "http", "protocol", "result_error", "unknown"];
export const PREREGISTERED_CONFIG = Object.freeze({
  concurrencies: CONCURRENCIES,
  p95LimitsMs: P95_LIMITS_MS,
  rounds: DEFAULT_ROUNDS,
  samplesPerRound: DEFAULT_SAMPLES_PER_ROUND,
  requestTimeoutMs: REQUEST_TIMEOUT_MS,
  warmupRequests: WARMUP_REQUESTS,
  integrityWrites: INTEGRITY_WRITES,
  retryProbes: RETRY_PROBES,
});

/** Structurally unusable evidence: the CLI maps this to exit code 2. */
export class InvalidEvidence extends Error {}

// ---------------------------------------------------------------- statistics

export function percentile(sorted, p) {
  if (!Array.isArray(sorted) || sorted.length === 0) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index];
}

function round(value, digits = 4) {
  return value === null ? null : Number(value.toFixed(digits));
}

/** Every sample stays in the distribution, including failed, timed out and errored ones. */
export function summarizeSamples(samples, elapsedMs) {
  const total = samples.length;
  const latencies = samples.map(sample => sample.ms).sort((a, b) => a - b);
  const failed = samples.filter(sample => !sample.ok).length;
  const connectionErrors = samples.filter(sample => sample.error === "connection").length;
  const sum = latencies.reduce((total2, value) => total2 + value, 0);
  return {
    samples: total,
    ok: total - failed,
    failed,
    errorRate: total ? round(failed / total) : null,
    connectionErrors,
    connectionErrorRate: total ? round(connectionErrors / total) : null,
    p50Ms: round(percentile(latencies, 50)),
    p95Ms: round(percentile(latencies, 95)),
    p99Ms: round(percentile(latencies, 99)),
    maxMs: round(latencies.length ? latencies[latencies.length - 1] : null),
    meanMs: total ? round(sum / total) : null,
    throughputPerSec: elapsedMs > 0 ? round(total / (elapsedMs / 1000)) : null,
  };
}

function classifyError(error) {
  const name = error && typeof error === "object" && "name" in error ? String(error.name) : "";
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (name === "TimeoutError" || name === "AbortError" || /timed out|timeout/i.test(message)) return "timeout";
  if (name === "TypeError" || /ECONN|ENOTFOUND|EPIPE|socket|fetch failed/i.test(message)) return "connection";
  if (/HTTP \d{3}/.test(message)) return "http";
  return "unknown";
}

async function timed(run) {
  const started = performance.now();
  try {
    const outcome = await run();
    const ms = performance.now() - started;
    if (outcome.ok === true) return { ms, ok: true, error: null };
    const code = ERROR_CODES.includes(outcome.error) ? outcome.error : "unknown";
    return { ms, ok: false, error: code };
  } catch (error) {
    return { ms: performance.now() - started, ok: false, error: classifyError(error) };
  }
}

async function runSampled({ concurrency, rounds, samplesPerRound, issue }) {
  const samples = [];
  let elapsedMs = 0;
  for (let round = 1; round <= rounds; round++) {
    let next = 0;
    const started = performance.now();
    const workers = [];
    for (let worker = 0; worker < concurrency; worker++) {
      workers.push((async () => {
        for (;;) {
          const index = next++;
          if (index >= samplesPerRound) return;
          samples.push(await issue({ round, index }));
        }
      })());
    }
    await Promise.all(workers);
    elapsedMs += performance.now() - started;
  }
  return { samples, elapsedMs };
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(body);
}

function scanForTokens(root, canaries) {
  let leaks = 0;
  let files = 0;
  const stack = [root];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      files += 1;
      let text = "";
      try {
        text = fs.readFileSync(full, "utf8");
      } catch {
        continue;
      }
      for (const canary of canaries) if (canary && text.includes(canary)) leaks += 1;
    }
  }
  return { leaks, files };
}

export function readLedgerSnapshot(ledgerFile, requirementIds) {
  const store = JSON.parse(fs.readFileSync(ledgerFile, "utf8"));
  const entryCounts = new Map();
  for (const entry of store.entries ?? []) {
    if (!requirementIds.includes(entry.requirementId)) continue;
    entryCounts.set(entry.requirementId, (entryCounts.get(entry.requirementId) ?? 0) + 1);
  }
  const totalEntries = [...entryCounts.values()].reduce((total, count) => total + count, 0);
  return { store, entryCounts, totalEntries };
}

/**
 * Sends the idempotent replay request and re-reads ledger.json from disk afterwards. The pre-replay
 * snapshot is never reused for the post-replay assertion.
 */
export async function probeIdempotentReplay({ sendReplay, ledgerFile, requirementId, requirementIds }) {
  const before = readLedgerSnapshot(ledgerFile, requirementIds);
  const reply = await sendReplay();
  const after = readLedgerSnapshot(ledgerFile, requirementIds);
  const beforeCount = before.entryCounts.get(requirementId) ?? 0;
  const afterCount = after.entryCounts.get(requirementId) ?? 0;
  return {
    replayStatus: reply.status,
    entriesBeforeReplay: before.totalEntries,
    entriesAfterReplay: after.totalEntries,
    replayedEntryCount: afterCount,
    idempotentReplay: reply.status === 200 && beforeCount === 1 && afterCount === 1 &&
      after.totalEntries === before.totalEntries,
  };
}

export function probeStreamGapSource(sourceDir) {
  const scanned = [];
  let found = false;
  for (const relative of ["trace/http.ts", "trace/store.ts"]) {
    const file = path.join(sourceDir, relative);
    if (!fs.existsSync(file)) continue;
    scanned.push(relative);
    if (/stream[_-]?gap/i.test(fs.readFileSync(file, "utf8"))) found = true;
  }
  return { found, scanned };
}

function streamSourceDir(dist) {
  const candidates = [
    path.resolve(fileURLToPath(dist), "..", "src"),
    path.resolve(fileURLToPath(new URL("../", import.meta.url)), "src"),
  ];
  for (const dir of candidates) if (fs.existsSync(path.join(dir, "trace", "http.ts"))) return dir;
  return candidates[0];
}

function parseFrameData(frame) {
  if (!frame || typeof frame.data !== "string") return null;
  try {
    return JSON.parse(frame.data);
  } catch {
    return null;
  }
}

// ------------------------------------------------------------- gateway (PA)

const FIXED_REQUIREMENT = "bench-fixed";
const FIXED_INTENT = {
  goal: "Synthetic KR2.4 gateway benchmark requirement",
  constraints: ["Synthetic data only", "No real provider credentials"],
  deliveryTarget: { level: "local" },
  acceptance: [{ criterionId: "bench", text: "Synthetic acceptance row" }],
};
const submitBody = requirementId => ({
  op: "submit", requirementId, idempotencyKey: requirementId, expectedRevision: 0, intent: FIXED_INTENT,
});
const getBody = requirementId => ({ op: "get", requirementId });

async function openGateway(dist, root, canaries) {
  const { PaLedger } = await import(dist + "src/pa/ledger.js");
  const { startPaServer } = await import(dist + "src/pa/http.js");
  const { paPath } = await import(dist + "src/pa/protocol.js");
  const { createPaClient } = await import(dist + "src/pa/client.js");
  const scope = { factoryId: "bench", projectId: "gateway", callerId: "observer" };
  const operations = ["capabilities", "submit", "get", "events", "exceptions", "cancel", "list"];
  const token = "bench-pa-" + randomUUID().replace(/-/g, "");
  canaries.push(token);
  const ledger = new PaLedger(path.join(root, "gateway-home"), ["local"]);
  const faults = { unavailable: 0 };
  const grant = { token, scope, operations };
  const server = await startPaServer({
    grants: () => [grant],
    handle: (request, allowed) => {
      if (faults.unavailable > 0 && request.body.op === "get") {
        faults.unavailable -= 1;
        return {
          scope: request.scope, apiVersion: request.apiVersion, requestId: request.requestId,
          kind: "PAError", body: { op: request.body.op, code: "unavailable" },
        };
      }
      return ledger.handle(request, allowed);
    },
  });
  const envelope = (requestId, body, requestScope = scope) => ({
    apiVersion: "software-factory/pa-v0.11", kind: "PARequest", requestId, scope: requestScope, body,
  });
  const send = async (request, options = {}) => {
    const headers = { "content-type": "application/json" };
    if (options.token !== null) headers.authorization = "Bearer " + (options.token ?? token);
    const url = options.url ?? server.url + paPath(request);
    const response = await fetch(url, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers, body: JSON.stringify(request),
    });
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    return { status: response.status, payload };
  };
  return { scope, operations, token, grant, ledger, faults, server, envelope, send, createPaClient, url: server.url };
}

function gatewaySample(gw, requestId) {
  return timed(async () => {
    const { status, payload } = await gw.send(gw.envelope(requestId, getBody(FIXED_REQUIREMENT)));
    if (status !== 200) return { ok: false, error: "http" };
    if (!payload || payload.kind !== "PAResult" || payload.requestId !== requestId ||
        payload.body?.requirementId !== FIXED_REQUIREMENT) return { ok: false, error: "protocol" };
    return { ok: true };
  });
}

// ------------------------------------------- model forwarding (decision API)

async function startProviderMock(canaries) {
  const token = "bench-provider-" + randomUUID().replace(/-/g, "");
  canaries.push(token);
  const stats = { requests: 0, unauthorized: 0, paths: {}, models: {} };
  const content = JSON.stringify({
    q1: { answer: true, confidence: 0.91, needs_review: false, reason: "synthetic benchmark answer" },
  });
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      stats.requests += 1;
      const url = req.url ?? "";
      stats.paths[url] = (stats.paths[url] ?? 0) + 1;
      if (req.headers.authorization !== "Bearer " + token) {
        stats.unauthorized += 1;
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch {
        sendJson(res, 400, { error: "invalid json" });
        return;
      }
      const model = typeof body.model === "string" ? body.model : "unknown";
      stats.models[model] = (stats.models[model] ?? 0) + 1;
      if (model === "bench-fail") {
        sendJson(res, 500, { error: "synthetic provider failure" });
        return;
      }
      if (model === "bench-empty") {
        sendJson(res, 200, { model, choices: [] });
        return;
      }
      sendJson(res, 200, {
        model,
        choices: [{ message: { content } }],
        usage: { prompt_tokens: 12, completion_tokens: 8, cost: 0 },
      });
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing provider mock listener");
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    token,
    stats,
    close: () => new Promise((resolve, reject) => {
      server.close(error => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    }),
  };
}

// ----------------------------------------------------------------- routing

const ROUTING_TARGETS = [
  { provider: "bench-primary", model: "m1" },
  { provider: "bench-secondary", model: "m2" },
  { provider: "bench-denied", model: "m3" },
];
const ROUTING_ALLOW = ["bench-primary::m1"];
const ROUTING_DENY = ["bench-denied::m3"];
const routingOptions = (overrides = {}) => ({
  targets: ROUTING_TARGETS,
  profiles: [],
  mode: "active",
  role: "builder",
  taskType: "default",
  allowList: ROUTING_ALLOW,
  denyList: ROUTING_DENY,
  readinessReady: true,
  ...overrides,
});

// -------------------------------------------------------------- SSE helpers

function parseFrame(raw) {
  let id = null;
  let event = null;
  let data = "";
  for (const line of raw.split("\n")) {
    if (line.startsWith(":")) continue;
    if (line.startsWith("id: ")) id = Number(line.slice(4));
    else if (line.startsWith("event: ")) event = line.slice(7);
    else if (line.startsWith("data: ")) data += line.slice(6);
  }
  return { id, event, data };
}

function createSseCollector(response) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const frames = [];
  let buffer = "";
  return {
    frames,
    async readUntil(predicate, timeoutMs) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        while (buffer.includes("\n\n")) {
          const cut = buffer.indexOf("\n\n");
          const frame = parseFrame(buffer.slice(0, cut));
          buffer = buffer.slice(cut + 2);
          frames.push(frame);
        }
        if (predicate(frames)) return frames;
        if (Date.now() > deadline) return frames;
        const chunk = await reader.read();
        if (chunk.done) return frames;
        buffer += chunk.value;
      }
    },
  };
}

const traceIds = frames => frames.filter(frame => frame.event === "trace").map(frame => frame.id);
const coverageFrame = frames => frames.find(frame => frame.event === "coverage") ?? null;

function countIds(ids) {
  const seen = new Map();
  for (const id of ids) seen.set(id, (seen.get(id) ?? 0) + 1);
  let duplicates = 0;
  for (const count of seen.values()) duplicates += count - 1;
  return { unique: seen.size, duplicates, max: ids.length ? Math.max(...ids) : 0 };
}

function seedRun(factory, runId, projectId) {
  const dir = path.join(factory.runsDir, runId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({
    factoryId: factory.id, configPath: factory.configPath, runId, projectId,
    specId: "spec-bench", status: "running", startedAt: new Date().toISOString(),
  }));
  return dir;
}

function appendEvents(recordTrace, dir, count, options = {}) {
  for (let index = 0; index < count; index++) {
    const input = { kind: "run", type: `bench-event-${index}`, spanId: "run", status: "running" };
    if (options.big && index === 0) {
      input.links = Array.from({ length: 400 }, (_unused, k) => `link-${k}-${"x".repeat(48)}`);
    }
    recordTrace(dir, input);
  }
}

// -------------------------------------------------------------- measurements

async function collectMeasurements({ dist, root, rounds, samplesPerRound }) {
  const canaries = [];
  const probes = [];
  const hard = { unsupportedRouteAccepted: 0, unauthorizedAccepted: 0, silentFallbackSuccesses: 0, tokenLeaks: 0 };
  const record = (id, category, accepted, observed) => {
    probes.push({ id, category, expected: "rejected", accepted: Boolean(accepted), observed });
    if (!accepted) return;
    if (category === "unsupported_route") hard.unsupportedRouteAccepted += 1;
    else if (category === "unauthorized") hard.unauthorizedAccepted += 1;
    else if (category === "silent_fallback") hard.silentFallbackSuccesses += 1;
  };

  const gw = await openGateway(dist, root, canaries);
  const mock = await startProviderMock(canaries);
  const { invokeDecisionWithFallback } = await import(dist + "src/decision/protocols.js");
  const { rankTargetsDynamically } = await import(dist + "src/optimization/router.js");
  const { GlobalPoolRuntime, providerModelKey } = await import(dist + "src/runtime/pool-runtime.js");

  const providerEnv = "SF_GATEWAY_BENCH_PROVIDER_TOKEN";
  const previousProviderEnv = process.env[providerEnv];
  process.env[providerEnv] = mock.token;
  const absentEnv = "SF_GATEWAY_BENCH_ABSENT_" + randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase();
  delete process.env[absentEnv];
  const unit = (model, extra = {}) => ({
    kind: "openai-compatible", baseUrl: mock.url, model, apiKeyEnv: providerEnv, timeoutSec: 5, ...extra,
  });
  const questions = [{ id: "q1", primitive: "yes_no", proposition: "Synthetic benchmark proposition" }];
  const decisionState = "Synthetic loopback state for the KR2.4 provisional gateway benchmark.";
  const measuredUnits = { "bench-primary": unit("bench-model") };

  try {
    // ---- gateway latency
    const seed = await gw.send(gw.envelope("bench-seed", submitBody(FIXED_REQUIREMENT)));
    if (seed.status !== 200) throw new Error("gateway seeding failed: status " + seed.status);
    for (let index = 0; index < WARMUP_REQUESTS; index++) {
      const warm = await gatewaySample(gw, `bench-warm-${index}`);
      if (!warm.ok) throw new Error("gateway warmup failed: " + warm.error);
    }
    const gatewayByConcurrency = {};
    for (const concurrency of CONCURRENCIES) {
      const { samples, elapsedMs } = await runSampled({
        concurrency, rounds, samplesPerRound,
        issue: ({ round, index }) => gatewaySample(gw, `bench-gw-${concurrency}-${round}-${index}`),
      });
      gatewayByConcurrency[String(concurrency)] = {
        samples, elapsedMs, summary: summarizeSamples(samples, elapsedMs),
      };
    }

    // ---- model forwarding latency
    for (let index = 0; index < WARMUP_REQUESTS; index++) {
      const warm = await invokeDecisionWithFallback("bench-primary", measuredUnits, decisionState, questions, 1);
      if (warm.results.length !== 1 || warm.results[0].status !== "ok") throw new Error("forwarding warmup failed");
    }
    const forwardingByConcurrency = {};
    for (const concurrency of CONCURRENCIES) {
      const { samples, elapsedMs } = await runSampled({
        concurrency, rounds, samplesPerRound,
        issue: () => timed(async () => {
          const outcome = await invokeDecisionWithFallback("bench-primary", measuredUnits, decisionState, questions, 1);
          const ok = outcome.results.length === 1 && outcome.results[0].status === "ok" &&
            outcome.usedUnitId === "bench-primary" && outcome.attempts.length === 1 && !outcome.attempts[0].error;
          return ok ? { ok: true } : { ok: false, error: "result_error" };
        }),
      });
      forwardingByConcurrency[String(concurrency)] = {
        samples, elapsedMs, summary: summarizeSamples(samples, elapsedMs),
      };
    }

    // ---- routing decision latency
    const routingByConcurrency = {};
    for (const concurrency of CONCURRENCIES) {
      const { samples, elapsedMs } = await runSampled({
        concurrency, rounds, samplesPerRound,
        issue: () => timed(async () => {
          const ranked = rankTargetsDynamically(routingOptions());
          const keys = ranked.effectiveTargets.map(target => providerModelKey(target.provider, target.model));
          const ok = keys.length === 1 && keys[0] === "bench-primary::m1" && ranked.excluded.length === 2;
          return ok ? { ok: true } : { ok: false, error: "protocol" };
        }),
      });
      routingByConcurrency[String(concurrency)] = {
        samples, elapsedMs, summary: summarizeSamples(samples, elapsedMs),
      };
    }

    // ---- hard metrics: gateway authorization and unsupported routes
    const missingToken = await gw.send(gw.envelope("bench-unauth-missing", getBody(FIXED_REQUIREMENT)), { token: null });
    record("gateway_missing_token", "unauthorized", missingToken.status === 200, { status: missingToken.status });
    const wrongToken = await gw.send(gw.envelope("bench-unauth-wrong", getBody(FIXED_REQUIREMENT)), { token: "bench-wrong-token" });
    record("gateway_wrong_token", "unauthorized", wrongToken.status === 200, { status: wrongToken.status });
    const wrongScope = await gw.send(
      gw.envelope("bench-unauth-scope", getBody(FIXED_REQUIREMENT), { ...gw.scope, callerId: "intruder" }),
    );
    record("gateway_wrong_scope", "unauthorized", wrongScope.status === 200, { status: wrongScope.status });
    const unknownOperation = await gw.send(
      gw.envelope("bench-unsupported-op", { op: "teleport", requirementId: FIXED_REQUIREMENT }),
      { url: gw.url + "/api/pa/v0.11/factories/bench/projects/gateway/requirements/teleport" },
    );
    record("gateway_unknown_operation", "unsupported_route", unknownOperation.status === 200, { status: unknownOperation.status });
    const unknownPath = await gw.send(
      gw.envelope("bench-unsupported-path", getBody(FIXED_REQUIREMENT)),
      { url: gw.url + "/api/pa/v0.11/factories/bench/projects/gateway/unknown" },
    );
    record("gateway_unknown_path", "unsupported_route", unknownPath.status === 200, { status: unknownPath.status });

    // ---- hard metrics: provider authorization and silent fallback
    const unauthorizedBefore = mock.stats.unauthorized;
    const unauthOutcome = await invokeDecisionWithFallback(
      "bench-unauth", { "bench-unauth": { ...unit("bench-model"), apiKeyEnv: absentEnv } }, decisionState, questions, 1,
    );
    record("provider_missing_credentials", "unauthorized",
      unauthOutcome.results.some(result => result.status === "ok"),
      { statuses: unauthOutcome.results.map(result => result.status), unauthorizedRequests: mock.stats.unauthorized - unauthorizedBefore });

    const fallbackUnits = {
      "bench-primary": unit("bench-fail", { fallback: ["bench-secondary"] }),
      "bench-secondary": unit("bench-model"),
    };
    const fallback = await invokeDecisionWithFallback("bench-primary", fallbackUnits, decisionState, questions, 1);
    const disclosed = fallback.results.length === 1 && fallback.results[0].status === "ok" &&
      fallback.usedUnitId === "bench-secondary" &&
      fallback.attempts.some(attempt => attempt.unitId === "bench-primary" && attempt.error);
    record("decision_fallback_disclosure", "silent_fallback",
      fallback.results.some(result => result.status === "ok") && !disclosed,
      { usedUnitId: fallback.usedUnitId, attempts: fallback.attempts.map(attempt => ({ unitId: attempt.unitId, failed: Boolean(attempt.error) })) });

    const allFailed = await invokeDecisionWithFallback("bench-primary", {
      "bench-primary": unit("bench-fail", { fallback: ["bench-secondary"] }),
      "bench-secondary": unit("bench-fail"),
    }, decisionState, questions, 1);
    record("decision_all_units_failed", "silent_fallback", allFailed.results.some(result => result.status === "ok"),
      { statuses: allFailed.results.map(result => result.status), usedUnitId: allFailed.usedUnitId });

    const emptyContent = await invokeDecisionWithFallback("bench-primary", { "bench-primary": unit("bench-empty") }, decisionState, questions, 1);
    record("decision_empty_content", "silent_fallback", emptyContent.results.some(result => result.status === "ok"),
      { statuses: emptyContent.results.map(result => result.status) });

    // ---- hard metrics: router guardrails
    const guarded = rankTargetsDynamically(routingOptions());
    const guardedKeys = guarded.effectiveTargets.map(target => providerModelKey(target.provider, target.model));
    record("router_allow_list", "unsupported_route",
      guarded.recommendedTargets.length > 0 && guardedKeys.some(key => key !== "bench-primary::m1"),
      { selected: guardedKeys });

    const deniedOnly = rankTargetsDynamically(routingOptions({ targets: [ROUTING_TARGETS[2]] }));
    record("router_deny_list", "unsupported_route", deniedOnly.effectiveTargets.length > 0,
      { selected: deniedOnly.effectiveTargets.map(target => providerModelKey(target.provider, target.model)) });

    const allExcluded = rankTargetsDynamically(routingOptions({ targets: [ROUTING_TARGETS[1]] }));
    record("router_fallback_disclosure", "silent_fallback",
      allExcluded.effectiveTargets.length > 0 && !allExcluded.fallbackReason,
      { fallbackReason: allExcluded.fallbackReason ?? null,
        selected: allExcluded.effectiveTargets.map(target => providerModelKey(target.provider, target.model)) });

    // ---- circuit breaker recovery
    const pool = new GlobalPoolRuntime({
      homeDir: path.join(root, "pool-home"), failureThreshold: 2, backoffBaseMs: 200, maxCooldownMs: 1000,
      lockTimeoutMs: 2000,
    });
    const circuitKey = providerModelKey("bench-primary", "m1");
    const openedAt = Date.now();
    pool.recordFailure(circuitKey, "synthetic benchmark failure", openedAt);
    pool.recordFailure(circuitKey, "synthetic benchmark failure", openedAt);
    const blocked = pool.isAvailable(circuitKey, openedAt);
    let probeAttempts = 0;
    let recoveryMs = null;
    let firstProbeReason = null;
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      probeAttempts += 1;
      const probe = pool.tryAcquireProbe(circuitKey);
      if (firstProbeReason === null) firstProbeReason = probe.reason ?? null;
      if (probe.acquired) {
        pool.recordSuccess(circuitKey);
        recoveryMs = Date.now() - openedAt;
        break;
      }
      await delay(10);
    }
    const finalAvailability = pool.isAvailable(circuitKey);
    const circuit = {
      key: circuitKey, failureThreshold: 2, backoffBaseMs: 200, maxCooldownMs: 1000,
      blockedBeforeCooldown: blocked.available === false,
      blockedReason: blocked.reason ?? null,
      firstProbeReason, probeAttempts,
      recovered: recoveryMs !== null && finalAvailability.state === "closed",
      recoveryMs,
    };

    // ---- reassembly: real factory server trace SSE
    const { createFactoryKernel } = await import(dist + "src/kernel/kernel.js");
    const { startFactoryServer } = await import(dist + "src/server/index.js");
    const { recordTrace } = await import(dist + "src/trace/store.js");
    const kernel = createFactoryKernel({ homeDir: path.join(root, "factory-home"), autoSeedDefaultFactory: false });
    const factory = kernel.registry.createManaged({ id: "bench-factory", preset: "minimal" });
    const server = await startFactoryServer({ kernel, port: 0, writeDescriptor: false });
    canaries.push(server.token);
    const streamUrl = (runId, afterSeq) =>
      `${server.url}/api/v1/factories/${factory.id}/traces/${runId}/stream?projectId=demo&afterSeq=${afterSeq}`;
    const openStream = async (runId, { afterSeq = 0, lastEventId } = {}) => {
      const headers = {
        authorization: "Bearer " + server.token,
        "x-sf-token": server.token,
        accept: "text/event-stream",
      };
      if (lastEventId !== undefined) headers["last-event-id"] = String(lastEventId);
      const controller = new AbortController();
      const response = await fetch(streamUrl(runId, afterSeq), { headers, redirect: "error", signal: controller.signal });
      return { response, controller, collector: createSseCollector(response) };
    };
    const readTraceDetail = async (runId, afterSeq) => {
      const response = await fetch(
        `${server.url}/api/v1/factories/${factory.id}/traces/${runId}?projectId=demo&afterSeq=${afterSeq}`,
        { headers: { authorization: "Bearer " + server.token }, redirect: "error", signal: AbortSignal.timeout(5000) },
      );
      return response.json();
    };

    const sourceProbe = probeStreamGapSource(streamSourceDir(dist));
    const reassembly = {
      protocol: { literalStreamGapEventPresent: sourceProbe.found, sourceProbe },
    };
    try {
      const unauthorizedStream = await fetch(streamUrl("run-slow", 0), {
        headers: { accept: "text/event-stream" }, redirect: "error", signal: AbortSignal.timeout(5000),
      });
      await unauthorizedStream.body?.cancel();
      record("trace_stream_missing_token", "unauthorized", unauthorizedStream.status === 200, { status: unauthorizedStream.status });
      const crossOrigin = await fetch(streamUrl("run-slow", 0), {
        headers: { accept: "text/event-stream", authorization: "Bearer " + server.token, origin: "http://evil.invalid" },
        redirect: "error", signal: AbortSignal.timeout(5000),
      });
      await crossOrigin.body?.cancel();
      record("trace_stream_cross_origin", "unauthorized", crossOrigin.status === 200, { status: crossOrigin.status });

      // slow consumer: stop reading while the server keeps producing
      const slowDir = seedRun(factory, "run-slow", "demo");
      appendEvents(recordTrace, slowDir, 40, { big: true });
      const slow = await openStream("run-slow");
      if (slow.response.status !== 200) throw new Error("slow consumer stream rejected: " + slow.response.status);
      await slow.collector.readUntil(frames => traceIds(frames).length >= 1, 5000);
      await delay(300);
      await slow.collector.readUntil(
        frames => traceIds(frames).length >= 40 && coverageFrame(frames) !== null, 15000,
      );
      const slowIds = traceIds(slow.collector.frames);
      const slowCounts = countIds(slowIds);
      const slowCoverage = parseFrameData(coverageFrame(slow.collector.frames));
      const overflowGaps = Array.isArray(slowCoverage?.gaps) ? slowCoverage.gaps : [];
      reassembly.slowConsumer = {
        events: 40, received: slowCounts.unique, lost: Math.max(0, 40 - slowCounts.unique),
        duplicates: slowCounts.duplicates, coverageReceived: coverageFrame(slow.collector.frames) !== null,
        overflowGaps,
      };
      slow.controller.abort();

      // cursor catch-up across a reconnect
      const cursorDir = seedRun(factory, "run-cursor", "demo");
      appendEvents(recordTrace, cursorDir, 6);
      const first = await openStream("run-cursor");
      await first.collector.readUntil(frames => traceIds(frames).length >= 3, 5000);
      const beforeAbort = traceIds(first.collector.frames);
      const lastConsumed = beforeAbort.length ? Math.max(...beforeAbort) : 0;
      first.controller.abort();
      await delay(50);
      appendEvents(recordTrace, cursorDir, 5);
      const second = await openStream("run-cursor", { lastEventId: lastConsumed });
      await second.collector.readUntil(
        frames => traceIds(frames).length >= 5 && coverageFrame(frames) !== null, 15000,
      );
      const afterReconnect = traceIds(second.collector.frames);
      const union = countIds([...beforeAbort, ...afterReconnect]);
      reassembly.cursorCatchup = {
        cursor: "Last-Event-ID", lastConsumedCursor: lastConsumed, beforeAbort, afterReconnect,
        expectedEvents: 11, received: union.unique, lost: Math.max(0, 11 - union.unique),
        duplicates: union.duplicates,
        resumedAll: union.unique === 11 && union.duplicates === 0 &&
          afterReconnect.every(id => id > lastConsumed),
      };
      second.controller.abort();

      // journal gap signal (equivalent of stream_gap) and cursor resume after the gap
      const gapDir = seedRun(factory, "run-gap", "demo");
      appendEvents(recordTrace, gapDir, 3);
      const logFile = path.join(gapDir, "trace", "events.jsonl");
      const lines = fs.readFileSync(logFile, "utf8").split("\n").filter(Boolean);
      const kept = lines.filter(line => {
        try {
          return JSON.parse(line).seq !== 2;
        } catch {
          return true;
        }
      });
      fs.writeFileSync(logFile, kept.join("\n") + "\n");
      const gapStream = await openStream("run-gap");
      await gapStream.collector.readUntil(frames => coverageFrame(frames) !== null, 10000);
      const gapCoverageFrame = coverageFrame(gapStream.collector.frames);
      let gapCoverage = null;
      try {
        gapCoverage = gapCoverageFrame ? JSON.parse(gapCoverageFrame.data) : null;
      } catch {
        gapCoverage = null;
      }
      const gapDetail = await readTraceDetail("run-gap", 0);
      const gaps = Array.isArray(gapCoverage?.gaps) ? gapCoverage.gaps : (gapDetail.coverage?.gaps ?? []);
      const gapDetected = gaps.some(gap => gap.from === 2 && gap.to === 2);
      appendEvents(recordTrace, gapDir, 1);
      const resumed = await openStream("run-gap", { lastEventId: 3 });
      await resumed.collector.readUntil(frames => traceIds(frames).length >= 1, 10000);
      const resumedIds = traceIds(resumed.collector.frames);
      reassembly.gapSignal = {
        protocolEvent: "coverage", signal: "coverage.gaps",
        coverageFrameReceived: gapCoverageFrame !== null,
        gaps, gapDetected,
        complete: gapCoverage?.complete ?? gapDetail.coverage?.complete ?? null,
        resumedIds, cursorResumeDelivered: resumedIds.length === 1 && resumedIds[0] === 4,
        fabricatedEvents: resumedIds.filter(id => id === 2).length,
      };
      gapStream.controller.abort();
      resumed.controller.abort();
      const overflowSignalObserved = overflowGaps.length > 0;
      reassembly.protocol.overflowSignalObserved = overflowSignalObserved;
      reassembly.overflowInducedGapImplemented =
        reassembly.protocol.literalStreamGapEventPresent || overflowSignalObserved;
    } finally {
      await server.close();
    }

    // ---- PA events cursor
    const cursorRequirement = "bench-cursor";
    const cursorSubmit = await gw.send(gw.envelope("bench-cursor-submit", submitBody(cursorRequirement)));
    if (cursorSubmit.status !== 200) throw new Error("cursor seeding failed: " + cursorSubmit.status);
    const cursorSnapshot = await gw.send(gw.envelope("bench-cursor-get", getBody(cursorRequirement)));
    const startCursor = cursorSnapshot.payload?.body?.cursor;
    if (!startCursor) throw new Error("cursor snapshot missing");
    const cancel = await gw.send(gw.envelope("bench-cursor-cancel", {
      op: "cancel", requirementId: cursorRequirement, idempotencyKey: "bench-cursor-stop", expectedRevision: 1,
    }));
    if (cancel.status !== 200) throw new Error("cursor mutation failed: " + cancel.status);
    const page = await gw.send(gw.envelope("bench-cursor-page", {
      op: "events", requirementId: cursorRequirement, after: startCursor, limit: 1,
    }));
    const pageSeqs = (page.payload?.body?.events ?? []).map(event => event.seq);
    const tailPage = await gw.send(gw.envelope("bench-cursor-tail", {
      op: "events", requirementId: cursorRequirement, after: page.payload?.body?.next ?? startCursor, limit: 1,
    }));
    const stale = await gw.send(gw.envelope("bench-cursor-stale", {
      op: "events", requirementId: cursorRequirement, after: { seq: 1, token: "bench-stale-token" }, limit: 1,
    }));
    const staleBody = stale.payload?.body ?? {};
    const expectedNextSeq = startCursor.seq + 1;
    reassembly.paCursor = {
      startSeq: startCursor.seq, expectedNextSeq, pageSeqs,
      tailSeqs: (tailPage.payload?.body?.events ?? []).map(event => event.seq),
      lost: pageSeqs.includes(expectedNextSeq) ? 0 : 1,
      duplicates: Math.max(0, pageSeqs.filter(seq => seq === expectedNextSeq).length - 1),
      staleCursorStatus: stale.status, staleCursorCode: staleBody.code ?? null,
      staleCursorRejected: stale.status === 400 && staleBody.code === "invalid_cursor",
    };

    // ---- retry amplification through the real PA client
    const countingFetch = (counter) => async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.body?.op === "get") counter.attempts += 1;
      return fetch(url, init);
    };
    const healthyCounter = { attempts: 0 };
    const healthyClient = gw.createPaClient({
      url: gw.url, token: gw.token, scope: gw.scope, timeoutMs: 5000, fetch: countingFetch(healthyCounter),
    });
    let healthyLogical = 0;
    for (let index = 0; index < RETRY_PROBES; index++) {
      const reply = await healthyClient.request(getBody(FIXED_REQUIREMENT));
      if (reply.kind !== "PAResult") throw new Error("healthy client read failed: " + reply.body?.code);
      healthyLogical += 1;
    }
    const faultCounter = { attempts: 0 };
    const faultClient = gw.createPaClient({
      url: gw.url, token: gw.token, scope: gw.scope, timeoutMs: 5000, fetch: countingFetch(faultCounter),
    });
    gw.faults.unavailable = 1;
    const faultReply = await faultClient.request(getBody(FIXED_REQUIREMENT));
    if (faultReply.kind !== "PAResult") throw new Error("faulted client read failed: " + faultReply.body?.code);
    const retryAmplification = {
      logicalRequests: healthyLogical,
      healthyAttempts: healthyCounter.attempts,
      healthy: healthyLogical ? healthyCounter.attempts / healthyLogical : null,
      singleFaultLogical: 1,
      singleFaultAttempts: faultCounter.attempts,
      singleFault: faultCounter.attempts,
    };

    // ---- write integrity: concurrent submits, no loss and no duplicates
    const writeIds = Array.from({ length: INTEGRITY_WRITES }, (_unused, index) => `bench-write-${index}`);
    const writeReplies = await Promise.all(writeIds.map(async (id, index) => {
      const reply = await gw.send(gw.envelope(`bench-write-req-${index}`, submitBody(id)));
      return { id, status: reply.status, requestId: reply.payload?.requestId ?? null };
    }));
    const ledgerFile = path.join(root, "gateway-home", "pa-v0.11", "ledger.json");
    const snapshot = readLedgerSnapshot(ledgerFile, writeIds);
    const { store, entryCounts } = snapshot;
    const acceptedWrites = writeReplies.filter(reply => reply.status === 200).length;
    const lost = writeIds.filter(id => !entryCounts.has(id)).length;
    const duplicates = [...entryCounts.values()].reduce((total, count) => total + (count - 1), 0) +
      (writeReplies.length - new Set(writeReplies.map(reply => reply.requestId)).size);
    const nonContiguous = [...entryCounts.keys()].filter(id => {
      const entry = (store.entries ?? []).find(candidate => candidate.requirementId === id);
      return entry.events.some((event, index) => event.seq !== index + 1);
    }).length;
    const replayProbe = await probeIdempotentReplay({
      sendReplay: () => gw.send(gw.envelope("bench-write-replay", submitBody(writeIds[0]))),
      ledgerFile, requirementId: writeIds[0], requirementIds: writeIds,
    });
    const stability = {
      retryAmplification,
      integrity: {
        submitted: INTEGRITY_WRITES, accepted: acceptedWrites, lost, duplicates,
        nonContiguousEventSequences: nonContiguous,
        idempotentReplay: replayProbe.idempotentReplay,
        replayStatus: replayProbe.replayStatus,
        entriesBeforeReplay: replayProbe.entriesBeforeReplay,
        entriesAfterReplay: replayProbe.entriesAfterReplay,
        replayedEntryCount: replayProbe.replayedEntryCount,
      },
    };

    const components = {
      gateway: {
        boundary: "apps/software-factory/src/pa/http.ts startPaServer + src/pa/ledger.ts PaLedger (loopback, ephemeral port)",
        operation: "PA v0.11 get on a seeded synthetic requirement",
        byConcurrency: gatewayByConcurrency,
      },
      modelForwarding: {
        boundary: "apps/software-factory/src/decision/protocols.ts invokeDecisionWithFallback -> loopback OpenAI-compatible endpoint",
        operation: "single yes_no decision question through the openai-compatible decision transport",
        byConcurrency: forwardingByConcurrency,
      },
      routing: {
        boundary: "apps/software-factory/src/optimization/router.ts rankTargetsDynamically",
        operation: "active-mode ranking with allowList and denyList guardrails",
        byConcurrency: routingByConcurrency,
      },
    };

    return {
      components,
      routing: { circuit, guardrails: { allowList: ROUTING_ALLOW, denyList: ROUTING_DENY } },
      reassembly,
      stability,
      hardMetrics: { ...hard, probes },
      gaps: [
        {
          id: "overflow_induced_stream_gap",
          detail: "The repository has no overflow path that emits a stream_gap event; the trace stream applies "
            + "backpressure and resumes on drain, and the equivalent gap signal is coverage.gaps from journal loss.",
        },
        {
          id: "standalone_local_gateway_service",
          detail: "No standalone local gateway service exists in the repository; the measured gateway boundary is the "
            + "PA v0.11 loopback HTTP server and the decision/model forwarding transport.",
        },
      ],
      canaries,
      providerStats: { requests: mock.stats.requests, unauthorized: mock.stats.unauthorized },
    };
  } finally {
    if (previousProviderEnv === undefined) delete process.env[providerEnv];
    else process.env[providerEnv] = previousProviderEnv;
    await gw.server.close();
    await mock.close();
  }
}

// ------------------------------------------------------------- gate/analysis

function requireInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) throw new InvalidEvidence(`${label} must be a non-negative integer`);
  return value;
}

export function evaluateGate(result, recomputed) {
  const checks = [];
  const violations = [];
  const add = (id, passed, observed, expected) => {
    checks.push({ id, passed: Boolean(passed), observed, expected });
    if (!passed) violations.push(id);
  };
  const config = result.config;
  add("plan_concurrencies", isDeepStrictEqual(config.concurrencies, CONCURRENCIES), config.concurrencies, CONCURRENCIES);
  add("plan_p95_limits", isDeepStrictEqual(config.p95LimitsMs, P95_LIMITS_MS), config.p95LimitsMs, P95_LIMITS_MS);
  add("plan_rounds", config.rounds >= DEFAULT_ROUNDS, config.rounds, DEFAULT_ROUNDS);
  add("plan_samples_per_round", config.samplesPerRound >= DEFAULT_SAMPLES_PER_ROUND,
    config.samplesPerRound, DEFAULT_SAMPLES_PER_ROUND);

  for (const name of ["gateway", "modelForwarding"]) {
    for (const concurrency of CONCURRENCIES) {
      const summary = recomputed[name][String(concurrency)].summary;
      add(`${name}_p95_c${concurrency}`, summary.p95Ms !== null && summary.p95Ms <= P95_LIMITS_MS[concurrency],
        summary.p95Ms, P95_LIMITS_MS[concurrency]);
      add(`${name}_error_rate_c${concurrency}`, summary.errorRate === 0, summary.errorRate, 0);
    }
  }

  const hard = result.hardMetrics;
  add("unsupported_route_rejected", hard.unsupportedRouteAccepted === 0, hard.unsupportedRouteAccepted, 0);
  add("unauthorized_rejected", hard.unauthorizedAccepted === 0, hard.unauthorizedAccepted, 0);
  add("silent_fallback_rejected", hard.silentFallbackSuccesses === 0, hard.silentFallbackSuccesses, 0);
  add("token_leak_free", hard.tokenLeaks === 0, hard.tokenLeaks, 0);

  const reassembly = result.reassembly;
  const slow = reassembly.slowConsumer;
  const cursor = reassembly.cursorCatchup;
  const gap = reassembly.gapSignal;
  const paCursor = reassembly.paCursor;
  add("stream_loss_free", slow.lost === 0 && cursor.lost === 0 && paCursor.lost === 0,
    { slow: slow.lost, cursor: cursor.lost, paCursor: paCursor.lost }, 0);
  add("stream_duplicate_free", slow.duplicates === 0 && cursor.duplicates === 0 && paCursor.duplicates === 0,
    { slow: slow.duplicates, cursor: cursor.duplicates, paCursor: paCursor.duplicates }, 0);
  add("gap_signal_emitted", gap.gapDetected === true, gap.gapDetected, true);
  add("cursor_catchup_complete", cursor.resumedAll === true && gap.cursorResumeDelivered === true &&
    paCursor.staleCursorRejected === true,
    { resumedAll: cursor.resumedAll, gapResume: gap.cursorResumeDelivered, staleCursorRejected: paCursor.staleCursorRejected }, true);
  add("circuit_recovered", result.routing.circuit.recovered === true && Number.isFinite(result.routing.circuit.recoveryMs),
    { recovered: result.routing.circuit.recovered, recoveryMs: result.routing.circuit.recoveryMs }, true);
  add("integrity_no_loss", result.stability.integrity.lost === 0 && result.stability.integrity.duplicates === 0 &&
    result.stability.integrity.nonContiguousEventSequences === 0 && result.stability.integrity.idempotentReplay === true,
    result.stability.integrity, "lost=0 duplicates=0 contiguous sequences idempotent replay");
  add("retry_amplification_measured", Number.isFinite(result.stability.retryAmplification.healthy) &&
    Number.isFinite(result.stability.retryAmplification.singleFault),
    result.stability.retryAmplification, "finite measurements");
  add("stream_gap_overflow_signal", reassembly.overflowInducedGapImplemented === true,
    reassembly.overflowInducedGapImplemented, true);

  const measuredViolations = violations.filter(id => id !== "stream_gap_overflow_signal");
  return {
    status: violations.length ? "fail" : "pass",
    measuredStatus: measuredViolations.length ? "fail" : "pass",
    checks, violations, measuredViolations,
  };
}

/** Recomputes every summary and the gate from raw samples. Never trusts the reported numbers. */
export function analyzeResult(result) {
  if (!result || typeof result !== "object") throw new InvalidEvidence("result must be an object");
  if (result.schemaVersion !== SCHEMA_VERSION) throw new InvalidEvidence("unexpected schemaVersion");
  if (result.profile !== PROFILE || result.provisional !== true || result.notFormalRefStd !== true) {
    throw new InvalidEvidence("evidence is not labelled as the provisional ref-dev profile");
  }
  const config = result.config;
  if (!config || typeof config !== "object") throw new InvalidEvidence("missing config");
  for (const key of ["rounds", "samplesPerRound", "requestTimeoutMs", "warmupRequests", "integrityWrites", "retryProbes"]) {
    if (!Number.isInteger(config[key]) || config[key] < 1) throw new InvalidEvidence(`config.${key} must be a positive integer`);
  }
  if (!Array.isArray(config.concurrencies) || typeof config.p95LimitsMs !== "object" || config.p95LimitsMs === null) {
    throw new InvalidEvidence("config plan is malformed");
  }

  const components = result.components;
  if (!components || typeof components !== "object") throw new InvalidEvidence("missing components");
  const recomputed = {};
  const expected = config.rounds * config.samplesPerRound;
  for (const name of ["gateway", "modelForwarding", "routing"]) {
    const component = components[name];
    if (!component || typeof component !== "object" || !component.byConcurrency) {
      throw new InvalidEvidence(`missing components.${name}`);
    }
    recomputed[name] = {};
    for (const concurrency of CONCURRENCIES) {
      const section = component.byConcurrency[String(concurrency)];
      if (!section || typeof section !== "object" || !Array.isArray(section.samples)) {
        throw new InvalidEvidence(`missing components.${name}.byConcurrency.${concurrency}`);
      }
      if (!Number.isFinite(section.elapsedMs) || section.elapsedMs <= 0) {
        throw new InvalidEvidence(`components.${name}.byConcurrency.${concurrency}.elapsedMs must be positive`);
      }
      if (section.samples.length !== expected) {
        throw new InvalidEvidence(`components.${name} concurrency ${concurrency} has ${section.samples.length} samples, expected ${expected}`);
      }
      for (const sample of section.samples) {
        if (!sample || typeof sample !== "object" || !Number.isFinite(sample.ms) || sample.ms < 0 ||
            typeof sample.ok !== "boolean" || (sample.error !== null && !ERROR_CODES.includes(sample.error))) {
          throw new InvalidEvidence(`invalid sample in components.${name} concurrency ${concurrency}`);
        }
      }
      const summary = summarizeSamples(section.samples, section.elapsedMs);
      if (!isDeepStrictEqual(summary, section.summary)) {
        throw new InvalidEvidence(`reported summary mismatch for ${name} concurrency ${concurrency}`);
      }
      recomputed[name][String(concurrency)] = { summary, elapsedMs: section.elapsedMs };
    }
  }

  const hard = result.hardMetrics;
  if (!hard || typeof hard !== "object") throw new InvalidEvidence("missing hardMetrics");
  for (const key of ["unsupportedRouteAccepted", "unauthorizedAccepted", "silentFallbackSuccesses", "tokenLeaks"]) {
    requireInteger(hard[key], `hardMetrics.${key}`);
  }
  if (!Array.isArray(hard.probes) || hard.probes.length === 0) {
    throw new InvalidEvidence("hardMetrics.probes must be a non-empty array");
  }
  const probeCategories = {
    unsupported_route: "unsupportedRouteAccepted",
    unauthorized: "unauthorizedAccepted",
    silent_fallback: "silentFallbackSuccesses",
  };
  const derivedCounters = { unsupportedRouteAccepted: 0, unauthorizedAccepted: 0, silentFallbackSuccesses: 0 };
  for (const probe of hard.probes) {
    if (!probe || typeof probe !== "object" || typeof probe.id !== "string" || !probe.id ||
        typeof probe.accepted !== "boolean" || typeof probe.category !== "string" ||
        !Object.hasOwn(probeCategories, probe.category)) {
      throw new InvalidEvidence("invalid hardMetrics.probes entry");
    }
    if (probe.accepted) derivedCounters[probeCategories[probe.category]] += 1;
  }
  for (const [key, derived] of Object.entries(derivedCounters)) {
    if (hard[key] !== derived) {
      throw new InvalidEvidence(`hardMetrics.${key} (${hard[key]}) does not match accepted probes (${derived})`);
    }
  }

  const reassembly = result.reassembly;
  if (!reassembly || typeof reassembly !== "object") throw new InvalidEvidence("missing reassembly");
  for (const key of ["slowConsumer", "cursorCatchup", "gapSignal", "paCursor"]) {
    if (!reassembly[key] || typeof reassembly[key] !== "object") throw new InvalidEvidence(`missing reassembly.${key}`);
  }
  for (const key of ["lost", "duplicates"]) {
    requireInteger(reassembly.slowConsumer[key], `reassembly.slowConsumer.${key}`);
    requireInteger(reassembly.cursorCatchup[key], `reassembly.cursorCatchup.${key}`);
    requireInteger(reassembly.paCursor[key], `reassembly.paCursor.${key}`);
  }
  for (const key of ["gapDetected", "cursorResumeDelivered"]) {
    if (typeof reassembly.gapSignal[key] !== "boolean") throw new InvalidEvidence(`reassembly.gapSignal.${key} must be a boolean`);
  }
  if (typeof reassembly.cursorCatchup.resumedAll !== "boolean") throw new InvalidEvidence("reassembly.cursorCatchup.resumedAll must be a boolean");
  if (typeof reassembly.paCursor.staleCursorRejected !== "boolean") throw new InvalidEvidence("reassembly.paCursor.staleCursorRejected must be a boolean");
  if (typeof reassembly.overflowInducedGapImplemented !== "boolean") throw new InvalidEvidence("reassembly.overflowInducedGapImplemented must be a boolean");

  const circuit = result.routing?.circuit;
  if (!circuit || typeof circuit !== "object" || typeof circuit.recovered !== "boolean") {
    throw new InvalidEvidence("missing routing.circuit");
  }
  const stability = result.stability;
  if (!stability || typeof stability !== "object" || !stability.retryAmplification || !stability.integrity) {
    throw new InvalidEvidence("missing stability sections");
  }
  for (const key of ["lost", "duplicates", "nonContiguousEventSequences"]) {
    requireInteger(stability.integrity[key], `stability.integrity.${key}`);
  }
  if (typeof stability.integrity.idempotentReplay !== "boolean") throw new InvalidEvidence("stability.integrity.idempotentReplay must be a boolean");
  for (const key of ["replayStatus", "entriesBeforeReplay", "entriesAfterReplay", "replayedEntryCount"]) {
    if (stability.integrity[key] !== undefined) requireInteger(stability.integrity[key], `stability.integrity.${key}`);
  }
  if (!Number.isFinite(stability.retryAmplification.healthy) || !Number.isFinite(stability.retryAmplification.singleFault)) {
    throw new InvalidEvidence("stability.retryAmplification must be finite");
  }

  const gate = evaluateGate(result, recomputed);
  if (result.gate && result.gate.status !== gate.status) {
    gate.violations.push("reported_gate_mismatch");
    gate.measuredViolations.push("reported_gate_mismatch");
    gate.status = "fail";
    gate.measuredStatus = "fail";
    gate.checks.push({ id: "reported_gate_consistent", passed: false, observed: result.gate.status, expected: gate.status });
  }
  return { recomputed, gate };
}

// --------------------------------------------------------------------- run

function redact(text, canaries) {
  let output = text;
  for (const canary of canaries) if (canary) output = output.split(canary).join("[redacted]");
  return output;
}

export function formatSummary(result, analysis) {
  const lines = [
    `profile=${result.profile} provisional=${result.provisional} notFormalRefStd=${result.notFormalRefStd}`,
  ];
  for (const name of ["gateway", "modelForwarding", "routing"]) {
    for (const concurrency of CONCURRENCIES) {
      const summary = analysis.recomputed[name][String(concurrency)].summary;
      lines.push(`${name} c=${concurrency} n=${summary.samples} p50=${summary.p50Ms}ms p95=${summary.p95Ms}ms `
        + `p99=${summary.p99Ms}ms max=${summary.maxMs}ms errorRate=${summary.errorRate} `
        + `connectionErrorRate=${summary.connectionErrorRate} throughput=${summary.throughputPerSec}/s`);
    }
  }
  const hard = result.hardMetrics;
  lines.push(`hardMetrics unsupportedRoute=${hard.unsupportedRouteAccepted} unauthorized=${hard.unauthorizedAccepted} `
    + `silentFallback=${hard.silentFallbackSuccesses} tokenLeaks=${hard.tokenLeaks}`);
  const reassembly = result.reassembly;
  lines.push(`reassembly slowLost=${reassembly.slowConsumer.lost} slowDup=${reassembly.slowConsumer.duplicates} `
    + `cursorLost=${reassembly.cursorCatchup.lost} cursorDup=${reassembly.cursorCatchup.duplicates} `
    + `gapDetected=${reassembly.gapSignal.gapDetected} overflowGapImplemented=${reassembly.overflowInducedGapImplemented}`);
  lines.push(`circuit recovered=${result.routing.circuit.recovered} recoveryMs=${result.routing.circuit.recoveryMs} `
    + `probeAttempts=${result.routing.circuit.probeAttempts}`);
  lines.push(`retryAmplification healthy=${result.stability.retryAmplification.healthy} `
    + `singleFault=${result.stability.retryAmplification.singleFault}`);
  lines.push(`integrity lost=${result.stability.integrity.lost} duplicates=${result.stability.integrity.duplicates} `
    + `idempotentReplay=${result.stability.integrity.idempotentReplay}`);
  lines.push(`gate status=${analysis.gate.status} measuredStatus=${analysis.gate.measuredStatus} `
    + `violations=${analysis.gate.violations.join(",") || "none"}`);
  return lines.join("\n");
}

export async function runGatewayBench(options = {}) {
  const dist = options.dist ?? new URL("../dist/", import.meta.url).href;
  const rounds = options.rounds ?? DEFAULT_ROUNDS;
  const samplesPerRound = options.samplesPerRound ?? DEFAULT_SAMPLES_PER_ROUND;
  if (!Number.isInteger(rounds) || rounds < 1 || !Number.isInteger(samplesPerRound) || samplesPerRound < 1) {
    throw new Error("rounds and samplesPerRound must be positive integers");
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-gateway-bench-"));
  try {
    const measured = await collectMeasurements({ dist, root, rounds, samplesPerRound });
    const scan = scanForTokens(root, measured.canaries);
    const result = {
      schemaVersion: SCHEMA_VERSION,
      profile: PROFILE,
      provisional: true,
      notFormalRefStd: true,
      generatedAt: new Date().toISOString(),
      environment: {
        node: process.version, platform: process.platform, arch: process.arch, cpus: os.cpus().length,
      },
      config: { ...PREREGISTERED_CONFIG, rounds, samplesPerRound },
      components: measured.components,
      routing: measured.routing,
      reassembly: measured.reassembly,
      stability: measured.stability,
      hardMetrics: { ...measured.hardMetrics, tokenLeaks: scan.leaks, scannedFiles: scan.files },
      gaps: measured.gaps,
      provider: measured.providerStats,
    };
    let text = redact(JSON.stringify(result, null, 2) + "\n", measured.canaries);
    const serializedLeaks = measured.canaries.filter(canary => JSON.stringify(result).includes(canary)).length;
    if (serializedLeaks > 0) {
      result.hardMetrics.tokenLeaks += serializedLeaks;
      text = redact(JSON.stringify(result, null, 2) + "\n", measured.canaries);
    }
    let analysis = analyzeResult(result);
    result.gate = analysis.gate;
    let summaryText = formatSummary(result, analysis);
    const summaryLeaks = measured.canaries.filter(canary => canary && summaryText.includes(canary)).length;
    if (summaryLeaks > 0) {
      result.hardMetrics.tokenLeaks += summaryLeaks;
      analysis = analyzeResult(result);
      result.gate = analysis.gate;
      summaryText = formatSummary(result, analysis);
    }
    text = redact(JSON.stringify(result, null, 2) + "\n", measured.canaries);
    if (options.out) fs.writeFileSync(path.join(options.out, "result.json"), text);
    return { result, analysis, text, summary: redact(summaryText, measured.canaries) };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// --------------------------------------------------------------------- CLI

function isInsideRepo(target) {
  const repoRoot = path.resolve(fileURLToPath(new URL("../", import.meta.url)), "..", "..");
  const relative = path.relative(repoRoot, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

const USAGE = "usage: node scripts/gateway-bench.mjs --out NEW_DIRECTORY | --analyze RESULT_JSON_OR_DIRECTORY";

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, strict: true, allowPositionals: false,
      options: { out: { type: "string" }, analyze: { type: "string" } },
    });
  } catch {
    console.error(USAGE);
    return 2;
  }
  const { out, analyze } = parsed.values;
  if ((out && analyze) || (!out && !analyze)) {
    console.error(USAGE);
    return 2;
  }
  try {
    if (out) {
      const outDir = path.resolve(out);
      if (isInsideRepo(outDir)) {
        console.error("refusing to write evidence inside the repository");
        return 2;
      }
      if (fs.existsSync(outDir)) {
        console.error("--out must not exist yet");
        return 2;
      }
      fs.mkdirSync(outDir, { recursive: true });
      const { analysis, summary } = await runGatewayBench({ out: outDir });
      console.log(summary);
      console.log(`result=${path.join(outDir, "result.json")}`);
      return analysis.gate.status === "pass" ? 0 : 1;
    }
    const target = path.resolve(analyze);
    const file = fs.statSync(target).isDirectory() ? path.join(target, "result.json") : target;
    const result = JSON.parse(fs.readFileSync(file, "utf8"));
    const analysis = analyzeResult(result);
    console.log(formatSummary(result, analysis));
    console.log(`analyzed=${file}`);
    return analysis.gate.status === "pass" ? 0 : 1;
  } catch (error) {
    if (error instanceof InvalidEvidence) {
      console.error("invalid evidence: " + error.message);
      return 2;
    }
    console.error("gateway-bench failed: " + (error instanceof Error ? error.message : String(error)));
    return 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(code => {
    process.exitCode = code;
  });
}
