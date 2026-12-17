import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { execSilent } from "../src/exec/silent-exec.js";
import { createFactoryKernel } from "../src/kernel/kernel.js";
import { handleMcpJsonRpc, MCP_TOOLS } from "../src/mcp/handler.js";
import { startFactoryServer } from "../src/server/index.js";

const { createFlowBoard, flowAliases, flowGraph, firstFailure, flowProgress } = await import(new URL("../../web/compositions.js", import.meta.url).href);
const { buildTraceGraph } = await import(new URL("../../web/trace-graph.js", import.meta.url).href);

test("Web projects the expanded DAG without simulating execution or losing the first failure after recovery", () => {
  const plan = { planDigest: "example", nodes: [
    { nodePath: "left/read", op: "observe", capability: "lookup", needs: [] },
    { nodePath: "right/read", op: "observe", capability: "lookup", needs: [] },
    { nodePath: "end", op: "join", needs: ["left/read", "right/read"] },
  ] };
  const graph = buildTraceGraph(flowGraph(plan));
  assert.equal(graph.columns.length, 2);
  assert.equal(graph.nodes.get("left/read").span.status, "preview");
  assert.equal(graph.nodes.get("end").incoming.length, 2);
  const run = { rootRunId: "run", nodes: [
    { nodePath: "left/read", status: "waiting_input", attempts: [
      { attempt: 1, status: "failed", finishedAt: new Date(200).toISOString() },
      { attempt: 2, status: "waiting_input" },
    ] },
    { nodePath: "right/read", status: "succeeded", attempts: [
      { attempt: 1, status: "failed", finishedAt: new Date(100).toISOString(), evidenceRef: "first" },
      { attempt: 2, status: "succeeded" },
    ] },
    { nodePath: "end", status: "blocked", attempts: [] },
  ] };
  assert.equal(firstFailure(run).nodePath, "right/read");
  assert.equal(firstFailure(run).evidenceRef, "first");
  const projected = flowGraph(plan, run);
  assert.deepEqual(projected.spans.map((s: { status: string }) => s.status), ["waiting", "passed", "blocked"]);
  assert.equal(projected.spans[1].attempt, 2);
});

test("Web links only original sessions and keeps release rollback distinct from a current review", () => {
  const plan = { planDigest: "frozen", nodes: [
    { nodePath: "work", op: "session.v1", pipeline: "feature", needs: [] },
    { nodePath: "assessment", op: "observe", capability: "read", milestone: "review", needs: [] },
    { nodePath: "release", op: "observe", capability: "deploy", milestone: "rollout", needs: [] },
  ] };
  const run = { plan, rootRunId: "run", nodes: [
    { nodePath: "work", status: "waiting_approval", attempts: [{ sessionId: "bound" }] },
    { nodePath: "assessment", status: "running", attempts: [{ sessionId: "untrusted" }] },
    { nodePath: "release", status: "failed", issue: { code: "ROLLED_BACK" }, attempts: [{ evidenceRef: "rollback-proof" }] },
  ] };
  const progress = flowProgress(run);
  assert.equal(progress[0].sessionId, "bound");
  assert.equal(progress[1].sessionId, undefined);
  assert.equal(progress[1].current, true);
  assert.equal(progress[2].status, "rolled_back");
  assert.equal(progress[2].evidenceRef, "rollback-proof");
  assert.equal(flowGraph(plan, run).spans[2].status, "rolled_back");
  assert.match(flowGraph(plan).spans[1].role, /独立评审/);
});

test("Web shows frozen condition decisions and locates separate calls to the same component", () => {
  const plan = { planDigest: "frozen", nodes: ["first/lookup", "first/audit", "second/lookup"].map((nodePath, index) => ({
    nodePath, op: "observe", capability: "lookup", needs: [], definitionRef: "shared/inspect@1",
    condition: { input: "flag", equals: "true", decision: ["apply", "not_applicable", "waiting"][index] },
    required: index !== 1,
  })) };
  const preview = flowGraph(plan);
  assert.match(preview.spans[0].role, /^适用 · 必验/);
  assert.match(preview.spans[1].role, /^不适用 · lookup/);
  assert.match(preview.spans[2].role, /^等待条件输入/);
  assert.ok(preview.spans.every((span: { status: string }) => span.status === "preview"));
  const aliases = flowAliases(plan, [{ nodePath: "first/audit" }]);
  assert.deepEqual([...aliases], [["first", "first/audit"], ["second", "second/lookup"]]);
  const run = { rootRunId: "run", nodes: plan.nodes.map(({ nodePath }, index) => ({
    nodePath, status: ["succeeded", "skipped", "waiting_input"][index], attempts: [],
  })) };
  assert.equal(flowGraph(plan, run).spans[1].status, "skipped");
});

