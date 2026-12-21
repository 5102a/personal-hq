import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  IPC_COMMAND_NAMES,
  MUTATION_IPC_COMMANDS,
  describeIpcError,
  hostUnavailableView,
  presentIpcError,
  type PaDeliveryAcceptanceDto,
} from "../src/ipc";
import { NAV_SECTIONS } from "../src/layout/navSections";
import { createDesktopQueryClient } from "../src/store/queryClient";
import { INITIAL_WORKBENCH_STATE, useWorkbenchStore } from "../src/store/workbenchStore";
import DeliveryAcceptanceSection, {
  DeliveryAcceptanceView,
} from "../src/views/DeliveryAcceptanceView";
import {
  HOST_STATUS,
  PA_ACCEPTANCE_REWORK,
  PA_DELIVERY_ACCEPTANCE,
} from "./fixtures/viewFixtures";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

const LIB_RS = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "src-tauri",
  "src",
  "lib.rs",
);
const PA_CLIENT_RS = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "src-tauri",
  "src",
  "pa_client.rs",
);

function enableTauriRuntime(): void {
  (window as unknown as { __TAURI_INTERNALS__?: Record<string, never> }).__TAURI_INTERNALS__ = {};
}

function installHost(
  acceptance: unknown | (() => unknown) = PA_DELIVERY_ACCEPTANCE,
): void {
  invokeMock.mockImplementation((command: string) => {
    switch (command) {
      case "desktop_get_status":
        return Promise.resolve(HOST_STATUS);
      case "pa_delivery_acceptance":
        return Promise.resolve(typeof acceptance === "function" ? acceptance() : acceptance);
      case "pa_acceptance_rework":
        return Promise.resolve(PA_ACCEPTANCE_REWORK);
      default:
        return Promise.reject(new Error(`unexpected command: ${command}`));
    }
  });
}

