import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createFactoryKernel, createRemoteFactoryClient, resumeRun, runWorkOrder,
  type ApprovalHost, type ApprovalTarget, type AuthorizationRequest, type HostApproval,
  type RunReceipt, type StartSessionResult,
} from "../src/kernel/index.js";
import { handleMcpJsonRpc } from "../src/mcp/handler.js";
import { startFactoryServer } from "../src/server/index.js";
import { digest } from "../src/state/actions.js";
import { readTrace } from "../src/trace/store.js";

function fixture(t: TestContext, approvalProvenance: string | null = "strict") {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-authorizations-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(homeDir, "repo");
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, windowsHide: true, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "base");
  const write = (name: string, value: unknown) => {
    const file = path.join(homeDir, name + ".json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
    return file;
  };
  const role = { primary: "mock" };
  const scenarioPath = write("scenario", { builds: { default: { operations: [
    { action: "write", path: "src/main.txt", content: "item" },
  ] } } });
  const config = {
    apiVersion: "software-factory/v1", kind: "FactoryConfig", metadata: { name: "demo" },
    runtime: { silentExecMode: "node-hidden", runsDir: "./runs", worktreesDir: "./trees", ...(approvalProvenance && { approvalProvenance }) },
    providers: { mock: { kind: "mock", scenarioPath } }, roles: { planner: role, builder: role, reviewer: role },
  };
  const configPath = write("factory", config);
  const target = { repo, baseBranch: "main" };
  write("projects/sample", { apiVersion: config.apiVersion, kind: "ProjectConfig",
    metadata: { id: "sample", name: "Sample" }, target });
  const spec = {
    apiVersion: config.apiVersion, kind: "WorkOrder", project: "sample", target,
    metadata: { id: "order", requirementId: "demo-1", title: "Local task", riskLevel: "yellow" },
    intent: { goal: "Verify", requirements: ["Produce a local change"] }, scope: { allowedPaths: ["src/**"] }, gates: {},
  };
  const specPath = write("specs/order", spec);
  const open = (approvalHost?: ApprovalHost) => createFactoryKernel({ homeDir, autoSeedDefaultFactory: false, approvalHost });
  const kernel = open();
  const { id: factoryId, runsDir } = kernel.factories.register({ configPath });
  const start = { factoryId, specPath, approve: true, wait: true };
  const dir = (id: string) => path.join(runsDir, id);
  const capture = (result: StartSessionResult, overrides: Partial<HostApproval> = {}) =>
    kernel.approvals.capture(result.sessionId, targetOf(result.receipt!), { readApproval: async req => proof(req, overrides) });
  const cli = (...args: string[]) => spawnSync(process.execPath, [
    fileURLToPath(new URL("../src/cli.js", import.meta.url)), ...args, "--home", homeDir,
  ], { windowsHide: true, encoding: "utf8", timeout: 30_000 });
  return { homeDir, configPath, config, kernel, open, dir, write, spec, start, git, capture, cli };
}

function targetOf(receipt: RunReceipt): ApprovalTarget {
  return { factoryId: receipt.factoryId!, approvalId: receipt.wait!.approvalId!, receiptDigest: digest(receipt) };
}

function proof(request: AuthorizationRequest, overrides: Partial<HostApproval> = {}): HostApproval {
  return { ...request, decision: "approved", version: 1, actorRef: "person-7", relayRef: "relay-8",
    executorRef: "host-9", evidenceRef: "decision-11", source: "host",
    expiresAt: new Date(Date.now() + 120_000).toISOString(), ...overrides };
}

