/**
 * Renderer-side mirrors of the Rust IPC DTOs registered by M1-04b
 * (`apps/desktop/src-tauri/src/lib.rs`).
 *
 * Every Rust DTO carries `#[serde(rename_all = "camelCase")]`, so the field
 * names below are the exact wire names. No DTO carries credentials, tokens or
 * absolute paths; `AdHubSummaryDto.tokenPresent` is a boolean only.
 *
 * Numeric fields mirror Rust `u64` / `i64` as JS `number`. All currently
 * emitted values (PA sequence numbers, task versions, lease epochs,
 * `PRAGMA user_version`) are far below 2^53.
 */

/** Arbitrary JSON forwarded verbatim from PA (`serde_json::Value`). */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** `DesktopSkeletonStatus` — `desktop_get_status`. */
export interface DesktopSkeletonStatus {
  readonly appName: string;
  readonly version: string;
  readonly stage: string;
  readonly transportMode: string;
  readonly sfStatus: string;
  readonly paStatus: string;
  readonly adHubStatus: string;
  readonly routingObserverStatus: string;
  readonly trayConfigured: boolean;
  readonly cspConfigured: boolean;
}

/**
 * `LeaseState::as_str()` in `pa_client.rs` has exactly two variants; no default
 * is ever invented. A drift in the host breaks `typecheck` here on purpose.
 */
export type PaLeaseState = "known" | "unknown";

/** `PaLeaseViewDto` — desensitized lease projection for one task. */
export interface PaLeaseViewDto {
  readonly state: PaLeaseState;
  readonly epoch: number | null;
  readonly holder: string | null;
  readonly expiresAt: number | null;
  readonly truncated: boolean;
}

/** `PaGoalDto`. */
export interface PaGoalDto {
  readonly id: string;
  readonly title: string;
  readonly acceptance: string;
  readonly priority: number;
  readonly status: string | null;
}

/** `PaDecisionDto`. */
export interface PaDecisionDto {
  readonly id: string;
  readonly goalId: string;
  readonly sourceRef: string;
  readonly summary: string;
}

/** `PaTaskDto`. */
export interface PaTaskDto {
  readonly id: string;
  readonly goalId: string;
  readonly title: string;
  readonly owner: string;
  readonly dependsOn: readonly string[];
  readonly version: number;
  readonly status: string;
  readonly delegation: JsonValue | null;
  readonly evidence: readonly JsonValue[];
  readonly exception: string | null;
  readonly observedAt: string | null;
  readonly waitingFor: readonly string[];
  readonly lease: PaLeaseViewDto;
}

/** `PaBriefDto` — `pa_get_brief`. */
export interface PaBriefDto {
  readonly sequence: number;
  readonly goals: readonly PaGoalDto[];
  readonly decisions: readonly PaDecisionDto[];
  readonly tasks: readonly PaTaskDto[];
}

/** `PaHistoryEntryDto`. */
export interface PaHistoryEntryDto {
  readonly seq: number;
  readonly kind: string;
  readonly id: string;
  readonly at: string;
  readonly action: string;
  readonly data: JsonValue;
}

/** `PaHistoryPageDto` — `pa_get_history`. */
export interface PaHistoryPageDto {
  readonly entries: readonly PaHistoryEntryDto[];
  readonly pageLimitReached: boolean;
  readonly nextAfter: number | null;
}

/** `PaProjectDto`. */
export interface PaProjectDto {
  readonly id: string;
  readonly factoryId: string;
  readonly riskLevel: string | null;
  readonly baseSha: string | null;
  readonly checks: readonly string[];
}

/** `PaProjectsDto` — `pa_get_projects`. */
export interface PaProjectsDto {
  readonly projects: readonly PaProjectDto[];
}

/** `AdHubSummaryDto` — `ad_probe_hub`; never carries the descriptor token. */
export interface AdHubSummaryDto {
  readonly baseUrl: string;
  readonly endpointId: string;
  readonly schemaVersion: number;
  readonly tokenPresent: boolean;
}

