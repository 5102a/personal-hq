import type {
  AdHubSummaryDto,
  BotCatalogDto,
  DesktopDbStatus,
  DesktopSkeletonStatus,
  PaBriefDto,
  PaHistoryPageDto,
  PaProjectsDto,
  SfBotCatalogArgs,
  SfWriteConfirmArgs,
  SfWritePreflightArgs,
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
  "ad_probe_hub",
  "desktop_get_db_status",
  "sf_write_preflight",
  "sf_write_confirm",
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
  ad_probe_hub: { args: NoArgs; result: AdHubSummaryDto };
  desktop_get_db_status: { args: NoArgs; result: DesktopDbStatus };
  sf_write_preflight: { args: SfWritePreflightArgs; result: WritePreflightDto };
  sf_write_confirm: { args: SfWriteConfirmArgs; result: WriteConfirmDto };
  sf_bot_catalog: { args: SfBotCatalogArgs; result: BotCatalogDto };
}

type UncoveredCommand = Exclude<IpcCommandName, keyof IpcCommandMap>;

/**
 * Fail-closed compile-time guard: assigning `true` only type-checks while every
 * registered command has a contract entry.
 */
export const IPC_CONTRACT_IS_EXHAUSTIVE: UncoveredCommand extends never ? true : false = true;

/**
 * M2-01 controlled write surface. Only these two commands can mutate SF state
 * (preflight itself only reads, plus SF's read-only reconcile dry-run; confirm
 * sends at most one write POST). The list is explicit so the renderer can
 * treat them differently from read-only commands.
 */
export const MUTATION_IPC_COMMANDS: readonly IpcCommandName[] = [
  "sf_write_preflight",
  "sf_write_confirm",
];
