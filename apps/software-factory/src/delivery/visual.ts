import { createHash } from "node:crypto";
import { crc32, inflateSync } from "node:zlib";
import type { ExecutionNode, RunProgress, RunReceipt, RunState } from "../types.js";
import { digest } from "../state/actions.js";

export interface VisualOrder {
  required: true;
  states?: string[];
}

interface Binding {
  runId: string;
  requirementId: string;
  receiptDigest: string;
}

export interface VisualCapture {
  state: string;
  navigationId: string;
  entryUrl: string;
  tenantId: string;
  profileId: string;
  viewport: { width: number; height: number };
  capturedAt: string;
  screenshotRef: string;
  screenshotSha256: string;
  uxRef: string;
  comparison: "real-pass" | "real-fail" | "mock-pending";
  comparisonRef: string;
}

export interface VisualEvidence extends Binding {
  source: "readback";
  scmCommit: string;
  deploymentStatus: "success";
  mrSha: string;
  scmVersion: string;
  deploymentId: number;
  channelId: number;
  feEnv: string;
  backendLane: string;
  deployedAt: string;
  scmRef: string;
  deploymentRef: string;
  pageRef: string;
  resourceHashes: Record<string, string>;
  captures: VisualCapture[];
  blockers: string[];
  missing?: "login" | "tenant" | "data" | "capture";
}

export interface VisualDecision extends Binding {
  evidenceDigest: string;
  source: "human";
  role: "owner" | "qa";
  actorId: string;
  decidedAt: string;
  basisRef: string;
  decision: "approved" | "change-requested" | "waived";
}

/** Only a trusted local host may supply these independent platform, browser and human readbacks. */
export interface VisualHost {
  readDeployment(request: Binding): Promise<VisualEvidence | undefined>;
  readScreenshot(ref: string): Promise<{
    source: "browser";
    data: "real" | "mock";
    runId: string;
    deploymentId: number;
    actualCanary: number;
    feEnv: string;
    backendLane: string;
    loadedVersion: string;
    resourceHashes: Record<string, string>;
    captureDigest: string;
    bytes: Uint8Array;
  } | undefined>;
  readHumanDecision?(request: Binding & { evidenceDigest: string }): Promise<VisualDecision | undefined>;
}

export interface VisualAcceptance {
  required: boolean;
  states: string[];
  basis: string[];
  status: "waiting_human" | "blocked" | "approved" | "waived" | "exempt";
  reason: string;
  cleared: boolean;
  realE2E: boolean;
  evidenceDigest?: string;
  evidence?: VisualEvidence;
  decision?: VisualDecision;
}

export interface VisualRecord {
  upstream: string;
  evidenceDigest: string;
  recordedAt: string;
  evidence?: VisualEvidence;
  decision?: VisualDecision;
  error?: string;
}

const id = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(v);
const hash = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const positive = (v: number) => Number.isSafeInteger(v) && v > 0;
const time = (v: string) => typeof v === "string" && /^\d{4}-\d\d-\d\dT.*(Z|[+-]\d\d:\d\d)$/.test(v) ? Date.parse(v) : NaN;
function only(o: object, keys: string) {
  const allowed = keys.split(" ");
  return Object.keys(o).every(k => allowed.includes(k));
}

export function validVisualOrder(value: unknown): value is VisualOrder {
  if (!value || typeof value !== "object" || !only(value, "required states")) return false;
  const { required, states } = value as VisualOrder;
  return required === true && (states === undefined || (Array.isArray(states) && states.length > 0 &&
    states.length <= 128 && states.every(id) && new Set(states).size === states.length));
}

// Only known non-page paths qualify for automatic exemption. Ambiguous changes need review.
function nonPage(file: string) {
  const p = file.replaceAll("\\", "/").toLowerCase();
  if (/(^|\/)([^/]*-web|web|frontend|client|pages?|views?|components?|ui|screens?|styles?|templates?|public|assets|ios|android)(\/|$)/.test(p) ||
      /\.(tsx|jsx|vue|svelte|html?|css|scss|less|svg|png|jpe?g|webp|swift|dart|kt|xml)$/.test(p)) return false;
  return /\.(md|txt|go|sql|proto|rs|java|py)$/.test(p) ||
    /(^|\/)(server|backend|services?|api|migrations?|docs)(\/|$)/.test(p);
}

