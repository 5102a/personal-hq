import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeIpcError, hostUnavailableView, presentIpcError } from "../src/ipc";
import type { ScopeSelector } from "../src/store/queryKeys";
import { createDesktopQueryClient } from "../src/store/queryClient";
import { INITIAL_WORKBENCH_STATE, useWorkbenchStore } from "../src/store/workbenchStore";
import { TraceListView } from "../src/views/TraceListView";
import TraceListSection from "../src/views/TraceListView";
import { ViewSourcesProvider } from "../src/views/data/ViewSourcesProvider";
import type { ViewSources } from "../src/views/data/sources";
import { createFixtureViewSources, makeStreamGap, makeTraceEvent } from "./fixtures/viewFixtures";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

const ROUTES: Readonly<Record<string, unknown>> = {
  desktop_get_status: {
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
  },
};

function enableTauriRuntime(): void {
  (window as unknown as { __TAURI_INTERNALS__?: Record<string, never> }).__TAURI_INTERNALS__ = {};
}

function installHost(): void {
  invokeMock.mockImplementation((command: string) => {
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
  invokeMock.mockReset();
  useWorkbenchStore.setState({ ...INITIAL_WORKBENCH_STATE });
});

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("TraceListView", () => {
  it("presents event sequence numbers and the half-open afterSeq cursor", () => {
    render(
      <TraceListView
        state={{
          status: "ok",
          data: {
            events: [makeTraceEvent(8, "run_started"), makeTraceEvent(9, "run_finished")],
            gap: null,
            nextAfterSeq: 9,
          },
        }}
        afterSeq={7}
        onResume={() => undefined}
      />,
    );

    const note = screen.getByTestId("trace-cursor-note");
    expect(note).toHaveTextContent("seq > afterSeq");
    expect(note).toHaveTextContent("当前 afterSeq = 7");
    const rows = screen.getAllByTestId("trace-event-row");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveAttribute("data-seq", "8");
    expect(rows[1]).toHaveAttribute("data-seq", "9");
    expect(rows[0]).toHaveTextContent("seq=8");
    expect(screen.getByTestId("trace-next-cursor")).toHaveTextContent("afterSeq=9");
  });

  it("shows a stream_gap notice and resumes with the gap resumeAfterSeq", () => {
    const onResume = vi.fn();
    render(
      <TraceListView
        state={{
          status: "ok",
          data: {
            events: [makeTraceEvent(200)],
            gap: makeStreamGap(),
            nextAfterSeq: 200,
          },
        }}
        afterSeq={null}
        onResume={onResume}
      />,
    );

    const gap = screen.getByTestId("trace-gap-notice");
    expect(gap).toHaveTextContent("stream_gap");
    expect(gap).toHaveTextContent("fromSeq=100");
    expect(gap).toHaveTextContent("toSeq=199");
    expect(gap).toHaveTextContent("resumeAfterSeq=99");
    fireEvent.click(screen.getByTestId("trace-resume"));
    expect(onResume).toHaveBeenCalledWith(99);
  });

  it("renders honest empty, loading, offline and error states", () => {
    const { rerender } = render(
      <TraceListView
        state={{ status: "ok", data: { events: [], gap: null, nextAfterSeq: null } }}
        afterSeq={null}
        onResume={() => undefined}
      />,
    );
    expect(screen.getByTestId("trace-list-empty")).toHaveTextContent("暂无 Trace 事件");

    rerender(
      <TraceListView state={{ status: "loading" }} afterSeq={null} onResume={() => undefined} />,
    );
    expect(screen.getByTestId("trace-list-state-loading")).toHaveTextContent("加载中");

    rerender(
      <TraceListView
        state={{ status: "offline", presentation: presentIpcError(hostUnavailableView()) }}
        afterSeq={null}
        onResume={() => undefined}
      />,
    );
    expect(screen.getByTestId("trace-list-state-offline")).toHaveTextContent(
      "RENDERER_HOST_UNAVAILABLE",
    );

    const onRetry = vi.fn();
    rerender(
      <TraceListView
        state={{ status: "error", presentation: describeIpcError({ code: "PA_CLI_TIMEOUT" }) }}
        afterSeq={null}
        onResume={() => undefined}
        onRetry={onRetry}
      />,
    );
    expect(screen.getByTestId("trace-list-state-code")).toHaveTextContent("PA_CLI_TIMEOUT");
    fireEvent.click(screen.getByTestId("trace-list-state-retry"));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("renders untrusted event text as plain text", () => {
    const { container } = render(
      <TraceListView
        state={{
          status: "ok",
          data: {
            events: [
              { seq: 1, event: "<img src=x onerror=alert(1)>", data: { note: "<b>bold</b>" } },
            ],
            gap: null,
            nextAfterSeq: 1,
          },
        }}
        afterSeq={null}
        onResume={() => undefined}
      />,
    );

    expect(screen.getByTestId("trace-event-row")).toHaveTextContent("<img src=x onerror=alert(1)>");
    expect(container.querySelector("img")).toBeNull();
  });
});

describe("TraceListSection with fixture source", () => {
  it("loads events and resumes with the afterSeq cursor", async () => {
    enableTauriRuntime();
    installHost();
    const load = vi.fn(
      async (request: { readonly scope: ScopeSelector | null; readonly afterSeq: number | null }) => {
        if (request.afterSeq === null) {
          return {
            events: [makeTraceEvent(8, "run_started")],
            gap: makeStreamGap({ resumeAfterSeq: 7 }),
            nextAfterSeq: 8,
          };
        }
        return { events: [makeTraceEvent(9, "run_finished")], gap: null, nextAfterSeq: 9 };
      },
    );
    const sources = createFixtureViewSources({
      traces: { available: true, unavailableReason: "", load },
    });

    renderWithSources(<TraceListSection />, sources);

    await waitFor(() =>
      expect(screen.getByTestId("trace-event-row")).toHaveAttribute("data-seq", "8"),
    );
    expect(load).toHaveBeenCalledWith({ scope: null, afterSeq: null });
    expect(screen.getByTestId("trace-gap-notice")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("trace-resume"));
    await waitFor(() =>
      expect(screen.getByTestId("trace-event-row")).toHaveAttribute("data-seq", "9"),
    );
    expect(load).toHaveBeenLastCalledWith({ scope: null, afterSeq: 7 });
    expect(screen.queryByTestId("trace-gap-notice")).not.toBeInTheDocument();
  });
});
