import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { hostUnavailableView, presentIpcError, describeIpcError } from "../src/ipc";
import { VirtualizedLogsView } from "../src/views/VirtualizedLogsView";
import { makeLogLines, makeStreamGap } from "./fixtures/viewFixtures";

describe("VirtualizedLogsView", () => {
  it("virtualizes 50k log lines without mounting all rows", () => {
    const lines = makeLogLines(50_000);
    const started = performance.now();
    const { container } = render(
      <VirtualizedLogsView
        sessionId="sess-50k"
        state={{
          status: "ok",
          data: { lines, gap: null, nextAfterSeq: 50_000, complete: true },
        }}
        onResume={() => undefined}
      />,
    );
    const renderMs = performance.now() - started;

    const rows = container.querySelectorAll('[data-testid="virtual-log-row"]');
    const list = screen.getByTestId("virtual-log-list");
    const metrics = {
      totalLines: lines.length,
      renderedRows: rows.length,
      renderMs: Number(renderMs.toFixed(2)),
      windowStart: Number(list.getAttribute("data-window-start")),
      windowEnd: Number(list.getAttribute("data-window-end")),
    };
    console.info(`[M1-06] 50k virtualization: ${JSON.stringify(metrics)}`);

    expect(screen.getByTestId("logs-total-count")).toHaveTextContent("50000");
    expect(list).toHaveAttribute("data-total-count", "50000");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThanOrEqual(32);
    expect(rows.length).toBeLessThan(lines.length / 1000);
    expect(metrics.renderMs).toBeLessThan(2_000);

    list.scrollTop = 500_000;
    fireEvent.scroll(list);
    const scrolledRows = container.querySelectorAll('[data-testid="virtual-log-row"]');
    expect(scrolledRows.length).toBeLessThanOrEqual(32);
    const firstSeq = Number(scrolledRows[0]?.getAttribute("data-seq"));
    expect(firstSeq).toBeGreaterThan(24_000);
  });

  it("shows a stream_gap notice and resumes from resumeAfterSeq", () => {
    const onResume = vi.fn();
    render(
      <VirtualizedLogsView
        sessionId="sess-1"
        state={{
          status: "ok",
          data: {
            lines: [{ seq: 200, stream: "stdout", text: "after gap", at: null }],
            gap: makeStreamGap(),
            nextAfterSeq: 200,
            complete: false,
          },
        }}
        onResume={onResume}
      />,
    );

    const gap = screen.getByTestId("logs-gap-notice");
    expect(gap).toHaveTextContent("stream_gap");
    expect(gap).toHaveTextContent("fromSeq=100");
    expect(gap).toHaveTextContent("toSeq=199");
    expect(gap).toHaveTextContent("lastContinuousSeq=99");
    expect(gap).toHaveTextContent("observedSeq=250");
    expect(gap).toHaveTextContent("resumeAfterSeq=99");
    expect(gap).toHaveTextContent("unknown");

    fireEvent.click(screen.getByTestId("logs-resume"));
    expect(onResume).toHaveBeenCalledWith(99);
  });

  it("reports unknown gap bounds honestly when resumeAfterSeq is absent", () => {
    render(
      <VirtualizedLogsView
        sessionId="sess-1"
        state={{
          status: "ok",
          data: {
            lines: [],
            gap: makeStreamGap({ fromSeq: null, toSeq: null, lastContinuousSeq: null, observedSeq: null, resumeAfterSeq: null }),
            nextAfterSeq: null,
            complete: false,
          },
        }}
        onResume={() => undefined}
      />,
    );

    expect(screen.queryByTestId("logs-resume")).not.toBeInTheDocument();
    expect(screen.getByTestId("logs-gap-notice")).toHaveTextContent("resumeAfterSeq=unknown");
    expect(screen.getByTestId("logs-empty")).toHaveTextContent("unknown");
  });

  it("offers a next-cursor resume when the stream is incomplete without a gap", () => {
    const onResume = vi.fn();
    render(
      <VirtualizedLogsView
        sessionId="sess-1"
        state={{
          status: "ok",
          data: {
            lines: [{ seq: 1, stream: "stdout", text: "first", at: null }],
            gap: null,
            nextAfterSeq: 50,
            complete: false,
          },
        }}
        onResume={onResume}
      />,
    );

    fireEvent.click(screen.getByTestId("logs-load-more"));
    expect(onResume).toHaveBeenCalledWith(50);
  });

  it("renders honest empty, loading, offline, unavailable and error states", () => {
    const { rerender } = render(
      <VirtualizedLogsView
        sessionId="sess-1"
        state={{ status: "ok", data: { lines: [], gap: null, nextAfterSeq: null, complete: true } }}
      />,
    );
    expect(screen.getByTestId("logs-empty")).toHaveTextContent("暂无日志输出");
    expect(screen.queryByTestId("virtual-log-list")).not.toBeInTheDocument();

    rerender(<VirtualizedLogsView sessionId="sess-1" state={{ status: "loading" }} />);
    expect(screen.getByTestId("logs-state-loading")).toHaveTextContent("加载中");

    rerender(
      <VirtualizedLogsView
        sessionId="sess-1"
        state={{ status: "offline", presentation: presentIpcError(hostUnavailableView()) }}
      />,
    );
    expect(screen.getByTestId("logs-state-offline")).toHaveTextContent("RENDERER_HOST_UNAVAILABLE");

    rerender(
      <VirtualizedLogsView
        sessionId="sess-1"
        state={{ status: "unavailable", reason: "SF 日志代理尚未注册，unavailable" }}
      />,
    );
    expect(screen.getByTestId("logs-state-unavailable")).toHaveTextContent("SF 日志代理尚未注册");

    const onRetry = vi.fn();
    rerender(
      <VirtualizedLogsView
        sessionId="sess-1"
        state={{ status: "error", presentation: describeIpcError({ code: "PA_RUNTIME_INCOMPATIBLE" }) }}
        onRetry={onRetry}
      />,
    );
    expect(screen.getByTestId("logs-state-code")).toHaveTextContent("PA_RUNTIME_INCOMPATIBLE");
    fireEvent.click(screen.getByTestId("logs-state-retry"));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("renders untrusted log text as plain text", () => {
    const { container } = render(
      <VirtualizedLogsView
        sessionId="sess-1"
        state={{
          status: "ok",
          data: {
            lines: [{ seq: 1, stream: "stdout", text: "<img src=x onerror=alert(1)>", at: null }],
            gap: null,
            nextAfterSeq: 1,
            complete: true,
          },
        }}
      />,
    );

    const rows = screen.getAllByTestId("virtual-log-row");
    expect(rows[0]).toHaveTextContent("<img src=x onerror=alert(1)>");
    expect(container.querySelector("img")).toBeNull();
  });
});

describe("VirtualizedLogsView scroll updates", () => {
  it("keeps the mounted row count bounded after scrolling", async () => {
    const { container } = render(
      <VirtualizedLogsView
        sessionId="sess-1"
        state={{
          status: "ok",
          data: { lines: makeLogLines(50_000), gap: null, nextAfterSeq: 50_000, complete: true },
        }}
      />,
    );
    const list = screen.getByTestId("virtual-log-list");
    list.scrollTop = 900_000;
    fireEvent.scroll(list);
    await waitFor(() => {
      const rows = container.querySelectorAll('[data-testid="virtual-log-row"]');
      expect(rows.length).toBeLessThanOrEqual(32);
    });
  });
});
