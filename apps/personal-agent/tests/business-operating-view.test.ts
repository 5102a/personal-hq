import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.ts";
import { execute } from "../src/commands.ts";

const GOAL_ID = "spatial-device-viewing";
const PROJECT_ID = "spatial-workbench-synthetic";
const OTHER_PROJECT_ID = "other-project-synthetic";

function openStore(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pa-operating-view-"));
  const stores: Store[] = [];
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return {
    dir,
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
    title: "Spatial Workbench 支持跨设备观看",
    owner: "spatial-lead-synthetic",
    priority: 10,
    acceptance: "PICO 本地影音可在真机播放；AD 串流在新版 SDK 下接入",
    constraints: ["不得重发已受理任务"],
    decider: "user-synthetic",
  });
}

function seedB1(store: Store, synthetic = true) {
  store.record({
    op: "source",
    id: "synthetic-focus-001",
    label: "离线测试回执",
    kind: "test_receipt_synthetic",
    state: "fresh",
    lastCheckedAt: "2026-12-20T09:00:00Z",
    goalId: GOAL_ID,
    locator: "synthetic/receipts/focus-001",
    synthetic,
  });
  store.record({
    op: "source",
    id: "synthetic-blocker-001",
    label: "SDK 兼容清单",
    kind: "sdk_matrix_synthetic",
    state: "fresh",
    lastCheckedAt: "2026-12-20T09:10:00Z",
    goalId: GOAL_ID,
    synthetic,
  });
  store.record({
    op: "source",
    id: "synthetic-decision-001",
    label: "待决定事项记录",
    kind: "decision_note_synthetic",
    state: "fresh",
    lastCheckedAt: "2026-12-20T09:20:00Z",
    goalId: GOAL_ID,
    locator: "https://example.invalid/decisions/decision-ad-stream",
    synthetic,
  });
  store.record({
    op: "source",
    id: "synthetic-device-farm",
    label: "设备农场",
    kind: "device_farm_synthetic",
    state: "stale",
    lastCheckedAt: "2026-12-20T08:00:00Z",
    synthetic,
  });
  store.record({
    op: "focusDelivery",
    id: "focus-pico-local-av",
    goalId: GOAL_ID,
    taskId: "pico-local-av",
    title: "PICO 本地影音首版",
    owner: "spatial-device-worker-synthetic",
    progressEvidence: ["离线测试通过（合成回执）", "真机验证待执行"],
    nextStep: "继续 PICO 本地影音，AD 串流保持等待",
    sourceRef: "synthetic-focus-001",
    synthetic,
  });
  store.record({
    op: "blocker",
    id: "blocker-ad-sdk",
    goalId: GOAL_ID,
    title: "新版 AD SDK 尚未就绪",
    blocks: "ad-stream-wait-new-sdk",
    owner: "spatial-lead-synthetic",
    sourceRef: "synthetic-blocker-001",
    synthetic,
  });
  store.record({
    op: "decision",
    id: "decision-ad-stream",
    goalId: GOAL_ID,
    sourceRef: "synthetic-decision-001",
    summary: "是否允许 AD 串流降级到旧版协议",
    synthetic,
  });
}

