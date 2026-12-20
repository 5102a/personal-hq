import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.ts";
import { execute } from "../src/commands.ts";
import {
  deriveAdjustmentExecution,
  type AdjustmentExecutionInputs,
  type AdjustmentWriteChannel,
} from "../src/adjustment-execution.ts";
import { diffGoalFields, goalFieldsOf, type GoalFields } from "../src/goal-adjustments.ts";

const GOAL_ID = "spatial-device-viewing";
const GOAL_TITLE = "Spatial Workbench 支持跨设备观看";
const OWNER = "spatial-lead-synthetic";
const WORKER = "spatial-device-worker-synthetic";
const DECIDER = "user-synthetic";
const TEXT = "Spatial 先做本地影音优先，AD 串流等新版 SDK 再接";
const ACCEPTANCE = "PICO 本地影音可在真机播放；AD 串流路径保留；原有已通过验收项保留";
const ORIGINAL_CONSTRAINT = "不得重发已受理任务";

function openStore(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pa-adjustment-execution-"));
  const stores: Store[] = [];
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return {
    open: () => {
      const store = new Store(dir);
      stores.push(store);
      return store;
    },
  };
}

function seedGoal(store: Store) {
  store.record({
    op: "goal",
    id: GOAL_ID,
    title: GOAL_TITLE,
    owner: OWNER,
    priority: 10,
    acceptance: ACCEPTANCE,
    constraints: [ORIGINAL_CONSTRAINT],
    decider: DECIDER,
  });
  store.record({
    op: "task",
    id: "pico-local-av",
    goalId: GOAL_ID,
    title: "PICO 本地影音播放",
    owner: WORKER,
  });
  store.record({
    op: "task",
    id: "ad-stream-wait-new-sdk",
    goalId: GOAL_ID,
    title: "AD 串流接入",
    owner: OWNER,
  });
}

function seedConfirmedAdjustment(store: Store, idempotencyKey = "dir-change-1") {
  const preview = store.goalProposalPreview({ goalId: GOAL_ID, text: TEXT, decider: DECIDER });
  assert.equal(preview.kind, "preview");
  if (preview.kind !== "preview") throw new Error("expected preview");
  const confirmed = store.goalProposalConfirm({
    goalId: GOAL_ID,
    text: TEXT,
    decider: DECIDER,
    idempotencyKey,
    confirmDigest: preview.confirmDigest,
  });
  assert.equal(confirmed.kind, "recorded");
  if (confirmed.kind !== "recorded") throw new Error("expected recorded adjustment");
  const adjustmentId = confirmed.adjustmentId;
  assert.equal(typeof adjustmentId, "string");
  if (typeof adjustmentId !== "string") throw new Error("expected adjustment id");
  return { adjustmentId, preview, confirmed };
}

function goalFieldsAt(store: Store, revision: number): GoalFields {
  const goal = store.goalWorkspace().goals.find((item) => item.id === GOAL_ID);
  const row = goal?.revisions.find((item) => item.revision === revision);
  assert.ok(row, `missing revision ${revision}`);
  return goalFieldsOf(row);
}

function seedWriteInterfaces(
  store: Store,
  overrides: Partial<
    Record<AdjustmentWriteChannel, { available: boolean; reason?: string | null }>
  > = {},
  synthetic = true,
) {
  for (const channel of ["delivery", "order_update", "execution"] as const) {
    const override = overrides[channel] ?? { available: true };
    store.record({
      op: "writeInterface",
      id: `iface-${channel}`,
      channel,
      available: override.available,
      reason: override.reason ?? null,
      checkedAt: "2026-12-21T00:00:00Z",
      sourceRef: "synthetic:write-interface",
      synthetic,
    });
  }
}

type FullEvidenceOptions = {
  synthetic?: boolean;
  executionStatus?: "assigned" | "accepted" | "started";
  executionId?: string;
};

function seedFullEvidence(
  store: Store,
  adjustmentId: string,
  options: FullEvidenceOptions = {},
) {
  const synthetic = options.synthetic ?? true;
  const before = goalFieldsAt(store, 1);
  const after = goalFieldsAt(store, 2);
  store.record({
    op: "deliveryReceipt",
    id: "delivery-1",
    adjustmentId,
    goalId: GOAL_ID,
    recipient: OWNER,
    deliveredAt: "2026-12-21T00:01:00Z",
    sourceRef: "synthetic:delivery-notice",
    synthetic,
  });
  store.record({
    op: "orderUpdate",
    id: "update-1",
    adjustmentId,
    goalId: GOAL_ID,
    before,
    after,
    beforeRevision: 1,
    afterRevision: 2,
    updatedAt: "2026-12-21T00:02:00Z",
    decider: DECIDER,
    sourceRef: "synthetic:goal-record",
    synthetic,
  });
  const status = options.executionStatus ?? "accepted";
  store.record({
    op: "executionReceipt",
    id: options.executionId ?? "exec-1",
    adjustmentId,
    goalId: GOAL_ID,
    taskId: "pico-local-av",
    owner: WORKER,
    plan: "PICO 本地影音播放改造",
    status,
    acceptedAt: status === "assigned" ? null : "2026-12-21T00:03:00Z",
    sourceRef: "synthetic:task-receipt",
    synthetic,
  });
  return { before, after };
}