beforeEach(() => {
  invokeMock.mockReset();
  useWorkbenchStore.setState({ ...INITIAL_WORKBENCH_STATE });
});

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("DeliveryAcceptanceView", () => {
  it("renders the P0 F1 synthetic scenario with fixed labels and rejection details", () => {
    render(<DeliveryAcceptanceView state={{ status: "ok", data: PA_DELIVERY_ACCEPTANCE }} />);

    expect(screen.getByTestId("pa-delivery-acceptance-origin")).toHaveTextContent("合成数据");
    expect(screen.getByTestId("pa-delivery-acceptance-count-deliverables")).toHaveTextContent("3");
    expect(screen.getByTestId("pa-delivery-acceptance-count-passed")).toHaveTextContent("1");
    expect(screen.getByTestId("pa-delivery-acceptance-count-rejected")).toHaveTextContent("1");
    expect(screen.getByTestId("pa-delivery-acceptance-count-pending")).toHaveTextContent("1");

    const qualified = screen.getByTestId("pa-delivery-acceptance-item-qualified-delivery");
    expect(qualified).toHaveTextContent("合格交付");
    expect(screen.getByTestId("pa-delivery-acceptance-verdict-qualified-delivery")).toHaveTextContent(
      "通过",
    );
    const qualifiedArtifact = screen.getByTestId(
      "pa-delivery-acceptance-artifact-qualified-delivery",
    );
    expect(qualifiedArtifact).toHaveTextContent("已核实可达（只读定位，未在外部程序中打开）");
    expect(qualifiedArtifact).toHaveTextContent("read_only_locator");
    expect(qualifiedArtifact).not.toHaveTextContent("可打开");
    expect(qualifiedArtifact).toHaveTextContent("不读取也不展示成果内容，不启动外部程序");

    const halfFixed = screen.getByTestId("pa-delivery-acceptance-item-half-fixed-checks-pass");
    expect(halfFixed).toHaveTextContent("只修了一半但常规检查通过");
    expect(
      screen.getByTestId("pa-delivery-acceptance-verdict-half-fixed-checks-pass"),
    ).toHaveTextContent("退回缺项（未通过）");
    const missing = screen.getByTestId("pa-delivery-acceptance-missing-half-fixed-checks-pass");
    expect(missing).toHaveTextContent("串流等待新版 SDK 条件可见");
    expect(missing).toHaveTextContent("缺项：恢复条件未记录");
    expect(
      screen.getByTestId("pa-delivery-acceptance-criterion-half-fixed-checks-pass-crit-stream"),
    ).toHaveTextContent("未通过");

    const screenshot = screen.getByTestId("pa-delivery-acceptance-item-screenshot-only");
    expect(screenshot).toHaveTextContent("仅有截图");
    expect(
      screen.getByTestId("pa-delivery-acceptance-verdict-screenshot-only"),
    ).toHaveTextContent("待验证");
    expect(
      screen.getByTestId("pa-delivery-acceptance-screenshot-screenshot-only"),
    ).toHaveTextContent("仅有截图，不能替代真实运行验证");
    expect(
      screen.getByTestId("pa-delivery-acceptance-criterion-screenshot-only-real_device"),
    ).toHaveTextContent("截图");
    expect(screenshot).not.toHaveTextContent("通过");
    const screenshotArtifact = screen.getByTestId("pa-delivery-acceptance-artifact-screenshot-only");
    expect(screenshotArtifact).toHaveTextContent("不可用（未核实可达）");
    expect(screenshotArtifact).toHaveTextContent("合成定位未落盘，不能冒充真实可读成果");
    expect(screenshotArtifact).not.toHaveTextContent("可打开");
  });

  it("keeps technical conclusion and owner aesthetic judgment visibly separated", () => {
    render(<DeliveryAcceptanceView state={{ status: "ok", data: PA_DELIVERY_ACCEPTANCE }} />);

    for (const id of ["qualified-delivery", "half-fixed-checks-pass", "screenshot-only"]) {
      expect(screen.getByTestId(`pa-delivery-acceptance-technical-${id}`)).toHaveTextContent(
        "技术结论（独立于本人审美判断）",
      );
      expect(screen.getByTestId(`pa-delivery-acceptance-aesthetic-${id}`)).toHaveTextContent(
        "本人审美判断",
      );
      expect(screen.getByTestId(`pa-delivery-acceptance-aesthetic-state-${id}`)).toHaveTextContent(
        "待用户判断",
      );
      expect(screen.getByTestId(`pa-delivery-acceptance-aesthetic-state-${id}`)).toHaveTextContent(
        "尚未由本人判断",
      );
    }
  });

  it("labels tool evidence as not counted and never folds it into product counts", () => {
    render(<DeliveryAcceptanceView state={{ status: "ok", data: PA_DELIVERY_ACCEPTANCE }} />);

    const tool = screen.getByTestId("pa-delivery-acceptance-tool-evidence");
    expect(tool).toHaveTextContent("不计入产品验收页");
    expect(tool).toHaveTextContent("计入产品验收页：否");
    expect(tool).toHaveTextContent("回执总数 2 · 有效 1 · 无效 1");
    expect(screen.getByTestId("pa-delivery-acceptance-tool-receipt-tool-receipt-valid")).toHaveTextContent(
      "有效",
    );
    expect(
      screen.getByTestId("pa-delivery-acceptance-tool-receipt-tool-receipt-invalid"),
    ).toHaveTextContent("无效");
    expect(screen.getByTestId("pa-delivery-acceptance-count-deliverables")).toHaveTextContent("3");
  });

  it("fails closed on malformed or unsafe payloads", () => {
    const onRetry = vi.fn();
    const base = PA_DELIVERY_ACCEPTANCE;
    const malformedPayloads: readonly unknown[] = [
      { schema: "pa-delivery-acceptance/v1" },
      { ...base, schema: "pa-delivery-acceptance/v2" },
      { ...base, counts: { ...base.counts, passed: 2 } },
      {
        ...base,
        deliverables: [
          {
            ...base.deliverables[0],
            items: base.deliverables[0]!.items.map((item) =>
              item.id === "real_device"
                ? { ...item, evidenceKind: "screenshot", result: "passed", label: "通过" }
                : item,
            ),
          },
          ...base.deliverables.slice(1),
        ],
      },
      {
        ...base,
        deliverables: [
          {
            ...base.deliverables[0],
            verdict: "passed",
            evidence: { ...base.deliverables[0]!.evidence, onlyScreenshot: true },
          },
          ...base.deliverables.slice(1),
        ],
      },
      {
        ...base,
        deliverables: [
          {
            ...base.deliverables[0],
            artifact: { ...base.deliverables[0]!.artifact, ref: "../escape" },
          },
          ...base.deliverables.slice(1),
        ],
      },
      {
        ...base,
        deliverables: [
          {
            ...base.deliverables[0],
            artifact: {
              ...base.deliverables[0]!.artifact,
              ref: "synthetic://artifacts/forged",
              openable: true,
              openMode: "synthetic_preview",
              reason: null,
            },
          },
          ...base.deliverables.slice(1),
        ],
      },
      {
        ...base,
        deliverables: [
          {
            ...base.deliverables[0],
            artifact: {
              ...base.deliverables[0]!.artifact,
              openable: true,
              openMode: "unavailable",
              reason: null,
            },
          },
          ...base.deliverables.slice(1),
        ],
      },
      {
        ...base,
        deliverables: [
          ...base.deliverables.slice(0, 2),
          {
            ...base.deliverables[2]!,
            artifact: {
              ...base.deliverables[2]!.artifact,
              reason: "artifact_unreachable",
            },
          },
        ],
      },
      {
        ...base,
        deliverables: [
          {
            ...base.deliverables[0],
            artifact: {
              ...base.deliverables[0]!.artifact,
              reason: "artifact_out_of_root",
            },
          },
          ...base.deliverables.slice(1),
        ],
      },
      {
        ...base,
        deliverables: [
          {
            ...base.deliverables[0],
            evidence: {
              ...base.deliverables[0]!.evidence,
              realDeviceVerification: "unknown",
            },
          },
          ...base.deliverables.slice(1),
        ],
      },
      {
        ...base,
        deliverables: [
          {
            ...base.deliverables[0],
            evidence: {
              ...base.deliverables[0]!.evidence,
              offlineTests: "failed",
            },
          },
          ...base.deliverables.slice(1),
        ],
      },
      {
        ...base,
        deliverables: [
          {
            ...base.deliverables[0],
            evidence: {
              ...base.deliverables[0]!.evidence,
              devComplete: "failed",
            },
          },
          ...base.deliverables.slice(1),
        ],
      },
      {
        ...base,
        counts: { ...base.counts, items: 9, itemsPassed: 4 },
        deliverables: [
          {
            ...base.deliverables[0],
            items: base.deliverables[0]!.items.filter((item) => item.id !== "offline_test"),
          },
          ...base.deliverables.slice(1),
        ],
      },
      {
        ...base,
        counts: {
          ...base.counts,
          passed: 0,
          pendingVerification: 2,
          itemsPassed: 6,
          itemsPendingVerification: 3,
        },
        deliverables: [
          ...base.deliverables.slice(0, 2),
          {
            ...base.deliverables[2]!,
            items: base.deliverables[2]!.items.map((item) =>
              item.id === "real_device"
                ? {
                    ...item,
                    result: "passed",
                    label: "通过",
                    evidenceKind: "real_device",
                    reason: null,
                  }
                : item,
            ),
          },
        ],
      },
      {
        ...base,
        deliverables: [
          ...base.deliverables.slice(0, 2),
          {
            ...base.deliverables[2]!,
            items: base.deliverables[2]!.items.map((item) =>
              item.id === "real_device" ? { ...item, evidenceKind: "real_device" } : item,
            ),
          },
        ],
      },
      {
        ...base,
        deliverables: [
          {
            ...base.deliverables[0],
            aesthetic: { ...base.deliverables[0]!.aesthetic, state: "passed" },
          },
          ...base.deliverables.slice(1),
        ],
      },
      {
        ...base,
        toolEvidence: { ...base.toolEvidence, countedAsProductAcceptance: true },
      },
      {
        ...base,
        toolEvidence: {
          ...base.toolEvidence,
          receipts: base.toolEvidence.receipts.map((receipt, index) =>
            index === 0 ? { ...receipt, valid: true, errors: ["unexpected"] } : receipt,
          ),
        },
      },
      { ...base, deliverables: "not-an-array" },
    ];
    const { rerender } = render(
      <DeliveryAcceptanceView
        state={{ status: "ok", data: malformedPayloads[0] as PaDeliveryAcceptanceDto }}
        onRetry={onRetry}
      />,
    );
    for (const payload of malformedPayloads) {
      rerender(
        <DeliveryAcceptanceView
          state={{ status: "ok", data: payload as PaDeliveryAcceptanceDto }}
          onRetry={onRetry}
        />,
      );
      expect(screen.getByTestId("pa-delivery-acceptance-invalid")).toHaveTextContent(
        "fail-closed",
      );
      expect(screen.queryByTestId("pa-delivery-acceptance-deliverables")).not.toBeInTheDocument();
    }
    screen.getByTestId("pa-delivery-acceptance-invalid-retry").click();
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(<DeliveryAcceptanceView state={{ status: "loading" }} onRetry={onRetry} />);
    expect(screen.getByTestId("pa-delivery-acceptance-state-loading")).toHaveTextContent("加载中");

    rerender(
      <DeliveryAcceptanceView
        state={{ status: "offline", presentation: presentIpcError(hostUnavailableView()) }}
      />,
    );
    expect(screen.getByTestId("pa-delivery-acceptance-state-offline")).toHaveTextContent(
      "RENDERER_HOST_UNAVAILABLE",
    );

    rerender(
      <DeliveryAcceptanceView
        state={{ status: "error", presentation: describeIpcError({ code: "PA_CLI_TIMEOUT" }) }}
        onRetry={onRetry}
      />,
    );
    expect(screen.getByTestId("pa-delivery-acceptance-state-code")).toHaveTextContent(
      "PA_CLI_TIMEOUT",
    );
    expect(screen.getByTestId("pa-delivery-acceptance-state-retry")).toBeInTheDocument();
  });
});

