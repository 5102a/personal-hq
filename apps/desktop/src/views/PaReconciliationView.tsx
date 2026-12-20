import { StatePanel } from "../components/StatePanel";
import type { PaBriefDto, PaProjectsDto } from "../ipc";
import { gateOnHost, type ViewState } from "./data/state";
import { formatBooleanUnknown, formatUnknown, formatUnknownList } from "./format";
import { useHostConnection, usePaBriefQuery, usePaProjectsQuery } from "./hooks/useRegisteredSources";

export interface PaReconciliationViewProps {
  readonly briefState: ViewState<PaBriefDto>;
  readonly projectsState: ViewState<PaProjectsDto>;
  readonly onRetryBrief?: () => void;
  readonly onRetryProjects?: () => void;
}

export function PaReconciliationView({
  briefState,
  projectsState,
  onRetryBrief,
  onRetryProjects,
}: PaReconciliationViewProps) {
  return (
    <div className="hq-view" data-testid="pa-reconciliation-view">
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

export default function PaReconciliationSection() {
  const host = useHostConnection();
  const briefQuery = usePaBriefQuery(host.connected);
  const projectsQuery = usePaProjectsQuery(host.connected);
  const briefState = gateOnHost(host.state, briefQuery);
  const projectsState = gateOnHost(host.state, projectsQuery);

  return (
    <PaReconciliationView
      briefState={briefState}
      projectsState={projectsState}
      onRetryBrief={() => void briefQuery.refetch()}
      onRetryProjects={() => void projectsQuery.refetch()}
    />
  );
}
