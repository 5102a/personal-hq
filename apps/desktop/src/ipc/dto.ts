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
  readonly goalId: string | null;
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

// ---------------------------------------------------------------------------
// A1/C1 goal revisions + direction adjustment DTOs (`goal-adjustments.ts`)
// ---------------------------------------------------------------------------

/** Shared editable goal fields (PA `GoalFields`). */
export interface PaGoalFieldsDto {
  readonly title: string;
  readonly owner: string;
  readonly acceptance: string;
  readonly priority: number;
  readonly constraints: readonly string[];
  readonly priorityNote?: string | null;
}

/** One append-only goal revision (`GoalRevision`). */
export interface PaGoalRevisionDto extends PaGoalFieldsDto {
  readonly id: string;
  readonly revision: number;
  readonly previousRevision: number | null;
  readonly decider: string;
  readonly source: string;
  readonly recordedAt: string | null;
}

/** One recorded revision/direction adjustment (`goal_adjustments` row). */
export interface PaGoalAdjustmentDto {
  readonly kind: string;
  readonly goalId: string;
  readonly baseRevision: number;
  readonly resultRevision: number;
  readonly decider: string;
  readonly createdAt: string;
  readonly result: JsonValue;
}

/** Current goal plus its full append-only revision/adjustment history. */
export interface PaGoalWorkspaceGoalDto extends PaGoalRevisionDto {
  readonly revisions: readonly PaGoalRevisionDto[];
  readonly adjustments: readonly PaGoalAdjustmentDto[];
}

/** `pa_goal_workspace`. */
export interface PaGoalWorkspaceDto {
  readonly goals: readonly PaGoalWorkspaceGoalDto[];
}

// ---------------------------------------------------------------------------
// KR1.5 read-only operating home + goal/OKR tree (`pa_get_operating_view`)
// ---------------------------------------------------------------------------

export type PaOperatingOriginDto = "synthetic" | "real" | "mixed" | "unknown";
export type PaOperatingAnswerStatusDto = "known" | "stale" | "unknown";
export type PaOperatingSourceStateDto = "fresh" | "stale" | "unreachable" | "unknown";

export interface PaOperatingSourceSnapshotDto {
  readonly id: string;
  readonly found: boolean;
  readonly label: string | null;
  readonly kind: string | null;
  readonly goalId: string | null;
  readonly locator: string | null;
  readonly state: PaOperatingSourceStateDto;
  readonly lastCheckedAt: string | null;
  readonly synthetic: boolean | null;
  readonly origin: "synthetic" | "real" | "unknown";
}

interface PaOperatingAnswerBaseDto {
  readonly status: PaOperatingAnswerStatusDto;
  readonly sourceRefs: readonly string[];
  readonly sources: readonly PaOperatingSourceSnapshotDto[];
}

export interface PaOperatingHomeDto {
  readonly origin: PaOperatingOriginDto;
  readonly currentGoal: PaOperatingAnswerBaseDto & {
    readonly goalId: string | null;
    readonly title: string | null;
    readonly owner: string | null;
  };
  readonly focusDelivery: PaOperatingAnswerBaseDto & {
    readonly focusId: string | null;
    readonly taskId: string | null;
    readonly title: string | null;
    readonly owner: string | null;
  };
  readonly progressEvidence: PaOperatingAnswerBaseDto & {
    readonly items: readonly string[];
  };
  readonly blocker: PaOperatingAnswerBaseDto & {
    readonly blockerId: string | null;
    readonly title: string | null;
    readonly blocks: string | null;
    readonly owner: string | null;
  };
  readonly nextStep: PaOperatingAnswerBaseDto & { readonly text: string | null };
  readonly owner: PaOperatingAnswerBaseDto & {
    readonly owners: readonly {
      readonly owner: string;
      readonly roles: readonly string[];
      readonly sourceRefs: readonly string[];
    }[];
  };
  readonly pendingDecision: PaOperatingAnswerBaseDto & {
    readonly decisionId: string | null;
    readonly title: string | null;
    readonly sourceRef: string | null;
  };
  readonly staleSources: readonly PaOperatingSourceSnapshotDto[];
}

export interface PaOperatingTaskArtifactDto {
  readonly id: string;
  readonly kind: string;
  readonly identity: string;
  readonly synthetic: boolean;
}

export interface PaOperatingTreeTaskDto {
  readonly identity: string;
  readonly id: string;
  readonly title: string;
  readonly owner: string;
  readonly status: string;
  readonly goalId: string | null;
  readonly projectId: string | null;
  readonly keyResultId: string | null;
  readonly dependsOn: readonly string[];
  readonly artifactRefs: readonly string[];
  readonly artifacts: readonly PaOperatingTaskArtifactDto[];
  readonly synthetic: boolean;
}

export interface PaOperatingAcceptanceDto {
  readonly id: string;
  readonly title: string;
  readonly keyResultId: string;
  readonly tasks: readonly PaOperatingTreeTaskDto[];
}

export interface PaOperatingKeyResultDto {
  readonly id: string;
  readonly title: string;
  readonly projectId: string;
  readonly acceptance: PaOperatingAcceptanceDto;
  readonly synthetic: boolean;
}

export interface PaOperatingProjectDto {
  readonly identity: string;
  readonly id: string;
  readonly goalId: string;
  readonly title: string;
  readonly owner: string;
  readonly keyResults: readonly PaOperatingKeyResultDto[];
  readonly unlinkedTasks: readonly PaOperatingTreeTaskDto[];
  readonly synthetic: boolean;
}

export interface PaOperatingGoalDto {
  readonly id: string;
  readonly title: string;
  readonly owner: string;
  readonly priority: number;
  readonly revision: number;
  readonly projects: readonly PaOperatingProjectDto[];
  readonly unlinkedTasks: readonly PaOperatingTreeTaskDto[];
}

export interface PaOperatingUnassignedTaskDto extends PaOperatingTreeTaskDto {
  readonly reason: "unassigned_goal";
}

export interface PaOperatingAssociationDto {
  readonly identity: string;
  readonly projectId: string | null;
  readonly taskId: string;
  readonly artifactId: string;
  readonly occurrences: number;
}

export type PaOperatingExceptionKindDto =
  | "unassigned_task"
  | "duplicate_reference"
  | "cross_project_same_title"
  | "missing_artifact"
  | "missing_task"
  | "task_unknown_goal"
  | "task_unknown_project"
  | "task_unknown_key_result"
  | "task_project_mismatch"
  | "project_unknown_goal"
  | "key_result_unknown_project";

export interface PaOperatingExceptionDto {
  readonly kind: PaOperatingExceptionKindDto;
  readonly identity: string;
  readonly message: string;
  readonly taskId: string | null;
  readonly artifactId: string | null;
  readonly projectId: string | null;
  readonly title: string | null;
  readonly occurrences: number | null;
  readonly identities: readonly string[];
}

export interface PaOperatingCountsDto {
  readonly goals: number;
  readonly projects: number;
  readonly keyResults: number;
  readonly acceptanceItems: number;
  readonly tasks: number;
  readonly artifacts: number;
  readonly unassigned: number;
  readonly uniqueAssociations: number;
  readonly duplicateReferences: number;
}

export interface PaOperatingTreeDto {
  readonly origin: PaOperatingOriginDto;
  readonly goals: readonly PaOperatingGoalDto[];
  readonly unassignedTasks: readonly PaOperatingUnassignedTaskDto[];
  readonly associations: {
    readonly strategy: "project_scoped_stable_id";
    readonly unique: readonly PaOperatingAssociationDto[];
    readonly duplicateReferences: number;
  };
  readonly exceptions: readonly PaOperatingExceptionDto[];
  readonly counts: PaOperatingCountsDto;
}

export interface PaOperatingViewDto {
  readonly schema: "pa-operating-view/v1";
  readonly origin: PaOperatingOriginDto;
  readonly home: PaOperatingHomeDto;
  readonly tree: PaOperatingTreeDto;
}

