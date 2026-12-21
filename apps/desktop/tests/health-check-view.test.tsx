import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeIpcError, hostUnavailableView, presentIpcError } from "../src/ipc";
import { createDesktopQueryClient } from "../src/store/queryClient";
import { INITIAL_WORKBENCH_STATE, useWorkbenchStore } from "../src/store/workbenchStore";
import HealthCheckSection, { HealthCheckView, type HealthDependency } from "../src/views/HealthCheckView";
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
} from "./fixtures/viewFixtures";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

const DEPENDENCIES: readonly HealthDependency[] = [
  { key: "sf", label: "SF Daemon", status: "ok" },
  { key: "pa", label: "PA CLI", status: "ok" },
  { key: "ad-hub", label: "AetherDesk Hub", status: "ok" },
  { key: "routing", label: "AsterGate / Orca", status: "unavailable" },
];

function enableTauriRuntime(): void {
  (window as unknown as { __TAURI_INTERNALS__?: Record<string, never> }).__TAURI_INTERNALS__ = {};
}

function installHost(overrides: Readonly<Record<string, () => unknown>> = {}): void {
  const routes: Readonly<Record<string, unknown>> = {
    desktop_get_status: HOST_STATUS,
    pa_get_brief: PA_BRIEF,
    pa_get_operating_view: PA_OPERATING_VIEW,
    pa_adjustment_execution: PA_ADJUSTMENT_EXECUTION,
    pa_delivery_acceptance: PA_DELIVERY_ACCEPTANCE,
    pa_outcome_progress: PA_OUTCOME_PROGRESS,
  pa_acceptance_rework: PA_ACCEPTANCE_REWORK,
    pa_decision_inbox: PA_DECISION_INBOX,
    pa_get_projects: PA_PROJECTS,
    ad_probe_hub: AD_HUB,
    desktop_get_db_status: DB_STATUS,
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

describe("HealthCheckView", () => {
  it("shows host facts, dependency reachability and error-code explanations", () => {
    render(
      <HealthCheckView
        hostState={{ status: "ok", data: HOST_STATUS }}
        dependencies={DEPENDENCIES}
        adHubState={{ status: "ok", data: AD_HUB }}
        dbState={{ status: "ok", data: DB_STATUS }}
        activeErrors={[
          {
            source: "desktop.sqlite",
            presentation: describeIpcError({ code: "DESKTOP_DB_WAL_UNSUPPORTED" }),
          },
        ]}
      />,
    );

    expect(screen.getByTestId("health-host-facts")).toHaveTextContent("已注册（运行时未验证）");
    expect(screen.getByTestId("health-dependency-sf")).toHaveTextContent("ok");
    expect(screen.getByTestId("health-dependency-routing")).toHaveTextContent("unavailable");
    expect(screen.getByTestId("health-ad-hub-facts")).toHaveTextContent("仅布尔，不含凭据内容");
    expect(screen.getByTestId("health-db-facts")).toHaveTextContent("user_version");
    const active = screen.getByTestId("health-active-error-desktop.sqlite");
    expect(active).toHaveTextContent("DESKTOP_DB_WAL_UNSUPPORTED");
    expect(active).toHaveTextContent("blocked");
    const catalogEntry = screen.getByTestId("health-error-code-DESKTOP_DB_WAL_UNSUPPORTED");
    expect(catalogEntry).toHaveTextContent("blocked");
    expect(catalogEntry).toHaveTextContent("desktop.sqlite：只读面不支持 WAL 库格式");
    expect(screen.getByTestId("health-error-code-PA_NODE_NOT_FOUND")).toBeInTheDocument();
  });

  it("renders honest offline, loading and error states for host and probes", () => {
    const { rerender } = render(
      <HealthCheckView
        hostState={{ status: "offline", presentation: presentIpcError(hostUnavailableView()) }}
        dependencies={[{ key: "sf", label: "SF Daemon", status: "unknown" }]}
        adHubState={{ status: "offline", presentation: presentIpcError(hostUnavailableView()) }}
        dbState={{ status: "offline", presentation: presentIpcError(hostUnavailableView()) }}
        activeErrors={[]}
      />,
    );
    expect(screen.getByTestId("health-host-state-offline")).toHaveTextContent(
      "RENDERER_HOST_UNAVAILABLE",
    );
    expect(screen.getByTestId("health-dependency-sf")).toHaveTextContent("unknown");
    expect(screen.getByTestId("health-errors-empty")).toHaveTextContent("当前无活动错误");

    rerender(
      <HealthCheckView
        hostState={{ status: "loading" }}
        dependencies={DEPENDENCIES}
        adHubState={{ status: "loading" }}
        dbState={{ status: "loading" }}
        activeErrors={[]}
      />,
    );
    expect(screen.getByTestId("health-host-state-loading")).toHaveTextContent("加载中");
    expect(screen.getByTestId("health-ad-hub-state-loading")).toHaveTextContent("加载中");
    expect(screen.getByTestId("health-db-state-loading")).toHaveTextContent("加载中");

    const onRetryDb = vi.fn();
    rerender(
      <HealthCheckView
        hostState={{ status: "ok", data: HOST_STATUS }}
        dependencies={DEPENDENCIES}
        adHubState={{ status: "ok", data: AD_HUB }}
        dbState={{ status: "error", presentation: describeIpcError({ code: "DESKTOP_DB_WAL_UNSUPPORTED" }) }}
        activeErrors={[
          {
            source: "desktop.sqlite",
            presentation: describeIpcError({ code: "DESKTOP_DB_WAL_UNSUPPORTED" }),
          },
        ]}
        onRetryDb={onRetryDb}
      />,
    );
    expect(screen.getByTestId("health-db-state-code")).toHaveTextContent(
      "DESKTOP_DB_WAL_UNSUPPORTED",
    );
    expect(screen.queryByTestId("health-db-state-retry")).not.toBeInTheDocument();
  });
});

describe("HealthCheckSection with registered IPC commands", () => {
  it("explains DESKTOP_DB_WAL_UNSUPPORTED from the host probe", async () => {
    enableTauriRuntime();
    installHost({
      desktop_get_db_status: () => Promise.reject({ code: "DESKTOP_DB_WAL_UNSUPPORTED" }),
    });
    const client = createDesktopQueryClient();
    render(
      <QueryClientProvider client={client}>
        <HealthCheckSection />
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("health-db-state-code")).toHaveTextContent(
      "DESKTOP_DB_WAL_UNSUPPORTED",
    );
    await waitFor(() =>
      expect(screen.getByTestId("health-active-error-desktop.sqlite")).toHaveTextContent(
        "fail-closed",
      ),
    );
    expect(screen.getByTestId("health-error-code-DESKTOP_DB_WAL_UNSUPPORTED")).toHaveTextContent(
      "blocked",
    );
  });
});
