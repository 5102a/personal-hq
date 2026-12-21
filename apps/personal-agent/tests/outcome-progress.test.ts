import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { execute } from "../src/commands.ts";
import {
  deriveOutcomeProgress,
  OUTCOME_EVIDENCE_STATUSES,
  type OutcomeProgressInputs,
} from "../src/outcome-progress.ts";
import { Store } from "../src/store.ts";

const PROJECT = "project-hq";
const T0 = "2026-12-21T00:00:00Z";

type WorkOrderInit = {
  id: string;
  projectId?: string;
  title?: string;
  owner?: string | null;
  acceptedAt?: string | null;
  status?: "open" | "closed";
  changedAt?: string;
  synthetic?: boolean;
};

function workOrder(init: WorkOrderInit) {
  return {
    projectId: PROJECT,
    title: `工单 ${init.id}`,
    owner: "owner-synthetic",
    acceptedAt: "2026-12-21T01:00:00Z",
    status: "closed" as const,
    changedAt: "2026-12-21T02:00:00Z",
    synthetic: true,
    ...init,
  };
}

function item(
  init: {
    id: string;
    workOrderId: string;
    projectId?: string;
    title?: string;
    requiresRealDevice?: boolean;
    changedAt?: string;
    synthetic?: boolean;
  },
) {
  return {
    projectId: PROJECT,
    title: `验收项 ${init.id}`,
    requiresRealDevice: false,
    changedAt: "2026-12-21T02:30:00Z",
    synthetic: true,
    ...init,
  };
}

function evidence(init: {
  id: string;
  itemId: string;
  kind?: "dev_complete" | "offline_test" | "real_device" | "screenshot" | "manual";
  status?: "valid" | "missing" | "expired" | "untested" | "failed" | "unreachable";
  recordedAt?: string;
  changedAt?: string;
  synthetic?: boolean;
}) {
  return {
    kind: "offline_test" as const,
    status: "valid" as const,
    recordedAt: "2026-12-21T03:00:00Z",
    changedAt: "2026-12-21T03:00:00Z",
    synthetic: true,
    ...init,
  };
}

function verification(init: {
  id: string;
  itemId: string;
  attempt: number;
  result: "passed" | "failed";
  verifiedAt?: string;
  synthetic?: boolean;
}) {
  return {
    verifiedAt: "2026-12-21T04:00:00Z",
    synthetic: true,
    ...init,
  };
}

function openStore(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pa-outcome-progress-"));
  const stores: Store[] = [];
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return {
    dir,
    open() {
      const store = new Store(dir);
      stores.push(store);
      return store;
    },
  };
}

function seedScenario(store: Store) {
  for (const id of ["wo-a", "wo-b", "wo-c", "wo-d"]) {
    store.record({
      op: "workOrder",
      ...workOrder({ id }),
    });
  }
  for (const init of [
    { id: "item-a", workOrderId: "wo-a", requiresRealDevice: true },
    { id: "item-b", workOrderId: "wo-b" },
    { id: "item-c", workOrderId: "wo-c", requiresRealDevice: true },
    { id: "item-d", workOrderId: "wo-d" },
  ]) {
    store.record({ op: "outcomeItem", ...item(init) });
  }
  store.record({
    op: "outcomeEvidence",
    ...evidence({ id: "ev-a-offline", itemId: "item-a" }),
  });
  store.record({
    op: "outcomeEvidence",
    ...evidence({
      id: "ev-a-real",
      itemId: "item-a",
      kind: "real_device",
      recordedAt: "2026-12-21T03:05:00Z",
      changedAt: "2026-12-21T03:05:00Z",
    }),
  });
  store.record({
    op: "outcomeEvidence",
    ...evidence({ id: "ev-b-offline", itemId: "item-b" }),
  });
  store.record({
    op: "outcomeEvidence",
    ...evidence({ id: "ev-c-offline", itemId: "item-c" }),
  });
  // Real-device evidence exists but is still untested (未测).
  store.record({
    op: "outcomeEvidence",
    ...evidence({
      id: "ev-c-real",
      itemId: "item-c",
      kind: "real_device",
      status: "untested",
      recordedAt: "2026-12-21T03:10:00Z",
      changedAt: "2026-12-21T03:10:00Z",
    }),
  });
  // A previously valid evidence record has expired (失效).
  store.record({
    op: "outcomeEvidence",
    ...evidence({
      id: "ev-d-offline",
      itemId: "item-d",
      status: "expired",
      recordedAt: "2026-12-21T03:15:00Z",
      changedAt: "2026-12-21T03:15:00Z",
    }),
  });
  for (const id of ["item-a", "item-b", "item-c", "item-d"]) {
    store.record({
      op: "outcomeVerification",
      ...verification({
        id: `ver-${id}-1`,
        itemId: id,
        attempt: 1,
        result: "passed",
      }),
    });
  }
}

