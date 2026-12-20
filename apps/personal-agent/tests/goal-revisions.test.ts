import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../src/store.ts";
import { execute } from "../src/commands.ts";
import { diffGoalFields, goalFieldsOf } from "../src/goal-adjustments.ts";

const GOAL_ID = "spatial-device-viewing";
const ACCEPTANCE =
  "PICO 本地影音可在真机播放；AD 串流路径保留；原有已通过验收项保留";
const ORIGINAL_CONSTRAINT = "不得重发已受理任务";

function openStore(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pa-goal-revisions-"));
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

function seedScenario(store: Store) {
  store.record({
    op: "goal",
    id: GOAL_ID,
    title: "Spatial Workbench 支持跨设备观看",
    owner: "spatial-lead-synthetic",
    priority: 10,
    acceptance: ACCEPTANCE,
    constraints: [ORIGINAL_CONSTRAINT],
    decider: "user-synthetic",
  });
  store.record({
    op: "task",
    id: "pico-local-av",
    goalId: GOAL_ID,
    title: "PICO 本地影音播放",
    owner: "spatial-device-worker-synthetic",
  });
  store.record({
    op: "task",
    id: "ad-stream-wait-new-sdk",
    goalId: GOAL_ID,
    title: "AD 串流接入",
    owner: "spatial-lead-synthetic",
  });
  store.update(store.task("pico-local-av"), "observed", {
    status: "in_progress",
    evidence: [{ artifact: "candidate-pico-local-av-v1" }],
  });
  store.update(store.task("ad-stream-wait-new-sdk"), "observed", {
    status: "waiting_external",
    exception: "新版 AD SDK 就绪并完成兼容核验",
  });
}

test("A1 natural-language revisions are append-only, idempotent and keep old revisions", t => {
  const { open } = openStore(t);
  const store = open();
  seedScenario(store);
  const initial = store.goal(GOAL_ID);
  assert.equal(initial.revision, 1);
  assert.equal(initial.owner, "spatial-lead-synthetic");
  assert.deepEqual(initial.constraints, [ORIGINAL_CONSTRAINT]);

  const first = store.goalDraft(
    "Spatial 先做本地影音优先，AD 串流等新版 SDK 再接",
    "user-synthetic",
  );
  assert.equal(first.kind, "draft");
  if (first.kind !== "draft") return;
  assert.equal(first.goalId, GOAL_ID);
  assert.equal(first.baseRevision, 1);
  assert.equal(first.proposedRevision, 2);
  assert.equal(first.draft.title, initial.title);
  assert.equal(first.draft.owner, initial.owner);
  assert.equal(first.draft.acceptance, initial.acceptance);
  assert.equal(first.draft.priorityNote, "本地影音优先");
  assert.deepEqual(first.draft.constraints, [ORIGINAL_CONSTRAINT, "AD 串流等待新版 SDK"]);
  assert.ok(first.diffLines.includes("constraints +1"));
  assert.ok(first.diffLines.includes("priorityNote +本地影音优先"));
  assert.ok(first.diffLines.includes("owner unchanged"));
  assert.ok(first.diffLines.includes("acceptance unchanged"));
  assert.equal(first.confirmDigest.length, 64);

  // Draft has zero side effects.
  assert.equal(store.goal(GOAL_ID).revision, 1);
  assert.equal(store.goalWorkspace().goals[0]?.revisions.length, 1);

  const confirmedFirst = store.goalReviseConfirm({
    goalId: first.goalId,
    text: "Spatial 先做本地影音优先，AD 串流等新版 SDK 再接",
    decider: "user-synthetic",
    idempotencyKey: "rev-turn-1",
    confirmDigest: first.confirmDigest,
  });
  assert.equal(confirmedFirst.kind, "revised");
  assert.equal(confirmedFirst.revision, 2);
  assert.equal(confirmedFirst.previousRevision, 1);
  assert.equal(confirmedFirst.replayed, false);

  // Replay with the same key is idempotent and appends nothing.
  const replayedFirst = store.goalReviseConfirm({
    goalId: first.goalId,
    text: "Spatial 先做本地影音优先，AD 串流等新版 SDK 再接",
    decider: "user-synthetic",
    idempotencyKey: "rev-turn-1",
    confirmDigest: first.confirmDigest,
  });
  assert.equal(replayedFirst.kind, "revised");
  assert.equal(replayedFirst.revision, 2);
  assert.equal(replayedFirst.replayed, true);
  assert.equal(store.goalWorkspace().goals[0]?.revisions.length, 2);

  // Same key, different request content must fail closed.
  assert.throws(
    () =>
      store.goalReviseConfirm({
        goalId: first.goalId,
        text: "再加一条限制：不要中断已经在制的 PICO 本地影音任务",
        decider: "user-synthetic",
        idempotencyKey: "rev-turn-1",
        confirmDigest: first.confirmDigest,
      }),
    /idempotency_conflict/,
  );

  // A stale draft token cannot confirm after the revision advanced.
  assert.throws(
    () =>
      store.goalReviseConfirm({
        goalId: first.goalId,
        text: "Spatial 先做本地影音优先，AD 串流等新版 SDK 再接",
        decider: "user-synthetic",
        idempotencyKey: "rev-stale",
        confirmDigest: first.confirmDigest,
      }),
    /proposal_mismatch/,
  );

  const second = store.goalDraft(
    "再加一条限制：不要中断已经在制的 PICO 本地影音任务",
    "user-synthetic",
  );
  assert.equal(second.kind, "draft");
  if (second.kind !== "draft") return;
  assert.equal(second.goalId, GOAL_ID);
  assert.equal(second.baseRevision, 2);
  assert.equal(second.proposedRevision, 3);
  assert.ok(second.diffLines.includes("constraints +1"));
  assert.deepEqual(second.draft.constraints, [
    ORIGINAL_CONSTRAINT,
    "AD 串流等待新版 SDK",
    "不中断在制的 PICO 本地影音任务",
  ]);
  assert.ok(second.diffLines.includes("acceptance unchanged"));
  assert.ok(second.diffLines.includes("owner unchanged"));

  const confirmedSecond = store.goalReviseConfirm({
    goalId: second.goalId,
    text: "再加一条限制：不要中断已经在制的 PICO 本地影音任务",
    decider: "user-synthetic",
    idempotencyKey: "rev-turn-2",
    confirmDigest: second.confirmDigest,
  });
  assert.equal(confirmedSecond.kind, "revised");
  assert.equal(confirmedSecond.revision, 3);
  assert.equal(confirmedSecond.previousRevision, 2);

  const workspace = store.goalWorkspace();
  assert.equal(workspace.goals.length, 1);
  const goal = workspace.goals[0]!;
  assert.equal(goal.revision, 3);
  assert.deepEqual(goal.constraints, [
    ORIGINAL_CONSTRAINT,
    "AD 串流等待新版 SDK",
    "不中断在制的 PICO 本地影音任务",
  ]);
  assert.equal(goal.priorityNote, "本地影音优先");
  assert.equal(goal.title, initial.title);
  assert.equal(goal.owner, initial.owner);
  assert.equal(goal.acceptance, initial.acceptance);
  assert.deepEqual(
    goal.revisions.map((revision) => revision.revision),
    [1, 2, 3],
  );
  assert.deepEqual(goal.revisions[0]?.constraints, [ORIGINAL_CONSTRAINT]);
  assert.equal(goal.revisions[0]?.previousRevision, null);
  assert.equal(goal.revisions[1]?.previousRevision, 1);
  assert.equal(goal.revisions[2]?.previousRevision, 2);
  assert.equal(goal.revisions[2]?.decider, "user-synthetic");
  assert.equal(goal.revisions[2]?.source, "natural_language_draft");
  assert.equal(goal.adjustments.length, 2);
  assert.equal(goal.adjustments[0]?.kind, "goal_revision");
  assert.equal(goal.adjustments[0]?.resultRevision, 2);
  assert.equal(goal.adjustments[1]?.resultRevision, 3);

  const cumulative = diffGoalFields(
    goalFieldsOf(goal.revisions[0]!),
    goalFieldsOf(goal.revisions[2]!),
  );
  assert.ok(cumulative.diffLines.includes("constraints +2"));
  assert.ok(cumulative.diffLines.includes("acceptance unchanged"));
  assert.ok(cumulative.diffLines.includes("owner unchanged"));

  // Existing brief/history shapes stay compatible; goal count stays one.
  const brief = store.brief();
  assert.equal(brief.goals.length, 1);
  assert.equal(brief.goals[0]?.id, GOAL_ID);
  assert.equal(brief.goals[0]?.acceptance, ACCEPTANCE);
  assert.equal(store.history(0).filter((entry) => entry.kind === "goal" && entry.action === "revised").length, 2);

  // A fresh store sees the same current and historical revisions.
  const reopened = open();
  assert.equal(reopened.goal(GOAL_ID).revision, 3);
  assert.equal(reopened.goalWorkspace().goals[0]?.revisions.length, 3);
});

test("A1 ambiguous or incomplete utterances only ask one question and never write", t => {
  const { open } = openStore(t);
  const store = open();
  store.record({
    op: "goal",
    id: "g-local",
    title: "Spatial 本地影音",
    owner: "owner-a",
    acceptance: "本地可播放",
    constraints: ["不得重发"],
  });
  store.record({
    op: "goal",
    id: "g-stream",
    title: "Spatial 远程串流",
    owner: "owner-b",
    acceptance: "远程串流可用",
    constraints: ["不得重发"],
  });
  const beforeSeq = store.brief().sequence;

  const ambiguous = store.goalDraft(
    "Spatial 先做本地影音优先，远程串流等待新版 SDK",
    "user-synthetic",
  );
  assert.equal(ambiguous.kind, "clarify");
  if (ambiguous.kind !== "clarify") return;
  assert.equal(ambiguous.missing, "goal");
  assert.equal((ambiguous.question.match(/[？?]/g) ?? []).length, 1);
  assert.ok(ambiguous.question.includes("g-local"));
  assert.ok(ambiguous.question.includes("g-stream"));
  assert.equal(store.brief().sequence, beforeSeq);

  const unknownTarget = store.goalDraft("再加一条限制：不要中断已经在制的任务", "user-synthetic");
  assert.equal(unknownTarget.kind, "clarify");
  if (unknownTarget.kind !== "clarify") return;
  assert.equal(unknownTarget.missing, "goal");
  assert.equal((unknownTarget.question.match(/[？?]/g) ?? []).length, 1);

  const noChange = store.goalDraft("Spatial 本地影音 你好", "user-synthetic", "g-local");
  assert.equal(noChange.kind, "clarify");
  if (noChange.kind !== "clarify") return;
  assert.equal(noChange.missing, "change");
  assert.equal(noChange.goalId, "g-local");
  assert.equal((noChange.question.match(/[？?]/g) ?? []).length, 1);

  // Explicit goalId disambiguates without rewriting another goal.
  const explicit = store.goalDraft("再加一条限制：不要中断已经在制的任务", "user-synthetic", "g-local");
  assert.equal(explicit.kind, "draft");
  if (explicit.kind !== "draft") return;
  assert.equal(explicit.goalId, "g-local");
  assert.equal(store.goalWorkspace().goals.find((goal) => goal.id === "g-local")?.revision, 1);
  assert.equal(store.goalWorkspace().goals.find((goal) => goal.id === "g-stream")?.revision, 1);
  assert.equal(store.brief().sequence, beforeSeq);

  assert.throws(
    () => store.goalDraft("再加一条限制：不要中断已经在制的任务", "user-synthetic", "missing-goal"),
    /unknown_goal/,
  );
});

test("C1 direction adjustment preview is read-only and confirm records impact, decider and original acceptance", t => {
  const { open } = openStore(t);
  const store = open();
  seedScenario(store);
  const beforeSeq = store.brief().sequence;
  const text = "本地影音优先，AD 串流等待新版 AD";

  const preview = store.goalProposalPreview({
    goalId: GOAL_ID,
    text,
    decider: "user-synthetic",
  });
  assert.equal(preview.kind, "preview");
  if (preview.kind !== "preview") return;
  assert.equal(preview.goalId, GOAL_ID);
  assert.equal(preview.baseRevision, 1);
  assert.equal(preview.decider, "user-synthetic");
  assert.deepEqual(preview.continue, ["pico-local-av"]);
  assert.deepEqual(preview.pause, ["ad-stream-wait-new-sdk"]);
  assert.deepEqual(preview.keepOriginalOrder, [
    "pico-local-av 原单保留，不重发",
    "ad-stream-wait-new-sdk 原单保留，不取消",
  ]);
  assert.deepEqual(preview.resumeCondition, ["新版 AD SDK 就绪且兼容核验通过"]);
  assert.equal(preview.preserved.core, "产品核心：本地影音 + 后续 AD 串流");
  assert.deepEqual(preview.preserved.items, [
    "产品核心：本地影音 + 后续 AD 串流",
    "原验收项全部保留",
  ]);
  assert.equal(preview.preserved.originalAcceptance, ACCEPTANCE);
  assert.equal(preview.preserved.originalAcceptanceRef, `${GOAL_ID}@1`);
  assert.equal(preview.preserved.acceptance.changed, false);
  assert.deepEqual(preview.unaffected, ["pico-local-av 在制/原单不受影响", "原验收项"]);
  assert.equal(preview.onBack, "原计划保持不变，无修改");
  assert.equal(preview.acceptanceChange, null);
  assert.equal(preview.noChange, false);
  assert.equal(preview.confirmDigest.length, 64);
  const goalAffected = preview.affected.find((item) => item.objectType === "goal");
  assert.ok(goalAffected?.impact.includes("继续推进：本地影音优先"));
  assert.ok(goalAffected?.impact.includes("暂缓等待：AD 串流"));
  assert.ok(goalAffected?.impact.includes("原验收条件保留"));
  assert.equal(
    preview.affected.find((item) => item.objectId === "pico-local-av")?.effect,
    "continue",
  );
  assert.equal(
    preview.affected.find((item) => item.objectId === "ad-stream-wait-new-sdk")?.effect,
    "pause",
  );

  // Preview and Back/return are pure reads: no revision, adjustment or history entry.
  assert.equal(store.goal(GOAL_ID).revision, 1);
  assert.equal(store.goalWorkspace().goals[0]?.revisions.length, 1);
  assert.equal(store.goalWorkspace().goals[0]?.adjustments.length, 0);
  assert.equal(store.brief().sequence, beforeSeq);

  const confirmed = store.goalProposalConfirm({
    goalId: GOAL_ID,
    text,
    decider: "user-synthetic",
    idempotencyKey: "dir-change-1",
    confirmDigest: preview.confirmDigest,
  });
  assert.equal(confirmed.kind, "recorded");
  assert.equal(confirmed.replayed, false);
  assert.equal(confirmed.resultRevision, 2);
  assert.equal(confirmed.baseRevision, 1);
  assert.equal(confirmed.decider, "user-synthetic");
  assert.deepEqual(confirmed.recorded, [
    "具体影响",
    "决定人 user-synthetic",
    "确认时间",
  ]);
  assert.equal(typeof confirmed.decidedAt, "string");
  assert.ok((confirmed.decidedAt as string).length > 0);
  assert.equal(confirmed.originalAcceptanceRef, `${GOAL_ID}@1`);
  assert.deepEqual(confirmed.affected, preview.affected);
  assert.deepEqual(confirmed.unaffected, preview.unaffected);
  assert.deepEqual(confirmed.resumeCondition, preview.resumeCondition);
  assert.deepEqual(confirmed.keepOriginalOrder, preview.keepOriginalOrder);
  assert.deepEqual(confirmed.preserved, preview.preserved);
  const revision = confirmed.revision as {
    revision: number;
    constraints: string[];
    priorityNote?: string;
    acceptance: string;
    owner: string;
    source: string;
    decider: string;
  };
  assert.equal(revision.revision, 2);
  assert.deepEqual(revision.constraints, [ORIGINAL_CONSTRAINT, "AD 串流等待新版 AD"]);
  assert.equal(revision.priorityNote, "本地影音优先");
  assert.equal(revision.acceptance, ACCEPTANCE);
  assert.equal(revision.owner, "spatial-lead-synthetic");
  assert.equal(revision.source, "direction_adjustment");
  assert.equal(revision.decider, "user-synthetic");

  // Task statuses/orders are untouched: paused task stays in place, original order kept.
  assert.equal(store.task("pico-local-av").status, "in_progress");
  assert.equal(store.task("ad-stream-wait-new-sdk").status, "waiting_external");
  assert.deepEqual(
    store.brief().tasks.map((task) => task.id),
    ["pico-local-av", "ad-stream-wait-new-sdk"],
  );

  // Replay is idempotent; conflicting replay is rejected; stale token fails closed.
  const replayed = store.goalProposalConfirm({
    goalId: GOAL_ID,
    text,
    decider: "user-synthetic",
    idempotencyKey: "dir-change-1",
    confirmDigest: preview.confirmDigest,
  });
  assert.equal(replayed.kind, "recorded");
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.resultRevision, 2);
  assert.equal(store.goalWorkspace().goals[0]?.revisions.length, 2);
  assert.equal(store.goalWorkspace().goals[0]?.adjustments.length, 1);

  assert.throws(
    () =>
      store.goalProposalConfirm({
        goalId: GOAL_ID,
        text: "本地影音优先，AD 串流等待新版 AD，再加一条限制：不得重发",
        decider: "user-synthetic",
        idempotencyKey: "dir-change-1",
        confirmDigest: preview.confirmDigest,
      }),
    /idempotency_conflict/,
  );
  assert.throws(
    () =>
      store.goalProposalConfirm({
        goalId: GOAL_ID,
        text,
        decider: "user-synthetic",
        idempotencyKey: "dir-change-stale",
        confirmDigest: preview.confirmDigest,
      }),
    /proposal_mismatch/,
  );

  const workspace = store.goalWorkspace();
  const adjustment = workspace.goals[0]?.adjustments[0];
  assert.equal(adjustment?.kind, "direction_adjustment");
  assert.equal(adjustment?.baseRevision, 1);
  assert.equal(adjustment?.resultRevision, 2);
  assert.equal(adjustment?.decider, "user-synthetic");
  const adjustmentResult = adjustment?.result as { recorded: string[]; decidedAt: string };
  assert.deepEqual(adjustmentResult.recorded, [
    "具体影响",
    "决定人 user-synthetic",
    "确认时间",
  ]);
  assert.equal(adjustmentResult.decidedAt, confirmed.decidedAt);
});

