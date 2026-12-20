import type {
  TraceAnomalyDto,
  TraceCoverageDto,
  TraceEventDto,
  TraceReassignmentDto,
  TraceReplayDto,
  TraceReplayMode,
  TraceStreamBatchDto,
  TraceStreamGapDto,
  TraceTimelineDto,
} from "../ipc";

/** Statuses that count as a terminal failure/unknown when locating the first anomaly. */
export const TRACE_FAILURE_STATUSES: ReadonlySet<string> = new Set([
  "failed",
  "blocked",
  "rejected",
  "stale",
  "unknown",
]);

function containerRank(kind: string | null): number {
  if (kind === "run") {
    return 2;
  }
  if (kind === "stage") {
    return 1;
  }
  return 0;
}

/** Sorts ascending by `seq`, keeping the first event for duplicate sequences. */
export function dedupeTraceEvents(events: readonly TraceEventDto[]): readonly TraceEventDto[] {
  const unique = new Map<number, TraceEventDto>();
  for (const event of events) {
    if (!unique.has(event.seq)) {
      unique.set(event.seq, event);
    }
  }
  return [...unique.values()].sort((left, right) => left.seq - right.seq);
}

function anomalyFromEvent(event: TraceEventDto, origin: string): TraceAnomalyDto {
  return {
    seq: event.seq,
    origin,
    kind: event.kind,
    type: event.type,
    status: event.status,
    spanId: event.spanId,
    nodeId: event.nodeId,
    stage: event.stage,
    role: event.role,
    attempt: event.attempt,
    providerId: event.providerId,
    model: event.model,
    tool: event.tool,
    taskId: event.taskId,
    reason: event.reason,
    source: event.source,
  };
}

/** Mirrors the Rust `sf_readonly::locate_first_anomaly` semantics. */
export function locateFirstTraceAnomaly(
  orderedEvents: readonly TraceEventDto[],
  runStatus: string | null,
): TraceAnomalyDto | null {
  const terminal = orderedEvents
    .filter((event) => event.status !== null && TRACE_FAILURE_STATUSES.has(event.status))
    .slice()
    .sort((left, right) => left.seq - right.seq || containerRank(left.kind) - containerRank(right.kind));
  const firstTerminal = terminal[0];
  if (firstTerminal !== undefined) {
    return anomalyFromEvent(firstTerminal, "terminal_failure");
  }

  const cancelled = orderedEvents
    .filter((event) => event.status === "cancelled")
    .slice()
    .sort((left, right) => left.seq - right.seq || containerRank(left.kind) - containerRank(right.kind));
  const firstCancelled = cancelled[0];
  if (firstCancelled !== undefined) {
    return anomalyFromEvent(firstCancelled, "cancelled");
  }

  if (
    runStatus === "failed" ||
    runStatus === "blocked" ||
    runStatus === "rejected" ||
    runStatus === "stale" ||
    runStatus === "unknown" ||
    runStatus === "cancelled"
  ) {
    const isOpen = (event: TraceEventDto) =>
      event.status === "running" || event.status === "waiting" || event.status === "queued";
    let open = orderedEvents
      .filter((event) => isOpen(event) && containerRank(event.kind) === 0)
      .slice()
      .sort((left, right) => left.seq - right.seq);
    if (open.length === 0) {
      open = orderedEvents
        .filter(isOpen)
        .slice()
        .sort((left, right) => left.seq - right.seq);
    }
    const firstOpen = open[0];
    if (firstOpen !== undefined) {
      return anomalyFromEvent(firstOpen, "open_span");
    }
  }
  return null;
}