test("B3: all work orders closed with one real-device-untested and one expired evidence item keeps the four stages independent", (t) => {
  const { open } = openStore(t);
  const store = open();
  seedScenario(store);

  const view = store.outcomeProgress();
  assert.equal(view.schema, "pa-outcome-progress/v1");
  assert.equal(view.origin, "synthetic");
  assert.deepEqual(
    view.stages.map((stage) => [stage.id, stage.label]),
    [
      ["accepted", "已接手"],
      ["development", "开发进度"],
      ["acceptance", "验收进度"],
      ["final", "最终结果"],
    ],
  );
  const accepted = view.stages[0];
  const development = view.stages[1];
  const acceptance = view.stages[2];
  const final = view.stages[3];
  assert.ok(accepted);
  assert.ok(development);
  assert.ok(acceptance);
  assert.ok(final);
  // All four work orders are accepted and closed, yet acceptance stays at 2/4.
  assert.equal(accepted.numerator, 4);
  assert.equal(accepted.denominator, 4);
  assert.equal(accepted.evidenceStatus, "valid");
  assert.equal(development.numerator, 4);
  assert.equal(development.denominator, 4);
  assert.equal(development.evidenceStatus, "valid");
  assert.equal(acceptance.numerator, 2);
  assert.equal(acceptance.denominator, 4);
  assert.equal(acceptance.evidenceStatus, "expired");
  assert.equal(final.numerator, 2);
  assert.equal(final.denominator, 4);
  assert.equal(final.verdict, "pending");
  assert.equal(final.verdictLabel, "进行中（未全部验收通过）");
  assert.equal(final.evidenceStatus, "expired");
  assert.equal(final.changedAt, "2026-12-21T04:00:00Z");
  for (const stage of view.stages) {
    assert.equal(typeof stage.numerator, "number");
    assert.equal(typeof stage.denominator, "number");
    assert.equal(typeof stage.evidenceStatus, "string");
    assert.equal(typeof stage.evidenceLabel, "string");
    assert.equal(typeof stage.changedAt, "string");
    assert.deepEqual(Object.keys(stage.evidenceCounts), [...OUTCOME_EVIDENCE_STATUSES]);
  }
  assert.equal(development.evidenceCounts.valid, 4);
  assert.equal(accepted.evidenceCounts.valid, 4);
  assert.equal(acceptance.evidenceCounts.valid, 2);
  assert.equal(acceptance.evidenceCounts.untested, 1);
  assert.equal(acceptance.evidenceCounts.expired, 1);

  assert.equal(view.finalResult.verdict, "pending");
  assert.equal(view.finalResult.numerator, 2);
  assert.equal(view.finalResult.denominator, 4);
  assert.equal(view.finalResult.blocked, false);
  assert.equal(view.finalResult.reopenedCount, 0);
  assert.deepEqual(view.counts, {
    items: 4,
    accepted: 4,
    developmentDone: 4,
    acceptancePassed: 2,
    reopened: 0,
  });
  assert.deepEqual(view.exceptions, []);
  assert.deepEqual(view.reopenHistory, []);

  const byId = new Map(view.items.map((entry) => [entry.id, entry]));
  const itemC = byId.get("item-c");
  assert.ok(itemC);
  assert.equal(itemC.accepted, true);
  assert.equal(itemC.developmentStatus, "closed");
  assert.equal(itemC.developmentCounted, true);
  assert.equal(itemC.acceptanceState, "pending");
  assert.equal(itemC.acceptanceLabel, "待验收");
  assert.equal(itemC.evidenceStatus, "untested");
  assert.equal(itemC.evidenceLabel, "未测");
  assert.equal(itemC.changedAt, "2026-12-21T04:00:00Z");
  assert.equal(itemC.blocked, false);

  const itemD = byId.get("item-d");
  assert.ok(itemD);
  assert.equal(itemD.developmentStatus, "closed");
  assert.equal(itemD.acceptanceState, "pending");
  assert.equal(itemD.evidenceStatus, "expired");
  assert.equal(itemD.evidenceLabel, "已失效");
  // Expired and untested items remain in the denominator and are not fabricated as passed.
  assert.equal(byId.get("item-a")?.acceptanceState, "passed");
  assert.equal(byId.get("item-b")?.acceptanceState, "passed");

  // Deterministic: no wall clock, repeated derivation and CLI execution agree.
  const second = store.outcomeProgress();
  assert.deepEqual(second, view);
  assert.equal(second.stages[3]?.changedAt, "2026-12-21T04:00:00Z");
});

