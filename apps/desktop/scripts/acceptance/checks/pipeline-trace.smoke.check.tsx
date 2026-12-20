import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CheckpointsResponseDto,
  FlowRunsResponseDto,
  FlowsResponseDto,
} from "../../../src/ipc";
import { IPC_COMMAND_NAMES } from "../../../src/ipc/commands";
import { createDesktopQueryClient } from "../../../src/store/queryClient";
import {
  INITIAL_WORKBENCH_STATE,
  useWorkbenchStore,
} from "../../../src/store/workbenchStore";
import ProjectsSection from "../../../src/views/ProjectsView";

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

const PA_PROJECTS = {
  projects: [
    {
      id: "proj-a",
      factoryId: "factory-a",
      riskLevel: "low",
      baseSha: "abc123",
      checks: ["lint"],
    },
  ],
};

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

const ROUTES: Readonly<Record<string, unknown>> = {
  desktop_get_status: HOST_STATUS,
  pa_get_projects: PA_PROJECTS,
  sf_list_flows: FLOWS,
  sf_list_flow_runs: FLOW_RUNS,
  sf_list_checkpoints: CHECKPOINTS,
};

const calledCommands: string[] = [];

function enableTauriRuntime(): void {
  (window as unknown as { __TAURI_INTERNALS__?: Record<string, never> }).__TAURI_INTERNALS__ =
    {};
}

beforeEach(() => {
  calledCommands.length = 0;
  invokeMock.mockReset();
  enableTauriRuntime();
  invokeMock.mockImplementation((command: string) => {
    calledCommands.push(command);
    const value = ROUTES[command];
    if (value === undefined) {
      return Promise.reject(new Error(`unexpected command: ${command}`));
    }
    return Promise.resolve(value);
  });
  useWorkbenchStore.setState({
    ...INITIAL_WORKBENCH_STATE,
    selectedFactoryId: "factory-a",
    selectedProjectId: "proj-a",
  });
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("pipeline summaries", () => {
  it("renders flows, flow-runs, and checkpoints with explicit unknown fields", async () => {
    render(
      <QueryClientProvider client={createDesktopQueryClient()}>
        <ProjectsSection />
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("flows-table")).toBeInTheDocument();
    const flowsCard = screen.getByTestId("flows-card");
    expect(flowsCard).toHaveTextContent("composed:v1");
    expect(flowsCard).toHaveTextContent("flow-1");
    expect(flowsCard).toHaveTextContent("3");
    expect(flowsCard).toHaveTextContent("req-1");

    const runsList = await screen.findByTestId("flow-runs-list");
    expect(screen.getAllByTestId("flow-run-row")).toHaveLength(2);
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

    await waitFor(() =>
      expect(calledCommands).toEqual(
        expect.arrayContaining([
          "desktop_get_status",
          "pa_get_projects",
          "sf_list_flows",
          "sf_list_flow_runs",
          "sf_list_checkpoints",
        ]),
      ),
    );
    expect(
      calledCommands.every((command) =>
        (IPC_COMMAND_NAMES as readonly string[]).includes(command),
      ),
    ).toBe(true);
  });
});
