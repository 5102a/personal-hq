export type RiskLevel = "green" | "yellow" | "red";

export type StageName = "intake" | "plan" | "build" | "verify" | "repair" | "gate";

export type RunStatus =
  | "running"
  | "passed"
  | "paused_for_approval"
  | "waiting_inputs"
  | "blocked_red_gate"
  | "cancelled"
  | "failed_scope_violation"
  | "failed_exhausted"
  | "failed_error";

export type SilentExecMode = "auto" | "pythonw" | "node-hidden";

export type TransportMode = "aether-hub" | "local-only";

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "auto";

export type ConcreteReasoningEffort = Exclude<ReasoningEffort, "auto">;

export type PersistenceScope = "global" | "factory" | "project" | "pipeline" | "role";

export type ProjectIntegrationMode = "attached" | "factory-native";

export type DecisionBackendKind = "decision-api" | "openai-compatible" | "mcp-decision";

export type DecisionPrimitive = "yes_no" | "choose_one" | "score_levels" | "multi_label";

export type DecisionStrategy =
  | "direct"
  | "exclusive_route"
  | "multi_select_dag"
  | "multi_dimension"
  | "three_view_majority"
  | "counterfactual_verify"
  | "hierarchical"
  | "conditional_cascade"
  | "anchor_ranking"
  | "custom_graph";

export type DecisionDownstreamTolerance = "verified_search" | "advisory" | "gate";

export type DecisionCombineMode = "all" | "any" | "consensus" | "majority" | "weighted";

export type DecisionEvidenceState = "ready" | "missing" | "conflict" | "not_applicable";

export type DecisionLowConfidenceAction = "escalate_human" | "fallback_review" | "abort";

export interface DecisionUnitConfig {
  kind: DecisionBackendKind;
  /** HTTP endpoint URL (supports ${ENV_VAR} expansion). Required for decision-api & openai-compatible. */
  baseUrl?: string;
  /** Environment variable name holding the bearer API key. */
  apiKeyEnv?: string;
  /** Optional custom HTTP headers (supports ${ENV_VAR} expansion). */
  extraHeaders?: Record<string, string>;
  /** Model identifier (e.g. liquid/d1.3-ultra, deepseek-v4.1-flash, gpt-6-luna, claude-haiku-5.5). */
  model?: string;
  /** Reasoning effort for LLM backends (none | minimal | low | medium | high | xhigh | max). */
  reasoningEffort?: ConcreteReasoningEffort;
  temperature?: number;
  maxTokens?: number;
  timeoutSec?: number;
  /** Ordered fallback DecisionUnit IDs tried when this unit fails or times out. */
  fallback?: string[];
  /** MCP server command/args when kind === "mcp-decision". */
  mcpCommand?: string;
  mcpArgs?: string[];
  mcpServerName?: string;
}

export interface DecisionCondition {
  ref: string;
  op: "eq" | "gte" | "lt";
  value: boolean | string | number;
}

export interface DecisionQuestionSpec {
  id: string;
  primitive: DecisionPrimitive;
  /** Proposition for yes_no or label prompt. */
  proposition?: string;
  /** Question text for choose_one / score_levels / multi_label. */
  question?: string;
  /** 2-12 mutually exclusive labels for choose_one (include fallback "其他" / "other" when open). */
  options?: string[];
  /** 2-12 ordered anchors from low to high for score_levels. */
  levels?: string[];
  /** Candidate definitions for multi_select_dag / multi_label. */
  candidates?: Array<{
    id: string;
    description: string;
    requires?: string[];
    after?: string[];
    counterexample?: string;
    allowed?: boolean;
  }>;
  /** Optional conditional wave reference (Wave 2 only fires when Wave 1 ref reliably satisfies op). */
  when?: DecisionCondition;
  /** Optional invert flag for three_view_majority / counterfactual_verify. */
  invert?: boolean;
  /** Optional per-question unit override (allows cross-model composition in custom_graph). */
  unit?: string;
  /** Optional dependency node IDs for custom_graph execution. */
  dependsOn?: string[];
}

export interface DecisionFastRule {
  id: string;
  /** Regex or substring match on state or field. */
  matchRegex?: string;
  fieldEquals?: { field: string; value: string | number | boolean };
  result: string | boolean | number;
  reason?: string;
}

export interface DecisionBatchConfig {
  enabled?: boolean;
  maxItems?: number;
  maxQuestionsPerItem?: number;
  parallelism?: number;
  maxCallsBudget?: number;
  dedupe?: boolean;
}

export interface DecisionGateConfig {
  id?: string;
  /** Primary DecisionUnit ID from global agents.yaml or factory config. */
  unit: string;
  downstream?: DecisionDownstreamTolerance;
  strategy?: DecisionStrategy;
  minConfidence?: number;
  combine?: DecisionCombineMode;
  adrScopes?: Array<"global" | "factory" | "project">;
  adrTags?: string[];
  fastRules?: DecisionFastRule[];
  batch?: DecisionBatchConfig;
  questions?: DecisionQuestionSpec[];
  /** Optional mapping from decision output label/value to next pipeline stage/branch. */
  routeMap?: Record<string, string>;
  /** Optional shadow unit ID for offline/advisory comparison (never auto-overrides primary). */
  shadowUnit?: string;
  onLowConfidence?: DecisionLowConfidenceAction;
  inputSpec?: {
    fields?: string[];
    maxStateChars?: number;
  };
  outputSpec?: {
    targetField?: string;
    shortlistLimit?: number;
    minScore?: number;
    minGap?: number;
  };
}

