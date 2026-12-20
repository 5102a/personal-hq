import { QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC_COMMAND_NAMES, MUTATION_IPC_COMMANDS } from "../../../src/ipc/commands";
import ShellWorkbench from "../../../src/layout/ShellWorkbench";
import { createDesktopQueryClient } from "../../../src/store/queryClient";
import {
  INITIAL_WORKBENCH_STATE,
  useWorkbenchStore,
} from "../../../src/store/workbenchStore";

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

const PA_PROJECTS = {
  projects: [
    {
      id: "proj-a",
      factoryId: "factory-a",
      riskLevel: "low",
      baseSha: "abc123",
      checks: ["lint", "test"],
    },
  ],
};

const PA_BRIEF = {
  sequence: 42,
  goals: [],
  decisions: [],
  tasks: [],
};

const PA_SYNC = {
  sequence: 7,
  historyAfterSeq: 0,
  historyWindowComplete: true,
  historyEntryCount: 0,
  briefStale: false,
  gaps: [],
  tasks: [],
  reconciliationRecords: [],
  counts: { reconciled: 0, pending: 0, unknown: 0, failed: 0 },
};

const AD_HUB = {
  baseUrl: "http://127.0.0.1:8765",
  endpointId: "ep-1",
  schemaVersion: 1,
  tokenPresent: true,
};

const DB_STATUS = { userVersion: 1, supportedSchemaVersion: 1 };

const ROUTES: Readonly<Record<string, unknown>> = {
  desktop_get_status: HOST_STATUS,
  pa_get_brief: PA_BRIEF,
  pa_get_projects: PA_PROJECTS,
  pa_get_sync_status: PA_SYNC,
  pa_get_history: { entries: [], pageLimitReached: false, nextAfter: null },
  ad_probe_hub: AD_HUB,
  desktop_get_db_status: DB_STATUS,
};

function enableTauriRuntime(): void {
  (window as unknown as { __TAURI_INTERNALS__?: Record<string, never> }).__TAURI_INTERNALS__ =
    {};
}

beforeEach(() => {
  invokeMock.mockReset();
  useWorkbenchStore.setState({ ...INITIAL_WORKBENCH_STATE });
  enableTauriRuntime();
  invokeMock.mockImplementation((command: string) => {
    const value = ROUTES[command];
    if (value === undefined) {
      return Promise.reject(new Error(`unexpected command: ${command}`));
    }
    return Promise.resolve(value);
  });
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("startup and health read-only path", () => {
  it("renders the host overview and health facts using only registered read-only IPC", async () => {
    render(
      <QueryClientProvider client={createDesktopQueryClient()}>
        <ShellWorkbench />
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("workbench-shell")).toBeInTheDocument();
    await screen.findByTestId("overview-host-facts");
    expect(screen.getByTestId("overview-host-facts")).toHaveTextContent("Personal HQ");
    expect(screen.getByTestId("overview-host-facts")).toHaveTextContent("aether-hub");
    await waitFor(() =>
      expect(screen.getByTestId("host-status")).toHaveTextContent("tauri-ipc"),
    );

    fireEvent.click(screen.getByRole("button", { name: /环境体检/ }));
    await screen.findByTestId("health-check-view");
    expect(screen.getByTestId("health-host-facts")).toHaveTextContent("m1-06");
    expect(await screen.findByTestId("health-dependency-sf")).toHaveTextContent("ok");
    expect(await screen.findByTestId("health-db-facts")).toHaveTextContent("user_version");
    expect(screen.getByTestId("health-error-code-PA_CLI_SPAWN_FAILED")).toHaveTextContent(
      "PA_CLI_SPAWN_FAILED",
    );

    const commands = invokeMock.mock.calls.map((call) => call[0] as string);
    expect(commands).toContain("desktop_get_status");
    expect(commands).toContain("desktop_get_db_status");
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
