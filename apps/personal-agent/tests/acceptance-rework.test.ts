import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { execute } from "../src/commands.ts";
import {
  computeStandardContentSha256,
  deriveReworkTracking,
  type ReworkTrackingInputs,
  type ReworkTrackingView,
} from "../src/rework-tracking.ts";
import { Store } from "../src/store.ts";

const PROJECT = "project-hq";
const OTHER_PROJECT = "project-other";
const T0 = "2026-12-21T00:00:00Z";
const T1 = "2026-12-21T01:00:00Z";
const T2 = "2026-12-21T02:00:00Z";
const T3 = "2026-12-21T03:00:00Z";
const T4 = "2026-12-21T04:00:00Z";
const T5 = "2026-12-21T05:00:00Z";
const T6 = "2026-12-21T06:00:00Z";
const T7 = "2026-12-21T07:00:00Z";
const T8 = "2026-12-21T08:00:00Z";

async function readRework(store: Store): Promise<ReworkTrackingView> {
  return (await execute(store, { op: "acceptanceRework" })) as ReworkTrackingView;
}

function openStore(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pa-acceptance-rework-"));
  const stores: Store[] = [];
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return {
    dir,
    open() {
      const store = new Store(dir);
      stores.push(store);
      return store;
    },
  };
}

function standard(init: {
  id?: string;
  standardId?: string;
  projectId?: string;
  goalId?: string;
  revision?: number;
  previousRevision?: number | null;
  previousSha256?: string | null;
  title?: string;
  acceptance?: string;
  criteria?: string[];
  changeReason?: string;
  decider?: string;
  recordedAt?: string;
  synthetic?: boolean;
}) {
  const base = {
    id: init.id ?? "std-1-r1",
    standardId: init.standardId ?? "std-1",
    projectId: init.projectId ?? PROJECT,
    goalId: init.goalId ?? "goal-1",
    revision: init.revision ?? 1,
    previousRevision: init.previousRevision ?? null,
    previousSha256: init.previousSha256 ?? null,
    title: init.title ?? "原始验收标准",
    acceptance: init.acceptance ?? "在原目标下返工并复跑同一反例与相关回归",
    criteria: init.criteria ?? ["反例必须通过", "相关回归必须通过"],
    changeReason: init.changeReason ?? "初始标准",
    decider: init.decider ?? "decider-1",
    recordedAt: init.recordedAt ?? T0,
    synthetic: init.synthetic ?? true,
  };
  return {
    ...base,
    contentSha256: computeStandardContentSha256(base),
  };
}

function sample(init: { id?: string; projectId?: string } = {}) {
  return {
    id: init.id ?? "sample-1",
    projectId: init.projectId ?? PROJECT,
    counterexampleRef: "counterexample://case-1",
    failureSummary: "原反例失败：返工后仍复现",
    evidenceRef: "synthetic://evidence/failure-sample-1.log",
    recordedAt: T0,
    synthetic: true,
  };
}

function item(
  standardSha256: string,
  init: {
    id?: string;
    projectId?: string;
    standardId?: string;
    standardRevision?: number;
    standardSha256?: string;
    failedSampleId?: string;
    owner?: string;
    relatedRegressionRefs?: string[];
  } = {},
) {
  return {
    id: init.id ?? "rework-1",
    projectId: init.projectId ?? PROJECT,
    goalId: "goal-1",
    standardId: init.standardId ?? "std-1",
    standardRevision: init.standardRevision ?? 1,
    standardSha256: init.standardSha256 ?? standardSha256,
    sourceDeliverableId: "deliverable-1",
    sourceItemId: "item-1",
    title: "返工项：原反例与相关回归",
    owner: init.owner ?? "owner-1",
    failedSampleId: init.failedSampleId ?? "sample-1",
    relatedRegressionRefs: init.relatedRegressionRefs ?? [
      "regression://login",
      "regression://stream",
    ],
    openedAt: T0,
    synthetic: true,
  };
}

function reworkReturn(standardSha256: string, overrides: Record<string, unknown> = {}) {
  return {
    id: "return-1",
    itemId: "rework-1",
    returnNumber: 1,
    reason: "原验收反例未通过，退回原负责人",
    failedSampleId: "sample-1",
    standardId: "std-1",
    standardRevision: 1,
    standardSha256,
    owner: "owner-1",
    returnedBy: "reviewer-1",
    returnedAt: T1,
    synthetic: true,
    ...overrides,
  };
}