test("B3: failed re-verification reopens an item and later passing re-verification keeps the reopen history", () => {
  const base: OutcomeProgressInputs = {
    workOrders: [workOrder({ id: "wo-a" })],
    items: [item({ id: "item-a", workOrderId: "wo-a" })],
    evidence: [evidence({ id: "ev-a", itemId: "item-a" })],
    verifications: [
      verification({ id: "ver-a-1", itemId: "item-a", attempt: 1, result: "passed" }),
    ],
  };
  const passed = deriveOutcomeProgress(base);
  assert.equal(passed.stages[2]?.numerator, 1);
  assert.equal(passed.finalResult.verdict, "passed");

  const reopened = deriveOutcomeProgress({
    ...base,
    verifications: [
      ...base.verifications,
      verification({
        id: "ver-a-2",
        itemId: "item-a",
        attempt: 2,
        result: "failed",
        verifiedAt: "2026-12-21T05:00:00Z",
      }),
    ],
  });
  assert.equal(reopened.items[0]?.acceptanceState, "reopened");
  assert.equal(reopened.items[0]?.acceptanceLabel, "已重新打开（待复验）");
  assert.equal(reopened.items[0]?.reopenCount, 1);
  assert.equal(reopened.items[0]?.lastReopenedAt, "2026-12-21T05:00:00Z");
  assert.equal(reopened.items[0]?.latestAttempt, 2);
  assert.deepEqual(reopened.items[0]?.reopens, [
    { attempt: 2, verifiedAt: "2026-12-21T05:00:00Z" },
  ]);
  assert.equal(reopened.stages[2]?.numerator, 0);
  assert.equal(reopened.stages[2]?.denominator, 1);
  assert.equal(reopened.stages[3]?.verdict, "reopened");
  assert.equal(reopened.finalResult.verdict, "reopened");
  assert.equal(reopened.finalResult.reopenedCount, 1);
  assert.equal(reopened.finalResult.blocked, false);
  assert.equal(reopened.counts.reopened, 1);
  assert.deepEqual(reopened.reopenHistory, [
    { itemId: "item-a", attempt: 2, verifiedAt: "2026-12-21T05:00:00Z" },
  ]);

  const repassed = deriveOutcomeProgress({
    ...base,
    verifications: [
      ...base.verifications,
      verification({
        id: "ver-a-2",
        itemId: "item-a",
        attempt: 2,
        result: "failed",
        verifiedAt: "2026-12-21T05:00:00Z",
      }),
      verification({
        id: "ver-a-3",
        itemId: "item-a",
        attempt: 3,
        result: "passed",
        verifiedAt: "2026-12-21T06:00:00Z",
      }),
    ],
  });
  assert.equal(repassed.items[0]?.acceptanceState, "passed");
  assert.equal(repassed.items[0]?.reopenCount, 1);
  assert.deepEqual(repassed.items[0]?.reopens, [
    { attempt: 2, verifiedAt: "2026-12-21T05:00:00Z" },
  ]);
  assert.equal(repassed.stages[3]?.verdict, "passed");
  assert.equal(repassed.finalResult.verdict, "passed");
  assert.equal(repassed.finalResult.reopenedCount, 0);
  assert.deepEqual(repassed.reopenHistory, [
    { itemId: "item-a", attempt: 2, verifiedAt: "2026-12-21T05:00:00Z" },
  ]);
});