// ---------------------------------------------------------------------------
// KR1.6 C2 three-state adjustment execution verification
// (`pa_adjustment_execution` / `pa-adjustment-execution/v1`)
// ---------------------------------------------------------------------------

export type PaAdjustmentRecordOriginDto = "synthetic" | "real" | "unknown";
export type PaAdjustmentStageStateDto = "verified" | "pending_sync" | "unknown" | "error";
export type PaAdjustmentWriteChannelDto = "delivery" | "order_update" | "execution";
export type PaAdjustmentPendingReasonDto =
  | "write_interface_unavailable"
  | "write_interface_unknown"
  | "delivery_receipt_missing"
  | "order_update_receipt_missing"
  | "execution_receipt_missing"
  | "execution_acceptance_missing";
export type PaAdjustmentErrorReasonDto =
  | "recipient_not_owner"
  | "goal_mismatch"
  | "order_update_no_change"
  | "order_update_revision_mismatch"
  | "task_not_found"
  | "task_owner_mismatch"
  | "task_goal_mismatch"
  | "execution_receipt_invalid";
export type PaAdjustmentStageReasonDto =
  | PaAdjustmentPendingReasonDto
  | PaAdjustmentErrorReasonDto;
export type PaAdjustmentExceptionKindDto =
  | "unknown_adjustment"
  | PaAdjustmentErrorReasonDto;

export interface PaAdjustmentWriteInterfaceDto {
  readonly channel: PaAdjustmentWriteChannelDto;
  readonly state: "available" | "unavailable" | "unknown";
  readonly available: boolean | null;
  readonly reason: string | null;
  readonly checkedAt: string | null;
  readonly sourceRef: string | null;
  readonly origin: PaAdjustmentRecordOriginDto;
}

export interface PaAdjustmentDeliveryReceiptDto {
  readonly id: string;
  readonly recipient: string;
  readonly deliveredAt: string;
  readonly sourceRef: string;
  readonly origin: PaAdjustmentRecordOriginDto;
}

export interface PaAdjustmentOrderUpdateDto {
  readonly id: string;
  readonly before: PaGoalFieldsDto;
  readonly after: PaGoalFieldsDto;
  readonly changedFields: readonly string[];
  readonly updatedAt: string;
  readonly decider: string;
  readonly sourceRef: string;
  readonly beforeRevision: number | null;
  readonly afterRevision: number | null;
  readonly origin: PaAdjustmentRecordOriginDto;
}

export interface PaAdjustmentExecutionReceiptDto {
  readonly id: string;
  readonly taskId: string;
  readonly taskTitle: string | null;
  readonly owner: string;
  readonly plan: string;
  readonly status: "assigned" | "accepted" | "started";
  readonly acceptedAt: string | null;
  readonly sourceRef: string;
  readonly origin: PaAdjustmentRecordOriginDto;
}

export interface PaAdjustmentDeliveryStageDto {
  readonly state: PaAdjustmentStageStateDto;
  readonly verified: boolean;
  readonly receipt: PaAdjustmentDeliveryReceiptDto | null;
  readonly reason: PaAdjustmentStageReasonDto | null;
}

export interface PaAdjustmentOrderUpdateStageDto {
  readonly state: PaAdjustmentStageStateDto;
  readonly verified: boolean;
  readonly update: PaAdjustmentOrderUpdateDto | null;
  readonly reason: PaAdjustmentStageReasonDto | null;
}

export interface PaAdjustmentExecutionStageDto {
  readonly state: PaAdjustmentStageStateDto;
  readonly verified: boolean;
  readonly receipt: PaAdjustmentExecutionReceiptDto | null;
  readonly reason: PaAdjustmentStageReasonDto | null;
}

export interface PaAdjustmentExecutionItemDto {
  readonly adjustmentId: string;
  readonly goalId: string;
  readonly goalTitle: string | null;
  readonly decider: string;
  readonly decidedAt: string;
  readonly confirmationKind: "recorded" | "unchanged";
  readonly baseRevision: number;
  readonly resultRevision: number;
  readonly origin: PaOperatingOriginDto;
  readonly delivered: PaAdjustmentDeliveryStageDto;
  readonly orderUpdated: PaAdjustmentOrderUpdateStageDto;
  readonly execution: PaAdjustmentExecutionStageDto;
  readonly pendingSync: {
    readonly pending: boolean;
    readonly reasons: readonly PaAdjustmentPendingReasonDto[];
  };
}

export interface PaAdjustmentExecutionExceptionDto {
  readonly kind: PaAdjustmentExceptionKindDto;
  readonly identity: string;
  readonly message: string;
  readonly adjustmentId: string | null;
  readonly receiptId: string | null;
}

export interface PaAdjustmentExecutionCountsDto {
  readonly adjustments: number;
  readonly delivered: number;
  readonly orderUpdated: number;
  readonly executionVerified: number;
  readonly pendingSync: number;
}

export interface PaAdjustmentExecutionDto {
  readonly schema: "pa-adjustment-execution/v1";
  readonly origin: PaOperatingOriginDto;
  readonly writeInterface: readonly PaAdjustmentWriteInterfaceDto[];
  readonly items: readonly PaAdjustmentExecutionItemDto[];
  readonly counts: PaAdjustmentExecutionCountsDto;
  readonly exceptions: readonly PaAdjustmentExecutionExceptionDto[];
}

// ---------------------------------------------------------------------------
// KR1.4 F1 delivery acceptance page
// (`pa_delivery_acceptance` / `pa-delivery-acceptance/v1`)
// ---------------------------------------------------------------------------

export type PaDeliveryAcceptanceOriginDto = "synthetic" | "real" | "mixed" | "unknown";
export type PaDeliverableOriginDto = "synthetic" | "real" | "unknown";
export type PaDeliveryVerdictDto = "passed" | "rejected" | "pending_verification";
export type PaDeliveryCriterionResultDto =
  | "passed"
  | "failed"
  | "pending_verification"
  | "pending_user"
  | "platform_limited_justified";
export type PaDeliveryEvidenceKindDto =
  | "dev_complete"
  | "offline_test"
  | "real_device"
  | "screenshot"
  | "manual"
  | "platform_limit"
  | "none";
export type PaDeliveryReasonDto =
  | "screenshot_not_real_run"
  | "manual_requires_user"
  | "evidence_missing"
  | "platform_limit_unjustified"
  | "criterion_missing";
export type PaDeliveryEvidenceStatusDto = "passed" | "failed" | "unknown";
export type PaDeliveryExceptionKindDto = "unknown_deliverable" | "invalid_tool_receipt";

export interface PaDeliveryArtifactDto {
  readonly ref: string;
  readonly kind: string;
  readonly summary: string;
  readonly openable: boolean;
  readonly openMode: "synthetic_preview" | "read_only_locator" | "unavailable";
  readonly reason:
    | "unsafe_artifact_locator"
    | "missing_artifact_metadata"
    | "synthetic_artifact_not_materialized"
    | "artifact_out_of_root"
    | "artifact_unreachable"
    | null;
  readonly readOnly: true;
}

export interface PaDeliveryItemDto {
  readonly id: string;
  readonly title: string;
  readonly result: PaDeliveryCriterionResultDto;
  readonly label: string;
  readonly evidenceKind: PaDeliveryEvidenceKindDto;
  readonly evidenceOrigin: PaDeliverableOriginDto;
  readonly detail: string | null;
  readonly reason: PaDeliveryReasonDto | null;
  readonly source: "evidence" | "criterion";
}

export interface PaDeliveryMissingItemDto {
  readonly itemId: string;
  readonly title: string;
  readonly detail: string | null;
}

export interface PaDeliveryTechnicalDto {
  readonly verdict: PaDeliveryVerdictDto;
  readonly verdictLabel: string;
  readonly note: string;
}

