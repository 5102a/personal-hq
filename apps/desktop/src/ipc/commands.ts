import type {
  AdHubSummaryDto,
  BotCatalogDto,
  PaAcceptanceReworkDto,
  PaAdjustmentExecutionDto,
  PaChangeBriefingDto,
  PaDecisionInboxDto,
  PaDeliveryAcceptanceDto,
  PaOutcomeProgressDto,
  CheckpointsResponseDto,
  DesktopDbStatus,
  DesktopSkeletonStatus,
  FlowRunsResponseDto,
  FlowsResponseDto,
  PaBriefDto,
  PaGoalDraftArgs,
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
  SfBotCatalogArgs,
  SfWriteConfirmArgs,
  SfWritePreflightArgs,
  TraceReplayMode,
  TraceStreamBatchDto,
  TraceTimelineDto,
  TracesResponseDto,
  WriteConfirmDto,
  WritePreflightDto,
} from "./dto";

/**
 * The only IPC commands the Rust host registers (`generate_handler!` in
 * `apps/desktop/src-tauri/src/lib.rs`). `commands.test.ts` fails when this list
 * drifts from the host, so a new host command cannot silently bypass the
 * typed contract.
 */
export const IPC_COMMAND_NAMES = [
  "desktop_get_status",
  "desktop_window_hide",
  "desktop_app_quit",
  "pa_get_brief",
  "pa_get_history",
  "pa_get_projects",
  "pa_get_operating_view",
  "pa_adjustment_execution",
  "pa_delivery_acceptance",
  "pa_outcome_progress",
  "pa_acceptance_rework",
  "pa_decision_inbox",
  "pa_change_briefing",
  "pa_get_sync_status",
  "pa_goal_workspace",
  "pa_goal_draft",
  "pa_goal_revise_confirm",
  "pa_goal_proposal_preview",
  "pa_goal_proposal_confirm",
  "ad_probe_hub",
  "desktop_get_db_status",
  "sf_write_preflight",
  "sf_write_confirm",
  "sf_list_flows",
  "sf_list_flow_runs",
  "sf_list_checkpoints",
  "sf_list_traces",
  "sf_get_trace_timeline",
  "sf_resume_trace_stream",
  "sf_bot_catalog",
] as const;

export type IpcCommandName = (typeof IPC_COMMAND_NAMES)[number];

/** No argument payload: the wrapper calls `invoke(name)` with one argument. */
export type NoArgs = undefined;

/**
 * Per-command argument and result contract. Keys must cover every registered
 * command name; the exhaustiveness guard below breaks `typecheck` otherwise.
 */
export interface IpcCommandMap {
  desktop_get_status: { args: NoArgs; result: DesktopSkeletonStatus };
  desktop_window_hide: { args: NoArgs; result: void };
  desktop_app_quit: { args: NoArgs; result: void };
  pa_get_brief: { args: NoArgs; result: PaBriefDto };
  pa_get_history: { args: { readonly after: number }; result: PaHistoryPageDto };
  pa_get_projects: { args: NoArgs; result: PaProjectsDto };
  pa_get_operating_view: { args: NoArgs; result: PaOperatingViewDto };
  pa_adjustment_execution: { args: NoArgs; result: PaAdjustmentExecutionDto };
  pa_delivery_acceptance: { args: NoArgs; result: PaDeliveryAcceptanceDto };
  pa_outcome_progress: { args: NoArgs; result: PaOutcomeProgressDto };
  pa_acceptance_rework: { args: NoArgs; result: PaAcceptanceReworkDto };
  pa_decision_inbox: { args: NoArgs; result: PaDecisionInboxDto };
  pa_change_briefing: { args: NoArgs; result: PaChangeBriefingDto };
  pa_get_sync_status: { args: NoArgs; result: PaSyncStatusDto };
  pa_goal_workspace: { args: NoArgs; result: PaGoalWorkspaceDto };
  pa_goal_draft: { args: PaGoalDraftArgs; result: PaGoalDraftResultDto };
  pa_goal_revise_confirm: {
    args: PaGoalReviseConfirmArgs;
    result: PaGoalReviseConfirmDto;
  };
  pa_goal_proposal_preview: {
    args: PaGoalProposalPreviewArgs;
    result: PaGoalProposalPreviewResultDto;
  };
  pa_goal_proposal_confirm: {
    args: PaGoalProposalConfirmArgs;
    result: PaGoalProposalConfirmDto;
  };
  ad_probe_hub: { args: NoArgs; result: AdHubSummaryDto };
  desktop_get_db_status: { args: NoArgs; result: DesktopDbStatus };
  sf_write_preflight: { args: SfWritePreflightArgs; result: WritePreflightDto };
  sf_write_confirm: { args: SfWriteConfirmArgs; result: WriteConfirmDto };
  sf_list_flows: {
    args: { readonly factoryId: string; readonly projectId: string };
    result: FlowsResponseDto;
  };
  sf_list_flow_runs: {
    args: { readonly factoryId: string; readonly projectId: string };
    result: FlowRunsResponseDto;
  };
  sf_list_checkpoints: {
    args: { readonly factoryId: string; readonly projectId: string };
    result: CheckpointsResponseDto;
  };
  sf_list_traces: {
    args: { readonly factoryId: string; readonly projectId: string };
    result: TracesResponseDto;
  };
  sf_get_trace_timeline: {
    args: {
      readonly factoryId: string;
      readonly projectId: string;
      readonly runId: string;
      readonly afterSeq: number | null;
      readonly atSeq: number | null;
      readonly mode: TraceReplayMode;
    };
    result: TraceTimelineDto;
  };
  sf_resume_trace_stream: {
    args: {
      readonly factoryId: string;
      readonly projectId: string;
      readonly runId: string;
      readonly afterSeq: number;
      readonly maxEvents: number | null;
      readonly idleMs: number | null;
    };
    result: TraceStreamBatchDto;
  };
  sf_bot_catalog: { args: SfBotCatalogArgs; result: BotCatalogDto };
}

type UncoveredCommand = Exclude<IpcCommandName, keyof IpcCommandMap>;

/**
 * Fail-closed compile-time guard: assigning `true` only type-checks while every
 * registered command has a contract entry.
 */
export const IPC_CONTRACT_IS_EXHAUSTIVE: UncoveredCommand extends never ? true : false = true;

/**
 * Explicit write/confirmation commands. SF preflight only reads (plus SF's
 * read-only reconcile dry-run) and SF confirm sends at most one write POST;
 * the PA confirmation commands are explicit, digest-gated append-only writes.
 * PA workspace/draft/preview stay outside this list and never mutate.
 */
export const MUTATION_IPC_COMMANDS: readonly IpcCommandName[] = [
  "sf_write_preflight",
  "sf_write_confirm",
  "pa_goal_revise_confirm",
  "pa_goal_proposal_confirm",
];
