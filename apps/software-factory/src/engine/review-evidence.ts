import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildReviewPrompt } from "../adapters/prompts.js";
import { parseReviewDecision, ReviewEvidenceError } from "../adapters/review.js";
import type { AdapterRuntimeContext, AgentAdapter, ReviewRequest, SanitizedWorkOrderView } from "../adapters/types.js";
import { digest } from "../state/actions.js";
import type { CheckResult, ResolvedRoleContext, ReviewOutcome, ReviewProof, RunState } from "../types.js";
import { publishOnce, readRounds, sha256 } from "../verifier/evidence.js";
import { getChangedFiles, getWorktreeDiff, type GitExecContext } from "../workspace/git-worktree.js";
import { revisionDiff } from "../workspace/revision.js";
import { matchesAnyGlob, normalizePosixPath } from "../workspace/scope.js";
import { snapshotFile } from "../workspace/snapshot-file.js";

type Reference = NonNullable<ReviewRequest["evidence"]>["references"][number];

function captureFiles(state: RunState, changed: string[], spec: SanitizedWorkOrderView, role: ResolvedRoleContext) {
  const { readDirs, denyDirs } = role.capabilities;
  const requested = spec.intent.contextFiles?.map(file => file.replace(/^\.\//, "")) ?? [];
  const paths = new Set([...changed, ...requested]);
  let bytes = 0;
  return [...paths].sort().map(file => {
    const matches = (dirs: string[]) => matchesAnyGlob(file, dirs) ||
      dirs.some(dir => dir === "." || file.startsWith(normalizePosixPath(dir).replace(/\/$/, "") + "/"));
    if (matches([...spec.scope.forbiddenPaths ?? [], ...denyDirs]) ||
        (readDirs.length && !matches(readDirs))) throw new ReviewEvidenceError("read_denied");
    const data = snapshotFile(state.worktreePath, file);
    if (!data && requested.includes(file)) throw new ReviewEvidenceError("missing_context");
    bytes += Buffer.byteLength(data?.content ?? "");
    if (bytes > 8 * 1024 * 1024) throw new ReviewEvidenceError("incomplete_file");
    return { path: file, source: changed.includes(file) ? "change" : "context", data } as const;
  });
}

export function reviewChange(state: RunState, changed: string[], spec: SanitizedWorkOrderView, role: ResolvedRoleContext) {
  return digest([state.baseSha, captureFiles(state, changed, spec, role)]);
}

function verifiedChecks(dir: string, state: RunState, round: number, ref: string, changeDigest: string) {
  const record = readRounds(dir, state).find(entry => entry.ref === ref);
  const expected = state.lastChecks.map(check => ({ ...check, logPath: check.logPath && path.basename(check.logPath) }));
  if (!record?.complete || record.attempt !== round || record.changeDigest !== changeDigest ||
      digest(record.checks) !== digest(expected) || !record.checks.length) throw new ReviewEvidenceError("stale_checks");
  return record.checks.map((check, index): CheckResult => {
    const { layer, name, passed, exitCode, timedOut, durationMs, privateLog, logPath, logDigest } = check;
    const log = logPath ?? privateLog;
    if (!passed || timedOut || exitCode !== 0 || check.interrupted || check.logUnavailable ||
        (layer !== "scope" && (!log || !logDigest)) ||
        (log && sha256(fs.readFileSync(path.join(dir, privateLog ? "private-checks" : "logs", log))) !== logDigest)) {
      throw new ReviewEvidenceError("stale_checks");
    }
    return { layer, name: layer === "holdout" ? "hidden-" + index : name, passed, exitCode, timedOut, durationMs,
      sanitizedSymptom: "passed" };
  });
}

function decisionFields({ approved, summary, blockers, suggestions }: ReviewOutcome) {
  return { approved, summary, blockers, suggestions };
}

function classify(decision: ReviewOutcome, refs: Reference[], cited: string[]) {
  const text = [decision.summary, ...decision.blockers, ...decision.suggestions].join("\n");
  for (const match of text.matchAll(/\[(E[^\]\n]*)\]/gi)) {
    const ref = refs.find(item => item.id === match[1]);
    if (!ref) return "unknown_reference";
    if (!cited.includes(ref.id)) cited.push(ref.id);
  }
  if (/(?:\/(?:private\/)?(?:tmp|var\/folders)\/|latest_native\b|obs_[\w-]+|\.\.\/)/i.test(text)) return "outside_packet";
  if (decision.approved) return;
  if (decision.blockers.some(blocker => /^PROCESS\s/.test(blocker))) return "process_blocker";
  if (!decision.blockers.length || !decision.blockers.every(blocker => {
    const match = /^CODE \[(E[\w-]+)\]\s+\S/.exec(blocker);
    return match && refs.some(item => item.id === match[1] && ["change", "diff"].includes(item.source));
  })) return "unverified_blocker";
}

export async function reviewWithEvidence(
  state: RunState, factoryId: string, round: number, ref: string | undefined, adapter: AgentAdapter,
  request: Omit<ReviewRequest, "diff" | "checks"> & { role: ResolvedRoleContext }, git: GitExecContext,
) {
  const { runtime, changedFiles, role, specView, providerId } = request;
  const { runDir, traceNodeId: nodeId, traceAttempt: attempt } = runtime;
  if (!attempt || nodeId !== "review-r" + round || !ref) throw new ReviewEvidenceError("missing_binding");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sf-review-")));
  const view = path.join(root, "view");
  const scratch = path.join(root, "scratch");
  const isolation: NonNullable<AdapterRuntimeContext["reviewIsolation"]> = { promptDigest: "" };
  const supplied: Reference[] = [], cited: string[] = [];
  const binding = { factoryId, projectId: state.projectId ?? null, runId: state.runId, nodeId, round, attempt, providerId,
    changeDigest: "", checksDigest: path.basename(ref, ".json").split("-")[1], inputDigest: state.inputDigest, baseSha: state.baseSha, headSha: state.revision?.headSha };
  let decision: ReviewOutcome | undefined;
  let status: ReviewProof["status"] = "unconfirmed";
  let reason: string | undefined;
  const add = (source: Reference["source"], value: unknown, file?: string, checkIndex?: number) => {
    const hash = digest(value);
    const id = "E" + String(supplied.length + 1).padStart(2, "0") + "-" + digest([binding, source, file, checkIndex, hash]).slice(0, 16);
    supplied.push({ id, source, digest: hash, path: file, checkIndex });
  };
  try {
    fs.mkdirSync(view, { mode: 0o700 });
    fs.mkdirSync(scratch, { mode: 0o700 });
    const sources = captureFiles(state, changedFiles, specView, role);
    binding.changeDigest = state.revision?.changeDigest ?? digest([state.baseSha, sources]);
    const check = () => verifiedChecks(runDir, state, round, ref, binding.changeDigest);
    const checks = check();
    const diff = state.revision ? await revisionDiff(state.worktreePath, state.revision, runtime.signal)
      : await getWorktreeDiff(state.worktreePath, Infinity, git, changedFiles);
    if (diff.includes("\ufffd") || Buffer.byteLength(diff) > 8 * 1024 * 1024) throw new ReviewEvidenceError("incomplete_diff");
    add("order", specView);
    add("diff", diff);
    const files: { path: string; content: string }[] = [];
    for (const { path: file, source, data } of sources) {
      add(source, data ?? "deleted", file);
      if (!data) continue;
      files.push({ path: file, content: data.content });
      const dest = path.join(view, file);
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      fs.writeFileSync(dest, data.content, { flag: "wx", mode: 0o400 });
    }
    checks.forEach((result, index) => add("check", result, undefined, index + 1));
    const req: ReviewRequest = { ...request, diff, checks, evidence: { binding, references: supplied, files },
      role: { roleName: role.roleName, capabilities: { toolsAllow: [], toolsDeny: role.capabilities.toolsDeny,
        mcpAllow: [], mcpDeny: role.capabilities.mcpDeny, skills: [], readDirs: [], writeDirs: [], denyDirs: [] } },
      runtime: { ...runtime, worktreePath: view, readOnlyScratch: scratch, reviewIsolation: isolation } };
    isolation.promptDigest = sha256(buildReviewPrompt(req));
    const assertFresh = async () => {
      if ((!state.revision && digest(await getChangedFiles(state.worktreePath, git)) !== digest(changedFiles)) ||
          digest(captureFiles(state, changedFiles, specView, role)) !== digest(sources) ||
          sha256(buildReviewPrompt(req)) !== isolation.promptDigest) throw new ReviewEvidenceError("stale_snapshot");
      for (const file of files) {
        if (snapshotFile(view, file.path)?.content !== file.content) throw new ReviewEvidenceError("stale_snapshot");
      }
      check();
    };
    await assertFresh();
    const result = await adapter.review(req);
    const { approved } = parseReviewDecision(JSON.stringify(decisionFields(result)));
    decision = result;
    if (!approved) state.lastReview = result;
    if (!isolation.dispatched || !isolation.confirmed || isolation.denied) throw new ReviewEvidenceError(isolation.denied ?? "missing_isolation");
    await assertFresh();
    reason = classify(result, supplied, cited);
    if (reason && approved) throw new ReviewEvidenceError(reason);
    status = reason ? "needs_verification" : approved ? "approved" : "code_defect";
    return result;
  } catch (error) {
    reason = isolation.denied ?? (error instanceof ReviewEvidenceError ? error.reason : "unconfirmed");
    if (decision?.approved === false) status = "needs_verification";
    if (isolation.denied) throw new ReviewEvidenceError(isolation.denied);
    throw error;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    const data = JSON.stringify({ binding, supplied: isolation.dispatched ? supplied : [], cited, ...isolation, status, reason,
      decisionDigest: decision && digest(decisionFields(decision)) });
    const hash = sha256(data);
    const proof = `reviews/r${round}-a${attempt}-${hash}.json`;
    publishOnce(path.join(runDir, proof), data);
    state.reviewProof = { ref: proof, digest: hash, round, attempt, status, reason };
  }
}

export function requireReviewProof(dir: string, state: RunState, round: number, decision: ReviewOutcome | null, ref?: string) {
  const proof = state.reviewProof;
  if (!decision || !proof || proof.round !== round || proof.ref !== `reviews/r${round}-a${proof.attempt}-${proof.digest}.json` ||
      !fs.lstatSync(path.join(dir, "reviews"), { throwIfNoEntry: false })?.isDirectory() ||
      !fs.lstatSync(path.join(dir, proof.ref), { throwIfNoEntry: false })?.isFile()) throw new ReviewEvidenceError("missing_proof");
  const data = fs.readFileSync(path.join(dir, proof.ref));
  if (sha256(data) !== proof.digest) throw new ReviewEvidenceError("invalid_proof");
  const record = JSON.parse(data.toString("utf8"));
  const { binding } = record;
  if (!record.dispatched || !record.confirmed || record.denied || record.status !== proof.status || binding.runId !== state.runId ||
      binding.factoryId !== (state.factoryId ?? path.basename(path.dirname(state.configPath))) ||
      binding.projectId !== (state.projectId ?? null) || binding.inputDigest !== state.inputDigest ||
      binding.baseSha !== state.baseSha || binding.headSha !== state.revision?.headSha ||
      (state.revision && binding.changeDigest !== state.revision.changeDigest) ||
      binding.round !== round || binding.nodeId !== "review-r" + round || binding.attempt !== proof.attempt ||
      binding.providerId !== decision.providerId || record.decisionDigest !== digest(decisionFields(decision))) {
    throw new ReviewEvidenceError("invalid_proof");
  }
  if (ref) {
    if (ref !== `checks/r${round}-${binding.checksDigest}.json`) throw new ReviewEvidenceError("stale_checks");
    verifiedChecks(dir, state, round, ref, binding.changeDigest);
  }
  return proof;
}
