import type {
  IpcErrorKind,
  SfWriteConfirmArgs,
  WriteAction,
  WriteConfirmDto,
  WritePreflightDto,
} from "../ipc";
import { formatUnknown } from "./format";

/**
 * Pure decision logic for the M2-01 controlled write panel. Kept separate from
 * the component so the fail-closed rules (basis, strict grantRef, reconcile
 * snapshot digest, explicit acknowledgement) are unit-testable without DOM.
 */

export const WRITE_ACTION_LABELS: Readonly<Record<WriteAction, string>> = {
  approve: "批准",
  reject: "拒绝",
  resume: "恢复",
  cancel: "取消",
  reconcile: "对账",
};

const HEX_DIGEST = /^[0-9a-f]{64}$/;

export function isHexDigest(value: string): boolean {
  return HEX_DIGEST.test(value);
}

/** Trimmed non-empty text, or `null` when blank. */
export function normalizedText(value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

export function isDecisionAction(action: WriteAction): boolean {
  return action === "approve" || action === "reject";
}

export interface WriteDraftInput {
  readonly basis: string;
  readonly grantRef: string;
  readonly acknowledged: boolean;
}

/**
 * Human-readable blockers that keep the confirm button disabled. An empty list
 * means the request may be submitted (the host still revalidates everything).
 */
export function confirmBlockers(
  preflight: WritePreflightDto | null,
  action: WriteAction,
  draft: WriteDraftInput,
): readonly string[] {
  if (preflight === null) {
    return ["请先执行预检"];
  }
  const blockers: string[] = [];
  if (preflight.blocked) {
    blockers.push(
      `预检已阻断（${preflight.blockReasonCode ?? "unknown"}）：${
        preflight.blockReason ?? "unknown"
      }`,
    );
  }
  if (preflight.needsReconciliation && action !== "reconcile") {
    blockers.push("会话健康状态需要先对账（RECONCILE_REQUIRED）");
  }
  const grantRef = normalizedText(draft.grantRef);
  if (grantRef !== null && !isHexDigest(grantRef)) {
    blockers.push("grantRef 必须为 64 位小写十六进制");
  }
  if (isDecisionAction(action)) {
    if (normalizedText(draft.basis) === null) {
      blockers.push("批准/拒绝必须填写审批依据");
    }
    if (preflight.requiresGrantRef && grantRef === null) {
      blockers.push("严格模式必须提供 grantRef");
    }
  }
  if (action === "reconcile") {
    const digest = preflight.reconcile?.snapshotDigest ?? null;
    if (digest === null || !isHexDigest(digest)) {
      blockers.push("对账预检缺少有效的 snapshotDigest");
    }
    if (preflight.reconcile !== null && !preflight.reconcile.canApply) {
      blockers.push("SF 对账预检判定不可应用（canApply=false）");
    }
  }
  if (!draft.acknowledged) {
    blockers.push("请先勾选确认框");
  }
  return blockers;
}

/**
 * Builds the exact camelCase `sf_write_confirm` payload. `basis` is sent only
 * for approve/reject; `grantRef` only for approve/reject in strict approval
 * mode (audit mode never forwards it); `expectedSnapshot` only for reconcile.
 */
export function buildConfirmArgs(
  preflight: WritePreflightDto,
  action: WriteAction,
  scope: { readonly factoryId: string | null; readonly projectId: string | null },
  draft: WriteDraftInput,
): SfWriteConfirmArgs {
  const decision = isDecisionAction(action);
  return {
    sessionId: preflight.sessionId,
    action,
    factoryId: preflight.factoryId ?? scope.factoryId,
    projectId: preflight.projectId ?? scope.projectId,
    confirmDigest: preflight.confirmDigest,
    expectedRevision: preflight.expectedRevision,
    basis: decision ? normalizedText(draft.basis) : null,
    grantRef: decision && preflight.requiresGrantRef ? normalizedText(draft.grantRef) : null,
    expectedSnapshot:
      action === "reconcile" ? (preflight.reconcile?.snapshotDigest ?? null) : null,
  };
}

export type WriteGate = "idle" | "green" | "yellow" | "red";

/** UI gate colour for an error kind, following ARCHITECTURE.md §3.8. */
export function gateForErrorKind(kind: IpcErrorKind): Exclude<WriteGate, "idle" | "green"> {
  switch (kind) {
    case "blocked":
    case "offline":
    case "unavailable":
      return "red";
    case "degraded":
    case "gap":
    case "drift":
    case "unknown":
      return "yellow";
  }
}

export function snapshotStatusLabel(preflight: WritePreflightDto): string {
  return formatUnknown(preflight.snapshot.status);
}

export function receiptStatusLabel(receipt: WriteConfirmDto): string {
  return formatUnknown(receipt.status ?? receipt.newStatus);
}
