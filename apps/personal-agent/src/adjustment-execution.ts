import type { BusinessOrigin, BusinessTask } from "./business.ts";
import {
  diffGoalFields,
  goalFieldsEqual,
  goalFieldsOf,
  type GoalFields,
  type GoalRevision,
} from "./goal-adjustments.ts";

/**
 * C2 offline adjustment execution verification.
 *
 * Deterministic and read-only: no I/O, no wall clock, no randomness. The three
 * states (`delivered`, `orderUpdated`, `execution`) are derived from separate
 * evidence records and never from the direction-adjustment confirmation alone.
 * Missing evidence or write interfaces fail closed to `pending_sync` with an
 * explicit reason; malformed or inconsistent evidence fails closed to `error`.
 */
export type AdjustmentConfirmationKind = "recorded" | "unchanged";
export type AdjustmentStageState = "verified" | "pending_sync" | "unknown" | "error";
export type AdjustmentOrigin = "synthetic" | "real" | "unknown";
export type AdjustmentWriteChannel = "delivery" | "order_update" | "execution";

export type AdjustmentPendingReason =
  | "write_interface_unavailable"
  | "write_interface_unknown"
  | "delivery_receipt_missing"
  | "order_update_receipt_missing"
  | "execution_receipt_missing"
  | "execution_acceptance_missing";

export type AdjustmentErrorReason =
  | "recipient_not_owner"
  | "goal_mismatch"
  | "order_update_no_change"
  | "order_update_revision_mismatch"
  | "task_not_found"
  | "task_owner_mismatch"
  | "task_goal_mismatch"
  | "execution_receipt_invalid";

export type AdjustmentStageReason = AdjustmentPendingReason | AdjustmentErrorReason;

export type AdjustmentExecutionExceptionKind =
  | "unknown_adjustment"
  | "recipient_not_owner"
  | "goal_mismatch"
  | "order_update_no_change"
  | "order_update_revision_mismatch"
  | "task_not_found"
  | "task_owner_mismatch"
  | "task_goal_mismatch"
  | "execution_receipt_invalid";

export type DeliveryReceiptRecord = {
  id: string;
  adjustmentId: string;
  goalId: string;
  recipient: string;
  deliveredAt: string;
  sourceRef: string;
  synthetic: boolean;
};

export type OrderUpdateRecord = {
  id: string;
  adjustmentId: string;
  goalId: string;
  before: GoalFields;
  after: GoalFields;
  beforeRevision: number | null;
  afterRevision: number | null;
  updatedAt: string;
  decider: string;
  sourceRef: string;
  synthetic: boolean;
};

export type ExecutionReceiptStatus = "assigned" | "accepted" | "started";

export type ExecutionReceiptRecord = {
  id: string;
  adjustmentId: string;
  goalId: string;
  taskId: string;
  owner: string;
  plan: string;
  status: ExecutionReceiptStatus;
  acceptedAt: string | null;
  sourceRef: string;
  synthetic: boolean;
};

export type WriteInterfaceRecord = {
  id: string;
  channel: AdjustmentWriteChannel;
  available: boolean;
  reason: string | null;
  checkedAt: string;
  sourceRef: string;
  synthetic: boolean;
};

export type DirectionAdjustmentRecord = {
  adjustmentId: string;
  goalId: string;
  baseRevision: number;
  resultRevision: number;
  decider: string;
  createdAt: string;
  confirmationKind: AdjustmentConfirmationKind;
};

export type GoalRevisionRecord = {
  goalId: string;
  revision: number;
  fields: GoalFields;
};

export type AdjustmentExecutionInputs = {
  adjustments: DirectionAdjustmentRecord[];
  goals: GoalRevision[];
  revisions: GoalRevisionRecord[];
  tasks: BusinessTask[];
  deliveryReceipts: DeliveryReceiptRecord[];
  orderUpdates: OrderUpdateRecord[];
  executionReceipts: ExecutionReceiptRecord[];
  writeInterfaces: WriteInterfaceRecord[];
};

