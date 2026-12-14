import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createFactoryKernel, type ExecutionNode, type SignalHost } from "../src/kernel/index.js";
import { startFactoryServer } from "../src/server/index.js";
import type { TraceEvent } from "../src/trace/model.js";

const factoryId = "studio";
const scope = { factoryId, projectId: "app" };
const requirementId = "palette";
const command = promisify(execFile);

function fixture(t: TestContext) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-trace-journey-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(homeDir, "repo");
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, windowsHide: true, stdio: "ignore", timeout: 15_000 });
  git("init", "-b", "main");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "initial");
  const json = (name: string, data: unknown) => {
    const file = path.join(homeDir, name + ".json");
    fs.writeFileSync(file, JSON.stringify(data));
    return file;
  };
  const primary = json("primary", { builds: { default: { throwError: "private-failure-marker" } } });
  const standby = json("standby", { builds: { default: {
    operations: [{ action: "write", path: "src/palette.txt", content: "private-content-marker" }],
  } } });
  const configPath = json("factory", {
    apiVersion: "software-factory/v1", kind: "FactoryConfig", metadata: { name: factoryId },
    runtime: { silentExecMode: "node-hidden", worktreesDir: "./trees", runsDir: "./runs" },
    defaults: { cleanupWorktreeOnPass: true },
    providers: { primary: { kind: "mock", scenarioPath: primary }, standby: { kind: "mock", scenarioPath: standby } },
    roles: {
      planner: { primary: "primary" }, builder: { primary: "primary", fallback: ["standby"] },
      reviewer: { primary: "standby" },
    },
  });
  const reopen = () => createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
  const kernel = reopen();
  kernel.factories.register({ configPath });
  function order(project: string, riskLevel: "green" | "yellow", executionNodes?: ExecutionNode[]) {
    kernel.projects.upsert({ id: project, repo, config: {
      apiVersion: "software-factory/v1", kind: "ProjectConfig", metadata: { id: project, name: project },
      target: { repo, baseBranch: "main" }, defaults: { riskLevel, scope: { allowedPaths: ["src/**"] }, gates: {} },
    } }, factoryId);
    const { specPath } = kernel.factories.createSpec(factoryId, {
      id: project + "-palette", project, requirementId, executionNodes,
    });
    return { specPath, factoryId };
  }
  async function cli(...args: string[]) {
    const script = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    const { stdout } = await command(process.execPath, [script, ...args, "--config", configPath, "--home", homeDir],
      { cwd: homeDir, windowsHide: true, timeout: 60_000, encoding: "utf8" });
    return JSON.parse(stdout);
  }
  return { homeDir, reopen, kernel, order, cli };
}

// Include prompts, state, approvals and the journal so replay cannot silently append another attempt.
function snapshot(root: string) {
  return fs.readdirSync(root, { recursive: true, encoding: "utf8" }).sort().flatMap(name => {
    const file = path.join(root, name);
    const stat = fs.lstatSync(file, { bigint: true });
    return stat.isFile() ? [[name, stat.mtimeNs, createHash("sha256").update(fs.readFileSync(file)).digest("hex")]] : [];
  });
}

async function subscribe(url: string, headers: Record<string, string>, afterSeq: number) {
  const res = await fetch(url + "/stream?projectId=app&afterSeq=" + afterSeq, { headers, signal: AbortSignal.timeout(60_000) });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  async function until(done: (event: TraceEvent) => boolean) {
    const events: TraceEvent[] = [];
    try {
      for (;;) {
        const chunk = await reader.read();
        assert.ok(!chunk.done, "Stream ended before expected event");
        buffer += decoder.decode(chunk.value, { stream: true });
        const frames = buffer.split(/\r?\n\r?\n/);
        buffer = frames.pop()!;
        for (const frame of frames) {
          if (!/^event: *trace\r?$/m.test(frame)) continue;
          const event: TraceEvent = JSON.parse(/^data: *(.*)$/m.exec(frame)![1]!);
          assert.equal(Number(/^id: *(\d+)/m.exec(frame)?.[1]), event.seq);
          assert.equal(event.seq, afterSeq + events.length + 1);
          events.push(event);
          if (done(event)) return events;
        }
      }
    } finally {
      await reader.cancel();
    }
  }
  return until;
}