function version(init: {
  id: string;
  versionNumber: number;
  previousVersionId: string | null;
  submittedAt?: string;
  owner?: string;
  projectId?: string;
}) {
  return {
    id: init.id,
    itemId: "rework-1",
    projectId: init.projectId ?? PROJECT,
    owner: init.owner ?? "owner-1",
    versionNumber: init.versionNumber,
    previousVersionId: init.previousVersionId,
    artifactRef: `synthetic://artifacts/${init.id}.zip`,
    evidenceRefs: [`synthetic://evidence/${init.id}.log`],
    submittedAt: init.submittedAt ?? T2,
    synthetic: true,
  };
}

function retest(init: {
  id: string;
  versionId: string;
  attempt: number;
  counterexampleRef?: string;
  counterexampleResult?: "passed" | "failed";
  regressionRuns?: Array<{ ref: string; result: "passed" | "failed" }>;
  evidenceKind?: "offline_test" | "real_device" | "screenshot" | "manual";
  evidenceStatus?: "valid" | "missing" | "invalid";
  evidenceRef?: string;
  retestedAt?: string;
}) {
  return {
    id: init.id,
    itemId: "rework-1",
    versionId: init.versionId,
    attempt: init.attempt,
    counterexampleRef: init.counterexampleRef ?? "counterexample://case-1",
    counterexampleResult: init.counterexampleResult ?? "passed",
    regressionRuns: init.regressionRuns ?? [
      { ref: "regression://login", result: "passed" },
      { ref: "regression://stream", result: "passed" },
    ],
    evidenceKind: init.evidenceKind ?? "offline_test",
    evidenceStatus: init.evidenceStatus ?? "valid",
    evidenceRef: init.evidenceRef ?? `synthetic://evidence/${init.id}.json`,
    retestedAt: init.retestedAt ?? T3,
    synthetic: true,
  };
}

function recurrence(init: {
  id: string;
  versionId: string;
  versionNumber: number;
  recurrenceNumber: number;
  afterAttempt: number;
  detectedAt?: string;
}) {
  return {
    id: init.id,
    itemId: "rework-1",
    projectId: PROJECT,
    versionId: init.versionId,
    versionNumber: init.versionNumber,
    failedSampleId: "sample-1",
    counterexampleRef: "counterexample://case-1",
    recurrenceNumber: init.recurrenceNumber,
    afterAttempt: init.afterAttempt,
    description: "同反例再次出现，重新打开返工项",
    detectedBy: "reviewer-1",
    detectedAt: init.detectedAt ?? T6,
    synthetic: true,
  };
}

async function seedBase(store: Store) {
  const std = standard({});
  await execute(store, { op: "acceptanceStandard", ...std });
  await execute(store, { op: "failedSample", ...sample() });
  await execute(store, { op: "reworkItem", ...item(std.contentSha256) });
  await execute(store, { op: "reworkReturn", ...reworkReturn(std.contentSha256) });
  return std;
}

