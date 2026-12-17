import { flowDigest } from "./definition.js";
import { digest } from "../state/actions.js";
import { alive, LeafLock } from "./lease.js";
import { elapsed, explainRun, issue, limit, nodeAt, refresh, retryPreview, waiting } from "./recovery.js";
import { sessionIdFor } from "./session.js";
import { FlowStore, runId, type Lease, type RecordState } from "./store.js";
import {
  FlowError, type FlowAttempt, type FlowMutation, type FlowNode, type FlowPlan, type FlowResult,
  type FlowRun, type FlowRunScope, type FlowScope,
} from "./types.js";
export type { FlowDiagnostic, FlowExplanation, FlowTraceEntry } from "./recovery.js";

export interface FlowProbe {
  session?: FlowResult & { executionMs?: number };
  approval?: { decision: "approved" | "rejected"; evidenceRef: string };
  inputDigest: string;
  resourceKey?: string;
  gap?: FlowResult;
  previousExited?: boolean;
}

export interface FlowRuntimeOptions {
  runsDir: string;
  homeDir: string;
  now?: () => number;
  leaseMs?: number;
  probe: (run: FlowRun, node: FlowNode) => FlowProbe;
  execute: (run: FlowRun, node: FlowNode, signal: AbortSignal) => Promise<FlowResult>;
}

interface Start {
  plan: FlowPlan;
  requestId: string;
  maxActiveMs: number;
  deadlineAt?: string;
  previousRunId?: string;
}

function stamp(now: number) {
  return new Date(now).toISOString();
}

function revise(run: FlowRun, now: number) {
  run.revision++;
  run.updatedAt = stamp(now);
}

function settle(state: RecordState, path: string, now: number, result: FlowResult) {
  const n = nodeAt(state.run, path);
  const last = n.attempts.at(-1)!;
  state.run.activeMs = elapsed(state, now);
  const lease = state.leases[path]!;
  delete state.leases[path];
  if (result.status === "reconciling" && !last.sessionId) state.unconfirmed[path] = lease;
  state.activeSince = Object.keys(state.leases).length ? now : undefined;
  if (last.sessionId && lease.epoch === 1 &&
      ["SESSION_AUTHORIZATION_REQUIRED", "SESSION_POLICY", "CANDIDATE_CHANGED"].includes(result.issue?.code ?? "")) {
    // The trusted adapter rejected admission before invoking v1. This reservation never became a session.
    n.attempts.pop();
    n.status = result.status;
    n.issue = result.issue;
    return;
  }
  last.activeMs = (last.activeMs ?? 0) + Math.max(0, Math.min(now, lease.expiresAt) - lease.startedAt);
  last.firstEvidenceRef ??= result.evidenceRef;
  if (waiting(result.status) && result.evidenceRef && last.observations?.at(-1)?.evidenceRef !== result.evidenceRef) {
    (last.observations ??= []).push({ evidenceRef: result.evidenceRef, observedAt: stamp(now), leaseEpoch: lease.epoch });
  }
  const { status, issue, evidenceRef, exitCode, expiresAt, outputs } = result;
  if (result.autonomy) last.autonomy = result.autonomy;
  if (result.interventionRef) {
    last.interventionRef = result.interventionRef;
    const key = "exception-" + digest(result.interventionRef);
    if (!state.events[key]) {
      state.events[key] = "intervention";
      state.run.interventionCount++;
    }
  }
  Object.assign(last, { status, issue, evidenceRef, exitCode, expiresAt, outputs, finishedAt: stamp(now) });
  n.status = result.status;
  n.issue = result.issue;
}

function unknown(): FlowResult {
  return { status: "reconciling", issue: issue("EFFECT_UNKNOWN", "Confirm the previous process has exited before retrying.") };
}