test("C2 confirm-only never verifies any state and reports pending sync reasons", t => {
  const { open } = openStore(t);
  const store = open();
  seedGoal(store);
  seedConfirmedAdjustment(store);

  const noInterface = store.adjustmentExecution();
  assert.equal(noInterface.schema, "pa-adjustment-execution/v1");
  assert.equal(noInterface.items.length, 1);
  assert.equal(noInterface.origin, "unknown");
  const unknownItem = noInterface.items[0];
  assert.ok(unknownItem);
  assert.equal(unknownItem.delivered.verified, false);
  assert.equal(unknownItem.delivered.state, "pending_sync");
  assert.equal(unknownItem.delivered.reason, "write_interface_unknown");
  assert.equal(unknownItem.orderUpdated.verified, false);
  assert.equal(unknownItem.orderUpdated.state, "pending_sync");
  assert.equal(unknownItem.orderUpdated.reason, "write_interface_unknown");
  assert.equal(unknownItem.execution.verified, false);
  assert.equal(unknownItem.execution.state, "pending_sync");
  assert.equal(unknownItem.execution.reason, "write_interface_unknown");
  assert.deepEqual(unknownItem.pendingSync, {
    pending: true,
    reasons: ["write_interface_unknown"],
  });
  assert.deepEqual(noInterface.counts, {
    adjustments: 1,
    delivered: 0,
    orderUpdated: 0,
    executionVerified: 0,
    pendingSync: 1,
  });
  assert.deepEqual(noInterface.exceptions, []);

  seedWriteInterfaces(store);
  const withInterfaces = store.adjustmentExecution();
  const item = withInterfaces.items[0];
  assert.ok(item);
  assert.equal(item.delivered.reason, "delivery_receipt_missing");
  assert.equal(item.orderUpdated.reason, "order_update_receipt_missing");
  assert.equal(item.execution.reason, "execution_receipt_missing");
  assert.equal(item.delivered.verified || item.orderUpdated.verified || item.execution.verified, false);
  assert.deepEqual(item.pendingSync, {
    pending: true,
    reasons: [
      "delivery_receipt_missing",
      "order_update_receipt_missing",
      "execution_receipt_missing",
    ],
  });
});

test("C2 delivery receipt alone marks only delivered", t => {
  const { open } = openStore(t);
  const store = open();
  seedGoal(store);
  const { adjustmentId } = seedConfirmedAdjustment(store);
  seedWriteInterfaces(store);
  store.record({
    op: "deliveryReceipt",
    id: "delivery-1",
    adjustmentId,
    goalId: GOAL_ID,
    recipient: OWNER,
    deliveredAt: "2026-12-21T00:01:00Z",
    sourceRef: "synthetic:delivery-notice",
    synthetic: true,
  });

  const view = store.adjustmentExecution();
  const item = view.items[0];
  assert.ok(item);
  assert.equal(item.delivered.state, "verified");
  assert.equal(item.delivered.verified, true);
  assert.equal(item.delivered.receipt?.recipient, OWNER);
  assert.equal(item.delivered.receipt?.origin, "synthetic");
  assert.equal(item.orderUpdated.state, "pending_sync");
  assert.equal(item.orderUpdated.verified, false);
  assert.equal(item.orderUpdated.reason, "order_update_receipt_missing");
  assert.equal(item.execution.state, "pending_sync");
  assert.equal(item.execution.verified, false);
  assert.equal(item.execution.reason, "execution_receipt_missing");
  assert.deepEqual(item.pendingSync.reasons, [
    "order_update_receipt_missing",
    "execution_receipt_missing",
  ]);
  assert.deepEqual(view.counts, {
    adjustments: 1,
    delivered: 1,
    orderUpdated: 0,
    executionVerified: 0,
    pendingSync: 1,
  });
});

test("C2 updated original order without dispatch verifies only delivered and updated", t => {
  const { open } = openStore(t);
  const store = open();
  seedGoal(store);
  const { adjustmentId } = seedConfirmedAdjustment(store);
  seedWriteInterfaces(store);
  const before = goalFieldsAt(store, 1);
  const after = goalFieldsAt(store, 2);
  store.record({
    op: "deliveryReceipt",
    id: "delivery-1",
    adjustmentId,
    goalId: GOAL_ID,
    recipient: OWNER,
    deliveredAt: "2026-12-21T00:01:00Z",
    sourceRef: "synthetic:delivery-notice",
    synthetic: true,
  });
  store.record({
    op: "orderUpdate",
    id: "update-1",
    adjustmentId,
    goalId: GOAL_ID,
    before,
    after,
    beforeRevision: 1,
    afterRevision: 2,
    updatedAt: "2026-12-21T00:02:00Z",
    decider: DECIDER,
    sourceRef: "synthetic:goal-record",
    synthetic: true,
  });

  const view = store.adjustmentExecution();
  const item = view.items[0];
  assert.ok(item);
  assert.equal(item.delivered.verified, true);
  assert.equal(item.orderUpdated.state, "verified");
  assert.equal(item.orderUpdated.verified, true);
  assert.equal(item.execution.state, "pending_sync");
  assert.equal(item.execution.verified, false);
  assert.equal(item.execution.reason, "execution_receipt_missing");
  assert.equal(item.execution.receipt, null);
  assert.deepEqual(item.pendingSync, {
    pending: true,
    reasons: ["execution_receipt_missing"],
  });
  assert.deepEqual(view.counts, {
    adjustments: 1,
    delivered: 1,
    orderUpdated: 1,
    executionVerified: 0,
    pendingSync: 1,
  });
});