export function initialVisual(state: RunState, files: string[]): VisualAcceptance | undefined {
  if (!state.visualPolicy) return;
  const explicit = state.visualPolicy.required;
  const candidates = files.filter(file => !nonPage(file));
  const required = explicit || candidates.length > 0 || !files.length;
  const local = state.status === "passed";
  return {
    required, states: state.visualPolicy.states,
    basis: explicit ? ["order:visualAcceptance.required"] : !files.length ? ["no_verified_diff"] : required ? candidates : files,
    status: !local ? "blocked" : required ? "waiting_human" : "exempt",
    reason: !local ? "local_gate" : required ? "deployment_and_screenshots" : "non_page_paths_only",
    cleared: local && !required, realE2E: false,
  };
}

export function finalVisualNode(node: ExecutionNode) {
  return node.kind === "delivery" || (node.kind === "pipeline" && (node.live === true || node.id === "mr-review"));
}

function visualInputs(receipt: RunReceipt) {
  const chain = receipt.executionNodes?.filter(node => node.kind === "pipeline") ?? [];
  const end = chain.findIndex(finalVisualNode);
  return end < 0 ? chain : chain.slice(0, end);
}

function upstream(receipt: RunReceipt, progress: RunProgress) {
  const ids = new Set(visualInputs(receipt).map(n => n.id));
  return digest(progress.observations.filter(o => o.event.receiptDigest === progress.receiptDigest && ids.has(o.event.nodeId)));
}

// Require a decodable, non-interlaced RGB(A) PNG. Provenance comes from the browser host, not the file format.
function screenshot(bytes: Uint8Array, capture: VisualCapture) {
  if (!(bytes instanceof Uint8Array) || bytes.length > 32_000_000 ||
      createHash("sha256").update(bytes).digest("hex") !== capture.screenshotSha256) return false;
  const png = Buffer.from(bytes);
  if (png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" || png.readUInt32BE(8) !== 13 ||
      png.toString("ascii", 12, 16) !== "IHDR" || png[24] !== 8 || ![2, 6].includes(png[25]!) ||
      png[26] || png[27] || png[28]) return false;
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  if (width < capture.viewport.width || height < capture.viewport.height || width * height > 24_000_000) return false;
  const blocks: Buffer[] = [];
  for (let pos = 8; pos + 12 <= png.length;) {
    const end = pos + 8 + png.readUInt32BE(pos);
    if (end + 4 > png.length || crc32(png.subarray(pos + 4, end)) !== png.readUInt32BE(end)) return false;
    const name = png.toString("ascii", pos + 4, pos + 8);
    if (name === "IDAT") blocks.push(png.subarray(pos + 8, end));
    if (name === "IEND") {
      if (end !== pos + 8 || end + 4 !== png.length) return false;
      const size = height * (1 + width * (png[25] === 6 ? 4 : 3));
      return inflateSync(Buffer.concat(blocks), { maxOutputLength: size }).length === size;
    }
    pos = end + 4;
  }
  return false;
}

function bound(value: Binding, request: Binding) {
  return value.runId === request.runId && value.requirementId === request.requirementId &&
    value.receiptDigest === request.receiptDigest;
}

