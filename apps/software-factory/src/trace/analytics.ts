import type { TraceDetail } from "./api.js";
import type { TraceEvent, TraceKind, TraceStatus } from "./model.js";
import type { TraceSpan } from "./project.js";

export type FailureMode =
  | "delivery_failed"
  | "delivery_unconfirmed"
  | "provider_error"
  | "timeout"
  | "scope_violation"
  | "check_failed"
  | "approval_expired"
  | "dependency_blocked"
  | "resource_unavailable"
  | "crash_unconfirmed"
  | "unknown";

export type CheckDiffOutcome =
  | "fixed"
  | "regressed"
  | "unchanged"
  | "added"
  | "removed"
  | "changed";

export interface FieldDelta {
  field: string;
  from?: string;
  to?: string;
}

export interface RouteDelta {
  spanIdA?: string;
  spanIdB?: string;
  kind: TraceKind;
  stage?: string;
  nodeId?: string;
  role?: string;
  providerFrom?: string;
  providerTo?: string;
  modelFrom?: string;
  modelTo?: string;
}

export interface SpanDiff {
  key: string;
  spanIdA?: string;
  spanIdB?: string;
  presence: "both" | "only_a" | "only_b";
  kind: TraceKind;
  stage?: string;
  nodeId?: string;
  role?: string;
  tool?: string;
  statusA?: TraceStatus;
  statusB?: TraceStatus;
  statusChanged: boolean;
  statusTransition: string | null;
  providerDelta?: { from?: string; to?: string };
  modelDelta?: { from?: string; to?: string };
  inputDelta?: { from?: string; to?: string };
  reasonDelta?: { from?: string; to?: string };
  durationMsA: number | null;
  durationMsB: number | null;
  durationDeltaMs: number | null;
  waitingMsA: number | null;
  waitingMsB: number | null;
  waitingDeltaMs: number | null;
  costUsdA: number | null;
  costUsdB: number | null;
  costDeltaUsd: number | null;
}

export interface CheckDiff {
  key: string;
  spanIdA?: string;
  spanIdB?: string;
  nodeId?: string;
  stage?: string;
  statusA?: TraceStatus;
  statusB?: TraceStatus;
  outcome: CheckDiffOutcome;
  reasonA?: string;
  reasonB?: string;
  durationDeltaMs: number | null;
}

export interface RunComparison {
  runIdA: string;
  runIdB: string;
  traceIdA: string;
  traceIdB: string;
  statusTransition: { from: TraceStatus; to: TraceStatus; changed: boolean };
  localTransition: { from: string; to: string; changed: boolean };
  deliveryTransition: { from: string; to: string; changed: boolean };
  liveTransition: { from: string; to: string; changed: boolean };
  configDeltas: FieldDelta[];
  inputDeltas: Array<{
    spanId: string;
    nodeId?: string;
    field: "inputDigest" | "outputDigest";
    from?: string;
    to?: string;
  }>;
  routeDeltas: RouteDelta[];
  firstDivergenceSpanId: string | null;
  firstDivergence: {
    spanId: string;
    spanIdA?: string;
    spanIdB?: string;
    kind: TraceKind;
    stage?: string;
    nodeId?: string;
    reason: string;
  } | null;
  checkDiffs: CheckDiff[];
  spanDiffs: SpanDiff[];
  durationMsA: number | null;
  durationMsB: number | null;
  durationDeltaMs: number | null;
  waitingMsA: number | null;
  waitingMsB: number | null;
  waitingDeltaMs: number | null;
  knownCostUsdA: number | null;
  knownCostUsdB: number | null;
  knownCostDeltaUsd: number | null;
}

export interface CriticalPathSpan {
  runId: string;
  spanId: string;
  kind: TraceKind;
  stage?: string;
  nodeId?: string;
  role?: string;
  providerId?: string;
  model?: string;
  status: TraceStatus;
  activeMs: number;
  waitingMs: number;
  totalMs: number;
  selfMs: number;
  shareOfCriticalPath: number;
}

export interface NodeTimingSummary {
  nodeId: string;
  runCount: number;
  spanCount: number;
  totalMs: number;
  activeMs: number;
  waitingMs: number;
  maxDurationMs: number;
  avgDurationMs: number;
}

export interface StageTimingSummary {
  stage: string;
  runCount: number;
  spanCount: number;
  totalMs: number;
  activeMs: number;
  waitingMs: number;
  avgDurationMs: number;
}

export interface CriticalPathAnalysis {
  runCount: number;
  totalDurationMs: number;
  activeExecutionMs: number;
  waitingMs: number;
  waitRatio: number;
  criticalPath: {
    totalMs: number;
    activeMs: number;
    waitingMs: number;
    spans: CriticalPathSpan[];
  };
  bottleneckSpans: CriticalPathSpan[];
  slowestNodes: NodeTimingSummary[];
  slowestStages: StageTimingSummary[];
  perRun: Array<{
    runId: string;
    status: TraceStatus;
    totalDurationMs: number;
    activeExecutionMs: number;
    waitingMs: number;
  }>;
}

export interface RetryChainStep {
  spanId: string;
  kind: TraceKind;
  type: string;
  attempt?: number;
  providerId?: string;
  model?: string;
  status: TraceStatus;
  reason?: string;
}

export interface TraceDiagnosis {
  stopReason?: string;
  runId: string;
  status: TraceStatus;
  healthy: boolean;
  firstFailureSpan: {
    spanId: string;
    kind: TraceKind;
    type: string;
    status: TraceStatus;
    stage?: string;
    nodeId?: string;
    role?: string;
    providerId?: string;
    model?: string;
    reason?: string;
    startSeq: number;
    endSeq?: number;
  } | null;
  failureMode: FailureMode | null;
  retryChain: RetryChainStep[];
  fallbackAttempted: boolean;
  affectedNodeIds: string[];
  affectedSpans: string[];
  coverageIssues: string[];
  remediationHints: string[];
}

export interface CostBucket {
  key: string;
  spanCount: number;
  reportedCostSpans: number;
  unreportedCostSpans: number;
  totalKnownCostUsd: number;
  costComplete: boolean;
  reportedTokenSpans: number;
  unreportedTokenSpans: number;
  totalKnownTokensIn: number;
  totalKnownTokensOut: number;
  tokensComplete: boolean;
}

export interface RequirementCostBucket extends CostBucket {
  runCount: number;
  reportedRuns: number;
  unreportedRuns: number;
}

export interface AdapterToolCoverage {
  adapter: string;
  toolSpanCount: number;
  coveredDispatchCount: number;
  opaqueDispatchCount: number;
  coverageRatio: number;
}

export interface CostAndCoverageSummary {
  totalRuns: number;
  reportedRuns: number;
  unreportedRuns: number;
  complete: boolean;
  totalKnownCostUsd: number;
  tokensReportedRuns: number;
  tokensUnreportedRuns: number;
  tokensComplete: boolean;
  totalKnownTokensIn: number;
  totalKnownTokensOut: number;
  byRequirement: Record<string, RequirementCostBucket>;
  byRole: Record<string, CostBucket>;
  byProviderModel: Record<string, CostBucket>;
  byNode: Record<string, CostBucket>;
  toolCoverage: {
    toolSpanCount: number;
    coveredDispatchCount: number;
    opaqueDispatchCount: number;
    coverageRatio: number;
    byAdapter: Record<string, AdapterToolCoverage>;
  };
}

const PASSED_STATUSES = new Set<TraceStatus>(["passed", "confirmed"]);
const FAILED_STATUSES = new Set<TraceStatus>(["failed", "blocked", "rejected", "stale"]);
const FAILURE_OR_UNKNOWN = new Set<TraceStatus>(["failed", "blocked", "rejected", "stale", "unknown"]);
const CONTAINER_KINDS = new Set<TraceKind>(["run", "stage"]);