export interface DecisionQuestionResult {
  id: string;
  primitive: DecisionPrimitive;
  status: "ok" | "not_applicable" | "blocked" | "error";
  wave: number;
  unitId?: string;
  model?: string;
  answer?: boolean | null;
  pYes?: number;
  choice?: string | null;
  score?: number;
  levels?: string[];
  selected?: string[];
  probabilities?: Record<string, number>;
  confidence?: number;
  needsReview: boolean;
  reason?: string;
  elapsedMs: number;
  costUsd?: number | null;
  error?: string;
}

export interface DecisionItemInput {
  id: string;
  state: string;
  evidence?: DecisionEvidenceState;
  highRisk?: boolean;
  deterministicFacts?: Record<string, unknown>;
}

export interface DecisionExecutionResult {
  gateId?: string;
  unitId: string;
  strategy: DecisionStrategy;
  downstream: DecisionDownstreamTolerance;
  status: "decided" | "review" | "short_circuited" | "blocked_gate" | "error";
  /** Final normalized decision value (boolean / label / ordered list / object) when status === "decided". */
  decision: unknown;
  combined?: boolean | string | null;
  selectedRoute?: string;
  confidence?: number;
  needsReview: boolean;
  advice: "proceed" | "lm_review" | "human_review" | "check_usage";
  matchedAdrIds: string[];
  results: DecisionQuestionResult[];
  batchResults?: Array<{
    itemId: string;
    status: "decided" | "review" | "short_circuited" | "error";
    decision: unknown;
    needsReview: boolean;
    results: DecisionQuestionResult[];
  }>;
  shortlist?: Array<{ label: string; score: number; confidence?: number }>;
  shadow?: {
    unitId: string;
    model?: string;
    decision: unknown;
    elapsedMs: number;
    error?: string;
  };
  callsUsed: number;
  elapsedMs: number;
  knownCostUsd: number | null;
  reason: string;
  createdAt: string;
}

export type AdrScope = "global" | "factory" | "project";
export type AdrStatus = "active" | "superseded" | "deprecated";
export type AdrAutonomyRule = "auto_allow" | "auto_deny" | "ask_human" | "escalate_human";

export interface AdrRecord {
  id: string;
  scope: AdrScope;
  factoryId?: string;
  projectId?: string;
  title: string;
  category: string;
  status: AdrStatus;
  supersededBy?: string | null;
  appliesTo?: {
    pipelines?: string[];
    roles?: string[];
    stages?: string[];
    tags?: string[];
  };
  autonomyRule: AdrAutonomyRule;
  trigger: string;
  decision: string;
  rationale?: string;
  source: "human_approval" | "manual_cli" | "manual_api" | "review_feedback";
  sourceRunId?: string;
  createdAt: string;
  updatedAt: string;
  filePath?: string;
}

export interface ProviderMetricEntry {
  success: number;
  failure: number;
  consecutiveFailures: number;
  avgDurationMs: number;
  lastUsedAt: string;
  lastError?: string | null;
  cooldownUntil?: string | null;
}

export interface RolePersistentState {
  roleId: string;
  factoryId: string;
  updatedAt: string;
  stats: {
    totalInvocations: number;
    successCount: number;
    failureCount: number;
    firstPassRate: number;
    avgDurationMs: number;
  };
  providerMetrics: Record<string, ProviderMetricEntry>;
}

export interface ScopeSnapshot {
  scope: PersistenceScope;
  id?: string;
  factoryId?: string;
  rootDir: string;
  integrationMode?: ProjectIntegrationMode;
  nativeDir?: string | null;
  memoryPath: string;
  contextPath: string;
  statePath: string;
  ledgerPath: string;
  memory: string;
  context: Record<string, unknown>;
  state: Record<string, unknown>;
  recentLedger: Array<Record<string, unknown>>;
  bridgedGuides?: string[];
}

export interface HydratedContextLayer {
  scope: PersistenceScope;
  id?: string;
  source: string;
  memory: string;
  context: Record<string, unknown>;
}

export interface HydratedContextBundle {
  factoryId: string;
  projectId?: string;
  pipelineId?: string;
  roleId: string;
  runId: string;
  nodeId: string;
  layers: HydratedContextLayer[];
  adrs: AdrRecord[];
  bridgedProjectGuides: Array<{ path: string; excerpt: string }>;
  renderedPromptPrefix: string;
  createdAt: string;
}

export type WorkspaceStatus = "active" | "awaiting_merge" | "merged" | "archived" | "pruned";

export interface WorkspaceRecord {
  workspaceId: string;
  factoryId: string;
  projectId?: string;
  pipelineId?: string;
  runId: string;
  specId: string;
  targetRepo: string;
  baseBranch: string;
  worktreeBranch: string;
  worktreePath: string;
  ownerRoles: string[];
  status: WorkspaceStatus;
  commitSha?: string | null;
  changedFilesCount?: number;
  createdAt: string;
  updatedAt: string;
  prunedAt?: string | null;
}

