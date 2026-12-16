import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "../engine/gate.js";
import type { SoftwareFactoryKernel } from "../kernel/kernel.js";
import { listParallelPlansInRunsDir } from "../parallel/service.js";
import type { SessionSummary } from "../types.js";

export type ExceptionSeverity = "critical" | "warning" | "info";

export type ExceptionCategory =
  | "approval_required"
  | "needs_reconciliation"
  | "watchdog_stall"
  | "circuit_open"
  | "run_failed"
  | "blocked_wait";

export interface ExceptionItem {
  id: string;
  severity: ExceptionSeverity;
  category: ExceptionCategory;
  factoryId: string;
  projectId?: string;
  requirementId?: string;
  specId?: string;
  runId?: string;
  summary: string;
  rootCauseHint: string;
  suggestedActions: string[];
  createdAt: string;
  acknowledged: boolean;
  resolved: boolean;
  acknowledgedAt?: string;
  resolvedAt?: string;
  resolutionAction?: string;
  replanHint?: string;
  metadata?: Record<string, unknown>;
}

export interface PoolCircuitSnapshotLike {
  state: "closed" | "open" | "half_open" | string;
  consecutiveFailures?: number;
  tripCount?: number;
  cooldownUntil?: string | null;
  lastError?: string | null;
  lastFailureAt?: string | null;
  openedAt?: string | null;
  factoryId?: string;
}

export interface PoolSnapshotLike {
  updatedAt?: string;
  circuits?: Record<string, PoolCircuitSnapshotLike>;
}

export interface WatchdogAlertLike {
  id?: string;
  runId: string;
  factoryId?: string;
  projectId?: string;
  requirementId?: string;
  specId?: string;
  status?: "healthy" | "stalled" | "owner_dead" | "timeout" | "remote_unreachable" | string;
  classification?: "healthy" | "stalled" | "owner_dead" | "timeout" | "remote_unreachable" | string;
  stage?: string;
  nodeId?: string;
  reason?: string;
  message?: string;
  silentMs?: number;
  detectedAt?: string;
  updatedAt?: string;
}

export interface ReconciliationRecordLike {
  runId: string;
  factoryId?: string;
  projectId?: string;
  requirementId?: string;
  specId?: string;
  classification?: string;
  status?: string;
  reason?: string;
  dirtyFiles?: string[];
  sideEffectsCount?: number;
  lastStage?: string;
  suggestedActions?: string[];
  detectedAt?: string;
}

export interface ExceptionCenterOptions {
  kernel: SoftwareFactoryKernel;
  homeDir?: string;
  blockedWaitThresholdMs?: number;
  getPoolSnapshot?: () => PoolSnapshotLike | undefined;
  getWatchdogAlerts?: () => WatchdogAlertLike[];
  getReconciliationRecords?: () => ReconciliationRecordLike[];
  now?: () => number;
}

export interface ExceptionFilter {
  factoryId?: string;
  projectId?: string;
  requirementId?: string;
  specId?: string;
  runId?: string;
  severity?: ExceptionSeverity | ExceptionSeverity[];
  category?: ExceptionCategory | ExceptionCategory[];
  acknowledged?: boolean;
  resolved?: boolean;
  includeResolved?: boolean;
  blockedWaitThresholdMs?: number;
  nowMs?: number;
  poolSnapshot?: PoolSnapshotLike;
  watchdogAlerts?: WatchdogAlertLike[];
  reconciliationRecords?: ReconciliationRecordLike[];
}

export interface ResolveExceptionOptions {
  note?: string;
  replanHint?: string;
  poolSnapshot?: PoolSnapshotLike;
  watchdogAlerts?: WatchdogAlertLike[];
  reconciliationRecords?: ReconciliationRecordLike[];
  onAction?: (item: ExceptionItem, action: string, opts?: ResolveExceptionOptions) => void | Promise<void>;
  onDiscardReconciliation?: (item: ExceptionItem, opts?: ResolveExceptionOptions) => void | Promise<void>;
  onReplanHint?: (item: ExceptionItem, hint: string, opts?: ResolveExceptionOptions) => void | Promise<void>;
  onResetCircuit?: (circuitKey: string, item: ExceptionItem) => void | Promise<void>;
  onCancelRun?: (runId: string, factoryId: string, item: ExceptionItem) => void | Promise<void>;
}

