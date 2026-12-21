import { invoke } from "@tauri-apps/api/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DesktopIpcError,
  adProbeHub,
  desktopAppQuit,
  desktopGetDbStatus,
  desktopGetStatus,
  desktopWindowHide,
  isDesktopIpcError,
  paGetAcceptanceRework,
  paGetAdjustmentExecution,
  paGetBrief,
  paGetChangeBriefing,
  paGetDecisionInbox,
  paGetDeliveryAcceptance,
  paGetGoalWorkspace,
  paGetOutcomeProgress,
  paGoalDraft,
  paGoalProposalConfirm,
  paGoalProposalPreview,
  paGoalReviseConfirm,
  paGetHistory,
  paGetOperatingView,
  paGetProjects,
  paGetSyncStatus,
  sfBotCatalog,
  sfGetTraceTimeline,
  sfListCheckpoints,
  sfListFlowRuns,
  sfListFlows,
  sfListTraces,
  sfResumeTraceStream,
  sfWriteConfirm,
  sfWritePreflight,
} from "./client";
import { RENDERER_ERROR_CODES } from "./errors";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

const mockedInvoke = vi.mocked(invoke);

const PREFLIGHT_ARGS = {
  sessionId: "sess-1",
  action: "approve" as const,
  factoryId: "factory-1",
  projectId: "project-1",
};

const CONFIRM_ARGS = {
  ...PREFLIGHT_ARGS,
  confirmDigest: "a".repeat(64),
  expectedRevision: 3,
  basis: "synthetic basis",
  grantRef: null,
  expectedSnapshot: null,
};

const PA_DRAFT_ARGS = {
  text: "再加一条限制：不要中断已经在制的任务",
  decider: "user-synthetic",
  goalId: "goal-1",
};

const PA_REVISE_CONFIRM_ARGS = {
  goalId: "goal-1",
  text: PA_DRAFT_ARGS.text,
  decider: "user-synthetic",
  idempotencyKey: "rev-1",
  confirmDigest: "b".repeat(64),
};

const PA_PREVIEW_ARGS = {
  goalId: "goal-1",
  text: "本地影音优先，AD 串流等待新版 AD",
  decider: "user-synthetic",
  proposalId: null,
  acceptanceChange: null,
};

const PA_PROPOSAL_CONFIRM_ARGS = {
  goalId: "goal-1",
  text: PA_PREVIEW_ARGS.text,
  decider: "user-synthetic",
  idempotencyKey: "dir-1",
  confirmDigest: "c".repeat(64),
  proposalId: "prop-1",
  acceptanceChange: "显式新验收",
};

/** Command name paired with the wrapper and the exact payload it must send. */
const COMMAND_WRAPPERS: readonly (readonly [string, () => Promise<unknown>, readonly unknown[]])[] = [
  ["desktop_get_status", desktopGetStatus, []],
  ["desktop_window_hide", desktopWindowHide, []],
  ["desktop_app_quit", desktopAppQuit, []],
  ["pa_get_brief", paGetBrief, []],
  ["pa_get_history", async () => paGetHistory(0), [{ after: 0 }]],
  ["pa_get_projects", paGetProjects, []],
  ["pa_get_operating_view", paGetOperatingView, []],
  ["pa_adjustment_execution", paGetAdjustmentExecution, []],
  ["pa_delivery_acceptance", paGetDeliveryAcceptance, []],
  ["pa_outcome_progress", paGetOutcomeProgress, []],
  ["pa_acceptance_rework", paGetAcceptanceRework, []],
  ["pa_decision_inbox", paGetDecisionInbox, []],
  ["pa_change_briefing", paGetChangeBriefing, []],
  ["pa_get_sync_status", paGetSyncStatus, []],
  ["pa_goal_workspace", paGetGoalWorkspace, []],
  ["pa_goal_draft", async () => paGoalDraft(PA_DRAFT_ARGS), [PA_DRAFT_ARGS]],
  [
    "pa_goal_revise_confirm",
    async () => paGoalReviseConfirm(PA_REVISE_CONFIRM_ARGS),
    [PA_REVISE_CONFIRM_ARGS],
  ],
  [
    "pa_goal_proposal_preview",
    async () => paGoalProposalPreview(PA_PREVIEW_ARGS),
    [PA_PREVIEW_ARGS],
  ],
  [
    "pa_goal_proposal_confirm",
    async () => paGoalProposalConfirm(PA_PROPOSAL_CONFIRM_ARGS),
    [PA_PROPOSAL_CONFIRM_ARGS],
  ],
  ["ad_probe_hub", adProbeHub, []],
  ["desktop_get_db_status", desktopGetDbStatus, []],
  ["sf_write_preflight", async () => sfWritePreflight(PREFLIGHT_ARGS), [PREFLIGHT_ARGS]],
  ["sf_write_confirm", async () => sfWriteConfirm(CONFIRM_ARGS), [CONFIRM_ARGS]],
  [
    "sf_list_flows",
    async () => sfListFlows("factory-a", "proj-a"),
    [{ factoryId: "factory-a", projectId: "proj-a" }],
  ],
  [
    "sf_list_flow_runs",
    async () => sfListFlowRuns("factory-a", "proj-a"),
    [{ factoryId: "factory-a", projectId: "proj-a" }],
  ],
  [
    "sf_list_checkpoints",
    async () => sfListCheckpoints("factory-a", "proj-a"),
    [{ factoryId: "factory-a", projectId: "proj-a" }],
  ],
  [
    "sf_list_traces",
    async () => sfListTraces("factory-a", "proj-a"),
    [{ factoryId: "factory-a", projectId: "proj-a" }],
  ],
  [
    "sf_get_trace_timeline",
    async () => sfGetTraceTimeline("factory-a", "proj-a", "run-1"),
    [
      {
        factoryId: "factory-a",
        projectId: "proj-a",
        runId: "run-1",
        afterSeq: null,
        atSeq: null,
        mode: "first_anomaly",
      },
    ],
  ],
  [
    "sf_resume_trace_stream",
    async () => sfResumeTraceStream("factory-a", "proj-a", "run-1", 7),
    [
      {
        factoryId: "factory-a",
        projectId: "proj-a",
        runId: "run-1",
        afterSeq: 7,
        maxEvents: null,
        idleMs: null,
      },
    ],
  ],
  ["sf_bot_catalog", async () => sfBotCatalog(null), [{ factoryId: null }]],
];

