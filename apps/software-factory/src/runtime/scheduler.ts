import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { advanceFlow } from "../compositions/api.js";
import { sessionIdFor } from "../compositions/session.js";
import { FlowStore } from "../compositions/store.js";
import { writeJsonAtomic } from "../engine/gate.js";
import type { SoftwareFactoryKernel } from "../kernel/kernel.js";
import { getReadyTasks, type DagTaskStatus } from "../parallel/dag.js";
import { claim } from "../state/actions.js";
import { isProcessInstanceAlive, parseLockOwner } from "./process-instance.js";
import type { SignalResult } from "../state/signals.js";
import type { FactoryEvent, FactoryEventType, FactorySummary, RunWait, SessionSummary } from "../types.js";
import { isActiveSession } from "./watchdog.js";
import { PENDING_RECOVERY } from "./recovery-check.js";
import { readFactoryQueueFile } from "./queue.js";
import { hasReconciliationMarker } from "./recovery.js";

export const DEFAULT_SCHEDULER_INTERVAL_MS = 5000;
export const DEFAULT_MAX_CONCURRENT_RUNS = 4;

const SCHEDULER_EVENT_TYPES: FactoryEventType[] = [
  "session.completed",
  "session.failed",
  "session.cancelled",
  "project.upserted",
  "session.created",
  "session.paused",
  "flow.updated",
  "parallel.planned",
  "parallel.task_updated",
];

type ResumableWaitReason =
  | "dependencies"
  | "resources"
  | "external_inputs"
  | "verifier_environment";

const RESUMABLE_WAIT_REASONS = new Set<ResumableWaitReason>([
  "dependencies",
  "resources",
  "external_inputs",
  "verifier_environment",
]);

function isResumableWaitReason(reason: RunWait["reason"] | undefined): reason is ResumableWaitReason {
  return reason !== undefined && RESUMABLE_WAIT_REASONS.has(reason as ResumableWaitReason);
}

export interface PoolCheckContext {
  requiresProvider?: boolean;
  factoryId: string;
  runningCount: number;
  maxConcurrentRuns: number;
}

export interface PoolCheckResult {
  available: boolean;
  reason?: string;
  availableSlots?: number;
}

export interface DispatchPolicyContext {
  requiresProvider?: boolean;
  kind: "resume_waiting" | "queued_run" | "queued_spec" | "parallel_task" | "flow_node";
  factoryId: string;
  runId?: string;
  planId?: string;
  specId?: string;
  specPath?: string;
  projectId?: string;
  waitReason?: string;
  runningCount: number;
  maxConcurrentRuns: number;
}

export interface DispatchPolicyDecision {
  allow: boolean;
  reason?: string;
}

export interface QueuedCandidate {
  id?: string;
  factoryId?: string;
  specPath: string;
  specId?: string;
  runId?: string;
  projectId?: string;
  mode?: "run" | "plan";
  status?: "ready" | "queued" | "dispatched" | "skipped";
}

export interface SchedulerDispatchResult {
  kind: "resume_waiting" | "queued_run" | "queued_spec" | "parallel_task" | "flow_node";
  factoryId: string;
  runId: string;
  planId?: string;
  specId?: string;
  outcome: "dispatched" | "waiting" | "deferred" | "skipped" | "error";
  signalResult?: SignalResult;
  reason?: string;
  error?: string;
}

export interface SchedulerTickSummary {
  tick: number;
  ts: string;
  triggerEventType?: FactoryEventType;
  activeFactories: string[];
  dispatched: SchedulerDispatchResult[];
  deferred: SchedulerDispatchResult[];
  /** Includes reserved slots for unconfirmed executions, for compatibility. */
  runningCount: number;
  activeCount: number;
  heldCount: number;
}

export interface SchedulerStatus {
  running: boolean;
  holderPid: number | null;
  lockPath: string;
  lastTickAt: string | null;
  ticks: number;
  dispatchedCount: number;
  deferredCount: number;
  activeFactories: string[];
}

