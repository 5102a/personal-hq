import { createHash } from "node:crypto";

/**
 * A1/C1 offline goal revision + direction adjustment model.
 *
 * Everything here is deterministic and offline: no network, no LLM, no SF
 * call. Revisions are append-only; previews never mutate store state.
 */
export type GoalRevision = {
  id: string;
  revision: number;
  previousRevision: number | null;
  title: string;
  owner: string;
  acceptance: string;
  priority: number;
  constraints: string[];
  priorityNote?: string;
  decider: string;
  source: string;
  recordedAt: string | null;
};

export type GoalFields = {
  title: string;
  owner: string;
  acceptance: string;
  priority: number;
  constraints: string[];
  priorityNote?: string;
};

export type GoalFieldDiff = {
  before: string | number | string[] | null;
  after: string | number | string[] | null;
  changed: boolean;
};

export type GoalDiff = {
  title: GoalFieldDiff;
  owner: GoalFieldDiff;
  acceptance: GoalFieldDiff;
  priority: GoalFieldDiff;
  constraints: {
    before: string[];
    after: string[];
    added: string[];
    removed: string[];
    changed: boolean;
  };
  priorityNote: GoalFieldDiff;
  changedFields: string[];
  unchangedFields: string[];
  diffLines: string[];
};

export type ClarifyResult = {
  kind: "clarify";
  question: string;
  missing: string;
  goalId?: string;
  candidates?: { id: string; title: string }[];
};

export type GoalDraftResult =
  | ClarifyResult
  | {
      kind: "draft";
      goalId: string;
      baseRevision: number;
      proposedRevision: number;
      noChange: boolean;
      draft: GoalFields & { id: string; decider: string; source: string };
      diff: GoalDiff;
      diffLines: string[];
      confirmDigest: string;
    };

export type ProposalAffected = {
  objectId: string;
  objectType: "goal" | "task";
  effect: "adjust" | "continue" | "pause";
  impact: string;
};

export type ProposalAcceptance = {
  original: string;
  proposed: string;
  originalRef: string;
  changed: boolean;
};

export type ProposalPreserved = {
  core: string;
  items: string[];
  originalAcceptance: string;
  originalAcceptanceRef: string;
  acceptance: ProposalAcceptance;
};

export type GoalProposalPreviewResult =
  | ClarifyResult
  | {
      kind: "preview";
      proposalId: string;
      goalId: string;
      baseRevision: number;
      decider: string;
      text: string;
      continue: string[];
      pause: string[];
      keepOriginalOrder: string[];
      resumeCondition: string[];
      preserved: ProposalPreserved;
      affected: ProposalAffected[];
      unaffected: string[];
      onBack: string;
      acceptanceChange: ProposalAcceptance | null;
      proposed: GoalFields;
      noChange: boolean;
      confirmDigest: string;
    };

export type TaskLite = {
  id: string;
  title: string;
  status: string;
};

export const PROPOSAL_BACK_MESSAGE = "原计划保持不变，无修改";