test("F2: return-to-owner rework keeps the original standard and passes only after rerunning the same counterexample and regressions", async (t) => {
  const { open } = openStore(t);
  const store = open();
  const std = await seedBase(store);
  const historyBefore = store.history(0);

  const returned = await readRework(store);
  assert.equal(returned.schema, "pa-rework-tracking/v1");
  assert.equal(returned.origin, "synthetic");
  assert.deepEqual(store.history(0), historyBefore);
  assert.equal(returned.items.length, 1);
  assert.equal(returned.items[0]?.owner, "owner-1");
  assert.equal(returned.items[0]?.status, "returned");
  assert.equal(returned.items[0]?.boundStandard?.contentSha256, std.contentSha256);
  assert.deepEqual(returned.items[0]?.boundStandard?.criteria, std.criteria);
  assert.equal(returned.items[0]?.failedSample?.counterexampleRef, "counterexample://case-1");
  assert.equal(returned.finalResult.verdict, "returned");
  assert.equal(returned.counts.returned, 1);
  assert.deepEqual(await readRework(store), returned);

  // New version v1, rerun fails on a related regression -> continues as returned, reopen count grows.
  await execute(store, {
    op: "reworkVersion",
    ...version({ id: "version-1", versionNumber: 1, previousVersionId: null }),
  });
  await execute(store, {
    op: "reworkRetest",
    ...retest({
      id: "retest-1",
      versionId: "version-1",
      attempt: 1,
      counterexampleResult: "passed",
      regressionRuns: [
        { ref: "regression://login", result: "passed" },
        { ref: "regression://stream", result: "failed" },
      ],
      retestedAt: T3,
    }),
  });
  const failedRun = await readRework(store);
  assert.equal(failedRun.items[0]?.status, "returned");
  assert.equal(failedRun.items[0]?.passed, false);
  assert.equal(failedRun.items[0]?.failedRetestCount, 1);
  assert.equal(failedRun.items[0]?.reopenCount, 1);
  assert.equal(failedRun.finalResult.verdict, "returned");

  // Version v2 (append-only chain) + passing rerun of the same counterexample and regressions.
  await execute(store, {
    op: "reworkVersion",
    ...version({
      id: "version-2",
      versionNumber: 2,
      previousVersionId: "version-1",
      submittedAt: T4,
    }),
  });
  await execute(store, {
    op: "reworkRetest",
    ...retest({
      id: "retest-2",
      versionId: "version-2",
      attempt: 2,
      retestedAt: T5,
    }),
  });
  const passed = await readRework(store);
  assert.equal(passed.items[0]?.status, "passed");
  assert.equal(passed.items[0]?.statusLabel, "返工后通过");
  assert.equal(passed.items[0]?.passed, true);
  assert.equal(passed.items[0]?.latestVersionNumber, 2);
  assert.equal(passed.items[0]?.latestRetestAttempt, 2);
  assert.equal(passed.items[0]?.latestRetestQualified, true);
  assert.equal(passed.items[0]?.recoveryStatus, "not_needed");
  assert.equal(passed.finalResult.verdict, "passed");
  assert.equal(passed.counts.passed, 1);
  assert.equal(passed.counts.reopened, 1);
  assert.equal(passed.items[0]?.boundStandard?.revision, 1);
  assert.equal(passed.items[0]?.returns.length, 1);
  assert.equal(passed.items[0]?.versions.length, 2);
  assert.equal(passed.items[0]?.retests.length, 2);
  assert.equal(passed.exceptions.length, 0);

  // New requirement can only add a new standard revision; revision 1 stays byte-identical.
  const revision2 = standard({
    id: "std-1-r2",
    revision: 2,
    previousRevision: 1,
    previousSha256: std.contentSha256,
    acceptance: "新增要求：补充证据可追溯性",
    criteria: [...std.criteria, "证据可追溯"],
    changeReason: "新增要求，不重写原标准",
    recordedAt: T6,
  });
  await execute(store, { op: "acceptanceStandard", ...revision2 });
  const afterRevision = await readRework(store);
  assert.equal(afterRevision.standards.length, 2);
  assert.equal(afterRevision.standards[0]?.revision, 1);
  assert.equal(afterRevision.standards[0]?.contentSha256, std.contentSha256);
  assert.deepEqual(afterRevision.standards[0]?.criteria, std.criteria);
  assert.equal(afterRevision.standards[0]?.isOriginal, true);
  assert.equal(afterRevision.standards[1]?.revision, 2);
  assert.equal(afterRevision.standards[1]?.previousSha256, std.contentSha256);
  assert.equal(afterRevision.standards[1]?.isOriginal, false);
  assert.equal(afterRevision.items[0]?.boundStandard?.revision, 1);
  assert.equal(afterRevision.items[0]?.status, "passed");
});

