import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  describeIpcError,
  IPC_COMMAND_NAMES,
  MUTATION_IPC_COMMANDS,
  presentIpcError,
  hostUnavailableView,
  type PaSyncStatusDto,
} from "../src/ipc";
import { NotificationDrawer } from "../src/layout/NotificationDrawer";
import {
  deriveNotifications,
  filterNotificationsForScope,
  type WorkbenchNotification,
} from "../src/layout/notifications";
import ShellWorkbench from "../src/layout/ShellWorkbench";
import { createDesktopQueryClient } from "../src/store/queryClient";
import { INITIAL_WORKBENCH_STATE, useWorkbenchStore } from "../src/store/workbenchStore";
import { PaReconciliationView } from "../src/views/PaReconciliationView";
import {
  describeSyncGap,
  formatSyncTaskStatus,
  readSyncSnapshot,
  reconciliationLabel,
  syncTaskStatusLabel,
} from "../src/views/paSyncModel";
import {
  AD_HUB,
  DB_STATUS,
  HOST_STATUS,
  PA_ADJUSTMENT_EXECUTION,
  PA_DECISION_INBOX,
  PA_ACCEPTANCE_REWORK,
  PA_DELIVERY_ACCEPTANCE,
  PA_BRIEF,
  PA_OPERATING_VIEW,
  PA_OUTCOME_PROGRESS,
  PA_PROJECTS,
  PA_SYNC_STATUS,
} from "./fixtures/viewFixtures";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

const EMPTY_SYNC: PaSyncStatusDto = {
  sequence: 0,
  historyAfterSeq: 0,
  historyWindowComplete: true,
  historyEntryCount: 0,
  briefStale: false,
  gaps: [],
  tasks: [],
  reconciliationRecords: [],
  counts: { reconciled: 0, pending: 0, unknown: 0, failed: 0 },
};

const ROUTES: Readonly<Record<string, unknown>> = {
  desktop_get_status: HOST_STATUS,
  desktop_window_hide: undefined,
  desktop_app_quit: undefined,
  pa_get_brief: PA_BRIEF,
  pa_get_operating_view: PA_OPERATING_VIEW,
  pa_adjustment_execution: PA_ADJUSTMENT_EXECUTION,
  pa_delivery_acceptance: PA_DELIVERY_ACCEPTANCE,
  pa_outcome_progress: PA_OUTCOME_PROGRESS,
  pa_acceptance_rework: PA_ACCEPTANCE_REWORK,
  pa_decision_inbox: PA_DECISION_INBOX,
  pa_get_projects: PA_PROJECTS,
  pa_get_sync_status: PA_SYNC_STATUS,
  ad_probe_hub: AD_HUB,
  desktop_get_db_status: DB_STATUS,
};

function enableTauriRuntime(): void {
  (window as unknown as { __TAURI_INTERNALS__?: Record<string, never> }).__TAURI_INTERNALS__ = {};
}

function installHost(overrides: Readonly<Record<string, () => unknown>> = {}): void {
  invokeMock.mockImplementation((command: string) => {
    const override = overrides[command];
    if (override !== undefined) {
      return Promise.resolve(override());
    }
    if (command in ROUTES) {
      return Promise.resolve(ROUTES[command]);
    }
    return Promise.reject(new Error(`unexpected command: ${command}`));
  });
}

function renderWorkbench() {
  const client = createDesktopQueryClient();
  return render(
    <QueryClientProvider client={client}>
      <ShellWorkbench />
    </QueryClientProvider>,
  );
}

function syncWith(overrides: Partial<PaSyncStatusDto>): PaSyncStatusDto {
  return { ...PA_SYNC_STATUS, ...overrides };
}

function syncTask(
  taskId: string,
  status: string,
  reconciliation: PaSyncStatusDto["tasks"][number]["reconciliation"],
  reconciliationReason: string,
): PaSyncStatusDto["tasks"][number] {
  return {
    taskId,
    goalId: "goal-1",
    title: taskId,
    owner: "codex",
    status,
    version: 1,
    delegationSystem: "sf",
    delegationFactoryId: "factory-a",
    delegationProjectId: "proj-a",
    exception: null,
    observedAt: null,
    waitingFor: [],
    leaseState: "unknown",
    leaseEpoch: null,
    leaseHolder: null,
    leaseExpiresAt: null,
    leaseTruncated: false,
    reconciliation,
    reconciliationReason,
    latestHistorySeq: null,
  };
}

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