describe("DeliveryAcceptanceSection wiring", () => {
  it("loads the read-only delivery acceptance view through the registered command", async () => {
    enableTauriRuntime();
    installHost();
    render(
      <QueryClientProvider client={createDesktopQueryClient()}>
        <DeliveryAcceptanceSection />
      </QueryClientProvider>,
    );

    expect(
      await screen.findByTestId("pa-delivery-acceptance-item-qualified-delivery"),
    ).toBeInTheDocument();
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("pa_delivery_acceptance"));
    const commands = invokeMock.mock.calls.map(([command]) => command);
    expect(
      commands.every(
        (command) => !(MUTATION_IPC_COMMANDS as readonly string[]).includes(command as string),
      ),
    ).toBe(true);
  });

  it("surfaces an IPC failure without fabricating acceptance verdicts", async () => {
    enableTauriRuntime();
    installHost(() => Promise.reject({ code: "PA_CLI_TIMEOUT" }));
    render(
      <QueryClientProvider client={createDesktopQueryClient()}>
        <DeliveryAcceptanceSection />
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("pa-delivery-acceptance-state-error")).toHaveTextContent(
      "PA_CLI_TIMEOUT",
    );
    expect(screen.queryByTestId("pa-delivery-acceptance-deliverables")).not.toBeInTheDocument();
  });
});

