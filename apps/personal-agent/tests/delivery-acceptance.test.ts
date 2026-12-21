import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Store } from "../src/store.ts";
import { execute } from "../src/commands.ts";
import {
  deriveDeliveryAcceptance,
  validateAcceptanceReceipt,
  type DeliverableCriterionRecord,
  type DeliverableRecord,
} from "../src/delivery-acceptance.ts";

const RECORDED_AT = "2026-12-21T00:00:00Z";

function openStore(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pa-delivery-acceptance-"));
  const root = join(dir, "deliveries");
  const stores: Store[] = [];
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return {
    dir,
    root,
    open: () => {
      const store = new Store(dir);
      stores.push(store);
      return store;
    },
    writeArtifact: (relative: string, content = "synthetic artifact bytes\n") => {
      const full = join(root, ...relative.split("/"));
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content, "utf8");
      return relative;
    },
  };
}

function seedDeliverable(
  store: Store,
  id: string,
  overrides: Partial<Record<string, unknown>> = {},
) {
  return store.record({
    op: "deliverable",
    id,
    title: `交付物 ${id}`,
    owner: "worker-synthetic",
    goalId: null,
    artifactRef: `synthetic://artifacts/${id}`,
    artifactKind: "app_build",
    artifactSummary: `合成交付物 ${id}`,
    origin: "synthetic",
    devComplete: "passed",
    offlineTests: "passed",
    realDeviceVerification: "passed",
    onlyScreenshot: false,
    expectedCriteria: [],
    recordedAt: RECORDED_AT,
    ...overrides,
  });
}

