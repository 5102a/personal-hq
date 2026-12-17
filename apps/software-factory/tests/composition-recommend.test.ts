import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { recommendFlows, type FlowRecommendationRequest } from "../src/compositions/recommend.js";
import { createFactoryKernel, type PipelineDefinition, type ProjectConfig } from "../src/kernel/index.js";

function fixture(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sf-recommend-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, "home");
  const repo = path.join(root, "example");
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, windowsHide: true });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "base");
  fs.writeFileSync(path.join(repo, "SOP.md"), "1. 单元测试\n2. 构建\n");
  fs.writeFileSync(path.join(repo, "Makefile"), "test:\n\tprivate-command\nbuild:\n\tprivate-command\n");
  const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
  const factoryId = "factory", projectId = "sample";
  const factory = kernel.factories.create({ id: factoryId, preset: "minimal", transportMode: "local-only" });
  const project: ProjectConfig = {
    apiVersion: "software-factory/v1", kind: "ProjectConfig", metadata: { id: projectId, name: "Private name" },
    target: { repo, baseBranch: "main" }, defaults: { riskLevel: "green" },
    requiredGates: { deterministic: [
      { name: "test", command: "private-command" },
      { name: "build", command: "private-command", requires: ["test"] },
    ] },
  };
  kernel.projects.upsert({ id: projectId, repo, config: project }, factoryId);
  const input: FlowRecommendationRequest = { factoryId, projectId, goal: "verify", requirementId: "current" };
  const preview = (changes: Partial<FlowRecommendationRequest> = {}) => kernel.compositions.recommend({ ...input, ...changes });
  const trace = (requirementId: string, steps = ["test", "build"]) => ({
    requirementId, events: steps.map(step => ({ step, status: "passed" as const, evidenceRef: "private-receipt" })),
  });
  async function save(id: string, withHistory = true, steps?: string[]) {
    const options = { history: withHistory ? [trace("private-history")] : [], replay: [trace(id, steps)] };
    const { tree } = await kernel.projects.onboard(projectId, options, factoryId);
    return kernel.workflows.save(projectId, tree, options, factoryId);
  }
  function define(id: string, revision: number, nodes: PipelineDefinition["nodes"], expiresAt?: string) {
    const dir = path.join(factory.rootDir, "compositions/projects", projectId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, id + revision + ".json"), JSON.stringify({
      apiVersion: "software-factory/v2", kind: "PipelineDefinition", id, revision, expiresAt,
      level: nodes.some(n => "uses" in n) ? "entry" : "component", nodes,
    }));
  }
  return { root, repo, homeDir, input, kernel, factory, project, save, define, preview };
}

test("shadow recommendations rank real compiled plans, never execute or turn workflow replay into flow evidence", async t => {
  const { root, homeDir, kernel, input, save, define, preview, factory } = fixture(t);
  const { projectId, factoryId } = input;
  const workflow = await save("private-holdout");
  kernel.workflows.activate(projectId, workflow.version, factoryId);
  define("whole", 1, [{ id: "test", uses: "project/verify-only@1" }, { id: "gate", op: "join", needs: ["test"] }]);
  define("partial", 1, [{ id: "test", op: "check", check: "test" }]);
  const events: string[] = [];
  kernel.eventBus.subscribe({}, event => events.push(event.type));
  const before = fs.readdirSync(homeDir, { recursive: true });
  const rows = preview();
  assert.deepEqual(recommendFlows(kernel, input), rows);
  const first = rows[0]!;
  assert.equal(first.ref, "project/verify-only@1");
  assert.equal(first.status, "candidate");
  assert.equal(first.planDigest, kernel.compositions.preview({ ...input, ref: first.ref }).planDigest);
  assert.equal(first.workflowVersion, workflow.version);
  assert.equal(first.replay, "matched");
  assert.equal(first.replayCases, 1);
  assert.equal(first.sopSources, 2);
  assert.equal(first.historySources, 2);
  assert.equal(first.matchedSteps, 2);
  assert.deepEqual(first.gaps, ["SOURCE_SNAPSHOT_ONLY"]);
  assert.ok(first.reasons.includes("WORKFLOW_REPLAY_ONLY"));
  assert.ok(rows.every(r => r.reviewRequired && !r.trainingEligible));
  assert.equal(rows[1]?.resolvedDefinitions[first.ref], first.digest);
  assert.equal(rows.at(-1)?.status, "blocked");
  assert.ok(rows.at(-1)?.gaps.includes("MISSING_GATE"));
  const partial = preview({ goal: "inspect" }).find(r => r.ref === "project/partial@1")!;
  assert.equal(partial.matchedSteps, 1);
  assert.ok(partial.gaps.includes("PARTIAL_WORKFLOW_COVERAGE"));
  assert.deepEqual(preview(), rows);
  assert.deepEqual(fs.readdirSync(homeDir, { recursive: true }), before);
  assert.deepEqual(events, []);
  assert.equal(fs.existsSync(path.join(factory.runsDir, ".compositions")), false);
  assert.equal(JSON.stringify(rows).includes(root), false);
  assert.doesNotMatch(JSON.stringify(rows), /private-|Private name/);
});