test("the board discards an old catalog after switching factories, even for identical project IDs", async t => {
  const requests: Array<{ path: string; resolve: (value: unknown) => void }> = [];
  const element = () => ({
    value: "", innerHTML: "", textContent: "", classList: { toggle() {} },
    replaceChildren() { this.innerHTML = this.textContent = ""; },
    querySelector: () => ({}), querySelectorAll: () => [],
  });
  const controls = new Map(["project", "refresh", "notice", "list", "count", "detail", "plan"]
    .map(id => ["flow-" + id, element()] as const));
  const original = Object.getOwnPropertyDescriptor(globalThis, "document");
  Reflect.set(globalThis, "document", {
    getElementById: (id: string) => controls.get(id), querySelectorAll: () => [],
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "document", original);
    else Reflect.deleteProperty(globalThis, "document");
  });
  const board = createFlowBoard({
    api(method: string, path: string, _body: unknown, opts: { sendAuthOnGet: boolean }) {
      assert.equal(method, "GET");
      assert.equal(opts.sendAuthOnGet, true);
      return new Promise(resolve => requests.push({ path, resolve }));
    },
    esc: String, fmtTime: String, canWrite: true,
  });
  const load = (factoryId: string) => {
    board.reset(factoryId);
    controls.get("flow-project")!.value = "sample";
    return board.load();
  };
  const old = load("first"), current = load("second");
  assert.match(requests[1]!.path, /factories\/second\/projects\/sample\/flows$/);
  const catalog = (ref: string) => ({ flows: [{ ref, definition: { level: "component", nodes: [] } }] });
  requests[1]!.resolve(catalog("shared/new@1"));
  await current;
  requests[0]!.resolve(catalog("shared/old@1"));
  await old;
  assert.match(controls.get("flow-detail")!.innerHTML, /shared\/new@1/);
  assert.doesNotMatch(controls.get("flow-list")!.innerHTML, /shared\/old@1/);
  assert.equal(requests.length, 2);
});