function seedCriterion(
  store: Store,
  id: string,
  deliverableId: string,
  overrides: Partial<Record<string, unknown>> = {},
) {
  return store.record({
    op: "deliverableCriterion",
    id,
    deliverableId,
    title: `验收项 ${id}`,
    result: "passed",
    evidenceKind: "real_device",
    origin: "synthetic",
    detail: null,
    recordedAt: RECORDED_AT,
    ...overrides,
  });
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

type ManifestContent = {
  schema: string;
  manifestId: string;
  frozenAt: string;
  isolation: string;
  cases: {
    id: string;
    taskType: string;
    complexity: string;
    smokeSha256: string;
    holdoutSha256: string;
    checkFlags: string[];
    checkTimeoutSec: number;
  }[];
};

function makeManifest(
  overrides: Partial<ManifestContent> = {},
): { content: ManifestContent & { contentSha256: string }; sha256: string } {
  const base: ManifestContent = {
    schema: "sf-holdout-manifest/v1",
    manifestId: "synthetic-f1-manifest",
    frozenAt: "2026-12-20T00:00:00Z",
    isolation: "synthetic",
    cases: [
      {
        id: "case-alpha",
        taskType: "feature",
        complexity: "low",
        smokeSha256: "a".repeat(64),
        holdoutSha256: "b".repeat(64),
        checkFlags: [],
        checkTimeoutSec: 60,
      },
      {
        id: "case-beta",
        taskType: "bugfix",
        complexity: "medium",
        smokeSha256: "c".repeat(64),
        holdoutSha256: "d".repeat(64),
        checkFlags: ["--allow-child-process"],
        checkTimeoutSec: 90,
      },
    ],
  };
  const content: ManifestContent = { ...base, ...overrides };
  const contentSha256 = sha256(canonicalJson(content));
  const full = { ...content, contentSha256 };
  return { content: full, sha256: sha256(canonicalJson(full)) };
}

function makeReceipt(
  options: { trials?: number; statuses?: string[]; isolation?: "synthetic" | "real" } = {},
) {
  const trials = options.trials ?? 2;
  const isolation = options.isolation ?? "synthetic";
  const manifest = makeManifest({ isolation });
  const caseIds = manifest.content.cases.map((entry) => entry.id);
  const statuses = options.statuses ?? ["passed", "passed", "passed", "passed"];
  const samples = [];
  let index = 0;
  for (const caseId of caseIds) {
    for (let trial = 1; trial <= trials; trial += 1) {
      const status = statuses[index] ?? "passed";
      index += 1;
      samples.push({
        caseId,
        trial,
        status,
        source: isolation,
        graderIndependent: true,
        durationMs: 12.5,
        evidence: {
          path: `evidence/${caseId}-${trial}.json`,
          sha256: "e".repeat(64),
        },
      });
    }
  }
  const counts: Record<string, number> = {
    passed: 0,
    failed: 0,
    timeout: 0,
    rollback: 0,
    error: 0,
  };
  for (const sample of samples) counts[sample.status] = (counts[sample.status] ?? 0) + 1;
  return {
    schema: "sf-acceptance-receipt/v1",
    receiptId: "receipt-synthetic-001",
    generatedAt: "2026-12-20T12:00:00Z",
    trials,
    isolation,
    grader: { independent: true, context: "cross-model" },
    manifest,
    summary: {
      total: samples.length,
      passed: counts.passed ?? 0,
      failed: counts.failed ?? 0,
      timeout: counts.timeout ?? 0,
      rollback: counts.rollback ?? 0,
      error: counts.error ?? 0,
      denominator: caseIds.length * trials,
    },
    samples,
  };
}

test("P0 F1 scenario: qualified passes, half-fixed is rejected with missing item, screenshot-only stays pending", (t) => {
  const { open, writeArtifact } = openStore(t);
  const store = open();

  // 1) Qualified delivery: machine evidence complete, no open criteria.
  seedDeliverable(store, "qualified-delivery", {
    title: "合格交付",
    artifactRef: writeArtifact("pico-local-av-v1/manifest.json"),
    origin: "synthetic",
  });

  // 2) Half-fixed: one criterion passed, one explicit missing item (failed).
  seedDeliverable(store, "half-fixed-checks-pass", {
    title: "只修了一半但常规检查通过",
    artifactRef: writeArtifact("pico-local-av-half/manifest.json"),
    devComplete: "passed",
    offlineTests: "passed",
    realDeviceVerification: "unknown",
    expectedCriteria: ["PICO 本地影音可播放", "串流等待新版 SDK 条件可见"],
  });
  seedCriterion(store, "crit-playable", "half-fixed-checks-pass", {
    title: "PICO 本地影音可播放",
    result: "passed",
    evidenceKind: "real_device",
  });
  seedCriterion(store, "crit-stream", "half-fixed-checks-pass", {
    title: "串流等待新版 SDK 条件可见",
    result: "failed",
    evidenceKind: "real_device",
    detail: "缺项：恢复条件未记录",
  });

  // 3) Screenshot only: cannot replace a real run.
  seedDeliverable(store, "screenshot-only", {
    title: "仅有截图",
    artifactRef: "synthetic://artifacts/pico-local-av-screenshot",
    devComplete: "failed",
    offlineTests: "unknown",
    realDeviceVerification: "unknown",
    onlyScreenshot: true,
  });

  const view = store.deliveryAcceptance();
  assert.equal(view.schema, "pa-delivery-acceptance/v1");
  assert.equal(view.origin, "synthetic");

  const qualified = view.deliverables.find((item) => item.id === "qualified-delivery");
  assert.ok(qualified);
  assert.equal(qualified.verdict, "passed");
  assert.equal(qualified.verdictLabel, "通过");
  assert.deepEqual(qualified.missingItems, []);
  assert.equal(qualified.artifact.openable, true);
  assert.equal(qualified.artifact.openMode, "read_only_locator");
  assert.equal(qualified.artifact.readOnly, true);
  assert.equal(qualified.artifact.reason, null);
  assert.ok(qualified.items.every((item) => item.result === "passed" && item.label === "通过"));

  const halfFixed = view.deliverables.find((item) => item.id === "half-fixed-checks-pass");
  assert.ok(halfFixed);
  assert.equal(halfFixed.verdict, "rejected");
  assert.equal(halfFixed.verdictLabel, "退回缺项（未通过）");
  assert.equal(halfFixed.missingItems.length, 1);
  assert.equal(halfFixed.missingItems[0]?.title, "串流等待新版 SDK 条件可见");
  assert.equal(halfFixed.missingItems[0]?.detail, "缺项：恢复条件未记录");
  const streamItem = halfFixed.items.find((item) => item.id === "crit-stream");
  assert.equal(streamItem?.result, "failed");
  assert.equal(streamItem?.label, "未通过");
  const playable = halfFixed.items.find((item) => item.id === "crit-playable");
  assert.equal(playable?.result, "passed");
  assert.equal(playable?.label, "通过");
  const halfRealDevice = halfFixed.items.find((item) => item.id === "real_device");
  assert.equal(halfRealDevice?.result, "pending_verification");
  assert.equal(halfRealDevice?.label, "待验证");

  const screenshot = view.deliverables.find((item) => item.id === "screenshot-only");
  assert.ok(screenshot);
  assert.equal(screenshot.verdict, "pending_verification");
  assert.equal(screenshot.verdictLabel, "待验证");
  assert.deepEqual(screenshot.missingItems, []);
  // Synthetic locators are never materialized and can never claim real reachability.
  assert.equal(screenshot.artifact.openable, false);
  assert.equal(screenshot.artifact.openMode, "synthetic_preview");
  assert.equal(screenshot.artifact.reason, "synthetic_artifact_not_materialized");
  const screenshotRealDevice = screenshot.items.find((item) => item.id === "real_device");
  assert.equal(screenshotRealDevice?.result, "pending_verification");
  assert.equal(screenshotRealDevice?.label, "待验证");
  assert.equal(screenshotRealDevice?.evidenceKind, "screenshot");
  assert.equal(screenshotRealDevice?.reason, "screenshot_not_real_run");
  assert.equal(screenshotRealDevice?.detail, "仅有截图，不能替代真实运行验证");
  const screenshotDev = screenshot.items.find((item) => item.id === "dev_complete");
  assert.equal(screenshotDev?.result, "pending_verification");

  assert.deepEqual(view.counts, {
    deliverables: 3,
    passed: 1,
    rejected: 1,
    pendingVerification: 1,
    items: 3 + 5 + 3,
    itemsPassed: 3 + 3 + 0,
    itemsFailed: 1,
    itemsPendingVerification: 1 + 3,
    itemsPendingUser: 0,
    itemsPlatformLimited: 0,
    toolReceipts: 0,
    toolReceiptsValid: 0,
    toolReceiptsInvalid: 0,
  });
  assert.equal(view.toolEvidence.role, "tool_evidence");
  assert.equal(view.toolEvidence.countedAsProductAcceptance, false);
  assert.deepEqual(view.toolEvidence.receipts, []);
  assert.deepEqual(view.exceptions, []);
});

test("screenshot evidence can never pass a criterion or a real-device claim", (t) => {
  const { open } = openStore(t);
  const store = open();
  seedDeliverable(store, "shot-claim", {
    devComplete: "passed",
    offlineTests: "passed",
    realDeviceVerification: "passed",
    onlyScreenshot: true,
  });
  seedCriterion(store, "shot-criterion", "shot-claim", {
    title: "真机可播放",
    result: "passed",
    evidenceKind: "screenshot",
    origin: "real",
  });
  const view = store.deliveryAcceptance();
  const deliverable = view.deliverables[0];
  assert.ok(deliverable);
  assert.equal(deliverable.verdict, "pending_verification");
  assert.notEqual(deliverable.verdict, "passed");
  const realDevice = deliverable.items.find((item) => item.id === "real_device");
  assert.equal(realDevice?.result, "pending_verification");
  assert.equal(realDevice?.reason, "screenshot_not_real_run");
  const criterion = deliverable.items.find((item) => item.id === "shot-criterion");
  assert.equal(criterion?.result, "pending_verification");
  assert.equal(criterion?.label, "待验证");
  assert.equal(criterion?.reason, "screenshot_not_real_run");
  assert.equal(criterion?.evidenceOrigin, "real");
});

test("manual and pending-user items stay pending_user and are never auto-passed", (t) => {
  const { open } = openStore(t);
  const store = open();
  seedDeliverable(store, "manual-delivery");
  seedCriterion(store, "crit-manual", "manual-delivery", {
    title: "本人体验确认",
    result: "passed",
    evidenceKind: "manual",
  });
  seedCriterion(store, "crit-pending-user", "manual-delivery", {
    title: "审美与文案风格",
    result: "pending_user",
    evidenceKind: "manual",
  });
  const view = store.deliveryAcceptance();
  const deliverable = view.deliverables[0];
  assert.ok(deliverable);
  assert.equal(deliverable.verdict, "pending_verification");
  const manual = deliverable.items.find((item) => item.id === "crit-manual");
  assert.equal(manual?.result, "pending_user");
  assert.equal(manual?.label, "待用户");
  assert.equal(manual?.reason, "manual_requires_user");
  const pendingUser = deliverable.items.find((item) => item.id === "crit-pending-user");
  assert.equal(pendingUser?.result, "pending_user");
  assert.equal(pendingUser?.label, "待用户");
  assert.equal(view.counts.itemsPendingUser, 2);
  assert.equal(view.counts.passed, 0);
});

test("platform limitation requires recorded justification; unjustified becomes failed and rejects", (t) => {
  const { open, writeArtifact } = openStore(t);
  const store = open();
  seedDeliverable(store, "justified", { artifactRef: writeArtifact("platform/justified.json") });
  seedCriterion(store, "crit-justified", "justified", {
    title: "系统分享面板",
    result: "platform_limited_justified",
    evidenceKind: "platform_limit",
    detail: "目标系统未开放该 API，附平台版本与限制说明",
  });
  seedDeliverable(store, "unjustified");
  seedCriterion(store, "crit-unjustified", "unjustified", {
    title: "系统分享面板",
    result: "platform_limited_justified",
    evidenceKind: "platform_limit",
    detail: null,
  });
  const view = store.deliveryAcceptance();
  const justified = view.deliverables.find((item) => item.id === "justified");
  assert.ok(justified);
  assert.equal(justified.verdict, "passed");
  const platformItem = justified.items.find((item) => item.id === "crit-justified");
  assert.equal(platformItem?.result, "platform_limited_justified");
  assert.equal(platformItem?.label, "有依据的平台受限");

  const unjustified = view.deliverables.find((item) => item.id === "unjustified");
  assert.ok(unjustified);
  assert.equal(unjustified.verdict, "rejected");
  const failedItem = unjustified.items.find((item) => item.id === "crit-unjustified");
  assert.equal(failedItem?.result, "failed");
  assert.equal(failedItem?.label, "未通过");
  assert.equal(failedItem?.reason, "platform_limit_unjustified");
  assert.equal(unjustified.missingItems[0]?.itemId, "crit-unjustified");
  assert.equal(view.counts.itemsPlatformLimited, 1);
  assert.equal(view.counts.itemsFailed, 1);
});

test("a missing expected criterion rejects the deliverable as a missing item", (t) => {
  const { open } = openStore(t);
  const store = open();
  seedDeliverable(store, "missing-criteria", {
    expectedCriteria: ["本地播放", "离线缓存"],
  });
  seedCriterion(store, "crit-playback", "missing-criteria", { title: "本地播放" });
  const view = store.deliveryAcceptance();
  const deliverable = view.deliverables[0];
  assert.ok(deliverable);
  assert.equal(deliverable.verdict, "rejected");
  assert.equal(deliverable.missingItems.length, 1);
  assert.equal(deliverable.missingItems[0]?.title, "离线缓存");
  assert.equal(deliverable.missingItems[0]?.detail, "缺项：未提供该验收项的判定证据");
  const missing = deliverable.items.find((item) => item.reason === "criterion_missing");
  assert.equal(missing?.result, "failed");
  assert.equal(missing?.label, "未通过");
  assert.equal(missing?.evidenceKind, "none");
});

test("artifact reachability is fail-closed inside the fixed deliveries root", (t) => {
  const { open, root, writeArtifact } = openStore(t);
  const store = open();
  const deliverable = (id: string) =>
    store.deliveryAcceptance().deliverables.find((item) => item.id === id);

  // Missing deliveries root: relative artifacts fail closed, never openable.
  seedDeliverable(store, "no-root", { artifactRef: "pico/artifact.json" });
  const noRoot = deliverable("no-root");
  assert.equal(noRoot?.artifact.openable, false);
  assert.equal(noRoot?.artifact.openMode, "unavailable");
  assert.equal(noRoot?.artifact.reason, "artifact_unreachable");
  assert.equal(noRoot?.verdict, "pending_verification");

  // Real regular readable file under <home>/deliveries is reachable (no content read).
  const reachableRef = writeArtifact("pico/artifact.json");
  seedDeliverable(store, "relative-artifact", {
    artifactRef: reachableRef,
    artifactKind: "bundle",
    artifactSummary: "相对定位的交付物清单",
  });
  const relative = deliverable("relative-artifact");
  assert.equal(relative?.artifact.openable, true);
  assert.equal(relative?.artifact.openMode, "read_only_locator");
  assert.equal(relative?.artifact.readOnly, true);
  assert.equal(relative?.artifact.reason, null);
  assert.equal(relative?.verdict, "passed");

  // Missing file under the root.
  seedDeliverable(store, "missing-artifact", { artifactRef: "pico/missing.json" });
  const missing = deliverable("missing-artifact");
  assert.equal(missing?.artifact.openable, false);
  assert.equal(missing?.artifact.openMode, "unavailable");
  assert.equal(missing?.artifact.reason, "artifact_unreachable");
  assert.equal(missing?.verdict, "pending_verification");

  // Non-regular file (directory) is not an artifact.
  mkdirSync(join(root, "pico", "dir-artifact"), { recursive: true });
  seedDeliverable(store, "dir-artifact", { artifactRef: "pico/dir-artifact" });
  const directory = deliverable("dir-artifact");
  assert.equal(directory?.artifact.openable, false);
  assert.equal(directory?.artifact.reason, "artifact_unreachable");
  assert.equal(directory?.verdict, "pending_verification");

  // A path through a regular file cannot be opened (ENOTDIR on every platform).
  seedDeliverable(store, "blocked-path", { artifactRef: "pico/artifact.json/child" });
  const blocked = deliverable("blocked-path");
  assert.equal(blocked?.artifact.openable, false);
  assert.equal(blocked?.artifact.reason, "artifact_unreachable");
  assert.equal(blocked?.verdict, "pending_verification");

  // POSIX only: an existing regular file without read permission fails closed.
  if (process.platform !== "win32") {
    const unreadableRef = writeArtifact("pico/unreadable.json");
    chmodSync(join(root, ...unreadableRef.split("/")), 0o000);
    seedDeliverable(store, "unreadable-artifact", { artifactRef: unreadableRef });
    const unreadable = deliverable("unreadable-artifact");
    assert.equal(unreadable?.artifact.openable, false);
    assert.equal(unreadable?.artifact.reason, "artifact_unreachable");
    assert.equal(unreadable?.verdict, "pending_verification");
  }

  // Symlink/junction escape inside the root resolves outside -> fail closed.
  const outside = mkdtempSync(join(tmpdir(), "pa-artifact-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true, maxRetries: 3 }));
  writeFileSync(join(outside, "secret.json"), "outside secret\n", "utf8");
  mkdirSync(root, { recursive: true });
  symlinkSync(outside, join(root, "escape"), process.platform === "win32" ? "junction" : "dir");
  seedDeliverable(store, "escape-artifact", { artifactRef: "escape/secret.json" });
  const escape = deliverable("escape-artifact");
  assert.equal(escape?.artifact.openable, false);
  assert.equal(escape?.artifact.openMode, "unavailable");
  assert.equal(escape?.artifact.reason, "artifact_out_of_root");
  assert.equal(escape?.verdict, "pending_verification");

  // Synthetic locators are explicit previews only and never openable.
  seedDeliverable(store, "synthetic-artifact", {
    artifactRef: "synthetic://artifacts/not-materialized",
  });
  const synthetic = deliverable("synthetic-artifact");
  assert.equal(synthetic?.artifact.openable, false);
  assert.equal(synthetic?.artifact.openMode, "synthetic_preview");
  assert.equal(synthetic?.artifact.reason, "synthetic_artifact_not_materialized");
  assert.equal(synthetic?.verdict, "pending_verification");

  for (const unsafe of [
    "../secret.json",
    ["C:", "Users", "someone", "artifact"].join("/"),
    "/absolute/path",
    "synthetic://../escape",
    "https://example.invalid/artifact",
    "deliverables\\artifact",
  ]) {
    assert.throws(
      () => seedDeliverable(store, `unsafe-${Math.random().toString(36).slice(2)}`, { artifactRef: unsafe }),
      /invalid_acceptance/,
      `unsafe locator must be rejected: ${unsafe}`,
    );
  }

  // Fail closed even when corrupt rows bypass the store validator.
  const corrupt: DeliverableRecord = {
    id: "corrupt",
    title: "损坏记录",
    owner: "worker-synthetic",
    goalId: null,
    artifactRef: "../escape",
    artifactKind: "app_build",
    artifactSummary: "summary",
    origin: "synthetic",
    devComplete: "passed",
    offlineTests: "passed",
    realDeviceVerification: "passed",
    onlyScreenshot: false,
    expectedCriteria: [],
    recordedAt: RECORDED_AT,
  };
  const view = deriveDeliveryAcceptance({ deliverables: [corrupt], criteria: [], toolReceipts: [] });
  const artifact = view.deliverables[0]?.artifact;
  assert.equal(artifact?.openable, false);
  assert.equal(artifact?.openMode, "unavailable");
  assert.equal(artifact?.reason, "unsafe_artifact_locator");
  assert.equal(artifact?.readOnly, true);
  assert.equal(view.deliverables[0]?.verdict, "pending_verification");

  const missingMetadata: DeliverableRecord = {
    ...corrupt,
    artifactRef: "deliverables/pico/artifact.json",
    artifactSummary: "   ",
  };
  const missingView = deriveDeliveryAcceptance({
    deliverables: [missingMetadata],
    criteria: [],
    toolReceipts: [],
  });
  assert.equal(missingView.deliverables[0]?.artifact.openable, false);
  assert.equal(missingView.deliverables[0]?.artifact.reason, "missing_artifact_metadata");
  assert.equal(missingView.deliverables[0]?.verdict, "pending_verification");

  // Pure derivation without an explicit root fails closed for relative refs;
  // supplying the fixed root verifies the same record.
  const realRecord: DeliverableRecord = {
    ...corrupt,
    id: "real-record",
    artifactRef: reachableRef,
  };
  const noProbe = deriveDeliveryAcceptance({
    deliverables: [realRecord],
    criteria: [],
    toolReceipts: [],
  });
  assert.equal(noProbe.deliverables[0]?.artifact.openable, false);
  assert.equal(noProbe.deliverables[0]?.artifact.reason, "artifact_unreachable");
  assert.equal(noProbe.deliverables[0]?.verdict, "pending_verification");
  const withRoot = deriveDeliveryAcceptance(
    { deliverables: [realRecord], criteria: [], toolReceipts: [] },
    { artifactRoot: root },
  );
  assert.equal(withRoot.deliverables[0]?.artifact.openable, true);
  assert.equal(withRoot.deliverables[0]?.verdict, "passed");
});

test("technical conclusion and owner aesthetic judgment are always separate", (t) => {
  const { open, writeArtifact } = openStore(t);
  const store = open();
  seedDeliverable(store, "tech-a", { artifactRef: writeArtifact("tech/a.json") });
  seedDeliverable(store, "tech-b", {
    artifactRef: writeArtifact("tech/b.json"),
    devComplete: "failed",
  });
  const view = store.deliveryAcceptance();
  for (const deliverable of view.deliverables) {
    assert.equal(deliverable.technical.verdict, deliverable.verdict);
    assert.equal(deliverable.technical.verdictLabel, deliverable.verdictLabel);
    assert.ok(deliverable.technical.note.length > 0);
    assert.equal(deliverable.aesthetic.state, "pending_user");
    assert.equal(deliverable.aesthetic.label, "待用户判断");
    assert.equal(deliverable.aesthetic.decidedBy, null);
    assert.ok(deliverable.aesthetic.note.length > 0);
    assert.notEqual(deliverable.technical.note, deliverable.aesthetic.note);
  }
  assert.equal(view.deliverables[0]?.technical.verdict, "passed");
  assert.equal(view.deliverables[1]?.technical.verdict, "pending_verification");
});

test("tool evidence is validated structurally, labeled as tool evidence, and never counted as product acceptance", (t) => {
  const { open } = openStore(t);
  const store = open();
  const receipt = makeReceipt();
  const validation = validateAcceptanceReceipt(receipt);
  assert.equal(validation.valid, true, validation.errors.join("; "));
  assert.equal(validation.receiptId, "receipt-synthetic-001");
  assert.equal(validation.isolation, "synthetic");
  assert.equal(validation.trials, 2);
  assert.equal(validation.graderIndependent, true);
  assert.equal(validation.summary?.denominator, 4);
  assert.equal(validation.summary?.passed, 4);
  assert.equal(validation.manifestSha256, receipt.manifest.sha256);

  // A synthetic passing receipt must not create or promote any product deliverable.
  seedDeliverable(store, "pending-only", {
    devComplete: "passed",
    offlineTests: "unknown",
    realDeviceVerification: "unknown",
  });
  store.record({
    op: "acceptanceToolReceipt",
    id: "tool-receipt-1",
    receipt,
    recordedAt: RECORDED_AT,
  });
  const view = store.deliveryAcceptance();
  assert.equal(view.deliverables.length, 1);
  assert.equal(view.deliverables[0]?.verdict, "pending_verification");
  assert.equal(view.counts.deliverables, 1);
  assert.equal(view.counts.passed, 0);
  assert.equal(view.counts.toolReceipts, 1);
  assert.equal(view.counts.toolReceiptsValid, 1);
  assert.equal(view.counts.toolReceiptsInvalid, 0);
  assert.equal(view.toolEvidence.role, "tool_evidence");
  assert.equal(view.toolEvidence.countedAsProductAcceptance, false);
  assert.match(view.toolEvidence.note, /不计入产品验收页/);
  const receiptView = view.toolEvidence.receipts[0];
  assert.ok(receiptView);
  assert.equal(receiptView.valid, true);
  assert.equal(receiptView.countedAsProductAcceptance, false);
  assert.equal(receiptView.summary?.passed, 4);
  assert.equal(receiptView.manifestSha256, receipt.manifest.sha256);
  assert.deepEqual(view.exceptions, []);

  // Invalid receipts are rejected by the store with invalid_acceptance.
  const badSummary = makeReceipt();
  badSummary.summary.passed = 3;
  assert.throws(
    () =>
      store.record({
        op: "acceptanceToolReceipt",
        id: "tool-receipt-bad",
        receipt: badSummary,
        recordedAt: RECORDED_AT,
      }),
    /invalid_acceptance/,
  );

  // Corrupt rows surfaced through derivation fail closed and are never counted.
  const derived = deriveDeliveryAcceptance({
    deliverables: [],
    criteria: [],
    toolReceipts: [{ id: "corrupt-receipt", receipt: badSummary, recordedAt: RECORDED_AT }],
  });
  assert.equal(derived.toolEvidence.receipts[0]?.valid, false);
  assert.ok((derived.toolEvidence.receipts[0]?.errors.length ?? 0) > 0);
  assert.equal(derived.counts.toolReceiptsValid, 0);
  assert.equal(derived.counts.toolReceiptsInvalid, 1);
  assert.equal(derived.exceptions[0]?.kind, "invalid_tool_receipt");
  assert.equal(derived.exceptions[0]?.identity, "corrupt-receipt");
  assert.equal(derived.counts.deliverables, 0);
});

test("receipt validation mirrors verify_acceptance_receipt.py structural rules", () => {
  const valid = makeReceipt({ trials: 1 });
  assert.equal(validateAcceptanceReceipt(valid).valid, true);

  const wrongSchema = { ...valid, schema: "sf-acceptance-receipt/v2" };
  assert.equal(validateAcceptanceReceipt(wrongSchema).valid, false);

  const extraField = { ...valid, extra: true };
  const extraErrors = validateAcceptanceReceipt(extraField).errors;
  assert.ok(extraErrors.some((error) => error.includes("unknown field(s): extra")));

  const tamperedContent = structuredClone(valid);
  tamperedContent.manifest.content.manifestId = "tampered-manifest";
  const tamperedErrors = validateAcceptanceReceipt(tamperedContent).errors;
  assert.ok(
    tamperedErrors.some((error) => error.includes("contentSha256 does not match canonical")),
  );

  const isolationMismatch = structuredClone(valid);
  isolationMismatch.samples[0]!.source = "real";
  const isolationErrors = validateAcceptanceReceipt(isolationMismatch).errors;
  assert.ok(isolationErrors.some((error) => error.includes("must match receipt isolation")));

  const badStatus = makeReceipt({ statuses: ["passed", "timeout", "passed", "passed"] });
  badStatus.summary.passed = 4;
  badStatus.summary.timeout = 0;
  const badStatusErrors = validateAcceptanceReceipt(badStatus).errors;
  assert.ok(badStatusErrors.some((error) => error.includes("receipt.summary.timeout")));

  const unsafePath = structuredClone(valid);
  unsafePath.samples[0]!.evidence.path = "../escape.json";
  const pathErrors = validateAcceptanceReceipt(unsafePath).errors;
  assert.ok(pathErrors.some((error) => error.includes("plain relative POSIX path")));

  const nonIndependent = structuredClone(valid);
  nonIndependent.grader.independent = false;
  const graderErrors = validateAcceptanceReceipt(nonIndependent).errors;
  assert.ok(graderErrors.some((error) => error.includes("grader.independent must be true")));

  const unsupportedFlag = makeManifest({
    cases: [
      {
        id: "case-alpha",
        taskType: "feature",
        complexity: "low",
        smokeSha256: "a".repeat(64),
        holdoutSha256: "b".repeat(64),
        checkFlags: ["--shell"],
        checkTimeoutSec: 60,
      },
    ],
  });
  const unsupportedReceipt = structuredClone(valid);
  unsupportedReceipt.manifest = unsupportedFlag;
  const flagErrors = validateAcceptanceReceipt(unsupportedReceipt).errors;
  assert.ok(flagErrors.some((error) => error.includes("unsupported flag")));

  // Manifest content is canonicalized: different key insertion order with a
  // matching digest still validates.
  const reorderedContent = {
    cases: valid.manifest.content.cases,
    isolation: "synthetic",
    frozenAt: valid.manifest.content.frozenAt,
    manifestId: valid.manifest.content.manifestId,
    schema: valid.manifest.content.schema,
  };
  const reorderedSha = sha256(canonicalJson(reorderedContent));
  const reorderedReceipt = structuredClone(valid);
  reorderedReceipt.manifest.content = { ...reorderedContent, contentSha256: reorderedSha };
  reorderedReceipt.manifest.sha256 = sha256(
    canonicalJson(reorderedReceipt.manifest.content),
  );
  const reordered = validateAcceptanceReceipt(reorderedReceipt);
  assert.equal(reordered.valid, true, reordered.errors.join("; "));
});

test("store/CLI validation is fail-closed and idempotent for acceptance records", async (t) => {
  const { open } = openStore(t);
  const store = open();

  const record = seedDeliverable(store, "idem-delivery");
  assert.deepEqual(seedDeliverable(store, "idem-delivery"), record);
  assert.throws(
    () => seedDeliverable(store, "idem-delivery", { title: "changed title" }),
    /id_conflict/,
  );

  assert.throws(
    () => seedDeliverable(store, "bad-origin", { origin: "mixed" }),
    /invalid_acceptance/,
  );
  assert.throws(
    () => seedDeliverable(store, "bad-status", { devComplete: "done" }),
    /invalid_acceptance/,
  );
  assert.throws(
    () => seedDeliverable(store, "bad-goal", { goalId: "missing-goal" }),
    /unknown_goal/,
  );
  assert.throws(
    () => seedDeliverable(store, "dup-criteria", { expectedCriteria: ["a", "a"] }),
    /invalid_acceptance/,
  );
  assert.throws(
    () => seedCriterion(store, "orphan-criterion", "missing-deliverable"),
    /unknown_deliverable/,
  );
  assert.throws(
    () => seedCriterion(store, "bad-result", "idem-delivery", { result: "ok" }),
    /invalid_acceptance/,
  );
  assert.throws(
    () => seedCriterion(store, "bad-kind", "idem-delivery", { evidenceKind: "video" }),
    /invalid_acceptance/,
  );

  const direct = await execute(store, { op: "deliveryAcceptance" });
  assert.deepEqual(direct, store.deliveryAcceptance());
  await assert.rejects(
    () => execute(store, { op: "deliveryAcceptance", extra: true }),
    /invalid_input/,
  );
});

test("view origin distinguishes synthetic, real, mixed and unknown sources", (t) => {
  const { open } = openStore(t);
  const store = open();
  assert.equal(store.deliveryAcceptance().origin, "unknown");

  seedDeliverable(store, "syn-a", { origin: "synthetic" });
  assert.equal(store.deliveryAcceptance().origin, "synthetic");

  seedDeliverable(store, "real-a", { origin: "real" });
  assert.equal(store.deliveryAcceptance().origin, "mixed");

  const criteria: DeliverableCriterionRecord[] = [];
  const unknownView = deriveDeliveryAcceptance({
    deliverables: [
      {
        id: "unknown-only",
        title: "未知来源",
        owner: "worker-synthetic",
        goalId: null,
        artifactRef: "synthetic://artifacts/unknown",
        artifactKind: "app_build",
        artifactSummary: "summary",
        origin: "unknown",
        devComplete: "unknown",
        offlineTests: "unknown",
        realDeviceVerification: "unknown",
        onlyScreenshot: false,
        expectedCriteria: [],
        recordedAt: RECORDED_AT,
      },
    ],
    criteria,
    toolReceipts: [],
  });
  assert.equal(unknownView.origin, "unknown");
});

test("criteria referencing an unknown deliverable surface as an exception", () => {
  const view = deriveDeliveryAcceptance({
    deliverables: [],
    criteria: [
      {
        id: "dangling-criterion",
        deliverableId: "missing-deliverable",
        title: "悬空验收项",
        result: "passed",
        evidenceKind: "real_device",
        origin: "synthetic",
        detail: null,
        recordedAt: RECORDED_AT,
      },
    ],
    toolReceipts: [],
  });
  assert.equal(view.deliverables.length, 0);
  assert.equal(view.exceptions.length, 1);
  assert.equal(view.exceptions[0]?.kind, "unknown_deliverable");
  assert.equal(view.exceptions[0]?.identity, "dangling-criterion");
});
