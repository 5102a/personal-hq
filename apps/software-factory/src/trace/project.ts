import type { TraceEvent, TraceStatus } from "./model.js";

export interface TraceSpan extends TraceEvent {
  /** First and last observed boundaries, never extrapolated across missing events. */
  startSeq: number;
  startedAt: string;
  endSeq?: number;
  finishedAt?: string;
  parentSeq?: number;
  previousSeq?: number;
  /** The first declaration of each dependency, in the same order as links. */
  linkSeqs: number[];
  superseded?: boolean;
}

export interface DeliveryActivity {
  tool: string;
  status: TraceStatus;
  attempts: number;
  failures: number;
  seq: number;
}

export interface TraceProjection {
  deliveryActivity?: DeliveryActivity[];
  spans: TraceSpan[];
  seq: number;
  ts?: string;
  status: TraceStatus;
  local: string;
  delivery: string;
  live: string;
  gaps: Array<{ from: number; to: number }>;
  issues: string[];
}

const terminal = new Set<TraceStatus>([
  "passed", "failed", "cancelled", "skipped", "blocked", "rejected", "confirmed", "rolled_back", "stale",
]);

function mergeSpan(prior: TraceSpan | undefined, event: TraceEvent, issues: Set<string>): TraceSpan {
  const { parentSpanId, previousSpanId, links, evidenceRefs, ...fields } = event;
  const span: TraceSpan = prior ?? {
    ...fields, startSeq: event.seq, startedAt: event.occurredAt, linkSeqs: [],
  };
  // Only the projection owns these objects. Never mutate an event or its arrays.
  if (prior) Object.assign(span, fields);
  if (parentSpanId) {
    if (span.parentSpanId && span.parentSpanId !== parentSpanId) issues.add("parent_conflict");
    else {
      span.parentSpanId = parentSpanId;
      span.parentSeq ??= event.seq;
    }
  }
  if (previousSpanId) {
    if (span.previousSpanId && span.previousSpanId !== previousSpanId) issues.add("previous_conflict");
    else {
      span.previousSpanId = previousSpanId;
      span.previousSeq ??= event.seq;
    }
  }
  for (const link of links ?? []) {
    if (!span.links?.includes(link)) {
      (span.links ??= []).push(link);
      span.linkSeqs.push(event.seq);
    }
  }
  if (evidenceRefs) span.evidenceRefs = [...evidenceRefs];
  if (terminal.has(event.status)) {
    span.endSeq = event.seq;
    span.finishedAt = event.occurredAt;
  } else {
    // A resumed span is open again, even when an earlier snapshot had an end.
    delete span.endSeq;
    delete span.finishedAt;
  }
  return span;
}

// A redelivery may have different transport metadata, never a different semantic payload.
function payload(event: TraceEvent) {
  const { seq, ts, eventId, ...facts } = event;
  return JSON.stringify(facts, Object.keys(facts).sort());
}

function sameRun(a: TraceEvent, b: TraceEvent) {
  return a.traceId === b.traceId && a.runId === b.runId && a.factoryId === b.factoryId &&
    a.projectId === b.projectId && a.specId === b.specId;
}

// Parent containment and causal links are distinct graphs. A run may legitimately
// cite a receipt it owns. Check each graph separately without recursive traversal.
function checkRelations(spans: Map<string, TraceSpan>, issues: Set<string>, parents: boolean) {
  const incoming = new Map<string, number>();
  const edges = new Map<string, string[]>();
  for (const span of spans.values()) {
    const refs = parents ? [span.parentSpanId] : [span.previousSpanId, ...(span.links ?? [])];
    const known: string[] = [];
    for (const ref of refs) {
      if (!ref) continue;
      if (!spans.has(ref)) {
        issues.add(parents ? "missing_parent" : "missing_dependency");
        continue;
      }
      known.push(ref);
      incoming.set(ref, (incoming.get(ref) ?? 0) + 1);
    }
    edges.set(span.spanId, known);
  }
  const ready = [...spans.keys()].filter(id => !incoming.has(id));
  for (const id of ready) {
    for (const ref of edges.get(id)!) {
      const remaining = incoming.get(ref)! - 1;
      incoming.set(ref, remaining);
      if (!remaining) ready.push(ref);
    }
  }
  if (ready.length < spans.size) issues.add(parents ? "parent_cycle" : "dependency_cycle");
}