export type SideEffectKind =
  | "git_worktree"
  | "git_branch"
  | "code_diff"
  | "test_report"
  | "build_artifact"
  | "role_log"
  | "compiled_config"
  | "decision_audit"
  | "external_action";

export interface SideEffectRecord {
  id: string;
  ts: string;
  factoryId: string;
  projectId?: string;
  pipelineId?: string;
  runId: string;
  roleId?: string;
  nodeId?: string;
  providerId?: string;
  kind: SideEffectKind;
  path?: string;
  summary: string;
  metadata?: Record<string, unknown>;
}

export type PipelineNodeKind = "agent" | "decision" | "shell";
export type PipelineNodeStatus =
  | "pending"
  | "running"
  | "waiting_approval"
  | "waiting_inputs"
  | "passed"
  | "degraded_passed"
  | "failed"
  | "skipped";

export interface PipelineNodeAttempt {
  attempt: number;
  providerId?: string;
  model?: string;
  reasoningEffort?: ConcreteReasoningEffort;
  status: "passed" | "failed" | "review";
  durationMs: number;
  artifactDir?: string;
  error?: string;
  ts: string;
}

export interface PipelineNodeState {
  verificationRef?: string;
  nodeId: string;
  stage: StageName;
  kind: PipelineNodeKind;
  roleId?: string;
  status: PipelineNodeStatus;
  attempts: PipelineNodeAttempt[];
  invocationCount?: number;
  assignedProvider?: string;
  assignedModel?: string;
  assignedEffort?: ConcreteReasoningEffort;
  worktreeId?: string;
  decisionResult?: DecisionExecutionResult;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
}

export interface ExecutionTargetConfig {
  model?: string;
  reasoningEffort?: ConcreteReasoningEffort;
}

export interface RoleTargetConfig {
  provider: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
}

export type RoleTarget = string | RoleTargetConfig;

export interface ResolvedRoleTarget {
  provider: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
}

export type FactoryStorageMode = "managed" | "external";

export type SharedCapabilityKind = "cli" | "mcp" | "sdk" | "skill";

export interface SharedCapabilityConfig {
  id: string;
  kind: SharedCapabilityKind;
  description?: string;
  /** Optional project ID that builds/provides this capability back to the factory. */
  providedByProject?: string;
  entry?: string;
  mcpServer?: string;
  skillPath?: string;
  tags?: string[];
}

export type LocalCliPreset = "agy" | "codex" | "claude" | "custom";

export interface LocalCliProviderConfig {
  agentOs?: import("./adapters/agentos.js").AgentOsBinding;
  kind: "local-cli";
  preset: LocalCliPreset;
  /** Optional explicit executable override (defaults to preset binary name). */
  command?: string;
  /** Custom args when preset="custom" or extra flags appended for built-in presets. */
  args?: string[];
  extraArgs?: string[];
  /** Optional default model passed to the CLI (`--model`). */
  model?: string;
  /** Optional default reasoning/thinking effort (`--effort` or `-c model_reasoning_effort=...`). */
  reasoningEffort?: ReasoningEffort;
  /** Optional build mode for agy preset: accept-edits | auto */
  agyBuildMode?: "accept-edits" | "auto";
  /** Opt in to read-only Codex output and factory-applied file writes. */
  codexBuildMode?: "patch";
  /** Opt in to bounded, same-run repair via a verified Claude session. */
  claudeNativeSession?: boolean;
  /** Sandbox for direct Codex builds only. */
  codexBuildSandbox?: "workspace-write" | "danger-full-access";
  timeoutSec?: number;
  env?: Record<string, string>;
  stdinPrompt?: boolean;
}

export interface AetherA2aProviderConfig {
  kind: "aether-a2a";
  /** Remote AetherDesk peer label or endpoint_id (omit or set "local" to call local AetherDesk Hub agent). */
  peer?: string;
  /** Target agent slug on the peer or local AetherDesk Hub (e.g. "claude", "codex", "agy"). */
  agentId: string;
  /** Optional default model forwarded in A2A message metadata (`model`). */
  model?: string;
  /** Optional default reasoning/thinking effort forwarded in A2A message metadata (`reasoningEffort`). */
  reasoningEffort?: ReasoningEffort;
  /** patch = remote returns structured JSON patches applied to local worktree; native = remote executes natively. */
  remoteMode?: "patch" | "native";
  timeoutSec?: number;
}

export interface OpenAICompatibleProviderConfig {
  kind: "openai-compatible";
  baseUrl: string;
  apiKeyEnv?: string;
  model: string;
  reasoningEffort?: ReasoningEffort;
  timeoutSec?: number;
  temperature?: number;
  maxTokens?: number;
  extraHeaders?: Record<string, string>;
}

export interface CliAgentProviderConfig {
  kind: "cli-agent";
  command: string;
  args: string[];
  timeoutSec?: number;
  env?: Record<string, string>;
  stdinPrompt?: boolean;
}

export interface MockProviderConfig {
  kind: "mock";
  scenarioPath?: string;
}

export type ProviderConfig =
  | LocalCliProviderConfig
  | AetherA2aProviderConfig
  | OpenAICompatibleProviderConfig
  | CliAgentProviderConfig
  | MockProviderConfig;

export interface RoleSkillRef {
  name: string;
  /** Optional path to a SKILL.md file to attach into role context. */
  path?: string;
  description?: string;
  /** When true (default when path is provided), reads and embeds skill instructions (bounded). */
  injectContent?: boolean;
}