function finiteNum(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function spanTiming(span: TraceSpan): { activeMs: number; waitingMs: number; reported: boolean } {
  const explicitWait = finiteNum(span.waitingMs);
  const explicitDuration = finiteNum(span.durationMs);
  if (span.kind === "wait") {
    if (explicitWait !== undefined || explicitDuration !== undefined) {
      return { activeMs: 0, waitingMs: explicitWait ?? explicitDuration ?? 0, reported: true };
    }
  } else if (explicitDuration !== undefined || explicitWait !== undefined) {
    return { activeMs: explicitDuration ?? 0, waitingMs: explicitWait ?? 0, reported: true };
  }
  if (span.startedAt && span.finishedAt) {
    const start = Date.parse(span.startedAt);
    const end = Date.parse(span.finishedAt);
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
      const elapsed = end - start;
      return span.kind === "wait"
        ? { activeMs: 0, waitingMs: elapsed, reported: true }
        : { activeMs: elapsed, waitingMs: 0, reported: true };
    }
  }
  return { activeMs: 0, waitingMs: 0, reported: false };
}

function spanChildrenMap(spans: readonly TraceSpan[]): Map<string, TraceSpan[]> {
  const children = new Map<string, TraceSpan[]>();
  for (const span of spans) {
    if (!span.parentSpanId || span.superseded) continue;
    const list = children.get(span.parentSpanId) ?? [];
    list.push(span);
    children.set(span.parentSpanId, list);
  }
  return children;
}

function extractRunTimings(detail: TraceDetail): {
  activeMs: number | null;
  waitingMs: number | null;
  totalMs: number | null;
} {
  const spans = detail.projection.spans.filter(s => !s.superseded);
  const runSpan = spans.find(s => s.kind === "run" && s.spanId === "run") ?? spans.find(s => s.kind === "run");
  const children = spanChildrenMap(spans);

  const sumNonOverlapping = (span: TraceSpan): { activeMs: number; waitingMs: number; hasWait: boolean; hasActive: boolean } => {
    const kids = children.get(span.spanId) ?? [];
    const own = spanTiming(span);
    if (kids.length === 0) {
      return {
        activeMs: own.activeMs,
        waitingMs: own.waitingMs,
        hasWait: span.kind === "wait" || finiteNum(span.waitingMs) !== undefined,
        hasActive: own.reported && span.kind !== "wait",
      };
    }
    let childActive = 0;
    let childWait = 0;
    let hasWait = span.kind === "wait" || finiteNum(span.waitingMs) !== undefined;
    let hasActive = false;
    for (const child of kids) {
      const res = sumNonOverlapping(child);
      childActive += res.activeMs;
      childWait += res.waitingMs;
      hasWait ||= res.hasWait;
      hasActive ||= res.hasActive;
    }
    const activeMs = own.reported && finiteNum(span.durationMs) !== undefined
      ? Math.max(own.activeMs, childActive)
      : childActive > 0 ? childActive : own.activeMs;
    const waitingMs = own.reported && finiteNum(span.waitingMs) !== undefined
      ? Math.max(own.waitingMs, childWait)
      : childWait > 0 ? childWait : own.waitingMs;
    return {
      activeMs,
      waitingMs,
      hasWait,
      hasActive: hasActive || (own.reported && span.kind !== "wait"),
    };
  };

  if (runSpan) {
    const runOwn = spanTiming(runSpan);
    const hasExplicitRunDuration = finiteNum(runSpan.durationMs) !== undefined;
    const hasExplicitRunWait = finiteNum(runSpan.waitingMs) !== undefined;
    const nonRunRoots = spans.filter(s => s.spanId !== runSpan.spanId && (!s.parentSpanId || s.parentSpanId === runSpan.spanId));
    let subActive = 0;
    let subWait = 0;
    let subHasActive = false;
    let subHasWait = false;
    for (const root of nonRunRoots) {
      const r = sumNonOverlapping(root);
      subActive += r.activeMs;
      subWait += r.waitingMs;
      subHasActive ||= r.hasActive;
      subHasWait ||= r.hasWait;
    }
    const activeMs = hasExplicitRunDuration
      ? runOwn.activeMs
      : subHasActive
        ? subActive
        : runOwn.reported ? runOwn.activeMs : null;
    const waitingMs = hasExplicitRunWait
      ? runOwn.waitingMs
      : subHasWait
        ? subWait
        : activeMs !== null ? 0 : null;
    const totalMs = activeMs !== null || waitingMs !== null ? (activeMs ?? 0) + (waitingMs ?? 0) : null;
    return { activeMs, waitingMs, totalMs };
  }

  let activeMs = 0;
  let waitingMs = 0;
  let anyActive = false;
  let anyWait = false;
  const spanIds = new Set(spans.map(s => s.spanId));
  for (const s of spans) {
    if (s.parentSpanId && spanIds.has(s.parentSpanId)) continue;
    const r = sumNonOverlapping(s);
    activeMs += r.activeMs;
    waitingMs += r.waitingMs;
    anyActive ||= r.hasActive;
    anyWait ||= r.hasWait;
  }
  const activeOut = anyActive ? activeMs : null;
  const waitOut = anyWait ? waitingMs : anyActive ? 0 : null;
  return {
    activeMs: activeOut,
    waitingMs: waitOut,
    totalMs: activeOut !== null || waitOut !== null ? (activeOut ?? 0) + (waitOut ?? 0) : null,
  };
}

function sumSpanCosts(spans: readonly TraceSpan[]): { knownCostUsd: number | null; complete: boolean } {
  let sum = 0;
  let reported = 0;
  let workSpans = 0;
  for (const s of spans) {
    if (s.superseded) continue;
    if (s.kind === "agent" || s.kind === "tool" || s.kind === "decision") workSpans++;
    const cost = finiteNum(s.costUsd);
    if (cost !== undefined) {
      sum += cost;
      reported++;
    }
  }
  if (reported === 0) return { knownCostUsd: null, complete: false };
  return { knownCostUsd: sum, complete: workSpans === 0 || reported >= workSpans };
}

function alignKey(span: TraceSpan, includeTool: boolean): string {
  return JSON.stringify([
    span.kind,
    span.stage ?? "",
    span.nodeId ?? "",
    span.role ?? "",
    includeTool ? (span.tool ?? "") : "",
  ]);
}

function alignSpans(spansA: readonly TraceSpan[], spansB: readonly TraceSpan[]): Array<{ a?: TraceSpan; b?: TraceSpan }> {
  const sortedA = [...spansA].sort((x, y) => x.startSeq - y.startSeq);
  const sortedB = [...spansB].sort((x, y) => x.startSeq - y.startSeq);
  const usedA = new Set<number>();
  const usedB = new Set<number>();
  const pairs: Array<{ a?: TraceSpan; b?: TraceSpan; order: number }> = [];

  // Pass 1: exact spanId + kind match
  const bBySpanId = new Map<string, number>();
  sortedB.forEach((b, idx) => {
    if (!bBySpanId.has(b.spanId)) bBySpanId.set(b.spanId, idx);
  });
  sortedA.forEach((a, idxA) => {
    const idxB = bBySpanId.get(a.spanId);
    if (idxB !== undefined && !usedB.has(idxB) && sortedB[idxB]!.kind === a.kind) {
      usedA.add(idxA);
      usedB.add(idxB);
      pairs.push({ a, b: sortedB[idxB], order: Math.min(a.startSeq, sortedB[idxB]!.startSeq) });
    }
  });

  // Pass 2 & 3: align by (kind, stage, nodeId, role, [tool]) in occurrence order
  for (const includeTool of [true, false]) {
    const bBuckets = new Map<string, number[]>();
    sortedB.forEach((b, idxB) => {
      if (usedB.has(idxB)) return;
      const key = alignKey(b, includeTool);
      const bucket = bBuckets.get(key) ?? [];
      bucket.push(idxB);
      bBuckets.set(key, bucket);
    });
    sortedA.forEach((a, idxA) => {
      if (usedA.has(idxA)) return;
      const bucket = bBuckets.get(alignKey(a, includeTool));
      const idxB = bucket?.shift();
      if (idxB !== undefined) {
        usedA.add(idxA);
        usedB.add(idxB);
        pairs.push({ a, b: sortedB[idxB], order: Math.min(a.startSeq, sortedB[idxB]!.startSeq) });
      }
    });
  }

  sortedA.forEach((a, idxA) => {
    if (!usedA.has(idxA)) pairs.push({ a, order: a.startSeq });
  });
  sortedB.forEach((b, idxB) => {
    if (!usedB.has(idxB)) pairs.push({ b, order: b.startSeq });
  });

  pairs.sort((x, y) => x.order - y.order);
  return pairs.map(({ a, b }) => ({ a, b }));
}

