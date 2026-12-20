import type {
  AdHubSummaryDto,
  DesktopDbStatus,
  DesktopSkeletonStatus,
  PaBriefDto,
  PaGoalWorkspaceDto,
  PaProjectsDto,
  PaSyncStatusDto,
} from "../../src/ipc";
import type { ViewSources } from "../../src/views/data/sources";
import type {
  BotSummary,
  LogLine,
  SessionDetail,
  SessionSummary,
  StreamGap,
  TraceEvent,
} from "../../src/views/data/types";

export const HOST_STATUS: DesktopSkeletonStatus = {
  appName: "Personal HQ",
  version: "0.1.0",
  stage: "m1-06",
  transportMode: "aether-hub",
  sfStatus: "ok",
  paStatus: "ok",
  adHubStatus: "ok",
  routingObserverStatus: "unavailable",
  trayConfigured: true,
  cspConfigured: true,
};

export const OFFLINE_HOST_STATUS: DesktopSkeletonStatus = {
  ...HOST_STATUS,
  stage: "m1-01-skeleton",
  transportMode: "unknown",
  sfStatus: "unavailable",
  paStatus: "unavailable",
  adHubStatus: "unavailable",
  routingObserverStatus: "unavailable",
  trayConfigured: false,
  cspConfigured: false,
};

export const PA_PROJECTS: PaProjectsDto = {
  projects: [
    {
      id: "proj-a",
      factoryId: "factory-a",
      riskLevel: "low",
      baseSha: "abc123",
      checks: ["lint", "test"],
    },
    {
      id: "proj-b",
      factoryId: "factory-a",
      riskLevel: null,
      baseSha: null,
      checks: [],
    },
  ],
};

export const PA_BRIEF: PaBriefDto = {
  sequence: 42,
  goals: [
    { id: "goal-1", title: "Goal One", acceptance: "Acceptance One", priority: 1, status: null },
  ],
  decisions: [
    { id: "dec-1", goalId: "goal-1", sourceRef: "src-1", summary: "Decision One" },
  ],
  tasks: [
    {
      id: "task-1",
      goalId: "goal-1",
      title: "Task One",
      owner: "codex",
      dependsOn: ["task-0"],
      version: 3,
      status: "in_progress",
      delegation: null,
      evidence: [],
      exception: null,
      observedAt: null,
      waitingFor: [],
      lease: { state: "unknown", epoch: null, holder: null, expiresAt: null, truncated: false },
    },
  ],
};

const PA_GOAL_REVISION_1 = {
  id: "goal-1",
  revision: 1,
  previousRevision: null,
  title: "Goal One",
  owner: "owner-a",
  acceptance: "Acceptance One",
  priority: 1,
  constraints: ["不得重发已受理任务"],
  decider: "hq",
  source: "goal_record",
  recordedAt: "2026-01-01T00:00:00Z",
} as const;

export const PA_GOAL_WORKSPACE: PaGoalWorkspaceDto = {
  goals: [
    {
      ...PA_GOAL_REVISION_1,
      constraints: [...PA_GOAL_REVISION_1.constraints],
      revisions: [{ ...PA_GOAL_REVISION_1, constraints: [...PA_GOAL_REVISION_1.constraints] }],
      adjustments: [],
    },
  ],
};

export const PA_SYNC_STATUS: PaSyncStatusDto = {
  sequence: 7,
  historyAfterSeq: 0,
  historyWindowComplete: true,
  historyEntryCount: 2,
  briefStale: false,
  gaps: [],
  tasks: [
    {
      taskId: "task-a",
      goalId: "goal-1",
      title: "Task A",
      owner: "codex",
      status: "paused",
      version: 1,
      delegationSystem: "sf",
      delegationFactoryId: "factory-a",
      delegationProjectId: "proj-a",
      exception: "needs_reconciliation",
      observedAt: null,
      waitingFor: [],
      leaseState: "unknown",
      leaseEpoch: null,
      leaseHolder: null,
      leaseExpiresAt: null,
      leaseTruncated: false,
      reconciliation: "pending",
      reconciliationReason: "needs_reconciliation",
      latestHistorySeq: 1,
    },
    {
      taskId: "task-b",
      goalId: "goal-1",
      title: "Task B",
      owner: "codex",
      status: "failed",
      version: 1,
      delegationSystem: "ad",
      delegationFactoryId: "factory-a",
      delegationProjectId: "proj-b",
      exception: null,
      observedAt: null,
      waitingFor: [],
      leaseState: "known",
      leaseEpoch: 2,
      leaseHolder: "hq",
      leaseExpiresAt: 123,
      leaseTruncated: false,
      reconciliation: "failed",
      reconciliationReason: "terminal_failure",
      latestHistorySeq: 2,
    },
    {
      taskId: "task-global",
      goalId: "goal-1",
      title: "Task Global",
      owner: "codex",
      status: "ready",
      version: 1,
      delegationSystem: null,
      delegationFactoryId: null,
      delegationProjectId: null,
      exception: null,
      observedAt: null,
      waitingFor: [],
      leaseState: "unknown",
      leaseEpoch: null,
      leaseHolder: null,
      leaseExpiresAt: null,
      leaseTruncated: false,
      reconciliation: "unknown",
      reconciliationReason: "delegation_malformed",
      latestHistorySeq: null,
    },
  ],
  reconciliationRecords: [
    { seq: 2, kind: "task", taskId: "task-b", at: "2026-01-01T00:00:00Z", action: "sync" },
    { seq: 1, kind: "task", taskId: "task-a", at: "2026-01-01T00:00:00Z", action: "transfer" },
  ],
  counts: { reconciled: 0, pending: 1, unknown: 1, failed: 1 },
};