export interface RolePersona {
  title: string;
  background: string;
  instructions?: string[];
}

export interface RoleCapabilities {
  tools?: {
    allow?: string[];
    deny?: string[];
  };
  mcpServers?: {
    allow?: string[];
    deny?: string[];
  };
  skills?: Array<string | RoleSkillRef>;
  directories?: {
    read?: string[];
    write?: string[];
    deny?: string[];
  };
}

export interface RoleProfile {
  primary: RoleTarget;
  escalateAfterFailures?: number;
  fallback?: RoleTarget[];
  /** Optional role-level default model applied to targets that omit `model`. */
  model?: string;
  /** Optional role-level default reasoning effort (`none|low|medium|high|xhigh|max|auto`). */
  reasoningEffort?: ReasoningEffort;
  /** Optional path to an existing Claude/Antigravity (.md/.json) or Codex (.toml) native agent definition to import and merge. */
  fromFile?: string;
  /** Optional pre-installed native agent name (e.g. for `agy --agent` or `claude --agent`). */
  nativeAgent?: string;
  persona?: RolePersona;
  capabilities?: RoleCapabilities;
}

export interface RoleOverride {
  primary?: RoleTarget;
  fallback?: RoleTarget[];
  model?: string;
  reasoningEffort?: ReasoningEffort;
  fromFile?: string;
  nativeAgent?: string;
  persona?: Partial<RolePersona>;
  capabilities?: RoleCapabilities;
}

export interface SharedAgentPoolConfig {
  apiVersion: "software-factory/v1";
  kind: "AgentPoolConfig";
  metadata?: {
    name?: string;
    description?: string;
  };
  providers: Record<string, ProviderConfig>;
  /** Global shared stateless fast-decision units (decision-api / openai-compatible / mcp-decision). */
  decisionUnits?: Record<string, DecisionUnitConfig>;
}

export interface AetherHubConfig {
  autoDiscover?: boolean;
  /** Optional explicit path to AetherDesk agent-hub.json descriptor. */
  descriptorPath?: string;
  callerAgent?: string;
}

export interface FactoryDefaults {
  maxRepairRounds: number;
  escalateAfterSameCause: number;
  stepTimeoutSec: number;
  maxTotalMinutes: number;
  cleanupWorktreeOnPass: boolean;
}

export interface FactoryConfig {
  apiVersion: "software-factory/v1";
  kind: "FactoryConfig";
  metadata: {
    name: string;
    description?: string;
  };
  runtime: {
    runsDir: string;
    worktreesDir?: string;
    resources?: Record<string, { capabilities: string[]; enabled?: boolean; expiresAt?: string }>;
    commitMode?: "verify-only" | "commit";
    approvalProvenance?: "audit" | "strict";
    recoveryMode?: "inspect" | "manual" | "startup";
    /** One human review for the whole requirement at development, merge and production. */
    approvalMode?: "three-gates";
    ledgerPath?: string;
    /** Enforces a single unified execution track so local agents are never duplicated across direct CLI + AetherDesk Hub. */
    transportMode?: TransportMode;
    /** When true (default for managed factories), merges compatible providers from ~/.software-factory/agents.yaml. */
    useSharedAgentPool?: boolean;
    silentExecMode: SilentExecMode;
    pythonwPath?: string;
  };
  aetherHub?: AetherHubConfig;
  providers: Record<string, ProviderConfig>;
  /** Optional factory-scoped fast decision units (merged with global agents.yaml decisionUnits). */
  decisionUnits?: Record<string, DecisionUnitConfig>;
  /** Optional named reusable decision gates configured at factory level. */
  decisionGates?: Record<string, DecisionGateConfig>;
  roles: {
    planner: RoleProfile;
    builder: RoleProfile;
    reviewer: RoleProfile;
    [roleName: string]: RoleProfile;
  };
  sharedCapabilities?: SharedCapabilityConfig[];
  defaults: FactoryDefaults;
}

export interface ExternalInput {
  owner: string;
  version?: string;
  expiresAt?: string;
}

export interface RunWait {
  approvalId?: string;
  reason: "yellow_gate_approval" | "decision_gate_escalation" | "dry_run_plan_only" | "external_inputs" | "builder_input" | "verifier_environment" | "dependencies" | "resources" | "recovery" | "node_review";
  nodeId?: string;
  since: string;
  gaps: Array<{ owner: string; inputs: string[] }>;
}

export interface ProjectConfig {
  requiredGates?: Pick<WorkOrder["gates"], "deterministic" | "holdout">;
  externalInputs?: Record<string, ExternalInput>;
  apiVersion: "software-factory/v1";
  kind: "ProjectConfig";
  metadata: {
    id: string;
    name: string;
    description?: string;
    tags?: string[];
    repositoryUrl?: string;
    /** attached = non-invasive external management for existing repos; factory-native = repo-resident .software-factory/. */
    integrationMode?: ProjectIntegrationMode;
  };
  target: {
    repo: string;
    baseBranch?: string;
    branchPrefix?: string;
    agentsGuide?: string;
  };
  defaults?: {
    pipeline?: string;
    riskLevel?: RiskLevel;
    scope?: {
      allowedPaths?: string[];
      forbiddenPaths?: string[];
    };
    gates?: {
      deterministic?: DeterministicCheck[];
      holdout?: HoldoutCheck[];
      review?: {
        enabled?: boolean;
        requireApprove?: boolean;
      };
    };
    capabilities?: RoleCapabilities;
    limits?: {
      maxRepairRounds?: number;
      escalateAfterSameCause?: number;
      stepTimeoutSec?: number;
      maxTotalMinutes?: number;
      deadlineAt?: string;
    };
    governance?: {
      approvalExpiresAt?: string;
      onYellow?: "pause_for_approval" | "proceed_with_approval";
      onRed?: "block";
      autoMergeOnGreen?: boolean;
    };
  };
  ci?: {
    provider?: string;
    releaseTagPrefix?: string;
    workflowFile?: string;
  };
}