let notificationCtor: ReturnType<typeof vi.fn>;
let originalNotification: unknown;

beforeEach(() => {
  invokeMock.mockReset();
  useWorkbenchStore.setState({ ...INITIAL_WORKBENCH_STATE });
  notificationCtor = vi.fn();
  originalNotification = (globalThis as { Notification?: unknown }).Notification;
  (globalThis as { Notification?: unknown }).Notification = notificationCtor;
});

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  if (originalNotification === undefined) {
    Reflect.deleteProperty(globalThis, "Notification");
  } else {
    (globalThis as { Notification?: unknown }).Notification = originalNotification;
  }
});

describe("PA sync status card", () => {
  it("renders reconciled classification, lease evidence and history records", () => {
    render(
      <PaReconciliationView
        briefState={{ status: "ok", data: PA_BRIEF }}
        projectsState={{ status: "ok", data: PA_PROJECTS }}
        syncStatusState={{ status: "ok", data: PA_SYNC_STATUS }}
      />,
    );

    expect(screen.getByTestId("pa-sync-card")).toHaveTextContent("PA 同步与对账状态");
    expect(screen.getByTestId("pa-sync-source-note")).toHaveTextContent(
      "PA CLI 未提供 daemon health 端点",
    );
    expect(screen.getByTestId("pa-sync-summary")).toHaveTextContent("history 窗口完整");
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
  });

  it("separates cancel_requested, cancelled and failed labels while keeping raw status visible", () => {
    const data: PaSyncStatusDto = {
      ...EMPTY_SYNC,
      sequence: 3,
      tasks: [
        syncTask("task-cr", "cancel_requested", "pending", "task_in_progress"),
        syncTask("task-c", "cancelled", "failed", "terminal_failure"),
        syncTask("task-f", "failed", "failed", "terminal_failure"),
      ],
      counts: { reconciled: 0, pending: 1, unknown: 0, failed: 2 },
    };
    render(
      <PaReconciliationView
        briefState={{ status: "ok", data: PA_BRIEF }}
        projectsState={{ status: "ok", data: PA_PROJECTS }}
        syncStatusState={{ status: "ok", data }}
      />,
    );

    const requested = screen.getByTestId("pa-sync-task-task-cr-status");
    expect(requested).toHaveTextContent("cancel_requested（取消请求中，尚未确认取消）");
    expect(requested).not.toHaveTextContent("已取消");
    expect(requested).not.toHaveTextContent("同步失败");
    const cancelled = screen.getByTestId("pa-sync-task-task-c-status");
    expect(cancelled).toHaveTextContent("cancelled（已取消）");
    expect(cancelled).not.toHaveTextContent("取消请求中");
    expect(cancelled).not.toHaveTextContent("同步失败");
    const failed = screen.getByTestId("pa-sync-task-task-f-status");
    expect(failed).toHaveTextContent("failed（同步失败）");
    expect(failed).not.toHaveTextContent("取消请求中");
    expect(failed).not.toHaveTextContent("已取消");
    expect(screen.getByTestId("pa-sync-task-task-cr-reconciliation")).toHaveTextContent(
      "pending（待对账）",
    );
    expect(screen.getByTestId("pa-sync-task-task-c-reconciliation")).toHaveTextContent(
      "failed（终态已取消）",
    );
    expect(screen.getByTestId("pa-sync-task-task-f-reconciliation")).toHaveTextContent(
      "failed（同步失败）",
    );
    expect(screen.getByTestId("pa-sync-counts")).toHaveTextContent("按 status 区分");
    expect(formatSyncTaskStatus("cancel_requested")).toBe(
      "cancel_requested（取消请求中，尚未确认取消）",
    );
    expect(syncTaskStatusLabel("cancelled")).toBe("已取消");
    expect(syncTaskStatusLabel("failed")).toBe("同步失败");
    expect(syncTaskStatusLabel("invented")).toBeNull();
    expect(formatSyncTaskStatus("invented")).toBe("invented");
    expect(reconciliationLabel("failed", "cancelled")).toBe("终态已取消");
    expect(reconciliationLabel("failed", "failed")).toBe("同步失败");
    expect(reconciliationLabel("failed", "invented")).toBe("终态失败（原始状态未知）");
  });

  it("degrades unexpected enum values and mistyped fields to unknown", () => {
    render(
      <PaReconciliationView
        briefState={{ status: "ok", data: PA_BRIEF }}
        projectsState={{ status: "ok", data: PA_PROJECTS }}
        syncStatusState={{ status: "ok", data: hostileSync() }}
      />,
    );

    expect(screen.getByTestId("pa-sync-summary")).toHaveTextContent("sequence");
    expect(screen.getByTestId("pa-sync-summary")).toHaveTextContent("unknown");
    expect(screen.getByTestId("pa-sync-gaps")).toHaveTextContent(
      "历史记录仅覆盖最新 100 条窗口",
    );
    expect(screen.getByTestId("pa-sync-gaps")).toHaveTextContent("未登记缺口码：mystery_gap");
    expect(screen.getByTestId("pa-sync-gaps")).not.toHaveTextContent("42");
    expect(screen.getByTestId("pa-sync-counts")).toHaveTextContent("reconciled");
    expect(screen.getByTestId("pa-sync-counts")).not.toHaveTextContent("1");
    expect(screen.getByTestId("pa-sync-task-t-bad-reconciliation")).toHaveTextContent(
      "unknown（unknown）",
    );
    expect(screen.getByTestId("pa-sync-task-t-bad-reconciliation")).not.toHaveTextContent(
      "invented-state",
    );
    expect(screen.getByTestId("pa-sync-task-t-bad-lease")).toHaveTextContent("unknown");
    expect(screen.getByTestId("pa-sync-task-t-bad")).not.toHaveTextContent("totally-known");
    expect(screen.getByTestId("pa-sync-records-empty")).toHaveTextContent("暂无对账相关历史记录");
  });

  it("renders honest empty, loading, offline and error states with retry", () => {
    const onRetrySyncStatus = vi.fn();
    const { rerender } = render(
      <PaReconciliationView
        briefState={{ status: "ok", data: PA_BRIEF }}
        projectsState={{ status: "ok", data: PA_PROJECTS }}
        syncStatusState={{ status: "ok", data: EMPTY_SYNC }}
      />,
    );
    expect(screen.getByTestId("pa-sync-tasks-empty")).toHaveTextContent("暂无 PA 同步任务");
    expect(screen.getByTestId("pa-sync-records-empty")).toHaveTextContent("暂无对账相关历史记录");
    expect(screen.getByTestId("pa-sync-counts")).toHaveTextContent("0");

    rerender(
      <PaReconciliationView
        briefState={{ status: "ok", data: PA_BRIEF }}
        projectsState={{ status: "ok", data: PA_PROJECTS }}
        syncStatusState={{ status: "loading" }}
      />,
    );
    expect(screen.getByTestId("pa-sync-state-loading")).toHaveTextContent("加载中");

    rerender(
      <PaReconciliationView
        briefState={{ status: "ok", data: PA_BRIEF }}
        projectsState={{ status: "ok", data: PA_PROJECTS }}
        syncStatusState={{
          status: "offline",
          presentation: presentIpcError(hostUnavailableView()),
        }}
      />,
    );
    expect(screen.getByTestId("pa-sync-state-offline")).toHaveTextContent(
      "RENDERER_HOST_UNAVAILABLE",
    );

    rerender(
      <PaReconciliationView
        briefState={{ status: "ok", data: PA_BRIEF }}
        projectsState={{ status: "ok", data: PA_PROJECTS }}
        syncStatusState={{
          status: "error",
          presentation: describeIpcError({ code: "PA_CLI_TIMEOUT" }),
        }}
        onRetrySyncStatus={onRetrySyncStatus}
      />,
    );
    expect(screen.getByTestId("pa-sync-state-code")).toHaveTextContent("PA_CLI_TIMEOUT");
    fireEvent.click(screen.getByTestId("pa-sync-state-retry"));
    expect(onRetrySyncStatus).toHaveBeenCalledTimes(1);
  });
});