function eventsBySpan(events: readonly TraceEvent[]): Map<string, TraceEvent[]> {
  const map = new Map<string, TraceEvent[]>();
  for (const ev of [...events].sort((a, b) => a.seq - b.seq)) {
    const list = map.get(ev.spanId) ?? [];
    list.push(ev);
    map.set(ev.spanId, list);
  }
  return map;
}

function earliestDivergenceSeq(
  diff: SpanDiff,
  spanA: TraceSpan | undefined,
  spanB: TraceSpan | undefined,
  eventsA: Map<string, TraceEvent[]>,
  eventsB: Map<string, TraceEvent[]>,
): { seq: number; reason: string } | null {
  const reasons: string[] = [];
  if (diff.presence !== "both") reasons.push(diff.presence === "only_a" ? "span_removed" : "span_added");
  if (diff.modelDelta) reasons.push("model_changed");
  if (diff.providerDelta) reasons.push("provider_changed");
  if (diff.inputDelta) reasons.push("input_changed");
  if (diff.statusChanged) reasons.push("status_changed");
  if (diff.reasonDelta && !diff.statusChanged) reasons.push("reason_changed");
  if (reasons.length === 0) return null;

  if (spanA && spanB) {
    const listA = eventsA.get(spanA.spanId) ?? [];
    const listB = eventsB.get(spanB.spanId) ?? [];
    const maxLen = Math.max(listA.length, listB.length);
    for (let i = 0; i < maxLen; i++) {
      const evA = listA[i];
      const evB = listB[i];
      if (!evA || !evB) {
        return { seq: evA?.seq ?? evB?.seq ?? Math.min(spanA.startSeq, spanB.startSeq), reason: reasons.join(",") };
      }
      if (
        evA.status !== evB.status ||
        evA.providerId !== evB.providerId ||
        evA.model !== evB.model ||
        evA.inputDigest !== evB.inputDigest ||
        evA.reason !== evB.reason
      ) {
        return { seq: Math.min(evA.seq, evB.seq), reason: reasons.join(",") };
      }
    }
  }

  const startMin = Math.min(spanA?.startSeq ?? Infinity, spanB?.startSeq ?? Infinity);
  if (diff.presence !== "both" || diff.modelDelta || diff.providerDelta || diff.inputDelta) {
    return { seq: startMin, reason: reasons.join(",") };
  }
  const endMin = Math.min(
    spanA?.endSeq ?? spanA?.startSeq ?? Infinity,
    spanB?.endSeq ?? spanB?.startSeq ?? Infinity,
  );
  return { seq: endMin, reason: reasons.join(",") };
}

/**
 * Compares two runs across aligned spans, route/model/config deltas, check diffs,
 * first divergence point, and honest timing/cost deltas.
 */
export function compareRuns(traceA: TraceDetail, traceB: TraceDetail): RunComparison {
  const aligned = alignSpans(traceA.projection.spans, traceB.projection.spans);
  const eventsA = eventsBySpan(traceA.events);
  const eventsB = eventsBySpan(traceB.events);

  const spanDiffs: SpanDiff[] = [];
  const routeDeltas: RouteDelta[] = [];
  const inputDeltas: RunComparison["inputDeltas"] = [];
  const checkDiffs: CheckDiff[] = [];

  let firstCandidate: {
    seq: number;
    containerRank: number;
    spanId: string;
    spanIdA?: string;
    spanIdB?: string;
    kind: TraceKind;
    stage?: string;
    nodeId?: string;
    reason: string;
  } | null = null;

  for (const { a, b } of aligned) {
    const ref = b ?? a!;
    const presence: SpanDiff["presence"] = a && b ? "both" : a ? "only_a" : "only_b";
    const statusA = a?.status;
    const statusB = b?.status;
    const statusChanged = presence !== "both" || statusA !== statusB;
    const statusTransition = presence === "only_a"
      ? `only_a:${statusA}`
      : presence === "only_b"
        ? `only_b:${statusB}`
        : statusA !== statusB
          ? `${statusA} -> ${statusB}`
          : null;

    const providerDelta = a && b && a.providerId !== b.providerId
      ? { from: a.providerId, to: b.providerId }
      : undefined;
    const modelDelta = a && b && a.model !== b.model
      ? { from: a.model, to: b.model }
      : undefined;
    const inputDelta = a && b && a.inputDigest !== b.inputDigest
      ? { from: a.inputDigest, to: b.inputDigest }
      : undefined;
    const reasonDelta = a && b && a.reason !== b.reason
      ? { from: a.reason, to: b.reason }
      : undefined;

    const timingA = a ? spanTiming(a) : undefined;
    const timingB = b ? spanTiming(b) : undefined;
    const durationMsA = timingA?.reported ? timingA.activeMs : null;
    const durationMsB = timingB?.reported ? timingB.activeMs : null;
    const durationDeltaMs = durationMsA !== null && durationMsB !== null ? durationMsB - durationMsA : null;

    const waitA = a && finiteNum(a.waitingMs) !== undefined ? finiteNum(a.waitingMs)! : timingA?.reported && a?.kind === "wait" ? timingA.waitingMs : null;
    const waitB = b && finiteNum(b.waitingMs) !== undefined ? finiteNum(b.waitingMs)! : timingB?.reported && b?.kind === "wait" ? timingB.waitingMs : null;
    const waitingDeltaMs = waitA !== null && waitB !== null ? waitB - waitA : null;

    const costA = a && finiteNum(a.costUsd) !== undefined ? finiteNum(a.costUsd)! : null;
    const costB = b && finiteNum(b.costUsd) !== undefined ? finiteNum(b.costUsd)! : null;
    const costDeltaUsd = costA !== null && costB !== null ? costB - costA : null;

    const diff: SpanDiff = {
      key: ref.spanId,
      spanIdA: a?.spanId,
      spanIdB: b?.spanId,
      presence,
      kind: ref.kind,
      stage: ref.stage ?? a?.stage,
      nodeId: ref.nodeId ?? a?.nodeId,
      role: ref.role ?? a?.role,
      tool: ref.tool ?? a?.tool,
      statusA,
      statusB,
      statusChanged,
      statusTransition,
      providerDelta,
      modelDelta,
      inputDelta,
      reasonDelta,
      durationMsA,
      durationMsB,
      durationDeltaMs,
      waitingMsA: waitA,
      waitingMsB: waitB,
      waitingDeltaMs,
      costUsdA: costA,
      costUsdB: costB,
      costDeltaUsd,
    };
    spanDiffs.push(diff);

    if (providerDelta || modelDelta) {
      routeDeltas.push({
        spanIdA: a?.spanId,
        spanIdB: b?.spanId,
        kind: ref.kind,
        stage: diff.stage,
        nodeId: diff.nodeId,
        role: diff.role,
        providerFrom: a?.providerId,
        providerTo: b?.providerId,
        modelFrom: a?.model,
        modelTo: b?.model,
      });
    }
    if (inputDelta) {
      inputDeltas.push({
        spanId: ref.spanId,
        nodeId: diff.nodeId,
        field: "inputDigest",
        from: inputDelta.from,
        to: inputDelta.to,
      });
    }
    if (a && b && a.outputDigest !== b.outputDigest) {
      inputDeltas.push({
        spanId: ref.spanId,
        nodeId: diff.nodeId,
        field: "outputDigest",
        from: a.outputDigest,
        to: b.outputDigest,
      });
    }

    if (ref.kind === "check") {
      let outcome: CheckDiffOutcome = "changed";
      if (presence === "only_a") outcome = "removed";
      else if (presence === "only_b") outcome = "added";
      else if (statusA === statusB) outcome = "unchanged";
      else if (statusA && statusB && FAILED_STATUSES.has(statusA) && PASSED_STATUSES.has(statusB)) outcome = "fixed";
      else if (statusA && statusB && PASSED_STATUSES.has(statusA) && FAILED_STATUSES.has(statusB)) outcome = "regressed";
      checkDiffs.push({
        key: ref.spanId,
        spanIdA: a?.spanId,
        spanIdB: b?.spanId,
        nodeId: diff.nodeId,
        stage: diff.stage,
        statusA,
        statusB,
        outcome,
        reasonA: a?.reason,
        reasonB: b?.reason,
        durationDeltaMs,
      });
    }

    const div = earliestDivergenceSeq(diff, a, b, eventsA, eventsB);
    if (div) {
      const containerRank = ref.kind === "run" ? 2 : ref.kind === "stage" ? 1 : 0;
      if (
        !firstCandidate ||
        div.seq < firstCandidate.seq ||
        (div.seq === firstCandidate.seq && containerRank < firstCandidate.containerRank)
      ) {
        firstCandidate = {
          seq: div.seq,
          containerRank,
          spanId: a?.spanId ?? b!.spanId,
          spanIdA: a?.spanId,
          spanIdB: b?.spanId,
          kind: ref.kind,
          stage: diff.stage,
          nodeId: diff.nodeId,
          reason: div.reason,
        };
      }
    }
  }

  const configDeltas: FieldDelta[] = [];
  for (const field of ["specId", "workflowVersion", "pipelineId", "requirementId", "projectId", "factoryId"] as const) {
    const valA = traceA.summary[field];
    const valB = traceB.summary[field];
    if (valA !== valB) configDeltas.push({ field, from: valA, to: valB });
  }

  const runTimingA = extractRunTimings(traceA);
  const runTimingB = extractRunTimings(traceB);
  const runCostA = sumSpanCosts(traceA.projection.spans);
  const runCostB = sumSpanCosts(traceB.projection.spans);

  return {
    runIdA: traceA.summary.runId,
    runIdB: traceB.summary.runId,
    traceIdA: traceA.summary.traceId,
    traceIdB: traceB.summary.traceId,
    statusTransition: {
      from: traceA.summary.status,
      to: traceB.summary.status,
      changed: traceA.summary.status !== traceB.summary.status,
    },
    localTransition: {
      from: traceA.summary.local,
      to: traceB.summary.local,
      changed: traceA.summary.local !== traceB.summary.local,
    },
    deliveryTransition: {
      from: traceA.summary.delivery,
      to: traceB.summary.delivery,
      changed: traceA.summary.delivery !== traceB.summary.delivery,
    },
    liveTransition: {
      from: traceA.summary.live,
      to: traceB.summary.live,
      changed: traceA.summary.live !== traceB.summary.live,
    },
    configDeltas,
    inputDeltas,
    routeDeltas,
    firstDivergenceSpanId: firstCandidate?.spanId ?? null,
    firstDivergence: firstCandidate
      ? {
          spanId: firstCandidate.spanId,
          spanIdA: firstCandidate.spanIdA,
          spanIdB: firstCandidate.spanIdB,
          kind: firstCandidate.kind,
          stage: firstCandidate.stage,
          nodeId: firstCandidate.nodeId,
          reason: firstCandidate.reason,
        }
      : null,
    checkDiffs,
    spanDiffs,
    durationMsA: runTimingA.totalMs,
    durationMsB: runTimingB.totalMs,
    durationDeltaMs:
      runTimingA.totalMs !== null && runTimingB.totalMs !== null
        ? runTimingB.totalMs - runTimingA.totalMs
        : null,
    waitingMsA: runTimingA.waitingMs,
    waitingMsB: runTimingB.waitingMs,
    waitingDeltaMs:
      runTimingA.waitingMs !== null && runTimingB.waitingMs !== null
        ? runTimingB.waitingMs - runTimingA.waitingMs
        : null,
    knownCostUsdA: runCostA.knownCostUsd,
    knownCostUsdB: runCostB.knownCostUsd,
    knownCostDeltaUsd:
      runCostA.knownCostUsd !== null && runCostB.knownCostUsd !== null
        ? runCostB.knownCostUsd - runCostA.knownCostUsd
        : null,
  };
}