export type ExecutionNode = { id: string; decisionGate?: string } & (
  | { kind: "approval" }
  | { kind: "work_order"; specId: string }
  | { kind: "resource"; capabilities: string[] }
  | { kind: "delivery"; target: string }
  | { kind: "pipeline"; version: string; environment: string; live?: boolean }
);

export interface NodeConfirmation {
  status: "confirmed" | "review" | "rejected";
  source: "evidence" | "model" | "human";
  decision?: Pick<DecisionExecutionResult, "unitId" | "status" | "confidence" | "callsUsed">;
}

export interface PipelineConfig {
  executionNodes?: ExecutionNode[];
  apiVersion: "software-factory/v1";
  kind: "PipelineConfig";
  metadata: {
    id: string;
    name: string;
    description?: string;
    tags?: string[];
  };
  stages?: StageName[];
  /** Optional named decision gates attached to pipeline lifecycle points (intake / post-verify / pre-gate). */
  decisionGates?: Record<string, DecisionGateConfig>;
  roles?: {
    planner?: string;
    builder?: string;
    reviewer?: string;
  };
  /** Optional default reasoning effort for all stages in this pipeline (overridable per role or per work order). */
  reasoningEffort?: ReasoningEffort;
  roleOverrides?: Record<string, RoleOverride>;
  limits?: {
    maxRepairRounds?: number;
    escalateAfterSameCause?: number;
    stepTimeoutSec?: number;
    maxTotalMinutes?: number;
    deadlineAt?: string;
  };
  governance?: {
    approvalExpiresAt?: string;
    onYellow?: "pause_for_approval" | "proceed_with_approval";
    onRed?: "block";
    autoMergeOnGreen?: boolean;
  };
}

export interface FactoryPresetSummary {
  id: string;
  name: string;
  description: string;
  defaultTransportMode: TransportMode;
  pipelines: string[];
  tags: string[];
}

export interface DeterministicCheck {
  /** Earlier deterministic checks that must pass before this command can run. */
  requires?: string[];
  inputs?: string[];
  name: string;
  command: string;
  cwd?: string;
  timeoutSec?: number;
}

export interface HoldoutCheck {
  inputs?: string[];
  name: string;
  type: "command" | "aap-recipe";
  command?: string;
  recipeId?: string;
  profile?: string;
  timeoutSec?: number;
  redactOutputOnFailure?: boolean;
}

export interface WorkOrderPipelineInline {
  /** Optional reference to a PipelineConfig id in the factory's pipelines/ directory. */
  ref?: string;
  stages?: StageName[];
  /** Optional named decision gates attached to pipeline lifecycle points (intake / post-verify / pre-gate). */
  decisionGates?: Record<string, DecisionGateConfig>;
  roles?: {
    planner?: string;
    builder?: string;
    reviewer?: string;
  };
  /** Optional work-order-level dynamic reasoning effort override across stages. */
  reasoningEffort?: ReasoningEffort;
  roleOverrides?: Record<string, RoleOverride>;
}

export type ExecutionMode = "managed" | "native" | "auto";

export interface ExecutionSelection {
  requested: ExecutionMode;
  effective: Exclude<ExecutionMode, "auto">;
  reason: string;
}

export interface WorkOrder {
  visualAcceptance?: import("./delivery/visual.js").VisualOrder;
  /** Omission preserves the pre-v0.10 managed pipeline. */
  execution?: { mode: ExecutionMode };
  executionNodes?: ExecutionNode[];
  apiVersion: "software-factory/v1";
  kind: "WorkOrder";
  metadata: {
    id: string;
    title: string;
    requirementId?: string;
    riskLevel: RiskLevel;
    owner?: string;
    tags?: string[];
  };
  /** Optional reference to a ProjectConfig id in the factory's projects/ directory. */
  project?: string;
  target: {
    repo: string;
    baseBranch?: string;
    branchPrefix?: string;
  };
  intent: {
    goal: string;
    requirements: string[];
    nonGoals?: string[];
    contextFiles?: string[];
  };
  scope: {
    allowedPaths: string[];
    forbiddenPaths?: string[];
  };
  pipeline?: WorkOrderPipelineInline;
  gates: {
    deterministic?: DeterministicCheck[];
    holdout?: HoldoutCheck[];
    review?: {
      enabled?: boolean;
      requireApprove?: boolean;
    };
  };
  limits?: {
    maxRepairRounds?: number;
    escalateAfterSameCause?: number;
    stepTimeoutSec?: number;
    maxTotalMinutes?: number;
    deadlineAt?: string;
  };
  governance?: {
    approvalExpiresAt?: string;
    onYellow?: "pause_for_approval" | "proceed_with_approval";
    onRed?: "block";
    autoMergeOnGreen?: boolean;
  };
}

