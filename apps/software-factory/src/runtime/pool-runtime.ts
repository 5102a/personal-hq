import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "../engine/gate.js";
import { defaultFactoryHomeDir } from "../kernel/registry.js";
import { claim } from "../state/actions.js";

export type CircuitState = "closed" | "open" | "half_open";

export interface CircuitBreakerState {
  key: string;
  state: CircuitState;
  consecutiveFailures: number;
  failureThreshold: number;
  cooldownUntil: string | null;
  backoffBaseMs: number;
  maxCooldownMs: number;
  tripCount: number;
  halfOpenProbeInFlight: boolean;
  probeLeaseId?: string | null;
  lastError: string | null;
  lastFailureAt: string | null;
  lastSuccessAt: string | null;
  openedAt: string | null;
}

export interface CircuitAvailability {
  available: boolean;
  reason?: string;
  state: CircuitState;
  cooldownUntil: string | null;
  remainingMs?: number;
}

export interface ProbeAcquireResult {
  acquired: boolean;
  state: CircuitState;
  reason?: string;
  circuit: CircuitBreakerState;
}

export interface PoolLease {
  leaseId: string;
  key: string;
  deviceId?: string;
  accountId?: string;
  factoryId: string;
  runId: string;
  acquiredAt: string;
  expiresAt: string;
  ttlMs: number;
  isProbe?: boolean;
}

export interface AcquireLeaseInput {
  key: string;
  factoryId: string;
  runId: string;
  deviceId?: string;
  accountId?: string;
  maxConcurrency?: number;
  ttlMs?: number;
  nowMs?: number;
  isProbe?: boolean;
}

export type AcquireLeaseResult =
  | {
      acquired: true;
      lease: PoolLease;
    }
  | {
      acquired: false;
      reason: string;
      circuitState?: CircuitState;
      cooldownUntil?: string | null;
      remainingMs?: number;
      activeCount?: number;
      maxConcurrency?: number;
    };

export interface RenewLeaseResult {
  renewed: boolean;
  lease?: PoolLease;
  reason?: string;
}

export interface ReleaseLeaseResult {
  released: boolean;
  lease?: PoolLease;
}

export interface ReleaseRunLeasesResult {
  releasedCount: number;
  releasedLeases: PoolLease[];
}

export interface ReapLeasesResult {
  reapedCount: number;
  reapedLeases: PoolLease[];
}

export interface PoolRuntimeSummary {
  totalCircuits: number;
  closedCircuits: number;
  openCircuits: number;
  halfOpenCircuits: number;
  activeLeaseCount: number;
  expiredLeaseCount: number;
  leasesByKey: Record<string, number>;
  leasesByFactory: Record<string, number>;
  openKeys: string[];
  halfOpenKeys: string[];
}

export interface PoolRuntimeSnapshot {
  updatedAt: string;
  circuits: Record<string, CircuitBreakerState>;
  activeLeases: PoolLease[];
  summary: PoolRuntimeSummary;
}

export interface GlobalPoolRuntimeFile {
  apiVersion: "software-factory/v1";
  kind: "GlobalPoolRuntime";
  updatedAt: string;
  circuits: Record<string, CircuitBreakerState>;
  leases: PoolLease[];
}

export interface GlobalPoolRuntimeOptions {
  homeDir?: string;
  failureThreshold?: number;
  backoffBaseMs?: number;
  maxCooldownMs?: number;
  defaultMaxConcurrency?: number;
  defaultLeaseTtlMs?: number;
  lockTimeoutMs?: number;
}

export interface CircuitPolicyOverrides {
  failureThreshold?: number;
  backoffBaseMs?: number;
  maxCooldownMs?: number;
}

export const DEFAULT_FAILURE_THRESHOLD = 3;
export const DEFAULT_BACKOFF_BASE_MS = 30_000;
export const DEFAULT_MAX_COOLDOWN_MS = 900_000;
export const DEFAULT_MAX_CONCURRENCY = 4;
export const DEFAULT_LEASE_TTL_MS = 120_000;
const DEFAULT_LOCK_TIMEOUT_MS = 2_000;