test("C2 assigned execution receipt stays pending without acceptance/start receipt", t => {
  const { open } = openStore(t);
  const store = open();
  seedGoal(store);
  const { adjustmentId } = seedConfirmedAdjustment(store);
  seedWriteInterfaces(store);
  seedFullEvidence(store, adjustmentId, { executionStatus: "assigned" });

  const assignedView = store.adjustmentExecution();
  const assigned = assignedView.items[0];
  assert.ok(assigned);
  assert.equal(assigned.execution.state, "pending_sync");
  assert.equal(assigned.execution.verified, false);
  assert.equal(assigned.execution.reason, "execution_acceptance_missing");
  assert.equal(assigned.execution.receipt?.status, "assigned");
  assert.equal(assigned.execution.receipt?.acceptedAt, null);
  assert.deepEqual(assigned.pendingSync, {
    pending: true,
    reasons: ["execution_acceptance_missing"],
  });
  assert.equal(assignedView.counts.executionVerified, 0);

  store.record({
    op: "executionReceipt",
    id: "exec-2",
    adjustmentId,
    goalId: GOAL_ID,
    taskId: "pico-local-av",
    owner: WORKER,
    plan: "PICO 本地影音播放改造",
    status: "started",
    acceptedAt: "2026-12-21T00:04:00Z",
    sourceRef: "synthetic:task-claim",
    synthetic: true,
  });
  const verifiedView = store.adjustmentExecution();
  const verified = verifiedView.items[0];
  assert.ok(verified);
  assert.equal(verified.execution.state, "verified");
  assert.equal(verified.execution.verified, true);
  assert.equal(verified.execution.reason, null);
  assert.equal(verified.execution.receipt?.id, "exec-2");
  assert.equal(verified.execution.receipt?.status, "started");
  assert.equal(verified.execution.receipt?.taskTitle, "PICO 本地影音播放");
  assert.equal(verified.execution.receipt?.owner, WORKER);
  assert.equal(verified.execution.receipt?.plan, "PICO 本地影音播放改造");
  assert.equal(verified.execution.receipt?.acceptedAt, "2026-12-21T00:04:00Z");
  assert.deepEqual(verified.pendingSync, { pending: false, reasons: [] });
  assert.deepEqual(verifiedView.counts, {
    adjustments: 1,
    delivered: 1,
    orderUpdated: 1,
    executionVerified: 1,
    pendingSync: 0,
  });
});

test("C2 full evidence verifies all three states with exact before/after fields", t => {
  const { open } = openStore(t);
  const store = open();
  seedGoal(store);
  const { adjustmentId, confirmed } = seedConfirmedAdjustment(store);
  seedWriteInterfaces(store);
  const { before, after } = seedFullEvidence(store, adjustmentId);

  const view = store.adjustmentExecution();
  assert.equal(view.schema, "pa-adjustment-execution/v1");
  assert.equal(view.origin, "synthetic");
  assert.equal(view.items.length, 1);
  const item = view.items[0];
  assert.ok(item);
  assert.equal(item.adjustmentId, adjustmentId);
  assert.equal(item.goalId, GOAL_ID);
  assert.equal(item.goalTitle, GOAL_TITLE);
  assert.equal(item.decider, DECIDER);
  assert.equal(item.decidedAt, String(confirmed.decidedAt));
  assert.equal(item.confirmationKind, "recorded");
  assert.equal(item.baseRevision, 1);
  assert.equal(item.resultRevision, 2);
  assert.equal(item.origin, "synthetic");

  assert.equal(item.delivered.state, "verified");
  assert.equal(item.delivered.verified, true);
  assert.deepEqual(item.delivered.receipt, {
    id: "delivery-1",
    recipient: OWNER,
    deliveredAt: "2026-12-21T00:01:00Z",
    sourceRef: "synthetic:delivery-notice",
    origin: "synthetic",
  });

  assert.equal(item.orderUpdated.state, "verified");
  assert.equal(item.orderUpdated.verified, true);
  const update = item.orderUpdated.update;
  assert.ok(update);
  assert.deepEqual(update.before, before);
  assert.deepEqual(update.after, after);
  assert.equal(update.before.title, GOAL_TITLE);
  assert.equal(update.after.title, GOAL_TITLE);
  assert.equal(update.before.owner, OWNER);
  assert.equal(update.after.owner, OWNER);
  assert.equal(update.before.acceptance, ACCEPTANCE);
  assert.equal(update.after.acceptance, ACCEPTANCE);
  assert.equal(update.before.priority, 10);
  assert.equal(update.after.priority, 10);
  assert.deepEqual(update.before.constraints, [ORIGINAL_CONSTRAINT]);
  assert.deepEqual(update.after.constraints, [ORIGINAL_CONSTRAINT, "AD 串流等待新版 SDK"]);
  assert.equal(update.before.priorityNote, undefined);
  assert.equal(update.after.priorityNote, "本地影音优先");
  assert.deepEqual(update.changedFields, diffGoalFields(before, after).changedFields);
  assert.deepEqual(update.changedFields, ["constraints", "priorityNote"]);
  assert.equal(update.beforeRevision, 1);
  assert.equal(update.afterRevision, 2);
  assert.equal(update.updatedAt, "2026-12-21T00:02:00Z");
  assert.equal(update.decider, DECIDER);
  assert.equal(update.sourceRef, "synthetic:goal-record");
  assert.equal(update.origin, "synthetic");

  assert.equal(item.execution.state, "verified");
  assert.equal(item.execution.verified, true);
  assert.deepEqual(item.execution.receipt, {
    id: "exec-1",
    taskId: "pico-local-av",
    taskTitle: "PICO 本地影音播放",
    owner: WORKER,
    plan: "PICO 本地影音播放改造",
    status: "accepted",
    acceptedAt: "2026-12-21T00:03:00Z",
    sourceRef: "synthetic:task-receipt",
    origin: "synthetic",
  });
  assert.deepEqual(item.pendingSync, { pending: false, reasons: [] });
  assert.deepEqual(view.writeInterface.map((entry) => [entry.channel, entry.state, entry.origin]), [
    ["delivery", "available", "synthetic"],
    ["order_update", "available", "synthetic"],
    ["execution", "available", "synthetic"],
  ]);
  assert.deepEqual(view.counts, {
    adjustments: 1,
    delivered: 1,
    orderUpdated: 1,
    executionVerified: 1,
    pendingSync: 0,
  });
  assert.deepEqual(view.exceptions, []);
});

