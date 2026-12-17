import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { createFactoryKernel, type ExecutionNode, type RunState, type VisualCapture, type VisualEvidence,
  type VisualHost, type VisualDecision } from "../src/kernel/index.js";
import { initialVisual, validVisualOrder } from "../src/delivery/visual.js";
import { digest } from "../src/state/actions.js";

const version = "a".repeat(40);
const factoryId = "demo";
const requirementId = "theme";
const release = { kind: "pipeline", version: "1.0.0.7", environment: "test" } as const;
const targets: ExecutionNode[] = [
  ...["scm-artifact", "goofy-deployment", "page-resources", "mr-review"].map(id => ({ ...release, id })),
  { id: "report", kind: "delivery", target: "mr" },
];

// Synthetic bytes only exercise the decoder in the isolated host fixture.
function png() {
  const chunk = (name: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(name), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.from("00000168000002800806000000", "hex")),
    chunk("IDAT", deflateSync(Buffer.alloc(640 * (360 * 4 + 1)))), chunk("IEND", Buffer.alloc(0))]);
}

async function fixture(t: TestContext, nodes: ExecutionNode[] = [], file = "apps/demo-web/src/card.tsx", explicit = true) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-visual-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const repo = path.join(homeDir, "repo");
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, windowsHide: true, stdio: "ignore" });
  git("init", "-b", "main");
  git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "start");
  const put = (name: string, data: unknown) => {
    const p = path.join(homeDir, name + ".json");
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(data));
    return p;
  };
  const apiVersion = "software-factory/v1";
  const scenarioPath = put("mock", { builds: { default: { operations: [{ action: "write", path: file, content: "sample" }] } } });
  const configPath = put("factory", {
    apiVersion, kind: "FactoryConfig", metadata: { name: factoryId },
    runtime: { worktreesDir: "./trees", commitMode: "verify-only", silentExecMode: "node-hidden" },
    providers: { mock: { kind: "mock", scenarioPath } },
    roles: { planner: { primary: "mock" }, builder: { primary: "mock" }, reviewer: { primary: "mock" } },
  });
  put("pipelines/feature-dev", { apiVersion, kind: "PipelineConfig", metadata: { id: "feature-dev", name: "Feature" } });
  const open = () => createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
  const kernel = open();
  kernel.factories.register({ id: factoryId, configPath });
  const { specPath } = kernel.factories.createSpec(factoryId, {
    id: "new-card", requirementId, repo, riskLevel: "yellow", pipeline: "feature-dev", executionNodes: nodes,
    allowedPaths: ["apps/**", "server/**"], testCommand: "node --version",
    ...(explicit ? { visualAcceptance: { required: true, states: ["desktop", "mobile"] } } : {}),
  });
  const start = { factoryId, specPath };
  const pending = await kernel.sessions.start(start);
  assert.equal(pending.status, "paused_for_approval");
  const runId = pending.sessionId;
  const result = await kernel.sessions.resume(runId, { factoryId, approve: true, approvalId: pending.receipt?.wait?.approvalId });
  assert.equal(result.status, "passed", result.receipt?.nextAction);
  const receipt = result.receipt!;
  assert.equal(receipt.review?.approved, true);
  const binding = { runId, receiptDigest: digest(receipt), requirementId };
  const progress = async () => (await open().sessions.get(runId, factoryId)).progress!;
  const cli = (command: string) => spawnSync(process.execPath,
    [fileURLToPath(new URL("../src/cli.js", import.meta.url)), command, runId, "--factory", factoryId],
    { env: { ...process.env, SF_HOME: homeDir }, encoding: "utf8", windowsHide: true });
  const bytes = png();
  const stamp = new Date().toISOString();
  const capture = (state: string): VisualCapture => ({
    state, navigationId: "nav-" + state, entryUrl: "https://example.test/card", tenantId: "test",
    profileId: "qa", viewport: { width: 360, height: 640 }, capturedAt: stamp,
    screenshotRef: "image-" + state, screenshotSha256: createHash("sha256").update(bytes).digest("hex"),
    uxRef: "figma-v1", comparison: "real-pass", comparisonRef: "diff-" + state,
  });
  const evidence: VisualEvidence = { ...binding, source: "readback", deploymentStatus: "success",
    scmVersion: "1.0.0.7", mrSha: version, scmCommit: version, channelId: 3, deploymentId: 5,
    feEnv: "ppe_example", backendLane: "ppe_backend", deployedAt: stamp, blockers: [],
    scmRef: "artifact", deploymentRef: "deployed", pageRef: "page", resourceHashes: { main: digest("main") },
    captures: (explicit ? ["desktop", "mobile"] : ["default"]).map(capture),
  };
  const host: VisualHost = {
    readDeployment: async () => evidence,
    readScreenshot: async ref => {
      const c = evidence.captures.find(c => c.screenshotRef === ref)!;
      return { source: "browser", runId, data: c.comparison === "mock-pending" ? "mock" : "real",
        actualCanary: 3, deploymentId: 5, loadedVersion: "1.0.0.7", resourceHashes: { main: digest("main") },
        backendLane: "ppe_backend", feEnv: "ppe_example", captureDigest: digest(c), bytes };
    },
  };
  const sync = (overrides?: Partial<VisualHost>) => open().sessions.syncVisual(runId, { ...host, ...overrides }, factoryId);
  const decide = (decision: VisualDecision["decision"], overrides?: Partial<VisualDecision>) =>
    sync({ readHumanDecision: async request => ({ ...request, decision, source: "human", role: "qa",
      actorId: "qa-one", decidedAt: new Date().toISOString(), basisRef: "ticket", ...overrides }) });
  return { open, runId, binding, progress, host, sync, decide, evidence, receipt, cli, start, scenarioPath };
}

