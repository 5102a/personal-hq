import type { ReactNode } from "react";
import { StatePanel } from "../components/StatePanel";
import type {
  PaAdjustmentExecutionDto,
  PaBriefDto,
  PaProjectsDto,
  PaSyncStatusDto,
} from "../ipc";
import { gateOnHost, type ViewState } from "./data/state";
import { formatBooleanUnknown, formatUnknown, formatUnknownList } from "./format";
import {
  useHostConnection,
  usePaAdjustmentExecutionQuery,
  usePaBriefQuery,
  usePaProjectsQuery,
  usePaSyncStatusQuery,
} from "./hooks/useRegisteredSources";
import { PaAdjustmentExecutionCard } from "./PaAdjustmentExecutionCard";
import { PaGoalPanels } from "./PaGoalPanels";
import {
  describeSyncGap,
  formatSyncTaskStatus,
  readSyncSnapshot,
  reconciliationLabel,
} from "./paSyncModel";

export interface PaReconciliationViewProps {
  readonly briefState: ViewState<PaBriefDto>;
  readonly projectsState: ViewState<PaProjectsDto>;
  readonly syncStatusState?: ViewState<PaSyncStatusDto>;
  readonly adjustmentExecutionState?: ViewState<PaAdjustmentExecutionDto>;
  readonly onRetryBrief?: () => void;
  readonly onRetryProjects?: () => void;
  readonly onRetrySyncStatus?: () => void;
  readonly onRetryAdjustmentExecution?: () => void;
  readonly goalPanels?: ReactNode;
}

