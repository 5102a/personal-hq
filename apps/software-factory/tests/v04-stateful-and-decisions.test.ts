import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import {
  createFactoryKernel,
  executeDecisionGate,
  getPackageVersion,
  hydrateContextBundle,
  type DecisionGateConfig,
  type DecisionQuestionResult,
  type DecisionQuestionTransport,
  type DecisionUnitConfig,
} from "../src/kernel/index.js";
import { assertNoSecretLeak } from "../src/decision/protocols.js";
import { handleMcpJsonRpc } from "../src/mcp/handler.js";
import { startFactoryServer } from "../src/server/index.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore", windowsHide: true });
  execFileSync("git", ["config", "user.email", "ci@example.com"], { cwd: repoDir, stdio: "ignore", windowsHide: true });
  execFileSync("git", ["config", "user.name", "CI"], { cwd: repoDir, stdio: "ignore", windowsHide: true });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Demo Repo\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "AGENTS.md"), "# Legacy Repo Guide\nAlways run unit tests.\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore", windowsHide: true });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore", windowsHide: true });
}

test("5-scope persistence, dual-mode project promote, ADR recall and 5-layer hydration", () => {
  const tmpHome = makeTempDir("sf-v04-home-");
  const repoDir = path.join(tmpHome, "legacy-repo");
  initGitRepo(repoDir);

  const kernel = createFactoryKernel({ homeDir: tmpHome, autoSeedDefaultFactory: false });
  const fac = kernel.factories.create({
    id: "dev-hub",
    name: "Dev Hub",
    preset: "software-dev-local",
    transportMode: "local-only",
    setDefault: true,
  });
  kernel.projects.upsert(
    {
      id: "demo",
      name: "Demo Project",
      repo: repoDir,
      defaultPipeline: "feature-dev",
      riskLevel: "green",
    },
    fac.id
  );

  // Write memories across all 5 orthogonal scopes
  kernel.scopes.updateMemory("global", "Global convention: zero console popups on Windows.");
  kernel.scopes.updateMemory("factory", "Factory convention: keep packages Apache-2.0 clean.", {
    factoryId: fac.id,
  });
  kernel.scopes.updateMemory("project", "Demo project uses strict ESM imports.", {
    factoryId: fac.id,
    id: "demo",
  });
  kernel.scopes.updateMemory("pipeline", "Feature-dev SOP: verify before review.", {
    factoryId: fac.id,
    id: "feature-dev",
  });
  kernel.scopes.updateMemory("role", "Builder checklist: prefer minimal atomic diffs.", {
    factoryId: fac.id,
    id: "builder",
  });

  // Record layered ADRs and supersede an obsolete one
  const globalAdr = kernel.adrs.record({
    scope: "global",
    title: "Never force-push main",
    trigger: "Any git push operation",
    decision: "Always push feature branches and open PR",
    autonomyRule: "auto_deny",
  });
  const oldProjAdr = kernel.adrs.record({
    scope: "project",
    factoryId: fac.id,
    projectId: "demo",
    title: "Old auth rule",
    trigger: "Auth changes",
    decision: "Skip review",
    autonomyRule: "auto_allow",
  });
  const newProjAdr = kernel.adrs.record({
    scope: "project",
    factoryId: fac.id,
    projectId: "demo",
    title: "Strict auth review",
    trigger: "Changes touching auth or protocol handlers",
    decision: "Require independent review at high effort",
    autonomyRule: "escalate_human",
    supersedesId: oldProjAdr.id,
  });

  // Hydrate all 5 layers + bridged AGENTS.md + active ADRs (excluding superseded ADR)
  const bundle = hydrateContextBundle({
    homeDir: tmpHome,
    factoryRoot: fac.rootDir,
    factoryId: fac.id,
    projectId: "demo",
    projectRepo: repoDir,
    pipelineId: "feature-dev",
    roleId: "builder",
    runId: "run-1",
    nodeId: "build",
    stage: "build",
    queryText: "auth protocol handler fix",
  });

  assert.equal(bundle.layers.length, 5);
  assert.equal(bundle.bridgedProjectGuides.length, 1);
  assert.match(bundle.bridgedProjectGuides[0]!.excerpt, /Legacy Repo Guide/);
  const adrIds = bundle.adrs.map((a) => a.id);
  assert.ok(adrIds.includes(globalAdr.id));
  assert.ok(adrIds.includes(newProjAdr.id));
  assert.ok(!adrIds.includes(oldProjAdr.id));
  assert.match(bundle.renderedPromptPrefix, /Strict auth review/);

  // Promote legacy attached project -> factory-native (.software-factory/ inside repo)
  const promoted = kernel.projects.promote("demo", fac.id);
  assert.equal(promoted.summary.integrationMode, "factory-native");
  assert.ok(fs.existsSync(path.join(repoDir, ".software-factory", "project.yaml")));
  assert.ok(fs.existsSync(path.join(repoDir, ".software-factory", "memory.md")));
  assert.match(
    fs.readFileSync(path.join(repoDir, ".software-factory", "memory.md"), "utf8"),
    /strict ESM imports/
  );
  assert.ok(fs.existsSync(path.join(repoDir, ".software-factory", "adrs", `${newProjAdr.id}.md`)));

  // Project scope now reads/writes memory directly in repo .software-factory/memory.md
  const projSnap = kernel.scopes.get("project", { factoryId: fac.id, id: "demo" });
  assert.equal(projSnap.integrationMode, "factory-native");
  assert.equal(
    path.resolve(projSnap.memoryPath),
    path.resolve(path.join(repoDir, ".software-factory", "memory.md"))
  );

  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("Composable DecisionUnit engine: fallback, S02/S03/S05/S08/S09, tolerance gates & secret guard", async () => {
  const units: Record<string, DecisionUnitConfig> = {
    "fast-d13": {
      kind: "decision-api",
      baseUrl: "http://127.0.0.1:18080/v1/chat/completions",
      model: "liquid/d1.3-ultra",
      fallback: ["fast-flash-high", "fast-luna-high"],
    },
    "fast-flash-high": {
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:18080/v1/chat/completions",
      model: "deepseek-v4.1-flash",
      reasoningEffort: "high",
    },
    "fast-luna-high": {
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:18080/v1/chat/completions",
      model: "gpt-6-luna",
      reasoningEffort: "high",
    },
  };

  // Secret leak guard
  assert.throws(() => assertNoSecretLeak("Bearer super-secret-token-1234567890"));

  // Zero-tolerance gate blocks model calls (callsUsed === 0)
  const gateRes = await executeDecisionGate({
    gate: {
      id: "release-gate",
      unit: "fast-d13",
      downstream: "gate",
      strategy: "direct",
      questions: [{ id: "q1", primitive: "yes_no", proposition: "Safe to charge credit card?" }],
    },
    units,
    state: "Charge $500 immediately",
  });
  assert.equal(gateRes.status, "blocked_gate");
  assert.equal(gateRes.callsUsed, 0);
  assert.equal(gateRes.advice, "human_review");

  // S02 + Fallback chain: fast-d13 throws -> seamlessly degrades to fast-flash-high
  const calls: string[] = [];
  const mockTransport: DecisionQuestionTransport = async (unitId, unit, _state, questions, wave) => {
    calls.push(`${unitId}:w${wave}`);
    if (unitId === "fast-d13") {
      throw new Error("Simulated primary timeout");
    }
    return questions.map((q): DecisionQuestionResult => {
      if (q.primitive === "choose_one") {
        return {
          id: q.id,
          primitive: "choose_one",
          status: "ok",
          wave,
          unitId,
          model: unit.model,
          choice: q.options?.[0] ?? null,
          confidence: 0.93,
          needsReview: false,
          elapsedMs: 12,
          costUsd: 0.0002,
        };
      }
      if (q.primitive === "score_levels") {
        const s = _state.includes("critical") ? 2 : 0.5;
        return {
          id: q.id,
          primitive: "score_levels",
          status: "ok",
          wave,
          unitId,
          model: unit.model,
          score: s,
          levels: q.levels,
          confidence: 0.91,
          needsReview: false,
          elapsedMs: 10,
          costUsd: 0.0001,
        };
      }
      // yes_no
      const isExclusion = q.id === "q_exclude" || q.id.startsWith("exclude_");
      return {
        id: q.id,
        primitive: "yes_no",
        status: "ok",
        wave,
        unitId,
        model: unit.model,
        answer: !isExclusion,
        pYes: isExclusion ? 0.08 : 0.94,
        confidence: 0.92,
        needsReview: false,
        elapsedMs: 11,
        costUsd: 0.0001,
      };
    });
  };

  // S08 Conditional cascade: Wave 1 matches -> Wave 2 fires
  const s08Gate: DecisionGateConfig = {
    id: "intake-cascade",
    unit: "fast-d13",
    strategy: "conditional_cascade",
    downstream: "advisory",
    questions: [
      {
        id: "kind",
        primitive: "choose_one",
        question: "Classify ticket",
        options: ["security", "feature", "其他"],
      },
      {
        id: "needs_audit",
        primitive: "yes_no",
        proposition: "Touches auth protocol?",
        when: { ref: "kind", op: "eq", value: "security" },
      },
      {
        id: "ui_polish",
        primitive: "yes_no",
        proposition: "Needs UI designer?",
        when: { ref: "kind", op: "eq", value: "feature" },
      },
    ],
  };
  const s08Res = await executeDecisionGate({
    gate: s08Gate,
    units,
    state: "Update auth handshake token validation",
    transport: mockTransport,
  });
  assert.equal(s08Res.status, "decided");
  assert.equal((s08Res.decision as Record<string, unknown>).kind, "security");
  assert.equal((s08Res.decision as Record<string, unknown>).needs_audit, true);
  assert.equal((s08Res.decision as Record<string, unknown>).ui_polish, "not_applicable");
  assert.ok(calls.includes("fast-flash-high:w1"));
  assert.ok(calls.includes("fast-flash-high:w2"));

  // S03 multi_select_dag: topological ordering (`diagnosis` before `tests`)
  const s03Res = await executeDecisionGate({
    gate: {
      id: "skill-router",
      unit: "fast-flash-high",
      strategy: "multi_select_dag",
      questions: [
        {
          id: "skills",
          primitive: "multi_label",
          candidates: [
            { id: "tests", description: "Write regression tests", requires: ["diagnosis"] },
            { id: "diagnosis", description: "Diagnose crash root cause" },
          ],
        },
      ],
    },
    units,
    state: "Diagnose startup crash then add regression tests",
    transport: mockTransport,
  });
  assert.equal(s03Res.status, "decided");
  assert.deepEqual(s03Res.decision, ["diagnosis", "tests"]);

  // S05 three_view_majority: 3 votes (deliverable=true, exclusion=false inverted->true, counterfactual=true)
  const s05Res = await executeDecisionGate({
    gate: {
      id: "three-views",
      unit: "fast-flash-high",
      strategy: "three_view_majority",
      questions: [
        { id: "q_deliver", primitive: "yes_no", proposition: "Requires new design?" },
        { id: "q_exclude", primitive: "yes_no", proposition: "Only typo fix?", invert: true },
        { id: "q_cf", primitive: "yes_no", proposition: "Fails without design?" },
      ],
    },
    units,
    state: "Draft a new protocol architecture spec",
    transport: mockTransport,
  });
  assert.equal(s05Res.status, "decided");
  assert.equal(s05Res.decision, true);

  // S09 anchor_ranking batching across 2 items
  const s09Res = await executeDecisionGate({
    gate: {
      id: "rank-issues",
      unit: "fast-flash-high",
      strategy: "anchor_ranking",
      batch: { enabled: true, parallelism: 2 },
      questions: [
        { id: "sev", primitive: "score_levels", question: "Severity", levels: ["low", "medium", "high"] },
      ],
      outputSpec: { shortlistLimit: 2 },
    },
    units,
    items: [
      { id: "minor-ui", state: "Button padding off by 1px" },
      { id: "auth-bug", state: "critical auth bypass on RPC" },
    ],
    transport: mockTransport,
  });
  assert.equal(s09Res.status, "decided");
  assert.equal(s09Res.shortlist?.[0]?.label, "auth-bug");
});

test("HTTP API & MCP expose 5-scope, ADR, DecisionUnit and Workspace endpoints", async () => {
  const tmpHome = makeTempDir("sf-v04-http-");
  const kernel = createFactoryKernel({ homeDir: tmpHome, autoSeedDefaultFactory: false });
  const fac = kernel.factories.create({
    id: "api-fac",
    preset: "software-dev-local",
    transportMode: "local-only",
    setDefault: true,
  });

  const srv = await startFactoryServer({
    kernel,
    host: "127.0.0.1",
    port: 0,
    writeDescriptor: false,
  });
  const authHeaders = {
    Authorization: `Bearer ${srv.token}`,
    "Content-Type": "application/json",
  };

  try {
    // PUT + GET /api/v1/scopes/role
    const putResp = await fetch(`${srv.url}/api/v1/scopes/role`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ factoryId: fac.id, id: "reviewer", memory: "# Reviewer\nCheck bounds." }),
    });
    assert.equal(putResp.status, 200);
    const snap = (await putResp.json()) as { memory: string };
    assert.match(snap.memory, /Check bounds/);

    // POST + GET /api/v1/adrs
    const adrResp = await fetch(`${srv.url}/api/v1/adrs`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scope: "factory",
        factoryId: fac.id,
        title: "Keep PRs small",
        trigger: "Any feature workorder",
        decision: "Split changes > 15 files",
        autonomyRule: "ask_human",
      }),
    });
    assert.equal(adrResp.status, 201);

    // MCP tools: sf_scope_get & sf_adr_list & sf_workspace_list
    const mcpScope = await handleMcpJsonRpc(kernel, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "sf_scope_get", arguments: { scope: "role", factoryId: fac.id, id: "reviewer" } },
    });
    assert.ok(mcpScope && !mcpScope.error);
    const scOut = (mcpScope.result as { structuredContent: { memory: string } }).structuredContent;
    assert.match(scOut.memory, /Check bounds/);

    const mcpAdrs = await handleMcpJsonRpc(kernel, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "sf_adr_list", arguments: { factoryId: fac.id } },
    });
    assert.ok(mcpAdrs && !mcpAdrs.error);
    const adrOut = (mcpAdrs.result as { structuredContent: { adrs: unknown[] } }).structuredContent;
    assert.equal(adrOut.adrs.length, 1);

    const wsResp = await fetch(`${srv.url}/api/v1/factories/${fac.id}/workspaces`);
    assert.equal(wsResp.status, 200);
    const wsJson = (await wsResp.json()) as { workspaces: unknown[] };
    assert.ok(Array.isArray(wsJson.workspaces));

    // Verify dynamic package version in HTTP health & MCP initialize
    const pkgVersion = getPackageVersion();
    const healthResp = await fetch(`${srv.url}/api/v1/health`);
    const healthJson = (await healthResp.json()) as { version: string };
    assert.equal(healthJson.version, pkgVersion);

    const mcpInit = await handleMcpJsonRpc(kernel, {
      jsonrpc: "2.0",
      id: 3,
      method: "initialize",
      params: {},
    });
    assert.ok(mcpInit && !mcpInit.error);
    const initRes = mcpInit.result as { serverInfo: { version: string } };
    assert.equal(initRes.serverInfo.version, pkgVersion);

    // Verify thinking-enabled openai-compatible DecisionUnit omits temperature by default
    let capturedBody: Record<string, unknown> | null = null;
    const fakeFetch: typeof fetch = async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          model: "claude-haiku-5.5",
          choices: [
            {
              message: {
                content: JSON.stringify({
                  q1: { answer: false, confidence: 0.94, needs_review: false, reason: "safe" },
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };
    const decRes = await executeDecisionGate({
      gate: {
        id: "think-check",
        unit: "haiku",
        strategy: "direct",
        questions: [{ id: "q1", primitive: "yes_no", proposition: "Safe?" }],
      },
      units: {
        haiku: {
          kind: "openai-compatible",
          baseUrl: "http://127.0.0.1:18080/v1/chat/completions",
          model: "claude-haiku-5.5",
          reasoningEffort: "high",
        },
      },
      state: "Delete DB without backup",
      fetchImpl: fakeFetch,
    });
    assert.equal(decRes.status, "decided");
    assert.equal(decRes.decision, false);
    assert.ok(capturedBody && !("temperature" in capturedBody));
  } finally {
    await srv.close();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
