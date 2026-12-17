import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  AutonomousScheduler, createFactoryKernel, type CompositionHost, type FlowApproval, type FlowObserver,
  type FlowRequest, type FlowRunScope, type PipelineDefinition, type ProjectConfig, type SoftwareFactoryKernel,
} from "../src/kernel/index.js";

const scope = { factoryId: "example", projectId: "application" };
const verify: FlowRequest = { ...scope, ref: "project/verify-only@1", requirementId: "change-demo", goal: "verify" };
const entry = {
  apiVersion: "software-factory/v2", kind: "PipelineDefinition", revision: 1, level: "entry",
} as const;

function fixture(t: TestContext, host: CompositionHost = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sf-flow-e2e-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, "home");
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  fs.writeFileSync(path.join(repo, "verify.mjs"), [
    'import fs from "node:fs"; import os from "node:os"; import path from "node:path";',
    'import { spawn } from "node:child_process";',
    'const record = path.join(os.homedir(), "calls");',
    'const step = process.argv[2];',
    'if (process.env.SF_HOME || !fs.existsSync(".git")) process.exit(6);',
    'const first = !fs.existsSync(record) || !fs.readFileSync(record, "utf8").includes(step);',
    'fs.appendFileSync(record,step+"\\n");',
    'if (step === "unit" && first) {',
    '  spawn(process.execPath, ["-e", "setTimeout(()=>{},15000)"]);',
    '  setTimeout(()=>{},15000);',
    '}',
  ].join("\n"));
  git("add", "verify.mjs");
  git("commit", "-qm", "fixture");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  const open = () => createFactoryKernel({ homeDir, autoSeedDefaultFactory: false, compositionHost: host });
  const kernel = open();
  const factory = kernel.factories.create({ id: scope.factoryId, transportMode: "local-only", preset: "minimal" });
  const project: ProjectConfig = {
    apiVersion: "software-factory/v1", kind: "ProjectConfig", metadata: { id: scope.projectId, name: "Example" },
    target: { repo, baseBranch: "origin/main" }, defaults: { riskLevel: "green" },
    requiredGates: { deterministic: [{ name: "route", command: "node verify.mjs route" }] },
  };
  const save = () => kernel.projects.upsert({ id: scope.projectId, repo, config: project }, scope.factoryId);
  save();
  function define(definition: PipelineDefinition, shared = false) {
    const dir = path.join(factory.rootDir, "compositions", shared ? "shared" : "projects/" + scope.projectId);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, definition.id + "-" + definition.revision + ".json");
    fs.writeFileSync(file, JSON.stringify(definition));
    return file;
  }
  function start(request = verify, requestId = "start") {
    const { planDigest } = kernel.compositions.preview(request);
    return kernel.compositions.start({ ...request, planDigest, requestId });
  }
  return { root, homeDir, repo, git, base, factory, kernel, open, project, save, define, start };
}

async function progress(kernel: SoftwareFactoryKernel, run: FlowRunScope, limit = 15) {
  for (let i = 0; i < limit; i++) {
    const tick = await kernel.tickScheduler({ waitForInFlight: true });
    if (tick.dispatched.length === 0) break;
  }
  return kernel.compositions.getRun(run);
}

