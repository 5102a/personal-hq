import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RENDERER_ERROR_CODES, type AdHubSummaryDto, type DesktopDbStatus, type DesktopSkeletonStatus, type PaBriefDto, type PaOperatingViewDto, type PaProjectsDto } from "../ipc";
import { createDesktopQueryClient } from "../store/queryClient";
import { PA_ACCEPTANCE_REWORK, PA_ADJUSTMENT_EXECUTION, PA_CHANGE_BRIEFING, PA_DECISION_INBOX, PA_DELIVERY_ACCEPTANCE, PA_OUTCOME_PROGRESS } from "../../tests/fixtures/viewFixtures";
import { scopedQueryKey } from "../store/queryKeys";
import { INITIAL_WORKBENCH_STATE, useWorkbenchStore } from "../store/workbenchStore";
import ShellWorkbench from "./ShellWorkbench";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

const HOST_STATUS: DesktopSkeletonStatus = {
  appName: "Personal HQ",
  version: "0.1.0",
  stage: "m1-01-skeleton",
  transportMode: "unknown",
  sfStatus: "unavailable",
  paStatus: "unavailable",
  adHubStatus: "unavailable",
  routingObserverStatus: "unavailable",
  trayConfigured: true,
  cspConfigured: true,
};

const BRIEF: PaBriefDto = {
  sequence: 7,
  goals: [{ id: "g1", title: "目标", acceptance: "验收", priority: 1, status: null }],
  decisions: [],
  tasks: [
    {
      id: "t1",
      goalId: "g1",
      title: "任务",
      owner: "codex",
      dependsOn: [],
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
    currentGoal: { status: "unknown", sourceRefs: [], sources: [], goalId: null, title: null, owner: null },
    focusDelivery: { status: "unknown", sourceRefs: [], sources: [], focusId: null, taskId: null, title: null, owner: null },
    progressEvidence: { status: "unknown", sourceRefs: [], sources: [], items: [] },
    blocker: { status: "unknown", sourceRefs: [], sources: [], blockerId: null, title: null, blocks: null, owner: null },
    nextStep: { status: "unknown", sourceRefs: [], sources: [], text: null },
    owner: { status: "unknown", sourceRefs: [], sources: [], owners: [] },
    pendingDecision: { status: "unknown", sourceRefs: [], sources: [], decisionId: null, title: null, sourceRef: null },
    staleSources: [],
  },
  tree: {
    origin: "unknown",
    goals: [],
    unassignedTasks: [],
    associations: { strategy: "project_scoped_stable_id", unique: [], duplicateReferences: 0 },
    exceptions: [],
    counts: {
      goals: 0, projects: 0, keyResults: 0, acceptanceItems: 0, tasks: 0,
      artifacts: 0, unassigned: 0, uniqueAssociations: 0, duplicateReferences: 0,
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
  invokeMock.mockImplementation((command: string) => {
    const override = overrides[command];
    if (override !== undefined) {
      return Promise.resolve(override());
    }
    const value = ROUTES[command];
    return value === undefined
      ? Promise.reject(new Error(`unexpected command: ${command}`))
      : Promise.resolve(value);
  });
}

function renderWorkbench() {
  const client = createDesktopQueryClient();
  const result = render(
    <QueryClientProvider client={client}>
      <ShellWorkbench />
    </QueryClientProvider>,
  );
  return { client, ...result };
}

function scopedKey(projectId: string) {
  return scopedQueryKey(
    { level: "project", factoryId: "factory-a", projectId, runId: null, revision: 1 },
    "overview",
  );
}

beforeEach(() => {
  invokeMock.mockReset();
  useWorkbenchStore.setState({ ...INITIAL_WORKBENCH_STATE });
});

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("ShellWorkbench without a Tauri host", () => {
  it("renders the three-column shell in honest offline mode", async () => {
    renderWorkbench();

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
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

describe("ShellWorkbench with a healthy host", () => {
  beforeEach(() => {
    enableTauriRuntime();
    installHost();
  });

  it("shows live read-only sources with neither offline nor degraded banner", async () => {
    renderWorkbench();

    await waitFor(() => expect(screen.getByTestId("host-status")).toHaveTextContent("tauri-ipc"));
    expect(screen.queryByTestId("offline-banner")).not.toBeInTheDocument();
    expect(screen.queryByTestId("degraded-banner")).not.toBeInTheDocument();
    expect(screen.getByTestId("app-version")).toHaveTextContent("v0.1.0");

    const briefFacts = await screen.findByTestId("source-pa-brief-facts");
    expect(briefFacts).toHaveTextContent("sequence");
    expect(briefFacts).toHaveTextContent("7");
    expect(briefFacts).toHaveTextContent("租约 unknown 的任务");
    expect(screen.getByTestId("source-ad-hub-facts")).toHaveTextContent("仅布尔，不含凭据内容");
    expect(screen.getByTestId("source-desktop-db-facts")).toHaveTextContent("user_version");
    expect(screen.getByTestId("source-host-facts")).toHaveTextContent("已注册（运行时未验证）");
    expect(screen.getByTestId("hide-to-tray")).toBeEnabled();
    expect(screen.getByTestId("quit-app")).toBeEnabled();
  });

  it("scopes the workbench to a project selected from the PA catalog", async () => {
    renderWorkbench();

    const list = await screen.findByTestId("scope-list");
    expect(list).toHaveTextContent("proj-a");
    expect(list).toHaveTextContent("proj-b");
    expect(screen.getByTestId("scope-summary")).toHaveTextContent("未选择项目");

    fireEvent.click(screen.getByRole("button", { name: /proj-b/ }));
    await waitFor(() => expect(screen.getByTestId("scope-summary")).toHaveTextContent("proj-b"));
    expect(screen.getByTestId("scope-summary")).toHaveTextContent("factory-a");

    fireEvent.click(screen.getByTestId("scope-clear"));
    await waitFor(() => expect(screen.getByTestId("scope-summary")).toHaveTextContent("未选择项目"));
  });

  it("switches sections and collapses columns without extra IPC traffic", async () => {
    renderWorkbench();

    await waitFor(() => expect(screen.getByTestId("host-status")).toHaveTextContent("tauri-ipc"));
    await screen.findByTestId("source-pa-brief-facts");
    const callsAfterLoad = invokeMock.mock.calls.length;

    fireEvent.click(screen.getByRole("button", { name: /执行追踪/ }));
    expect(screen.getByTestId("workbench-content")).toHaveTextContent("执行追踪");

    fireEvent.click(screen.getByTestId("toggle-sidebar"));
    expect(screen.queryByTestId("scope-list")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("toggle-inspector"));
    expect(screen.queryByTestId("source-host")).not.toBeInTheDocument();

    expect(invokeMock.mock.calls.length).toBe(callsAfterLoad);
  });

  it("evicts cached project snapshots when the scope switches or is cleared", async () => {
    const { client } = renderWorkbench();
    await screen.findByTestId("scope-list");

    const keyA = scopedKey("proj-a");
    const keyB = scopedKey("proj-b");
    client.setQueryData(keyA, { cached: "a" });
    client.setQueryData(keyB, { cached: "b" });

    fireEvent.click(screen.getByRole("button", { name: /proj-b/ }));
    await waitFor(() => expect(client.getQueryData(keyA)).toBeUndefined());
    expect(client.getQueryData(keyB)).toEqual({ cached: "b" });

    fireEvent.click(screen.getByTestId("scope-clear"));
    await waitFor(() => expect(client.getQueryData(keyB)).toBeUndefined());
  });

  it("renders untrusted host text as plain text", async () => {
    installHost({
      pa_get_projects: () => ({
        projects: [
          {
            id: "<img src=x onerror=alert(1)>",
            factoryId: "factory-a",
            riskLevel: null,
            baseSha: null,
            checks: [],
          },
        ],
      }),
    });
    const { container } = renderWorkbench();

    const list = await screen.findByTestId("scope-list");
    expect(list).toHaveTextContent("<img src=x onerror=alert(1)>");
    expect(container.querySelector("img")).toBeNull();
  });
});

describe("ShellWorkbench with degraded sources", () => {
  beforeEach(() => {
    enableTauriRuntime();
  });

  it("maps host error codes into the degraded banner and honest card states", async () => {
    installHost({
      pa_get_brief: () => Promise.reject({ code: "PA_RUNTIME_INCOMPATIBLE", detectedNode: "v22.14.0" }),
      ad_probe_hub: () => Promise.reject({ code: "AD_HUB_DESCRIPTOR_MISSING" }),
      desktop_get_db_status: () =>
        Promise.reject({ code: "DESKTOP_DB_VERSION_TOO_NEW", foundVersion: 7, supportedVersion: 3 }),
    });
    renderWorkbench();

    const banner = await screen.findByTestId("degraded-banner");
    expect(banner).toHaveTextContent("PA brief");
    expect(banner).toHaveTextContent("PA_RUNTIME_INCOMPATIBLE");
    expect(banner).toHaveTextContent("AD_HUB_DESCRIPTOR_MISSING");
    expect(banner).toHaveTextContent("DESKTOP_DB_VERSION_TOO_NEW");
    expect(screen.queryByTestId("offline-banner")).not.toBeInTheDocument();

    expect(screen.getByTestId("source-pa-brief-code")).toHaveTextContent("PA_RUNTIME_INCOMPATIBLE");
    expect(screen.getByTestId("source-pa-brief-error")).toHaveTextContent("v22.14.0");
    expect(screen.getByTestId("source-pa-brief-retry")).toBeInTheDocument();
    expect(screen.getByTestId("source-ad-hub-error")).toHaveTextContent("未接入");
    expect(screen.getByTestId("source-desktop-db-error")).toHaveTextContent("库 user_version：7");
    // A blocked (fail-closed) code must not offer a retry affordance.
    expect(screen.queryByTestId("source-desktop-db-retry")).not.toBeInTheDocument();
  });

  it("surfaces an unregistered host code as unknown instead of guessing", async () => {
    installHost({ pa_get_projects: () => Promise.reject({ code: "BRAND_NEW_HOST_CODE" }) });
    renderWorkbench();

    const banner = await screen.findByTestId("degraded-banner");
    expect(banner).toHaveTextContent("BRAND_NEW_HOST_CODE");
    const card = screen.getByTestId("source-pa-projects-error");
    expect(card).toHaveTextContent("未登记错误码");
    expect(card).toHaveTextContent("unknown");
    expect(screen.queryByTestId("source-pa-projects-retry")).not.toBeInTheDocument();
  });

  it("reports a rejected lifecycle action without inventing a host code", async () => {
    installHost({ desktop_window_hide: () => Promise.reject("tray not registered") });
    renderWorkbench();

    await waitFor(() => expect(screen.getByTestId("hide-to-tray")).toBeEnabled());
    fireEvent.click(screen.getByTestId("hide-to-tray"));

    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("desktop_window_hide"));
    const alert = await screen.findByTestId("lifecycle-error");
    expect(alert).toHaveTextContent(RENDERER_ERROR_CODES.rejectedString);
  });
});
