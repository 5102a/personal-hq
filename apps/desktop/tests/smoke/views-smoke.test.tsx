import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contractFixture from "../../src/ipc/botConfigContract.json";
import { IPC_COMMAND_NAMES } from "../../src/ipc/commands";
import { NAV_SECTIONS } from "../../src/layout/navSections";
import { createDesktopQueryClient } from "../../src/store/queryClient";
import {
  INITIAL_WORKBENCH_STATE,
  useWorkbenchStore,
  type NavSectionId,
} from "../../src/store/workbenchStore";
import ViewRouter from "../../src/views/ViewRouter";
import { ViewSourcesProvider } from "../../src/views/data/ViewSourcesProvider";
import type { ViewSources } from "../../src/views/data/sources";
import {
  AD_HUB,
  DB_STATUS,
  HOST_STATUS,
  PA_ADJUSTMENT_EXECUTION,
  PA_BRIEF,
  PA_CHANGE_BRIEFING,
  PA_DECISION_INBOX,
  PA_ACCEPTANCE_REWORK,
  PA_DELIVERY_ACCEPTANCE,
  PA_OPERATING_VIEW,
  PA_OUTCOME_PROGRESS,
  PA_PROJECTS,
  PA_SYNC_STATUS,
  createFixtureViewSources,
  makeBot,
} from "../fixtures/viewFixtures";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

const ROUTES: Readonly<Record<string, unknown>> = {
  desktop_get_status: HOST_STATUS,
  desktop_get_db_status: DB_STATUS,
  pa_get_brief: PA_BRIEF,
  pa_get_operating_view: PA_OPERATING_VIEW,
  pa_adjustment_execution: PA_ADJUSTMENT_EXECUTION,
  pa_delivery_acceptance: PA_DELIVERY_ACCEPTANCE,
  pa_outcome_progress: PA_OUTCOME_PROGRESS,
  pa_acceptance_rework: PA_ACCEPTANCE_REWORK,
  pa_decision_inbox: PA_DECISION_INBOX,
  pa_change_briefing: PA_CHANGE_BRIEFING,
  pa_get_projects: PA_PROJECTS,
  pa_get_sync_status: PA_SYNC_STATUS,
  pa_get_history: { entries: [], pageLimitReached: false, nextAfter: null },
  ad_probe_hub: AD_HUB,
  sf_bot_catalog: (contractFixture as unknown as { catalog: unknown }).catalog,
};

const ROOT_TEST_IDS: Readonly<Record<NavSectionId, string>> = {
  overview: "overview-view",
  projects: "projects-view",
  sessions: "session-detail-view",
  traces: "trace-list-view",
  bots: "bot-directory-view",
  pa: "pa-reconciliation-view",
  acceptance: "pa-delivery-acceptance-view",
  inbox: "pa-decision-inbox-view",
  briefing: "pa-change-briefing-view",
  doctor: "health-check-view",
};

const calledCommands: string[] = [];
const fetchSpy = vi.fn();

function enableTauriRuntime(): void {
  (window as unknown as { __TAURI_INTERNALS__?: Record<string, never> }).__TAURI_INTERNALS__ = {};
}

function installHost(): void {
  invokeMock.mockImplementation((command: string) => {
    calledCommands.push(command);
    const value = ROUTES[command];
    return value === undefined
      ? Promise.reject(new Error(`unexpected command: ${command}`))
      : Promise.resolve(value);
  });
}

function renderWithSources(ui: ReactElement, sources: ViewSources) {
  const client = createDesktopQueryClient();
  return render(
    <QueryClientProvider client={client}>
      <ViewSourcesProvider sources={sources}>{ui}</ViewSourcesProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  calledCommands.length = 0;
  fetchSpy.mockReset();
  invokeMock.mockReset();
  vi.stubGlobal("fetch", fetchSpy);
  enableTauriRuntime();
  installHost();
  useWorkbenchStore.setState({ ...INITIAL_WORKBENCH_STATE });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("read-only view smoke", () => {
  for (const section of NAV_SECTIONS) {
    it(`mounts the ${section.label} section using only registered IPC commands`, async () => {
      renderWithSources(
        <ViewRouter section={section.id} />,
        createFixtureViewSources(),
      );

      await waitFor(() => {
        expect(screen.getByTestId(ROOT_TEST_IDS[section.id])).toBeTruthy();
      });

      for (const command of calledCommands) {
        expect(IPC_COMMAND_NAMES as readonly string[]).toContain(command);
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  }

  it("renders untrusted host text as plain text instead of markup", async () => {
    const sources = createFixtureViewSources({
      bots: {
        available: true,
        unavailableReason: "",
        list: async () => [
          { ...makeBot("bot-1"), role: "<img src=x onerror=alert(1)>" },
        ],
      },
    });
    const { container } = renderWithSources(<ViewRouter section="bots" />, sources);

    await waitFor(() => {
      expect(screen.getByTestId("bot-directory-view")).toBeTruthy();
    });
    await waitFor(() => {
      expect(screen.getByText("<img src=x onerror=alert(1)>")).toBeTruthy();
    });
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
  });
});