test("strict admission requires host proof, binds the exact action and replays without new work", async t => {
  const { kernel, open, start, capture, dir } = fixture(t);
  const result = await kernel.sessions.start(start);
  const id = result.sessionId;
  assert.equal(result.status, "paused_for_approval");
  const target = targetOf(result.receipt!);
  assert.ok(target.approvalId);
  const [row] = await kernel.approvals.list("sample", "demo");
  assert.equal(row?.requiresGrant, true);
  assert.match(row!.requestDigest!, /^[a-f0-9]{64}$/);
  const opts = { ...target, expectedReceiptDigest: target.receiptDigest, decision: "approve" as const, wait: true };
  await assert.rejects(kernel.sessions.approve(id, opts), /authorization required/i);
  await assert.rejects(kernel.sessions.approve(id, { ...opts, decision: "reject" }), /authorization required/i);
  await assert.rejects(kernel.sessions.resume(id, { ...opts, approve: true, approvalEvidenceRef: "self",
    approvalExpiresAt: new Date(Date.now() + 60_000).toISOString() }), /authorization required/i);
  await assert.rejects(kernel.approvals.decide({ ...row!, source: "human", decision: "approve", basis: "approved",
    expiresAt: new Date(Date.now() + 60_000).toISOString() }), /binding/i);
  for (const bad of [{ actorRef: "" }, { actorRef: "human" }, { relayRef: "chat text" }, { executorRef: "" }, { version: 0 }, { requestDigest: "old" },
    { scope: "publish" }, { projectId: "another" }, { factoryId: "other" }, { unitId: "extra" }, { nodeId: "else" },
    { runId: "other" }, { receiptDigest: "wrong" }, { expiresAt: new Date(0).toISOString() }]) {
    await assert.rejects(capture(result, bad), /authorization/i);
  }
  const grant = (await capture(result))!;
  assert.equal(grant.requestDigest, row?.requestDigest);
  const reused = await open().approvals.capture(id, target, { readApproval: async () => assert.fail("duplicate request") });
  assert.equal(reused?.grantRef, grant.grantRef);
  const decision = { ...opts, grantRef: grant.grantRef, comment: "never persist this comment" };
  await assert.rejects(open().sessions.approve(id, { ...decision, decision: "reject" }), /conflicting/i);
  assert(!fs.existsSync(result.receipt!.workspace.worktreePath));
  const done = await open().sessions.approve(id, decision);
  assert.equal(done.status, "passed", done.receipt?.nextAction);
  const events = () => readTrace(dir(id)).events;
  const before = events();
  assert.equal((await open().sessions.approve(id, decision)).status, "passed");
  assert.equal((await kernel.sessions.resume(id, { ...decision, approve: true })).status, "passed");
  await assert.rejects(kernel.sessions.approve(id, { ...decision, decision: "reject" }), /conflicting/i);
  assert.deepEqual(events(), before);
  assert.equal(events().filter(e => e.type === "run.resumed").length, 1);
  const [audit] = await open().approvals.list("sample", "demo");
  assert.equal(audit?.provenance, "verified");
  assert.equal(audit?.authorization?.actorRef, "person-7");
  assert.equal(audit?.authorization?.relayRef, "relay-8");
  assert.equal(audit?.authorization?.executorRef, "host-9");
  assert.doesNotMatch(JSON.stringify(events()), /person-7|relay-8|host-9|never persist/);
  assert.doesNotMatch(fs.readFileSync(path.join(dir(id), "state.json"), "utf8"), /never persist/);
  assert.deepEqual(await kernel.approvals.audit(), { decisions: 1, verified: 1, unverified: 0, preapproved: 0, missing: [] });
  await assert.rejects(Promise.resolve().then(() => kernel.approvals.revoke(id, { ...target, ...grant }, "late")), /stale|expired/i);
});

test("revocation, expiry and supersession compete with consumption under the same unit lock", async t => {
  const { kernel, open, start, capture, dir } = fixture(t);
  const first = await kernel.sessions.start(start);
  const second = await kernel.sessions.start(start);
  const target = targetOf(first.receipt!);
  const old = (await capture(first))!;
  const stale = { ...target, approve: true, grantRef: old.grantRef };
  assert.ok(kernel.approvals.revoke(first.sessionId, { ...target, ...old }, "revoked-1").revokedAt);
  await assert.rejects(open().sessions.resume(first.sessionId, stale), /revoked/);
  await assert.rejects(capture(first), /version/);
  const grant = (await capture(first, { version: 2 }))!;
  const previous = path.join(dir(first.sessionId), "authorizations", old.grantRef + ".previous.json");
  assert.equal(JSON.parse(fs.readFileSync(previous, "utf8")).revocationRef, "revoked-1");
  await assert.rejects(open().sessions.resume(first.sessionId, stale), /conflicting/);
  await assert.rejects(open().sessions.resume(second.sessionId, { ...targetOf(second.receipt!), approve: true, grantRef: grant.grantRef }), /authorization/);
  const replace = { ...target, replacementRunId: second.sessionId,
    replacementReceiptDigest: digest(second.receipt), evidenceRef: "supersede-1" };
  assert.throws(() => kernel.approvals.supersede(first.sessionId, { ...replace, replacementReceiptDigest: "wrong" }), /replacement/);
  assert.equal(kernel.approvals.supersede(first.sessionId, replace).kind, "superseded");
  await assert.rejects(open().sessions.resume(first.sessionId, { ...stale, grantRef: grant.grantRef }), /superseded/);
  const expiry = Date.now() + 60_000;
  const next = (await capture(second, { expiresAt: new Date(expiry).toISOString() }))!;
  const clock = t.mock.method(Date, "now", () => expiry + 1);
  await assert.rejects(open().sessions.resume(second.sessionId, {
    ...targetOf(second.receipt!), approve: true, grantRef: next.grantRef,
  }), /expired/);
  clock.mock.restore();
  const third = await kernel.sessions.start(start);
  const resume = kernel.sessions.resume(second.sessionId, { ...targetOf(second.receipt!), approve: true, grantRef: next.grantRef });
  assert.throws(() => open().approvals.supersede(second.sessionId, { ...targetOf(second.receipt!), replacementRunId: third.sessionId,
    replacementReceiptDigest: digest(third.receipt), evidenceRef: "supersede-2" }), /in use/);
  assert.throws(() => open().approvals.revoke(second.sessionId, { ...targetOf(second.receipt!), ...next }, "revoked-2"), /in use/);
  assert.equal((await resume).status, "passed");
  assert(!fs.existsSync(first.receipt!.workspace.worktreePath));
});