const LOCK_RETRY_CODES = new Set(["EEXIST", "ENOENT", "EPERM", "EBUSY"]);
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  Atomics.wait(sleepBuf, 0, 0, ms);
}

/**
 * Canonical circuit/pool key for a provider and optional model.
 */
export function providerModelKey(providerId: string, model?: string): string {
  const cleanProvider = providerId.trim();
  const cleanModel = model?.trim();
  return cleanModel ? `${cleanProvider}::${cleanModel}` : cleanProvider;
}

/**
 * Builds an optional quota-bucket key scoped by deviceId and/or accountId.
 */
export function quotaBucketKey(
  key: string,
  bucket?: { deviceId?: string; accountId?: string }
): string {
  const parts = [key.trim()];
  const deviceId = bucket?.deviceId?.trim();
  const accountId = bucket?.accountId?.trim();
  if (deviceId) parts.push(`device=${deviceId}`);
  if (accountId) parts.push(`account=${accountId}`);
  return parts.join("|");
}

function isLeaseExpired(lease: PoolLease, nowMs: number): boolean {
  const expiresMs = Date.parse(lease.expiresAt);
  return !Number.isFinite(expiresMs) || expiresMs <= nowMs;
}

function matchesQuotaBucket(
  lease: PoolLease,
  key: string,
  deviceId?: string,
  accountId?: string
): boolean {
  return (
    lease.key === key &&
    (lease.deviceId ?? undefined) === (deviceId ?? undefined) &&
    (lease.accountId ?? undefined) === (accountId ?? undefined)
  );
}

/**
 * Global runtime resource pool & circuit breaker store persisted at `<homeDir>/pool-runtime.json`.
 * Completely decoupled from declarative `agents.yaml`.
 */
export class GlobalPoolRuntime {
  readonly homeDir: string;
  readonly filePath: string;
  readonly lockPath: string;
  readonly defaultFailureThreshold: number;
  readonly defaultBackoffBaseMs: number;
  readonly defaultMaxCooldownMs: number;
  readonly defaultMaxConcurrency: number;
  readonly defaultLeaseTtlMs: number;
  readonly lockTimeoutMs: number;

  constructor(homeDirOrOpts?: string | GlobalPoolRuntimeOptions) {
    const opts: GlobalPoolRuntimeOptions =
      typeof homeDirOrOpts === "string" ? { homeDir: homeDirOrOpts } : (homeDirOrOpts ?? {});
    this.homeDir = path.resolve(opts.homeDir ?? defaultFactoryHomeDir());
    this.filePath = path.join(this.homeDir, "pool-runtime.json");
    this.lockPath = path.join(this.homeDir, "pool-runtime.lock");
    this.defaultFailureThreshold = Math.max(1, opts.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD);
    this.defaultBackoffBaseMs = Math.max(1, opts.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS);
    this.defaultMaxCooldownMs = Math.max(
      this.defaultBackoffBaseMs,
      opts.maxCooldownMs ?? DEFAULT_MAX_COOLDOWN_MS
    );
    this.defaultMaxConcurrency = Math.max(1, opts.defaultMaxConcurrency ?? DEFAULT_MAX_CONCURRENCY);
    this.defaultLeaseTtlMs = Math.max(1, opts.defaultLeaseTtlMs ?? DEFAULT_LEASE_TTL_MS);
    this.lockTimeoutMs = Math.max(50, opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS);
  }

  private emptyStore(nowMs = Date.now()): GlobalPoolRuntimeFile {
    return {
      apiVersion: "software-factory/v1",
      kind: "GlobalPoolRuntime",
      updatedAt: new Date(nowMs).toISOString(),
      circuits: {},
      leases: [],
    };
  }