export interface PaDeliveryAestheticDto {
  readonly state: "pending_user";
  readonly label: "待用户判断";
  readonly decidedBy: null;
  readonly note: string;
}

export interface PaDeliveryEvidenceDto {
  readonly devComplete: PaDeliveryEvidenceStatusDto;
  readonly offlineTests: PaDeliveryEvidenceStatusDto;
  readonly realDeviceVerification: PaDeliveryEvidenceStatusDto;
  readonly onlyScreenshot: boolean;
}

export interface PaDeliverableDto {
  readonly id: string;
  readonly title: string;
  readonly owner: string;
  readonly goalId: string | null;
  readonly origin: PaDeliverableOriginDto;
  readonly artifact: PaDeliveryArtifactDto;
  readonly verdict: PaDeliveryVerdictDto;
  readonly verdictLabel: string;
  readonly missingItems: readonly PaDeliveryMissingItemDto[];
  readonly items: readonly PaDeliveryItemDto[];
  readonly technical: PaDeliveryTechnicalDto;
  readonly aesthetic: PaDeliveryAestheticDto;
  readonly evidence: PaDeliveryEvidenceDto;
  readonly recordedAt: string;
}

export interface PaDeliveryCountsDto {
  readonly deliverables: number;
  readonly passed: number;
  readonly rejected: number;
  readonly pendingVerification: number;
  readonly items: number;
  readonly itemsPassed: number;
  readonly itemsFailed: number;
  readonly itemsPendingVerification: number;
  readonly itemsPendingUser: number;
  readonly itemsPlatformLimited: number;
  readonly toolReceipts: number;
  readonly toolReceiptsValid: number;
  readonly toolReceiptsInvalid: number;
}

export interface PaDeliveryReceiptSummaryDto {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly timeout: number;
  readonly rollback: number;
  readonly error: number;
  readonly denominator: number;
}

export interface PaDeliveryToolReceiptDto {
  readonly id: string;
  readonly receiptId: string | null;
  readonly isolation: PaDeliverableOriginDto;
  readonly trials: number | null;
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly summary: PaDeliveryReceiptSummaryDto | null;
  readonly graderIndependent: boolean | null;
  readonly manifestSha256: string | null;
  readonly countedAsProductAcceptance: false;
  readonly recordedAt: string;
}

export interface PaDeliveryToolEvidenceDto {
  readonly role: "tool_evidence";
  readonly countedAsProductAcceptance: false;
  readonly note: string;
  readonly receipts: readonly PaDeliveryToolReceiptDto[];
}

export interface PaDeliveryExceptionDto {
  readonly kind: PaDeliveryExceptionKindDto;
  readonly identity: string;
  readonly message: string;
}

export interface PaDeliveryAcceptanceDto {
  readonly schema: "pa-delivery-acceptance/v1";
  readonly origin: PaDeliveryAcceptanceOriginDto;
  readonly deliverables: readonly PaDeliverableDto[];
  readonly counts: PaDeliveryCountsDto;
  readonly toolEvidence: PaDeliveryToolEvidenceDto;
  readonly exceptions: readonly PaDeliveryExceptionDto[];
}

export type PaOutcomeEvidenceStatusDto =
  | "valid"
  | "missing"
  | "expired"
  | "untested"
  | "failed"
  | "unreachable"
  | "unknown";

export type PaOutcomeAcceptanceStateDto = "pending" | "passed" | "reopened";

export type PaOutcomeFinalVerdictDto = "passed" | "pending" | "reopened" | "unknown";

export type PaOutcomeStageIdDto = "accepted" | "development" | "acceptance" | "final";

export type PaOutcomeExceptionKindDto =
  | "invalid_record"
  | "duplicate_id"
  | "orphan_reference"
  | "project_mismatch"
  | "cross_project_record"
  | "duplicate_attempt"
  | "unreachable_evidence";

export interface PaOutcomeEvidenceCountsDto {
  readonly valid: number;
  readonly missing: number;
  readonly expired: number;
  readonly untested: number;
  readonly failed: number;
  readonly unreachable: number;
  readonly unknown: number;
}

/** One of the four independent KR1.5 B3 stages. */
export interface PaOutcomeStageDto {
  readonly id: PaOutcomeStageIdDto;
  readonly label: string;
  readonly numerator: number;
  readonly denominator: number;
  readonly evidenceStatus: PaOutcomeEvidenceStatusDto;
  readonly evidenceLabel: string;
  readonly evidenceCounts: PaOutcomeEvidenceCountsDto;
  readonly changedAt: string | null;
  readonly verdict: PaOutcomeFinalVerdictDto | null;
  readonly verdictLabel: string | null;
}

/** Final result of the four-stage progression (`pa-outcome-progress/v1`). */
export interface PaOutcomeFinalResultDto {
  readonly verdict: PaOutcomeFinalVerdictDto;
  readonly verdictLabel: string;
  readonly numerator: number;
  readonly denominator: number;
  readonly blocked: boolean;
  readonly reopenedCount: number;
  readonly changedAt: string | null;
}

export interface PaOutcomeReopenEntryDto {
  readonly attempt: number;
  readonly verifiedAt: string;
}

export interface PaOutcomeItemDto {
  readonly id: string;
  readonly workOrderId: string;
  readonly projectId: string;
  readonly title: string;
  readonly owner: string | null;
  readonly origin: PaOperatingOriginDto;
  readonly accepted: boolean;
  readonly acceptedAt: string | null;
  readonly developmentStatus: "open" | "closed" | "unknown";
  readonly developmentCounted: boolean;
  readonly acceptanceState: PaOutcomeAcceptanceStateDto;
  readonly acceptanceLabel: string;
  readonly evidenceStatus: PaOutcomeEvidenceStatusDto;
  readonly evidenceLabel: string;
  readonly blocked: boolean;
  readonly evidenceChangedAt: string | null;
  readonly changedAt: string;
  readonly latestAttempt: number | null;
  readonly reopenCount: number;
  readonly lastReopenedAt: string | null;
  readonly reopens: readonly PaOutcomeReopenEntryDto[];
}

export interface PaOutcomeReopenHistoryEntryDto {
  readonly itemId: string;
  readonly attempt: number;
  readonly verifiedAt: string;
}

export interface PaOutcomeProgressCountsDto {
  readonly items: number;
  readonly accepted: number;
  readonly developmentDone: number;
  readonly acceptancePassed: number;
  readonly reopened: number;
}

export interface PaOutcomeExceptionDto {
  readonly kind: PaOutcomeExceptionKindDto;
  readonly identity: string;
  readonly message: string;
}

/** KR1.5 B3 read-only outcome-based progress snapshot. */
export interface PaOutcomeProgressDto {
  readonly schema: "pa-outcome-progress/v1";
  readonly origin: PaOperatingOriginDto;
  readonly scopeProjectId: string | null;
  readonly stages: readonly PaOutcomeStageDto[];
  readonly finalResult: PaOutcomeFinalResultDto;
  readonly items: readonly PaOutcomeItemDto[];
  readonly reopenHistory: readonly PaOutcomeReopenHistoryEntryDto[];
  readonly counts: PaOutcomeProgressCountsDto;
  readonly exceptions: readonly PaOutcomeExceptionDto[];
}

export type PaReworkOriginDto = "synthetic" | "real" | "mixed" | "unknown";
export type PaReworkEvidenceKindDto = "offline_test" | "real_device" | "screenshot" | "manual";
export type PaReworkEvidenceStatusDto = "valid" | "missing" | "invalid";
export type PaReworkResultDto = "passed" | "failed";
export type PaReworkStatusDto = "returned" | "passed" | "recurred" | "unknown";
export type PaReworkRecoveryStatusDto =
  | "not_needed"
  | "recurred"
  | "recovering"
  | "recovered"
  | "unknown";
