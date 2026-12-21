import type { GoalRevision } from "./goal-adjustments.ts";

export type BusinessOrigin = "synthetic" | "real" | "mixed" | "unknown";
export type BusinessSourceState = "fresh" | "stale" | "unreachable";
export type BusinessSourceSnapshotState = BusinessSourceState | "unknown";
export type BusinessAnswerStatus = "known" | "stale" | "unknown";

export type BusinessDecision = {
  id: string;
  goalId: string;
  sourceRef: string;
  summary: string;
  synthetic?: boolean;
};

export type BusinessTask = {
  id: string;
  goalId: string | null;
  title: string;
  owner: string;
  dependsOn: string[];
  version: number;
  status: string;
  delegation?: unknown;
  evidence: unknown[];
  exception?: string;
  observedAt?: string;
  projectId?: string;
  keyResultId?: string;
  artifactRefs?: string[];
  synthetic?: boolean;
};

export type BusinessProject = {
  id: string;
  goalId: string;
  title: string;
  owner: string;
  synthetic: boolean;
};

export type BusinessKeyResult = {
  id: string;
  projectId: string;
  title: string;
  acceptanceItem: string;
  synthetic: boolean;
};

export type BusinessArtifact = {
  id: string;
  taskId: string;
  kind: string;
  referencedBy: string[];
  synthetic: boolean;
};

export type BusinessSource = {
  id: string;
  label: string;
  kind: string;
  state: BusinessSourceState;
  lastCheckedAt: string | null;
  goalId?: string;
  locator?: string;
  synthetic: boolean;
};

export type BusinessFocus = {
  id: string;
  goalId: string;
  taskId?: string;
  title: string;
  owner: string;
  progressEvidence: string[];
  nextStep: string;
  sourceRef: string;
  synthetic: boolean;
};

export type BusinessBlocker = {
  id: string;
  goalId: string;
  title: string;
  blocks: string;
  owner: string;
  sourceRef: string;
  synthetic: boolean;
};

export type BusinessInputs = {
  goals: GoalRevision[];
  decisions: BusinessDecision[];
  tasks: BusinessTask[];
  projects: BusinessProject[];
  keyResults: BusinessKeyResult[];
  artifacts: BusinessArtifact[];
  sources: BusinessSource[];
  focusDeliveries: BusinessFocus[];
  blockers: BusinessBlocker[];
};

export type BusinessSourceSnapshot = {
  id: string;
  found: boolean;
  label: string | null;
  kind: string | null;
  goalId: string | null;
  locator: string | null;
  state: BusinessSourceSnapshotState;
  lastCheckedAt: string | null;
  synthetic: boolean | null;
  origin: "synthetic" | "real" | "unknown";
};

type AnswerBase = {
  status: BusinessAnswerStatus;
  sourceRefs: string[];
  sources: BusinessSourceSnapshot[];
};

export type OperatingHome = {
  origin: BusinessOrigin;
  currentGoal: AnswerBase & {
    goalId: string | null;
    title: string | null;
    owner: string | null;
  };
  focusDelivery: AnswerBase & {
    focusId: string | null;
    taskId: string | null;
    title: string | null;
    owner: string | null;
  };
  progressEvidence: AnswerBase & { items: string[] };
  blocker: AnswerBase & {
    blockerId: string | null;
    title: string | null;
    blocks: string | null;
    owner: string | null;
  };
  nextStep: AnswerBase & { text: string | null };
  owner: AnswerBase & {
    owners: { owner: string; roles: string[]; sourceRefs: string[] }[];
  };
  pendingDecision: AnswerBase & {
    decisionId: string | null;
    title: string | null;
    sourceRef: string | null;
  };
  staleSources: BusinessSourceSnapshot[];
};

export type OperatingTaskArtifact = {
  id: string;
  kind: string;
  identity: string;
  synthetic: boolean;
};

export type OperatingTreeTask = {
  identity: string;
  id: string;
  title: string;
  owner: string;
  status: string;
  goalId: string | null;
  projectId: string | null;
  keyResultId: string | null;
  dependsOn: string[];
  artifactRefs: string[];
  artifacts: OperatingTaskArtifact[];
  synthetic: boolean;
};

export type OperatingAcceptance = {
  id: string;
  title: string;
  keyResultId: string;
  tasks: OperatingTreeTask[];
};

export type OperatingKeyResult = {
  id: string;
  title: string;
  projectId: string;
  acceptance: OperatingAcceptance;
  synthetic: boolean;
};

