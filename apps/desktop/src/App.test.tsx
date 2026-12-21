import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import {
  RENDERER_ERROR_CODES,
  type AdHubSummaryDto,
  type DesktopDbStatus,
  type DesktopSkeletonStatus,
  type PaBriefDto,
  type PaOperatingViewDto,
  type PaProjectsDto,
} from "./ipc";
import { createDesktopQueryClient } from "./store/queryClient";
import { PA_ACCEPTANCE_REWORK, PA_ADJUSTMENT_EXECUTION, PA_CHANGE_BRIEFING, PA_DECISION_INBOX, PA_DELIVERY_ACCEPTANCE, PA_OUTCOME_PROGRESS } from "../tests/fixtures/viewFixtures";
import { globalQueryKey, scopedQueryKey } from "./store/queryKeys";
import { INITIAL_WORKBENCH_STATE, useWorkbenchStore } from "./store/workbenchStore";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

const mockedInvoke = vi.mocked(invoke);

const OFFLINE_HOST_STATUS: DesktopSkeletonStatus = {
  appName: "Personal HQ",
  version: "0.1.0",
  stage: "m1-01-skeleton",
  transportMode: "unknown",
  sfStatus: "unavailable",
  paStatus: "unavailable",
  adHubStatus: "unavailable",
  routingObserverStatus: "unavailable",
  trayConfigured: false,
  cspConfigured: false,
};

const HOST_STATUS: DesktopSkeletonStatus = {
  ...OFFLINE_HOST_STATUS,
  trayConfigured: true,
  cspConfigured: true,
};

const BRIEF: PaBriefDto = {
  sequence: 1,
  goals: [],
  decisions: [],
  tasks: [],
};

const PROJECTS: PaProjectsDto = {
  projects: [
    { id: "proj-a", factoryId: "factory-a", riskLevel: null, baseSha: null, checks: [] },
    { id: "proj-b", factoryId: "factory-a", riskLevel: null, baseSha: null, checks: [] },
  ],
};

const OPERATING_VIEW: PaOperatingViewDto = {
  schema: "pa-operating-view/v1",
  origin: "unknown",
  home: {
    origin: "unknown",
    currentGoal: {
      status: "unknown",
      sourceRefs: [],
      sources: [],
      goalId: null,
      title: null,
      owner: null,
    },
    focusDelivery: {
      status: "unknown",
      sourceRefs: [],
      sources: [],
      focusId: null,
      taskId: null,
      title: null,
      owner: null,
    },
    progressEvidence: { status: "unknown", sourceRefs: [], sources: [], items: [] },
    blocker: {
      status: "unknown",
      sourceRefs: [],
      sources: [],
      blockerId: null,
      title: null,
      blocks: null,
      owner: null,
    },
    nextStep: { status: "unknown", sourceRefs: [], sources: [], text: null },
    owner: { status: "unknown", sourceRefs: [], sources: [], owners: [] },
    pendingDecision: {
      status: "unknown",
      sourceRefs: [],
      sources: [],
      decisionId: null,
      title: null,
      sourceRef: null,
    },
    staleSources: [],
  },
  tree: {
    origin: "unknown",
    goals: [],
    unassignedTasks: [],
    associations: {
      strategy: "project_scoped_stable_id",
      unique: [],
      duplicateReferences: 0,
    },
    exceptions: [],
    counts: {
      goals: 0,
      projects: 0,
      keyResults: 0,
      acceptanceItems: 0,
      tasks: 0,
      artifacts: 0,
      unassigned: 0,
      uniqueAssociations: 0,
      duplicateReferences: 0,
    },
  },
};

const AD_HUB: AdHubSummaryDto = {
  baseUrl: "http://127.0.0.1:8765",
  endpointId: "ep-1",
  schemaVersion: 1,
  tokenPresent: true,
};

const DB_STATUS: DesktopDbStatus = { userVersion: 1, supportedSchemaVersion: 1 };

const ROUTES: Readonly<Record<string, unknown>> = {
  desktop_get_status: HOST_STATUS,
  desktop_window_hide: undefined,
  desktop_app_quit: undefined,
  pa_get_brief: BRIEF,
  pa_get_history: { entries: [], pageLimitReached: false, nextAfter: null },
  pa_get_operating_view: OPERATING_VIEW,
  pa_adjustment_execution: PA_ADJUSTMENT_EXECUTION,
  pa_delivery_acceptance: PA_DELIVERY_ACCEPTANCE,
  pa_outcome_progress: PA_OUTCOME_PROGRESS,
  pa_acceptance_rework: PA_ACCEPTANCE_REWORK,
  pa_decision_inbox: PA_DECISION_INBOX,
  pa_change_briefing: PA_CHANGE_BRIEFING,
  pa_get_projects: PROJECTS,
  ad_probe_hub: AD_HUB,
  desktop_get_db_status: DB_STATUS,
};

