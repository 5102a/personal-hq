import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { replaceAtomicFile } from "../engine/gate.js";
import type { SoftwareFactoryKernel } from "../kernel/kernel.js";
import type { FactoryEvent } from "../types.js";

export type NotificationCategory =
  | "human_intervention_required"
  | "critical_failure"
  | "delivery_completed";

export interface QuietNotification {
  id: string;
  category: NotificationCategory;
  severity: "critical" | "warning" | "info";
  title: string;
  message: string;
  dedupeKey: string;
  factoryId: string;
  projectId?: string;
  requirementId?: string;
  specId?: string;
  runId?: string;
  source: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
  read: boolean;
  readAt?: string;
}

export interface NotifyInput {
  category?: NotificationCategory;
  kind?: string;
  severity?: "critical" | "warning" | "info";
  title?: string;
  message: string;
  dedupeKey?: string;
  factoryId?: string;
  projectId?: string;
  requirementId?: string;
  specId?: string;
  runId?: string;
  source?: string;
  metadata?: Record<string, unknown>;
  nowMs?: number;
}

export interface ListNotificationsOptions {
  unreadOnly?: boolean;
  limit?: number;
  category?: NotificationCategory;
  factoryId?: string;
}

export interface QuietNotifierOptions {
  homeDir?: string;
  kernel?: SoftwareFactoryKernel;
  autoStart?: boolean;
  dedupeWindowMs?: number;
  sink?: (notification: QuietNotification) => void | Promise<void>;
  now?: () => number;
}

const DEFAULT_DEDUPE_WINDOW_MS = 60_000;

const NOISY_KINDS = new Set([
  "stage.changed",
  "agent.output",
  "provider.invoked",
  "check.completed",
  "review.completed",
  "scheduler.tick",
  "session.created",
  "session.signal",
  "session.approved",
  "session.rejected",
  "session.cancelled",
  "decision.completed",
  "adr.recorded",
  "scope.updated",
  "workspace.pruned",
  "watchdog.healthy",
  "healthy",
]);

const HUMAN_INTERVENTION_KINDS = new Set([
  "human_intervention_required",
  "paused_for_approval",
  "needs_reconciliation",
  "reconciliation",
  "approval_required",
]);

const CRITICAL_FAILURE_KINDS = new Set([
  "critical_failure",
  "session.failed",
  "all_fallback_circuit_open",
  "circuit_all_open",
  "watchdog_escalated",
  "watchdog_owner_dead",
  "watchdog_timeout",
  "owner_dead",
  "unrecoverable_watchdog",
]);

const DELIVERY_COMPLETED_KINDS = new Set([
  "delivery_completed",
  "session.completed",
  "delivery_confirmed",
  "requirement_delivered",
]);

function isApprovalPauseEvent(payload: Record<string, unknown>): boolean {
  if (payload.reason === "dry_run_plan_only") return false;
  if (payload.status === "paused_for_approval") return true;
  if (payload.status === "waiting_inputs") return false;
  const reason = typeof payload.reason === "string" ? payload.reason : "";
  if (
    reason === "dependencies" ||
    reason === "resources" ||
    reason === "external_inputs" ||
    reason === "verifier_environment"
  ) {
    return false;
  }
  if (typeof payload.approvalId === "string" && payload.approvalId.length > 0) return true;
  if (
    reason === "yellow_gate_approval" ||
    reason === "decision_gate_escalation" ||
    reason === "node_review"
  ) {
    return true;
  }
  if (Array.isArray(payload.gaps) && payload.gaps.length === 0) return true;
  return false;
}

function resolveCategory(input: NotifyInput): NotificationCategory | null {
  const kind = input.kind?.trim();
  if (kind && NOISY_KINDS.has(kind)) {
    return null;
  }
  if (
    input.category === "human_intervention_required" ||
    input.category === "critical_failure" ||
    input.category === "delivery_completed"
  ) {
    if (kind === "session.paused" && input.metadata?.status === "waiting_inputs") {
      return null;
    }
    return input.category;
  }
  if (!kind) return null;
  if (HUMAN_INTERVENTION_KINDS.has(kind)) return "human_intervention_required";
  if (CRITICAL_FAILURE_KINDS.has(kind)) return "critical_failure";
  if (DELIVERY_COMPLETED_KINDS.has(kind)) return "delivery_completed";
  return null;
}