test("a timed-out process group in a nested project check is retried alone after restart", {
  skip: process.platform === "win32" && "A Windows timeout requires explicit controller exit proof.",
}, async t => {
  const { kernel, project, save, define, repo, git, base, factory, homeDir, open, start } = fixture(t);
  project.requiredGates!.deterministic!.push(
    { name: "prepare", command: "node verify.mjs prepare", requires: ["route"] },
    ...["types", "lint", "unit"].map(name => ({
      name, command: "node verify.mjs " + name, requires: ["prepare"], timeoutSec: name === "unit" ? 1 : 10,
    })),
  );
  save();
  define({ ...entry, id: "preflight", nodes: [
    { id: "verify", uses: verify.ref }, { id: "complete", op: "join", needs: ["verify"] },
  ] });
  const req = { ...verify, ref: "project/preflight@1" };
  const flows = kernel.compositions;
  const events: string[] = [];
  kernel.eventBus.subscribe({}, event => events.push(event.type));
  const a = flows.preview(req);
  assert.equal(a.sourceRevision, base);
  assert.equal(a.nodes.length, 6);
  assert.deepEqual(flows.preview(req), a);
  assert.deepEqual(await kernel.tickScheduler().then(r => r.dispatched), []);
  assert.deepEqual(events, []);
  assert.equal(fs.existsSync(path.join(factory.runsDir, ".compositions")), false);
  fs.writeFileSync(path.join(repo, "verify.mjs"), "process.exit(9)");
  const run = start(req);
  const failed = await progress(kernel, run);
  const before = failed.nodes.find(n => n.nodePath === "verify/unit")!;
  assert.equal(failed.status, "failed", JSON.stringify(failed.nodes));
  assert.equal(before.issue?.code, "TOOL_TIMEOUT");
  const first = before.attempts[0]!;
  assert.equal(first.exitCode, 124);
  assert.ok(first.evidenceRef);
  const receipt = JSON.parse(fs.readFileSync(path.join(factory.runsDir, ".compositions", run.rootRunId, "evidence",
    first.evidenceRef + ".json"), "utf8"));
  assert.equal(receipt.timedOut, true);
  assert.equal(receipt.processExited, true);
  assert.equal(receipt.inputDigest, first.inputDigest);
  assert.deepEqual(failed.nodes.at(-1)?.rootCauseIds, ["verify/unit"]);
  const restart = open();
  const selection = { ...scope, rootRunId: run.rootRunId, nodePath: "verify/unit" };
  const retry = restart.compositions.previewRetry(selection);
  assert.deepEqual(retry.redo, ["verify/unit"]);
  assert.deepEqual(new Set(retry.keep), new Set(["verify/route", "verify/prepare", "verify/types", "verify/lint"]));
  const execute = { ...selection, revision: retry.revision, retryDigest: retry.retryDigest, requestId: "retry" };
  const pending = restart.compositions.retry(execute);
  assert.equal(restart.compositions.retry(execute).revision, pending.revision);
  const done = await progress(restart, run);
  assert.equal(done.status, "succeeded", JSON.stringify(done.nodes));
  assert.deepEqual(done.nodes.map(n => n.attempts.length).sort(), [1, 1, 1, 1, 1, 2]);
  assert.deepEqual(done.outcomes, { local: "verified", delivery: "not_requested", live: "unknown" });
  assert.equal(done.nodes.find(n => n.nodePath === "verify/unit")!.attempts[0]!.evidenceRef, first.evidenceRef);
  assert.equal(git("rev-parse", "HEAD"), base);
  assert.equal(git("status", "--porcelain"), "M verify.mjs");
  assert.equal(git("worktree", "list", "--porcelain").split("worktree ").length, 2);
  assert.equal(fs.readFileSync(path.join(repo, "verify.mjs"), "utf8"), "process.exit(9)");
  assert.equal(fs.existsSync(path.join(homeDir, "checkouts", run.rootRunId, ".git")), true);
  assert.equal(JSON.stringify(done).includes(repo), false);
  assert.equal(kernel.sessions.list().length, 0);
});