test("trusted host preapproval and strict signals consume the actual paused snapshot just once", async t => {
  const { kernel, open, start, dir } = fixture(t);
  const calls: AuthorizationRequest[] = [];
  const host: ApprovalHost = { readApproval: async request => {
    calls.push(request);
    const waiting = JSON.parse(fs.readFileSync(path.join(dir(request.runId), "receipt.json"), "utf8"));
    assert.equal(waiting.status, "paused_for_approval");
    assert.equal(request.receiptDigest, digest(waiting));
    return proof(request);
  } };
  const pre = await open(host).sessions.start(start);
  assert.equal(pre.status, "passed", pre.receipt?.nextAction);
  assert.equal(calls.length, 1);
  const second = await kernel.sessions.start(start);
  const signal = { runId: second.sessionId, receiptDigest: digest(second.receipt), factoryId: start.factoryId,
    trigger: "approval" as const, eventId: "verified" };
  await assert.rejects(kernel.sessions.signal({ ...signal, eventId: "legacy" }, { readApproval: async req => ({
    ...req, decision: "approved", source: "human", evidenceRef: "legacy", expiresAt: new Date(Date.now() + 60_000).toISOString(),
  }) }), /binding/);
  const response = await kernel.sessions.signal(signal, { readApproval: async r => {
    assert(r.requestDigest && r.scope);
    return host.readApproval({ ...r, scope: r.scope, requestDigest: r.requestDigest });
  } });
  assert.equal(response.outcome, "resumed");
  assert.equal((await kernel.sessions.signal(signal)).outcome, "duplicate");
  assert.equal(calls.length, 2);
  assert.equal((await kernel.approvals.audit()).verified, 2);
});

test("verified rejection is final and exact replay returns it without another transition", async t => {
  const { kernel, open, start, capture, dir } = fixture(t);
  const run = await kernel.sessions.start(start);
  const grant = (await capture(run, { decision: "rejected" }))!;
  const [req] = await kernel.approvals.list("sample", start.factoryId);
  const decision = { ...req!, source: "human" as const, decision: "reject" as const, grantRef: grant.grantRef };
  const res = await kernel.approvals.decide(decision);
  assert.equal(res.status, "cancelled");
  assert.equal((await open().approvals.decide(decision)).status, "cancelled");
  await assert.rejects(open().approvals.decide({ ...decision, decision: "approve" }), /conflicting/i);
  assert.equal(readTrace(dir(run.sessionId)).events.filter(e => e.type === "approval.rejected").length, 1);
  assert.equal((await kernel.approvals.audit()).verified, 1);
});