export type AdjustmentWriteInterfaceView = {
  channel: AdjustmentWriteChannel;
  state: "available" | "unavailable" | "unknown";
  available: boolean | null;
  reason: string | null;
  checkedAt: string | null;
  sourceRef: string | null;
  origin: AdjustmentOrigin;
};

export type AdjustmentDeliveryReceiptView = {
  id: string;
  recipient: string;
  deliveredAt: string;
  sourceRef: string;
  origin: AdjustmentOrigin;
};

export type AdjustmentDeliveryStage = {
  state: AdjustmentStageState;
  verified: boolean;
  receipt: AdjustmentDeliveryReceiptView | null;
  reason: AdjustmentStageReason | null;
};

export type AdjustmentOrderUpdateView = {
  id: string;
  before: GoalFields;
  after: GoalFields;
  changedFields: string[];
  updatedAt: string;
  decider: string;
  sourceRef: string;
  beforeRevision: number | null;
  afterRevision: number | null;
  origin: AdjustmentOrigin;
};

export type AdjustmentOrderUpdateStage = {
  state: AdjustmentStageState;
  verified: boolean;
  update: AdjustmentOrderUpdateView | null;
  reason: AdjustmentStageReason | null;
};

export type AdjustmentExecutionReceiptView = {
  id: string;
  taskId: string;
  taskTitle: string | null;
  owner: string;
  plan: string;
  status: ExecutionReceiptStatus;
  acceptedAt: string | null;
  sourceRef: string;
  origin: AdjustmentOrigin;
};

export type AdjustmentExecutionStage = {
  state: AdjustmentStageState;
  verified: boolean;
  receipt: AdjustmentExecutionReceiptView | null;
  reason: AdjustmentStageReason | null;
};

export type AdjustmentExecutionItem = {
  adjustmentId: string;
  goalId: string;
  goalTitle: string | null;
  decider: string;
  decidedAt: string;
  confirmationKind: AdjustmentConfirmationKind;
  baseRevision: number;
  resultRevision: number;
  origin: BusinessOrigin;
  delivered: AdjustmentDeliveryStage;
  orderUpdated: AdjustmentOrderUpdateStage;
  execution: AdjustmentExecutionStage;
  pendingSync: {
    pending: boolean;
    reasons: AdjustmentPendingReason[];
  };
};

export type AdjustmentExecutionException = {
  kind: AdjustmentExecutionExceptionKind;
  identity: string;
  message: string;
  adjustmentId: string | null;
  receiptId: string | null;
};

export type AdjustmentExecutionCounts = {
  adjustments: number;
  delivered: number;
  orderUpdated: number;
  executionVerified: number;
  pendingSync: number;
};

export type AdjustmentExecutionView = {
  schema: "pa-adjustment-execution/v1";
  origin: BusinessOrigin;
  writeInterface: AdjustmentWriteInterfaceView[];
  items: AdjustmentExecutionItem[];
  counts: AdjustmentExecutionCounts;
  exceptions: AdjustmentExecutionException[];
};

const WRITE_CHANNELS: readonly AdjustmentWriteChannel[] = [
  "delivery",
  "order_update",
  "execution",
];

const TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function parsedTimestamp(value: unknown): number | null {
  if (typeof value !== "string" || !TIMESTAMP_PATTERN.test(value)) return null;
  const epoch = Date.parse(value);
  return Number.isNaN(epoch) ? null : epoch;
}

const PENDING_REASONS: readonly AdjustmentPendingReason[] = [
  "write_interface_unavailable",
  "write_interface_unknown",
  "delivery_receipt_missing",
  "order_update_receipt_missing",
  "execution_receipt_missing",
  "execution_acceptance_missing",
];

function isPendingReason(reason: AdjustmentStageReason): reason is AdjustmentPendingReason {
  return (PENDING_REASONS as readonly AdjustmentStageReason[]).includes(reason);
}

function originOfFlags(flags: readonly (boolean | null | undefined)[]): BusinessOrigin {
  const known = flags.filter((flag): flag is boolean => typeof flag === "boolean");
  if (known.length === 0) return "unknown";
  if (known.every((flag) => flag)) return "synthetic";
  if (known.every((flag) => !flag)) return "real";
  return "mixed";
}