test("flow HTTP binds scope, rejects untrusted actions, and only retries the previewed failure", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-flow-web-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "sample");
  fs.mkdirSync(repo);
  for (const args of [
    ["init", "-b", "main"],
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "fixture"],
  ]) {
    const result = await execSilent({ command: "git", args, cwd: repo, mode: "node-hidden" });
    assert.equal(result.exitCode, 0, result.stderr);
  }
  let rejected = false;
  const kernel = createFactoryKernel({
    homeDir: path.join(root, "home"), autoSeedDefaultFactory: false,
    compositionHost: {
      approval: binding => rejected ? {
        ...binding, decision: "rejected", evidenceRef: "review-result",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      } : undefined,
    },
  });
  const scope = { factoryId: "example", projectId: "sample" };
  const { factoryId, projectId } = scope;
  kernel.factories.create({ id: factoryId, transportMode: "local-only", preset: "minimal", setDefault: true });
  kernel.projects.upsert({ id: projectId, repo, config: {
    apiVersion: "software-factory/v1", kind: "ProjectConfig", metadata: { id: projectId, name: "Sample" },
    target: { repo, baseBranch: "main" }, defaults: { riskLevel: "green" },
    requiredGates: { deterministic: [
      { name: "lint", command: "node --version" }, { name: "unit", command: 'node -e "process.exit(7)"' },
    ] },
  } }, factoryId);
  kernel.projects.upsert({ id: "other", repo, config: {
    apiVersion: "software-factory/v1", kind: "ProjectConfig", metadata: { id: "other", name: "Other" },
    target: { repo, baseBranch: "main" }, defaults: { riskLevel: "yellow" },
    requiredGates: { deterministic: [{ name: "lint", command: "node --version" }] },
  } }, factoryId);
  const server = await startFactoryServer({ kernel, port: 0, writeDescriptor: false });
  try {
    const page = await (await fetch(server.url)).text();
    assert.match(page, /aria-controls="panel-flows"/);
    assert.match(page, /id="panel-flows"/);
    assert.match(page, /data-flow-view="recommend"/);
    assert.equal((await fetch(server.url + "/compositions.js")).status, 200);
    const base = server.url + "/api/v2/factories/example/projects/sample/";
    const get = (url: string) => fetch(url, { headers: { "x-sf-token": server.token } });
    const mcp = (name: string, args: Record<string, unknown>) => handleMcpJsonRpc(kernel, {
      id: 1, jsonrpc: "2.0", method: "tools/call", params: { name, arguments: args },
    });
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await mcp(name, args);
      assert.ok(result?.result, JSON.stringify(result?.error));
      return (result.result as { structuredContent: unknown }).structuredContent;
    };
    const post = (suffix: string, body: unknown, token = server.token) => fetch(base + suffix, {
      method: "POST", headers: { "Content-Type": "application/json", "x-sf-token": token }, body: JSON.stringify(body),
    });
    const read = async (suffix: string) => {
      const response = await get(base + suffix);
      assert.equal(response.status, 200, suffix);
      return response.json();
    };
    const input = { requirementId: "demo-case", goal: "verify", ref: "project/verify-only@1" };
    const tools = MCP_TOOLS.filter(tool => tool.name.startsWith("sf_flow_"));
    assert.deepEqual(tools.map(tool => tool.name).sort(), ["sf_flow_explain", "sf_flow_get", "sf_flow_list", "sf_flow_preview"]);
    for (const tool of tools) {
      assert.equal(Reflect.get(tool.inputSchema, "additionalProperties"), false);
      for (const args of [{}, { ...scope, approved: true }, { ...scope, projectId: 1 }]) {
        assert.ok((await mcp(tool.name, args))?.error);
      }
    }
    for (const extra of [{ command: "noop" }, { approved: true }, { inputs: { test: {} } }, { goal: "publish" }]) {
      assert.ok((await mcp("sf_flow_preview", { ...scope, ...input, ...extra }))?.error);
    }
    assert.ok((await mcp("sf_flow_start", { ...scope, ...input }))?.error);
    const develop = { ...input, goal: "develop" };
    assert.ok((await mcp("sf_flow_preview", { ...scope, ...develop }))?.error);
    assert.equal((await post("flows/preview", develop)).status, 400);
    assert.equal((await post("flows/preview", { ...develop, specId: "missing" })).status, 404);
    assert.equal((await post("flows/start", { ...develop, planDigest: "unused", requestId: "no-order" })).status, 400);
    const intent = { goal: input.goal, requirementId: input.requirementId };
    assert.equal((await post("flows/recommend", intent, "")).status, 401);
    assert.equal((await fetch(base + "flows/recommend", { method: "POST",
      headers: { Origin: "https://example.invalid", "x-sf-token": server.token } })).status, 403);
    for (const extra of [{ ref: input.ref }, { approved: true }, { goal: "develop" }, { workflowVersion: 1 },
      { command: "noop" }, { activate: true }, { projectId: "other" }]) {
      assert.equal((await post("flows/recommend", { ...intent, ...extra })).status, 400);
    }
    const { recommendations } = await (await post("flows/recommend", intent)).json();
    assert.equal(recommendations[0].reviewRequired, true);
    assert.equal(recommendations[0].trainingEligible, false);
    assert.equal(recommendations[0].ref, input.ref);
    assert.deepEqual(await read("flow-runs"), { runs: [] });
    assert.deepEqual(kernel.workflows.list(projectId, factoryId), []);
    assert.equal((await fetch(base + "flows")).status, 401);
    assert.equal((await fetch(base + "flows", { headers: { Origin: "https://example.invalid" } })).status, 403);
    assert.equal((await post("flows/start", input, "")).status, 401);
    assert.equal((await fetch(base + "flows/start", { method: "POST",
      headers: { Origin: "https://example.invalid", "x-sf-token": server.token } })).status, 403);
    for (const extra of [{ projectId: "other" }, { approved: true }, { command: "noop" }, { inputs: { test: {} } }]) {
      assert.equal((await post("flows/preview", { ...input, ...extra })).status, 400);
    }
    const badInput = { ...input, inputs: { target: "unsafe value" } };
    const badResponse = await post("flows/preview", badInput);
    assert.equal(badResponse.status, 400);
    assert.doesNotMatch(await badResponse.text(), /unsafe value/);
    const badRpc = await mcp("sf_flow_preview", { ...scope, ...badInput });
    assert.ok(badRpc?.error);
    assert.doesNotMatch(badRpc.error.message, /unsafe value/);
    assert.equal((await post("flows/approve", {})).status, 404);
    assert.equal((await get(base + "flows?projectId=other")).status, 400);
    const catalog = await read("flows");
    assert.deepEqual(await call("sf_flow_list", scope), catalog);
    assert.deepEqual((await read("flows/diff?" + new URLSearchParams({ from: input.ref, to: input.ref }))).changed, []);
    assert.deepEqual(await read("flows/" + encodeURIComponent(input.ref)), catalog.flows[0]);
    assert.ok(!JSON.stringify(catalog).includes("node --version"));
    const plan = await (await post("flows/preview", input)).json();
    assert.ok(plan.planDigest, JSON.stringify(plan));
    assert.ok(plan.sourceRevision);
    assert.equal(recommendations[0].planDigest, plan.planDigest);
    assert.deepEqual(JSON.parse(JSON.stringify(await call("sf_flow_preview", { ...scope, ...input }))), plan);
    assert.deepEqual(await (await post("flows/preview", input)).json(), plan);
    await kernel.tickScheduler({ waitForInFlight: true });
    assert.deepEqual(await read("flow-runs"), { runs: [] });
    const start = { ...input, planDigest: plan.planDigest, requestId: "start-one" };
    assert.equal((await post("flows/start", { ...start, approved: true })).status, 400);
    assert.equal((await post("flows/start", { ...start, planDigest: "stale" })).status, 409);
    assert.deepEqual(await read("flow-runs"), { runs: [] });
    const run = await (await post("flows/start", start)).json();
    assert.ok(run.rootRunId, JSON.stringify(run));
    const url = "flow-runs/" + run.rootRunId;
    assert.equal((await (await post("flows/start", start)).json()).rootRunId, run.rootRunId);
    assert.equal((await read("flow-runs")).runs.length, 1);
    assert.equal((await get(base.replace("/sample/", "/other/") + url)).status, 404);
    assert.equal((await post(url + "/resume", { revision: run.revision, requestId: "approval", approved: true })).status, 400);
    const resumed = await (await post(url + "/resume", { revision: run.revision, requestId: "resume-one" })).json();
    assert.ok(resumed.revision > run.revision);
    assert.equal((await post(url + "/cancel", { revision: run.revision, requestId: "wrong" })).status, 409);
    for (let i = 0; i < 2; i++) await kernel.tickScheduler({ waitForInFlight: true });
    const failed = await read(url);
    assert.equal(failed.status, "failed", JSON.stringify(failed.nodes));
    const explanation = await read(url + "/explain?nodePath=unit");
    assert.deepEqual(explanation, JSON.parse(JSON.stringify(await kernel.compositions.explain({
      ...scope, rootRunId: run.rootRunId, nodePath: "unit",
    }))));
    const query = { ...scope, rootRunId: run.rootRunId };
    assert.deepEqual(await call("sf_flow_get", query), failed);
    assert.deepEqual(JSON.parse(JSON.stringify(await call("sf_flow_explain", { ...query, nodePath: "unit" }))), explanation);
    assert.ok((await mcp("sf_flow_get", { ...query, projectId: "other" }))?.error);
    assert.ok(explanation.issues[0].firstEvidenceRef);
    assert.ok(!JSON.stringify(failed).includes(root));
    const preview = await (await post(url + "/preview-retry", { nodePath: "unit" })).json();
    assert.deepEqual(preview.redo, ["unit"]);
    assert.deepEqual(preview.keep, ["lint"]);
    assert.deepEqual(await read(url), failed);
    const retry = { nodePath: "unit", revision: preview.revision, requestId: "retry-one", retryDigest: preview.retryDigest };
    assert.equal((await post(url + "/retry", { ...retry, retryDigest: "wrong" })).status, 409);
    const accepted = await (await post(url + "/retry", retry)).json();
    assert.equal(accepted.interventionCount, failed.interventionCount + 1);
    assert.deepEqual(await (await post(url + "/retry", retry)).json(), accepted);
    await kernel.tickScheduler({ waitForInFlight: true });
    const retried = await read(url);
    assert.deepEqual(retried.nodes.map((n: { attempts: unknown[] }) => n.attempts.length), [1, 2]);
    assert.deepEqual(retried.nodes[1].attempts[0], failed.nodes[1].attempts[0]);
    const cancelled = await (await post(url + "/cancel", { revision: retried.revision, requestId: "cancel-one" })).json();
    assert.equal(cancelled.status, "cancelled");

    kernel.projects.upsert({ id: projectId, repo, config: {
      apiVersion: "software-factory/v1", kind: "ProjectConfig", metadata: { id: projectId, name: "Updated" },
      target: { repo, baseBranch: "main" }, defaults: { riskLevel: "green" },
      requiredGates: { deterministic: [{ name: "replacement", command: "node --version" }] },
    } }, factoryId);
    assert.equal((await read("flows")).flows[0].definition.nodes[0].id, "replacement");
    assert.deepEqual(await read(url), cancelled);
    assert.deepEqual((await read("flow-runs")).runs[0], cancelled);
    assert.deepEqual(await call("sf_flow_get", query), cancelled);
    assert.equal((await fetch(base + url)).status, 401);
    assert.equal((await fetch(base + url, {
      headers: { "x-sf-token": server.token, Origin: "https://example.invalid" },
    })).status, 403);
    assert.equal((await get(base + url + "/explain?nodePath=unit&nodePath=lint")).status, 400);
    assert.equal((await get(base + url + "/explain?nodePath=missing")).status, 404);

    const other = base.replace("/sample/", "/other/");
    const submit = async (suffix: string, body: unknown) => (await fetch(other + suffix, {
      method: "POST", headers: { "x-sf-token": server.token }, body: JSON.stringify(body),
    })).json();
    const yellow = await submit("flows/preview", input);
    assert.equal(yellow.gaps[0].code, "APPROVAL_REQUIRED");
    const paused = await submit("flows/start", { ...start, planDigest: yellow.planDigest });
    assert.equal(paused.status, "waiting_approval");
    assert.equal(flowGraph(yellow, paused).spans[0].reason, "等待审批");
    const waiting = "flow-runs/" + paused.rootRunId;
    const resume = { revision: paused.revision, requestId: "resume-wait" };
    assert.equal((await submit(waiting + "/resume", { ...resume, approved: true })).code, "INVALID_REQUEST");
    rejected = true;
    const refused = await submit(waiting + "/resume", resume);
    assert.equal(refused.status, "failed");
    assert.equal(refused.nodes[0].attempts.length, 0);
    const report = await (await get(other + waiting + "/explain")).json();
    assert.equal(report.issues[0].firstEvidenceRef, "review-result");
    assert.equal(report.issues[0].retryMode, "replan");
  } finally {
    await server.close();
  }
});

