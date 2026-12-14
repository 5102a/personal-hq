import { providerModelKey, type CircuitBreakerState, type PoolRuntimeSnapshot } from "../runtime/pool-runtime.js";
import type { ResolvedRoleTarget } from "../types.js";
import type { CapabilityProfile, CapabilityProfilesSnapshot } from "./profiler.js";

export type RouterMode = "disabled" | "shadow" | "active";

export interface RouterWeights {
  successRate: number;
  latency: number;
  cost: number;
  circuitHealth: number;
  currentLoad: number;
}

export const DEFAULT_ROUTER_WEIGHTS: RouterWeights = {
  successRate: 0.4,
  latency: 0.2,
  cost: 0.15,
  circuitHealth: 0.15,
  currentLoad: 0.1,
};

export interface RankTargetsOptions {
  targets: readonly ResolvedRoleTarget[];
  fallbackTargets?: readonly ResolvedRoleTarget[];
  profiles: readonly CapabilityProfile[] | CapabilityProfilesSnapshot;
  poolSnapshot?: PoolRuntimeSnapshot;
  weights?: Partial<RouterWeights>;
  mode: RouterMode;
  allowList?: readonly string[];
  denyList?: readonly string[];
  role: string;
  taskType?: string;
  readinessReady?: boolean;
  readiness?: { ready: boolean; reason?: string };
  nowMs?: number;
}

export interface TargetScoreBreakdown {
  key: string;
  provider: string;
  model?: string;
  totalScore: number;
  hasProfile: boolean;
  costKnown: boolean;
  avgKnownCostUsd: number | null;
  p50DurationMs: number | null;
  p95DurationMs: number | null;
  successRate: number | null;
  firstPassRate: number | null;
  activeLoad: number;
  circuitState: CircuitBreakerState["state"] | "closed";
  components: {
    successRate: number;
    latency: number;
    cost: number;
    circuitHealth: number;
    currentLoad: number;
  };
}

export interface RouterShadowDiffEntry {
  provider: string;
  model?: string;
  key: string;
  originalIndex: number;
  recommendedIndex: number | null;
  rankDelta: number | null;
  excludedReason?: string;
  score: number | null;
}

export interface RouterShadowDiff {
  wouldChange: boolean;
  originalOrder: string[];
  recommendedOrder: string[];
  excludedTargets: Array<{ key: string; reason: string }>;
  entries: RouterShadowDiffEntry[];
}

export interface DynamicRoutingResult {
  mode: RouterMode;
  role: string;
  taskType: string;
  effectiveTargets: ResolvedRoleTarget[];
  recommendedTargets: ResolvedRoleTarget[];
  changed: boolean;
  readinessBlocked: boolean;
  fallbackReason?: string;
  weights: RouterWeights;
  scores: TargetScoreBreakdown[];
  excluded: Array<{ target: ResolvedRoleTarget; key: string; reason: string }>;
  shadowDiff: RouterShadowDiff;
}

function targetKey(target: ResolvedRoleTarget): string {
  return providerModelKey(target.provider, target.model);
}

function targetIdentifiers(target: ResolvedRoleTarget): string[] {
  const cleanProvider = target.provider.trim();
  const cleanModel = target.model?.trim();
  if (!cleanModel) return [cleanProvider];
  return [
    `${cleanProvider}::${cleanModel}`,
    `${cleanProvider}/${cleanModel}`,
    cleanProvider,
  ];
}

function matchesFilterList(target: ResolvedRoleTarget, list: readonly string[]): boolean {
  if (list.length === 0) return false;
  const set = new Set(list.map(item => item.trim()).filter(Boolean));
  return targetIdentifiers(target).some(id => set.has(id));
}

function cloneTarget(target: ResolvedRoleTarget): ResolvedRoleTarget {
  return {
    provider: target.provider,
    ...(target.model !== undefined ? { model: target.model } : {}),
    ...(target.reasoningEffort !== undefined ? { reasoningEffort: target.reasoningEffort } : {}),
  };
}