function originOfRecord(synthetic: boolean | null | undefined): AdjustmentOrigin {
  if (typeof synthetic !== "boolean") return "unknown";
  return synthetic ? "synthetic" : "real";
}

function issuedReason(
  iface: AdjustmentWriteInterfaceView,
  missing:
    | "delivery_receipt_missing"
    | "order_update_receipt_missing"
    | "execution_receipt_missing",
): AdjustmentPendingReason {
  if (iface.state === "unavailable") return "write_interface_unavailable";
  if (iface.state === "unknown") return "write_interface_unknown";
  return missing;
}

function errorMessage(reason: AdjustmentErrorReason): string {
  switch (reason) {
    case "recipient_not_owner":
      return "送达回执的接收方不是目标现有负责人，不能确认已送达";
    case "goal_mismatch":
      return "证据记录引用的目标与已确认调整不一致，已拒绝核实";
    case "order_update_no_change":
      return "原单更新前后快照没有差异，不能确认原单已更新";
    case "order_update_revision_mismatch":
      return "原单更新前后快照或修订引用与目标修订历史不一致，已拒绝核实";
    case "task_not_found":
      return "执行回执引用的目标任务不存在，不能确认执行已核实";
    case "task_owner_mismatch":
      return "执行回执的负责人与目标任务归属不一致，不能确认执行已核实";
    case "task_goal_mismatch":
      return "执行回执引用的目标任务不属于该目标，不能确认执行已核实";
    case "execution_receipt_invalid":
      return "执行回执的接手状态与接手时间不一致，已拒绝核实";
  }
}

function deliveryReceiptView(record: DeliveryReceiptRecord): AdjustmentDeliveryReceiptView {
  return {
    id: record.id,
    recipient: record.recipient,
    deliveredAt: record.deliveredAt,
    sourceRef: record.sourceRef,
    origin: originOfRecord(record.synthetic),
  };
}

function orderUpdateView(record: OrderUpdateRecord): AdjustmentOrderUpdateView {
  const diff = diffGoalFields(record.before, record.after);
  return {
    id: record.id,
    before: goalFieldsOf(record.before),
    after: goalFieldsOf(record.after),
    changedFields: diff.changedFields,
    updatedAt: record.updatedAt,
    decider: record.decider,
    sourceRef: record.sourceRef,
    beforeRevision: record.beforeRevision,
    afterRevision: record.afterRevision,
    origin: originOfRecord(record.synthetic),
  };
}

function executionReceiptView(
  record: ExecutionReceiptRecord,
  tasksById: ReadonlyMap<string, BusinessTask>,
): AdjustmentExecutionReceiptView {
  const task = tasksById.get(record.taskId);
  return {
    id: record.id,
    taskId: record.taskId,
    taskTitle: task ? task.title : null,
    owner: record.owner,
    plan: record.plan,
    status: record.status,
    acceptedAt: record.acceptedAt,
    sourceRef: record.sourceRef,
    origin: originOfRecord(record.synthetic),
  };
}

function matchingRevision(
  fields: GoalFields,
  revisionNumber: number | null,
  revisions: readonly GoalRevisionRecord[],
): GoalRevisionRecord | undefined {
  if (revisionNumber !== null) {
    const exact = revisions.find((revision) => revision.revision === revisionNumber);
    return exact && goalFieldsEqual(exact.fields, fields) ? exact : undefined;
  }
  return revisions.find((revision) => goalFieldsEqual(revision.fields, fields));
}

