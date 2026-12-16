import fs from "node:fs";
import path from "node:path";
import { loadRunState } from "../engine/gate.js";
import { digest } from "../state/actions.js";
import {
  authorizationRequest, claimApproval, opaqueRef, readAuthorization, revokeAuthorization, storeAuthorization,
  unitScope, validDecisionExpiry, type ApprovalHost, type Authorization,
} from "../state/authorization.js";
import { runProgress } from "../state/progress.js";
import type { RunReceipt } from "../types.js";
import { publishOnce } from "../verifier/evidence.js";
import { matchesWaitingReceipt, observationRequests, waitingRequests } from "./approvals.js";
import { waitingActions } from "./availability.js";

export interface ApprovalTarget {
  factoryId: string;
  approvalId: string;
  receiptDigest: string;
  comparedRunId?: string;
}

function receipt(dir: string): RunReceipt {
  const file = path.join(dir, "receipt.json");
  if (!fs.lstatSync(dir).isDirectory() || !fs.lstatSync(file).isFile()) throw new Error("Invalid approval receipt");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function current(dir: string, target: ApprovalTarget) {
  const state = loadRunState(dir);
  const snapshot = receipt(dir);
  if (state.runId !== path.basename(dir) || target.factoryId !== state.factoryId ||
      target.receiptDigest !== digest(snapshot) || !target.approvalId) throw new Error("Stale approval target");
  const observation = state.status === "passed";
  if (!observation) {
    const action = waitingActions(dir, state);
    if (action.kind !== "approval" && !(action.kind === "compare" && action.relatedRunId === target.comparedRunId)) {
      throw new Error("Missing, expired or superseded approval target");
    }
  }
  const rows = observation ? observationRequests(state, snapshot, runProgress(dir, state, snapshot)) : waitingRequests(state, snapshot);
  const row = rows.find(r => r.approvalId === target.approvalId && r.status === "pending");
  if (!row || row.receiptDigest !== target.receiptDigest) throw new Error("Stale approval request");
  const request = authorizationRequest(state, row);
  if (row.requestDigest && row.requestDigest !== request.requestDigest) throw new Error("Stale approval request digest");
  return request;
}

export async function captureAuthorization(dir: string, target: ApprovalTarget, host: ApprovalHost) {
  const requested = current(dir, target);
  const prior = readAuthorization(dir, requested.requestDigest);
  const active = prior && !prior.revokedAt && validDecisionExpiry(prior.expiresAt);
  const proof = active ? undefined : await host.readApproval(structuredClone(requested));
  if (!active && !proof) return;
  const unlock = claimApproval(dir, requested.reason === "observation_review" ? "progress" : "resume");
  try {
    const latest = current(dir, target);
    if (latest.requestDigest !== requested.requestDigest) throw new Error("Stale approval request digest");
    if (proof) return storeAuthorization(dir, latest, proof);
    const saved = readAuthorization(dir, latest.requestDigest);
    if (!saved || saved.grantRef !== prior?.grantRef || saved.revokedAt || !validDecisionExpiry(saved.expiresAt)) {
      throw new Error("Authorization changed during capture");
    }
    return saved;
  } finally {
    unlock();
  }
}

export function revokePending(dir: string, target: ApprovalTarget & Pick<Authorization, "requestDigest" | "grantRef" | "version">,
  revocationRef: string) {
  const release = claimApproval(dir, loadRunState(dir).status === "passed" ? "progress" : "resume");
  try {
    const state = loadRunState(dir);
    // An earlier node confirmation may still be waiting on a sibling, before the first write.
    const unspent = state.factoryId === target.factoryId && !state.worktreeCreated &&
      ["paused_for_approval", "waiting_inputs"].includes(state.status) && state.approvalHistory?.some(row =>
        (row.reason === "node_review" || (row.reason === "yellow_gate_approval" && state.wait?.reason === "resources")) &&
        row.status === "approved" && row.approvalId === target.approvalId &&
        row.receiptDigest === target.receiptDigest && row.authorization?.grantRef === target.grantRef);
    if (!unspent && current(dir, target).requestDigest !== target.requestDigest) throw new Error("Stale approval request digest");
    return revokeAuthorization(dir, target, revocationRef);
  } finally {
    release();
  }
}

export interface Replacement {
  factoryId: string;
  receiptDigest: string;
  replacementRunId: string;
  replacementReceiptDigest: string;
  evidenceRef: string;
}

export function supersedeApproval(dir: string, replacementDir: string, input: Replacement) {
  const unlock = claimApproval(dir);
  try {
    const { factoryId, receiptDigest, replacementRunId, replacementReceiptDigest, evidenceRef } = input;
    const state = loadRunState(dir);
    const snapshot = receipt(dir);
    const next = receipt(replacementDir);
    const nextState = loadRunState(replacementDir);
    const action = waitingActions(dir, state);
    if (!["approval", "compare"].includes(action.kind) || !state.projectId || !state.requirementId ||
        !opaqueRef(evidenceRef) || state.runId !== path.basename(dir) || state.factoryId !== factoryId ||
        digest(snapshot) !== receiptDigest || replacementRunId === state.runId || next.runId !== replacementRunId ||
        digest(next) !== replacementReceiptDigest || unitScope(state) !== unitScope(next) ||
        nextState.runId !== next.runId || nextState.status !== next.status || unitScope(nextState) !== unitScope(next) ||
        (next.status === "paused_for_approval" && !matchesWaitingReceipt(nextState, next)) ||
        !["paused_for_approval", "passed"].includes(next.status) ||
        fs.existsSync(path.join(replacementDir, "supersession.json"))) throw new Error("Invalid or stale replacement");
    publishOnce(path.join(dir, "supersession.json"), JSON.stringify({
      runId: state.runId, receiptDigest, replacementRunId, replacementReceiptDigest, evidenceRef,
    }));
    return waitingActions(dir, state);
  } finally {
    unlock();
  }
}
