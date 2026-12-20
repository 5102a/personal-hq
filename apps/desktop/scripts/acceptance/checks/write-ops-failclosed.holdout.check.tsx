// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { WritePreflightDto } from "../../../src/ipc";
import { MUTATION_IPC_COMMANDS } from "../../../src/ipc/commands";
import { buildConfirmArgs, confirmBlockers } from "../../../src/views/writeOps";

const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const GRANT_REF = "c".repeat(64);

function makePreflight(overrides: Partial<WritePreflightDto> = {}): WritePreflightDto {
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
    snapshot: null,
    reconcile: null,
    ...overrides,
  };
}

describe("controlled write fail-closed gates", () => {
  it("keeps the mutation IPC surface to exactly preflight plus confirm", () => {
    expect(MUTATION_IPC_COMMANDS).toEqual(["sf_write_preflight", "sf_write_confirm"]);
  });

  it("refuses confirmation before preflight, when blocked, or without acknowledgment", () => {
    expect(confirmBlockers(null, "approve", { basis: "ok", grantRef: "", acknowledged: true })).toEqual([
      "请先执行预检",
    ]);

    const blocked = confirmBlockers(
      makePreflight({
        blocked: true,
        blockReasonCode: "RECONCILE_REQUIRED",
        blockReason: "needs reconciliation",
        needsReconciliation: true,
      }),
      "approve",
      { basis: "ok", grantRef: "", acknowledged: true },
    );
    expect(blocked.some((item) => item.includes("RECONCILE_REQUIRED"))).toBe(true);

    const needsReconcile = confirmBlockers(
      makePreflight({ needsReconciliation: true }),
      "approve",
      { basis: "ok", grantRef: "", acknowledged: true },
    );
    expect(needsReconcile.some((item) => item.includes("RECONCILE_REQUIRED"))).toBe(true);

    expect(
      confirmBlockers(makePreflight(), "approve", {
        basis: "   ",
        grantRef: "",
        acknowledged: true,
      }),
    ).toContain("批准/拒绝必须填写审批依据");
    expect(
      confirmBlockers(makePreflight(), "approve", {
        basis: "ok",
        grantRef: "",
        acknowledged: false,
      }),
    ).toContain("请先勾选确认框");
  });

  it("enforces strict grantRef format and validates reconcile snapshot digests", () => {
    const strict = makePreflight({ requiresGrantRef: true });
    expect(
      confirmBlockers(strict, "approve", { basis: "ok", grantRef: "", acknowledged: true }),
    ).toContain("严格模式必须提供 grantRef");
    expect(
      confirmBlockers(strict, "approve", {
        basis: "ok",
        grantRef: "not-hex",
        acknowledged: true,
      }),
    ).toContain("grantRef 必须为 64 位小写十六进制");
    expect(
      confirmBlockers(strict, "approve", {
        basis: "ok",
        grantRef: GRANT_REF,
        acknowledged: true,
      }),
    ).toEqual([]);

    const reconcileReady = makePreflight({
      action: "reconcile",
      reconcile: {
        snapshotDigest: DIGEST_B,
        classification: "safe_auto_resume",
        canApply: true,
        applied: false,
        holds: [],
        reason: "Owner exited before dispatch",
        previousStatus: "running",
        newStatus: "running",
        proposedStatus: "waiting_inputs",
        lastSeq: 7,
        mode: "startup",
      },
    });
    expect(
      confirmBlockers(reconcileReady, "reconcile", {
        basis: "",
        grantRef: "",
        acknowledged: true,
      }),
    ).toEqual([]);

    const reconcileBlocked = makePreflight({
      action: "reconcile",
      reconcile: {
        ...reconcileReady.reconcile!,
        canApply: false,
      },
    });
    expect(
      confirmBlockers(reconcileBlocked, "reconcile", {
        basis: "",
        grantRef: "",
        acknowledged: true,
      }).some((item) => item.includes("canApply=false")),
    ).toBe(true);

    const reconcileMissingDigest = makePreflight({
      action: "reconcile",
      reconcile: null,
    });
    expect(
      confirmBlockers(reconcileMissingDigest, "reconcile", {
        basis: "",
        grantRef: "",
        acknowledged: true,
      }).some((item) => item.includes("snapshotDigest")),
    ).toBe(true);
  });

  it("builds exact confirm payloads and strips grantRef in audit mode", () => {
    const scope = { factoryId: "factory-scope", projectId: "project-scope" };
    const auditArgs = buildConfirmArgs(
      makePreflight({ requiresGrantRef: false }),
      "approve",
      scope,
      { basis: "  ok  ", grantRef: GRANT_REF, acknowledged: true },
    );
    expect(auditArgs).toEqual({
      sessionId: "sess-1",
      action: "approve",
      factoryId: "factory-1",
      projectId: "project-1",
      confirmDigest: DIGEST_A,
      expectedRevision: 7,
      basis: "ok",
      grantRef: null,
      expectedSnapshot: null,
    });

    const strictArgs = buildConfirmArgs(
      makePreflight({ requiresGrantRef: true, factoryId: null, projectId: null }),
      "approve",
      scope,
      { basis: " ok ", grantRef: `  ${GRANT_REF}  `, acknowledged: true },
    );
    expect(strictArgs.factoryId).toBe("factory-scope");
    expect(strictArgs.projectId).toBe("project-scope");
    expect(strictArgs.grantRef).toBe(GRANT_REF);

    const reconcileArgs = buildConfirmArgs(
      makePreflight({
        action: "reconcile",
        reconcile: {
          snapshotDigest: DIGEST_B,
          classification: "safe_auto_resume",
          canApply: true,
          applied: false,
          holds: [],
          reason: null,
          previousStatus: null,
          newStatus: null,
          proposedStatus: null,
          lastSeq: null,
          mode: null,
        },
      }),
      "reconcile",
      scope,
      { basis: "ignored", grantRef: GRANT_REF, acknowledged: true },
    );
    expect(reconcileArgs.basis).toBeNull();
    expect(reconcileArgs.grantRef).toBeNull();
    expect(reconcileArgs.expectedSnapshot).toBe(DIGEST_B);
  });
});