export type OperatingProject = {
  identity: string;
  id: string;
  goalId: string;
  title: string;
  owner: string;
  keyResults: OperatingKeyResult[];
  unlinkedTasks: OperatingTreeTask[];
  synthetic: boolean;
};

export type OperatingGoal = {
  id: string;
  title: string;
  owner: string;
  priority: number;
  revision: number;
  projects: OperatingProject[];
  unlinkedTasks: OperatingTreeTask[];
};

export type OperatingUnassignedTask = OperatingTreeTask & {
  reason: "unassigned_goal";
};

export type OperatingAssociation = {
  identity: string;
  projectId: string | null;
  taskId: string;
  artifactId: string;
  occurrences: number;
};

export type OperatingExceptionKind =
  | "unassigned_task"
  | "duplicate_reference"
  | "cross_project_same_title"
  | "missing_artifact"
  | "missing_task"
  | "task_unknown_goal"
  | "task_unknown_project"
  | "task_unknown_key_result"
  | "task_project_mismatch"
  | "project_unknown_goal"
  | "key_result_unknown_project";

export type OperatingException = {
  kind: OperatingExceptionKind;
  identity: string;
  message: string;
  taskId: string | null;
  artifactId: string | null;
  projectId: string | null;
  title: string | null;
  occurrences: number | null;
  identities: string[];
};

export type OperatingCounts = {
  goals: number;
  projects: number;
  keyResults: number;
  acceptanceItems: number;
  tasks: number;
  artifacts: number;
  unassigned: number;
  uniqueAssociations: number;
  duplicateReferences: number;
};

export type OperatingTree = {
  origin: BusinessOrigin;
  goals: OperatingGoal[];
  unassignedTasks: OperatingUnassignedTask[];
  associations: {
    strategy: "project_scoped_stable_id";
    unique: OperatingAssociation[];
    duplicateReferences: number;
  };
  exceptions: OperatingException[];
  counts: OperatingCounts;
};

export type OperatingView = {
  schema: "pa-operating-view/v1";
  origin: BusinessOrigin;
  home: OperatingHome;
  tree: OperatingTree;
};

function originOf(flags: (boolean | null | undefined)[]): BusinessOrigin {
  const known = flags.filter((flag): flag is boolean => typeof flag === "boolean");
  if (known.length === 0) return "unknown";
  if (known.every((flag) => flag)) return "synthetic";
  if (known.every((flag) => !flag)) return "real";
  return "mixed";
}

function combineOrigins(left: BusinessOrigin, right: BusinessOrigin): BusinessOrigin {
  if (left === "unknown") return right;
  if (right === "unknown") return left;
  if (left === right) return left;
  return "mixed";
}

function goalRecordRef(goalId: string): string {
  return `goal-record:${goalId}`;
}

function goalRecordSnapshot(goal: GoalRevision): BusinessSourceSnapshot {
  return {
    id: goalRecordRef(goal.id),
    found: true,
    label: "PA 目标记录",
    kind: "goal_record",
    goalId: goal.id,
    locator: null,
    state: "fresh",
    lastCheckedAt: goal.recordedAt ?? null,
    synthetic: null,
    origin: "unknown",
  };
}

function sourceSnapshot(
  ref: string,
  sources: ReadonlyMap<string, BusinessSourceSnapshot>,
): BusinessSourceSnapshot {
  const found = sources.get(ref);
  if (found) return { ...found };
  return {
    id: ref,
    found: false,
    label: null,
    kind: null,
    goalId: null,
    locator: null,
    state: "unknown",
    lastCheckedAt: null,
    synthetic: null,
    origin: "unknown",
  };
}

function answerStatus(
  hasValue: boolean,
  snapshots: readonly BusinessSourceSnapshot[],
): BusinessAnswerStatus {
  if (!hasValue || snapshots.length === 0) return "unknown";
  if (snapshots.some((snapshot) => !snapshot.found || snapshot.state === "unreachable")) {
    return "unknown";
  }
  if (
    snapshots.some(
      (snapshot) => snapshot.state === "stale" || snapshot.state === "unknown",
    )
  ) {
    return "stale";
  }
  return "known";
}

function provenance(
  refs: readonly string[],
  sources: ReadonlyMap<string, BusinessSourceSnapshot>,
): AnswerBase {
  const uniqueRefs = [...new Set(refs)];
  return {
    status: "unknown",
    sourceRefs: uniqueRefs,
    sources: uniqueRefs.map((ref) => sourceSnapshot(ref, sources)),
  };
}