function validTarget(e: VisualEvidence, request: Binding, receipt: RunReceipt, progress: RunProgress) {
  if (e.source !== "readback" || e.deploymentStatus !== "success" ||
      !bound(e, request) || !only(e, "source scmCommit deploymentStatus runId requirementId receiptDigest mrSha scmVersion deploymentId channelId feEnv backendLane deployedAt scmRef deploymentRef pageRef resourceHashes captures blockers missing") ||
      e.scmCommit !== e.mrSha || typeof e.mrSha !== "string" || !/^[a-f0-9]{40}$/.test(e.mrSha) ||
      (receipt.workspace.commitSha && receipt.workspace.commitSha !== e.mrSha) ||
      ![e.scmVersion, e.feEnv, e.backendLane, e.scmRef, e.deploymentRef, e.pageRef].every(id) ||
      !positive(e.channelId) || !positive(e.deploymentId) ||
      !(time(e.deployedAt) >= time(receipt.startedAt) && time(e.deployedAt) <= Date.now()) ||
      !hash(e.resourceHashes.main) || !Object.entries(e.resourceHashes).every(([k,v]) => id(k) && hash(v)) ||
      !Array.isArray(e.captures) || e.captures.length > 128 || !Array.isArray(e.blockers) || !e.blockers.every(id) ||
      (e.missing !== undefined && !["login","tenant","data","capture"].includes(e.missing))) return false;
  const refs: Record<string, string> = { "scm-artifact": e.scmRef, "goofy-deployment": e.deploymentRef, "page-resources": e.pageRef };
  return visualInputs(receipt).every(node => {
    const current = progress.pipeline?.find(row => row.nodeId === node.id);
    if (current?.status !== "succeeded") return false;
    return !Object.hasOwn(refs, node.id) || (current.evidenceRef === refs[node.id] &&
      (node.version === e.mrSha || node.version === e.scmVersion));
  });
}

export function visualCaptureDigest(capture: VisualCapture): string {
  return digest(capture);
}

async function validCapture(c: VisualCapture, e: VisualEvidence, host: VisualHost) {
  if (!only(c, "state navigationId entryUrl tenantId profileId viewport capturedAt screenshotRef screenshotSha256 uxRef comparison comparisonRef") ||
      ![c.state, c.navigationId, c.tenantId, c.profileId, c.screenshotRef, c.uxRef, c.comparisonRef].every(id) ||
      !only(c.viewport, "width height") || !positive(c.viewport.width) || !positive(c.viewport.height) ||
      !hash(c.screenshotSha256) || !(time(c.capturedAt) >= time(e.deployedAt) && time(c.capturedAt) <= Date.now()) ||
      !["real-pass", "real-fail", "mock-pending"].includes(c.comparison)) return false;
  const url = new URL(c.entryUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || c.entryUrl.includes("@") ||
      url.origin + url.pathname !== c.entryUrl) return false;
  const a = await host.readScreenshot(c.screenshotRef);
  return a?.source === "browser" &&
    only(a, "source data runId deploymentId actualCanary feEnv backendLane loadedVersion resourceHashes captureDigest bytes") &&
    a.data === (c.comparison === "mock-pending" ? "mock" : "real") &&
    a.runId === e.runId && a.deploymentId === e.deploymentId && a.actualCanary === e.channelId &&
    a.feEnv === e.feEnv && a.backendLane === e.backendLane && a.loadedVersion === e.scmVersion &&
    a.captureDigest === visualCaptureDigest(c) && Object.keys(a.resourceHashes).length === Object.keys(e.resourceHashes).length &&
    Object.entries(e.resourceHashes).every(([key, value]) => a.resourceHashes[key] === value) && screenshot(a.bytes, c);
}

function verdict(e: VisualEvidence, states: string[]) {
  if (e.blockers.length || e.captures.some(c => c.comparison === "real-fail")) return "unresolved_blocker";
  if (e.missing) return e.missing;
  if (e.captures.some(c => c.comparison === "mock-pending")) return "mock_pending";
  if (states.some(s => !e.captures.some(c => c.state === s))) return "missing_state";
  return "human_confirmation";
}