test("strict mode covers HTTP, RemoteClient, MCP, registered CLI and direct config without trusting actor strings", async t => {
  const { kernel, cli, start, capture, configPath, homeDir } = fixture(t);
  const server = await startFactoryServer({ kernel, port: 0, writeDescriptor: false, enableAutonomy: false });
  t.after(() => server.close());
  const remote = createRemoteFactoryClient({ baseUrl: server.url, token: server.token });
  const call = (args: object) => handleMcpJsonRpc(kernel, { jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "sf_resume_session", arguments: { factoryId: start.factoryId, ...args } } });
  const initial = await remote.sessions.start(start.factoryId, start);
  const sessionId = initial.sessionId;
  assert.equal(initial.status, "paused_for_approval");
  const target = targetOf(initial.receipt!);
  const bare = { sessionId, ...target, approve: true, wait: true, source: "human", actorRef: "spoof" };
  const rejected = await fetch(server.url + "/api/v1/sessions/" + sessionId + "/approve", { method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + server.token },
    body: JSON.stringify({ ...bare, decision: "approve", evidenceRef: "self", comment: "default" }) });
  assert(!rejected.ok);
  await assert.rejects(remote.sessions.resume(sessionId, bare), /authorization/i);
  assert((await call(bare))?.error);
  for (const targetArgs of [["--factory", "demo"], ["--config", configPath]]) {
    const denied = cli("resume", sessionId, "--approve", "--approval-id", target.approvalId, ...targetArgs);
    assert.notEqual(denied.status, 0);
    assert.match(denied.stderr, /authorization/i);
  }
  const grant = (await capture(initial))!;
  const success = await call({ ...bare, grantRef: grant.grantRef });
  assert.ifError(success?.error);
  assert.equal((success!.result as { structuredContent: StartSessionResult }).structuredContent.status, "passed");
  const direct = await runWorkOrder({ specPath: start.specPath, configPath, homeDir, approve: true });
  assert.equal(direct.status, "paused_for_approval");
  const binding = targetOf(direct);
  const token = (await kernel.approvals.capture(direct.runId, binding, { readApproval: async request => proof(request) }))!;
  const done = cli("resume", direct.runId, "--config", configPath, "--approval-id", binding.approvalId, "--approve", "--grant", token.grantRef);
  assert.equal(done.status, 0, done.stderr);
  assert.equal((await kernel.sessions.get(direct.runId)).state.status, "passed");
  assert.equal((await resumeRun({ homeDir, configPath, runId: direct.runId, approve: true,
    approvalId: binding.approvalId, grantRef: token.grantRef })).status, "passed");
  const third = await kernel.sessions.start(start);
  const thirdGrant = (await capture(third))!;
  const valid = await remote.sessions.approve(third.sessionId, { ...targetOf(third.receipt!), decision: "approve",
    grantRef: thirdGrant.grantRef, wait: true });
  assert.equal(valid.status, "passed");
  assert.equal(JSON.parse(cli("session", "approval-audit", "--factory", "demo").stdout).verified, 3);
});

test("parallel startup cannot preapprove a strict yellow order", async t => {
  const { kernel, start, git } = fixture(t);
  const planId = "parallel-approval";
  await kernel.parallel.plan({ planId, factoryId: start.factoryId, projectId: "sample", requirementId: "demo-1",
    baseSha: git("rev-parse", "HEAD"), nodes: [{ id: "work", specId: "order", specPath: start.specPath,
      dependsOn: [], allowedPaths: ["src/**"] }] });
  const wave = await kernel.parallel.step(planId, start.factoryId, { approve: true });
  assert.deepEqual(wave.blockedTaskIds, ["work"]);
  const task = kernel.parallel.get(planId, start.factoryId).tasks.work!;
  const session = await kernel.sessions.get(task.sessionId!);
  assert.equal(session.state.status, "paused_for_approval");
  assert.equal(session.state.worktreeCreated, false);
  assert.equal(session.state.approvalHistory?.at(-1)?.status, "pending");
});

test("audit compatibility exposes missing provenance without rewriting original history or preapproval", async t => {
  const { kernel, start, dir } = fixture(t, null);
  const pre = await kernel.sessions.start(start);
  assert.equal(pre.status, "passed", pre.receipt?.nextAction);
  const wait = await kernel.sessions.start({ ...start, approve: false });
  await kernel.sessions.approve(wait.sessionId, { decision: "approve", comment: "original basis", recordAdr: false });
  const preFile = path.join(dir(pre.sessionId), "state.json");
  const legacy = JSON.parse(fs.readFileSync(preFile, "utf8"));
  delete legacy.approvalHistory;
  fs.writeFileSync(preFile, JSON.stringify(legacy));
  const stateFile = path.join(dir(wait.sessionId), "state.json");
  const old = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  delete old.approvalHistory[0].provenance;
  fs.writeFileSync(stateFile, JSON.stringify(old));
  const before = fs.readFileSync(stateFile);
  const audit = await kernel.approvals.audit();
  assert.equal(audit.unverified, 2);
  assert.equal(audit.preapproved, 1);
  assert(audit.missing.every(item => item.basis === "依据不详"));
  const original = (await kernel.approvals.list("sample", "demo")).find(r => r.runId === wait.sessionId)!;
  assert.equal(original.basis, "original basis");
  assert.equal(original.source, "human");
  assert.equal(original.provenance, "unverified");
  assert.deepEqual(fs.readFileSync(stateFile), before);
  assert.equal(fs.readFileSync(preFile, "utf8"), JSON.stringify(legacy));
});

