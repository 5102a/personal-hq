import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CheckpointsResponseDto,
  FlowRunsResponseDto,
  FlowsResponseDto,
  TraceEventDto,
  TraceReplayMode,
  TraceSummaryDto,
  TraceTimelineDto,
  TraceStreamBatchDto,
  TracesResponseDto,
} from "../src/ipc";
import { belongsToScope, isScopedKey } from "../src/store/queryKeys";
import { createDesktopQueryClient } from "../src/store/queryClient";
import { INITIAL_WORKBENCH_STATE, useWorkbenchStore } from "../src/store/workbenchStore";
import ShellWorkbench from "../src/layout/ShellWorkbench";
import ProjectsSection from "../src/views/ProjectsView";
import TraceListSection from "../src/views/TraceListView";
import { ViewSourcesProvider } from "../src/views/data/ViewSourcesProvider";
import {
  AD_HUB,
  createFixtureViewSources,
  DB_STATUS,
  HOST_STATUS,
  PA_ADJUSTMENT_EXECUTION,
  PA_DECISION_INBOX,
  PA_DELIVERY_ACCEPTANCE,
  PA_BRIEF,
  PA_OPERATING_VIEW,
  PA_OUTCOME_PROGRESS,
  PA_PROJECTS,
} from "./fixtures/viewFixtures";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

function enableTauriRuntime(): void {
  (window as unknown as { __TAURI_INTERNALS__?: Record<string, never> }).__TAURI_INTERNALS__ = {};
}

function selectScope(factoryId: string | null, projectId: string | null): void {
  useWorkbenchStore.setState({
    ...INITIAL_WORKBENCH_STATE,
    selectedFactoryId: factoryId,
    selectedProjectId: projectId,
  });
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
  const firstAnomaly =
    runId === "run-2"
      ? {
          seq: 1,
          origin: "terminal_failure",
          kind: "stage",
          type: "stage.failed",
          status: "failed",
          spanId: "span-1",
          nodeId: "node-x",
          stage: "build",
          role: null,
          attempt: null,
          providerId: null,
          model: null,
          tool: null,
          taskId: null,
          reason: null,
          source: "engine",
        }
      : {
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
    // Deliberately include post-cutoff event seq=3 in the first_anomaly payload
    // to verify the renderer's defense-in-depth filter.
    events,
    replay: {
      mode,
      firstAnomaly,
      reassignments,
      truncated: mode === "first_anomaly",
      truncatedAfterSeq: mode === "first_anomaly" ? firstAnomaly.seq : null,
      truncatedEventCount: mode === "first_anomaly" ? (runId === "run-2" ? 2 : 1) : 0,
    },
    retriedAfterRefresh: false,
  };
}

const FLOWS: FlowsResponseDto = {
  flows: [
    {
      refId: "composed:v1",
      digest: "sha256:abc",
      apiVersion: "sf/v2",
      kind: "Composition",
      id: "flow-1",
      revision: 3,
      level: "project",
      nodeCount: 2,
      referencedBy: ["req-1"],
      expiresAt: null,
    },
  ],
  retriedAfterRefresh: false,
};

const FLOW_RUNS: FlowRunsResponseDto = {
  runs: [
    {
      factoryId: "factory-a",
      projectId: "proj-a",
      rootRunId: "run-root-1",
      status: "running",
      revision: 1,
      previousRunId: null,
      goal: "ship feature",
      requirementId: "req-1",
      specId: null,
      planDigest: null,
      riskLevel: "low",
      createdAt: null,
      updatedAt: "2026-12-20T00:00:00Z",
      activeMs: null,
      maxActiveMs: null,
      deadlineAt: null,
      cancelRequested: null,
      interventionCount: null,
      outcomes: { local: "verified", delivery: null, live: null },
      nodes: [
        {
          nodePath: "build/node",
          status: "running",
          attemptCount: 2,
          lastAttemptStatus: null,
          lastAttemptAt: null,
          issue: {
            code: "NEEDS_INPUT",
            owner: "pm",
            nextAction: "clarify",
            observed: null,
            expected: null,
          },
          blockedBy: [],
          rootCauseIds: [],
          validity: "valid",
          skipReason: null,
        },
      ],
      planGaps: [],
    },
    {
      factoryId: "factory-a",
      projectId: "proj-a",
      rootRunId: "run-root-empty",
      status: null,
      revision: null,
      previousRunId: null,
      goal: null,
      requirementId: null,
      specId: null,
      planDigest: null,
      riskLevel: null,
      createdAt: null,
      updatedAt: null,
      activeMs: null,
      maxActiveMs: null,
      deadlineAt: null,
      cancelRequested: null,
      interventionCount: null,
      outcomes: { local: null, delivery: null, live: null },
      nodes: [],
      planGaps: [],
    },
  ],
  retriedAfterRefresh: false,
};