test("C1 preview reports completed focus tasks separately from in-progress ones", t => {
  const { open } = openStore(t);
  const store = open();
  seedScenario(store);
  store.update(store.task("pico-local-av"), "observed", { status: "completed" });

  const preview = store.goalProposalPreview({
    goalId: GOAL_ID,
    text: "本地影音优先",
    decider: "user",
  });
  assert.equal(preview.kind, "preview");
  if (preview.kind !== "preview") return;
  assert.deepEqual(preview.unaffected, [
    "pico-local-av 已完成成果",
    "ad-stream-wait-new-sdk 未受影响",
    "原验收项",
  ]);
});

test("C1 acceptance changes are explicit, preserve the original reference, and removal is rejected", t => {
  const { open } = openStore(t);
  const store = open();
  seedScenario(store);
  const text = "本地影音优先，AD 串流等待新版 AD";
  const newAcceptance = "PICO 本地影音可在真机播放且音频同步；AD 串流路径保留";

  const preview = store.goalProposalPreview({
    goalId: GOAL_ID,
    text,
    decider: "user-synthetic",
    proposalId: "prop-acceptance-change",
    acceptanceChange: newAcceptance,
  });
  assert.equal(preview.kind, "preview");
  if (preview.kind !== "preview") return;
  assert.equal(preview.proposalId, "prop-acceptance-change");
  assert.equal(preview.acceptanceChange?.changed, true);
  assert.equal(preview.acceptanceChange?.original, ACCEPTANCE);
  assert.equal(preview.acceptanceChange?.proposed, newAcceptance);
  assert.equal(preview.acceptanceChange?.originalRef, `${GOAL_ID}@1`);
  assert.equal(preview.preserved.acceptance.original, ACCEPTANCE);
  assert.equal(preview.preserved.acceptance.proposed, newAcceptance);
  assert.equal(preview.preserved.originalAcceptanceRef, `${GOAL_ID}@1`);
  const goalImpact = preview.affected.find((item) => item.objectType === "goal")?.impact ?? "";
  assert.ok(goalImpact.includes("验收条件显式变更"));
  assert.ok(goalImpact.includes(`${GOAL_ID}@1`));
  assert.equal(store.goal(GOAL_ID).acceptance, ACCEPTANCE);

  const confirmed = store.goalProposalConfirm({
    goalId: GOAL_ID,
    text,
    decider: "user-synthetic",
    idempotencyKey: "dir-acceptance-1",
    confirmDigest: preview.confirmDigest,
    proposalId: "prop-acceptance-change",
    acceptanceChange: newAcceptance,
  });
  assert.equal(confirmed.kind, "recorded");
  assert.equal(confirmed.originalAcceptanceRef, `${GOAL_ID}@1`);
  const acceptanceChange = confirmed.acceptanceChange as {
    original: string;
    proposed: string;
    originalRef: string;
    changed: boolean;
  };
  assert.equal(acceptanceChange.original, ACCEPTANCE);
  assert.equal(acceptanceChange.proposed, newAcceptance);
  assert.equal(acceptanceChange.originalRef, `${GOAL_ID}@1`);
  assert.equal(acceptanceChange.changed, true);
  assert.equal(store.goal(GOAL_ID).acceptance, newAcceptance);
  assert.equal(store.goalWorkspace().goals[0]?.revisions[0]?.acceptance, ACCEPTANCE);

  assert.throws(
    () =>
      store.goalProposalPreview({
        goalId: GOAL_ID,
        text,
        decider: "user-synthetic",
        acceptanceChange: "删除原验收",
      }),
    /invalid_acceptance/,
  );
  assert.throws(
    () =>
      store.goalProposalPreview({
        goalId: GOAL_ID,
        text: "本地影音优先，取消原验收",
        decider: "user-synthetic",
      }),
    /invalid_acceptance/,
  );
  assert.throws(
    () =>
      store.goalProposalPreview({
        goalId: GOAL_ID,
        text,
        decider: "user-synthetic",
        acceptanceChange: "   ",
      }),
    /invalid_input|invalid_acceptance/,
  );
});