test("grant cannot survive a changed plan, Git base or downgraded policy, including rejection", async t => {
  const { kernel, start, dir, capture, config, write, git } = fixture(t);
  const approve = await kernel.sessions.start(start);
  const reject = await kernel.sessions.start(start);
  const grant = (await capture(approve))!;
  const refusal = (await capture(reject, { decision: "rejected" }))!;
  const next = () => kernel.sessions.approve(approve.sessionId, {
    ...targetOf(approve.receipt!), decision: "approve", grantRef: grant.grantRef,
  });
  const deny = () => kernel.sessions.approve(reject.sessionId, {
    ...targetOf(reject.receipt!), decision: "reject", grantRef: refusal.grantRef,
  });
  for (const [task, act] of [[approve, next], [reject, deny]] as const) {
    const file = path.join(dir(task.sessionId), "plan.json");
    const original = fs.readFileSync(file);
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(original.toString()), summary: "changed" }));
    await assert.rejects(act(), /Plan changed/);
    fs.writeFileSync(file, original);
  }
  write("factory", { ...config, runtime: { ...config.runtime, approvalProvenance: "audit" } });
  await assert.rejects(next(), /permissions/);
  await assert.rejects(deny(), /permissions/);
  write("factory", config);
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "changed");
  await assert.rejects(next(), /base changed/);
  await assert.rejects(deny(), /base changed/);
  for (const task of [approve, reject]) assert.equal((await kernel.sessions.get(task.sessionId)).state.status, "paused_for_approval");
});

test("an earlier revoked node reopens before work while another confirmed node stays valid", async t => {
  const { kernel, start, write, spec, capture, open } = fixture(t);
  write("specs/order", { ...spec, metadata: { ...spec.metadata, riskLevel: "green" },
    executionNodes: [{ kind: "approval", id: "aa" }, { kind: "approval", id: "bb" }] });
  const first = await kernel.sessions.start(start);
  const id = first.sessionId;
  const old = (await capture(first))!;
  const accept = (run: StartSessionResult, grantRef: string) => open().sessions.approve(id, {
    ...targetOf(run.receipt!), decision: "approve", grantRef, wait: true,
  });
  const second = await accept(first, old.grantRef);
  assert.equal(second.receipt?.wait?.nodeId, "bb");
  kernel.approvals.revoke(id, { ...targetOf(first.receipt!), ...old }, "revoked-before-work");
  const renewed = await accept(second, (await capture(second))!.grantRef);
  assert.equal(renewed.receipt?.wait?.nodeId, "aa");
  assert(!fs.existsSync(renewed.receipt!.workspace.worktreePath));
  assert.notEqual(renewed.receipt?.wait?.approvalId, first.receipt?.wait?.approvalId);
  const latest = await accept(renewed, (await capture(renewed))!.grantRef);
  assert.equal(latest.status, "passed");
  const rows = await open().approvals.list("sample", "demo");
  assert.deepEqual(rows.map(row => row.nodeId), ["aa", "bb", "aa"]);
  assert.equal(rows[0]?.authorization?.revocationRef, "revoked-before-work");
});