export interface ResolvedRoleContext {
  roleName: string;
  nativeAgent?: string;
  sourceFormat?: "yaml" | "claude-md" | "claude-json" | "codex-toml";
  persona?: RolePersona;
  capabilities: {
    toolsAllow: string[];
    toolsDeny: string[];
    mcpAllow: string[];
    mcpDeny: string[];
    skills: RoleSkillRef[];
    readDirs: string[];
    writeDirs: string[];
    denyDirs: string[];
  };
}

export interface ExecutionPlan {
  summary: string;
  steps: string[];
  plannedFiles: string[];
  risks: string[];
  providerId: string;
  model?: string;
  reasoningEffort?: ConcreteReasoningEffort;
  createdAt: string;
}

export interface FileOperation {
  action: "write" | "replace" | "delete";
  path: string;
  content?: string;
  target?: string;
  replacement?: string;
}

export interface BuildOutcome {
  needsInput?: boolean;
  providerId: string;
  model?: string;
  reasoningEffort?: ConcreteReasoningEffort;
  summary: string;
  operationsApplied: string[];
  rawLogPath?: string;
  durationMs: number;
}

export interface CheckResult {
  /** An unmet prerequisite prevented launch. In this case exitCode is -1. */
  blockedBy?: string[];
  inputVersions?: Record<string, string>;
  layer: "scope" | "deterministic" | "holdout";
  name: string;
  passed: boolean;
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
  sanitizedSymptom: string;
  logPath?: string;
  logDigest?: string;
  logBytes?: number;
  logUnavailable?: boolean;
  privateLog?: string;
  interrupted?: boolean;
}

export interface ReviewProof {
  invalidatedBy?: string;
  ref: string;
  digest: string;
  round: number;
  attempt: number;
  status: "approved" | "code_defect" | "needs_verification" | "unconfirmed";
  reason?: string;
}

export interface ReviewOutcome {
  providerId: string;
  model?: string;
  reasoningEffort?: ConcreteReasoningEffort;
  approved: boolean;
  summary: string;
  blockers: string[];
  suggestions: string[];
  durationMs: number;
}

export interface RevisionRequest {
  baseSha: string;
  headSha: string;
  projectId?: string;
  unitId?: string;
}

export interface RevisionSubject extends RevisionRequest {
  changedFiles: string[];
  changeDigest: string;
}

export interface WorkItemExecution {
  /** When present the run can only verify this pair of commits. */
  revision?: RevisionRequest & { changeDigest?: string };
  checkpoint?: { cycleId: string; requestId: string; subjectDigest: string; candidateDigest?: string };
  execution?: ExecutionSelection;
  /** Latest observed native turn, separate from local run and delivery status. */
  nativeAttempt?: {
    providerId: string;
    round: number;
    state: "submitted" | "cancel_requested" | "cancel_confirmed" | "unconfirmed" | "completed" | "failed";
    taskRef?: string;
    sessionDigest?: string;
  };
  dependencyRuns?: Record<string, string>;
  resourceId?: string;
  executionNodes?: ExecutionNode[];
  confirmations?: Record<string, NodeConfirmation>;
  operatorActions?: Array<"approve" | "reject" | "cancel">;
}

export interface NodeInstance {
  runId: string;
  nodeId: string;
  kind: ExecutionNode["kind"] | PipelineNodeKind | "visual";
  status: string;
  executor?: string;
  attempts: number;
  waitReason?: string;
  waitingFor?: string[];
  durationMs?: number;
  startedAt?: string;
  finishedAt?: string;
  evidenceRefs: string[];
}

export interface RunState extends WorkItemExecution {
  /** Only a digest. The resume ticket stays outside the run and worktree. */
  nativeCheckpoint?: string;
  visualPolicy?: { required: boolean; states: string[] };
  /** A prior intake pause must not consume a requested preview. */
  previewPending?: boolean;
  previousRunId?: string;
  workflowVersion?: string;
  approvalProvenance?: "audit" | "strict";
  approvalHistory?: import("./delivery/approvals.js").ApprovalRequest[];
  executionTimings?: Record<string, { startedAt: string; finishedAt: string }>;
  nodePolicyDigest?: string;
  waitingMs?: number;
  baseSha?: string;
  worktreeCreated?: boolean;
  inputDigest?: string;
  inputVersions?: Record<string, string>;
  requirementId?: string;
  wait?: RunWait;
  apiVersion: "software-factory/v1";
  kind: "RunState";
  runId: string;
  factoryId?: string;
  projectId?: string;
  pipelineId?: string;
  specId: string;
  specPath: string;
  configPath: string;
  status: RunStatus;
  currentStage: StageName;
  approved: boolean;
  startedAt: string;
  updatedAt: string;
  targetRepo: string;
  baseBranch: string;
  worktreeBranch: string;
  worktreePath: string;
  plan: ExecutionPlan | null;
  repairRound: number;
  consecutiveSameCauseFailures: number;
  lastFailureFingerprint: string | null;
  builderRouteIndex: number;
  reasoningEffortOverride?: ReasoningEffort;
  providersUsed: string[];
  lastChecks: CheckResult[];
  reviewProof?: ReviewProof;
  lastReview: ReviewOutcome | null;
  commitSha: string | null;
  warnings: string[];
  error: string | null;
  /** Explicit pipeline node state machine (v0.4+). */
  nodes?: PipelineNodeState[];
  /** Recorded fast decision audits during this run (v0.4+). */
  decisions?: DecisionExecutionResult[];
  /** Workspace ID registered in workspaces.json (v0.4+). */
  workspaceId?: string;
}

