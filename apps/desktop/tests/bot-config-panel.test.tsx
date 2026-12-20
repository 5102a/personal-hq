import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contractFixture from "../src/ipc/botConfigContract.json";
import type { BotCatalogDto } from "../src/ipc";
import { createDesktopQueryClient } from "../src/store/queryClient";
import { INITIAL_WORKBENCH_STATE, useWorkbenchStore } from "../src/store/workbenchStore";
import { BotConfigPanel } from "../src/views/BotConfigPanel";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

const CATALOG = (contractFixture as unknown as { catalog: BotCatalogDto }).catalog;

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

function cloneCatalog(): BotCatalogDto {
  return JSON.parse(JSON.stringify(CATALOG)) as BotCatalogDto;
}

function enableTauriRuntime(): void {
  (window as unknown as { __TAURI_INTERNALS__?: Record<string, never> }).__TAURI_INTERNALS__ = {};
}

function installHost(catalog: BotCatalogDto = CATALOG, failWith?: unknown): void {
  invokeMock.mockImplementation((command: string) => {
    if (command === "desktop_get_status") {
      return Promise.resolve(HOST_STATUS);
    }
    if (command === "sf_bot_catalog") {
      return failWith !== undefined ? Promise.reject(failWith) : Promise.resolve(catalog);
    }
    return Promise.reject(new Error(`unexpected command: ${command}`));
  });
}