function validateOrderUpdate(
  record: OrderUpdateRecord,
  adjustment: DirectionAdjustmentRecord,
  revisions: readonly GoalRevisionRecord[],
): { ok: true } | { ok: false; reason: AdjustmentErrorReason } {
  if (record.goalId !== adjustment.goalId) {
    return { ok: false, reason: "goal_mismatch" };
  }
  if (adjustment.confirmationKind === "unchanged") {
    return { ok: false, reason: "order_update_no_change" };
  }
  const diff = diffGoalFields(record.before, record.after);
  if (diff.changedFields.length === 0) {
    return { ok: false, reason: "order_update_no_change" };
  }
  if (
    record.beforeRevision === null ||
    record.afterRevision === null ||
    record.beforeRevision !== adjustment.baseRevision ||
    record.afterRevision !== adjustment.resultRevision
  ) {
    return { ok: false, reason: "order_update_revision_mismatch" };
  }
  const beforeMatch = matchingRevision(record.before, record.beforeRevision, revisions);
  if (!beforeMatch || beforeMatch.revision !== adjustment.baseRevision) {
    return { ok: false, reason: "order_update_revision_mismatch" };
  }
  const afterMatch = matchingRevision(record.after, record.afterRevision, revisions);
  if (
    !afterMatch ||
    afterMatch.revision !== adjustment.resultRevision ||
    beforeMatch.revision >= afterMatch.revision
  ) {
    return { ok: false, reason: "order_update_revision_mismatch" };
  }
  return { ok: true };
}

/**
 * Derives the three-state adjustment execution view from explicit evidence.
 * Confirmation records alone never produce a verified state.
 */