  private readStoreRaw(nowMs = Date.now()): GlobalPoolRuntimeFile {
    if (!fs.existsSync(this.filePath)) {
      return this.emptyStore(nowMs);
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<GlobalPoolRuntimeFile>;
      const circuits =
        parsed.circuits && typeof parsed.circuits === "object" && !Array.isArray(parsed.circuits)
          ? (parsed.circuits as Record<string, CircuitBreakerState>)
          : {};
      const leases = Array.isArray(parsed.leases) ? (parsed.leases as PoolLease[]) : [];
      return {
        apiVersion: "software-factory/v1",
        kind: "GlobalPoolRuntime",
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date(nowMs).toISOString(),
        circuits: structuredClone(circuits),
        leases: structuredClone(leases),
      };
    } catch {
      return this.emptyStore(nowMs);
    }
  }

  private writeStore(store: GlobalPoolRuntimeFile, nowMs = Date.now()): void {
    store.updatedAt = new Date(nowMs).toISOString();
    writeJsonAtomic(this.filePath, store);
  }

  private withLock<T>(fn: () => T): T {
    const deadline = Date.now() + this.lockTimeoutMs;
    let release: (() => void) | undefined;
    for (;;) {
      try {
        release = claim(this.lockPath);
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code ?? "";
        const retryable =
          err instanceof Error &&
          (err.message === "Target already in use" || LOCK_RETRY_CODES.has(code));
        if (!retryable || Date.now() >= deadline) {
          throw err;
        }
        sleepSyncMs(10);
      }
    }
    try {
      return fn();
    } finally {
      try {
        release();
      } catch (err) {
        if ((err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
          throw err;
        }
      }
    }
  }

  private createDefaultCircuit(
    key: string,
    overrides?: CircuitPolicyOverrides
  ): CircuitBreakerState {
    const backoffBaseMs = Math.max(1, overrides?.backoffBaseMs ?? this.defaultBackoffBaseMs);
    const maxCooldownMs = Math.max(backoffBaseMs, overrides?.maxCooldownMs ?? this.defaultMaxCooldownMs);
    return {
      key,
      state: "closed",
      consecutiveFailures: 0,
      failureThreshold: Math.max(1, overrides?.failureThreshold ?? this.defaultFailureThreshold),
      cooldownUntil: null,
      backoffBaseMs,
      maxCooldownMs,
      tripCount: 0,
      halfOpenProbeInFlight: false,
      probeLeaseId: null,
      lastError: null,
      lastFailureAt: null,
      lastSuccessAt: null,
      openedAt: null,
    };
  }

  private ensureCircuit(
    store: GlobalPoolRuntimeFile,
    key: string,
    overrides?: CircuitPolicyOverrides
  ): CircuitBreakerState {
    const existing = store.circuits[key];
    if (!existing) {
      const created = this.createDefaultCircuit(key, overrides);
      store.circuits[key] = created;
      return created;
    }
    if (overrides?.failureThreshold !== undefined) {
      existing.failureThreshold = Math.max(1, overrides.failureThreshold);
    }
    if (overrides?.backoffBaseMs !== undefined) {
      existing.backoffBaseMs = Math.max(1, overrides.backoffBaseMs);
    }
    if (overrides?.maxCooldownMs !== undefined) {
      existing.maxCooldownMs = Math.max(existing.backoffBaseMs, overrides.maxCooldownMs);
    }
    return existing;
  }

  private releaseProbeRefIfMatched(store: GlobalPoolRuntimeFile, lease: PoolLease): void {
    const candidates = [
      lease.key,
      quotaBucketKey(lease.key, { deviceId: lease.deviceId, accountId: lease.accountId }),
    ];
    for (const candidateKey of candidates) {
      const circuit = store.circuits[candidateKey];
      if (circuit && circuit.probeLeaseId === lease.leaseId) {
        circuit.probeLeaseId = null;
        if (circuit.state === "half_open") {
          circuit.halfOpenProbeInFlight = false;
        }
      }
    }
  }

  private reapStoreLeases(store: GlobalPoolRuntimeFile, nowMs: number): PoolLease[] {
    const active: PoolLease[] = [];
    const reaped: PoolLease[] = [];
    for (const lease of store.leases) {
      if (isLeaseExpired(lease, nowMs)) {
        reaped.push(lease);
        this.releaseProbeRefIfMatched(store, lease);
      } else {
        active.push(lease);
      }
    }
    store.leases = active;
    return reaped;
  }

  private evaluateCircuitAvailability(
    circuit: CircuitBreakerState | undefined,
    nowMs: number
  ): CircuitAvailability {
    if (!circuit || circuit.state === "closed") {
      return {
        available: true,
        state: "closed",
        cooldownUntil: null,
      };
    }

    if (circuit.state === "open") {
      const cooldownMs = circuit.cooldownUntil ? Date.parse(circuit.cooldownUntil) : 0;
      if (Number.isFinite(cooldownMs) && nowMs < cooldownMs) {
        return {
          available: false,
          reason: "circuit_open_cooldown",
          state: "open",
          cooldownUntil: circuit.cooldownUntil,
          remainingMs: cooldownMs - nowMs,
        };
      }
      return {
        available: true,
        reason: "cooldown_expired_probe_eligible",
        state: "open",
        cooldownUntil: circuit.cooldownUntil,
        remainingMs: 0,
      };
    }

    // half_open
    if (circuit.halfOpenProbeInFlight) {
      return {
        available: false,
        reason: "half_open_probe_in_flight",
        state: "half_open",
        cooldownUntil: circuit.cooldownUntil,
      };
    }
    return {
      available: true,
      reason: "half_open_probe_eligible",
      state: "half_open",
      cooldownUntil: circuit.cooldownUntil,
    };
  }

  /**
   * Checks whether `key` is currently available (or eligible for a half-open probe).
   */
  isAvailable(key: string, nowMs = Date.now()): CircuitAvailability {
    const store = this.readStoreRaw(nowMs);
    const circuit = store.circuits[key];
    return this.evaluateCircuitAvailability(circuit, nowMs);
  }

  /**
   * Atomically transitions an expired `open` circuit to `half_open` with
   * `halfOpenProbeInFlight = true` for a single probe caller.
   */
  tryAcquireProbe(key: string, nowMs = Date.now()): ProbeAcquireResult {
    return this.withLock(() => {
      const store = this.readStoreRaw(nowMs);
      const reaped = this.reapStoreLeases(store, nowMs);
      const circuit = this.ensureCircuit(store, key);
      const avail = this.evaluateCircuitAvailability(circuit, nowMs);

      if (circuit.state === "closed") {
        if (reaped.length > 0) this.writeStore(store, nowMs);
        return {
          acquired: false,
          state: "closed",
          reason: "circuit_already_closed",
          circuit: structuredClone(circuit),
        };
      }

      if (!avail.available) {
        if (reaped.length > 0) this.writeStore(store, nowMs);
        return {
          acquired: false,
          state: circuit.state,
          reason: avail.reason,
          circuit: structuredClone(circuit),
        };
      }

      circuit.state = "half_open";
      circuit.halfOpenProbeInFlight = true;
      circuit.probeLeaseId = null;
      this.writeStore(store, nowMs);
      return {
        acquired: true,
        state: "half_open",
        circuit: structuredClone(circuit),
      };
    });
  }

  /**
   * Records a successful execution for `key`, closing the circuit and resetting backoff counters.
   */
  recordSuccess(
    key: string,
    nowMs = Date.now(),
    overrides?: CircuitPolicyOverrides
  ): CircuitBreakerState {
    return this.withLock(() => {
      const store = this.readStoreRaw(nowMs);
      const circuit = this.ensureCircuit(store, key, overrides);
      circuit.state = "closed";
      circuit.consecutiveFailures = 0;
      circuit.tripCount = 0;
      circuit.cooldownUntil = null;
      circuit.halfOpenProbeInFlight = false;
      circuit.probeLeaseId = null;
      circuit.lastError = null;
      circuit.lastSuccessAt = new Date(nowMs).toISOString();
      circuit.openedAt = null;
      this.writeStore(store, nowMs);
      return structuredClone(circuit);
    });
  }

  /**
   * Records a failure for `key`, opening the circuit when the threshold is reached or a half-open probe fails.
   */
  recordFailure(
    key: string,
    errorMessage: string,
    nowMs = Date.now(),
    overrides?: CircuitPolicyOverrides
  ): CircuitBreakerState {
    return this.withLock(() => {
      const store = this.readStoreRaw(nowMs);
      const circuit = this.ensureCircuit(store, key, overrides);
      const nowIso = new Date(nowMs).toISOString();
      const prevState = circuit.state;

      circuit.consecutiveFailures += 1;
      circuit.lastError = errorMessage;
      circuit.lastFailureAt = nowIso;

      if (prevState === "half_open" || circuit.consecutiveFailures >= circuit.failureThreshold) {
        circuit.state = "open";
        if (prevState !== "open") {
          circuit.tripCount += 1;
          const exponent = Math.max(0, circuit.tripCount - 1);
          const delayMs = Math.min(
            circuit.maxCooldownMs,
            circuit.backoffBaseMs * Math.pow(2, exponent)
          );
          circuit.cooldownUntil = new Date(nowMs + delayMs).toISOString();
          circuit.openedAt = nowIso;
        }
        circuit.halfOpenProbeInFlight = false;
        circuit.probeLeaseId = null;
      }

      this.writeStore(store, nowMs);
      return structuredClone(circuit);
    });
  }

  /**
   * Manual operator reset of a circuit back to `closed`.
   */
  resetCircuit(key: string, nowMs = Date.now()): CircuitBreakerState {
    return this.withLock(() => {
      const store = this.readStoreRaw(nowMs);
      const circuit = this.ensureCircuit(store, key);
      circuit.state = "closed";
      circuit.consecutiveFailures = 0;
      circuit.tripCount = 0;
      circuit.cooldownUntil = null;
      circuit.halfOpenProbeInFlight = false;
      circuit.probeLeaseId = null;
      circuit.lastError = null;
      circuit.openedAt = null;
      this.writeStore(store, nowMs);
      return structuredClone(circuit);
    });
  }

  /**
   * Removes any expired leases (`Date.parse(expiresAt) <= nowMs`) and releases orphaned probe locks.
   */
  reapExpiredLeases(nowMs = Date.now()): ReapLeasesResult {
    return this.withLock(() => {
      const store = this.readStoreRaw(nowMs);
      const reaped = this.reapStoreLeases(store, nowMs);
      if (reaped.length > 0) {
        this.writeStore(store, nowMs);
      }
      return {
        reapedCount: reaped.length,
        reapedLeases: reaped,
      };
    });
  }

  /**
   * Atomically reaps expired leases, checks circuit availability and concurrency quota,
   * and grants a TTL-bounded lease if permitted.
   */
  acquireLease(input: AcquireLeaseInput): AcquireLeaseResult {
    const nowMs = input.nowMs ?? Date.now();
    const ttlMs = Math.max(1, input.ttlMs ?? this.defaultLeaseTtlMs);
    const maxConcurrency = input.maxConcurrency ?? this.defaultMaxConcurrency;

    return this.withLock(() => {
      const store = this.readStoreRaw(nowMs);
      const reaped = this.reapStoreLeases(store, nowMs);

      const primaryCircuit = store.circuits[input.key];
      const bucketKey =
        input.deviceId || input.accountId
          ? quotaBucketKey(input.key, { deviceId: input.deviceId, accountId: input.accountId })
          : undefined;
      const bucketCircuit = bucketKey ? store.circuits[bucketKey] : undefined;

      // Check optional device/account bucket circuit first if present
      if (bucketCircuit && bucketCircuit.state !== "closed") {
        const bucketAvail = this.evaluateCircuitAvailability(bucketCircuit, nowMs);
        if (!bucketAvail.available && !(input.isProbe && bucketCircuit.state === "half_open" && !bucketCircuit.probeLeaseId)) {
          if (reaped.length > 0) this.writeStore(store, nowMs);
          return {
            acquired: false,
            reason: bucketAvail.reason ?? "bucket_circuit_unavailable",
            circuitState: bucketCircuit.state,
            cooldownUntil: bucketCircuit.cooldownUntil,
            remainingMs: bucketAvail.remainingMs,
          };
        }
      }

      // Check primary provider::model circuit
      let probeTargetCircuit: CircuitBreakerState | undefined;
      if (primaryCircuit && primaryCircuit.state !== "closed") {
        const avail = this.evaluateCircuitAvailability(primaryCircuit, nowMs);
        if (primaryCircuit.state === "open") {
          if (!avail.available) {
            if (reaped.length > 0) this.writeStore(store, nowMs);
            return {
              acquired: false,
              reason: avail.reason ?? "circuit_open_cooldown",
              circuitState: primaryCircuit.state,
              cooldownUntil: primaryCircuit.cooldownUntil,
              remainingMs: avail.remainingMs,
            };
          }
          // Cooldown expired: eligible to transition open -> half_open as single probe
          probeTargetCircuit = primaryCircuit;
        } else if (primaryCircuit.state === "half_open") {
          if (primaryCircuit.halfOpenProbeInFlight) {
            if (input.isProbe && !primaryCircuit.probeLeaseId) {
              probeTargetCircuit = primaryCircuit;
            } else {
              if (reaped.length > 0) this.writeStore(store, nowMs);
              return {
                acquired: false,
                reason: "half_open_probe_in_flight",
                circuitState: primaryCircuit.state,
                cooldownUntil: primaryCircuit.cooldownUntil,
              };
            }
          } else {
            probeTargetCircuit = primaryCircuit;
          }
        }
      }

      const activeBucketLeases = store.leases.filter((l) =>
        matchesQuotaBucket(l, input.key, input.deviceId, input.accountId)
      );

      if (!Number.isFinite(maxConcurrency) || maxConcurrency < 1 || activeBucketLeases.length >= maxConcurrency) {
        if (reaped.length > 0) this.writeStore(store, nowMs);
        return {
          acquired: false,
          reason: "concurrency_limit_reached",
          activeCount: activeBucketLeases.length,
          maxConcurrency,
        };
      }

      const lease: PoolLease = {
        leaseId: `lease-${crypto.randomUUID()}`,
        key: input.key,
        ...(input.deviceId ? { deviceId: input.deviceId } : {}),
        ...(input.accountId ? { accountId: input.accountId } : {}),
        factoryId: input.factoryId,
        runId: input.runId,
        acquiredAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + ttlMs).toISOString(),
        ttlMs,
        ...(probeTargetCircuit ? { isProbe: true } : {}),
      };

      if (probeTargetCircuit) {
        probeTargetCircuit.state = "half_open";
        probeTargetCircuit.halfOpenProbeInFlight = true;
        probeTargetCircuit.probeLeaseId = lease.leaseId;
      }

      store.leases.push(lease);
      this.writeStore(store, nowMs);
      return {
        acquired: true,
        lease: structuredClone(lease),
      };
    });
  }