test("F2: pass claims are rejected when the counterexample, regressions, or machine evidence do not qualify", async (t) => {
  const { open } = openStore(t);
  const store = open();
  const std = await seedBase(store);
  await execute(store, {
    op: "reworkVersion",
    ...version({ id: "version-1", versionNumber: 1, previousVersionId: null }),
  });

  // Wrong counterexample: recordable structurally, rejected by fail-closed derivation.
  await execute(store, {
    op: "reworkRetest",
    ...retest({
      id: "retest-wrong-counterexample",
      versionId: "version-1",
      attempt: 1,
      counterexampleRef: "counterexample://different-case",
    }),
  });
  const wrongCounterexample = await readRework(store);
  assert.equal(wrongCounterexample.items[0]?.status, "unknown");
  assert.equal(wrongCounterexample.items[0]?.blocked, true);
  assert.equal(wrongCounterexample.finalResult.verdict, "unknown");
  assert.ok(
    wrongCounterexample.exceptions.some((entry) => entry.kind === "counterexample_mismatch"),
  );

  // Missing related regression, on its own derived input, is also blocked.
  const baseInputs = await storeInputs(store);
  const missingRegression = deriveReworkTracking({
    ...baseInputs,
    retests: [
      {
        ...baseInputs.retests[0]!,
        counterexampleRef: "counterexample://case-1",
        regressionRuns: [{ ref: "regression://login", result: "passed" }],
      },
    ],
  });
  assert.equal(missingRegression.finalResult.verdict, "unknown");
  assert.equal(missingRegression.items[0]?.status, "unknown");
  assert.ok(missingRegression.exceptions.some((entry) => entry.kind === "missing_regression"));

  // Screenshot / manual / missing / invalid machine evidence never substitutes.
  for (const [label, evidenceKind, evidenceStatus] of [
    ["screenshot", "screenshot", "valid"],
    ["manual", "manual", "valid"],
    ["missing", "offline_test", "missing"],
    ["invalid", "real_device", "invalid"],
  ] as const) {
    const derived = deriveReworkTracking({
      ...baseInputs,
      retests: [
        {
          ...baseInputs.retests[0]!,
          counterexampleRef: "counterexample://case-1",
          regressionRuns: [
            { ref: "regression://login", result: "passed" },
            { ref: "regression://stream", result: "passed" },
          ],
          evidenceKind,
          evidenceStatus,
        },
      ],
    });
    assert.equal(derived.finalResult.verdict, "unknown", label);
    assert.equal(derived.items[0]?.passed, false, label);
    assert.ok(
      derived.exceptions.some((entry) => entry.kind === "invalid_machine_evidence"),
      label,
    );
  }

  // Passing rerun on an older version while a newer version exists never marks passed.
  const stalePass = deriveReworkTracking({
    ...baseInputs,
    retests: [
      {
        ...baseInputs.retests[0]!,
        attempt: 1,
        versionId: "version-1",
        counterexampleRef: "counterexample://case-1",
        regressionRuns: [
          { ref: "regression://login", result: "passed" },
          { ref: "regression://stream", result: "passed" },
        ],
        evidenceKind: "offline_test",
        evidenceStatus: "valid",
      },
    ],
    versions: [
      ...baseInputs.versions,
      {
        ...baseInputs.versions[0]!,
        id: "version-2",
        versionNumber: 2,
        previousVersionId: "version-1",
      },
    ],
  });
  assert.equal(stalePass.items[0]?.status, "returned");
  assert.equal(stalePass.items[0]?.passed, false);
  assert.equal(stalePass.finalResult.verdict, "returned");
  // The original bound snapshot is untouched by the attempt.
  assert.equal(stalePass.items[0]?.boundStandard?.contentSha256, std.contentSha256);
});