function defaultSeverityFor(category: NotificationCategory): "critical" | "warning" | "info" {
  switch (category) {
    case "critical_failure":
      return "critical";
    case "human_intervention_required":
      return "warning";
    case "delivery_completed":
      return "info";
  }
}

export class QuietNotifier {
  readonly filePath: string;
  private readonly kernel?: SoftwareFactoryKernel;
  private readonly dedupeWindowMs: number;
  private readonly sink?: (notification: QuietNotification) => void | Promise<void>;
  private readonly now: () => number;
  private unsubscribe?: () => void;

  constructor(opts: QuietNotifierOptions = {}) {
    const homeDir = path.resolve(opts.homeDir ?? opts.kernel?.homeDir ?? ".");
    this.filePath = path.join(homeDir, "notifications.jsonl");
    this.kernel = opts.kernel;
    this.dedupeWindowMs = opts.dedupeWindowMs ?? DEFAULT_DEDUPE_WINDOW_MS;
    this.sink = opts.sink;
    this.now = opts.now ?? (() => Date.now());

    if (opts.kernel && opts.autoStart !== false) {
      this.start(opts.kernel);
    }
  }

  start(kernel?: SoftwareFactoryKernel): void {
    if (this.unsubscribe) return;
    const target = kernel ?? this.kernel;
    if (!target) return;
    this.unsubscribe = target.eventBus.subscribe({}, (event) => {
      this.handleEvent(event);
    });
  }

  stop(): void {
    this.dispose();
  }

