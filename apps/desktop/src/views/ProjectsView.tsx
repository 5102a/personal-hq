import { StatePanel } from "../components/StatePanel";
import type {
  CheckpointStagesDto,
  CheckpointsResponseDto,
  FlowRunsResponseDto,
  FlowsResponseDto,
  PaOperatingViewDto,
  PaOutcomeProgressDto,
  PaProjectsDto,
} from "../ipc";
import type { ScopeSelector } from "../store/queryKeys";
import { useWorkbenchStore } from "../store/workbenchStore";
import { gateOnHost, type ViewState } from "./data/state";
import type { PipelineSummary } from "./data/types";
import { formatUnknown, formatUnknownList } from "./format";
import { useSelectedScope } from "./hooks/useSelectedScope";
import {
  useHostConnection,
  usePaOperatingViewQuery,
  usePaOutcomeProgressQuery,
  usePaProjectsQuery,
} from "./hooks/useRegisteredSources";
import { OperatingTreeCard } from "./OperatingPanels";
import { OutcomeProgressCard } from "./OutcomeProgressView";
import {
  useCheckpointsViewState,
  useFlowRunsViewState,
  useFlowsViewState,
} from "./hooks/useSfReadonly";
import { usePipelinesViewState } from "./hooks/useViewData";

export interface ProjectsViewProps {
  readonly projectsState: ViewState<PaProjectsDto>;
  readonly selectedScope: ScopeSelector | null;
  readonly onSelectProject: (factoryId: string, projectId: string) => void;
  readonly pipelinesState: ViewState<readonly PipelineSummary[]>;
  readonly onRetryProjects?: () => void;
  readonly onRetryPipelines?: () => void;
  readonly flowsState?: ViewState<FlowsResponseDto>;
  readonly flowRunsState?: ViewState<FlowRunsResponseDto>;
  readonly checkpointsState?: ViewState<CheckpointsResponseDto>;
  readonly onRetryFlows?: () => void;
  readonly onRetryFlowRuns?: () => void;
  readonly onRetryCheckpoints?: () => void;
  readonly operatingState?: ViewState<PaOperatingViewDto>;
  readonly onRetryOperating?: () => void;
  readonly outcomeState?: ViewState<PaOutcomeProgressDto>;
  readonly onRetryOutcome?: () => void;
}

function CheckpointStageCell({
  stage,
  view,
}: {
  readonly stage: keyof CheckpointStagesDto;
  readonly view: CheckpointStagesDto[keyof CheckpointStagesDto];
}) {
  if (view === null) {
    return (
      <span data-testid={`checkpoint-stage-${stage}-unknown`}>
        unknown（未请求或省略）
      </span>
    );
  }
  return (
    <span data-testid={`checkpoint-stage-${stage}`}>
      status={formatUnknown(view.status)} · summary={formatUnknown(view.summary)} ·
      requestId={formatUnknown(view.requestId)}
    </span>
  );
}