export interface RunReceipt extends WorkItemExecution {
  targetProof?: import("./delivery/target.js").TargetProof;
  visualAcceptance?: import("./delivery/visual.js").VisualAcceptance;
  workflowVersion?: string;
  executionMs?: number;
  waitingMs?: number;
  evidence?: { local: "passed" | "failed" | "pending"; delivery: "unknown"; live: "unknown" };
  requirementId?: string;
  wait?: RunWait;
  apiVersion: "software-factory/v1";
  kind: "RunReceipt";
  runId: string;
  factoryId?: string;
  projectId?: string;
  pipelineId?: string;
  specId: string;
  status: Exclude<RunStatus, "running">;
  riskLevel: RiskLevel;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  workspace: {
    targetRepo: string;
    baseBranch: string;
    worktreeBranch: string;
    worktreePath: string;
    commitSha: string | null;
    changedFiles: string[];
    scopeViolations: string[];
  };
  checks: CheckResult[];
  reviewProof?: ReviewProof;
  review: ReviewOutcome | null;
  repairRounds: number;
  providersUsed: string[];
  warnings: string[];
  nextAction: string;
}

export interface ValidationIssue {
  path: string;
  message: string;
}

export interface FactoryRegistryEntry {
  id: string;
  name?: string;
  description?: string;
  storageMode?: FactoryStorageMode;
  preset?: string;
  rootDir?: string;
  configPath: string;
  specsDir?: string;
  projectsDir?: string;
  pipelinesDir?: string;
  runsDir?: string;
  tags?: string[];
  enabled?: boolean;
  registeredAt: string;
}

export interface FactoryRegistryFile {
  apiVersion: "software-factory/v1";
  kind: "FactoryRegistry";
  defaultFactoryId?: string;
  factories: FactoryRegistryEntry[];
}

export interface FactorySummary {
  id: string;
  name: string;
  description?: string;
  storageMode: FactoryStorageMode;
  preset?: string;
  rootDir: string;
  configPath: string;
  specsDir: string;
  projectsDir: string;
  pipelinesDir: string;
  runsDir: string;
  tags: string[];
  enabled: boolean;
  isDefault: boolean;
  exists: boolean;
  valid: boolean;
  error?: string;
  providerCount: number;
  roleCount: number;
  projectCount: number;
  pipelineCount: number;
  sharedCapabilityCount: number;
  specCount: number;
  sessionCount: number;
  activeSessions: number;
  lastSessionAt: string | null;
  lastSessionStatus: RunStatus | null;
}

export interface ProjectSummary {
  id: string;
  name: string;
  description?: string;
  repo: string;
  baseBranch: string;
  defaultPipeline?: string;
  riskLevel?: RiskLevel;
  tags: string[];
  repositoryUrl?: string;
  integrationMode?: ProjectIntegrationMode;
  nativeDirExists?: boolean;
  fileName: string;
  projectPath: string;
  repoExists: boolean;
  valid: boolean;
  error?: string;
}

export interface PipelineSummary {
  id: string;
  name: string;
  description?: string;
  stages: StageName[];
  roles: {
    planner: string;
    builder: string;
    reviewer: string;
  };
  tags: string[];
  fileName: string;
  pipelinePath: string;
  valid: boolean;
  error?: string;
}

export interface SpecSummary {
  requirementId?: string;
  id: string;
  title: string;
  riskLevel: RiskLevel;
  projectId?: string;
  pipelineId?: string;
  fileName: string;
  specPath: string;
  repo: string;
  goal: string;
  requirementsCount: number;
  deterministicChecksCount: number;
  holdoutChecksCount: number;
  reviewEnabled: boolean;
  valid: boolean;
  error?: string;
}

export type FactoryEventType =
  | "flow.updated"
  | "session.created"
  | "native.checkpoint"
  | "stage.changed"
  | "provider.invoked"
  | "agent.output"
  | "check.completed"
  | "review.completed"
  | "session.paused"
  | "session.approved"
  | "session.signal"
  | "session.rejected"
  | "session.cancelled"
  | "session.completed"
  | "session.failed"
  | "factory.created"
  | "factory.default_changed"
  | "factory.registered"
  | "factory.unregistered"
  | "project.upserted"
  | "project.removed"
  | "project.promoted"
  | "agent_pool.updated"
  | "decision.completed"
  | "adr.recorded"
  | "scope.updated"
  | "workspace.pruned"
  | "parallel.planned"
  | "parallel.task_updated"
  | "parallel.integrated"
  | "parallel.conflict_escalated"
  | "parallel.rolled_back"
  | "routing.shadow"
  | "routing.active"
  | "optimization.policy_changed"
  | "optimization.experience_extracted"
  | "optimization.experience_decided";

export interface FactoryEvent {
  seq: number;
  ts: string;
  factoryId: string;
  sessionId?: string;
  type: FactoryEventType;
  payload: Record<string, unknown>;
}

