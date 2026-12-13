export type RiskLevel = "green" | "yellow" | "red";

export type StageName = "intake" | "plan" | "build" | "verify" | "repair" | "gate";

export type RunStatus =
  | "running"
  | "passed"
  | "paused_for_approval"
  | "blocked_red_gate"
  | "cancelled"
  | "failed_scope_violation"
  | "failed_exhausted"
  | "failed_error";

export type SilentExecMode = "auto" | "pythonw" | "node-hidden";

export type TransportMode = "aether-hub" | "local-only";

export type ReasoningEffort = "none" | "low" | "medium" | "high" | "xhigh" | "max" | "auto";

export type ConcreteReasoningEffort = Exclude<ReasoningEffort, "auto">;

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
  /** Optional sandbox mode for codex preset on build: workspace-write | danger-full-access */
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
  roles: {
    planner: RoleProfile;
    builder: RoleProfile;
    reviewer: RoleProfile;
    [roleName: string]: RoleProfile;
  };
  sharedCapabilities?: SharedCapabilityConfig[];
  defaults: FactoryDefaults;
}

export interface ProjectConfig {
  apiVersion: "software-factory/v1";
  kind: "ProjectConfig";
  metadata: {
    id: string;
    name: string;
    description?: string;
    tags?: string[];
    repositoryUrl?: string;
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
    };
    governance?: {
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

export interface PipelineConfig {
  apiVersion: "software-factory/v1";
  kind: "PipelineConfig";
  metadata: {
    id: string;
    name: string;
    description?: string;
    tags?: string[];
  };
  stages?: StageName[];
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
  };
  governance?: {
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
  name: string;
  command: string;
  cwd?: string;
  timeoutSec?: number;
}

export interface HoldoutCheck {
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
  roles?: {
    planner?: string;
    builder?: string;
    reviewer?: string;
  };
  /** Optional work-order-level dynamic reasoning effort override across stages. */
  reasoningEffort?: ReasoningEffort;
  roleOverrides?: Record<string, RoleOverride>;
}

export interface WorkOrder {
  apiVersion: "software-factory/v1";
  kind: "WorkOrder";
  metadata: {
    id: string;
    title: string;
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
  };
  governance?: {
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
  providerId: string;
  model?: string;
  reasoningEffort?: ConcreteReasoningEffort;
  summary: string;
  operationsApplied: string[];
  rawLogPath?: string;
  durationMs: number;
}

export interface CheckResult {
  layer: "scope" | "deterministic" | "holdout";
  name: string;
  passed: boolean;
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
  sanitizedSymptom: string;
  logPath?: string;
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

export interface RunState {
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
  lastReview: ReviewOutcome | null;
  commitSha: string | null;
  warnings: string[];
  error: string | null;
}

export interface RunReceipt {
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
  | "session.created"
  | "stage.changed"
  | "provider.invoked"
  | "agent.output"
  | "check.completed"
  | "review.completed"
  | "session.paused"
  | "session.approved"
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
  | "agent_pool.updated";

export interface FactoryEvent {
  seq: number;
  ts: string;
  factoryId: string;
  sessionId?: string;
  type: FactoryEventType;
  payload: Record<string, unknown>;
}

export interface SessionSummary {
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

export interface SessionDetail {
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
}