interface DagSegment {
  runId: string;
  span: TraceSpan;
  activeMs: number;
  waitingMs: number;
  totalMs: number;
  selfMs: number;
}

function collectExecutionSegments(detail: TraceDetail): DagSegment[] {
  const spans = detail.projection.spans.filter(s => !s.superseded && s.kind !== "run");
  const children = spanChildrenMap(detail.projection.spans);

  const hasTimedDescendant = (span: TraceSpan): boolean => {
    for (const child of children.get(span.spanId) ?? []) {
      const t = spanTiming(child);
      if ((t.activeMs + t.waitingMs) > 0 || hasTimedDescendant(child)) return true;
    }
    return false;
  };

  const segments: DagSegment[] = [];
  for (const span of spans) {
    const kids = children.get(span.spanId) ?? [];
    // Expand stage and dispatch containers when their children carry timing,
    // keeping leaf spans (and agent/check/gate/wait spans with own timing).
    if ((span.kind === "stage" || span.kind === "dispatch") && kids.length > 0 && hasTimedDescendant(span)) {
      continue;
    }
    const timing = spanTiming(span);
    const childSum = kids.reduce((acc, c) => {
      const ct = spanTiming(c);
      return acc + ct.activeMs + ct.waitingMs;
    }, 0);
    // If an agent/check span has timed tool children, prefer recording the leaf tool
    // children for DAG critical path or retain only unattributed selfMs if needed.
    if (span.kind !== "gate" && kids.length > 0 && hasTimedDescendant(span)) {
      const total = timing.activeMs + timing.waitingMs;
      const selfMs = Math.max(0, total - childSum);
      if (selfMs <= 0) continue;
      segments.push({
        runId: detail.summary.runId,
        span,
        activeMs: Math.min(timing.activeMs, selfMs),
        waitingMs: Math.max(0, selfMs - Math.min(timing.activeMs, selfMs)),
        totalMs: selfMs,
        selfMs,
      });
      continue;
    }
    const totalMs = timing.activeMs + timing.waitingMs;
    if (totalMs <= 0 && !timing.reported) continue;
    segments.push({
      runId: detail.summary.runId,
      span,
      activeMs: timing.activeMs,
      waitingMs: timing.waitingMs,
      totalMs,
      selfMs: totalMs,
    });
  }
  return segments;
}