describe("F1 TS/Rust contract", () => {
  it("keeps pa_delivery_acceptance read-only and registered on both sides", () => {
    expect(IPC_COMMAND_NAMES).toContain("pa_delivery_acceptance");
    expect(MUTATION_IPC_COMMANDS).not.toContain("pa_delivery_acceptance");
    const lib = readFileSync(LIB_RS, "utf8");
    const paClient = readFileSync(PA_CLIENT_RS, "utf8");
    expect(lib).toContain("pa_delivery_acceptance");
    expect(paClient).toContain("\"deliveryAcceptance\"");
    expect(paClient).toContain("\"pa-delivery-acceptance/v1\"");
    expect(NAV_SECTIONS.map((section) => section.id)).toContain("acceptance");
  });

  it("uses the documented wire shape in the shared fixture", () => {
    const raw = PA_DELIVERY_ACCEPTANCE;
    expect(Object.keys(raw).sort()).toEqual(
      ["counts", "deliverables", "exceptions", "origin", "schema", "toolEvidence"].sort(),
    );
    expect(Object.keys(raw.deliverables[0]!).sort()).toEqual(
      [
        "aesthetic",
        "artifact",
        "evidence",
        "goalId",
        "id",
        "items",
        "missingItems",
        "origin",
        "owner",
        "recordedAt",
        "technical",
        "title",
        "verdict",
        "verdictLabel",
      ].sort(),
    );
    expect(raw.deliverables.map((item) => item.id)).toEqual([
      "qualified-delivery",
      "half-fixed-checks-pass",
      "screenshot-only",
    ]);
    expect(raw.toolEvidence.countedAsProductAcceptance).toBe(false);
  });
});