test("a waiting approval costs no execution slot, and only a trusted, current root binding can release it", async t => {
  let grant: FlowApproval | undefined;
  let approval: Parameters<NonNullable<CompositionHost["approval"]>>[0] | undefined;
  const { kernel, project, save, start, open } = fixture(t, { approval: b => { approval = b; return grant; } });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  project.defaults = { riskLevel: "yellow", limits: { maxTotalMinutes: 25 } };
  save();
  const waiting = start();
  assert.equal(waiting.status, "waiting_approval");
  const restart = open();
  t.mock.timers.tick(30 * 60_000);
  const signal = { ...scope, rootRunId: waiting.rootRunId, revision: waiting.revision, eventId: "ready", nodePath: "route" };
  const stillWaiting = restart.compositions.signal(signal);
  assert.equal(stillWaiting.activeMs, 0);
  assert.equal(restart.compositions.signal(signal).revision, stillWaiting.revision);
  assert.equal(stillWaiting.status, "waiting_approval");
  assert.ok(approval);
  grant = { ...approval, decision: "approved", evidenceRef: "proof", expiresAt: new Date(Date.now() - 1).toISOString() };
  const sched = new AutonomousScheduler({ kernel: restart, maxConcurrentRuns: 1 });
  assert.equal((await sched.tickOnce()).runningCount, 0);
  assert.equal(restart.compositions.getRun(waiting).nodes[0]?.issue?.code, "APPROVAL_EXPIRED");
  grant.expiresAt = new Date(Date.now() + 30_000).toISOString();
  grant.rootRunId = "another";
  assert.equal((await sched.tickOnce()).dispatched.length, 0);
  grant.rootRunId = waiting.rootRunId;
  const end = await progress(restart, waiting);
  assert.equal(end.status, "succeeded", JSON.stringify(end.nodes));
  assert.equal(end.nodes[0]?.attempts.length, 1);
  assert.equal(end.activeMs, 0);
});

test("same source and a changed external input invalidate only the declared consumers", async t => {
  const { kernel, project, save, start, git } = fixture(t);
  project.externalInputs = { bundle: { owner: "translations", version: "one" } };
  project.requiredGates!.deterministic!.push(
    { name: "prepare", command: "node verify.mjs prepare", requires: ["route"], inputs: ["bundle"] },
    { name: "audit", command: "node verify.mjs audit", requires: ["prepare"] },
    { name: "coverage", command: "node verify.mjs coverage", requires: ["prepare"], inputs: ["bundle"] },
  );
  save();
  const flows = kernel.compositions;
  const stale = flows.preview(verify);
  project.externalInputs.bundle!.version = "two";
  save();
  assert.throws(() => flows.start({ ...verify, planDigest: stale.planDigest, requestId: "old" }), /Preview/);
  const original = start();
  const done = await progress(kernel, original);
  assert.equal(done.status, "succeeded");
  project.externalInputs.bundle!.version = "three";
  save();
  flows.resume({ ...done, requestId: "refresh" });
  const refreshed = await progress(kernel, original);
  assert.deepEqual(refreshed.nodes.map(n => n.attempts.length), [1, 2, 1, 2]);
  git("commit", "--allow-empty", "-qm", "next");
  git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
  const moved = flows.resume({ ...refreshed, requestId: "new-baseline" });
  assert.equal(moved.status, "failed");
  assert.equal(moved.nodes[0]!.issue?.code, "CANDIDATE_CHANGED");
  assert.equal(flows.start({ ...verify, requestId: "start", planDigest: original.plan.planDigest }).rootRunId, done.rootRunId);
  const replacement = flows.start({ ...verify, requestId: "replacement", planDigest: flows.preview(verify).planDigest, previousRunId: moved.rootRunId });
  assert.equal(replacement.previousRunId, original.rootRunId);
  assert.notEqual(replacement.plan.candidateDigest, original.plan.candidateDigest);
});