interface PersistedExceptionEntry {
  acknowledged: boolean;
  acknowledgedAt?: string;
  resolved: boolean;
  resolvedAt?: string;
  resolutionAction?: string;
  replanHint?: string;
  note?: string;
}

interface PersistedExceptionsState {
  apiVersion: "software-factory/v1";
  kind: "ExceptionsState";
  updatedAt: string;
  items: Record<string, PersistedExceptionEntry>;
}

const DEFAULT_BLOCKED_WAIT_THRESHOLD_MS = 30 * 60_000;
const SEVERITY_RANK: Record<ExceptionSeverity, number> = {
  critical: 3,
  warning: 2,
  info: 1,
};

const APPROVAL_BYPASS_ACTIONS = new Set([
  "approve",
  "auto_approve",
  "bypass",
  "bypass_approval",
  "resume",
  "force_resume",
  "proceed",
  "skip_approval",
]);

function readJsonSafe<T>(filePath: string): T | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function readCandidateApprovals(runsDir: string, factoryId: string): Array<{
  specId: string;
  projectId?: string;
  requirementId?: string;
  riskLevel?: string;
  createdAt?: string;
  filePath: string;
}> {
  const candidatesDir = path.join(runsDir, ".requirements", "candidates");
  if (!fs.existsSync(candidatesDir)) return [];
  const out: Array<{
    specId: string;
    projectId?: string;
    requirementId?: string;
    riskLevel?: string;
    createdAt?: string;
    filePath: string;
  }> = [];
  for (const name of fs.readdirSync(candidatesDir)) {
    if (!name.endsWith(".json")) continue;
    const filePath = path.join(candidatesDir, name);
    const parsed = readJsonSafe<{
      status?: string;
      factoryId?: string;
      projectId?: string;
      requirementId?: string;
      specId?: string;
      riskLevel?: string;
      createdAt?: string;
    }>(filePath);
    if (!parsed || parsed.status !== "pending_approval") continue;
    if (parsed.factoryId && parsed.factoryId !== factoryId) continue;
    if (!parsed.specId) continue;
    out.push({
      specId: parsed.specId,
      projectId: parsed.projectId,
      requirementId: parsed.requirementId,
      riskLevel: parsed.riskLevel,
      createdAt: parsed.createdAt,
      filePath,
    });
  }
  return out;
}

function readDiskReconciliationRecords(runsDir: string, factoryId: string): ReconciliationRecordLike[] {
  if (!fs.existsSync(runsDir)) return [];
  const records: ReconciliationRecordLike[] = [];
  for (const dirent of fs.readdirSync(runsDir, { withFileTypes: true })) {
    if (!dirent.isDirectory() || dirent.name.startsWith(".")) continue;
    const recPath = path.join(runsDir, dirent.name, "reconciliation.json");
    if (!fs.existsSync(recPath)) continue;
    const rec = readJsonSafe<ReconciliationRecordLike>(recPath);
    if (!rec) continue;
    if (rec.status === "discarded" || rec.status === "resolved") continue;
    if (rec.classification && rec.classification !== "needs_reconciliation") continue;
    records.push({
      ...rec,
      runId: rec.runId || dirent.name,
      factoryId: rec.factoryId || factoryId,
    });
  }
  return records;
}

function hasUnmetWaitError(session: SessionSummary): boolean {
  if (session.error && session.error.trim().length > 0) return true;
  const gaps = session.wait?.gaps ?? [];
  return gaps.some((gap) => /unmet|error|invalid|expired|missing/i.test(`${gap.owner} ${gap.inputs.join(" ")}`));
}

