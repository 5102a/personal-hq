import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { candidateFiles } from "../delivery/candidate.js";
import { initialVisual } from "../delivery/visual.js";
import { loadRunState } from "../engine/gate.js";
import { requireReviewProof } from "../engine/review-evidence.js";
import { digest } from "../state/actions.js";
import { runProgress } from "../state/progress.js";
import { readTrace } from "../trace/store.js";
import type { SessionDetail, RunReceipt } from "../types.js";
import { snapshotFile } from "../workspace/snapshot-file.js";
import type { PaScope } from "./protocol.js";

export interface PaEvidenceBinding {
  scope: PaScope;
  requirementId: string;
  revision: number;
  sfRequirementId: string;
  specId: string;
  runId: string;
  intent: any;
  checks: { criterionId: string; layer: "deterministic" | "holdout"; name: string }[];
  repo: string;
}

function requireEvidence(ok: unknown): asserts ok {
  if (!ok) throw Error("Invalid PA local evidence");
}

// Only retained, uncommitted linked worktrees are supported. Check both Git
// pointers before trusting a path from the run state.
function verifyTree(repo: string, tree: string) {
  const pointer = path.join(tree, ".git");
  requireEvidence(fs.lstatSync(pointer).isFile());
  const link = fs.readFileSync(pointer, "utf8").trim();
  requireEvidence(link.startsWith("gitdir: "));
  const admin = fs.realpathSync.native(path.resolve(tree, link.slice(8)));
  requireEvidence(path.dirname(admin) === fs.realpathSync.native(path.join(repo, ".git", "worktrees")));
  const back = fs.readFileSync(path.join(admin, "gitdir"), "utf8").trim();
  requireEvidence(fs.realpathSync.native(path.resolve(admin, back)) === fs.realpathSync.native(pointer));
}