  /**
   * Extends the TTL of an active (non-expired) lease.
   */
  renewLease(leaseId: string, ttlMs?: number, nowMs = Date.now()): RenewLeaseResult {
    return this.withLock(() => {
      const store = this.readStoreRaw(nowMs);
      const reaped = this.reapStoreLeases(store, nowMs);
      const lease = store.leases.find((l) => l.leaseId === leaseId);
      if (!lease) {
        if (reaped.length > 0) this.writeStore(store, nowMs);
        return {
          renewed: false,
          reason: "lease_not_found_or_expired",
        };
      }

      const nextTtlMs = Math.max(1, ttlMs ?? lease.ttlMs);
      lease.ttlMs = nextTtlMs;
      lease.expiresAt = new Date(nowMs + nextTtlMs).toISOString();
      this.writeStore(store, nowMs);
      return {
        renewed: true,
        lease: structuredClone(lease),
      };
    });
  }

  /**
   * Releases a single lease by ID.
   */
  releaseLease(leaseId: string, nowMs = Date.now()): ReleaseLeaseResult {
    return this.withLock(() => {
      const store = this.readStoreRaw(nowMs);
      const reaped = this.reapStoreLeases(store, nowMs);
      const idx = store.leases.findIndex((l) => l.leaseId === leaseId);
      if (idx < 0) {
        if (reaped.length > 0) this.writeStore(store, nowMs);
        return { released: false };
      }

      const [removed] = store.leases.splice(idx, 1);
      if (removed) {
        this.releaseProbeRefIfMatched(store, removed);
      }
      this.writeStore(store, nowMs);
      return {
        released: true,
        lease: removed ? structuredClone(removed) : undefined,
      };
    });
  }