function withStatus<T extends AnswerBase>(
  answer: T,
  hasValue: boolean,
): T {
  return { ...answer, status: answerStatus(hasValue, answer.sources) };
}

function deriveHome(inputs: BusinessInputs): OperatingHome {
  const snapshots = new Map<string, BusinessSourceSnapshot>();
  for (const goal of inputs.goals) {
    snapshots.set(goalRecordRef(goal.id), goalRecordSnapshot(goal));
  }
  for (const source of inputs.sources) {
    snapshots.set(source.id, {
      id: source.id,
      found: true,
      label: source.label,
      kind: source.kind,
      goalId: source.goalId ?? null,
      locator: source.locator ?? null,
      state: source.state,
      lastCheckedAt: source.lastCheckedAt,
      synthetic: source.synthetic,
      origin: source.synthetic ? "synthetic" : "real",
    });
  }

  const indexedGoals = inputs.goals.map((goal, index) => ({ goal, index }));
  indexedGoals.sort(
    (left, right) => right.goal.priority - left.goal.priority || left.index - right.index,
  );
  const focusByGoal = new Map<string, BusinessFocus>();
  for (const focus of inputs.focusDeliveries) {
    if (!focusByGoal.has(focus.goalId)) focusByGoal.set(focus.goalId, focus);
  }
  const currentGoalRecord =
    indexedGoals.find(({ goal }) => focusByGoal.has(goal.id))?.goal ??
    indexedGoals[0]?.goal ??
    null;
  const focus = currentGoalRecord ? focusByGoal.get(currentGoalRecord.id) ?? null : null;
  const blocker =
    currentGoalRecord === null
      ? null
      : inputs.blockers.find((candidate) => candidate.goalId === currentGoalRecord.id) ?? null;
  const decision =
    currentGoalRecord === null
      ? null
      : inputs.decisions.find((candidate) => candidate.goalId === currentGoalRecord.id) ?? null;

  const homeFlags: (boolean | null | undefined)[] = [
    ...inputs.sources.map((source) => source.synthetic),
    ...inputs.focusDeliveries.map((item) => item.synthetic),
    ...inputs.blockers.map((item) => item.synthetic),
    ...inputs.decisions.map((item) => item.synthetic),
  ];

  let currentGoal: OperatingHome["currentGoal"];
  {
    const refs = currentGoalRecord
      ? [
          ...(focus ? [focus.sourceRef] : []),
          goalRecordRef(currentGoalRecord.id),
        ]
      : [];
    const base = withStatus(provenance(refs, snapshots), currentGoalRecord !== null);
    const known = base.status !== "unknown" && currentGoalRecord !== null;
    currentGoal = {
      ...base,
      goalId: known ? currentGoalRecord.id : null,
      title: known ? currentGoalRecord.title : null,
      owner: known ? currentGoalRecord.owner : null,
    };
  }

  let focusDelivery: OperatingHome["focusDelivery"];
  {
    const base = withStatus(
      provenance(focus ? [focus.sourceRef] : [], snapshots),
      focus !== null,
    );
    const known = base.status !== "unknown" && focus !== null;
    focusDelivery = {
      ...base,
      focusId: known ? focus.id : null,
      taskId: known ? focus.taskId ?? null : null,
      title: known ? focus.title : null,
      owner: known ? focus.owner : null,
    };
  }

  let progressEvidence: OperatingHome["progressEvidence"];
  {
    const hasValue = focus !== null && focus.progressEvidence.length > 0;
    const base = withStatus(
      provenance(focus ? [focus.sourceRef] : [], snapshots),
      hasValue,
    );
    progressEvidence = {
      ...base,
      items: base.status !== "unknown" && focus ? [...focus.progressEvidence] : [],
    };
  }

  let blockerAnswer: OperatingHome["blocker"];
  {
    const base = withStatus(
      provenance(blocker ? [blocker.sourceRef] : [], snapshots),
      blocker !== null,
    );
    const known = base.status !== "unknown" && blocker !== null;
    blockerAnswer = {
      ...base,
      blockerId: known ? blocker.id : null,
      title: known ? blocker.title : null,
      blocks: known ? blocker.blocks : null,
      owner: known ? blocker.owner : null,
    };
  }

  let nextStep: OperatingHome["nextStep"];
  {
    const hasValue = focus !== null && focus.nextStep.trim().length > 0;
    const base = withStatus(
      provenance(focus ? [focus.sourceRef] : [], snapshots),
      hasValue,
    );
    nextStep = {
      ...base,
      text: base.status !== "unknown" && focus ? focus.nextStep : null,
    };
  }

  let ownerAnswer: OperatingHome["owner"];
  {
    const merged = new Map<
      string,
      { owner: string; roles: string[]; sourceRefs: string[] }
    >();
    const addOwner = (owner: string, role: string, refs: string[]) => {
      const entry = merged.get(owner) ?? { owner, roles: [], sourceRefs: [] };
      if (!entry.roles.includes(role)) entry.roles.push(role);
      for (const ref of refs) {
        if (!entry.sourceRefs.includes(ref)) entry.sourceRefs.push(ref);
      }
      merged.set(owner, entry);
    };
    if (focus) addOwner(focus.owner, "重点交付", [focus.sourceRef]);
    if (blocker) addOwner(blocker.owner, "阻塞", [blocker.sourceRef]);
    if (currentGoalRecord) {
      addOwner(currentGoalRecord.owner, "目标", [goalRecordRef(currentGoalRecord.id)]);
    }
    const entries = [...merged.values()];
    const refs = entries.flatMap((entry) => entry.sourceRefs);
    const base = withStatus(provenance(refs, snapshots), entries.length > 0);
    ownerAnswer = {
      ...base,
      owners: base.status === "unknown" ? [] : entries,
    };
  }

  let pendingDecision: OperatingHome["pendingDecision"];
  {
    const base = withStatus(
      provenance(decision ? [decision.sourceRef] : [], snapshots),
      decision !== null,
    );
    const known = base.status !== "unknown" && decision !== null;
    pendingDecision = {
      ...base,
      decisionId: known ? decision.id : null,
      title: known ? decision.summary : null,
      sourceRef: known ? decision.sourceRef : null,
    };
  }

  const staleSources = inputs.sources
    .filter((source) => source.state !== "fresh")
    .map((source) => sourceSnapshot(source.id, snapshots));

  return {
    origin: originOf(homeFlags),
    currentGoal,
    focusDelivery,
    progressEvidence,
    blocker: blockerAnswer,
    nextStep,
    owner: ownerAnswer,
    pendingDecision,
    staleSources,
  };
}