test("C1 ambiguous task references ask one missing-target question and do not write", t => {
  const { open } = openStore(t);
  const store = open();
  seedScenario(store);
  store.record({
    op: "task",
    id: "ad-stream-second",
    goalId: GOAL_ID,
    title: "AD 串流接入 备用",
    owner: "spatial-lead-synthetic",
  });
  const beforeSeq = store.brief().sequence;

  const ambiguousPause = store.goalProposalPreview({
    goalId: GOAL_ID,
    text: "本地影音优先，AD 串流等待新版 AD",
    decider: "user-synthetic",
  });
  assert.equal(ambiguousPause.kind, "clarify");
  if (ambiguousPause.kind !== "clarify") return;
  assert.equal(ambiguousPause.missing, "pauseTarget");
  assert.equal((ambiguousPause.question.match(/[？?]/g) ?? []).length, 1);
  assert.ok(ambiguousPause.question.includes("ad-stream-wait-new-sdk"));
  assert.ok(ambiguousPause.question.includes("ad-stream-second"));

  const missingContinue = store.goalProposalPreview({
    goalId: GOAL_ID,
    text: "云游戏优先，AD 串流等待新版 AD",
    decider: "user-synthetic",
  });
  assert.equal(missingContinue.kind, "clarify");
  if (missingContinue.kind !== "clarify") return;
  assert.equal(missingContinue.missing, "continueTarget");
  assert.equal((missingContinue.question.match(/[？?]/g) ?? []).length, 1);

  const missingDirection = store.goalProposalPreview({
    goalId: GOAL_ID,
    text: "调整一下",
    decider: "user-synthetic",
  });
  assert.equal(missingDirection.kind, "clarify");
  if (missingDirection.kind !== "clarify") return;
  assert.equal(missingDirection.missing, "direction");
  assert.equal((missingDirection.question.match(/[？?]/g) ?? []).length, 1);

  assert.equal(store.goal(GOAL_ID).revision, 1);
  assert.equal(store.goalWorkspace().goals[0]?.revisions.length, 1);
  assert.equal(store.brief().sequence, beforeSeq);
});

