import { useState } from "react";
import { StatePanel } from "../components/StatePanel";
import type {
  PaOperatingAnswerStatusDto,
  PaOperatingExceptionDto,
  PaOperatingHomeDto,
  PaOperatingOriginDto,
  PaOperatingSourceSnapshotDto,
  PaOperatingTreeDto,
  PaOperatingTreeTaskDto,
  PaOperatingViewDto,
} from "../ipc";
import type { ViewState } from "./data/state";
import { formatUnknown } from "./format";

function originLabel(origin: "synthetic" | "real" | "unknown" | PaOperatingOriginDto): string {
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

function answerStatusLabel(status: PaOperatingAnswerStatusDto): string {
  switch (status) {
    case "known":
      return "已核对（known）";
    case "stale":
      return "陈旧（stale）";
    default:
      return "待核对（unknown）";
  }
}

function SourceChips({
  sources,
  onSelect,
}: {
  readonly sources: readonly PaOperatingSourceSnapshotDto[];
  readonly onSelect: (sourceId: string) => void;
}) {
  if (sources.length === 0) {
    return <span className="hq-wb-muted">无来源引用</span>;
  }
  return (
    <span className="hq-wb-muted">
      {sources.map((source) => (
        <button
          key={source.id}
          type="button"
          className="hq-wb-btn"
          data-testid={`operating-source-link-${source.id}`}
          onClick={() => onSelect(source.id)}
        >
          {source.id}
          {source.found ? "" : "（未找到）"} · {source.state} · 来源：
          {originLabel(source.origin)}
          {source.state !== "fresh" ? ` · 上次核对 ${formatUnknown(source.lastCheckedAt)}` : ""}
        </button>
      ))}
    </span>
  );
}

function AnswerBadge({ status }: { readonly status: PaOperatingAnswerStatusDto }) {
  return (
    <span className="hq-wb-muted" data-testid={`operating-answer-status-${status}`}>
      {answerStatusLabel(status)}
    </span>
  );
}

export function OperatingHomeCard({
  state,
  onRetry,
}: {
  readonly state: ViewState<PaOperatingViewDto>;
  readonly onRetry?: () => void;
}) {
  const [selectedSourceId, setSelectedSourceId] = useState<string | null>(null);
  if (state.status !== "ok") {
    return (
      <section className="hq-wb-card" data-testid="overview-operating-home">
        <h3 className="hq-wb-card-title">经营首页（B1）</h3>
        <StatePanel testId="operating-home-state" state={state} onRetry={onRetry} />
      </section>
    );
  }
  const home: PaOperatingHomeDto = state.data.home;
  const allSources = [
    ...home.currentGoal.sources,
    ...home.focusDelivery.sources,
    ...home.progressEvidence.sources,
    ...home.blocker.sources,
    ...home.nextStep.sources,
    ...home.owner.sources,
    ...home.pendingDecision.sources,
    ...home.staleSources,
  ];
  const selectedSource =
    selectedSourceId === null
      ? null
      : allSources.find((source) => source.id === selectedSourceId) ?? null;

  const goalUnknown = home.currentGoal.status === "unknown";
  const focusUnknown = home.focusDelivery.status === "unknown";
  const progressUnknown = home.progressEvidence.status === "unknown";
  const blockerUnknown = home.blocker.status === "unknown";
  const nextStepUnknown = home.nextStep.status === "unknown";
  const ownerUnknown = home.owner.status === "unknown";
  const decisionUnknown = home.pendingDecision.status === "unknown";

  return (
    <section className="hq-wb-card" data-testid="overview-operating-home">
      <h3 className="hq-wb-card-title">经营首页（B1）</h3>
      <p className="hq-wb-muted" data-testid="operating-home-origin">
        数据来源：{originLabel(home.origin)}
      </p>

      <dl className="hq-wb-kv" data-testid="operating-home-answers">
        <div data-testid="operating-home-current-goal">
          <dt>当前目标</dt>
          <dd data-testid="operating-home-current-goal-value">
            {goalUnknown ? "unknown（待核对）" : formatUnknown(home.currentGoal.title)}
            {" · "}
            <AnswerBadge status={home.currentGoal.status} />
          </dd>
          <dd className="hq-wb-muted">
            goalId={formatUnknown(home.currentGoal.goalId)} · owner=
            {formatUnknown(home.currentGoal.owner)} ·{" "}
            <SourceChips sources={home.currentGoal.sources} onSelect={setSelectedSourceId} />
          </dd>
        </div>

        <div data-testid="operating-home-focus-delivery">
          <dt>重点交付</dt>
          <dd data-testid="operating-home-focus-delivery-value">
            {focusUnknown ? "unknown（待核对）" : formatUnknown(home.focusDelivery.title)}
            {" · "}
            <AnswerBadge status={home.focusDelivery.status} />
          </dd>
          <dd className="hq-wb-muted">
            focusId={formatUnknown(home.focusDelivery.focusId)} · taskId=
            {formatUnknown(home.focusDelivery.taskId)} · owner=
            {formatUnknown(home.focusDelivery.owner)} ·{" "}
            <SourceChips sources={home.focusDelivery.sources} onSelect={setSelectedSourceId} />
          </dd>
        </div>

        <div data-testid="operating-home-progress">
          <dt>进展证据</dt>
          <dd data-testid="operating-home-progress-value">
            {progressUnknown ? (
              "unknown（待核对）"
            ) : home.progressEvidence.items.length === 0 ? (
              "无进展证据"
            ) : (
              <ul className="hq-view-list" data-testid="operating-home-progress-items">
                {home.progressEvidence.items.map((item, index) => (
                  <li key={`${index}:${item}`}>{item}</li>
                ))}
              </ul>
            )}
            {" · "}
            <AnswerBadge status={home.progressEvidence.status} />
          </dd>
          <dd className="hq-wb-muted">
            <SourceChips sources={home.progressEvidence.sources} onSelect={setSelectedSourceId} />
          </dd>
        </div>

        <div data-testid="operating-home-blocker">
          <dt>阻塞</dt>
          <dd data-testid="operating-home-blocker-value">
            {blockerUnknown
              ? "unknown（待核对）"
              : `${formatUnknown(home.blocker.title)}（blocks=${formatUnknown(home.blocker.blocks)}，owner=${formatUnknown(home.blocker.owner)}）`}
            {" · "}
            <AnswerBadge status={home.blocker.status} />
          </dd>
          <dd className="hq-wb-muted">
            <SourceChips sources={home.blocker.sources} onSelect={setSelectedSourceId} />
          </dd>
        </div>

        <div data-testid="operating-home-next-step">
          <dt>下一步</dt>
          <dd data-testid="operating-home-next-step-value">
            {nextStepUnknown ? "unknown（待核对）" : formatUnknown(home.nextStep.text)}
            {" · "}
            <AnswerBadge status={home.nextStep.status} />
          </dd>
          <dd className="hq-wb-muted">
            <SourceChips sources={home.nextStep.sources} onSelect={setSelectedSourceId} />
          </dd>
        </div>

        <div data-testid="operating-home-owner">
          <dt>负责人</dt>
          <dd data-testid="operating-home-owner-value">
            {ownerUnknown || home.owner.owners.length === 0 ? (
              "unknown（待核对）"
            ) : (
              <ul className="hq-view-list" data-testid="operating-home-owners">
                {home.owner.owners.map((entry) => (
                  <li key={entry.owner} data-testid={`operating-owner-${entry.owner}`}>
                    {entry.owner}（{entry.roles.join(" / ")}）
                  </li>
                ))}
              </ul>
            )}
            {" · "}
            <AnswerBadge status={home.owner.status} />
          </dd>
          <dd className="hq-wb-muted">
            <SourceChips sources={home.owner.sources} onSelect={setSelectedSourceId} />
          </dd>
        </div>

        <div data-testid="operating-home-pending-decision">
          <dt>待决定事项</dt>
          <dd data-testid="operating-home-pending-decision-value">
            {decisionUnknown ? "unknown（待核对）" : formatUnknown(home.pendingDecision.title)}
            {" · "}
            <AnswerBadge status={home.pendingDecision.status} />
          </dd>
          <dd className="hq-wb-muted">
            {home.pendingDecision.sourceRef !== null && (
              <button
                type="button"
                className="hq-wb-btn"
                data-testid="operating-decision-source-link"
                onClick={() =>
                  home.pendingDecision.sourceRef !== null &&
                  setSelectedSourceId(home.pendingDecision.sourceRef)
                }
              >
                sourceRef={home.pendingDecision.sourceRef}
              </button>
            )}{" "}
            <SourceChips sources={home.pendingDecision.sources} onSelect={setSelectedSourceId} />
          </dd>
        </div>
      </dl>

      {selectedSource !== null && (
        <div className="hq-wb-muted" data-testid="operating-source-detail">
          <h4 className="hq-wb-card-title">来源详情：{selectedSource.id}</h4>
          <p>
            label={formatUnknown(selectedSource.label)} · kind={formatUnknown(selectedSource.kind)} ·
            locator={formatUnknown(selectedSource.locator)} · state={selectedSource.state} ·
            lastCheckedAt={formatUnknown(selectedSource.lastCheckedAt)} · 来源：
            {originLabel(selectedSource.origin)} · found=
            {String(selectedSource.found)}
          </p>
        </div>
      )}

      <div data-testid="operating-home-stale-sources">
        <h4 className="hq-wb-card-title">失联 / 过期来源</h4>
        {home.staleSources.length === 0 ? (
          <p className="hq-wb-muted" data-testid="operating-stale-sources-empty">
            当前没有失联或过期来源。
          </p>
        ) : (
          <ul className="hq-view-list" data-testid="operating-stale-sources-list">
            {home.staleSources.map((source) => (
              <li key={source.id} data-testid={`operating-stale-source-${source.id}`}>
                <button
                  type="button"
                  className="hq-wb-btn"
                  data-testid={`operating-stale-source-link-${source.id}`}
                  onClick={() => setSelectedSourceId(source.id)}
                >
                  {source.id}
                </button>
                {" · "}
                {formatUnknown(source.label)} · state={source.state} · 上次核对：
                {formatUnknown(source.lastCheckedAt)} · 来源：{originLabel(source.origin)}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

function TaskNode({ task }: { readonly task: PaOperatingTreeTaskDto }) {
  return (
    <li data-testid={`operating-task-${task.identity}`}>
      <strong>{task.title}</strong>（id={task.id} · identity={task.identity} · owner=
      {formatUnknown(task.owner)} · status={task.status} · 来源：
      {task.synthetic ? "合成夹具（synthetic）" : "真实来源（real）"}）
      {task.artifacts.length > 0 && (
        <ul className="hq-view-list">
          {task.artifacts.map((artifact) => (
            <li key={artifact.id} data-testid={`operating-artifact-${artifact.identity}`}>
              产物 {artifact.id} · kind={artifact.kind} · identity={artifact.identity}
              {artifact.synthetic ? " · 合成夹具" : ""}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function ExceptionItem({ item }: { readonly item: PaOperatingExceptionDto }) {
  return (
    <li data-testid={`operating-exception-${item.kind}-${item.identity}`}>
      <strong>{item.kind}</strong>：{item.message}
      {item.occurrences !== null ? ` · 出现次数=${item.occurrences}` : ""}
      {item.title !== null ? ` · 标题=${item.title}` : ""}
      {item.identities.length > 0 ? ` · 稳定身份=${item.identities.join(", ")}` : ""}
    </li>
  );
}

export function OperatingTreeCard({
  state,
  onRetry,
}: {
  readonly state: ViewState<PaOperatingViewDto>;
  readonly onRetry?: () => void;
}) {
  if (state.status !== "ok") {
    return (
      <section className="hq-wb-card" data-testid="projects-operating-tree">
        <h3 className="hq-wb-card-title">目标树 / 待归属 / 例外清单（B2）</h3>
        <StatePanel testId="operating-tree-state" state={state} onRetry={onRetry} />
      </section>
    );
  }
  const tree: PaOperatingTreeDto = state.data.tree;
  return (
    <section className="hq-wb-card" data-testid="projects-operating-tree">
      <h3 className="hq-wb-card-title">目标树 / 待归属 / 例外清单（B2）</h3>
      <p className="hq-wb-muted" data-testid="operating-tree-origin">
        数据来源：{originLabel(tree.origin)} · 计数：目标 {tree.counts.goals} · 项目{" "}
        {tree.counts.projects} · 关键结果 {tree.counts.keyResults} · 验收项{" "}
        {tree.counts.acceptanceItems} · 任务 {tree.counts.tasks} · 产物{" "}
        {tree.counts.artifacts} · 待归属 {tree.counts.unassigned} · 唯一关联{" "}
        {tree.counts.uniqueAssociations} · 重复引用 {tree.counts.duplicateReferences}
      </p>

      {tree.goals.length === 0 ? (
        <p className="hq-wb-muted" data-testid="operating-tree-empty">
          暂无目标。
        </p>
      ) : (
        <div data-testid="operating-tree-goals">
          {tree.goals.map((goal) => (
            <article key={goal.id} data-testid={`operating-goal-${goal.id}`}>
              <h4 className="hq-wb-card-title">
                {goal.title}（id={goal.id} · owner={formatUnknown(goal.owner)} · priority=
                {goal.priority} · revision={goal.revision}）
              </h4>
              {goal.projects.map((project) => (
                <section
                  key={project.id}
                  data-testid={`operating-project-${project.id}`}
                >
                  <h5 className="hq-wb-card-title">
                    项目 {project.title}（id={project.id} · identity={project.identity} · owner=
                    {formatUnknown(project.owner)} · 来源：
                    {project.synthetic ? "合成夹具（synthetic）" : "真实来源（real）"}）
                  </h5>
                  {project.keyResults.map((keyResult) => (
                    <section
                      key={keyResult.id}
                      data-testid={`operating-key-result-${keyResult.id}`}
                    >
                      <h6>
                        关键结果 {keyResult.title}（id={keyResult.id}
                        {keyResult.synthetic ? " · 合成夹具" : ""}）
                      </h6>
                      <div data-testid={`operating-acceptance-${keyResult.acceptance.id}`}>
                        验收项：{keyResult.acceptance.title}（id={keyResult.acceptance.id}）
                        <ul className="hq-view-list">
                          {keyResult.acceptance.tasks.map((task) => (
                            <TaskNode key={task.identity} task={task} />
                          ))}
                        </ul>
                      </div>
                    </section>
                  ))}
                  {project.unlinkedTasks.length > 0 && (
                    <div data-testid={`operating-project-unlinked-${project.id}`}>
                      项目内未关联关键结果的任务：
                      <ul className="hq-view-list">
                        {project.unlinkedTasks.map((task) => (
                          <TaskNode key={task.identity} task={task} />
                        ))}
                      </ul>
                    </div>
                  )}
                </section>
              ))}
              {goal.unlinkedTasks.length > 0 && (
                <div data-testid={`operating-goal-unlinked-${goal.id}`}>
                  目标内未归属项目的任务：
                  <ul className="hq-view-list">
                    {goal.unlinkedTasks.map((task) => (
                      <TaskNode key={task.identity} task={task} />
                    ))}
                  </ul>
                </div>
              )}
            </article>
          ))}
        </div>
      )}

      <div data-testid="operating-unassigned">
        <h4 className="hq-wb-card-title">待归属清单（{tree.unassignedTasks.length}）</h4>
        {tree.unassignedTasks.length === 0 ? (
          <p className="hq-wb-muted" data-testid="operating-unassigned-empty">
            无待归属任务。
          </p>
        ) : (
          <ul className="hq-view-list" data-testid="operating-unassigned-list">
            {tree.unassignedTasks.map((task) => (
              <li key={task.identity} data-testid={`operating-unassigned-${task.id}`}>
                {task.title}（id={task.id} · identity={task.identity} · reason={task.reason} ·
                owner={formatUnknown(task.owner)}）
              </li>
            ))}
          </ul>
        )}
      </div>

      <div data-testid="operating-exceptions">
        <h4 className="hq-wb-card-title">例外清单（{tree.exceptions.length}）</h4>
        <p className="hq-wb-muted" data-testid="operating-associations">
          唯一关联策略：{tree.associations.strategy} · 唯一关联{" "}
          {tree.associations.unique.length} 条 · 重复引用{" "}
          {tree.associations.duplicateReferences} 次
        </p>
        {tree.exceptions.length === 0 ? (
          <p className="hq-wb-muted" data-testid="operating-exceptions-empty">
            无例外。
          </p>
        ) : (
          <ul className="hq-view-list" data-testid="operating-exceptions-list">
            {tree.exceptions.map((item) => (
              <ExceptionItem key={`${item.kind}:${item.identity}`} item={item} />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