test("F2: recurrence reopens a passed item, recovery needs a new version and qualifying rerun, and final never stays passed", async (t) => {
  const { open } = openStore(t);
  const store = open();
  await seedBase(store);
  await execute(store, {
    op: "reworkVersion",
    ...version({ id: "version-1", versionNumber: 1, previousVersionId: null, submittedAt: T2 }),
  });
  await execute(store, {
    op: "reworkRetest",
    ...retest({ id: "retest-1", versionId: "version-1", attempt: 1, retestedAt: T3 }),
  });
  const passed = await readRework(store);
  assert.equal(passed.finalResult.verdict, "passed");

  // Recurrence reopens the item and drags final result off passed.
  await execute(store, {
    op: "reworkRecurrence",
    ...recurrence({
      id: "recurrence-1",
      versionId: "version-1",
      versionNumber: 1,
      recurrenceNumber: 1,
      afterAttempt: 1,
      detectedAt: T4,
    }),
  });
  const recurred = await readRework(store);
  assert.equal(recurred.items[0]?.status, "recurred");
  assert.equal(recurred.items[0]?.passed, false);
  assert.equal(recurred.items[0]?.recoveryStatus, "recurred");
  assert.equal(recurred.items[0]?.recoveryLabel, "已复发（尚未提交修复版本）");
  assert.equal(recurred.items[0]?.reopenCount, 1);
  assert.equal(recurred.items[0]?.recurrenceCount, 1);
  assert.equal(recurred.finalResult.verdict, "recurred");
  assert.equal(recurred.finalResult.blocked, false);

  // A passing rerun on the same old version never recovers: a new version is required.
  await execute(store, {
    op: "reworkRetest",
    ...retest({ id: "retest-2", versionId: "version-1", attempt: 2, retestedAt: T5 }),
  });
  const oldVersionRerun = await readRework(store);
  assert.equal(oldVersionRerun.items[0]?.status, "recurred");
  assert.equal(oldVersionRerun.items[0]?.passed, false);
  assert.equal(oldVersionRerun.items[0]?.recoveryStatus, "recovering");
  assert.equal(oldVersionRerun.finalResult.verdict, "recurred");

  // New version v2 after recurrence, failed rerun keeps it unrecovered ("recurred", recovering).
  await execute(store, {
    op: "reworkVersion",
    ...version({
      id: "version-2",
      versionNumber: 2,
      previousVersionId: "version-1",
      submittedAt: T6,
    }),
  });
  await execute(store, {
    op: "reworkRetest",
    ...retest({
      id: "retest-3",
      versionId: "version-2",
      attempt: 3,
      counterexampleResult: "failed",
      retestedAt: T7,
    }),
  });
  const stillBroken = await readRework(store);
  assert.equal(stillBroken.items[0]?.status, "recurred");
  assert.equal(stillBroken.items[0]?.passed, false);
  assert.equal(stillBroken.items[0]?.recoveryStatus, "recovering");
  assert.equal(stillBroken.items[0]?.failedRetestCount, 1);
  assert.equal(stillBroken.items[0]?.reopenCount, 2);
  assert.equal(stillBroken.finalResult.verdict, "recurred");
  assert.equal(stillBroken.finalResult.blocked, false);
  // No return/standard rewrite is invented; full history stays available.
  assert.equal(stillBroken.items[0]?.recurrences.length, 1);
  assert.equal(stillBroken.items[0]?.versions.length, 2);
  assert.equal(stillBroken.items[0]?.retests.length, 3);

  // Qualifying rerun on the post-recurrence latest version recovers the item.
  await execute(store, {
    op: "reworkRetest",
    ...retest({ id: "retest-4", versionId: "version-2", attempt: 4, retestedAt: T8 }),
  });
  const recovered = await readRework(store);
  assert.equal(recovered.items[0]?.status, "passed");
  assert.equal(recovered.items[0]?.passed, true);
  assert.equal(recovered.items[0]?.recoveryStatus, "recovered");
  assert.equal(recovered.items[0]?.recoveryLabel, "复发后已修复通过");
  assert.equal(recovered.items[0]?.recurrenceCount, 1);
  assert.equal(recovered.items[0]?.reopenCount, 2);
  assert.equal(recovered.finalResult.verdict, "passed");
  assert.equal(recovered.items[0]?.recurrences[0]?.versionNumber, 1);
  assert.equal(recovered.items[0]?.boundStandard?.revision, 1);
  assert.equal(recovered.exceptions.length, 0);

  // Recurrence claiming a passing state from a failed rerun is rejected fail-closed.
  const inputs = await storeInputs(store);
  const invalidRecurrence = deriveReworkTracking({
    ...inputs,
    retests: [
      inputs.retests[0]!,
      {
        ...inputs.retests[1]!,
        id: "retest-failed-recurrence-target",
        attempt: 2,
        versionId: "version-1",
        counterexampleResult: "failed",
      },
    ],
    recurrences: [
      {
        ...inputs.recurrences[0]!,
        afterAttempt: 2,
      },
    ],
  });
  assert.equal(invalidRecurrence.finalResult.verdict, "unknown");
  assert.ok(
    invalidRecurrence.exceptions.some((entry) => entry.kind === "recurrence_without_fix"),
  );
});

