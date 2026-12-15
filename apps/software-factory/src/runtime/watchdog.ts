import fs from "node:fs";
import path from "node:path";
import { loadFactoryConfig } from "../config/loader.js";
import { isPidAlive } from "../daemon/lock.js";
import { loadRunState, writeJsonAtomic } from "../engine/gate.js";
import { readSessionEvents } from "../kernel/event-bus.js";
import type { SoftwareFactoryKernel } from "../kernel/kernel.js";
import { readTrace } from "../trace/store.js";
import type { FactoryConfig, RunState, StageName } from "../types.js";

export const HEARTBEAT_FILENAME = "heartbeat.json";
export const DEFAULT_SILENT_TIMEOUT_MS = 120_000;

export interface RunHeartbeat {
  updatedAt: string;
  stage?: string;
  nodeId?: string;
  pid: number;
  bytesOut: number;
  lastEventSeq: number;
}

export interface WriteRunHeartbeatInput {
  updatedAt?: string;
  stage?: string;
  nodeId?: string;
  pid?: number;
  bytesOut?: number;
  lastEventSeq?: number;
}

export function writeRunHeartbeat(runDir: string, data: WriteRunHeartbeatInput = {}): RunHeartbeat {
  const existing = readRunHeartbeat(runDir);
  const heartbeat: RunHeartbeat = {
    updatedAt: data.updatedAt ?? new Date().toISOString(),
    ...(data.stage !== undefined
      ? { stage: data.stage }
      : existing?.stage !== undefined
        ? { stage: existing.stage }
        : {}),
    ...(data.nodeId !== undefined
      ? { nodeId: data.nodeId }
      : existing?.nodeId !== undefined
        ? { nodeId: existing.nodeId }
        : {}),
    pid: data.pid ?? existing?.pid ?? process.pid,
    bytesOut: data.bytesOut ?? existing?.bytesOut ?? 0,
    lastEventSeq: data.lastEventSeq ?? existing?.lastEventSeq ?? 0,
  };
  writeJsonAtomic(path.join(runDir, HEARTBEAT_FILENAME), heartbeat);
  return heartbeat;
}

export function readRunHeartbeat(runDir: string): RunHeartbeat | null {
  const filePath = path.join(runDir, HEARTBEAT_FILENAME);
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<RunHeartbeat>;
    if (
      !parsed ||
      typeof parsed.updatedAt !== "string" ||
      !Number.isFinite(Date.parse(parsed.updatedAt))
    ) {
      return null;
    }
    return {
      updatedAt: parsed.updatedAt,
      ...(typeof parsed.stage === "string" ? { stage: parsed.stage } : {}),
      ...(typeof parsed.nodeId === "string" ? { nodeId: parsed.nodeId } : {}),
      pid:
        typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0
          ? parsed.pid
          : 0,
      bytesOut:
        typeof parsed.bytesOut === "number" && Number.isFinite(parsed.bytesOut) && parsed.bytesOut >= 0
          ? parsed.bytesOut
          : 0,
      lastEventSeq:
        typeof parsed.lastEventSeq === "number" &&
        Number.isSafeInteger(parsed.lastEventSeq) &&
        parsed.lastEventSeq >= 0
          ? parsed.lastEventSeq
          : 0,
    };
  } catch {
    return null;
  }
}

export type WatchdogHealthStatus =
  | "healthy"
  | "stalled"
  | "owner_dead"
  | "timeout"
  | "remote_unreachable";

export interface WatchdogAlert {
  runId: string;
  factoryId: string;
  projectId?: string;
  specId: string;
  stage: StageName;
  nodeId?: string;
  status: WatchdogHealthStatus;
  ownerPid: number | null;
  ownerAlive: boolean;
  lastHeartbeatAt: string | null;
  lastTraceAt: string | null;
  lastActivityAt: string | null;
  silentMs: number | null;
  stageElapsedMs: number | null;
  reason: string;
  detectedAt: string;
  escalated: boolean;
}

export interface RemotePeerProbeContext {
  factoryId: string;
  runId: string;
  state: RunState;
  providerId?: string;
  providerKind?: string;
  peer?: string;
  agentId?: string;
}

export type RemotePeerProbe = (
  ctx: RemotePeerProbeContext
) =>
  | Promise<boolean | { reachable: boolean; reason?: string }>
  | boolean
  | { reachable: boolean; reason?: string };