export interface RunHealth {
  status: "active" | "silent" | "unconfirmed" | "needs_reconciliation";
  reason: "owner_present" | "owner_dead" | "owner_missing" | "owner_conflict" | "owner_invalid" |
    "lease_unconfirmed" | "reconciliation_required";
  resourceLease?: "owner_matches" | "missing" | "conflict" | "unconfirmed";
  lastActivityAt: string | null;
  lastSeq: number;
  silentMs: number | null;
}

export interface SessionSummary {
  /** Live diagnostic only. Never a new execution status or permission to retry. */
  health?: RunHealth;
  revision?: RunState["revision"];
  actions?: import("./delivery/availability.js").AvailableActions;
  interventionCount?: number;
  requirementId?: string;
  wait?: RunWait;
  sessionId: string;
  factoryId: string;
  projectId?: string;
  pipelineId?: string;
  specId: string;
  specPath: string;
  status: RunStatus;
  currentStage: StageName;
  approved: boolean;
  repairRound: number;
  startedAt: string;
  updatedAt: string;
  commitSha: string | null;
  providersUsed: string[];
  error: string | null;
  live: boolean;
}

export interface SessionLogFile {
  name: string;
  sizeBytes: number;
  updatedAt: string;
}

export type NodeObservation = {
  eventId: string;
  runId: string;
  nodeId: string;
  receiptDigest: string;
  revision: number;
  evidenceRef: string;
} & (
  | { kind: "delivery"; target: string; status: "unknown" | "failed" | "delivered" }
  | { kind: "pipeline"; version: string; environment: string;
      status: "unknown" | "running" | "failed" | "succeeded" | "live" | "rolled_back" }
);

export type Intervention = { id: string; kind: "clarification" | "unblock" | "retry" | "other" };

export interface RunProgress {
  visualAcceptance?: import("./delivery/visual.js").VisualAcceptance;
  receiptDigest?: string;
  pipeline?: Array<{
    nodeId: string;
    status: NodeObservation["status"] | "waiting" | "blocked" | "review" | "rejected";
    evidenceRef?: string;
  }>;
  delivery: "unknown" | "pending" | "confirmed" | "failed" | "review";
  live: "unknown" | "confirmed" | "failed" | "rolled_back" | "review";
  observations: Array<{
    visualDigest?: string;
    event: NodeObservation; confirmation?: NodeConfirmation; startedAt?: string; finishedAt?: string;
    reviewedAt?: string; reviewBasis?: string; reviewExpiresAt?: string;
    authorization?: import("./state/authorization.js").Authorization;
  }>;
  interventionCount: number;
  interventions: Intervention[];
}

export interface VerificationRound {
  ref: string;
  attempt: number;
  changeDigest?: string;
  complete: boolean;
  unavailable?: boolean;
  checks: CheckResult[];
}

export interface SessionDetail {
  deliveryEvidence?: import("./delivery/target.js").DeliveryEvidence;
  verificationRounds?: VerificationRound[];
  nodeInstances?: NodeInstance[];
  evidenceStale?: boolean;
  progress?: RunProgress;
  staleChecks?: Array<Pick<CheckResult, "layer" | "name">>;
  summary: SessionSummary;
  state: RunState;
  receipt: RunReceipt | null;
  events: FactoryEvent[];
  logs: SessionLogFile[];
  diffSnippet: string | null;
}

export interface DaemonDescriptor {
  pid: number;
  host: string;
  port: number;
  url: string;
  wsUrl: string;
  token: string;
  startedAt: string;
  homeDir: string;
  version?: string;
  buildHash?: string;
  packageRoot?: string;
  entryPath?: string;
}

export type VersionTargetKind =
  | "local_package"
  | "running_daemon"
  | "web_assets"
  | "global_cli"
  | "remote_peer";

export type VersionTargetState =
  | "coherent"
  | "mismatch"
  | "offline"
  | "unknown"
  | "not_installed";

export interface VersionTargetStatus {
  id: string;
  kind: VersionTargetKind;
  label: string;
  status: VersionTargetState;
  version?: string | null;
  buildHash?: string | null;
  location?: string | null;
  detail?: string;
  reachable?: boolean;
}

export interface VersionMismatch {
  targetId: string;
  kind: VersionTargetKind;
  expectedVersion: string;
  expectedBuildHash?: string;
  actualVersion?: string | null;
  actualBuildHash?: string | null;
  reason: string;
}

export interface VersionCoherenceReport {
  checkedAt: string;
  coherent: boolean;
  localVersion: string;
  localBuildHash: string;
  localWebVersion: string;
  packageRoot: string;
  mismatches: VersionMismatch[];
  targets: VersionTargetStatus[];
}

export interface DaemonStatusView {
  running: boolean;
  healthy: boolean;
  homeDir: string;
  descriptorPath: string;
  lockPath: string;
  pid: number | null;
  pidAlive: boolean;
  host?: string;
  port?: number;
  url?: string;
  wsUrl?: string;
  startedAt?: string;
  version?: string;
  buildHash?: string;
  packageRoot?: string;
  entryPath?: string;
  lockPresent: boolean;
  lockStale: boolean;
  lockPid?: number;
  lockNonce?: string;
  health?: Record<string, unknown> | null;
  coherence?: VersionCoherenceReport;
  error?: string;
}
