import fs from "node:fs";
import path from "node:path";
import { publishOnce } from "../verifier/evidence.js";
import { loadRunState, writeJsonAtomic } from "../engine/gate.js";
import type { ApprovalRequest } from "../delivery/approvals.js";
import type { FactoryConfig, RunReceipt, RunState } from "../types.js";
import type { ApprovalBinding } from "./signals.js";
import { claim, digest } from "./actions.js";

type Scope = Pick<RunState, "factoryId" | "projectId" | "requirementId" | "specId" | "pipelineId" | "revision">;

export function unitScope(s: Scope): string {
  return JSON.stringify([s.factoryId, s.projectId, s.requirementId, s.specId, s.pipelineId, s.revision?.unitId]);
}

export function validDecisionExpiry(value: unknown): value is string {
  return typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
    Date.parse(value) > Date.now() &&
    new Date(value.slice(0, 10) + "T00:00:00Z").toISOString().startsWith(value.slice(0, 10));
}

export interface AuthorizationRequest extends ApprovalBinding {
  scope: string;
  unitId?: string;
  requirementId?: string;
  specId?: string;
  pipelineId?: string;
  baseSha?: string;
  inputDigest?: string;
  planDigest?: string;
  policyDigest?: string;
  inputVersionsDigest?: string;
  observationDigest?: string;
  requestDigest: string;
}

export interface HostApproval extends AuthorizationRequest {
  decision: "approved" | "rejected";
  actorRef: string;
  relayRef?: string;
  executorRef: string;
  source: "host" | "human";
  evidenceRef: string;
  version: number;
  expiresAt: string;
}

export interface Authorization extends Omit<HostApproval, keyof AuthorizationRequest> {
  requestDigest: string;
  grantRef: string;
  revokedAt?: string;
  revocationRef?: string;
}

export interface ApprovalHost {
  readApproval(request: AuthorizationRequest): Promise<HostApproval | undefined>;
}

export function strictApproval(state: RunState, config: FactoryConfig) {
  return state.approvalProvenance === "strict" || config.runtime?.approvalProvenance === "strict";
}

// Mutations acquire the delivery unit before the individual run. Never wait on another process under these locks.
export function claimApproval(dir: string, lock: "resume" | "progress" = "resume") {
  const scope = unitScope(loadRunState(dir));
  const release = claim(path.join(path.dirname(dir), ".approval-locks", digest(scope) + ".lock"));
  try {
    const unlock = claim(path.join(dir, lock + ".lock"));
    try {
      if (unitScope(loadRunState(dir)) !== scope) throw new Error("Approval unit changed");
      return () => { try { unlock(); } finally { release(); } };
    } catch (error) {
      unlock();
      throw error;
    }
  } catch (error) {
    release();
    throw error;
  }
}

export function authorizationRequest(state: RunState, row: ApprovalRequest): AuthorizationRequest {
  const { factoryId, projectId, runId, receiptDigest, reason, nodeId, approvalId, scope } = row;
  const binding = { factoryId, projectId, runId, receiptDigest, reason, nodeId, approvalId, scope, unitId: state.revision?.unitId,
    requirementId: state.requirementId, specId: state.specId, pipelineId: state.pipelineId, baseSha: state.baseSha,
    inputDigest: state.inputDigest, planDigest: digest(state.plan ?? null), policyDigest: state.nodePolicyDigest,
    inputVersionsDigest: digest(state.inputVersions ?? {}), observationDigest: row.observationDigest };
  return { ...binding, requestDigest: digest([binding, state.workflowVersion, state.revision, state.reasoningEffortOverride]) };
}

export const opaqueRef = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(s);

function projection(value: HostApproval | Authorization) {
  const { requestDigest, decision, actorRef, relayRef, executorRef, source, evidenceRef, version, expiresAt } = value;
  if (!/^[a-f0-9]{64}$/.test(requestDigest) || !["approved", "rejected"].includes(decision) ||
      !["human", "host"].includes(source) || !opaqueRef(actorRef) || /^(human|unknown|anonymous|default)$/i.test(actorRef) ||
      !opaqueRef(executorRef) || !opaqueRef(evidenceRef) ||
      (relayRef !== undefined && !opaqueRef(relayRef)) || !Number.isSafeInteger(version) || version < 1) {
    throw new Error("Invalid authorization provenance");
  }
  const fields = { requestDigest, decision, actorRef, relayRef, executorRef, source, evidenceRef, version, expiresAt };
  return { ...fields, grantRef: digest(fields) };
}

function storage(dir: string, key: string) {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("Invalid authorization digest");
  const root = path.join(dir, "authorizations");
  const stat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error("Unsafe authorization directory");
  return path.join(root, key + ".json");
}