function validate(node: FlowNode, result: FlowResult, aborted: boolean, now: number): FlowResult {
  if (!["succeeded", "failed", "reconciling", "waiting_approval", "waiting_input"].includes(result?.status)) return unknown();
  const timedOut = result.issue?.code === "TOOL_TIMEOUT" || result.exitCode === 124;
  if (node.op === "check" && (result.processExited === false || (aborted || timedOut) && !result.processExited)) {
    return {
      ...unknown(), evidenceRef: result.evidenceRef, exitCode: result.exitCode,
      issue: issue(timedOut ? "TOOL_TIMEOUT" : "EFFECT_UNKNOWN", "Confirm the process group has exited before retrying."),
    };
  }
  if (result.status !== "succeeded") return {
    ...result, issue: result.issue ?? issue("EXECUTION_INCOMPLETE", "Inspect the executor receipt."),
  };
  if ((node.op !== "join" && !result.evidenceRef?.trim()) ||
      (result.expiresAt !== undefined && !(Date.parse(result.expiresAt) > now)) ||
      Object.keys(node.outputs).some(k => !result.outputs?.[k]?.trim()) ||
      (result.exitCode != null && result.exitCode !== 0)) {
    return { status: "failed", issue: issue("INVALID_RECEIPT", "Provide a complete successful receipt.") };
  }
  return result;
}

export class FlowRuntime {
  private readonly store: FlowStore;
  private readonly now: () => number;
  private readonly ttl: number;

  constructor(private opts: FlowRuntimeOptions) {
    this.store = new FlowStore(opts.runsDir);
    this.now = opts.now ?? Date.now;
    this.ttl = opts.leaseMs ?? 300_000;
    if (!Number.isFinite(this.ttl) || this.ttl <= 0) throw new FlowError("INVALID_LEASE", "Invalid lease duration.");
  }

  start(input: Start) {
    const { plan, requestId, previousRunId, deadlineAt, maxActiveMs } = input;
    const { factoryId, projectId } = plan.request;
    const rootRunId = runId(plan.request, requestId);
    const startDigest = flowDigest([plan, previousRunId, deadlineAt, maxActiveMs]);
    const now = this.now();
    if (!(Number.isFinite(maxActiveMs) && maxActiveMs > 0) || (deadlineAt != null && !Number.isFinite(Date.parse(deadlineAt)))) {
      throw new FlowError("INVALID_BUDGET", "Invalid execution budget or deadline.");
    }
    if (previousRunId != null) this.store.get({ factoryId, projectId, rootRunId: previousRunId });
    const run: FlowRun = {
      factoryId, projectId, rootRunId, previousRunId, plan: structuredClone(plan),
      createdAt: stamp(now), updatedAt: stamp(now), maxActiveMs, activeMs: 0, deadlineAt, revision: 1, interventionCount: 0,
      status: "pending", outcomes: { local: "unknown", delivery: "unknown", live: "unknown" },
      nodes: plan.nodes.map(({ nodePath }) => ({
        nodePath, status: "pending", attempts: [], blockedBy: [], rootCauseIds: [], validity: "valid",
      })),
    };
    return this.store.write(run, state => {
      if (state.startDigest !== startDigest) throw new FlowError("REQUEST_CONFLICT", "Start request already used for another plan.");
      if (state.run === run) refresh(state, now, this.opts.probe);
    }, { run, startDigest, events: {}, retryInputs: {}, leases: {}, unconfirmed: {} });
  }

  listRuns(scope: FlowScope) { return this.store.list(scope); }
  getRun(scope: FlowRunScope) { return this.store.get(scope).run; }
  explain(input: FlowRunScope & { nodePath?: string }) { return explainRun(this.getRun(input), input.nodePath); }

  private mutate(input: FlowMutation, operation: string, update: (state: RecordState, now: number) => void) {
    const key = runId(input, input.requestId);
    const fingerprint = digest([operation, input.revision]);
    return this.store.write(input, state => {
      if (state.events[key]) {
        if (state.events[key] !== fingerprint) throw new FlowError("REQUEST_CONFLICT", "ID reused for another event.");
        return;
      }
      if (state.run.revision !== input.revision) throw new FlowError("REVISION_CONFLICT", "Refresh the run before proceeding.");
      const now = this.now();
      update(state, now);
      state.events[key] = fingerprint;
      revise(state.run, now);
    });
  }