test("C2 missing write API keeps evidence and reports explicit pending sync reason", t => {
  const { open } = openStore(t);
  const store = open();
  seedGoal(store);
  const { adjustmentId } = seedConfirmedAdjustment(store);
  seedWriteInterfaces(store, {
    delivery: { available: false, reason: "只读宿主未开放送达写接口" },
  });
  const before = goalFieldsAt(store, 1);
  const after = goalFieldsAt(store, 2);
  store.record({
    op: "orderUpdate",
    id: "update-1",
    adjustmentId,
    goalId: GOAL_ID,
    before,
    after,
    beforeRevision: 1,
    afterRevision: 2,
    updatedAt: "2026-12-21T00:02:00Z",
    decider: DECIDER,
    sourceRef: "synthetic:goal-record",
    synthetic: true,
  });

  const view = store.adjustmentExecution();
  const delivery = view.writeInterface.find((entry) => entry.channel === "delivery");
  assert.ok(delivery);
  assert.equal(delivery.state, "unavailable");
  assert.equal(delivery.available, false);
  assert.equal(delivery.reason, "只读宿主未开放送达写接口");
  const item = view.items[0];
  assert.ok(item);
  assert.equal(item.delivered.state, "pending_sync");
  assert.equal(item.delivered.verified, false);
  assert.equal(item.delivered.reason, "write_interface_unavailable");
  assert.equal(item.delivered.receipt, null);
  assert.equal(item.orderUpdated.verified, true);
  assert.deepEqual(item.orderUpdated.update?.before, before);
  assert.deepEqual(item.orderUpdated.update?.after, after);
  assert.deepEqual(item.pendingSync, {
    pending: true,
    reasons: ["write_interface_unavailable", "execution_receipt_missing"],
  });
  assert.equal(view.counts.delivered, 0);
  assert.equal(view.counts.orderUpdated, 1);
  assert.equal(view.counts.pendingSync, 1);
});

test("C2 latest write interface snapshot wins by checkedAt and real evidence yields real origin", t => {
  const { open } = openStore(t);
  const store = open();
  seedGoal(store);
  const { adjustmentId } = seedConfirmedAdjustment(store);
  seedWriteInterfaces(store, {}, false);
  store.record({
    op: "writeInterface",
    id: "iface-delivery-older",
    channel: "delivery",
    available: false,
    reason: "synthetic older snapshot",
    checkedAt: "2026-12-20T00:00:00Z",
    sourceRef: "synthetic:write-interface-old",
    synthetic: false,
  });
  seedFullEvidence(store, adjustmentId, { synthetic: false });

  const view = store.adjustmentExecution();
  assert.equal(view.origin, "real");
  const delivery = view.writeInterface.find((entry) => entry.channel === "delivery");
  assert.ok(delivery);
  assert.equal(delivery.state, "available");
  assert.equal(delivery.checkedAt, "2026-12-21T00:00:00Z");
  assert.equal(delivery.origin, "real");
  const item = view.items[0];
  assert.ok(item);
  assert.equal(item.origin, "real");
  assert.equal(item.delivered.receipt?.origin, "real");
  assert.equal(item.orderUpdated.update?.origin, "real");
  assert.equal(item.execution.receipt?.origin, "real");
  assert.equal(item.execution.verified, true);
});

test("C2 mixed synthetic and real evidence reports mixed origins", t => {
  const { open } = openStore(t);
  const store = open();
  seedGoal(store);
  const { adjustmentId } = seedConfirmedAdjustment(store);
  seedWriteInterfaces(store, {}, true);
  seedFullEvidence(store, adjustmentId, { synthetic: false });

  const view = store.adjustmentExecution();
  assert.equal(view.origin, "mixed");
  const item = view.items[0];
  assert.ok(item);
  assert.equal(item.origin, "real");
  assert.equal(item.delivered.receipt?.origin, "real");
  assert.equal(item.orderUpdated.update?.origin, "real");
  assert.equal(item.execution.receipt?.origin, "real");
});

test("C2 invalid delivery, update and execution records fail closed per stage", t => {
  const { open } = openStore(t);
  const store = open();
  seedGoal(store);
  const { adjustmentId } = seedConfirmedAdjustment(store);
  seedWriteInterfaces(store);

  store.record({
    op: "deliveryReceipt",
    id: "delivery-bad",
    adjustmentId,
    goalId: GOAL_ID,
    recipient: "outside-synthetic",
    deliveredAt: "2026-12-21T00:01:00Z",
    sourceRef: "synthetic:delivery-notice",
    synthetic: true,
  });
  const before = goalFieldsAt(store, 1);
  const after = goalFieldsAt(store, 2);
  store.record({
    op: "orderUpdate",
    id: "update-noop",
    adjustmentId,
    goalId: GOAL_ID,
    before,
    after: before,
    beforeRevision: 1,
    afterRevision: 1,
    updatedAt: "2026-12-21T00:02:00Z",
    decider: DECIDER,
    sourceRef: "synthetic:goal-record",
    synthetic: true,
  });
  store.record({
    op: "executionReceipt",
    id: "exec-owner",
    adjustmentId,
    goalId: GOAL_ID,
    taskId: "pico-local-av",
    owner: OWNER,
    plan: "PICO 本地影音播放改造",
    status: "accepted",
    acceptedAt: "2026-12-21T00:03:00Z",
    sourceRef: "synthetic:task-receipt",
    synthetic: true,
  });

  const view = store.adjustmentExecution();
  const item = view.items[0];
  assert.ok(item);
  assert.equal(item.delivered.state, "error");
  assert.equal(item.delivered.verified, false);
  assert.equal(item.delivered.reason, "recipient_not_owner");
  assert.equal(item.delivered.receipt?.recipient, "outside-synthetic");
  assert.equal(item.orderUpdated.state, "error");
  assert.equal(item.orderUpdated.verified, false);
  assert.equal(item.orderUpdated.reason, "order_update_no_change");
  assert.deepEqual(item.orderUpdated.update?.changedFields, []);
  assert.equal(item.execution.state, "error");
  assert.equal(item.execution.verified, false);
  assert.equal(item.execution.reason, "task_owner_mismatch");
  assert.equal(item.execution.receipt?.owner, OWNER);
  assert.equal(item.execution.receipt?.taskTitle, "PICO 本地影音播放");
  assert.equal(item.pendingSync.pending, false);
  assert.deepEqual(item.pendingSync.reasons, []);
  assert.deepEqual(view.counts, {
    adjustments: 1,
    delivered: 0,
    orderUpdated: 0,
    executionVerified: 0,
    pendingSync: 0,
  });
  assert.deepEqual(
    view.exceptions.map((entry) => [entry.kind, entry.identity]),
    [
      ["recipient_not_owner", "deliveryReceipt:delivery-bad"],
      ["order_update_no_change", "orderUpdate:update-noop"],
      ["task_owner_mismatch", "executionReceipt:exec-owner"],
    ],
  );

});