test("F2: standard tamper, missing sample, and duplicate/orphan/cross-project records fail closed", () => {
  const std = standard({});
  const baseInputs: ReworkTrackingInputs = {
    standards: [std],
    failedSamples: [sample()],
    items: [item(std.contentSha256)],
    returns: [reworkReturn(std.contentSha256)],
    versions: [version({ id: "version-1", versionNumber: 1, previousVersionId: null })],
    retests: [retest({ id: "retest-1", versionId: "version-1", attempt: 1 })],
    recurrences: [],
  };
  const healthy = deriveReworkTracking(baseInputs);
  assert.equal(healthy.finalResult.verdict, "passed");
  assert.equal(healthy.counts.passed, 1);
  assert.equal(healthy.origin, "synthetic");

  // Tampered original standard content/hash blocks the bound item.
  const tampered = deriveReworkTracking({
    ...baseInputs,
    standards: [{ ...std, criteria: ["被改写后的标准"] }],
  });
  assert.equal(tampered.finalResult.verdict, "unknown");
  assert.equal(tampered.items[0]?.status, "unknown");
  assert.equal(tampered.items[0]?.blocked, true);
  assert.equal(tampered.items[0]?.passed, false);
  assert.ok(tampered.exceptions.some((entry) => entry.kind === "standard_hash_mismatch"));

  // A revision cannot rewrite the previous snapshot; broken previous hash blocks the chain.
  const brokenChain = deriveReworkTracking({
    ...baseInputs,
    standards: [
      std,
      standard({
        id: "std-1-r2",
        revision: 2,
        previousRevision: 1,
        previousSha256: "0".repeat(64),
        recordedAt: T2,
      }),
    ],
  });
  assert.equal(brokenChain.finalResult.verdict, "unknown");
  assert.ok(brokenChain.exceptions.some((entry) => entry.kind === "standard_chain_broken"));
  // The original bound revision 1 stays intact; the global result fails closed.
  assert.equal(brokenChain.items[0]?.status, "passed");
  assert.equal(brokenChain.finalResult.blocked, true);

  // Duplicate revision with different content is rejected, original remains intact.
  const duplicateRevision = deriveReworkTracking({
    ...baseInputs,
    standards: [
      std,
      {
        ...std,
        id: "std-1-r1-copy",
        contentSha256: computeStandardContentSha256({
          ...std,
          criteria: ["新要求试图覆盖原标准"],
        }),
        criteria: ["新要求试图覆盖原标准"],
      },
    ],
  });
  assert.equal(duplicateRevision.finalResult.verdict, "unknown");
  assert.ok(duplicateRevision.exceptions.some((entry) => entry.kind === "duplicate_id"));
  assert.deepEqual(duplicateRevision.items[0]?.boundStandard?.criteria, std.criteria);

  // Missing failed sample / missing standard / missing return.
  const missingSample = deriveReworkTracking({
    ...baseInputs,
    failedSamples: [],
    retests: [],
  });
  assert.equal(missingSample.finalResult.verdict, "unknown");
  assert.ok(missingSample.exceptions.some((entry) => entry.kind === "missing_failed_sample"));
  assert.equal(missingSample.items[0]?.status, "unknown");

  const missingStandard = deriveReworkTracking({
    ...baseInputs,
    standards: [],
  });
  assert.equal(missingStandard.finalResult.verdict, "unknown");
  assert.ok(missingStandard.exceptions.some((entry) => entry.kind === "standard_missing"));

  const missingReturn = deriveReworkTracking({
    ...baseInputs,
    returns: [],
  });
  assert.equal(missingReturn.finalResult.verdict, "unknown");
  assert.ok(missingReturn.exceptions.some((entry) => entry.kind === "missing_return"));

  // Version chain: duplicate number / wrong previous reference.
  const duplicateVersion = deriveReworkTracking({
    ...baseInputs,
    versions: [
      ...baseInputs.versions,
      {
        ...baseInputs.versions[0]!,
        id: "version-1-copy",
        previousVersionId: null,
      },
    ],
  });
  assert.equal(duplicateVersion.finalResult.verdict, "unknown");
  assert.ok(duplicateVersion.exceptions.some((entry) => entry.kind === "duplicate_version"));

  const brokenVersionChain = deriveReworkTracking({
    ...baseInputs,
    versions: [
      ...baseInputs.versions,
      {
        ...baseInputs.versions[0]!,
        id: "version-2",
        versionNumber: 2,
        previousVersionId: null,
      },
    ],
    retests: [],
  });
  assert.equal(brokenVersionChain.finalResult.verdict, "unknown");
  assert.ok(brokenVersionChain.exceptions.some((entry) => entry.kind === "version_chain_broken"));

  // Cross-project record is blocked both in scope and via child project mismatch.
  const crossProjectScope = deriveReworkTracking(
    { ...baseInputs, standards: [{ ...std, projectId: OTHER_PROJECT }] },
    { scopeProjectId: PROJECT },
  );
  assert.equal(crossProjectScope.finalResult.verdict, "unknown");
  assert.ok(
    crossProjectScope.exceptions.some((entry) => entry.kind === "cross_project_record"),
  );

  const crossProjectVersion = deriveReworkTracking({
    ...baseInputs,
    versions: [{ ...baseInputs.versions[0]!, projectId: OTHER_PROJECT }],
  });
  assert.equal(crossProjectVersion.finalResult.verdict, "unknown");
  assert.ok(crossProjectVersion.exceptions.some((entry) => entry.kind === "project_mismatch"));

  // Orphan references never attach and block final.
  const orphan = deriveReworkTracking({
    ...baseInputs,
    items: [],
  });
  assert.equal(orphan.finalResult.verdict, "unknown");
  assert.equal(orphan.items.length, 0);
  assert.ok(orphan.exceptions.some((entry) => entry.kind === "orphan_reference"));

  // Owner mismatch on return/version.
  const wrongOwner = deriveReworkTracking({
    ...baseInputs,
    returns: [{ ...baseInputs.returns[0]!, owner: "owner-other" }],
  });
  assert.equal(wrongOwner.finalResult.verdict, "unknown");
  assert.ok(wrongOwner.exceptions.some((entry) => entry.kind === "owner_mismatch"));
});