test("B3: closing a work order never impersonates acceptance and required evidence cannot be substituted", () => {
  const closedWithoutVerification = deriveOutcomeProgress({
    workOrders: [workOrder({ id: "wo-a", status: "closed" })],
    items: [item({ id: "item-a", workOrderId: "wo-a" })],
    evidence: [evidence({ id: "ev-a", itemId: "item-a" })],
    verifications: [],
  });
  assert.equal(closedWithoutVerification.stages[1]?.numerator, 1);
  assert.equal(closedWithoutVerification.stages[2]?.numerator, 0);
  assert.equal(closedWithoutVerification.finalResult.verdict, "pending");

  const screenshotOnly = deriveOutcomeProgress({
    workOrders: [workOrder({ id: "wo-a" })],
    items: [item({ id: "item-a", workOrderId: "wo-a", requiresRealDevice: true })],
    evidence: [
      evidence({ id: "ev-a-shot", itemId: "item-a", kind: "screenshot", status: "valid" }),
    ],
    verifications: [
      verification({ id: "ver-a-1", itemId: "item-a", attempt: 1, result: "passed" }),
    ],
  });
  assert.equal(screenshotOnly.items[0]?.evidenceStatus, "missing");
  assert.equal(screenshotOnly.items[0]?.acceptanceState, "pending");
  assert.equal(screenshotOnly.stages[2]?.numerator, 0);
  assert.equal(screenshotOnly.finalResult.verdict, "pending");

  const manualOnly = deriveOutcomeProgress({
    workOrders: [workOrder({ id: "wo-a" })],
    items: [item({ id: "item-a", workOrderId: "wo-a" })],
    evidence: [evidence({ id: "ev-a-manual", itemId: "item-a", kind: "manual" })],
    verifications: [],
  });
  assert.equal(manualOnly.items[0]?.evidenceStatus, "missing");
  assert.equal(manualOnly.finalResult.verdict, "pending");

  const openWorkOrder = deriveOutcomeProgress({
    workOrders: [workOrder({ id: "wo-a", status: "open" })],
    items: [item({ id: "item-a", workOrderId: "wo-a" })],
    evidence: [evidence({ id: "ev-a", itemId: "item-a" })],
    verifications: [
      verification({ id: "ver-a-1", itemId: "item-a", attempt: 1, result: "passed" }),
    ],
  });
  assert.equal(openWorkOrder.stages[1]?.numerator, 0);
  assert.equal(openWorkOrder.stages[2]?.numerator, 1);
  assert.equal(openWorkOrder.stages[3]?.verdict, "pending");
  assert.equal(openWorkOrder.finalResult.verdict, "pending");

  const unaccepted = deriveOutcomeProgress({
    workOrders: [workOrder({ id: "wo-a", owner: null, acceptedAt: null })],
    items: [item({ id: "item-a", workOrderId: "wo-a" })],
    evidence: [evidence({ id: "ev-a", itemId: "item-a" })],
    verifications: [
      verification({ id: "ver-a-1", itemId: "item-a", attempt: 1, result: "passed" }),
    ],
  });
  assert.equal(unaccepted.stages[0]?.numerator, 0);
  assert.equal(unaccepted.stages[2]?.numerator, 1);
  assert.equal(unaccepted.finalResult.verdict, "pending");
});