test("explicit CLI resume reaches a separate SSE reader, reconnects mid-fallback and replays read-only", async t => {
  const { homeDir, reopen, order, cli } = fixture(t);
  const { specPath } = order("app", "yellow");
  const paused = await cli("run", specPath);
  assert.equal(paused.status, "paused_for_approval");
  const runId: string = paused.runId;
  const initial = await reopen().traces.get(runId, scope);
  assert.equal(initial.projection.status, "waiting");
  const server = await startFactoryServer({ kernel: reopen(), port: 0, host: "127.0.0.1", writeDescriptor: false });
  const url = server.url + "/api/v1/factories/" + factoryId + "/traces/" + runId;
  const headers = { Authorization: "Bearer " + server.token };
  try {
    const cutoff = initial.events.at(-1)!.seq;
    const follow = await subscribe(url, headers, cutoff - 1);
    const [resumed, first] = await Promise.all([
      cli("resume", runId, "--approve"), follow(e => e.kind === "agent" && e.status === "failed"),
    ]);
    assert.equal(resumed.status, "passed");
    assert.deepEqual(first[0], initial.events.at(-1));
    const failed = first.at(-1)!;
    const rest = await (await subscribe(url, headers, failed.seq))(e => e.type === "run.passed");
    const live = await reopen().traces.get(runId, scope);
    assert.equal(live.summary.traceId, initial.summary.traceId);
    assert.deepEqual([...initial.events.slice(0, -1), ...first, ...rest], live.events);
    assert.ok(live.events.every(e => e.factoryId === factoryId && e.projectId === "app" && e.runId === runId));
    assert.doesNotMatch(JSON.stringify(live), /private-(failure|content)-marker|palette\.txt/);
    const next = live.projection.spans.find(s => s.kind === "agent" && s.previousSpanId === failed.spanId);
    assert.ok(next);
    assert.deepEqual([failed.providerId, failed.attempt, next.providerId, next.attempt], ["primary", 1, "standby", 2]);
    assert.equal(next.status, "passed");
    const retry = live.events.find(e => e.type === "dispatch.retry" && e.links?.includes(failed.spanId));
    assert.ok(retry?.reason && next.links?.includes(retry.spanId));
    assert.ok(failed.seq < retry.seq && retry.seq < next.startSeq);
    const dispatch = live.projection.spans.find(s => s.spanId === next.parentSpanId);
    assert.equal(dispatch?.kind, "dispatch");
    const patch = live.projection.spans.find(s => s.tool === "workspace.patch");
    assert.equal(patch?.parentSpanId, next.spanId);
    assert.equal(patch?.status, "passed");
    assert.equal(live.projection.local, "passed");

    const gate = live.projection.spans.find(s => s.kind === "gate" && s.status === "passed");
    const review = live.projection.spans.find(s => s.kind === "agent" && s.stage === "review");
    const check = live.projection.spans.find(s => s.kind === "check" && s.status === "passed");
    assert.ok(check && review && gate && gate.links?.includes(check.spanId) && gate.links.includes(review.spanId));
    assert.ok(gate.startSeq < check.seq && review.seq < gate.seq);
    const before = snapshot(homeDir);
    const replay = await reopen().traces.replay(runId, { ...scope, atSeq: failed.seq });
    const viaCli = await cli("trace", "replay", runId, "--project", "app", "--at-seq", String(failed.seq));
    const response = await fetch(url + "/replay?projectId=app&atSeq=" + failed.seq, { headers });
    assert.equal(response.status, 200);
    const viaHttp = await response.json();
    assert.deepEqual(viaHttp, viaCli);
    assert.deepEqual(viaCli.events, live.events.slice(0, failed.seq));
    assert.deepEqual(viaCli.projection, JSON.parse(JSON.stringify(replay.projection)));
    assert.ok(!replay.projection.spans.some(s => s.spanId === next.spanId || s.tool === "workspace.patch"));
    assert.notEqual(replay.projection.local, "passed");
    assert.deepEqual(snapshot(homeDir), before);
  } finally {
    await server.close();
  }
});