export class ExceptionCenter {
  private readonly kernel: SoftwareFactoryKernel;
  readonly statePath: string;
  private readonly blockedWaitThresholdMs: number;
  private readonly getPoolSnapshot?: () => PoolSnapshotLike | undefined;
  private readonly getWatchdogAlerts?: () => WatchdogAlertLike[];
  private readonly getReconciliationRecords?: () => ReconciliationRecordLike[];
  private readonly now: () => number;
  private readonly cachedItems = new Map<string, ExceptionItem>();

  constructor(opts: ExceptionCenterOptions) {
    this.kernel = opts.kernel;
    const homeDir = path.resolve(opts.homeDir ?? opts.kernel.homeDir);
    this.statePath = path.join(homeDir, "exceptions-state.json");
    this.blockedWaitThresholdMs = opts.blockedWaitThresholdMs ?? DEFAULT_BLOCKED_WAIT_THRESHOLD_MS;
    this.getPoolSnapshot = opts.getPoolSnapshot;
    this.getWatchdogAlerts = opts.getWatchdogAlerts;
    this.getReconciliationRecords = opts.getReconciliationRecords;
    this.now = opts.now ?? (() => Date.now());
  }

  private loadState(): PersistedExceptionsState {
    const existing = readJsonSafe<PersistedExceptionsState>(this.statePath);
    if (existing && existing.items && typeof existing.items === "object") {
      return existing;
    }
    return {
      apiVersion: "software-factory/v1",
      kind: "ExceptionsState",
      updatedAt: new Date(this.now()).toISOString(),
      items: {},
    };
  }

  private saveState(state: PersistedExceptionsState): void {
    state.updatedAt = new Date(this.now()).toISOString();
    writeJsonAtomic(this.statePath, state);
  }

  private applyPersistedState(item: ExceptionItem, persisted: PersistedExceptionsState): ExceptionItem {
    const entry = persisted.items[item.id];
    if (!entry) return item;
    return {
      ...item,
      acknowledged: entry.acknowledged,
      resolved: entry.resolved,
      ...(entry.acknowledgedAt ? { acknowledgedAt: entry.acknowledgedAt } : {}),
      ...(entry.resolvedAt ? { resolvedAt: entry.resolvedAt } : {}),
      ...(entry.resolutionAction ? { resolutionAction: entry.resolutionAction } : {}),
      ...(entry.replanHint ? { replanHint: entry.replanHint } : {}),
      ...(entry.note
        ? { metadata: { ...(item.metadata ?? {}), note: entry.note } }
        : {}),
    };
  }