export function readAuthorization(dir: string, requestDigest: string): Authorization | undefined {
  const file = storage(dir, requestDigest);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("Unsafe authorization record");
  const row: Authorization = JSON.parse(fs.readFileSync(file, "utf8"));
  const data = projection(row);
  if (data.requestDigest !== requestDigest || row.grantRef !== data.grantRef ||
      (row.revokedAt !== undefined && (!row.revokedAt || !opaqueRef(row.revocationRef)))) throw new Error("Invalid authorization record");
  return { ...data, revokedAt: row.revokedAt, revocationRef: row.revocationRef };
}

// Only a trusted in-process host can reach this entry. Never copy the response body or a chat message to disk.
export function storeAuthorization(dir: string, request: AuthorizationRequest, proof: HostApproval): Authorization {
  if (!request.scope || !request.factoryId || !request.approvalId || !validDecisionExpiry(proof.expiresAt) ||
      !(Object.keys(request) as Array<keyof AuthorizationRequest>).every(k => request[k] === proof[k])) {
    throw new Error("Invalid or expired authorization binding");
  }
  const next = projection(proof);
  const prior = readAuthorization(dir, request.requestDigest);
  if (prior) {
    if (!prior.revokedAt && prior.grantRef === next.grantRef) return prior;
    if (prior.version >= next.version || (!prior.revokedAt && validDecisionExpiry(prior.expiresAt))) {
      throw new Error("Conflicting authorization version");
    }
    const archive = path.join(dir, "authorizations", prior.grantRef + ".previous.json");
    const data = JSON.stringify(prior);
    if (!fs.existsSync(archive)) publishOnce(archive, data);
    else if (!fs.lstatSync(archive).isFile() || fs.readFileSync(archive, "utf8") !== data) {
      throw new Error("Conflicting authorization history");
    }
  }
  const file = storage(dir, next.requestDigest);
  fs.mkdirSync(path.dirname(file), { mode: 0o700, recursive: true });
  writeJsonAtomic(file, next);
  return next;
}

export function revokeAuthorization(dir: string, target: Pick<Authorization, "requestDigest" | "grantRef" | "version">,
  revocationRef: string) {
  const prior = readAuthorization(dir, target.requestDigest);
  if (!prior || prior.grantRef !== target.grantRef || prior.version !== target.version || !opaqueRef(revocationRef)) {
    throw new Error("Missing or stale authorization");
  }
  if (prior.revokedAt) {
    if (prior.revocationRef !== revocationRef) throw new Error("Conflicting authorization revocation");
    return prior;
  }
  const next = { ...prior, revokedAt: new Date().toISOString(), revocationRef };
  writeJsonAtomic(storage(dir, target.requestDigest), next);
  return next;
}

export function verifyAuthorization(dir: string, state: RunState, row: ApprovalRequest, decision: "approve" | "reject",
  grantRef?: string): Authorization | undefined {
  if (grantRef === undefined && state.approvalProvenance !== "strict") return;
  if (!grantRef || !/^[a-f0-9]{64}$/.test(grantRef)) throw new Error("Verified authorization required");
  const { requestDigest } = authorizationRequest(state, row);
  const proof = readAuthorization(dir, requestDigest);
  if (!proof || proof.grantRef !== grantRef || proof.revokedAt || !validDecisionExpiry(proof.expiresAt) ||
      proof.decision !== (decision === "approve" ? "approved" : "rejected")) {
    throw new Error("Missing, revoked, expired or conflicting authorization");
  }
  return proof;
}

export function isApprovalReplay(state: RunState, decision: "approve" | "reject", opts: {
  grantRef?: string; approvalId?: string; expectedReceiptDigest?: string;
}): boolean {
  if (!opts.grantRef) return false;
  const consumed = state.approvalHistory?.find(row => row.authorization?.grantRef === opts.grantRef);
  if (!consumed) return false;
  if (consumed.approvalId !== opts.approvalId || consumed.status !== (decision === "approve" ? "approved" : "rejected") ||
      (opts.expectedReceiptDigest !== undefined && opts.expectedReceiptDigest !== consumed.receiptDigest)) {
    throw new Error("Conflicting authorization replay");
  }
  if (consumed.factoryId !== state.factoryId || consumed.projectId !== state.projectId ||
      consumed.runId !== state.runId) throw new Error("Conflicting authorization scope");
  return true;
}

export function currentReceipt(dir: string, state: RunState): RunReceipt {
  const receipt: RunReceipt = JSON.parse(fs.readFileSync(path.join(dir, "receipt.json"), "utf8"));
  if (state.status === "running" || receipt.status !== state.status || receipt.runId !== state.runId ||
      receipt.factoryId !== state.factoryId || receipt.projectId !== state.projectId) throw new Error("Authorization already consumed");
  return receipt;
}
