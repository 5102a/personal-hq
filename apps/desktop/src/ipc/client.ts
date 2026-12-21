import { invoke } from "@tauri-apps/api/core";
import type { IpcCommandMap, IpcCommandName } from "./commands";
import type {
  AdHubSummaryDto,
  BotCatalogDto,
  CheckpointsResponseDto,
  DesktopDbStatus,
  DesktopSkeletonStatus,
  FlowRunsResponseDto,
  FlowsResponseDto,
  PaAcceptanceReworkDto,
  PaAdjustmentExecutionDto,
  PaBriefDto,
  PaChangeBriefingDto,
  PaDecisionInboxDto,
  PaDeliveryAcceptanceDto,
  PaGoalDraftArgs,
  PaOutcomeProgressDto,
  PaGoalDraftResultDto,
  PaGoalProposalConfirmArgs,
  PaGoalProposalConfirmDto,
  PaGoalProposalPreviewArgs,
  PaGoalProposalPreviewResultDto,
  PaGoalReviseConfirmArgs,
  PaGoalReviseConfirmDto,
  PaGoalWorkspaceDto,
  PaHistoryPageDto,
  PaOperatingViewDto,
  PaProjectsDto,
  PaSyncStatusDto,
  SfWriteConfirmArgs,
  SfWritePreflightArgs,
  TraceReplayMode,
  TraceStreamBatchDto,
  TraceTimelineDto,
  TracesResponseDto,
  WriteConfirmDto,
  WritePreflightDto,
} from "./dto";
import {
  hostUnavailableView,
  presentIpcError,
  toIpcErrorView,
  type IpcErrorPresentation,
  type IpcErrorView,
} from "./errors";

/**
 * Typed IPC client for the read-only surface registered by M1-04b plus the
 * M2-01 controlled write commands (`sf_write_preflight` / `sf_write_confirm`).
 *
 * - Every failure becomes a `DesktopIpcError` carrying a normalized
 *   `IpcErrorView`; the renderer never sees a raw rejection.
 * - Without a Tauri runtime the call fails closed with
 *   `RENDERER_HOST_UNAVAILABLE` instead of returning fabricated offline data.
 * - No `fetch` / `WebSocket` / `EventSource`: loopback access stays in Rust.
 */
export class DesktopIpcError extends Error {
  readonly view: IpcErrorView;

  constructor(view: IpcErrorView) {
    super(`desktop ipc error: ${view.code}`);
    this.name = "DesktopIpcError";
    this.view = view;
  }
}

export function isDesktopIpcError(error: unknown): error is DesktopIpcError {
  return error instanceof DesktopIpcError;
}

/** Presentation for any thrown value; unknown shapes stay `unknown`. */
export function describeIpcError(error: unknown): IpcErrorPresentation {
  return presentIpcError(isDesktopIpcError(error) ? error.view : toIpcErrorView(error));
}

export function hasTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

async function invokeCommand<K extends IpcCommandName>(
  name: K,
  args: IpcCommandMap[K]["args"],
): Promise<IpcCommandMap[K]["result"]> {
  if (!hasTauriRuntime()) {
    throw new DesktopIpcError(hostUnavailableView());
  }
  try {
    // No-argument commands are invoked with a single argument so the host sees
    // no payload at all (same shape as the M1-01 skeleton calls).
    return args === undefined
      ? await invoke<IpcCommandMap[K]["result"]>(name)
      : await invoke<IpcCommandMap[K]["result"]>(name, args as Record<string, unknown>);
  } catch (rejection: unknown) {
    throw new DesktopIpcError(toIpcErrorView(rejection));
  }
}

export function desktopGetStatus(): Promise<DesktopSkeletonStatus> {
  return invokeCommand("desktop_get_status", undefined);
}

export function desktopWindowHide(): Promise<void> {
  return invokeCommand("desktop_window_hide", undefined);
}

export function desktopAppQuit(): Promise<void> {
  return invokeCommand("desktop_app_quit", undefined);
}

export function paGetBrief(): Promise<PaBriefDto> {
  return invokeCommand("pa_get_brief", undefined);
}

export function paGetHistory(after: number): Promise<PaHistoryPageDto> {
  return invokeCommand("pa_get_history", { after });
}

export function paGetProjects(): Promise<PaProjectsDto> {
  return invokeCommand("pa_get_projects", undefined);
}

/** KR1.5 read-only operating home (B1) and goal/OKR tree (B2). */
export function paGetOperatingView(): Promise<PaOperatingViewDto> {
  return invokeCommand("pa_get_operating_view", undefined);
}

/** KR1.6 read-only C2 three-state adjustment execution verification. */
export function paGetAdjustmentExecution(): Promise<PaAdjustmentExecutionDto> {
  return invokeCommand("pa_adjustment_execution", undefined);
}

/** KR1.4 F1 read-only delivery acceptance page data. */
export function paGetDeliveryAcceptance(): Promise<PaDeliveryAcceptanceDto> {
  return invokeCommand("pa_delivery_acceptance", undefined);
}

/** KR1.5 B3 read-only outcome-based progress snapshot. */
export function paGetOutcomeProgress(): Promise<PaOutcomeProgressDto> {
  return invokeCommand("pa_outcome_progress", undefined);
}

