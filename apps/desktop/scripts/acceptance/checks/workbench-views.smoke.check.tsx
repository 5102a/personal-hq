import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contractFixture from "../../../src/ipc/botConfigContract.json";
import { IPC_COMMAND_NAMES } from "../../../src/ipc/commands";
import { NAV_SECTIONS } from "../../../src/layout/navSections";
import { createDesktopQueryClient } from "../../../src/store/queryClient";
import {
  INITIAL_WORKBENCH_STATE,
  useWorkbenchStore,
  type NavSectionId,
} from "../../../src/store/workbenchStore";
import ViewRouter from "../../../src/views/ViewRouter";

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
      checks: ["lint"],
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

const ROUTES: Readonly<Record<string, unknown>> = {
  desktop_get_status: HOST_STATUS,
  desktop_get_db_status: { userVersion: 1, supportedSchemaVersion: 1 },
  pa_get_brief: PA_BRIEF,
  pa_get_projects: PA_PROJECTS,
  pa_get_sync_status: PA_SYNC,
  pa_get_history: { entries: [], pageLimitReached: false, nextAfter: null },
  ad_probe_hub: {
    baseUrl: "http://127.0.0.1:8765",
    endpointId: "ep-1",
    schemaVersion: 1,
    tokenPresent: true,
  },
  sf_bot_catalog: (contractFixture as unknown as { catalog: unknown }).catalog,
};

const ROOT_TEST_IDS: Readonly<Record<NavSectionId, string>> = {
  overview: "overview-view",
  projects: "projects-view",
  sessions: "session-detail-view",
  traces: "trace-list-view",
  bots: "bot-directory-view",
  pa: "pa-reconciliation-view",
  doctor: "health-check-view",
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
  useWorkbenchStore.setState({ ...INITIAL_WORKBENCH_STATE });
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("workbench view router", () => {
  for (const section of NAV_SECTIONS) {
    it(`mounts the ${section.id} section using only registered IPC commands`, async () => {
      render(
        <QueryClientProvider client={createDesktopQueryClient()}>
          <ViewRouter section={section.id} />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(screen.getByTestId(ROOT_TEST_IDS[section.id])).toBeTruthy();
      });

      expect(calledCommands.length).toBeGreaterThan(0);
      expect(
        calledCommands.every((command) =>
          (IPC_COMMAND_NAMES as readonly string[]).includes(command),
        ),
      ).toBe(true);
    });
  }
});
