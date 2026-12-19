import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { traceReceipt } from "../src/trace/runtime.js";
import { digest } from "../src/state/actions.js";
import { saveCheckLog, saveRound, sha256, publishOnce } from "../src/verifier/evidence.js";
import { snapshotFile } from "../src/workspace/snapshot-file.js";
import { localEvidence } from "../src/pa/evidence.js";

function fixture(root: string, context?: string) {
  const repo = path.join(root, "repo"), worktreePath = path.join(root, "tree"), dir = path.join(root, "run");
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=t@example.invalid",
    "-c", "core.hooksPath=NUL", ...args], { cwd: repo, windowsHide: true, timeout: 10000, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-b", "main");
  if (context !== undefined) {
    git("config", "core.autocrlf", "false");
    fs.writeFileSync(path.join(repo, "input.txt"), "base\n");
    git("add", "input.txt");
  }
  git("commit", "--allow-empty", "-m", "base");
  git("worktree", "add", "-b", "work", worktreePath);
  const baseSha = git("rev-parse", "HEAD");
  const file = path.join(worktreePath, "result.txt");
  fs.writeFileSync(file, "done");
  const scope = { factoryId: "f", projectId: "p", callerId: "caller" };
  const binding = { scope, requirementId: "pa-1", revision: 1, sfRequirementId: "sf-1", specId: "spec", runId: "run",
    repo, intent: { goal: "check", constraints: [], acceptance: [{ criterionId: "a", text: "pass" }], deliveryTarget: { level: "local" } },
    checks: [{ criterionId: "a", layer: "deterministic" as const, name: "check" }] };
  const log = saveCheckLog(path.join(dir, "logs"), 1, 1, "deterministic",
    { exitCode: 0, timedOut: false, stdout: "done", stderr: "" } as any);
  assert.ok("logPath" in log);
  const checks = [{ layer: "deterministic", name: "check", exitCode: 0, passed: true, timedOut: false,
    durationMs: 1, sanitizedSymptom: "passed", ...log }] as const;
  const source = { path: "result.txt", source: "change", data: snapshotFile(worktreePath, "result.txt") };
  const sources = [source];
  if (context !== undefined) {
    fs.writeFileSync(path.join(worktreePath, "input.txt"), context);
    sources.unshift({ path: "input.txt", source: "context", data: snapshotFile(worktreePath, "input.txt") });
  }
  const changeDigest = digest([baseSha, sources]);
  const verificationRef = saveRound(dir, "run", 1, [...checks], true, changeDigest);
  const decision = { approved: true, summary: "ok", blockers: [], suggestions: [] };
  const review = { ...decision, providerId: "reviewer" };
  const record = JSON.stringify({
    binding: { factoryId: "f", projectId: "p", runId: "run", baseSha, nodeId: "review-r1", round: 1, attempt: 1,
      inputDigest: digest("input"), providerId: "reviewer", changeDigest, checksDigest: path.basename(verificationRef, ".json").split("-")[1] },
    supplied: sources.map(item => ({ path: item.path, source: item.source, digest: digest(item.data) })),
    status: "approved", dispatched: true, confirmed: true, decisionDigest: digest(decision),
  });
  const reviewProof = { ref: "reviews/r1-a1-" + sha256(record) + ".json", digest: sha256(record), round: 1, attempt: 1, status: "approved" };
  publishOnce(path.join(dir, reviewProof.ref), record);
  const ids = { factoryId: "f", projectId: "p", runId: "run", specId: "spec", requirementId: "sf-1", status: "passed" };
  const workspace = { targetRepo: repo, baseBranch: "main", worktreeBranch: "work", worktreePath, commitSha: null };
  const state = { ...ids, ...workspace, apiVersion: "software-factory/v1", kind: "RunState", repairRound: 0,
    baseSha, lastReview: review, reviewProof, lastChecks: checks, inputDigest: digest("input"), currentStage: "gate",
    nodes: [{ nodeId: "verify-r1", status: "passed", verificationRef }, { nodeId: "review-r1", status: "passed" }, { nodeId: "gate", status: "passed" }] };
  const receipt = { ...ids, apiVersion: "software-factory/v1", kind: "RunReceipt", checks, review, reviewProof, repairRounds: 0,
    finishedAt: new Date().toISOString(), workspace: { ...workspace, changedFiles: ["result.txt"], scopeViolations: [] },
    evidence: { local: "passed", delivery: "unknown", live: "unknown" } };
  const detail: any = { summary: { ...ids, sessionId: "run" }, state, receipt, progress: { receiptDigest: digest(receipt) } };
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state));
  fs.writeFileSync(path.join(dir, "receipt.json"), JSON.stringify(receipt));
  traceReceipt(dir, detail.receipt);
  return { detail, binding, dir, file, log: log.logPath! };
}

test("PA local evidence requires matching review, named checks, trace and unchanged file bytes", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pa-proof-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { detail, binding, dir, file, log } = fixture(root);
  const verify = () => localEvidence(detail, binding, dir);
  const rows = await verify();
  assert.ok(rows[0]);
  assert.equal(rows[0].receiptDigest, digest(detail.receipt));
  assert.equal(rows[0].local.status, "passed");
  assert.equal(rows[0].live.status, "unknown");
  assert.equal(rows[0].delivery.status, "unknown");
  assert.match(rows[0].local.evidenceRef, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(rows).includes("result.txt"));
  await assert.rejects(localEvidence(detail, { ...binding, specId: "different" }, dir));
  await assert.rejects(localEvidence(detail, { ...binding, checks: [] }, dir));
  await assert.rejects(localEvidence(detail, { ...binding, checks: [{ ...binding.checks[0]!, name: "other" }] }, dir));
  const changedRevision = await localEvidence(detail, { ...binding, revision: 2 }, dir);
  assert.notEqual(changedRevision[0]!.local.evidenceRef, rows[0].local.evidenceRef);
  await assert.rejects(localEvidence({ ...detail, evidenceStale: true }, binding, dir));
  const proof = path.join(dir, detail.receipt.reviewProof.ref);
  const review = fs.readFileSync(proof);
  fs.writeFileSync(proof, "{}");
  await assert.rejects(verify());
  fs.writeFileSync(proof, review);
  const original = fs.readFileSync(log);
  fs.writeFileSync(log, Buffer.alloc(original.length));
  await assert.rejects(verify());
  fs.writeFileSync(log, original);
  fs.writeFileSync(file, "gone");
  await assert.rejects(verify());
  fs.writeFileSync(file, "done");
  assert.deepEqual(await verify(), rows);
  detail.state.visualPolicy = { required: true, states: ["default"] };
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(detail.state));
  await assert.rejects(verify());
  delete detail.state.visualPolicy;
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(detail.state));
  detail.receipt.finishedAt = "2001-01-01T00:00:00.000Z";
  detail.progress.receiptDigest = digest(detail.receipt);
  fs.writeFileSync(path.join(dir, "receipt.json"), JSON.stringify(detail.receipt));
  await assert.rejects(verify());
});

test("PA binds reviewed CRLF context to the original LF blob and exact reviewed bytes", async t => {
  for (const content of ["base\r\n", "edit\r\n"]) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pa-context-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const { detail, binding, dir } = fixture(root, content);
    const verify = () => localEvidence(detail, binding, dir);
    if (content === "base\r\n") {
      assert.equal((await verify())[0]?.local.status, "passed");
      fs.writeFileSync(path.join(detail.state.worktreePath, "input.txt"), "base\n");
    }
    await assert.rejects(verify());
  }
});