test("F2: store rejects contradictory append-only writes and exposes acceptanceRework as read-only", async (t) => {
  const { open } = openStore(t);
  const store = open();
  const std = await seedBase(store);
  const before = store.history(0);

  const rejection = async (input: Record<string, unknown>, label: string) => {
    await assert.rejects(() => execute(store, input), /invalid_acceptance/, label);
  };

  // Original standard cannot be rewritten in place or duplicated.
  await rejection(
    {
      op: "acceptanceStandard",
      ...standard({
        id: "std-1-r1-copy",
        criteria: ["改写原标准"],
      }),
    },
    "duplicate original revision",
  );
  await rejection(
    {
      op: "acceptanceStandard",
      ...standard({
        id: "std-1-r2-tampered",
        revision: 2,
        previousRevision: 1,
        previousSha256: "f".repeat(64),
        changeReason: "伪造前序哈希",
      }),
    },
    "broken standard chain",
  );
  await rejection(
    {
      op: "acceptanceStandard",
      ...{ ...standard({ revision: 2, previousRevision: 1, previousSha256: std.contentSha256 }), contentSha256: "0".repeat(64) },
    },
    "hash mismatch",
  );

  // Item requires existing standard revision + sample.
  await rejection(
    { op: "reworkItem", ...item(std.contentSha256, { id: "rework-missing-sample", failedSampleId: "sample-missing" }) },
    "missing failed sample",
  );
  await rejection(
    { op: "reworkItem", ...item("a".repeat(64), { id: "rework-bad-hash" }) },
    "bad standard hash",
  );

  // Return must keep owner, sample, original standard and sequential numbering.
  await rejection(
    { op: "reworkReturn", ...reworkReturn(std.contentSha256, { id: "return-wrong-owner", owner: "owner-other" }) },
    "wrong owner",
  );
  await rejection(
    { op: "reworkReturn", ...reworkReturn(std.contentSha256, { id: "return-gap", returnNumber: 3 }) },
    "return sequence gap",
  );

  // Version chain: sequential numbers, previous id, same owner/project.
  await execute(store, {
    op: "reworkVersion",
    ...version({ id: "version-1", versionNumber: 1, previousVersionId: null }),
  });
  await rejection(
    { op: "reworkVersion", ...version({ id: "version-wrong-owner", versionNumber: 2, previousVersionId: "version-1", owner: "owner-other" }) },
    "version owner mismatch",
  );
  await rejection(
    { op: "reworkVersion", ...version({ id: "version-wrong-project", versionNumber: 2, previousVersionId: "version-1", projectId: OTHER_PROJECT }) },
    "version project mismatch",
  );
  await rejection(
    { op: "reworkVersion", ...version({ id: "version-wrong-previous", versionNumber: 2, previousVersionId: null }) },
    "version chain mismatch",
  );

  // Retest attempts: sequential, version must belong to the same item.
  await execute(store, {
    op: "reworkRetest",
    ...retest({ id: "retest-1", versionId: "version-1", attempt: 1 }),
  });
  await rejection(
    { op: "reworkRetest", ...retest({ id: "retest-duplicate-attempt", versionId: "version-1", attempt: 1 }) },
    "duplicate attempt",
  );
  await rejection(
    { op: "reworkRetest", ...retest({ id: "retest-gap", versionId: "version-1", attempt: 3 }) },
    "attempt sequence gap",
  );
  await rejection(
    { op: "reworkRetest", ...retest({ id: "retest-orphan-version", versionId: "version-missing", attempt: 2 }) },
    "unknown version",
  );
  await rejection(
    {
      op: "reworkRetest",
      ...retest({
        id: "retest-bad-regressions",
        versionId: "version-1",
        attempt: 2,
        regressionRuns: [
          { ref: "regression://login", result: "passed" },
          { ref: "regression://login", result: "passed" },
        ],
      }),
    },
    "duplicate regression refs",
  );

  // Recurrence must link the original sample/counterexample and be sequential.
  await rejection(
    {
      op: "reworkRecurrence",
      ...recurrence({ id: "recurrence-wrong-sample", versionId: "version-1", versionNumber: 1, recurrenceNumber: 1, afterAttempt: 1 }),
      failedSampleId: "sample-missing",
    },
    "recurrence sample link",
  );
  await execute(store, {
    op: "reworkRecurrence",
    ...recurrence({ id: "recurrence-1", versionId: "version-1", versionNumber: 1, recurrenceNumber: 1, afterAttempt: 1 }),
  });
  await rejection(
    {
      op: "reworkRecurrence",
      ...recurrence({ id: "recurrence-gap", versionId: "version-1", versionNumber: 1, recurrenceNumber: 3, afterAttempt: 1 }),
    },
    "recurrence sequence gap",
  );

  // Read-only projection did not append history; contradictory records were never stored.
  const view = await readRework(store);
  assert.equal(view.schema, "pa-rework-tracking/v1");
  assert.equal(view.items.length, 1);
  assert.equal(view.exceptions.length, 0);
  assert.equal(view.items[0]?.status, "recurred");
  assert.equal(view.finalResult.verdict, "recurred");
  assert.equal(view.items[0]?.recurrenceCount, 1);
  // No rejected/contradictory row was ever stored.
  const stored = store.history(0);
  assert.ok(stored.length > before.length);
  assert.equal(stored.some((entry) => String(entry.id).includes("tampered")), false);
  assert.equal(stored.some((entry) => String(entry.id).includes("orphan")), false);
});