const CHECKPOINTS: CheckpointsResponseDto = {
  checkpoints: [
    {
      factoryId: "factory-a",
      projectId: "proj-a",
      requirementId: "req-1",
      cycleId: "cycle-1",
      revision: 2,
      interventionCount: 1,
      additionalInterventions: 0,
      stages: {
        development: {
          stage: "development",
          requestId: "req-dev",
          subjectDigest: null,
          status: "approved",
          summary: "ok",
          requestedAt: null,
          expiresAt: null,
          decidedAt: null,
          completedAt: null,
          invalidatedAt: null,
        },
        merge: null,
        release: null,
      },
      exceptions: [],
    },
  ],
  retriedAfterRefresh: false,
};

const TRACE_LIST: TracesResponseDto = {
  traces: [makeSummary("run-1", "failed"), makeSummary("run-2", "failed")],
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

function installSfRoutes(
  streamBatchFor?: (afterSeq: number, runId: string) => TraceStreamBatchDto,
  timelineFor?: (runId: string, mode: TraceReplayMode) => TraceTimelineDto,
): void {
  invokeMock.mockImplementation((command: string, args?: Record<string, unknown>) => {
    const projectId = typeof args?.["projectId"] === "string" ? args["projectId"] : "proj-a";
    switch (command) {
      case "desktop_get_status":
        return Promise.resolve(HOST_STATUS);
      case "pa_get_brief":
        return Promise.resolve(PA_BRIEF);
      case "pa_get_projects":
        return Promise.resolve(PA_PROJECTS);
      case "pa_get_operating_view":
        return Promise.resolve(PA_OPERATING_VIEW);
      case "pa_adjustment_execution":
        return Promise.resolve(PA_ADJUSTMENT_EXECUTION);
      case "pa_delivery_acceptance":
        return Promise.resolve(PA_DELIVERY_ACCEPTANCE);
      case "pa_outcome_progress":
        return Promise.resolve(PA_OUTCOME_PROGRESS);
      case "pa_decision_inbox":
        return Promise.resolve(PA_DECISION_INBOX);
      case "pa_get_history":
        return Promise.resolve({ entries: [], pageLimitReached: false, nextAfter: null });
      case "ad_probe_hub":
        return Promise.resolve(AD_HUB);
      case "desktop_get_db_status":
        return Promise.resolve(DB_STATUS);
      case "sf_list_flows":
        return Promise.resolve({
          ...FLOWS,
          flows: FLOWS.flows.map((flow) => ({
            ...flow,
            refId: `composed:${projectId}`,
            id: `flow-${projectId}`,
          })),
        });
      case "sf_list_flow_runs":
        return Promise.resolve(FLOW_RUNS);
      case "sf_list_checkpoints":
        return Promise.resolve(CHECKPOINTS);
      case "sf_list_traces":
        return Promise.resolve(TRACE_LIST);
      case "sf_get_trace_timeline": {
        const runId = typeof args?.["runId"] === "string" ? args["runId"] : "run-1";
        const mode = args?.["mode"] === "live" ? "live" : "first_anomaly";
        return Promise.resolve(
          timelineFor === undefined ? makeTimeline(runId, mode) : timelineFor(runId, mode),
        );
      }
      case "sf_resume_trace_stream": {
        const afterSeq = typeof args?.["afterSeq"] === "number" ? args["afterSeq"] : 0;
        const runId = typeof args?.["runId"] === "string" ? args["runId"] : "run-1";
        return Promise.resolve(
          streamBatchFor === undefined ? STREAM_BATCH : streamBatchFor(afterSeq, runId),
        );
      }
      default:
        return Promise.reject(new Error(`unexpected command: ${command}`));
    }
  });
}

function renderWithClient(ui: ReactElement) {
  const client = createDesktopQueryClient();
  const sources = createFixtureViewSources();
  const result = render(
    <QueryClientProvider client={client}>
      <ViewSourcesProvider sources={sources}>{ui}</ViewSourcesProvider>
    </QueryClientProvider>,
  );
  return { client, ...result };
}

beforeEach(() => {
  invokeMock.mockReset();
  useWorkbenchStore.setState({ ...INITIAL_WORKBENCH_STATE });
});

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("M2-02 pipeline summaries", () => {
  it("renders flows, flow-runs and checkpoints with explicit unknown fields", async () => {
    enableTauriRuntime();
    installSfRoutes();
    selectScope("factory-a", "proj-a");
    renderWithClient(<ProjectsSection />);

    expect(await screen.findByTestId("flows-table")).toBeInTheDocument();
    const flowsCard = screen.getByTestId("flows-card");
    expect(flowsCard).toHaveTextContent("composed:proj-a");
    expect(flowsCard).toHaveTextContent("flow-proj-a");
    expect(flowsCard).toHaveTextContent("3");
    expect(flowsCard).toHaveTextContent("req-1");

    const runsList = await screen.findByTestId("flow-runs-list");
    const rows = screen.getAllByTestId("flow-run-row");
    expect(rows).toHaveLength(2);
    expect(runsList).toHaveTextContent("rootRunId=run-root-1");
    expect(runsList).toHaveTextContent("outcomes(local/delivery/live)=verified/unknown/unknown");
    expect(runsList).toHaveTextContent("nodes=unknown（未报告节点）");
    const nodeRow = screen.getByTestId("flow-run-node-row");
    expect(nodeRow).toHaveTextContent("nodePath=build/node");
    expect(nodeRow).toHaveTextContent("attempts=2");
    expect(nodeRow).toHaveTextContent("lastAttempt=unknown");
    expect(nodeRow).toHaveTextContent("issue=NEEDS_INPUT");
    expect(nodeRow).toHaveTextContent("validity=valid");
    expect(nodeRow).toHaveTextContent("skipReason=unknown");

    const checkpoints = await screen.findByTestId("checkpoints-table");
    expect(checkpoints).toHaveTextContent("requirementId=req-1");
    expect(checkpoints).toHaveTextContent("cycleId=cycle-1");
    expect(screen.queryByTestId("checkpoint-stage-merge")).not.toBeInTheDocument();
    expect(screen.getByTestId("checkpoint-stage-merge-unknown")).toHaveTextContent(
      "unknown（未请求或省略）",
    );
    expect(screen.getByTestId("checkpoint-stage-release-unknown")).toHaveTextContent(
      "unknown（未请求或省略）",
    );
    expect(screen.getByTestId("checkpoint-stage-development")).toHaveTextContent(
      "status=approved",
    );
  });
});

describe("M2-02 trace timeline replay", () => {
  it("hides post-anomaly events in first_anomaly mode and reveals them in live mode", async () => {
    enableTauriRuntime();
    installSfRoutes();
    selectScope("factory-a", "proj-a");
    renderWithClient(<TraceListSection />);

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
      expect(screen.getAllByTestId("trace-timeline-event-row").map((row) => row.getAttribute("data-seq"))).toEqual([
        "1",
        "2",
        "3",
      ]),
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
      expect.objectContaining({ runId: "run-1", mode: "live" }),
    );

    fireEvent.click(screen.getAllByTestId("trace-run-option")[1]!);
    await waitFor(() =>
      expect(screen.getByTestId("trace-replay-summary")).toHaveTextContent("runId=run-2"),
    );
    expect(screen.getByTestId("trace-anomaly-detail")).toHaveTextContent("seq=1");
  });

  it("resumes the trace stream from the cursor and shows stream gaps explicitly", async () => {
    enableTauriRuntime();
    installSfRoutes();
    selectScope("factory-a", "proj-a");
    renderWithClient(<TraceListSection />);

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
      screen.getAllByTestId("trace-timeline-event-row").map((row) => row.getAttribute("data-seq")),
    ).toEqual(["1", "2"]);
  });

  it("accumulates consecutive stream resumes without dropping events or earlier gaps", async () => {
    enableTauriRuntime();
    const gap: TraceStreamBatchDto["gaps"][number] = {
      kind: "stream_gap",
      fromSeq: 8,
      toSeq: 9,
      lastContinuousSeq: 7,
      observedSeq: 10,
      resumeAfterSeq: 7,
      reason: "first batch gap",
    };
    installSfRoutes(
      (afterSeq, runId) => {
        if (afterSeq === 3) {
          return {
            events: [makeEvent(4, { runId }), makeEvent(5, { runId })],
            gaps: [gap],
            coverage: { ...STREAM_BATCH.coverage!, lastSeq: 5 },
            nextAfterSeq: 5,
            closed: false,
            truncated: false,
            retriedAfterRefresh: false,
          };
        }
        return {
          events: [makeEvent(6, { runId }), makeEvent(5, { runId })],
          gaps: [],
          coverage: { ...STREAM_BATCH.coverage!, lastSeq: 6 },
          nextAfterSeq: 6,
          closed: true,
          truncated: false,
          retriedAfterRefresh: false,
        };
      },
      (runId, mode) => {
        const base = makeTimeline(runId, mode);
        return {
          ...base,
          coverage: {
            ...base.coverage!,
            gaps: [],
            issues: [],
            pending: 0,
            lastSeq: 3,
          },
        };
      },
    );
    selectScope("factory-a", "proj-a");
    renderWithClient(<TraceListSection />);

    await screen.findByTestId("trace-replay-panel");
    fireEvent.click(screen.getByTestId("trace-replay-mode-live"));
    await waitFor(() =>
      expect(
        screen
          .getAllByTestId("trace-timeline-event-row")
          .map((row) => row.getAttribute("data-seq")),
      ).toEqual(["1", "2", "3"]),
    );

    fireEvent.click(screen.getByTestId("trace-stream-resume"));
    await waitFor(() =>
      expect(
        screen
          .getAllByTestId("trace-timeline-event-row")
          .map((row) => row.getAttribute("data-seq")),
      ).toEqual(["1", "2", "3", "4", "5"]),
    );
    expect(screen.getByTestId("trace-stream-note")).toHaveTextContent("收到 2 条事件");

    fireEvent.click(screen.getByTestId("trace-stream-resume"));
    await waitFor(() =>
      expect(
        screen
          .getAllByTestId("trace-timeline-event-row")
          .map((row) => row.getAttribute("data-seq")),
      ).toEqual(["1", "2", "3", "4", "5", "6"]),
    );
    expect(screen.getByTestId("trace-stream-note")).toHaveTextContent("收到 2 条事件");
    expect(
      screen
        .getAllByTestId("trace-gap-unknown")
        .some(
          (node) =>
            node.textContent?.includes("stream_gap") &&
            node.textContent?.includes("fromSeq=8") &&
            node.textContent?.includes("toSeq=9"),
        ),
    ).toBe(true);
    const calls = invokeMock.mock.calls.filter(([command]) => command === "sf_resume_trace_stream");
    expect(calls.map(([, args]) => (args as { afterSeq: number }).afterSeq)).toEqual([3, 5]);
  });

  it("isolates scoped SF read-only caches when switching projects", async () => {
    enableTauriRuntime();
    installSfRoutes();
    useWorkbenchStore.setState({
      ...INITIAL_WORKBENCH_STATE,
      activeSection: "projects",
      selectedFactoryId: "factory-a",
      selectedProjectId: "proj-a",
    });
    const { client } = renderWithClient(<ShellWorkbench />);

    await screen.findByTestId("projects-list");
    await waitFor(() =>
      expect(screen.getByTestId("flows-table")).toHaveTextContent("composed:proj-a"),
    );

    fireEvent.click(screen.getByTestId("project-option-factory-a-proj-b"));
    await waitFor(() =>
      expect(screen.getByTestId("flows-table")).toHaveTextContent("composed:proj-b"),
    );
    expect(screen.getByTestId("flows-table")).not.toHaveTextContent("composed:proj-a");
    expect(screen.queryByText(/composed:proj-a/)).not.toBeInTheDocument();

    await waitFor(() => {
      const scoped = client
        .getQueryCache()
        .findAll({ predicate: (query) => isScopedKey(query.queryKey) });
      expect(scoped.length).toBeGreaterThan(0);
      expect(
        scoped.every((query) =>
          belongsToScope(query.queryKey, { factoryId: "factory-a", projectId: "proj-b" }),
        ),
      ).toBe(true);
      expect(
        scoped.some((query) =>
          belongsToScope(query.queryKey, { factoryId: "factory-a", projectId: "proj-a" }),
        ),
      ).toBe(false);
    });
  });
});