function seedB2(store: Store, synthetic = true) {
  store.record({
    op: "project",
    id: PROJECT_ID,
    goalId: GOAL_ID,
    title: "Spatial Workbench 项目",
    owner: "spatial-lead-synthetic",
    synthetic,
  });
  store.record({
    op: "project",
    id: OTHER_PROJECT_ID,
    goalId: GOAL_ID,
    title: "其他项目（合成）",
    owner: "other-owner-synthetic",
    synthetic,
  });
  store.record({
    op: "keyResult",
    id: "kr-local-av",
    projectId: PROJECT_ID,
    title: "PICO 本地影音可用",
    acceptanceItem: "PICO 本地影音可在真机播放",
    synthetic,
  });
  store.record({
    op: "keyResult",
    id: "kr-ad-stream",
    projectId: PROJECT_ID,
    title: "AD 串流可接入",
    acceptanceItem: "AD 串流在新版 SDK 下接入",
    synthetic,
  });
  store.record({
    op: "task",
    id: "pico-local-av",
    goalId: GOAL_ID,
    projectId: PROJECT_ID,
    keyResultId: "kr-local-av",
    title: "PICO 本地影音播放",
    owner: "spatial-device-worker-synthetic",
    synthetic,
  });
  store.record({
    op: "task",
    id: "ad-stream-wait-new-sdk",
    goalId: GOAL_ID,
    projectId: PROJECT_ID,
    keyResultId: "kr-ad-stream",
    title: "AD 串流接入",
    owner: "spatial-lead-synthetic",
    synthetic,
  });
  store.record({
    op: "task",
    id: "task-av",
    goalId: GOAL_ID,
    projectId: PROJECT_ID,
    title: "本地影音播放",
    owner: "worker-a-synthetic",
    synthetic,
  });
  store.record({
    op: "task",
    id: "task-av-other",
    goalId: GOAL_ID,
    projectId: OTHER_PROJECT_ID,
    title: "本地影音播放",
    owner: "worker-b-synthetic",
    synthetic,
  });
  store.record({
    op: "unassignedTask",
    id: "unassigned-hotfix-synthetic",
    title: "无归属临时修复",
    synthetic,
  });
  store.record({
    op: "artifact",
    id: "candidate-pico-local-av-v1",
    taskId: "pico-local-av",
    kind: "apk-synthetic",
    referencedBy: ["pico-local-av", "pico-local-av"],
    synthetic,
  });
}

function seedFull(store: Store) {
  seedGoal(store);
  seedB2(store);
  seedB1(store);
}

test("B1 operating home answers the five questions with clickable sources and stale lastCheckedAt", t => {
  const { open } = openStore(t);
  const store = open();
  seedFull(store);
  const beforeSequence = store.brief().sequence;
  const view = store.operatingView();
  assert.equal(store.brief().sequence, beforeSequence, "read-only derivation must not write");

  assert.equal(view.schema, "pa-operating-view/v1");
  assert.equal(view.origin, "synthetic");
  assert.equal(view.home.origin, "synthetic");

  const goal = view.home.currentGoal;
  assert.equal(goal.status, "known");
  assert.equal(goal.goalId, GOAL_ID);
  assert.equal(goal.title, "Spatial Workbench 支持跨设备观看");
  assert.equal(goal.owner, "spatial-lead-synthetic");
  assert.deepEqual(goal.sourceRefs, ["synthetic-focus-001", `goal-record:${GOAL_ID}`]);
  assert.ok(goal.sources.every((source) => source.found));
  assert.equal(goal.sources[0]?.lastCheckedAt, "2026-12-20T09:00:00Z");
  assert.equal(goal.sources[0]?.locator, "synthetic/receipts/focus-001");

  const focus = view.home.focusDelivery;
  assert.equal(focus.status, "known");
  assert.equal(focus.focusId, "focus-pico-local-av");
  assert.equal(focus.taskId, "pico-local-av");
  assert.equal(focus.title, "PICO 本地影音首版");
  assert.equal(focus.owner, "spatial-device-worker-synthetic");
  assert.deepEqual(focus.sourceRefs, ["synthetic-focus-001"]);
  assert.equal(focus.sources[0]?.id, "synthetic-focus-001");
  assert.equal(focus.sources[0]?.locator, "synthetic/receipts/focus-001");

  assert.equal(view.home.progressEvidence.status, "known");
  assert.deepEqual(view.home.progressEvidence.items, [
    "离线测试通过（合成回执）",
    "真机验证待执行",
  ]);
  assert.equal(view.home.progressEvidence.sources[0]?.id, "synthetic-focus-001");

  assert.equal(view.home.blocker.status, "known");
  assert.equal(view.home.blocker.blockerId, "blocker-ad-sdk");
  assert.equal(view.home.blocker.title, "新版 AD SDK 尚未就绪");
  assert.equal(view.home.blocker.blocks, "ad-stream-wait-new-sdk");
  assert.equal(view.home.blocker.owner, "spatial-lead-synthetic");
  assert.equal(view.home.blocker.sources[0]?.id, "synthetic-blocker-001");

  assert.equal(view.home.nextStep.status, "known");
  assert.equal(view.home.nextStep.text, "继续 PICO 本地影音，AD 串流保持等待");

  assert.equal(view.home.owner.status, "known");
  assert.deepEqual(
    view.home.owner.owners.map((owner) => owner.owner),
    ["spatial-device-worker-synthetic", "spatial-lead-synthetic"],
  );
  assert.deepEqual(view.home.owner.owners[1]?.roles, ["阻塞", "目标"]);

  assert.equal(view.home.pendingDecision.status, "known");
  assert.equal(view.home.pendingDecision.decisionId, "decision-ad-stream");
  assert.equal(view.home.pendingDecision.title, "是否允许 AD 串流降级到旧版协议");
  assert.equal(view.home.pendingDecision.sourceRef, "synthetic-decision-001");
  assert.equal(
    view.home.pendingDecision.sources[0]?.locator,
    "https://example.invalid/decisions/decision-ad-stream",
  );

  assert.equal(view.home.staleSources.length, 1);
  const stale = view.home.staleSources[0];
  assert.equal(stale?.id, "synthetic-device-farm");
  assert.equal(stale?.state, "stale");
  assert.equal(stale?.lastCheckedAt, "2026-12-20T08:00:00Z");
  assert.equal(stale?.origin, "synthetic");
});