test("B3: malformed, forged, orphan, duplicate and cross-project inputs fail closed", () => {
  const empty = deriveOutcomeProgress({} as OutcomeProgressInputs);
  assert.equal(empty.finalResult.verdict, "unknown");
  assert.equal(empty.finalResult.blocked, true);
  assert.equal(empty.stages.length, 4);
  assert.ok(empty.exceptions.length > 0);

  const invalidStatus = deriveOutcomeProgress({
    workOrders: [workOrder({ id: "wo-a" })],
    items: [item({ id: "item-a", workOrderId: "wo-a" })],
    evidence: [
      {
        id: "ev-a",
        itemId: "item-a",
        kind: "offline_test",
        // Forged/invalid status (raw input never accepts an outcome verdict here).
        status: "passed",
        recordedAt: "2026-12-21T03:00:00Z",
        changedAt: "2026-12-21T03:00:00Z",
        synthetic: true,
      } as unknown as OutcomeProgressInputs["evidence"][number],
    ],
    verifications: [
      verification({ id: "ver-a-1", itemId: "item-a", attempt: 1, result: "passed" }),
    ],
  });
  assert.equal(invalidStatus.finalResult.verdict, "unknown");
  assert.equal(invalidStatus.finalResult.blocked, true);
  assert.equal(invalidStatus.items[0]?.acceptanceState, "pending");
  assert.equal(invalidStatus.items[0]?.evidenceStatus, "unknown");
  assert.equal(invalidStatus.stages[2]?.numerator, 0);
  assert.ok(
    invalidStatus.exceptions.some(
      (exception) => exception.kind === "invalid_record" && exception.identity === "ev-a",
    ),
  );

  const invalidTimestamp = deriveOutcomeProgress({
    workOrders: [workOrder({ id: "wo-a", changedAt: "not-a-timestamp" })],
    items: [item({ id: "item-a", workOrderId: "wo-a" })],
    evidence: [],
    verifications: [],
  });
  assert.equal(invalidTimestamp.finalResult.verdict, "unknown");
  assert.ok(
    invalidTimestamp.exceptions.some(
      (exception) => exception.kind === "invalid_record" && exception.identity === "wo-a",
    ),
  );

  const unreachable = deriveOutcomeProgress({
    workOrders: [workOrder({ id: "wo-a" })],
    items: [item({ id: "item-a", workOrderId: "wo-a" })],
    evidence: [evidence({ id: "ev-a", itemId: "item-a", status: "unreachable" })],
    verifications: [
      verification({ id: "ver-a-1", itemId: "item-a", attempt: 1, result: "passed" }),
    ],
  });
  assert.equal(unreachable.items[0]?.evidenceStatus, "unreachable");
  assert.equal(unreachable.items[0]?.evidenceLabel, "不可达");
  assert.equal(unreachable.items[0]?.acceptanceState, "pending");
  assert.equal(unreachable.items[0]?.blocked, true);
  assert.equal(unreachable.stages[2]?.numerator, 0);
  assert.equal(unreachable.finalResult.verdict, "unknown");
  assert.ok(
    unreachable.exceptions.some((exception) => exception.kind === "unreachable_evidence"),
  );

  const orphanItem = deriveOutcomeProgress({
    workOrders: [],
    items: [item({ id: "item-orphan", workOrderId: "wo-missing" })],
    evidence: [evidence({ id: "ev-orphan", itemId: "item-orphan" })],
    verifications: [],
  });
  assert.equal(orphanItem.items[0]?.blocked, true);
  assert.equal(orphanItem.items[0]?.developmentStatus, "unknown");
  assert.equal(orphanItem.finalResult.verdict, "unknown");
  assert.equal(orphanItem.finalResult.denominator, 1);
  assert.equal(orphanItem.stages[1]?.numerator, 0);
  assert.ok(
    orphanItem.exceptions.some(
      (exception) => exception.kind === "orphan_reference" && exception.identity === "item-orphan",
    ),
  );

  const projectMismatch = deriveOutcomeProgress({
    workOrders: [workOrder({ id: "wo-a", projectId: "project-other" })],
    items: [item({ id: "item-a", workOrderId: "wo-a", projectId: PROJECT })],
    evidence: [],
    verifications: [],
  });
  assert.equal(projectMismatch.finalResult.verdict, "unknown");
  assert.equal(projectMismatch.items[0]?.blocked, true);
  assert.ok(projectMismatch.exceptions.some((exception) => exception.kind === "project_mismatch"));

  const crossProject = deriveOutcomeProgress(
    {
      workOrders: [
        workOrder({ id: "wo-a" }),
        workOrder({ id: "wo-foreign", projectId: "project-other" }),
      ],
      items: [
        item({ id: "item-a", workOrderId: "wo-a" }),
        item({ id: "item-foreign", workOrderId: "wo-foreign", projectId: "project-other" }),
      ],
      evidence: [evidence({ id: "ev-a", itemId: "item-a" })],
      verifications: [
        verification({ id: "ver-a-1", itemId: "item-a", attempt: 1, result: "passed" }),
      ],
    },
    { scopeProjectId: PROJECT },
  );
  assert.equal(crossProject.items.length, 1);
  assert.equal(crossProject.items[0]?.id, "item-a");
  assert.equal(crossProject.finalResult.verdict, "unknown");
  assert.equal(crossProject.finalResult.blocked, true);
  assert.ok(crossProject.exceptions.some((exception) => exception.kind === "cross_project_record"));
  assert.ok(
    crossProject.exceptions.some(
      (exception) =>
        exception.kind === "cross_project_record" && exception.identity === "wo-foreign",
    ),
  );

  const duplicateAttempt = deriveOutcomeProgress({
    workOrders: [workOrder({ id: "wo-a" })],
    items: [item({ id: "item-a", workOrderId: "wo-a" })],
    evidence: [evidence({ id: "ev-a", itemId: "item-a" })],
    verifications: [
      verification({ id: "ver-a-1", itemId: "item-a", attempt: 1, result: "passed" }),
      verification({ id: "ver-a-2", itemId: "item-a", attempt: 1, result: "failed" }),
    ],
  });
  assert.equal(duplicateAttempt.finalResult.verdict, "unknown");
  assert.equal(duplicateAttempt.items[0]?.blocked, true);
  assert.ok(duplicateAttempt.exceptions.some((exception) => exception.kind === "duplicate_attempt"));

  const duplicateEvidence = deriveOutcomeProgress({
    workOrders: [workOrder({ id: "wo-a" })],
    items: [item({ id: "item-a", workOrderId: "wo-a" })],
    evidence: [
      evidence({ id: "ev-a", itemId: "item-a" }),
      evidence({ id: "ev-a", itemId: "item-a" }),
    ],
    verifications: [
      verification({ id: "ver-a-1", itemId: "item-a", attempt: 1, result: "passed" }),
    ],
  });
  assert.equal(duplicateEvidence.finalResult.verdict, "unknown");
  assert.equal(duplicateEvidence.items[0]?.evidenceStatus, "unknown");
  assert.ok(duplicateEvidence.exceptions.some((exception) => exception.kind === "duplicate_id"));
});