export function ProjectsView({
  projectsState,
  selectedScope,
  onSelectProject,
  pipelinesState,
  onRetryProjects,
  onRetryPipelines,
  flowsState,
  flowRunsState,
  checkpointsState,
  onRetryFlows,
  onRetryFlowRuns,
  onRetryCheckpoints,
  operatingState,
  onRetryOperating,
  outcomeState,
  onRetryOutcome,
}: ProjectsViewProps) {
  return (
    <div className="hq-view" data-testid="projects-view">
      {operatingState !== undefined && (
        <OperatingTreeCard state={operatingState} onRetry={onRetryOperating} />
      )}
      {outcomeState !== undefined && (
        <OutcomeProgressCard
          state={outcomeState}
          onRetry={onRetryOutcome}
          testId="projects-outcome-progress"
        />
      )}
      <section className="hq-wb-card" data-testid="projects-catalog-card">
        <h3 className="hq-wb-card-title">项目列表</h3>
        {projectsState.status === "ok" ? (
          projectsState.data.projects.length === 0 ? (
            <p className="hq-wb-muted" data-testid="projects-empty">
              项目目录为空。
            </p>
          ) : (
            <ul className="hq-view-list" data-testid="projects-list">
              {projectsState.data.projects.map((project) => {
                const selected =
                  selectedScope?.factoryId === project.factoryId &&
                  selectedScope?.projectId === project.id;
                return (
                  <li key={`${project.factoryId}/${project.id}`}>
                    <button
                      type="button"
                      className={`hq-wb-btn${selected ? " is-active" : ""}`}
                      aria-pressed={selected}
                      data-testid={`project-option-${project.factoryId}-${project.id}`}
                      onClick={() => onSelectProject(project.factoryId, project.id)}
                    >
                      {project.id} · {project.factoryId}
                    </button>
                    <span
                      className="hq-wb-muted"
                      data-testid={`project-meta-${project.factoryId}-${project.id}`}
                    >
                      riskLevel={formatUnknown(project.riskLevel)} · baseSha=
                      {formatUnknown(project.baseSha)} · checks=
                      {project.checks.length === 0 ? "无" : project.checks.join(", ")}
                    </span>
                  </li>
                );
              })}
            </ul>
          )
        ) : (
          <StatePanel testId="projects-state" state={projectsState} onRetry={onRetryProjects} />
        )}
      </section>

      <section className="hq-wb-card" data-testid="pipelines-card">
        <h3 className="hq-wb-card-title">流水线状态摘要</h3>
        <p className="hq-wb-muted" data-testid="pipelines-scope">
          当前项目作用域：
          {selectedScope === null
            ? "未选择项目（全局）"
            : `${selectedScope.factoryId}/${selectedScope.projectId}`}
        </p>
        {pipelinesState.status === "ok" ? (
          pipelinesState.data.length === 0 ? (
            <p className="hq-wb-muted" data-testid="pipelines-empty">
              该项目暂无流水线记录。
            </p>
          ) : (
            <table className="hq-view-table" data-testid="pipelines-table">
              <thead>
                <tr>
                  <th>id</th>
                  <th>name</th>
                  <th>stage</th>
                  <th>status</th>
                  <th>updatedAt</th>
                </tr>
              </thead>
              <tbody>
                {pipelinesState.data.map((pipeline) => (
                  <tr key={pipeline.id} data-testid={`pipeline-row-${pipeline.id}`}>
                    <td>{formatUnknown(pipeline.id)}</td>
                    <td>{formatUnknown(pipeline.name)}</td>
                    <td>{formatUnknown(pipeline.stage)}</td>
                    <td>{formatUnknown(pipeline.status)}</td>
                    <td>{formatUnknown(pipeline.updatedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        ) : (
          <StatePanel testId="pipelines-state" state={pipelinesState} onRetry={onRetryPipelines} />
        )}
      </section>

      {flowsState !== undefined && (
        <section className="hq-wb-card" data-testid="flows-card">
          <h3 className="hq-wb-card-title">组合流水线定义（flows）</h3>
          {flowsState.status === "ok" ? (
            <table className="hq-view-table" data-testid="flows-table">
              <thead>
                <tr>
                  <th>ref</th>
                  <th>id</th>
                  <th>revision</th>
                  <th>level</th>
                  <th>nodes</th>
                  <th>referencedBy</th>
                </tr>
              </thead>
              <tbody>
                {flowsState.data.flows.map((flow, index) => (
                  <tr
                    key={`${flow.refId ?? flow.id ?? "flow"}-${index}`}
                    data-testid="flow-row"
                    data-ref={flow.refId ?? ""}
                  >
                    <td>{formatUnknown(flow.refId)}</td>
                    <td>{formatUnknown(flow.id)}</td>
                    <td>{formatUnknown(flow.revision)}</td>
                    <td>{formatUnknown(flow.level)}</td>
                    <td>{formatUnknown(flow.nodeCount)}</td>
                    <td>{formatUnknownList(flow.referencedBy)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <StatePanel testId="flows-state" state={flowsState} onRetry={onRetryFlows} />
          )}
        </section>
      )}

      {flowRunsState !== undefined && (
        <section className="hq-wb-card" data-testid="flow-runs-card">
          <h3 className="hq-wb-card-title">流水线运行摘要（flow-runs）</h3>
          {flowRunsState.status === "ok" ? (
            <ul className="hq-view-list" data-testid="flow-runs-list">
              {flowRunsState.data.runs.map((run, index) => (
                <li
                  key={`${run.rootRunId ?? "run"}-${index}`}
                  data-testid="flow-run-row"
                  data-run-id={run.rootRunId ?? ""}
                >
                  <strong>rootRunId={formatUnknown(run.rootRunId)}</strong>{" "}
                  <span>status={formatUnknown(run.status)}</span> ·{" "}
                  <span>goal={formatUnknown(run.goal)}</span> ·{" "}
                  <span>requirementId={formatUnknown(run.requirementId)}</span> ·{" "}
                  <span>updatedAt={formatUnknown(run.updatedAt)}</span> ·{" "}
                  <span>riskLevel={formatUnknown(run.riskLevel)}</span> ·{" "}
                  <span>
                    outcomes(local/delivery/live)=
                    {formatUnknown(run.outcomes.local)}/{formatUnknown(run.outcomes.delivery)}/
                    {formatUnknown(run.outcomes.live)}
                  </span>
                  <ul data-testid="flow-run-nodes">
                    {run.nodes.length === 0 ? (
                      <li data-testid="flow-run-nodes-empty">nodes=unknown（未报告节点）</li>
                    ) : (
                      run.nodes.map((node, nodeIndex) => (
                        <li
                          key={`${node.nodePath ?? "node"}-${nodeIndex}`}
                          data-testid="flow-run-node-row"
                        >
                          nodePath={formatUnknown(node.nodePath)} · status=
                          {formatUnknown(node.status)} · attempts={node.attemptCount} · lastAttempt=
                          {formatUnknown(node.lastAttemptStatus)} · issue=
                          {formatUnknown(node.issue?.code ?? null)} · validity=
                          {formatUnknown(node.validity)} · skipReason=
                          {formatUnknown(node.skipReason)}
                        </li>
                      ))
                    )}
                  </ul>
                </li>
              ))}
            </ul>
          ) : (
            <StatePanel testId="flow-runs-state" state={flowRunsState} onRetry={onRetryFlowRuns} />
          )}
        </section>
      )}

      {checkpointsState !== undefined && (
        <section className="hq-wb-card" data-testid="checkpoints-card">
          <h3 className="hq-wb-card-title">门禁检查点（checkpoints）</h3>
          {checkpointsState.status === "ok" ? (
            <table className="hq-view-table" data-testid="checkpoints-table">
              <thead>
                <tr>
                  <th>requirement</th>
                  <th>cycle</th>
                  <th>development</th>
                  <th>merge</th>
                  <th>release</th>
                </tr>
              </thead>
              <tbody>
                {checkpointsState.data.checkpoints.map((checkpoint, index) => (
                  <tr
                    key={`${checkpoint.requirementId ?? "cp"}-${checkpoint.cycleId ?? index}`}
                    data-testid="checkpoint-row"
                  >
                    <td>
                      requirementId={formatUnknown(checkpoint.requirementId)} · cycleId=
                      {formatUnknown(checkpoint.cycleId)} · revision=
                      {formatUnknown(checkpoint.revision)}
                    </td>
                    <td>
                      interventions={formatUnknown(checkpoint.interventionCount)} · additional=
                      {formatUnknown(checkpoint.additionalInterventions)}
                    </td>
                    {(["development", "merge", "release"] as const).map((stage) => (
                      <td key={stage} data-stage={stage}>
                        <CheckpointStageCell stage={stage} view={checkpoint.stages[stage]} />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <StatePanel testId="checkpoints-state" state={checkpointsState} onRetry={onRetryCheckpoints} />
          )}
        </section>
      )}

    </div>
  );
}

export default function ProjectsSection() {
  const host = useHostConnection();
  const projectsQuery = usePaProjectsQuery(host.connected);
  const operatingQuery = usePaOperatingViewQuery(host.connected);
  const outcomeQuery = usePaOutcomeProgressQuery(host.connected);
  const scope = useSelectedScope();
  const selectProject = useWorkbenchStore((state) => state.selectProject);
  const pipelines = usePipelinesViewState(scope);
  const flows = useFlowsViewState(scope);
  const flowRuns = useFlowRunsViewState(scope);
  const checkpoints = useCheckpointsViewState(scope);
  const projectsState = gateOnHost(host.state, projectsQuery);
  const operatingState = gateOnHost(host.state, operatingQuery);
  const outcomeState = gateOnHost(host.state, outcomeQuery);

  return (
    <ProjectsView
      projectsState={projectsState}
      selectedScope={scope}
      onSelectProject={selectProject}
      pipelinesState={pipelines.state}
      onRetryProjects={() => void projectsQuery.refetch()}
      onRetryPipelines={pipelines.retry}
      flowsState={flows.state}
      onRetryFlows={flows.retry}
      flowRunsState={flowRuns.state}
      onRetryFlowRuns={flowRuns.retry}
      checkpointsState={checkpoints.state}
      onRetryCheckpoints={checkpoints.retry}
      operatingState={operatingState}
      onRetryOperating={() => void operatingQuery.refetch()}
      outcomeState={outcomeState}
      onRetryOutcome={() => void outcomeQuery.refetch()}
    />
  );
}
