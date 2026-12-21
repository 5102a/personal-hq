import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeIpcError, hostUnavailableView, presentIpcError, type PaBriefDto } from "../src/ipc";
import { createDesktopQueryClient } from "../src/store/queryClient";
import { INITIAL_WORKBENCH_STATE, useWorkbenchStore } from "../src/store/workbenchStore";
import PaReconciliationSection, { PaReconciliationView } from "../src/views/PaReconciliationView";
import {
  PA_ADJUSTMENT_EXECUTION,
  PA_BRIEF,
  PA_DECISION_INBOX,
  PA_DELIVERY_ACCEPTANCE,
  PA_GOAL_WORKSPACE,
  PA_OPERATING_VIEW,
  PA_OUTCOME_PROGRESS,
  PA_PROJECTS,
  PA_SYNC_STATUS,
} from "./fixtures/viewFixtures";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

const HOST_STATUS = {
  appName: "Personal HQ",
  version: "0.1.0",
  stage: "m1-06",
  transportMode: "aether-hub",
  sfStatus: "ok",
  paStatus: "ok",
  adHubStatus: "ok",
  routingObserverStatus: "unavailable",
  trayConfigured: true,
  cspConfigured: true,
};

function enableTauriRuntime(): void {
  (window as unknown as { __TAURI_INTERNALS__?: Record<string, never> }).__TAURI_INTERNALS__ = {};
}

function installHost(): void {
  invokeMock.mockImplementation((command: string) => {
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
      case "pa_get_sync_status":
        return Promise.resolve(PA_SYNC_STATUS);
      case "pa_goal_workspace":
        return Promise.resolve(PA_GOAL_WORKSPACE);
      default:
        return Promise.reject(new Error(`unexpected command: ${command}`));
    }
  });
}

beforeEach(() => {
  invokeMock.mockReset();
  useWorkbenchStore.setState({ ...INITIAL_WORKBENCH_STATE });
});

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("PaReconciliationView", () => {
  it("labels missing lease and task fields as unknown and keeps real zeros", () => {
    const brief: PaBriefDto = {
      sequence: 42,
      goals: [
        { id: "goal-1", title: "Goal One", acceptance: "Acceptance", priority: 0, status: null },
      ],
      decisions: [],
      tasks: [
        {
          id: "task-1",
          goalId: "goal-1",
          title: "Task One",
          owner: "codex",
          dependsOn: [],
          version: 0,
          status: "in_progress",
          delegation: null,
          evidence: [],
          exception: null,
          observedAt: null,
          waitingFor: [],
          lease: { state: "unknown", epoch: null, holder: null, expiresAt: null, truncated: true },
        },
      ],
    };
    render(
      <PaReconciliationView
        briefState={{ status: "ok", data: brief }}
        projectsState={{ status: "ok", data: PA_PROJECTS }}
      />,
    );

    expect(screen.getByTestId("pa-project-row-proj-a")).toHaveTextContent("low");
    expect(screen.getByTestId("pa-project-row-proj-a")).toHaveTextContent("lint, test");
    expect(screen.getByTestId("pa-project-row-proj-b")).toHaveTextContent("unknown");
    expect(screen.getByTestId("pa-goal-goal-1")).toHaveTextContent("status=unknown");
    expect(screen.getByTestId("pa-goal-goal-1")).toHaveTextContent("priority=0");
    expect(screen.getByTestId("pa-task-task-1-version")).toHaveTextContent("0");
    expect(screen.getByTestId("pa-task-task-1-status")).toHaveTextContent("in_progress");
    expect(screen.getByTestId("pa-task-task-1-observed-at")).toHaveTextContent("unknown");
    expect(screen.getByTestId("pa-task-task-1-exception")).toHaveTextContent("unknown");
    expect(screen.getByTestId("pa-task-task-1-lease-state")).toHaveTextContent("unknown");
    expect(screen.getByTestId("pa-task-task-1-lease-epoch")).toHaveTextContent("unknown");
    expect(screen.getByTestId("pa-task-task-1-lease-holder")).toHaveTextContent("unknown");
    expect(screen.getByTestId("pa-task-task-1-lease-expires-at")).toHaveTextContent("unknown");
    expect(screen.getByTestId("pa-task-task-1-lease-truncated")).toHaveTextContent("true");
    expect(screen.getByTestId("pa-task-task-1-lease-epoch")).not.toHaveTextContent("0");
  });

  it("renders honest empty, loading, offline and error states", () => {
    const { rerender } = render(
      <PaReconciliationView
        briefState={{ status: "ok", data: { sequence: 0, goals: [], decisions: [], tasks: [] } }}
        projectsState={{ status: "ok", data: { projects: [] } }}
      />,
    );
    expect(screen.getByTestId("pa-projects-empty")).toHaveTextContent("暂无 PA 项目记录");
    expect(screen.getByTestId("pa-goals-empty")).toHaveTextContent("暂无 PA 目标");
    expect(screen.getByTestId("pa-decisions-empty")).toHaveTextContent("暂无 PA 决策");
    expect(screen.getByTestId("pa-tasks-empty")).toHaveTextContent("暂无 PA 任务");

    rerender(
      <PaReconciliationView
        briefState={{ status: "loading" }}
        projectsState={{ status: "loading" }}
      />,
    );
    expect(screen.getByTestId("pa-brief-state-loading")).toHaveTextContent("加载中");
    expect(screen.getByTestId("pa-projects-state-loading")).toHaveTextContent("加载中");

    rerender(
      <PaReconciliationView
        briefState={{ status: "offline", presentation: presentIpcError(hostUnavailableView()) }}
        projectsState={{ status: "offline", presentation: presentIpcError(hostUnavailableView()) }}
      />,
    );
    expect(screen.getByTestId("pa-brief-state-offline")).toHaveTextContent(
      "RENDERER_HOST_UNAVAILABLE",
    );

    const onRetryBrief = vi.fn();
    rerender(
      <PaReconciliationView
        briefState={{ status: "error", presentation: describeIpcError({ code: "PA_CLI_TIMEOUT" }) }}
        projectsState={{ status: "ok", data: { projects: [] } }}
        onRetryBrief={onRetryBrief}
      />,
    );
    expect(screen.getByTestId("pa-brief-state-code")).toHaveTextContent("PA_CLI_TIMEOUT");
    expect(screen.getByTestId("pa-brief-state-retry")).toBeInTheDocument();
  });
});

describe("PaReconciliationSection with registered IPC commands", () => {
  it("renders PA projects, tasks and unknown lease fields from the host", async () => {
    enableTauriRuntime();
    installHost();
    const client = createDesktopQueryClient();
    render(
      <QueryClientProvider client={client}>
        <PaReconciliationSection />
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("pa-project-row-proj-a")).toHaveTextContent("abc123");
    expect(screen.getByTestId("pa-task-task-1-lease-state")).toHaveTextContent("unknown");
    expect(screen.getByTestId("pa-task-task-1-lease-epoch")).toHaveTextContent("unknown");
    expect(screen.getByTestId("pa-task-task-1-observed-at")).toHaveTextContent("unknown");
    await waitFor(() =>
      expect(screen.getByTestId("pa-brief-summary")).toHaveTextContent("sequence"),
    );
    expect(await screen.findByTestId("pa-sync-card")).toBeInTheDocument();
    expect(screen.getByTestId("pa-sync-task-task-a-reconciliation")).toHaveTextContent("pending");
    expect(screen.getByTestId("pa-sync-task-task-b-lease")).toHaveTextContent("known");
    expect(screen.getByTestId("pa-sync-counts")).toHaveTextContent("failed");
  });
});
