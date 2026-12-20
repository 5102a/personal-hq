import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contractFixture from "../../../src/ipc/botConfigContract.json";
import { createDesktopQueryClient } from "../../../src/store/queryClient";
import {
  INITIAL_WORKBENCH_STATE,
  useWorkbenchStore,
} from "../../../src/store/workbenchStore";
import BotConfigPanel from "../../../src/views/BotConfigPanel";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

const HOST_STATUS = {
  appName: "Personal HQ",
  version: "0.1.0",
  stage: "m2-03",
  transportMode: "aether-hub",
  sfStatus: "ok",
  paStatus: "ok",
  adHubStatus: "ok",
  routingObserverStatus: "unavailable",
  trayConfigured: true,
  cspConfigured: true,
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
    if (command === "desktop_get_status") {
      return Promise.resolve(HOST_STATUS);
    }
    if (command === "sf_bot_catalog") {
      return Promise.resolve(
        (contractFixture as unknown as { catalog: unknown }).catalog,
      );
    }
    return Promise.reject(new Error(`unexpected command: ${command}`));
  });
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("bot configuration preview", () => {
  it("compiles the catalog into a read-only preview with a zero-write receipt", async () => {
    const { container } = render(
      <QueryClientProvider client={createDesktopQueryClient()}>
        <BotConfigPanel factoryId="factory-synthetic" />
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("bot-config-content")).toBeInTheDocument();
    await screen.findByTestId("bot-draft-model-override");
    expect(screen.getByTestId("bot-role-card-planner")).toHaveTextContent("planner");
    expect(screen.getByTestId("bot-role-health-planner")).toHaveTextContent("healthy");
    expect(screen.getByTestId("bot-inheritance-chain")).toHaveTextContent(
      "factory:factory-synthetic:roles.planner",
    );
    expect(screen.getByTestId("bot-compile-row-capabilities.toolsDeny")).toHaveTextContent(
      "shell_write",
    );
    expect(screen.getByTestId("bot-compile-gaps")).toHaveTextContent(
      "work-order-detail-unavailable",
    );
    expect(screen.getByTestId("bot-blockers-empty")).toBeInTheDocument();
    expect(screen.getByTestId("bot-diff-empty")).toBeInTheDocument();
    expect(screen.getByTestId("bot-preview-allowed")).toHaveTextContent("true");
    expect(screen.getByTestId("bot-preview-writes")).toHaveTextContent("false");
    expect(screen.getByTestId("bot-preview-digest").textContent).toMatch(/^[0-9a-f]{64}$/);
    expect(screen.getByTestId("bot-audit-empty")).toBeInTheDocument();
    expect(container.textContent ?? "").not.toContain("sk-synthetic");

    const commands = invokeMock.mock.calls.map((call) => call[0] as string);
    expect(commands).toContain("desktop_get_status");
    expect(commands).toContain("sf_bot_catalog");
    expect(
      commands.every(
        (command) => command === "desktop_get_status" || command === "sf_bot_catalog",
      ),
    ).toBe(true);
    const catalogCall = invokeMock.mock.calls.find((call) => call[0] === "sf_bot_catalog");
    expect(catalogCall?.[1]).toEqual({ factoryId: "factory-synthetic" });
  });
});
