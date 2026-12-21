import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeIpcError, presentIpcError, hostUnavailableView, RENDERER_ERROR_CODES } from "../src/ipc";
import { createDesktopQueryClient } from "../src/store/queryClient";
import { INITIAL_WORKBENCH_STATE, useWorkbenchStore } from "../src/store/workbenchStore";
import OverviewSection, { OverviewView, type ReachabilityItem } from "../src/views/OverviewView";
import {
  HOST_STATUS,
  PA_ADJUSTMENT_EXECUTION,
  PA_DECISION_INBOX,
  PA_ACCEPTANCE_REWORK,
  PA_DELIVERY_ACCEPTANCE,
  PA_OPERATING_VIEW,
  PA_OUTCOME_PROGRESS,
} from "./fixtures/viewFixtures";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

const REACHABILITY: readonly ReachabilityItem[] = [
  { key: "sf", label: "SF Daemon", status: "ok" },
  { key: "pa", label: "PA CLI", status: "ok" },
];

function enableTauriRuntime(): void {
  (window as unknown as { __TAURI_INTERNALS__?: Record<string, never> }).__TAURI_INTERNALS__ = {};
}

function installHost(overrides: Readonly<Record<string, () => unknown>> = {}): void {
  const routes: Readonly<Record<string, unknown>> = {
    desktop_get_status: HOST_STATUS,
    pa_get_brief: { sequence: 1, goals: [], decisions: [], tasks: [] },
    pa_get_operating_view: PA_OPERATING_VIEW,
    pa_adjustment_execution: PA_ADJUSTMENT_EXECUTION,
    pa_delivery_acceptance: PA_DELIVERY_ACCEPTANCE,
    pa_outcome_progress: PA_OUTCOME_PROGRESS,
  pa_acceptance_rework: PA_ACCEPTANCE_REWORK,
    pa_decision_inbox: PA_DECISION_INBOX,
    pa_get_projects: { projects: [] },
    ad_probe_hub: {
      baseUrl: "http://127.0.0.1:8765",
      endpointId: "ep-1",
      schemaVersion: 1,
      tokenPresent: true,
    },
    desktop_get_db_status: { userVersion: 1, supportedSchemaVersion: 1 },
  };
  invokeMock.mockImplementation((command: string) => {
    const override = overrides[command];
    if (override !== undefined) {
      return Promise.resolve(override());
    }
    const value = routes[command];
    return value === undefined
      ? Promise.reject(new Error(`unexpected command: ${command}`))
      : Promise.resolve(value);
  });
}

beforeEach(() => {
  invokeMock.mockReset();
  useWorkbenchStore.setState({ ...INITIAL_WORKBENCH_STATE });
});

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("OverviewView", () => {
  it("renders the offline banner and unknown reachability when the host is offline", () => {
    render(
      <OverviewView
        hostState={{ status: "offline", presentation: presentIpcError(hostUnavailableView()) }}
        reachability={[
          { key: "sf", label: "SF Daemon", status: "unknown" },
          { key: "pa", label: "PA CLI", status: "unknown" },
        ]}
        recentErrors={[]}
        offline
      />,
    );

    expect(screen.getByTestId("overview-offline-banner")).toHaveTextContent("只读离线模式");
    expect(screen.getByTestId("overview-host-state-offline")).toHaveTextContent(
      RENDERER_ERROR_CODES.hostUnavailable,
    );
    expect(screen.getByTestId("overview-reach-sf")).toHaveTextContent("unknown");
    expect(screen.getByTestId("overview-errors-empty")).toHaveTextContent("离线模式下不读取宿主错误");
  });

  it("classifies recent errors with errors.ts copy including DESKTOP_DB_WAL_UNSUPPORTED", () => {
    const onRetryErrors = vi.fn();
    render(
      <OverviewView
        hostState={{ status: "ok", data: HOST_STATUS }}
        reachability={REACHABILITY}
        recentErrors={[
          {
            source: "desktop.sqlite",
            presentation: describeIpcError({ code: "DESKTOP_DB_WAL_UNSUPPORTED" }),
          },
          {
            source: "PA brief",
            presentation: describeIpcError({ code: "PA_RUNTIME_INCOMPATIBLE", detectedNode: "v22.14.0" }),
          },
        ]}
        offline={false}
        onRetryErrors={onRetryErrors}
      />,
    );

    expect(screen.getByTestId("overview-degraded-banner")).toHaveTextContent("降级只读");
    const wal = screen.getByTestId("overview-error-desktop.sqlite");
    expect(wal).toHaveTextContent("DESKTOP_DB_WAL_UNSUPPORTED");
    expect(wal).toHaveTextContent("desktop.sqlite：只读面不支持 WAL 库格式");
    expect(wal).toHaveTextContent("blocked");
    expect(wal).toHaveTextContent("fail-closed");
    const pa = screen.getByTestId("overview-error-PA brief");
    expect(pa).toHaveTextContent("PA_RUNTIME_INCOMPATIBLE");
    expect(pa).toHaveTextContent("v22.14.0");
    expect(screen.getByTestId("overview-host-facts")).toHaveTextContent("Personal HQ");
    expect(screen.getByTestId("overview-reach-sf")).toHaveTextContent("ok");

    fireEvent.click(screen.getByTestId("overview-retry-errors"));
    expect(onRetryErrors).toHaveBeenCalledTimes(1);
  });

  it("shows a loading host state", () => {
    render(
      <OverviewView
        hostState={{ status: "loading" }}
        reachability={REACHABILITY}
        recentErrors={[]}
        offline={false}
      />,
    );
    expect(screen.getByTestId("overview-host-state-loading")).toHaveTextContent("加载中");
  });
});