  resume(input: FlowMutation) {
    return this.mutate(input, "resume", (state, now) => {
      this.recover(state, now);
      for (const n of state.run.nodes) if (waiting(n.status)) n.status = "ready";
      refresh(state, now, this.opts.probe);
    });
  }

  signal(input: FlowRunScope & { revision: number; nodePath: string; eventId: string }) {
    return this.mutate({ ...input, requestId: input.eventId }, "signal:" + input.nodePath, (state, now) => {
      const n = nodeAt(state.run, input.nodePath);
      const op = state.run.plan.nodes.find(node => node.nodePath === input.nodePath)?.op;
      if (op === "observe" && (n.status === "succeeded" || n.status === "running")) {
        n.refreshDigest = digest([input.eventId, input.revision]);
      }
      if (waiting(n.status)) n.status = "ready";
      refresh(state, now, this.opts.probe);
    });
  }

  cancel(input: FlowMutation) {
    return this.mutate(input, "cancel", (state, now) => {
      if (state.run.status === "succeeded") throw new FlowError("RUN_COMPLETED", "Run already succeeded.");
      if (!state.cancelling) state.run.interventionCount++;
      state.cancelling = true;
      state.run.cancelRequested = true;
      refresh(state, now, this.opts.probe);
    });
  }

  previewRetry(input: FlowRunScope & { nodePath: string }) {
    const state = this.store.get(input);
    const probes = refresh(state, this.now(), this.opts.probe);
    return retryPreview(state.run, input.nodePath, probes);
  }

  retry(input: FlowMutation & { nodePath: string; retryDigest: string }) {
    return this.mutate(input, "retry:" + input.nodePath + ":" + input.retryDigest, (state, now) => {
      const probes = refresh(state, now, this.opts.probe);
      const preview = retryPreview(state.run, input.nodePath, probes);
      if (preview.retryDigest !== input.retryDigest) throw new FlowError("RETRY_CHANGED", "Preview the updated retry scope.");
      const target = nodeAt(state.run, input.nodePath);
      state.run.interventionCount++;
      state.retryInputs[input.nodePath] = probes.get(input.nodePath)!.inputDigest;
      target.validity = "superseded";
      refresh(state, now, this.opts.probe);
    });
  }

  private recover(state: RecordState, now: number) {
    for (const [path, lease] of Object.entries(state.leases)) {
      if (lease.expiresAt > now && alive(lease.pid)) continue;
      const node = state.run.plan.nodes.find(d => d.nodePath === path)!;
      settle(state, path, now, node.op === "check" ? unknown() : {
        status: "waiting_input", issue: issue("LEASE_LOST", "Recheck the read-only observation."),
      });
    }
    for (const [path, lease] of Object.entries(state.unconfirmed)) {
      const node = state.run.plan.nodes.find(d => d.nodePath === path)!;
      if (!this.opts.probe(state.run, node).previousExited) continue;
      if (lease.resourceKey && !new LeafLock(this.opts.homeDir, state.run.rootRunId, path, lease).reconcileExit(now)) continue;
      delete state.unconfirmed[path];
      const n = nodeAt(state.run, path);
      n.issue = issue(n.issue?.code === "TOOL_TIMEOUT" ? "TOOL_TIMEOUT" : "PROCESS_EXITED",
        "Review the interrupted execution and retry.");
      n.status = "failed";
      Object.assign(n.attempts.at(-1)!, { status: n.status, issue: n.issue });
    }
  }

