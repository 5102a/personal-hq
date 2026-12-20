import { StatePanel } from "../components/StatePanel";
import type { PaProjectsDto } from "../ipc";
import type { ScopeSelector } from "../store/queryKeys";
import { useWorkbenchStore } from "../store/workbenchStore";
import { gateOnHost, type ViewState } from "./data/state";
import type { PipelineSummary } from "./data/types";
import { formatUnknown } from "./format";
import { useSelectedScope } from "./hooks/useSelectedScope";
import { useHostConnection, usePaProjectsQuery } from "./hooks/useRegisteredSources";
import { usePipelinesViewState } from "./hooks/useViewData";

export interface ProjectsViewProps {
  readonly projectsState: ViewState<PaProjectsDto>;
  readonly selectedScope: ScopeSelector | null;
  readonly onSelectProject: (factoryId: string, projectId: string) => void;
  readonly pipelinesState: ViewState<readonly PipelineSummary[]>;
  readonly onRetryProjects?: () => void;
  readonly onRetryPipelines?: () => void;
}

export function ProjectsView({
  projectsState,
  selectedScope,
  onSelectProject,
  pipelinesState,
  onRetryProjects,
  onRetryPipelines,
}: ProjectsViewProps) {
  return (
    <div className="hq-view" data-testid="projects-view">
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
    </div>
  );
}

export default function ProjectsSection() {
  const host = useHostConnection();
  const projectsQuery = usePaProjectsQuery(host.connected);
  const scope = useSelectedScope();
  const selectProject = useWorkbenchStore((state) => state.selectProject);
  const pipelines = usePipelinesViewState(scope);
  const projectsState = gateOnHost(host.state, projectsQuery);

  return (
    <ProjectsView
      projectsState={projectsState}
      selectedScope={scope}
      onSelectProject={selectProject}
      pipelinesState={pipelines.state}
      onRetryProjects={() => void projectsQuery.refetch()}
      onRetryPipelines={pipelines.retry}
    />
  );
}