function verify(detail: SessionDetail, binding: PaEvidenceBinding, dir: string) {
  const { summary } = detail;
  const { scope, runId, specId, sfRequirementId, revision, intent, checks } = binding;
  requireEvidence(!detail.evidenceStale && !detail.staleChecks?.length && !summary.live &&
    Number.isSafeInteger(revision) && revision > 0 && binding.requirementId && scope.callerId &&
    summary.sessionId === runId && path.basename(dir) === runId && fs.lstatSync(dir).isDirectory() &&
    fs.lstatSync(path.join(dir, "receipt.json")).isFile() && fs.lstatSync(path.join(dir, "state.json")).isFile());
  const state = loadRunState(dir);
  const receipt: RunReceipt = JSON.parse(fs.readFileSync(path.join(dir, "receipt.json"), "utf8"));
  const receiptDigest = digest(receipt);
  requireEvidence(state.kind === "RunState" && receipt.kind === "RunReceipt" && state.runId === runId &&
    detail.state.runId === runId && receipt.runId === runId && detail.receipt && digest(detail.receipt) === receiptDigest &&
    detail.progress?.receiptDigest === receiptDigest && receipt.evidence?.local === "passed" &&
    [state, detail.state, summary, receipt].every(item => item.factoryId === scope.factoryId &&
      item.projectId === scope.projectId && item.specId === specId && item.requirementId === sfRequirementId &&
      item.status === "passed"));
  const { coverage, events } = readTrace(dir);
  const root = events.findLast(e => e.spanId === "run" && e.kind === "run");
  const artifact = events.findLast(e => e.type === "receipt.written");
  requireEvidence(coverage.complete && root?.source === "engine" && root.type === "run.passed" &&
    root.status === "passed" && root.local === "passed" && root.evidenceRefs?.includes("receipt:" + receiptDigest) &&
    artifact?.source === "engine" && artifact.outputDigest === receiptDigest && artifact.seq < root.seq);

  const { workspace } = receipt;
  const { changedFiles } = workspace;
  requireEvidence(!workspace.scopeViolations.length && changedFiles.length && !receipt.revision &&
    workspace.commitSha === null && fs.realpathSync.native(workspace.targetRepo) === fs.realpathSync.native(binding.repo) &&
    receipt.review?.approved === true && receipt.reviewProof?.status === "approved" && !receipt.reviewProof.invalidatedBy);
  for (const current of [state, detail.state]) {
    requireEvidence(!current.revision && current.currentStage === "gate" && current.baseSha &&
      current.inputDigest && current.commitSha === null && current.targetRepo === workspace.targetRepo &&
      current.worktreePath === workspace.worktreePath && current.worktreeBranch === workspace.worktreeBranch &&
      current.baseBranch === workspace.baseBranch && current.repairRound === receipt.repairRounds &&
      same(current.lastReview, receipt.review) && same(current.reviewProof, receipt.reviewProof) &&
      same(current.lastChecks, receipt.checks) && current.baseSha === state.baseSha &&
      current.inputDigest === state.inputDigest && same(current.nodes, state.nodes) && same(current.visualPolicy, state.visualPolicy));
  }
  const visual = runProgress(dir, state, receipt).visualAcceptance;
  requireEvidence(same(initialVisual(state, changedFiles), receipt.visualAcceptance) &&
    same(visual, detail.progress.visualAcceptance) && (!receipt.visualAcceptance?.required || visual?.cleared));

  const round = state.repairRound + 1;
  const node = (id: string) => state.nodes?.find(n => n.nodeId === id);
  const verifier = node("verify-r" + round);
  requireEvidence(verifier?.status === "passed" && verifier.verificationRef && node("gate")?.status === "passed" &&
    ["passed", "degraded_passed"].includes(node("review-r" + round)?.status ?? ""));
  // This also verifies the manifest and actual bytes of every public and private log.
  const proof = requireReviewProof(dir, state, round, receipt.review, verifier.verificationRef);
  const review = JSON.parse(fs.readFileSync(path.join(dir, proof.ref), "utf8"));
  verifyTree(binding.repo, state.worktreePath);
  const reviewedInputs = new Map<string, string>();
  const pending = new Set(changedFiles);
  const sources = [];
  for (const item of review.supplied) {
    if (item.source !== "change" && item.source !== "context") continue;
    const data = snapshotFile(state.worktreePath, item.path);
    requireEvidence(item.digest === digest(data ?? "deleted") &&
      (item.source === "change" ? pending.delete(item.path) : !!data));
    if (item.source === "context" && data && !data.executable) reviewedInputs.set(item.path, data.content);
    sources.push({ path: item.path, source: item.source, data });
  }
  requireEvidence(!pending.size && digest([state.baseSha, sources]) === review.binding.changeDigest);

  const files = candidateFiles(state.worktreePath, changedFiles, state.baseSha!, reviewedInputs);

  const remaining = new Set(intent.acceptance.map((a: any) => a.criterionId));
  requireEvidence(remaining.size && remaining.size === intent.acceptance.length && checks.length === remaining.size);
  const rows = checks.map(check => {
    const { criterionId, layer, name } = check;
    requireEvidence(remaining.delete(criterionId) && (layer === "deterministic" || layer === "holdout") && name.trim());
    const matches = receipt.checks.filter(c => c.layer === layer && c.name === name);
    requireEvidence(matches.length === 1 && matches[0]?.passed === true && matches[0].logDigest &&
      matches[0].exitCode === 0 && matches[0].timedOut === false && !matches[0].blockedBy?.length);
    const evidenceRef = digest([scope, binding.requirementId, revision, intent, receiptDigest, files, check, visual]);
    return { criterionId, runId, receiptDigest, local: { status: "passed", evidenceRef },
      delivery: { status: "unknown" }, live: { status: "unknown" } };
  });
  return rows;
}

export async function localEvidence(detail: SessionDetail, binding: PaEvidenceBinding, runDir: string) {
  try {
    return verify(detail, binding, runDir);
  } catch {
    throw Error("Invalid PA local evidence");
  }
}