/** Mirrors the Rust `sf_readonly::locate_reassignments` semantics. */
export function locateTraceReassignments(
  orderedEvents: readonly TraceEventDto[],
): readonly TraceReassignmentDto[] {
  const markers: TraceReassignmentDto[] = [];
  let lastProvider: string | null = null;
  let lastModel: string | null = null;
  let lastAttempt: number | null = null;
  const retryPrevious: string[] = [];

  for (const event of orderedEvents) {
    const isRetryDecision =
      event.kind === "decision" && event.type === "dispatch.retry";
    if (isRetryDecision) {
      for (const link of event.links) {
        if (link !== (event.spanId ?? "") && !retryPrevious.includes(link)) {
          retryPrevious.push(link);
        }
      }
      markers.push({
        atSeq: event.seq,
        kind: "retry",
        redacted: false,
        spanId: event.spanId,
        previousSpanId: event.links[0] ?? null,
        fromProviderId: null,
        toProviderId: null,
        fromModel: null,
        toModel: null,
        fromAttempt: null,
        toAttempt: null,
        reason: event.reason,
      });
    } else if (event.previousSpanId !== null && !retryPrevious.includes(event.previousSpanId)) {
      retryPrevious.push(event.previousSpanId);
      markers.push({
        atSeq: event.seq,
        kind: "retry",
        redacted: false,
        spanId: event.spanId,
        previousSpanId: event.previousSpanId,
        fromProviderId: null,
        toProviderId: event.providerId,
        fromModel: null,
        toModel: event.model,
        fromAttempt: null,
        toAttempt: event.attempt,
        reason: event.reason,
      });
    }

    if (event.providerId !== null || event.model !== null) {
      if (
        lastProvider !== null &&
        event.providerId !== null &&
        event.providerId !== lastProvider
      ) {
        markers.push({
          atSeq: event.seq,
          kind: "provider_switch",
          redacted: false,
          spanId: event.spanId,
          previousSpanId: event.previousSpanId,
          fromProviderId: lastProvider,
          toProviderId: event.providerId,
          fromModel: lastModel,
          toModel: event.model,
          fromAttempt: null,
          toAttempt: event.attempt,
          reason: event.reason,
        });
      } else if (
        lastModel !== null &&
        event.model !== null &&
        event.model !== lastModel
      ) {
        markers.push({
          atSeq: event.seq,
          kind: "model_switch",
          redacted: false,
          spanId: event.spanId,
          previousSpanId: event.previousSpanId,
          fromProviderId: lastProvider,
          toProviderId: event.providerId,
          fromModel: lastModel,
          toModel: event.model,
          fromAttempt: null,
          toAttempt: event.attempt,
          reason: event.reason,
        });
      }
      if (event.providerId !== null) {
        lastProvider = event.providerId;
      }
      if (event.model !== null) {
        lastModel = event.model;
      }
    }

    if (event.attempt !== null) {
      if (lastAttempt !== null && event.attempt > lastAttempt) {
        markers.push({
          atSeq: event.seq,
          kind: "attempt_increment",
          redacted: false,
          spanId: event.spanId,
          previousSpanId: event.previousSpanId,
          fromProviderId: null,
          toProviderId: event.providerId,
          fromModel: null,
          toModel: event.model,
          fromAttempt: lastAttempt,
          toAttempt: event.attempt,
          reason: event.reason,
        });
      }
      lastAttempt = lastAttempt === null ? event.attempt : Math.max(lastAttempt, event.attempt);
    }
  }
  return markers;
}

function redactMarker(marker: TraceReassignmentDto): TraceReassignmentDto {
  return {
    ...marker,
    redacted: true,
    spanId: null,
    previousSpanId: null,
    fromProviderId: null,
    toProviderId: null,
    fromModel: null,
    toModel: null,
    fromAttempt: null,
    toAttempt: null,
    reason: null,
  };
}

export interface TraceReplayBuild {
  readonly events: readonly TraceEventDto[];
  readonly replay: TraceReplayDto;
}

/**
 * Builds replay metadata and the render-visible events.
 *
 * In `first_anomaly` mode every event with `seq > firstAnomaly.seq` is dropped
 * and reassignment markers after that point are reduced to redacted markers, so
 * later attempts cannot leak into the DOM.
 */
export function buildTraceReplay(
  rawEvents: readonly TraceEventDto[],
  runStatus: string | null,
  mode: TraceReplayMode,
): TraceReplayBuild {
  const ordered = dedupeTraceEvents(rawEvents);
  const firstAnomaly = locateFirstTraceAnomaly(ordered, runStatus);
  const allMarkers = locateTraceReassignments(ordered);

  if (mode === "live") {
    return {
      events: ordered,
      replay: {
        mode: "live",
        firstAnomaly,
        reassignments: allMarkers,
        truncated: false,
        truncatedAfterSeq: null,
        truncatedEventCount: 0,
      },
    };
  }

  const cutoff = firstAnomaly?.seq ?? null;
  const visible = cutoff === null ? ordered : ordered.filter((event) => event.seq <= cutoff);
  const hiddenCount = ordered.length - visible.length;
  const reassignments = allMarkers.map((marker) =>
    cutoff !== null && marker.atSeq > cutoff ? redactMarker(marker) : marker,
  );
  return {
    events: visible,
    replay: {
      mode: "first_anomaly",
      firstAnomaly,
      reassignments,
      truncated: cutoff !== null,
      truncatedAfterSeq: cutoff,
      truncatedEventCount: hiddenCount,
    },
  };
}

export interface MergedTraceStream {
  readonly events: readonly TraceEventDto[];
  readonly replay: TraceReplayDto;
  readonly coverage: TraceCoverageDto;
  readonly batchGaps: readonly TraceStreamGapDto[];
  readonly nextAfterSeq: number;
  readonly closed: boolean;
  readonly truncated: boolean;
}