test("B2 goal tree traces goal→project→KR→acceptance→task→artifact, keeps unassigned and dedupes references", t => {
  const { open } = openStore(t);
  const store = open();
  seedFull(store);
  const view = store.operatingView();
  const { tree } = view;

  assert.equal(tree.origin, "synthetic");
  assert.equal(tree.counts.goals, 1);
  assert.equal(tree.counts.projects, 2);
  assert.equal(tree.counts.keyResults, 2);
  assert.equal(tree.counts.acceptanceItems, 2);
  assert.equal(tree.counts.tasks, 5);
  assert.equal(tree.counts.artifacts, 1);
  assert.equal(tree.counts.unassigned, 1);
  assert.equal(tree.counts.uniqueAssociations, 1);
  assert.equal(tree.counts.duplicateReferences, 1);

  const goal = tree.goals[0];
  assert.equal(goal?.id, GOAL_ID);
  const spatialProject = goal?.projects.find((project) => project.id === PROJECT_ID);
  assert.ok(spatialProject);
  const krLocal = spatialProject.keyResults.find((kr) => kr.id === "kr-local-av");
  assert.equal(krLocal?.title, "PICO 本地影音可用");
  assert.equal(krLocal?.acceptance.title, "PICO 本地影音可在真机播放");
  assert.equal(krLocal?.acceptance.tasks.length, 1);
  const localTask = krLocal?.acceptance.tasks[0];
  assert.equal(localTask?.id, "pico-local-av");
  assert.equal(localTask?.identity, `project:${PROJECT_ID}:task:pico-local-av`);
  assert.equal(localTask?.artifacts.length, 1);
  assert.equal(localTask?.artifacts[0]?.id, "candidate-pico-local-av-v1");
  assert.equal(localTask?.artifacts[0]?.kind, "apk-synthetic");
  assert.equal(localTask?.artifacts[0]?.identity, "artifact:candidate-pico-local-av-v1");

  const krAd = spatialProject.keyResults.find((kr) => kr.id === "kr-ad-stream");
  assert.equal(krAd?.acceptance.title, "AD 串流在新版 SDK 下接入");
  assert.equal(krAd?.acceptance.tasks[0]?.id, "ad-stream-wait-new-sdk");

  assert.equal(tree.unassignedTasks.length, 1);
  const orphan = tree.unassignedTasks[0];
  assert.equal(orphan?.id, "unassigned-hotfix-synthetic");
  assert.equal(orphan?.title, "无归属临时修复");
  assert.equal(orphan?.goalId, null);
  assert.equal(orphan?.reason, "unassigned_goal");
  assert.equal(orphan?.identity, "unassigned:none:task:unassigned-hotfix-synthetic");

  const kinds = tree.exceptions.map((item) => item.kind).sort();
  assert.deepEqual(kinds, ["cross_project_same_title", "duplicate_reference", "unassigned_task"]);
  const duplicate = tree.exceptions.find((item) => item.kind === "duplicate_reference");
  assert.equal(duplicate?.taskId, "pico-local-av");
  assert.equal(duplicate?.artifactId, "candidate-pico-local-av-v1");
  assert.equal(duplicate?.occurrences, 2);
  const unassignedException = tree.exceptions.find((item) => item.kind === "unassigned_task");
  assert.equal(unassignedException?.taskId, "unassigned-hotfix-synthetic");

  assert.equal(tree.associations.strategy, "project_scoped_stable_id");
  assert.equal(tree.associations.unique.length, 1);
  assert.deepEqual(tree.associations.unique[0], {
    identity: `association:project:${PROJECT_ID}:pico-local-av:candidate-pico-local-av-v1`,
    projectId: PROJECT_ID,
    taskId: "pico-local-av",
    artifactId: "candidate-pico-local-av-v1",
    occurrences: 2,
  });
});

