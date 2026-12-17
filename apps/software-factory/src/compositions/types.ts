export class FlowError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "FlowError";
  }
}

export interface FlowScope {
  factoryId: string;
  projectId: string;
}

export const FLOW_GOALS = ["inspect", "develop", "review", "verify", "acceptance", "delivery", "live"] as const;

export function isFlowGoal(value: unknown): value is FlowRequest["goal"] {
  return FLOW_GOALS.some(goal => goal === value);
}

export interface FlowRequest extends FlowScope {
  ref: string;
  goal: typeof FLOW_GOALS[number];
  requirementId: string;
  specId?: string;
  /** Opaque non-secret references only. The host resolves actual records. */
  inputs?: Record<string, string>;
}

export type FlowMilestone = "review" | "merge" | "artifact" | "deployment" | "acceptance" | "delivery" | "rollout" | "production";

export interface FlowCapability {
  milestone?: FlowMilestone;
  optional?: true;
  enumValues?: string[];
  requires?: string[];
  proves?: "review" | "acceptance" | "delivery" | "live";
  inputs: Record<string, string>;
  outputs: Record<string, string>;
  available: boolean;
  owner?: string;
  version?: string;
}

export interface FlowGap {
  code: string;
  owner: string;
  nextAction: string;
  nodePath?: string;
  input?: string;
}

export interface FlowNode {
  condition?: { input: string; equals: string; decision: "apply" | "not_applicable" | "waiting" };
  nodePath: string;
  op: "check" | "observe" | "join" | "session.v1";
  pipeline?: string;
  milestone?: FlowMilestone;
  needs: string[];
  with: Record<string, string>;
  outputs: Record<string, string>;
  capability?: string;
  check?: string;
  layer?: "deterministic" | "holdout";
  inputs?: string[];
  required: boolean;
  definitionRef: string;
}

export interface FlowPlan {
  cycleId?: string;
  request: FlowRequest;
  planDigest: string;
  policyDigest: string;
  candidateDigest?: string;
  holdoutDigest?: string;
  sourceRevision?: string;
  riskLevel?: "green" | "yellow" | "red";
  deadlineAt?: string;
  inputDigests?: Record<string, string>;
  resolvedDefinitions: Record<string, string>;
  bindingDigests?: Record<string, string>;
  checkDigests?: Record<string, string>;
  nodes: FlowNode[];
  outputs: Record<string, string>;
  gaps: FlowGap[];
}

export interface FlowRunScope extends FlowScope {
  rootRunId: string;
}

export interface FlowMutation extends FlowRunScope {
  revision: number;
  requestId: string;
}

export type FlowStatus = "pending" | "ready" | "running" | "waiting_input" | "waiting_approval"
  | "reconciling" | "failed" | "blocked" | "succeeded" | "skipped" | "cancelled";

export interface FlowIssue {
  code: string;
  owner: string;
  nextAction: string;
  observed?: string;
  expected?: string;
}

export interface FlowResult {
  autonomy?: import("../decision/autonomy.js").AutonomyResult;
  interventionRef?: string;
  sessionActions?: string[];
  processExited?: boolean;
  status: "succeeded" | "failed" | "waiting_input" | "waiting_approval" | "reconciling";
  issue?: FlowIssue;
  evidenceRef?: string;
  outputs?: Record<string, string>;
  expiresAt?: string;
  exitCode?: number;
}

export interface FlowAttempt {
  autonomy?: import("../decision/autonomy.js").AutonomyResult;
  interventionRef?: string;
  sessionId?: string;
  observations?: { evidenceRef: string; observedAt: string; leaseEpoch: number }[];
  firstEvidenceRef?: string;
  activeMs?: number;
  attempt: number;
  status: FlowStatus;
  inputDigest: string;
  leaseEpoch: number;
  startedAt: string;
  finishedAt?: string;
  issue?: FlowIssue;
  evidenceRef?: string;
  outputs?: Record<string, string>;
  expiresAt?: string;
  exitCode?: number;
}

export interface FlowNodeState {
  skipReason?: string;
  refreshDigest?: string;
  evidenceRef?: string;
  nodePath: string;
  status: FlowStatus;
  attempts: FlowAttempt[];
  issue?: FlowIssue;
  blockedBy: string[];
  rootCauseIds: string[];
  validity: "valid" | "stale" | "superseded";
}

export interface FlowRun extends FlowRunScope {
  cancelRequested?: boolean;
  interventionCount: number;
  plan: FlowPlan;
  revision: number;
  previousRunId?: string;
  status: FlowStatus;
  nodes: FlowNodeState[];
  createdAt: string;
  updatedAt: string;
  maxActiveMs: number;
  activeMs: number;
  deadlineAt?: string;
  outcomes: Record<"local" | "delivery" | "live", "not_requested" | "unknown" | "verified">;
}

export interface FlowRetryPreview {
  rootRunId: string;
  revision: number;
  nodePath: string;
  retryDigest: string;
  redo: string[];
  keep: string[];
  waiting: string[];
  blocked: string[];
}