function renderPanel(factoryId: string | null = "factory-synthetic") {
  const client = createDesktopQueryClient();
  return render(
    <QueryClientProvider client={client}>
      <BotConfigPanel factoryId={factoryId} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  invokeMock.mockReset();
  useWorkbenchStore.setState({ ...INITIAL_WORKBENCH_STATE });
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("BotConfigPanel", () => {
  it("renders role cards, compile preview, diff and a read-only receipt from sf_bot_catalog only", async () => {
    enableTauriRuntime();
    installHost();
    const { container } = renderPanel();

    expect(await screen.findByTestId("bot-config-content")).toBeInTheDocument();
    await screen.findByTestId("bot-draft-model-override");
    expect(screen.getByTestId("bot-role-card-planner")).toHaveTextContent("planner");
    expect(screen.getByTestId("bot-role-health-planner")).toHaveTextContent("healthy");
    expect(screen.getByTestId("bot-inheritance-chain")).toHaveTextContent(
      "factory:factory-synthetic:roles.planner",
    );
    expect(screen.getByTestId("bot-inheritance-chain")).toHaveTextContent(
      "pipeline:pipeline-alpha:roleOverrides.planner",
    );
    expect(screen.getByTestId("bot-inheritance-chain")).toHaveTextContent(
      "project:project-alpha:defaults",
    );
    expect(screen.getByTestId("bot-compile-row-capabilities.toolsDeny")).toHaveTextContent(
      "edit",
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

    const text = container.textContent ?? "";
    expect(text).not.toContain("sk-");
    expect(text).not.toContain("Bearer ");
    expect(text).not.toContain("C:\\Users");

    const commands = invokeMock.mock.calls.map((call) => call[0] as string);
    expect(commands).toContain("desktop_get_status");
    expect(commands).toContain("sf_bot_catalog");
    expect(commands.every((command) => command === "desktop_get_status" || command === "sf_bot_catalog")).toBe(
      true,
    );
    const catalogCall = invokeMock.mock.calls.find((call) => call[0] === "sf_bot_catalog");
    expect(catalogCall?.[1]).toEqual({ factoryId: "factory-synthetic" });
  });

  it("blocks permission widening, requires model-switch acknowledgment and dedupes audit events", async () => {
    enableTauriRuntime();
    installHost();
    renderPanel();
    await screen.findByTestId("bot-config-content");
    const toolsDeny = await screen.findByTestId("bot-draft-cap-toolsDeny");
    fireEvent.change(toolsDeny, { target: { value: "edit" } });
    expect(screen.getByTestId("bot-blocker-PERMISSION_BOUNDARY_WIDENED")).toBeInTheDocument();
    expect(screen.getByTestId("bot-preview-allowed")).toHaveTextContent("false");
    expect(screen.getByTestId("bot-preview-error-codes")).toHaveTextContent(
      "PERMISSION_BOUNDARY_WIDENED",
    );
    const diffRow = screen.getByTestId("bot-diff-row-capabilities.toolsDeny");
    expect(diffRow).toHaveAttribute("data-diff-kind", "changed");
    expect(diffRow).toHaveTextContent("shell_write");

    // Recording the same preview twice must not append a duplicate audit event.
    const record = screen.getByTestId("bot-record-preview-button");
    fireEvent.click(record);
    fireEvent.click(record);
    expect(screen.getByTestId("bot-audit-count")).toHaveTextContent("内存审计事件：1");
    expect(screen.getAllByTestId(/bot-audit-event-/)).toHaveLength(1);

    fireEvent.change(toolsDeny, { target: { value: "edit\nshell_write" } });
    expect(screen.queryByTestId("bot-blocker-PERMISSION_BOUNDARY_WIDENED")).not.toBeInTheDocument();
    expect(screen.getByTestId("bot-blockers-empty")).toBeInTheDocument();
    expect(screen.getByTestId("bot-diff-empty")).toBeInTheDocument();
    fireEvent.click(record);
    expect(screen.getByTestId("bot-audit-count")).toHaveTextContent("内存审计事件：2");

    fireEvent.change(screen.getByTestId("bot-draft-primary-provider"), {
      target: { value: "mock-local" },
    });
    expect(screen.getByTestId("bot-blocker-SILENT_MODEL_SWITCH")).toBeInTheDocument();
    expect(screen.getByTestId("bot-preview-allowed")).toHaveTextContent("false");
    expect(screen.getByTestId("bot-diff-row-primary.provider")).toHaveAttribute(
      "data-diff-kind",
      "changed",
    );

    fireEvent.click(screen.getByTestId("bot-draft-allow-model-switch"));
    expect(screen.getByTestId("bot-blocker-MODEL_SWITCH_REASON_REQUIRED")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("bot-draft-reason"), {
      target: { value: "synthetic failover drill" },
    });
    expect(screen.queryByTestId("bot-blocker-MODEL_SWITCH_REASON_REQUIRED")).not.toBeInTheDocument();
    expect(screen.getByTestId("bot-warning-MODEL_SWITCH_ACKNOWLEDGED")).toBeInTheDocument();
    expect(screen.getByTestId("bot-blockers-empty")).toBeInTheDocument();
    expect(screen.getByTestId("bot-preview-allowed")).toHaveTextContent("true");
    expect(screen.getByTestId("bot-preview-model-switch")).toHaveTextContent("true");
    expect(screen.getByTestId("bot-diff-row-primary.provider")).toHaveTextContent("local-agy");
    expect(screen.getByTestId("bot-diff-row-primary.provider")).toHaveTextContent("mock-local");

    fireEvent.click(record);
    fireEvent.click(record);
    expect(screen.getByTestId("bot-audit-count")).toHaveTextContent("内存审计事件：3");
  });

  it("blocks credential values without echoing the secret into the DOM", async () => {
    enableTauriRuntime();
    installHost();
    renderPanel();
    await screen.findByTestId("bot-config-content");
    const modelOverride = await screen.findByTestId("bot-draft-model-override");

    const secret = "sk-synthetic-1234";
    fireEvent.change(modelOverride, {
      target: { value: secret },
    });
    expect(screen.getByTestId("bot-blocker-CREDENTIAL_VALUE_FORBIDDEN")).toBeInTheDocument();
    expect(screen.getByTestId("bot-blockers")).not.toHaveTextContent(secret);
    expect(screen.getByTestId("bot-diff-preview")).not.toHaveTextContent(secret);
    expect(screen.getByTestId("bot-preview-receipt")).not.toHaveTextContent(secret);
    expect(screen.getByTestId("bot-preview-allowed")).toHaveTextContent("false");
    expect(screen.getByTestId("bot-preview-writes")).toHaveTextContent("false");
  });

  it("blocks clearing an inherited allow-list textarea", async () => {
    enableTauriRuntime();
    installHost();
    renderPanel();
    await screen.findByTestId("bot-config-content");
    const toolsAllow = await screen.findByTestId("bot-draft-cap-toolsAllow");
    expect(toolsAllow).toHaveValue("read_file");

    fireEvent.change(toolsAllow, { target: { value: "" } });
    expect(screen.getByTestId("bot-blocker-PERMISSION_BOUNDARY_WIDENED")).toBeInTheDocument();
    expect(screen.getByTestId("bot-preview-allowed")).toHaveTextContent("false");
    expect(screen.getByTestId("bot-preview-error-codes")).toHaveTextContent(
      "PERMISSION_BOUNDARY_WIDENED",
    );
  });

  it("does not echo effort credentials from any draft input into blockers or receipt", async () => {
    enableTauriRuntime();
    installHost();
    renderPanel();
    await screen.findByTestId("bot-config-content");
    const secret = "sk-synthetic-1234";
    const assertNoEcho = (): void => {
      expect(screen.getByTestId("bot-blocker-CREDENTIAL_VALUE_FORBIDDEN")).toBeInTheDocument();
      expect(screen.getByTestId("bot-blocker-INVALID_REASONING_EFFORT")).toBeInTheDocument();
      expect(screen.getByTestId("bot-blockers")).not.toHaveTextContent(secret);
      expect(screen.getByTestId("bot-diff-preview")).not.toHaveTextContent(secret);
      expect(screen.getByTestId("bot-preview-receipt")).not.toHaveTextContent(secret);
      expect(screen.getByTestId("bot-preview-allowed")).toHaveTextContent("false");
    };

    const primaryEffort = await screen.findByTestId("bot-draft-primary-effort");
    fireEvent.change(primaryEffort, { target: { value: secret } });
    assertNoEcho();
    fireEvent.change(primaryEffort, { target: { value: "high" } });
    expect(screen.getByTestId("bot-blockers-empty")).toBeInTheDocument();

    const effortOverride = screen.getByTestId("bot-draft-effort-override");
    fireEvent.change(effortOverride, { target: { value: secret } });
    assertNoEcho();
    fireEvent.change(effortOverride, { target: { value: "" } });
    expect(screen.getByTestId("bot-blockers-empty")).toBeInTheDocument();

    const fallback = screen.getByTestId("bot-draft-fallback");
    fireEvent.change(fallback, { target: { value: `mock-local||${secret}` } });
    assertNoEcho();
  });

  it("shows the WorkOrder layer as unknown while surfacing summary risk", async () => {
    enableTauriRuntime();
    installHost();
    renderPanel();
    await screen.findByTestId("bot-config-content");

    const workOrderSelect = screen.getByTestId("bot-config-workorder-select");
    expect(workOrderSelect).toHaveTextContent("detailAvailable=false");
    fireEvent.change(workOrderSelect, { target: { value: "wo-1" } });

    await waitFor(() =>
      expect(screen.getByTestId("bot-inheritance-chain")).toHaveTextContent(
        "workOrder:wo-1:summary-only (detail unavailable)",
      ),
    );
    expect(screen.getByTestId("bot-compile-gaps")).toHaveTextContent(
      "work-order-scope-unavailable",
    );
    expect(screen.getByTestId("bot-compile-row-riskLevel")).toHaveTextContent(
      "workOrder:wo-1:summary.riskLevel",
    );
    expect(screen.getByTestId("bot-warning-WORK_ORDER_BASELINE_UNKNOWN")).toBeInTheDocument();
    expect(screen.getByTestId("bot-preview-allowed")).toHaveTextContent("true");
    expect(screen.getByTestId("bot-diff-empty")).toBeInTheDocument();
  });

  it("resets the draft and audit trail when switching project scope", async () => {
    const catalog = cloneCatalog();
    catalog.projects = [
      ...catalog.projects,
      {
        id: "project-beta",
        name: "Project Beta",
        defaultPipeline: "pipeline-alpha",
        riskLevel: "red",
        forbiddenPaths: ["secrets/**"],
        allowedPaths: ["docs/**"],
        capabilities: {
          toolsAllow: ["read_file"],
          toolsDeny: ["shell_write", "network"],
          mcpAllow: null,
          mcpDeny: ["acp"],
          skills: ["workorder-authoring"],
          readDirs: ["docs/**"],
          writeDirs: null,
          denyDirs: [".env*"],
        },
      },
    ];
    enableTauriRuntime();
    installHost(catalog);
    renderPanel();
    await screen.findByTestId("bot-config-content");
    await screen.findByTestId("bot-draft-model-override");

    fireEvent.change(screen.getByTestId("bot-draft-model-override"), {
      target: { value: "model-beta" },
    });
    fireEvent.click(screen.getByTestId("bot-record-preview-button"));
    expect(screen.getByTestId("bot-audit-count")).toHaveTextContent("内存审计事件：1");
    expect(screen.getByTestId("bot-diff-row-fallback[0].model")).toBeInTheDocument();

    fireEvent.change(screen.getByTestId("bot-config-project-select"), {
      target: { value: "project-beta" },
    });
    await waitFor(() =>
      expect(screen.getByTestId("bot-compile-row-forbiddenPaths")).toHaveTextContent(
        "secrets/**",
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId("bot-draft-model-override")).toHaveValue(""),
    );
    expect(screen.getByTestId("bot-diff-empty")).toBeInTheDocument();
    expect(screen.getByTestId("bot-audit-empty")).toBeInTheDocument();
    expect(screen.getByTestId("bot-audit-count")).toHaveTextContent("内存审计事件：0");
    expect(screen.getByTestId("bot-compile-row-capabilities.toolsDeny")).toHaveTextContent(
      "network",
    );
    expect(screen.queryByText("model-beta")).not.toBeInTheDocument();
  });

  it("surfaces registered BOT_CONFIG error codes from sf_bot_catalog", async () => {
    enableTauriRuntime();
    installHost(CATALOG, { code: "BOT_CONFIG_NOT_FOUND" });
    renderPanel();
    expect(await screen.findByTestId("bot-config-state-code")).toHaveTextContent(
      "BOT_CONFIG_NOT_FOUND",
    );
    expect(screen.queryByTestId("bot-config-content")).not.toBeInTheDocument();
    const commands = invokeMock.mock.calls.map((call) => call[0] as string);
    expect(commands.every((command) => command === "desktop_get_status" || command === "sf_bot_catalog")).toBe(
      true,
    );
  });

  it("reports offline without issuing any IPC when the Tauri runtime is absent", async () => {
    renderPanel();
    expect(await screen.findByTestId("bot-config-state-offline")).toHaveTextContent(
      "RENDERER_HOST_UNAVAILABLE",
    );
    expect(invokeMock).not.toHaveBeenCalled();
  });
});