  async step(scope: FlowRunScope, onClaim?: (node: FlowNode) => void): Promise<FlowRun> {
    let lock: LeafLock | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    let claimed: { node: FlowNode; epoch: number } | undefined;
    const controller = new AbortController();
    try {
      const run = this.store.write(scope, state => {
        const run = state.run;
        if (run.status === "cancelled") return;
        const before = digest(run);
        const now = this.now();
        this.recover(state, now);
        const probes = refresh(state, now, this.opts.probe);
        for (const node of run.plan.nodes) {
          const path = node.nodePath;
          const n = nodeAt(run, path);
          const cancellingSession = state.cancelling && node.op === "session.v1" && n.issue?.code === "SESSION_CANCEL_PENDING";
          if (!cancellingSession && (n.status !== "ready" || state.cancelling)) continue;
          const p = probes.get(path)!;
          const last = n.attempts.at(-1);
          const epoch = (last?.leaseEpoch ?? 0) + 1;
          const resourceKey = p.resourceKey ?? (node.op === "check" ? "flow-check" : undefined);
          const lease = { epoch, pid: process.pid, startedAt: now, expiresAt: now + this.ttl, resourceKey };
          if (resourceKey) {
            const candidate = new LeafLock(this.opts.homeDir, run.rootRunId, path, lease);
            if (!candidate.acquire(now, this.ttl)) continue;
            lock = candidate;
          }
          const continuing = last && (cancellingSession || waiting(last.status) && last.inputDigest === p.inputDigest);
          const attempt: FlowAttempt = {
            attempt: n.attempts.length + (continuing ? 0 : 1), inputDigest: cancellingSession ? last!.inputDigest : p.inputDigest,
            sessionId: node.op === "session.v1" ? sessionIdFor(run, node) : undefined,
            startedAt: continuing ? last.startedAt : stamp(now), leaseEpoch: epoch, status: "running",
            activeMs: continuing ? last.activeMs : 0, firstEvidenceRef: continuing ? last.firstEvidenceRef : undefined,
            observations: continuing ? last.observations : undefined,
            autonomy: continuing ? last.autonomy : undefined,
          };
          n.attempts[attempt.attempt - 1] = attempt;
          delete state.retryInputs[path];
          n.status = "running";
          state.activeSince ??= now;
          state.leases[path] = lease;
          claimed = { node, epoch };
          if (run.status !== "reconciling") run.status = "running";
          break;
        }
        if (digest(run) !== before) revise(run, now);
      });
      if (!claimed) return run;
      const { node, epoch } = claimed;
      onClaim?.(structuredClone(node));
      const path = node.nodePath;
      const isOwner = (lease?: Lease) => lease?.epoch === epoch;
      const canPublish = (lease: Lease, now: number) =>
        lease.expiresAt > now && (!lock || lock.renew(now, this.ttl));
      if (node.op === "check") lock?.markPending();
      timer = setInterval(() => {
        try {
          this.store.write(scope, state => {
            const lease = state.leases[path];
            const now = this.now();
            if (!lease || !isOwner(lease) || state.cancelling || limit(state, now) || !canPublish(lease, now)) {
              controller.abort();
              return;
            }
            lease.expiresAt = now + this.ttl;
          });
        } catch {
          controller.abort();
        }
      }, Math.max(1, Math.min(1_000, Math.floor(this.ttl / 3))));
      timer.unref();
      let result: FlowResult;
      try {
        const receipt = await this.opts.execute(run, node, controller.signal);
        result = validate(node, receipt, controller.signal.aborted, this.now());
      } catch {
        result = node.op === "check" ? unknown() : {
          status: "failed", issue: issue("EXECUTOR_FAILED", "Inspect the host and retry the read-only operation."),
        };
      }
      // Keep the live process lock until commit, but never strand a marker after a durable success.
      if (node.op === "check" && result.status !== "reconciling") lock?.confirmExit();
      return this.store.write(scope, state => {
        const now = this.now();
        const lease = state.leases[path];
        if (!lease || !isOwner(lease)) return;
        const stop = limit(state, now);
        if (result.status !== "reconciling") {
          if (state.cancelling && node.op !== "session.v1") {
            settle(state, path, now, { status: "failed", issue: issue("CANCELLED", "Execution stopped.") });
            const n = nodeAt(state.run, path);
            n.status = n.attempts.at(-1)!.status = "cancelled";
          } else if (!canPublish(lease, now) || stop || controller.signal.aborted) {
            settle(state, path, now, { status: "failed", issue: stop ?? issue("LEASE_LOST", "Retry after checking resource ownership.") });
          } else {
            settle(state, path, now, result);
          }
        } else settle(state, path, now, result);
        refresh(state, now, this.opts.probe);
        revise(state.run, now);
      });
    } finally {
      clearInterval(timer);
      lock?.release(this.now());
    }
  }
}
