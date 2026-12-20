import { describe, expect, it } from "vitest";
import fixture from "./writeOpsContract.json";
import type { WriteConfirmDto, WritePreflightDto } from "./dto";

const PREFLIGHT_KEYS = [
  "action",
  "blockReason",
  "blockReasonCode",
  "blocked",
  "confirmDigest",
  "expectedRevision",
  "factoryId",
  "needsReconciliation",
  "projectId",
  "reconcile",
  "requiresGrantRef",
  "sessionId",
  "snapshot",
];

const SNAPSHOT_KEYS = [
  "actionsKind",
  "approvalId",
  "approvalProvenance",
  "approved",
  "currentStage",
  "error",
  "factoryId",
  "healthReason",
  "healthStatus",
  "lastSeq",
  "nextAction",
  "projectId",
  "receiptDigest",
  "relatedRunId",
  "sessionId",
  "specId",
  "status",
  "updatedAt",
  "waitReason",
];

const CONFIRM_KEYS = [
  "action",
  "applied",
  "classification",
  "factoryId",
  "holds",
  "httpStatus",
  "newStatus",
  "outcome",
  "reason",
  "sessionId",
  "status",
];

function sortedKeys(value: object): string[] {
  return Object.keys(value).sort();
}

describe("M2-01 write DTO cross-language contract fixture", () => {
  // The Rust side (`write_ops.rs`) round-trips these exact JSON samples through
  // `WritePreflightDto`/`WriteConfirmDto` and asserts byte-for-byte key parity.
  const preflights: readonly [string, WritePreflightDto][] = [
    ["preflight", fixture.preflight],
    ["preflightMinimal", fixture.preflightMinimal],
    ["reconcilePreflight", fixture.reconcilePreflight],
  ];
  const confirms: readonly [string, WriteConfirmDto][] = [
    ["confirm", fixture.confirm],
    ["confirmReconcile", fixture.confirmReconcile],
  ];

  it("keeps preflight/snapshot keys identical to the shared fixture", () => {
    for (const [name, sample] of preflights) {
      expect(sortedKeys(sample), name).toEqual(PREFLIGHT_KEYS);
      expect(sortedKeys(sample.snapshot), `${name}.snapshot`).toEqual(SNAPSHOT_KEYS);
      expect(sortedKeys(sample), name).not.toContain("waitSince");
      expect(sortedKeys(sample), name).not.toContain("revision");
    }
  });

  it("keeps confirm receipt keys identical to the shared fixture", () => {
    for (const [name, sample] of confirms) {
      expect(sortedKeys(sample), name).toEqual(CONFIRM_KEYS);
    }
  });

  it("documents nullable snapshot fields and nullable confirm holds", () => {
    const minimal = fixture.preflightMinimal.snapshot;
    expect(minimal.projectId).toBeNull();
    expect(minimal.specId).toBeNull();
    expect(minimal.healthStatus).toBeNull();
    expect(minimal.lastSeq).toBeNull();
    expect(minimal.nextAction).toBeNull();
    expect(fixture.confirm.holds).toBeNull();
    expect(fixture.confirmReconcile.holds).toEqual(["dispatch_unconfirmed"]);
  });
});