function longestDagPathForRun(detail: TraceDetail, segments: DagSegment[]): DagSegment[] {
  if (segments.length === 0) return [];
  const spansById = new Map<string, TraceSpan>();
  for (const s of detail.projection.spans) {
    if (!s.superseded) spansById.set(s.spanId, s);
  }
  const segById = new Map<string, DagSegment>(segments.map(seg => [seg.span.spanId, seg]));

  // Map any container spanId (e.g. stage:plan) to its included child segments so causal links
  // between stages still chain the segments inside those stages.
  const expandRef = (refId: string): string[] => {
    if (segById.has(refId)) return [refId];
    const resolved: string[] = [];
    for (const seg of segments) {
      let cur: string | undefined = seg.span.parentSpanId;
      let hops = 0;
      while (cur && hops < 16) {
        if (cur === refId) {
          resolved.push(seg.span.spanId);
          break;
        }
        cur = spansById.get(cur)?.parentSpanId;
        hops++;
      }
    }
    return resolved;
  };

  const preds = new Map<string, Set<string>>();
  for (const seg of segments) preds.set(seg.span.spanId, new Set());

  for (const seg of segments) {
    const targetId = seg.span.spanId;
    const refs = [
      ...(seg.span.previousSpanId ? [seg.span.previousSpanId] : []),
      ...(seg.span.links ?? []),
    ];
    // Also inherit causal links from enclosing stage/dispatch containers.
    let parentId = seg.span.parentSpanId;
    let hops = 0;
    while (parentId && parentId !== "run" && hops < 8) {
      const parent = spansById.get(parentId);
      if (!parent) break;
      if (parent.previousSpanId) refs.push(parent.previousSpanId);
      if (parent.links) refs.push(...parent.links);
      parentId = parent.parentSpanId;
      hops++;
    }
    for (const ref of refs) {
      for (const predId of expandRef(ref)) {
        if (predId !== targetId && (segById.get(predId)?.span.startSeq ?? 0) <= seg.span.startSeq) {
          preds.get(targetId)!.add(predId);
        }
      }
    }
  }

  // If no explicit causal edges exist between segments, link non-overlapping sequential segments
  // when timestamps strictly advance (finishedAt <= startedAt) so sequential unlinked stages still form a path.
  const hasAnyEdge = [...preds.values()].some(set => set.size > 0);
  const ordered = [...segments].sort((a, b) => a.span.startSeq - b.span.startSeq);
  if (!hasAnyEdge && ordered.length > 1) {
    for (let i = 1; i < ordered.length; i++) {
      const prev = ordered[i - 1]!;
      const cur = ordered[i]!;
      const prevEnd = prev.span.finishedAt ? Date.parse(prev.span.finishedAt) : NaN;
      const curStart = cur.span.startedAt ? Date.parse(cur.span.startedAt) : NaN;
      if (Number.isFinite(prevEnd) && Number.isFinite(curStart) && prevEnd <= curStart) {
        preds.get(cur.span.spanId)!.add(prev.span.spanId);
      }
    }
  }

  const bestDist = new Map<string, number>();
  const bestPrev = new Map<string, string | null>();
  for (const seg of ordered) {
    let maxPred = 0;
    let chosen: string | null = null;
    for (const p of preds.get(seg.span.spanId) ?? []) {
      const d = bestDist.get(p) ?? 0;
      if (d > maxPred || (d === maxPred && chosen === null)) {
        maxPred = d;
        chosen = p;
      }
    }
    bestDist.set(seg.span.spanId, maxPred + seg.totalMs);
    bestPrev.set(seg.span.spanId, chosen);
  }

  let endId: string | null = null;
  let maxTotal = -1;
  for (const seg of ordered) {
    const d = bestDist.get(seg.span.spanId) ?? 0;
    if (d > maxTotal) {
      maxTotal = d;
      endId = seg.span.spanId;
    }
  }

  const path: DagSegment[] = [];
  const seen = new Set<string>();
  while (endId && !seen.has(endId)) {
    seen.add(endId);
    const seg = segById.get(endId);
    if (seg) path.push(seg);
    endId = bestPrev.get(endId) ?? null;
  }
  path.reverse();
  return path;
}

/**
 * Separates active execution time from waiting time, identifies the critical path
 * and bottleneck spans, and computes Top-N slowest nodes and stages.
 */
export function analyzeCriticalPath(
  detailOrTraces: TraceDetail | TraceDetail[],
  options: { topN?: number } = {},
): CriticalPathAnalysis {
  const traces = Array.isArray(detailOrTraces) ? detailOrTraces : [detailOrTraces];
  const topN = Math.max(1, options.topN ?? 10);

  let totalActiveMs = 0;
  let totalWaitingMs = 0;
  const perRun: CriticalPathAnalysis["perRun"] = [];
  const allSegments: DagSegment[] = [];
  let winningPath: DagSegment[] = [];
  let winningPathMs = -1;

  const nodeAgg = new Map<string, {
    runs: Set<string>;
    spanCount: number;
    totalMs: number;
    activeMs: number;
    waitingMs: number;
    maxDurationMs: number;
  }>();
  const stageAgg = new Map<string, {
    runs: Set<string>;
    spanCount: number;
    totalMs: number;
    activeMs: number;
    waitingMs: number;
  }>();

  for (const trace of traces) {
    const timings = extractRunTimings(trace);
    const runActive = timings.activeMs ?? 0;
    const runWait = timings.waitingMs ?? 0;
    const runTotal = timings.totalMs ?? (runActive + runWait);
    totalActiveMs += runActive;
    totalWaitingMs += runWait;
    perRun.push({
      runId: trace.summary.runId,
      status: trace.summary.status,
      totalDurationMs: runTotal,
      activeExecutionMs: runActive,
      waitingMs: runWait,
    });

    const segments = collectExecutionSegments(trace);
    allSegments.push(...segments);

    const path = longestDagPathForRun(trace, segments);
    const pathMs = path.reduce((sum, s) => sum + s.totalMs, 0);
    if (pathMs > winningPathMs) {
      winningPathMs = pathMs;
      winningPath = path;
    }

    for (const seg of segments) {
      if (seg.span.nodeId) {
        const entry = nodeAgg.get(seg.span.nodeId) ?? {
          runs: new Set<string>(),
          spanCount: 0,
          totalMs: 0,
          activeMs: 0,
          waitingMs: 0,
          maxDurationMs: 0,
        };
        entry.runs.add(trace.summary.runId);
        entry.spanCount++;
        entry.totalMs += seg.totalMs;
        entry.activeMs += seg.activeMs;
        entry.waitingMs += seg.waitingMs;
        if (seg.totalMs > entry.maxDurationMs) entry.maxDurationMs = seg.totalMs;
        nodeAgg.set(seg.span.nodeId, entry);
      }
      if (seg.span.stage) {
        const entry = stageAgg.get(seg.span.stage) ?? {
          runs: new Set<string>(),
          spanCount: 0,
          totalMs: 0,
          activeMs: 0,
          waitingMs: 0,
        };
        entry.runs.add(trace.summary.runId);
        entry.spanCount++;
        entry.totalMs += seg.totalMs;
        entry.activeMs += seg.activeMs;
        entry.waitingMs += seg.waitingMs;
        stageAgg.set(seg.span.stage, entry);
      }
    }
  }

  const totalDurationMs = totalActiveMs + totalWaitingMs;
  const critActiveMs = winningPath.reduce((sum, s) => sum + s.activeMs, 0);
  const critWaitMs = winningPath.reduce((sum, s) => sum + s.waitingMs, 0);
  const critTotalMs = critActiveMs + critWaitMs;

  const toCriticalSpan = (seg: DagSegment, denominator: number): CriticalPathSpan => ({
    runId: seg.runId,
    spanId: seg.span.spanId,
    kind: seg.span.kind,
    stage: seg.span.stage,
    nodeId: seg.span.nodeId,
    role: seg.span.role,
    providerId: seg.span.providerId,
    model: seg.span.model,
    status: seg.span.status,
    activeMs: seg.activeMs,
    waitingMs: seg.waitingMs,
    totalMs: seg.totalMs,
    selfMs: seg.selfMs,
    shareOfCriticalPath: denominator > 0 ? seg.totalMs / denominator : 0,
  });

  const criticalPathSpans = winningPath
    .map(seg => toCriticalSpan(seg, critTotalMs))
    .sort((a, b) => b.totalMs - a.totalMs);

  const bottleneckSpans = [...allSegments]
    .sort((a, b) => b.totalMs - a.totalMs)
    .slice(0, topN)
    .map(seg => toCriticalSpan(seg, totalDurationMs > 0 ? totalDurationMs : critTotalMs));

  const slowestNodes: NodeTimingSummary[] = [...nodeAgg.entries()]
    .map(([nodeId, info]) => ({
      nodeId,
      runCount: info.runs.size,
      spanCount: info.spanCount,
      totalMs: info.totalMs,
      activeMs: info.activeMs,
      waitingMs: info.waitingMs,
      maxDurationMs: info.maxDurationMs,
      avgDurationMs: info.spanCount > 0 ? info.totalMs / info.spanCount : 0,
    }))
    .sort((a, b) => b.totalMs - a.totalMs)
    .slice(0, topN);

  const slowestStages: StageTimingSummary[] = [...stageAgg.entries()]
    .map(([stage, info]) => ({
      stage,
      runCount: info.runs.size,
      spanCount: info.spanCount,
      totalMs: info.totalMs,
      activeMs: info.activeMs,
      waitingMs: info.waitingMs,
      avgDurationMs: info.spanCount > 0 ? info.totalMs / info.spanCount : 0,
    }))
    .sort((a, b) => b.totalMs - a.totalMs)
    .slice(0, topN);

  return {
    runCount: traces.length,
    totalDurationMs,
    activeExecutionMs: totalActiveMs,
    waitingMs: totalWaitingMs,
    waitRatio: totalDurationMs > 0 ? totalWaitingMs / totalDurationMs : 0,
    criticalPath: {
      totalMs: critTotalMs,
      activeMs: critActiveMs,
      waitingMs: critWaitMs,
      spans: criticalPathSpans,
    },
    bottleneckSpans,
    slowestNodes,
    slowestStages,
    perRun,
  };
}