export const AD_HUB: AdHubSummaryDto = {
  baseUrl: "http://127.0.0.1:8765",
  endpointId: "ep-1",
  schemaVersion: 1,
  tokenPresent: true,
};

export const DB_STATUS: DesktopDbStatus = { userVersion: 1, supportedSchemaVersion: 1 };

export function makeStreamGap(overrides: Partial<StreamGap> = {}): StreamGap {
  return {
    kind: "stream_gap",
    fromSeq: 100,
    toSeq: 199,
    lastContinuousSeq: 99,
    observedSeq: 250,
    resumeAfterSeq: 99,
    reason: "有界缓冲区淘汰了旧事件，需按 afterSeq 补读。",
    ...overrides,
  };
}

export function makeLogLines(count: number): LogLine[] {
  const lines: LogLine[] = [];
  for (let index = 0; index < count; index += 1) {
    lines.push({
      seq: index + 1,
      stream: index % 2 === 0 ? "stdout" : "stderr",
      text: `log line ${index + 1}`,
      at: null,
    });
  }
  return lines;
}

export function makeTraceEvent(seq: number, event = "run_event"): TraceEvent {
  return { seq, event, data: { seq, detail: "ok" } };
}

export function makeSessionSummary(id: string): SessionSummary {
  return {
    id,
    projectId: "proj-a",
    runId: "run-1",
    title: null,
    status: "running",
    result: null,
    progressStage: "2/6",
    exitCode: null,
  };
}

export function makeSessionDetail(id: string): SessionDetail {
  return {
    ...makeSessionSummary(id),
    startedAt: null,
    finishedAt: null,
    owner: "codex",
    model: null,
    attempt: null,
    summary: null,
  };
}

export function makeBot(id: string): BotSummary {
  return {
    id,
    role: "implementer",
    provider: "codex",
    transportMode: "aether-hub",
    status: "idle",
    model: null,
  };
}

export function createFixtureViewSources(overrides: Partial<ViewSources> = {}): ViewSources {
  const defaults: ViewSources = {
    pipelines: {
      available: true,
      unavailableReason: "",
      list: async ({ scope }) => [
        {
          id: `pipe-${scope.projectId}`,
          name: `Pipeline ${scope.projectId}`,
          stage: "build",
          status: "queued",
          updatedAt: null,
        },
      ],
    },
    sessions: {
      available: true,
      unavailableReason: "",
      list: async () => [makeSessionSummary("sess-1"), makeSessionSummary("sess-2")],
      detail: async (sessionId) => makeSessionDetail(sessionId),
    },
    logs: {
      available: true,
      unavailableReason: "",
      load: async ({ sessionId, afterSeq }) => {
        const seq = (afterSeq ?? 0) + 1;
        return {
          lines: [{ seq, stream: "stdout", text: `${sessionId} line ${seq}`, at: null }],
          gap: null,
          nextAfterSeq: seq,
          complete: true,
        };
      },
    },
    traces: {
      available: true,
      unavailableReason: "",
      load: async () => ({
        events: [makeTraceEvent(1, "run_started")],
        gap: null,
        nextAfterSeq: 1,
      }),
    },
    bots: {
      available: true,
      unavailableReason: "",
      list: async () => [makeBot("bot-1")],
    },
  };
  return { ...defaults, ...overrides };
}
