import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeIpcError, presentIpcError, hostUnavailableView, RENDERER_ERROR_CODES } from "../src/ipc";
import { createDesktopQueryClient } from "../src/store/queryClient";
import { INITIAL_WORKBENCH_STATE, useWorkbenchStore } from "../src/store/workbenchStore";
import OverviewSection, { OverviewView, type ReachabilityItem } from "../src/views/OverviewView";
import { HOST_STATUS } from "./fixtures/viewFixtures";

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
