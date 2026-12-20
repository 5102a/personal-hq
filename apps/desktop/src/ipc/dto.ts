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
  readonly projectId: string | null;
  readonly specId: string | null;
  readonly status: string;
  readonly currentStage: string | null;
  readonly approved: boolean | null;
  readonly updatedAt: string | null;
  readonly healthStatus: string | null;
  readonly healthReason: string | null;
  readonly lastSeq: number | null;
  readonly approvalProvenance: string;
  readonly waitReason: string | null;
  readonly approvalId: string | null;
  readonly actionsKind: string | null;
  readonly nextAction: string | null;
  readonly receiptDigest: string | null;
  readonly relatedRunId: string | null;
  readonly error: string | null;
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
  readonly holds: readonly string[] | null;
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

/** Health status derived from SF's read-only agents endpoint. */
export type BotHealthStatus = "healthy" | "degraded" | "offline" | "unknown";

/** `BotTargetDto` — provider + resolved model/effort for one role target. */
export interface BotTargetDto {
  readonly provider: string | null;
  readonly model: string | null;
  readonly reasoningEffort: string | null;
}

/** `BotCapabilitiesDto` — null allow/read/write lists mean "not declared". */
export interface BotCapabilitiesDto {
  readonly toolsAllow: readonly string[] | null;
  readonly toolsDeny: readonly string[];
  readonly mcpAllow: readonly string[] | null;
  readonly mcpDeny: readonly string[];
  readonly skills: readonly string[];
  readonly readDirs: readonly string[] | null;
  readonly writeDirs: readonly string[] | null;
  readonly denyDirs: readonly string[];
}

/** `BotProviderDto` — desensitized provider projection. */
export interface BotProviderDto {
  readonly id: string;
  readonly kind: string | null;
  readonly preset: string | null;
  readonly model: string | null;
  readonly reasoningEffort: string | null;
  readonly peer: string | null;
  readonly agentId: string | null;
  readonly remoteMode: string | null;
  readonly fromSharedPool: boolean | null;
  readonly health: BotHealthStatus;
  readonly healthDetail: string | null;
  readonly redactedFields: readonly string[];
}

/** `BotRoleDto` — role profile projection (no persona text or file paths). */
export interface BotRoleDto {
  readonly name: string;
  readonly primary: BotTargetDto | null;
  readonly fallback: readonly BotTargetDto[];
  readonly model: string | null;
  readonly reasoningEffort: string | null;
  readonly escalateAfterFailures: number | null;
  readonly nativeAgent: string | null;
  readonly sourceFormat: string | null;
  readonly personaTitle: string | null;
  readonly capabilities: BotCapabilitiesDto | null;
  readonly health: BotHealthStatus;
  readonly redactedFields: readonly string[];
}

/** `BotRoleOverrideDto` — pipeline/work-order role override projection. */
export interface BotRoleOverrideDto {
  readonly primary: BotTargetDto | null;
  readonly fallback: readonly BotTargetDto[] | null;
  readonly model: string | null;
  readonly reasoningEffort: string | null;
  readonly nativeAgent: string | null;
  readonly capabilities: BotCapabilitiesDto | null;
}

/** `BotProjectDto` — project defaults relevant to inheritance. */
export interface BotProjectDto {
  readonly id: string;
  readonly name: string | null;
  readonly defaultPipeline: string | null;
  readonly riskLevel: string | null;
  readonly forbiddenPaths: readonly string[] | null;
  readonly allowedPaths: readonly string[] | null;
  readonly capabilities: BotCapabilitiesDto | null;
}

/** `BotPipelineDto` — pipeline roles/overrides projection. */
export interface BotPipelineDto {
  readonly id: string;
  readonly name: string | null;
  readonly stages: readonly string[] | null;
  readonly reasoningEffort: string | null;
  readonly roles: Readonly<Record<string, string>> | null;
  readonly roleOverrides: Readonly<Record<string, BotRoleOverrideDto>> | null;
}

/** `BotWorkOrderSummaryDto` — SF exposes summaries only (no detail GET). */
export interface BotWorkOrderSummaryDto {
  readonly id: string;
  readonly title: string | null;
  readonly riskLevel: string | null;
  readonly projectId: string | null;
  readonly pipelineId: string | null;
  readonly detailAvailable: boolean;
}

/** `BotCatalogHealthDto` — Aether Hub health only (no paths/base URLs). */
export interface BotCatalogHealthDto {
  readonly aetherHubOnline: boolean | null;
  readonly source: string;
  readonly detail: string | null;
}

/** `BotCatalogDto` — `sf_bot_catalog` read-only snapshot. */
export interface BotCatalogDto {
  readonly factoryId: string;
  readonly factoryName: string | null;
  readonly transportMode: string | null;
  readonly providers: readonly BotProviderDto[];
  readonly roles: readonly BotRoleDto[];
  readonly projects: readonly BotProjectDto[];
  readonly pipelines: readonly BotPipelineDto[];
  readonly workOrders: readonly BotWorkOrderSummaryDto[];
  readonly health: BotCatalogHealthDto;
  readonly gaps: readonly string[];
}

/** Arguments for `sf_bot_catalog` (camelCase wire names). */
export interface SfBotCatalogArgs {
  readonly factoryId: string | null;
}