test("B3: store and CLI expose the read-only outcome progress view with contract validation", async (t) => {
  const { open } = openStore(t);
  const store = open();
  await execute(store, { op: "workOrder", ...workOrder({ id: "wo-a" }) });
  await execute(store, { op: "outcomeItem", ...item({ id: "item-a", workOrderId: "wo-a" }) });
  await execute(store, { op: "outcomeItem", ...item({ id: "item-b", workOrderId: "wo-a" }) });
  await execute(store, {
    op: "outcomeEvidence",
    ...evidence({ id: "ev-a", itemId: "item-a" }),
  });
  await execute(store, {
    op: "outcomeEvidence",
    ...evidence({
      id: "ev-b",
      itemId: "item-b",
      status: "expired",
      changedAt: "2026-12-21T03:30:00Z",
    }),
  });
  await execute(store, {
    op: "outcomeVerification",
    ...verification({ id: "ver-a-1", itemId: "item-a", attempt: 1, result: "passed" }),
  });
  await execute(store, {
    op: "outcomeVerification",
    ...verification({ id: "ver-b-1", itemId: "item-b", attempt: 1, result: "passed" }),
  });

  const before = store.history(0);
  const first = await execute(store, { op: "outcomeProgress" });
  const second = await execute(store, { op: "outcomeProgress" });
  assert.deepEqual(first, second);
  assert.equal(first.schema, "pa-outcome-progress/v1");
  assert.equal(first.stages.length, 4);
  assert.equal(first.stages[1]?.numerator, 2);
  assert.equal(first.stages[2]?.numerator, 1);
  assert.equal(first.stages[2]?.denominator, 2);
  assert.equal(first.finalResult.verdict, "pending");
  assert.equal(first.finalResult.blocked, false);
  // Read-only: the projection does not append history or mutate records.
  assert.deepEqual(store.history(0), before);

  // Failed re-verification reopens item-a through the append-only record path.
  await execute(store, {
    op: "outcomeVerification",
    ...verification({
      id: "ver-a-2",
      itemId: "item-a",
      attempt: 2,
      result: "failed",
      verifiedAt: "2026-12-21T05:00:00Z",
    }),
  });
  const reopened = store.outcomeProgress();
  const reopenedItem = reopened.items.find((entry) => entry.id === "item-a");
  assert.equal(reopenedItem?.acceptanceState, "reopened");
  assert.equal(reopenedItem?.reopenCount, 1);
  assert.equal(reopened.finalResult.verdict, "reopened");
  assert.equal(reopened.finalResult.blocked, false);

  // Rejected inputs fail closed at the record boundary.
  await assert.rejects(
    () =>
      execute(store, {
        op: "outcomeVerification",
        ...verification({ id: "ver-a-duplicate", itemId: "item-a", attempt: 1, result: "passed" }),
      }),
    /invalid_acceptance/,
  );
  await assert.rejects(
    () =>
      execute(store, {
        op: "outcomeItem",
        ...item({ id: "item-orphan", workOrderId: "wo-missing" }),
      }),
    /invalid_dependency/,
  );
  await assert.rejects(
    () =>
      execute(store, {
        op: "outcomeEvidence",
        ...evidence({
          id: "ev-invalid",
          itemId: "item-a",
          status: "passed" as unknown as "valid",
        }),
      }),
    /invalid_acceptance/,
  );
  await assert.rejects(
    () =>
      execute(store, {
        op: "outcomeEvidence",
        ...evidence({ id: "ev-orphan", itemId: "item-missing" }),
      }),
    /invalid_dependency/,
  );
  await assert.rejects(
    () => execute(store, { op: "outcomeProgress", scopeProjectId: PROJECT }),
    /invalid_input/,
  );
});
