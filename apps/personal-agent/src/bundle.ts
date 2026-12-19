import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, lstatSync, mkdirSync, mkdtempSync, readdirSync,
  realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { isDeepStrictEqual } from "node:util";
import { assertCompleted } from "./sf.ts";
import { check, key, type Task } from "./store.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
function digest(s: unknown) {
  check(typeof s === "string" && /^[a-f0-9]{64}$/.test(s), "bundle_digest");
  return s;
}

function evidence(task: Task, goalId: string, system: "acp" | "aap") {
  const link = task.delegation;
  check(task.goalId === goalId && task.status === "completed" && link?.system === system &&
    link.receipt?.status === "completed" && link.receipt.evidence &&
    isDeepStrictEqual(task.evidence, [link.receipt.evidence]), "bundle_evidence");
  return { proof: link.receipt.evidence, taskId: key(task.id), operationId: key(link.operationId) };
}

function directory(path: string) {
  check(lstatSync(path).isDirectory() && realpathSync.native(path) === path, "bundle_directory");
}

type SoftwareHandoff = {
  plan: { projectId: string; nodeId: string; sourceId: string; sourceSha256: string };
  candidateSha256: string;
};

function softwareEvidence(task: Task, goalId: string, master: Record<string, unknown>, handoff: SoftwareHandoff) {
  const link = task.delegation;
  check(task.goalId === goalId && task.status === "completed" && !task.exception && link?.system === "sf" &&
    Number.isSafeInteger(link.revision) && link.revision > 0 && Array.isArray(link.intent.acceptance) &&
    link.intent.acceptance.length === task.evidence.length, "bundle_software");
  const rows = task.evidence as Parameters<typeof assertCompleted>[1];
  assertCompleted(link, rows);
  const { projectId, nodeId, sourceId, sourceSha256 } = handoff.plan;
  const plan = { projectId: key(projectId), nodeId: key(nodeId), sourceId: key(sourceId), sourceSha256: digest(sourceSha256) };
  check(Object.entries(plan).every(([field, value]) => master[field] === value), "bundle_plan");
  const bytes = JSON.stringify(plan, null, 2) + "\n";
  const software = { taskId: key(task.id), requirementId: key(link.requirementId), revision: link.revision,
    runId: key(rows[0]!.runId), receiptDigest: digest(rows[0]!.receiptDigest),
    candidateSha256: digest(handoff.candidateSha256), masterPlanSha256: sha(bytes),
    criteria: rows.map(row => ({ criterionId: key(row.criterionId), evidenceRef: digest(row.local.evidenceRef) })) };
  return { software, bytes };
}