export function deriveAdjustmentExecution(
  inputs: AdjustmentExecutionInputs,
): AdjustmentExecutionView {
  const {
    adjustments,
    goals,
    revisions,
    tasks,
    deliveryReceipts,
    orderUpdates,
    executionReceipts,
    writeInterfaces,
  } = inputs;
  const exceptions: AdjustmentExecutionException[] = [];

  const goalsById = new Map<string, GoalRevision>();
  for (const goal of goals) goalsById.set(goal.id, goal);
  const revisionsByGoal = new Map<string, GoalRevisionRecord[]>();
  for (const revision of revisions) {
    const list = revisionsByGoal.get(revision.goalId);
    if (list) list.push(revision);
    else revisionsByGoal.set(revision.goalId, [revision]);
  }
  for (const list of revisionsByGoal.values()) {
    list.sort((left, right) => left.revision - right.revision);
  }
  const tasksById = new Map<string, BusinessTask>();
  for (const task of tasks) tasksById.set(task.id, task);

  const latestByChannel = new Map<
    AdjustmentWriteChannel,
    { record: WriteInterfaceRecord; epoch: number }
  >();
  for (const record of writeInterfaces) {
    const epoch = parsedTimestamp(record.checkedAt);
    // Fail closed: an unparseable checkedAt can never become authoritative.
    if (epoch === null) continue;
    const prior = latestByChannel.get(record.channel);
    if (!prior || epoch >= prior.epoch) {
      latestByChannel.set(record.channel, { record, epoch });
    }
  }
  const interfaceOf = (channel: AdjustmentWriteChannel): AdjustmentWriteInterfaceView => {
    const record = latestByChannel.get(channel)?.record;
    if (!record) {
      return {
        channel,
        state: "unknown",
        available: null,
        reason: null,
        checkedAt: null,
        sourceRef: null,
        origin: "unknown",
      };
    }
    return {
      channel,
      state: record.available ? "available" : "unavailable",
      available: record.available,
      reason: record.reason,
      checkedAt: record.checkedAt,
      sourceRef: record.sourceRef,
      origin: originOfRecord(record.synthetic),
    };
  };
  const writeInterface = WRITE_CHANNELS.map(interfaceOf);

  const items: AdjustmentExecutionItem[] = [];
  for (const adjustment of adjustments) {
    const goal = goalsById.get(adjustment.goalId);
    const goalTitle = goal ? goal.title : null;
    const goalRevisions = revisionsByGoal.get(adjustment.goalId) ?? [];
    const existingOwners = new Set<string>();
    if (goal) existingOwners.add(goal.owner);
    for (const revision of goalRevisions) existingOwners.add(revision.fields.owner);
    for (const task of tasks) {
      if (task.goalId === adjustment.goalId) existingOwners.add(task.owner);
    }

    const deliveries = deliveryReceipts.filter(
      (record) => record.adjustmentId === adjustment.adjustmentId,
    );
    const updates = orderUpdates.filter(
      (record) => record.adjustmentId === adjustment.adjustmentId,
    );
    const executions = executionReceipts.filter(
      (record) => record.adjustmentId === adjustment.adjustmentId,
    );
    const itemFlags = [
      ...deliveries.map((record) => record.synthetic),
      ...updates.map((record) => record.synthetic),
      ...executions.map((record) => record.synthetic),
    ];

    let delivered: AdjustmentDeliveryStage;
    const firstDelivery = deliveries[0];
    if (firstDelivery === undefined) {
      delivered = {
        state: "pending_sync",
        verified: false,
        receipt: null,
        reason: issuedReason(interfaceOf("delivery"), "delivery_receipt_missing"),
      };
    } else {
      let failure: { reason: AdjustmentErrorReason; record: DeliveryReceiptRecord } | null = null;
      for (const record of deliveries) {
        if (record.goalId !== adjustment.goalId) {
          failure = { reason: "goal_mismatch", record };
          break;
        }
        if (!existingOwners.has(record.recipient)) {
          failure = { reason: "recipient_not_owner", record };
          break;
        }
      }
      if (failure) {
        delivered = {
          state: "error",
          verified: false,
          receipt: deliveryReceiptView(failure.record),
          reason: failure.reason,
        };
        exceptions.push({
          kind: failure.reason,
          identity: `deliveryReceipt:${failure.record.id}`,
          message: errorMessage(failure.reason),
          adjustmentId: adjustment.adjustmentId,
          receiptId: failure.record.id,
        });
      } else {
        delivered = {
          state: "verified",
          verified: true,
          receipt: deliveryReceiptView(firstDelivery),
          reason: null,
        };
      }
    }

    let orderUpdated: AdjustmentOrderUpdateStage;
    const firstUpdate = updates[0];
    if (firstUpdate === undefined) {
      orderUpdated = {
        state: "pending_sync",
        verified: false,
        update: null,
        reason: issuedReason(interfaceOf("order_update"), "order_update_receipt_missing"),
      };
    } else {
      let failure: { reason: AdjustmentErrorReason; record: OrderUpdateRecord } | null = null;
      let chosen: OrderUpdateRecord | null = null;
      for (const record of updates) {
        const check = validateOrderUpdate(record, adjustment, goalRevisions);
        if (!check.ok) {
          failure = { reason: check.reason, record };
          break;
        }
        chosen ??= record;
      }
      if (failure) {
        orderUpdated = {
          state: "error",
          verified: false,
          update: orderUpdateView(failure.record),
          reason: failure.reason,
        };
        exceptions.push({
          kind: failure.reason,
          identity: `orderUpdate:${failure.record.id}`,
          message: errorMessage(failure.reason),
          adjustmentId: adjustment.adjustmentId,
          receiptId: failure.record.id,
        });
      } else if (chosen) {
        orderUpdated = {
          state: "verified",
          verified: true,
          update: orderUpdateView(chosen),
          reason: null,
        };
      } else {
        orderUpdated = {
          state: "pending_sync",
          verified: false,
          update: null,
          reason: issuedReason(interfaceOf("order_update"), "order_update_receipt_missing"),
        };
      }
    }

    let execution: AdjustmentExecutionStage;
    const firstExecution = executions[0];
    if (firstExecution === undefined) {
      execution = {
        state: "pending_sync",
        verified: false,
        receipt: null,
        reason: issuedReason(interfaceOf("execution"), "execution_receipt_missing"),
      };
    } else {
      let failure: { reason: AdjustmentErrorReason; record: ExecutionReceiptRecord } | null = null;
      let verifiedRecord: ExecutionReceiptRecord | null = null;
      let assignedRecord: ExecutionReceiptRecord | null = null;
      for (const record of executions) {
        if (record.goalId !== adjustment.goalId) {
          failure = { reason: "goal_mismatch", record };
          break;
        }
        const task = tasksById.get(record.taskId);
        if (!task) {
          failure = { reason: "task_not_found", record };
          break;
        }
        if (task.goalId !== adjustment.goalId) {
          failure = { reason: "task_goal_mismatch", record };
          break;
        }
        if (task.owner !== record.owner) {
          failure = { reason: "task_owner_mismatch", record };
          break;
        }
        const acceptanceConsistent =
          record.status === "assigned" ? record.acceptedAt === null : record.acceptedAt !== null;
        if (!acceptanceConsistent) {
          failure = { reason: "execution_receipt_invalid", record };
          break;
        }
        if (record.status === "assigned") {
          assignedRecord ??= record;
        } else {
          verifiedRecord ??= record;
        }
      }
      if (failure) {
        execution = {
          state: "error",
          verified: false,
          receipt: executionReceiptView(failure.record, tasksById),
          reason: failure.reason,
        };
        exceptions.push({
          kind: failure.reason,
          identity: `executionReceipt:${failure.record.id}`,
          message: errorMessage(failure.reason),
          adjustmentId: adjustment.adjustmentId,
          receiptId: failure.record.id,
        });
      } else if (verifiedRecord) {
        execution = {
          state: "verified",
          verified: true,
          receipt: executionReceiptView(verifiedRecord, tasksById),
          reason: null,
        };
      } else if (assignedRecord) {
        execution = {
          state: "pending_sync",
          verified: false,
          receipt: executionReceiptView(assignedRecord, tasksById),
          reason: "execution_acceptance_missing",
        };
      } else {
        execution = {
          state: "pending_sync",
          verified: false,
          receipt: executionReceiptView(firstExecution, tasksById),
          reason: "execution_acceptance_missing",
        };
      }
    }

    const pendingReasons: AdjustmentPendingReason[] = [];
    const collectPending = (stage: { state: AdjustmentStageState; reason: AdjustmentStageReason | null }) => {
      if (
        stage.state === "pending_sync" &&
        stage.reason !== null &&
        isPendingReason(stage.reason) &&
        !pendingReasons.includes(stage.reason)
      ) {
        pendingReasons.push(stage.reason);
      }
    };
    collectPending(delivered);
    collectPending(orderUpdated);
    collectPending(execution);

    items.push({
      adjustmentId: adjustment.adjustmentId,
      goalId: adjustment.goalId,
      goalTitle,
      decider: adjustment.decider,
      decidedAt: adjustment.createdAt,
      confirmationKind: adjustment.confirmationKind,
      baseRevision: adjustment.baseRevision,
      resultRevision: adjustment.resultRevision,
      origin: originOfFlags(itemFlags),
      delivered,
      orderUpdated,
      execution,
      pendingSync: {
        pending: pendingReasons.length > 0,
        reasons: pendingReasons,
      },
    });
  }

  const knownAdjustments = new Set(adjustments.map((adjustment) => adjustment.adjustmentId));
  const collectOrphan = (
    kind: "deliveryReceipt" | "orderUpdate" | "executionReceipt",
    id: string,
    adjustmentId: string,
  ) => {
    if (knownAdjustments.has(adjustmentId)) return;
    exceptions.push({
      kind: "unknown_adjustment",
      identity: `${kind}:${id}`,
      message: `证据 ${id} 引用了未确认的调整 ${adjustmentId}，已拒绝核实`,
      adjustmentId,
      receiptId: id,
    });
  };
  for (const record of deliveryReceipts) {
    collectOrphan("deliveryReceipt", record.id, record.adjustmentId);
  }
  for (const record of orderUpdates) collectOrphan("orderUpdate", record.id, record.adjustmentId);
  for (const record of executionReceipts) {
    collectOrphan("executionReceipt", record.id, record.adjustmentId);
  }

  const allFlags = [
    ...deliveryReceipts.map((record) => record.synthetic),
    ...orderUpdates.map((record) => record.synthetic),
    ...executionReceipts.map((record) => record.synthetic),
    ...writeInterfaces.map((record) => record.synthetic),
  ];

  return {
    schema: "pa-adjustment-execution/v1",
    origin: originOfFlags(allFlags),
    writeInterface,
    items,
    counts: {
      adjustments: items.length,
      delivered: items.filter((item) => item.delivered.verified).length,
      orderUpdated: items.filter((item) => item.orderUpdated.verified).length,
      executionVerified: items.filter((item) => item.execution.verified).length,
      pendingSync: items.filter((item) => item.pendingSync.pending).length,
    },
    exceptions,
  };
}
