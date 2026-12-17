import path from "node:path";
import { flowDigest, opaqueRef } from "../compositions/definition.js";
import { FlowStore } from "../compositions/store.js";
import { FlowError, type FlowNodeState, type FlowRun, type FlowScope } from "../compositions/types.js";
import type { FlowObserver } from "../compositions/host.js";
import { loadFactoryConfig } from "../config/loader.js";
import type { SoftwareFactoryKernel } from "../kernel/kernel.js";
import type { RunState } from "../types.js";
import { validDecisionExpiry } from "./approvals.js";
import {
  canRenew, developmentMaterial, effectBinding, effectDigest, isRollback, liveEvidence, localEvidence, MaterialGap, mergedEvidence, mergeMaterial,
  releaseMaterial, requireFact,
  type CheckpointSnapshot, type RequirementScope,
} from "./checkpoint-material.js";
import {
  CheckpointStore, listCheckpointStates, type CheckpointDecision, type CheckpointRecord, type CheckpointScope,
  type CheckpointStage, type CheckpointState,
} from "./checkpoint-store.js";

export type CheckpointMaterial = ReturnType<typeof developmentMaterial | typeof mergeMaterial | typeof releaseMaterial>;

export interface CheckpointHost {
  approverId: string;
  /** Synchronous, read-only snapshots supplied by the trusted embedding process. */
  snapshot(scope: RequirementScope): CheckpointSnapshot | undefined;
  readDecision(request: CheckpointRecord, material: CheckpointMaterial): CheckpointDecision | undefined;
}

export interface CheckpointProgress {
  stage: CheckpointStage;
  status: CheckpointRecord["status"] | "waiting_input";
  reason?: string;
  state: CheckpointState;
  material?: CheckpointMaterial;
}

/** Eligibility is a read-only result. It cannot be presented as authority to an external writer. */
export type CheckpointTarget = CheckpointScope & { requestId: string; subjectDigest: string } & (
  | { stage: "merge"; headSha: string; targetBranch: string }
  | { stage: "release"; releaseId: string; artifactDigest: string; environment: string; rollout: number[]; rollbackRef: string }
);

export interface CheckpointView extends CheckpointScope {
  revision: number;
  interventionCount: number;
  /** Requirement summaries already count the operator actions of the original sessions. */
  additionalInterventions: number;
  current: Partial<Record<CheckpointStage, Omit<CheckpointRecord, "decision" | "effect" | "completionDigest">>>;
  exceptions: { reason: string; nodes: string[] }[];
}

export const checkpointGuard = Symbol("developmentCheckpoint");
export type DevelopmentGuard = (input: RequirementScope & {
  specId: string; runId: string; specPath: string; baseSha?: string;
}) => NonNullable<RunState["checkpoint"]>;

function key({ factoryId, projectId, requirementId }: RequirementScope) {
  return { factoryId, projectId, requirementId };
}

function subject(scope: CheckpointScope, stage: CheckpointStage, material: CheckpointMaterial, prior?: string) {
  return flowDigest([scope, stage, prior, material]);
}

function inCycle(run: FlowRun, scope: CheckpointScope) {
  return run.plan.cycleId === scope.cycleId && run.plan.request.requirementId === scope.requirementId;
}

function exceptionReason(n: FlowNodeState) {
  const last = n.attempts.at(-1);
  const reason = last?.issue?.code;
  return last?.autonomy && reason?.startsWith("ADR_") &&
    (last.status === "waiting_approval" || last.status === "failed") ? reason : undefined;
}

function supersedes(runs: FlowRun[], prior: FlowRun) {
  const samePlan = runs.filter(r => r.plan.planDigest === prior.plan.planDigest);
  const byId = new Map(samePlan.map(r => [r.rootRunId, r]));
  for (const run of samePlan) {
    if (run.status !== "succeeded") continue;
    const seen = new Set<string>();
    let id = run.previousRunId;
    while (id && !seen.has(id)) {
      if (id === prior.rootRunId) return true;
      seen.add(id);
      id = byId.get(id)?.previousRunId;
    }
  }
  return false;
}

function requireResolved(runsDir: string, scope: CheckpointScope, stage: "merge" | "release") {
  const runs = new FlowStore(runsDir).list(scope).filter(run => inCycle(run, scope));
  for (const run of runs) {
    if (run.plan.request.goal === "inspect" || stage === "merge" && ["delivery", "live"].includes(run.plan.request.goal)) continue;
    if (run.nodes.some(exceptionReason) && !supersedes(runs, run)) throw new MaterialGap("UNRESOLVED_EXCEPTIONS");
  }
}