describe("notification derivation and scope isolation", () => {
  function derive(
    overrides: Partial<Parameters<typeof deriveNotifications>[0]> = {},
  ): readonly WorkbenchNotification[] {
    return deriveNotifications({
      hostState: { status: "ok", data: HOST_STATUS },
      paBriefState: { status: "ok", data: PA_BRIEF },
      paProjectsState: { status: "ok", data: PA_PROJECTS },
      paSyncState: { status: "ok", data: PA_SYNC_STATUS },
      selectedScope: null,
      ...overrides,
    });
  }

  it("derives scoped notifications from read-only query states", () => {
    const all = derive();
    const ids = all.map((item) => item.id);
    expect(ids).toContain("pa-sync-task:task-a:0:pending");
    expect(ids).toContain("pa-sync-task:task-b:1:failed");
    expect(ids).toContain("pa-sync-task:task-global:2:unknown");
    expect(all.find((item) => item.id === "pa-sync-task:task-a:0:pending")?.scope).toBe(
      "factory-a/proj-a",
    );

    const scopeA = filterNotificationsForScope(all, { factoryId: "factory-a", projectId: "proj-a" });
    expect(scopeA.map((item) => item.id)).toContain("pa-sync-task:task-a:0:pending");
    expect(scopeA.map((item) => item.id)).toContain("pa-sync-task:task-global:2:unknown");
    expect(scopeA.map((item) => item.id)).not.toContain("pa-sync-task:task-b:1:failed");

    const scopeB = filterNotificationsForScope(all, { factoryId: "factory-a", projectId: "proj-b" });
    expect(scopeB.map((item) => item.id)).toContain("pa-sync-task:task-b:1:failed");
    expect(scopeB.map((item) => item.id)).not.toContain("pa-sync-task:task-a:0:pending");

    const noScope = filterNotificationsForScope(all, null);
    expect(noScope.map((item) => item.id)).toEqual(["pa-sync-task:task-global:2:unknown"]);
  });

  it("keeps cancel_requested, cancelled and failed notifications distinct", () => {
    const data: PaSyncStatusDto = {
      ...EMPTY_SYNC,
      sequence: 3,
      tasks: [
        syncTask("task-cr", "cancel_requested", "pending", "task_in_progress"),
        syncTask("task-c", "cancelled", "failed", "terminal_failure"),
        syncTask("task-f", "failed", "failed", "terminal_failure"),
      ],
      counts: { reconciled: 0, pending: 1, unknown: 0, failed: 2 },
    };
    const items = derive({ paSyncState: { status: "ok", data } });
    const requested = items.find(
      (item) => item.id === "pa-sync-task:task-cr:0:cancel_requested",
    );
    expect(requested?.title).toBe("任务取消请求中（尚未确认取消）");
    expect(requested?.title).not.toContain("任务已取消");
    expect(requested?.title).not.toContain("同步失败");
    expect(requested?.detail).toContain("status=cancel_requested");
    expect(requested?.detail).toContain("尚未确认取消");
    expect(requested?.detail?.split("尚未确认取消")).toHaveLength(2);
    const cancelled = items.find((item) => item.id === "pa-sync-task:task-c:1:cancelled");
    expect(cancelled?.title).toBe("任务已取消");
    expect(cancelled?.title).not.toContain("取消请求中");
    expect(cancelled?.title).not.toContain("同步失败");
    expect(cancelled?.detail).toContain("status=cancelled");
    const failed = items.find((item) => item.id === "pa-sync-task:task-f:2:failed");
    expect(failed?.title).toBe("任务同步失败");
    expect(failed?.title).not.toContain("取消");
    expect(failed?.detail).toContain("status=failed");
  });

  it("keeps the unknown reconciliation notification when cancel_requested evidence is malformed", () => {
    const data: PaSyncStatusDto = {
      ...EMPTY_SYNC,
      sequence: 3,
      tasks: [
        syncTask("task-cr-unknown", "cancel_requested", "unknown", "delegation_malformed"),
      ],
      counts: { reconciled: 0, pending: 0, unknown: 1, failed: 0 },
    };
    const items = derive({ paSyncState: { status: "ok", data } });
    expect(items.map((item) => item.id)).toEqual(["pa-sync-task:task-cr-unknown:0:unknown"]);
    const unknown = items[0];
    expect(unknown?.title).toBe("任务对账状态 unknown");
    expect(unknown?.detail).toContain("delegation_malformed");
    expect(unknown?.detail).toContain("证据不足，不猜测");
    expect(items.some((item) => item.id.includes(":cancel_requested"))).toBe(false);
  });

  it("surfaces source errors, gaps, stale brief and malformed payloads honestly", () => {
    const errorItems = derive({
      hostState: {
        status: "error",
        presentation: presentIpcError(hostUnavailableView()),
      },
      paBriefState: {
        status: "error",
        presentation: describeIpcError({ code: "PA_RUNTIME_INCOMPATIBLE" }),
      },
      paProjectsState: {
        status: "error",
        presentation: describeIpcError({ code: "PA_CLI_TIMEOUT" }),
      },
      paSyncState: {
        status: "error",
        presentation: describeIpcError({ code: "PA_OUTPUT_MALFORMED" }),
      },
    });
    const errorIds = errorItems.map((item) => item.id);
    expect(errorIds).toEqual(
      expect.arrayContaining([
        "host-error:RENDERER_HOST_UNAVAILABLE",
        "pa-brief-error",
        "pa-projects-error",
        "pa-sync-error",
      ]),
    );
    expect(errorItems.find((item) => item.id === "pa-sync-error")?.detail).toContain(
      "PA_OUTPUT_MALFORMED",
    );

    const gapItems = derive({
      paSyncState: {
        status: "ok",
        data: syncWith({
          historyWindowComplete: false,
          briefStale: true,
          gaps: ["history_window_truncated", "brief_history_diverged"],
          counts: { reconciled: 9, pending: 0, unknown: 0, failed: 0 },
        }),
      },
    });
    const gapIds = gapItems.map((item) => item.id);
    expect(gapIds).toContain("pa-sync-gap:history_window_truncated");
    expect(gapIds).toContain("pa-sync-gap:brief_history_diverged");
    expect(gapIds).toContain("pa-sync-brief-stale");
    expect(gapIds).toContain("pa-sync-count-mismatch");
    expect(gapItems.find((item) => item.id === "pa-sync-count-mismatch")?.detail).toContain(
      "reconciled=9",
    );

    const malformed = derive({
      paSyncState: {
        status: "ok",
        data: { counts: "nope", tasks: "nope" } as unknown as PaSyncStatusDto,
      },
    });
    const malformedIds = malformed.map((item) => item.id);
    expect(malformedIds).toContain("pa-sync-integrity:tasks_malformed");
    expect(malformedIds).toContain("pa-sync-integrity:counts_missing");
    expect(malformed.some((item) => item.id.startsWith("pa-sync-task:"))).toBe(false);
  });

  it("reads snapshots fail-closed without throwing on hostile shapes", () => {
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

describe("NotificationDrawer states", () => {
  it("renders loading, empty, offline and dismissing without system notifications", () => {
    const onClose = vi.fn();
    const { rerender } = render(
      <NotificationDrawer
        notifications={[]}
        scopeLabel="全局作用域（未选择项目）"
        scopeKey={null}
        loading
        offline={false}
        onClose={onClose}
      />,
    );
    expect(screen.getByTestId("notification-drawer-loading")).toHaveTextContent("加载中");

    rerender(
      <NotificationDrawer
        notifications={[]}
        scopeLabel="全局作用域（未选择项目）"
        scopeKey={null}
        loading={false}
        offline={false}
        onClose={onClose}
      />,
    );
    expect(screen.getByTestId("notification-drawer-empty")).toHaveTextContent("暂无通知");
    fireEvent.click(screen.getByTestId("notification-drawer-close"));
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(
      <NotificationDrawer
        notifications={[]}
        scopeLabel="全局作用域（未选择项目）"
        scopeKey={null}
        loading={false}
        offline
        onClose={onClose}
      />,
    );
    expect(screen.getByTestId("notification-drawer-offline")).toHaveTextContent(
      "RENDERER_HOST_UNAVAILABLE",
    );

    const items: readonly WorkbenchNotification[] = [
      {
        id: "n1",
        severity: "warning",
        title: "任务待对账",
        detail: "task-a",
        scope: "factory-a/proj-a",
      },
    ];
    rerender(
      <NotificationDrawer
        notifications={items}
        scopeLabel="factory-a/proj-a"
        scopeKey="factory-a/proj-a"
        loading={false}
        offline={false}
        onClose={onClose}
      />,
    );
    expect(within(screen.getByTestId("notification-drawer")).getByText("任务待对账")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("notification-select-n1"));
    expect(screen.getByTestId("notification-select-n1")).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByTestId("notification-dismiss-n1"));
    expect(screen.queryByTestId("notification-item-n1")).not.toBeInTheDocument();
    expect(screen.getByTestId("notification-drawer-empty")).toBeInTheDocument();
    expect(notificationCtor).not.toHaveBeenCalled();
  });

  it("does not reference OS notification or network APIs in renderer sources", () => {
    const drawerSource = readFileSync(
      resolve(process.cwd(), "src/layout/NotificationDrawer.tsx"),
      "utf8",
    );
    const modelSource = readFileSync(resolve(process.cwd(), "src/layout/notifications.ts"), "utf8");
    const combined = `${drawerSource}\n${modelSource}`;
    for (const forbidden of [
      "new Notification",
      "Notification.requestPermission",
      "@tauri-apps/plugin-notification",
      "dangerouslySetInnerHTML",
      "fetch(",
      "new WebSocket(",
      "new EventSource(",
      "XMLHttpRequest",
    ]) {
      expect(combined).not.toContain(forbidden);
    }
  });
});

describe("ShellWorkbench notification drawer integration", () => {
  it("fetches sync lazily, filters by project scope and resets dismissed state", async () => {
    enableTauriRuntime();
    installHost();
    renderWorkbench();

    await screen.findByTestId("scope-list");
    expect(invokeMock.mock.calls.map(([command]) => command)).not.toContain(
      "pa_get_sync_status",
    );

    fireEvent.click(screen.getByTestId("notifications-toggle"));
    await waitFor(() =>
      expect(screen.getByTestId("notification-drawer-scope")).toHaveTextContent("全局作用域"),
    );
    expect(await screen.findByTestId("notification-item-pa-sync-task:task-global:2:unknown")).toBeInTheDocument();
    expect(screen.queryByTestId("notification-item-pa-sync-task:task-a:0:pending")).not.toBeInTheDocument();
    expect(screen.queryByTestId("notification-item-pa-sync-task:task-b:1:failed")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /proj-a/ }));
    await waitFor(() =>
      expect(screen.getByTestId("notification-drawer-scope")).toHaveTextContent("factory-a/proj-a"),
    );
    expect(await screen.findByTestId("notification-item-pa-sync-task:task-a:0:pending")).toBeInTheDocument();
    expect(screen.queryByTestId("notification-item-pa-sync-task:task-b:1:failed")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("notification-dismiss-pa-sync-task:task-a:0:pending"));
    expect(screen.queryByTestId("notification-item-pa-sync-task:task-a:0:pending")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /proj-b/ }));
    await waitFor(() =>
      expect(screen.getByTestId("notification-drawer-scope")).toHaveTextContent("factory-a/proj-b"),
    );
    expect(await screen.findByTestId("notification-item-pa-sync-task:task-b:1:failed")).toBeInTheDocument();
    expect(screen.queryByTestId("notification-item-pa-sync-task:task-a:0:pending")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /proj-a/ }));
    await waitFor(() =>
      expect(screen.getByTestId("notification-drawer-scope")).toHaveTextContent("factory-a/proj-a"),
    );
    expect(await screen.findByTestId("notification-item-pa-sync-task:task-a:0:pending")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("scope-clear"));
    await waitFor(() =>
      expect(screen.getByTestId("notification-drawer-scope")).toHaveTextContent("全局作用域"),
    );
    expect(screen.queryByTestId("notification-item-pa-sync-task:task-a:0:pending")).not.toBeInTheDocument();
    expect(screen.queryByTestId("notification-item-pa-sync-task:task-b:1:failed")).not.toBeInTheDocument();
    expect(screen.getByTestId("notification-item-pa-sync-task:task-global:2:unknown")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("notification-drawer-close"));
    expect(screen.queryByTestId("notification-drawer")).not.toBeInTheDocument();

    const commands = invokeMock.mock.calls.map(([command]) => command as string);
    expect(commands).toContain("pa_get_sync_status");
    for (const command of commands) {
      expect(IPC_COMMAND_NAMES).toContain(command);
      expect(MUTATION_IPC_COMMANDS).not.toContain(command);
    }
    expect(notificationCtor).not.toHaveBeenCalled();
  });

  it("renders an empty drawer when every read-only source is healthy and idle", async () => {
    enableTauriRuntime();
    installHost({ pa_get_sync_status: () => EMPTY_SYNC });
    renderWorkbench();

    await screen.findByTestId("scope-list");
    fireEvent.click(screen.getByTestId("notifications-toggle"));
    expect(await screen.findByTestId("notification-drawer-empty")).toHaveTextContent("暂无通知");
    expect(notificationCtor).not.toHaveBeenCalled();
  });

  it("shows offline state without calling IPC when the Tauri host is absent", async () => {
    renderWorkbench();

    fireEvent.click(screen.getByTestId("notifications-toggle"));
    expect(await screen.findByTestId("notification-drawer-offline")).toHaveTextContent(
      "RENDERER_HOST_UNAVAILABLE",
    );
    expect(invokeMock).not.toHaveBeenCalled();
    expect(notificationCtor).not.toHaveBeenCalled();
  });

  it("lists host source errors with their real codes inside the drawer", async () => {
    enableTauriRuntime();
    installHost({
      pa_get_brief: () => Promise.reject({ code: "PA_RUNTIME_INCOMPATIBLE", detectedNode: "v22.14.0" }),
      pa_get_sync_status: () => Promise.reject({ code: "PA_CLI_TIMEOUT" }),
    });
    renderWorkbench();

    await screen.findByTestId("scope-list");
    fireEvent.click(screen.getByTestId("notifications-toggle"));

    const briefItem = await screen.findByTestId("notification-item-pa-brief-error");
    expect(briefItem).toHaveTextContent("PA_RUNTIME_INCOMPATIBLE");
    const syncItem = await screen.findByTestId("notification-item-pa-sync-error");
    expect(syncItem).toHaveTextContent("PA_CLI_TIMEOUT");
  });

  it("degrades a malformed sync payload into unknown warnings without crashing", async () => {
    enableTauriRuntime();
    installHost({
      pa_get_sync_status: () => ({ counts: "nope", tasks: "nope" }),
    });
    renderWorkbench();

    await screen.findByTestId("scope-list");
    fireEvent.click(screen.getByTestId("notifications-toggle"));
    const integrity = await screen.findByTestId(
      "notification-item-pa-sync-integrity:counts_missing",
    );
    expect(integrity).toHaveTextContent("字段缺失或格式异常");
    expect(integrity).toHaveTextContent("counts_missing");
    expect(
      screen.getByTestId("notification-item-pa-sync-integrity:tasks_malformed"),
    ).toHaveTextContent("tasks_malformed");
  });

  it("keeps only read-only command names on the notification path", () => {
    for (const command of ["desktop_get_status", "pa_get_brief", "pa_get_operating_view", "pa_adjustment_execution", "pa_delivery_acceptance", "pa_outcome_progress", "pa_decision_inbox", "pa_get_projects", "pa_get_sync_status"]) {
      expect(IPC_COMMAND_NAMES).toContain(command);
      expect(MUTATION_IPC_COMMANDS).not.toContain(command);
    }
  });
});
