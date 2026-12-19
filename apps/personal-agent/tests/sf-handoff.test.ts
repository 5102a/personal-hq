import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { digest } from "../../software-factory/dist/src/state/actions.js";
import { publishHandoff, readHandoff } from "../src/sf-handoff.ts";
import type { Task } from "../src/store.ts";

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-plan-"));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const scope = { factoryId: "f", projectId: "p", callerId: "pa" };
  const requirementId = "hq-" + digest(["f", "p", "pa", "goal", "task"]);
  const runId = "pa-" + digest(["f", "p", "pa", requirementId, 1]).slice(0, 40);
  const checks = ["a", "b"].map(criterionId => ({ criterionId, layer: "deterministic" as const, name: criterionId }));
  const intent = { deliveryTarget: { level: "local" }, acceptance: checks.map(({ criterionId }) => ({ criterionId })) };
  const plan = { projectId: "p", nodeId: "master", sourceId: "audio", sourceSha256: "a".repeat(64) };
  const raw = JSON.stringify(plan, null, 2) + "\r\n";
  const file = path.join(dir, "master-plan.json");
  fs.writeFileSync(file, raw);
  const candidateSha256 = createHash("sha256").update(raw).digest("hex");
  const files = [{ path: "master-plan.json", digest: candidateSha256, executable: false }];
  const state = { worktreePath: dir, status: "passed", runId };
  const receipt = { runId, status: "passed", evidence: { local: "passed" },
    workspace: { changedFiles: ["master-plan.json"], worktreePath: dir, scopeViolations: [] },
    review: { approved: true }, reviewProof: { status: "approved" } };
  const receiptDigest = digest(receipt);
  const visual = { required: false, cleared: true };
  const detail = { state, receipt, progress: { receiptDigest, visualAcceptance: visual } };
  const evidence = checks.map(check => ({ criterionId: check.criterionId, runId, receiptDigest,
    local: { status: "passed", evidenceRef: digest([scope, requirementId, 1, intent, receiptDigest, files, check, visual]) },
    live: { status: "unknown" }, delivery: { status: "unknown" } }));
  const task: Task = { id: "task", goalId: "goal", title: "test", owner: "sf", dependsOn: [], version: 1,
    status: "completed", delegation: { system: "sf", scope, requirementId, revision: 1, intent,
      idempotencyKey: requirementId }, evidence };
  return { dir, task, file, raw, plan, candidateSha256, evidence, detail, checks,
    output: path.join(dir, runId + ".json"), publish: () => publishHandoff(dir, detail, checks) };
}

test("SF handoff binds original bytes, every check and the completed PA task", t => {
  const { publish, task, dir, plan, candidateSha256, evidence, output } = fixture(t);
  publish();
  publish();
  assert.deepEqual(readHandoff(dir, task), { plan, candidateSha256 });
  for (const change of [{ id: "other" }, { status: "running" }, { evidence: evidence.slice(1) },
    { evidence: [evidence[0], evidence[0]] }, { delegation: { ...task.delegation!, revision: 2 } }]) {
    assert.throws(() => readHandoff(dir, { ...task, ...change }));
  }
  const original = fs.readFileSync(output, "utf8");
  fs.writeFileSync(output, original + " ");
  assert.throws(() => readHandoff(dir, task));
  for (const tamper of [{ visual: null }, { checks: [] }, { raw: JSON.stringify(plan) }, { receiptDigest: "b".repeat(64) }]) {
    fs.writeFileSync(output, JSON.stringify({ ...JSON.parse(original), ...tamper }));
    assert.throws(() => readHandoff(dir, task));
    assert.throws(publish);
  }
  fs.writeFileSync(output, original);
  const forged = structuredClone(task);
  assert.ok(forged.delegation?.system === "sf");
  forged.delegation.intent.goal = "another goal";
  assert.throws(() => readHandoff(dir, forged));
  evidence[1]!.local.evidenceRef = "c".repeat(64);
  assert.throws(() => readHandoff(dir, task));
});

test("only one reviewed regular, bounded data file may be exported", t => {
  const { publish, file, raw, detail, output } = fixture(t);
  for (const bad of [raw + " ".repeat(8192), raw.replace("{", '{"token":"fake",'),
    raw.replace("{", '{"sourceId":"other",'), raw.replace("audio", "../audio"), "export default {}"]) {
    fs.writeFileSync(file, bad);
    assert.throws(publish);
  }
  fs.writeFileSync(file, raw);
  detail.receipt.workspace.changedFiles.push("other");
  assert.throws(publish);
  detail.receipt.workspace.changedFiles.pop();
  detail.receipt.review.approved = false;
  assert.throws(publish);
  detail.receipt.review.approved = true;
  detail.state.runId = detail.receipt.runId = "../escape";
  assert.throws(publish);
  assert.equal(fs.existsSync(output), false);
});