function enableTauriRuntime(): void {
  (window as unknown as { __TAURI_INTERNALS__?: Record<string, never> }).__TAURI_INTERNALS__ = {};
}

function installHost(overrides: Readonly<Record<string, () => unknown>> = {}): void {
  mockedInvoke.mockImplementation((command: string) => {
    const override = overrides[command];
    if (override !== undefined) {
      return Promise.resolve(override());
    }
    const value = ROUTES[command];
    return value === undefined && command !== "desktop_window_hide" && command !== "desktop_app_quit"
      ? Promise.reject(new Error(`unexpected command: ${command}`))
      : Promise.resolve(value);
  });
}

function renderApp(): { client: QueryClient } {
  const client = createDesktopQueryClient();
  render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
  return { client };
}

function scopedKey(projectId: string) {
  return scopedQueryKey(
    { level: "project", factoryId: "factory-a", projectId, runId: null, revision: 1 },
    "overview",
  );
}

beforeEach(() => {
  mockedInvoke.mockReset();
  useWorkbenchStore.setState({ ...INITIAL_WORKBENCH_STATE });
});

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("Personal HQ desktop renderer wiring", () => {
  it("renders the workbench shell with honest offline unavailable states", async () => {
    renderApp();

    expect(screen.getByTestId("workbench-shell")).toBeInTheDocument();
    expect(screen.getByTestId("workbench-nav")).toBeInTheDocument();
    expect(screen.getByTestId("workbench-content")).toBeInTheDocument();
    expect(screen.getByTestId("workbench-inspector")).toBeInTheDocument();
    expect(await screen.findByTestId("offline-banner")).toBeInTheDocument();
    expect(screen.queryByTestId("degraded-banner")).not.toBeInTheDocument();
    expect(screen.getByTestId("host-status")).toHaveTextContent("unavailable");
    expect(screen.getByTestId("app-version")).toHaveTextContent("unknown");
    expect(screen.getByTestId("app-stage")).toHaveTextContent("unknown");
    expect(screen.getByTestId("source-host-code")).toHaveTextContent(
      RENDERER_ERROR_CODES.hostUnavailable,
    );
    expect(screen.getByTestId("source-pa-brief-idle")).toHaveTextContent("unavailable");
    expect(screen.getByTestId("scope-unavailable")).toHaveTextContent("unavailable");
    expect(screen.getByTestId("hide-to-tray")).toBeDisabled();
    expect(screen.getByTestId("quit-app")).toBeDisabled();
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("switches active navigation section cleanly without external calls", async () => {
    renderApp();

    const traceBtn = screen.getByRole("button", { name: /执行追踪/ });
    fireEvent.click(traceBtn);

    expect(traceBtn).toHaveAttribute("aria-current", "page");
    expect(screen.getByTestId("workbench-content")).toHaveTextContent("执行追踪");
    expect(await screen.findByTestId("host-status")).toHaveTextContent("unavailable");
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("keeps host controls disabled and unverified labels unknown when host reports false", async () => {
    enableTauriRuntime();
    installHost({
      desktop_get_status: () => ({
        ...OFFLINE_HOST_STATUS,
        trayConfigured: false,
        cspConfigured: false,
      }),
    });
    renderApp();

    await waitFor(() =>
      expect(screen.getByTestId("host-status")).toHaveTextContent("tauri-ipc"),
    );
    const hostFacts = await screen.findByTestId("source-host-facts");
    expect(hostFacts).toHaveTextContent(/CSP 策略\s*unknown/);
    expect(hostFacts).toHaveTextContent(/托盘托管\s*unknown/);
    expect(screen.getByTestId("hide-to-tray")).toBeDisabled();
    expect(screen.getByTestId("quit-app")).toBeEnabled();
  });

  it("shows configured labels without claiming runtime enforcement and dispatches IPC actions", async () => {
    enableTauriRuntime();
    installHost();
    renderApp();

    await waitFor(() =>
      expect(screen.getByTestId("host-status")).toHaveTextContent("tauri-ipc"),
    );
    const hostFacts = await screen.findByTestId("source-host-facts");
    expect(hostFacts).toHaveTextContent(/CSP 策略\s*已配置（运行时未验证）/);
    expect(hostFacts).toHaveTextContent(/托盘托管\s*已注册（运行时未验证）/);
    expect(hostFacts).toHaveTextContent(/SF Daemon\s*unavailable/);
    expect(hostFacts).toHaveTextContent(/PA CLI\s*unavailable/);
    expect(hostFacts).toHaveTextContent(/单轨模式\s*unknown/);
    expect(screen.queryByText(/strict-self-only/)).not.toBeInTheDocument();

    const hideButton = screen.getByTestId("hide-to-tray");
    const quitButton = screen.getByTestId("quit-app");
    expect(hideButton).toBeEnabled();
    expect(quitButton).toBeEnabled();

    fireEvent.click(hideButton);
    await waitFor(() =>
      expect(mockedInvoke).toHaveBeenLastCalledWith("desktop_window_hide"),
    );
    fireEvent.click(quitButton);
    await waitFor(() => expect(mockedInvoke).toHaveBeenLastCalledWith("desktop_app_quit"));
  });

  it("derives tray and CSP display independently from host status fields", async () => {
    enableTauriRuntime();
    installHost({
      desktop_get_status: () => ({
        ...OFFLINE_HOST_STATUS,
        trayConfigured: false,
        cspConfigured: true,
      }),
    });
    renderApp();

    await waitFor(() =>
      expect(screen.getByTestId("host-status")).toHaveTextContent("tauri-ipc"),
    );
    const hostFacts = await screen.findByTestId("source-host-facts");
    expect(hostFacts).toHaveTextContent(/CSP 策略\s*已配置（运行时未验证）/);
    expect(hostFacts).toHaveTextContent(/托盘托管\s*unknown/);
    expect(screen.getByTestId("hide-to-tray")).toBeDisabled();
  });

  it("evicts scoped project snapshots when the project scope switches or is cleared", async () => {
    enableTauriRuntime();
    installHost();
    const { client } = renderApp();

    await screen.findByTestId("scope-list");
    const keyA = scopedKey("proj-a");
    const keyB = scopedKey("proj-b");
    const globalKey = globalQueryKey("wiring-probe");
    client.setQueryData(keyA, { cached: "a" });
    client.setQueryData(keyB, { cached: "b" });
    client.setQueryData(globalKey, { cached: "global" });

    fireEvent.click(screen.getByRole("button", { name: /proj-b/ }));
    await waitFor(() => expect(client.getQueryData(keyA)).toBeUndefined());
    expect(client.getQueryData(keyB)).toEqual({ cached: "b" });
    expect(client.getQueryData(globalKey)).toEqual({ cached: "global" });

    fireEvent.click(screen.getByTestId("scope-clear"));
    await waitFor(() => expect(client.getQueryData(keyB)).toBeUndefined());
    expect(client.getQueryData(globalKey)).toEqual({ cached: "global" });
  });

  it("presents DESKTOP_DB_WAL_UNSUPPORTED with its registered fail-closed copy", async () => {
    enableTauriRuntime();
    installHost({
      desktop_get_db_status: () => Promise.reject({ code: "DESKTOP_DB_WAL_UNSUPPORTED" }),
    });
    renderApp();

    const banner = await screen.findByTestId("degraded-banner");
    expect(banner).toHaveTextContent("desktop.sqlite");
    expect(banner).toHaveTextContent("DESKTOP_DB_WAL_UNSUPPORTED");
    expect(banner).toHaveTextContent("desktop.sqlite：只读面不支持 WAL 库格式");

    const card = screen.getByTestId("source-desktop-db-error");
    expect(card).toHaveTextContent("desktop.sqlite：只读面不支持 WAL 库格式");
    expect(card).toHaveTextContent("DESKTOP_DB_WAL_UNSUPPORTED");
    expect(card).toHaveTextContent("fail-closed");
    expect(card).toHaveTextContent("不创建附属文件");
    expect(card).not.toHaveTextContent("未登记错误码");
    expect(card).not.toHaveTextContent("unknown");
    expect(screen.queryByTestId("source-desktop-db-retry")).not.toBeInTheDocument();

    const calledCommands = mockedInvoke.mock.calls.map(([command]) => command);
    expect(new Set(calledCommands)).toEqual(
      new Set([
        "desktop_get_status",
        "pa_get_brief",
        "pa_get_operating_view",
        "pa_outcome_progress",
        "pa_get_projects",
        "ad_probe_hub",
        "desktop_get_db_status",
      ]),
    );
  });
});
