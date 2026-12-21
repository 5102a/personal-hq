import type {
  AdHubSummaryDto,
  DesktopDbStatus,
  DesktopSkeletonStatus,
  PaAdjustmentExecutionDto,
  PaBriefDto,
  PaDeliveryAcceptanceDto,
  PaGoalWorkspaceDto,
  PaOperatingViewDto,
  PaOutcomeProgressDto,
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

const SYNTHETIC_FOCUS_SOURCE = {
  id: "synthetic-focus-001",
  found: true,
  label: "离线测试回执",
  kind: "test_receipt_synthetic",
  goalId: "goal-1",
  locator: "synthetic/receipts/focus-001",
  state: "fresh" as const,
  lastCheckedAt: "2026-12-20T09:00:00Z",
  synthetic: true,
  origin: "synthetic" as const,
};

const SYNTHETIC_BLOCKER_SOURCE = {
  id: "synthetic-blocker-001",
  found: true,
  label: "SDK 兼容清单",
  kind: "sdk_matrix_synthetic",
  goalId: "goal-1",
  locator: null,
  state: "fresh" as const,
  lastCheckedAt: "2026-12-20T09:10:00Z",
  synthetic: true,
  origin: "synthetic" as const,
};

const SYNTHETIC_DECISION_SOURCE = {
  id: "synthetic-decision-001",
  found: true,
  label: "待决定事项记录",
  kind: "decision_note_synthetic",
  goalId: "goal-1",
  locator: "https://synthetic.invalid/decisions/decision-ad-stream",
  state: "fresh" as const,
  lastCheckedAt: "2026-12-20T09:20:00Z",
  synthetic: true,
  origin: "synthetic" as const,
};

const SYNTHETIC_DEVICE_FARM_SOURCE = {
  id: "synthetic-device-farm",
  found: true,
  label: "设备农场",
  kind: "device_farm_synthetic",
  goalId: null,
  locator: null,
  state: "stale" as const,
  lastCheckedAt: "2026-12-20T08:00:00Z",
  synthetic: true,
  origin: "synthetic" as const,
};

const GOAL_RECORD_SOURCE = {
  id: "goal-record:goal-1",
  found: true,
  label: "PA 目标记录",
  kind: "goal_record",
  goalId: "goal-1",
  locator: null,
  state: "fresh" as const,
  lastCheckedAt: "2026-12-20T08:30:00Z",
  synthetic: null,
  origin: "unknown" as const,
};

const OPERATING_TASK_BASE = {
  owner: "spatial-device-worker-synthetic",
  status: "ready",
  goalId: "goal-1",
  projectId: "spatial-workbench-synthetic",
  keyResultId: "kr-local-av",
  dependsOn: [],
  artifactRefs: [],
  artifacts: [],
  synthetic: true,
} as const;

export const PA_OPERATING_VIEW: PaOperatingViewDto = {
  schema: "pa-operating-view/v1",
  origin: "synthetic",
  home: {
    origin: "synthetic",
    currentGoal: {
      status: "known",
      sourceRefs: ["synthetic-focus-001", "goal-record:goal-1"],
      sources: [SYNTHETIC_FOCUS_SOURCE, GOAL_RECORD_SOURCE],
      goalId: "goal-1",
      title: "Spatial Workbench 支持跨设备观看",
      owner: "spatial-lead-synthetic",
    },
    focusDelivery: {
      status: "known",
      sourceRefs: ["synthetic-focus-001"],
      sources: [SYNTHETIC_FOCUS_SOURCE],
      focusId: "focus-pico-local-av",
      taskId: "pico-local-av",
      title: "PICO 本地影音首版",
      owner: "spatial-device-worker-synthetic",
    },
    progressEvidence: {
      status: "known",
      sourceRefs: ["synthetic-focus-001"],
      sources: [SYNTHETIC_FOCUS_SOURCE],
      items: ["离线测试通过（合成回执）", "真机验证待执行"],
    },
    blocker: {
      status: "known",
      sourceRefs: ["synthetic-blocker-001"],
      sources: [SYNTHETIC_BLOCKER_SOURCE],
      blockerId: "blocker-ad-sdk",
      title: "新版 AD SDK 尚未就绪",
      blocks: "ad-stream-wait-new-sdk",
      owner: "spatial-lead-synthetic",
    },
    nextStep: {
      status: "known",
      sourceRefs: ["synthetic-focus-001"],
      sources: [SYNTHETIC_FOCUS_SOURCE],
      text: "继续 PICO 本地影音，AD 串流保持等待",
    },
    owner: {
      status: "known",
      sourceRefs: ["synthetic-focus-001", "synthetic-blocker-001", "goal-record:goal-1"],
      sources: [SYNTHETIC_FOCUS_SOURCE, SYNTHETIC_BLOCKER_SOURCE, GOAL_RECORD_SOURCE],
      owners: [
        {
          owner: "spatial-device-worker-synthetic",
          roles: ["重点交付"],
          sourceRefs: ["synthetic-focus-001"],
        },
        {
          owner: "spatial-lead-synthetic",
          roles: ["阻塞", "目标"],
          sourceRefs: ["synthetic-blocker-001", "goal-record:goal-1"],
        },
      ],
    },
    pendingDecision: {
      status: "known",
      sourceRefs: ["synthetic-decision-001"],
      sources: [SYNTHETIC_DECISION_SOURCE],
      decisionId: "decision-ad-stream",
      title: "是否允许 AD 串流降级到旧版协议",
      sourceRef: "synthetic-decision-001",
    },
    staleSources: [SYNTHETIC_DEVICE_FARM_SOURCE],
  },
  tree: {
    origin: "synthetic",
    goals: [
      {
        id: "goal-1",
        title: "Spatial Workbench 支持跨设备观看",
        owner: "spatial-lead-synthetic",
        priority: 10,
        revision: 1,
        projects: [
          {
            identity: "project:spatial-workbench-synthetic",
            id: "spatial-workbench-synthetic",
            goalId: "goal-1",
            title: "Spatial Workbench 项目",
            owner: "spatial-lead-synthetic",
            synthetic: true,
            keyResults: [
              {
                id: "kr-local-av",
                title: "PICO 本地影音可用",
                projectId: "spatial-workbench-synthetic",
                synthetic: true,
                acceptance: {
                  id: "spatial-workbench-synthetic:kr-local-av:acceptance",
                  title: "PICO 本地影音可在真机播放",
                  keyResultId: "kr-local-av",
                  tasks: [
                    {
                      ...OPERATING_TASK_BASE,
                      identity: "project:spatial-workbench-synthetic:task:pico-local-av",
                      id: "pico-local-av",
                      title: "PICO 本地影音播放",
                      artifactRefs: ["candidate-pico-local-av-v1"],
                      artifacts: [
                        {
                          id: "candidate-pico-local-av-v1",
                          kind: "apk-synthetic",
                          identity: "artifact:candidate-pico-local-av-v1",
                          synthetic: true,
                        },
                      ],
                    },
                  ],
                },
              },
              {
                id: "kr-ad-stream",
                title: "AD 串流可接入",
                projectId: "spatial-workbench-synthetic",
                synthetic: true,
                acceptance: {
                  id: "spatial-workbench-synthetic:kr-ad-stream:acceptance",
                  title: "AD 串流在新版 SDK 下接入",
                  keyResultId: "kr-ad-stream",
                  tasks: [
                    {
                      ...OPERATING_TASK_BASE,
                      identity: "project:spatial-workbench-synthetic:task:ad-stream-wait-new-sdk",
                      id: "ad-stream-wait-new-sdk",
                      title: "AD 串流接入",
                      keyResultId: "kr-ad-stream",
                      owner: "spatial-lead-synthetic",
                    },
                  ],
                },
              },
            ],
            unlinkedTasks: [
              {
                ...OPERATING_TASK_BASE,
                identity: "project:spatial-workbench-synthetic:task:task-av",
                id: "task-av",
                title: "本地影音播放",
                keyResultId: null,
                owner: "worker-a-synthetic",
              },
            ],
          },
          {
            identity: "project:other-project-synthetic",
            id: "other-project-synthetic",
            goalId: "goal-1",
            title: "其他项目（合成）",
            owner: "other-owner-synthetic",
            synthetic: true,
            keyResults: [],
            unlinkedTasks: [
              {
                ...OPERATING_TASK_BASE,
                identity: "project:other-project-synthetic:task:task-av-other",
                id: "task-av-other",
                title: "本地影音播放",
                projectId: "other-project-synthetic",
                keyResultId: null,
                owner: "worker-b-synthetic",
              },
            ],
          },
        ],
        unlinkedTasks: [],
      },
    ],
    unassignedTasks: [
      {
        ...OPERATING_TASK_BASE,
        identity: "unassigned:none:task:unassigned-hotfix-synthetic",
        id: "unassigned-hotfix-synthetic",
        title: "无归属临时修复",
        goalId: null,
        projectId: null,
        keyResultId: null,
        owner: "hq",
        reason: "unassigned_goal",
      },
    ],
    associations: {
      strategy: "project_scoped_stable_id",
      unique: [
        {
          identity: "association:project:spatial-workbench-synthetic:pico-local-av:candidate-pico-local-av-v1",
          projectId: "spatial-workbench-synthetic",
          taskId: "pico-local-av",
          artifactId: "candidate-pico-local-av-v1",
          occurrences: 2,
        },
      ],
      duplicateReferences: 1,
    },
    exceptions: [
      {
        kind: "cross_project_same_title",
        identity: "cross-project-same-title:本地影音播放",
        message: "相同标题的任务出现在 2 个不同项目/作用域，按稳定身份分别保留，不合并",
        taskId: null,
        artifactId: null,
        projectId: null,
        title: "本地影音播放",
        occurrences: null,
        identities: [
          "project:spatial-workbench-synthetic:task:task-av",
          "project:other-project-synthetic:task:task-av-other",
        ],
      },
      {
        kind: "duplicate_reference",
        identity:
          "duplicate-reference:spatial-workbench-synthetic:pico-local-av:candidate-pico-local-av-v1",
        message: "任务 pico-local-av 对产物 candidate-pico-local-av-v1 的引用重复 2 次，只计一次唯一关联",
        taskId: "pico-local-av",
        artifactId: "candidate-pico-local-av-v1",
        projectId: "spatial-workbench-synthetic",
        title: null,
        occurrences: 2,
        identities: ["project:spatial-workbench-synthetic:task:pico-local-av"],
      },
      {
        kind: "unassigned_task",
        identity: "unassigned-task:unassigned-hotfix-synthetic",
        message: "任务 unassigned-hotfix-synthetic 没有归属目标，已列入待归属清单",
        taskId: "unassigned-hotfix-synthetic",
        artifactId: null,
        projectId: null,
        title: "无归属临时修复",
        occurrences: null,
        identities: ["unassigned:none:task:unassigned-hotfix-synthetic"],
      },
    ],
    counts: {
      goals: 1,
      projects: 2,
      keyResults: 2,
      acceptanceItems: 2,
      tasks: 5,
      artifacts: 1,
      unassigned: 1,
      uniqueAssociations: 1,
      duplicateReferences: 1,
    },
  },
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

const ADJUSTMENT_BEFORE = {
  title: "Goal One",
  owner: "owner-a",
  acceptance: "Acceptance One",
  priority: 1,
  constraints: ["不得重发已受理任务"],
} as const;

const ADJUSTMENT_AFTER = {
  title: "Goal One",
  owner: "owner-a",
  acceptance: "Acceptance One",
  priority: 1,
  constraints: ["不得重发已受理任务", "不中断在制的任务"],
  priorityNote: "本地影音优先",
} as const;

const ADJUSTMENT_UPDATE = {
  id: "update-1",
  before: ADJUSTMENT_BEFORE,
  after: ADJUSTMENT_AFTER,
  changedFields: ["constraints", "priorityNote"],
  updatedAt: "2026-12-21T00:02:00Z",
  decider: "user-synthetic",
  sourceRef: "source-update-synthetic",
  beforeRevision: 1,
  afterRevision: 2,
  origin: "synthetic" as const,
};

const ADJUSTMENT_DELIVERY_RECEIPT = {
  id: "delivery-1",
  recipient: "owner-a",
  deliveredAt: "2026-12-21T00:01:00Z",
  sourceRef: "source-delivery-synthetic",
  origin: "synthetic" as const,
};

const ADJUSTMENT_EXECUTION_RECEIPT = {
  id: "exec-1",
  taskId: "task-exec-1",
  taskTitle: "执行任务",
  owner: "worker-a",
  plan: "按新约束执行",
  status: "accepted" as const,
  acceptedAt: "2026-12-21T00:03:00Z",
  sourceRef: "source-exec-synthetic",
  origin: "synthetic" as const,
};

const ADJUSTMENT_WRITE_INTERFACE = [
  {
    channel: "delivery" as const,
    state: "available" as const,
    available: true,
    reason: null,
    checkedAt: "2026-12-21T00:00:00Z",
    sourceRef: "source-interface-synthetic",
    origin: "synthetic" as const,
  },
  {
    channel: "order_update" as const,
    state: "available" as const,
    available: true,
    reason: null,
    checkedAt: "2026-12-21T00:00:00Z",
    sourceRef: "source-interface-synthetic",
    origin: "synthetic" as const,
  },
  {
    channel: "execution" as const,
    state: "available" as const,
    available: true,
    reason: null,
    checkedAt: "2026-12-21T00:00:00Z",
    sourceRef: "source-interface-synthetic",
    origin: "synthetic" as const,
  },
];

function adjustmentItemBase(adjustmentId: string) {
  return {
    adjustmentId,
    goalId: "goal-1",
    goalTitle: "Goal One",
    decider: "user-synthetic",
    decidedAt: "2026-12-21T00:00:00Z",
    confirmationKind: "recorded" as const,
    baseRevision: 1,
    resultRevision: 2,
  };
}

export const PA_ADJUSTMENT_EXECUTION: PaAdjustmentExecutionDto = {
  schema: "pa-adjustment-execution/v1",
  origin: "synthetic",
  writeInterface: ADJUSTMENT_WRITE_INTERFACE.map((entry) => ({ ...entry })),
  items: [
    {
      ...adjustmentItemBase("adj-confirm-only"),
      confirmationKind: "unchanged",
      resultRevision: 1,
      origin: "unknown",
      delivered: {
        state: "pending_sync",
        verified: false,
        receipt: null,
        reason: "delivery_receipt_missing",
      },
      orderUpdated: {
        state: "pending_sync",
        verified: false,
        update: null,
        reason: "order_update_receipt_missing",
      },
      execution: {
        state: "pending_sync",
        verified: false,
        receipt: null,
        reason: "execution_receipt_missing",
      },
      pendingSync: {
        pending: true,
        reasons: [
          "delivery_receipt_missing",
          "order_update_receipt_missing",
          "execution_receipt_missing",
        ],
      },
    },
    {
      ...adjustmentItemBase("adj-delivered"),
      origin: "synthetic",
      delivered: {
        state: "verified",
        verified: true,
        receipt: { ...ADJUSTMENT_DELIVERY_RECEIPT },
        reason: null,
      },
      orderUpdated: {
        state: "pending_sync",
        verified: false,
        update: null,
        reason: "order_update_receipt_missing",
      },
      execution: {
        state: "pending_sync",
        verified: false,
        receipt: null,
        reason: "execution_receipt_missing",
      },
      pendingSync: {
        pending: true,
        reasons: ["order_update_receipt_missing", "execution_receipt_missing"],
      },
    },
    {
      ...adjustmentItemBase("adj-updated"),
      origin: "synthetic",
      delivered: {
        state: "verified",
        verified: true,
        receipt: { ...ADJUSTMENT_DELIVERY_RECEIPT },
        reason: null,
      },
      orderUpdated: {
        state: "verified",
        verified: true,
        update: {
          ...ADJUSTMENT_UPDATE,
          before: { ...ADJUSTMENT_BEFORE, constraints: [...ADJUSTMENT_BEFORE.constraints] },
          after: { ...ADJUSTMENT_AFTER, constraints: [...ADJUSTMENT_AFTER.constraints] },
          changedFields: [...ADJUSTMENT_UPDATE.changedFields],
        },
        reason: null,
      },
      execution: {
        state: "pending_sync",
        verified: false,
        receipt: null,
        reason: "execution_receipt_missing",
      },
      pendingSync: { pending: true, reasons: ["execution_receipt_missing"] },
    },
    {
      ...adjustmentItemBase("adj-executed"),
      origin: "synthetic",
      delivered: {
        state: "verified",
        verified: true,
        receipt: { ...ADJUSTMENT_DELIVERY_RECEIPT },
        reason: null,
      },
      orderUpdated: {
        state: "verified",
        verified: true,
        update: {
          ...ADJUSTMENT_UPDATE,
          before: { ...ADJUSTMENT_BEFORE, constraints: [...ADJUSTMENT_BEFORE.constraints] },
          after: { ...ADJUSTMENT_AFTER, constraints: [...ADJUSTMENT_AFTER.constraints] },
          changedFields: [...ADJUSTMENT_UPDATE.changedFields],
        },
        reason: null,
      },
      execution: {
        state: "verified",
        verified: true,
        receipt: { ...ADJUSTMENT_EXECUTION_RECEIPT },
        reason: null,
      },
      pendingSync: { pending: false, reasons: [] },
    },
  ],
  counts: {
    adjustments: 4,
    delivered: 3,
    orderUpdated: 2,
    executionVerified: 1,
    pendingSync: 3,
  },
  exceptions: [],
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

// ---------------------------------------------------------------------------
// KR1.4 F1 delivery acceptance page fixture (synthetic, mirrors the P0 F1
// scenario: qualified delivery, half-fixed checks-pass, screenshot-only).
// ---------------------------------------------------------------------------

const DELIVERY_AESTHETIC = {
  state: "pending_user" as const,
  label: "待用户判断" as const,
  decidedBy: null,
  note: "审美判断由本人给出；技术结论不替代本人审美判断。",
};

const DELIVERY_TECHNICAL_NOTE = "技术结论由交付证据与逐条判定派生，不包含本人审美判断。";

const DELIVERY_REACHABLE_ARTIFACT = {
  ref: "pico-local-av-v1/manifest.json",
  kind: "app_build",
  summary: "合成交付物",
  openable: true,
  openMode: "read_only_locator" as const,
  reason: null,
  readOnly: true as const,
};

const DELIVERY_SYNTHETIC_ARTIFACT = {
  ref: "synthetic://artifacts/pico-local-av-v1-screenshot",
  kind: "app_build",
  summary: "合成交付物（未落盘）",
  openable: false,
  openMode: "synthetic_preview" as const,
  reason: "synthetic_artifact_not_materialized" as const,
  readOnly: true as const,
};

export const PA_DELIVERY_ACCEPTANCE: PaDeliveryAcceptanceDto = {
  schema: "pa-delivery-acceptance/v1",
  origin: "synthetic",
  deliverables: [
    {
      id: "qualified-delivery",
      title: "合格交付",
      owner: "worker-synthetic",
      goalId: "goal-1",
      origin: "synthetic",
      artifact: { ...DELIVERY_REACHABLE_ARTIFACT },
      verdict: "passed",
      verdictLabel: "通过",
      missingItems: [],
      items: [
        {
          id: "dev_complete",
          title: "开发完成",
          result: "passed",
          label: "通过",
          evidenceKind: "dev_complete",
          evidenceOrigin: "synthetic",
          detail: null,
          reason: null,
          source: "evidence",
        },
        {
          id: "offline_test",
          title: "离线测试",
          result: "passed",
          label: "通过",
          evidenceKind: "offline_test",
          evidenceOrigin: "synthetic",
          detail: null,
          reason: null,
          source: "evidence",
        },
        {
          id: "real_device",
          title: "真实设备验证",
          result: "passed",
          label: "通过",
          evidenceKind: "real_device",
          evidenceOrigin: "synthetic",
          detail: null,
          reason: null,
          source: "evidence",
        },
      ],
      technical: {
        verdict: "passed",
        verdictLabel: "通过",
        note: DELIVERY_TECHNICAL_NOTE,
      },
      aesthetic: { ...DELIVERY_AESTHETIC },
      evidence: {
        devComplete: "passed",
        offlineTests: "passed",
        realDeviceVerification: "passed",
        onlyScreenshot: false,
      },
      recordedAt: "2026-12-21T00:00:00Z",
    },
    {
      id: "half-fixed-checks-pass",
      title: "只修了一半但常规检查通过",
      owner: "worker-synthetic",
      goalId: "goal-1",
      origin: "synthetic",
      artifact: { ...DELIVERY_REACHABLE_ARTIFACT },
      verdict: "rejected",
      verdictLabel: "退回缺项（未通过）",
      missingItems: [
        {
          itemId: "crit-stream",
          title: "串流等待新版 SDK 条件可见",
          detail: "缺项：恢复条件未记录",
        },
      ],
      items: [
        {
          id: "dev_complete",
          title: "开发完成",
          result: "passed",
          label: "通过",
          evidenceKind: "dev_complete",
          evidenceOrigin: "synthetic",
          detail: null,
          reason: null,
          source: "evidence",
        },
        {
          id: "offline_test",
          title: "离线测试",
          result: "passed",
          label: "通过",
          evidenceKind: "offline_test",
          evidenceOrigin: "synthetic",
          detail: null,
          reason: null,
          source: "evidence",
        },
        {
          id: "real_device",
          title: "真实设备验证",
          result: "pending_verification",
          label: "待验证",
          evidenceKind: "real_device",
          evidenceOrigin: "synthetic",
          detail: "尚未取得真机验证结果，保持待验证",
          reason: null,
          source: "evidence",
        },
        {
          id: "crit-stream",
          title: "串流等待新版 SDK 条件可见",
          result: "failed",
          label: "未通过",
          evidenceKind: "real_device",
          evidenceOrigin: "synthetic",
          detail: "缺项：恢复条件未记录",
          reason: null,
          source: "criterion",
        },
      ],
      technical: {
        verdict: "rejected",
        verdictLabel: "退回缺项（未通过）",
        note: DELIVERY_TECHNICAL_NOTE,
      },
      aesthetic: { ...DELIVERY_AESTHETIC },
      evidence: {
        devComplete: "passed",
        offlineTests: "passed",
        realDeviceVerification: "unknown",
        onlyScreenshot: false,
      },
      recordedAt: "2026-12-21T00:00:00Z",
    },
    {
      id: "screenshot-only",
      title: "仅有截图",
      owner: "worker-synthetic",
      goalId: "goal-1",
      origin: "synthetic",
      artifact: { ...DELIVERY_SYNTHETIC_ARTIFACT },
      verdict: "pending_verification",
      verdictLabel: "待验证",
      missingItems: [],
      items: [
        {
          id: "dev_complete",
          title: "开发完成",
          result: "pending_verification",
          label: "待验证",
          evidenceKind: "dev_complete",
          evidenceOrigin: "synthetic",
          detail: "开发尚未完成，待补齐后再验收",
          reason: null,
          source: "evidence",
        },
        {
          id: "offline_test",
          title: "离线测试",
          result: "pending_verification",
          label: "待验证",
          evidenceKind: "offline_test",
          evidenceOrigin: "synthetic",
          detail: "证据状态未知，保持待验证",
          reason: null,
          source: "evidence",
        },
        {
          id: "real_device",
          title: "真实设备验证",
          result: "pending_verification",
          label: "待验证",
          evidenceKind: "screenshot",
          evidenceOrigin: "synthetic",
          detail: "仅有截图，不能替代真实运行验证",
          reason: "screenshot_not_real_run",
          source: "evidence",
        },
      ],
      technical: {
        verdict: "pending_verification",
        verdictLabel: "待验证",
        note: DELIVERY_TECHNICAL_NOTE,
      },
      aesthetic: { ...DELIVERY_AESTHETIC },
      evidence: {
        devComplete: "failed",
        offlineTests: "unknown",
        realDeviceVerification: "unknown",
        onlyScreenshot: true,
      },
      recordedAt: "2026-12-21T00:00:00Z",
    },
  ],
  counts: {
    deliverables: 3,
    passed: 1,
    rejected: 1,
    pendingVerification: 1,
    items: 10,
    itemsPassed: 5,
    itemsFailed: 1,
    itemsPendingVerification: 4,
    itemsPendingUser: 0,
    itemsPlatformLimited: 0,
    toolReceipts: 2,
    toolReceiptsValid: 1,
    toolReceiptsInvalid: 1,
  },
  toolEvidence: {
    role: "tool_evidence",
    countedAsProductAcceptance: false,
    note: "工具证据不计入产品验收页的交付物判定与计数，证据文件字节校验仍由 scripts/verify_acceptance_receipt.py 完成。",
    receipts: [
      {
        id: "tool-receipt-valid",
        receiptId: "receipt-synthetic-001",
        isolation: "synthetic",
        trials: 2,
        valid: true,
        errors: [],
        summary: {
          total: 2,
          passed: 2,
          failed: 0,
          timeout: 0,
          rollback: 0,
          error: 0,
          denominator: 2,
        },
        graderIndependent: true,
        manifestSha256: "e".repeat(64),
        countedAsProductAcceptance: false,
        recordedAt: "2026-12-21T00:00:00Z",
      },
      {
        id: "tool-receipt-invalid",
        receiptId: null,
        isolation: "unknown",
        trials: null,
        valid: false,
        errors: ["回执结构不符合 sf-acceptance-receipt/v1"],
        summary: null,
        graderIndependent: null,
        manifestSha256: null,
        countedAsProductAcceptance: false,
        recordedAt: "2026-12-21T00:00:00Z",
      },
    ],
  },
  exceptions: [],
};

const OUTCOME_STAGE_ZERO = { missing: 0, failed: 0, unreachable: 0, unknown: 0 } as const;

export const PA_OUTCOME_PROGRESS: PaOutcomeProgressDto = {
  schema: "pa-outcome-progress/v1",
  origin: "synthetic",
  scopeProjectId: null,
  stages: [
    {
      id: "accepted",
      label: "已接手",
      numerator: 4,
      denominator: 4,
      evidenceStatus: "valid",
      evidenceLabel: "有效",
      evidenceCounts: { valid: 4, expired: 0, untested: 0, ...OUTCOME_STAGE_ZERO },
      changedAt: "2026-12-21T02:00:00Z",
      verdict: null,
      verdictLabel: null,
    },
    {
      id: "development",
      label: "开发进度",
      numerator: 4,
      denominator: 4,
      evidenceStatus: "valid",
      evidenceLabel: "有效",
      evidenceCounts: { valid: 4, expired: 0, untested: 0, ...OUTCOME_STAGE_ZERO },
      changedAt: "2026-12-21T02:00:00Z",
      verdict: null,
      verdictLabel: null,
    },
    {
      id: "acceptance",
      label: "验收进度",
      numerator: 2,
      denominator: 4,
      evidenceStatus: "expired",
      evidenceLabel: "已失效",
      evidenceCounts: { valid: 2, expired: 1, untested: 1, ...OUTCOME_STAGE_ZERO },
      changedAt: "2026-12-21T04:00:00Z",
      verdict: null,
      verdictLabel: null,
    },
    {
      id: "final",
      label: "最终结果",
      numerator: 2,
      denominator: 4,
      evidenceStatus: "expired",
      evidenceLabel: "已失效",
      evidenceCounts: { valid: 2, expired: 1, untested: 1, ...OUTCOME_STAGE_ZERO },
      changedAt: "2026-12-21T04:00:00Z",
      verdict: "pending",
      verdictLabel: "进行中（未全部验收通过）",
    },
  ],
  finalResult: {
    verdict: "pending",
    verdictLabel: "进行中（未全部验收通过）",
    numerator: 2,
    denominator: 4,
    blocked: false,
    reopenedCount: 0,
    changedAt: "2026-12-21T04:00:00Z",
  },
  items: [
    {
      id: "item-a",
      workOrderId: "wo-a",
      projectId: "proj-a",
      title: "离线回归与真机验证均通过",
      owner: "worker-synthetic",
      origin: "synthetic",
      accepted: true,
      acceptedAt: "2026-12-21T02:00:00Z",
      developmentStatus: "closed",
      developmentCounted: true,
      acceptanceState: "passed",
      acceptanceLabel: "通过",
      evidenceStatus: "valid",
      evidenceLabel: "有效",
      blocked: false,
      evidenceChangedAt: "2026-12-21T03:05:00Z",
      changedAt: "2026-12-21T04:00:00Z",
      latestAttempt: 1,
      reopenCount: 0,
      lastReopenedAt: null,
      reopens: [],
    },
    {
      id: "item-b",
      workOrderId: "wo-b",
      projectId: "proj-a",
      title: "离线回归验证通过",
      owner: "worker-synthetic",
      origin: "synthetic",
      accepted: true,
      acceptedAt: "2026-12-21T02:00:00Z",
      developmentStatus: "closed",
      developmentCounted: true,
      acceptanceState: "passed",
      acceptanceLabel: "通过",
      evidenceStatus: "valid",
      evidenceLabel: "有效",
      blocked: false,
      evidenceChangedAt: "2026-12-21T03:00:00Z",
      changedAt: "2026-12-21T04:00:00Z",
      latestAttempt: 1,
      reopenCount: 0,
      lastReopenedAt: null,
      reopens: [],
    },
    {
      id: "item-c",
      workOrderId: "wo-c",
      projectId: "proj-a",
      title: "真机验证尚未执行",
      owner: "worker-synthetic",
      origin: "synthetic",
      accepted: true,
      acceptedAt: "2026-12-21T02:00:00Z",
      developmentStatus: "closed",
      developmentCounted: true,
      acceptanceState: "pending",
      acceptanceLabel: "待验收",
      evidenceStatus: "untested",
      evidenceLabel: "未测",
      blocked: false,
      evidenceChangedAt: "2026-12-21T03:10:00Z",
      changedAt: "2026-12-21T04:00:00Z",
      latestAttempt: 1,
      reopenCount: 0,
      lastReopenedAt: null,
      reopens: [],
    },
    {
      id: "item-d",
      workOrderId: "wo-d",
      projectId: "proj-a",
      title: "验证证据已失效",
      owner: "worker-synthetic",
      origin: "synthetic",
      accepted: true,
      acceptedAt: "2026-12-21T02:00:00Z",
      developmentStatus: "closed",
      developmentCounted: true,
      acceptanceState: "pending",
      acceptanceLabel: "待验收",
      evidenceStatus: "expired",
      evidenceLabel: "已失效",
      blocked: false,
      evidenceChangedAt: "2026-12-21T03:15:00Z",
      changedAt: "2026-12-21T04:00:00Z",
      latestAttempt: 1,
      reopenCount: 0,
      lastReopenedAt: null,
      reopens: [],
    },
  ],
  reopenHistory: [],
  counts: {
    items: 4,
    accepted: 4,
    developmentDone: 4,
    acceptancePassed: 2,
    reopened: 0,
  },
  exceptions: [],
};

export const PA_OUTCOME_PROGRESS_REOPENED: PaOutcomeProgressDto = {
  schema: "pa-outcome-progress/v1",
  origin: "synthetic",
  scopeProjectId: "proj-a",
  stages: [
    {
      id: "accepted",
      label: "已接手",
      numerator: 1,
      denominator: 1,
      evidenceStatus: "valid",
      evidenceLabel: "有效",
      evidenceCounts: { valid: 1, expired: 0, untested: 0, ...OUTCOME_STAGE_ZERO },
      changedAt: "2026-12-21T02:00:00Z",
      verdict: null,
      verdictLabel: null,
    },
    {
      id: "development",
      label: "开发进度",
      numerator: 1,
      denominator: 1,
      evidenceStatus: "valid",
      evidenceLabel: "有效",
      evidenceCounts: { valid: 1, expired: 0, untested: 0, ...OUTCOME_STAGE_ZERO },
      changedAt: "2026-12-21T02:00:00Z",
      verdict: null,
      verdictLabel: null,
    },
    {
      id: "acceptance",
      label: "验收进度",
      numerator: 0,
      denominator: 1,
      evidenceStatus: "valid",
      evidenceLabel: "有效",
      evidenceCounts: { valid: 1, expired: 0, untested: 0, ...OUTCOME_STAGE_ZERO },
      changedAt: "2026-12-21T05:00:00Z",
      verdict: null,
      verdictLabel: null,
    },
    {
      id: "final",
      label: "最终结果",
      numerator: 0,
      denominator: 1,
      evidenceStatus: "valid",
      evidenceLabel: "有效",
      evidenceCounts: { valid: 1, expired: 0, untested: 0, ...OUTCOME_STAGE_ZERO },
      changedAt: "2026-12-21T05:00:00Z",
      verdict: "reopened",
      verdictLabel: "已重新打开（复验失败待处理）",
    },
  ],
  finalResult: {
    verdict: "reopened",
    verdictLabel: "已重新打开（复验失败待处理）",
    numerator: 0,
    denominator: 1,
    blocked: false,
    reopenedCount: 1,
    changedAt: "2026-12-21T05:00:00Z",
  },
  items: [
    {
      id: "item-a",
      workOrderId: "wo-a",
      projectId: "proj-a",
      title: "复验失败后重新打开",
      owner: "worker-synthetic",
      origin: "synthetic",
      accepted: true,
      acceptedAt: "2026-12-21T02:00:00Z",
      developmentStatus: "closed",
      developmentCounted: true,
      acceptanceState: "reopened",
      acceptanceLabel: "已重新打开（待复验）",
      evidenceStatus: "valid",
      evidenceLabel: "有效",
      blocked: false,
      evidenceChangedAt: "2026-12-21T03:00:00Z",
      changedAt: "2026-12-21T05:00:00Z",
      latestAttempt: 2,
      reopenCount: 1,
      lastReopenedAt: "2026-12-21T05:00:00Z",
      reopens: [{ attempt: 2, verifiedAt: "2026-12-21T05:00:00Z" }],
    },
  ],
  reopenHistory: [{ itemId: "item-a", attempt: 2, verifiedAt: "2026-12-21T05:00:00Z" }],
  counts: {
    items: 1,
    accepted: 1,
    developmentDone: 1,
    acceptancePassed: 0,
    reopened: 1,
  },
  exceptions: [],
};