export interface TaskWatchdogOptions {
  kernel: SoftwareFactoryKernel;
  intervalMs?: number;
  silentTimeoutMs?: number;
  stageTimeoutMs?: number;
  factoryIds?: string[];
  now?: () => Date;
  probeRemotePeer?: RemotePeerProbe;
  onAlert?: (alert: WatchdogAlert) => void | Promise<void>;
  onEscalate?: (alert: WatchdogAlert) => void | Promise<void>;
  onError?: (error: unknown) => void;
}

export interface WatchdogStatus {
  running: boolean;
  intervalMs: number;
  silentTimeoutMs: number;
  stageTimeoutMs: number | null;
  lastScanAt: string | null;
  scans: number;
  monitoredRuns: number;
  alertCount: number;
}

function inspectTraceActivity(runDir: string): { lastTraceMs: number | null; lastSeq: number } {
  let maxMs: number | null = null;
  let maxSeq = 0;

  const journal = readTrace(runDir);
  if (journal.events.length > 0) {
    for (const ev of journal.events) {
      if (ev.seq > maxSeq) maxSeq = ev.seq;
      for (const candidate of [ev.ts, ev.occurredAt]) {
        const parsed = candidate ? Date.parse(candidate) : NaN;
        if (Number.isFinite(parsed) && (maxMs === null || parsed > maxMs)) {
          maxMs = parsed;
        }
      }
    }
    return { lastTraceMs: maxMs, lastSeq: maxSeq };
  }

  // Fallback for raw trace lines or session events.jsonl
  const rawTracePath = path.join(runDir, "trace", "events.jsonl");
  if (fs.existsSync(rawTracePath)) {
    try {
      const lines = fs.readFileSync(rawTracePath, "utf8").split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as {
            seq?: unknown;
            ts?: unknown;
            occurredAt?: unknown;
          };
          if (typeof parsed.seq === "number" && parsed.seq > maxSeq) maxSeq = parsed.seq;
          for (const candidate of [parsed.ts, parsed.occurredAt]) {
            const t = typeof candidate === "string" ? Date.parse(candidate) : NaN;
            if (Number.isFinite(t) && (maxMs === null || t > maxMs)) {
              maxMs = t;
            }
          }
        } catch {
          // Skip incomplete/corrupt trailing line
        }
      }
    } catch {
      // Ignore read errors
    }
  }

  for (const ev of readSessionEvents(runDir, 0)) {
    if (ev.seq > maxSeq) maxSeq = ev.seq;
    const t = Date.parse(ev.ts);
    if (Number.isFinite(t) && (maxMs === null || t > maxMs)) {
      maxMs = t;
    }
  }

  return { lastTraceMs: maxMs, lastSeq: maxSeq };
}

function inspectOwnerProcess(
  runDir: string,
  heartbeat: RunHeartbeat | null,
  liveInKernel: boolean
): { ownerPid: number | null; ownerAlive: boolean; source: "trace-owner" | "kernel" | "heartbeat" | "missing" } {
  const ownerFile = path.join(runDir, "trace-owner.json");
  if (fs.existsSync(ownerFile)) {
    try {
      const stat = fs.lstatSync(ownerFile);
      if (!stat.isFile()) {
        return { ownerPid: null, ownerAlive: false, source: "trace-owner" };
      }
      const parsed = JSON.parse(fs.readFileSync(ownerFile, "utf8")) as { pid?: unknown };
      if (typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
        return {
          ownerPid: parsed.pid,
          ownerAlive: isPidAlive(parsed.pid),
          source: "trace-owner",
        };
      }
    } catch {
      return { ownerPid: null, ownerAlive: false, source: "trace-owner" };
    }
    return { ownerPid: null, ownerAlive: false, source: "trace-owner" };
  }

  if (liveInKernel) {
    return { ownerPid: process.pid, ownerAlive: true, source: "kernel" };
  }

  if (heartbeat && heartbeat.pid > 0) {
    return {
      ownerPid: heartbeat.pid,
      ownerAlive: isPidAlive(heartbeat.pid),
      source: "heartbeat",
    };
  }

  return { ownerPid: null, ownerAlive: false, source: "missing" };
}

export class TaskWatchdog {
  private readonly kernel: SoftwareFactoryKernel;
  private readonly intervalMs: number;
  private readonly silentTimeoutMs: number;
  private readonly stageTimeoutMs?: number;
  private readonly factoryIds?: Set<string>;
  private readonly now: () => Date;
  private readonly probeRemotePeer?: RemotePeerProbe;
  private readonly onAlert?: (alert: WatchdogAlert) => void | Promise<void>;
  private readonly onEscalate?: (alert: WatchdogAlert) => void | Promise<void>;
  private readonly onError?: (error: unknown) => void;

  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private scanPromise: Promise<WatchdogAlert[]> | null = null;
  private lastScanAt: string | null = null;
  private scans = 0;
  private monitoredRuns = 0;
  private readonly alertsHistory: WatchdogAlert[] = [];
  private readonly emittedDedup = new Map<string, WatchdogHealthStatus>();