test("C2 update snapshots that disagree with goal revision history fail closed", t => {
  const { open } = openStore(t);
  const store = open();
  seedGoal(store);
  const { adjustmentId } = seedConfirmedAdjustment(store);
  seedWriteInterfaces(store);
  const badBefore: GoalFields = { ...goalFieldsAt(store, 1), title: "篡改的旧标题" };
  store.record({
    op: "orderUpdate",
    id: "update-mismatch",
    adjustmentId,
    goalId: GOAL_ID,
    before: badBefore,
    after: goalFieldsAt(store, 2),
    beforeRevision: 1,
    afterRevision: 2,
    updatedAt: "2026-12-21T00:02:00Z",
    decider: DECIDER,
    sourceRef: "synthetic:goal-record",
    synthetic: true,
  });
  const view = store.adjustmentExecution();
  assert.equal(view.items[0]?.orderUpdated.state, "error");
  assert.equal(view.items[0]?.orderUpdated.reason, "order_update_revision_mismatch");
  assert.equal(view.items[0]?.orderUpdated.verified, false);
  assert.deepEqual(view.exceptions.map((entry) => entry.kind), ["order_update_revision_mismatch"]);
});

test("C2 record writes reject unknown adjustment, goal mismatch and inconsistent receipts", t => {
  const { open } = openStore(t);
  const store = open();
  seedGoal(store);
  const { adjustmentId } = seedConfirmedAdjustment(store);

  assert.throws(
    () =>
      store.record({
        op: "deliveryReceipt",
        id: "delivery-orphan",
        adjustmentId: "adj-unknown",
        goalId: GOAL_ID,
        recipient: OWNER,
        deliveredAt: "2026-12-21T00:01:00Z",
        sourceRef: "synthetic:delivery-notice",
      }),
    /unknown_adjustment/,
  );
  assert.throws(
    () =>
      store.record({
        op: "deliveryReceipt",
        id: "delivery-wrong-goal",
        adjustmentId,
        goalId: "other-goal",
        recipient: OWNER,
        deliveredAt: "2026-12-21T00:01:00Z",
        sourceRef: "synthetic:delivery-notice",
      }),
    /goal_mismatch/,
  );
  assert.throws(
    () =>
      store.record({
        op: "executionReceipt",
        id: "exec-missing-task",
        adjustmentId,
        goalId: GOAL_ID,
        taskId: "missing-task",
        owner: WORKER,
        plan: "plan",
        status: "accepted",
        acceptedAt: "2026-12-21T00:03:00Z",
        sourceRef: "synthetic:task-receipt",
      }),
    /unknown_task/,
  );
  assert.throws(
    () =>
      store.record({
        op: "executionReceipt",
        id: "exec-missing-accepted-at",
        adjustmentId,
        goalId: GOAL_ID,
        taskId: "pico-local-av",
        owner: WORKER,
        plan: "plan",
        status: "accepted",
        acceptedAt: null,
        sourceRef: "synthetic:task-receipt",
      }),
    /invalid_input/,
  );
  assert.throws(
    () =>
      store.record({
        op: "orderUpdate",
        id: "update-bad-timestamp",
        adjustmentId,
        goalId: GOAL_ID,
        before: goalFieldsAt(store, 1),
        after: goalFieldsAt(store, 2),
        updatedAt: "not-a-timestamp",
        decider: DECIDER,
        sourceRef: "synthetic:goal-record",
      }),
    /invalid_input/,
  );
  assert.throws(
    () =>
      store.record({
        op: "writeInterface",
        id: "iface-bad-channel",
        channel: "other",
        available: true,
        checkedAt: "2026-12-21T00:00:00Z",
        sourceRef: "synthetic:write-interface",
      }),
    /invalid_input/,
  );
  assert.throws(
    () =>
      store.record({
        op: "orderUpdate",
        id: "update-bad-fields",
        adjustmentId,
        goalId: GOAL_ID,
        before: { title: "only title" },
        after: goalFieldsAt(store, 2),
        updatedAt: "2026-12-21T00:02:00Z",
        decider: DECIDER,
        sourceRef: "synthetic:goal-record",
      }),
    /invalid_input/,
  );
});