/** Replay in durable ingestion order. Neither clock time nor a current run snapshot is an input. */
export function projectTrace(events: readonly TraceEvent[], atSeq?: number): TraceProjection {
  if (atSeq !== undefined && (!Number.isSafeInteger(atSeq) || atSeq < 0)) throw new RangeError("Invalid trace cursor");
  const rows = events.filter(e => atSeq === undefined || e.seq <= atSeq).sort((a, b) => a.seq - b.seq);
  const spans = new Map<string, TraceSpan>();
  const revisions = new Map<string, number>();
  const seen = new Map<string, TraceEvent>();
  const sources = new Map<string, TraceEvent>();
  const issues = new Set<string>();
  const result: TraceProjection = {
    spans: [], seq: 0, status: "unknown", local: "unknown", delivery: "unknown", live: "unknown",
    gaps: [], issues: [],
  };
  let first: TraceEvent | undefined;
  let progressRevision: number | undefined;

  for (const event of rows) {
    const { seq, spanId, revision, nodeId, sourceEventId } = event;
    if (!Number.isSafeInteger(seq) || seq < 1) {
      issues.add("invalid_seq");
      continue;
    }
    first ??= event;
    if (!sameRun(first, event)) {
      issues.add("scope_mismatch");
      continue;
    }
    if (seq === result.seq) {
      const original = seen.get(event.eventId);
      if (!original || original.seq !== seq || payload(original) !== payload(event)) issues.add("sequence_conflict");
      continue;
    }
    if (seq > result.seq + 1) result.gaps.push({ from: result.seq + 1, to: seq - 1 });
    result.seq = seq;
    result.ts = event.ts;
    const key = sourceEventId && JSON.stringify([event.source, sourceEventId]);
    const duplicate = seen.get(event.eventId) ?? (key ? sources.get(key) : undefined);
    if (duplicate) {
      if (payload(event) !== payload(duplicate)) issues.add("event_conflict");
      continue;
    }
    seen.set(event.eventId, event);
    if (key) sources.set(key, event);

    const prior = spans.get(spanId);
    if (prior && (event.kind !== prior.kind ||
        (event.attempt !== undefined && prior.attempt !== undefined && event.attempt !== prior.attempt) ||
        (nodeId && prior.nodeId && nodeId !== prior.nodeId))) {
      issues.add("span_conflict");
      continue;
    }
    if (revision !== undefined && prior?.revision !== undefined && revision < prior.revision) continue;
    // Explicit invalidation of upstream evidence wins over a delayed confirmation.
    if (prior?.status === "stale" && event.status !== "stale") {
      issues.add("late_after_end");
      continue;
    }
    if (prior?.endSeq !== undefined && !terminal.has(event.status) &&
        !(event.type === event.kind + ".resumed" && event.status === "running")) {
      issues.add("late_after_end");
      continue;
    }
    const span = mergeSpan(prior, event, issues);
    spans.set(spanId, span);
    if (nodeId && revision !== undefined) {
      const latest = revisions.get(nodeId);
      if (latest !== undefined && revision < latest) continue;
      revisions.set(nodeId, revision);
    }

    if (event.kind === "run" && spanId === "run") result.status = event.status;
    // Each field is an independently reported fact. A passed run says nothing about deployment.
    result.local = event.local ?? result.local;
    if (event.delivery === undefined && event.live === undefined) continue;
    // Node revisions are independent. Only the aggregate receipt revision orders
    // snapshots from different nodes, including human reviews of the same revision.
    if (progressRevision !== undefined &&
        (event.progressRevision === undefined || event.progressRevision < progressRevision)) continue;
    progressRevision = event.progressRevision;
    result.delivery = event.delivery ?? result.delivery;
    result.live = event.live ?? result.live;
  }
  if (atSeq !== undefined && atSeq > result.seq) result.gaps.push({ from: result.seq + 1, to: atSeq });
  // Host tool results describe operations only. They cannot confirm delivery or a live environment.
  const activity = new Map<string, DeliveryActivity>();
  for (const span of spans.values()) {
    if (span.nodeId && span.revision !== undefined && span.revision < (revisions.get(span.nodeId) ?? 0)) {
      span.superseded = true;
    }
    result.spans.push(span);
    if (!span.superseded && span.kind === "tool" && span.source === "host" && span.tool &&
        /^(delivery[.-]|mr\.|ppe\.|scm\.|deploy\.)/.test(span.tool)) {
      const prior = activity.get(span.tool);
      const latest = prior && prior.seq > span.seq ? prior : span;
      activity.set(span.tool, { tool: span.tool, status: latest.status, seq: latest.seq,
        attempts: (prior?.attempts ?? 0) + 1, failures: (prior?.failures ?? 0) + Number(span.status === "failed") });
    }
  }
  if (activity.size) result.deliveryActivity = [...activity.values()];
  checkRelations(spans, issues, true);
  checkRelations(spans, issues, false);
  result.issues = [...issues];
  return result;
}