function classifyFailureMode(
  span: TraceSpan | null,
  detail: TraceDetail,
): FailureMode {
  const combined = `${span?.reason ?? ""} ${span?.type ?? ""} ${detail.coverage.issues.join(" ")}`.toLowerCase();

  if (/timeout|timed_out|deadline|budget_exceeded/.test(combined)) return "timeout";
  if (span && (detail.coverage.liveness === "unconfirmed" || detail.summary.stopReason === "needs_reconciliation") &&
      (["running", "queued", "waiting", "unknown"].includes(span.status) ||
       (span.kind === "dispatch" && span.type === "dispatch.sent")) &&
      !/^provider_(?:failed|rejected|unavailable|interrupted)$/.test(span.reason ?? "")) return "crash_unconfirmed";
  if (span?.processExited === false || span?.reason === "cleanup_unconfirmed") return "crash_unconfirmed";
  if (span?.reason === "process_limit" || span?.reason === "output_limit") return "resource_unavailable";
  if (
    /scope_violation|forbidden_path|outside_allowed|scope\.failed/.test(combined) ||
    (span?.kind === "check" && span.spanId.startsWith("check:scope:") && span.status === "failed")
  ) {
    return "scope_violation";
  }
  if (
    /approval_expired|approval\.stale/.test(combined) ||
    (span?.kind === "approval" && (span.status === "stale" || /expir|stale/.test(combined))) ||
    (span?.kind === "wait" && /approval/.test(combined) && (span.status === "stale" || /expir/.test(combined)))
  ) {
    return "approval_expired";
  }
  if (
    /dependency|dependencies|blocked_by/.test(combined) ||
    (span?.type === "dependency.checked" && span.status === "blocked") ||
    (span?.kind === "wait" && span.reason === "dependencies")
  ) {
    return "dependency_blocked";
  }
  if (
    /resource|lease|quota|capacity/.test(combined) ||
    (span?.type === "resource.reserved" && (span.status === "blocked" || span.status === "failed")) ||
    (span?.kind === "wait" && span.reason === "resources")
  ) {
    return "resource_unavailable";
  }
  if (
    span?.kind === "check" ||
    span?.source === "verifier" ||
    span?.kind === "gate" ||
    /check_failed|holdout|deterministic|verification/.test(combined)
  ) {
    return "check_failed";
  }
  if (
    span?.kind === "agent" ||
    span?.kind === "dispatch" ||
    span?.kind === "tool" ||
    /provider_|adapter|model/.test(combined)
  ) {
    return "provider_error";
  }
  if (
    detail.coverage.liveness === "unconfirmed" ||
    detail.coverage.issues.includes("receipt_mismatch") ||
    span?.status === "unknown" ||
    /crash|unconfirmed|missing_end|incomplete/.test(combined)
  ) {
    return "crash_unconfirmed";
  }
  return "unknown";
}

function buildRetryChain(span: TraceSpan, spans: readonly TraceSpan[]): RetryChainStep[] {
  const byId = new Map<string, TraceSpan>(spans.map(s => [s.spanId, s]));
  const chainMap = new Map<string, TraceSpan>();

  // Walk backward via previousSpanId
  let cur: TraceSpan | undefined = span;
  const visited = new Set<string>();
  while (cur && !visited.has(cur.spanId)) {
    visited.add(cur.spanId);
    chainMap.set(cur.spanId, cur);
    cur = cur.previousSpanId ? byId.get(cur.previousSpanId) : undefined;
  }

  // Walk forward via previousSpanId links
  let grew = true;
  while (grew) {
    grew = false;
    for (const candidate of spans) {
      if (!chainMap.has(candidate.spanId) && candidate.previousSpanId && chainMap.has(candidate.previousSpanId)) {
        chainMap.set(candidate.spanId, candidate);
        grew = true;
      }
    }
  }

  // Include decision retry/route spans linked to any step in the chain
  for (const candidate of spans) {
    if (
      candidate.kind === "decision" &&
      candidate.links?.some(id => chainMap.has(id))
    ) {
      chainMap.set(candidate.spanId, candidate);
    }
  }

  // Also include same-(nodeId, kind) attempt peers when previousSpanId was omitted
  if (span.nodeId && span.attempt !== undefined) {
    for (const candidate of spans) {
      if (candidate.nodeId === span.nodeId && candidate.kind === span.kind && candidate.attempt !== undefined) {
        chainMap.set(candidate.spanId, candidate);
      }
    }
  }

  return [...chainMap.values()]
    .sort((a, b) => a.startSeq - b.startSeq)
    .map(s => ({
      spanId: s.spanId,
      kind: s.kind,
      type: s.type,
      attempt: s.attempt,
      providerId: s.providerId,
      model: s.model,
      status: s.status,
      reason: s.reason,
    }));
}

function computeBlastRadius(origin: TraceSpan, spans: readonly TraceSpan[]): {
  affectedSpans: string[];
  affectedNodeIds: string[];
} {
  const impacted = new Set<string>();
  const queue: string[] = [origin.spanId];
  const visited = new Set<string>([origin.spanId]);

  while (queue.length > 0) {
    const currentId = queue.shift()!;
    for (const s of spans) {
      if (s.spanId === origin.spanId || s.kind === "run") continue;
      const linked = Boolean(
        s.links?.includes(currentId) ||
        s.previousSpanId === currentId ||
        (s.parentSpanId === currentId && (FAILURE_OR_UNKNOWN.has(s.status) || s.status === "skipped" || s.status === "cancelled"))
      );
      if (linked && !visited.has(s.spanId)) {
        visited.add(s.spanId);
        impacted.add(s.spanId);
        queue.push(s.spanId);
      }
    }
  }

  // Also include downstream spans that ended blocked/skipped/cancelled after the failure
  const originBoundary = origin.endSeq ?? origin.startSeq;
  for (const s of spans) {
    if (s.spanId === origin.spanId || s.kind === "run") continue;
    if (
      s.startSeq > originBoundary &&
      (s.status === "blocked" || s.status === "skipped" || s.status === "cancelled")
    ) {
      impacted.add(s.spanId);
    }
  }

  const orderedSpans = spans
    .filter(s => impacted.has(s.spanId))
    .sort((a, b) => a.startSeq - b.startSeq);
  const affectedSpans = orderedSpans.map(s => s.spanId);
  const affectedNodeIds = Array.from(
    new Set(orderedSpans.map(s => s.nodeId).filter((id): id is string => Boolean(id)))
  );
  return { affectedSpans, affectedNodeIds };
}

function buildRemediationHints(
  mode: FailureMode,
  span: TraceSpan | null,
  retryChain: RetryChainStep[],
  detail: TraceDetail,
): string[] {
  const hints: string[] = [];
  switch (mode) {
    case "delivery_failed":
      hints.push("Inspect target-side receipts before repeating any delivery action.");
      break;
    case "delivery_unconfirmed":
      hints.push("Delivery activity needs a matching target-side receipt. Do not repeat external writes.");
      break;
    case "timeout":
      hints.push("Check the remaining execution budget, provider limit and process cleanup before retrying.");
      if (span?.nodeId) hints.push(`Inspect execution latency on node '${span.nodeId}' before retrying.`);
      break;
    case "provider_error":
      hints.push("Verify provider availability, credentials, and fallback route configuration.");
      if (retryChain.length <= 1) hints.push("Configure a fallback provider/model on the failing role.");
      break;
    case "scope_violation":
      hints.push("Review WorkOrder scope.allowedPaths and forbiddenPaths against the modified files.");
      hints.push("Inspect git worktree diff and tighten builder instructions before re-running.");
      break;
    case "check_failed":
      hints.push("Inspect deterministic/holdout check logs to diagnose the failing assertion.");
      if (span?.nodeId) hints.push(`Re-run verification on node '${span.nodeId}' after fixing the root cause.`);
      break;
    case "approval_expired":
      hints.push("Re-issue human approval or extend governance.approvalExpiresAt before resuming.");
      break;
    case "dependency_blocked":
      hints.push("Ensure upstream dependency runs have passed before resuming this work order.");
      break;
    case "resource_unavailable":
      hints.push("Check factory runtime resource capabilities, expiration timestamps, and active leases.");
      break;
    case "crash_unconfirmed":
      hints.push("Check trace-owner liveness and run trace recovery before dispatching any retry.");
      if (detail.coverage.issues.includes("receipt_mismatch")) {
        hints.push("Reconcile receipt.json mismatch against the durable trace journal.");
      }
      break;
    default:
      hints.push("Inspect run state, trace events, and execution logs to isolate the unhandled failure.");
      break;
  }
  if (detail.coverage.gaps.length > 0) {
    hints.push(`Trace journal has ${detail.coverage.gaps.length} sequence gap(s); verify telemetry completeness.`);
  }
  return hints;
}