function mergeCoverage(
  timeline: TraceCoverageDto,
  batch: TraceStreamBatchDto,
): TraceCoverageDto {
  const gaps = [...timeline.gaps];
  const seen = new Set(gaps.map((gap) => `${gap.from}:${gap.to}`));
  for (const gap of batch.coverage?.gaps ?? []) {
    const key = `${gap.from}:${gap.to}`;
    if (!seen.has(key)) {
      seen.add(key);
      gaps.push(gap);
    }
  }
  const issues = [...timeline.issues];
  for (const issue of batch.coverage?.issues ?? []) {
    if (!issues.includes(issue)) {
      issues.push(issue);
    }
  }
  return {
    legacy: timeline.legacy && (batch.coverage?.legacy ?? true),
    gaps,
    issues,
    pending: batch.coverage?.pending ?? timeline.pending,
    lastSeq: Math.max(
      timeline.lastSeq,
      batch.coverage?.lastSeq ?? 0,
      batch.nextAfterSeq,
    ),
    complete: batch.closed && (batch.coverage?.complete ?? timeline.complete),
  };
}

/**
 * Merges a `sf_resume_trace_stream` batch into an existing timeline.
 *
 * Replayed/duplicate `seq` values keep the first copy, gaps stay explicit
 * (never filled with fabricated events), and `first_anomaly` truncation is
 * re-applied so post-anomaly stream events stay invisible. For the 5,000-event
 * resume scenario, callers can pass the full accumulated event list; ordering
 * and deduplication remain O(n log n) and deterministic.
 */
export function mergeTraceStreamBatch(
  timeline: TraceTimelineDto,
  batch: TraceStreamBatchDto,
): MergedTraceStream {
  const merged = buildTraceReplay(
    [...timeline.events, ...batch.events],
    timeline.summary.status,
    timeline.replay.mode,
  );
  const replay: TraceReplayDto =
    timeline.replay.mode === "first_anomaly"
      ? {
          ...merged.replay,
          truncated: merged.replay.truncated || timeline.replay.truncated,
          truncatedAfterSeq:
            merged.replay.truncatedAfterSeq ?? timeline.replay.truncatedAfterSeq,
          truncatedEventCount: Math.max(
            merged.replay.truncatedEventCount,
            timeline.replay.truncatedEventCount,
          ),
        }
      : merged.replay;
  return {
    events: merged.events,
    replay,
    coverage: mergeCoverage(timeline.coverage, batch),
    batchGaps: batch.gaps,
    nextAfterSeq: batch.nextAfterSeq,
    closed: batch.closed,
    truncated: batch.truncated,
  };
}

/** Folds a resume batch into a timeline snapshot for rendering. */
export function applyTraceStreamBatch(
  timeline: TraceTimelineDto,
  batch: TraceStreamBatchDto,
): { readonly timeline: TraceTimelineDto; readonly batchGaps: readonly TraceStreamGapDto[] } {
  const merged = mergeTraceStreamBatch(timeline, batch);
  return {
    timeline: {
      ...timeline,
      events: merged.events,
      replay: merged.replay,
      coverage: merged.coverage,
    },
    batchGaps: merged.batchGaps,
  };
}

export interface AccumulatedTraceStream {
  readonly timeline: TraceTimelineDto;
  readonly gaps: readonly TraceStreamGapDto[];
}

function traceGapKey(gap: TraceStreamGapDto): string {
  return [
    gap.kind,
    gap.fromSeq ?? "null",
    gap.toSeq ?? "null",
    gap.lastContinuousSeq ?? "null",
    gap.observedSeq ?? "null",
    gap.resumeAfterSeq ?? "null",
    gap.reason,
  ].join("|");
}

/**
 * Folds any number of consecutive `sf_resume_trace_stream` batches into the
 * initial timeline. Events stay ordered/deduplicated by `seq`; gaps from every
 * batch are retained in first-seen order without fabricating missing events;
 * `first_anomaly` truncation is re-applied after every batch.
 */
export function applyTraceStreamBatches(
  timeline: TraceTimelineDto,
  batches: readonly TraceStreamBatchDto[],
): AccumulatedTraceStream {
  let current = timeline;
  const gaps: TraceStreamGapDto[] = [];
  const seenGaps = new Set<string>();
  for (const batch of batches) {
    const applied = applyTraceStreamBatch(current, batch);
    current = applied.timeline;
    for (const gap of applied.batchGaps) {
      const key = traceGapKey(gap);
      if (!seenGaps.has(key)) {
        seenGaps.add(key);
        gaps.push(gap);
      }
    }
  }
  return { timeline: current, gaps };
}