test("same-title tasks in different projects stay distinct and are listed as a cross-project exception", t => {
  const { open } = openStore(t);
  const store = open();
  seedFull(store);
  const { tree } = store.operatingView();
  const goal = tree.goals[0]!;
  const spatial = goal.projects.find((project) => project.id === PROJECT_ID)!;
  const other = goal.projects.find((project) => project.id === OTHER_PROJECT_ID)!;
  const spatialSameTitle = spatial.unlinkedTasks.find((task) => task.id === "task-av");
  const otherSameTitle = other.unlinkedTasks.find((task) => task.id === "task-av-other");
  assert.equal(spatialSameTitle?.title, "本地影音播放");
  assert.equal(otherSameTitle?.title, "本地影音播放");
  assert.notEqual(spatialSameTitle?.identity, otherSameTitle?.identity);
  assert.equal(spatialSameTitle?.projectId, PROJECT_ID);
  assert.equal(otherSameTitle?.projectId, OTHER_PROJECT_ID);
  assert.equal(spatial.unlinkedTasks.some((task) => task.id === "task-av-other"), false);
  assert.equal(other.unlinkedTasks.some((task) => task.id === "task-av"), false);

  const sameTitle = tree.exceptions.find((item) => item.kind === "cross_project_same_title");
  assert.equal(sameTitle?.title, "本地影音播放");
  assert.deepEqual([...(sameTitle?.identities ?? [])].sort(), [
    `project:${OTHER_PROJECT_ID}:task:task-av-other`,
    `project:${PROJECT_ID}:task:task-av`,
  ]);
  assert.equal(tree.counts.tasks, 5);
});

