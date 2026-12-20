import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeIpcError, hostUnavailableView, presentIpcError } from "../src/ipc";
import contractFixture from "../src/ipc/botConfigContract.json";
import { createDesktopQueryClient } from "../src/store/queryClient";
import { INITIAL_WORKBENCH_STATE, useWorkbenchStore } from "../src/store/workbenchStore";
import BotDirectorySection, { BotDirectoryView } from "../src/views/BotDirectoryView";
import { ViewSourcesProvider } from "../src/views/data/ViewSourcesProvider";
import type { ViewSources } from "../src/views/data/sources";
import { createFixtureViewSources, makeBot } from "./fixtures/viewFixtures";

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

const CATALOG = (contractFixture as unknown as { catalog: unknown }).catalog;

function installHost(): void {
  invokeMock.mockImplementation((command: string) => {
    if (command === "desktop_get_status") {
      return Promise.resolve(HOST_STATUS);
    }
    if (command === "sf_bot_catalog") {
      return Promise.resolve(CATALOG);
    }
    return Promise.reject(new Error(`unexpected command: ${command}`));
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

describe("BotDirectoryView", () => {
  it("renders bots with unknown defaults and plain text", () => {
    const { container } = render(
      <BotDirectoryView
        state={{
          status: "ok",
          data: [
            { ...makeBot("bot-1"), role: "<img src=x onerror=alert(1)>" },
            { ...makeBot("bot-2"), model: "gpt-6.3-astra", status: null },
          ],
        }}
      />,
    );

    const row = screen.getByTestId("bot-row-bot-1");
    expect(row).toHaveTextContent("<img src=x onerror=alert(1)>");
    expect(row).toHaveTextContent("unknown");
    expect(screen.getByTestId("bot-row-bot-2")).toHaveTextContent("gpt-6.3-astra");
    expect(container.querySelector("img")).toBeNull();
  });

  it("renders empty, loading, offline, unavailable and error states", () => {
    const { rerender } = render(<BotDirectoryView state={{ status: "ok", data: [] }} />);
    expect(screen.getByTestId("bot-directory-empty")).toHaveTextContent("SF Bot 目录为空");

    rerender(<BotDirectoryView state={{ status: "loading" }} />);
    expect(screen.getByTestId("bot-directory-state-loading")).toHaveTextContent("加载中");

    rerender(
      <BotDirectoryView
        state={{ status: "offline", presentation: presentIpcError(hostUnavailableView()) }}
      />,
    );
    expect(screen.getByTestId("bot-directory-state-offline")).toHaveTextContent(
      "RENDERER_HOST_UNAVAILABLE",
    );

    rerender(
      <BotDirectoryView
        state={{ status: "unavailable", reason: "SF Bot 目录只读代理尚未注册，unavailable" }}
      />,
    );
    expect(screen.getByTestId("bot-directory-state-unavailable")).toHaveTextContent(
      "SF Bot 目录只读代理尚未注册",
    );

    const onRetry = vi.fn();
    rerender(
      <BotDirectoryView
        state={{ status: "error", presentation: describeIpcError({ code: "SF_UNAVAILABLE" }) }}
        onRetry={onRetry}
      />,
    );
    expect(screen.getByTestId("bot-directory-state-code")).toHaveTextContent("SF_UNAVAILABLE");
    expect(screen.getByTestId("bot-directory-state-error")).toHaveTextContent("SF 守护进程未运行");
  });
});

describe("BotDirectorySection with fixture source", () => {
  it("loads the injected SF bot list", async () => {
    enableTauriRuntime();
    installHost();
    const sources = createFixtureViewSources({
      bots: {
        available: true,
        unavailableReason: "",
        list: async () => [makeBot("bot-alpha")],
      },
    });
    renderWithSources(<BotDirectorySection />, sources);

    const row = await screen.findByTestId("bot-row-bot-alpha");
    expect(row).toHaveTextContent("implementer");
    expect(row).toHaveTextContent("unknown");
  });

  it("surfaces a fixture error through the registered error contract", async () => {
    enableTauriRuntime();
    installHost();
    const sources = createFixtureViewSources({
      bots: {
        available: true,
        unavailableReason: "",
        list: async () => Promise.reject({ code: "SF_UNAVAILABLE" }),
      },
    });
    renderWithSources(<BotDirectorySection />, sources);

    expect(await screen.findByTestId("bot-directory-state-code")).toHaveTextContent("SF_UNAVAILABLE");
  });

  it("shows unavailable when the production default source is used", async () => {
    enableTauriRuntime();
    installHost();
    const client = createDesktopQueryClient();
    render(
      <QueryClientProvider client={client}>
        <BotDirectorySection />
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId("bot-directory-state-unavailable")).toHaveTextContent(
        "SF Bot 目录只读代理尚未注册",
      ),
    );
    expect(screen.queryByTestId("bot-directory-table")).not.toBeInTheDocument();
  });
});