  private scanAll(filter?: Pick<
    ExceptionFilter,
    "blockedWaitThresholdMs" | "nowMs" | "poolSnapshot" | "watchdogAlerts" | "reconciliationRecords"
  >): ExceptionItem[] {
    const nowMs = filter?.nowMs ?? this.now();
    const nowIso = new Date(nowMs).toISOString();
    const waitThresholdMs = filter?.blockedWaitThresholdMs ?? this.blockedWaitThresholdMs;
    const persisted = this.loadState();
    const rawItems: ExceptionItem[] = [];

    const enabledFactories = this.kernel.factories.list().filter((f) => f.enabled && f.valid);
    const sessionIndex = new Map<string, SessionSummary>();

    const externalRecs = [
      ...(this.getReconciliationRecords?.() ?? []),
      ...(filter?.reconciliationRecords ?? []),
    ];

    for (const factory of enabledFactories) {
      const sessions = this.kernel.sessions.list({ factoryId: factory.id });
      for (const s of sessions) {
        sessionIndex.set(`${factory.id}::${s.sessionId}`, s);
      }

      const diskRecs = readDiskReconciliationRecords(factory.runsDir, factory.id);
      const factoryRecs = new Map<string, ReconciliationRecordLike>();
      for (const rec of [...diskRecs, ...externalRecs.filter((r) => !r.factoryId || r.factoryId === factory.id)]) {
        if (rec.status === "discarded" || rec.status === "resolved") continue;
        if (rec.classification && rec.classification !== "needs_reconciliation") continue;
        factoryRecs.set(rec.runId, { ...rec, factoryId: rec.factoryId || factory.id });
      }

      const reconciledRunIds = new Set<string>(factoryRecs.keys());

      for (const rec of factoryRecs.values()) {
        const session = sessionIndex.get(`${factory.id}::${rec.runId}`);
        rawItems.push({
          id: `exc:reconciliation:${factory.id}:${rec.runId}`,
          severity: "critical",
          category: "needs_reconciliation",
          factoryId: factory.id,
          ...(rec.projectId || session?.projectId ? { projectId: rec.projectId ?? session?.projectId } : {}),
          ...(rec.requirementId || session?.requirementId
            ? { requirementId: rec.requirementId ?? session?.requirementId }
            : {}),
          ...(rec.specId || session?.specId ? { specId: rec.specId ?? session?.specId } : {}),
          runId: rec.runId,
          summary: `Run '${rec.runId}' needs reconciliation (${rec.reason ?? "unclean crash or dirty worktree"})`,
          rootCauseHint:
            `Last stage '${rec.lastStage ?? session?.currentStage ?? "unknown"}'` +
            `; dirtyFiles=${rec.dirtyFiles?.length ?? 0}, sideEffects=${rec.sideEffectsCount ?? 0}.`,
          suggestedActions:
            rec.suggestedActions && rec.suggestedActions.length > 0
              ? [...rec.suggestedActions]
              : ["replan", "discard_and_retry", "manual_takeover"],
          createdAt: rec.detectedAt ?? session?.updatedAt ?? session?.startedAt ?? nowIso,
          acknowledged: false,
          resolved: false,
          metadata: {
            dirtyFiles: rec.dirtyFiles ?? [],
            sideEffectsCount: rec.sideEffectsCount ?? 0,
            ...(rec.lastStage ? { lastStage: rec.lastStage } : {}),
          },
        });
      }

      for (const session of sessions) {
        const rawStatus = session.status as string;

        if (rawStatus === "needs_reconciliation" && !reconciledRunIds.has(session.sessionId)) {
          reconciledRunIds.add(session.sessionId);
          rawItems.push({
            id: `exc:reconciliation:${factory.id}:${session.sessionId}`,
            severity: "critical",
            category: "needs_reconciliation",
            factoryId: factory.id,
            ...(session.projectId ? { projectId: session.projectId } : {}),
            ...(session.requirementId ? { requirementId: session.requirementId } : {}),
            specId: session.specId,
            runId: session.sessionId,
            summary: `Run '${session.sessionId}' (${session.specId}) needs reconciliation`,
            rootCauseHint: session.error?.trim() || `Stopped during stage '${session.currentStage}' with side effects.`,
            suggestedActions: ["replan", "discard_and_retry", "manual_takeover"],
            createdAt: session.updatedAt ?? session.startedAt,
            acknowledged: false,
            resolved: false,
          });
          continue;
        }

        if (session.status === "paused_for_approval") {
          const actions = session.actions;
          if (actions?.kind === "preview" || actions?.kind === "superseded") continue;
          const newerPassedRunId = actions?.kind === "compare" ? actions.relatedRunId : undefined;
          const canApprove = actions?.kind === "approval";
          rawItems.push({
            id: `exc:approval:${factory.id}:${session.sessionId}`,
            severity: newerPassedRunId ? "info" : "warning",
            category: "approval_required",
            factoryId: factory.id,
            ...(session.projectId ? { projectId: session.projectId } : {}),
            ...(session.requirementId ? { requirementId: session.requirementId } : {}),
            specId: session.specId,
            runId: session.sessionId,
            summary: !canApprove ? actions?.nextAction ?? "Inspect waiting snapshot" : `Run '${session.sessionId}' (${session.specId}) is paused for human approval (${session.wait?.reason ?? "approval"})`,
            rootCauseHint: actions?.kind === "unavailable" ? actions.nextAction : newerPassedRunId ? `Newer run '${newerPassedRunId}' passed locally for this requirement and spec. Compare both before approving.` :
              `Stage '${session.currentStage}' requires explicit human decision${session.wait?.nodeId ? ` for node '${session.wait.nodeId}'` : ""}.`,
            suggestedActions: canApprove ? ["review_and_approve", "reject_run"] : ["inspect_logs"],
            createdAt: session.wait?.since ?? session.updatedAt ?? session.startedAt,
            acknowledged: false,
            resolved: false,
            metadata: { canApprove, approvalId: session.wait?.approvalId, waitReason: session.wait?.reason, newerPassedRunId },
          });
          continue;
        }

        if (session.status === "waiting_inputs" && !reconciledRunIds.has(session.sessionId)) {
          const sinceIso = session.wait?.since ?? session.updatedAt ?? session.startedAt;
          const sinceMs = Date.parse(sinceIso);
          const ageMs = Number.isFinite(sinceMs) ? Math.max(0, nowMs - sinceMs) : 0;
          const unmetError = hasUnmetWaitError(session);
          if (ageMs >= waitThresholdMs || unmetError) {
            const gapSummary = session.wait?.gaps?.length
              ? session.wait.gaps.map((g) => `${g.owner}(${g.inputs.join(",")})`).join("; ")
              : "";
            rawItems.push({
              id: `exc:blocked_wait:${factory.id}:${session.sessionId}`,
              severity: unmetError ? "critical" : "warning",
              category: "blocked_wait",
              factoryId: factory.id,
              ...(session.projectId ? { projectId: session.projectId } : {}),
              ...(session.requirementId ? { requirementId: session.requirementId } : {}),
              specId: session.specId,
              runId: session.sessionId,
              summary: `Run '${session.sessionId}' (${session.specId}) is blocked waiting for ${session.wait?.reason ?? "inputs"}`,
              rootCauseHint:
                session.error?.trim() ||
                (gapSummary ? `Waiting on: ${gapSummary}` : `Waiting duration (${Math.round(ageMs / 1000)}s) exceeded threshold.`),
              suggestedActions: ["provide_missing_inputs", "cancel_run"],
              createdAt: sinceIso,
              acknowledged: false,
              resolved: false,
              metadata: {
                waitReason: session.wait?.reason,
                ageMs,
                unmetError,
              },
            });
          }
          continue;
        }

        if (
          (rawStatus === "failed" || rawStatus.startsWith("failed_") || rawStatus === "blocked_red_gate") &&
          !reconciledRunIds.has(session.sessionId)
        ) {
          rawItems.push({
            id: `exc:run_failed:${factory.id}:${session.sessionId}`,
            severity: "critical",
            category: "run_failed",
            factoryId: factory.id,
            ...(session.projectId ? { projectId: session.projectId } : {}),
            ...(session.requirementId ? { requirementId: session.requirementId } : {}),
            specId: session.specId,
            runId: session.sessionId,
            summary: `Run '${session.sessionId}' (${session.specId}) failed (${session.status})`,
            rootCauseHint: session.error?.trim() || `Failed at stage '${session.currentStage}' with status '${session.status}'.`,
            suggestedActions: ["inspect_logs", "replan_hint", "retry_work_order"],
            createdAt: session.updatedAt ?? session.startedAt,
            acknowledged: false,
            resolved: false,
            metadata: { status: session.status, stage: session.currentStage },
          });
        }
      }

      for (const candidate of readCandidateApprovals(factory.runsDir, factory.id)) {
        rawItems.push({
          id: `exc:candidate_approval:${factory.id}:${candidate.specId}`,
          severity: candidate.riskLevel === "red" ? "critical" : "warning",
          category: "approval_required",
          factoryId: factory.id,
          ...(candidate.projectId ? { projectId: candidate.projectId } : {}),
          ...(candidate.requirementId ? { requirementId: candidate.requirementId } : {}),
          specId: candidate.specId,
          summary: `Candidate WorkOrder '${candidate.specId}' (${candidate.riskLevel ?? "yellow"}) requires approval`,
          rootCauseHint: "Risk-gated requirement decomposition held candidate specification before enqueue.",
          suggestedActions: ["review_candidate", "approve_candidate", "reject_candidate"],
          createdAt: candidate.createdAt ?? nowIso,
          acknowledged: false,
          resolved: false,
          metadata: {
            kind: "candidate_work_order",
            candidatePath: candidate.filePath,
            riskLevel: candidate.riskLevel ?? "yellow",
          },
        });
      }

      for (const planRec of listParallelPlansInRunsDir(factory.runsDir, { factoryId: factory.id })) {
        const conflict = planRec.conflict;
        const escalated =
          planRec.status === "conflict_escalated" ||
          conflict?.requiresHumanDecision === true ||
          conflict?.classification === "escalate_human";
        if (!escalated) continue;
        const taskId = conflict?.taskId ?? "unknown";
        rawItems.push({
          id: `exc:parallel_conflict:${factory.id}:${planRec.plan.planId}:${taskId}`,
          severity: "critical",
          category: "approval_required",
          factoryId: factory.id,
          projectId: planRec.plan.projectId,
          requirementId: planRec.plan.requirementId,
          ...(conflict?.specId ? { specId: conflict.specId } : {}),
          summary: `Parallel plan '${planRec.plan.planId}' merge conflict on '${taskId}' requires human decision`,
          rootCauseHint:
            conflict?.message ??
            `Merge conflict on branch '${conflict?.branch ?? "unknown"}' escalated for human decision.`,
          suggestedActions: ["manual_conflict_resolution", "rollback_branch", "abort_integration"],
          createdAt: planRec.updatedAt || planRec.createdAt || nowIso,
          acknowledged: false,
          resolved: false,
          metadata: {
            kind: "parallel_merge_conflict",
            planId: planRec.plan.planId,
            taskId,
            ...(conflict?.branch ? { branch: conflict.branch } : {}),
            classification: conflict?.classification ?? "escalate_human",
            requiresHumanDecision: true,
            conflictingFiles: conflict?.conflictingFiles ?? [],
            forbiddenMatchedFiles: conflict?.forbiddenMatchedFiles ?? [],
            highRiskMatchedFiles: conflict?.highRiskMatchedFiles ?? [],
            reasons: conflict?.reasons ?? [],
          },
        });
      }
    }

    const poolSnapshot = filter?.poolSnapshot ?? this.getPoolSnapshot?.();
    if (poolSnapshot?.circuits) {
      for (const [circuitKey, circuit] of Object.entries(poolSnapshot.circuits)) {
        if (!circuit || circuit.state !== "open") continue;
        const trips = circuit.tripCount ?? 1;
        rawItems.push({
          id: `exc:circuit:${circuitKey}`,
          severity: trips >= 3 ? "critical" : "warning",
          category: "circuit_open",
          factoryId: circuit.factoryId ?? "_global",
          summary: `Circuit breaker open for '${circuitKey}' (trips=${trips})`,
          rootCauseHint:
            circuit.lastError?.trim() ||
            (circuit.cooldownUntil ? `Cooling down until ${circuit.cooldownUntil}` : "Repeated provider/model failures"),
          suggestedActions: ["wait_cooldown", "reset_circuit", "switch_fallback"],
          createdAt: circuit.openedAt ?? circuit.lastFailureAt ?? poolSnapshot.updatedAt ?? nowIso,
          acknowledged: false,
          resolved: false,
          metadata: {
            circuitKey,
            tripCount: trips,
            consecutiveFailures: circuit.consecutiveFailures ?? 0,
            cooldownUntil: circuit.cooldownUntil ?? null,
          },
        });
      }
    }

    const ownerAlerts: WatchdogAlertLike[] = [];
    for (const s of sessionIndex.values()) {
      if (s.health?.reason === "reconciliation_required") continue;
      if (s.health?.status !== "needs_reconciliation" && s.health?.status !== "unconfirmed") continue;
      ownerAlerts.push({
        factoryId: s.factoryId, runId: s.sessionId, stage: s.currentStage,
        status: s.health.status === "needs_reconciliation" ? "owner_dead" : "owner_unconfirmed",
        detectedAt: s.health.lastActivityAt ?? s.updatedAt,
        reason: "Check the execution owner, descendants, resource leases and external effects before takeover.",
      });
    }
    const alerts = [
      ...(this.getWatchdogAlerts?.() ?? []),
      ...(filter?.watchdogAlerts ?? []),
      ...ownerAlerts,
    ];
    for (const alert of alerts) {
      const alertKind = alert.status ?? alert.classification;
      if (
        alertKind !== "stalled" &&
        alertKind !== "owner_dead" &&
        alertKind !== "owner_unconfirmed" &&
        alertKind !== "timeout" &&
        alertKind !== "remote_unreachable"
      ) {
        continue;
      }
      const factoryId = alert.factoryId ?? "_global";
      const session = alert.factoryId ? sessionIndex.get(`${alert.factoryId}::${alert.runId}`) : undefined;
      const checkOwner = alertKind === "owner_dead" || alertKind === "owner_unconfirmed";
      if (checkOwner && session && (session.status !== "running" ||
          session.health?.status !== (alertKind === "owner_dead" ? "needs_reconciliation" : "unconfirmed"))) continue;
      if (!checkOwner && (session?.health?.status === "unconfirmed" || session?.health?.status === "needs_reconciliation")) continue;
      rawItems.push({
        id: alert.id?.trim() || `exc:watchdog:${factoryId}:${alert.runId}:${alertKind}`,
        severity: alertKind === "owner_dead" || alertKind === "timeout" ? "critical" : "warning",
        category: "watchdog_stall",
        factoryId,
        ...(alert.projectId || session?.projectId ? { projectId: alert.projectId ?? session?.projectId } : {}),
        ...(alert.requirementId || session?.requirementId
          ? { requirementId: alert.requirementId ?? session?.requirementId }
          : {}),
        ...(alert.specId || session?.specId ? { specId: alert.specId ?? session?.specId } : {}),
        runId: alert.runId,
        summary: `Watchdog '${alertKind}' on run '${alert.runId}'${alert.stage ? ` (stage=${alert.stage})` : ""}`,
        rootCauseHint: alert.message?.trim() || alert.reason?.trim() || `Watchdog detected '${alertKind}' condition.`,
        suggestedActions:
          checkOwner
            ? ["inspect_heartbeat", "inspect_logs"]
            : ["inspect_heartbeat", "cancel_run"],
        createdAt: alert.detectedAt ?? alert.updatedAt ?? nowIso,
        acknowledged: false,
        resolved: false,
        metadata: {
          alertKind,
          ...(alert.stage ? { stage: alert.stage } : {}),
          ...(alert.nodeId ? { nodeId: alert.nodeId } : {}),
          ...(alert.silentMs !== undefined ? { silentMs: alert.silentMs } : {}),
        },
      });
    }

    const deduped = new Map<string, ExceptionItem>();
    for (const item of rawItems) {
      const hydrated = this.applyPersistedState(item, persisted);
      deduped.set(hydrated.id, hydrated);
      this.cachedItems.set(hydrated.id, hydrated);
    }

    return Array.from(deduped.values()).sort((a, b) => {
      const sevDiff = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
      if (sevDiff !== 0) return sevDiff;
      const timeDiff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
      if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
      return a.id.localeCompare(b.id);
    });
  }