test("versioned readback stops at the failing leaf, refreshes only consumers, and never claims production", async t => {
  let version = "candidate-a";
  let state: "old" | "valid" | "rollback" = "old";
  const calls: string[] = [];
  function stage(id: string, input?: string, requires?: string[]): FlowObserver {
    return {
      contract: {
        available: true, inputs: input ? { source: input } : {}, outputs: { proof: id },
        version: "reader-v1", requires, proves: id === "report" ? "acceptance" : undefined,
      },
      node: { id, version, kind: "pipeline", environment: "test" },
      async queryNode(q) {
        calls.push(id);
        const mismatch = id === "page" && state === "old";
        const rollback = id === "deploy" && state === "rollback";
        if (id === "report") assert.equal(q.inputs.source, "evidence-page");
        return {
          runId: q.runId, nodeId: id, revision: q.revision, eventId: q.eventId, receiptDigest: q.receiptDigest,
          kind: "pipeline", environment: "test", version, evidenceRef: mismatch ? "wrong-page" : "evidence-" + id,
          status: mismatch ? "failed" : rollback ? "rolled_back" : "succeeded",
          reasonCode: mismatch ? "RESOURCE_VERSION_MISMATCH" : undefined,
        };
      },
    };
  }
  const { kernel, define, open, start } = fixture(t, { observers: () => ({
    deployment: stage("deploy", "Target"), resources: stage("page", "deploy", ["deployment"]),
    cases: stage("report", "page", ["resources"]),
  }) });
  const component: PipelineDefinition = {
    ...entry, id: "inspect", level: "component",
    inputs: { target: "Target" }, outputs: { ready: "assets.proof" },
    nodes: [
      { id: "channel", op: "observe", capability: "deployment", with: { source: "input.target" } },
      { id: "assets", op: "observe", capability: "resources", needs: ["channel"], with: { source: "channel.proof" } },
    ],
  };
  define(component);
  define({ ...entry, id: "acceptance", inputs: { target: "Target" }, outputs: { verified: "test.proof" }, nodes: [
    { id: "environment", uses: "project/inspect@1", with: { target: "input.target" } },
    { id: "test", op: "observe", capability: "cases", with: { source: "environment.ready" }, needs: ["environment"] },
  ] });
  const req: FlowRequest = { ...verify, ref: "project/acceptance@1", goal: "acceptance", inputs: { target: "test-ref" } };
  const plan = kernel.compositions.preview(req);
  assert.deepEqual(plan.gaps, []);
  assert.equal(calls.length, 0);
  const run = start(req);
  const fail = await progress(kernel, run);
  assert.deepEqual(calls, ["deploy", "page"]);
  const problem = kernel.compositions.explain({ ...run, nodePath: "test" }).issues[0]!;
  assert.equal(problem.nodePath, "environment/assets");
  assert.equal(problem.code, "RESOURCE_VERSION_MISMATCH");
  assert.equal(problem.firstEvidenceRef, "wrong-page");
  assert.deepEqual(problem.blockedNodes, ["test"]);
  assert.equal(problem.retryMode, "readback_only");
  const restart = open();
  const flows = restart.compositions;
  const retry = flows.previewRetry({ ...fail, nodePath: problem.nodePath });
  assert.deepEqual(retry.keep, ["environment/channel"]);
  assert.deepEqual(retry.redo, ["environment/assets"]);
  state = "valid";
  flows.retry({ ...fail, nodePath: problem.nodePath, requestId: "retry", retryDigest: retry.retryDigest });
  const done = await progress(restart, run);
  assert.deepEqual(calls, ["deploy", "page", "page", "report"]);
  assert.equal(done.status, "succeeded");
  assert.deepEqual(done.outcomes, { local: "not_requested", delivery: "not_requested", live: "unknown" });
  state = "rollback";
  let notifications = 0;
  restart.eventBus.subscribe({ types: ["flow.updated"] }, () => notifications++);
  const signal = { ...done, nodePath: "environment/channel", eventId: "new-readback" };
  const changed = flows.signal(signal);
  assert.equal(flows.signal(signal).revision, changed.revision);
  assert.equal(notifications, 1);
  assert.equal(changed.status, "ready");
  const rolledBack = await progress(restart, done);
  assert.deepEqual(calls.slice(4), ["deploy"]);
  assert.equal(rolledBack.status, "failed");
  assert.equal(rolledBack.nodes[0]?.issue?.code, "ROLLED_BACK");
  assert.equal(rolledBack.nodes[2]?.validity, "stale");
  version = "candidate-b";
  assert.throws(() => flows.previewRetry({ ...rolledBack, nodePath: "environment/channel" }));
  assert.throws(() => flows.start({ ...req, planDigest: plan.planDigest, requestId: "other" }), /Preview/);
  assert.throws(() => flows.preview({ ...req, goal: "live" }), /prove/);
});