describe("OverviewSection", () => {
  it("stays offline without calling IPC when there is no Tauri runtime", async () => {
    const client = createDesktopQueryClient();
    render(
      <QueryClientProvider client={client}>
        <OverviewSection />
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("overview-offline-banner")).toBeInTheDocument();
    expect(screen.getByTestId("overview-host-state-offline")).toHaveTextContent(
      RENDERER_ERROR_CODES.hostUnavailable,
    );
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("surfaces DESKTOP_DB_WAL_UNSUPPORTED from the registered host command", async () => {
    enableTauriRuntime();
    installHost({
      desktop_get_db_status: () => Promise.reject({ code: "DESKTOP_DB_WAL_UNSUPPORTED" }),
    });
    const client = createDesktopQueryClient();
    render(
      <QueryClientProvider client={client}>
        <OverviewSection />
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("overview-degraded-banner")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId("overview-error-desktop.sqlite")).toHaveTextContent(
        "DESKTOP_DB_WAL_UNSUPPORTED",
      ),
    );
    expect(screen.getByTestId("overview-error-desktop.sqlite")).toHaveTextContent("fail-closed");
    expect(screen.getByTestId("overview-reach-sf")).toHaveTextContent("ok");
  });
});

describe("OverviewSection KR1.5 operating home (B1)", () => {
  it("renders the five operating answers with clickable sources, stale lastCheckedAt and synthetic provenance", async () => {
    enableTauriRuntime();
    installHost();
    const client = createDesktopQueryClient();
    render(
      <QueryClientProvider client={client}>
        <OverviewSection />
      </QueryClientProvider>,
    );

    const card = await screen.findByTestId("overview-operating-home");
    await waitFor(() =>
      expect(screen.getByTestId("operating-home-current-goal-value")).toHaveTextContent(
        "Spatial Workbench 支持跨设备观看",
      ),
    );
    expect(card).toHaveTextContent("数据来源：合成夹具（synthetic）");
    expect(card).toHaveTextContent("已核对（known）");
    expect(screen.getByTestId("operating-home-progress-items")).toHaveTextContent(
      "离线测试通过（合成回执）",
    );
    expect(screen.getByTestId("operating-home-progress-items")).toHaveTextContent(
      "真机验证待执行",
    );
    expect(screen.getByTestId("operating-home-blocker-value")).toHaveTextContent(
      "新版 AD SDK 尚未就绪",
    );
    expect(screen.getByTestId("operating-home-blocker-value")).toHaveTextContent(
      "blocks=ad-stream-wait-new-sdk",
    );
    expect(screen.getByTestId("operating-home-next-step-value")).toHaveTextContent(
      "继续 PICO 本地影音，AD 串流保持等待",
    );
    expect(screen.getByTestId("operating-home-pending-decision-value")).toHaveTextContent(
      "是否允许 AD 串流降级到旧版协议",
    );
    expect(screen.getByTestId("operating-home-owner-value")).toHaveTextContent(
      "spatial-device-worker-synthetic",
    );
    expect(screen.getByTestId("operating-home-owner-value")).toHaveTextContent(
      "spatial-lead-synthetic",
    );

    expect(screen.getByTestId("operating-home-focus-delivery-value")).toHaveTextContent(
      "PICO 本地影音首版",
    );
    expect(screen.getByTestId("operating-home-focus-delivery")).toHaveTextContent(
      "focusId=focus-pico-local-av",
    );
    expect(screen.getByTestId("operating-home-focus-delivery")).toHaveTextContent(
      "taskId=pico-local-av",
    );

    const stale = screen.getByTestId("operating-stale-source-synthetic-device-farm");
    expect(stale).toHaveTextContent("state=stale");
    expect(stale).toHaveTextContent("2026-12-20T08:00:00Z");
    expect(stale).toHaveTextContent("合成夹具（synthetic）");

    fireEvent.click(screen.getByTestId("operating-decision-source-link"));
    const detail = screen.getByTestId("operating-source-detail");
    expect(detail).toHaveTextContent("synthetic-decision-001");
    expect(detail).toHaveTextContent("待决定事项记录");
    expect(detail).toHaveTextContent("state=fresh");
    expect(detail).toHaveTextContent("2026-12-20T09:20:00Z");
    expect(detail).toHaveTextContent(
      "locator=https://synthetic.invalid/decisions/decision-ad-stream",
    );
    expect(detail.querySelector("a")).toBeNull();
  });

  it("renders fail-closed unknown answers when sources are missing or unreachable", async () => {
    enableTauriRuntime();
    const unknownView = structuredClone(PA_OPERATING_VIEW);
    const missingSource = {
      id: "missing-source-ref",
      found: false,
      label: null,
      kind: null,
      goalId: null,
      locator: null,
      state: "unknown" as const,
      lastCheckedAt: null,
      synthetic: null,
      origin: "unknown" as const,
    };
    unknownView.origin = "unknown";
    unknownView.home.origin = "unknown";
    unknownView.home.currentGoal = {
      status: "unknown",
      sourceRefs: ["missing-source-ref"],
      sources: [missingSource],
      goalId: null,
      title: null,
      owner: null,
    };
    unknownView.home.focusDelivery = {
      status: "unknown",
      sourceRefs: ["missing-source-ref"],
      sources: [missingSource],
      focusId: null,
      taskId: null,
      title: null,
      owner: null,
    };
    unknownView.home.progressEvidence = {
      status: "unknown",
      sourceRefs: ["missing-source-ref"],
      sources: [missingSource],
      items: [],
    };
    unknownView.home.blocker = {
      status: "unknown",
      sourceRefs: ["missing-source-ref"],
      sources: [missingSource],
      blockerId: null,
      title: null,
      blocks: null,
      owner: null,
    };
    unknownView.home.nextStep = {
      status: "unknown",
      sourceRefs: ["missing-source-ref"],
      sources: [missingSource],
      text: null,
    };
    unknownView.home.owner = {
      status: "unknown",
      sourceRefs: ["missing-source-ref"],
      sources: [missingSource],
      owners: [],
    };
    unknownView.home.pendingDecision = {
      status: "unknown",
      sourceRefs: ["missing-source-ref"],
      sources: [missingSource],
      decisionId: null,
      title: null,
      sourceRef: null,
    };
    unknownView.home.staleSources = [];
    installHost({ pa_get_operating_view: () => unknownView });
    const client = createDesktopQueryClient();
    render(
      <QueryClientProvider client={client}>
        <OverviewSection />
      </QueryClientProvider>,
    );

    const card = await screen.findByTestId("overview-operating-home");
    await waitFor(() =>
      expect(screen.getByTestId("operating-home-current-goal-value")).toHaveTextContent(
        "unknown（待核对）",
      ),
    );
    expect(card).toHaveTextContent("数据来源：未知（unknown）");
    expect(screen.getByTestId("operating-home-current-goal-value")).not.toHaveTextContent(
      "Spatial Workbench 支持跨设备观看",
    );
    expect(screen.getByTestId("operating-home-focus-delivery-value")).toHaveTextContent(
      "unknown（待核对）",
    );
    expect(screen.getByTestId("operating-home-focus-delivery-value")).not.toHaveTextContent(
      "PICO 本地影音首版",
    );
    expect(screen.getByTestId("operating-home-progress-value")).toHaveTextContent("unknown（待核对）");
    expect(screen.getByTestId("operating-home-blocker-value")).toHaveTextContent("unknown（待核对）");
    expect(screen.getByTestId("operating-home-next-step-value")).toHaveTextContent("unknown（待核对）");
    expect(screen.getByTestId("operating-home-owner-value")).toHaveTextContent("unknown（待核对）");
    expect(screen.getByTestId("operating-home-pending-decision-value")).toHaveTextContent(
      "unknown（待核对）",
    );
    const missingLinks = screen.getAllByTestId("operating-source-link-missing-source-ref");
    expect(missingLinks.length).toBeGreaterThan(0);
    expect(missingLinks[0]).toHaveTextContent("（未找到）");
    expect(screen.getByTestId("operating-stale-sources-empty")).toBeInTheDocument();
  });

  it("surfaces an operating view query failure without fabricating answers", async () => {
    enableTauriRuntime();
    installHost({
      pa_get_operating_view: () => Promise.reject({ code: "PA_NODE_NOT_FOUND" }),
    });
    const client = createDesktopQueryClient();
    render(
      <QueryClientProvider client={client}>
        <OverviewSection />
      </QueryClientProvider>,
    );

    const card = await screen.findByTestId("overview-operating-home");
    expect(await screen.findByTestId("operating-home-state-error")).toHaveTextContent(
      "PA_NODE_NOT_FOUND",
    );
    expect(card).not.toHaveTextContent("Spatial Workbench 支持跨设备观看");
    await waitFor(() =>
      expect(screen.getByTestId("overview-error-PA 经营首页与目标树")).toHaveTextContent(
        "PA_NODE_NOT_FOUND",
      ),
    );
  });
});
