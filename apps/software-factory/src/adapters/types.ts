import type {
  BuildOutcome,
  CheckResult,
  ConcreteReasoningEffort,
  ExecutionPlan,
  ExecutionTargetConfig,
  ResolvedRoleContext,
  ReviewOutcome,
  SilentExecMode,
  StageName,
  WorkOrder,
  WorkItemExecution,
} from "../types.js";

/**
 * Sanitized view of WorkOrder exposed to Planner and Builder.
 * Explicitly omits `gates.holdout` so coding agents cannot see holdout tests or scripts.
 */
export interface SanitizedWorkOrderView {
  id: string;
  title: string;
  riskLevel: WorkOrder["metadata"]["riskLevel"];
  intent: WorkOrder["intent"];
  scope: WorkOrder["scope"];
  deterministicCheckNames: string[];
}

export interface AgentOutputChunk {
  stage: StageName;
  role?: string;
  providerId: string;
  model?: string;
  reasoningEffort?: ConcreteReasoningEffort;
  stream?: "text" | "stdout" | "stderr" | "status";
  text: string;
  final?: boolean;
}

export interface AdapterRuntimeContext {
  readOnlyScratch?: string;
  reviewIsolation?: { promptDigest: string; dispatched?: boolean; confirmed?: "sandbox" | "artifact" | "hub"; denied?: string };
  signal?: AbortSignal;
  traceSpanId?: string;
  traceAttempt?: number;
  traceNodeId?: string;
  runId: string;
  runDir: string;
  logsDir: string;
  worktreePath: string;
  silentExecMode: SilentExecMode;
  pythonwPath?: string;
  onOutput?: (chunk: AgentOutputChunk) => void;
  /** Opaque, already hashed references only. Never forward a session handle. */
  onNativeStatus?: (status: {
    state: NonNullable<WorkItemExecution["nativeAttempt"]>["state"];
    taskId?: string;
    sessionDigest?: string;
    bindingDigest?: string;
  }) => void;
}

export interface PlanRequest {
  providerId: string;
  execution?: ExecutionTargetConfig;
  role?: ResolvedRoleContext;
  specView: SanitizedWorkOrderView;
  contextSnippets: Array<{ path: string; content: string }>;
  runtime: AdapterRuntimeContext;
}

export interface BuildRequest {
  providerId: string;
  execution?: ExecutionTargetConfig;
  role?: ResolvedRoleContext;
  specView: SanitizedWorkOrderView;
  plan: ExecutionPlan;
  round: number;
  contextSnippets: Array<{ path: string; content: string }>;
  /** Redacted failure feedback from previous verification round (only on repair). */
  repairFeedback?: string;
  runtime: AdapterRuntimeContext;
}

export interface ReviewRequest {
  providerId: string;
  execution?: ExecutionTargetConfig;
  role?: ResolvedRoleContext;
  specView: SanitizedWorkOrderView;
  plan: ExecutionPlan;
  evidence?: { binding: object; references: Array<{
    id: string; source: "order" | "diff" | "change" | "context" | "check"; digest: string; path?: string; checkIndex?: number;
  }>;
    files: Array<{ path: string; content: string }> };
  diff: string;
  changedFiles: string[];
  checks: CheckResult[];
  runtime: AdapterRuntimeContext;
}

export interface HarnessCapabilities {
  submitGoal: boolean;
  resume: boolean;
  feedback: boolean;
  cancel: boolean;
  events: boolean;
}

export interface HarnessAdapter {
  capabilities(): HarnessCapabilities;
  /** One whole goal per call. The factory plan is a placeholder and must stay local. */
  submitGoal(req: BuildRequest): Promise<BuildOutcome>;
  /** Only on a bound live or restored session. Never resubmit the goal as feedback. */
  feedback?(req: BuildRequest): Promise<BuildOutcome>;
}

export interface AgentAdapter {
  readonly harness?: HarnessAdapter;
  readonly providerId: string;
  plan(req: PlanRequest): Promise<ExecutionPlan>;
  build(req: BuildRequest): Promise<BuildOutcome>;
  review(req: ReviewRequest): Promise<ReviewOutcome>;
}