test("unknown delivery, duplicate wakeup and a stale reading do not confirm receipt", async t => {
  let result: "unknown" | "delivered" = "unknown";
  let reads = 0;
  let stale = false;
  const { kernel, open, define, start } = fixture(t, { observers: () => ({
    receive: {
      contract: { available: true, inputs: {}, outputs: {}, proves: "delivery" },
      node: { id: "accept", kind: "delivery", target: "archive" },
      delivery: { contentDigest: "a".repeat(64) },
      async queryNode(q) {
        reads++;
        if (reads === 2) assert.equal(q.previousEvidenceRef, "proof-1");
        return {
          delivery: { contentDigest: "a".repeat(64), receiptId: "received", confirmedAt: new Date().toISOString() },
          kind: "delivery", target: stale ? "older" : "archive", receiptDigest: q.receiptDigest, status: result,
          runId: q.runId, revision: q.revision, nodeId: q.node.id, eventId: q.eventId, evidenceRef: "proof-" + reads,
        };
      },
    },
  }) });
  define({ ...entry, id: "read-receipt", level: "component", nodes: [{ id: "receipt", op: "observe", capability: "receive" }] });
  const req: FlowRequest = { ...verify, goal: "delivery", ref: "project/read-receipt@1" };
  const waiting = await progress(kernel, start(req));
  assert.equal(waiting.status, "waiting_input");
  assert.equal(waiting.outcomes.delivery, "unknown");
  assert.equal(reads, 1);
  const ready = { ...waiting, eventId: "new-receipt", nodePath: "receipt" };
  result = "delivered";
  const restart = open();
  restart.compositions.signal(ready);
  restart.compositions.signal(ready);
  const delivered = await progress(restart, waiting);
  assert.equal(delivered.outcomes.delivery, "verified");
  assert.equal(delivered.outcomes.live, "unknown");
  assert.equal(delivered.nodes[0]?.attempts.length, 1);
  assert.equal(delivered.nodes[0]?.attempts[0]?.firstEvidenceRef, "proof-1");
  assert.equal(reads, 2);
  stale = true;
  const wrongTarget = await progress(kernel, start(req, "next"));
  assert.equal(wrongTarget.status, "failed");
  assert.equal(wrongTarget.nodes[0]!.issue?.code, "BINDING_MISMATCH");
  assert.equal(wrongTarget.outcomes.delivery, "unknown");
});

test("a frozen definition survives replacement and new requests need a fresh revision and approval", async t => {
  const { kernel, project, save, define, start, open } = fixture(t);
  const def: PipelineDefinition = {
    ...entry, id: "smoke", nodes: [{ id: "checks", uses: "project/verify-only@1" }],
  };
  define(def);
  const req = { ...verify, ref: "project/smoke@1" };
  const run = start(req);
  def.nodes[0]!.id = "replacement";
  define(def);
  assert.throws(() => kernel.compositions.preview(req), { code: "REVISION_CONFLICT" });
  assert.throws(() => start(req, "dup"), /revision/);
  const original = await progress(open(), run);
  assert.equal(original.status, "succeeded");
  assert.equal(original.nodes[0]?.nodePath, "checks/route");
  define({ ...def, revision: 2 });
  const next = start({ ...req, ref: "project/smoke@2" }, "new");
  assert.equal(next.nodes[0]?.nodePath, "replacement/route");
  project.defaults!.riskLevel = "red";
  save();
  assert.throws(() => start({ ...req, ref: "project/smoke@2" }, "blocked"), { code: "RED_GATE" });
  const blocked = await progress(kernel, next);
  assert.equal(blocked.status, "failed");
  assert.equal(blocked.nodes[0]?.attempts.length, 0);
});