test("inactive, partial, overlapping and synthetic workflow replay never qualify as independently matched", async t => {
  const { kernel, input, save, preview } = fixture(t);
  assert.ok(preview()[0]?.gaps.includes("WORKFLOW_NOT_BOUND"));
  const baseline = await save("private-replay", false);
  kernel.workflows.activate(input.projectId, baseline.version, input.factoryId);
  const partial = await save("private-partial", true, ["test"]);
  const draft = preview({ workflowVersion: partial.version })[0]!;
  assert.equal(draft.workflowActive, false);
  assert.equal(draft.replay, "mismatch");
  assert.ok(draft.gaps.includes("WORKFLOW_INACTIVE"));
  assert.ok(draft.gaps.includes("REPLAY_MISMATCH"));
  assert.equal(draft.workflowChanges?.replayChanged, 2);
  for (const [id, reason] of [["synthetic-replay", "SYNTHETIC_REPLAY"], ["current", "REPLAY_OVERLAP"]] as const) {
    const saved = await save(id);
    const row = preview({ workflowVersion: saved.version })[0]!;
    assert.equal(row.replay, "unverified");
    assert.equal(row.replayCases, 0);
    assert.ok(row.gaps.includes(reason));
  }
  assert.equal(preview()[0]?.workflowVersion, baseline.version);
});

test("the same project exposes a pinned diff and retirement, without upgrading callers or silently changing workflow sources", async t => {
  const { repo, define, save, kernel, input, preview } = fixture(t);
  const workflow = await save("holdout", false);
  kernel.workflows.activate(input.projectId, workflow.version, input.factoryId);
  define("part", 1, [{ id: "one", op: "check", check: "test" }], "2000-01-01T00:00:00Z");
  define("uses-old", 1, [{ id: "call", uses: "project/part@1" }]);
  define("part", 2, [
    { id: "one", op: "check", check: "test" }, { id: "two", op: "check", check: "build", needs: ["one"] },
  ]);
  const rows = preview();
  assert.equal(rows.find(r => r.ref === "project/part@1")!.status, "retired");
  const candidate = rows.find(r => r.ref === "project/part@2")!;
  assert.deepEqual(candidate.impact?.added, ["two"]);
  assert.deepEqual(candidate.impact?.affected, ["project/uses-old@1"]);
  assert.ok(rows.find(r => r.ref === "project/uses-old@1")!.gaps.includes("DEFINITION_STALE"));
  assert.deepEqual(candidate.gaps, []);
  fs.appendFileSync(path.join(repo, "SOP.md"), "3. 评审\n");
  const changed = preview()[0]!;
  assert.ok(changed.gaps.includes("WORKFLOW_SOURCES_CHANGED"));
  assert.equal(changed.status, "blocked");
});

test("recommendations reject cross-project versions, repository substitution and caller-controlled execution fields", async t => {
  const { root, project, kernel, input, save, preview } = fixture(t);
  const workflow = await save("private-example");
  const { factoryId, projectId } = input;
  kernel.projects.upsert({ id: "other", repo: project.target.repo }, factoryId);
  assert.throws(() => preview({ projectId: "other", workflowVersion: workflow.version }), /Unknown workflow/);
  assert.throws(() => preview({ inputs: { data: "../private" } }), /opaque/);
  assert.throws(() => recommendFlows(kernel, Object.assign({}, input, { approve: true })), /request/);
  const repo = path.join(root, "other");
  fs.mkdirSync(repo);
  kernel.projects.upsert({ id: projectId, repo, config: { ...project, target: { repo } } }, factoryId);
  assert.throws(() => preview({ workflowVersion: workflow.version }), /scope or project repository/);
});

test("the diagnostic inventory only reads contracts and distinguishes missing hosts, goals and approval", t => {
  const { homeDir, project, input, kernel, define, preview } = fixture(t);
  define("read", 1, [{ id: "observe", op: "observe", capability: "readback" }]);
  const request = { ...input, goal: "acceptance" as const };
  const missing = preview(request).find(row => row.ref === "project/read@1")!;
  assert.equal(missing.status, "blocked");
  assert.ok(missing.gaps.includes("CAPABILITY_MISSING"));
  assert.ok(missing.gaps.includes("GOAL_UNPROVEN"));
  let calls = 0;
  const client = createFactoryKernel({
    homeDir, autoSeedDefaultFactory: false,
    compositionHost: {
      observers: () => ({
        readback: {
          node: { id: "bound", kind: "pipeline", version: "release", environment: "sample" },
          contract: { available: true, inputs: {}, outputs: {}, proves: "acceptance" },
          queryNode: async () => { calls++; return undefined; },
        },
      }),
      approval: () => { calls++; return undefined; },
    },
  });
  const row = client.compositions.recommend(request)[0]!;
  assert.equal(row.status, "candidate");
  assert.equal(row.ref, "project/read@1");
  assert.ok(row.planDigest);
  project.defaults!.riskLevel = "yellow";
  kernel.projects.upsert({ id: input.projectId, repo: project.target.repo, config: project }, input.factoryId);
  const approval = client.compositions.recommend(request)[0]!;
  assert.equal(approval.status, "blocked");
  assert.ok(approval.gaps.includes("APPROVAL_REQUIRED"));
  assert.notEqual(approval.planDigest, row.planDigest);
  assert.equal(calls, 0);
});

test("a changed project check at the same source position cannot inherit workflow coverage", async t => {
  const { input, preview, save, kernel, project } = fixture(t);
  const workflow = await save("holdout");
  kernel.workflows.activate(input.projectId, workflow.version, input.factoryId);
  assert.equal(preview()[0]?.matchedSteps, 2);
  project.requiredGates = { deterministic: [
    { name: "renamed", command: "private-command" },
    { name: "build", command: "private-command", requires: ["renamed"] },
  ] };
  kernel.projects.upsert({ id: input.projectId, repo: project.target.repo, config: project }, input.factoryId);
  const row = preview()[0]!;
  assert.equal(row.matchedSteps, 0);
  assert.ok(row.gaps.includes("PARTIAL_WORKFLOW_COVERAGE"));
});