function enableTauriRuntime(): void {
  (window as unknown as { __TAURI_INTERNALS__?: Record<string, never> }).__TAURI_INTERNALS__ = {};
}

async function rejectionOf(promise: Promise<unknown>): Promise<DesktopIpcError> {
  try {
    await promise;
  } catch (error: unknown) {
    if (isDesktopIpcError(error)) {
      return error;
    }
    throw new Error("expected a DesktopIpcError rejection");
  }
  throw new Error("expected a rejection");
}

beforeEach(() => {
  mockedInvoke.mockReset();
});

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("typed IPC client without a Tauri runtime", () => {
  for (const [name, call] of COMMAND_WRAPPERS) {
    it(`fails closed for ${name} instead of returning offline data`, async () => {
      const error = await rejectionOf(call());
      expect(error.view.code).toBe(RENDERER_ERROR_CODES.hostUnavailable);
      expect(mockedInvoke).not.toHaveBeenCalled();
    });
  }
});

describe("typed IPC client with a Tauri runtime", () => {
  it("invokes each command by its registered host name", async () => {
    enableTauriRuntime();
    for (const [name, call, payload] of COMMAND_WRAPPERS) {
      mockedInvoke.mockResolvedValueOnce(undefined);
      await call();
      expect(mockedInvoke).toHaveBeenLastCalledWith(name, ...payload);
    }
    expect(mockedInvoke).toHaveBeenCalledTimes(COMMAND_WRAPPERS.length);
  });

  it("sends no payload for argument-free commands", async () => {
    enableTauriRuntime();
    mockedInvoke.mockResolvedValueOnce({ appName: "Personal HQ" });
    await desktopGetStatus();
    expect(mockedInvoke.mock.calls[0]).toEqual(["desktop_get_status"]);
  });

  it("sends the history cursor as the host expects it", async () => {
    enableTauriRuntime();
    mockedInvoke.mockResolvedValueOnce({ entries: [], pageLimitReached: false, nextAfter: null });
    await paGetHistory(42);
    expect(mockedInvoke).toHaveBeenCalledWith("pa_get_history", { after: 42 });
  });

  it("normalizes a structured host rejection", async () => {
    enableTauriRuntime();
    mockedInvoke.mockRejectedValueOnce({ code: "PA_CLI_REJECTED", cliCode: "lease_expired" });
    const error = await rejectionOf(paGetBrief());
    expect(error.view.code).toBe("PA_CLI_REJECTED");
    expect(error.view.cliCode).toBe("lease_expired");
    expect(error.view.opaque).toBe(false);
  });

  it("normalizes the host-side PA request validation rejection", async () => {
    enableTauriRuntime();
    mockedInvoke.mockRejectedValueOnce({ code: "PA_REQUEST_INVALID" });
    const error = await rejectionOf(
      paGoalDraft({ text: "x", decider: "bad decider", goalId: null }),
    );
    expect(error.view.code).toBe("PA_REQUEST_INVALID");
    expect(error.view.opaque).toBe(false);
  });

  it("normalizes a plain string rejection without inventing a host code", async () => {
    enableTauriRuntime();
    mockedInvoke.mockRejectedValueOnce("tray not registered");
    const error = await rejectionOf(desktopWindowHide());
    expect(error.view.code).toBe(RENDERER_ERROR_CODES.rejectedString);
    expect(error.view.rawMessage).toBe("tray not registered");
  });

  it("normalizes an unrecognized rejection payload", async () => {
    enableTauriRuntime();
    mockedInvoke.mockRejectedValueOnce({ unexpected: true });
    const error = await rejectionOf(adProbeHub());
    expect(error.view.code).toBe(RENDERER_ERROR_CODES.malformedRejection);
    expect(error.view.opaque).toBe(true);
  });

  it("returns the host payload unchanged on success", async () => {
    enableTauriRuntime();
    const status = {
      appName: "Personal HQ",
      version: "0.1.0",
      stage: "m1-01-skeleton",
      transportMode: "unknown",
      sfStatus: "unavailable",
      paStatus: "unavailable",
      adHubStatus: "unavailable",
      routingObserverStatus: "unavailable",
      trayConfigured: false,
      cspConfigured: false,
    };
    mockedInvoke.mockResolvedValueOnce(status);
    await expect(desktopGetStatus()).resolves.toEqual(status);
  });
});