  list(filter?: ExceptionFilter): ExceptionItem[] {
    const items = this.scanAll(filter);
    const includeResolved = filter?.resolved !== undefined ? true : Boolean(filter?.includeResolved);
    const severities = filter?.severity
      ? new Set(Array.isArray(filter.severity) ? filter.severity : [filter.severity])
      : undefined;
    const categories = filter?.category
      ? new Set(Array.isArray(filter.category) ? filter.category : [filter.category])
      : undefined;

    return items.filter((item) => {
      if (!includeResolved && item.resolved) return false;
      if (filter?.resolved !== undefined && item.resolved !== filter.resolved) return false;
      if (filter?.acknowledged !== undefined && item.acknowledged !== filter.acknowledged) return false;
      if (filter?.factoryId && item.factoryId !== filter.factoryId) return false;
      if (filter?.projectId && item.projectId !== filter.projectId) return false;
      if (filter?.requirementId && item.requirementId !== filter.requirementId) return false;
      if (filter?.specId && item.specId !== filter.specId) return false;
      if (filter?.runId && item.runId !== filter.runId) return false;
      if (severities && !severities.has(item.severity)) return false;
      if (categories && !categories.has(item.category)) return false;
      return true;
    });
  }

  get(
    id: string,
    scanOpts?: Pick<
      ExceptionFilter,
      "blockedWaitThresholdMs" | "nowMs" | "poolSnapshot" | "watchdogAlerts" | "reconciliationRecords"
    >
  ): ExceptionItem | undefined {
    const live = this.scanAll(scanOpts).find((item) => item.id === id);
    if (live) return live;
    const cached = this.cachedItems.get(id);
    if (!cached) return undefined;
    const hydrated = this.applyPersistedState(cached, this.loadState());
    this.cachedItems.set(id, hydrated);
    return hydrated;
  }