test("scope is conservative and a work order cannot self-exempt, self-approve or override the human node", () => {
  const state = { status: "passed", visualPolicy: { required: false, states: ["default"] } } as RunState;
  for (const file of ["apps/tag-web/src/api.ts", "shared/icon.svg", "client/page.js", "src/screen.vue", "src/unknown.ts"]) {
    assert.equal(initialVisual(state, [file])?.status, "waiting_human");
  }
  assert.equal(initialVisual(state, ["backend/orders.go", "docs/readme.md"])?.status, "exempt");
  assert.equal(initialVisual({ ...state, visualPolicy: undefined }, ["page.tsx"]), undefined);
  for (const value of [false, {}, { required: false }, { required: true, states: [] },
    { required: true, states: ["one","one"] }, { required: true, decision: "approved" }]) assert.equal(validVisualOrder(value), false);
});

test("UI automatically gates the actual delivery and MR readback, then invalidates them on rollback", async t => {
  const { open, runId, binding, receipt, progress, sync, decide, cli, evidence } = await fixture(t, targets, undefined, false);
  assert.equal(receipt.visualAcceptance?.required, true);
  const completed = (await open().sessions.get(runId, factoryId)).events.find(e => e.type === "session.completed")!;
  assert.equal(open().notifications.handleEvent(completed)?.category, "human_intervention_required");
  assert.equal(cli("visual-check").status, 1);
  const observe = (nodeId: string, revision: number, evidenceRef: string, status: "succeeded" | "rolled_back" = "succeeded") =>
    open().sessions.observe(runId, async () => ({ ...release, runId, receiptDigest: binding.receiptDigest,
      nodeId, revision, eventId: "event-" + revision, status, evidenceRef }), factoryId);
  const deliver = () => open().sessions.observe(runId, async () => ({ runId, receiptDigest: binding.receiptDigest,
    nodeId: "report", revision: 1, eventId: "sent", kind: "delivery", target: "mr", status: "delivered", evidenceRef: "link" }), factoryId);
  assert.equal((await sync()).reason, "invalid_deployment");
  await observe("scm-artifact", 1, "artifact");
  await observe("goofy-deployment", 2, "deployed");
  await observe("page-resources", 3, "page");
  await assert.rejects(deliver(), /Visual acceptance/);
  await assert.rejects(observe("mr-review", 4, "reviewed"), /Visual acceptance/);
  const signal = await open().sessions.signal({ factoryId, runId, receiptDigest: binding.receiptDigest,
    eventId: "notify", nodeId: "mr-review", trigger: "observation" }, { queryNode: async () => assert.fail("gate was skipped") });
  assert.equal(signal.outcome, "waiting");
  assert.equal((await decide("approved")).status, "waiting_human");
  assert.equal((await progress()).delivery, "review");
  const approved = await decide("approved");
  assert.equal(approved.realE2E, true);
  assert.equal((await open().sessions.get(runId, factoryId)).nodeInstances?.find(n => n.kind === "visual")?.status, "approved");
  assert.equal(approved.decision?.actorId, "qa-one");
  assert.equal(cli("visual-check").status, 0);
  assert.equal(JSON.parse(cli("status").stdout).visualAcceptance.status, "approved");
  await observe("mr-review", 4, "reviewed");
  assert.equal((await deliver()).delivery, "confirmed");
  await assert.rejects(sync({ readDeployment: async () => {
    await observe("goofy-deployment", 5, "rollback", "rolled_back");
    return evidence;
  } }), /Stale visual readback/);
  assert.equal((await progress()).visualAcceptance?.cleared, false);
  assert.notEqual((await progress()).delivery, "confirmed");
  assert.equal(cli("visual-check").status, 1);
  assert.equal(digest((await open().sessions.get(runId, factoryId)).receipt), digest(receipt));
});