function normalizeWeights(partial?: Partial<RouterWeights>): RouterWeights {
  const merged: RouterWeights = {
    successRate: Math.max(0, partial?.successRate ?? DEFAULT_ROUTER_WEIGHTS.successRate),
    latency: Math.max(0, partial?.latency ?? DEFAULT_ROUTER_WEIGHTS.latency),
    cost: Math.max(0, partial?.cost ?? DEFAULT_ROUTER_WEIGHTS.cost),
    circuitHealth: Math.max(0, partial?.circuitHealth ?? DEFAULT_ROUTER_WEIGHTS.circuitHealth),
    currentLoad: Math.max(0, partial?.currentLoad ?? DEFAULT_ROUTER_WEIGHTS.currentLoad),
  };
  const total =
    merged.successRate +
    merged.latency +
    merged.cost +
    merged.circuitHealth +
    merged.currentLoad;
  if (total <= 0) {
    return { ...DEFAULT_ROUTER_WEIGHTS };
  }
  return {
    successRate: merged.successRate / total,
    latency: merged.latency / total,
    cost: merged.cost / total,
    circuitHealth: merged.circuitHealth / total,
    currentLoad: merged.currentLoad / total,
  };
}

function evaluatePoolTarget(
  target: ResolvedRoleTarget,
  poolSnapshot: PoolRuntimeSnapshot | undefined,
  nowMs: number
): {
  available: boolean;
  reason?: string;
  circuitState: CircuitBreakerState["state"];
  circuitHealth: number;
  activeLoad: number;
} {
  if (!poolSnapshot) {
    return {
      available: true,
      circuitState: "closed",
      circuitHealth: 1,
      activeLoad: 0,
    };
  }

  const key = targetKey(target);
  const circuit = poolSnapshot.circuits[key] ?? poolSnapshot.circuits[target.provider];

  let activeLoad = 0;
  for (const lease of poolSnapshot.activeLeases) {
    const expiresMs = Date.parse(lease.expiresAt);
    if (Number.isFinite(expiresMs) && expiresMs <= nowMs) continue;
    if (lease.key === key || lease.key === target.provider) {
      activeLoad += 1;
    }
  }
  if (activeLoad === 0 && poolSnapshot.activeLeases.length === 0) {
    activeLoad = poolSnapshot.summary.leasesByKey[key] ?? poolSnapshot.summary.leasesByKey[target.provider] ?? 0;
  }

  if (!circuit || circuit.state === "closed") {
    const threshold = Math.max(1, circuit?.failureThreshold ?? 3);
    const failures = circuit?.consecutiveFailures ?? 0;
    const circuitHealth =
      failures <= 0 ? 1 : Math.max(0.4, 1 - failures / (threshold * 1.5));
    return {
      available: true,
      circuitState: "closed",
      circuitHealth,
      activeLoad,
    };
  }

  if (circuit.state === "open") {
    const cooldownMs = circuit.cooldownUntil ? Date.parse(circuit.cooldownUntil) : 0;
    if (Number.isFinite(cooldownMs) && nowMs < cooldownMs) {
      return {
        available: false,
        reason: "circuit_open_cooldown",
        circuitState: "open",
        circuitHealth: 0,
        activeLoad,
      };
    }
    return {
      available: true,
      circuitState: "open",
      circuitHealth: 0.25,
      activeLoad,
    };
  }

  // half_open
  if (circuit.halfOpenProbeInFlight) {
    return {
      available: false,
      reason: "half_open_probe_in_flight",
      circuitState: "half_open",
      circuitHealth: 0,
      activeLoad,
    };
  }
  return {
    available: true,
    circuitState: "half_open",
    circuitHealth: 0.35,
    activeLoad,
  };
}