function description(data: CheckpointMaterial) {
  if ("orders" in data) return `${data.orders.length} 份 Spec，${data.acceptance.length} 项验收标准，${data.prerequisites.length} 项前置依赖，基线 ${data.baseSha.slice(0, 12)}`;
  if ("files" in data) return `${data.files.length} 个变更文件，${data.acceptance.length} 项验收通过，候选 ${data.headSha.slice(0, 12)}`;
  const { release } = data;
  return `制品 ${release.artifactDigest.slice(0, 12)}，环境 ${release.environment}，灰度 ${release.rollout.join("% → ")}%，回滚方案 ${release.rollbackRef}`;
}

function projectOf(kernel: SoftwareFactoryKernel, scope: FlowScope) {
  const { factoryId, projectId } = scope;
  requireFact(opaqueRef(factoryId) && opaqueRef(projectId), "INVALID_SCOPE");
  const factory = kernel.factories.get(factoryId);
  const { config: project } = kernel.projects.get(projectId, factoryId);
  requireFact(factory.id === factoryId && factory.valid && project.metadata.id === projectId, "INVALID_SCOPE");
  return { factory, project };
}

export function createCheckpointApi(kernel: SoftwareFactoryKernel, host?: CheckpointHost) {
  function list(scope: FlowScope): CheckpointView[] {
    const { factory } = projectOf(kernel, scope);
    const states = listCheckpointStates(factory.runsDir, scope);
    if (!states.length) return [];
    const store = new FlowStore(factory.runsDir);
    const flows = store.list(scope);
    return states.map(({ factoryId, projectId, requirementId, cycleId, revision, current, interventionCount }) => {
      const grouped = new Map<string, Set<string>>();
      const exceptions = new Set<string>();
      let childActions = 0;
      const runs = flows.filter(run => inCycle(run, { factoryId, projectId, requirementId, cycleId }));
      for (const run of runs) {
        const events = Object.keys(store.get(run).events);
        childActions += events.filter(k => k.startsWith("session-")).length;
        const decisions = events.filter(k => k.startsWith("exception-"));
        interventionCount += run.interventionCount - decisions.length;
        for (const id of decisions) exceptions.add(id);
        for (const n of run.nodes) {
          const reason = exceptionReason(n);
          if (!reason || supersedes(runs, run)) continue;
          const paths = grouped.get(reason) ?? new Set();
          paths.add(n.nodePath);
          grouped.set(reason, paths);
        }
      }
      interventionCount += exceptions.size;
      return {
        factoryId, projectId, requirementId, cycleId, revision, interventionCount,
        additionalInterventions: interventionCount - childActions,
        current: Object.fromEntries(Object.entries(current).map(([stage, { decision, effect, completionDigest, ...row }]) =>
          [stage, { ...row, expiresAt: [decision?.expiresAt, row.expiresAt, effect?.evidenceExpiresAt]
            .filter((d): d is string => !!d).sort((a, b) => Date.parse(a) - Date.parse(b))[0] }])),
        exceptions: Array.from(grouped, ([reason, nodes]) => ({ reason, nodes: [...nodes].sort() })),
      };
    });
  }

  function get(scope: CheckpointScope) {
    return new CheckpointStore(projectOf(kernel, scope).factory.runsDir, scope).read();
  }

  function read(input: RequirementScope) {
    const expected = key(input);
    requireFact(host && opaqueRef(host.approverId) && Object.values(expected).every(opaqueRef), "CHECKPOINT_HOST_REQUIRED");
    const snapshot = structuredClone(host.snapshot({ ...expected }));
    requireFact(snapshot && snapshot.source === "readback" && flowDigest(expected) === flowDigest(key(snapshot)) &&
      opaqueRef(snapshot.cycleId) && !("synthetic" in snapshot && snapshot.synthetic) &&
      !("mock" in snapshot && snapshot.mock), "CHECKPOINT_INPUT_MISSING");
    const scope = { ...expected, cycleId: snapshot.cycleId };
    return { snapshot, scope, reader: host };
  }

  function resolve(input: RequirementScope, update: boolean, context = read(input)): CheckpointProgress {
    const { factory, project } = projectOf(kernel, input);
    const { snapshot, scope, reader } = context;
    if (factory.enabled === false || project.defaults?.riskLevel === "red" ||
        loadFactoryConfig(factory.configPath, { homeDir: kernel.homeDir }).runtime.approvalMode !== "three-gates") {
      throw new FlowError("CHECKPOINT_POLICY", "This factory or project is not eligible for three-gate delivery.");
    }
    const store = new CheckpointStore(factory.runsDir, scope);
    let state = store.read();
    let stage: CheckpointStage = "development";
    let material: CheckpointMaterial | undefined;

    function review(name: CheckpointStage, data: CheckpointMaterial, prior?: string, expiresAt?: string) {
      stage = name;
      material = data;
      const hash = subject(scope, stage, data, prior);
      let row = state.current[stage];
      if (row?.status === "expired" && update && (!expiresAt || validDecisionExpiry(expiresAt)) &&
          canRenew(snapshot, row, factory.runsDir)) {
        state = store.invalidate(stage, row.requestId);
        row = undefined;
      }
      if (row?.status === "expired" && row.decision && row.effect) return row;
      if (update && row?.subjectDigest !== hash) {
        if (expiresAt) requireFact(validDecisionExpiry(expiresAt), "DEVELOPMENT_EXPIRED");
        state = store.request(stage, hash, description(data), expiresAt, state.revision,
          "orders" in data ? undefined : effectBinding(data));
        row = state.current[stage];
      }
      requireFact(row?.subjectDigest === hash, "CHECKPOINT_REQUIRED");
      if (row.status === "completed" || row.status === "rejected") return row;
      if (row.status === "approved" || update && row.status === "pending") {
        const proof = reader.readDecision(structuredClone(row), structuredClone(data));
        if (row.status === "approved") {
          requireFact(proof && proof.actorId === reader.approverId && flowDigest(proof) === flowDigest(row.decision),
            "APPROVAL_NOT_CURRENT");
        } else if (proof) {
          requireFact(proof.actorId === reader.approverId, "WRONG_APPROVER");
          state = store.decide(proof);
          row = state.current[stage]!;
        }
      }
      return row;
    }

    function complete(row: CheckpointRecord, receipt?: CheckpointSnapshot["merged"] | CheckpointSnapshot["production"]) {
      if (row.status === "completed") return;
      requireFact(update, "CHECKPOINT_REQUIRED");
      state = store.complete(row.stage, row.requestId, row.subjectDigest,
        receipt && { digest: effectDigest(receipt), executedAt: receipt.executedAt });
    }

    try {
      let merge = state.current.merge;
      if (merge?.decision && merge.decision.actorId !== reader.approverId) {
        throw new MaterialGap("WRONG_APPROVER");
      }
      // An authenticated completion is bound to the approved target and evidence window.
      // A later CI expiry or removal of the local checkout cannot undo the actual merge.
      if (merge?.decision?.decision === "approved" && snapshot.merged && merge.status !== "completed") {
        stage = "merge";
        complete(merge, mergedEvidence(snapshot, merge));
        merge = state.current.merge!;
      }
      if (merge?.status !== "completed") {
        const development = developmentMaterial(kernel, factory, project, snapshot, reader.approverId);
        const dev = review("development", development, undefined, development.expiresAt);
        if (dev.status !== "approved" && dev.status !== "completed") return { stage, status: dev.status, state, material };
        stage = "merge";
        material = undefined;
        const local = localEvidence(factory, snapshot, development, dev);
        complete(dev);
        requireResolved(factory.runsDir, scope, stage);
        const candidate = mergeMaterial(snapshot, development, local);
        requireFact(!snapshot.merged, "MERGE_UNCONFIRMED");
        merge = review("merge", candidate, dev.requestId);
        if (merge.status !== "approved") {
          return { stage, status: merge.status, state, material };
        }
      }
      stage = "release";
      material = undefined;
      const merged = mergedEvidence(snapshot, merge);
      const previous = state.current.release;
      if (previous && isRollback(snapshot, previous)) throw new MaterialGap("ROLLED_BACK");
      if (snapshot.production) {
        requireFact(previous?.decision?.actorId === reader.approverId && liveEvidence(snapshot, previous), "LIVE_UNCONFIRMED");
        const info = releaseMaterial(snapshot, merged, previous);
        requireFact(previous.subjectDigest === subject(scope, stage, info, merge.requestId), "LIVE_UNCONFIRMED");
        complete(previous, snapshot.production);
        return { stage, status: "completed", state, material: info };
      }
      requireFact(previous?.status !== "completed", "LIVE_UNCONFIRMED");
      requireResolved(factory.runsDir, scope, stage);
      const release = review("release", releaseMaterial(snapshot, merged), merge.requestId);
      return { stage, status: release.status, state, material };
    } catch (error) {
      if (!(error instanceof MaterialGap)) throw error;
      const stale = state.current[stage];
      if (update && stale && !(stale.status === "expired" && stale.decision && stale.effect) &&
          (stale.status !== "completed" || error.message === "ROLLED_BACK") &&
          !["WRONG_APPROVER", "CHECKPOINT_REQUIRED", "LIVE_UNCONFIRMED", "MERGE_UNCONFIRMED", "UNRESOLVED_EXCEPTIONS"].includes(error.message)) {
        state = store.invalidate(stage, stale.requestId);
      }
      return { stage, status: "waiting_input", reason: error.message, state, material };
    }
  }

  const guard: DevelopmentGuard = input => {
    try {
      const { factory, project } = projectOf(kernel, input);
      const { snapshot, scope, reader } = read(input);
      const store = new CheckpointStore(factory.runsDir, scope);
      const gate = store.read().current.development;
      requireFact(gate?.status === "approved" && gate.decision && gate.decision.actorId === reader.approverId,
        "DEVELOPMENT_CHECKPOINT");
      const data = developmentMaterial(kernel, factory, project, snapshot, reader.approverId);
      const order = data.orders.find(it => it.id === input.specId);
      requireFact(order && input.runId === order.runId && (!input.baseSha || input.baseSha === data.baseSha) &&
        input.specPath === path.join(factory.specsDir, order.fileName) &&
        subject(scope, "development", data) === gate.subjectDigest, "DEVELOPMENT_CHANGED");
      const proof = reader.readDecision(structuredClone(gate), structuredClone(data));
      const latest = store.read().current.development;
      requireFact(proof && validDecisionExpiry(proof.expiresAt) && flowDigest(proof) === flowDigest(gate.decision) &&
        latest?.status === "approved" && latest.requestId === gate.requestId, "APPROVAL_NOT_CURRENT");
      return { cycleId: scope.cycleId, requestId: gate.requestId, subjectDigest: gate.subjectDigest };
    } catch {
      throw new FlowError("DEVELOPMENT_CHECKPOINT", "A current human development checkpoint for this exact work order and run is required.");
    }
  };

  function confirmed(input: RequirementScope, cycleId: string, milestone: "merge" | "rollout" | "production",
    observer: FlowObserver) {
    const context = read(input);
    if (context.scope.cycleId !== cycleId || observer.node.kind !== "pipeline") return false;
    const { merged, release } = context.snapshot;
    const accepted = get(context.scope).current.merge;
    if (!merged || accepted?.status !== "completed") return false;
    if (milestone === "merge") return observer.node.version === mergedEvidence(context.snapshot, accepted).mergedSha;
    const { state, reason } = resolve(input, false, context);
    const approval = state.current.release;
    if (reason || !release || !approval || !["approved", "completed"].includes(approval.status) ||
        observer.release?.releaseId !== release.releaseId || observer.node.version !== release.artifactDigest ||
        observer.node.environment !== release.environment || !release.rollout.includes(observer.release.targetPercent)) return false;
    return milestone === "rollout" ||
      (observer.release.targetPercent === release.rollout.at(-1) && liveEvidence(context.snapshot, approval));
  }

  function ready(target: CheckpointTarget): boolean {
    try {
      const context = read(target);
      const { snapshot, scope } = context;
      if (scope.cycleId !== target.cycleId) return false;
      const { state, reason, status } = resolve(scope, false, context);
      const row = state.current[target.stage];
      if (row?.status !== "approved" || row.requestId !== target.requestId || row.subjectDigest !== target.subjectDigest ||
          !row.decision || !validDecisionExpiry(row.decision.expiresAt) || get(scope).revision !== state.revision) return false;
      if (target.stage === "merge") return reason === "MERGE_UNCONFIRMED" && !snapshot.merged &&
        snapshot.candidate?.headSha === target.headSha && snapshot.candidate.targetBranch === target.targetBranch;
      const r = snapshot.release;
      return target.stage === "release" && !snapshot.production && !reason && status === "approved" && Boolean(r &&
        r.releaseId === target.releaseId && r.artifactDigest === target.artifactDigest && r.environment === target.environment &&
        r.rollbackRef === target.rollbackRef && flowDigest(r.rollout) === flowDigest(target.rollout));
    } catch {
      return false;
    }
  }

  return {
    list, get, ready, [checkpointGuard]: guard,
    inspect: (scope: RequirementScope) => resolve(scope, false),
    sync: (scope: RequirementScope) => resolve(scope, true),
    runId: (scope: RequirementScope, specId: string) => {
      const { runs } = read(scope).snapshot;
      requireFact(runs && Object.hasOwn(runs, specId) && opaqueRef(runs[specId]), "CHECKPOINT_RUN_MISSING");
      return runs[specId]!;
    },
    cycle: (scope: RequirementScope) => read(scope).scope.cycleId, confirmed,
  };
}
