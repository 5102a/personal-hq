import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ShellWorkbench from "../../../src/layout/ShellWorkbench";
import { createDesktopQueryClient } from "../../../src/store/queryClient";
import {
  INITIAL_WORKBENCH_STATE,
  useWorkbenchStore,
} from "../../../src/store/workbenchStore";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

beforeEach(() => {
  invokeMock.mockReset();
  useWorkbenchStore.setState({ ...INITIAL_WORKBENCH_STATE });
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("startup fail-closed without the Tauri runtime", () => {
  it("shows offline/unknown states and never fabricates host data or calls IPC", async () => {
    render(
      <QueryClientProvider client={createDesktopQueryClient()}>
        <ShellWorkbench />
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("overview-offline-banner")).toHaveTextContent(
      "只读离线模式",
    );
    expect(screen.getByTestId("host-status")).toHaveTextContent("unavailable");
    expect(screen.getByTestId("overview-host-state-offline")).toHaveTextContent(
      "RENDERER_HOST_UNAVAILABLE",
    );
    expect(screen.queryByTestId("overview-host-facts")).not.toBeInTheDocument();
    expect(invokeMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /环境体检/ }));
    await screen.findByTestId("health-check-view");
    expect(screen.getByTestId("health-host-state-offline")).toHaveTextContent(
      "RENDERER_HOST_UNAVAILABLE",
    );
    expect(screen.queryByTestId("health-host-facts")).not.toBeInTheDocument();
    expect(screen.queryByTestId("health-db-facts")).not.toBeInTheDocument();
    expect(invokeMock).not.toHaveBeenCalled();
  });
});