  /**
   * Releases all leases belonging to a specific `runId`.
   */
  releaseRunLeases(runId: string, nowMs = Date.now(), factoryId?: string): ReleaseRunLeasesResult {
    return this.withLock(() => {
      const store = this.readStoreRaw(nowMs);
      const reaped = this.reapStoreLeases(store, nowMs);
      const kept: PoolLease[] = [];
      const released: PoolLease[] = [];

      for (const lease of store.leases) {
        if (lease.runId === runId && (!factoryId || lease.factoryId === factoryId)) {
          released.push(lease);
          this.releaseProbeRefIfMatched(store, lease);
        } else {
          kept.push(lease);
        }
      }

      store.leases = kept;
      if (released.length > 0 || reaped.length > 0) {
        this.writeStore(store, nowMs);
      }
      return {
        releasedCount: released.length,
        releasedLeases: released.map((l) => structuredClone(l)),
      };
    });
  }

  /**
   * Alias for `getSnapshot(nowMs)` for kernel/server callers.
   */
  status(nowMs = Date.now()): PoolRuntimeSnapshot {
    return this.getSnapshot(nowMs);
  }

  /**
   * Alias for `resetCircuit(key, nowMs)` for kernel/server callers.
   */
  reset(key: string, nowMs = Date.now()): CircuitBreakerState {
    return this.resetCircuit(key, nowMs);
  }

