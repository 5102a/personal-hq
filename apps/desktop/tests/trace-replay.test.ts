import { describe, expect, it } from "vitest";
import type {
  TraceCoverageDto,
  TraceEventDto,
  TraceStreamBatchDto,
  TraceStreamGapDto,
  TraceTimelineDto,
} from "../src/ipc";
import {
  TRACE_FAILURE_STATUSES,
  applyTraceStreamBatch,
  applyTraceStreamBatches,
  buildTraceReplay,
  dedupeTraceEvents,
  locateFirstTraceAnomaly,
  mergeTraceStreamBatch,
} from "../src/views/traceReplay";

function makeEvent(seq: number, overrides: Partial<TraceEventDto> = {}): TraceEventDto {
  return {
    seq,
    eventId: `evt-${seq}`,
    traceId: "trace-1",
    runId: "run-1",
    ts: null,
    occurredAt: null,
    source: "test",
    kind: "attempt",
    type: "attempt.started",
    status: "running",
    spanId: `span-${seq}`,
    parentSpanId: null,
    previousSpanId: null,
    nodeId: null,
    stage: null,
    role: null,
    attempt: null,
    providerId: null,
    model: null,
    tool: null,
    taskId: null,
    reason: null,
    links: [],
    evidenceRefs: [],
    durationMs: null,
    ...overrides,
  };
}

const baseCoverage: TraceCoverageDto = {
  legacy: false,
  gaps: [],
  issues: [],
  pending: 0,
  lastSeq: 0,
  complete: false,
};

function makeBatch(
  events: readonly TraceEventDto[],
  overrides: Partial<TraceStreamBatchDto> = {},
): TraceStreamBatchDto {
  return {
    events,
    gaps: [],
    coverage: null,
    nextAfterSeq: events.at(-1)?.seq ?? 0,
    closed: false,
    truncated: false,
    retriedAfterRefresh: false,
    ...overrides,
  };
}

describe("dedupeTraceEvents", () => {
  it("orders 5,000 events ascending and keeps only the first copy of duplicate seqs", () => {
    const input: TraceEventDto[] = [];
    for (let seq = 5_000; seq >= 1; seq -= 1) {
      input.push(makeEvent(seq, { type: `original-${seq}` }));
      if (seq % 7 === 0) {
        input.push(makeEvent(seq, { type: `duplicate-${seq}` }));
      }
    }
    const deduped = dedupeTraceEvents(input);
    expect(deduped).toHaveLength(5_000);
    expect(deduped[0]?.seq).toBe(1);
    expect(deduped[4_999]?.seq).toBe(5_000);
    for (let index = 1; index < deduped.length; index += 1) {
      expect(deduped[index]!.seq).toBe(deduped[index - 1]!.seq + 1);
    }
    expect(deduped[6]?.type).toBe("original-7");
  });
});