  constructor(opts: TaskWatchdogOptions) {
    this.kernel = opts.kernel;
    this.intervalMs = opts.intervalMs ?? 5000;
    this.silentTimeoutMs = opts.silentTimeoutMs ?? DEFAULT_SILENT_TIMEOUT_MS;
    this.stageTimeoutMs = opts.stageTimeoutMs;
    this.factoryIds = opts.factoryIds ? new Set(opts.factoryIds) : undefined;
    this.now = opts.now ?? (() => new Date());
    this.probeRemotePeer = opts.probeRemotePeer;
    this.onAlert = opts.onAlert;
    this.onEscalate = opts.onEscalate;
    this.onError = opts.onError;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      void this.scanOnce().catch((err) => {
        this.onError?.(err);
      });
    }, this.intervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.scanPromise) {
      try {
        await this.scanPromise;
      } catch {
        // Ignore scan error during shutdown
      }
    }
  }

  getStatus(): WatchdogStatus {
    return {
      running: this.running,
      intervalMs: this.intervalMs,
      silentTimeoutMs: this.silentTimeoutMs,
      stageTimeoutMs: this.stageTimeoutMs ?? null,
      lastScanAt: this.lastScanAt,
      scans: this.scans,
      monitoredRuns: this.monitoredRuns,
      alertCount: this.alertsHistory.length,
    };
  }

  getAlerts(): WatchdogAlert[] {
    return [...this.alertsHistory];
  }

  clearAlertHistory(): void {
    this.alertsHistory.length = 0;
    this.emittedDedup.clear();
  }

  async evaluateRun(input: {
    factoryId: string;
    runDir: string;
    state?: RunState;
    config?: FactoryConfig;
    liveInKernel?: boolean;
  }): Promise<WatchdogAlert> {
    const state = input.state ?? loadRunState(input.runDir);
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    const detectedAt = nowDate.toISOString();

    const heartbeat = readRunHeartbeat(input.runDir);
    const traceInfo = inspectTraceActivity(input.runDir);
    const owner = inspectOwnerProcess(input.runDir, heartbeat, Boolean(input.liveInKernel));

    const activeNode = [...(state.nodes ?? [])]
      .reverse()
      .find((n) => n.status === "running" && n.stage === state.currentStage) ??
      [...(state.nodes ?? [])].reverse().find((n) => n.status === "running");

    const nodeId = heartbeat?.nodeId ?? activeNode?.nodeId;
    const heartbeatMs = heartbeat ? Date.parse(heartbeat.updatedAt) : null;
    const lastTraceMs = traceInfo.lastTraceMs;

    let lastActivityMs: number | null = null;
    if (heartbeatMs !== null && lastTraceMs !== null) {
      lastActivityMs = Math.max(heartbeatMs, lastTraceMs);
    } else if (heartbeatMs !== null) {
      lastActivityMs = heartbeatMs;
    } else if (lastTraceMs !== null) {
      lastActivityMs = lastTraceMs;
    } else {
      const fallback = Date.parse(state.updatedAt || state.startedAt);
      lastActivityMs = Number.isFinite(fallback) ? fallback : null;
    }

    const silentMs = lastActivityMs !== null ? Math.max(0, nowMs - lastActivityMs) : null;

    const stageNode = [...(state.nodes ?? [])]
      .reverse()
      .find((n) => n.stage === state.currentStage);
    const stageStartRaw = activeNode?.startedAt ?? stageNode?.startedAt ?? state.startedAt;
    const stageStartMs = Date.parse(stageStartRaw);
    const stageElapsedMs = Number.isFinite(stageStartMs) ? Math.max(0, nowMs - stageStartMs) : null;

    let status: WatchdogHealthStatus = "healthy";
    let reason = "Active task is progressing within thresholds";

    if (!owner.ownerAlive) {
      status = "owner_dead";
      reason =
        owner.ownerPid !== null
          ? `Owner process ${owner.ownerPid} is dead while session status is '${state.status}'`
          : `No live owner marker found while session status is '${state.status}'`;
    } else {
      let remoteUnreachableReason: string | null = null;
      if (this.probeRemotePeer) {
        const providerId = activeNode?.assignedProvider ?? state.providersUsed.at(-1);
        const providerCfg = providerId ? input.config?.providers[providerId] : undefined;
        try {
          const probeRes = await this.probeRemotePeer({
            factoryId: input.factoryId,
            runId: state.runId,
            state,
            providerId,
            providerKind: providerCfg?.kind,
            ...(providerCfg?.kind === "aether-a2a"
              ? { peer: providerCfg.peer ?? "local", agentId: providerCfg.agentId }
              : {}),
          });
          if (probeRes === false) {
            remoteUnreachableReason = "Remote peer probe returned unreachable";
          } else if (typeof probeRes === "object" && probeRes !== null && !probeRes.reachable) {
            remoteUnreachableReason = probeRes.reason || "Remote peer is unreachable";
          }
        } catch (err) {
          remoteUnreachableReason = `Remote peer probe failed: ${err instanceof Error ? err.message : String(err)}`;
        }
      }

      if (remoteUnreachableReason) {
        status = "remote_unreachable";
        reason = remoteUnreachableReason;
      } else if (
        this.stageTimeoutMs !== undefined &&
        this.stageTimeoutMs > 0 &&
        stageElapsedMs !== null &&
        stageElapsedMs > this.stageTimeoutMs
      ) {
        status = "timeout";
        reason = `Stage '${state.currentStage}' exceeded stageTimeoutMs (${stageElapsedMs}ms > ${this.stageTimeoutMs}ms)`;
      } else if (silentMs !== null && silentMs > this.silentTimeoutMs) {
        status = "stalled";
        reason = `No heartbeat or trace activity for ${silentMs}ms (limit ${this.silentTimeoutMs}ms)`;
      }
    }

    const dedupKey = `${input.factoryId}:${state.runId}:${state.currentStage}:${nodeId ?? ""}`;
    const prevStatus = this.emittedDedup.get(dedupKey);
    const shouldEscalate = status !== "healthy" && prevStatus !== status;

    const alert: WatchdogAlert = {
      runId: state.runId,
      factoryId: input.factoryId,
      ...(state.projectId ? { projectId: state.projectId } : {}),
      specId: state.specId,
      stage: state.currentStage,
      ...(nodeId ? { nodeId } : {}),
      status,
      ownerPid: owner.ownerPid,
      ownerAlive: owner.ownerAlive,
      lastHeartbeatAt: heartbeat?.updatedAt ?? null,
      lastTraceAt: lastTraceMs !== null ? new Date(lastTraceMs).toISOString() : null,
      lastActivityAt: lastActivityMs !== null ? new Date(lastActivityMs).toISOString() : null,
      silentMs,
      stageElapsedMs,
      reason,
      detectedAt,
      escalated: shouldEscalate,
    };

    if (status === "healthy") {
      this.emittedDedup.delete(dedupKey);
    } else if (shouldEscalate) {
      this.emittedDedup.set(dedupKey, status);
      this.alertsHistory.push(alert);
      if (this.alertsHistory.length > 500) {
        this.alertsHistory.splice(0, this.alertsHistory.length - 500);
      }
      if (this.onAlert) {
        try {
          await this.onAlert(alert);
        } catch (err) {
          this.onError?.(err);
        }
      }
      if (this.onEscalate) {
        try {
          await this.onEscalate(alert);
        } catch (err) {
          this.onError?.(err);
        }
      }
    }

    return alert;
  }

  async scanOnce(): Promise<WatchdogAlert[]> {
    if (this.scanPromise) return this.scanPromise;

    const run = async (): Promise<WatchdogAlert[]> => {
      const factories = this.kernel.factories
        .list()
        .filter((f) => f.enabled && f.valid && (!this.factoryIds || this.factoryIds.has(f.id)));

      const results: WatchdogAlert[] = [];
      let runningCount = 0;

      for (const factory of factories) {
        let config: FactoryConfig | undefined;
        try {
          config = loadFactoryConfig(factory.configPath, { homeDir: this.kernel.homeDir });
        } catch (err) {
          this.onError?.(err);
        }

        const sessions = this.kernel.sessions.list({ factoryId: factory.id, status: "running" });
        for (const summary of sessions) {
          runningCount += 1;
          const runDir = path.join(factory.runsDir, summary.sessionId);
          if (!fs.existsSync(path.join(runDir, "state.json"))) continue;
          try {
            const alert = await this.evaluateRun({
              factoryId: factory.id,
              runDir,
              config,
              liveInKernel: summary.live,
            });
            results.push(alert);
          } catch (err) {
            this.onError?.(err);
          }
        }
      }

      this.scans += 1;
      this.monitoredRuns = runningCount;
      this.lastScanAt = this.now().toISOString();
      return results;
    };

    this.scanPromise = run().finally(() => {
      this.scanPromise = null;
    });
    return this.scanPromise;
  }
}
