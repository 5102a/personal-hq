import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WriteConfirmDto, WritePreflightDto } from "../src/ipc";
import { createDesktopQueryClient } from "../src/store/queryClient";
import { INITIAL_WORKBENCH_STATE, useWorkbenchStore } from "../src/store/workbenchStore";
import SessionDetailSection from "../src/views/SessionDetailView";
import SessionWriteOpsPanel from "../src/views/SessionWriteOpsPanel";
import { ViewSourcesProvider } from "../src/views/data/ViewSourcesProvider";
import { createFixtureViewSources } from "./fixtures/viewFixtures";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const GRANT_REF = "c".repeat(64);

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

function makeReceipt(overrides: Partial<WriteConfirmDto> = {}): WriteConfirmDto {
  return {
    action: "approve",
    sessionId: "sess-1",
    factoryId: "factory-1",
    httpStatus: 202,
    outcome: "approved",
    applied: true,
    status: "running",
    reason: null,
    classification: null,
    holds: null,
    newStatus: null,
    ...overrides,
  };
}

function renderPanel() {
  return render(
    <SessionWriteOpsPanel sessionId="sess-1" factoryId="factory-1" projectId="project-1" />,
  );
}

async function runPreflightAndShow(preflight: WritePreflightDto): Promise<void> {
  invokeMock.mockResolvedValueOnce(preflight);
  fireEvent.click(screen.getByTestId("write-preflight-button"));
  await screen.findByTestId("write-preflight-snapshot");
}