test("missing or unreachable sources fail closed to unknown while stale sources keep lastCheckedAt", t => {
  const { open } = openStore(t);
  const empty = open().operatingView();
  assert.equal(empty.origin, "unknown");
  assert.equal(empty.home.origin, "unknown");
  assert.equal(empty.home.currentGoal.status, "unknown");
  assert.equal(empty.home.currentGoal.goalId, null);
  assert.equal(empty.home.currentGoal.title, null);
  assert.equal(empty.home.focusDelivery.status, "unknown");
  assert.equal(empty.home.focusDelivery.focusId, null);
  assert.equal(empty.home.focusDelivery.taskId, null);
  assert.equal(empty.home.focusDelivery.title, null);
  assert.equal(empty.home.focusDelivery.owner, null);
  assert.deepEqual(empty.home.progressEvidence.items, []);
  assert.equal(empty.home.blocker.title, null);
  assert.equal(empty.home.nextStep.text, null);
  assert.deepEqual(empty.home.owner.owners, []);
  assert.equal(empty.home.pendingDecision.title, null);
  assert.deepEqual(empty.home.staleSources, []);
  assert.equal(empty.tree.goals.length, 0);
  assert.deepEqual(empty.tree.counts, {
    goals: 0,
    projects: 0,
    keyResults: 0,
    acceptanceItems: 0,
    tasks: 0,
    artifacts: 0,
    unassigned: 0,
    uniqueAssociations: 0,
    duplicateReferences: 0,
  });

  const { open: openSecond } = openStore(t);
  const isolated = openSecond();
  isolated.record({
    op: "goal",
    id: GOAL_ID,
    title: "孤立目标",
    owner: "lead-synthetic",
    acceptance: "验收",
  });
  isolated.record({
    op: "source",
    id: "synthetic-device-farm",
    label: "设备农场",
    kind: "device_farm_synthetic",
    state: "stale",
    lastCheckedAt: "2026-12-20T08:00:00Z",
    synthetic: true,
  });
  isolated.record({
    op: "focusDelivery",
    id: "focus-missing-source",
    goalId: GOAL_ID,
    title: "缺失来源重点交付",
    owner: "worker-missing-synthetic",
    progressEvidence: ["不应显示为已知答案"],
    nextStep: "不应显示为已知下一步",
    sourceRef: "missing-source-ref",
    synthetic: true,
  });
  isolated.record({
    op: "decision",
    id: "decision-stale",
    goalId: GOAL_ID,
    sourceRef: "synthetic-device-farm",
    summary: "基于过期来源的决定",
    synthetic: true,
  });
  const missing = isolated.operatingView();
  assert.equal(missing.home.currentGoal.status, "unknown");
  assert.equal(missing.home.currentGoal.goalId, null);
  assert.equal(missing.home.currentGoal.owner, null);
  assert.equal(missing.home.currentGoal.sources[0]?.found, false);
  assert.equal(missing.home.focusDelivery.status, "unknown");
  assert.equal(missing.home.focusDelivery.focusId, null);
  assert.equal(missing.home.focusDelivery.taskId, null);
  assert.equal(missing.home.focusDelivery.title, null);
  assert.equal(missing.home.focusDelivery.owner, null);
  assert.equal(missing.home.progressEvidence.status, "unknown");
  assert.deepEqual(missing.home.progressEvidence.items, []);
  assert.equal(missing.home.nextStep.status, "unknown");
  assert.equal(missing.home.nextStep.text, null);
  assert.equal(missing.home.owner.status, "unknown");
  assert.deepEqual(missing.home.owner.owners, []);
  assert.equal(missing.home.staleSources.length, 1);
  assert.equal(missing.home.staleSources[0]?.id, "synthetic-device-farm");
  assert.equal(missing.home.staleSources[0]?.lastCheckedAt, "2026-12-20T08:00:00Z");

  const staleStore = openStore(t).open();
  staleStore.record({
    op: "goal",
    id: GOAL_ID,
    title: "仅过期来源的目标",
    owner: "lead-synthetic",
    acceptance: "验收",
  });
  staleStore.record({
    op: "source",
    id: "stale-source",
    label: "过期来源",
    kind: "test_receipt_synthetic",
    state: "stale",
    lastCheckedAt: null,
    synthetic: false,
  });
  staleStore.record({
    op: "focusDelivery",
    id: "focus-stale",
    goalId: GOAL_ID,
    title: "过期来源重点交付",
    owner: "worker-synthetic",
    progressEvidence: ["过期证据"],
    nextStep: "等待核对",
    sourceRef: "stale-source",
    synthetic: false,
  });
  staleStore.record({
    op: "decision",
    id: "decision-stale",
    goalId: GOAL_ID,
    sourceRef: "stale-source",
    summary: "引用过期来源的待决定事项",
    synthetic: false,
  });
  const staleView = staleStore.operatingView();
  assert.equal(staleView.home.origin, "real");
  assert.equal(staleView.home.currentGoal.status, "stale");
  assert.equal(staleView.home.currentGoal.goalId, GOAL_ID);
  assert.equal(staleView.home.currentGoal.sources[0]?.state, "stale");
  assert.equal(staleView.home.currentGoal.sources[0]?.lastCheckedAt, null);
  assert.equal(staleView.home.focusDelivery.status, "stale");
  assert.equal(staleView.home.focusDelivery.title, "过期来源重点交付");
  assert.equal(staleView.home.focusDelivery.focusId, "focus-stale");
  assert.equal(staleView.home.pendingDecision.status, "stale");
  assert.equal(staleView.home.pendingDecision.title, "引用过期来源的待决定事项");
  assert.equal(staleView.home.staleSources[0]?.lastCheckedAt, null);

  staleStore.record({
    op: "source",
    id: "unreachable-source",
    label: "不可达来源",
    kind: "remote_probe_synthetic",
    state: "unreachable",
    lastCheckedAt: "2026-12-20T07:00:00Z",
    synthetic: false,
  });
  staleStore.record({
    op: "focusDelivery",
    id: "focus-unreachable",
    goalId: GOAL_ID,
    title: "不可达来源重点交付",
    owner: "worker-synthetic",
    progressEvidence: ["不可达证据"],
    nextStep: "等待恢复",
    sourceRef: "unreachable-source",
    synthetic: false,
  });
  const { open: openThird } = openStore(t);
  const unreachableOnly = openThird();
  unreachableOnly.record({
    op: "goal",
    id: GOAL_ID,
    title: "仅不可达来源的目标",
    owner: "lead-synthetic",
    acceptance: "验收",
  });
  unreachableOnly.record({
    op: "source",
    id: "unreachable-source",
    label: "不可达来源",
    kind: "remote_probe_synthetic",
    state: "unreachable",
    lastCheckedAt: "2026-12-20T07:00:00Z",
    synthetic: false,
  });
  unreachableOnly.record({
    op: "focusDelivery",
    id: "focus-unreachable",
    goalId: GOAL_ID,
    title: "不可达来源重点交付",
    owner: "worker-synthetic",
    progressEvidence: ["不可达证据"],
    nextStep: "等待恢复",
    sourceRef: "unreachable-source",
    synthetic: false,
  });
  const unreachable = unreachableOnly.operatingView();
  assert.equal(unreachable.home.currentGoal.status, "unknown");
  assert.equal(unreachable.home.currentGoal.goalId, null);
  assert.equal(unreachable.home.progressEvidence.status, "unknown");
  assert.deepEqual(unreachable.home.progressEvidence.items, []);
  assert.equal(unreachable.home.nextStep.text, null);
  assert.equal(unreachable.home.staleSources[0]?.state, "unreachable");
  assert.equal(unreachable.home.staleSources[0]?.lastCheckedAt, "2026-12-20T07:00:00Z");
});

