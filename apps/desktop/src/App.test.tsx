import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { OFFLINE_SKELETON_STATUS, type DesktopSkeletonStatus } from "./ipc/skeleton";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

const mockedInvoke = vi.mocked(invoke);
const HOST_STATUS: DesktopSkeletonStatus = {
  ...OFFLINE_SKELETON_STATUS,
  trayConfigured: true,
  cspConfigured: true,
};

function enableTauriRuntime(): void {
  (window as unknown as { __TAURI_INTERNALS__?: Record<string, never> }).__TAURI_INTERNALS__ = {};
}

beforeEach(() => {
  mockedInvoke.mockReset();
});

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("Personal HQ M1-01 desktop skeleton", () => {
  it("renders three-column shell with honest offline unavailable states", async () => {
    render(<App />);

    expect(screen.getByTestId("hq-shell")).toBeInTheDocument();
    expect(screen.getByTestId("offline-banner")).toBeInTheDocument();
    expect(screen.getByTestId("sf-status")).toHaveTextContent("unavailable");
    expect(screen.getByTestId("pa-status")).toHaveTextContent("unavailable");
    expect(screen.getByTestId("transport-mode")).toHaveTextContent("unknown");
    expect(await screen.findByTestId("host-status")).toHaveTextContent("unavailable");
    expect(screen.getByTestId("csp-status")).toHaveTextContent("unknown");
    expect(screen.getByTestId("tray-status")).toHaveTextContent("unknown");
    expect(screen.getByRole("button", { name: "隐藏到托盘" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "退出" })).toBeDisabled();
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("switches active navigation section cleanly without external calls", async () => {
    render(<App />);

    const traceBtn = screen.getByRole("button", { name: /执行追踪/ });
    fireEvent.click(traceBtn);

    expect(traceBtn).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("heading", { name: /执行追踪（骨架占位）/ })).toBeInTheDocument();
    expect(await screen.findByTestId("host-status")).toHaveTextContent("unavailable");
  });

  it("keeps host controls disabled and unverified labels unknown when host reports false", async () => {
    enableTauriRuntime();
    mockedInvoke.mockResolvedValueOnce({
      ...OFFLINE_SKELETON_STATUS,
      trayConfigured: false,
      cspConfigured: false,
    });
    render(<App />);

    await waitFor(() =>
      expect(screen.getByTestId("host-status")).toHaveTextContent("tauri-ipc"),
    );
    expect(screen.getByTestId("csp-status")).toHaveTextContent("unknown");
    expect(screen.getByTestId("tray-status")).toHaveTextContent("unknown");
    expect(screen.getByRole("button", { name: "隐藏到托盘" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "退出" })).toBeEnabled();
  });

  it("shows configured labels without claiming runtime enforcement and dispatches IPC actions", async () => {
    enableTauriRuntime();
    mockedInvoke
      .mockResolvedValueOnce(HOST_STATUS)
      .mockResolvedValueOnce(undefined);
    render(<App />);

    await waitFor(() =>
      expect(screen.getByTestId("host-status")).toHaveTextContent("tauri-ipc"),
    );
    expect(screen.getByTestId("csp-status")).toHaveTextContent("已配置（运行时未验证）");
    expect(screen.getByTestId("tray-status")).toHaveTextContent("已注册（运行时未验证）");
    expect(screen.queryByText(/strict-self-only/)).not.toBeInTheDocument();

    const hideButton = screen.getByRole("button", { name: "隐藏到托盘" });
    const quitButton = screen.getByRole("button", { name: "退出" });
    expect(hideButton).toBeEnabled();
    expect(quitButton).toBeEnabled();

    fireEvent.click(hideButton);
    await waitFor(() =>
      expect(mockedInvoke).toHaveBeenLastCalledWith("desktop_window_hide"),
    );
    fireEvent.click(quitButton);
    await waitFor(() => expect(mockedInvoke).toHaveBeenLastCalledWith("desktop_app_quit"));
  });

  it("derives tray and CSP display independently from host status fields", async () => {
    enableTauriRuntime();
    mockedInvoke.mockResolvedValueOnce({
      ...OFFLINE_SKELETON_STATUS,
      trayConfigured: false,
      cspConfigured: true,
    });
    render(<App />);

    await waitFor(() =>
      expect(screen.getByTestId("host-status")).toHaveTextContent("tauri-ipc"),
    );
    expect(screen.getByTestId("csp-status")).toHaveTextContent("已配置（运行时未验证）");
    expect(screen.getByTestId("tray-status")).toHaveTextContent("unknown");
    expect(screen.getByRole("button", { name: "隐藏到托盘" })).toBeDisabled();
  });
});