test("report acknowledgement must match its content, and synthetic evidence never releases delivery", async t => {
  const contentDigest = "a".repeat(64);
  let read = 0;
  const { kernel, start, define } = fixture(t, {
    observers: () => ({
      report: {
        node: { kind: "delivery", target: "inbox", id: "report" },
        delivery: { contentDigest },
        contract: { available: true, inputs: {}, outputs: {}, proves: "delivery" },
        async queryNode(q) {
          read++;
          return {
            kind: "delivery", target: "inbox", status: "delivered", evidenceRef: "receipt-" + read,
            eventId: q.eventId, nodeId: q.node.id, revision: q.revision, runId: q.runId, receiptDigest: q.receiptDigest,
            source: read === 2 ? "simulation" : "readback",
            delivery: { contentDigest: read === 1 ? "b".repeat(64) : contentDigest, receiptId: "item", confirmedAt: new Date().toISOString() },
          };
        },
      },
    }),
  });
  define({ ...entry, id: "send-proof", nodes: [{ op: "observe", id: "verify", capability: "report" }] });
  const run = start({ ...verify, ref: "project/send-proof@1", goal: "delivery" });
  let current = await progress(kernel, run);
  for (const code of ["DELIVERY_UNCONFIRMED", "READBACK_REQUIRED"]) {
    assert.equal(current.status, "waiting_input");
    assert.equal(current.outcomes.delivery, "unknown");
    assert.equal(current.nodes[0]?.issue?.code, code);
    kernel.compositions.signal({ ...current, eventId: "refresh-" + read, nodePath: "verify" });
    current = await progress(kernel, run);
  }
  assert.equal(current.outcomes.delivery, "verified");
  assert.equal(current.nodes[0]?.attempts[0]?.observations?.length, 2);
  assert.match(current.nodes[0]!.attempts[0]!.observations![1]!.evidenceRef, /^rejected-/);
  assert.equal(current.nodes[0]?.attempts[0]?.evidenceRef, "receipt-3");
  assert.equal(current.interventionCount, 0);
});