/** KR1.4 F2 read-only rework/recurrence tracking view. */
export function paGetAcceptanceRework(): Promise<PaAcceptanceReworkDto> {
  return invokeCommand("pa_acceptance_rework", undefined);
}

/** KR1.7 D1/D2 read-only decision inbox and revocable decision ledger. */
export function paGetDecisionInbox(): Promise<PaDecisionInboxDto> {
  return invokeCommand("pa_decision_inbox", undefined);
}

/** KR1.7 D3 read-only change-based briefing view. */
export function paGetChangeBriefing(): Promise<PaChangeBriefingDto> {
  return invokeCommand("pa_change_briefing", undefined);
}

/**
 * M2-04 read-only PA sync reconciliation snapshot. Composed on the host from
 * `brief` plus one bounded `history` window; no write op or daemon start.
 */
export function paGetSyncStatus(): Promise<PaSyncStatusDto> {
  return invokeCommand("pa_get_sync_status", undefined);
}

/** Read-only PA goal workspace with append-only revisions and adjustments. */
export function paGetGoalWorkspace(): Promise<PaGoalWorkspaceDto> {
  return invokeCommand("pa_goal_workspace", undefined);
}

/** A1 read-only draft; never persists until `paGoalReviseConfirm`. */
export function paGoalDraft(args: PaGoalDraftArgs): Promise<PaGoalDraftResultDto> {
  return invokeCommand("pa_goal_draft", args);
}

/** A1 explicit, digest-gated confirmation of a goal revision draft. */
export function paGoalReviseConfirm(
  args: PaGoalReviseConfirmArgs,
): Promise<PaGoalReviseConfirmDto> {
  return invokeCommand("pa_goal_revise_confirm", args);
}

/** C1 read-only direction adjustment preview; never persists until confirm. */
export function paGoalProposalPreview(
  args: PaGoalProposalPreviewArgs,
): Promise<PaGoalProposalPreviewResultDto> {
  return invokeCommand("pa_goal_proposal_preview", args);
}

/** C1 explicit, digest-gated confirmation of a direction adjustment. */
export function paGoalProposalConfirm(
  args: PaGoalProposalConfirmArgs,
): Promise<PaGoalProposalConfirmDto> {
  return invokeCommand("pa_goal_proposal_confirm", args);
}

export function adProbeHub(): Promise<AdHubSummaryDto> {
  return invokeCommand("ad_probe_hub", undefined);
}

export function desktopGetDbStatus(): Promise<DesktopDbStatus> {
  return invokeCommand("desktop_get_db_status", undefined);
}

export function sfWritePreflight(args: SfWritePreflightArgs): Promise<WritePreflightDto> {
  return invokeCommand("sf_write_preflight", args);
}

export function sfWriteConfirm(args: SfWriteConfirmArgs): Promise<WriteConfirmDto> {
  return invokeCommand("sf_write_confirm", args);
}

export function sfListFlows(factoryId: string, projectId: string): Promise<FlowsResponseDto> {
  return invokeCommand("sf_list_flows", { factoryId, projectId });
}

export function sfListFlowRuns(factoryId: string, projectId: string): Promise<FlowRunsResponseDto> {
  return invokeCommand("sf_list_flow_runs", { factoryId, projectId });
}

export function sfListCheckpoints(
  factoryId: string,
  projectId: string,
): Promise<CheckpointsResponseDto> {
  return invokeCommand("sf_list_checkpoints", { factoryId, projectId });
}

export function sfListTraces(factoryId: string, projectId: string): Promise<TracesResponseDto> {
  return invokeCommand("sf_list_traces", { factoryId, projectId });
}

export interface TraceTimelineOptions {
  readonly afterSeq?: number | null;
  readonly atSeq?: number | null;
  readonly mode?: TraceReplayMode;
}

export function sfGetTraceTimeline(
  factoryId: string,
  projectId: string,
  runId: string,
  options: TraceTimelineOptions = {},
): Promise<TraceTimelineDto> {
  return invokeCommand("sf_get_trace_timeline", {
    factoryId,
    projectId,
    runId,
    afterSeq: options.afterSeq ?? null,
    atSeq: options.atSeq ?? null,
    mode: options.mode ?? "first_anomaly",
  });
}

export interface TraceStreamOptions {
  readonly maxEvents?: number;
  readonly idleMs?: number;
}

export function sfResumeTraceStream(
  factoryId: string,
  projectId: string,
  runId: string,
  afterSeq: number,
  options: TraceStreamOptions = {},
): Promise<TraceStreamBatchDto> {
  return invokeCommand("sf_resume_trace_stream", {
    factoryId,
    projectId,
    runId,
    afterSeq,
    maxEvents: options.maxEvents ?? null,
    idleMs: options.idleMs ?? null,
  });
}

/**
 * M2-03 read-only Bot configuration catalog. `factoryId` is optional on the
 * wire (the host resolves SF's default factory when null).
 */
export function sfBotCatalog(factoryId: string | null = null): Promise<BotCatalogDto> {
  return invokeCommand("sf_bot_catalog", { factoryId });
}
