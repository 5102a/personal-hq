import { describe, expect, it } from "vitest";
import type { WritePreflightDto } from "../src/ipc";
import {
  buildConfirmArgs,
  confirmBlockers,
  gateForErrorKind,
  isHexDigest,
  normalizedText,
} from "../src/views/writeOps";

const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);

function preflight(overrides: Partial<WritePreflightDto> = {}): WritePreflightDto {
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
      waitReason: null,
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

describe("writeOps pure guards", () => {
  it("accepts only 64 lowercase hex digests", () => {
    expect(isHexDigest(DIGEST_A)).toBe(true);
    expect(isHexDigest("A".repeat(64))).toBe(false);
    expect(isHexDigest("a".repeat(63))).toBe(false);
    expect(isHexDigest(`${"a".repeat(63)}g`)).toBe(false);
    expect(isHexDigest("")).toBe(false);
  });

  it("trims text and treats blank as missing", () => {
    expect(normalizedText("  ship it  ")).toBe("ship it");
    expect(normalizedText(" \n\t ")).toBeNull();
    expect(normalizedText("")).toBeNull();
  });

  it("blocks confirm until preflight, basis and acknowledgement are present", () => {
    expect(confirmBlockers(null, "approve", { basis: "x", grantRef: "", acknowledged: true })).toEqual(
      ["请先执行预检"],
    );
    const ready = preflight();
    expect(
      confirmBlockers(ready, "approve", { basis: "  ", grantRef: "", acknowledged: false }),
    ).toEqual(["批准/拒绝必须填写审批依据", "请先勾选确认框"]);
    expect(
      confirmBlockers(ready, "approve", { basis: "ok", grantRef: "", acknowledged: true }),
    ).toEqual([]);
  });

  it("requires a valid grantRef only for decisions in strict mode", () => {
    const strict = preflight({ requiresGrantRef: true });
    expect(
      confirmBlockers(strict, "approve", { basis: "ok", grantRef: "", acknowledged: true }),
    ).toEqual(["严格模式必须提供 grantRef"]);
    expect(
      confirmBlockers(strict, "reject", { basis: "ok", grantRef: "XYZ", acknowledged: true }),
    ).toEqual(["grantRef 必须为 64 位小写十六进制"]);
    expect(
      confirmBlockers(strict, "approve", { basis: "ok", grantRef: DIGEST_A, acknowledged: true }),
    ).toEqual([]);
    // Non-decision actions never need a grantRef even in strict mode.
    expect(
      confirmBlockers({ ...strict, action: "resume" }, "resume", {
        basis: "",
        grantRef: "",
        acknowledged: true,
      }),
    ).toEqual([]);
  });

  it("validates any non-empty grantRef shape even in audit mode or for non-decisions", () => {
    const audit = preflight();
    expect(
      confirmBlockers(audit, "approve", { basis: "ok", grantRef: "NOT-HEX", acknowledged: true }),
    ).toEqual(["grantRef 必须为 64 位小写十六进制"]);
    expect(
      confirmBlockers(audit, "resume", {
        basis: "",
        grantRef: "NOT-HEX",
        acknowledged: true,
      }),
    ).toEqual(["grantRef 必须为 64 位小写十六进制"]);
    expect(
      confirmBlockers(audit, "approve", { basis: "ok", grantRef: "", acknowledged: true }),
    ).toEqual([]);
  });

  it("blocks any non-reconcile action while needsReconciliation is set", () => {
    const needs = preflight({ needsReconciliation: true });
    expect(
      confirmBlockers(needs, "resume", { basis: "", grantRef: "", acknowledged: true }),
    ).toEqual(["会话健康状态需要先对账（RECONCILE_REQUIRED）"]);
    const blocked = preflight({
      blocked: true,
      blockReasonCode: "RECONCILE_REQUIRED",
      blockReason: "需先对账",
    });
    expect(
      confirmBlockers(blocked, "approve", { basis: "ok", grantRef: "", acknowledged: true }),
    ).toEqual(["预检已阻断（RECONCILE_REQUIRED）：需先对账"]);
  });

  it("requires a valid reconcile snapshotDigest and canApply=true", () => {
    const reconcile = preflight({
      action: "reconcile",
      reconcile: {
        snapshotDigest: null,
        classification: "safe_auto_resume",
        canApply: true,
        applied: false,
        holds: [],
        reason: "ok",
        previousStatus: "running",
        newStatus: "running",
        proposedStatus: "waiting_inputs",
        lastSeq: 7,
        mode: "startup",
      },
    });
    expect(
      confirmBlockers(reconcile, "reconcile", { basis: "", grantRef: "", acknowledged: true }),
    ).toEqual(["对账预检缺少有效的 snapshotDigest"]);

    const notApplicable = preflight({
      action: "reconcile",
      reconcile: {
        ...reconcile.reconcile!,
        snapshotDigest: DIGEST_B,
        canApply: false,
      },
    });
    expect(
      confirmBlockers(notApplicable, "reconcile", {
        basis: "",
        grantRef: "",
        acknowledged: true,
      }),
    ).toEqual(["SF 对账预检判定不可应用（canApply=false）"]);
  });

  it("builds the exact confirm payload per action", () => {
    const audit = preflight();
    expect(
      buildConfirmArgs(
        audit,
        "approve",
        { factoryId: "factory-1", projectId: "project-1" },
        { basis: "ok", grantRef: DIGEST_A, acknowledged: true },
      ),
    ).toMatchObject({ basis: "ok", grantRef: null, expectedSnapshot: null });

    const decision = preflight({ requiresGrantRef: true });
    expect(
      buildConfirmArgs(
        decision,
        "reject",
        { factoryId: "factory-1", projectId: "project-1" },
        { basis: "  risk  ", grantRef: ` ${DIGEST_A} `, acknowledged: true },
      ),
    ).toEqual({
      sessionId: "sess-1",
      action: "reject",
      factoryId: "factory-1",
      projectId: "project-1",
      confirmDigest: DIGEST_A,
      expectedRevision: 7,
      basis: "risk",
      grantRef: DIGEST_A,
      expectedSnapshot: null,
    });

    const reconcile = preflight({
      action: "reconcile",
      reconcile: {
        snapshotDigest: DIGEST_B,
        classification: "safe_auto_resume",
        canApply: true,
        applied: false,
        holds: [],
        reason: "ok",
        previousStatus: "running",
        newStatus: "running",
        proposedStatus: "waiting_inputs",
        lastSeq: 7,
        mode: "startup",
      },
    });
    expect(
      buildConfirmArgs(
        reconcile,
        "reconcile",
        { factoryId: "factory-1", projectId: "project-1" },
        { basis: "ignored", grantRef: DIGEST_A, acknowledged: true },
      ),
    ).toEqual({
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
  });

  it("maps error kinds to red/yellow write gates", () => {
    expect(gateForErrorKind("blocked")).toBe("red");
    expect(gateForErrorKind("offline")).toBe("red");
    expect(gateForErrorKind("unavailable")).toBe("red");
    expect(gateForErrorKind("degraded")).toBe("yellow");
    expect(gateForErrorKind("gap")).toBe("yellow");
    expect(gateForErrorKind("drift")).toBe("yellow");
    expect(gateForErrorKind("unknown")).toBe("yellow");
  });
});