function findMatchingProfile(
  target: ResolvedRoleTarget,
  profiles: readonly CapabilityProfile[],
  role: string,
  taskType: string
): CapabilityProfile | undefined {
  const cleanProvider = target.provider.trim();
  const cleanModel = target.model?.trim() || null;
  const cleanRole = role.trim() || "default";
  const cleanTask = taskType.trim() || "default";

  // 1. Exact (provider, model, role, taskType)
  const exact = profiles.find(
    p =>
      p.providerId === cleanProvider &&
      (p.model ?? null) === cleanModel &&
      p.role === cleanRole &&
      p.taskType === cleanTask
  );
  if (exact) return exact;

  // 2. Same provider + model + role on "default" taskType
  if (cleanTask !== "default") {
    const defaultTask = profiles.find(
      p =>
        p.providerId === cleanProvider &&
        (p.model ?? null) === cleanModel &&
        p.role === cleanRole &&
        p.taskType === "default"
    );
    if (defaultTask) return defaultTask;
  }

  // 3. When target has no explicit model, match provider + role + taskType (highest sampleCount)
  if (cleanModel === null) {
    const byProviderRole = profiles
      .filter(p => p.providerId === cleanProvider && p.role === cleanRole && p.taskType === cleanTask)
      .sort((a, b) => b.sampleCount - a.sampleCount);
    if (byProviderRole[0]) return byProviderRole[0];

    if (cleanTask !== "default") {
      const byProviderDefaultTask = profiles
        .filter(p => p.providerId === cleanProvider && p.role === cleanRole && p.taskType === "default")
        .sort((a, b) => b.sampleCount - a.sampleCount);
      if (byProviderDefaultTask[0]) return byProviderDefaultTask[0];
    }
  }

  return undefined;
}

function orderListEquals(a: readonly ResolvedRoleTarget[], b: readonly ResolvedRoleTarget[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (targetKey(a[i]!) !== targetKey(b[i]!)) return false;
  }
  return true;
}

/**
 * Ranks provider/model targets using deterministic guardrails first (denyList, allowList,
 * circuit breakers, mandatory static fallback chain), followed by multi-objective scoring
 * over capability profiles and live pool runtime load.
 */