describe("buildTraceReplay", () => {
  const events: readonly TraceEventDto[] = [
    makeEvent(1, { kind: "stage", type: "stage.started", status: "running", spanId: "span-1" }),
    makeEvent(2, {
      kind: "decision",
      type: "dispatch.retry",
      status: "failed",
      spanId: "span-2",
      previousSpanId: "span-1",
      links: ["span-1"],
      attempt: 1,
      providerId: "provider-a",
      model: "model-a",
      reason: "token=synthetic-secret",
    }),
    makeEvent(3, {
      type: "attempt.started",
      status: "running",
      spanId: "span-3",
      previousSpanId: "span-2",
      attempt: 2,
      providerId: "provider-b",
      model: "model-b",
      reason: "switch provider",
    }),
    makeEvent(4, {
      type: "attempt.completed",
      status: "succeeded",
      spanId: "span-4",
      attempt: 3,
      providerId: "provider-b",
      model: "model-c",
    }),
  ];

  it("truncates events after the first anomaly and redacts later reassignment details", () => {
    const { events: visible, replay } = buildTraceReplay(events, "failed", "first_anomaly");
    expect(visible.map((event) => event.seq)).toEqual([1, 2]);
    expect(replay.mode).toBe("first_anomaly");
    expect(replay.truncated).toBe(true);
    expect(replay.truncatedAfterSeq).toBe(2);
    expect(replay.truncatedEventCount).toBe(2);
    expect(replay.firstAnomaly).toMatchObject({
      seq: 2,
      origin: "terminal_failure",
      type: "dispatch.retry",
      status: "failed",
    });
    const afterCutoff = replay.reassignments.filter((marker) => marker.atSeq > 2);
    expect(afterCutoff.length).toBeGreaterThan(0);
    for (const marker of afterCutoff) {
      expect(marker.redacted).toBe(true);
      expect(marker.spanId).toBeNull();
      expect(marker.previousSpanId).toBeNull();
      expect(marker.fromProviderId).toBeNull();
      expect(marker.toProviderId).toBeNull();
      expect(marker.fromModel).toBeNull();
      expect(marker.toModel).toBeNull();
      expect(marker.fromAttempt).toBeNull();
      expect(marker.toAttempt).toBeNull();
      expect(marker.reason).toBeNull();
    }
    const atCutoff = replay.reassignments.filter((marker) => marker.atSeq === 2);
    expect(atCutoff.some((marker) => marker.kind === "retry" && !marker.redacted)).toBe(true);
  });

  it("keeps every event and full reassignment detail in live mode", () => {
    const { events: visible, replay } = buildTraceReplay(events, "failed", "live");
    expect(visible.map((event) => event.seq)).toEqual([1, 2, 3, 4]);
    expect(replay.mode).toBe("live");
    expect(replay.truncated).toBe(false);
    expect(replay.truncatedAfterSeq).toBeNull();
    expect(replay.truncatedEventCount).toBe(0);
    expect(replay.reassignments.every((marker) => !marker.redacted)).toBe(true);
    const kinds = new Set(replay.reassignments.map((marker) => marker.kind));
    expect(kinds.has("retry")).toBe(true);
    expect(kinds.has("provider_switch")).toBe(true);
    expect(kinds.has("model_switch")).toBe(true);
    expect(kinds.has("attempt_increment")).toBe(true);
    expect(
      replay.reassignments.some(
        (marker) =>
          marker.kind === "provider_switch" &&
          marker.atSeq === 3 &&
          marker.fromProviderId === "provider-a" &&
          marker.toProviderId === "provider-b",
      ),
    ).toBe(true);
  });

  it("classifies failure statuses, then cancelled, then open spans for failed runs", () => {
    expect([...TRACE_FAILURE_STATUSES].sort()).toEqual([
      "blocked",
      "failed",
      "rejected",
      "stale",
      "unknown",
    ]);
    for (const status of TRACE_FAILURE_STATUSES) {
      const anomaly = locateFirstTraceAnomaly(
        [makeEvent(1), makeEvent(2, { status })],
        "failed",
      );
      expect(anomaly?.seq, status).toBe(2);
      expect(anomaly?.origin, status).toBe("terminal_failure");
    }

    const cancelled = locateFirstTraceAnomaly(
      [makeEvent(1, { status: "running" }), makeEvent(2, { status: "cancelled" })],
      "cancelled",
    );
    expect(cancelled).toMatchObject({ seq: 2, origin: "cancelled" });

    const open = locateFirstTraceAnomaly(
      [makeEvent(1, { status: "running" }), makeEvent(2, { status: "passed" })],
      "failed",
    );
    expect(open).toMatchObject({ seq: 1, origin: "open_span" });

    const healthy = locateFirstTraceAnomaly([makeEvent(1, { status: "running" })], "succeeded");
    expect(healthy).toBeNull();
  });
});