export interface AutonomousSchedulerOptions {
  kernel: SoftwareFactoryKernel;
  intervalMs?: number;
  maxConcurrentRuns?: number;
  factoryIds?: string[];
  lockPath?: string;
  now?: () => Date;
  poolCheck?: (
    ctx: PoolCheckContext
  ) => Promise<PoolCheckResult | boolean> | PoolCheckResult | boolean;
  dispatchPolicy?: (
    ctx: DispatchPolicyContext
  ) => Promise<DispatchPolicyDecision | boolean> | DispatchPolicyDecision | boolean;
  listQueuedCandidates?: (
    factoryId: string
  ) => Promise<QueuedCandidate[]> | QueuedCandidate[];
  onTick?: (summary: SchedulerTickSummary) => void | Promise<void>;
  onDispatch?: (result: SchedulerDispatchResult) => void | Promise<void>;
  onError?: (error: unknown) => void;
}

export function resolveSchedulerLockPath(homeDir: string): string {
  return path.join(path.resolve(homeDir), "scheduler.lock");
}

export function readSchedulerLockHolder(lockPath: string): number | null {
  if (!fs.existsSync(lockPath)) return null;
  try {
    const raw = fs.readFileSync(lockPath, "utf8").trim();
    if (!raw) return null;
    const parsed = parseLockOwner(raw);
    if (!parsed) return null;
    if (parsed.instanceId && isProcessInstanceAlive(parsed.instanceId) === false) return null;
    try {
      process.kill(parsed.pid, 0);
      return parsed.pid;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "EPERM" ? parsed.pid : null;
    }
  } catch {
    return null;
  }
}

function normalizePoolCheck(res: PoolCheckResult | boolean): PoolCheckResult {
  if (typeof res === "boolean") {
    return { available: res };
  }
  return res;
}

function normalizeDispatchPolicy(res: DispatchPolicyDecision | boolean): DispatchPolicyDecision {
  if (typeof res === "boolean") {
    return { allow: res };
  }
  return res;
}

function markFactoryQueueItemDispatched(
  queueInfo: { filePath: string; isWrapped: boolean; items: QueuedCandidate[] },
  candidate: QueuedCandidate,
  runId: string
): void {
  const idx = queueInfo.items.findIndex(
    (item) =>
      item === candidate ||
      (candidate.id && item.id === candidate.id) ||
      (item.specPath === candidate.specPath && (!item.status || item.status === "ready" || item.status === "queued"))
  );
  if (idx < 0) return;
  queueInfo.items[idx] = {
    ...queueInfo.items[idx]!,
    status: "dispatched",
    runId,
  };
  writeJsonAtomic(
    queueInfo.filePath,
    queueInfo.isWrapped ? { items: queueInfo.items } : queueInfo.items
  );
}

export class AutonomousScheduler {
  private readonly kernel: SoftwareFactoryKernel;
  private readonly intervalMs: number;
  private readonly maxConcurrentRuns: number;
  private readonly factoryIds?: Set<string>;
  private readonly lockPath: string;
  private readonly now: () => Date;
  private readonly poolCheck?: AutonomousSchedulerOptions["poolCheck"];
  private readonly dispatchPolicy?: AutonomousSchedulerOptions["dispatchPolicy"];
  private readonly listQueuedCandidates?: AutonomousSchedulerOptions["listQueuedCandidates"];
  private readonly onTick?: AutonomousSchedulerOptions["onTick"];
  private readonly onDispatch?: AutonomousSchedulerOptions["onDispatch"];
  private readonly onError?: AutonomousSchedulerOptions["onError"];

  private running = false;
  private lockRelease: (() => void) | null = null;
  private timer: NodeJS.Timeout | null = null;
  private unsubscribe: (() => void) | null = null;

  private tickPromise: Promise<SchedulerTickSummary> | null = null;
  private pendingEvents: Array<FactoryEvent | undefined> = [];
  private readonly flowChildren = new Map<string, string>();
  private readonly inFlightTasks = new Map<string, Promise<void>>();
  private readonly dispatchedQueuedDirs = new Set<string>();

  private lastTickAt: string | null = null;
  private ticks = 0;
  private dispatchedCount = 0;
  private deferredCount = 0;
  private activeFactories: string[] = [];

  constructor(opts: AutonomousSchedulerOptions) {
    this.kernel = opts.kernel;
    this.intervalMs = opts.intervalMs ?? DEFAULT_SCHEDULER_INTERVAL_MS;
    this.maxConcurrentRuns = opts.maxConcurrentRuns ?? DEFAULT_MAX_CONCURRENT_RUNS;
    this.factoryIds = opts.factoryIds ? new Set(opts.factoryIds) : undefined;
    this.lockPath = opts.lockPath ? path.resolve(opts.lockPath) : resolveSchedulerLockPath(opts.kernel.homeDir);
    this.now = opts.now ?? (() => new Date());
    this.poolCheck = opts.poolCheck;
    this.dispatchPolicy = opts.dispatchPolicy;
    this.listQueuedCandidates = opts.listQueuedCandidates;
    this.onTick = opts.onTick;
    this.onDispatch = opts.onDispatch;
    this.onError = opts.onError;
  }