test("v2 databases migrate to append-only v3 goal revisions without losing legacy goals", t => {
  const dir = mkdtempSync(join(tmpdir(), "pa-goal-migrate-"));
  const dbPath = join(dir, "pa.local.sqlite");
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    PRAGMA user_version=2;
    CREATE TABLE records(kind TEXT, id TEXT, original TEXT NOT NULL, data TEXT NOT NULL,
      lease_epoch INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(kind,id));
    CREATE TABLE history(seq INTEGER PRIMARY KEY, kind TEXT, id TEXT, action TEXT,
      at TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE leases(task_id TEXT NOT NULL, epoch INTEGER NOT NULL, holder TEXT NOT NULL,
      expires_at INTEGER NOT NULL, digest TEXT NOT NULL UNIQUE, PRIMARY KEY(task_id,epoch));
  `);
  const legacyGoal = {
    id: "legacy-goal",
    title: "Legacy goal",
    acceptance: "Legacy acceptance",
    priority: 3,
  };
  legacy
    .prepare("INSERT INTO records(kind,id,original,data) VALUES ('goal','legacy-goal',?,?)")
    .run(JSON.stringify(legacyGoal), JSON.stringify(legacyGoal));
  legacy
    .prepare("INSERT INTO history(kind,id,action,at,data) VALUES ('goal','legacy-goal','created',?,?)")
    .run("2026-01-02T03:04:05.000Z", JSON.stringify(legacyGoal));
  legacy.close();

  const store = new Store(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const migrated = store.goal("legacy-goal");
  assert.equal(migrated.revision, 1);
  assert.equal(migrated.previousRevision, null);
  assert.equal(migrated.title, "Legacy goal");
  assert.equal(migrated.owner, "hq");
  assert.deepEqual(migrated.constraints, []);
  assert.equal(migrated.decider, "hq");
  assert.equal(migrated.source, "legacy_migration");
  assert.equal(migrated.recordedAt, "2026-01-02T03:04:05.000Z");
  const workspace = store.goalWorkspace();
  assert.equal(workspace.goals.length, 1);
  assert.equal(workspace.goals[0]?.revisions.length, 1);
  assert.equal(workspace.goals[0]?.revisions[0]?.revision, 1);

  // Replaying the legacy record contract is still idempotent after normalization.
  const replayed = store.record({
    op: "goal",
    id: "legacy-goal",
    title: "Legacy goal",
    acceptance: "Legacy acceptance",
    priority: 3,
  });
  assert.equal((replayed as { revision: number }).revision, 1);
  assert.throws(
    () =>
      store.record({
        op: "goal",
        id: "legacy-goal",
        title: "Changed",
        acceptance: "Legacy acceptance",
        priority: 3,
      }),
    /id_conflict/,
  );

  const draft = store.goalDraft("再加一条限制：不要中断已经在制的任务", "user-synthetic", "legacy-goal");
  assert.equal(draft.kind, "draft");
  if (draft.kind !== "draft") return;
  const confirmed = store.goalReviseConfirm({
    goalId: "legacy-goal",
    text: "再加一条限制：不要中断已经在制的任务",
    decider: "user-synthetic",
    idempotencyKey: "legacy-rev-1",
    confirmDigest: draft.confirmDigest,
  });
  assert.equal(confirmed.kind, "revised");
  assert.equal(confirmed.revision, 2);
});

test("new goal commands validate strict fields and fail closed under a lease", async t => {
  const { open } = openStore(t);
  const store = open();
  seedScenario(store);

  const viaCommand = await execute(store, {
    op: "goalDraft",
    text: "再加一条限制：不要中断已经在制的 PICO 本地影音任务",
    decider: "user-synthetic",
  });
  assert.equal(viaCommand.kind, "draft");

  await assert.rejects(
    () =>
      execute(store, {
        op: "goalDraft",
        text: "再加一条限制：不要中断已经在制的任务",
        decider: "user-synthetic",
        extra: true,
      }),
    /invalid_input/,
  );
  await assert.rejects(
    () =>
      execute(store, {
        op: "goalReviseConfirm",
        goalId: "missing-goal",
        text: "再加一条限制：不要中断已经在制的任务",
        decider: "user-synthetic",
        idempotencyKey: "x",
        confirmDigest: "a".repeat(64),
      }),
    /unknown_goal/,
  );
  await assert.rejects(
    () =>
      execute(store, {
        op: "goalProposalConfirm",
        goalId: GOAL_ID,
        text: "本地影音优先，AD 串流等待新版 AD",
        decider: "user-synthetic",
        idempotencyKey: "x",
        confirmDigest: "not-a-digest",
      }),
    /proposal_mismatch/,
  );

  const leased = new Store(
    join(dirnameOfDb(store), "leased"),
    { id: "pico-local-av", epoch: 1, token: "t".repeat(32) },
  );
  try {
    assert.throws(() => leased.goalDraft("再加一条限制：不要中断任务", "user-synthetic"), /lease_invalid/);
    assert.throws(() => leased.goalWorkspace(), /lease_invalid/);
  } finally {
    leased.close();
  }
});

function dirnameOfDb(store: Store): string {
  // projectsFile is `<home>/software-projects/projects.local.json`; derive home.
  return join(store.projectsFile, "..", "..");
}
