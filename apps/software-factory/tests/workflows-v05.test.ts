import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { pinWorkflow, workflowStore } from "../src/delivery/workflows.js";
import { onboardProject } from "../src/onboarding/map.js";
import type { DeliveryTrace } from "../src/onboarding/model.js";
import type { PipelineConfig } from "../src/types.js";

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-workflows-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, "SOP.md"), "- 单元测试\n- 构建");
  fs.writeFileSync(path.join(repo, "Makefile"), "test:\n\tprivate-command\nbuild:\n\tprivate-command\n");
  const trace = (requirementId: string): DeliveryTrace => ({
    requirementId, events: ["test", "build"].map(step => ({ step, status: "passed", evidenceRef: "private-receipt" })),
  });
  const options = { projectId: "web", repo, history: [trace("train")], replay: [trace("heldout")] };
  const store = workflowStore(root, "sample", "web");
  const pin = (pipeline?: PipelineConfig) => pinWorkflow(root, "sample", "web", pipeline, {
    spec: { executionNodes: pipeline?.executionNodes }, registeredRepo: repo, targetRepo: repo,
  });
  return { root, repo, store, options, pin };
}

test("workflow activation is explicit, scoped and pinned across new versions and restarts", async t => {
  const { root, store, options, pin } = fixture(t);
  const { tree } = await onboardProject(options);
  const pipeline: PipelineConfig = {
    apiVersion: "software-factory/v1", kind: "PipelineConfig", metadata: { id: "ci", name: "CI" },
  };
  const one = await store.save(tree, options, pipeline);
  assert.deepEqual(one.gaps, []);
  assert.deepEqual(one.nodes.find(n => n.id === "build")?.requires, ["test"]);
  assert.ok(one.sources.some(s => s.type === "sop"));
  assert.doesNotMatch(JSON.stringify(one), /private-command|private-receipt/);
  assert.equal(pin(pipeline), undefined);
  assert.equal(store.activate(one.version).active, true);
  const pinned = pin(pipeline);
  assert.equal(pinned, one.version);
  assert.equal((await store.save(tree, options, pipeline)).active, true);
  assert.equal(store.list().length, 1);
  assert.equal(pin(), undefined);
  pipeline.limits = { maxRepairRounds: 2 };
  assert.throws(() => pin(pipeline), /pipeline changed/);
  const two = await store.save(tree, options, pipeline);
  store.activate(two.version);
  const reopened = workflowStore(root, "sample", "web");
  assert.equal(reopened.get(pinned).active, false);
  assert.equal(pin(pipeline), two.version);
  assert.equal(reopened.compare(pinned, two.version).pipelineChanged, true);
  assert.deepEqual(workflowStore(root, "other", "web").list(), []);
  assert.throws(() => workflowStore(root, "sample", "other").activate(pinned), /Unknown/);
  assert.throws(() => workflowStore(root, "sample", "../web"), /scope/);
});

test("workflow records failed replay and unmapped pipeline nodes without replacing the active version", async t => {
  const { root, store, options, pin } = fixture(t);
  const { tree } = await onboardProject(options);
  const good = await store.save(tree, options);
  store.activate(good.version);
  const missing = await store.save(tree, { ...options, replay: [] });
  assert.throws(() => store.activate(missing.version), /unverified/);
  const bad = await store.save(tree, options, {
    apiVersion: "software-factory/v1", kind: "PipelineConfig", metadata: { id: "ci", name: "CI" },
    executionNodes: [{ id: "unmapped", kind: "approval" }],
  });
  assert.ok(bad.gaps.includes("pipeline-unmapped:unmapped"));
  assert.throws(() => store.activate(bad.version), /gaps/);
  options.replay[0]!.events[0]!.evidenceRef = "different-proof";
  const refreshed = await store.save(tree, options);
  assert.deepEqual(store.compare(good.version, refreshed.version).replayChanged, ["heldout"]);
  assert.equal(refreshed.replay.status, "matched");
  options.replay[0]!.events.pop();
  const mismatch = await store.save(tree, options);
  assert.deepEqual(store.compare(good.version, mismatch.version).replayChanged, ["heldout"]);
  assert.equal(mismatch.replay.cases[0]!.issues[0]!.code, "missing");
  assert.throws(() => store.activate(mismatch.version), /gaps/);
  assert.equal(pin(), good.version);
});

test("workflow save rebinds the draft to current sources and rejects corrupted history", async t => {
  const { root, repo, options, store } = fixture(t);
  const { tree } = await onboardProject(options);
  const original = await store.save(tree, options);
  fs.appendFileSync(path.join(repo, "SOP.md"), "\n- 审批");
  await assert.rejects(store.save(tree, options), /changed/);
  const updated = await store.save((await onboardProject(options)).tree, options);
  const diff = store.compare(original.version, updated.version);
  assert.equal(diff.sourcesChanged, true);
  assert.deepEqual(diff.added, ["approval"]);
  const file = path.join(root, fs.readdirSync(root).find(name => name.endsWith(".local.json"))!);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(original.version, "broken"));
  assert.throws(() => store.list(), /Invalid workflow revision/);
});

test("pinning checks the original repository and human policy against the effective work order", async t => {
  const { root, repo, options, store } = fixture(t);
  fs.appendFileSync(path.join(repo, "SOP.md"), "\n- 审批");
  for (const trace of [...options.history, ...options.replay]) {
    trace.events.push({ step: "approval", status: "approved", evidenceRef: "manual-review" });
  }
  const { tree } = await onboardProject(options);
  const manual = { id: "approval", kind: "approval" } as const;
  const automatic = { ...manual, decisionGate: "automatic" };
  const unsafe = await store.save(tree, options, {
    apiVersion: "software-factory/v1", kind: "PipelineConfig", metadata: { id: "ci", name: "CI" },
    executionNodes: [automatic],
  });
  assert.throws(() => store.activate(unsafe.version), /gaps/);
  const saved = await store.save(tree, { ...options, repo: "repo" });
  store.activate(saved.version);
  assert.ok(!JSON.stringify(saved).includes(JSON.stringify(repo)));
  const binding = { registeredRepo: "repo", targetRepo: repo, spec: { executionNodes: [manual] } };
  assert.equal(pinWorkflow(root, "sample", "web", undefined, binding), saved.version);
  for (const executionNodes of [[], [automatic], [{ ...manual, id: "another" }]]) {
    assert.throws(() => pinWorkflow(root, "sample", "web", undefined,
      { ...binding, spec: { executionNodes } }), /node policy/);
  }
  const other = path.join(root, "other");
  fs.mkdirSync(other);
  for (const registeredRepo of [repo, other]) {
    assert.throws(() => pinWorkflow(root, "sample", "web", undefined,
      { ...binding, registeredRepo, targetRepo: other }), /repository mismatch/);
  }
  assert.equal(pinWorkflow(root, "sample", "legacy", undefined,
    { spec: {}, targetRepo: other }), undefined);
});
