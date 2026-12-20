import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ShellWorkbench from "../src/layout/ShellWorkbench";
import { createDesktopQueryClient } from "../src/store/queryClient";
import { INITIAL_WORKBENCH_STATE, useWorkbenchStore } from "../src/store/workbenchStore";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

beforeEach(() => {
  invokeMock.mockReset();
  useWorkbenchStore.setState({ ...INITIAL_WORKBENCH_STATE });
});

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("M1-06 views without a Tauri runtime", () => {
  it("renders honest offline states in every section without calling IPC", async () => {
    const client = createDesktopQueryClient();
    render(
      <QueryClientProvider client={client}>
        <ShellWorkbench />
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("overview-offline-banner")).toBeInTheDocument();
    expect(screen.getByTestId("overview-host-state-offline")).toHaveTextContent(
      "RENDERER_HOST_UNAVAILABLE",
    );
    expect(screen.getByTestId("overview-reach-sf")).toHaveTextContent("unknown");

    fireEvent.click(screen.getByRole("button", { name: /项目与流水线/ }));
    expect(await screen.findByTestId("projects-state-offline")).toHaveTextContent(
      "RENDERER_HOST_UNAVAILABLE",
    );

    fireEvent.click(screen.getByRole("button", { name: /会话与运行/ }));
    expect(await screen.findByTestId("sessions-state-offline")).toHaveTextContent(
      "RENDERER_HOST_UNAVAILABLE",
    );
    expect(screen.getByTestId("logs-state-offline")).toHaveTextContent("RENDERER_HOST_UNAVAILABLE");

    fireEvent.click(screen.getByRole("button", { name: /执行追踪/ }));
    expect(await screen.findByTestId("trace-list-state-offline")).toHaveTextContent(
      "RENDERER_HOST_UNAVAILABLE",
    );

    fireEvent.click(screen.getByRole("button", { name: /多 Bot 编排/ }));
    expect(await screen.findByTestId("bot-directory-state-offline")).toHaveTextContent(
      "RENDERER_HOST_UNAVAILABLE",
    );

    fireEvent.click(screen.getByRole("button", { name: /PA 委托对账/ }));
    expect(await screen.findByTestId("pa-brief-state-offline")).toHaveTextContent(
      "RENDERER_HOST_UNAVAILABLE",
    );

    fireEvent.click(screen.getByRole("button", { name: /环境体检/ }));
    expect(await screen.findByTestId("health-host-state-offline")).toHaveTextContent(
      "RENDERER_HOST_UNAVAILABLE",
    );
    expect(screen.getByTestId("health-dependency-sf")).toHaveTextContent("unknown");

    expect(invokeMock).not.toHaveBeenCalled();
  });
});