/**
 * Performs automated fault diagnosis: locates the first failure/blocked/unknown span,
 * traces its retry/fallback chain, computes downstream blast radius, classifies the
 * failure mode, and generates structured remediation hints.
 */
export function diagnoseTrace(detail: TraceDetail): TraceDiagnosis {
  const spans = detail.projection.spans.filter(s => !s.superseded);
  const { status, delivery, live } = detail.summary;
  const activity = detail.projection.deliveryActivity ?? [];
  const incomplete = !detail.coverage.complete || detail.coverage.liveness === "unconfirmed" ||
    detail.coverage.issues.length > 0 || detail.coverage.pending > 0 || detail.coverage.gaps.length > 0;
  const deliveryFailed = delivery === "failed" || live === "failed" || live === "rolled_back" ||
    (delivery !== "confirmed" && activity.some(a => a.status === "failed"));
  const needsEvidence = delivery === "review" || live === "review" || delivery === "pending" ||
    (delivery !== "confirmed" && activity.length > 0);
  const isHealthy = status === "passed" && !incomplete && !deliveryFailed && !needsEvidence;
  const awaitingApproval = status === "waiting" && spans.some(s => s.kind === "approval" && s.status === "waiting");

  if (isHealthy || (awaitingApproval && !incomplete)) {
    return {
      runId: detail.summary.runId,
      status: detail.summary.status,
      healthy: isHealthy,
      firstFailureSpan: null,
      failureMode: null,
      retryChain: [],
      fallbackAttempted: false,
      affectedNodeIds: [],
      affectedSpans: [],
      coverageIssues: [...detail.coverage.issues],
      remediationHints: awaitingApproval ? ["Await explicit approval. Do not replay or start a duplicate run."] : [],
    };
  }

  const containerRank = (s: TraceSpan) => (s.kind === "run" ? 2 : s.kind === "stage" ? 1 : 0);

  const terminalFailures = spans
    .filter(s => FAILURE_OR_UNKNOWN.has(s.status))
    .sort((a, b) => {
      const seqA = a.endSeq ?? a.startSeq;
      const seqB = b.endSeq ?? b.startSeq;
      return seqA - seqB || containerRank(a) - containerRank(b);
    });

  let origin: TraceSpan | null = terminalFailures[0] ?? null;

  if (status === "passed") {
    origin = terminalFailures.find(s => s.source === "host" && activity.some(a => a.tool === s.tool)) ??
      terminalFailures.find(s => s.kind === "observation") ?? null;
  }
  if (!origin && status !== "passed") {
    // Crash or suspended failure while spans remained open (running/waiting/queued) or cancelled
    const activeOpen = spans
      .filter(s => s.status === "running" || s.status === "waiting" || s.status === "queued" || s.status === "cancelled")
      .sort((a, b) => containerRank(a) - containerRank(b) || b.startSeq - a.startSeq);
    origin = activeOpen[0] ?? null;
  }

  const root = spans.find(s => s.kind === "run" && s.spanId === "run");
  const stopReason = detail.summary.stopReason ?? (root?.status === "failed" ? root.reason : undefined);
  const failureMode = incomplete && (status === "passed" || detail.coverage.issues.includes("receipt_mismatch"))
    ? "crash_unconfirmed" : status === "passed" && deliveryFailed ? "delivery_failed"
    : status === "passed" && needsEvidence ? "delivery_unconfirmed"
    : stopReason === "budget_exceeded" || stopReason === "deadline_exceeded" ? "timeout"
    : stopReason === "review_evidence_invalid" ? "unknown"
    : stopReason === "review_invalid_decision" ? "provider_error"
    : stopReason === "approval_expired" ? "approval_expired" : classifyFailureMode(origin, detail);
  const retryChain = origin ? buildRetryChain(origin, spans) : [];
  const uniqueProvidersModels = new Set(
    retryChain.map(r => `${r.providerId ?? ""}/${r.model ?? ""}`).filter(v => v !== "/")
  );
  const fallbackAttempted = retryChain.filter(r => r.kind !== "decision").length > 1 || uniqueProvidersModels.size > 1;
  const blast = origin ? computeBlastRadius(origin, spans) : { affectedSpans: [], affectedNodeIds: [] };
  const remediationHints = buildRemediationHints(failureMode, origin, retryChain, detail);
  if (stopReason === "budget_exceeded") remediationHints.unshift("Execution reached maxTotalMinutes. Approval wait is excluded.");
  if (stopReason === "provider_interrupted") remediationHints.unshift("The inner CLI was interrupted. Verify its exit signal and deadline.");
  if (stopReason === "provider_rejected") remediationHints.unshift("The read-only provider rejected the request. Inspect its contract and permissions.");
  if (spans.some(s => s.reason === "effects_unconfirmed")) remediationHints.unshift("Inspect unconfirmed effects before retrying.");
  if (stopReason === "review_evidence_invalid") remediationHints.unshift("Verify the review packet, check hashes and citations independently. No automatic repair.");
  if (stopReason === "review_invalid_decision") remediationHints.unshift("No decision accepted. Require an independent review with a boolean approved and no blockers on approval.");
  if (spans.some(s => s.processExited === false)) remediationHints.unshift("Process exit unconfirmed. Inspect owned descendants before retrying.");

  return {
    runId: detail.summary.runId,
    status: detail.summary.status,
    healthy: false,
    ...(stopReason && { stopReason }),
    firstFailureSpan: origin
      ? {
          spanId: origin.spanId,
          kind: origin.kind,
          type: origin.type,
          status: origin.status,
          stage: origin.stage,
          nodeId: origin.nodeId,
          role: origin.role,
          providerId: origin.providerId,
          model: origin.model,
          reason: origin.reason,
          startSeq: origin.startSeq,
          endSeq: origin.endSeq,
        }
      : null,
    failureMode,
    retryChain,
    fallbackAttempted,
    affectedNodeIds: blast.affectedNodeIds,
    affectedSpans: blast.affectedSpans,
    coverageIssues: [...detail.coverage.issues],
    remediationHints,
  };
}

function emptyCostBucket(key: string): CostBucket {
  return {
    key,
    spanCount: 0,
    reportedCostSpans: 0,
    unreportedCostSpans: 0,
    totalKnownCostUsd: 0,
    costComplete: true,
    reportedTokenSpans: 0,
    unreportedTokenSpans: 0,
    totalKnownTokensIn: 0,
    totalKnownTokensOut: 0,
    tokensComplete: true,
  };
}

function isTransport(span: TraceSpan) {
  return span.kind === "tool" && span.tool !== "workspace.patch" && span.status !== "rejected" &&
    (span.source === "adapter" || !!span.providerId);
}

function accumulateSpanBucket(bucket: CostBucket, span: TraceSpan, expectsUsage: boolean): void {
  bucket.spanCount++;
  const cost = finiteNum(span.costUsd);
  const tIn = finiteNum(span.tokensIn);
  const tOut = finiteNum(span.tokensOut);

  if (cost !== undefined) {
    bucket.reportedCostSpans++;
    bucket.totalKnownCostUsd += cost;
  } else if (expectsUsage) {
    bucket.unreportedCostSpans++;
  }

  if (tIn !== undefined || tOut !== undefined) {
    bucket.reportedTokenSpans++;
    bucket.totalKnownTokensIn += tIn ?? 0;
    bucket.totalKnownTokensOut += tOut ?? 0;
  }
  if (expectsUsage && (tIn === undefined || tOut === undefined)) bucket.unreportedTokenSpans++;

  bucket.costComplete &&= bucket.unreportedCostSpans === 0;
  bucket.tokensComplete &&= bucket.unreportedTokenSpans === 0;
}