test("C2 pure derivation rejects orphan evidence, missing task and inconsistent acceptance", () => {
  const base: AdjustmentExecutionInputs = {
    adjustments: [],
    goals: [],
    revisions: [],
    tasks: [],
    deliveryReceipts: [],
    orderUpdates: [],
    executionReceipts: [],
    writeInterfaces: [],
  };
  const empty = deriveAdjustmentExecution(base);
  assert.equal(empty.origin, "unknown");
  assert.deepEqual(empty.items, []);
  assert.deepEqual(empty.counts, {
    adjustments: 0,
    delivered: 0,
    orderUpdated: 0,
    executionVerified: 0,
    pendingSync: 0,
  });
  assert.deepEqual(
    empty.writeInterface.map((entry) => entry.state),
    ["unknown", "unknown", "unknown"],
  );

  const orphanView = deriveAdjustmentExecution({
    ...base,
    deliveryReceipts: [
      {
        id: "delivery-orphan",
        adjustmentId: "adj-missing",
        goalId: GOAL_ID,
        recipient: OWNER,
        deliveredAt: "2026-12-21T00:01:00Z",
        sourceRef: "synthetic:delivery-notice",
        synthetic: true,
      },
    ],
  });
  assert.deepEqual(orphanView.counts, {
    adjustments: 0,
    delivered: 0,
    orderUpdated: 0,
    executionVerified: 0,
    pendingSync: 0,
  });
  assert.equal(orphanView.exceptions.length, 1);
  assert.equal(orphanView.exceptions[0]?.kind, "unknown_adjustment");
  assert.equal(orphanView.exceptions[0]?.identity, "deliveryReceipt:delivery-orphan");

  const adjustment = {
    adjustmentId: "adj-1",
    goalId: GOAL_ID,
    baseRevision: 1,
    resultRevision: 2,
    decider: DECIDER,
    createdAt: "2026-12-21T00:00:00Z",
    confirmationKind: "recorded" as const,
  };
  const goal = {
    id: GOAL_ID,
    revision: 2,
    previousRevision: 1,
    title: GOAL_TITLE,
    owner: OWNER,
    acceptance: ACCEPTANCE,
    priority: 10,
    constraints: [ORIGINAL_CONSTRAINT],
    decider: DECIDER,
    source: "direction_adjustment",
    recordedAt: "2026-12-21T00:00:00Z",
  };
  const syntheticWrite = {
    id: "iface",
    available: true,
    reason: null,
    checkedAt: "2026-12-21T00:00:00Z",
    sourceRef: "synthetic:write-interface",
    synthetic: true,
  };
  const missingTaskView = deriveAdjustmentExecution({
    ...base,
    adjustments: [adjustment],
    goals: [goal],
    revisions: [
      {
        goalId: GOAL_ID,
        revision: 1,
        fields: goalFieldsOf({ ...goal, constraints: [ORIGINAL_CONSTRAINT] }),
      },
      { goalId: GOAL_ID, revision: 2, fields: goalFieldsOf(goal) },
    ],
    executionReceipts: [
      {
        id: "exec-missing",
        adjustmentId: "adj-1",
        goalId: GOAL_ID,
        taskId: "missing-task",
        owner: WORKER,
        plan: "plan",
        status: "accepted",
        acceptedAt: "2026-12-21T00:03:00Z",
        sourceRef: "synthetic:task-receipt",
        synthetic: true,
      },
    ],
    writeInterfaces: [
      { ...syntheticWrite, id: "iface-d", channel: "delivery" },
      { ...syntheticWrite, id: "iface-o", channel: "order_update" },
      { ...syntheticWrite, id: "iface-e", channel: "execution" },
    ],
  });
  assert.equal(missingTaskView.items[0]?.execution.state, "error");
  assert.equal(missingTaskView.items[0]?.execution.reason, "task_not_found");
  assert.equal(missingTaskView.items[0]?.execution.verified, false);

  const inconsistentView = deriveAdjustmentExecution({
    adjustments: [adjustment],
    goals: [goal],
    revisions: [
      { goalId: GOAL_ID, revision: 1, fields: goalFieldsOf(goal) },
      { goalId: GOAL_ID, revision: 2, fields: goalFieldsOf(goal) },
    ],
    tasks: [
      {
        id: "pico-local-av",
        title: "PICO 本地影音播放",
        status: "ready",
        goalId: GOAL_ID,
        owner: WORKER,
        dependsOn: [],
        version: 1,
        evidence: [],
      },
    ],
    deliveryReceipts: [],
    orderUpdates: [],
    executionReceipts: [
      {
        id: "exec-inconsistent",
        adjustmentId: "adj-1",
        goalId: GOAL_ID,
        taskId: "pico-local-av",
        owner: WORKER,
        plan: "plan",
        status: "accepted",
        acceptedAt: null,
        sourceRef: "synthetic:task-receipt",
        synthetic: true,
      },
    ],
    writeInterfaces: [],
  });
  assert.equal(inconsistentView.items[0]?.execution.state, "error");
  assert.equal(inconsistentView.items[0]?.execution.reason, "execution_receipt_invalid");
  assert.equal(inconsistentView.items[0]?.execution.verified, false);
});

test("C2 command dispatch is read-only and rejects unexpected fields", async t => {
  const { open } = openStore(t);
  const store = open();
  seedGoal(store);
  const { adjustmentId } = seedConfirmedAdjustment(store);
  const beforeSeq = store.brief().sequence;

  const empty = await execute(store, { op: "adjustmentExecution" });
  assert.equal(empty.schema, "pa-adjustment-execution/v1");
  assert.equal(empty.items.length, 1);
  assert.equal(store.brief().sequence, beforeSeq);
  assert.deepEqual(await execute(store, { op: "adjustmentExecution" }), empty);

  await assert.rejects(
    () => execute(store, { op: "adjustmentExecution", extra: true }),
    /invalid_input/,
  );

  await execute(store, {
    op: "deliveryReceipt",
    id: "delivery-1",
    adjustmentId,
    goalId: GOAL_ID,
    recipient: OWNER,
    deliveredAt: "2026-12-21T00:01:00Z",
    sourceRef: "synthetic:delivery-notice",
    synthetic: true,
  });
  const afterDelivery = await execute(store, { op: "adjustmentExecution" });
  assert.equal(afterDelivery.items[0]?.delivered.verified, true);
  assert.equal(afterDelivery.items[0]?.orderUpdated.verified, false);
  assert.equal(afterDelivery.items[0]?.execution.verified, false);
});