/** `DesktopDbStatus` — `desktop_get_db_status`. */
export interface DesktopDbStatus {
  readonly userVersion: number;
  readonly supportedSchemaVersion: number;
}

/**
 * `IpcCommandError` — the rejection payload of every `Result<_, IpcCommandError>`
 * command. `Option` fields are omitted by serde when `None`, hence optional.
 */
export interface IpcCommandError {
  readonly code: string;
  readonly cliCode?: string;
  readonly detectedNode?: string;
  readonly foundVersion?: number;
  readonly supportedVersion?: number;
}

/** M2-01 controlled SF session write actions (`write_ops.rs`). */
export type WriteAction = "approve" | "reject" | "resume" | "cancel" | "reconcile";

export const WRITE_ACTIONS: readonly WriteAction[] = [
  "approve",
  "reject",
  "resume",
  "cancel",
  "reconcile",
];

/** `WriteSnapshotDto` — sanitized snapshot of the SF session at preflight. */
export interface WriteSnapshotDto {
  readonly sessionId: string;
  readonly factoryId: string;
  readonly projectId: string;
  readonly specId: string;
  readonly status: string;
  readonly currentStage: string | null;
  readonly approved: boolean | null;
  readonly updatedAt: string | null;
  readonly healthStatus: string;
  readonly healthReason: string | null;
  readonly lastSeq: number;
  readonly approvalProvenance: string;
  readonly waitReason: string | null;
  readonly waitSince: string | null;
  readonly approvalId: string | null;
  readonly actionsKind: string | null;
  readonly nextAction: string | null;
  readonly receiptDigest: string | null;
  readonly relatedRunId: string | null;
  readonly error: string | null;
  readonly revision: number;
}

/** `ReconcilePreflightDto` — SF reconcile dry-run result (`snapshotDigest` is the confirm token). */
export interface ReconcilePreflightDto {
  readonly snapshotDigest: string | null;
  readonly classification: string | null;
  readonly canApply: boolean;
  readonly applied: boolean;
  readonly holds: readonly string[];
  readonly reason: string | null;
  readonly previousStatus: string | null;
  readonly newStatus: string | null;
  readonly proposedStatus: string | null;
  readonly lastSeq: number | null;
  readonly mode: string | null;
}

/** `WritePreflightDto` — `sf_write_preflight`. */
export interface WritePreflightDto {
  readonly sessionId: string;
  readonly action: string;
  readonly factoryId: string;
  readonly projectId: string | null;
  readonly confirmDigest: string;
  readonly expectedRevision: number;
  readonly blocked: boolean;
  readonly blockReasonCode: string | null;
  readonly blockReason: string | null;
  readonly needsReconciliation: boolean;
  readonly requiresGrantRef: boolean;
  readonly snapshot: WriteSnapshotDto;
  readonly reconcile: ReconcilePreflightDto | null;
}

/** `WriteConfirmDto` — `sf_write_confirm` receipt. */
export interface WriteConfirmDto {
  readonly action: string;
  readonly sessionId: string;
  readonly factoryId: string;
  readonly httpStatus: number;
  readonly outcome: string;
  readonly applied: boolean;
  readonly status: string | null;
  readonly reason: string | null;
  readonly classification: string | null;
  readonly holds: readonly string[];
  readonly newStatus: string | null;
}

/** Arguments for `sf_write_preflight` (camelCase wire names). */
export interface SfWritePreflightArgs {
  readonly sessionId: string;
  readonly action: WriteAction;
  readonly factoryId: string | null;
  readonly projectId: string | null;
}

/** Arguments for `sf_write_confirm` (camelCase wire names). */
export interface SfWriteConfirmArgs {
  readonly sessionId: string;
  readonly action: WriteAction;
  readonly factoryId: string | null;
  readonly projectId: string | null;
  readonly confirmDigest: string;
  readonly expectedRevision: number;
  readonly basis: string | null;
  readonly grantRef: string | null;
  readonly expectedSnapshot: string | null;
}