test("observation-only confirmation binds the latest event under progress.lock and never resumes work", async t => {
  const { kernel, open, spec, dir, start, config, write } = fixture(t);
  write("factory", { ...config, decisionGates: { manual: { downstream: "gate" } } });
  write("specs/order", { ...spec, metadata: { ...spec.metadata, riskLevel: "green" },
    executionNodes: [{ kind: "delivery", id: "package", target: "reports", decisionGate: "manual" }] });
  const { sessionId, receipt } = await kernel.sessions.start(start);
  assert.equal(receipt?.status, "passed", receipt?.nextAction);
  const hash = digest(receipt);
  const observe = (revision: number) => kernel.sessions.observe(sessionId, async () => ({
    kind: "delivery", eventId: "event-" + revision, runId: sessionId, receiptDigest: hash, nodeId: "package",
    revision, evidenceRef: "result-" + revision, target: "reports", status: "delivered",
  }));
  const pending = async () => {
    const row = (await kernel.approvals.list("sample", "demo")).find(item => item.status === "pending")!;
    const target = { factoryId: "demo", approvalId: row.approvalId!, receiptDigest: hash };
    const grant = await kernel.approvals.capture(sessionId, target, { readApproval: async request => {
      assert.match(request.observationDigest!, /^[a-f0-9]{64}$/);
      return proof(request);
    } });
    return { ...row, source: "human" as const, decision: "approve" as const, grantRef: grant!.grantRef };
  };
  assert.equal((await observe(1)).delivery, "review");
  await assert.rejects(kernel.sessions.reviewObservation(sessionId, "event-1", "confirm"), /authorization required/);
  const stale = await pending();
  await observe(2);
  await assert.rejects(open().approvals.decide(stale), /stale/);
  const request = await pending();
  await assert.rejects(kernel.approvals.decide({ ...request, grantRef: stale.grantRef }), /authorization/);
  assert.equal((await open().approvals.decide(request)).status, "passed");
  assert.equal((await kernel.approvals.decide(request)).status, "passed");
  const end = await open().sessions.get(sessionId);
  assert.equal(end.progress?.delivery, "confirmed");
  assert.equal(end.progress?.live, "unknown");
  assert.equal(end.progress?.interventionCount, 1);
  assert.equal(end.progress?.observations.at(-1)?.event.evidenceRef, "result-2");
  assert.equal(end.progress?.observations.at(-1)?.authorization?.evidenceRef, "decision-11");
  assert.equal(digest(end.receipt), hash);
  assert.equal(readTrace(dir(sessionId)).events.filter(e => e.type === "run.resumed").length, 0);
});

test("an exact retry can follow an in-flight run and a host refusal never enters execution", async t => {
  const { kernel, open, start, capture, dir } = fixture(t);
  const paused = await kernel.sessions.start(start);
  const id = paused.sessionId;
  const grant = (await capture(paused))!;
  const opts = { ...targetOf(paused.receipt!), decision: "approve" as const, grantRef: grant.grantRef, wait: false };
  const first = await kernel.sessions.approve(id, opts);
  assert.equal(first.status, "running");
  assert.deepEqual(await kernel.sessions.resume(id, { ...opts, approve: true }), first);
  assert.deepEqual(await open().sessions.approve(id, opts), first);
  await assert.rejects(kernel.sessions.approve(id, { ...opts, decision: "reject" }), /conflicting/i);
  assert.equal((await kernel.sessions.approve(id, { ...opts, wait: true })).status, "passed");
  assert.equal(readTrace(dir(id)).events.filter(e => e.type === "run.resumed").length, 1);
  const refused = await open({ readApproval: async req => proof(req, { decision: "rejected" }) }).sessions.start(start);
  assert.equal(refused.status, "cancelled");
  assert.equal(fs.existsSync(refused.receipt!.workspace.worktreePath), false);
});

test("a resource wait reuses only a still-valid unspent yellow grant", async t => {
  const { reserveResource } = await import("../src/engine/execution-nodes.js");
  for (const revoke of [false, true]) {
    const { kernel, open, start, capture, homeDir, config, write, spec } = fixture(t);
    write("factory", { ...config, runtime: { ...config.runtime, resources: { local: { capabilities: ["browser"] } } } });
    write("specs/order", { ...spec, executionNodes: [{ kind: "resource", id: "host", capabilities: ["browser"] }] });
    const pending = await kernel.sessions.start(start);
    const grant = (await capture(pending))!;
    const target = targetOf(pending.receipt!);
    const held = reserveResource(homeDir, ["local"])!;
    try {
      const blocked = await kernel.sessions.approve(pending.sessionId, { ...target, grantRef: grant.grantRef, decision: "approve" });
      assert.equal(blocked.receipt?.wait?.reason, "resources", blocked.receipt?.nextAction);
      if (revoke) kernel.approvals.revoke(pending.sessionId, { ...target, ...grant }, "withdrawn");
    } finally {
      held.release();
    }
    const resumed = await open().sessions.resume(pending.sessionId);
    assert.equal(resumed.status, revoke ? "paused_for_approval" : "passed", resumed.receipt?.nextAction);
    assert.equal((await kernel.approvals.audit()).verified, 1);
    if (revoke) assert(!fs.existsSync(resumed.receipt!.workspace.worktreePath));
  }
});