  /**
   * Returns a read-through snapshot of circuits, active leases (filtering expired leases as of `nowMs`),
   * and aggregated pool summary metrics.
   */
  getSnapshot(nowMs = Date.now()): PoolRuntimeSnapshot {
    const store = this.readStoreRaw(nowMs);
    const activeLeases: PoolLease[] = [];
    let expiredLeaseCount = 0;

    for (const lease of store.leases) {
      if (isLeaseExpired(lease, nowMs)) {
        expiredLeaseCount += 1;
      } else {
        activeLeases.push(lease);
      }
    }

    const circuits = structuredClone(store.circuits);
    const leasesByKey: Record<string, number> = {};
    const leasesByFactory: Record<string, number> = {};
    for (const lease of activeLeases) {
      leasesByKey[lease.key] = (leasesByKey[lease.key] ?? 0) + 1;
      leasesByFactory[lease.factoryId] = (leasesByFactory[lease.factoryId] ?? 0) + 1;
    }

    const openKeys: string[] = [];
    const halfOpenKeys: string[] = [];
    let closedCircuits = 0;
    let openCircuits = 0;
    let halfOpenCircuits = 0;

    for (const [key, circuit] of Object.entries(circuits)) {
      if (circuit.state === "closed") {
        closedCircuits += 1;
      } else if (circuit.state === "open") {
        openCircuits += 1;
        openKeys.push(key);
      } else {
        halfOpenCircuits += 1;
        halfOpenKeys.push(key);
      }
    }

    return {
      updatedAt: store.updatedAt,
      circuits,
      activeLeases,
      summary: {
        totalCircuits: Object.keys(circuits).length,
        closedCircuits,
        openCircuits,
        halfOpenCircuits,
        activeLeaseCount: activeLeases.length,
        expiredLeaseCount,
        leasesByKey,
        leasesByFactory,
        openKeys,
        halfOpenKeys,
      },
    };
  }
}