export async function deliverBundle(home: string, goalId: string, completed: Task[], checkAccess: () => void,
  verifyOnly = false, handoff?: SoftwareHandoff) {
  const sf = completed[0]?.delegation?.system === "sf" ? completed[0] : undefined;
  check(Boolean(sf) === Boolean(handoff), "bundle_handoff");
  if (sf) {
    const seen = new Set<string>();
    for (const [i, task] of completed.entries()) {
      check(!seen.has(task.id) && isDeepStrictEqual(task.dependsOn, i ? [completed[i - 1]!.id] : []), "bundle_dependency");
      seen.add(task.id);
    }
  }
  const [first, ...reviews] = sf ? completed.slice(1) : completed;
  check(first && reviews.length && isAbsolute(home), "bundle_input");
  const bundleId = sha(key(goalId));
  const { proof: m, taskId, operationId } = evidence(first, goalId, "acp");
  const engineering = sf && handoff ? softwareEvidence(sf, goalId, m, handoff) : undefined;
  const projectId = key(m.projectId), audioSha256 = digest(m.audioSha256);
  const audioId = key(m.audioId), reportId = key(m.reportId), reportSha256 = digest(m.reportSha256);
  const receipts = reviews.map(task => {
    const { proof, taskId, operationId } = evidence(task, goalId, "aap");
    const { signature, businessResult, commitCount } = proof;
    check(proof.operationId === operationId && commitCount === 1 &&
      typeof signature === "string" && /^[\w-]{86}$/.test(signature) &&
      typeof businessResult === "string" && businessResult.split(/[^a-fA-F0-9]+/).includes(audioSha256), "bundle_acceptance");
    return { taskId, operationId, receiptId: key(proof.receiptId), signature, commitCount,
      businessResultSha256: sha(businessResult) };
  });
  const manifest = JSON.stringify({ schema: "pa-delivery-v1", bundleId, goalId, taskId, operationId,
    projectId, jobId: key(m.jobId), runId: key(m.runId), sourceSha256: digest(m.sourceSha256),
    audioId, audioSha256, reportId, reportSha256, receipts, software: engineering?.software }, null, 2) + "\n";
  const manifestSha256 = sha(manifest);
  const files = [
    { name: "master.wav", hash: audioSha256, limit: 256 * 1024 * 1024, id: audioId, type: "audio" },
    { name: "measurement.json", hash: reportSha256, limit: 1024 * 1024, id: reportId, type: "structured-data" },
    { name: "manifest.json", hash: manifestSha256, limit: Buffer.byteLength(manifest) },
  ];
  if (engineering) files.push({ name: "master-plan.json", hash: engineering.software.masterPlanSha256,
    limit: Buffer.byteLength(engineering.bytes) });
  check(lstatSync(resolve(home)).isDirectory(), "bundle_home");
  const root = join(realpathSync.native(resolve(home)), "deliveries"), dest = join(root, bundleId);
  checkAccess();
  if (!verifyOnly && !lstatSync(root, { throwIfNoEntry: false })) mkdirSync(root, { recursive: true, mode: 0o700 });
  directory(root);

  // Replay is offline and read-only. Any conflicting package stays intact.
  async function verify(dir: string) {
    directory(root);
    directory(dir);
    check(readdirSync(dir).length === files.length, "bundle_contents");
    for (const { name, limit, hash } of files) {
      const path = join(dir, name), stat = lstatSync(path);
      check(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= limit &&
        realpathSync.native(path) === path, "bundle_file");
      const hasher = createHash("sha256");
      for await (const chunk of createReadStream(path)) hasher.update(chunk);
      check(hasher.digest("hex") === hash, "bundle_conflict");
    }
    return { bundleId, manifestSha256 };
  }
  const exists = () => lstatSync(dest, { throwIfNoEntry: false });
  if (verifyOnly || exists()) return verify(dest);

  const base = process.env.PA_ACP_URL;
  check(base && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(base) && new URL(base).origin === base, "acp_url");
  async function get(route: string) {
    const response = await fetch(base + route, { redirect: "error", signal: AbortSignal.timeout(15000) });
    check(response.ok, "acp_download");
    return response;
  }
  const health = await (await get("/healthz")).json();
  check(health.ok === true && health.service === "acp-runtime" &&
    (health.instance_role === "test" || health.instance_role === "isolated"), "acp_role");
  directory(root);
  const stage = mkdtempSync(join(root, ".pending-"));
  let published = false;
  try {
    for (const { id, type, name, hash, limit } of files) {
      if (!id) continue;
      const info = await (await get("/materials-v2/" + id)).json();
      check(info.material_id === id && info.project_id === projectId && info.type_id === type &&
        info.sha256 === hash && Number.isSafeInteger(info.size_bytes) && info.size_bytes > 0 &&
        info.size_bytes <= limit, "acp_material");
      const { body } = await get("/materials/" + id + "/download");
      check(body, "acp_download");
      directory(root);
      directory(stage);
      await pipeline(async function* () {
        let size = 0;
        for await (const chunk of body) {
          size += chunk.length;
          check(size <= info.size_bytes, "acp_size");
          yield chunk;
        }
        check(size === info.size_bytes, "acp_size");
      }, createWriteStream(join(stage, name), { flags: "wx", mode: 0o600 }));
    }
    directory(root);
    directory(stage);
    writeFileSync(join(stage, "manifest.json"), manifest, { flag: "wx", mode: 0o600 });
    if (engineering) writeFileSync(join(stage, "master-plan.json"), engineering.bytes, { flag: "wx", mode: 0o600 });
    const result = await verify(stage);
    checkAccess();
    directory(root);
    directory(stage);
    if (exists()) return await verify(dest);
    try {
      renameSync(stage, dest);
      published = true;
    } catch (error) {
      if (exists()) return await verify(dest);
      throw error;
    }
    return result;
  } finally {
    if (!published) {
      directory(root);
      directory(stage);
      rmSync(stage, { recursive: true, maxRetries: 3 });
    }
  }
}