export type PaReworkFinalVerdictDto = "passed" | "returned" | "recurred" | "unknown";
export type PaReworkExceptionKindDto =
  | "invalid_record"
  | "duplicate_id"
  | "orphan_reference"
  | "project_mismatch"
  | "cross_project_record"
  | "owner_mismatch"
  | "missing_failed_sample"
  | "missing_return"
  | "return_sequence_broken"
  | "duplicate_return"
  | "standard_missing"
  | "standard_hash_mismatch"
  | "standard_chain_broken"
  | "duplicate_version"
  | "version_chain_broken"
  | "duplicate_attempt"
  | "attempt_sequence_broken"
  | "counterexample_mismatch"
  | "missing_regression"
  | "invalid_machine_evidence"
  | "duplicate_recurrence"
  | "recurrence_sequence_broken"
  | "recurrence_without_fix"
  | "recurrence_link_mismatch"
  | "contradictory_record";

export interface PaReworkStandardDto {
  readonly standardId: string;
  readonly projectId: string;
  readonly goalId: string;
  readonly revision: number;
  readonly previousRevision: number | null;
  readonly previousSha256: string | null;
  readonly title: string;
  readonly acceptance: string;
  readonly criteria: readonly string[];
  readonly contentSha256: string;
  readonly changeReason: string;
  readonly decider: string;
  readonly recordedAt: string;
  readonly isOriginal: boolean;
}

export interface PaReworkBoundStandardDto {
  readonly standardId: string;
  readonly revision: number;
  readonly contentSha256: string;
  readonly goalId: string;
  readonly title: string;
  readonly acceptance: string;
  readonly criteria: readonly string[];
}

export interface PaReworkFailedSampleDto {
  readonly id: string;
  readonly projectId: string;
  readonly counterexampleRef: string;
  readonly failureSummary: string;
  readonly evidenceRef: string;
  readonly recordedAt: string;
}

export interface PaReworkReturnDto {
  readonly id: string;
  readonly returnNumber: number;
  readonly reason: string;
  readonly failedSampleId: string;
  readonly standardId: string;
  readonly standardRevision: number;
  readonly standardSha256: string;
  readonly owner: string;
  readonly returnedBy: string;
  readonly returnedAt: string;
}

export interface PaReworkVersionDto {
  readonly id: string;
  readonly versionNumber: number;
  readonly previousVersionId: string | null;
  readonly owner: string;
  readonly artifactRef: string;
  readonly evidenceRefs: readonly string[];
  readonly submittedAt: string;
}

export interface PaReworkRegressionRunDto {
  readonly ref: string;
  readonly result: PaReworkResultDto;
}

export interface PaReworkRetestDto {
  readonly id: string;
  readonly attempt: number;
  readonly versionId: string;
  readonly versionNumber: number;
  readonly counterexampleRef: string;
  readonly counterexampleResult: PaReworkResultDto;
  readonly regressionRuns: readonly PaReworkRegressionRunDto[];
  readonly evidenceKind: PaReworkEvidenceKindDto;
  readonly evidenceStatus: PaReworkEvidenceStatusDto;
  readonly evidenceRef: string;
  readonly retestedAt: string;
  readonly qualified: boolean;
}

export interface PaReworkRecurrenceDto {
  readonly id: string;
  readonly recurrenceNumber: number;
  readonly versionId: string;
  readonly versionNumber: number;
  readonly failedSampleId: string;
  readonly counterexampleRef: string;
  readonly afterAttempt: number;
  readonly description: string;
  readonly detectedBy: string;
  readonly detectedAt: string;
}

export interface PaReworkItemDto {
  readonly id: string;
  readonly projectId: string;
  readonly goalId: string;
  readonly title: string;
  readonly owner: string;
  readonly origin: PaReworkOriginDto;
  readonly sourceDeliverableId: string | null;
  readonly sourceItemId: string;
  readonly blocked: boolean;
  readonly status: PaReworkStatusDto;
  readonly statusLabel: string;
  readonly recoveryStatus: PaReworkRecoveryStatusDto;
  readonly recoveryLabel: string;
  readonly boundStandard: PaReworkBoundStandardDto | null;
  readonly failedSample: PaReworkFailedSampleDto | null;
  readonly relatedRegressionRefs: readonly string[];
  readonly openedAt: string;
  readonly passed: boolean;
  readonly latestVersionId: string | null;
  readonly latestVersionNumber: number | null;
  readonly latestRetestAttempt: number | null;
  readonly latestRetestQualified: boolean;
  readonly returnCount: number;
  readonly versionCount: number;
  readonly retestCount: number;
  readonly failedRetestCount: number;
  readonly recurrenceCount: number;
  readonly reopenCount: number;
  readonly returns: readonly PaReworkReturnDto[];
  readonly versions: readonly PaReworkVersionDto[];
  readonly retests: readonly PaReworkRetestDto[];
  readonly recurrences: readonly PaReworkRecurrenceDto[];
}

export interface PaReworkCountsDto {
  readonly items: number;
  readonly passed: number;
  readonly returned: number;
  readonly recurred: number;
  readonly unknown: number;
  readonly standards: number;
  readonly returns: number;
  readonly versions: number;
  readonly retests: number;
  readonly failedRetests: number;
  readonly recurrences: number;
  readonly reopened: number;
}

export interface PaReworkFinalResultDto {
  readonly verdict: PaReworkFinalVerdictDto;
  readonly verdictLabel: string;
  readonly numerator: number;
  readonly denominator: number;
  readonly blocked: boolean;
  readonly reopenedCount: number;
}

export interface PaReworkExceptionDto {
  readonly kind: PaReworkExceptionKindDto;
  readonly identity: string;
  readonly message: string;
}

/** KR1.4 F2 read-only rework/recurrence tracking view. */
export interface PaAcceptanceReworkDto {
  readonly schema: "pa-rework-tracking/v1";
  readonly origin: PaReworkOriginDto;
  readonly scopeProjectId: string | null;
  readonly standards: readonly PaReworkStandardDto[];
  readonly items: readonly PaReworkItemDto[];
  readonly counts: PaReworkCountsDto;
  readonly finalResult: PaReworkFinalResultDto;
  readonly exceptions: readonly PaReworkExceptionDto[];
}

/** One field diff (`GoalFieldDiff`). */
export interface PaGoalFieldDiffDto {
  readonly before: string | number | readonly string[] | null;
  readonly after: string | number | readonly string[] | null;
  readonly changed: boolean;
}

/** Structured goal diff (`GoalDiff`). */
export interface PaGoalDiffDto {
  readonly title: PaGoalFieldDiffDto;
  readonly owner: PaGoalFieldDiffDto;
  readonly acceptance: PaGoalFieldDiffDto;
  readonly priority: PaGoalFieldDiffDto;
  readonly constraints: {
    readonly before: readonly string[];
    readonly after: readonly string[];
    readonly added: readonly string[];
    readonly removed: readonly string[];
    readonly changed: boolean;
  };
  readonly priorityNote: PaGoalFieldDiffDto;
  readonly changedFields: readonly string[];
  readonly unchangedFields: readonly string[];
  readonly diffLines: readonly string[];
}

/** Clarification response: one question, zero writes. */
export interface PaGoalClarifyDto {
  readonly kind: "clarify";
  readonly question: string;
  readonly missing: string;
  readonly goalId?: string;
  readonly candidates?: readonly { readonly id: string; readonly title: string }[];
}

/** A1 read-only draft (`kind: "draft"`). */
export interface PaGoalDraftDto {
  readonly kind: "draft";
  readonly goalId: string;
  readonly baseRevision: number;
  readonly proposedRevision: number;
  readonly noChange: boolean;
  readonly draft: PaGoalFieldsDto & {
    readonly id: string;
    readonly decider: string;
    readonly source: string;
  };
  readonly diff: PaGoalDiffDto;
  readonly diffLines: readonly string[];
  readonly confirmDigest: string;
}