beforeEach(() => {
  invokeMock.mockReset();
  enableTauriRuntime();
  useWorkbenchStore.setState({ ...INITIAL_WORKBENCH_STATE });
});

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("SessionWriteOpsPanel", () => {
  it("never calls invoke on render and keeps confirm disabled until preflight", () => {
    renderPanel();
    expect(invokeMock).not.toHaveBeenCalled();
    expect(screen.getByTestId("write-preflight-button")).not.toBeDisabled();
    expect(screen.getByTestId("write-scope-summary")).toHaveTextContent("factory-1");
    expect(screen.queryByTestId("write-confirm-button")).toBeNull();
  });

  it("sends the exact preflight payload and renders missing snapshot fields as unknown", async () => {
    renderPanel();
    await runPreflightAndShow(makePreflight());

    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("sf_write_preflight", {
      sessionId: "sess-1",
      action: "approve",
      factoryId: "factory-1",
      projectId: "project-1",
    });
    expect(screen.getByTestId("write-snapshot-status")).toHaveTextContent("paused_for_approval");
    expect(screen.getByTestId("write-snapshot-stage")).toHaveTextContent("unknown");
    expect(screen.getByTestId("write-snapshot-approval-id")).toHaveTextContent("approval-1");
    expect(screen.getByTestId("write-snapshot-revision")).toHaveTextContent("7");
    expect(screen.getByTestId("write-snapshot-confirm-digest")).toHaveTextContent(DIGEST_A);
    expect(screen.getByTestId("write-confirm-button")).toBeDisabled();
  });

  it("requires basis, strict grantRef and acknowledgement before confirming", async () => {
    renderPanel();
    await runPreflightAndShow(makePreflight({ requiresGrantRef: true }));
    expect(screen.getByTestId("write-grant-ref-required")).toBeInTheDocument();

    const confirm = screen.getByTestId("write-confirm-button");
    fireEvent.change(screen.getByTestId("write-basis-input"), { target: { value: "  ship it  " } });
    fireEvent.click(screen.getByTestId("write-confirm-checkbox"));
    expect(confirm).toBeDisabled();

    fireEvent.change(screen.getByTestId("write-grant-ref-input"), { target: { value: "NOT-HEX" } });
    expect(confirm).toBeDisabled();
    expect(screen.getByTestId("write-confirm-blockers")).toHaveTextContent(
      "grantRef 必须为 64 位小写十六进制",
    );

    fireEvent.change(screen.getByTestId("write-grant-ref-input"), {
      target: { value: GRANT_REF },
    });
    expect(confirm).not.toBeDisabled();

    invokeMock.mockResolvedValueOnce(makeReceipt());
    fireEvent.click(confirm);
    await screen.findByTestId("write-confirm-receipt");

    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(invokeMock).toHaveBeenLastCalledWith("sf_write_confirm", {
      sessionId: "sess-1",
      action: "approve",
      factoryId: "factory-1",
      projectId: "project-1",
      confirmDigest: DIGEST_A,
      expectedRevision: 7,
      basis: "ship it",
      grantRef: GRANT_REF,
      expectedSnapshot: null,
    });
    expect(screen.getByTestId("write-ops-panel")).toHaveAttribute("data-write-gate", "green");
    expect(screen.getByTestId("write-receipt-outcome")).toHaveTextContent("approved");
    expect(screen.getByTestId("write-receipt-applied")).toHaveTextContent("true");
    expect(screen.getByTestId("write-receipt-status")).toHaveTextContent("running");
    expect(screen.getByTestId("write-receipt-holds")).toHaveTextContent("unknown");
    expect(screen.queryByTestId("write-grant-ref-input")).toBeNull();
    expect(document.body.textContent ?? "").not.toContain(GRANT_REF);
    // A completed write drops the preflight snapshot; no re-confirm without re-preflight.
    expect(screen.queryByTestId("write-confirm-button")).toBeNull();
  });

  it("hides grantRef and sends null when approval provenance is audit", async () => {
    renderPanel();
    await runPreflightAndShow(makePreflight());
    expect(screen.getByTestId("write-snapshot-provenance")).toHaveTextContent("audit");
    expect(screen.queryByTestId("write-grant-ref-input")).toBeNull();
    expect(screen.queryByTestId("write-grant-ref-required")).toBeNull();

    fireEvent.change(screen.getByTestId("write-basis-input"), { target: { value: "ok" } });
    fireEvent.click(screen.getByTestId("write-confirm-checkbox"));
    invokeMock.mockResolvedValueOnce(makeReceipt());
    fireEvent.click(screen.getByTestId("write-confirm-button"));
    await screen.findByTestId("write-confirm-receipt");

    expect(invokeMock).toHaveBeenLastCalledWith("sf_write_confirm", {
      sessionId: "sess-1",
      action: "approve",
      factoryId: "factory-1",
      projectId: "project-1",
      confirmDigest: DIGEST_A,
      expectedRevision: 7,
      basis: "ok",
      grantRef: null,
      expectedSnapshot: null,
    });
  });

  it("clears a typed strict grantRef when re-preflight is audit mode", async () => {
    renderPanel();
    await runPreflightAndShow(makePreflight({ requiresGrantRef: true }));
    fireEvent.change(screen.getByTestId("write-grant-ref-input"), {
      target: { value: GRANT_REF },
    });
    invokeMock.mockResolvedValueOnce(makePreflight());
    fireEvent.click(screen.getByTestId("write-preflight-button"));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledTimes(2));
    await screen.findByTestId("write-preflight-snapshot");
    expect(screen.queryByTestId("write-grant-ref-input")).toBeNull();

    fireEvent.change(screen.getByTestId("write-basis-input"), { target: { value: "ok" } });
    fireEvent.click(screen.getByTestId("write-confirm-checkbox"));
    invokeMock.mockResolvedValueOnce(makeReceipt());
    fireEvent.click(screen.getByTestId("write-confirm-button"));
    await screen.findByTestId("write-confirm-receipt");

    const args = invokeMock.mock.calls.at(-1)?.[1] as { grantRef: unknown };
    expect(args.grantRef).toBeNull();
    expect(document.body.textContent ?? "").not.toContain(GRANT_REF);
  });

  it("blocks confirm and shows the block reason for a blocked preflight", async () => {
    renderPanel();
    await runPreflightAndShow(
      makePreflight({
        blocked: true,
        blockReasonCode: "RECONCILE_REQUIRED",
        blockReason: "健康状态为 needs_reconciliation，需先对账",
        needsReconciliation: true,
      }),
    );
    expect(screen.getByTestId("write-ops-panel")).toHaveAttribute("data-write-gate", "red");
    expect(screen.getByTestId("write-block-reason-code")).toHaveTextContent("RECONCILE_REQUIRED");
    expect(screen.getByTestId("write-needs-reconciliation")).toBeInTheDocument();
    expect(screen.getByTestId("write-confirm-checkbox")).toBeDisabled();
    expect(screen.getByTestId("write-confirm-button")).toBeDisabled();
  });

  it("sends expectedSnapshot for reconcile and displays reconcile preflight facts", async () => {
    renderPanel();
    fireEvent.click(screen.getByTestId("write-action-reconcile"));
    await runPreflightAndShow(
      makePreflight({
        action: "reconcile",
        reconcile: {
          snapshotDigest: DIGEST_B,
          classification: "safe_auto_resume",
          canApply: true,
          applied: false,
          holds: [],
          reason: "Owner exited before dispatch",
          previousStatus: "running",
          newStatus: "running",
          proposedStatus: "waiting_inputs",
          lastSeq: 7,
          mode: "startup",
        },
      }),
    );
    expect(invokeMock).toHaveBeenCalledWith("sf_write_preflight", {
      sessionId: "sess-1",
      action: "reconcile",
      factoryId: "factory-1",
      projectId: "project-1",
    });
    expect(screen.getByTestId("write-reconcile-classification")).toHaveTextContent(
      "safe_auto_resume",
    );
    expect(screen.getByTestId("write-reconcile-snapshot-digest")).toHaveTextContent(DIGEST_B);
    expect(screen.queryByTestId("write-basis-input")).toBeNull();

    fireEvent.click(screen.getByTestId("write-confirm-checkbox"));
    invokeMock.mockResolvedValueOnce(
      makeReceipt({
        action: "reconcile",
        outcome: "reconciled",
        applied: true,
        status: null,
        newStatus: "waiting_inputs",
        classification: "safe_auto_resume",
        reason: "Owner exited before dispatch",
        holds: [],
      }),
    );
    fireEvent.click(screen.getByTestId("write-confirm-button"));
    await screen.findByTestId("write-confirm-receipt");

    expect(invokeMock).toHaveBeenLastCalledWith("sf_write_confirm", {
      sessionId: "sess-1",
      action: "reconcile",
      factoryId: "factory-1",
      projectId: "project-1",
      confirmDigest: DIGEST_A,
      expectedRevision: 7,
      basis: null,
      grantRef: null,
      expectedSnapshot: DIGEST_B,
    });
    expect(screen.getByTestId("write-receipt-outcome")).toHaveTextContent("reconciled");
    expect(screen.getByTestId("write-receipt-status")).toHaveTextContent("waiting_inputs");
    expect(screen.getByTestId("write-ops-panel")).toHaveAttribute("data-write-gate", "green");
  });

  it("shows conflict errors as red without automatic retry and requires a fresh preflight", async () => {
    renderPanel();
    await runPreflightAndShow(makePreflight());
    fireEvent.change(screen.getByTestId("write-basis-input"), { target: { value: "ok" } });
    fireEvent.click(screen.getByTestId("write-confirm-checkbox"));
    invokeMock.mockRejectedValueOnce({ code: "WRITE_OPS_CONFLICT" });
    fireEvent.click(screen.getByTestId("write-confirm-button"));

    await screen.findByTestId("write-result-error");
    expect(screen.getByTestId("write-result-code")).toHaveTextContent("WRITE_OPS_CONFLICT");
    expect(screen.getByTestId("write-result-error-title")).toHaveTextContent("写请求冲突");
    expect(screen.getByTestId("write-result-detail")).toHaveTextContent("重新预检");
    expect(screen.getByTestId("write-ops-panel")).toHaveAttribute("data-write-gate", "red");
    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId("write-confirm-button")).toBeNull();
    expect(screen.getByTestId("write-preflight-button")).not.toBeDisabled();
  });

  it("shows upstream write failures as yellow and never replays the write", async () => {
    renderPanel();
    await runPreflightAndShow(makePreflight());
    fireEvent.change(screen.getByTestId("write-basis-input"), { target: { value: "ok" } });
    fireEvent.click(screen.getByTestId("write-confirm-checkbox"));
    invokeMock.mockRejectedValueOnce({ code: "WRITE_OPS_UPSTREAM" });
    fireEvent.click(screen.getByTestId("write-confirm-button"));

    await screen.findByTestId("write-result-error");
    expect(screen.getByTestId("write-result-code")).toHaveTextContent("WRITE_OPS_UPSTREAM");
    expect(screen.getByTestId("write-result-detail")).toHaveTextContent("绝不自动重放");
    expect(screen.getByTestId("write-ops-panel")).toHaveAttribute("data-write-gate", "yellow");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it("shows preflight failures honestly and keeps confirm unavailable", async () => {
    renderPanel();
    invokeMock.mockRejectedValueOnce({ code: "SF_AUTH_STALE" });
    fireEvent.click(screen.getByTestId("write-preflight-button"));
    await screen.findByTestId("write-preflight-error");
    expect(screen.getByTestId("write-preflight-error-code")).toHaveTextContent("SF_AUTH_STALE");
    expect(screen.getByTestId("write-ops-panel")).toHaveAttribute("data-write-gate", "yellow");
    expect(screen.queryByTestId("write-confirm-button")).toBeNull();
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it("drops preflight state when factory or project scope changes", async () => {
    const { rerender } = renderPanel();
    await runPreflightAndShow(makePreflight());
    rerender(
      <SessionWriteOpsPanel sessionId="sess-1" factoryId="factory-2" projectId="project-1" />,
    );
    await waitFor(() =>
      expect(screen.queryByTestId("write-preflight-snapshot")).toBeNull(),
    );
    expect(screen.queryByTestId("write-confirm-button")).toBeNull();

    await runPreflightAndShow(makePreflight({ factoryId: "factory-2" }));
    rerender(
      <SessionWriteOpsPanel sessionId="sess-1" factoryId="factory-2" projectId="project-2" />,
    );
    await waitFor(() =>
      expect(screen.queryByTestId("write-preflight-snapshot")).toBeNull(),
    );
    expect(screen.queryByTestId("write-confirm-button")).toBeNull();
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it("drops receipt and preflight snapshot when the action changes", async () => {
    renderPanel();
    await runPreflightAndShow(makePreflight());
    fireEvent.change(screen.getByTestId("write-basis-input"), { target: { value: "ok" } });
    fireEvent.click(screen.getByTestId("write-confirm-checkbox"));
    invokeMock.mockResolvedValueOnce(makeReceipt());
    fireEvent.click(screen.getByTestId("write-confirm-button"));
    await screen.findByTestId("write-confirm-receipt");

    fireEvent.click(screen.getByTestId("write-action-resume"));
    await waitFor(() =>
      expect(screen.queryByTestId("write-confirm-receipt")).toBeNull(),
    );
    expect(screen.queryByTestId("write-preflight-snapshot")).toBeNull();

    fireEvent.click(screen.getByTestId("write-action-approve"));
    await runPreflightAndShow(makePreflight());
    fireEvent.click(screen.getByTestId("write-action-reject"));
    await waitFor(() =>
      expect(screen.queryByTestId("write-preflight-snapshot")).toBeNull(),
    );
    expect(screen.queryByTestId("write-confirm-button")).toBeNull();
    expect(invokeMock).toHaveBeenCalledTimes(3);
  });

  it("drops preflight state when the selected session changes", async () => {
    const { rerender } = renderPanel();
    await runPreflightAndShow(makePreflight());
    rerender(
      <SessionWriteOpsPanel sessionId="sess-2" factoryId="factory-1" projectId="project-1" />,
    );
    await waitFor(() =>
      expect(screen.queryByTestId("write-preflight-snapshot")).toBeNull(),
    );
    expect(screen.queryByTestId("write-confirm-button")).toBeNull();
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });
});

describe("SessionDetailSection wiring", () => {
  it("mounts the write panel with the selected scope and session without write invokes on render", async () => {
    useWorkbenchStore.setState({
      ...INITIAL_WORKBENCH_STATE,
      selectedFactoryId: "factory-1",
      selectedProjectId: "project-1",
    });
    invokeMock.mockImplementation((command: string) =>
      command === "desktop_get_status"
        ? Promise.resolve(HOST_STATUS)
        : Promise.reject(new Error(`unexpected command: ${command}`)),
    );
    const client = createDesktopQueryClient();
    render(
      <QueryClientProvider client={client}>
        <ViewSourcesProvider sources={createFixtureViewSources()}>
          <SessionDetailSection />
        </ViewSourcesProvider>
      </QueryClientProvider>,
    );

    await screen.findByTestId("write-ops-panel");
    await waitFor(() =>
      expect(screen.getByTestId("session-fact-value-id")).toHaveTextContent("sess-1"),
    );
    expect(screen.getByTestId("write-scope-summary")).toHaveTextContent("sess-1");
    expect(screen.getByTestId("write-scope-summary")).toHaveTextContent("factory-1");
    expect(invokeMock).not.toHaveBeenCalledWith("sf_write_preflight", expect.anything());
    expect(invokeMock).not.toHaveBeenCalledWith("sf_write_confirm", expect.anything());

    invokeMock.mockResolvedValueOnce(makePreflight());
    fireEvent.click(screen.getByTestId("write-preflight-button"));
    await screen.findByTestId("write-preflight-snapshot");
    expect(invokeMock).toHaveBeenCalledWith("sf_write_preflight", {
      sessionId: "sess-1",
      action: "approve",
      factoryId: "factory-1",
      projectId: "project-1",
    });
  });
});