describe("mergeTraceStreamBatch", () => {
  function timeline(events: readonly TraceEventDto[]): TraceTimelineDto {
    const { replay } = buildTraceReplay(events, "failed", "first_anomaly");
    const { events: replayEvents } = buildTraceReplay(events, "failed", "first_anomaly");
    return {
      summary: {
        runId: "run-1",
        traceId: "trace-1",
        factoryId: "factory-a",
        projectId: "proj-a",
        specId: null,
        requirementId: null,
        pipelineId: null,
        workflowVersion: null,
        previousRunId: null,
        startedAt: null,
        updatedAt: null,
        status: "failed",
        local: null,
        delivery: null,
        live: null,
        stopReason: null,
        coverage: null,
      },
      coverage: { ...baseCoverage, lastSeq: 3_000 },
      events: replayEvents,
      replay,
      retriedAfterRefresh: false,
    };
  }

  it("resumes 3,000 + 2,000 events with 500 duplicated seqs and no holes", () => {
    const firstHalf = Array.from({ length: 3_000 }, (_, index) =>
      makeEvent(index + 1, { status: index === 0 ? "failed" : "passed" }),
    );
    const secondHalf = Array.from({ length: 2_500 }, (_, index) =>
      makeEvent(index + 2_501, { status: "passed" }),
    );
    // Batch overlaps 2501..3000 (500 duplicated seqs) and replays them.
    const batch = makeBatch(secondHalf, {
      nextAfterSeq: 5_000,
      closed: true,
      coverage: { ...baseCoverage, lastSeq: 5_000, complete: true },
    });
    const snapshot = timeline(firstHalf);
    // live mode to accumulate all 5,000 events for the continuity check.
    const liveTimeline: TraceTimelineDto = {
      ...snapshot,
      replay: { ...snapshot.replay, mode: "live", truncated: false, truncatedAfterSeq: null, truncatedEventCount: 0 },
      events: firstHalf,
    };
    const merged = mergeTraceStreamBatch(liveTimeline, batch);
    expect(merged.events).toHaveLength(5_000);
    expect(merged.events[0]?.seq).toBe(1);
    expect(merged.events[4_999]?.seq).toBe(5_000);
    expect(merged.events.every((event, index) => event.seq === index + 1)).toBe(true);
    expect(merged.batchGaps).toHaveLength(0);
    expect(merged.coverage.gaps).toHaveLength(0);
    expect(merged.coverage.lastSeq).toBe(5_000);
    expect(merged.coverage.complete).toBe(true);
    expect(merged.closed).toBe(true);
    expect(merged.truncated).toBe(false);
    expect(merged.nextAfterSeq).toBe(5_000);

    const applied = applyTraceStreamBatch(liveTimeline, batch);
    expect(applied.timeline.events).toHaveLength(5_000);
    expect(applied.timeline.coverage).toEqual(merged.coverage);
    expect(applied.batchGaps).toEqual([]);
  });

  it("keeps gaps explicit instead of fabricating missing events and re-applies truncation", () => {
    const baseEvents = [
      makeEvent(1, { status: "failed" }),
      makeEvent(2, { status: "succeeded" }),
    ];
    const gap: TraceStreamGapDto = {
      kind: "stream_gap",
      fromSeq: 3,
      toSeq: 5,
      lastContinuousSeq: 2,
      observedSeq: 6,
      resumeAfterSeq: 2,
      reason: "stream sequence gap detected",
    };
    const batch = makeBatch([makeEvent(6, { status: "succeeded" })], {
      gaps: [gap],
      nextAfterSeq: 6,
      closed: false,
      coverage: { ...baseCoverage, gaps: [{ from: 3, to: 5 }], lastSeq: 6 },
    });
    const applied = applyTraceStreamBatch(timeline(baseEvents), batch);
    expect(applied.batchGaps).toEqual([gap]);
    expect(applied.timeline.events.map((event) => event.seq)).toEqual([1]);
    expect(applied.timeline.replay.truncated).toBe(true);
    expect(applied.timeline.replay.truncatedAfterSeq).toBe(1);
    expect(applied.timeline.coverage.gaps).toEqual([{ from: 3, to: 5 }]);
    expect(applied.timeline.coverage.complete).toBe(false);
  });

  it("accumulates consecutive batches with ordered dedupe and retains every gap", () => {
    const baseEvents = [makeEvent(1), makeEvent(2), makeEvent(3)];
    const liveSnapshot = timeline([]);
    const live: TraceTimelineDto = {
      ...liveSnapshot,
      events: baseEvents,
      replay: {
        mode: "live",
        firstAnomaly: null,
        reassignments: [],
        truncated: false,
        truncatedAfterSeq: null,
        truncatedEventCount: 0,
      },
      coverage: { ...baseCoverage, lastSeq: 3 },
    };
    const firstGap: TraceStreamGapDto = {
      kind: "stream_gap",
      fromSeq: 8,
      toSeq: 9,
      lastContinuousSeq: 7,
      observedSeq: 10,
      resumeAfterSeq: 7,
      reason: "first gap",
    };
    const secondGap: TraceStreamGapDto = {
      kind: "stream_gap",
      fromSeq: 12,
      toSeq: 13,
      lastContinuousSeq: 11,
      observedSeq: 14,
      resumeAfterSeq: 11,
      reason: "second gap",
    };
    const firstBatch = makeBatch(
      [makeEvent(5), makeEvent(4), makeEvent(5)],
      {
        gaps: [firstGap, firstGap],
        nextAfterSeq: 5,
        coverage: { ...baseCoverage, lastSeq: 5 },
      },
    );
    const secondBatch = makeBatch(
      [makeEvent(6), makeEvent(4)],
      {
        gaps: [secondGap, firstGap],
        nextAfterSeq: 6,
        closed: true,
        coverage: { ...baseCoverage, lastSeq: 6, complete: true },
      },
    );
    const accumulated = applyTraceStreamBatches(live, [firstBatch, secondBatch]);
    expect(accumulated.timeline.events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(accumulated.gaps).toEqual([firstGap, secondGap]);
    expect(accumulated.timeline.coverage.lastSeq).toBe(6);
    expect(accumulated.timeline.coverage.complete).toBe(true);
  });
});
