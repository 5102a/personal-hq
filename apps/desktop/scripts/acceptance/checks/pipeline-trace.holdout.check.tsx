import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  TraceEventDto,
  TraceReplayMode,
  TraceStreamBatchDto,
  TraceSummaryDto,
  TraceTimelineDto,
  TracesResponseDto,
} from "../../../src/ipc";
import { createDesktopQueryClient } from "../../../src/store/queryClient";
import {
  INITIAL_WORKBENCH_STATE,
  useWorkbenchStore,
} from "../../../src/store/workbenchStore";
import TraceListSection from "../../../src/views/TraceListView";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

const HOST_STATUS = {
  appName: "Personal HQ",
  version: "0.1.0",
  stage: "m2-02",
  transportMode: "aether-hub",
  sfStatus: "ok",
  paStatus: "ok",
  adHubStatus: "ok",
  routingObserverStatus: "unavailable",
  trayConfigured: true,
  cspConfigured: true,
};

function enableTauriRuntime(): void {
  (window as unknown as { __TAURI_INTERNALS__?: Record<string, never> }).__TAURI_INTERNALS__ =
    {};
}

function makeEvent(seq: number, overrides: Partial<TraceEventDto> = {}): TraceEventDto {
  return {
    seq,
    eventId: `evt-${seq}`,
    traceId: "trace-1",
    runId: "run-1",
    ts: null,
    occurredAt: null,
    source: "engine",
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

function makeSummary(runId: string, status: string): TraceSummaryDto {
  return {
    runId,
    traceId: `trace-${runId}`,
    factoryId: "factory-a",
    projectId: "proj-a",
    specId: null,
    requirementId: null,
    pipelineId: null,
    workflowVersion: null,
    previousRunId: null,
    startedAt: null,
    updatedAt: null,
    status,
    local: status,
    delivery: null,
    live: null,
    stopReason: null,
    coverage: null,
  };
}

function makeTimeline(runId: string, mode: TraceReplayMode): TraceTimelineDto {
  const events: TraceEventDto[] = [
    makeEvent(1, {
      runId,
      kind: "stage",
      type: "stage.started",
      status: "running",
      spanId: "span-1",
    }),
    makeEvent(2, {
      runId,
      kind: "decision",
      type: "dispatch.retry",
      status: "failed",
      spanId: "span-2",
      previousSpanId: "span-1",
      attempt: 1,
      providerId: "provider-a",
      model: "model-a",
    }),
    makeEvent(3, {
      runId,
      type: "attempt.started",
      status: "running",
      spanId: "span-3",
      previousSpanId: "span-2",
      attempt: 2,
      providerId: "provider-b",
      model: "model-b",
    }),
  ];
  const reassignments = [
    {
      atSeq: 2,
      kind: "retry",
      redacted: false,
      spanId: "span-2",
      previousSpanId: "span-1",
      fromProviderId: null,
      toProviderId: "provider-a",
      fromModel: null,
      toModel: "model-a",
      fromAttempt: null,
      toAttempt: 1,
      reason: null,
    },
    {
      atSeq: 3,
      kind: "provider_switch",
      redacted: mode === "first_anomaly",
      spanId: mode === "first_anomaly" ? null : "span-3",
      previousSpanId: mode === "first_anomaly" ? null : "span-2",
      fromProviderId: mode === "first_anomaly" ? null : "provider-a",
      toProviderId: mode === "first_anomaly" ? null : "provider-b",
      fromModel: mode === "first_anomaly" ? null : "model-a",
      toModel: mode === "first_anomaly" ? null : "model-b",
      fromAttempt: null,
      toAttempt: mode === "first_anomaly" ? null : 2,
      reason: mode === "first_anomaly" ? null : "switch provider",
    },
  ];
  const firstAnomaly = {
    seq: 2,
    origin: "terminal_failure",
    kind: "decision",
    type: "dispatch.retry",
    status: "failed",
    spanId: "span-2",
    nodeId: null,
    stage: null,
    role: null,
    attempt: 1,
    providerId: "provider-a",
    model: "model-a",
    tool: null,
    taskId: null,
    reason: null,
    source: "engine",
  };
  return {
    summary: makeSummary(runId, "failed"),
    coverage: {
      legacy: false,
      gaps: [{ from: 4, to: 5 }],
      issues: ["pending_unknown"],
      pending: 1,
      lastSeq: 6,
      complete: false,
    },
    events,
    replay: {
      mode,
      firstAnomaly,
      reassignments,
      truncated: mode === "first_anomaly",
      truncatedAfterSeq: mode === "first_anomaly" ? 2 : null,
      truncatedEventCount: mode === "first_anomaly" ? 1 : 0,
    },
    retriedAfterRefresh: false,
  };
}

const TRACE_LIST: TracesResponseDto = {
  traces: [makeSummary("run-1", "failed")],
  retriedAfterRefresh: false,
};

const STREAM_BATCH: TraceStreamBatchDto = {
  events: [makeEvent(7, { runId: "run-1", status: "running" })],
  gaps: [
    {
      kind: "stream_gap",
      fromSeq: 8,
      toSeq: 9,
      lastContinuousSeq: 7,
      observedSeq: 10,
      resumeAfterSeq: 7,
      reason: "stream sequence gap detected",
    },
  ],
  coverage: {
    legacy: false,
    gaps: [],
    issues: [],
    pending: 0,
    lastSeq: 10,
    complete: false,
  },
  nextAfterSeq: 7,
  closed: false,
  truncated: false,
  retriedAfterRefresh: false,
};

function installSfRoutes(): void {
  invokeMock.mockImplementation((command: string, args?: Record<string, unknown>) => {
    switch (command) {
      case "desktop_get_status":
        return Promise.resolve(HOST_STATUS);
      case "sf_list_traces":
        return Promise.resolve(TRACE_LIST);
      case "sf_get_trace_timeline": {
        const runId = typeof args?.["runId"] === "string" ? args["runId"] : "run-1";
        const mode: TraceReplayMode = args?.["mode"] === "live" ? "live" : "first_anomaly";
        return Promise.resolve(makeTimeline(runId, mode));
      }
      case "sf_resume_trace_stream":
        return Promise.resolve(STREAM_BATCH);
      default:
        return Promise.reject(new Error(`unexpected command: ${command}`));
    }
  });
}

function selectScope(): void {
  useWorkbenchStore.setState({
    ...INITIAL_WORKBENCH_STATE,
    selectedFactoryId: "factory-a",
    selectedProjectId: "proj-a",
  });
}

function renderTraceList() {
  return render(
    <QueryClientProvider client={createDesktopQueryClient()}>
      <TraceListSection />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  invokeMock.mockReset();
  enableTauriRuntime();
  installSfRoutes();
  selectScope();
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("trace replay and stream resume", () => {
  it("hides post-anomaly events in first_anomaly mode and reveals them in live mode", async () => {
    renderTraceList();

    const panel = await screen.findByTestId("trace-replay-panel");
    expect(panel).toHaveAttribute("data-mode", "first_anomaly");
    expect(screen.getByTestId("trace-replay-truncated")).toHaveTextContent(
      "已定位首次异常（seq=2）",
    );
    expect(screen.getByTestId("trace-replay-truncated")).toHaveTextContent("已截断 1 条事件");
    expect(screen.getByTestId("trace-replay-truncated")).toHaveTextContent("后续尝试不可见");

    const rows = screen.getAllByTestId("trace-timeline-event-row");
    expect(rows.map((row) => row.getAttribute("data-seq"))).toEqual(["1", "2"]);
    expect(panel).not.toHaveTextContent("provider-b");

    const redacted = screen
      .getAllByTestId("trace-reassignment-row")
      .filter((row) => row.getAttribute("data-redacted") === "true");
    expect(redacted).toHaveLength(1);
    expect(redacted[0]).toHaveTextContent("provider_switch");
    expect(redacted[0]).toHaveTextContent("已脱敏");
    expect(redacted[0]).not.toHaveTextContent("provider-b");

    expect(screen.getByTestId("trace-gap-unknown")).toHaveTextContent("seq 4..5");
    expect(screen.getByTestId("trace-gap-unknown")).toHaveTextContent("unknown");
    expect(screen.getByTestId("trace-coverage-issue")).toHaveTextContent("pending_unknown");
    expect(screen.getByTestId("trace-coverage-incomplete")).toHaveTextContent(
      "coverage.complete=false",
    );
    expect(screen.getByTestId("trace-anomaly-detail")).toHaveTextContent("seq=2");
    expect(screen.getByTestId("trace-anomaly-detail")).toHaveTextContent("dispatch.retry");
    expect(screen.getByTestId("trace-replay-summary")).toHaveTextContent("coverageComplete=false");

    fireEvent.click(screen.getByTestId("trace-replay-mode-live"));
    await waitFor(() =>
      expect(
        screen
          .getAllByTestId("trace-timeline-event-row")
          .map((row) => row.getAttribute("data-seq")),
      ).toEqual(["1", "2", "3"]),
    );
    expect(screen.queryByTestId("trace-replay-truncated")).not.toBeInTheDocument();
    expect(
      screen
        .getAllByTestId("trace-reassignment-row")
        .every((row) => row.getAttribute("data-redacted") === "false"),
    ).toBe(true);
    expect(screen.getByTestId("trace-replay-panel")).toHaveTextContent("provider-b");
    expect(invokeMock).toHaveBeenCalledWith(
      "sf_get_trace_timeline",
      expect.objectContaining({ factoryId: "factory-a", projectId: "proj-a", runId: "run-1", mode: "live" }),
    );
  });

  it("resumes the trace stream from the cursor and shows stream gaps explicitly", async () => {
    renderTraceList();

    await screen.findByTestId("trace-replay-panel");
    fireEvent.click(screen.getByTestId("trace-stream-resume"));

    await waitFor(() =>
      expect(screen.getByTestId("trace-stream-note")).toHaveTextContent("收到 1 条事件"),
    );
    expect(screen.getByTestId("trace-stream-note")).toHaveTextContent("gaps=1");
    expect(invokeMock).toHaveBeenCalledWith(
      "sf_resume_trace_stream",
      expect.objectContaining({
        factoryId: "factory-a",
        projectId: "proj-a",
        runId: "run-1",
        afterSeq: 6,
      }),
    );
    const gaps = screen.getAllByTestId("trace-gap-unknown");
    expect(gaps.some((gap) => gap.textContent?.includes("stream_gap"))).toBe(true);
    expect(
      gaps.some(
        (gap) =>
          gap.textContent?.includes("fromSeq=8") &&
          gap.textContent?.includes("toSeq=9") &&
          gap.textContent?.includes("未补齐区间显示 unknown"),
      ),
    ).toBe(true);
    expect(
      screen
        .getAllByTestId("trace-timeline-event-row")
        .map((row) => row.getAttribute("data-seq")),
    ).toEqual(["1", "2"]);
  });
});