test("reject missing or mismatched evidence and spoofed human decisions; only explicit waiver clears mock", async t => {
  const { sync, decide, evidence, host } = await fixture(t);
  assert.equal((await sync({ readDeployment: async () => undefined })).status, "waiting_human");
  for (const missing of ["login", "tenant", "data"] as const) {
    assert.equal((await sync({ readDeployment: async () => ({ ...evidence, captures: [], missing }) })).reason, missing);
  }
  for (const bad of [{ runId: "other" }, { receiptDigest: digest("expired") }, { deploymentId: 1 }, { feEnv: "ppe_wrong" },
    { resourceHashes: { main: digest("changed") } }, { scmVersion: "wrong" }, { synthetic: true }, { scmCommit: "b".repeat(40) }]) {
    assert.equal((await sync({ readDeployment: async () => ({ ...evidence, ...bad }) })).cleared, false);
  }
  for (const bad of [{ bytes: Buffer.from("text") }, { source: "synthetic" }, { data: "mock" }, { captureDigest: digest("wrong") }]) {
    const result = await sync({ readScreenshot: async ref => ({ ...await host.readScreenshot(ref), ...bad }) as never });
    assert.equal(result.reason, "invalid_screenshot");
  }
  const first = evidence.captures[0]!;
  const text = Buffer.from("not a screenshot");
  const forged = { ...first, screenshotSha256: createHash("sha256").update(text).digest("hex") };
  assert.equal((await sync({
    readDeployment: async () => ({ ...evidence, captures: [forged] }),
    readScreenshot: async ref => ({ ...(await host.readScreenshot(ref))!, captureDigest: digest(forged), bytes: text }),
  })).reason, "invalid_screenshot");
  for (const bad of [{ capturedAt: "2000-01-01T00:00:00Z" }, { entryUrl: "https://example.test/?private=bad" },
    { uxRef: "" }, { viewport: { width: 0, height: 20 } }, { viewport: { width: 1000, height: 20 } }]) {
    const v = await sync({ readDeployment: async () => ({ ...evidence, captures: [{ ...first, ...bad }] }) });
    assert.equal(v.cleared, false);
    assert.equal(v.evidence, undefined);
  }
  assert.equal((await sync({ readDeployment: async () => ({ ...evidence, captures: [first] }) })).reason, "missing_state");
  await sync();
  assert.equal((await decide("approved", { evidenceDigest: digest("other") })).cleared, false);
  await sync();
  assert.equal((await decide("approved", { source: "model" as never })).cleared, false);
  first.comparison = "mock-pending";
  assert.equal((await sync()).reason, "mock_pending");
  assert.equal((await decide("approved")).cleared, false);
  const waiver = await decide("waived");
  assert.equal(waiver.status, "waived");
  assert.equal(waiver.realE2E, false);
  assert.equal(waiver.cleared, true);
  first.comparison = "real-fail";
  assert.equal((await sync()).status, "blocked");
  assert.equal((await decide("waived")).cleared, false);
  first.comparison = "real-pass";
  evidence.blockers = ["layout"];
  assert.equal((await sync()).status, "blocked");
  assert.equal((await decide("approved")).cleared, false);
  evidence.blockers = [];
  await sync();
  assert.equal((await decide("change-requested")).status, "blocked");
  assert.equal((await decide("approved")).cleared, false);
});