test("derivation is deterministic across calls and reopened stores, and origin distinguishes synthetic from real", t => {
  const { open, dir } = openStore(t);
  const store = open();
  seedFull(store);
  const first = store.operatingView();
  const second = store.operatingView();
  assert.deepEqual(second, first);
  const reopened = new Store(dir);
  try {
    assert.deepEqual(reopened.operatingView(), first);
  } finally {
    reopened.close();
  }

  const { open: openReal } = openStore(t);
  const real = openReal();
  seedGoal(real);
  seedB2(real, false);
  seedB1(real, false);
  const realView = real.operatingView();
  assert.equal(realView.origin, "real");
  assert.equal(realView.home.origin, "real");
  assert.equal(realView.tree.origin, "real");
  assert.equal(realView.home.staleSources[0]?.origin, "real");

  const { open: openMixed } = openStore(t);
  const mixed = openMixed();
  seedGoal(mixed);
  seedB2(mixed, false);
  seedB1(mixed, true);
  assert.equal(mixed.operatingView().origin, "mixed");
});

test("commands.execute dispatches operatingView and record ops while preserving original validation", async t => {
  const { open } = openStore(t);
  const store = open();
  const goal = { op: "goal", id: "g", title: "Goal", acceptance: "Done" };
  assert.equal((await execute(store, goal)).id, "g");
  await execute(store, {
    op: "project",
    id: "p",
    goalId: "g",
    title: "Project",
    synthetic: true,
  });
  await execute(store, {
    op: "keyResult",
    id: "kr",
    projectId: "p",
    title: "KR",
    acceptanceItem: "Acceptance",
    synthetic: true,
  });
  await execute(store, {
    op: "task",
    id: "t",
    goalId: "g",
    projectId: "p",
    keyResultId: "kr",
    title: "Task",
    owner: "hq",
    synthetic: true,
  });
  await execute(store, {
    op: "unassignedTask",
    id: "orphan",
    title: "Orphan",
    synthetic: true,
  });
  const view = await execute(store, { op: "operatingView" });
  assert.equal(view.tree.counts.tasks, 2);
  assert.equal(view.tree.unassignedTasks[0]?.id, "orphan");

  await execute(store, {
    op: "unassignedTask",
    id: "orphan-null",
    title: "Orphan null",
    goalId: null,
    synthetic: true,
  });
  const withNullGoal = await execute(store, { op: "operatingView" });
  const orphanNull = withNullGoal.tree.unassignedTasks.find(
    (task: { id: string; goalId: string | null; reason: string }) => task.id === "orphan-null",
  );
  assert.ok(orphanNull);
  assert.equal(orphanNull.goalId, null);
  assert.equal(orphanNull.reason, "unassigned_goal");

  await assert.rejects(
    () =>
      execute(store, {
        op: "unassignedTask",
        id: "orphan-bad-goal",
        title: "x",
        goalId: "g",
      }),
    /invalid_input/,
  );
  await assert.rejects(
    () =>
      execute(store, {
        op: "unassignedTask",
        id: "orphan-bad-goal-type",
        title: "x",
        goalId: 3,
      }),
    /invalid_input/,
  );

  await assert.rejects(() => execute(store, { op: "operatingView", extra: true }));
  await assert.rejects(() => execute(store, { op: "task", id: "bad", goalId: "missing", title: "x" }), /unknown_goal/);
  await assert.rejects(() => execute(store, { op: "task", id: "bad2", title: "x" }), /unknown_goal|invalid_input/);
  await assert.rejects(() => execute(store, { op: "project", id: "p2", goalId: "missing", title: "x" }), /unknown_goal/);
  await assert.rejects(
    () =>
      execute(store, {
        op: "task",
        id: "bad3",
        goalId: "g",
        title: "x",
        projectId: "missing-project",
      }),
    /unknown_project/,
  );
  await assert.rejects(
    () =>
      execute(store, {
        op: "task",
        id: "bad4",
        goalId: "g",
        title: "x",
        projectId: "p",
        keyResultId: "missing-kr",
      }),
    /invalid_dependency/,
  );
  await assert.rejects(
    () =>
      execute(store, {
        op: "source",
        id: "bad-source",
        label: "x",
        kind: "k",
        state: "unknown-state",
        lastCheckedAt: "2026-12-20T08:00:00Z",
      }),
    /invalid_input/,
  );
  await assert.rejects(
    () =>
      execute(store, {
        op: "source",
        id: "bad-time",
        label: "x",
        kind: "k",
        state: "fresh",
        lastCheckedAt: "not-a-timestamp",
      }),
    /invalid_input/,
  );
  for (const badLocator of [
    "javascript:alert(1)",
    "data:text/html,x",
    "file:///C:/secret",
    "https://example.invalid/a b",
    " padded",
    "a".repeat(513),
    3,
  ]) {
    await assert.rejects(
      () =>
        execute(store, {
          op: "source",
          id: "bad-locator",
          label: "x",
          kind: "k",
          state: "fresh",
          lastCheckedAt: "2026-12-20T08:00:00Z",
          locator: badLocator,
        }),
      /invalid_input/,
    );
  }
  await assert.rejects(
    () =>
      execute(store, {
        op: "artifact",
        id: "a-bad",
        taskId: "missing-task",
        kind: "apk-synthetic",
      }),
    /unknown_task/,
  );
  await assert.rejects(
    () =>
      execute(store, {
        op: "artifact",
        id: "a-bad-ref",
        taskId: "t",
        kind: "apk-synthetic",
        referencedBy: ["missing-task"],
      }),
    /unknown_task/,
  );
  await assert.rejects(
    () =>
      execute(store, {
        op: "focusDelivery",
        id: "focus-bad",
        goalId: "g",
        title: "x",
        owner: "hq",
        progressEvidence: "not-an-array",
        nextStep: "x",
        sourceRef: "src",
      }),
    /invalid_input/,
  );
  await assert.rejects(
    () =>
      execute(store, {
        op: "project",
        id: "p",
        goalId: "g",
        title: "Changed",
      }),
    /id_conflict/,
  );
  const replay = await execute(store, {
    op: "project",
    id: "p",
    goalId: "g",
    title: "Project",
    synthetic: true,
  });
  assert.equal(replay.id, "p");
});