function scopeOfTask(task: BusinessTask): string {
  if (task.projectId) return `project:${task.projectId}`;
  if (task.goalId) return `goal:${task.goalId}`;
  return "unassigned";
}

function taskIdentity(task: BusinessTask): string {
  if (task.projectId) return `project:${task.projectId}:task:${task.id}`;
  if (task.goalId) return `goal:${task.goalId}:task:${task.id}`;
  return `unassigned:${task.projectId ?? "none"}:task:${task.id}`;
}

function exception(
  kind: OperatingExceptionKind,
  identity: string,
  message: string,
  fields: Partial<Omit<OperatingException, "kind" | "identity" | "message">> = {},
): OperatingException {
  return {
    kind,
    identity,
    message,
    taskId: fields.taskId ?? null,
    artifactId: fields.artifactId ?? null,
    projectId: fields.projectId ?? null,
    title: fields.title ?? null,
    occurrences: fields.occurrences ?? null,
    identities: fields.identities ?? [],
  };
}

function deriveTree(inputs: BusinessInputs): OperatingTree {
  const goalById = new Map(inputs.goals.map((goal) => [goal.id, goal]));
  const projectById = new Map(inputs.projects.map((project) => [project.id, project]));
  const keyResultById = new Map(inputs.keyResults.map((keyResult) => [keyResult.id, keyResult]));
  const taskById = new Map(inputs.tasks.map((task) => [task.id, task]));
  const artifactById = new Map(inputs.artifacts.map((artifact) => [artifact.id, artifact]));
  const exceptions: OperatingException[] = [];
  const placed = new Set<string>();

  const artifactsByTask = new Map<string, OperatingTaskArtifact[]>();
  const missingTaskArtifacts = new Set<string>();
  for (const artifact of inputs.artifacts) {
    if (!taskById.has(artifact.taskId)) {
      const identity = `artifact-missing-task:${artifact.taskId}:${artifact.id}`;
      if (!missingTaskArtifacts.has(identity)) {
        missingTaskArtifacts.add(identity);
        exceptions.push(
          exception(
            "missing_task",
            identity,
            `产物 ${artifact.id} 指向不存在的执行任务 ${artifact.taskId}`,
            { taskId: artifact.taskId, artifactId: artifact.id },
          ),
        );
      }
      continue;
    }
    const list = artifactsByTask.get(artifact.taskId) ?? [];
    list.push({
      id: artifact.id,
      kind: artifact.kind,
      identity: `artifact:${artifact.id}`,
      synthetic: artifact.synthetic,
    });
    artifactsByTask.set(artifact.taskId, list);
  }

  const taskNode = (task: BusinessTask): OperatingTreeTask => ({
    identity: taskIdentity(task),
    id: task.id,
    title: task.title,
    owner: task.owner,
    status: task.status,
    goalId: task.goalId,
    projectId: task.projectId ?? null,
    keyResultId: task.keyResultId ?? null,
    dependsOn: [...task.dependsOn],
    artifactRefs: [...(task.artifactRefs ?? [])],
    artifacts: [...(artifactsByTask.get(task.id) ?? [])],
    synthetic: task.synthetic ?? false,
  });

  for (const project of inputs.projects) {
    if (!goalById.has(project.goalId)) {
      exceptions.push(
        exception(
          "project_unknown_goal",
          `project-unknown-goal:${project.id}`,
          `项目 ${project.id} 指向不存在的目标 ${project.goalId}`,
          { projectId: project.id, title: project.title },
        ),
      );
    }
  }
  for (const keyResult of inputs.keyResults) {
    if (!projectById.has(keyResult.projectId)) {
      exceptions.push(
        exception(
          "key_result_unknown_project",
          `key-result-unknown-project:${keyResult.id}`,
          `关键结果 ${keyResult.id} 指向不存在的项目 ${keyResult.projectId}`,
          { title: keyResult.title },
        ),
      );
    }
  }

  const indexedGoals = inputs.goals.map((goal, index) => ({ goal, index }));
  indexedGoals.sort(
    (left, right) => right.goal.priority - left.goal.priority || left.index - right.index,
  );
  const tasks = inputs.tasks;

  const goals: OperatingGoal[] = indexedGoals.map(({ goal }) => {
    const projectRecords = inputs.projects.filter((project) => project.goalId === goal.id);
    const projects: OperatingProject[] = projectRecords.map((project) => {
      const keyResults: OperatingKeyResult[] = inputs.keyResults
        .filter((keyResult) => keyResult.projectId === project.id)
        .map((keyResult) => {
          const acceptanceTasks: OperatingTreeTask[] = [];
          for (const task of tasks) {
            if (
              task.goalId !== goal.id ||
              task.projectId !== project.id ||
              task.keyResultId !== keyResult.id
            ) {
              continue;
            }
            placed.add(task.id);
            acceptanceTasks.push(taskNode(task));
          }
          return {
            id: keyResult.id,
            title: keyResult.title,
            projectId: project.id,
            acceptance: {
              id: `${project.id}:${keyResult.id}:acceptance`,
              title: keyResult.acceptanceItem,
              keyResultId: keyResult.id,
              tasks: acceptanceTasks,
            },
            synthetic: keyResult.synthetic,
          };
        });

      const unlinkedTasks: OperatingTreeTask[] = [];
      for (const task of tasks) {
        if (
          task.goalId !== goal.id ||
          task.projectId !== project.id ||
          placed.has(task.id)
        ) {
          continue;
        }
        const keyResult =
          task.keyResultId === undefined ? undefined : keyResultById.get(task.keyResultId);
        const matches =
          task.keyResultId === undefined ||
          (keyResult !== undefined && keyResult.projectId === project.id);
        placed.add(task.id);
        unlinkedTasks.push(taskNode(task));
        if (!matches) {
          exceptions.push(
            exception(
              "task_unknown_key_result",
              `task-unknown-key-result:${project.id}:${task.id}`,
              `任务 ${task.id} 指向项目 ${project.id} 中不存在的关键结果 ${task.keyResultId ?? "unknown"}`,
              {
                taskId: task.id,
                projectId: project.id,
                title: task.title,
                identities: [taskIdentity(task)],
              },
            ),
          );
        }
      }

      return {
        identity: `project:${project.id}`,
        id: project.id,
        goalId: project.goalId,
        title: project.title,
        owner: project.owner,
        keyResults,
        unlinkedTasks,
        synthetic: project.synthetic,
      };
    });

    const unlinkedTasks: OperatingTreeTask[] = [];
    for (const task of tasks) {
      if (task.goalId !== goal.id || placed.has(task.id)) continue;
      placed.add(task.id);
      unlinkedTasks.push(taskNode(task));
      if (task.projectId !== undefined) {
        const project = projectById.get(task.projectId);
        if (!project) {
          exceptions.push(
            exception(
              "task_unknown_project",
              `task-unknown-project:${task.id}:${task.projectId}`,
              `任务 ${task.id} 指向不存在的项目 ${task.projectId}`,
              {
                taskId: task.id,
                projectId: task.projectId,
                title: task.title,
                identities: [taskIdentity(task)],
              },
            ),
          );
        } else if (project.goalId !== goal.id) {
          exceptions.push(
            exception(
              "task_project_mismatch",
              `task-project-mismatch:${task.id}:${task.projectId}`,
              `任务 ${task.id} 的项目 ${task.projectId} 属于其他目标`,
              {
                taskId: task.id,
                projectId: task.projectId,
                title: task.title,
                identities: [taskIdentity(task)],
              },
            ),
          );
        }
      }
    }

    return {
      id: goal.id,
      title: goal.title,
      owner: goal.owner,
      priority: goal.priority,
      revision: goal.revision,
      projects,
      unlinkedTasks,
    };
  });

  const unassignedTasks: OperatingUnassignedTask[] = [];
  for (const task of tasks) {
    if (placed.has(task.id)) continue;
    placed.add(task.id);
    const node = taskNode(task);
    unassignedTasks.push({ ...node, reason: "unassigned_goal" });
    if (task.goalId === null) {
      exceptions.push(
        exception(
          "unassigned_task",
          `unassigned-task:${task.id}`,
          `任务 ${task.id} 没有归属目标，已列入待归属清单`,
          {
            taskId: task.id,
            projectId: task.projectId ?? null,
            title: task.title,
            identities: [node.identity],
          },
        ),
      );
    } else if (!goalById.has(task.goalId)) {
      exceptions.push(
        exception(
          "task_unknown_goal",
          `task-unknown-goal:${task.id}:${task.goalId}`,
          `任务 ${task.id} 指向不存在的目标 ${task.goalId}，已列入待归属清单`,
          {
            taskId: task.id,
            title: task.title,
            identities: [node.identity],
          },
        ),
      );
    }
  }

  const sameTitleScopes = new Map<string, BusinessTask[]>();
  for (const task of tasks) {
    const list = sameTitleScopes.get(task.title) ?? [];
    list.push(task);
    sameTitleScopes.set(task.title, list);
  }
  for (const [title, group] of sameTitleScopes) {
    const scopes = new Set(group.map(scopeOfTask));
    if (scopes.size < 2) continue;
    const identities = group.map(taskIdentity);
    exceptions.push(
      exception(
        "cross_project_same_title",
        `cross-project-same-title:${title}`,
        `相同标题的任务出现在 ${scopes.size} 个不同项目/作用域，按稳定身份分别保留，不合并`,
        { title, identities },
      ),
    );
  }

  // Registration from both sides describes the same association; count each
  // side separately and keep max(taskSide, artifactSide) so bidirectional
  // registration is one association while same-side duplicates stay visible.
  const pairCounts = new Map<
    string,
    { taskId: string; artifactId: string; taskOccurrences: number; artifactOccurrences: number }
  >();
  const countReference = (
    taskId: string,
    artifactId: string,
    side: "task" | "artifact",
  ): void => {
    const key = JSON.stringify([taskId, artifactId]);
    const entry = pairCounts.get(key) ?? {
      taskId,
      artifactId,
      taskOccurrences: 0,
      artifactOccurrences: 0,
    };
    if (side === "task") entry.taskOccurrences += 1;
    else entry.artifactOccurrences += 1;
    pairCounts.set(key, entry);
  };
  for (const task of tasks) {
    for (const artifactId of task.artifactRefs ?? []) {
      countReference(task.id, artifactId, "task");
    }
  }
  for (const artifact of inputs.artifacts) {
    for (const taskId of artifact.referencedBy) {
      countReference(taskId, artifact.id, "artifact");
    }
  }
  const missingArtifactPairs = new Set<string>();
  const missingTaskPairs = new Set<string>();
  const associationCounts = new Map<
    string,
    {
      identity: string;
      projectId: string | null;
      taskId: string;
      artifactId: string;
      occurrences: number;
    }
  >();
  for (const reference of pairCounts.values()) {
    const task = taskById.get(reference.taskId);
    const artifact = artifactById.get(reference.artifactId);
    if (!task) {
      const pair = `${reference.artifactId}:${reference.taskId}`;
      if (!missingTaskPairs.has(pair)) {
        missingTaskPairs.add(pair);
        exceptions.push(
          exception(
            "missing_task",
            `missing-task:${pair}`,
            `引用指向不存在的执行任务 ${reference.taskId}（产物 ${reference.artifactId}）`,
            { taskId: reference.taskId, artifactId: reference.artifactId },
          ),
        );
      }
      continue;
    }
    if (!artifact) {
      const pair = `${reference.taskId}:${reference.artifactId}`;
      if (!missingArtifactPairs.has(pair)) {
        missingArtifactPairs.add(pair);
        exceptions.push(
          exception(
            "missing_artifact",
            `missing-artifact:${pair}`,
            `任务 ${reference.taskId} 引用不存在的产物 ${reference.artifactId}`,
            {
              taskId: reference.taskId,
              artifactId: reference.artifactId,
              projectId: task.projectId ?? null,
              identities: [taskIdentity(task)],
            },
          ),
        );
      }
      continue;
    }
    const scope = scopeOfTask(task);
    const key = `${scope}:${task.id}:${artifact.id}`;
    associationCounts.set(key, {
      identity: `association:${key}`,
      projectId: task.projectId ?? null,
      taskId: task.id,
      artifactId: artifact.id,
      occurrences: Math.max(reference.taskOccurrences, reference.artifactOccurrences),
    });
  }
  const unique = [...associationCounts.values()];
  let duplicateReferences = 0;
  for (const association of unique) {
    if (association.occurrences <= 1) continue;
    duplicateReferences += association.occurrences - 1;
    const task = taskById.get(association.taskId);
    exceptions.push(
      exception(
        "duplicate_reference",
        `duplicate-reference:${association.projectId ?? "none"}:${association.taskId}:${association.artifactId}`,
        `任务 ${association.taskId} 对产物 ${association.artifactId} 的引用重复 ${association.occurrences} 次，只计一次唯一关联`,
        {
          taskId: association.taskId,
          artifactId: association.artifactId,
          projectId: association.projectId,
          occurrences: association.occurrences,
          identities: task ? [taskIdentity(task)] : [],
        },
      ),
    );
  }
  exceptions.sort((left, right) =>
    left.kind === right.kind
      ? left.identity.localeCompare(right.identity)
      : left.kind.localeCompare(right.kind),
  );

  const treeFlags: (boolean | null | undefined)[] = [
    ...inputs.projects.map((item) => item.synthetic),
    ...inputs.keyResults.map((item) => item.synthetic),
    ...inputs.artifacts.map((item) => item.synthetic),
    ...inputs.tasks.map((item) => item.synthetic),
  ];
  const counts: OperatingCounts = {
    goals: goals.length,
    projects: goals.reduce((total, goal) => total + goal.projects.length, 0),
    keyResults: goals.reduce(
      (total, goal) =>
        total +
        goal.projects.reduce(
          (projectTotal, project) => projectTotal + project.keyResults.length,
          0,
        ),
      0,
    ),
    acceptanceItems: goals.reduce(
      (total, goal) =>
        total +
        goal.projects.reduce(
          (projectTotal, project) => projectTotal + project.keyResults.length,
          0,
        ),
      0,
    ),
    tasks: tasks.length,
    artifacts: inputs.artifacts.length,
    unassigned: unassignedTasks.length,
    uniqueAssociations: unique.length,
    duplicateReferences,
  };

  return {
    origin: originOf(treeFlags),
    goals,
    unassignedTasks,
    associations: {
      strategy: "project_scoped_stable_id",
      unique,
      duplicateReferences,
    },
    exceptions,
    counts,
  };
}

/**
 * Pure deterministic derivation of the read-only operating home (B1) and
 * goal/OKR tree (B2). No wall clock, no I/O, no persistence.
 */
export function deriveOperatingView(inputs: BusinessInputs): OperatingView {
  const home = deriveHome(inputs);
  const tree = deriveTree(inputs);
  return {
    schema: "pa-operating-view/v1",
    origin: combineOrigins(home.origin, tree.origin),
    home,
    tree,
  };
}
