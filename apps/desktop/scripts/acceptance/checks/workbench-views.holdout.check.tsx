import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC_COMMAND_NAMES } from "../../../src/ipc/commands";
import { createDesktopQueryClient } from "../../../src/store/queryClient";
import {
  INITIAL_WORKBENCH_STATE,
  useWorkbenchStore,
} from "../../../src/store/workbenchStore";
import ProjectsSection from "../../../src/views/ProjectsView";
import { DEFAULT_VIEW_SOURCES } from "../../../src/views/data/sources";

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

const ROUTES: Readonly<Record<string, unknown>> = {
  desktop_get_status: HOST_STATUS,
  pa_get_projects: {
    projects: [
      {
        id: "proj-a",
        factoryId: "factory-a",
        riskLevel: "low",
        baseSha: "abc123",
        checks: ["lint"],
      },
    ],
  },
  sf_list_flows: { flows: [], retriedAfterRefresh: false },
  sf_list_flow_runs: { runs: [], retriedAfterRefresh: false },
  sf_list_checkpoints: { checkpoints: [], retriedAfterRefresh: false },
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

describe("unregistered data sources fail closed", () => {
  it("marks every default view source unavailable and rejects reads with the reason", async () => {
    const reasons = [
      DEFAULT_VIEW_SOURCES.pipelines,
      DEFAULT_VIEW_SOURCES.sessions,
      DEFAULT_VIEW_SOURCES.logs,
      DEFAULT_VIEW_SOURCES.traces,
      DEFAULT_VIEW_SOURCES.bots,
    ];
    for (const source of reasons) {
      expect(source.available).toBe(false);
      expect(source.unavailableReason).toContain("unavailable");
      expect(source.unavailableReason).toContain("不展示假数据");
    }
    await expect(
      DEFAULT_VIEW_SOURCES.pipelines.list({} as never),
    ).rejects.toThrow(DEFAULT_VIEW_SOURCES.pipelines.unavailableReason);
    await expect(
      DEFAULT_VIEW_SOURCES.sessions.list(null),
    ).rejects.toThrow(DEFAULT_VIEW_SOURCES.sessions.unavailableReason);
    await expect(
      DEFAULT_VIEW_SOURCES.sessions.detail("sess-1"),
    ).rejects.toThrow(DEFAULT_VIEW_SOURCES.sessions.unavailableReason);
    await expect(
      DEFAULT_VIEW_SOURCES.logs.load({} as never),
    ).rejects.toThrow(DEFAULT_VIEW_SOURCES.logs.unavailableReason);
    await expect(
      DEFAULT_VIEW_SOURCES.traces.load({} as never),
    ).rejects.toThrow(DEFAULT_VIEW_SOURCES.traces.unavailableReason);
    await expect(
      DEFAULT_VIEW_SOURCES.bots.list(),
    ).rejects.toThrow(DEFAULT_VIEW_SOURCES.bots.unavailableReason);
  });

  it("renders pipelines as unavailable instead of fabricating rows while SF proxies stay registered", async () => {
    render(
      <QueryClientProvider client={createDesktopQueryClient()}>
        <ProjectsSection />
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("pipelines-state-unavailable")).toHaveTextContent(
      "SF 流水线只读代理尚未注册",
    );
    expect(screen.queryByTestId("pipelines-table")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId("flows-state-empty")).toHaveTextContent(
        "暂无组合流水线定义",
      ),
    );
    expect(screen.getByTestId("flow-runs-state-empty")).toHaveTextContent(
      "暂无流水线运行记录",
    );
    expect(screen.getByTestId("checkpoints-state-empty")).toHaveTextContent(
      "暂无门禁检查点记录",
    );
    expect(calledCommands).toContain("sf_list_flows");
    expect(calledCommands).toContain("sf_list_flow_runs");
    expect(calledCommands).toContain("sf_list_checkpoints");
    expect(
      calledCommands.every((command) =>
        (IPC_COMMAND_NAMES as readonly string[]).includes(command),
      ),
    ).toBe(true);
  });
});
