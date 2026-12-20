import { StatePanel } from "../components/StatePanel";
import type {
  PaAdjustmentDeliveryReceiptDto,
  PaAdjustmentExecutionDto,
  PaAdjustmentExecutionReceiptDto,
  PaAdjustmentOrderUpdateDto,
  PaAdjustmentRecordOriginDto,
  PaAdjustmentStageReasonDto,
  PaAdjustmentStageStateDto,
  PaAdjustmentWriteChannelDto,
  PaAdjustmentWriteInterfaceDto,
  PaGoalFieldsDto,
  PaOperatingOriginDto,
} from "../ipc";
import type { ViewState } from "./data/state";
import { formatUnknown, formatUnknownList } from "./format";

const EXECUTION_ORIGINS: readonly PaOperatingOriginDto[] = [
  "synthetic",
  "real",
  "mixed",
  "unknown",
];
const RECORD_ORIGINS: readonly PaAdjustmentRecordOriginDto[] = ["synthetic", "real", "unknown"];
const STAGE_STATES: readonly PaAdjustmentStageStateDto[] = [
  "verified",
  "pending_sync",
  "unknown",
  "error",
];
const WRITE_CHANNELS: readonly PaAdjustmentWriteChannelDto[] = [
  "delivery",
  "order_update",
  "execution",
];
const WRITE_STATES = ["available", "unavailable", "unknown"] as const;
const EXECUTION_STATUSES = ["assigned", "accepted", "started"] as const;
const EXCEPTION_KINDS = [
  "unknown_adjustment",
  "recipient_not_owner",
  "goal_mismatch",
  "order_update_no_change",
  "order_update_revision_mismatch",
  "task_not_found",
  "task_owner_mismatch",
  "task_goal_mismatch",
  "execution_receipt_invalid",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNullableFiniteNumber(value: unknown): value is number | null {
  return value === null || isFiniteNumber(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(isString);
}

function isOrigin<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

function readGoalFields(value: unknown): value is PaGoalFieldsDto {
  if (!isRecord(value)) return false;
  return (
    isString(value.title) &&
    isString(value.owner) &&
    isString(value.acceptance) &&
    isFiniteNumber(value.priority) &&
    isStringArray(value.constraints) &&
    (value.priorityNote === undefined || isNullableString(value.priorityNote))
  );
}

function readDeliveryReceipt(value: unknown): value is PaAdjustmentDeliveryReceiptDto {
  if (!isRecord(value)) return false;
  return (
    isString(value.id) &&
    isString(value.recipient) &&
    isString(value.deliveredAt) &&
    isString(value.sourceRef) &&
    isOrigin(value.origin, RECORD_ORIGINS)
  );
}

function readOrderUpdate(value: unknown): value is PaAdjustmentOrderUpdateDto {
  if (!isRecord(value)) return false;
  return (
    isString(value.id) &&
    readGoalFields(value.before) &&
    readGoalFields(value.after) &&
    isStringArray(value.changedFields) &&
    isString(value.updatedAt) &&
    isString(value.decider) &&
    isString(value.sourceRef) &&
    isNullableFiniteNumber(value.beforeRevision) &&
    isNullableFiniteNumber(value.afterRevision) &&
    isOrigin(value.origin, RECORD_ORIGINS)
  );
}

function readExecutionReceipt(value: unknown): value is PaAdjustmentExecutionReceiptDto {
  if (!isRecord(value)) return false;
  return (
    isString(value.id) &&
    isString(value.taskId) &&
    isNullableString(value.taskTitle) &&
    isString(value.owner) &&
    isString(value.plan) &&
    isOrigin(value.status, EXECUTION_STATUSES) &&
    isNullableString(value.acceptedAt) &&
    isString(value.sourceRef) &&
    isOrigin(value.origin, RECORD_ORIGINS)
  );
}

function readStage(
  value: unknown,
  evidenceKey: "receipt" | "update",
  readEvidence: (evidence: unknown) => boolean,
): boolean {
  if (!isRecord(value)) return false;
  if (!isOrigin(value.state, STAGE_STATES) || typeof value.verified !== "boolean") return false;
  if (!isNullableString(value.reason)) return false;
  const state = value.state;
  if (value.verified !== (state === "verified")) return false;
  const evidence = value[evidenceKey];
  if (typeof evidence === "boolean" || typeof evidence === "number") return false;
  const hasEvidence = evidence !== null;
  if (hasEvidence && !readEvidence(evidence)) return false;
  switch (state) {
    case "verified":
      return hasEvidence && value.reason === null;
    case "pending_sync":
      return typeof value.reason === "string";
    case "error":
      return hasEvidence && typeof value.reason === "string";
    default:
      return !hasEvidence && value.reason === null;
  }
}

function readWriteInterface(value: unknown): value is PaAdjustmentWriteInterfaceDto {
  if (!isRecord(value)) return false;
  if (!isOrigin(value.channel, WRITE_CHANNELS)) return false;
  if (!isOrigin(value.state, WRITE_STATES)) return false;
  if (value.available !== null && typeof value.available !== "boolean") return false;
  return (
    isNullableString(value.reason) &&
    isNullableString(value.checkedAt) &&
    isNullableString(value.sourceRef) &&
    isOrigin(value.origin, RECORD_ORIGINS)
  );
}

function readItem(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (
    !isString(value.adjustmentId) ||
    !isString(value.goalId) ||
    !isNullableString(value.goalTitle) ||
    !isString(value.decider) ||
    !isString(value.decidedAt) ||
    (value.confirmationKind !== "recorded" && value.confirmationKind !== "unchanged") ||
    !isFiniteNumber(value.baseRevision) ||
    !isFiniteNumber(value.resultRevision) ||
    !isOrigin(value.origin, EXECUTION_ORIGINS)
  ) {
    return false;
  }
  if (
    !readStage(value.delivered, "receipt", (evidence) => readDeliveryReceipt(evidence)) ||
    !readStage(value.orderUpdated, "update", (evidence) => readOrderUpdate(evidence)) ||
    !readStage(value.execution, "receipt", (evidence) => readExecutionReceipt(evidence))
  ) {
    return false;
  }
  if (!isRecord(value.pendingSync)) return false;
  return (
    typeof value.pendingSync.pending === "boolean" &&
    isStringArray(value.pendingSync.reasons)
  );
}

function readException(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    isOrigin(value.kind, EXCEPTION_KINDS) &&
    isString(value.identity) &&
    isString(value.message) &&
    isNullableString(value.adjustmentId) &&
    isNullableString(value.receiptId)
  );
}

/**
 * Renderer-side fail-closed guard. A malformed or partial payload is shown as
 * invalid instead of being rendered as if it were verified evidence.
 */
function readAdjustmentExecution(data: unknown): PaAdjustmentExecutionDto | null {
  if (!isRecord(data)) return null;
  if (data.schema !== "pa-adjustment-execution/v1") return null;
  if (!isOrigin(data.origin, EXECUTION_ORIGINS)) return null;
  if (!Array.isArray(data.writeInterface) || !data.writeInterface.every(readWriteInterface)) {
    return null;
  }
  if (!Array.isArray(data.items) || !data.items.every(readItem)) return null;
  if (!isRecord(data.counts)) return null;
  const counts = data.counts;
  if (
    !isFiniteNumber(counts.adjustments) ||
    !isFiniteNumber(counts.delivered) ||
    !isFiniteNumber(counts.orderUpdated) ||
    !isFiniteNumber(counts.executionVerified) ||
    !isFiniteNumber(counts.pendingSync)
  ) {
    return null;
  }
  if (!Array.isArray(data.exceptions) || !data.exceptions.every(readException)) return null;
  return data as unknown as PaAdjustmentExecutionDto;
}

function originLabel(origin: PaOperatingOriginDto | PaAdjustmentRecordOriginDto): string {
  switch (origin) {
    case "synthetic":
      return "合成夹具（synthetic）";
    case "real":
      return "真实来源（real）";
    case "mixed":
      return "混合来源（mixed）";
    default:
      return "未知（unknown）";
  }
}

function channelLabel(channel: PaAdjustmentWriteChannelDto): string {
  switch (channel) {
    case "delivery":
      return "送达通道";
    case "order_update":
      return "原单更新通道";
    default:
      return "执行回执通道";
  }
}

function interfaceStateLabel(state: PaAdjustmentWriteInterfaceDto["state"]): string {
  switch (state) {
    case "available":
      return "可用（available）";
    case "unavailable":
      return "不可用（unavailable）";
    default:
      return "未知（unknown）";
  }
}

function stageStateLabel(
  stage: "delivered" | "order_updated" | "execution",
  state: PaAdjustmentStageStateDto,
): string {
  if (state === "verified") {
    switch (stage) {
      case "delivered":
        return "已送达";
      case "order_updated":
        return "原单已更新";
      default:
        return "执行已核实";
    }
  }
  switch (state) {
    case "pending_sync":
      return "待同步（pending_sync）";
    case "error":
      return "核实异常（error）";
    default:
      return "未知（unknown）";
  }
}

function reasonLabel(reason: PaAdjustmentStageReasonDto): string {
  switch (reason) {
    case "write_interface_unavailable":
      return "写接口不可用，无法核实（write_interface_unavailable）";
    case "write_interface_unknown":
      return "写接口状态未知，无法核实（write_interface_unknown）";
    case "delivery_receipt_missing":
      return "缺少送达回执（delivery_receipt_missing）";
    case "order_update_receipt_missing":
      return "缺少原单更新回执（order_update_receipt_missing）";
    case "execution_receipt_missing":
      return "缺少执行回执（execution_receipt_missing）";
    case "execution_acceptance_missing":
      return "任务仅分派、尚未接手（execution_acceptance_missing）";
    case "recipient_not_owner":
      return "送达回执接收方不是现有负责人（recipient_not_owner）";
    case "goal_mismatch":
      return "证据目标与已确认调整不一致（goal_mismatch）";
    case "order_update_no_change":
      return "原单更新前后无变化（order_update_no_change）";
    case "order_update_revision_mismatch":
      return "原单更新修订引用不一致（order_update_revision_mismatch）";
    case "task_not_found":
      return "执行回执引用的任务不存在（task_not_found）";
    case "task_owner_mismatch":
      return "执行回执负责人与任务归属不一致（task_owner_mismatch）";
    case "task_goal_mismatch":
      return "执行回执任务不属于该目标（task_goal_mismatch）";
    default:
      return "执行回执接手状态与时间不一致（execution_receipt_invalid）";
  }
}

function fieldValue(fields: PaGoalFieldsDto, field: string): string {
  switch (field) {
    case "title":
      return fields.title;
    case "owner":
      return fields.owner;
    case "acceptance":
      return fields.acceptance;
    case "priority":
      return String(fields.priority);
    case "constraints":
      return fields.constraints.length === 0 ? "（无）" : fields.constraints.join(", ");
    case "priorityNote":
      return fields.priorityNote ? fields.priorityNote : "（无）";
    default:
      return "unknown";
  }
}

function StageBadge({
  testId,
  stage,
  state,
}: {
  readonly testId: string;
  readonly stage: "delivered" | "order_updated" | "execution";
  readonly state: PaAdjustmentStageStateDto;
}) {
  return (
    <span data-testid={testId} data-state={state}>
      {stageStateLabel(stage, state)}
    </span>
  );
}

export function PaAdjustmentExecutionCard({
  state,
  onRetry,
}: {
  readonly state: ViewState<PaAdjustmentExecutionDto>;
  readonly onRetry?: () => void;
}) {
  if (state.status !== "ok") {
    return (
      <section className="hq-wb-card" data-testid="pa-adjustment-execution-card">
        <h3 className="hq-wb-card-title">调整执行三态核实（C2）</h3>
        <StatePanel testId="pa-adjustment-execution-state" state={state} onRetry={onRetry} />
      </section>
    );
  }
  const view = readAdjustmentExecution(state.data);
  if (view === null) {
    return (
      <section className="hq-wb-card" data-testid="pa-adjustment-execution-card">
        <h3 className="hq-wb-card-title">调整执行三态核实（C2）</h3>
        <div className="hq-view-error" data-testid="pa-adjustment-execution-invalid">
          <p className="hq-wb-error-title">PA 调整执行核实数据格式不合法，已 fail-closed。</p>
          <p className="hq-wb-muted">
            不渲染部分或伪造的核实结果；已送达、原单已更新、执行已核实均保持未知。
          </p>
          {onRetry !== undefined && (
            <button
              type="button"
              className="hq-wb-btn"
              data-testid="pa-adjustment-execution-invalid-retry"
              onClick={onRetry}
            >
              重试
            </button>
          )}
        </div>
      </section>
    );
  }

  return (
    <section className="hq-wb-card" data-testid="pa-adjustment-execution-card">
      <h3 className="hq-wb-card-title">调整执行三态核实（C2）</h3>
      <p className="hq-wb-muted" data-testid="pa-adjustment-execution-note">
        三态由独立证据派生：确认消息只代表已记录调整，不证明已送达、原单已更新或执行已核实；
        缺少写接口或回执时保持待同步，不展示假数据。
      </p>
      <p className="hq-wb-muted" data-testid="pa-adjustment-execution-origin">
        数据来源：{originLabel(view.origin)}
      </p>

      <dl className="hq-wb-kv" data-testid="pa-adjustment-execution-counts">
        <div>
          <dt>调整总数</dt>
          <dd data-testid="pa-adjustment-execution-count-adjustments">{view.counts.adjustments}</dd>
        </div>
        <div>
          <dt>已送达</dt>
          <dd data-testid="pa-adjustment-execution-count-delivered">{view.counts.delivered}</dd>
        </div>
        <div>
          <dt>原单已更新</dt>
          <dd data-testid="pa-adjustment-execution-count-order-updated">
            {view.counts.orderUpdated}
          </dd>
        </div>
        <div>
          <dt>执行已核实</dt>
          <dd data-testid="pa-adjustment-execution-count-execution-verified">
            {view.counts.executionVerified}
          </dd>
        </div>
        <div>
          <dt>待同步</dt>
          <dd data-testid="pa-adjustment-execution-count-pending-sync">{view.counts.pendingSync}</dd>
        </div>
      </dl>

      <div data-testid="pa-adjustment-execution-interfaces">
        <h4 className="hq-wb-card-title">写接口状态</h4>
        <ul className="hq-view-list">
          {view.writeInterface.map((entry) => (
            <li key={entry.channel} data-testid={`pa-adjustment-execution-interface-${entry.channel}`}>
              {channelLabel(entry.channel)}：{interfaceStateLabel(entry.state)} · 来源：
              {originLabel(entry.origin)} · 核对时间 {formatUnknown(entry.checkedAt)} · sourceRef=
              {formatUnknown(entry.sourceRef)}
              {entry.reason !== null ? ` · 原因：${entry.reason}` : ""}
            </li>
          ))}
        </ul>
      </div>

      {view.items.length === 0 ? (
        <p className="hq-wb-muted" data-testid="pa-adjustment-execution-empty">
          暂无已确认的方向调整，三态均为空。
        </p>
      ) : (
        <div data-testid="pa-adjustment-execution-items">
          {view.items.map((item) => (
            <article
              key={item.adjustmentId}
              className="hq-wb-card"
              data-testid={`pa-adjustment-execution-item-${item.adjustmentId}`}
            >
              <h4 className="hq-wb-card-title">{item.adjustmentId}</h4>
              <dl className="hq-wb-kv">
                <div>
                  <dt>目标</dt>
                  <dd>
                    {formatUnknown(item.goalId)} · {formatUnknown(item.goalTitle)}
                  </dd>
                </div>
                <div>
                  <dt>决定</dt>
                  <dd>
                    decider={item.decider} · decidedAt={item.decidedAt} ·{" "}
                    {item.confirmationKind === "recorded"
                      ? `已记录新修订（recorded）r${item.baseRevision} → r${item.resultRevision}`
                      : `确认无变更（unchanged）r${item.baseRevision}`}
                  </dd>
                </div>
                <div data-testid={`pa-adjustment-execution-item-${item.adjustmentId}-origin`}>
                  <dt>证据来源</dt>
                  <dd>{originLabel(item.origin)}</dd>
                </div>
                <div data-testid={`pa-adjustment-execution-item-${item.adjustmentId}-pending`}>
                  <dt>待同步</dt>
                  <dd>
                    {item.pendingSync.pending
                      ? item.pendingSync.reasons
                          .map((reason) => reasonLabel(reason))
                          .join("；")
                      : "无"}
                  </dd>
                </div>
              </dl>

              <section
                className="hq-wb-card"
                data-testid={`pa-adjustment-execution-item-${item.adjustmentId}-delivered`}
              >
                <h5 className="hq-wb-card-title">
                  送达：{" "}
                  <StageBadge
                    testId={`pa-adjustment-execution-item-${item.adjustmentId}-delivered-state`}
                    stage="delivered"
                    state={item.delivered.state}
                  />
                </h5>
                {item.delivered.reason !== null && (
                  <p
                    className="hq-wb-muted"
                    data-testid={`pa-adjustment-execution-item-${item.adjustmentId}-delivered-reason`}
                  >
                    原因：{reasonLabel(item.delivered.reason)}
                  </p>
                )}
                {item.delivered.receipt !== null ? (
                  <dl
                    className="hq-wb-kv"
                    data-testid={`pa-adjustment-execution-item-${item.adjustmentId}-delivered-evidence`}
                  >
                    <div>
                      <dt>回执</dt>
                      <dd>{item.delivered.receipt.id}</dd>
                    </div>
                    <div>
                      <dt>接收方</dt>
                      <dd>{item.delivered.receipt.recipient}</dd>
                    </div>
                    <div>
                      <dt>送达时间</dt>
                      <dd>{item.delivered.receipt.deliveredAt}</dd>
                    </div>
                    <div>
                      <dt>sourceRef</dt>
                      <dd>{item.delivered.receipt.sourceRef}</dd>
                    </div>
                    <div>
                      <dt>来源</dt>
                      <dd>{originLabel(item.delivered.receipt.origin)}</dd>
                    </div>
                  </dl>
                ) : (
                  <p className="hq-wb-muted">无送达回执证据。</p>
                )}
              </section>

              <section
                className="hq-wb-card"
                data-testid={`pa-adjustment-execution-item-${item.adjustmentId}-order-updated`}
              >
                <h5 className="hq-wb-card-title">
                  原单更新：{" "}
                  <StageBadge
                    testId={`pa-adjustment-execution-item-${item.adjustmentId}-order-updated-state`}
                    stage="order_updated"
                    state={item.orderUpdated.state}
                  />
                </h5>
                {item.orderUpdated.reason !== null && (
                  <p
                    className="hq-wb-muted"
                    data-testid={`pa-adjustment-execution-item-${item.adjustmentId}-order-updated-reason`}
                  >
                    原因：{reasonLabel(item.orderUpdated.reason)}
                  </p>
                )}
                {item.orderUpdated.update !== null ? (
                  <div
                    data-testid={`pa-adjustment-execution-item-${item.adjustmentId}-order-updated-evidence`}
                  >
                    <dl className="hq-wb-kv">
                      <div>
                        <dt>更新回执</dt>
                        <dd>{item.orderUpdated.update.id}</dd>
                      </div>
                      <div>
                        <dt>修订</dt>
                        <dd>
                          {item.orderUpdated.update.beforeRevision === null
                            ? "unknown"
                            : `r${item.orderUpdated.update.beforeRevision}`}{" "}
                          →{" "}
                          {item.orderUpdated.update.afterRevision === null
                            ? "unknown"
                            : `r${item.orderUpdated.update.afterRevision}`}
                        </dd>
                      </div>
                      <div>
                        <dt>更新时间</dt>
                        <dd>{item.orderUpdated.update.updatedAt}</dd>
                      </div>
                      <div>
                        <dt>decider</dt>
                        <dd>{item.orderUpdated.update.decider}</dd>
                      </div>
                      <div>
                        <dt>sourceRef</dt>
                        <dd>{item.orderUpdated.update.sourceRef}</dd>
                      </div>
                      <div>
                        <dt>来源</dt>
                        <dd>{originLabel(item.orderUpdated.update.origin)}</dd>
                      </div>
                    </dl>
                    <p className="hq-wb-muted">变更字段：</p>
                    {item.orderUpdated.update.changedFields.length === 0 ? (
                      <p className="hq-wb-muted">无字段变化。</p>
                    ) : (
                      <ul
                        className="hq-view-list"
                        data-testid={`pa-adjustment-execution-item-${item.adjustmentId}-order-updated-changes`}
                      >
                        {item.orderUpdated.update.changedFields.map((field) => (
                          <li
                            key={field}
                            data-testid={`pa-adjustment-execution-change-${item.adjustmentId}-${field}`}
                          >
                            {field}: {fieldValue(item.orderUpdated.update!.before, field)} →{" "}
                            {fieldValue(item.orderUpdated.update!.after, field)}
                          </li>
                        ))}
                      </ul>
                    )}
                    <dl className="hq-wb-kv">
                      <div
                        data-testid={`pa-adjustment-execution-item-${item.adjustmentId}-order-updated-before`}
                      >
                        <dt>更新前</dt>
                        <dd>
                          title={item.orderUpdated.update.before.title} · owner=
                          {item.orderUpdated.update.before.owner} · acceptance=
                          {item.orderUpdated.update.before.acceptance} · priority=
                          {item.orderUpdated.update.before.priority} · constraints=
                          {formatUnknownList(item.orderUpdated.update.before.constraints)} ·
                          priorityNote={formatUnknown(
                            item.orderUpdated.update.before.priorityNote ?? null,
                          )}
                        </dd>
                      </div>
                      <div
                        data-testid={`pa-adjustment-execution-item-${item.adjustmentId}-order-updated-after`}
                      >
                        <dt>更新后</dt>
                        <dd>
                          title={item.orderUpdated.update.after.title} · owner=
                          {item.orderUpdated.update.after.owner} · acceptance=
                          {item.orderUpdated.update.after.acceptance} · priority=
                          {item.orderUpdated.update.after.priority} · constraints=
                          {formatUnknownList(item.orderUpdated.update.after.constraints)} ·
                          priorityNote={formatUnknown(
                            item.orderUpdated.update.after.priorityNote ?? null,
                          )}
                        </dd>
                      </div>
                    </dl>
                  </div>
                ) : (
                  <p className="hq-wb-muted">无原单更新证据。</p>
                )}
              </section>

              <section
                className="hq-wb-card"
                data-testid={`pa-adjustment-execution-item-${item.adjustmentId}-execution`}
              >
                <h5 className="hq-wb-card-title">
                  执行：{" "}
                  <StageBadge
                    testId={`pa-adjustment-execution-item-${item.adjustmentId}-execution-state`}
                    stage="execution"
                    state={item.execution.state}
                  />
                </h5>
                {item.execution.reason !== null && (
                  <p
                    className="hq-wb-muted"
                    data-testid={`pa-adjustment-execution-item-${item.adjustmentId}-execution-reason`}
                  >
                    原因：{reasonLabel(item.execution.reason)}
                  </p>
                )}
                {item.execution.receipt !== null ? (
                  <dl
                    className="hq-wb-kv"
                    data-testid={`pa-adjustment-execution-item-${item.adjustmentId}-execution-evidence`}
                  >
                    <div>
                      <dt>回执</dt>
                      <dd>{item.execution.receipt.id}</dd>
                    </div>
                    <div>
                      <dt>任务</dt>
                      <dd>
                        {item.execution.receipt.taskId} ·{" "}
                        {formatUnknown(item.execution.receipt.taskTitle)}
                      </dd>
                    </div>
                    <div>
                      <dt>负责人</dt>
                      <dd>{item.execution.receipt.owner}</dd>
                    </div>
                    <div>
                      <dt>计划</dt>
                      <dd>{item.execution.receipt.plan}</dd>
                    </div>
                    <div>
                      <dt>接手状态</dt>
                      <dd>
                        {item.execution.receipt.status} · acceptedAt=
                        {formatUnknown(item.execution.receipt.acceptedAt)}
                      </dd>
                    </div>
                    <div>
                      <dt>sourceRef</dt>
                      <dd>{item.execution.receipt.sourceRef}</dd>
                    </div>
                    <div>
                      <dt>来源</dt>
                      <dd>{originLabel(item.execution.receipt.origin)}</dd>
                    </div>
                  </dl>
                ) : (
                  <p className="hq-wb-muted">无执行回执证据。</p>
                )}
              </section>
            </article>
          ))}
        </div>
      )}

      <div data-testid="pa-adjustment-execution-exceptions">
        <h4 className="hq-wb-card-title">核实异常</h4>
        {view.exceptions.length === 0 ? (
          <p className="hq-wb-muted" data-testid="pa-adjustment-execution-exceptions-empty">
            无核实异常。
          </p>
        ) : (
          <ul className="hq-view-list">
            {view.exceptions.map((exception, index) => (
              <li
                key={`${exception.identity}-${index}`}
                data-testid={`pa-adjustment-execution-exception-${index}`}
              >
                {exception.kind} · {exception.identity} · {exception.message} · adjustmentId=
                {formatUnknown(exception.adjustmentId)} · receiptId=
                {formatUnknown(exception.receiptId)}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
