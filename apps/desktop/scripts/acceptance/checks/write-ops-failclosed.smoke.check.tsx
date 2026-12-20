import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WritePreflightDto } from "../../../src/ipc";
import { createDesktopQueryClient } from "../../../src/store/queryClient";
import {
  INITIAL_WORKBENCH_STATE,
  useWorkbenchStore,
} from "../../../src/store/workbenchStore";
import SessionWriteOpsPanel from "../../../src/views/SessionWriteOpsPanel";
import { QueryClientProvider } from "@tanstack/react-query";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

const DIGEST_A = "a".repeat(64);

function enableTauriRuntime(): void {
  (window as unknown as { __TAURI_INTERNALS__?: Record<string, never> }).__TAURI_INTERNALS__ =
    {};
}

function makePreflight(overrides: Partial<WritePreflightDto> = {}): WritePreflightDto {
  return {
    sessionId: "sess-1",
    action: "approve",
    factoryId: "factory-1",
    projectId: "project-1",
    confirmDigest: DIGEST_A,
    expectedRevision: 7,
    blocked: false,
    blockReasonCode: null,
    blockReason: null,
    needsReconciliation: false,
    requiresGrantRef: false,
    snapshot: {
      sessionId: "sess-1",
      factoryId: "factory-1",
      projectId: "project-1",
      specId: "spec-1",
      status: "paused_for_approval",
      currentStage: null,
      approved: null,
      updatedAt: null,
      healthStatus: "active",
      healthReason: null,
      lastSeq: 7,
      approvalProvenance: "audit",
      waitReason: "yellow_gate_approval",
      approvalId: "approval-1",
      actionsKind: "approval",
      nextAction: null,
      receiptDigest: DIGEST_A,
      relatedRunId: null,
      error: null,
    },
    reconcile: null,
    ...overrides,
  };
}

function renderPanel() {
  return render(
    <QueryClientProvider client={createDesktopQueryClient()}>
      <SessionWriteOpsPanel sessionId="sess-1" factoryId="factory-1" projectId="project-1" />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  invokeMock.mockReset();
  enableTauriRuntime();
  useWorkbenchStore.setState({ ...INITIAL_WORKBENCH_STATE });
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("controlled write operations preflight", () => {
  it("never calls invoke on render and gates confirm on explicit preflight, basis, and acknowledgment", async () => {
    renderPanel();
    expect(invokeMock).not.toHaveBeenCalled();
    expect(screen.getByTestId("write-preflight-button")).not.toBeDisabled();
    expect(screen.queryByTestId("write-confirm-button")).toBeNull();

    invokeMock.mockResolvedValueOnce(makePreflight());
    fireEvent.click(screen.getByTestId("write-preflight-button"));
    await screen.findByTestId("write-preflight-snapshot");

    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("sf_write_preflight", {
      sessionId: "sess-1",
      action: "approve",
      factoryId: "factory-1",
      projectId: "project-1",
    });
    expect(screen.getByTestId("write-snapshot-status")).toHaveTextContent("paused_for_approval");
    expect(screen.getByTestId("write-snapshot-revision")).toHaveTextContent("7");
    expect(screen.getByTestId("write-snapshot-confirm-digest")).toHaveTextContent(DIGEST_A);
    expect(screen.getByTestId("write-confirm-button")).toBeDisabled();

    fireEvent.change(screen.getByTestId("write-basis-input"), {
      target: { value: "  approve with evidence  " },
    });
    expect(screen.getByTestId("write-confirm-button")).toBeDisabled();
    fireEvent.click(screen.getByTestId("write-confirm-checkbox"));
    expect(screen.getByTestId("write-confirm-button")).not.toBeDisabled();
    expect(
      invokeMock.mock.calls.filter((call) => call[0] === "sf_write_confirm"),
    ).toHaveLength(0);
  });

  it("blocks confirm and renders the block reason for a blocked preflight", async () => {
    renderPanel();
    invokeMock.mockResolvedValueOnce(
      makePreflight({
        blocked: true,
        blockReasonCode: "RECONCILE_REQUIRED",
        blockReason: "健康状态为 needs_reconciliation，需先对账",
        needsReconciliation: true,
      }),
    );
    fireEvent.click(screen.getByTestId("write-preflight-button"));
    await screen.findByTestId("write-preflight-snapshot");

    expect(screen.getByTestId("write-ops-panel")).toHaveAttribute("data-write-gate", "red");
    expect(screen.getByTestId("write-block-reason-code")).toHaveTextContent("RECONCILE_REQUIRED");
    expect(screen.getByTestId("write-needs-reconciliation")).toBeInTheDocument();
    expect(screen.getByTestId("write-confirm-checkbox")).toBeDisabled();
    expect(screen.getByTestId("write-confirm-button")).toBeDisabled();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock.mock.calls[0]?.[0]).toBe("sf_write_preflight");
  });
});
