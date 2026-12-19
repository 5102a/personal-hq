import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { digest } from "../../software-factory/dist/src/state/actions.js";
import { check, fields, key, type Task } from "./store.ts";

type Check = { criterionId: string; layer: "deterministic" | "holdout"; name: string };
const filename = "master-plan.json";
const limit = 8192;
const envelopeLimit = 128 * 1024;

function planFrom(raw: string) {
  // All allowed values are identifiers or hex. Reject extra/duplicate keys before JSON loses them.
  check(typeof raw === "string" && Buffer.byteLength(raw) <= limit &&
    !raw.includes("\\") && raw.split('"').length === 17, "invalid_plan");
  const value = JSON.parse(raw);
  fields(value, ["projectId", "nodeId", "sourceId", "sourceSha256"]);
  const { sourceSha256 } = value;
  check(typeof sourceSha256 === "string" && /^[a-f0-9]{64}$/.test(sourceSha256));
  return { projectId: key(value.projectId), nodeId: key(value.nodeId), sourceId: key(value.sourceId), sourceSha256 };
}

function readRegular(file: string, max: number) {
  const stat = fs.lstatSync(file);
  check(stat.isFile() && stat.size <= max && !(stat.mode & 0o100), "invalid_file");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fs.fstatSync(fd);
    check(opened.isFile() && opened.ino === stat.ino && opened.dev === stat.dev);
    const bytes = Buffer.alloc(stat.size + 1);
    let n = 0;
    while (n < bytes.length) {
      const count = fs.readSync(fd, bytes, n, bytes.length - n, null);
      if (!count) break;
      n += count;
    }
    check(n === stat.size);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
}

function target(dir: string, runId: string) {
  check(typeof runId === "string" && /^pa-[0-9a-f]{40}$/.test(runId) && fs.lstatSync(dir).isDirectory());
  return path.join(dir, runId + ".json");
}

// Called by the trusted host after SF's localEvidence has checked the run and review proof.
export function publishHandoff(dir: string, detail: { state: any; receipt: any; progress?: any }, checks: Check[]): void {
  const { state, receipt, progress } = detail;
  const { runId, worktreePath } = state;
  const output = target(dir, runId);
  const { workspace, reviewProof } = receipt;
  const receiptDigest = digest(receipt);
  const visual = progress?.visualAcceptance ?? null;
  check(state.status === "passed" && receipt.status === "passed" && receipt.runId === runId &&
    receipt.evidence?.local === "passed" && receipt.review?.approved === true &&
    reviewProof?.status === "approved" && !reviewProof.invalidatedBy &&
    (!progress || progress.receiptDigest === receiptDigest) && (!receipt.visualAcceptance?.required || visual?.cleared) &&
    workspace.worktreePath === worktreePath && path.isAbsolute(worktreePath) && fs.lstatSync(worktreePath).isDirectory() &&
    !workspace.scopeViolations.length && workspace.changedFiles.length === 1 && workspace.changedFiles[0] === filename,
    "invalid_sf_receipt");
  const raw = readRegular(path.join(worktreePath, filename), limit);
  planFrom(raw);
  const data = JSON.stringify({ runId, receiptDigest, raw, checks, visual });
  check(Buffer.byteLength(data) <= envelopeLimit);
  const tmp = path.join(dir, randomUUID() + ".tmp");
  fs.writeFileSync(tmp, data, { flag: "wx", mode: 0o600 });
  try {
    fs.linkSync(tmp, output);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    check(readRegular(output, envelopeLimit) === data, "handoff_conflict");
  } finally {
    fs.unlinkSync(tmp);
  }
}

export function readHandoff(dir: string, sf: Task) {
  const link = sf.delegation;
  check(sf.status === "completed" && !sf.exception && link?.system === "sf", "sf_incomplete");
  const { scope, requirementId, revision, intent } = link;
  const ids = [scope.factoryId, scope.projectId, scope.callerId];
  check(requirementId === "hq-" + digest([...ids, sf.goalId, sf.id]) && Number.isSafeInteger(revision) && revision > 0);
  const runId = "pa-" + digest([...ids, requirementId, revision]).slice(0, 40);
  const serialized = readRegular(target(dir, runId), envelopeLimit);
  const data = JSON.parse(serialized);
  check(JSON.stringify(data) === serialized, "invalid_handoff");
  fields(data, ["runId", "receiptDigest", "raw", "checks", "visual"]);
  const { raw, receiptDigest, checks, visual } = data;
  check(data.runId === runId && typeof receiptDigest === "string" && /^[a-f0-9]{64}$/.test(receiptDigest) &&
    typeof raw === "string" && Array.isArray(checks) && visual !== undefined);
  const plan = planFrom(raw);
  const candidateSha256 = createHash("sha256").update(raw).digest("hex");
  const files = [{ path: filename, digest: candidateSha256, executable: false }];
  check(Array.isArray(intent.acceptance));
  const remaining = new Set(intent.acceptance.map(c => c.criterionId));
  check(remaining.size && remaining.size === intent.acceptance.length &&
    checks.length === remaining.size && sf.evidence.length === remaining.size);
  for (const item of checks) {
    fields(item, ["criterionId", "layer", "name"]);
    check(remaining.delete(item.criterionId) && (item.layer === "deterministic" || item.layer === "holdout") &&
      typeof item.name === "string" && item.name.trim());
    // Mirror SF v0.11 pa/evidence.ts, including object key order and null visual.
    const ref = digest([scope, requirementId, revision, intent, receiptDigest, files, item, visual]);
    const row = sf.evidence.find((e: any) => e.criterionId === item.criterionId) as any;
    check(row?.runId === runId && row.receiptDigest === receiptDigest && row.local?.status === "passed" &&
      row.local.evidenceRef === ref && row.delivery?.status === "unknown" && row.live?.status === "unknown",
      "invalid_evidence");
  }
  return { plan, candidateSha256 };
}