  isRunning(): boolean {
    return Boolean(this.unsubscribe);
  }

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  private readAll(): QuietNotification[] {
    if (!fs.existsSync(this.filePath)) return [];
    const raw = fs.readFileSync(this.filePath, "utf8");
    const items: QuietNotification[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as QuietNotification;
        if (parsed && typeof parsed.id === "string" && typeof parsed.category === "string") {
          items.push(parsed);
        }
      } catch {
        // Ignore corrupt/trailing lines
      }
    }
    return items;
  }

  private writeAllAtomic(items: QuietNotification[]): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const content = items.map((item) => JSON.stringify(item)).join("\n") + (items.length > 0 ? "\n" : "");
    const tmpPath = `${this.filePath}.tmp.${crypto.randomUUID()}`;
    const fd = fs.openSync(tmpPath, "wx");
    try {
      try {
        fs.writeFileSync(fd, content, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      replaceAtomicFile(tmpPath, this.filePath);
    } catch (error) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure
      }
      throw error;
    }
  }

  handleEvent(event: FactoryEvent): QuietNotification | null {
    const payload = event.payload ?? {};
    const projectId = typeof payload.projectId === "string" ? payload.projectId : undefined;
    const requirementId = typeof payload.requirementId === "string" ? payload.requirementId : undefined;
    const specId = typeof payload.specId === "string" ? payload.specId : undefined;
    const runId = event.sessionId ?? (typeof payload.runId === "string" ? payload.runId : undefined);
    const nowMs = Date.parse(event.ts) || this.now();

    if (event.type === "session.paused") {
      if (!isApprovalPauseEvent(payload)) return null;
      const reason = typeof payload.reason === "string" ? payload.reason : "approval";
      return this.notify({
        category: "human_intervention_required",
        kind: "paused_for_approval",
        severity: "warning",
        title: "Approval required",
        message: `Run '${runId ?? "unknown"}' paused for approval (${reason}).`,
        dedupeKey: `approval:${event.factoryId}:${runId ?? specId ?? "unknown"}:${reason}`,
        factoryId: event.factoryId,
        projectId,
        requirementId,
        specId,
        runId,
        source: "event_bus",
        metadata: payload,
        nowMs,
      });
    }

    if (event.type === "session.failed") {
      const status = typeof payload.status === "string" ? payload.status : "failed";
      const reason =
        typeof payload.error === "string" && payload.error.trim()
          ? payload.error.trim()
          : typeof payload.reason === "string" && payload.reason.trim()
            ? payload.reason.trim()
            : status;
      return this.notify({
        category: "critical_failure",
        kind: "session.failed",
        severity: "critical",
        title: "Session failed",
        message: `Run '${runId ?? "unknown"}' failed: ${reason}.`,
        dedupeKey: `failed:${event.factoryId}:${runId ?? specId ?? "unknown"}`,
        factoryId: event.factoryId,
        projectId,
        requirementId,
        specId,
        runId,
        source: "event_bus",
        metadata: payload,
        nowMs,
      });
    }

    if (event.type === "session.completed") {
      if (payload.status !== undefined && payload.status !== "passed") return null;
      if (payload.visualAcceptance === "waiting_human") {
        return this.notify({
          category: "human_intervention_required", kind: "visual_acceptance", severity: "warning",
          title: "Lane screenshot review required",
          message: `Run '${runId ?? "unknown"}' passed local checks. Compare the deployed UI with UX before delivery.`,
          dedupeKey: `visual:${event.factoryId}:${runId ?? specId ?? "unknown"}`,
          factoryId: event.factoryId, projectId, requirementId, specId, runId, source: "event_bus", nowMs,
        });
      }
      return this.notify({
        category: "delivery_completed",
        kind: "session.completed",
        severity: "info",
        title: "Delivery completed",
        message: `Run '${runId ?? "unknown"}' passed all gates.`,
        dedupeKey: `completed:${event.factoryId}:${runId ?? specId ?? "unknown"}`,
        factoryId: event.factoryId,
        projectId,
        requirementId,
        specId,
        runId,
        source: "event_bus",
        metadata: payload,
        nowMs,
      });
    }

    return null;
  }

  notify(input: NotifyInput): QuietNotification | null {
    const category = resolveCategory(input);
    if (!category) return null;

    const nowMs = input.nowMs ?? this.now();
    const factoryId = input.factoryId?.trim() || "_global";
    const dedupeKey =
      input.dedupeKey?.trim() ||
      [category, input.kind ?? category, factoryId, input.runId ?? input.specId ?? input.requirementId ?? input.message]
        .join(":");

    const existing = this.readAll();
    if (this.dedupeWindowMs > 0) {
      const suppressed = existing.some((item) => {
        if (item.dedupeKey !== dedupeKey) return false;
        const ts = Date.parse(item.createdAt);
        return Number.isFinite(ts) && nowMs - ts < this.dedupeWindowMs;
      });
      if (suppressed) return null;
    }

    const notification: QuietNotification = {
      id: `notif-${crypto.randomUUID()}`,
      category,
      severity: input.severity ?? defaultSeverityFor(category),
      title: input.title?.trim() || category.replace(/_/g, " "),
      message: input.message,
      dedupeKey,
      factoryId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.requirementId ? { requirementId: input.requirementId } : {}),
      ...(input.specId ? { specId: input.specId } : {}),
      ...(input.runId ? { runId: input.runId } : {}),
      source: input.source?.trim() || "runtime",
      ...(input.metadata ? { metadata: input.metadata } : {}),
      createdAt: new Date(nowMs).toISOString(),
      read: false,
    };

    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.appendFileSync(this.filePath, JSON.stringify(notification) + "\n", "utf8");

    if (this.sink) {
      try {
        Promise.resolve(this.sink(notification)).catch(() => undefined);
      } catch {
        // External sink failures must never crash the caller
      }
    }

    return notification;
  }

  list(opts?: ListNotificationsOptions): QuietNotification[] {
    let items = this.readAll();
    if (opts?.unreadOnly) {
      items = items.filter((item) => !item.read);
    }
    if (opts?.category) {
      items = items.filter((item) => item.category === opts.category);
    }
    if (opts?.factoryId) {
      items = items.filter((item) => item.factoryId === opts.factoryId);
    }
    items.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id));
    if (opts?.limit && opts.limit > 0) {
      return items.slice(0, opts.limit);
    }
    return items;
  }

  markRead(id: string): boolean {
    const items = this.readAll();
    const target = items.find((item) => item.id === id);
    if (!target) return false;
    if (!target.read) {
      target.read = true;
      target.readAt = new Date(this.now()).toISOString();
      this.writeAllAtomic(items);
    }
    return true;
  }

  markAllRead(): number {
    const items = this.readAll();
    const nowIso = new Date(this.now()).toISOString();
    let updatedCount = 0;
    for (const item of items) {
      if (!item.read) {
        item.read = true;
        item.readAt = nowIso;
        updatedCount += 1;
      }
    }
    if (updatedCount > 0) {
      this.writeAllAtomic(items);
    }
    return updatedCount;
  }
}