/**
 * Aggregates token and cost accounting across runs while enforcing honest accounting:
 * missing costUsd/tokensIn/tokensOut are never fabricated as 0 and are explicitly tracked
 * via reportedRuns vs unreportedRuns. Also computes adapter tool-span coverage.
 */
export function summarizeCostAndCoverage(traces: TraceDetail[]): CostAndCoverageSummary {
  let reportedRuns = 0;
  let unreportedRuns = 0;
  let totalKnownCostUsd = 0;
  let tokensReportedRuns = 0;
  let tokensUnreportedRuns = 0;
  let totalKnownTokensIn = 0;
  let totalKnownTokensOut = 0;

  const byRequirement: Record<string, RequirementCostBucket> = {};
  const byRole: Record<string, CostBucket> = {};
  const byProviderModel: Record<string, CostBucket> = {};
  const byNode: Record<string, CostBucket> = {};

  let toolSpanCount = 0;
  let coveredDispatchCount = 0;
  let opaqueDispatchCount = 0;
  const adapterMap = new Map<string, { toolSpanCount: number; coveredDispatchCount: number; opaqueDispatchCount: number }>();

  const getAdapter = (name: string) => {
    let entry = adapterMap.get(name);
    if (!entry) {
      entry = { toolSpanCount: 0, coveredDispatchCount: 0, opaqueDispatchCount: 0 };
      adapterMap.set(name, entry);
    }
    return entry;
  };

  for (const trace of traces) {
    const spans = trace.projection.spans.filter(s => !s.superseded);
    let runHasCost = false;
    let runCost = 0;
    let runHasTokens = false;
    let runTokensIn = 0;
    let runTokensOut = 0;

    // Track which agent/dispatch spans have child tool spans reporting cost/tokens or tool coverage
    const toolChildrenByParent = new Map<string, TraceSpan[]>();
    const agentChildrenByDispatch = new Map<string, TraceSpan[]>();
    for (const s of spans) {
      if (s.kind === "tool") {
        toolSpanCount++;
        const adapterKey = s.providerId ?? s.source ?? "unknown";
        getAdapter(adapterKey).toolSpanCount++;
        if (s.parentSpanId) {
          const list = toolChildrenByParent.get(s.parentSpanId) ?? [];
          list.push(s);
          toolChildrenByParent.set(s.parentSpanId, list);
        }
      } else if (s.kind === "agent" && s.parentSpanId) {
        const list = agentChildrenByDispatch.get(s.parentSpanId) ?? [];
        list.push(s);
        agentChildrenByDispatch.set(s.parentSpanId, list);
      }
    }

    const reqKey = trace.summary.requirementId ?? "unassigned";
    const reqBucket = byRequirement[reqKey] ?? (byRequirement[reqKey] = {
      ...emptyCostBucket(reqKey),
      runCount: 0,
      reportedRuns: 0,
      unreportedRuns: 0,
    });
    reqBucket.runCount++;

    for (const span of spans) {
      const cost = finiteNum(span.costUsd);
      const tIn = finiteNum(span.tokensIn);
      const tOut = finiteNum(span.tokensOut);

      if (cost !== undefined) {
        runHasCost = true;
        runCost += cost;
      }
      if (tIn !== undefined || tOut !== undefined) {
        runHasTokens = true;
        runTokensIn += tIn ?? 0;
        runTokensOut += tOut ?? 0;
      }

      // A local check is not a model call. Count a dispatch once, at its transport boundary.
      const expectsUsage = span.kind === "agent" ? !toolChildrenByParent.get(span.spanId)?.some(isTransport)
        : isTransport(span) || span.type === "decision.intake" || tIn !== undefined || tOut !== undefined;
      accumulateSpanBucket(reqBucket, span, expectsUsage);

      if (span.role) {
        const bucket = byRole[span.role] ?? (byRole[span.role] = emptyCostBucket(span.role));
        accumulateSpanBucket(bucket, span, expectsUsage);
      }
      if (span.providerId || span.model) {
        const pmKey = span.providerId && span.model
          ? `${span.providerId}/${span.model}`
          : (span.providerId ?? span.model!);
        const bucket = byProviderModel[pmKey] ?? (byProviderModel[pmKey] = emptyCostBucket(pmKey));
        accumulateSpanBucket(bucket, span, expectsUsage);
      }
      if (span.nodeId) {
        const bucket = byNode[span.nodeId] ?? (byNode[span.nodeId] = emptyCostBucket(span.nodeId));
        accumulateSpanBucket(bucket, span, expectsUsage);
      }

      // Tool coverage per agent/dispatch unit
      if (span.kind === "agent") {
        const hasTools =
          (toolChildrenByParent.get(span.spanId)?.length ?? 0) > 0 ||
          (span.parentSpanId ? (toolChildrenByParent.get(span.parentSpanId)?.length ?? 0) > 0 : false);
        const adapterKey = span.providerId ?? span.source ?? "unknown";
        const adapterStats = getAdapter(adapterKey);
        if (hasTools) {
          coveredDispatchCount++;
          adapterStats.coveredDispatchCount++;
        } else {
          opaqueDispatchCount++;
          adapterStats.opaqueDispatchCount++;
        }
      } else if (span.kind === "dispatch" && (agentChildrenByDispatch.get(span.spanId)?.length ?? 0) === 0) {
        const hasTools = (toolChildrenByParent.get(span.spanId)?.length ?? 0) > 0;
        const adapterKey = span.providerId ?? span.source ?? "unknown";
        const adapterStats = getAdapter(adapterKey);
        if (hasTools) {
          coveredDispatchCount++;
          adapterStats.coveredDispatchCount++;
        } else {
          opaqueDispatchCount++;
          adapterStats.opaqueDispatchCount++;
        }
      }
    }

    if (runHasCost) {
      reportedRuns++;
      reqBucket.reportedRuns++;
      totalKnownCostUsd += runCost;
    } else {
      unreportedRuns++;
      reqBucket.unreportedRuns++;
    }
    reqBucket.costComplete &&= reqBucket.unreportedRuns === 0 && trace.coverage.complete;
    reqBucket.tokensComplete &&= runHasTokens && trace.coverage.complete;

    if (runHasTokens) {
      tokensReportedRuns++;
      totalKnownTokensIn += runTokensIn;
      totalKnownTokensOut += runTokensOut;
    } else {
      tokensUnreportedRuns++;
    }
  }

  const totalDispatches = coveredDispatchCount + opaqueDispatchCount;
  const coverageRatio = totalDispatches > 0
    ? coveredDispatchCount / totalDispatches
    : toolSpanCount > 0 ? 1 : 0;

  const byAdapter: Record<string, AdapterToolCoverage> = {};
  for (const [adapter, stats] of adapterMap.entries()) {
    const adapterTotal = stats.coveredDispatchCount + stats.opaqueDispatchCount;
    byAdapter[adapter] = {
      adapter,
      toolSpanCount: stats.toolSpanCount,
      coveredDispatchCount: stats.coveredDispatchCount,
      opaqueDispatchCount: stats.opaqueDispatchCount,
      coverageRatio: adapterTotal > 0 ? stats.coveredDispatchCount / adapterTotal : stats.toolSpanCount > 0 ? 1 : 0,
    };
  }

  return {
    totalRuns: traces.length,
    reportedRuns,
    unreportedRuns,
    complete: unreportedRuns === 0 && Object.values(byRequirement).every(b => b.costComplete),
    totalKnownCostUsd,
    tokensReportedRuns,
    tokensUnreportedRuns,
    tokensComplete: tokensUnreportedRuns === 0 && Object.values(byRequirement).every(b => b.tokensComplete),
    totalKnownTokensIn,
    totalKnownTokensOut,
    byRequirement,
    byRole,
    byProviderModel,
    byNode,
    toolCoverage: {
      toolSpanCount,
      coveredDispatchCount,
      opaqueDispatchCount,
      coverageRatio,
      byAdapter,
    },
  };
}