test("C2 order updates must bind to the adjustment revision interval and unchanged adjustments never verify", () => {
  const f1: GoalFields = {
    title: GOAL_TITLE,
    owner: OWNER,
    acceptance: ACCEPTANCE,
    priority: 10,
    constraints: [ORIGINAL_CONSTRAINT],
  };
  const f2: GoalFields = { ...f1, title: "修订二标题" };
  const f3: GoalFields = { ...f2, title: "修订三标题" };
  const revisions = [
    { goalId: GOAL_ID, revision: 1, fields: f1 },
    { goalId: GOAL_ID, revision: 2, fields: f2 },
    { goalId: GOAL_ID, revision: 3, fields: f3 },
  ];
  const goalAt = (revision: number, fields: GoalFields) => ({
    id: GOAL_ID,
    revision,
    previousRevision: revision > 1 ? revision - 1 : null,
    ...fields,
    decider: DECIDER,
    source: "direction_adjustment" as const,
    recordedAt: "2026-12-21T00:00:00Z",
  });
  const writeInterfaces = (["delivery", "order_update", "execution"] as const).map((channel) => ({
    id: `iface-${channel}`,
    channel,
    available: true,
    reason: null,
    checkedAt: "2026-12-21T00:00:00Z",
    sourceRef: "synthetic:write-interface",
    synthetic: true,
  }));
  const base: AdjustmentExecutionInputs = {
    adjustments: [],
    goals: [],
    revisions,
    tasks: [],
    deliveryReceipts: [],
    orderUpdates: [],
    executionReceipts: [],
    writeInterfaces,
  };

  const mismatch = deriveAdjustmentExecution({
    ...base,
    adjustments: [
      {
        adjustmentId: "adj-recorded",
        goalId: GOAL_ID,
        baseRevision: 1,
        resultRevision: 2,
        decider: DECIDER,
        createdAt: "2026-12-21T00:00:00Z",
        confirmationKind: "recorded",
      },
    ],
    goals: [goalAt(2, f2)],
    orderUpdates: [
      {
        id: "update-r2-r3",
        adjustmentId: "adj-recorded",
        goalId: GOAL_ID,
        before: f2,
        after: f3,
        beforeRevision: 2,
        afterRevision: 3,
        updatedAt: "2026-12-21T00:02:00Z",
        decider: DECIDER,
        sourceRef: "synthetic:goal-record",
        synthetic: true,
      },
    ],
  });
  const mismatchItem = mismatch.items[0];
  assert.ok(mismatchItem);
  assert.equal(mismatchItem.orderUpdated.state, "error");
  assert.equal(mismatchItem.orderUpdated.verified, false);
  assert.equal(mismatchItem.orderUpdated.reason, "order_update_revision_mismatch");
  assert.deepEqual(mismatchItem.orderUpdated.update?.changedFields, ["title"]);
  assert.equal(mismatch.counts.orderUpdated, 0);
  assert.deepEqual(
    mismatch.exceptions.map((entry) => [entry.kind, entry.identity]),
    [["order_update_revision_mismatch", "orderUpdate:update-r2-r3"]],
  );

  const unchanged = deriveAdjustmentExecution({
    ...base,
    adjustments: [
      {
        adjustmentId: "adj-unchanged",
        goalId: GOAL_ID,
        baseRevision: 1,
        resultRevision: 1,
        decider: DECIDER,
        createdAt: "2026-12-21T00:00:00Z",
        confirmationKind: "unchanged",
      },
    ],
    goals: [goalAt(1, f1)],
    orderUpdates: [
      {
        id: "update-unchanged",
        adjustmentId: "adj-unchanged",
        goalId: GOAL_ID,
        before: f1,
        after: f2,
        beforeRevision: 1,
        afterRevision: 2,
        updatedAt: "2026-12-21T00:02:00Z",
        decider: DECIDER,
        sourceRef: "synthetic:goal-record",
        synthetic: true,
      },
    ],
  });
  const unchangedItem = unchanged.items[0];
  assert.ok(unchangedItem);
  assert.equal(unchangedItem.orderUpdated.state, "error");
  assert.equal(unchangedItem.orderUpdated.verified, false);
  assert.equal(unchangedItem.orderUpdated.reason, "order_update_no_change");
  assert.deepEqual(unchangedItem.orderUpdated.update?.changedFields, ["title"]);
  assert.equal(unchanged.counts.orderUpdated, 0);
  assert.deepEqual(
    unchanged.exceptions.map((entry) => [entry.kind, entry.identity]),
    [["order_update_no_change", "orderUpdate:update-unchanged"]],
  );

  const recorded = deriveAdjustmentExecution({
    ...base,
    adjustments: [
      {
        adjustmentId: "adj-ok",
        goalId: GOAL_ID,
        baseRevision: 1,
        resultRevision: 2,
        decider: DECIDER,
        createdAt: "2026-12-21T00:00:00Z",
        confirmationKind: "recorded",
      },
    ],
    goals: [goalAt(2, f2)],
    orderUpdates: [
      {
        id: "update-ok",
        adjustmentId: "adj-ok",
        goalId: GOAL_ID,
        before: f1,
        after: f2,
        beforeRevision: 1,
        afterRevision: 2,
        updatedAt: "2026-12-21T00:02:00Z",
        decider: DECIDER,
        sourceRef: "synthetic:goal-record",
        synthetic: true,
      },
    ],
  });
  const recordedItem = recorded.items[0];
  assert.ok(recordedItem);
  assert.equal(recordedItem.orderUpdated.state, "verified");
  assert.equal(recordedItem.orderUpdated.verified, true);
  assert.equal(recordedItem.orderUpdated.reason, null);
  assert.deepEqual(recordedItem.orderUpdated.update?.changedFields, ["title"]);
  assert.equal(recorded.counts.orderUpdated, 1);
});