/** `pa_goal_draft` result. */
export type PaGoalDraftResultDto = PaGoalClarifyDto | PaGoalDraftDto;

/** `pa_goal_revise_confirm` result (append-only confirmation). */
export interface PaGoalReviseConfirmDto {
  readonly kind: "revised" | "unchanged";
  readonly goalId: string;
  readonly revision: number;
  readonly previousRevision: number;
  readonly adjustmentId: string;
  readonly decider: string;
  readonly source: string;
  readonly recordedAt: string;
  readonly diff: PaGoalDiffDto;
  readonly diffLines: readonly string[];
  readonly revisionData?: PaGoalRevisionDto;
  readonly draft?: PaGoalFieldsDto & {
    readonly id: string;
    readonly decider: string;
    readonly source: string;
  };
  readonly replayed: boolean;
}

/** Acceptance comparison; original acceptance stays referenced. */
export interface PaGoalProposalAcceptanceDto {
  readonly original: string;
  readonly proposed: string;
  readonly originalRef: string;
  readonly changed: boolean;
}

/** What a direction adjustment preserves. */
export interface PaGoalProposalPreservedDto {
  readonly core: string;
  readonly items: readonly string[];
  readonly originalAcceptance: string;
  readonly originalAcceptanceRef: string;
  readonly acceptance: PaGoalProposalAcceptanceDto;
}

/** One affected object in a C1 preview. */
export interface PaGoalProposalAffectedDto {
  readonly objectId: string;
  readonly objectType: "goal" | "task";
  readonly effect: "adjust" | "continue" | "pause";
  readonly impact: string;
}

/** C1 read-only preview (`kind: "preview"`). */
export interface PaGoalProposalPreviewDto {
  readonly kind: "preview";
  readonly proposalId: string;
  readonly goalId: string;
  readonly baseRevision: number;
  readonly decider: string;
  readonly text: string;
  readonly continue: readonly string[];
  readonly pause: readonly string[];
  readonly keepOriginalOrder: readonly string[];
  readonly resumeCondition: readonly string[];
  readonly preserved: PaGoalProposalPreservedDto;
  readonly affected: readonly PaGoalProposalAffectedDto[];
  readonly unaffected: readonly string[];
  readonly onBack: string;
  readonly acceptanceChange: PaGoalProposalAcceptanceDto | null;
  readonly proposed: PaGoalFieldsDto;
  readonly noChange: boolean;
  readonly confirmDigest: string;
}

/** `pa_goal_proposal_preview` result. */
export type PaGoalProposalPreviewResultDto =
  | PaGoalClarifyDto
  | PaGoalProposalPreviewDto;

/** `pa_goal_proposal_confirm` result (append-only confirmation). */
export interface PaGoalProposalConfirmDto {
  readonly kind: "recorded" | "unchanged";
  readonly adjustmentId: string;
  readonly proposalId: string;
  readonly goalId: string;
  readonly baseRevision: number;
  readonly resultRevision: number;
  readonly previousRevision: number;
  readonly decider: string;
  readonly decidedAt: string;
  readonly recorded: readonly string[];
  readonly affected: readonly PaGoalProposalAffectedDto[];
  readonly unaffected: readonly string[];
  readonly continue: readonly string[];
  readonly pause: readonly string[];
  readonly keepOriginalOrder: readonly string[];
  readonly resumeCondition: readonly string[];
  readonly preserved: PaGoalProposalPreservedDto;
  readonly acceptanceChange: PaGoalProposalAcceptanceDto | null;
  readonly originalAcceptanceRef: string;
  readonly onBack: string;
  readonly replayed: boolean;
  readonly revision: PaGoalRevisionDto;
}

/** Arguments for `pa_goal_draft`. */
export interface PaGoalDraftArgs {
  readonly text: string;
  readonly decider: string;
  readonly goalId?: string | null;
}

/** Arguments for `pa_goal_revise_confirm`. */
export interface PaGoalReviseConfirmArgs {
  readonly goalId: string;
  readonly text: string;
  readonly decider: string;
  readonly idempotencyKey: string;
  readonly confirmDigest: string;
}

/** Arguments for `pa_goal_proposal_preview`. */
export interface PaGoalProposalPreviewArgs {
  readonly goalId: string;
  readonly text: string;
  readonly decider: string;
  readonly proposalId?: string | null;
  readonly acceptanceChange?: string | null;
}

/** Arguments for `pa_goal_proposal_confirm`. */
export interface PaGoalProposalConfirmArgs {
  readonly goalId: string;
  readonly text: string;
  readonly decider: string;
  readonly idempotencyKey: string;
  readonly confirmDigest: string;
  readonly proposalId?: string | null;
  readonly acceptanceChange?: string | null;
}

// ---------------------------------------------------------------------------
// M2-04 read-only PA sync / reconciliation DTOs (`pa_sync.rs`)
// ---------------------------------------------------------------------------

/** Derived reconciliation classification; host never guesses beyond these. */
export type PaSyncReconciliationState = "reconciled" | "pending" | "unknown" | "failed";

/** `PaSyncTaskDto` — one task joined with bounded history lease evidence. */
export interface PaSyncTaskDto {
  readonly taskId: string;
  readonly goalId: string | null;
  readonly title: string;
  readonly owner: string;
  readonly status: string;
  readonly version: number;
  readonly delegationSystem: string | null;
  readonly delegationFactoryId: string | null;
  readonly delegationProjectId: string | null;
  readonly exception: string | null;
  readonly observedAt: string | null;
  readonly waitingFor: readonly string[];
  readonly leaseState: PaLeaseState;
  readonly leaseEpoch: number | null;
  readonly leaseHolder: string | null;
  readonly leaseExpiresAt: number | null;
  readonly leaseTruncated: boolean;
  readonly reconciliation: PaSyncReconciliationState;
  readonly reconciliationReason: string;
  readonly latestHistorySeq: number | null;
}

/** `PaReconciliationRecordDto` — recent reconciliation-related history entry. */
export interface PaReconciliationRecordDto {
  readonly seq: number;
  readonly kind: string;
  readonly taskId: string;
  readonly at: string;
  readonly action: string;
}

/** `PaSyncCountsDto` — counts over every task in the snapshot. */
export interface PaSyncCountsDto {
  readonly reconciled: number;
  readonly pending: number;
  readonly unknown: number;
  readonly failed: number;
}