test("recovering an interrupted host query, rollback and rerun preserve independent scoped histories", async t => {
  const { kernel, reopen, order } = fixture(t);
  const stage = { kind: "pipeline", version: "release-7", environment: "test" } as const;
  const app = order("app", "green", [
    { kind: "delivery", id: "publish", target: "archive" }, { ...stage, id: "deploy" }, { ...stage, id: "effective", live: true },
  ]);
  const docs = order("docs", "green");
  const { sessionId: runId, status } = await kernel.sessions.start(app);
  assert.equal(status, "passed");
  const read = () => reopen().traces.get(runId, scope);
  const local = await read();
  assert.equal(local.projection.local, "passed");
  assert.notEqual(local.projection.delivery, "confirmed");
  assert.notEqual(local.projection.live, "confirmed");
  const detail = await kernel.sessions.get(runId, factoryId);
  const signal = { runId, factoryId, trigger: "observation" as const, receiptDigest: detail.progress!.receiptDigest!,
    eventId: "release", nodeId: "deploy" };
  const queries: string[] = [];
  let mode: "interrupted" | "online" | "rollback" = "interrupted";
  const host: SignalHost = { queryNode: async ({ node, eventId, revision, runId, receiptDigest }) => {
    queries.push(node.id);
    const binding = { nodeId: node.id, eventId, revision, runId, receiptDigest, evidenceRef: "proof-" + revision };
    if (node.kind === "delivery") return { ...binding, kind: "delivery", target: "archive", status: "delivered" };
    if (node.id === "effective" && mode === "interrupted") throw new Error("host-offline-marker");
    return { ...binding, ...stage, status: mode === "rollback" ? "rolled_back" : node.id === "effective" ? "live" : "succeeded" };
  } };
  await kernel.sessions.signal({ ...signal, eventId: "publish", nodeId: "publish" }, host);
  await assert.rejects(kernel.sessions.signal(signal, host), /host-offline-marker/);
  const stopped = await read();
  assert.equal(stopped.projection.delivery, "confirmed");
  assert.notEqual(stopped.projection.live, "confirmed");
  mode = "online";
  await reopen().sessions.recoverSignals(runId, factoryId, host);
  assert.deepEqual(queries, ["publish", "deploy", "effective", "effective"]);
  const online = await read();
  assert.equal(online.projection.live, "confirmed");
  assert.equal(online.summary.traceId, local.summary.traceId);
  mode = "rollback";
  await reopen().sessions.signal({ ...signal, eventId: "rollback" }, host);
  assert.equal((await reopen().sessions.signal(signal, host)).outcome, "duplicate");
  assert.deepEqual(queries, ["publish", "deploy", "effective", "effective", "deploy"]);
  const reverted = await read();
  assert.deepEqual([reverted.projection.local, reverted.projection.delivery, reverted.projection.live],
    ["passed", "confirmed", "rolled_back"]);
  assert.deepEqual(reverted.events.filter(e => e.kind === "observation" && e.nodeId === "deploy").map(e => e.type),
    ["observation.received", "observation.succeeded", "observation.received", "observation.rolled_back"]);
  assert.doesNotMatch(JSON.stringify(reverted), /host-offline-marker/);
  for (const checkpoint of [local, stopped, online]) {
    const past = await reopen().traces.replay(runId, { ...scope, atSeq: checkpoint.projection.seq });
    assert.deepEqual(past.events, checkpoint.events);
    assert.deepEqual(past.projection, checkpoint.projection);
  }

  const retry = await kernel.sessions.start({ ...app, previousRunId: runId });
  const other = await kernel.sessions.start(docs);
  assert.equal(retry.status, "passed");
  assert.equal(other.status, "passed");
  const history = reopen().traces;
  const again = await history.get(retry.sessionId, scope);
  assert.equal(again.summary.previousRunId, runId);
  assert.notEqual(again.summary.traceId, local.summary.traceId);
  assert.ok(again.events.every(e => e.runId === retry.sessionId));
  assert.notEqual(again.projection.live, "rolled_back");
  assert.deepEqual((await read()).events, reverted.events);
  const docsScope = { factoryId, projectId: "docs" };
  const byRequirement = async (project: typeof scope) => (await history.list(project))
    .filter(row => row.requirementId === requirementId).map(row => row.runId).sort();
  assert.deepEqual(await byRequirement(scope), [runId, retry.sessionId].sort());
  assert.deepEqual(await byRequirement(docsScope), [other.sessionId]);
  await assert.rejects(async () => history.get(runId, docsScope));
});

test("a daemon restart drains pending evidence without resuming the waiting work order", async t => {
  const { homeDir, kernel, reopen, order } = fixture(t);
  const { sessionId: runId, status } = await kernel.sessions.start(order("app", "yellow"));
  assert.equal(status, "paused_for_approval");
  const original = await startFactoryServer({ kernel, port: 0, host: "127.0.0.1" });
  await original.close();
  const before = kernel.traces.get(runId, scope);
  const log = path.join(homeDir, "runs", runId, "trace", "events.jsonl");
  const backup = log + ".offline";
  // Block only the journal sink. The runtime still records a real intervention in progress.json.
  fs.renameSync(log, backup);
  fs.mkdirSync(log);
  try {
    await kernel.sessions.recordIntervention(runId, { id: "clarified", kind: "clarification" }, factoryId);
  } finally {
    fs.rmdirSync(log);
    fs.renameSync(backup, log);
  }
  const lagging = reopen().traces.get(runId, scope);
  assert.equal(lagging.coverage.pending, 1);
  assert.equal(lagging.coverage.complete, false);
  assert.deepEqual(lagging.events, before.events);
  const server = await startFactoryServer({ kernel: reopen(), port: 0, host: "127.0.0.1" });
  try {
    const response = await fetch(server.url + "/api/v1/factories/" + factoryId + "/traces/" + runId +
      "?projectId=app&afterSeq=" + before.coverage.lastSeq, { headers: { Authorization: "Bearer " + server.token } });
    assert.equal(response.status, 200);
    const restored = await response.json() as typeof before;
    assert.equal(restored.coverage.pending, 0);
    assert.equal(restored.coverage.complete, true);
    assert.deepEqual(restored.events.map(e => e.type), ["intervention.recorded"]);
    assert.equal(restored.projection.status, "waiting");
  } finally {
    await server.close();
  }
  const after = reopen();
  assert.equal((await after.sessions.get(runId, factoryId)).summary.status, "paused_for_approval");
  assert.deepEqual(after.traces.get(runId, scope).events.slice(0, -1), before.events);
});