  start(): void {
    if (this.running) return;
    const release = claim(this.lockPath);
    this.lockRelease = release;
    this.running = true;

    this.unsubscribe = this.kernel.eventBus.subscribe(
      { types: SCHEDULER_EVENT_TYPES },
      (event) => {
        if (!this.running) return;
        void this.scheduleBackgroundTick(event);
      }
    );

    this.timer = setInterval(() => {
      if (!this.running) return;
      void this.scheduleBackgroundTick(undefined);
    }, this.intervalMs);
    this.timer.unref();

    void this.scheduleBackgroundTick(undefined);
  }

  async stop(): Promise<void> {
    this.running = false;
    this.pendingEvents.length = 0;

    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }

    if (this.tickPromise) {
      try {
        await this.tickPromise;
      } catch {
        // Ignore tick error during shutdown
      }
    }

    this.releaseOwnedLock();
  }

  async idle(): Promise<void> {
    while (this.tickPromise || this.inFlightTasks.size > 0) {
      if (this.tickPromise) {
        try {
          await this.tickPromise;
        } catch {
          // Propagate errors via onError / caller
        }
      }
      if (this.inFlightTasks.size > 0) {
        await Promise.allSettled([...this.inFlightTasks.values()]);
      }
    }
  }

  getStatus(): SchedulerStatus {
    return {
      running: this.running,
      holderPid: this.running ? process.pid : readSchedulerLockHolder(this.lockPath),
      lockPath: this.lockPath,
      lastTickAt: this.lastTickAt,
      ticks: this.ticks,
      dispatchedCount: this.dispatchedCount,
      deferredCount: this.deferredCount,
      activeFactories: [...this.activeFactories],
    };
  }

  async tickOnce(opts?: {
    event?: FactoryEvent;
    waitForInFlight?: boolean;
  }): Promise<SchedulerTickSummary> {
    const waitForInFlight = opts?.waitForInFlight ?? true;
    const execute = async () => {
      let tempRelease: (() => void) | null = null;
      if (!this.lockRelease) {
        tempRelease = claim(this.lockPath);
      }
      try {
        return await this.runTick(opts?.event, waitForInFlight);
      } finally {
        if (tempRelease) {
          try {
            tempRelease();
          } catch {
            // Ignore already removed lock
          }
        }
      }
    };

    if (this.tickPromise) {
      await this.tickPromise.catch(() => undefined);
    }

    const p = execute();
    this.tickPromise = p;
    try {
      return await p;
    } finally {
      if (this.tickPromise === p) {
        this.tickPromise = null;
      }
      this.drainPendingEvents();
    }
  }

  private drainPendingEvents(): void {
    if (!this.running || this.pendingEvents.length === 0) return;
    const next = this.pendingEvents.shift();
    if (next === undefined && this.pendingEvents.length > 0) {
      const firstDefined = this.pendingEvents.find((e) => e !== undefined);
      this.pendingEvents.length = 0;
      void this.scheduleBackgroundTick(firstDefined);
    } else {
      void this.scheduleBackgroundTick(next);
    }
  }

  private releaseOwnedLock(): void {
    if (!this.lockRelease) return;
    const rel = this.lockRelease;
    this.lockRelease = null;
    try {
      rel();
    } catch {
      // Ignore already removed lock
    }
  }

  private async scheduleBackgroundTick(event?: FactoryEvent): Promise<void> {
    if (!this.running) return;
    if (this.tickPromise) {
      this.pendingEvents.push(event);
      return;
    }

    const p = this.runTick(event, false)
      .catch((err) => {
        this.onError?.(err);
        return {
          tick: this.ticks,
          ts: this.now().toISOString(),
          activeFactories: [...this.activeFactories],
          dispatched: [],
          deferred: [],
          runningCount: 0, heldCount: 0, activeCount: 0,
        } satisfies SchedulerTickSummary;
      })
      .finally(() => {
        if (this.tickPromise === p) {
          this.tickPromise = null;
        }
        this.drainPendingEvents();
      });

    this.tickPromise = p;
    await p;
  }

  private listEnabledFactories(): FactorySummary[] {
    return this.kernel.factories
      .list()
      .filter((f) => f.enabled && f.valid && (!this.factoryIds || this.factoryIds.has(f.id)));
  }

  private matchesEventForWaitingRow(
    row: SessionSummary,
    event: FactoryEvent,
    rowsByFactory: Map<string, SessionSummary[]>
  ): boolean {
    if (!row.wait) return false;
    if (event.type === "session.paused") {
      if (event.factoryId === row.factoryId && event.sessionId === row.sessionId) {
        return false;
      }
      return row.wait.reason === "resources";
    }
    if (event.type === "project.upserted") {
      return (
        row.factoryId === event.factoryId &&
        row.wait.reason === "external_inputs" &&
        row.projectId === event.payload.projectId
      );
    }
    if (event.type === "session.completed") {
      if (row.wait.reason === "dependencies") {
        if (row.factoryId !== event.factoryId) return false;
        const factoryRows = rowsByFactory.get(row.factoryId) ?? [];
        const upstream = event.sessionId
          ? factoryRows.find((s) => s.sessionId === event.sessionId)
          : undefined;
        return (
          upstream?.status === "passed" &&
          upstream.projectId === row.projectId &&
          upstream.requirementId === row.requirementId &&
          row.wait.gaps.some((g) => g.inputs.includes(upstream.specId))
        );
      }
      return row.wait.reason === "resources" || row.wait.reason === "verifier_environment";
    }
    if (event.type === "session.failed" || event.type === "session.cancelled") {
      return row.wait.reason === "resources" || row.wait.reason === "verifier_environment";
    }
    if (event.type === "session.created") {
      return false;
    }
    return false;
  }

  private async checkDispatchAdmission(ctx: DispatchPolicyContext): Promise<{
    allowed: boolean;
    reason?: string;
  }> {
    if (ctx.runningCount >= ctx.maxConcurrentRuns) {
      return {
        allowed: false,
        reason: `Concurrency limit reached (${ctx.runningCount}/${ctx.maxConcurrentRuns})`,
      };
    }

    if (this.poolCheck) {
      const poolRes = normalizePoolCheck(
        await this.poolCheck({
          factoryId: ctx.factoryId,
          ...(ctx.requiresProvider !== undefined ? { requiresProvider: ctx.requiresProvider } : {}),
          runningCount: ctx.runningCount,
          maxConcurrentRuns: ctx.maxConcurrentRuns,
        })
      );
      if (!poolRes.available || (poolRes.availableSlots !== undefined && poolRes.availableSlots <= 0)) {
        return {
          allowed: false,
          reason: poolRes.reason || "Agent pool check rejected dispatch",
        };
      }
    }

    if (this.dispatchPolicy) {
      const policyRes = normalizeDispatchPolicy(await this.dispatchPolicy(ctx));
      if (!policyRes.allow) {
        return {
          allowed: false,
          reason: policyRes.reason || "Dispatch policy rejected dispatch",
        };
      }
    }

    return { allowed: true };
  }

  private async emitDispatch(item: SchedulerDispatchResult): Promise<void> {
    if (!this.onDispatch) return;
    try {
      await this.onDispatch(item);
    } catch (err) {
      this.onError?.(err);
    }
  }

  private async runTick(
    event: FactoryEvent | undefined,
    waitForInFlight: boolean
  ): Promise<SchedulerTickSummary> {
    const factories = this.listEnabledFactories();
    this.activeFactories = factories.map((f) => f.id);

    const rowsByFactory = new Map<string, SessionSummary[]>();
    const activeKeys = new Set([...this.inFlightTasks.keys()].map(key => this.flowChildren.get(key) ?? key));
    const held = new Set<string>();
    for (const factory of factories) {
      const rows = this.kernel.sessions.list({ factoryId: factory.id });
      rowsByFactory.set(factory.id, rows);
      for (const r of rows) {
        const incomplete = fs.lstatSync(path.join(factory.runsDir, r.sessionId, PENDING_RECOVERY), { throwIfNoEntry: false });
        if (r.status === "running" || r.live || incomplete) {
          const key = `${factory.id}:${r.sessionId}`;
          activeKeys.add(key);
          if (incomplete || !isActiveSession(r)) held.add(key);
        }
      }
    }

    let runningCount = activeKeys.size;
    const dispatched: SchedulerDispatchResult[] = [];
    const deferred: SchedulerDispatchResult[] = [];
    const launchedThisTick: Promise<void>[] = [];

    // 1. Scan waiting_inputs sessions across all enabled factories
    for (const factory of factories) {
      const rows = rowsByFactory.get(factory.id) ?? [];
      for (const row of rows) {
        // HARD INVARIANT: never touch paused_for_approval or non-waiting_inputs
        if (row.status !== "waiting_inputs" || !row.wait) continue;
        if (!isResumableWaitReason(row.wait.reason)) continue;

        const runDir = path.join(factory.runsDir, row.sessionId);
        // HARD INVARIANT: never auto-resume needs_reconciliation runs
        if (hasReconciliationMarker(runDir, row)) continue;

        if (event && !this.matchesEventForWaitingRow(row, event, rowsByFactory)) {
          continue;
        }

        const taskKey = `${factory.id}:${row.sessionId}`;
        if (this.inFlightTasks.has(taskKey)) continue;

        const admission = await this.checkDispatchAdmission({
          kind: "resume_waiting",
          factoryId: factory.id,
          runId: row.sessionId,
          specId: row.specId,
          specPath: row.specPath,
          projectId: row.projectId,
          waitReason: row.wait.reason,
          runningCount,
          maxConcurrentRuns: this.maxConcurrentRuns,
        });

        if (!admission.allowed) {
          this.deferredCount += 1;
          const item: SchedulerDispatchResult = {
            kind: "resume_waiting",
            factoryId: factory.id,
            runId: row.sessionId,
            specId: row.specId,
            outcome: "deferred",
            reason: admission.reason,
          };
          deferred.push(item);
          await this.emitDispatch(item);
          continue;
        }

        // Re-verify fresh session state and receiptDigest (watchReadySessions safety invariant)
        let freshState: Awaited<ReturnType<SoftwareFactoryKernel["sessions"]["get"]>>;
        try {
          freshState = await this.kernel.sessions.get(row.sessionId, factory.id, {
            skipExtras: true,
          });
        } catch (err) {
          const item: SchedulerDispatchResult = {
            kind: "resume_waiting",
            factoryId: factory.id,
            runId: row.sessionId,
            specId: row.specId,
            outcome: "error",
            error: err instanceof Error ? err.message : String(err),
          };
          await this.emitDispatch(item);
          continue;
        }

        const trigger = freshState.state.wait?.reason;
        if (
          freshState.state.status !== "waiting_inputs" ||
          !freshState.progress?.receiptDigest ||
          !isResumableWaitReason(trigger) ||
          hasReconciliationMarker(runDir, freshState.state)
        ) {
          continue;
        }

        const receiptDigest = freshState.progress.receiptDigest;
        runningCount += 1;

        const task = (async () => {
          try {
            const signalResult = await this.kernel.sessions.signal({
              factoryId: factory.id,
              runId: row.sessionId,
              trigger,
              eventId: randomUUID(),
              receiptDigest,
            });
            if (signalResult.outcome === "resumed" || signalResult.outcome === "advanced") {
              this.dispatchedCount += 1;
              const item: SchedulerDispatchResult = {
                kind: "resume_waiting",
                factoryId: factory.id,
                runId: row.sessionId,
                specId: row.specId,
                outcome: "dispatched",
                signalResult,
              };
              dispatched.push(item);
              await this.emitDispatch(item);
            } else {
              const item: SchedulerDispatchResult = {
                kind: "resume_waiting",
                factoryId: factory.id,
                runId: row.sessionId,
                specId: row.specId,
                outcome: signalResult.outcome === "waiting" ? "waiting" : "skipped",
                signalResult,
              };
              await this.emitDispatch(item);
            }
          } catch (err) {
            const item: SchedulerDispatchResult = {
              kind: "resume_waiting",
              factoryId: factory.id,
              runId: row.sessionId,
              specId: row.specId,
              outcome: "error",
              error: err instanceof Error ? err.message : String(err),
            };
            this.onError?.(err);
            await this.emitDispatch(item);
          }
        })().finally(() => {
          if (this.inFlightTasks.get(taskKey) === task) {
            this.inFlightTasks.delete(taskKey);
          }
        });

        this.inFlightTasks.set(taskKey, task);
        launchedThisTick.push(task);
      }
    }

    // 2. Scan queued runs & queued candidate specs across enabled factories
    for (const factory of factories) {
      // 2a) On-disk queued session directories (if any run state was persisted with status="queued")
      if (fs.existsSync(factory.runsDir)) {
        for (const ent of fs.readdirSync(factory.runsDir, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          const runDir = path.join(factory.runsDir, ent.name);
          const statePath = path.join(runDir, "state.json");
          const markerPath = path.join(runDir, "queued-dispatched.json");
          if (!fs.existsSync(statePath) || fs.existsSync(markerPath)) continue;
          try {
            const rawState = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
              runId?: string;
              specId?: string;
              specPath?: string;
              projectId?: string;
              status?: string;
              error?: string | null;
              wait?: RunWait;
            };
            if (rawState.status !== "queued" || !rawState.specPath) continue;
            if (hasReconciliationMarker(runDir, rawState)) continue;
            if (this.dispatchedQueuedDirs.has(runDir)) continue;

            const admission = await this.checkDispatchAdmission({
              kind: "queued_run",
              factoryId: factory.id,
              runId: rawState.runId ?? ent.name,
              specId: rawState.specId,
              specPath: rawState.specPath,
              projectId: rawState.projectId,
              runningCount,
              maxConcurrentRuns: this.maxConcurrentRuns,
            });
            if (!admission.allowed) {
              this.deferredCount += 1;
              const item: SchedulerDispatchResult = {
                kind: "queued_run",
                factoryId: factory.id,
                runId: rawState.runId ?? ent.name,
                specId: rawState.specId,
                outcome: "deferred",
                reason: admission.reason,
              };
              deferred.push(item);
              await this.emitDispatch(item);
              continue;
            }

            this.dispatchedQueuedDirs.add(runDir);
            const started = await this.kernel.sessions.start({
              factoryId: factory.id,
              specPath: rawState.specPath,
              wait: false,
            });
            writeJsonAtomic(markerPath, {
              dispatchedAt: this.now().toISOString(),
              startedSessionId: started.sessionId,
            });
            runningCount += 1;
            this.dispatchedCount += 1;
            const item: SchedulerDispatchResult = {
              kind: "queued_run",
              factoryId: factory.id,
              runId: started.sessionId,
              specId: rawState.specId,
              outcome: "dispatched",
            };
            dispatched.push(item);
            await this.emitDispatch(item);
          } catch (err) {
            this.onError?.(err);
          }
        }
      }

      // 2b) Injected queued candidates & optional <factoryRoot>/queue.json
      const queueFile = readFactoryQueueFile(factory.rootDir);
      const fileCandidates = queueFile
        ? queueFile.items.filter(
            (c) => (!c.status || c.status === "ready" || c.status === "queued") && Boolean(c.specPath)
          )
        : [];
      const injectedCandidates = this.listQueuedCandidates
        ? await this.listQueuedCandidates(factory.id)
        : [];

      const allCandidates: Array<{ candidate: QueuedCandidate; fromQueueFile: boolean }> = [
        ...injectedCandidates
          .filter((c) => (!c.status || c.status === "ready" || c.status === "queued") && Boolean(c.specPath))
          .map((candidate) => ({ candidate, fromQueueFile: false })),
        ...fileCandidates.map((candidate) => ({ candidate, fromQueueFile: true })),
      ];

      for (const { candidate, fromQueueFile } of allCandidates) {
        const targetFactoryId = candidate.factoryId ?? factory.id;
        if (targetFactoryId !== factory.id) continue;
        if (candidate.runId && rowsByFactory.get(factory.id)?.some(row => row.sessionId === candidate.runId &&
            (row.status === "running" || row.wait?.reason === "recovery" ||
             hasReconciliationMarker(path.join(factory.runsDir, row.sessionId), row)))) {
          const item = { kind: "queued_spec", factoryId: factory.id, runId: candidate.runId, outcome: "deferred",
            reason: "Existing execution requires reconciliation or explicit resume" } as const;
          this.deferredCount++;
          deferred.push(item);
          await this.emitDispatch(item);
          continue;
        }

        const admission = await this.checkDispatchAdmission({
          kind: "queued_spec",
          factoryId: factory.id,
          runId: candidate.runId,
          specId: candidate.specId,
          specPath: candidate.specPath,
          projectId: candidate.projectId,
          runningCount,
          maxConcurrentRuns: this.maxConcurrentRuns,
        });

        if (!admission.allowed) {
          this.deferredCount += 1;
          const item: SchedulerDispatchResult = {
            kind: "queued_spec",
            factoryId: factory.id,
            runId: candidate.runId ?? candidate.specId ?? candidate.specPath,
            specId: candidate.specId,
            outcome: "deferred",
            reason: admission.reason,
          };
          deferred.push(item);
          await this.emitDispatch(item);
          continue;
        }

        try {
          const started = await this.kernel.sessions.start({
            factoryId: factory.id,
            specPath: candidate.specPath,
            ...(candidate.runId ? { runId: candidate.runId } : {}),
            ...(candidate.mode ? { mode: candidate.mode } : {}),
            wait: false,
          });
          if (fromQueueFile && queueFile) {
            markFactoryQueueItemDispatched(queueFile, candidate, started.sessionId);
          }
          runningCount += 1;
          this.dispatchedCount += 1;
          const item: SchedulerDispatchResult = {
            kind: "queued_spec",
            factoryId: factory.id,
            runId: started.sessionId,
            specId: candidate.specId,
            outcome: "dispatched",
          };
          dispatched.push(item);
          await this.emitDispatch(item);
        } catch (err) {
          const item: SchedulerDispatchResult = {
            kind: "queued_spec",
            factoryId: factory.id,
            runId: candidate.runId ?? candidate.specId ?? candidate.specPath,
            specId: candidate.specId,
            outcome: "error",
            error: err instanceof Error ? err.message : String(err),
          };
          this.onError?.(err);
          await this.emitDispatch(item);
        }
      }
    }

    // 3. Advance active ParallelPlans ready DAG tasks safely (respecting ScopeLockManager & pool capacity)
    for (const factory of factories) {
      let plans: ReturnType<SoftwareFactoryKernel["parallel"]["list"]> = [];
      try {
        plans = this.kernel.parallel.list(factory.id);
      } catch {
        continue;
      }

      for (const planRec of plans) {
        // HARD INVARIANT: never auto-advance or auto-merge escalate_human conflicts
        if (planRec.status === "conflict_escalated" || planRec.conflict?.requiresHumanDecision) {
          continue;
        }
        if (planRec.status !== "planned" && planRec.status !== "running") {
          continue;
        }

        const stateById: Record<string, DagTaskStatus> = {};
        for (const node of planRec.plan.nodes) {
          stateById[node.id] = planRec.tasks[node.id]?.status ?? node.status ?? "pending";
        }
        const readyNodes = getReadyTasks(planRec.plan, stateById);
        const settledChild = Object.values(planRec.tasks).some(t => t.status === "blocked" && t.sessionId &&
          rowsByFactory.get(factory.id)?.some(row => row.sessionId === t.sessionId &&
            !row.live && !["running", "paused_for_approval", "waiting_inputs"].includes(row.status)));
        if (!readyNodes.length && !settledChild) continue;

        const planKey = `parallel:${factory.id}:${planRec.plan.planId}`;
        if (this.inFlightTasks.has(planKey)) continue;

        const admission = await this.checkDispatchAdmission({
          kind: "parallel_task",
          factoryId: factory.id,
          planId: planRec.plan.planId,
          runId: planRec.plan.planId,
          specId: readyNodes[0]?.specId,
          projectId: planRec.plan.projectId,
          runningCount,
          maxConcurrentRuns: this.maxConcurrentRuns,
        });

        if (!admission.allowed) {
          this.deferredCount += 1;
          const item: SchedulerDispatchResult = {
            kind: "parallel_task",
            factoryId: factory.id,
            planId: planRec.plan.planId,
            runId: planRec.plan.planId,
            specId: readyNodes[0]?.specId,
            outcome: "deferred",
            reason: admission.reason,
          };
          deferred.push(item);
          await this.emitDispatch(item);
          continue;
        }

        const availableSlots = Math.max(1, this.maxConcurrentRuns - runningCount);
        const reserved = settledChild ? availableSlots : Math.min(readyNodes.length, availableSlots);
        runningCount += reserved;

        const task = (async () => {
          try {
            const stepRes = await this.kernel.parallel.step(planRec.plan.planId, factory.id, {
              maxConcurrency: availableSlots,
            });
            if (stepRes.dispatchedTaskIds.length > 0) {
              this.dispatchedCount += stepRes.dispatchedTaskIds.length;
              const item: SchedulerDispatchResult = {
                kind: "parallel_task",
                factoryId: factory.id,
                planId: planRec.plan.planId,
                runId: planRec.plan.planId,
                specId: stepRes.dispatchedTaskIds.join(","),
                outcome: "dispatched",
              };
              dispatched.push(item);
              await this.emitDispatch(item);
            } else if (stepRes.deferredTaskIds.length > 0) {
              this.deferredCount += 1;
              const item: SchedulerDispatchResult = {
                kind: "parallel_task",
                factoryId: factory.id,
                planId: planRec.plan.planId,
                runId: planRec.plan.planId,
                outcome: "deferred",
                reason: "Deferred by ScopeLockManager runtime mutex contention",
              };
              deferred.push(item);
              await this.emitDispatch(item);
            }
          } catch (err) {
            const item: SchedulerDispatchResult = {
              kind: "parallel_task",
              factoryId: factory.id,
              planId: planRec.plan.planId,
              runId: planRec.plan.planId,
              outcome: "error",
              error: err instanceof Error ? err.message : String(err),
            };
            this.onError?.(err);
            await this.emitDispatch(item);
          }
        })().finally(() => {
          if (this.inFlightTasks.get(planKey) === task) {
            this.inFlightTasks.delete(planKey);
          }
        });

        this.inFlightTasks.set(planKey, task);
        launchedThisTick.push(task);
      }
    }

    // A composition enters this queue only after an explicit start. Never dispatch a preview.
    for (const factory of factories) {
      const flows = new FlowStore(factory.runsDir).listFactory(factory.id);
      for (const run of flows) {
        if (["cancelled", "succeeded", "skipped"].includes(run.status)) continue;
        if (run.status === "failed" && !run.nodes.some(n => n.status.startsWith("waiting_"))) continue;
        const { factoryId, projectId, rootRunId: runId } = run;
        const taskKey = "flow:" + factoryId + ":" + runId;
        if (this.inFlightTasks.has(taskKey)) continue;
        const ctx = { kind: "flow_node", factoryId, projectId, runId, specId: run.plan.request.specId } as const;
        const requiresProvider = run.plan.nodes.some((n, i) => n.op === "session.v1" && !run.nodes[i]?.attempts.length);
        const admission = run.cancelRequested ? { allowed: true } : await this.checkDispatchAdmission({
          ...ctx, requiresProvider, runningCount, maxConcurrentRuns: this.maxConcurrentRuns,
        });
        if (!admission.allowed) {
          const item: SchedulerDispatchResult = { ...ctx, outcome: "deferred", reason: admission.reason };
          this.deferredCount++;
          deferred.push(item);
          await this.emitDispatch(item);
          continue;
        }
        let claimed = false;
        const task = this.kernel.compositions[advanceFlow]({ factoryId, projectId, rootRunId: runId }, node => {
          claimed = true;
          if (node.op !== "join" && !run.cancelRequested) runningCount++;
          if (node.op === "session.v1") this.flowChildren.set(taskKey, factoryId + ":" + sessionIdFor(run, node));
        })
          .then(async () => {
            if (!claimed) return;
            const item: SchedulerDispatchResult = { ...ctx, outcome: "dispatched" };
            this.dispatchedCount++;
            dispatched.push(item);
            await this.emitDispatch(item);
          }).catch(async err => {
            this.onError?.(err);
            await this.emitDispatch({ ...ctx, outcome: "error", error: "Flow dispatch failed." });
          }).finally(() => {
            this.inFlightTasks.delete(taskKey);
            this.flowChildren.delete(taskKey);
          });
        this.inFlightTasks.set(taskKey, task);
        launchedThisTick.push(task);
      }
    }

    if (waitForInFlight && launchedThisTick.length > 0) {
      await Promise.allSettled(launchedThisTick);
    }

    this.ticks += 1;
    const ts = this.now().toISOString();
    this.lastTickAt = ts;

    const summary: SchedulerTickSummary = {
      tick: this.ticks,
      ts,
      ...(event ? { triggerEventType: event.type } : {}),
      activeFactories: [...this.activeFactories],
      dispatched,
      deferred,
      runningCount, heldCount: held.size, activeCount: runningCount - held.size,
    };

    if (this.onTick) {
      try {
        await this.onTick(summary);
      } catch (err) {
        this.onError?.(err);
      }
    }

    return summary;
  }
}