test("merge, staged rollout and runtime evidence are independent and rollback invalidates the production claim", async t => {
  const version = "b".repeat(40);
  let merged = false;
  let percent = 20;
  let runtimeEvidenceRef: string | undefined;
  let releaseId = "old-release";
  let rollback = false;
  const observations: string[] = [];
  const { kernel, start, define } = fixture(t, {
    observers: () => Object.fromEntries((["merge", "rollout", "production"] as const).map((milestone, i, all) => {
      const observer: FlowObserver = {
        contract: {
          milestone, available: true, inputs: {}, outputs: {}, requires: i ? [all[i - 1]!] : [],
          proves: milestone === "production" ? "live" : undefined,
        },
        node: { kind: "pipeline", id: milestone, environment: "production", version, live: milestone === "production" },
        release: i ? { releaseId: "release-a", targetPercent: 100 } : undefined,
        async queryNode(q) {
          observations.push(q.node.id);
          return {
            kind: "pipeline", environment: "production", version, evidenceRef: "proof-" + observations.length,
            eventId: q.eventId, nodeId: q.node.id, revision: q.revision, runId: q.runId, receiptDigest: q.receiptDigest,
            status: rollback ? "rolled_back" : milestone === "production" ? "live" : "succeeded",
            mergedSha: merged ? version : "a".repeat(40), release: { releaseId, percent, runtimeEvidenceRef },
          };
        },
      };
      return [milestone, observer];
    })),
  });
  define({ ...entry, id: "release-observation", nodes: [
    { id: "merge", op: "observe", capability: "merge" },
    { id: "rollout", op: "observe", capability: "rollout", needs: ["merge"] },
    { id: "live", op: "observe", capability: "production", needs: ["rollout"] },
  ] });
  const run = start({ ...verify, ref: "project/release-observation@1", goal: "live" });
  let current = await progress(kernel, run);
  const fresh = async (nodePath: string) => {
    kernel.compositions.signal({ ...current, eventId: "refresh-" + current.revision, nodePath });
    current = await progress(kernel, run);
  };
  assert.equal(current.nodes[0]?.issue?.code, "MERGE_UNCONFIRMED");
  merged = true;
  await fresh("merge");
  assert.equal(current.nodes[1]?.issue?.code, "ROLLOUT_INCOMPLETE");
  assert.equal(current.nodes[2]?.attempts.length, 0);
  percent = 100;
  await fresh("rollout");
  assert.equal(current.nodes[1]?.issue?.code, "ROLLOUT_INCOMPLETE");
  releaseId = "release-a";
  await fresh("rollout");
  assert.equal(current.nodes[2]?.issue?.code, "RUNTIME_PROOF_MISSING");
  assert.equal(current.outcomes.live, "unknown");
  runtimeEvidenceRef = "loaded-version";
  await fresh("live");
  assert.equal(current.status, "succeeded");
  assert.equal(current.outcomes.live, "verified");
  assert.equal(current.outcomes.delivery, "not_requested");
  rollback = true;
  await fresh("rollout");
  assert.equal(current.status, "failed");
  assert.equal(current.outcomes.live, "unknown");
  assert.equal(current.nodes[2]?.validity, "stale");
  assert.deepEqual(observations, ["merge", "merge", "rollout", "rollout", "rollout", "production", "production", "rollout"]);
  assert.equal(kernel.sessions.list(scope).length, 0);
});

test("bound reviewer proof cannot follow a different candidate, and self-review is not an approval", async t => {
  const review = { baseSha: "a".repeat(40), candidateDigest: "b".repeat(64), authorId: "writer", reviewerId: "other" };
  let stale = true;
  const { kernel, start, define } = fixture(t, { observers: () => ({
    review: {
      contract: { available: true, inputs: {}, outputs: {}, proves: "review" },
      node: { id: "review", kind: "pipeline", environment: "review", version: review.candidateDigest },
      review,
      async queryNode(q) {
        return {
          kind: "pipeline", version: review.candidateDigest, environment: "review", evidenceRef: "review-proof",
          eventId: q.eventId, nodeId: q.node.id, revision: q.revision, runId: q.runId, receiptDigest: q.receiptDigest,
          status: "succeeded",
          review: { ...review, candidateDigest: stale ? "c".repeat(64) : review.candidateDigest, decision: "approved", unresolved: 0 },
        };
      },
    },
  }) });
  define({ ...entry, id: "review-only", nodes: [{ id: "review", op: "observe", capability: "review" }] });
  const request: FlowRequest = { ...verify, ref: "project/review-only@1", goal: "review" };
  const stopped = await progress(kernel, start(request));
  assert.equal(stopped.nodes[0]!.issue?.code, "REVIEW_STALE");
  stale = false;
  kernel.compositions.resume({ ...stopped, requestId: "read-current-review" });
  const ok = await progress(kernel, stopped);
  assert.equal(ok.status, "succeeded");
  assert.equal(ok.outcomes.local, "not_requested");
  assert.ok(!JSON.stringify(ok).includes(review.authorId));
  review.reviewerId = review.authorId;
  assert.throws(() => kernel.compositions.preview(request), { code: "INVALID_POLICY" });
});

