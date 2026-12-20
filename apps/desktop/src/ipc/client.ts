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
  PaBriefDto,
  PaHistoryPageDto,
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

/**
 * M2-04 read-only PA sync reconciliation snapshot. Composed on the host from
 * `brief` plus one bounded `history` window; no write op or daemon start.
 */
export function paGetSyncStatus(): Promise<PaSyncStatusDto> {
  return invokeCommand("pa_get_sync_status", undefined);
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