  acknowledge(id: string): ExceptionItem {
    const item = this.get(id);
    if (!item) {
      throw new Error(`Exception item not found: ${id}`);
    }
    const nowIso = new Date(this.now()).toISOString();
    const state = this.loadState();
    const prev = state.items[id];
    state.items[id] = {
      ...prev,
      acknowledged: true,
      acknowledgedAt: prev?.acknowledgedAt ?? nowIso,
      resolved: prev?.resolved ?? false,
    };
    this.saveState(state);
    const updated = this.applyPersistedState(item, state);
    this.cachedItems.set(id, updated);
    return updated;
  }

  async resolve(id: string, action: string, opts?: ResolveExceptionOptions): Promise<ExceptionItem> {
    const item = this.get(id, opts);
    if (!item) {
      throw new Error(`Exception item not found: ${id}`);
    }
    const normalizedAction = action.trim();
    if (!normalizedAction) {
      throw new Error("Exception resolution action must be non-empty");
    }

    if (item.category === "approval_required" && APPROVAL_BYPASS_ACTIONS.has(normalizedAction.toLowerCase())) {
      throw new Error("Cannot bypass human approval via ExceptionCenter.resolve; use the explicit approval API.");
    }

    if (normalizedAction === "acknowledge") {
      return this.acknowledge(id);
    }

    if (item.category === "approval_required") {
      throw new Error(
        `Approval exception '${id}' cannot be resolved directly via ExceptionCenter action '${normalizedAction}'.`
      );
    }

    if (normalizedAction === "discard_reconciliation") {
      await opts?.onDiscardReconciliation?.(item, opts);
    } else if (normalizedAction === "replan_hint") {
      const hint = opts?.replanHint?.trim() || opts?.note?.trim() || "replan_requested";
      await opts?.onReplanHint?.(item, hint, opts);
    } else if (normalizedAction === "reset_circuit") {
      const circuitKey = String(item.metadata?.circuitKey ?? "");
      if (!circuitKey) {
        throw new Error(`Exception '${id}' has no circuit key to reset`);
      }
      await opts?.onResetCircuit?.(circuitKey, item);
    } else if (normalizedAction === "cancel_run") {
      if (!item.runId) {
        throw new Error(`Exception '${id}' has no runId to cancel`);
      }
      await opts?.onCancelRun?.(item.runId, item.factoryId, item);
    } else if (opts?.onAction) {
      await opts.onAction(item, normalizedAction, opts);
    } else {
      throw new Error(`Unsupported exception resolution action: ${normalizedAction}`);
    }

    const nowIso = new Date(this.now()).toISOString();
    const state = this.loadState();
    const prev = state.items[id];
    const hintText = opts?.replanHint?.trim();
    const noteText = opts?.note?.trim();
    state.items[id] = {
      ...prev,
      acknowledged: true,
      acknowledgedAt: prev?.acknowledgedAt ?? nowIso,
      resolved: true,
      resolvedAt: nowIso,
      resolutionAction: normalizedAction,
      ...(hintText ? { replanHint: hintText } : {}),
      ...(noteText ? { note: noteText } : {}),
    };
    this.saveState(state);

    const updated = this.applyPersistedState(item, state);
    this.cachedItems.set(id, updated);
    return updated;
  }
}