export function PaReconciliationView({
  briefState,
  projectsState,
  syncStatusState,
  adjustmentExecutionState,
  onRetryBrief,
  onRetryProjects,
  onRetrySyncStatus,
  onRetryAdjustmentExecution,
  goalPanels,
}: PaReconciliationViewProps) {
  return (
    <div className="hq-view" data-testid="pa-reconciliation-view">
      {goalPanels}
      {adjustmentExecutionState !== undefined && (
        <PaAdjustmentExecutionCard
          state={adjustmentExecutionState}
          onRetry={onRetryAdjustmentExecution}
        />
      )}
      {syncStatusState !== undefined && (
        <PaSyncStatusCard state={syncStatusState} onRetry={onRetrySyncStatus} />
      )}
      <section className="hq-wb-card" data-testid="pa-projects-card">
        <h3 className="hq-wb-card-title">PA 项目</h3>
        {projectsState.status === "ok" ? (
          projectsState.data.projects.length === 0 ? (
            <p className="hq-wb-muted" data-testid="pa-projects-empty">
              暂无 PA 项目记录。
            </p>
          ) : (
            <table className="hq-view-table" data-testid="pa-projects-table">
              <thead>
                <tr>
                  <th>id</th>
                  <th>factoryId</th>
                  <th>riskLevel</th>
                  <th>baseSha</th>
                  <th>checks</th>
                </tr>
              </thead>
              <tbody>
                {projectsState.data.projects.map((project) => (
                  <tr key={`${project.factoryId}/${project.id}`} data-testid={`pa-project-row-${project.id}`}>
                    <td>{formatUnknown(project.id)}</td>
                    <td>{formatUnknown(project.factoryId)}</td>
                    <td>{formatUnknown(project.riskLevel)}</td>
                    <td>{formatUnknown(project.baseSha)}</td>
                    <td>{formatUnknownList(project.checks)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        ) : (
          <StatePanel testId="pa-projects-state" state={projectsState} onRetry={onRetryProjects} />
        )}
      </section>

      <section className="hq-wb-card" data-testid="pa-brief-card">
        <h3 className="hq-wb-card-title">PA 任务与租约对账</h3>
        {briefState.status === "ok" ? (
          <>
            <dl className="hq-wb-kv" data-testid="pa-brief-summary">
              <div>
                <dt>sequence</dt>
                <dd>{formatUnknown(briefState.data.sequence)}</dd>
              </div>
              <div>
                <dt>目标数</dt>
                <dd>{formatUnknown(briefState.data.goals.length)}</dd>
              </div>
              <div>
                <dt>决策数</dt>
                <dd>{formatUnknown(briefState.data.decisions.length)}</dd>
              </div>
              <div>
                <dt>任务数</dt>
                <dd>{formatUnknown(briefState.data.tasks.length)}</dd>
              </div>
            </dl>

            {briefState.data.goals.length === 0 ? (
              <p className="hq-wb-muted" data-testid="pa-goals-empty">
                暂无 PA 目标。
              </p>
            ) : (
              <ul className="hq-view-list" data-testid="pa-goals-list">
                {briefState.data.goals.map((goal) => (
                  <li key={goal.id} data-testid={`pa-goal-${goal.id}`}>
                    {formatUnknown(goal.id)} · {formatUnknown(goal.title)} · priority=
                    {formatUnknown(goal.priority)} · status={formatUnknown(goal.status)} · acceptance=
                    {formatUnknown(goal.acceptance)}
                  </li>
                ))}
              </ul>
            )}

            {briefState.data.decisions.length === 0 ? (
              <p className="hq-wb-muted" data-testid="pa-decisions-empty">
                暂无 PA 决策。
              </p>
            ) : (
              <ul className="hq-view-list" data-testid="pa-decisions-list">
                {briefState.data.decisions.map((decision) => (
                  <li key={decision.id} data-testid={`pa-decision-${decision.id}`}>
                    {formatUnknown(decision.id)} · goal={formatUnknown(decision.goalId)} · source=
                    {formatUnknown(decision.sourceRef)} · {formatUnknown(decision.summary)}
                  </li>
                ))}
              </ul>
            )}

            {briefState.data.tasks.length === 0 ? (
              <p className="hq-wb-muted" data-testid="pa-tasks-empty">
                暂无 PA 任务。
              </p>
            ) : (
              <div data-testid="pa-tasks-list">
                {briefState.data.tasks.map((task) => (
                  <article
                    key={task.id}
                    className="hq-wb-card"
                    data-testid={`pa-task-${task.id}`}
                  >
                    <h4 className="hq-wb-card-title">{formatUnknown(task.id)}</h4>
                    <dl className="hq-wb-kv">
                      <div data-testid={`pa-task-${task.id}-title`}>
                        <dt>标题</dt>
                        <dd>{formatUnknown(task.title)}</dd>
                      </div>
                      <div data-testid={`pa-task-${task.id}-goal`}>
                        <dt>goalId</dt>
                        <dd>{formatUnknown(task.goalId)}</dd>
                      </div>
                      <div data-testid={`pa-task-${task.id}-owner`}>
                        <dt>owner</dt>
                        <dd>{formatUnknown(task.owner)}</dd>
                      </div>
                      <div data-testid={`pa-task-${task.id}-status`}>
                        <dt>status</dt>
                        <dd>{formatUnknown(task.status)}</dd>
                      </div>
                      <div data-testid={`pa-task-${task.id}-version`}>
                        <dt>version</dt>
                        <dd>{formatUnknown(task.version)}</dd>
                      </div>
                      <div data-testid={`pa-task-${task.id}-observed-at`}>
                        <dt>observedAt</dt>
                        <dd>{formatUnknown(task.observedAt)}</dd>
                      </div>
                      <div data-testid={`pa-task-${task.id}-exception`}>
                        <dt>exception</dt>
                        <dd>{formatUnknown(task.exception)}</dd>
                      </div>
                      <div data-testid={`pa-task-${task.id}-waiting-for`}>
                        <dt>waitingFor</dt>
                        <dd>{formatUnknownList(task.waitingFor)}</dd>
                      </div>
                      <div data-testid={`pa-task-${task.id}-depends-on`}>
                        <dt>dependsOn</dt>
                        <dd>{formatUnknownList(task.dependsOn)}</dd>
                      </div>
                      <div data-testid={`pa-task-${task.id}-lease-state`}>
                        <dt>租约 state</dt>
                        <dd>{formatUnknown(task.lease.state)}</dd>
                      </div>
                      <div data-testid={`pa-task-${task.id}-lease-epoch`}>
                        <dt>租约 epoch</dt>
                        <dd>{formatUnknown(task.lease.epoch)}</dd>
                      </div>
                      <div data-testid={`pa-task-${task.id}-lease-holder`}>
                        <dt>租约 holder</dt>
                        <dd>{formatUnknown(task.lease.holder)}</dd>
                      </div>
                      <div data-testid={`pa-task-${task.id}-lease-expires-at`}>
                        <dt>租约 expiresAt</dt>
                        <dd>{formatUnknown(task.lease.expiresAt)}</dd>
                      </div>
                      <div data-testid={`pa-task-${task.id}-lease-truncated`}>
                        <dt>租约 truncated</dt>
                        <dd>{formatBooleanUnknown(task.lease.truncated)}</dd>
                      </div>
                    </dl>
                  </article>
                ))}
              </div>
            )}
          </>
        ) : (
          <StatePanel testId="pa-brief-state" state={briefState} onRetry={onRetryBrief} />
        )}
      </section>
    </div>
  );
}

function PaSyncStatusCard({
  state,
  onRetry,
}: {
  readonly state: ViewState<PaSyncStatusDto>;
  readonly onRetry?: () => void;
}) {
  const snapshot = state.status === "ok" ? readSyncSnapshot(state.data) : null;
  return (
    <section className="hq-wb-card" data-testid="pa-sync-card">
      <h3 className="hq-wb-card-title">PA 同步与对账状态</h3>
      <p className="hq-wb-muted" data-testid="pa-sync-source-note">
        只读派生自 PA CLI brief 与最新 history 窗口；不含写命令、daemon 启动或 HTTP
        探测，PA CLI 未提供 daemon health 端点。
      </p>
      {snapshot !== null ? (
        <>
          <dl className="hq-wb-kv" data-testid="pa-sync-summary">
            <div>
              <dt>sequence</dt>
              <dd>{formatUnknown(snapshot.sequence)}</dd>
            </div>
            <div>
              <dt>history after</dt>
              <dd>{formatUnknown(snapshot.historyAfterSeq)}</dd>
            </div>
            <div>
              <dt>history 窗口完整</dt>
              <dd>{formatBooleanUnknown(snapshot.historyWindowComplete)}</dd>
            </div>
            <div>
              <dt>history 条目数</dt>
              <dd>{formatUnknown(snapshot.historyEntryCount)}</dd>
            </div>
            <div>
              <dt>brief 相对 history 过期</dt>
              <dd>{formatBooleanUnknown(snapshot.briefStale)}</dd>
            </div>
            <div>
              <dt>完整性缺口</dt>
              <dd data-testid="pa-sync-gaps">
                {snapshot.gaps.length === 0
                  ? "无"
                  : snapshot.gaps.map((gap) => describeSyncGap(gap)).join("；")}
              </dd>
            </div>
          </dl>

          <dl className="hq-wb-kv" data-testid="pa-sync-counts">
            <div>
              <dt>已对账 reconciled</dt>
              <dd>{formatUnknown(snapshot.counts.reconciled)}</dd>
            </div>
            <div>
              <dt>待对账 pending</dt>
              <dd>{formatUnknown(snapshot.counts.pending)}</dd>
            </div>
            <div>
              <dt>unknown</dt>
              <dd>{formatUnknown(snapshot.counts.unknown)}</dd>
            </div>
            <div>
              <dt>终态 failed（失败或已取消，按 status 区分）</dt>
              <dd>{formatUnknown(snapshot.counts.failed)}</dd>
            </div>
          </dl>

          {snapshot.tasks.length === 0 ? (
            <p className="hq-wb-muted" data-testid="pa-sync-tasks-empty">
              暂无 PA 同步任务。
            </p>
          ) : (
            <div data-testid="pa-sync-tasks">
              {snapshot.tasks.map((task, index) => (
                <article
                  key={`${task.taskId}-${index}`}
                  className="hq-wb-card"
                  data-testid={`pa-sync-task-${task.taskId}`}
                >
                  <h4 className="hq-wb-card-title">{formatUnknown(task.taskId)}</h4>
                  <dl className="hq-wb-kv">
                    <div>
                      <dt>标题</dt>
                      <dd>{formatUnknown(task.title)}</dd>
                    </div>
                    <div data-testid={`pa-sync-task-${task.taskId}-reconciliation`}>
                      <dt>对账状态</dt>
                      <dd>
                        {task.reconciliation}（{reconciliationLabel(task.reconciliation, task.status)}）
                      </dd>
                    </div>
                    <div>
                      <dt>对账原因</dt>
                      <dd>{formatUnknown(task.reconciliationReason)}</dd>
                    </div>
                    <div data-testid={`pa-sync-task-${task.taskId}-status`}>
                      <dt>status</dt>
                      <dd>{formatSyncTaskStatus(task.status)}</dd>
                    </div>
                    <div>
                      <dt>委托系统</dt>
                      <dd>{formatUnknown(task.delegationSystem)}</dd>
                    </div>
                    <div>
                      <dt>委托作用域</dt>
                      <dd>
                        {task.delegationFactoryId === null &&
                        task.delegationProjectId === null
                          ? "unknown"
                          : `${formatUnknown(task.delegationFactoryId)} / ${formatUnknown(task.delegationProjectId)}`}
                      </dd>
                    </div>
                    <div>
                      <dt>exception</dt>
                      <dd>{formatUnknown(task.exception)}</dd>
                    </div>
                    <div>
                      <dt>observedAt</dt>
                      <dd>{formatUnknown(task.observedAt)}</dd>
                    </div>
                    <div>
                      <dt>waitingFor</dt>
                      <dd>{formatUnknownList(task.waitingFor)}</dd>
                    </div>
                    <div data-testid={`pa-sync-task-${task.taskId}-lease`}>
                      <dt>租约 state</dt>
                      <dd>{task.leaseState}</dd>
                    </div>
                    <div>
                      <dt>租约 epoch</dt>
                      <dd>{formatUnknown(task.leaseEpoch)}</dd>
                    </div>
                    <div>
                      <dt>租约 holder</dt>
                      <dd>{formatUnknown(task.leaseHolder)}</dd>
                    </div>
                    <div>
                      <dt>租约 expiresAt</dt>
                      <dd>{formatUnknown(task.leaseExpiresAt)}</dd>
                    </div>
                    <div>
                      <dt>租约 truncated</dt>
                      <dd>{formatBooleanUnknown(task.leaseTruncated)}</dd>
                    </div>
                    <div>
                      <dt>最近 history seq</dt>
                      <dd>{formatUnknown(task.latestHistorySeq)}</dd>
                    </div>
                  </dl>
                </article>
              ))}
            </div>
          )}

          {snapshot.records.length === 0 ? (
            <p className="hq-wb-muted" data-testid="pa-sync-records-empty">
              最近窗口内暂无对账相关历史记录。
            </p>
          ) : (
            <ul className="hq-view-list" data-testid="pa-sync-records">
              {snapshot.records.map((record, index) => (
                <li
                  key={`${record.seq ?? "unknown"}-${index}`}
                  data-testid={`pa-sync-record-${record.seq ?? "unknown"}`}
                >
                  #{formatUnknown(record.seq)} · {formatUnknown(record.action)} ·{" "}
                  {formatUnknown(record.taskId)} · {formatUnknown(record.kind)} ·{" "}
                  {formatUnknown(record.at)}
                </li>
              ))}
            </ul>
          )}
        </>
      ) : (
        <StatePanel testId="pa-sync-state" state={state} onRetry={onRetry} />
      )}
    </section>
  );
}

export default function PaReconciliationSection() {
  const host = useHostConnection();
  const briefQuery = usePaBriefQuery(host.connected);
  const projectsQuery = usePaProjectsQuery(host.connected);
  const syncStatusQuery = usePaSyncStatusQuery(host.connected);
  const adjustmentExecutionQuery = usePaAdjustmentExecutionQuery(host.connected);
  const briefState = gateOnHost(host.state, briefQuery);
  const projectsState = gateOnHost(host.state, projectsQuery);
  const syncStatusState = gateOnHost(host.state, syncStatusQuery);
  const adjustmentExecutionState = gateOnHost(host.state, adjustmentExecutionQuery);

  return (
    <PaReconciliationView
      briefState={briefState}
      projectsState={projectsState}
      syncStatusState={syncStatusState}
      adjustmentExecutionState={adjustmentExecutionState}
      onRetryBrief={() => void briefQuery.refetch()}
      onRetryProjects={() => void projectsQuery.refetch()}
      onRetrySyncStatus={() => void syncStatusQuery.refetch()}
      onRetryAdjustmentExecution={() => void adjustmentExecutionQuery.refetch()}
      goalPanels={<PaGoalPanels hostState={host.state} enabled={host.connected} />}
    />
  );
}