test("source locator round-trips as snapshot text while unsafe schemes and overlong values fail closed", async t => {
  const { open } = openStore(t);
  const store = open();
  seedGoal(store);
  await execute(store, {
    op: "source",
    id: "locator-https",
    label: "安全外链记录",
    kind: "test_receipt_synthetic",
    state: "stale",
    lastCheckedAt: "2026-12-20T08:00:00Z",
    locator: "https://example.invalid/receipts/1",
    synthetic: true,
  });
  await execute(store, {
    op: "source",
    id: "locator-relative",
    label: "相对定位记录",
    kind: "test_receipt_synthetic",
    state: "stale",
    lastCheckedAt: "2026-12-20T08:00:00Z",
    locator: "receipts/focus-001",
    synthetic: true,
  });
  const view = store.operatingView();
  const byId = new Map(view.home.staleSources.map((source) => [source.id, source]));
  assert.equal(byId.get("locator-https")?.locator, "https://example.invalid/receipts/1");
  assert.equal(byId.get("locator-relative")?.locator, "receipts/focus-001");
});

test("bidirectional task and artifact registration counts one association while same-side duplicates stay visible", t => {
  const { open } = openStore(t);
  const store = open();
  seedGoal(store);
  store.record({
    op: "project",
    id: PROJECT_ID,
    goalId: GOAL_ID,
    title: "Spatial Workbench 项目",
    owner: "spatial-lead-synthetic",
    synthetic: true,
  });
  store.record({
    op: "task",
    id: "t-both",
    goalId: GOAL_ID,
    projectId: PROJECT_ID,
    title: "双向登记任务",
    owner: "worker-a-synthetic",
    artifactRefs: ["a-both"],
    synthetic: true,
  });
  store.record({
    op: "artifact",
    id: "a-both",
    taskId: "t-both",
    kind: "apk-synthetic",
    referencedBy: ["t-both"],
    synthetic: true,
  });
  const single = store.operatingView().tree;
  assert.equal(single.counts.uniqueAssociations, 1);
  assert.equal(single.counts.duplicateReferences, 0);
  assert.equal(single.associations.unique[0]?.occurrences, 1);
  assert.equal(
    single.exceptions.some((item) => item.kind === "duplicate_reference"),
    false,
  );
  assert.equal(single.exceptions.some((item) => item.kind === "missing_artifact"), false);
  assert.equal(single.exceptions.some((item) => item.kind === "missing_task"), false);

  const { open: openSecond } = openStore(t);
  const duplicated = openSecond();
  seedGoal(duplicated);
  duplicated.record({
    op: "project",
    id: PROJECT_ID,
    goalId: GOAL_ID,
    title: "Spatial Workbench 项目",
    owner: "spatial-lead-synthetic",
    synthetic: true,
  });
  duplicated.record({
    op: "task",
    id: "t-dup",
    goalId: GOAL_ID,
    projectId: PROJECT_ID,
    title: "两侧重复任务",
    owner: "worker-a-synthetic",
    artifactRefs: ["a-dup", "a-dup"],
    synthetic: true,
  });
  duplicated.record({
    op: "artifact",
    id: "a-dup",
    taskId: "t-dup",
    kind: "apk-synthetic",
    referencedBy: ["t-dup", "t-dup"],
    synthetic: true,
  });
  const both = duplicated.operatingView().tree;
  assert.equal(both.counts.uniqueAssociations, 1);
  assert.equal(both.counts.duplicateReferences, 1);
  assert.equal(both.associations.unique[0]?.occurrences, 2);
  const duplicate = both.exceptions.find((item) => item.kind === "duplicate_reference");
  assert.equal(duplicate?.occurrences, 2);
});

test("brief exposes unassigned tasks with goalId null while legacy task writes still require a goal", t => {
  const { open } = openStore(t);
  const store = open();
  store.record({ op: "goal", id: "g", title: "Goal", acceptance: "Done" });
  store.record({ op: "unassignedTask", id: "orphan", title: "无归属任务" });
  const brief = store.brief();
  const orphan = brief.tasks.find((task) => task.id === "orphan");
  assert.equal(orphan?.goalId, null);
  assert.equal(brief.goals[0]?.status, "open");
  assert.throws(
    () => store.record({ op: "task", id: "legacy", goalId: "missing", title: "Legacy" }),
    /unknown_goal/,
  );
});