test("non-page paths record exemption; explicit visual request overrides it", async t => {
  const backend = await fixture(t, [], "server/orders.go", false);
  assert.deepEqual(backend.receipt.visualAcceptance?.basis, ["server/orders.go"]);
  assert.equal(backend.receipt.visualAcceptance?.status, "exempt");
  assert.equal(backend.cli("visual-check").status, 0);
  await assert.rejects(backend.sync(), /No matching visual gate/);
  const forced = await fixture(t, [], "server/orders.go");
  assert.equal(forced.receipt.visualAcceptance?.cleared, false);
});

test("previous-run reuses neither screenshots nor approvals", async t => {
  const { open, start, runId, sync, decide, evidence, scenarioPath } = await fixture(t);
  await sync();
  assert.equal((await decide("approved")).status, "approved");
  const builds = fs.readFileSync(scenarioPath);
  fs.writeFileSync(scenarioPath, JSON.stringify({ builds: { default: { throwError: "fixture interruption" } } }));
  const failure = await open().sessions.start({ ...start, previousRunId: runId, approve: true });
  assert.equal(failure.status, "failed_error");
  const failedDigest = digest(failure.receipt);
  fs.writeFileSync(scenarioPath, builds);
  const next = await open().sessions.start({ ...start, previousRunId: failure.sessionId });
  assert.equal(next.status, "paused_for_approval");
  await open().sessions.resume(next.sessionId, { factoryId, approve: true, approvalId: next.receipt?.wait?.approvalId });
  const stale = await open().sessions.syncVisual(next.sessionId, {
    readDeployment: async () => evidence, readScreenshot: async () => assert.fail("stale run"),
  }, factoryId);
  assert.equal(stale.cleared, false);
  assert.equal(digest((await open().sessions.get(failure.sessionId, factoryId)).receipt), failedDigest);
  assert.equal((await open().sessions.get(runId, factoryId)).progress?.visualAcceptance?.status, "approved");
});

test("a staged rename cannot hide the original UI path behind a non-page destination", async t => {
  const { getChangedFiles, getCommittedChangedFiles } = await import("../src/workspace/git-worktree.js");
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "sf-visual-rename-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, windowsHide: true, stdio: "ignore" });
  git("init", "-b", "main");
  const commit = () => git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "test");
  fs.writeFileSync(path.join(repo, "icon.svg"), "fixture");
  git("add", "icon.svg");
  commit();
  git("mv", "icon.svg", "archive.txt");
  assert.deepEqual(await getChangedFiles(repo), ["archive.txt", "icon.svg"]);
  commit();
  assert.deepEqual(await getCommittedChangedFiles(repo, "HEAD~1"), ["archive.txt", "icon.svg"]);
});
