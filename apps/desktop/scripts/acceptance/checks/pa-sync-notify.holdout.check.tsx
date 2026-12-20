import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaSyncStatusDto } from "../../../src/ipc";
import { createDesktopQueryClient } from "../../../src/store/queryClient";
import {
  INITIAL_WORKBENCH_STATE,
  useWorkbenchStore,
} from "../../../src/store/workbenchStore";
import ShellWorkbench from "../../../src/layout/ShellWorkbench";
import { readSyncSnapshot, describeSyncGap } from "../../../src/views/paSyncModel";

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
      checks: ["lint"],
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
  decisions: [],
  tasks: [],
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
  reconciliationRecords: [],
  counts: { reconciled: 0, pending: 1, unknown: 1, failed: 1 },
};

const ROUTES: Readonly<Record<string, unknown>> = {
  desktop_get_status: HOST_STATUS,
  pa_get_brief: PA_BRIEF,
  pa_get_projects: PA_PROJECTS,
  pa_get_sync_status: PA_SYNC_STATUS,
  pa_get_history: { entries: [], pageLimitReached: false, nextAfter: null },
  ad_probe_hub: {
    baseUrl: "http://127.0.0.1:8765",
    endpointId: "ep-1",
    schemaVersion: 1,
    tokenPresent: true,
  },
  desktop_get_db_status: { userVersion: 1, supportedSchemaVersion: 1 },
};

function hostileSync(): PaSyncStatusDto {
  return {
    sequence: "not-a-number",
    historyAfterSeq: 0,
    historyWindowComplete: false,
    historyEntryCount: "many",
    briefStale: true,
    gaps: ["history_window_truncated", "mystery_gap", 42],
    tasks: [
      {
        taskId: "t-bad",
        goalId: "g1",
        title: "",
        owner: "codex",
        status: "ready",
        version: 1,
        delegationSystem: null,
        delegationFactoryId: null,
        delegationProjectId: null,
        exception: null,
        observedAt: null,
        waitingFor: "not-an-array",
        leaseState: "totally-known",
        leaseEpoch: "12",
        leaseHolder: null,
        leaseExpiresAt: null,
        leaseTruncated: true,
        reconciliation: "invented-state",
        reconciliationReason: "",
        latestHistorySeq: null,
      },
    ],
    reconciliationRecords: [],
    counts: { reconciled: "1", pending: null, unknown: 0, failed: 0 },
  } as unknown as PaSyncStatusDto;
}

const calledCommands: string[] = [];
let notificationCtor: ReturnType<typeof vi.fn>;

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
  useWorkbenchStore.setState({ ...INITIAL_WORKBENCH_STATE });
  notificationCtor = vi.fn();
  vi.stubGlobal("Notification", notificationCtor);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("PA sync notification drawer and scope isolation", () => {
  it("fetches sync status lazily on drawer open, filters by scope, and never uses system notifications", async () => {
    render(
      <QueryClientProvider client={createDesktopQueryClient()}>
        <ShellWorkbench />
      </QueryClientProvider>,
    );

    await screen.findByTestId("overview-host-facts");
    expect(calledCommands.filter((command) => command === "pa_get_sync_status")).toEqual([]);

    fireEvent.click(screen.getByTestId("notifications-toggle"));
    await screen.findByTestId("notification-drawer");
    await waitFor(() =>
      expect(calledCommands.filter((command) => command === "pa_get_sync_status")).toHaveLength(1),
    );

    expect(
      await screen.findByTestId("notification-item-pa-sync-task:task-global:2:unknown"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("notification-drawer-scope")).toHaveTextContent("全局作用域");
    expect(
      screen.queryByTestId("notification-item-pa-sync-task:task-a:0:pending"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("notification-item-pa-sync-task:task-b:1:failed"),
    ).not.toBeInTheDocument();

    act(() => {
      useWorkbenchStore.getState().selectProject("factory-a", "proj-a");
    });
    await waitFor(() =>
      expect(screen.getByTestId("notification-drawer-scope")).toHaveTextContent("factory-a/proj-a"),
    );
    expect(
      await screen.findByTestId("notification-item-pa-sync-task:task-a:0:pending"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("notification-item-pa-sync-task:task-global:2:unknown"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("notification-item-pa-sync-task:task-b:1:failed"),
    ).not.toBeInTheDocument();

    act(() => {
      useWorkbenchStore.getState().selectProject("factory-a", "proj-b");
    });
    await waitFor(() =>
      expect(screen.getByTestId("notification-drawer-scope")).toHaveTextContent("factory-a/proj-b"),
    );
    expect(
      await screen.findByTestId("notification-item-pa-sync-task:task-b:1:failed"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("notification-item-pa-sync-task:task-a:0:pending"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("notification-drawer-note")).toHaveTextContent(
      "不注册系统通知或托盘徽标",
    );
    expect(notificationCtor).not.toHaveBeenCalled();
  });

  it("reads hostile sync snapshots fail-closed as unknown", () => {
    const snapshot = readSyncSnapshot(hostileSync());
    expect(snapshot.sequence).toBeNull();
    expect(snapshot.historyEntryCount).toBeNull();
    expect(snapshot.gaps).toEqual(["history_window_truncated", "mystery_gap"]);
    expect(snapshot.integrityIssues).toEqual(
      expect.arrayContaining(["sequence_malformed", "counts_malformed"]),
    );
    expect(snapshot.tasks[0]?.reconciliation).toBe("unknown");
    expect(snapshot.tasks[0]?.leaseState).toBe("unknown");
    expect(snapshot.tasks[0]?.leaseEpoch).toBeNull();
    expect(snapshot.tasks[0]?.waitingFor).toEqual([]);

    expect(readSyncSnapshot("not an object").integrityIssues).toContain("snapshot_malformed");
    expect(describeSyncGap("history_tail_incomplete")).toContain("brief.sequence");
  });
});
