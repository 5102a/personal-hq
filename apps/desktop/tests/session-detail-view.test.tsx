import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeIpcError, hostUnavailableView, presentIpcError } from "../src/ipc";
import { createDesktopQueryClient } from "../src/store/queryClient";
import { INITIAL_WORKBENCH_STATE, useWorkbenchStore } from "../src/store/workbenchStore";
import SessionDetailSection, { SessionDetailView } from "../src/views/SessionDetailView";
import { ViewSourcesProvider } from "../src/views/data/ViewSourcesProvider";
import type { ViewSources } from "../src/views/data/sources";
import { createFixtureViewSources, makeSessionDetail, makeSessionSummary } from "./fixtures/viewFixtures";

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

function enableTauriRuntime(): void {
  (window as unknown as { __TAURI_INTERNALS__?: Record<string, never> }).__TAURI_INTERNALS__ = {};
}

function installHost(): void {
  invokeMock.mockImplementation((command: string) =>
    command === "desktop_get_status"
      ? Promise.resolve(HOST_STATUS)
      : Promise.reject(new Error(`unexpected command: ${command}`)),
  );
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
  invokeMock.mockReset();
  useWorkbenchStore.setState({ ...INITIAL_WORKBENCH_STATE });
});

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("SessionDetailView", () => {
  it("renders unknown defaults explicitly instead of blank or zero", () => {
    render(
      <SessionDetailView
        sessionsState={{ status: "ok", data: [makeSessionSummary("sess-1")] }}
        selectedSessionId="sess-1"
        onSelectSession={() => undefined}
        detailState={{ status: "ok", data: makeSessionDetail("sess-1") }}
      />,
    );

    expect(screen.getByTestId("session-fact-value-title")).toHaveTextContent("unknown");
    expect(screen.getByTestId("session-fact-value-result")).toHaveTextContent("unknown");
    expect(screen.getByTestId("session-fact-value-exit-code")).toHaveTextContent("unknown");
    expect(screen.getByTestId("session-fact-value-model")).toHaveTextContent("unknown");
    expect(screen.getByTestId("session-fact-value-attempt")).toHaveTextContent("unknown");
    expect(screen.getByTestId("session-fact-value-exit-code")).not.toHaveTextContent("0");
    expect(screen.getByTestId("session-fact-value-progress")).toHaveTextContent("2/6");
  });

  it("keeps a real zero exit code literal", () => {
    render(
      <SessionDetailView
        sessionsState={{ status: "ok", data: [makeSessionSummary("sess-1")] }}
        selectedSessionId="sess-1"
        onSelectSession={() => undefined}
        detailState={{ status: "ok", data: { ...makeSessionDetail("sess-1"), exitCode: 0, result: "success" } }}
      />,
    );

    expect(screen.getByTestId("session-fact-value-exit-code")).toHaveTextContent("0");
    expect(screen.getByTestId("session-fact-value-result")).toHaveTextContent("success");
  });

  it("lets the user select another session", () => {
    const onSelectSession = vi.fn();
    render(
      <SessionDetailView
        sessionsState={{
          status: "ok",
          data: [makeSessionSummary("sess-1"), makeSessionSummary("sess-2")],
        }}
        selectedSessionId="sess-1"
        onSelectSession={onSelectSession}
        detailState={{ status: "ok", data: makeSessionDetail("sess-1") }}
      />,
    );

    fireEvent.click(screen.getByTestId("session-option-sess-2"));
    expect(onSelectSession).toHaveBeenCalledWith("sess-2");
  });

  it("renders honest loading, empty, offline and error states", () => {
    const { rerender } = render(
      <SessionDetailView
        sessionsState={{ status: "empty", message: "暂无会话记录。" }}
        selectedSessionId={null}
        onSelectSession={() => undefined}
        detailState={{ status: "empty", message: "未选择会话。" }}
      />,
    );
    expect(screen.getByTestId("sessions-state-empty")).toHaveTextContent("暂无会话记录");
    expect(screen.getByTestId("session-detail-state-empty")).toHaveTextContent("未选择会话");

    rerender(
      <SessionDetailView
        sessionsState={{ status: "loading" }}
        selectedSessionId={null}
        onSelectSession={() => undefined}
        detailState={{ status: "loading" }}
      />,
    );
    expect(screen.getByTestId("sessions-state-loading")).toHaveTextContent("加载中");
    expect(screen.getByTestId("session-detail-state-loading")).toHaveTextContent("加载中");

    rerender(
      <SessionDetailView
        sessionsState={{ status: "offline", presentation: presentIpcError(hostUnavailableView()) }}
        selectedSessionId={null}
        onSelectSession={() => undefined}
        detailState={{ status: "offline", presentation: presentIpcError(hostUnavailableView()) }}
      />,
    );
    expect(screen.getByTestId("sessions-state-offline")).toHaveTextContent("RENDERER_HOST_UNAVAILABLE");

    const onRetryDetail = vi.fn();
    rerender(
      <SessionDetailView
        sessionsState={{ status: "ok", data: [makeSessionSummary("sess-1")] }}
        selectedSessionId="sess-1"
        onSelectSession={() => undefined}
        detailState={{ status: "error", presentation: describeIpcError({ code: "PA_CLI_TIMEOUT" }) }}
        onRetryDetail={onRetryDetail}
      />,
    );
    expect(screen.getByTestId("session-detail-state-code")).toHaveTextContent("PA_CLI_TIMEOUT");
    fireEvent.click(screen.getByTestId("session-detail-state-retry"));
    expect(onRetryDetail).toHaveBeenCalledTimes(1);
  });
});

describe("SessionDetailSection with fixture sources", () => {
  it("loads sessions, selects detail and wires the virtualized log session", async () => {
    enableTauriRuntime();
    installHost();
    const sources = createFixtureViewSources();
    renderWithSources(<SessionDetailSection />, sources);

    await waitFor(() =>
      expect(screen.getByTestId("session-fact-value-id")).toHaveTextContent("sess-1"),
    );
    expect(screen.getByTestId("session-fact-value-model")).toHaveTextContent("unknown");
    await waitFor(() =>
      expect(screen.getByTestId("virtual-log-row")).toHaveTextContent("sess-1 line 1"),
    );

    fireEvent.click(screen.getByTestId("session-option-sess-2"));
    await waitFor(() =>
      expect(screen.getByTestId("session-fact-value-id")).toHaveTextContent("sess-2"),
    );
    await waitFor(() =>
      expect(screen.getByTestId("virtual-log-row")).toHaveTextContent("sess-2 line 1"),
    );
  });
});