export function visualProgress(receipt: RunReceipt, progress: RunProgress, row?: VisualRecord): VisualAcceptance | undefined {
  const base = receipt.visualAcceptance;
  if (!base?.required || !row || receipt.status !== "passed") return base;
  const { evidence, evidenceDigest, decision } = row;
  if (row.error) return { ...base, reason: row.error };
  const binding = { runId: receipt.runId, requirementId: receipt.requirementId!, receiptDigest: progress.receiptDigest! };
  if (row.upstream !== upstream(receipt, progress) || !evidence || !validTarget(evidence, binding, receipt, progress) ||
      evidenceDigest !== digest([binding, row.upstream, row.recordedAt, evidence])) {
    return { ...base, reason: "stale_deployment" };
  }
  const reason = verdict(evidence, base.states);
  const facts = { ...base, evidence, evidenceDigest, decision };
  if (reason === "unresolved_blocker" || decision?.decision === "change-requested") {
    return { ...facts, status: "blocked", reason: decision?.decision ?? reason };
  }
  if (decision && !validDecision(decision, binding, row)) {
    return { ...base, reason: "invalid_human_decision" };
  }
  if (decision?.decision === "waived") return { ...facts, status: "waived", reason: "human_waiver", cleared: true };
  if (decision?.decision === "approved" && reason === "human_confirmation") {
    return { ...facts, status: "approved", reason: "human_approved", cleared: true, realE2E: true };
  }
  return { ...facts, reason };
}

function validDecision(decision: VisualDecision, binding: Binding, record: VisualRecord) {
  return only(decision, "runId requirementId receiptDigest evidenceDigest source role actorId decidedAt basisRef decision") &&
    bound(decision, binding) && decision.evidenceDigest === record.evidenceDigest &&
    decision.source === "human" && ["owner", "qa"].includes(decision.role) &&
    id(decision.actorId) && id(decision.basisRef) &&
    time(decision.decidedAt) >= time(record.recordedAt) && time(decision.decidedAt) <= Date.now() &&
    ["approved", "change-requested", "waived"].includes(decision.decision);
}

export async function readVisual(receipt: RunReceipt, progress: RunProgress, host: VisualHost, prior?: VisualRecord): Promise<VisualRecord> {
  const binding = { runId: receipt.runId, requirementId: receipt.requirementId!, receiptDigest: digest(receipt) };
  const revision = upstream(receipt, progress);
  const recordedAt = new Date().toISOString();
  const invalid = (error: string): VisualRecord => ({ error, recordedAt, upstream: revision, evidenceDigest: digest([binding, revision, error]) });
  try {
    const evidence = structuredClone(await host.readDeployment({ ...binding }));
    if (!evidence) return invalid("missing_deployment");
    if (!validTarget(evidence, binding, receipt, progress)) return invalid("invalid_deployment");
    if (new Set(evidence.captures.map(c => c.screenshotRef)).size !== evidence.captures.length) {
      return invalid("duplicate_screenshot");
    }
    for (const capture of evidence.captures) {
      if (!await validCapture(capture, evidence, host)) return invalid("invalid_screenshot");
    }
    if (!prior || prior.evidenceDigest !== digest([binding, revision, prior.recordedAt, evidence])) {
      const captured = new Date().toISOString();
      return { evidence, recordedAt: captured, upstream: revision, evidenceDigest: digest([binding, revision, captured, evidence]) };
    }
    const decision = structuredClone(await host.readHumanDecision?.({ ...binding, evidenceDigest: prior.evidenceDigest }));
    if (!decision) return prior.decision && host.readHumanDecision ? invalid("missing_human_decision") : prior;
    if (!validDecision(decision, binding, prior)) return invalid("invalid_human_decision");
    if (prior.decision && digest(decision) !== digest(prior.decision) &&
        (prior.decision.decision === "change-requested" || time(decision.decidedAt) <= time(prior.decision.decidedAt))) return prior;
    const reason = verdict(evidence, receipt.visualAcceptance!.states);
    if (decision.decision !== "change-requested" && (reason === "unresolved_blocker" ||
        decision.decision === "approved" && reason !== "human_confirmation")) return prior;
    return { ...prior, decision };
  } catch {
    return invalid("unverified_readback");
  }
}
