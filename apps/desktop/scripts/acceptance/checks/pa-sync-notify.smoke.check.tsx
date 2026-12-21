import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC_COMMAND_NAMES, MUTATION_IPC_COMMANDS } from "../../../src/ipc/commands";
import { createDesktopQueryClient } from "../../../src/store/queryClient";
import {
  INITIAL_WORKBENCH_STATE,
  useWorkbenchStore,
} from "../../../src/store/workbenchStore";
import PaReconciliationSection from "../../../src/views/PaReconciliationView";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

const HOST_STATUS = {
  appName: "Personal HQ",
  version: "0.1.0",
  stage: "m2-04",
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
      checks: ["lint", "test"],
    },
    {
      id: "proj-b",
      factoryId: "factory-a",
      riskLevel: null,
      baseSha: null,
      checks: [],
    },
  ],
};

const PA_BRIEF = {
  sequence: 42,
  goals: [
    {
      id: "goal-1",
      title: "Goal One",
      acceptance: "Acceptance One",
      priority: 1,
      status: null,
    },
  ],
  decisions: [
    { id: "dec-1", goalId: "goal-1", sourceRef: "src-1", summary: "Decision One" },
  ],
  tasks: [
    {
      id: "task-1",
      goalId: "goal-1",
      title: "Task One",
      owner: "codex",
      dependsOn: ["task-0"],
      version: 3,
      status: "in_progress",
      delegation: null,
      evidence: [],
      exception: null,
      observedAt: null,
      waitingFor: [],
      lease: { state: "unknown", epoch: null, holder: null, expiresAt: null, truncated: false },
    },
  ],
};

const PA_SYNC_STATUS = {
  sequence: 7,
  historyAfterSeq: 0,
  historyWindowComplete: true,
  historyEntryCount: 2,
  briefStale: false,
  gaps: [],
  tasks: [
    {
      taskId: "task-a",
      goalId: "goal-1",
      title: "Task A",
      owner: "codex",
      status: "paused",
      version: 1,
      delegationSystem: "sf",
      delegationFactoryId: "factory-a",
      delegationProjectId: "proj-a",
      exception: "needs_reconciliation",
      observedAt: null,
      waitingFor: [],
      leaseState: "unknown",
      leaseEpoch: null,
      leaseHolder: null,
      leaseExpiresAt: null,
      leaseTruncated: false,
      reconciliation: "pending",
      reconciliationReason: "needs_reconciliation",
      latestHistorySeq: 1,
    },
    {
      taskId: "task-b",
      goalId: "goal-1",
      title: "Task B",
      owner: "codex",
      status: "failed",
      version: 1,
      delegationSystem: "ad",
      delegationFactoryId: "factory-a",
      delegationProjectId: "proj-b",
      exception: null,
      observedAt: null,
      waitingFor: [],
      leaseState: "known",
      leaseEpoch: 2,
      leaseHolder: "hq",
      leaseExpiresAt: 123,
      leaseTruncated: false,
      reconciliation: "failed",
      reconciliationReason: "terminal_failure",
      latestHistorySeq: 2,
    },
    {
      taskId: "task-global",
      goalId: "goal-1",
      title: "Task Global",
      owner: "codex",
      status: "ready",
      version: 1,
      delegationSystem: null,
      delegationFactoryId: null,
      delegationProjectId: null,
      exception: null,
      observedAt: null,
      waitingFor: [],
      leaseState: "unknown",
      leaseEpoch: null,
      leaseHolder: null,
      leaseExpiresAt: null,
      leaseTruncated: false,
      reconciliation: "unknown",
      reconciliationReason: "delegation_malformed",
      latestHistorySeq: null,
    },
  ],
  reconciliationRecords: [
    { seq: 2, kind: "task", taskId: "task-b", at: "2026-01-01T00:00:00Z", action: "sync" },
    { seq: 1, kind: "task", taskId: "task-a", at: "2026-01-01T00:00:00Z", action: "transfer" },
  ],
  counts: { reconciled: 0, pending: 1, unknown: 1, failed: 1 },
};

const ROUTES: Readonly<Record<string, unknown>> = {
  desktop_get_status: HOST_STATUS,
  pa_get_brief: PA_BRIEF,
  pa_get_projects: PA_PROJECTS,
  pa_get_sync_status: PA_SYNC_STATUS,
};

function enableTauriRuntime(): void {
  (window as unknown as { __TAURI_INTERNALS__?: Record<string, never> }).__TAURI_INTERNALS__ =
    {};
}

beforeEach(() => {
  invokeMock.mockReset();
  enableTauriRuntime();
  invokeMock.mockImplementation((command: string) => {
    const value = ROUTES[command];
    if (value === undefined) {
      return Promise.reject(new Error(`unexpected command: ${command}`));
    }
    return Promise.resolve(value);
  });
  useWorkbenchStore.setState({ ...INITIAL_WORKBENCH_STATE });
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("PA sync reconciliation view", () => {
  it("renders reconciliation classification, lease evidence, records, and projects from host IPC", async () => {
    render(
      <QueryClientProvider client={createDesktopQueryClient()}>
        <PaReconciliationSection />
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("pa-sync-card")).toHaveTextContent("PA 同步与对账状态");
    expect(screen.getByTestId("pa-sync-source-note")).toHaveTextContent(
      "PA CLI 未提供 daemon health 端点",
    );
    expect(await screen.findByTestId("pa-sync-summary")).toHaveTextContent("history 窗口完整");
    expect(screen.getByTestId("pa-sync-gaps")).toHaveTextContent("无");
    expect(screen.getByTestId("pa-sync-counts")).toHaveTextContent("pending");
    expect(screen.getByTestId("pa-sync-task-task-a-reconciliation")).toHaveTextContent(
      "pending（待对账）",
    );
    expect(screen.getByTestId("pa-sync-task-task-b-reconciliation")).toHaveTextContent(
      "failed（同步失败）",
    );
    expect(screen.getByTestId("pa-sync-task-task-b-status")).toHaveTextContent(
      "failed（同步失败）",
    );
    expect(screen.getByTestId("pa-sync-task-task-b-lease")).toHaveTextContent("known");
    expect(screen.getByTestId("pa-sync-task-task-b")).toHaveTextContent("2");
    expect(screen.getByTestId("pa-sync-task-task-global-reconciliation")).toHaveTextContent(
      "unknown（unknown）",
    );
    expect(screen.getByTestId("pa-sync-record-2")).toHaveTextContent("sync");
    expect(screen.getByTestId("pa-sync-record-1")).toHaveTextContent("transfer");

    expect(await screen.findByTestId("pa-projects-table")).toHaveTextContent("proj-a");
    expect(screen.getByTestId("pa-task-task-1-status")).toHaveTextContent("in_progress");

    const commands = invokeMock.mock.calls.map((call) => call[0] as string);
    expect(commands).toEqual(
      expect.arrayContaining([
        "desktop_get_status",
        "pa_get_brief",
        "pa_get_projects",
        "pa_get_sync_status",
      ]),
    );
    expect(
      commands.every((command) => (IPC_COMMAND_NAMES as readonly string[]).includes(command)),
    ).toBe(true);
    expect(
      commands.filter((command) =>
        (MUTATION_IPC_COMMANDS as readonly string[]).includes(command),
      ),
    ).toEqual([]);
  });
});