/** `PaSyncStatusDto` — `pa_get_sync_status` (brief + newest history window). */
export interface PaSyncStatusDto {
  readonly sequence: number;
  readonly historyAfterSeq: number;
  readonly historyWindowComplete: boolean;
  readonly historyEntryCount: number;
  readonly briefStale: boolean;
  readonly gaps: readonly string[];
  readonly tasks: readonly PaSyncTaskDto[];
  readonly reconciliationRecords: readonly PaReconciliationRecordDto[];
  readonly counts: PaSyncCountsDto;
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

// ---------------------------------------------------------------------------
// M2-02 read-only SF composition pipeline and Trace replay DTOs
// ---------------------------------------------------------------------------

/** `FlowSummaryDto` (Rust `sf_readonly.rs`). Null fields render as `unknown`. */
export interface FlowSummaryDto {
  readonly refId: string | null;
  readonly digest: string | null;
  readonly apiVersion: string | null;
  readonly kind: string | null;
  readonly id: string | null;
  readonly revision: number | null;
  readonly level: string | null;
  readonly nodeCount: number | null;
  readonly referencedBy: readonly string[];
  readonly expiresAt: string | null;
}

/** `FlowsResponseDto` — `sf_list_flows`. */
export interface FlowsResponseDto {
  readonly flows: readonly FlowSummaryDto[];
  readonly retriedAfterRefresh: boolean;
}

/** `FlowGapDto`. */
export interface FlowGapDto {
  readonly code: string | null;
  readonly owner: string | null;
  readonly nextAction: string | null;
  readonly nodePath: string | null;
  readonly input: string | null;
}

/** `FlowIssueDto`. */
export interface FlowIssueDto {
  readonly code: string | null;
  readonly owner: string | null;
  readonly nextAction: string | null;
  readonly observed: string | null;
  readonly expected: string | null;
}

/** `FlowNodeSummaryDto`. */
export interface FlowNodeSummaryDto {
  readonly nodePath: string | null;
  readonly status: string | null;
  readonly attemptCount: number;
  readonly lastAttemptStatus: string | null;
  readonly lastAttemptAt: string | null;
  readonly issue: FlowIssueDto | null;
  readonly blockedBy: readonly string[];
  readonly rootCauseIds: readonly string[];
  readonly validity: string | null;
  readonly skipReason: string | null;
}

/** `FlowOutcomesDto`. */
export interface FlowOutcomesDto {
  readonly local: string | null;
  readonly delivery: string | null;
  readonly live: string | null;
}

/** `FlowRunSummaryDto`. */
export interface FlowRunSummaryDto {
  readonly factoryId: string | null;
  readonly projectId: string | null;
  readonly rootRunId: string | null;
  readonly status: string | null;
  readonly revision: number | null;
  readonly previousRunId: string | null;
  readonly goal: string | null;
  readonly requirementId: string | null;
  readonly specId: string | null;
  readonly planDigest: string | null;
  readonly riskLevel: string | null;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
  readonly activeMs: number | null;
  readonly maxActiveMs: number | null;
  readonly deadlineAt: string | null;
  readonly cancelRequested: boolean | null;
  readonly interventionCount: number | null;
  readonly outcomes: FlowOutcomesDto;
  readonly nodes: readonly FlowNodeSummaryDto[];
  readonly planGaps: readonly FlowGapDto[];
}

/** `FlowRunsResponseDto` — `sf_list_flow_runs`. */
export interface FlowRunsResponseDto {
  readonly runs: readonly FlowRunSummaryDto[];
  readonly retriedAfterRefresh: boolean;
}

/** `CheckpointStageViewDto`. */
export interface CheckpointStageViewDto {
  readonly stage: string | null;
  readonly requestId: string | null;
  readonly subjectDigest: string | null;
  readonly status: string | null;
  readonly summary: string | null;
  readonly requestedAt: string | null;
  readonly expiresAt: string | null;
  readonly decidedAt: string | null;
  readonly completedAt: string | null;
  readonly invalidatedAt: string | null;
}

/** `CheckpointStagesDto`; `null` means SF did not report the stage. */
export interface CheckpointStagesDto {
  readonly development: CheckpointStageViewDto | null;
  readonly merge: CheckpointStageViewDto | null;
  readonly release: CheckpointStageViewDto | null;
}

/** `CheckpointExceptionDto`. */
export interface CheckpointExceptionDto {
  readonly reason: string | null;
  readonly nodes: readonly string[];
}

/** `CheckpointSummaryDto`. */
export interface CheckpointSummaryDto {
  readonly factoryId: string | null;
  readonly projectId: string | null;
  readonly requirementId: string | null;
  readonly cycleId: string | null;
  readonly revision: number | null;
  readonly interventionCount: number | null;
  readonly additionalInterventions: number | null;
  readonly stages: CheckpointStagesDto;
  readonly exceptions: readonly CheckpointExceptionDto[];
}

/** `CheckpointsResponseDto` — `sf_list_checkpoints`. */
export interface CheckpointsResponseDto {
  readonly checkpoints: readonly CheckpointSummaryDto[];
  readonly retriedAfterRefresh: boolean;
}

/** `TraceSeqRangeDto`. */
export interface TraceSeqRangeDto {
  readonly from: number;
  readonly to: number;
}

/** `TraceCoverageDto`. */
export interface TraceCoverageDto {
  readonly legacy: boolean;
  readonly gaps: readonly TraceSeqRangeDto[];
  readonly issues: readonly string[];
  readonly pending: number;
  readonly lastSeq: number;
  readonly complete: boolean;
}

/** `TraceSummaryDto`. */
export interface TraceSummaryDto {
  readonly runId: string | null;
  readonly traceId: string | null;
  readonly factoryId: string | null;
  readonly projectId: string | null;
  readonly specId: string | null;
  readonly requirementId: string | null;
  readonly pipelineId: string | null;
  readonly workflowVersion: string | null;
  readonly previousRunId: string | null;
  readonly startedAt: string | null;
  readonly updatedAt: string | null;
  readonly status: string | null;
  readonly local: string | null;
  readonly delivery: string | null;
  readonly live: string | null;
  readonly stopReason: string | null;
  readonly coverage: TraceCoverageDto | null;
}

/** `TraceEventDto`; `type` maps to Rust `event_type`. */
export interface TraceEventDto {
  readonly seq: number;
  readonly eventId: string | null;
  readonly traceId: string | null;
  readonly runId: string | null;
  readonly ts: string | null;
  readonly occurredAt: string | null;
  readonly source: string | null;
  readonly kind: string | null;
  readonly type: string | null;
  readonly status: string | null;
  readonly spanId: string | null;
  readonly parentSpanId: string | null;
  readonly previousSpanId: string | null;
  readonly nodeId: string | null;
  readonly stage: string | null;
  readonly role: string | null;
  readonly attempt: number | null;
  readonly providerId: string | null;
  readonly model: string | null;
  readonly tool: string | null;
  readonly taskId: string | null;
  readonly reason: string | null;
  readonly links: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly durationMs: number | null;
}

/** `TraceAnomalyDto`. */
export interface TraceAnomalyDto {
  readonly seq: number;
  readonly origin: string;
  readonly kind: string | null;
  readonly type: string | null;
  readonly status: string | null;
  readonly spanId: string | null;
  readonly nodeId: string | null;
  readonly stage: string | null;
  readonly role: string | null;
  readonly attempt: number | null;
  readonly providerId: string | null;
  readonly model: string | null;
  readonly tool: string | null;
  readonly taskId: string | null;
  readonly reason: string | null;
  readonly source: string | null;
}

/** `TraceReassignmentDto`; `redacted` hides post-anomaly attempt details. */
export interface TraceReassignmentDto {
  readonly atSeq: number;
  readonly kind: "retry" | "provider_switch" | "model_switch" | "attempt_increment" | string;
  readonly redacted: boolean;
  readonly spanId: string | null;
  readonly previousSpanId: string | null;
  readonly fromProviderId: string | null;
  readonly toProviderId: string | null;
  readonly fromModel: string | null;
  readonly toModel: string | null;
  readonly fromAttempt: number | null;
  readonly toAttempt: number | null;
  readonly reason: string | null;
}

/** Trace replay mode: locate the first anomaly or return a live slice. */
export type TraceReplayMode = "first_anomaly" | "live";

/** `TraceReplayDto`. */
export interface TraceReplayDto {
  readonly mode: TraceReplayMode;
  readonly firstAnomaly: TraceAnomalyDto | null;
  readonly reassignments: readonly TraceReassignmentDto[];
  readonly truncated: boolean;
  readonly truncatedAfterSeq: number | null;
  readonly truncatedEventCount: number;
}

/** `TraceTimelineDto` — `sf_get_trace_timeline`. */
export interface TraceTimelineDto {
  readonly summary: TraceSummaryDto;
  readonly coverage: TraceCoverageDto;
  readonly events: readonly TraceEventDto[];
  readonly replay: TraceReplayDto;
  readonly retriedAfterRefresh: boolean;
}

/** `TracesResponseDto` — `sf_list_traces`. */
export interface TracesResponseDto {
  readonly traces: readonly TraceSummaryDto[];
  readonly retriedAfterRefresh: boolean;
}

/** `StreamGapDto` mirrored from Rust `StreamGap` for resume batches. */
export interface TraceStreamGapDto {
  readonly kind: "stream_gap";
  readonly fromSeq: number | null;
  readonly toSeq: number | null;
  readonly lastContinuousSeq: number | null;
  readonly observedSeq: number | null;
  readonly resumeAfterSeq: number | null;
  readonly reason: string;
}

/** `TraceStreamBatchDto` — `sf_resume_trace_stream`. */
export interface TraceStreamBatchDto {
  readonly events: readonly TraceEventDto[];
  readonly gaps: readonly TraceStreamGapDto[];
  readonly coverage: TraceCoverageDto | null;
  readonly nextAfterSeq: number;
  readonly closed: boolean;
  readonly truncated: boolean;
  readonly retriedAfterRefresh: boolean;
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

export type PaDecisionInboxOriginDto = "synthetic" | "real" | "mixed" | "unknown";
export type PaDecisionInboxSourceDto =
  | "user_explicit"
  | "long_term_authorization"
  | "supervisor_delegation"
  | "rejection";
export type PaDecisionInboxEnvironmentDto = "local" | "production";
export type PaDecisionInboxRiskDto = "low" | "medium" | "high";
export type PaDecisionInboxStatusDto =
  | "active"
  | "revoked"
  | "expired"
  | "rejected"
  | "consumed";
export type PaDecisionInboxApprovalStateDto = "pending" | "approved" | "rejected";
export type PaDecisionInboxAcceptanceStateDto = "pending" | "accepted" | "rejected";
export type PaDecisionInboxInboxSourceDto =
  | "orca"
  | "personal_agent"
  | "software_factory";
export type PaDecisionInboxKindDto =
  | "approval_request"
  | "blocker"
  | "confirmation_request"
  | "routine_request";
export type PaDecisionInboxBucketDto =
  | "must_user_decide"
  | "await_user_confirmation"
  | "autonomous";
export type PaDecisionInboxPriorityDto = "high" | "medium" | "low";
export type PaDecisionInboxReachabilityDto =
  | "reachable"
  | "unknown"
  | "missing"
  | "unreachable";
export type PaDecisionInboxStateDto = "pending" | "unknown" | "missing" | "unreachable";
export type PaDecisionInboxMatchOutcomeDto =
  | "reuse"
  | "object_mismatch"
  | "purpose_mismatch"
  | "environment_mismatch"
  | "scope_expanded"
  | "permission_mismatch"
  | "risk_exceeded"
  | "condition_unmet"
  | "not_approved"
  | "revoked"
  | "expired"
  | "one_time_consumed"
  | "rejected"
  | "unknown";
export type PaDecisionInboxMatchActionDto = "reuse" | "ask_user" | "block";
export type PaDecisionInboxExceptionKindDto =
  | "invalid_record"
  | "duplicate_id"
  | "duplicate_decision"
  | "orphan_reference"
  | "project_mismatch"
  | "cross_project_record"
  | "contradictory_record";

/** One aggregated decision-inbox entry (`InboxItemView`). */
export interface PaDecisionInboxItemDto {
  readonly id: string;
  readonly projectId: string;
  readonly source: PaDecisionInboxInboxSourceDto;
  readonly kind: PaDecisionInboxKindDto;
  readonly bucket: PaDecisionInboxBucketDto;
  readonly title: string;
  readonly owner: string;
  readonly object: string;
  readonly purpose: string;
  readonly scope: readonly string[];
  readonly expiresAt: string | null;
  readonly conditions: readonly string[];
  readonly blocking: boolean;
  readonly blocked: boolean;
  readonly priority: PaDecisionInboxPriorityDto;
  readonly locator: string;
  readonly basis: string | null;
  readonly decisionId: string | null;
  readonly decisionStatus: PaDecisionInboxStatusDto | "unknown" | null;
  readonly reachability: PaDecisionInboxReachabilityDto;
  readonly state: PaDecisionInboxStateDto;
  readonly recordedAt: string;
  readonly changedAt: string;
  readonly synthetic: boolean;
}

/** Append-only decision record view (`DecisionView`). */
export interface PaDecisionInboxDecisionDto {
  readonly id: string;
  readonly projectId: string;
  readonly source: PaDecisionInboxSourceDto;
  readonly sourceKey: string;
  readonly object: string;
  readonly purpose: string;
  readonly scope: readonly string[];
  readonly environment: PaDecisionInboxEnvironmentDto;
  readonly permissions: readonly string[];
  readonly risk: PaDecisionInboxRiskDto;
  readonly expiresAt: string | null;
  readonly conditions: readonly string[];
  readonly oneTime: boolean;
  readonly status: PaDecisionInboxStatusDto;
  readonly approvalState: PaDecisionInboxApprovalStateDto;
  readonly acceptanceState: PaDecisionInboxAcceptanceStateDto;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revokedAt: string | null;
  readonly consumedAt: string | null;
  readonly reason: string | null;
  readonly blocked: boolean;
  readonly synthetic: boolean;
}

/** Request context carried by a decision match result. */
export interface PaDecisionInboxRequestDto {
  readonly object: string;
  readonly purpose: string;
  readonly scope: readonly string[];
  readonly environment: PaDecisionInboxEnvironmentDto;
  readonly permissions: readonly string[];
  readonly risk: PaDecisionInboxRiskDto;
  readonly conditionsSatisfied: readonly string[];
  readonly requestedAt: string;
}

/** One evaluated decision-match outcome. */
export interface PaDecisionInboxMatchDto {
  readonly requestId: string;
  readonly decisionId: string;
  readonly outcome: PaDecisionInboxMatchOutcomeDto;
  readonly reusable: boolean;
  readonly action: PaDecisionInboxMatchActionDto;
  readonly reason: string;
  readonly request: PaDecisionInboxRequestDto;
}

export interface PaDecisionInboxCountsDto {
  readonly items: number;
  readonly mustUserDecide: number;
  readonly awaitUserConfirmation: number;
  readonly autonomous: number;
  readonly blocking: number;
  readonly blocked: number;
  readonly pending: number;
  readonly unknown: number;
  readonly missing: number;
  readonly unreachable: number;
  readonly high: number;
  readonly medium: number;
  readonly low: number;
  readonly decisions: number;
  readonly activeDecisions: number;
  readonly revokedDecisions: number;
  readonly expiredDecisions: number;
  readonly rejectedDecisions: number;
  readonly consumedDecisions: number;
  readonly matches: number;
  readonly reusableMatches: number;
  readonly askUserMatches: number;
  readonly blockedMatches: number;
}

export interface PaDecisionInboxExceptionDto {
  readonly kind: PaDecisionInboxExceptionKindDto;
  readonly identity: string;
  readonly message: string;
}

/** KR1.7 D1/D2 read-only decision inbox + revocable decision ledger. */
export interface PaDecisionInboxDto {
  readonly schema: "pa-decision-inbox/v1";
  readonly origin: PaDecisionInboxOriginDto;
  readonly scopeProjectId: string | null;
  readonly items: readonly PaDecisionInboxItemDto[];
  readonly decisions: readonly PaDecisionInboxDecisionDto[];
  readonly matches: readonly PaDecisionInboxMatchDto[];
  readonly counts: PaDecisionInboxCountsDto;
  readonly exceptions: readonly PaDecisionInboxExceptionDto[];
}

export type PaChangeBriefingOriginDto = "synthetic" | "real" | "mixed" | "unknown";
export type PaChangeBriefingSourceKindDto = "outcome" | "deliverable" | "acceptance" | "blocker";
export type PaChangeBriefingStatusDto =
  | "active"
  | "completed"
  | "withdrawn"
  | "invalidated"
  | "reopened"
  | "open"
  | "resolved";
export type PaChangeBriefingSeverityDto = "low" | "medium" | "high" | "critical";
export type PaChangeBriefingEntryTypeDto = "new" | "changed" | "persistent_blocker";
export type PaChangeBriefingChangeKindDto =
  | "status_changed"
  | "summary_changed"
  | "owner_changed"
  | "severity_worsened"
  | "severity_improved";
export type PaChangeBriefingSendStatusDto =
  | "not_requested"
  | "awaiting_separate_authorization"
  | "rejected";
export type PaChangeBriefingDecisionSourceDto =
  | "user_explicit"
  | "long_term_authorization"
  | "supervisor_delegation"
  | "rejection";
export type PaChangeBriefingDecisionStatusDto =
  | "active"
  | "revoked"
  | "expired"
  | "rejected"
  | "consumed";
export type PaChangeBriefingApprovalStateDto = "pending" | "approved" | "rejected";
export type PaChangeBriefingAcceptanceStateDto = "pending" | "accepted" | "rejected";
export type PaChangeBriefingMatchOutcomeDto =
  | "reuse"
  | "object_mismatch"
  | "purpose_mismatch"
  | "environment_mismatch"
  | "scope_expanded"
  | "permission_mismatch"
  | "risk_exceeded"
  | "condition_unmet"
  | "not_approved"
  | "revoked"
  | "expired"
  | "one_time_consumed"
  | "rejected"
  | "unknown";
export type PaChangeBriefingMatchActionDto = "reuse" | "ask_user" | "block";
export type PaChangeBriefingExceptionKindDto =
  | "invalid_record"
  | "duplicate_id"
  | "source_missing"
  | "source_hash_mismatch"
  | "event_hash_mismatch"
  | "event_chain_broken"
  | "event_time_order_broken"
  | "conflicting_event"
  | "duplicate_briefing_sequence"
  | "briefing_sequence_broken"
  | "condition_mismatch"
  | "as_of_order_broken"
  | "invalid_time_range"
  | "orphan_reference"
  | "project_mismatch"
  | "cross_project_record"
  | "missing_previous_state"
  | "contradictory_record";

export interface PaChangeBriefingSourceDto {
  readonly id: string;
  readonly projectId: string;
  readonly kind: PaChangeBriefingSourceKindDto;
  readonly title: string;
  readonly locator: string;
  readonly introducedAt: string;
  readonly contentSha256: string;
  readonly synthetic: boolean;
}

export interface PaChangeBriefingEventDto {
  readonly id: string;
  readonly projectId: string;
  readonly dedupeKey: string;
  readonly sourceId: string;
  readonly sequence: number;
  readonly previousEventId: string | null;
  readonly previousEventSha256: string | null;
  readonly status: PaChangeBriefingStatusDto;
  readonly summary: string;
  readonly owner: string;
  readonly severity: PaChangeBriefingSeverityDto;
  readonly observedAt: string;
  readonly contentSha256: string;
  readonly synthetic: boolean;
}

export interface PaChangeBriefingSnapshotDto {
  readonly eventId: string;
  readonly sequence: number;
  readonly status: PaChangeBriefingStatusDto;
  readonly summary: string;
  readonly owner: string;
  readonly severity: PaChangeBriefingSeverityDto;
  readonly observedAt: string;
}

export interface PaChangeBriefingEventRefDto {
  readonly eventId: string;
  readonly sequence: number;
  readonly contentSha256: string;
  readonly observedAt: string;
}

export interface PaChangeBriefingEntryDto {
  readonly entryType: PaChangeBriefingEntryTypeDto;
  readonly sourceKind: PaChangeBriefingSourceKindDto;
  readonly sourceId: string;
  readonly sourceTitle: string;
  readonly sourceLocator: string;
  readonly sourceSha256: string;
  readonly owner: string;
  readonly occurredAt: string;
  readonly before: PaChangeBriefingSnapshotDto | null;
  readonly after: PaChangeBriefingSnapshotDto;
  readonly eventRefs: readonly PaChangeBriefingEventRefDto[];
  readonly changeKinds: readonly PaChangeBriefingChangeKindDto[];
  readonly firstSeenAt: string | null;
  readonly durationMs: number | null;
}

export interface PaChangeBriefingBaselineDto {
  readonly items: number;
  readonly blockers: number;
}

export interface PaChangeBriefingSummaryDto {
  readonly newCount: number;
  readonly changedCount: number;
  readonly persistentBlockerCount: number;
  readonly unchangedCount: number;
}

export interface PaChangeBriefingRunDto {
  readonly id: string;
  readonly projectId: string;
  readonly audience: string;
  readonly windowStart: string | null;
  readonly asOf: string;
  readonly filters: readonly string[];
  readonly sequence: number;
  readonly conditionKey: string;
  readonly baseline: PaChangeBriefingBaselineDto;
  readonly entries: readonly PaChangeBriefingEntryDto[];
  readonly summary: PaChangeBriefingSummaryDto;
  readonly synthetic: boolean;
}

export interface PaChangeBriefingDedupeDto {
  readonly dedupeKey: string;
  readonly canonicalEventId: string;
  readonly rawEventIds: readonly string[];
  readonly duplicateEventIds: readonly string[];
  readonly eventCount: number;
  readonly duplicateCount: number;
  readonly firstSeenAt: string;
  readonly lastSeenAt: string;
  readonly coveredByBriefingId: string | null;
  readonly coveredBySequence: number | null;
}

export interface PaChangeBriefingExternalSendRequestDto {
  readonly object: string;
  readonly purpose: string;
  readonly scope: readonly string[];
  readonly environment: string;
  readonly permissions: readonly string[];
  readonly risk: "low" | "medium" | "high";
  readonly conditionsSatisfied: readonly string[];
  readonly requestedAt: string;
}

export interface PaChangeBriefingExternalSendDto {
  readonly status: PaChangeBriefingSendStatusDto;
  readonly sent: false;
  readonly localViewIsNotAuthorization: true;
  readonly approvalIsNotAcceptance: true;
  readonly requestId: string | null;
  readonly briefingId: string | null;
  readonly request: PaChangeBriefingExternalSendRequestDto | null;
  readonly decisionId: string | null;
  readonly decisionSource: PaChangeBriefingDecisionSourceDto | null;
  readonly decisionStatus: PaChangeBriefingDecisionStatusDto | null;
  readonly approvalState: PaChangeBriefingApprovalStateDto | null;
  readonly acceptanceState: PaChangeBriefingAcceptanceStateDto | null;
  readonly matchOutcome: PaChangeBriefingMatchOutcomeDto | null;
  readonly matchAction: PaChangeBriefingMatchActionDto | null;
}

export interface PaChangeBriefingCountsDto {
  readonly briefings: number;
  readonly sources: number;
  readonly rawEvents: number;
  readonly uniqueEvents: number;
  readonly duplicateEvents: number;
  readonly dedupeKeys: number;
  readonly coveredDedupeKeys: number;
  readonly newEntries: number;
  readonly changedEntries: number;
  readonly persistentBlockerEntries: number;
  readonly exceptions: number;
}

export interface PaChangeBriefingExceptionDto {
  readonly kind: PaChangeBriefingExceptionKindDto;
  readonly identity: string;
  readonly message: string;
}

export interface PaChangeBriefingOriginEvidenceDto {
  readonly syntheticRecords: number;
  readonly realRecords: number;
}

/** KR1.7 D3 read-only change-based briefing view. */
export interface PaChangeBriefingDto {
  readonly schema: "pa-change-briefing/v1";
  readonly origin: PaChangeBriefingOriginDto;
  readonly originEvidence: PaChangeBriefingOriginEvidenceDto;
  readonly scopeProjectId: string | null;
  readonly blocked: boolean;
  readonly briefings: readonly PaChangeBriefingRunDto[];
  readonly sources: readonly PaChangeBriefingSourceDto[];
  readonly events: readonly PaChangeBriefingEventDto[];
  readonly dedupe: readonly PaChangeBriefingDedupeDto[];
  readonly externalSend: PaChangeBriefingExternalSendDto | null;
  readonly counts: PaChangeBriefingCountsDto;
  readonly exceptions: readonly PaChangeBriefingExceptionDto[];
}