export function digestValue(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function goalFieldsOf(goal: GoalFields): GoalFields {
  return {
    title: goal.title,
    owner: goal.owner,
    acceptance: goal.acceptance,
    priority: goal.priority,
    constraints: [...goal.constraints],
    ...(goal.priorityNote ? { priorityNote: goal.priorityNote } : {}),
  };
}

export function goalFieldsEqual(left: GoalFields, right: GoalFields): boolean {
  return left.title === right.title &&
    left.owner === right.owner &&
    left.acceptance === right.acceptance &&
    left.priority === right.priority &&
    (left.priorityNote ?? "") === (right.priorityNote ?? "") &&
    left.constraints.length === right.constraints.length &&
    left.constraints.every((item, index) => item === right.constraints[index]);
}

function fieldDiff(
  before: string | number | undefined,
  after: string | number | undefined,
): GoalFieldDiff {
  const normalizedBefore = before ?? null;
  const normalizedAfter = after ?? null;
  return { before: normalizedBefore, after: normalizedAfter, changed: normalizedBefore !== normalizedAfter };
}

export function diffGoalFields(before: GoalFields, after: GoalFields): GoalDiff {
  const title = fieldDiff(before.title, after.title);
  const owner = fieldDiff(before.owner, after.owner);
  const acceptance = fieldDiff(before.acceptance, after.acceptance);
  const priority = fieldDiff(before.priority, after.priority);
  const priorityNote = fieldDiff(before.priorityNote, after.priorityNote);
  const added = after.constraints.filter((item) => !before.constraints.includes(item));
  const removed = before.constraints.filter((item) => !after.constraints.includes(item));
  const constraints = {
    before: [...before.constraints],
    after: [...after.constraints],
    added,
    removed,
    changed: added.length > 0 || removed.length > 0,
  };
  const changedFields: string[] = [];
  const unchangedFields: string[] = [];
  const record = (name: string, changed: boolean) => {
    if (changed) changedFields.push(name);
    else unchangedFields.push(name);
  };
  record("constraints", constraints.changed);
  record("priorityNote", priorityNote.changed);
  record("title", title.changed);
  record("owner", owner.changed);
  record("acceptance", acceptance.changed);
  record("priority", priority.changed);

  const diffLines: string[] = [];
  if (constraints.changed) {
    diffLines.push(
      `constraints +${added.length}${removed.length > 0 ? ` -${removed.length}` : ""}`,
    );
  } else {
    diffLines.push("constraints unchanged");
  }
  if (priorityNote.changed) {
    diffLines.push(`priorityNote +${after.priorityNote ?? "无"}`);
  } else if (after.priorityNote) {
    diffLines.push("priorityNote unchanged");
  }
  diffLines.push(title.changed ? `title: ${before.title} → ${after.title}` : "title unchanged");
  diffLines.push(owner.changed ? `owner: ${before.owner} → ${after.owner}` : "owner unchanged");
  diffLines.push(
    acceptance.changed
      ? `acceptance: ${before.acceptance} → ${after.acceptance}`
      : "acceptance unchanged",
  );
  diffLines.push(
    priority.changed ? `priority: ${before.priority} → ${after.priority}` : "priority unchanged",
  );
  return { title, owner, acceptance, priority, constraints, priorityNote, changedFields, unchangedFields, diffLines };
}

export function normalizeConstraint(raw: string): string {
  let value = raw.trim().replace(/[。；;,.]+$/u, "").trim();
  value = value
    .replace(/^不要中断已经在制的\s*/u, "不中断在制的 ")
    .replace(/^不要中断在制的\s*/u, "不中断在制的 ")
    .replace(/^不要中断已经在制的/u, "不中断在制的")
    .replace(/^不要中断在制的/u, "不中断在制的");
  return value.replace(/\s+/g, " ").trim();
}

function normalizeText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function lower(raw: string): string {
  return normalizeText(raw).toLowerCase();
}

function splitClauses(text: string): string[] {
  return text.split(/[，,；;。\n]+/u).map((part) => part.trim()).filter(Boolean);
}

function stripGoalReference(raw: string, goal: GoalRevision): string {
  let result = raw.trim();
  const terms = new Set<string>();
  terms.add(goal.id);
  terms.add(goal.title);
  for (const part of goal.id.split(/[_.:-]+/u)) if (part.length >= 3) terms.add(part);
  for (const part of goal.title.split(/\s+/u)) if (part.length >= 3) terms.add(part);
  const ordered = [...terms].sort((left, right) => right.length - left.length);
  let changed = true;
  while (changed) {
    changed = false;
    for (const term of ordered) {
      if (term && result.toLowerCase().startsWith(term.toLowerCase())) {
        result = result.slice(term.length).trim();
        changed = true;
      }
    }
  }
  return result;
}

function extractFocus(clause: string, goal: GoalRevision): string | null {
  const index = clause.indexOf("优先");
  if (index < 0) return null;
  let prefix = clause.slice(0, index).trim();
  if (!prefix) return null;
  for (let pass = 0; pass < 3; pass++) {
    prefix = stripGoalReference(prefix, goal);
    prefix = prefix
      .replace(/^(?:先做|优先做|先|做|把|让|改为|调整为|调整|聚焦于|聚焦|重点做)\s*/u, "")
      .trim();
  }
  prefix = prefix.replace(/[，,。；;:：]+$/u, "").trim();
  return prefix || null;
}

function cleanSubject(raw: string): string {
  return normalizeText(raw).replace(/^[，,。；;:：\s]+|[，,。；;:：\s]+$/gu, "");
}

function cleanCondition(raw: string): string {
  return normalizeText(raw).replace(/[，,。；;:：]+$/gu, "").trim();
}

function parseDeferClause(clause: string): { subject: string; condition?: string } | null {
  const trimmed = normalizeText(clause).replace(/[。；;,.]+$/u, "").trim();
  const wait = trimmed.match(/^(.+?)(?:等待|等)(.+?)(?:再接|再启动|再推进|再处理|再接入|后|时)?$/u);
  if (wait) {
    const subject = cleanSubject(wait[1] ?? "");
    const condition = cleanCondition(wait[2] ?? "");
    if (subject && condition) return { subject, condition };
  }
  const postpone = trimmed.match(/^(?:暂缓|先不推进|先不做|延后|推迟)\s*(.+)$/u);
  if (postpone) {
    const subject = cleanSubject(postpone[1] ?? "");
    if (subject) return { subject };
  }
  return null;
}

function parseConstraintPrefix(clause: string): string | null {
  const match = clause.match(
    /^(?:再加一条限制|增加一条限制|添加一条限制|补充一条限制|再加限制|增加限制|添加限制|补充限制|限制)\s*[:：]\s*(.+)$/u,
  );
  return match?.[1] ?? null;
}

function parseAdjustmentText(text: string, goal: GoalRevision): { constraints: string[]; priorityNote?: string } {
  const constraints: string[] = [];
  let priorityNote: string | undefined;
  for (const clause of splitClauses(text)) {
    const prefixed = parseConstraintPrefix(clause);
    if (prefixed !== null) {
      const normalized = normalizeConstraint(prefixed);
      if (normalized && !constraints.includes(normalized)) constraints.push(normalized);
      continue;
    }
    const focus = extractFocus(clause, goal);
    if (focus) {
      priorityNote = `${focus}优先`;
      continue;
    }
    const deferred = parseDeferClause(clause);
    if (deferred) {
      const normalized = deferred.condition
        ? `${deferred.subject}等待${deferred.condition}`
        : `${deferred.subject}暂缓`;
      if (!constraints.includes(normalized)) constraints.push(normalized);
      continue;
    }
    if (/^(?:不要|不得|禁止|不允许)/u.test(clause)) {
      const normalized = normalizeConstraint(clause);
      if (normalized && !constraints.includes(normalized)) constraints.push(normalized);
    }
  }
  return { constraints, ...(priorityNote ? { priorityNote } : {}) };
}

function matchGoals(text: string, goals: GoalRevision[]): { goal: GoalRevision; score: number }[] {
  const haystack = lower(text);
  const scored: { goal: GoalRevision; score: number }[] = [];
  for (const goal of goals) {
    const terms = new Set<string>();
    terms.add(lower(goal.id));
    terms.add(lower(goal.title));
    for (const part of goal.id.split(/[_.:-]+/u)) if (part.length >= 3) terms.add(lower(part));
    for (const part of goal.title.split(/[\s，,。;；:：、/()（）]+/u)) {
      if (part.length >= 3) terms.add(lower(part));
    }
    let score = 0;
    for (const term of terms) {
      if (term.length >= 3 && haystack.includes(term)) score += term.length;
    }
    if (score > 0) scored.push({ goal, score });
  }
  return scored.sort((left, right) => right.score - left.score);
}

function resolveGoal(
  goals: GoalRevision[],
  text: string,
  explicitGoalId?: string,
): { goal: GoalRevision } | ClarifyResult {
  if (explicitGoalId !== undefined) {
    const found = goals.find((goal) => goal.id === explicitGoalId);
    if (!found) throw new Error("unknown_goal");
    return { goal: found };
  }
  if (goals.length === 0) {
    return {
      kind: "clarify",
      question: "当前没有可调整的目标，请先登记目标。",
      missing: "goal",
    };
  }
  const scored = matchGoals(text, goals);
  const top = scored[0];
  if (!top) {
    if (goals.length === 1) return { goal: goals[0]! };
    return {
      kind: "clarify",
      question: "请确认要调整哪个已有目标（未找到匹配的目标）？",
      missing: "goal",
      candidates: goals.map((goal) => ({ id: goal.id, title: goal.title })),
    };
  }
  const tied = scored.filter((item) => item.score === top.score);
  if (tied.length > 1) {
    return {
      kind: "clarify",
      question: `请确认要调整哪个目标：${tied
        .map((item) => `${item.goal.id}（${item.goal.title}）`)
        .join(" 或 ")}？`,
      missing: "goal",
      candidates: tied.map((item) => ({ id: item.goal.id, title: item.goal.title })),
    };
  }
  return { goal: top.goal };
}

export function computeGoalDraft(
  goals: GoalRevision[],
  input: { text: string; decider: string; goalId?: string },
): GoalDraftResult {
  const resolved = resolveGoal(goals, input.text, input.goalId);
  if ("kind" in resolved) return resolved;
  const current = resolved.goal;
  const parsed = parseAdjustmentText(input.text, current);
  if (parsed.constraints.length === 0 && !parsed.priorityNote) {
    return {
      kind: "clarify",
      goalId: current.id,
      question: "请说明要补充或调整的限制（例如“再加一条限制：…”）？",
      missing: "change",
    };
  }
  const constraints = [...current.constraints];
  for (const constraint of parsed.constraints) {
    if (!constraints.includes(constraint)) constraints.push(constraint);
  }
  const proposed: GoalFields = {
    title: current.title,
    owner: current.owner,
    acceptance: current.acceptance,
    priority: current.priority,
    constraints,
    ...(parsed.priorityNote ?? current.priorityNote
      ? { priorityNote: parsed.priorityNote ?? current.priorityNote }
      : {}),
  };
  const noChange = goalFieldsEqual(current, proposed);
  const diff = diffGoalFields(current, proposed);
  const confirmDigest = digestValue([
    "goalDraft",
    current.id,
    current.revision,
    input.text,
    input.decider,
    proposed,
  ]);
  return {
    kind: "draft",
    goalId: current.id,
    baseRevision: current.revision,
    proposedRevision: noChange ? current.revision : current.revision + 1,
    noChange,
    draft: {
      id: current.id,
      ...proposed,
      decider: input.decider,
      source: "natural_language_draft",
    },
    diff,
    diffLines: diff.diffLines,
    confirmDigest,
  };
}

function matchTasks(phrase: string, tasks: TaskLite[]): TaskLite[] {
  const target = lower(phrase);
  if (!target) return [];
  const scored: { task: TaskLite; score: number }[] = [];
  for (const task of tasks) {
    const haystack = lower(`${task.id} ${task.title}`);
    let score = 0;
    if (haystack.includes(target)) {
      score = 100 + target.length;
    } else {
      const tokens = target.split(/\s+/u).filter((token) => token.length >= 2);
      if (tokens.length > 0 && tokens.every((token) => haystack.includes(token))) {
        score = 50 + tokens.reduce((sum, token) => sum + token.length, 0);
      } else {
        const latin = target.match(/[a-z0-9]{2,}/g) ?? [];
        if (latin.length > 0 && latin.every((token) => haystack.includes(token))) {
          score = 30 + latin.join("").length;
        }
      }
    }
    if (score > 0) scored.push({ task, score });
  }
  if (scored.length === 0) return [];
  scored.sort((left, right) => right.score - left.score);
  const topScore = scored[0]?.score ?? 0;
  return scored.filter((item) => item.score === topScore).map((item) => item.task);
}

export function resumeConditionText(condition: string): string {
  const cleaned = normalizeText(condition).replace(/[。；;,.]+$/u, "");
  if (/就绪/u.test(cleaned)) {
    return /兼容核验/u.test(cleaned) ? cleaned : `${cleaned}并完成兼容核验`;
  }
  const withSdk = /sdk/iu.test(cleaned) ? cleaned : `${cleaned} SDK`;
  return `${withSdk} 就绪且兼容核验通过`;
}

export function computeGoalProposal(
  goal: GoalRevision,
  tasks: TaskLite[],
  input: {
    text: string;
    decider: string;
    proposalId?: string;
    acceptanceChange?: string;
  },
): GoalProposalPreviewResult {
  const textValue = input.text.trim();
  if (/删除原验收|取消原验收|移除原验收|不要验收|无需验收/u.test(textValue)) {
    throw new Error("invalid_acceptance");
  }
  let focus: string | undefined;
  let deferred: { subject: string; condition?: string } | undefined;
  for (const clause of splitClauses(textValue)) {
    if (focus === undefined) {
      const extracted = extractFocus(clause, goal);
      if (extracted) {
        focus = extracted;
        continue;
      }
    }
    if (deferred === undefined) {
      const parsed = parseDeferClause(clause);
      if (parsed && parsed.subject) {
        deferred = parsed;
      }
    }
  }
  if (focus === undefined && deferred === undefined) {
    return {
      kind: "clarify",
      goalId: goal.id,
      question: "请说明要继续推进或暂缓等待的方向（例如“本地影音优先，AD 串流等待新版 AD”）？",
      missing: "direction",
    };
  }
  const focusTasks = focus !== undefined ? matchTasks(focus, tasks) : [];
  if (focus !== undefined && focusTasks.length === 0) {
    return {
      kind: "clarify",
      goalId: goal.id,
      question: `未找到与“${focus}”对应的任务，请确认要继续推进的对象？`,
      missing: "continueTarget",
    };
  }
  if (focusTasks.length > 1) {
    return {
      kind: "clarify",
      goalId: goal.id,
      question: `“${focus ?? ""}”匹配到多个任务：${focusTasks
        .map((task) => task.id)
        .join("、")}；请确认要继续推进哪一个？`,
      missing: "continueTarget",
    };
  }
  const focusIds = new Set(focusTasks.map((task) => task.id));
  const deferredTasks = deferred?.subject
    ? matchTasks(deferred.subject, tasks).filter((task) => !focusIds.has(task.id))
    : [];
  if (deferred?.subject && deferredTasks.length === 0) {
    return {
      kind: "clarify",
      goalId: goal.id,
      question: `未找到与“${deferred.subject}”对应的任务，请确认要暂缓等待的对象？`,
      missing: "pauseTarget",
    };
  }
  if (deferredTasks.length > 1) {
    return {
      kind: "clarify",
      goalId: goal.id,
      question: `“${deferred?.subject ?? ""}”匹配到多个任务：${deferredTasks
        .map((task) => task.id)
        .join("、")}；请确认要暂缓等待哪一个？`,
      missing: "pauseTarget",
    };
  }

  const resumeCondition = deferred?.condition ? [resumeConditionText(deferred.condition)] : [];
  const directionConstraint = deferred?.subject
    ? deferred.condition
      ? `${deferred.subject}等待${deferred.condition}`
      : `${deferred.subject}暂缓`
    : undefined;
  const constraints = [...goal.constraints];
  if (directionConstraint && !constraints.includes(directionConstraint)) {
    constraints.push(directionConstraint);
  }
  const priorityNote = focus !== undefined ? `${focus}优先` : goal.priorityNote;

  const originalRef = `${goal.id}@${goal.revision}`;
  const hasAcceptanceChange = input.acceptanceChange !== undefined;
  const proposedAcceptance = hasAcceptanceChange ? input.acceptanceChange!.trim() : goal.acceptance;
  if (hasAcceptanceChange && !proposedAcceptance) throw new Error("invalid_acceptance");
  if (hasAcceptanceChange && /删除原验收|取消原验收|移除原验收|不要验收|无需验收/u.test(proposedAcceptance)) {
    throw new Error("invalid_acceptance");
  }
  const acceptance: ProposalAcceptance = {
    original: goal.acceptance,
    proposed: proposedAcceptance,
    originalRef,
    changed: proposedAcceptance !== goal.acceptance,
  };
  const proposed: GoalFields = {
    title: goal.title,
    owner: goal.owner,
    acceptance: proposedAcceptance,
    priority: goal.priority,
    constraints,
    ...(priorityNote ? { priorityNote } : {}),
  };
  const noChange = goalFieldsEqual(goal, proposed);
  const proposalId =
    input.proposalId ?? `prop-${digestValue(["proposal", goal.id, textValue, input.decider]).slice(0, 16)}`;

  const coreParts: string[] = [];
  if (focus !== undefined) coreParts.push(focus);
  if (deferred?.subject) coreParts.push(`${focus !== undefined ? "后续 " : ""}${deferred.subject}`);
  const core = coreParts.length > 0 ? coreParts.join(" + ") : goal.title;
  const preserved: ProposalPreserved = {
    core: `产品核心：${core}`,
    items: [`产品核心：${core}`, "原验收项全部保留"],
    originalAcceptance: goal.acceptance,
    originalAcceptanceRef: originalRef,
    acceptance,
  };

  const keepOriginalOrder = [
    ...focusTasks.map((task) => `${task.id} 原单保留，不重发`),
    ...deferredTasks.map((task) => `${task.id} 原单保留，不取消`),
  ];

  const affected: ProposalAffected[] = [];
  const goalImpactParts: string[] = [];
  if (focus !== undefined) goalImpactParts.push(`继续推进：${focus}优先`);
  if (deferred?.subject) {
    goalImpactParts.push(
      `暂缓等待：${deferred.subject}${resumeCondition[0] ? `（恢复条件：${resumeCondition[0]}）` : ""}`,
    );
  }
  if (hasAcceptanceChange) {
    goalImpactParts.push(`验收条件显式变更：${goal.acceptance} → ${proposedAcceptance}（保留原验收引用 ${originalRef}）`);
  } else {
    goalImpactParts.push("原验收条件保留");
  }
  affected.push({
    objectId: goal.id,
    objectType: "goal",
    effect: "adjust",
    impact: goalImpactParts.join("；"),
  });
  for (const task of focusTasks) {
    affected.push({
      objectId: task.id,
      objectType: "task",
      effect: "continue",
      impact: "继续按原单推进，不重发原单",
    });
  }
  for (const task of deferredTasks) {
    affected.push({
      objectId: task.id,
      objectType: "task",
      effect: "pause",
      impact: `暂缓新增派发，原单保留，不取消在制工作${resumeCondition[0] ? `；恢复条件：${resumeCondition[0]}` : ""}`,
    });
  }

  const unaffected: string[] = [];
  for (const task of focusTasks) {
    unaffected.push(
      task.status === "completed" ? `${task.id} 已完成成果` : `${task.id} 在制/原单不受影响`,
    );
  }
  const affectedIds = new Set([...focusTasks, ...deferredTasks].map((task) => task.id));
  for (const task of tasks) {
    if (affectedIds.has(task.id)) continue;
    unaffected.push(task.status === "completed" ? `${task.id} 已完成成果` : `${task.id} 未受影响`);
  }
  unaffected.push("原验收项");

  const confirmDigest = digestValue([
    "goalProposalPreview",
    goal.id,
    goal.revision,
    textValue,
    input.decider,
    proposalId,
    hasAcceptanceChange ? input.acceptanceChange : null,
    proposed,
    focusTasks.map((task) => task.id),
    deferredTasks.map((task) => task.id),
    resumeCondition,
    unaffected,
    affected,
  ]);

  return {
    kind: "preview",
    proposalId,
    goalId: goal.id,
    baseRevision: goal.revision,
    decider: input.decider,
    text: textValue,
    continue: focusTasks.map((task) => task.id),
    pause: deferredTasks.map((task) => task.id),
    keepOriginalOrder,
    resumeCondition,
    preserved,
    affected,
    unaffected,
    onBack: PROPOSAL_BACK_MESSAGE,
    acceptanceChange: hasAcceptanceChange ? acceptance : null,
    proposed,
    noChange,
    confirmDigest,
  };
}
