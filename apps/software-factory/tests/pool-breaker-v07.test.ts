import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  DEFAULT_BACKOFF_BASE_MS,
  DEFAULT_FAILURE_THRESHOLD,
  DEFAULT_MAX_COOLDOWN_MS,
  GlobalPoolRuntime,
  providerModelKey,
  quotaBucketKey,
} from "../src/runtime/pool-runtime.js";

describe("v0.7-M2: GlobalPoolRuntime & Smart Circuit Breaker", () => {
  it("transitions closed -> open -> cooldown -> half_open -> closed and re-opens with exponential backoff on probe failure", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-m2-breaker-"));
    try {
      const homeDir = path.join(tmp, "sf-home");
      const pool = new GlobalPoolRuntime({ homeDir });
      const key = providerModelKey("codex", "gpt-6.3-astra");
      assert.equal(key, "codex::gpt-6.3-astra");
      assert.equal(providerModelKey("codex"), "codex");

      const t0 = Date.parse("2026-12-15T00:00:00.000Z");

      // Initially closed & available without requiring agents.yaml
      assert.equal(fs.existsSync(path.join(homeDir, "agents.yaml")), false);
      const avail0 = pool.isAvailable(key, t0);
      assert.equal(avail0.available, true);
      assert.equal(avail0.state, "closed");
      assert.equal(avail0.cooldownUntil, null);

      // 2 failures below threshold (default 3) keep circuit closed
      const f1 = pool.recordFailure(key, "timeout 1", t0 + 100);
      assert.equal(f1.state, "closed");
      assert.equal(f1.consecutiveFailures, 1);
      assert.equal(f1.tripCount, 0);

      const f2 = pool.recordFailure(key, "timeout 2", t0 + 200);
      assert.equal(f2.state, "closed");
      assert.equal(f2.consecutiveFailures, 2);
      assert.equal(pool.isAvailable(key, t0 + 250).available, true);

      // 3rd failure opens circuit with tripCount = 1 and base cooldown (30s)
      const f3 = pool.recordFailure(key, "rate limit", t0 + 1_000);
      assert.equal(f3.state, "open");
      assert.equal(f3.consecutiveFailures, DEFAULT_FAILURE_THRESHOLD);
      assert.equal(f3.tripCount, 1);
      assert.equal(f3.backoffBaseMs, DEFAULT_BACKOFF_BASE_MS);
      assert.equal(f3.maxCooldownMs, DEFAULT_MAX_COOLDOWN_MS);
      assert.equal(f3.halfOpenProbeInFlight, false);
      assert.equal(f3.cooldownUntil, new Date(t0 + 1_000 + 30_000).toISOString());

      // Unavailable during cooldown
      const duringCooldown = pool.isAvailable(key, t0 + 11_000);
      assert.equal(duringCooldown.available, false);
      assert.equal(duringCooldown.state, "open");
      assert.equal(duringCooldown.remainingMs, 20_000);

      const probeTooEarly = pool.tryAcquireProbe(key, t0 + 11_000);
      assert.equal(probeTooEarly.acquired, false);
      assert.equal(probeTooEarly.reason, "circuit_open_cooldown");

      // After cooldown expires, exactly 1 probe can acquire half_open
      const afterCooldownMs = t0 + 31_000;
      const availAfter = pool.isAvailable(key, afterCooldownMs);
      assert.equal(availAfter.available, true);
      assert.equal(availAfter.state, "open");
      assert.equal(availAfter.remainingMs, 0);

      const probe1 = pool.tryAcquireProbe(key, afterCooldownMs);
      assert.equal(probe1.acquired, true);
      assert.equal(probe1.state, "half_open");
      assert.equal(probe1.circuit.halfOpenProbeInFlight, true);

      // Second concurrent probe attempt must be rejected
      const probe2 = pool.tryAcquireProbe(key, afterCooldownMs + 50);
      assert.equal(probe2.acquired, false);
      assert.equal(probe2.reason, "half_open_probe_in_flight");
      assert.equal(pool.isAvailable(key, afterCooldownMs + 50).available, false);

      // Half-open probe failure re-opens circuit with tripCount = 2 and doubled backoff (60s)
      const fProbe = pool.recordFailure(key, "still 429", afterCooldownMs + 500);
      assert.equal(fProbe.state, "open");
      assert.equal(fProbe.tripCount, 2);
      assert.equal(fProbe.halfOpenProbeInFlight, false);
      assert.equal(fProbe.cooldownUntil, new Date(afterCooldownMs + 500 + 60_000).toISOString());

      // Wait out 60s cooldown, acquire probe, and succeed -> closed with counters reset
      const t2 = afterCooldownMs + 500 + 60_000;
      const probe3 = pool.tryAcquireProbe(key, t2);
      assert.equal(probe3.acquired, true);
      assert.equal(probe3.state, "half_open");

      const recovered = pool.recordSuccess(key, t2 + 250);
      assert.equal(recovered.state, "closed");
      assert.equal(recovered.consecutiveFailures, 0);
      assert.equal(recovered.tripCount, 0);
      assert.equal(recovered.cooldownUntil, null);
      assert.equal(recovered.halfOpenProbeInFlight, false);
      assert.equal(recovered.lastError, null);
      assert.equal(recovered.lastSuccessAt, new Date(t2 + 250).toISOString());
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("caps exponential backoff at maxCooldownMs", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-m2-cap-"));
    try {
      const homeDir = path.join(tmp, "sf-home");
      const pool = new GlobalPoolRuntime({
        homeDir,
        failureThreshold: 1,
        backoffBaseMs: 30_000,
        maxCooldownMs: 100_000,
      });
      const key = providerModelKey("anthropic", "claude-opus");
      let t = Date.parse("2026-12-15T01:00:00.000Z");

      // Trip 1 -> 30s
      let c = pool.recordFailure(key, "err 1", t);
      assert.equal(c.tripCount, 1);
      assert.equal(Date.parse(c.cooldownUntil!) - t, 30_000);

      // Trip 2 -> 60s
      t += 30_000;
      assert.equal(pool.tryAcquireProbe(key, t).acquired, true);
      c = pool.recordFailure(key, "err 2", t);
      assert.equal(c.tripCount, 2);
      assert.equal(Date.parse(c.cooldownUntil!) - t, 60_000);

      // Trip 3 -> 120s capped to 100s
      t += 60_000;
      assert.equal(pool.tryAcquireProbe(key, t).acquired, true);
      c = pool.recordFailure(key, "err 3", t);
      assert.equal(c.tripCount, 3);
      assert.equal(Date.parse(c.cooldownUntil!) - t, 100_000);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("shares circuit breaker and lease state globally across factories and roles via pool-runtime.json", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-m2-global-"));
    try {
      const homeDir = path.join(tmp, "sf-home");
      const poolFromFactoryA = new GlobalPoolRuntime({ homeDir, failureThreshold: 2 });
      const poolFromFactoryB = new GlobalPoolRuntime({ homeDir, failureThreshold: 2 });
      const key = providerModelKey("local-agy", "gemini-4-neon");
      const t0 = Date.parse("2026-12-15T02:00:00.000Z");

      // Factory A builder run trips the circuit
      poolFromFactoryA.recordFailure(key, "quota exceeded on factory-a builder", t0);
      poolFromFactoryA.recordFailure(key, "quota exceeded on factory-a builder", t0 + 100);

      // Factory B reviewer sees the open circuit immediately via persisted pool-runtime.json
      const availB = poolFromFactoryB.isAvailable(key, t0 + 500);
      assert.equal(availB.available, false);
      assert.equal(availB.state, "open");

      const leaseDenied = poolFromFactoryB.acquireLease({
        key,
        factoryId: "factory-b",
        runId: "run-b-reviewer",
        nowMs: t0 + 500,
      });
      assert.equal(leaseDenied.acquired, false);
      assert.equal(leaseDenied.reason, "circuit_open_cooldown");

      // Verify persisted file exists and has no declarative agents.yaml coupling
      assert.equal(fs.existsSync(path.join(homeDir, "pool-runtime.json")), true);
      assert.equal(fs.existsSync(path.join(homeDir, "agents.yaml")), false);

      // Operator manual resetCircuit from Factory B unblocks Factory A
      const resetState = poolFromFactoryB.resetCircuit(key, t0 + 1_000);
      assert.equal(resetState.state, "closed");
      assert.equal(resetState.consecutiveFailures, 0);
      assert.equal(resetState.tripCount, 0);
      assert.equal(resetState.cooldownUntil, null);

      const leaseAllowed = poolFromFactoryA.acquireLease({
        key,
        factoryId: "factory-a",
        runId: "run-a-planner",
        nowMs: t0 + 1_100,
      });
      assert.equal(leaseAllowed.acquired, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces maxConcurrency per quota bucket, TTL lease expiry & reclamation, renewLease, and releaseRunLeases", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-m2-leases-"));
    try {
      const homeDir = path.join(tmp, "sf-home");
      const pool = new GlobalPoolRuntime({ homeDir });
      const key = providerModelKey("codex", "gpt-6.3-astra");
      const t0 = Date.parse("2026-12-15T03:00:00.000Z");

      // Acquire 2 leases up to maxConcurrency = 2
      const l1 = pool.acquireLease({
        key,
        factoryId: "fac-1",
        runId: "run-1",
        accountId: "acct-work",
        maxConcurrency: 2,
        ttlMs: 10_000,
        nowMs: t0,
      });
      const l2 = pool.acquireLease({
        key,
        factoryId: "fac-2",
        runId: "run-2",
        accountId: "acct-work",
        maxConcurrency: 2,
        ttlMs: 10_000,
        nowMs: t0 + 100,
      });
      assert.equal(l1.acquired, true);
      assert.equal(l2.acquired, true);

      // 3rd lease in same (key, accountId) bucket must be rejected
      const l3 = pool.acquireLease({
        key,
        factoryId: "fac-3",
        runId: "run-3",
        accountId: "acct-work",
        maxConcurrency: 2,
        ttlMs: 10_000,
        nowMs: t0 + 200,
      });
      assert.equal(l3.acquired, false);
      if (!l3.acquired) {
        assert.equal(l3.reason, "concurrency_limit_reached");
        assert.equal(l3.activeCount, 2);
        assert.equal(l3.maxConcurrency, 2);
      }

      // Separate deviceId/accountId quota bucket can still acquire independently
      assert.equal(quotaBucketKey(key, { deviceId: "dev-2", accountId: "acct-personal" }), `${key}|device=dev-2|account=acct-personal`);
      const lOtherBucket = pool.acquireLease({
        key,
        factoryId: "fac-3",
        runId: "run-3",
        deviceId: "dev-2",
        accountId: "acct-personal",
        maxConcurrency: 2,
        ttlMs: 10_000,
        nowMs: t0 + 250,
      });
      assert.equal(lOtherBucket.acquired, true);

      // Renew lease 1 before expiry so it survives past t0 + 10_000 while lease 2 expires
      assert.equal(l1.acquired, true);
      const renewed = pool.renewLease(l1.lease.leaseId, 15_000, t0 + 5_000);
      assert.equal(renewed.renewed, true);
      assert.equal(renewed.lease?.ttlMs, 15_000);
      assert.equal(renewed.lease?.expiresAt, new Date(t0 + 20_000).toISOString());

      // At t0 + 11_000: lease 2 and lOtherBucket have expired; lease 1 is still active
      const snapMid = pool.getSnapshot(t0 + 11_000);
      assert.equal(snapMid.summary.activeLeaseCount, 1);
      assert.equal(snapMid.summary.expiredLeaseCount, 2);
      assert.equal(snapMid.activeLeases[0]?.leaseId, l1.lease.leaseId);

      // Acquiring a new lease automatically reaps expired leases and frees slot
      const l4 = pool.acquireLease({
        key,
        factoryId: "fac-4",
        runId: "run-1",
        accountId: "acct-work",
        maxConcurrency: 2,
        ttlMs: 10_000,
        nowMs: t0 + 11_000,
      });
      assert.equal(l4.acquired, true);

      // Renewing an already-expired lease fails cleanly
      assert.equal(l2.acquired, true);
      const renewExpired = pool.renewLease(l2.lease.leaseId, 10_000, t0 + 11_000);
      assert.equal(renewExpired.renewed, false);

      // releaseRunLeases removes all leases for run-1 (both l1 and l4)
      const releasedRun = pool.releaseRunLeases("run-1", t0 + 12_000);
      assert.equal(releasedRun.releasedCount, 2);

      const snapEnd = pool.getSnapshot(t0 + 12_000);
      assert.equal(snapEnd.summary.activeLeaseCount, 0);
      assert.equal(snapEnd.summary.expiredLeaseCount, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles probe lease expiry recovery, single half-open lease enforcement, and corrupt JSON fallback", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-m2-probe-lease-"));
    try {
      const homeDir = path.join(tmp, "sf-home");
      const pool = new GlobalPoolRuntime({
        homeDir,
        failureThreshold: 1,
        backoffBaseMs: 5_000,
      });
      const key = providerModelKey("openai", "gpt-6");
      const t0 = Date.parse("2026-12-15T04:00:00.000Z");

      pool.recordFailure(key, "boom", t0);

      // After cooldown, acquireLease transitions open -> half_open and grants 1 probe lease
      const probeLease = pool.acquireLease({
        key,
        factoryId: "fac-a",
        runId: "run-probe-crash",
        ttlMs: 2_000,
        nowMs: t0 + 5_000,
      });
      assert.equal(probeLease.acquired, true);
      if (probeLease.acquired) {
        assert.equal(probeLease.lease.isProbe, true);
      }

      // Concurrent acquireLease while probe is in flight is rejected
      const secondCaller = pool.acquireLease({
        key,
        factoryId: "fac-b",
        runId: "run-b",
        ttlMs: 2_000,
        nowMs: t0 + 5_500,
      });
      assert.equal(secondCaller.acquired, false);
      assert.equal(secondCaller.reason, "half_open_probe_in_flight");

      // Simulate probe process crashing without releasing or recording outcome; TTL expires at t0 + 7_000
      const reapRes = pool.reapExpiredLeases(t0 + 7_500);
      assert.equal(reapRes.reapedCount, 1);

      // Recovery: another caller can now acquire a fresh half-open probe and close the circuit
      const recoveryProbe = pool.acquireLease({
        key,
        factoryId: "fac-b",
        runId: "run-recovery",
        ttlMs: 5_000,
        nowMs: t0 + 7_500,
      });
      assert.equal(recoveryProbe.acquired, true);
      if (recoveryProbe.acquired) {
        pool.recordSuccess(key, t0 + 7_800);
        assert.equal(pool.releaseLease(recoveryProbe.lease.leaseId, t0 + 7_800).released, true);
      }

      const snap = pool.getSnapshot(t0 + 7_800);
      assert.equal(snap.circuits[key]?.state, "closed");
      assert.equal(snap.summary.closedCircuits, 1);
      assert.equal(snap.summary.openCircuits, 0);

      // Corrupt pool-runtime.json falls back cleanly instead of throwing
      fs.writeFileSync(pool.filePath, "{corrupt json", "utf8");
      const fallbackSnap = pool.getSnapshot(t0 + 8_000);
      assert.equal(fallbackSnap.summary.totalCircuits, 0);
      assert.equal(fallbackSnap.summary.activeLeaseCount, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