test("a changed receipt or isolated checkout cannot be reused after a restart", async t => {
  const { kernel, start, open, factory, homeDir } = fixture(t);
  const run = await progress(kernel, start());
  const ref = run.nodes[0]!.attempts[0]!.evidenceRef!;
  const file = path.join(factory.runsDir, ".compositions", run.rootRunId, "evidence", ref + ".json");
  fs.writeFileSync(file, JSON.stringify({ exitCode: 0, timedOut: false }));
  const broken = open().compositions.resume({ ...run, requestId: "check-receipt" });
  assert.equal(broken.status, "failed");
  assert.equal(broken.nodes[0]?.issue?.code, "INVALID_RECEIPT");
  const fresh = await progress(kernel, start(verify, "second"));
  fs.writeFileSync(path.join(homeDir, "checkouts", fresh.rootRunId, "unauthorized.txt"), "other revision");
  const changed = open().compositions.resume({ ...fresh, requestId: "check-workspace" });
  assert.equal(changed.status, "failed");
  assert.equal(changed.nodes[0]?.issue?.code, "CANDIDATE_CHANGED");
  assert.equal(changed.outcomes.local, "unknown");
  const stateFile = path.join(factory.runsDir, ".compositions", fresh.rootRunId, "state.json");
  const record = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  record.run.status = "succeeded";
  fs.writeFileSync(stateFile, JSON.stringify(record));
  assert.throws(() => open().compositions.getRun(fresh), { code: "INVALID_SNAPSHOT" });
});

test("an archive delivery receipt cannot stand in for an upstream deployment or acceptance proof", t => {
  for (const milestone of ["acceptance", "artifact", "deployment"] as const) {
    const { kernel, define } = fixture(t, { observers: () => ({
      stage: {
        contract: { milestone, inputs: {}, outputs: {}, available: true },
        node: { kind: "delivery", id: "stage", target: "archive" },
        delivery: { contentDigest: "a".repeat(64) },
        async queryNode() { throw new Error("Preview must not read the host."); },
      },
    }) });
    define({ ...entry, id: "misbound", nodes: [{ id: "stage", op: "observe", capability: "stage" }] });
    assert.throws(() => kernel.compositions.preview({ ...verify, ref: "project/misbound@1", goal: "inspect" }),
      { code: "INVALID_POLICY" }, milestone);
  }
});

test("a changed private holdout script invalidates its evidence, even with an identical command and source", async t => {
  const { project, save, factory, repo, kernel, start, open } = fixture(t);
  const specId = "test-order";
  const dir = path.join(factory.rootDir, "holdout", specId);
  fs.mkdirSync(dir, { recursive: true });
  const script = path.join(dir, "suite.mjs");
  fs.writeFileSync(script, "process.exit(0)");
  project.requiredGates!.holdout = [{ name: "blind", type: "command", command: "node suite.mjs" }];
  save();
  fs.writeFileSync(path.join(factory.specsDir, specId + ".json"), JSON.stringify({
    apiVersion: "software-factory/v1", kind: "WorkOrder", project: scope.projectId,
    metadata: { id: specId, title: "Example", requirementId: verify.requirementId, riskLevel: "green" },
    target: { repo, baseBranch: project.target.baseBranch }, intent: { goal: "Check", requirements: ["Test"] },
    scope: { allowedPaths: ["src/**"] }, gates: {},
  }));
  const request = { ...verify, specId };
  const done = await progress(kernel, start(request));
  assert.equal(done.status, "succeeded", JSON.stringify(done.nodes));
  fs.writeFileSync(script, "process.exit(5)");
  const restart = open();
  const invalid = restart.compositions.resume({ ...done, requestId: "refresh" });
  assert.equal(invalid.outcomes.local, "unknown");
  assert.equal(invalid.nodes.find(n => n.nodePath === "route")?.status, "succeeded");
  assert.equal(invalid.nodes.find(n => n.nodePath !== "route")?.issue?.code, "HOLDOUT_CHANGED");
  assert.notEqual(restart.compositions.preview(request).planDigest, done.plan.planDigest);
  assert.ok(!JSON.stringify(invalid).includes("suite.mjs"));
});