async function storeInputs(store: Store): Promise<ReworkTrackingInputs> {
  // Derivation-only probe helper: reconstruct the append-only inputs from the
  // same record shapes seeded above (the public read op returns the derived view).
  const view = await store.acceptanceRework();
  const itemView = view.items[0]!;
  const std = view.standards[0]!;
  const sampleView = itemView.failedSample!;
  return {
    standards: [
      {
        id: "std-1-r1",
        standardId: std.standardId,
        projectId: std.projectId,
        goalId: std.goalId,
        revision: std.revision,
        previousRevision: std.previousRevision,
        previousSha256: std.previousSha256,
        title: std.title,
        acceptance: std.acceptance,
        criteria: std.criteria,
        changeReason: std.changeReason,
        contentSha256: std.contentSha256,
        decider: std.decider,
        recordedAt: std.recordedAt,
        synthetic: true,
      },
    ],
    failedSamples: [
      {
        id: sampleView.id,
        projectId: sampleView.projectId,
        counterexampleRef: sampleView.counterexampleRef,
        failureSummary: sampleView.failureSummary,
        evidenceRef: sampleView.evidenceRef,
        recordedAt: sampleView.recordedAt,
        synthetic: true,
      },
    ],
    items: [
      {
        id: itemView.id,
        projectId: itemView.projectId,
        goalId: itemView.goalId,
        standardId: itemView.boundStandard!.standardId,
        standardRevision: itemView.boundStandard!.revision,
        standardSha256: itemView.boundStandard!.contentSha256,
        sourceDeliverableId: itemView.sourceDeliverableId,
        sourceItemId: itemView.sourceItemId,
        title: itemView.title,
        owner: itemView.owner,
        failedSampleId: sampleView.id,
        relatedRegressionRefs: itemView.relatedRegressionRefs,
        openedAt: itemView.openedAt,
        synthetic: true,
      },
    ],
    returns: itemView.returns.map((entry) => ({
      id: entry.id,
      itemId: itemView.id,
      returnNumber: entry.returnNumber,
      reason: entry.reason,
      failedSampleId: entry.failedSampleId,
      standardId: entry.standardId,
      standardRevision: entry.standardRevision,
      standardSha256: entry.standardSha256,
      owner: entry.owner,
      returnedBy: entry.returnedBy,
      returnedAt: entry.returnedAt,
      synthetic: true,
    })),
    versions: itemView.versions.map((entry) => ({
      id: entry.id,
      itemId: itemView.id,
      projectId: itemView.projectId,
      owner: entry.owner,
      versionNumber: entry.versionNumber,
      previousVersionId: entry.previousVersionId,
      artifactRef: entry.artifactRef,
      evidenceRefs: entry.evidenceRefs,
      submittedAt: entry.submittedAt,
      synthetic: true,
    })),
    retests: itemView.retests.map((entry) => ({
      id: entry.id,
      itemId: itemView.id,
      versionId: entry.versionId,
      attempt: entry.attempt,
      counterexampleRef: entry.counterexampleRef,
      counterexampleResult: entry.counterexampleResult,
      regressionRuns: entry.regressionRuns,
      evidenceKind: entry.evidenceKind,
      evidenceStatus: entry.evidenceStatus,
      evidenceRef: entry.evidenceRef,
      retestedAt: entry.retestedAt,
      synthetic: true,
    })),
    recurrences: itemView.recurrences.map((entry) => ({
      id: entry.id,
      itemId: itemView.id,
      projectId: itemView.projectId,
      versionId: entry.versionId,
      versionNumber: entry.versionNumber,
      failedSampleId: entry.failedSampleId,
      counterexampleRef: entry.counterexampleRef,
      recurrenceNumber: entry.recurrenceNumber,
      afterAttempt: entry.afterAttempt,
      description: entry.description,
      detectedBy: entry.detectedBy,
      detectedAt: entry.detectedAt,
      synthetic: true,
    })),
  };
}
