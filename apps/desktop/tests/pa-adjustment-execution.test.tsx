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
  type PaAdjustmentExecutionDto,
} from "../src/ipc";
import { createDesktopQueryClient } from "../src/store/queryClient";
import { INITIAL_WORKBENCH_STATE, useWorkbenchStore } from "../src/store/workbenchStore";
import PaReconciliationSection from "../src/views/PaReconciliationView";
import { PaAdjustmentExecutionCard } from "../src/views/PaAdjustmentExecutionCard";
import {
  PA_ADJUSTMENT_EXECUTION,
  PA_BRIEF,
  PA_DECISION_INBOX,
  PA_DELIVERY_ACCEPTANCE,
  PA_GOAL_WORKSPACE,
  PA_OUTCOME_PROGRESS,
  PA_PROJECTS,
  PA_SYNC_STATUS,
} from "./fixtures/viewFixtures";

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
  adjustmentExecution: unknown | (() => unknown) = PA_ADJUSTMENT_EXECUTION,
): void {
  invokeMock.mockImplementation((command: string) => {
    switch (command) {
      case "desktop_get_status":
        return Promise.resolve(HOST_STATUS);
      case "pa_get_brief":
        return Promise.resolve(PA_BRIEF);
      case "pa_get_projects":
        return Promise.resolve(PA_PROJECTS);
      case "pa_get_sync_status":
        return Promise.resolve(PA_SYNC_STATUS);
      case "pa_goal_workspace":
        return Promise.resolve(PA_GOAL_WORKSPACE);
      case "pa_delivery_acceptance":
        return Promise.resolve(PA_DELIVERY_ACCEPTANCE);
      case "pa_outcome_progress":
        return Promise.resolve(PA_OUTCOME_PROGRESS);
      case "pa_decision_inbox":
        return Promise.resolve(PA_DECISION_INBOX);
      case "pa_adjustment_execution":
        return Promise.resolve(
          typeof adjustmentExecution === "function"
            ? adjustmentExecution()
            : adjustmentExecution,
        );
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

describe("PaAdjustmentExecutionCard", () => {
  it("renders delivered, order-updated and execution-verified independently", () => {
    render(
      <PaAdjustmentExecutionCard state={{ status: "ok", data: PA_ADJUSTMENT_EXECUTION }} />,
    );

    expect(screen.getByTestId("pa-adjustment-execution-origin")).toHaveTextContent(
      "合成夹具（synthetic）",
    );
    expect(screen.getByTestId("pa-adjustment-execution-count-adjustments")).toHaveTextContent("4");
    expect(screen.getByTestId("pa-adjustment-execution-count-delivered")).toHaveTextContent("3");
    expect(screen.getByTestId("pa-adjustment-execution-count-order-updated")).toHaveTextContent("2");
    expect(screen.getByTestId("pa-adjustment-execution-count-execution-verified")).toHaveTextContent(
      "1",
    );
    expect(screen.getByTestId("pa-adjustment-execution-count-pending-sync")).toHaveTextContent("3");

    // Confirm-only: all three states stay pending sync and never show verified labels.
    const confirmOnly = screen.getByTestId("pa-adjustment-execution-item-adj-confirm-only");
    expect(confirmOnly).toHaveTextContent("确认无变更（unchanged）r1");
    expect(confirmOnly).toHaveTextContent("缺少送达回执（delivery_receipt_missing）");
    expect(confirmOnly).toHaveTextContent("缺少原单更新回执（order_update_receipt_missing）");
    expect(confirmOnly).toHaveTextContent("缺少执行回执（execution_receipt_missing）");
    expect(confirmOnly).not.toHaveTextContent("已送达");
    expect(confirmOnly).not.toHaveTextContent("原单已更新");
    expect(confirmOnly).not.toHaveTextContent("执行已核实");

    // Delivered only.
    expect(
      screen.getByTestId("pa-adjustment-execution-item-adj-delivered-delivered-state"),
    ).toHaveTextContent("已送达");
    expect(
      screen.getByTestId("pa-adjustment-execution-item-adj-delivered-order-updated-state"),
    ).toHaveTextContent("待同步（pending_sync）");
    expect(
      screen.getByTestId("pa-adjustment-execution-item-adj-delivered-execution-state"),
    ).toHaveTextContent("待同步（pending_sync）");
    expect(screen.getByTestId("pa-adjustment-execution-item-adj-delivered-delivered-evidence")).toHaveTextContent(
      "owner-a",
    );
    expect(screen.getByTestId("pa-adjustment-execution-item-adj-delivered-delivered-evidence")).toHaveTextContent(
      "2026-12-21T00:01:00Z",
    );

    // Order updated but no dispatch/claim yet.
    expect(
      screen.getByTestId("pa-adjustment-execution-item-adj-updated-delivered-state"),
    ).toHaveTextContent("已送达");
    expect(
      screen.getByTestId("pa-adjustment-execution-item-adj-updated-order-updated-state"),
    ).toHaveTextContent("原单已更新");
    expect(
      screen.getByTestId("pa-adjustment-execution-item-adj-updated-execution-state"),
    ).toHaveTextContent("待同步（pending_sync）");
    expect(
      screen.getByTestId("pa-adjustment-execution-change-adj-updated-constraints"),
    ).toHaveTextContent("不得重发已受理任务 → 不得重发已受理任务, 不中断在制的任务");
    expect(
      screen.getByTestId("pa-adjustment-execution-change-adj-updated-priorityNote"),
    ).toHaveTextContent("（无） → 本地影音优先");
    expect(
      screen.getByTestId("pa-adjustment-execution-item-adj-updated-order-updated-before"),
    ).toHaveTextContent("priorityNote=unknown");
    expect(
      screen.getByTestId("pa-adjustment-execution-item-adj-updated-order-updated-after"),
    ).toHaveTextContent("priorityNote=本地影音优先");

    // Fully verified execution with before/after and acceptance evidence.
    const executed = screen.getByTestId("pa-adjustment-execution-item-adj-executed");
    expect(executed).toHaveTextContent("已送达");
    expect(executed).toHaveTextContent("原单已更新");
    expect(executed).toHaveTextContent("执行已核实");
    expect(executed).toHaveTextContent("task-exec-1");
    expect(executed).toHaveTextContent("worker-a");
    expect(executed).toHaveTextContent("acceptedAt=2026-12-21T00:03:00Z");
    expect(screen.getByTestId("pa-adjustment-execution-item-adj-executed-pending")).toHaveTextContent(
      "无",
    );
  });

  it("renders interface unavailability, acceptance-pending, error evidence and exceptions", () => {
    const view: PaAdjustmentExecutionDto = {
      schema: "pa-adjustment-execution/v1",
      origin: "mixed",
      writeInterface: [
        {
          channel: "delivery",
          state: "unavailable",
          available: false,
          reason: "写接口暂不可用",
          checkedAt: "2026-12-21T01:00:00Z",
          sourceRef: "source-interface-synthetic",
          origin: "synthetic",
        },
        {
          channel: "order_update",
          state: "unknown",
          available: null,
          reason: null,
          checkedAt: null,
          sourceRef: null,
          origin: "unknown",
        },
        {
          channel: "execution",
          state: "available",
          available: true,
          reason: null,
          checkedAt: "2026-12-21T01:00:00Z",
          sourceRef: "source-interface-real",
          origin: "real",
        },
      ],
      items: [
        {
          adjustmentId: "adj-pending",
          goalId: "goal-1",
          goalTitle: "Goal One",
          decider: "user-synthetic",
          decidedAt: "2026-12-21T00:00:00Z",
          confirmationKind: "recorded",
          baseRevision: 1,
          resultRevision: 2,
          origin: "mixed",
          delivered: {
            state: "pending_sync",
            verified: false,
            receipt: null,
            reason: "write_interface_unavailable",
          },
          orderUpdated: {
            state: "pending_sync",
            verified: false,
            update: null,
            reason: "write_interface_unknown",
          },
          execution: {
            state: "pending_sync",
            verified: false,
            receipt: {
              id: "exec-assigned",
              taskId: "task-assigned",
              taskTitle: "已分派任务",
              owner: "worker-a",
              plan: "等待接手",
              status: "assigned",
              acceptedAt: null,
              sourceRef: "source-exec-real",
              origin: "real",
            },
            reason: "execution_acceptance_missing",
          },
          pendingSync: {
            pending: true,
            reasons: [
              "write_interface_unavailable",
              "write_interface_unknown",
              "execution_acceptance_missing",
            ],
          },
        },
        {
          adjustmentId: "adj-error",
          goalId: "goal-1",
          goalTitle: "Goal One",
          decider: "user-synthetic",
          decidedAt: "2026-12-21T00:00:00Z",
          confirmationKind: "recorded",
          baseRevision: 1,
          resultRevision: 2,
          origin: "real",
          delivered: {
            state: "error",
            verified: false,
            receipt: {
              id: "delivery-bad",
              recipient: "stranger",
              deliveredAt: "2026-12-21T00:01:00Z",
              sourceRef: "source-delivery-real",
              origin: "real",
            },
            reason: "recipient_not_owner",
          },
          orderUpdated: {
            state: "error",
            verified: false,
            update: {
              id: "update-noop",
              before: {
                title: "Goal One",
                owner: "owner-a",
                acceptance: "Acceptance One",
                priority: 1,
                constraints: [],
              },
              after: {
                title: "Goal One",
                owner: "owner-a",
                acceptance: "Acceptance One",
                priority: 1,
                constraints: [],
              },
              changedFields: [],
              updatedAt: "2026-12-21T00:02:00Z",
              decider: "user-synthetic",
              sourceRef: "source-update-real",
              beforeRevision: 1,
              afterRevision: 1,
              origin: "real",
            },
            reason: "order_update_no_change",
          },
          execution: {
            state: "error",
            verified: false,
            receipt: {
              id: "exec-missing-task",
              taskId: "task-missing",
              taskTitle: null,
              owner: "worker-a",
              plan: "计划",
              status: "accepted",
              acceptedAt: "2026-12-21T00:03:00Z",
              sourceRef: "source-exec-real",
              origin: "real",
            },
            reason: "task_not_found",
          },
          pendingSync: { pending: false, reasons: [] },
        },
      ],
      counts: {
        adjustments: 2,
        delivered: 0,
        orderUpdated: 0,
        executionVerified: 0,
        pendingSync: 1,
      },
      exceptions: [
        {
          kind: "recipient_not_owner",
          identity: "deliveryReceipt:delivery-bad",
          message: "送达回执的接收方不是目标现有负责人，不能确认已送达",
          adjustmentId: "adj-error",
          receiptId: "delivery-bad",
        },
      ],
    };

    render(<PaAdjustmentExecutionCard state={{ status: "ok", data: view }} />);

    expect(screen.getByTestId("pa-adjustment-execution-origin")).toHaveTextContent(
      "混合来源（mixed）",
    );
    expect(screen.getByTestId("pa-adjustment-execution-interface-delivery")).toHaveTextContent(
      "不可用（unavailable）",
    );
    expect(screen.getByTestId("pa-adjustment-execution-interface-delivery")).toHaveTextContent(
      "写接口暂不可用",
    );
    expect(screen.getByTestId("pa-adjustment-execution-interface-order_update")).toHaveTextContent(
      "未知（unknown）",
    );
    expect(screen.getByTestId("pa-adjustment-execution-interface-execution")).toHaveTextContent(
      "真实来源（real）",
    );
    expect(screen.getByTestId("pa-adjustment-execution-item-adj-pending-origin")).toHaveTextContent(
      "混合来源（mixed）",
    );
    expect(
      screen.getByTestId("pa-adjustment-execution-item-adj-pending-delivered-reason"),
    ).toHaveTextContent("write_interface_unavailable");
    expect(
      screen.getByTestId("pa-adjustment-execution-item-adj-pending-execution-reason"),
    ).toHaveTextContent("execution_acceptance_missing");
    expect(
      screen.getByTestId("pa-adjustment-execution-item-adj-pending-execution-evidence"),
    ).toHaveTextContent("assigned");
    expect(
      screen.getByTestId("pa-adjustment-execution-item-adj-pending-execution-state"),
    ).toHaveTextContent("待同步（pending_sync）");
    expect(
      screen.getByTestId("pa-adjustment-execution-item-adj-error-delivered-state"),
    ).toHaveTextContent("核实异常（error）");
    expect(
      screen.getByTestId("pa-adjustment-execution-item-adj-error-order-updated-state"),
    ).toHaveTextContent("核实异常（error）");
    expect(
      screen.getByTestId("pa-adjustment-execution-item-adj-error-execution-state"),
    ).toHaveTextContent("核实异常（error）");
    expect(
      screen.getByTestId("pa-adjustment-execution-item-adj-error-delivered-reason"),
    ).toHaveTextContent("recipient_not_owner");
    expect(
      screen.getByTestId("pa-adjustment-execution-item-adj-error-order-updated-reason"),
    ).toHaveTextContent("order_update_no_change");
    expect(
      screen.getByTestId("pa-adjustment-execution-item-adj-error-execution-reason"),
    ).toHaveTextContent("task_not_found");
    expect(screen.getByTestId("pa-adjustment-execution-exception-0")).toHaveTextContent(
      "deliveryReceipt:delivery-bad",
    );
    expect(screen.getByTestId("pa-adjustment-execution-item-adj-error")).not.toHaveTextContent(
      "执行已核实",
    );
  });

  it("fails closed on malformed payloads and renders honest loading/offline/error states", () => {
    const onRetry = vi.fn();
    const malformedPayloads: readonly unknown[] = [
      { schema: "pa-adjustment-execution/v1" },
      {
        ...PA_ADJUSTMENT_EXECUTION,
        counts: { ...PA_ADJUSTMENT_EXECUTION.counts, delivered: "three" },
      },
      {
        ...PA_ADJUSTMENT_EXECUTION,
        items: [
          {
            ...PA_ADJUSTMENT_EXECUTION.items[0],
            delivered: { state: "verified", verified: true, receipt: null, reason: null },
          },
        ],
      },
      { ...PA_ADJUSTMENT_EXECUTION, items: "not-an-array" },
    ];
    const { rerender } = render(
      <PaAdjustmentExecutionCard
        state={{ status: "ok", data: malformedPayloads[0] as PaAdjustmentExecutionDto }}
        onRetry={onRetry}
      />,
    );
    for (const payload of malformedPayloads) {
      rerender(
        <PaAdjustmentExecutionCard
          state={{ status: "ok", data: payload as PaAdjustmentExecutionDto }}
          onRetry={onRetry}
        />,
      );
      expect(screen.getByTestId("pa-adjustment-execution-invalid")).toHaveTextContent(
        "fail-closed",
      );
      expect(screen.queryByTestId("pa-adjustment-execution-items")).not.toBeInTheDocument();
    }
    screen.getByTestId("pa-adjustment-execution-invalid-retry").click();
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(
      <PaAdjustmentExecutionCard state={{ status: "loading" }} onRetry={onRetry} />,
    );
    expect(screen.getByTestId("pa-adjustment-execution-state-loading")).toHaveTextContent("加载中");

    rerender(
      <PaAdjustmentExecutionCard
        state={{ status: "offline", presentation: presentIpcError(hostUnavailableView()) }}
      />,
    );
    expect(screen.getByTestId("pa-adjustment-execution-state-offline")).toHaveTextContent(
      "RENDERER_HOST_UNAVAILABLE",
    );

    rerender(
      <PaAdjustmentExecutionCard
        state={{ status: "error", presentation: describeIpcError({ code: "PA_CLI_TIMEOUT" }) }}
        onRetry={onRetry}
      />,
    );
    expect(screen.getByTestId("pa-adjustment-execution-state-code")).toHaveTextContent(
      "PA_CLI_TIMEOUT",
    );
    expect(screen.getByTestId("pa-adjustment-execution-state-retry")).toBeInTheDocument();
  });
});

describe("PaReconciliationSection C2 wiring", () => {
  it("loads the read-only adjustment execution view through the registered command", async () => {
    enableTauriRuntime();
    installHost();
    render(
      <QueryClientProvider client={createDesktopQueryClient()}>
        <PaReconciliationSection />
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("pa-adjustment-execution-card")).toBeInTheDocument();
    expect(
      await screen.findByTestId("pa-adjustment-execution-item-adj-executed"),
    ).toHaveTextContent("执行已核实");
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("pa_adjustment_execution"),
    );
    const commands = invokeMock.mock.calls.map(([command]) => command);
    expect(
      commands.every((command) =>
        !(MUTATION_IPC_COMMANDS as readonly string[]).includes(command as string),
      ),
    ).toBe(true);
  });

  it("surfaces an adjustment execution IPC failure without fabricating states", async () => {
    enableTauriRuntime();
    installHost(() => Promise.reject({ code: "PA_CLI_TIMEOUT" }));
    render(
      <QueryClientProvider client={createDesktopQueryClient()}>
        <PaReconciliationSection />
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("pa-adjustment-execution-state-error")).toHaveTextContent(
      "PA_CLI_TIMEOUT",
    );
    expect(screen.queryByTestId("pa-adjustment-execution-items")).not.toBeInTheDocument();
  });
});

describe("C2 TS/Rust contract", () => {
  it("keeps pa_adjustment_execution read-only and registered on both sides", () => {
    expect(IPC_COMMAND_NAMES).toContain("pa_adjustment_execution");
    expect(MUTATION_IPC_COMMANDS).not.toContain("pa_adjustment_execution");
    const lib = readFileSync(LIB_RS, "utf8");
    const paClient = readFileSync(PA_CLIENT_RS, "utf8");
    expect(lib).toContain("pa_adjustment_execution");
    expect(paClient).toContain("\"adjustmentExecution\"");
    expect(paClient).toContain("\"pa-adjustment-execution/v1\"");
  });

  it("uses the exact camelCase wire shape in the shared fixture", () => {
    const raw = PA_ADJUSTMENT_EXECUTION;
    expect(Object.keys(raw).sort()).toEqual(
      ["counts", "exceptions", "items", "origin", "schema", "writeInterface"].sort(),
    );
    expect(Object.keys(raw.counts).sort()).toEqual(
      ["adjustments", "delivered", "executionVerified", "orderUpdated", "pendingSync"].sort(),
    );
    const first = raw.items[0]!;
    expect(Object.keys(first).sort()).toEqual(
      [
        "adjustmentId",
        "baseRevision",
        "confirmationKind",
        "decider",
        "decidedAt",
        "delivered",
        "execution",
        "goalId",
        "goalTitle",
        "orderUpdated",
        "origin",
        "pendingSync",
        "resultRevision",
      ].sort(),
    );
    expect(Object.keys(first.pendingSync).sort()).toEqual(["pending", "reasons"].sort());
    expect(Object.keys(raw.writeInterface[0]!).sort()).toEqual(
      ["available", "channel", "checkedAt", "origin", "reason", "sourceRef", "state"].sort(),
    );
  });
});