export function rankTargetsDynamically(options: RankTargetsOptions): DynamicRoutingResult {
  const nowMs = options.nowMs ?? Date.now();
  const taskType = (options.taskType ?? "default").trim() || "default";
  const weights = normalizeWeights(options.weights);
  const profileList = Array.isArray(options.profiles)
    ? options.profiles
    : (options.profiles as CapabilityProfilesSnapshot).profiles;

  const originalTargets = options.targets.map(cloneTarget);
  const allowList = (options.allowList ?? []).filter(Boolean);
  const denyList = (options.denyList ?? []).filter(Boolean);

  if (options.mode === "disabled") {
    return {
      mode: "disabled",
      role: options.role,
      taskType,
      effectiveTargets: originalTargets,
      recommendedTargets: originalTargets.map(cloneTarget),
      changed: false,
      readinessBlocked: false,
      weights,
      scores: [],
      excluded: [],
      shadowDiff: {
        wouldChange: false,
        originalOrder: originalTargets.map(targetKey),
        recommendedOrder: originalTargets.map(targetKey),
        excludedTargets: [],
        entries: originalTargets.map((t, idx) => ({
          provider: t.provider,
          ...(t.model ? { model: t.model } : {}),
          key: targetKey(t),
          originalIndex: idx,
          recommendedIndex: idx,
          rankDelta: 0,
          score: null,
        })),
      },
    };
  }

  // Step 1: Deterministic guardrails FIRST
  const excluded: Array<{ target: ResolvedRoleTarget; key: string; reason: string }> = [];
  const excludedReasonByKey = new Map<string, string>();
  const eligible: Array<{
    target: ResolvedRoleTarget;
    originalIndex: number;
    key: string;
    pool: ReturnType<typeof evaluatePoolTarget>;
    profile?: CapabilityProfile;
  }> = [];

  for (let i = 0; i < originalTargets.length; i++) {
    const target = originalTargets[i]!;
    const key = targetKey(target);

    if (denyList.length > 0 && matchesFilterList(target, denyList)) {
      excluded.push({ target: cloneTarget(target), key, reason: "deny_list" });
      excludedReasonByKey.set(key, "deny_list");
      continue;
    }

    if (allowList.length > 0 && !matchesFilterList(target, allowList)) {
      excluded.push({ target: cloneTarget(target), key, reason: "not_in_allow_list" });
      excludedReasonByKey.set(key, "not_in_allow_list");
      continue;
    }

    const pool = evaluatePoolTarget(target, options.poolSnapshot, nowMs);
    if (!pool.available) {
      const reason = pool.reason ?? "circuit_unavailable";
      excluded.push({ target: cloneTarget(target), key, reason });
      excludedReasonByKey.set(key, reason);
      continue;
    }

    const profile = findMatchingProfile(target, profileList, options.role, taskType);
    eligible.push({
      target,
      originalIndex: i,
      key,
      pool,
      profile,
    });
  }

  // Step 2: Multi-objective normalization across eligible targets
  const knownLatencies: number[] = [];
  const knownCosts: number[] = [];
  const loads: number[] = [];

  for (const item of eligible) {
    if (item.profile && item.profile.sampleCount > 0) {
      const lat = 0.7 * item.profile.p50DurationMs + 0.3 * item.profile.p95DurationMs;
      knownLatencies.push(lat);
      if (item.profile.avgKnownCostUsd !== null) {
        knownCosts.push(item.profile.avgKnownCostUsd);
      }
    }
    loads.push(item.pool.activeLoad);
  }

  const minLatency = knownLatencies.length > 0 ? Math.min(...knownLatencies) : 0;
  const maxLatency = knownLatencies.length > 0 ? Math.max(...knownLatencies) : 0;
  const minCost = knownCosts.length > 0 ? Math.min(...knownCosts) : 0;
  const maxCost = knownCosts.length > 0 ? Math.max(...knownCosts) : 0;
  const minLoad = loads.length > 0 ? Math.min(...loads) : 0;
  const maxLoad = loads.length > 0 ? Math.max(...loads) : 0;

  const scored = eligible.map(item => {
    const p = item.profile;
    const hasProfile = Boolean(p && p.sampleCount > 0);
    const successScore = p && p.sampleCount > 0 ? p.successRate : 0.5;

    let latencyScore = 0.5;
    if (p && p.sampleCount > 0) {
      const lat = 0.7 * p.p50DurationMs + 0.3 * p.p95DurationMs;
      latencyScore =
        maxLatency === minLatency
          ? 1
          : 1 - (lat - minLatency) / (maxLatency - minLatency);
    }

    // Honest cost accounting: missing cost is NEVER fabricated as $0; treat as neutral 0.5.
    const costKnown = Boolean(p && p.avgKnownCostUsd !== null);
    let costScore = 0.5;
    if (p && p.avgKnownCostUsd !== null) {
      costScore =
        maxCost === minCost
          ? 1
          : 1 - (p.avgKnownCostUsd - minCost) / (maxCost - minCost);
    }

    const circuitHealthScore = item.pool.circuitHealth;
    const loadScore =
      maxLoad === minLoad
        ? (item.pool.activeLoad === 0 ? 1 : 0.5)
        : 1 - (item.pool.activeLoad - minLoad) / (maxLoad - minLoad);

    const totalScore = Number(
      (
        weights.successRate * successScore +
        weights.latency * latencyScore +
        weights.cost * costScore +
        weights.circuitHealth * circuitHealthScore +
        weights.currentLoad * loadScore
      ).toFixed(6)
    );

    const breakdown: TargetScoreBreakdown = {
      key: item.key,
      provider: item.target.provider,
      ...(item.target.model ? { model: item.target.model } : {}),
      totalScore,
      hasProfile,
      costKnown,
      avgKnownCostUsd: p?.avgKnownCostUsd ?? null,
      p50DurationMs: p ? p.p50DurationMs : null,
      p95DurationMs: p ? p.p95DurationMs : null,
      successRate: p ? p.successRate : null,
      firstPassRate: p ? p.firstPassRate : null,
      activeLoad: item.pool.activeLoad,
      circuitState: item.pool.circuitState,
      components: {
        successRate: Number(successScore.toFixed(4)),
        latency: Number(latencyScore.toFixed(4)),
        cost: Number(costScore.toFixed(4)),
        circuitHealth: Number(circuitHealthScore.toFixed(4)),
        currentLoad: Number(loadScore.toFixed(4)),
      },
    };

    return {
      ...item,
      breakdown,
    };
  });

  scored.sort((a, b) => {
    if (b.breakdown.totalScore !== a.breakdown.totalScore) {
      return b.breakdown.totalScore - a.breakdown.totalScore;
    }
    const fpA = a.profile?.firstPassRate ?? 0;
    const fpB = b.profile?.firstPassRate ?? 0;
    if (fpB !== fpA) return fpB - fpA;
    return a.originalIndex - b.originalIndex;
  });

  const recommendedTargets: ResolvedRoleTarget[] = scored.map(s => cloneTarget(s.target));
  const seenKeys = new Set(recommendedTargets.map(targetKey));

  // Step 3: Preserve mandatory static fallback chain at the end so routing never degrades to zero targets
  let guardrailFallbackReason: string | undefined;
  const staticFallbackPool = (options.fallbackTargets ?? originalTargets).map(cloneTarget);

  if (options.fallbackTargets) {
    for (const fb of staticFallbackPool) {
      const fbKey = targetKey(fb);
      if (seenKeys.has(fbKey)) continue;
      if (denyList.length > 0 && matchesFilterList(fb, denyList)) continue;
      if (allowList.length > 0 && !matchesFilterList(fb, allowList)) continue;
      const pool = evaluatePoolTarget(fb, options.poolSnapshot, nowMs);
      if (!pool.available && recommendedTargets.length > 0) continue;
      recommendedTargets.push(fb);
      seenKeys.add(fbKey);
    }
  }

  if (recommendedTargets.length === 0) {
    // All primary targets were filtered (e.g. circuits open); fall back to non-denied static fallback chain
    const nonDeniedFallback = staticFallbackPool.filter(
      fb => !(denyList.length > 0 && matchesFilterList(fb, denyList))
    );
    if (nonDeniedFallback.length > 0) {
      for (const fb of nonDeniedFallback) {
        const fbKey = targetKey(fb);
        if (!seenKeys.has(fbKey)) {
          recommendedTargets.push(fb);
          seenKeys.add(fbKey);
        }
      }
      guardrailFallbackReason = "guardrail_fallback_chain_preserved";
    }
  }

  const scoreByKey = new Map<string, number>(
    scored.map(s => [s.key, s.breakdown.totalScore])
  );
  const recommendedIdxByKey = new Map<string, number>();
  recommendedTargets.forEach((t, idx) => {
    const k = targetKey(t);
    if (!recommendedIdxByKey.has(k)) recommendedIdxByKey.set(k, idx);
  });

  const shadowDiffEntries: RouterShadowDiffEntry[] = originalTargets.map((t, idx) => {
    const key = targetKey(t);
    const recIdx = recommendedIdxByKey.get(key) ?? null;
    return {
      provider: t.provider,
      ...(t.model ? { model: t.model } : {}),
      key,
      originalIndex: idx,
      recommendedIndex: recIdx,
      rankDelta: recIdx !== null ? idx - recIdx : null,
      ...(excludedReasonByKey.has(key) ? { excludedReason: excludedReasonByKey.get(key) } : {}),
      score: scoreByKey.get(key) ?? null,
    };
  });

  const wouldChange = !orderListEquals(originalTargets, recommendedTargets);
  const shadowDiff: RouterShadowDiff = {
    wouldChange,
    originalOrder: originalTargets.map(targetKey),
    recommendedOrder: recommendedTargets.map(targetKey),
    excludedTargets: excluded.map(e => ({ key: e.key, reason: e.reason })),
    entries: shadowDiffEntries,
  };

  if (options.mode === "shadow") {
    return {
      mode: "shadow",
      role: options.role,
      taskType,
      effectiveTargets: originalTargets,
      recommendedTargets,
      changed: false,
      readinessBlocked: false,
      weights,
      scores: scored.map(s => s.breakdown),
      excluded,
      shadowDiff,
    };
  }

  // Active mode: enforce Data Readiness Gate hard invariant
  const readinessBlocked =
    options.readinessReady === false || options.readiness?.ready === false;

  if (readinessBlocked) {
    return {
      mode: "active",
      role: options.role,
      taskType,
      effectiveTargets: originalTargets,
      recommendedTargets,
      changed: false,
      readinessBlocked: true,
      fallbackReason: "cold_start_blocked",
      weights,
      scores: scored.map(s => s.breakdown),
      excluded,
      shadowDiff,
    };
  }

  return {
    mode: "active",
    role: options.role,
    taskType,
    effectiveTargets: recommendedTargets,
    recommendedTargets,
    changed: wouldChange,
    readinessBlocked: false,
    ...(guardrailFallbackReason ? { fallbackReason: guardrailFallbackReason } : {}),
    weights,
    scores: scored.map(s => s.breakdown),
    excluded,
    shadowDiff,
  };
}