test("C2 write interface ordering compares parsed instants and fails closed on unparseable checkedAt", () => {
  const iface = (
    id: string,
    channel: AdjustmentWriteChannel,
    available: boolean,
    checkedAt: string,
    reason: string | null = null,
  ) => ({
    id,
    channel,
    available,
    reason,
    checkedAt,
    sourceRef: "synthetic:write-interface",
    synthetic: true,
  });
  const base: AdjustmentExecutionInputs = {
    adjustments: [],
    goals: [],
    revisions: [],
    tasks: [],
    deliveryReceipts: [],
    orderUpdates: [],
    executionReceipts: [],
    writeInterfaces: [],
  };

  const mixed = deriveAdjustmentExecution({
    ...base,
    writeInterfaces: [
      iface("iface-offset-early", "delivery", false, "2026-12-21T00:00:00+08:00", "较早偏移"),
      iface("iface-utc-late", "delivery", true, "2026-12-20T17:00:00Z"),
    ],
  });
  const delivery = mixed.writeInterface.find((entry) => entry.channel === "delivery");
  assert.ok(delivery);
  assert.equal(delivery.state, "available");
  assert.equal(delivery.available, true);
  assert.equal(delivery.checkedAt, "2026-12-20T17:00:00Z");

  const reversed = deriveAdjustmentExecution({
    ...base,
    writeInterfaces: [
      iface("iface-utc-late", "delivery", true, "2026-12-20T17:00:00Z"),
      iface("iface-offset-early", "delivery", false, "2026-12-21T00:00:00+08:00", "较早偏移"),
    ],
  });
  assert.deepEqual(reversed.writeInterface, mixed.writeInterface);

  const tied = deriveAdjustmentExecution({
    ...base,
    writeInterfaces: [
      iface("iface-tie-1", "execution", true, "2026-12-20T17:00:00Z"),
      iface("iface-tie-2", "execution", false, "2026-12-21T01:00:00+08:00", "同刻后写记录"),
    ],
  });
  const execution = tied.writeInterface.find((entry) => entry.channel === "execution");
  assert.ok(execution);
  assert.equal(execution.state, "unavailable");
  assert.equal(execution.checkedAt, "2026-12-21T01:00:00+08:00");
  assert.equal(execution.reason, "同刻后写记录");

  const invalid = deriveAdjustmentExecution({
    ...base,
    writeInterfaces: [
      iface("iface-valid", "order_update", true, "2026-12-20T17:00:00Z"),
      iface("iface-invalid-text", "order_update", false, "not-a-timestamp", "非法文本"),
      iface("iface-invalid-date", "order_update", false, "2026-13-40T99:00:00Z", "非法日历"),
    ],
  });
  const orderUpdate = invalid.writeInterface.find((entry) => entry.channel === "order_update");
  assert.ok(orderUpdate);
  assert.equal(orderUpdate.state, "available");
  assert.equal(orderUpdate.checkedAt, "2026-12-20T17:00:00Z");

  const allInvalid = deriveAdjustmentExecution({
    ...base,
    writeInterfaces: [iface("iface-only-bad", "delivery", true, "2026-13-40T99:00:00Z")],
  });
  const unknownDelivery = allInvalid.writeInterface.find((entry) => entry.channel === "delivery");
  assert.ok(unknownDelivery);
  assert.equal(unknownDelivery.state, "unknown");
  assert.equal(unknownDelivery.available, null);
  assert.equal(unknownDelivery.checkedAt, null);
});

test("CLI maps unknown adjustment and goal mismatch to registered error codes", t => {
  const dir = mkdtempSync(join(tmpdir(), "pa-cli-adjustment-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const store = new Store(dir);
  let adjustmentId: string;
  try {
    seedGoal(store);
    adjustmentId = seedConfirmedAdjustment(store).adjustmentId;
  } finally {
    store.close();
  }
  const cli = join(import.meta.dirname, "../src/cli.ts");
  const runCli = (command: Record<string, unknown>) => {
    try {
      const stdout = execFileSync(process.execPath, [cli], {
        input: `${JSON.stringify(command)}\n`,
        env: { ...process.env, PA_HOME: dir },
        encoding: "utf8",
        windowsHide: true,
      });
      return { status: 0, stdout, stderr: "" };
    } catch (error) {
      const failed = error as { status?: number | null; stdout?: string; stderr?: string };
      return {
        status: failed.status ?? null,
        stdout: String(failed.stdout ?? ""),
        stderr: String(failed.stderr ?? ""),
      };
    }
  };
  const receipt = (id: string, forAdjustment: string, goalId: string) => ({
    op: "deliveryReceipt",
    id,
    adjustmentId: forAdjustment,
    goalId,
    recipient: OWNER,
    deliveredAt: "2026-12-21T00:01:00Z",
    sourceRef: "synthetic:delivery-notice",
    synthetic: true,
  });

  const unknown = runCli(receipt("cli-unknown", "adj-missing", GOAL_ID));
  assert.equal(unknown.status, 1);
  assert.equal(unknown.stderr.trim(), JSON.stringify({ error: "unknown_adjustment" }));

  const mismatch = runCli(receipt("cli-mismatch", adjustmentId, "other-goal"));
  assert.equal(mismatch.status, 1);
  assert.equal(mismatch.stderr.trim(), JSON.stringify({ error: "goal_mismatch" }));

  const invalid = runCli(receipt("cli-invalid", adjustmentId, "bad goal"));
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stderr.trim(), JSON.stringify({ error: "invalid_or_unavailable" }));

  const ok = runCli(receipt("cli-ok", adjustmentId, GOAL_ID));
  assert.equal(ok.status, 0);
  assert.equal(JSON.parse(ok.stdout).id, "cli-ok");
});