test("inspect via MCP and HTTP preserves frozen, skipped and missing conditions without claiming release evidence", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-flow-inspect-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const observed: string[] = [];
  let unresolved = 0;
  const review = {
    baseSha: "a".repeat(40), candidateDigest: "b".repeat(64), authorId: "sample-author", reviewerId: "independent-reviewer",
  };
  const kernel = createFactoryKernel({
    homeDir: path.join(root, "home"), autoSeedDefaultFactory: false,
    compositionHost: { observers: () => ({
      assessment: {
        contract: { available: true, inputs: {}, outputs: {}, proves: "review", milestone: "review" },
        node: { kind: "pipeline", id: "assessment", environment: "test", version: review.candidateDigest },
        review,
        async queryNode(q) {
          observed.push(q.nodePath);
          return {
            runId: q.runId, nodeId: "assessment", revision: q.revision, eventId: q.eventId,
            receiptDigest: q.receiptDigest, kind: "pipeline", environment: "test", version: review.candidateDigest,
            status: "succeeded", evidenceRef: "review-receipt",
            review: { ...review, decision: "approved" as const, unresolved },
          };
        },
      },
      lookup: {
        contract: { available: true, inputs: {}, outputs: {}, optional: true },
        node: { kind: "pipeline", id: "lookup", environment: "test", version: "candidate" },
        async queryNode(q) {
          observed.push(q.nodePath);
          return {
            runId: q.runId, nodeId: "lookup", revision: q.revision, eventId: q.eventId,
            receiptDigest: q.receiptDigest, kind: "pipeline", environment: "test", version: "candidate",
            status: "succeeded", evidenceRef: "lookup-result",
          };
        },
      },
    }) },
  });
  const scope = { factoryId: "fixture", projectId: "sample" };
  const factory = kernel.factories.create({ id: scope.factoryId, transportMode: "local-only", preset: "minimal" });
  kernel.projects.upsert({ id: scope.projectId, repo: root, config: {
    apiVersion: "software-factory/v1", kind: "ProjectConfig", metadata: { id: scope.projectId, name: "Sample" },
    target: { repo: root }, defaults: { riskLevel: "green" },
    requiredGates: { deterministic: [{ name: "lint", command: "node --version" }] },
  } }, scope.factoryId);
  const dir = path.join(factory.rootDir, "compositions", "shared");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "review.json"), JSON.stringify({
    apiVersion: "software-factory/v2", kind: "PipelineDefinition", id: "review", revision: 1, level: "component",
    nodes: [{ id: "assessment", op: "observe", capability: "assessment" }],
  }));
  fs.writeFileSync(path.join(dir, "lookup.json"), JSON.stringify({
    apiVersion: "software-factory/v2", kind: "PipelineDefinition", id: "lookup", revision: 1, level: "component",
    inputs: { flag: "Boolean" },
    nodes: [{ id: "base", op: "observe", capability: "lookup" },
      { id: "extra", op: "observe", capability: "lookup", when: { input: "input.flag", equals: "true" } }],
  }));
  const server = await startFactoryServer({ kernel, port: 0, writeDescriptor: false });
  try {
    const api = (suffix: string, body?: unknown) => fetch(
      server.url + "/api/v2/factories/fixture/projects/sample/" + suffix, {
        method: body ? "POST" : "GET", body: JSON.stringify(body), headers: { "x-sf-token": server.token },
      }).then(response => response.json());
    const input = { ref: "shared/lookup@1", goal: "inspect", requirementId: "inspect-only" };
    const waiting = await api("flows/preview", input);
    assert.equal(waiting.nodes[1].condition.decision, "waiting");
    const request = { ...input, inputs: { flag: "false" } };
    const plan = await api("flows/preview", request);
    assert.equal(plan.nodes[1].condition.decision, "not_applicable");
    const rpc = await handleMcpJsonRpc(kernel, {
      id: 1, method: "tools/call", params: { name: "sf_flow_preview", arguments: { ...scope, ...request } },
    });
    assert.deepEqual(JSON.parse(JSON.stringify((rpc?.result as { structuredContent: unknown }).structuredContent)), plan);
    assert.deepEqual(observed, []);
    const run = await api("flows/start", { ...request, planDigest: plan.planDigest, requestId: "inspect-once" });
    await kernel.tickScheduler({ waitForInFlight: true });
    const result = await api("flow-runs/" + run.rootRunId);
    assert.equal(result.status, "succeeded");
    assert.deepEqual(observed, ["base"]);
    assert.equal(result.nodes[1].status, "skipped");
    assert.ok(result.nodes[1].skipReason);
    assert.equal(result.interventionCount, 0);
    assert.ok(!Object.values(result.outcomes).includes("verified"));
    assert.deepEqual(result.plan, plan);

    const assessment = { ref: "shared/review@1", goal: "review", requirementId: "existing-review" };
    assert.equal((await api("flows/preview", { ...assessment, review })).code, "INVALID_REQUEST");
    const preview = await api("flows/preview", assessment);
    assert.equal(preview.nodes[0].milestone, "review");
    const query = await handleMcpJsonRpc(kernel, {
      id: 2, method: "tools/call", params: { name: "sf_flow_preview", arguments: { ...scope, ...assessment } },
    });
    assert.deepEqual(JSON.parse(JSON.stringify((query?.result as { structuredContent: unknown }).structuredContent)), preview);
    assert.deepEqual(observed, ["base"]);
    const started = await api("flows/start", { ...assessment, planDigest: preview.planDigest, requestId: "review-once" });
    await kernel.tickScheduler({ waitForInFlight: true });
    const reviewed = await api("flow-runs/" + started.rootRunId);
    assert.equal(reviewed.status, "succeeded");
    assert.deepEqual(observed, ["base", "assessment"]);
    assert.equal(flowProgress(reviewed)[0].evidenceRef, "review-receipt");
    assert.doesNotMatch(JSON.stringify(reviewed), /sample-author|independent-reviewer/);
    assert.ok(!Object.values(reviewed.outcomes).includes("verified"));
    unresolved = 1;
    const pending = await api("flows/start", { ...assessment, planDigest: preview.planDigest, requestId: "review-open" });
    await kernel.tickScheduler({ waitForInFlight: true });
    const open = await api("flow-runs/" + pending.rootRunId);
    assert.equal(open.status, "waiting_input");
    assert.equal(open.nodes[0].issue.code, "REVIEW_OPEN");
    review.reviewerId = review.authorId;
    const denied = await api("flows/preview", assessment);
    assert.equal(denied.code, "INVALID_POLICY");
    assert.doesNotMatch(JSON.stringify(denied), /sample-author/);
  } finally {
    await server.close();
  }
});
