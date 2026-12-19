import { sessionOwner, activeOwner } from "../compositions/ownership.js";
import { createCompositionApi } from "../compositions/api.js";
import type { CompositionHost } from "../compositions/host.js";
import {
  getDaemonStatus,
  readDaemonDescriptor,
  restartDaemon,
  startDaemonDetached,
  stopDaemon,
  type RestartDaemonOptions,
  type StartDaemonDetachedOptions,
} from "../daemon/lifecycle.js";
import { isActiveSession } from "../runtime/watchdog.js";
import { waitingActions } from "../delivery/availability.js";
import { inspectDaemonLock } from "../daemon/lock.js";
import {
  computeBuildFingerprint,
  inspectVersionCoherence,
  planUpgradeOrRollback,
  readVersionHistory,
  recordVersionSnapshot,
  rollbackVersion,
  type InspectVersionCoherenceOptions,
  type VersionSnapshot,
} from "../daemon/version.js";
import {
  listQueuedWorkOrders,
  markQueuedWorkOrderDispatched,
} from "../delivery/decompose.js";
import { createDeliveryApi } from "../delivery/api.js";
import { decorateDelivery } from "../delivery/target.js";
import { checkpointGuard, createCheckpointApi, type CheckpointHost } from "../delivery/checkpoints.js";
import { decorateNodes } from "../delivery/nodes.js";
import { createParallelApi } from "../parallel/service.js";
import { createOptimizationApi } from "../optimization/service.js";
import { createTraceApi } from "../trace/api.js";
import { freezeLegacyBeforeMutation } from "../trace/store.js";
import { closeTraceWait, traceReceipt, waitSpanId } from "../trace/runtime.js";
import { approvalAudit, approvalRequests, matchesWaitingReceipt, recordApprovalDecision, traceApproval, type ApprovalDecision } from "../delivery/approvals.js";
import { digest } from "../state/actions.js";
import { claimApproval, currentReceipt, isApprovalReplay, strictApproval, type ApprovalHost, type Authorization } from "../state/authorization.js";
import { captureAuthorization, revokePending, supersedeApproval, type ApprovalTarget, type Replacement } from "../delivery/approval-host.js";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { AetherHubClient } from "../aether/hub-client.js";
import {
  findStructuredFileById,
  loadFactoryConfig,
  loadPipelineConfig,
  loadProjectConfig,
  loadSharedAgentPool,
  resolveEffectiveReasoningEffort,
  resolveEffectiveWorkOrder,
  resolveRoleDefinition,
  resolveSharedAgentPoolPath,
  validateAgentPoolConfig,
  validateProjectConfig,
  type ResolvedWorkOrderResult,
} from "../config/loader.js";
import { onboardProject } from "../onboarding/map.js";
import { checkProject, type ProjectCheckOptions } from "../onboarding/check.js";
import type { DeliveryTree, OnboardOptions } from "../onboarding/model.js";
import { updateProgress } from "../state/progress.js";
import { dispatchSignal, pendingSignals, type SessionSignal, type SignalHost, type SignalResult } from "../state/signals.js";
import { staleChecks } from "../engine/inputs.js";
import { loadRunState, saveRunState, writeJsonAtomic, writeRunReceipt } from "../engine/gate.js";
import { revisionRequest } from "../workspace/revision.js";
import { checkApprovalSnapshot, checkRunId, prepareResume, resumeRun, runWorkOrder, verifyRevision } from "../engine/orchestrator.js";
import { executeDecisionGate } from "../decision/engine.js";
import type { DecisionQuestionTransport } from "../decision/protocols.js";
import { execSilent, findPythonw } from "../exec/silent-exec.js";
import {
  recallAdrs,
  recordAdr,
  supersedeAdr,
  type CreateAdrInput,
} from "../state/adr-store.js";
import {
  initializeNativeProjectDir,
  readScopeSnapshot,
  writeScopeContext,
  writeScopeMemory,
  type ScopePathContext,
} from "../state/scoped-store.js";
import {
  listArtifacts,
  listWorkspaces,
  pruneWorkspaces,
  type ListArtifactsFilter,
  type ListWorkspacesFilter,
  type PruneWorkspacesOptions,
  type PruneWorkspacesResult,
} from "../state/workspace-ledger.js";
import {
  getBuiltinPreset,
  listBuiltinPresets,
  type MaterializedPresetBundle,
} from "../presets/index.js";
import {
  buildA2aRoleMetadata,
  compileRoleForLocalCli,
  type CompiledStage,
} from "../profiles/compiler.js";
import type {
  AdrRecord,
  AdrScope,
  DecisionExecutionResult,
  DecisionGateConfig,
  DecisionItemInput,
  DecisionUnitConfig,
  DeterministicCheck,
  FactoryConfig,
  FactoryEvent,
  FactoryPresetSummary,
  FactoryRegistryEntry,
  FactoryStorageMode,
  FactorySummary,
  LocalCliPreset,
  Intervention,
  NodeObservation,
  PersistenceScope,
  PipelineConfig,
  PipelineSummary,
  ProjectConfig,
  ProjectIntegrationMode,
  ProjectSummary,
  ProviderConfig,
  ReasoningEffort,
  ResolvedRoleContext,
  ResolvedRoleTarget,
  RiskLevel,
  RevisionRequest,
  RunReceipt,
  RunState,
  RunStatus,
  ScopeSnapshot,
  SessionDetail,
  SessionSummary,
  SharedAgentPoolConfig,
  SideEffectRecord,
  SpecSummary,
  WorkOrder,
  WorkspaceRecord,
} from "../types.js";
import {
  ExceptionCenter,
  type ResolveExceptionOptions,
  type WatchdogAlertLike,
} from "../runtime/exceptions.js";
import { QuietNotifier } from "../runtime/notifier.js";
import { GlobalPoolRuntime } from "../runtime/pool-runtime.js";
import {
  AutonomousScheduler,
  readSchedulerLockHolder,
  resolveSchedulerLockPath,
  type AutonomousSchedulerOptions,
  type SchedulerStatus,
  type SchedulerTickSummary,
} from "../runtime/scheduler.js";
import {
  RECONCILIATION_FILENAME,
  reconcileOnStartup,
  reconcileRun,
  type ReconcileStartupOptions,
  type RecoveryHost,
} from "../runtime/recovery.js";
import { PENDING_RECOVERY } from "../runtime/recovery-check.js";
import { removeWorktree } from "../workspace/git-worktree.js";
import {
  FactoryEventBus,
  readSessionEvents,
  type EventSubscriptionFilter,
  type FactoryEventListener,
} from "./event-bus.js";
import {
  FactoryRegistryStore,
  type CreateManagedFactoryInput,
  type RegisterFactoryInput,
} from "./registry.js";
import {
  listSessionSummariesInRunsDir,
  loadSessionDetail,
  readSessionLogSafe,
  resolveRunsDirForConfig,
} from "./session-store.js";

const ID_PATTERN = /^[a-z0-9][a-z0-9-_]{1,63}$/;

export interface UpsertProjectInput {
  id: string;
  name?: string;
  description?: string;
  repo: string;
  baseBranch?: string;
  branchPrefix?: string;
  agentsGuide?: string;
  repositoryUrl?: string;
  integrationMode?: ProjectIntegrationMode;
  tags?: string[];
  defaultPipeline?: string;
  riskLevel?: RiskLevel;
  allowedPaths?: string[];
  forbiddenPaths?: string[];
  deterministicChecks?: DeterministicCheck[];
  reviewEnabled?: boolean;
  requireApprove?: boolean;
  ciProvider?: string;
  releaseTagPrefix?: string;
  config?: ProjectConfig;
}

export interface CreateWorkOrderInput {
  visualAcceptance?: WorkOrder["visualAcceptance"];
  execution?: WorkOrder["execution"];
  executionNodes?: WorkOrder["executionNodes"];
  requirementId?: string;
  id: string;
  title?: string;
  project?: string;
  pipeline?: string;
  reasoningEffort?: ReasoningEffort;
  repo?: string;
  baseBranch?: string;
  riskLevel?: RiskLevel;
  goal?: string;
  requirements?: string[];
  nonGoals?: string[];
  allowedPaths?: string[];
  forbiddenPaths?: string[];
  testCommand?: string;
  createHoldout?: boolean;
  overwrite?: boolean;
}

export interface FactoryKernelOptions {
  recoveryHost?: RecoveryHost;
  approvalHost?: ApprovalHost;
  checkpointHost?: CheckpointHost;
  compositionHost?: CompositionHost;
  homeDir?: string;
  autoSeedDefaultFactory?: boolean;
  defaultConfigPath?: string;
}

export interface StartSessionOptions {
  [sessionOwner]?: string;
  previousRunId?: string;
  factoryId?: string;
  specPath: string;
  mode?: "run" | "plan";
  approve?: boolean;
  reasoningEffort?: ReasoningEffort;
  wait?: boolean;
  runId?: string;
}

export type VerifyRevisionSessionOptions = Omit<StartSessionOptions, "mode" | "approve"> & RevisionRequest;

export interface StartSessionResult {
  sessionId: string;
  factoryId: string;
  status: RunStatus;
  receipt?: RunReceipt;
}

export interface ResumeSessionOptions {
  grantRef?: string;
  continuePlan?: boolean;
  comparedRunId?: string;
  approvalEvidenceRef?: string;
  approvalBasis?: string;
  expectedReceiptDigest?: string;
  approvalExpiresAt?: string;
  approvalId?: string;
  factoryId?: string;
  approve?: boolean;
  reasoningEffort?: ReasoningEffort;
  wait?: boolean;
}

export interface ApproveSessionOptions {
  grantRef?: string;
  expectedReceiptDigest?: string;
  approvalExpiresAt?: string;
  approvalId?: string;
  factoryId?: string;
  decision: "approve" | "reject";
  comment?: string;
  wait?: boolean;
  recordAdr?: boolean;
  adrScope?: AdrScope;
}

export interface EvaluateDecisionInput {
  factoryId?: string;
  projectId?: string;
  pipelineId?: string;
  roleId?: string;
  gateId?: string;
  gate?: DecisionGateConfig;
  state?: string;
  item?: DecisionItemInput;
  items?: DecisionItemInput[];
  transport?: DecisionQuestionTransport;
}

export interface SanitizedFactoryConfigView {
  entry: FactoryRegistryEntry;
  config: FactoryConfig;
  sharedAgentPoolPath: string | null;
  inheritedProviders: string[];
  resolvedRoles: Array<{
    role: string;
    providers: string[];
    targets: ResolvedRoleTarget[];
    roleContext: ResolvedRoleContext;
  }>;
  rawYaml: string;
}

interface ActiveSessionHandle {
  sessionId: string;
  factoryId: string;
  runDir: string;
  controller: AbortController;
  promise: Promise<RunReceipt>;
}

function generateSessionId(specId: string): string {
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  const rand = crypto.randomBytes(3).toString("hex");
  return `${specId}-${stamp}-${rand}`;
}

function sanitizeProvidersForView(
  providers: Record<string, ProviderConfig>
): Record<string, ProviderConfig> {
  // Defensive clone; declarative config already forbids hardcoded keys, keep extraHeaders redacted if auth-like.
  const out: Record<string, ProviderConfig> = {};
  for (const [id, prov] of Object.entries(providers)) {
    if (prov.kind === "openai-compatible" && prov.extraHeaders) {
      const safeHeaders: Record<string, string> = {};
      for (const [hk, hv] of Object.entries(prov.extraHeaders)) {
        safeHeaders[hk] = /auth|key|token|secret/i.test(hk) ? "<REDACTED>" : hv;
      }
      out[id] = { ...prov, extraHeaders: safeHeaders };
    } else if (prov.kind === "local-cli" && prov.env) {
      const safeEnv: Record<string, string> = {};
      for (const [ek, ev] of Object.entries(prov.env)) {
        safeEnv[ek] = /auth|key|token|secret/i.test(ek) ? "<REDACTED>" : ev;
      }
      out[id] = { ...prov, env: safeEnv };
    } else {
      out[id] = { ...prov };
    }
  }
  return out;
}

export class SoftwareFactoryKernel {
  readonly checkpoints: ReturnType<typeof createCheckpointApi>;
  readonly compositions: ReturnType<typeof createCompositionApi>;
  readonly registry: FactoryRegistryStore;
  readonly eventBus: FactoryEventBus;
  readonly pool: GlobalPoolRuntime;
  readonly exceptions: ExceptionCenter;
  readonly notifications: QuietNotifier;
  private watchdogAlertsProvider?: () => WatchdogAlertLike[];
  private schedulerProvider?: {
    getStatus: () => SchedulerStatus;
    tickOnce: (opts?: { waitForInFlight?: boolean }) => Promise<SchedulerTickSummary>;
  };
  private readonly activeSessions = new Map<string, ActiveSessionHandle>();

  private readonly recoveryHost?: RecoveryHost;
  private readonly approvalHost?: ApprovalHost;

  constructor(opts?: FactoryKernelOptions) {
    this.approvalHost = opts?.approvalHost;
    this.recoveryHost = opts?.recoveryHost;
    this.registry = new FactoryRegistryStore({
      homeDir: opts?.homeDir,
      autoSeedDefaultFactory: opts?.autoSeedDefaultFactory,
      defaultConfigPath: opts?.defaultConfigPath,
    });
    this.eventBus = new FactoryEventBus();
    this.checkpoints = createCheckpointApi(this, opts?.checkpointHost);
    this.compositions = createCompositionApi(this, opts?.compositionHost);
    this.pool = new GlobalPoolRuntime({ homeDir: this.homeDir });
    this.exceptions = new ExceptionCenter({
      kernel: this,
      homeDir: this.homeDir,
      getPoolSnapshot: () => this.pool.getSnapshot(),
      getWatchdogAlerts: () => this.watchdogAlertsProvider?.() ?? [],
    });
    this.notifications = new QuietNotifier({
      homeDir: this.homeDir,
      kernel: this,
      autoStart: false,
    });
  }

  getWatchdogAlerts(): WatchdogAlertLike[] {
    return this.watchdogAlertsProvider?.() ?? [];
  }

  setWatchdogAlertsProvider(provider?: () => WatchdogAlertLike[]): void {
    this.watchdogAlertsProvider = provider;
  }

  setSchedulerProvider(provider?: {
    getStatus: () => SchedulerStatus;
    tickOnce: (opts?: { waitForInFlight?: boolean }) => Promise<SchedulerTickSummary>;
  }): void {
    this.schedulerProvider = provider;
  }

  getSchedulerStatus(): SchedulerStatus {
    if (this.schedulerProvider) {
      return this.schedulerProvider.getStatus();
    }
    const lockPath = resolveSchedulerLockPath(this.homeDir);
    return {
      running: false,
      holderPid: readSchedulerLockHolder(lockPath),
      lockPath,
      lastTickAt: null,
      ticks: 0,
      dispatchedCount: 0,
      deferredCount: 0,
      activeFactories: this.factories
        .list()
        .filter((f) => f.enabled && f.valid)
        .map((f) => f.id),
    };
  }

  async tickScheduler(opts?: { waitForInFlight?: boolean }): Promise<SchedulerTickSummary> {
    if (this.schedulerProvider) {
      return this.schedulerProvider.tickOnce(opts);
    }
    const scheduler = createConfiguredScheduler(this);
    return scheduler.tickOnce(opts);
  }

  get homeDir(): string {
    return this.registry.homeDir;
  }

  private resolveFactoryEntry(factoryId?: string): FactoryRegistryEntry {
    const id = factoryId?.trim() || this.registry.getDefaultFactoryId();
    if (!id) {
      throw new Error("No factories registered. Run 'sf factory register <factory.yaml>' first.");
    }
    const entry = this.registry.getEntry(id);
    if (!entry) {
      throw new Error(`Factory not found: ${id}`);
    }
    return entry;
  }

  private getActiveRunIds(factoryId: string): Set<string> {
    return new Set([...this.activeSessions.values()].filter(run => run.factoryId === factoryId).map(run => run.sessionId));
  }

  private getFactoryDirs(entry: FactoryRegistryEntry) {
    const rootDir = entry.rootDir ?? path.dirname(entry.configPath);
    return {
      rootDir,
      specsDir: entry.specsDir ?? path.join(rootDir, "specs"),
      projectsDir: entry.projectsDir ?? path.join(rootDir, "projects"),
      pipelinesDir: entry.pipelinesDir ?? path.join(rootDir, "pipelines"),
      holdoutDir: path.join(rootDir, "holdout"),
      runsDirOverride: entry.runsDir,
    };
  }

  private countStructuredFiles(dir: string): number {
    if (!fs.existsSync(dir)) return 0;
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".yaml") || f.endsWith(".yml") || f.endsWith(".json")).length;
  }

  private resolveSpecPath(entry: FactoryRegistryEntry, specPathOrId: string): string {
    if (path.isAbsolute(specPathOrId) && fs.existsSync(specPathOrId)) {
      return specPathOrId;
    }
    if (fs.existsSync(specPathOrId)) {
      return path.resolve(specPathOrId);
    }
    const { specsDir } = this.getFactoryDirs(entry);
    const directInSpecs = path.resolve(specsDir, specPathOrId);
    if (fs.existsSync(directInSpecs)) return directInSpecs;
    const withYaml = path.resolve(specsDir, `${specPathOrId}.yaml`);
    if (fs.existsSync(withYaml)) return withYaml;
    const relToConfig = path.resolve(path.dirname(entry.configPath), specPathOrId);
    if (fs.existsSync(relToConfig)) return relToConfig;
    return path.resolve(specPathOrId);
  }

  private loadConfigForEntry(entry: FactoryRegistryEntry): FactoryConfig {
    return loadFactoryConfig(entry.configPath, { homeDir: this.homeDir });
  }

  private getSharedPoolProviderIds(entry: FactoryRegistryEntry, config: FactoryConfig): {
    poolPath: string | null;
    inheritedProviders: string[];
  } {
    const poolPath = resolveSharedAgentPoolPath(
      entry.configPath,
      { homeDir: this.homeDir },
      config.runtime.useSharedAgentPool
    );
    if (!poolPath) return { poolPath: null, inheritedProviders: [] };
    try {
      const pool = loadSharedAgentPool(poolPath);
      const inherited = Object.keys(pool.providers).filter((id) => id in config.providers);
      return { poolPath, inheritedProviders: inherited };
    } catch {
      return { poolPath, inheritedProviders: [] };
    }
  }

  private findSessionLocation(
    sessionId: string,
    factoryId?: string
  ): { entry: FactoryRegistryEntry; config: FactoryConfig; runsDir: string; runDir: string } {
    checkRunId(sessionId);
    const candidates = factoryId
      ? [this.resolveFactoryEntry(factoryId)]
      : this.registry.listEntries();

    for (const entry of candidates) {
      if (!fs.existsSync(entry.configPath)) continue;
      try {
        const config = this.loadConfigForEntry(entry);
        const runsDir = resolveRunsDirForConfig(config, entry.configPath, entry.runsDir);
        const runDir = path.join(runsDir, sessionId);
        if (fs.existsSync(path.join(runDir, "state.json"))) {
          return { entry, config, runsDir, runDir };
        }
      } catch {
        // Ignore broken factory config when scanning
      }
    }
    throw new Error(`Session not found: ${sessionId}`);
  }

  private buildFactorySummary(entry: FactoryRegistryEntry): FactorySummary {
    const dirs = this.getFactoryDirs(entry);
    const storageMode: FactoryStorageMode = entry.storageMode ?? "external";
    const isDefault = this.registry.getDefaultFactoryId() === entry.id;
    const exists = fs.existsSync(entry.configPath);
    if (!exists) {
      return {
        id: entry.id,
        name: entry.name ?? entry.id,
        description: entry.description,
        storageMode,
        ...(entry.preset ? { preset: entry.preset } : {}),
        rootDir: dirs.rootDir,
        configPath: entry.configPath,
        specsDir: dirs.specsDir,
        projectsDir: dirs.projectsDir,
        pipelinesDir: dirs.pipelinesDir,
        runsDir: dirs.runsDirOverride ?? path.join(dirs.rootDir, "runs"),
        tags: entry.tags ?? [],
        enabled: entry.enabled !== false,
        isDefault,
        exists: false,
        valid: false,
        error: `Config file not found: ${entry.configPath}`,
        providerCount: 0,
        roleCount: 0,
        projectCount: this.countStructuredFiles(dirs.projectsDir),
        pipelineCount: this.countStructuredFiles(dirs.pipelinesDir),
        sharedCapabilityCount: 0,
        specCount: 0,
        sessionCount: 0,
        activeSessions: 0,
        lastSessionAt: null,
        lastSessionStatus: null,
      };
    }

    try {
      const config = this.loadConfigForEntry(entry);
      const runsDir = resolveRunsDirForConfig(config, entry.configPath, dirs.runsDirOverride);
      const sessions = listSessionSummariesInRunsDir(entry.id, runsDir, this.getActiveRunIds(entry.id), this.homeDir);
      const activeCount = sessions.filter(isActiveSession).length;
      return {
        id: entry.id,
        name: entry.name || config.metadata.name,
        description: entry.description ?? config.metadata.description,
        storageMode,
        ...(entry.preset ? { preset: entry.preset } : {}),
        rootDir: dirs.rootDir,
        configPath: entry.configPath,
        specsDir: dirs.specsDir,
        projectsDir: dirs.projectsDir,
        pipelinesDir: dirs.pipelinesDir,
        runsDir,
        tags: entry.tags ?? [],
        enabled: entry.enabled !== false,
        isDefault,
        exists: true,
        valid: true,
        providerCount: Object.keys(config.providers).length,
        roleCount: Object.keys(config.roles).length,
        projectCount: this.countStructuredFiles(dirs.projectsDir),
        pipelineCount: this.countStructuredFiles(dirs.pipelinesDir),
        sharedCapabilityCount: (config.sharedCapabilities ?? []).length,
        specCount: this.countStructuredFiles(dirs.specsDir),
        sessionCount: sessions.length,
        activeSessions: activeCount,
        lastSessionAt: sessions[0]?.updatedAt ?? null,
        lastSessionStatus: sessions[0]?.status ?? null,
      };
    } catch (err) {
      return {
        id: entry.id,
        name: entry.name ?? entry.id,
        description: entry.description,
        storageMode,
        ...(entry.preset ? { preset: entry.preset } : {}),
        rootDir: dirs.rootDir,
        configPath: entry.configPath,
        specsDir: dirs.specsDir,
        projectsDir: dirs.projectsDir,
        pipelinesDir: dirs.pipelinesDir,
        runsDir: dirs.runsDirOverride ?? path.join(dirs.rootDir, "runs"),
        tags: entry.tags ?? [],
        enabled: entry.enabled !== false,
        isDefault,
        exists: true,
        valid: false,
        error: err instanceof Error ? err.message : String(err),
        providerCount: 0,
        roleCount: 0,
        projectCount: this.countStructuredFiles(dirs.projectsDir),
        pipelineCount: this.countStructuredFiles(dirs.pipelinesDir),
        sharedCapabilityCount: 0,
        specCount: 0,
        sessionCount: 0,
        activeSessions: 0,
        lastSessionAt: null,
        lastSessionStatus: null,
      };
    }
  }

  readonly agentPool = {
    getPath: (): string => path.join(this.homeDir, "agents.yaml"),

    get: (): {
      exists: boolean;
      poolPath: string;
      pool: SharedAgentPoolConfig | null;
      rawYaml: string;
    } => {
      const poolPath = path.join(this.homeDir, "agents.yaml");
      if (!fs.existsSync(poolPath)) {
        return { exists: false, poolPath, pool: null, rawYaml: "" };
      }
      const rawYaml = fs.readFileSync(poolPath, "utf8");
      const pool = loadSharedAgentPool(poolPath);
      return {
        exists: true,
        poolPath,
        pool: {
          ...pool,
          providers: sanitizeProvidersForView(pool.providers),
        },
        rawYaml,
      };
    },

    save: (poolInput: SharedAgentPoolConfig): {
      poolPath: string;
      pool: SharedAgentPoolConfig;
    } => {
      const check = validateAgentPoolConfig(poolInput);
      if (!check.valid || !check.pool) {
        const detail = check.issues.map((i) => `${i.path}: ${i.message}`).join("; ");
        throw new Error(`Invalid AgentPoolConfig: ${detail}`);
      }
      const poolPath = path.join(this.homeDir, "agents.yaml");
      fs.mkdirSync(this.homeDir, { recursive: true });
      const tmp = `${poolPath}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, stringifyYaml(check.pool), "utf8");
      fs.renameSync(tmp, poolPath);
      this.eventBus.emit({
        factoryId: this.registry.getDefaultFactoryId() ?? "_global",
        type: "agent_pool.updated",
        payload: {
          poolPath,
          providerCount: Object.keys(check.pool.providers).length,
        },
      });
      return {
        poolPath,
        pool: {
          ...check.pool,
          providers: sanitizeProvidersForView(check.pool.providers),
        },
      };
    },
  };

  readonly presets = {
    list: (): FactoryPresetSummary[] => listBuiltinPresets(),

    get: (presetId: string): { summary: FactoryPresetSummary; preview: MaterializedPresetBundle } => {
      const preset = getBuiltinPreset(presetId);
      if (!preset) {
        throw new Error(`Preset not found: ${presetId}`);
      }
      return {
        summary: preset.summary,
        preview: preset.render({ factoryId: preset.summary.id }),
      };
    },
  };

  readonly factories = {
    list: (): FactorySummary[] => {
      return this.registry.listEntries().map((e) => this.buildFactorySummary(e));
    },

    get: (factoryId?: string): FactorySummary => {
      const entry = this.resolveFactoryEntry(factoryId);
      return this.buildFactorySummary(entry);
    },

    getDefaultId: (): string | undefined => {
      return this.registry.getDefaultFactoryId();
    },

    create: (input: CreateManagedFactoryInput): FactorySummary => {
      const entry = this.registry.createManaged(input);
      this.eventBus.emit({
        factoryId: entry.id,
        type: "factory.created",
        payload: {
          configPath: entry.configPath,
          rootDir: entry.rootDir,
          preset: entry.preset,
          name: entry.name,
        },
      });
      return this.buildFactorySummary(entry);
    },

    setDefault: (factoryId: string): FactorySummary => {
      const entry = this.registry.setDefault(factoryId);
      this.eventBus.emit({
        factoryId: entry.id,
        type: "factory.default_changed",
        payload: { factoryId: entry.id },
      });
      return this.buildFactorySummary(entry);
    },

    getPath: (factoryId?: string) => {
      const entry = this.resolveFactoryEntry(factoryId);
      const summary = this.buildFactorySummary(entry);
      return {
        factoryId: summary.id,
        storageMode: summary.storageMode,
        preset: summary.preset ?? null,
        rootDir: summary.rootDir,
        configPath: summary.configPath,
        projectsDir: summary.projectsDir,
        pipelinesDir: summary.pipelinesDir,
        specsDir: summary.specsDir,
        runsDir: summary.runsDir,
      };
    },

    register: (input: RegisterFactoryInput): FactorySummary => {
      const entry = this.registry.register(input);
      this.eventBus.emit({
        factoryId: entry.id,
        type: "factory.registered",
        payload: { configPath: entry.configPath, name: entry.name },
      });
      return this.buildFactorySummary(entry);
    },

    unregister: (factoryId: string): boolean => {
      const removed = this.registry.unregister(factoryId);
      if (removed) {
        this.eventBus.emit({
          factoryId,
          type: "factory.unregistered",
          payload: { factoryId },
        });
      }
      return removed;
    },

    getConfig: (factoryId?: string): SanitizedFactoryConfigView => {
      const entry = this.resolveFactoryEntry(factoryId);
      const config = this.loadConfigForEntry(entry);
      const configDir = path.dirname(entry.configPath);
      const rawYaml = fs.readFileSync(entry.configPath, "utf8");
      const { poolPath, inheritedProviders } = this.getSharedPoolProviderIds(entry, config);
      const resolvedRoles = Object.keys(config.roles).map((role) => {
        const def = resolveRoleDefinition(config, role, undefined, configDir);
        return {
          role,
          providers: def.providers,
          targets: def.targets,
          roleContext: def.roleContext,
        };
      });
      return {
        entry,
        config: {
          ...config,
          providers: sanitizeProvidersForView(config.providers),
        },
        sharedAgentPoolPath: poolPath,
        inheritedProviders,
        resolvedRoles,
        rawYaml,
      };
    },

    listSpecs: (factoryId?: string): SpecSummary[] => {
      const entry = this.resolveFactoryEntry(factoryId);
      const config = this.loadConfigForEntry(entry);
      const dirs = this.getFactoryDirs(entry);
      if (!fs.existsSync(dirs.specsDir)) return [];

      const files = fs
        .readdirSync(dirs.specsDir)
        .filter((f) => f.endsWith(".yaml") || f.endsWith(".yml") || f.endsWith(".json"))
        .sort();

      return files.map((fileName) => {
        const specPath = path.join(dirs.specsDir, fileName);
        try {
          const resolved = resolveEffectiveWorkOrder(specPath, config, {
            projectsDir: dirs.projectsDir,
            pipelinesDir: dirs.pipelinesDir,
          });
          const spec = resolved.spec;
          return {
            id: spec.metadata.id,
            title: spec.metadata.title,
            requirementId: spec.metadata.requirementId,
            riskLevel: spec.metadata.riskLevel,
            ...(resolved.projectId ? { projectId: resolved.projectId } : {}),
            ...(resolved.pipelineId ? { pipelineId: resolved.pipelineId } : {}),
            fileName,
            specPath,
            repo: spec.target.repo,
            goal: spec.intent.goal,
            requirementsCount: spec.intent.requirements.length,
            deterministicChecksCount: (spec.gates.deterministic ?? []).length,
            holdoutChecksCount: (spec.gates.holdout ?? []).length,
            reviewEnabled: spec.gates.review?.enabled !== false,
            valid: true,
          };
        } catch (err) {
          return {
            id: path.basename(fileName, path.extname(fileName)),
            title: fileName,
            riskLevel: "yellow",
            fileName,
            specPath,
            repo: "",
            goal: "",
            requirementsCount: 0,
            deterministicChecksCount: 0,
            holdoutChecksCount: 0,
            reviewEnabled: true,
            valid: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      });
    },

    resolveSpec: (factoryId: string | undefined, specPathOrId: string): ResolvedWorkOrderResult => {
      const entry = this.resolveFactoryEntry(factoryId);
      const config = this.loadConfigForEntry(entry);
      const dirs = this.getFactoryDirs(entry);
      const absSpec = this.resolveSpecPath(entry, specPathOrId);
      return resolveEffectiveWorkOrder(absSpec, config, {
        projectsDir: dirs.projectsDir,
        pipelinesDir: dirs.pipelinesDir,
      });
    },

    createSpec: (
      factoryId: string | undefined,
      input: CreateWorkOrderInput
    ): { factoryId: string; specPath: string; holdoutPath?: string; spec: WorkOrder } => {
      const id = input.id.trim();
      if (!ID_PATTERN.test(id)) {
        throw new Error(`Invalid spec-id '${id}'. Must match /^[a-z0-9][a-z0-9-_]{1,63}$/.`);
      }
      const entry = this.resolveFactoryEntry(factoryId);
      const config = this.loadConfigForEntry(entry);
      const dirs = this.getFactoryDirs(entry);

      const specPath = path.join(dirs.specsDir, `${id}.yaml`);
      if (fs.existsSync(specPath) && !input.overwrite) {
        throw new Error(`Spec already exists: ${specPath}`);
      }
      fs.mkdirSync(dirs.specsDir, { recursive: true });

      // Project paths are relative to the factory. Work orders resolve paths from the spec directory.
      let repo = input.repo;
      if (input.project && !repo) {
        if (!ID_PATTERN.test(input.project)) throw new Error("Invalid project id");
        const registered = this.projects.get(input.project, entry.id).config.target.repo;
        if (!path.isAbsolute(registered)) {
          repo = path.relative(dirs.specsDir, path.resolve(dirs.rootDir, registered)) || ".";
        }
      }
      const rawDoc: Record<string, unknown> = {
        apiVersion: "software-factory/v1",
        kind: "WorkOrder",
        ...(input.visualAcceptance !== undefined ? { visualAcceptance: input.visualAcceptance } : {}),
        ...(input.execution !== undefined ? { execution: input.execution } : {}),
        ...(input.executionNodes !== undefined ? { executionNodes: input.executionNodes } : {}),
        metadata: {
          id,
          title: input.title?.trim() || `Deliverable for ${id}`,
          ...(input.requirementId?.trim() ? { requirementId: input.requirementId.trim() } : {}),
          ...(input.riskLevel ? { riskLevel: input.riskLevel } : input.project ? {} : { riskLevel: "green" }),
        },
        ...(input.project ? { project: input.project } : {}),
        ...(input.pipeline || input.reasoningEffort
          ? input.reasoningEffort
            ? {
                pipeline: {
                  ...(input.pipeline ? { ref: input.pipeline } : {}),
                  reasoningEffort: input.reasoningEffort,
                },
              }
            : { pipeline: input.pipeline }
          : {}),
        ...(!input.project || repo || input.baseBranch
          ? {
              target: {
                ...(repo ? { repo } : !input.project ? { repo: "." } : {}),
                ...(input.baseBranch ? { baseBranch: input.baseBranch } : !input.project ? { baseBranch: "main" } : {}),
                ...(!input.project ? { branchPrefix: "factory/" } : {}),
              },
            }
          : {}),
        intent: {
          goal: input.goal?.trim() || "State one clear, verifiable outcome.",
          requirements:
            input.requirements && input.requirements.length > 0
              ? input.requirements
              : ["Requirement 1 (concrete & testable)"],
          nonGoals:
            input.nonGoals && input.nonGoals.length > 0
              ? input.nonGoals
              : ["Do not modify unrelated files."],
        },
        ...(!input.project || input.allowedPaths || input.forbiddenPaths
          ? {
              scope: {
                ...(input.allowedPaths
                  ? { allowedPaths: input.allowedPaths }
                  : !input.project
                    ? { allowedPaths: ["src/**", "tests/**"] }
                    : {}),
                ...(input.forbiddenPaths
                  ? { forbiddenPaths: input.forbiddenPaths }
                  : !input.project
                    ? { forbiddenPaths: [".env*", "holdout/**"] }
                    : {}),
              },
            }
          : {}),
        ...(!input.project || input.testCommand || input.createHoldout
          ? {
              gates: {
                ...(input.testCommand
                  ? {
                      deterministic: [
                        { name: "tests", command: input.testCommand, timeoutSec: 120 },
                      ],
                    }
                  : !input.project
                    ? {
                        deterministic: [
                          { name: "unit-tests", command: "node --test", timeoutSec: 60 },
                        ],
                      }
                    : {}),
                ...(input.createHoldout
                  ? {
                      holdout: [
                        {
                          name: "holdout-contract",
                          type: "command",
                          command: 'node "{{holdoutDir}}/verify.mjs" "{{worktree}}"',
                          timeoutSec: 60,
                          redactOutputOnFailure: true,
                        },
                      ],
                    }
                  : {}),
                review: { enabled: true, requireApprove: true },
              },
            }
          : {}),
      };

      const tmpSpec = `${specPath}.tmp.${process.pid}`;
      fs.writeFileSync(tmpSpec, stringifyYaml(rawDoc), "utf8");
      try {
        const resolved = resolveEffectiveWorkOrder(tmpSpec, config, {
          projectsDir: dirs.projectsDir,
          pipelinesDir: dirs.pipelinesDir,
        });
        fs.renameSync(tmpSpec, specPath);
        let holdoutPath: string | undefined;
        if (input.createHoldout) {
          holdoutPath = path.join(dirs.holdoutDir, id, "verify.mjs");
          fs.mkdirSync(path.dirname(holdoutPath), { recursive: true });
          if (!fs.existsSync(holdoutPath) || input.overwrite) {
            fs.writeFileSync(
              holdoutPath,
              `import assert from "node:assert/strict";\nimport path from "node:path";\n\nconst worktree = process.argv[2];\nassert.ok(worktree, "Expected worktree path as argv[2]");\nconsole.log("Holdout verification placeholder against:", path.resolve(worktree));\n`,
              "utf8"
            );
          }
        }
        return {
          factoryId: entry.id,
          specPath,
          ...(holdoutPath ? { holdoutPath } : {}),
          spec: resolved.spec,
        };
      } catch (err) {
        if (fs.existsSync(tmpSpec)) fs.unlinkSync(tmpSpec);
        throw err;
      }
    },

    validateSpec: (factoryId: string | undefined, specPathOrId: string) => {
      const entry = this.resolveFactoryEntry(factoryId);
      const config = this.loadConfigForEntry(entry);
      const dirs = this.getFactoryDirs(entry);
      const absSpec = this.resolveSpecPath(entry, specPathOrId);
      const resolved = resolveEffectiveWorkOrder(absSpec, config, {
        projectsDir: dirs.projectsDir,
        pipelinesDir: dirs.pipelinesDir,
      });
      const spec = resolved.spec;
      return {
        valid: true,
        factoryId: entry.id,
        factory: config.metadata.name,
        ...(resolved.projectId ? { projectId: resolved.projectId } : {}),
        ...(resolved.pipelineId ? { pipelineId: resolved.pipelineId } : {}),
        specPath: absSpec,
        specId: spec.metadata.id,
        repo: spec.target.repo,
        riskLevel: spec.metadata.riskLevel,
        roles: {
          planner: spec.pipeline?.roles?.planner ?? "planner",
          builder: spec.pipeline?.roles?.builder ?? "builder",
          reviewer: spec.pipeline?.roles?.reviewer ?? "reviewer",
        },
        deterministicChecks: (spec.gates.deterministic ?? []).length,
        holdoutChecks: (spec.gates.holdout ?? []).length,
      };
    },

    discoverAgents: async (factoryId?: string, opts?: { probeRemote?: boolean }) => {
      const entry = this.resolveFactoryEntry(factoryId);
      const configDir = path.dirname(entry.configPath);
      const config = this.loadConfigForEntry(entry);
      const { poolPath, inheritedProviders } = this.getSharedPoolProviderIds(entry, config);
      const inheritedSet = new Set(inheritedProviders);
      const transportMode = config.runtime.transportMode ?? null;
      const hub = new AetherHubClient(config.aetherHub);
      const hubHealth =
        transportMode === "local-only"
          ? { online: false, descriptorPath: null, baseUrl: null, error: "Disabled (runtime.transportMode=local-only)" }
          : await hub.checkHealth();
      let catalog: unknown = null;
      let discoveredPeers: unknown = null;
      if (hubHealth.online) {
        try {
          catalog = await hub.listAgents();
        } catch (err) {
          catalog = { error: err instanceof Error ? err.message : String(err) };
        }
        if (opts?.probeRemote) {
          try {
            discoveredPeers = await hub.discoverPeers();
          } catch (err) {
            discoveredPeers = { error: err instanceof Error ? err.message : String(err) };
          }
        }
      }

      const roles = Object.keys(config.roles).map((name) => {
        const def = resolveRoleDefinition(config, name, undefined, configDir);
        return {
          role: name,
          providers: def.providers,
          targets: def.targets,
          sourceFormat: def.roleContext.sourceFormat,
          title: def.roleContext.persona?.title ?? null,
          toolsAllow: def.roleContext.capabilities.toolsAllow,
          toolsDeny: def.roleContext.capabilities.toolsDeny,
          mcpAllow: def.roleContext.capabilities.mcpAllow,
          mcpDeny: def.roleContext.capabilities.mcpDeny,
          skills: def.roleContext.capabilities.skills.map((s) => s.name),
          writeDirs: def.roleContext.capabilities.writeDirs,
          denyDirs: def.roleContext.capabilities.denyDirs,
        };
      });

      return {
        factoryId: entry.id,
        factory: config.metadata.name,
        transportMode,
        sharedAgentPoolPath: poolPath,
        providers: Object.entries(config.providers).map(([id, p]) => ({
          id,
          kind: p.kind,
          fromSharedPool: inheritedSet.has(id),
          ...("model" in p && p.model ? { model: p.model } : {}),
          ...("reasoningEffort" in p && p.reasoningEffort ? { reasoningEffort: p.reasoningEffort } : {}),
          ...(p.kind === "local-cli" ? { preset: p.preset } : {}),
          ...(p.kind === "aether-a2a"
            ? { peer: p.peer ?? "local", agentId: p.agentId, remoteMode: p.remoteMode ?? "patch" }
            : {}),
        })),
        roles,
        aetherHub: {
          ...hubHealth,
          catalog,
          ...(discoveredPeers !== null ? { discoveredPeers } : {}),
        },
      };
    },

    compileRole: (
      factoryId: string | undefined,
      roleName: string,
      opts?: {
        target?: string;
        stage?: CompiledStage;
        model?: string;
        reasoningEffort?: ReasoningEffort;
      }
    ) => {
      const entry = this.resolveFactoryEntry(factoryId);
      const configDir = path.dirname(entry.configPath);
      const config = this.loadConfigForEntry(entry);
      const resolved = resolveRoleDefinition(config, roleName, undefined, configDir, {
        runtimeEffortOverride: opts?.reasoningEffort,
      });
      const target = opts?.target ?? "claude";
      const stage: CompiledStage = opts?.stage ?? "build";
      const primaryTarget = resolved.targets[0];
      const effectiveModel = opts?.model?.trim() || primaryTarget?.model;
      const effectiveEffort = resolveEffectiveReasoningEffort({
        configured: opts?.reasoningEffort ?? primaryTarget?.reasoningEffort,
        riskLevel: "yellow",
        stage,
        round: 1,
      });
      const execution = {
        ...(effectiveModel ? { model: effectiveModel } : {}),
        reasoningEffort: effectiveEffort,
      };

      if (target === "aether-a2a") {
        return {
          factoryId: entry.id,
          target: "aether-a2a",
          role: roleName,
          stage,
          execution,
          targets: resolved.targets,
          a2aMetadata: buildA2aRoleMetadata(resolved.roleContext, stage, execution),
        };
      }

      const preset = target as LocalCliPreset;
      if (!["agy", "codex", "claude", "custom"].includes(preset)) {
        throw new Error(`Unsupported compile target '${target}'. Use agy|codex|claude|aether-a2a.`);
      }

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-compile-preview-"));
      try {
        const compiled = compileRoleForLocalCli({
          provider: { kind: "local-cli", preset },
          role: resolved.roleContext,
          stage,
          worktreePath: configDir,
          artifactsDir: tmpDir,
          execution,
        });
        const artifactPreviews: Record<string, unknown> = {};
        for (const f of compiled.generatedArtifacts) {
          if (fs.existsSync(f)) {
            try {
              artifactPreviews[path.basename(f)] = JSON.parse(fs.readFileSync(f, "utf8"));
            } catch {
              artifactPreviews[path.basename(f)] = fs.readFileSync(f, "utf8");
            }
          }
        }
        return {
          factoryId: entry.id,
          role: roleName,
          stage,
          target: compiled.target,
          command: compiled.command,
          args: compiled.args,
          stdinPrompt: compiled.stdinPrompt,
          appliedMappings: compiled.appliedMappings,
          artifactPreviews,
        };
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },

    doctor: async (factoryId?: string, opts?: { live?: boolean }) => {
      const entry = this.resolveFactoryEntry(factoryId);
      const config = this.loadConfigForEntry(entry);
      const gitRes = await execSilent({
        command: "git",
        args: ["--version"],
        timeoutSec: 10,
        mode: "node-hidden",
      });
      const pythonw = findPythonw(config.runtime.pythonwPath);
      const probeCmd = process.platform === "win32" ? "where.exe" : "which";

      const transportMode = config.runtime.transportMode ?? null;
      const hub = new AetherHubClient(config.aetherHub);
      const aetherHealth =
        transportMode === "local-only"
          ? { online: false, descriptorPath: null, baseUrl: null, error: "Disabled (runtime.transportMode=local-only)" }
          : await hub.checkHealth();
      let aetherAgentsSummary: unknown = null;
      if (aetherHealth.online) {
        try {
          const cat = await hub.listAgents();
          aetherAgentsSummary = {
            localAgents: cat.local_agents.map((a) => ({ id: a.id, available: a.available })),
            remotePeers: cat.remote_peers.map((p) => ({
              peer: p.peer_label,
              online: p.online,
              agents: p.agents.map((a) => a.id),
            })),
          };
        } catch {
          aetherAgentsSummary = null;
        }
      }

      const providerChecks: Array<Record<string, unknown>> = [];
      for (const [id, prov] of Object.entries(config.providers)) {
        if (prov.kind === "mock") {
          providerChecks.push({ id, kind: prov.kind, status: "ready" });
        } else if (prov.kind === "local-cli") {
          const bin = prov.command?.trim() || (prov.preset === "custom" ? "" : prov.preset);
          const found = bin
            ? await execSilent({
                command: probeCmd,
                args: [bin],
                timeoutSec: 10,
                mode: "node-hidden",
              })
            : { exitCode: 1, stdout: "" };
          providerChecks.push({
            id,
            kind: prov.kind,
            preset: prov.preset,
            command: bin,
            status: found.exitCode === 0 ? "ready" : "missing",
            path: found.exitCode === 0 ? found.stdout.trim().split(/\r?\n/)[0] : null,
          });
        } else if (prov.kind === "aether-a2a") {
          providerChecks.push({
            id,
            kind: prov.kind,
            target: `${prov.peer ?? "local"}:${prov.agentId}`,
            remoteMode: prov.remoteMode ?? "patch",
            status: aetherHealth.online ? "hub-online" : "hub-offline",
          });
        } else if (prov.kind === "cli-agent") {
          const found = await execSilent({
            command: probeCmd,
            args: [prov.command],
            timeoutSec: 10,
            mode: "node-hidden",
          });
          providerChecks.push({
            id,
            kind: prov.kind,
            command: prov.command,
            status: found.exitCode === 0 ? "ready" : "missing",
            path: found.exitCode === 0 ? found.stdout.trim().split(/\r?\n/)[0] : null,
          });
        } else if (prov.kind === "openai-compatible") {
          const hasEnvKey = prov.apiKeyEnv ? Boolean(process.env[prov.apiKeyEnv]) : false;
          let endpointStatus = "unchecked (pass live=true to probe)";
          if (opts?.live) {
            const modelsUrl = `${prov.baseUrl.replace(/\/+$/, "")}/models`;
            try {
              const headers: Record<string, string> = {};
              if (prov.apiKeyEnv && process.env[prov.apiKeyEnv]) {
                headers.Authorization = `Bearer ${process.env[prov.apiKeyEnv]}`;
              }
              const resp = await fetch(modelsUrl, {
                headers,
                signal: AbortSignal.timeout(5000),
              });
              endpointStatus = `reachable (HTTP ${resp.status})`;
            } catch (err) {
              endpointStatus = `unreachable (${err instanceof Error ? err.message : String(err)})`;
            }
          }
          providerChecks.push({
            id,
            kind: prov.kind,
            baseUrl: prov.baseUrl,
            model: prov.model,
            apiKeySet: hasEnvKey,
            endpointStatus,
          });
        }
      }

      return {
        factoryId: entry.id,
        factory: config.metadata.name,
        transportMode,
        configPath: entry.configPath,
        nodeVersion: process.version,
        git: gitRes.exitCode === 0 ? gitRes.stdout.trim() : "missing",
        pythonw: pythonw ?? "not-found",
        silentExecMode: config.runtime.silentExecMode,
        aetherHub: {
          ...aetherHealth,
          agents: aetherAgentsSummary,
        },
        providers: providerChecks,
      };
    },
  };

  readonly projects = {
    onboard: (projectId: string, options: Omit<OnboardOptions, "repo" | "requiredGates"> = {}, factoryId?: string) => {
      if (!ID_PATTERN.test(projectId)) throw new Error("Invalid project id");
      const entry = this.resolveFactoryEntry(factoryId);
      const { config } = this.projects.get(projectId, entry.id);
      const repo = path.resolve(this.getFactoryDirs(entry).rootDir, config.target.repo);
      return onboardProject({ ...options, repo, requiredGates: config.requiredGates });
    },

    check: (projectId: string, tree: DeliveryTree, options: Omit<ProjectCheckOptions, "repo" | "projectId" | "project"> = {}, factoryId?: string) => {
      if (!ID_PATTERN.test(projectId)) throw new Error("Invalid project id");
      const { config, summary } = this.projects.get(projectId, factoryId);
      const project = { ...config, target: { ...config.target, repo: summary.repo } };
      return checkProject(tree, { ...options, repo: summary.repo, projectId, project });
    },

    list: (factoryId?: string): ProjectSummary[] => {
      const entry = this.resolveFactoryEntry(factoryId);
      const dirs = this.getFactoryDirs(entry);
      if (!fs.existsSync(dirs.projectsDir)) return [];

      const files = fs
        .readdirSync(dirs.projectsDir)
        .filter((f) => f.endsWith(".yaml") || f.endsWith(".yml") || f.endsWith(".json"))
        .sort();

      return files.map((fileName) => {
        const projectPath = path.join(dirs.projectsDir, fileName);
        try {
          const cfg = loadProjectConfig(projectPath);
          const resolvedRepo = path.isAbsolute(cfg.target.repo)
            ? cfg.target.repo
            : path.resolve(dirs.rootDir, cfg.target.repo);
          const nativeDirExists = fs.existsSync(path.join(resolvedRepo, ".software-factory"));
          const integrationMode: ProjectIntegrationMode =
            cfg.metadata.integrationMode ?? (nativeDirExists ? "factory-native" : "attached");
          return {
            id: cfg.metadata.id,
            name: cfg.metadata.name,
            description: cfg.metadata.description,
            repo: cfg.target.repo,
            baseBranch: cfg.target.baseBranch ?? "main",
            defaultPipeline: cfg.defaults?.pipeline,
            riskLevel: cfg.defaults?.riskLevel,
            tags: cfg.metadata.tags ?? [],
            repositoryUrl: cfg.metadata.repositoryUrl,
            integrationMode,
            nativeDirExists,
            fileName,
            projectPath,
            repoExists: fs.existsSync(resolvedRepo),
            valid: true,
          };
        } catch (err) {
          return {
            id: path.basename(fileName, path.extname(fileName)),
            name: fileName,
            repo: "",
            baseBranch: "main",
            tags: [],
            fileName,
            projectPath,
            repoExists: false,
            valid: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      });
    },

    get: (
      projectId: string,
      factoryId?: string
    ): { summary: ProjectSummary; config: ProjectConfig; rawYaml: string } => {
      const entry = this.resolveFactoryEntry(factoryId);
      const dirs = this.getFactoryDirs(entry);
      const projectPath = findStructuredFileById(dirs.projectsDir, projectId);
      if (!projectPath) {
        throw new Error(`Project '${projectId}' not found in factory '${entry.id}'`);
      }
      const config = loadProjectConfig(projectPath);
      const rawYaml = fs.readFileSync(projectPath, "utf8");
      const resolvedRepo = path.isAbsolute(config.target.repo)
        ? config.target.repo
        : path.resolve(dirs.rootDir, config.target.repo);
      const nativeDirExists = fs.existsSync(path.join(resolvedRepo, ".software-factory"));
      const integrationMode: ProjectIntegrationMode =
        config.metadata.integrationMode ?? (nativeDirExists ? "factory-native" : "attached");
      const summary: ProjectSummary = {
        id: config.metadata.id,
        name: config.metadata.name,
        description: config.metadata.description,
        repo: config.target.repo,
        baseBranch: config.target.baseBranch ?? "main",
        defaultPipeline: config.defaults?.pipeline,
        riskLevel: config.defaults?.riskLevel,
        tags: config.metadata.tags ?? [],
        repositoryUrl: config.metadata.repositoryUrl,
        integrationMode,
        nativeDirExists,
        fileName: path.basename(projectPath),
        projectPath,
        repoExists: fs.existsSync(resolvedRepo),
        valid: true,
      };
      return { summary, config, rawYaml };
    },

    upsert: (input: UpsertProjectInput, factoryId?: string): ProjectSummary => {
      const entry = this.resolveFactoryEntry(factoryId);
      const dirs = this.getFactoryDirs(entry);
      const projectConfig: ProjectConfig = input.config ?? {
        apiVersion: "software-factory/v1",
        kind: "ProjectConfig",
        metadata: {
          id: input.id.trim(),
          name: input.name?.trim() || input.id.trim(),
          ...(input.description ? { description: input.description } : {}),
          ...(input.tags && input.tags.length > 0 ? { tags: input.tags } : {}),
          ...(input.repositoryUrl ? { repositoryUrl: input.repositoryUrl } : {}),
        },
        target: {
          repo: input.repo,
          baseBranch: input.baseBranch?.trim() || "main",
          branchPrefix: input.branchPrefix?.trim() || `factory/${input.id.trim()}/`,
          ...(input.agentsGuide ? { agentsGuide: input.agentsGuide } : {}),
        },
        defaults: {
          pipeline: input.defaultPipeline?.trim() || "feature-dev",
          riskLevel: input.riskLevel ?? "yellow",
          scope: {
            allowedPaths:
              input.allowedPaths && input.allowedPaths.length > 0
                ? input.allowedPaths
                : ["**"],
            forbiddenPaths:
              input.forbiddenPaths && input.forbiddenPaths.length > 0
                ? input.forbiddenPaths
                : [".env*", "*.secret", "holdout/**"],
          },
          gates: {
            ...(input.deterministicChecks && input.deterministicChecks.length > 0
              ? { deterministic: input.deterministicChecks }
              : {}),
            review: {
              enabled: input.reviewEnabled !== false,
              requireApprove: input.requireApprove !== false,
            },
          },
        },
        ...(input.ciProvider || input.releaseTagPrefix
          ? {
              ci: {
                ...(input.ciProvider ? { provider: input.ciProvider } : {}),
                ...(input.releaseTagPrefix ? { releaseTagPrefix: input.releaseTagPrefix } : {}),
              },
            }
          : {}),
      };

      const check = validateProjectConfig(projectConfig);
      if (!check.valid || !check.project) {
        const detail = check.issues.map((i) => `${i.path}: ${i.message}`).join("; ");
        throw new Error(`Invalid ProjectConfig: ${detail}`);
      }

      fs.mkdirSync(dirs.projectsDir, { recursive: true });
      const filePath = path.join(dirs.projectsDir, `${check.project.metadata.id}.yaml`);
      const tmp = `${filePath}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, stringifyYaml(check.project), "utf8");
      fs.renameSync(tmp, filePath);

      this.eventBus.emit({
        factoryId: entry.id,
        type: "project.upserted",
        payload: {
          projectId: check.project.metadata.id,
          repo: check.project.target.repo,
        },
      });
      return this.projects.get(check.project.metadata.id, entry.id).summary;
    },

    remove: (projectId: string, factoryId?: string): boolean => {
      const entry = this.resolveFactoryEntry(factoryId);
      const dirs = this.getFactoryDirs(entry);
      const filePath = findStructuredFileById(dirs.projectsDir, projectId);
      if (!filePath || !fs.existsSync(filePath)) return false;
      fs.unlinkSync(filePath);
      this.eventBus.emit({
        factoryId: entry.id,
        type: "project.removed",
        payload: { projectId },
      });
      return true;
    },

    promote: (
      projectId: string,
      factoryId?: string
    ): { summary: ProjectSummary; nativeDir: string; createdFiles: string[] } => {
      const entry = this.resolveFactoryEntry(factoryId);
      const dirs = this.getFactoryDirs(entry);
      const { config } = this.projects.get(projectId, entry.id);
      const resolvedRepo = path.isAbsolute(config.target.repo)
        ? config.target.repo
        : path.resolve(dirs.rootDir, config.target.repo);
      const managedMemoryPath = path.join(dirs.projectsDir, projectId, "memory.md");
      const existingMemory = fs.existsSync(managedMemoryPath)
        ? fs.readFileSync(managedMemoryPath, "utf8")
        : undefined;
      const init = initializeNativeProjectDir(resolvedRepo, config, existingMemory);
      // Copy any managed project ADRs into <repo>/.software-factory/adrs/
      const managedAdrDir = path.join(dirs.projectsDir, projectId, "adrs");
      const nativeAdrDir = path.join(init.nativeDir, "adrs");
      if (fs.existsSync(managedAdrDir)) {
        for (const f of fs.readdirSync(managedAdrDir)) {
          const src = path.join(managedAdrDir, f);
          const dst = path.join(nativeAdrDir, f);
          if (fs.statSync(src).isFile() && !fs.existsSync(dst)) {
            fs.copyFileSync(src, dst);
            init.createdFiles.push(dst);
          }
        }
      }
      const nextConfig: ProjectConfig = {
        ...config,
        metadata: {
          ...config.metadata,
          integrationMode: "factory-native",
        },
      };
      const summary = this.projects.upsert(
        { id: projectId, repo: config.target.repo, config: nextConfig },
        entry.id
      );
      this.eventBus.emit({
        factoryId: entry.id,
        type: "project.promoted",
        payload: { projectId, nativeDir: init.nativeDir },
      });
      return { summary, nativeDir: init.nativeDir, createdFiles: init.createdFiles };
    },

    bootstrap: (
      input: UpsertProjectInput,
      factoryId?: string
    ): { summary: ProjectSummary; nativeDir: string; createdFiles: string[] } => {
      const entry = this.resolveFactoryEntry(factoryId);
      const summary = this.projects.upsert(
        { ...input, integrationMode: "factory-native" },
        entry.id
      );
      return this.projects.promote(summary.id, entry.id);
    },
  };

  readonly pipelines = {
    list: (factoryId?: string): PipelineSummary[] => {
      const entry = this.resolveFactoryEntry(factoryId);
      const config = this.loadConfigForEntry(entry);
      const dirs = this.getFactoryDirs(entry);
      if (!fs.existsSync(dirs.pipelinesDir)) return [];

      const files = fs
        .readdirSync(dirs.pipelinesDir)
        .filter((f) => f.endsWith(".yaml") || f.endsWith(".yml") || f.endsWith(".json"))
        .sort();

      return files.map((fileName) => {
        const pipelinePath = path.join(dirs.pipelinesDir, fileName);
        try {
          const pl = loadPipelineConfig(pipelinePath, config);
          return {
            id: pl.metadata.id,
            name: pl.metadata.name,
            description: pl.metadata.description,
            stages: pl.stages ?? ["intake", "plan", "build", "verify", "repair", "gate"],
            roles: {
              planner: pl.roles?.planner ?? "planner",
              builder: pl.roles?.builder ?? "builder",
              reviewer: pl.roles?.reviewer ?? "reviewer",
            },
            tags: pl.metadata.tags ?? [],
            fileName,
            pipelinePath,
            valid: true,
          };
        } catch (err) {
          return {
            id: path.basename(fileName, path.extname(fileName)),
            name: fileName,
            stages: [],
            roles: { planner: "planner", builder: "builder", reviewer: "reviewer" },
            tags: [],
            fileName,
            pipelinePath,
            valid: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      });
    },

    get: (
      pipelineId: string,
      factoryId?: string
    ): { summary: PipelineSummary; config: PipelineConfig; rawYaml: string } => {
      const entry = this.resolveFactoryEntry(factoryId);
      const config = this.loadConfigForEntry(entry);
      const dirs = this.getFactoryDirs(entry);
      const pipelinePath = findStructuredFileById(dirs.pipelinesDir, pipelineId);
      if (!pipelinePath) {
        throw new Error(`Pipeline '${pipelineId}' not found in factory '${entry.id}'`);
      }
      const pl = loadPipelineConfig(pipelinePath, config);
      const rawYaml = fs.readFileSync(pipelinePath, "utf8");
      const summary: PipelineSummary = {
        id: pl.metadata.id,
        name: pl.metadata.name,
        description: pl.metadata.description,
        stages: pl.stages ?? ["intake", "plan", "build", "verify", "repair", "gate"],
        roles: {
          planner: pl.roles?.planner ?? "planner",
          builder: pl.roles?.builder ?? "builder",
          reviewer: pl.roles?.reviewer ?? "reviewer",
        },
        tags: pl.metadata.tags ?? [],
        fileName: path.basename(pipelinePath),
        pipelinePath,
        valid: true,
      };
      return { summary, config: pl, rawYaml };
    },
  };

  private targetContext(entry: FactoryRegistryEntry) {
    const { projectsDir, pipelinesDir } = this.getFactoryDirs(entry);
    return { factoryId: entry.id, configPath: entry.configPath, homeDir: this.homeDir, projectsDir, pipelinesDir };
  }

  private async checkEvidence(sessionId: string, factoryId: string) {
    if ((await this.sessions.get(sessionId, factoryId, { skipExtras: true })).evidenceStale) {
      throw new Error("Stale verification evidence. Recheck the affected inputs.");
    }
  }

  readonly traces = createTraceApi(this);

  private async startSession(opts: StartSessionOptions, revision?: RevisionRequest): Promise<StartSessionResult> {
    const entry = this.resolveFactoryEntry(opts.factoryId);
    const config = this.loadConfigForEntry(entry);
    const dirs = this.getFactoryDirs(entry);
    const absSpec = this.resolveSpecPath(entry, opts.specPath);
    const resolved = resolveEffectiveWorkOrder(absSpec, config, {
      projectsDir: dirs.projectsDir,
      pipelinesDir: dirs.pipelinesDir,
    });
    const spec = resolved.spec;
    if (revision && revision.projectId && resolved.projectId !== revision.projectId) throw new Error("Wrong revision project");
    const runsDir = resolveRunsDirForConfig(config, entry.configPath, dirs.runsDirOverride);
    const grouped = !revision && config.runtime.approvalMode && opts.mode !== "plan" && spec.metadata.riskLevel !== "red";
    const scope = { factoryId: entry.id, projectId: spec.project ?? "", requirementId: spec.metadata.requirementId ?? "" };
    const sessionId = opts.runId ?? (grouped
      ? this.checkpoints.runId(scope, spec.metadata.id)
      : generateSessionId(spec.metadata.id));
    checkRunId(sessionId);
    const runDir = path.join(runsDir, sessionId);
    if (this.activeSessions.has(sessionId) || fs.existsSync(runDir)) throw new Error("Session already exists");
    if (!revision && activeOwner(runsDir, entry.id, spec.metadata.id)?.rootRunId !== opts[sessionOwner]) {
      throw new Error("Work order belongs to a different composition.");
    }
    // Detached clients must not receive a running acknowledgement for a refused development request.
    if (grouped && opts.wait === false) {
      this.checkpoints[checkpointGuard]({ ...scope, specId: spec.metadata.id, specPath: absSpec, runId: sessionId });
    }

    const controller = new AbortController();
    const options = {
      [checkpointGuard]: this.checkpoints[checkpointGuard],
      [sessionOwner]: opts[sessionOwner],
      specPath: absSpec,
      configPath: entry.configPath,
      homeDir: this.homeDir,
      factoryId: entry.id,
      projectsDir: dirs.projectsDir,
      pipelinesDir: dirs.pipelinesDir,
      runsDir,
      runId: sessionId,
      previousRunId: opts.previousRunId,
      approve: opts.approve,
      reasoningEffort: opts.reasoningEffort,
      dryRunPlanOnly: opts.mode === "plan",
      signal: controller.signal,
      onEvent: (type: FactoryEvent["type"], payload: Record<string, unknown>) => {
        this.eventBus.emit({
          factoryId: entry.id,
          sessionId,
          runDir,
          type,
          payload,
        });
      },
    };
    const run = revision ? verifyRevision({ ...options, ...revision }) : runWorkOrder(options);
    const promise = run.then(async receipt => {
      if (!this.approvalHost || !opts.approve || revision || config.runtime.approvalProvenance !== "strict" ||
          receipt.wait?.reason !== "yellow_gate_approval" || !receipt.wait.approvalId) return receipt;
      const target = { factoryId: entry.id, approvalId: receipt.wait.approvalId, receiptDigest: digest(receipt) };
      const proof = await captureAuthorization(runDir, target, this.approvalHost);
      if (!proof) return receipt;
      if (proof.decision === "rejected") {
        const rejected = await this.sessions.approve(sessionId, { ...target, decision: "reject",
          expectedReceiptDigest: target.receiptDigest, grantRef: proof.grantRef });
        return rejected.receipt!;
      }
      return resumeRun({ ...options, approve: true, approvalId: target.approvalId,
        expectedReceiptDigest: target.receiptDigest, grantRef: proof.grantRef });
    }).finally(() => {
      this.activeSessions.delete(sessionId);
    });

    this.activeSessions.set(sessionId, {
      sessionId,
      factoryId: entry.id,
      runDir,
      controller,
      promise,
    });

    // Invalid requests can fail before a run directory exists. Do not return a phantom async session.
    if (opts.wait !== false || !fs.existsSync(runDir)) {
      const receipt = await promise;
      return {
        sessionId,
        factoryId: entry.id,
        status: receipt.status,
        receipt,
      };
    }

    // Prevent unhandled rejection if caller runs detached
    promise.catch(() => undefined);
    return {
      sessionId,
      factoryId: entry.id,
      status: "running",
    };
  }

  private async approvalResult(runDir: string, state: RunState, wait?: boolean): Promise<StartSessionResult> {
    const { runId: sessionId, factoryId } = state;
    if (!factoryId || sessionId !== path.basename(runDir)) throw new Error("Conflicting authorization scope");
    const active = this.activeSessions.get(sessionId);
    if (state.status === "running" && (wait === false || active?.runDir !== runDir)) {
      return { factoryId, sessionId, status: "running" };
    }
    const receipt = state.status === "running" ? await active!.promise : currentReceipt(runDir, state);
    return { factoryId, sessionId, status: receipt.status, receipt };
  }

  readonly sessions = {
    syncVisual: async (sessionId: string, host: import("../delivery/visual.js").VisualHost, factoryId?: string) => {
      const loc = this.findSessionLocation(sessionId, factoryId);
      await this.checkEvidence(sessionId, loc.entry.id);
      await updateProgress(loc.runDir, loc.config, { visual: host, recheck: () => this.checkEvidence(sessionId, loc.entry.id) }, this.targetContext(loc.entry));
      return (await this.sessions.get(sessionId, loc.entry.id, { skipExtras: true })).progress!.visualAcceptance!;
    },

    signal: async (input: SessionSignal, host: SignalHost = {}): Promise<SignalResult> => {
      const signal = structuredClone(input);
      const loc = this.findSessionLocation(signal.runId, signal.factoryId);
      if (signal.trigger === "observation") await this.checkEvidence(signal.runId, loc.entry.id);
      const result = await dispatchSignal(loc.runDir, loc.config, signal, host, opts => this.sessions.resume(signal.runId, opts), this.targetContext(loc.entry));
      if (result.outcome !== "duplicate") {
        this.eventBus.emit({ factoryId: loc.entry.id, sessionId: signal.runId, runDir: loc.runDir, type: "session.signal",
          payload: { eventId: signal.eventId, trigger: signal.trigger, ...result } });
      }
      return result;
    },

    recoverSignals: async (sessionId: string, factoryId: string, host: SignalHost = {}): Promise<SignalResult[]> => {
      const loc = this.findSessionLocation(sessionId, factoryId);
      const results: SignalResult[] = [];
      for (const signal of pendingSignals(loc.runDir)) {
        if (signal.runId !== sessionId || signal.factoryId !== factoryId) throw new Error("Wrong pending signal scope");
        results.push(await this.sessions.signal(signal, host));
      }
      return results;
    },

    observe: async (sessionId: string, query: () => Promise<NodeObservation>, factoryId?: string) => {
      const loc = this.findSessionLocation(sessionId, factoryId);
      await this.checkEvidence(sessionId, loc.entry.id);
      const observation = await query();
      await this.checkEvidence(sessionId, loc.entry.id);
      await updateProgress(loc.runDir, loc.config, { observation }, this.targetContext(loc.entry));
      return (await this.sessions.get(sessionId, loc.entry.id)).progress!;
    },

    reviewObservation: async (
      sessionId: string, eventId: string, decision: "confirm" | "reject", factoryId?: string, approval?: ApprovalDecision
    ) => {
      const loc = this.findSessionLocation(sessionId, factoryId);
      await this.checkEvidence(sessionId, loc.entry.id);
      await updateProgress(loc.runDir, loc.config, { review: { eventId, decision, approval } }, this.targetContext(loc.entry));
      return (await this.sessions.get(sessionId, loc.entry.id)).progress!;
    },

    recordIntervention: async (sessionId: string, intervention: Intervention, factoryId?: string) => {
      const loc = this.findSessionLocation(sessionId, factoryId);
      await updateProgress(loc.runDir, loc.config, { intervention });
      return (await this.sessions.get(sessionId, loc.entry.id)).progress!;
    },

    byRequirement: (requirementId: string, factoryId?: string) => {
      const groups = new Map<string, SessionSummary[]>();
      for (const session of this.sessions.list({ factoryId })) {
        if (session.requirementId !== requirementId) continue;
        const key = JSON.stringify([session.factoryId, session.projectId, session.specId]);
        const group = groups.get(key) ?? [];
        group.push(session);
        groups.set(key, group);
      }
      return Array.from(groups.values(), runs => ({
        factoryId: runs[0]!.factoryId, projectId: runs[0]!.projectId, specId: runs[0]!.specId, runs,
        interventionCount: runs.reduce((count, r) => count + (r.interventionCount ?? 0), 0),
      }));
    },

    list: (filter?: {
      factoryId?: string;
      projectId?: string;
      status?: RunStatus;
      limit?: number;
    }): SessionSummary[] => {
      const entries = filter?.factoryId
        ? [this.resolveFactoryEntry(filter.factoryId)]
        : this.registry.listEntries();
      const all: SessionSummary[] = [];

      for (const entry of entries) {
        if (!fs.existsSync(entry.configPath)) continue;
        try {
          const config = this.loadConfigForEntry(entry);
          const runsDir = resolveRunsDirForConfig(config, entry.configPath, entry.runsDir);
          all.push(...listSessionSummariesInRunsDir(entry.id, runsDir, this.getActiveRunIds(entry.id), this.homeDir));
        } catch {
          // Skip invalid factory configs
        }
      }

      all.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
      let filtered = all;
      if (filter?.projectId) {
        filtered = filtered.filter((s) => s.projectId === filter.projectId);
      }
      if (filter?.status) {
        filtered = filtered.filter((s) => s.status === filter.status);
      }
      return filter?.limit && filter.limit > 0 ? filtered.slice(0, filter.limit) : filtered;
    },

    get: async (sessionId: string, factoryId?: string, options?: { skipExtras?: boolean }): Promise<SessionDetail> => {
      const loc = this.findSessionLocation(sessionId, factoryId);
      const detail = await loadSessionDetail({
        homeDir: this.homeDir,
        skipExtras: options?.skipExtras,
        factoryId: loc.entry.id,
        config: loc.config,
        runDir: loc.runDir,
        live: this.activeSessions.get(sessionId)?.factoryId === loc.entry.id,
      });
      const { projectId, lastChecks } = detail.state;
      if (projectId && lastChecks.some(check => check.inputVersions)) {
        let project: ProjectConfig | undefined;
        try {
          project = this.projects.get(projectId, loc.entry.id).config;
        } catch {
          // Without a readable input declaration, dependent evidence cannot be trusted.
        }
        detail.staleChecks = staleChecks(lastChecks, project).map(({ layer, name }) => ({ layer, name }));
      }
      await decorateNodes(detail, loc.runDir, loc.config, loc.entry.projectsDir, loc.entry.pipelinesDir);
      await decorateDelivery(detail, loc.runDir, this.targetContext(loc.entry));
      return detail;
    },

    getEvents: (
      sessionId: string,
      opts?: { factoryId?: string; afterSeq?: number }
    ): FactoryEvent[] => {
      const loc = this.findSessionLocation(sessionId, opts?.factoryId);
      return readSessionEvents(loc.runDir, opts?.afterSeq ?? 0);
    },

    readLog: (sessionId: string, logName: string, factoryId?: string): string => {
      const loc = this.findSessionLocation(sessionId, factoryId);
      return readSessionLogSafe(loc.runDir, logName);
    },

    start: async (opts: StartSessionOptions): Promise<StartSessionResult> => {
      if ((opts.mode !== undefined && opts.mode !== "run" && opts.mode !== "plan") ||
          "revision" in opts || "baseSha" in opts || "headSha" in opts) {
        throw new Error("Unknown session mode. Use verifyRevision for pinned verification.");
      }
      return this.startSession(opts);
    },

    verifyRevision: async (opts: VerifyRevisionSessionOptions): Promise<StartSessionResult> => {
      if ("approve" in opts || "mode" in opts) throw new Error("Revision verification requires separate admission");
      return this.startSession(opts, revisionRequest(opts));
    },

    resume: async (
      sessionId: string,
      opts?: ResumeSessionOptions
    ): Promise<StartSessionResult> => {
      const loc = this.findSessionLocation(sessionId, opts?.factoryId);
      if (opts?.grantRef && opts.approve && !opts.continuePlan) {
        const state = loadRunState(loc.runDir);
        if (isApprovalReplay(state, "approve", opts)) return this.approvalResult(loc.runDir, state, opts.wait);
      }
      if (this.activeSessions.has(sessionId)) {
        throw new Error(`Session '${sessionId}' is already running.`);
      }
      const dirs = this.getFactoryDirs(loc.entry);
      const controller = new AbortController();
      const execute = await prepareResume({
        [checkpointGuard]: this.checkpoints[checkpointGuard],
        runId: sessionId,
        configPath: loc.entry.configPath,
        homeDir: this.homeDir,
        factoryId: loc.entry.id,
        projectsDir: dirs.projectsDir,
        pipelinesDir: dirs.pipelinesDir,
        runsDir: loc.runsDir,
        approve: opts?.approve,
        grantRef: opts?.grantRef,
        continuePlan: opts?.continuePlan,
        comparedRunId: opts?.comparedRunId,
        expectedReceiptDigest: opts?.expectedReceiptDigest,
        approvalExpiresAt: opts?.approvalExpiresAt,
        approvalBasis: opts?.approvalBasis,
        approvalEvidenceRef: opts?.approvalEvidenceRef,
        approvalId: opts?.approvalId,
        reasoningEffort: opts?.reasoningEffort,
        signal: controller.signal,
        onEvent: (type, payload) => {
          this.eventBus.emit({
            factoryId: loc.entry.id,
            sessionId,
            runDir: loc.runDir,
            type,
            payload,
          });
        },
      });
      const promise = execute().finally(() => {
        this.activeSessions.delete(sessionId);
      });

      this.activeSessions.set(sessionId, {
        sessionId,
        factoryId: loc.entry.id,
        runDir: loc.runDir,
        controller,
        promise,
      });

      if (opts?.wait !== false) {
        const receipt = await promise;
        return {
          sessionId,
          factoryId: loc.entry.id,
          status: receipt.status,
          receipt,
        };
      }

      promise.catch(() => undefined);
      return {
        sessionId,
        factoryId: loc.entry.id,
        status: "running",
      };
    },

    approve: async (
      sessionId: string,
      opts: ApproveSessionOptions
    ): Promise<StartSessionResult> => {
      const loc = this.findSessionLocation(sessionId, opts.factoryId);
      const release = opts.decision === "reject" ? claimApproval(loc.runDir) : undefined;
      try {
        const state = loadRunState(loc.runDir);
        if (opts.decision !== "approve" && opts.decision !== "reject") throw new Error("Explicit decision required");
        if (strictApproval(state, loc.config)) state.approvalProvenance = "strict";
        if (isApprovalReplay(state, opts.decision, opts)) return this.approvalResult(loc.runDir, state, opts.wait);
        if (state.status !== "paused_for_approval") {
          throw new Error(
            `Session '${sessionId}' is in status '${state.status}', not 'paused_for_approval'.`
          );
        }

        if (state.wait?.approvalId !== opts.approvalId) throw new Error("Missing or stale approval id");
        if (state.wait?.reason === "dry_run_plan_only") throw new Error("A plan preview cannot be approved. Request execution separately.");
        let result: StartSessionResult;
        if (opts.decision === "approve") {
          result = await this.sessions.resume(sessionId, {
            factoryId: loc.entry.id, approve: true, approvalId: opts.approvalId, wait: opts.wait,
            approvalBasis: opts.comment, approvalExpiresAt: opts.approvalExpiresAt,
            grantRef: opts.grantRef, expectedReceiptDigest: opts.expectedReceiptDigest,
          });
        } else {
          const waitingReceipt: RunReceipt = JSON.parse(fs.readFileSync(path.join(loc.runDir, "receipt.json"), "utf8"));
          if (state.runId !== sessionId || state.configPath !== loc.entry.configPath ||
              (state.factoryId && state.factoryId !== loc.entry.id) ||
              !matchesWaitingReceipt(state, waitingReceipt)) throw new Error("Stale waiting receipt");
          if (waitingActions(loc.runDir, state).kind !== "approval") throw new Error("Stale approval or comparison required");
          const receiptDigest = digest(waitingReceipt);
          if (opts.expectedReceiptDigest !== undefined && receiptDigest !== opts.expectedReceiptDigest) {
            throw new Error("Stale waiting receipt");
          }
          const dirs = this.getFactoryDirs(loc.entry);
          const resolved = resolveEffectiveWorkOrder(state.specPath, loc.config, {
            projectsDir: dirs.projectsDir,
            pipelinesDir: dirs.pipelinesDir,
          });
          const { spec } = resolved;
          if (state.approvalProvenance === "strict" || opts.grantRef) {
            await checkApprovalSnapshot(loc.runDir, state, loc.config, resolved);
            const latest = waitingActions(loc.runDir, loadRunState(loc.runDir));
            if (latest.kind !== "approval" || latest.receiptDigest !== receiptDigest) throw new Error("Stale approval request");
          }
          recordApprovalDecision(state, "reject", {
            approvalBasis: opts.comment, approvalExpiresAt: opts.approvalExpiresAt, expectedReceiptDigest: receiptDigest,
            grantRef: opts.grantRef,
          }, loc.runDir);
          state.status = "cancelled";
          if (state.wait?.reason === "node_review" && state.wait.nodeId && state.confirmations) {
            state.confirmations[state.wait.nodeId] = {
              ...state.confirmations[state.wait.nodeId], status: "rejected", source: "human",
            };
          }
          (state.operatorActions ??= []).push("reject");
          state.error = (!opts.grantRef && opts.comment?.trim()) || "Rejected at approval gate";
          const originalWait = state.wait;
          const before = state.waitingMs ?? 0;
          freezeLegacyBeforeMutation(loc.runDir);
          saveRunState(loc.runDir, state);
          if (originalWait) {
            traceApproval(loc.runDir, state, "rejected", waitSpanId(originalWait));
            closeTraceWait(loc.runDir, originalWait, "rejected", (state.waitingMs ?? 0) - before);
          }
          const ledgerPath = loc.config.runtime.ledgerPath
            ? path.isAbsolute(loc.config.runtime.ledgerPath)
              ? loc.config.runtime.ledgerPath
              : path.resolve(path.dirname(loc.entry.configPath), loc.config.runtime.ledgerPath)
            : undefined;
          const receipt = writeRunReceipt(loc.runDir, state, spec, [], [], ledgerPath);
          traceReceipt(loc.runDir, receipt, "rejected");
          this.eventBus.emit({
            factoryId: loc.entry.id,
            sessionId,
            runDir: loc.runDir,
            type: "session.rejected",
            payload: { comment: opts.grantRef ? "" : opts.comment ?? "" },
          });
          result = {
            sessionId,
            factoryId: loc.entry.id,
            status: "cancelled",
            receipt,
          };
        }

        if (!opts.grantRef && opts.comment?.trim() && opts.recordAdr !== false) {
          try {
            const scope: AdrScope = opts.adrScope ?? (state.projectId ? "project" : "factory");
            this.adrs.record({
              factoryId: loc.entry.id,
              projectId: scope === "project" ? state.projectId : undefined,
              scope,
              title: `${opts.decision === "approve" ? "Approved" : "Rejected"} ${state.specId}`,
              category: "human-gate",
              trigger: `Approval decision on session ${sessionId} (${state.specId}, stage=${state.currentStage})`,
              decision: opts.comment.trim(),
              autonomyRule: "escalate_human",
              appliesTo: state.pipelineId ? { pipelines: [state.pipelineId] } : undefined,
              source: "human_approval",
              sourceRunId: sessionId,
            });
          } catch {
            // Never block approval flow on ADR write error
          }
        }

        return result;
      } finally {
        release?.();
      }
    },

    cancel: async (sessionId: string, factoryId?: string): Promise<{ sessionId: string; cancelled: boolean; reason?: "owner_unconfirmed" }> => {
      const active = this.activeSessions.get(sessionId);
      if (active && (!factoryId || active.factoryId === factoryId)) {
        active.controller.abort();
        return { sessionId, cancelled: true };
      }
      const loc = this.findSessionLocation(sessionId, factoryId);
      const release = claimApproval(loc.runDir);
      try {
        const state = loadRunState(loc.runDir);
        if (state.runId !== sessionId || state.configPath !== loc.entry.configPath ||
            (state.factoryId !== undefined && state.factoryId !== loc.entry.id)) throw new Error("Run identity changed");
        // Another process may still be executing. A disk edit cannot cancel its controller.
        if (state.status === "running" || fs.existsSync(path.join(loc.runDir, PENDING_RECOVERY))) {
          return { sessionId, cancelled: false, reason: "owner_unconfirmed" };
        }
        if (state.status !== "paused_for_approval" && state.status !== "waiting_inputs") {
          return { sessionId, cancelled: false };
        }
        if (state.status === "paused_for_approval" && waitingActions(loc.runDir, state).kind === "superseded") {
          throw new Error("Superseded sessions are read-only");
        }
        const waiting: RunReceipt = JSON.parse(fs.readFileSync(path.join(loc.runDir, "receipt.json"), "utf8"));
        if (!state.wait || waiting.runId !== sessionId || waiting.status !== state.status ||
            waiting.factoryId !== state.factoryId || waiting.projectId !== state.projectId ||
            waiting.specId !== state.specId || digest(waiting.wait ?? null) !== digest(state.wait)) {
          throw new Error("Stale waiting receipt");
        }
        const dirs = this.getFactoryDirs(loc.entry);
        const spec = resolveEffectiveWorkOrder(state.specPath, loc.config, {
          projectsDir: dirs.projectsDir,
          pipelinesDir: dirs.pipelinesDir,
        }).spec;
        state.status = "cancelled";
        (state.operatorActions ??= []).push("cancel");
        state.error = "Cancelled by operator";
        const originalWait = state.wait;
        const before = state.waitingMs ?? 0;
        freezeLegacyBeforeMutation(loc.runDir);
        saveRunState(loc.runDir, state);
        if (originalWait) {
          traceApproval(loc.runDir, state, "cancelled", waitSpanId(originalWait));
          closeTraceWait(loc.runDir, originalWait, "cancelled", (state.waitingMs ?? 0) - before);
        }
        const receipt = writeRunReceipt(loc.runDir, state, spec, [], []);
        traceReceipt(loc.runDir, receipt);
        this.eventBus.emit({
          factoryId: loc.entry.id,
          sessionId,
          runDir: loc.runDir,
          type: "session.cancelled",
          payload: { reason: "operator_cancel" },
        });
        return { sessionId, cancelled: true };
      } finally {
        release();
      }
    },

    clean: async (
      sessionId: string,
      opts?: { factoryId?: string; deleteBranch?: boolean }
    ): Promise<{ sessionId: string; branch: string; branchDeleted: boolean }> => {
      const loc = this.findSessionLocation(sessionId, opts?.factoryId);
      const state = loadRunState(loc.runDir);
      if (state.status === "running" || fs.existsSync(path.join(loc.runDir, PENDING_RECOVERY))) {
        throw new Error("Cannot clean an active or unconfirmed execution");
      }
      if (state.worktreeCreated === false) throw new Error("Run does not own a worktree");
      const deleteBranch = Boolean(opts?.deleteBranch);
      await removeWorktree(state.targetRepo, state.worktreePath, state.worktreeBranch, deleteBranch, {
        silentExecMode: loc.config.runtime.silentExecMode,
        pythonwPath: loc.config.runtime.pythonwPath,
      });
      return {
        sessionId,
        branch: state.worktreeBranch,
        branchDeleted: deleteBranch,
      };
    },
  };

  private readonly delivery = createDeliveryApi(this);
  readonly requirements = this.delivery.requirements;
  readonly workflows = this.delivery.workflows;
  readonly nodes = this.delivery.nodes;
  readonly approvals = {
    ...this.delivery.approvals,
    audit: async (filter: { factoryId?: string; projectId?: string } = {}) => {
      const rows = [];
      for (const item of this.sessions.list(filter)) {
        rows.push(...approvalRequests(await this.sessions.get(item.sessionId, item.factoryId, { skipExtras: true })));
      }
      return approvalAudit(rows);
    },
    capture: async (sessionId: string, target: ApprovalTarget, host = this.approvalHost) => {
      if (!host) throw new Error("Trusted approval host required");
      const loc = this.findSessionLocation(sessionId, target.factoryId);
      if (loadRunState(loc.runDir).status === "passed") await this.checkEvidence(sessionId, loc.entry.id);
      return captureAuthorization(loc.runDir, structuredClone(target), host);
    },
    revoke: (sessionId: string, target: ApprovalTarget & Pick<Authorization, "grantRef" | "requestDigest" | "version">, revocationRef: string) => {
      const loc = this.findSessionLocation(sessionId, target.factoryId);
      return revokePending(loc.runDir, target, revocationRef);
    },
    supersede: (sessionId: string, replacement: Replacement) => {
      const loc = this.findSessionLocation(sessionId, replacement.factoryId);
      const next = this.findSessionLocation(replacement.replacementRunId, loc.entry.id);
      return supersedeApproval(loc.runDir, next.runDir, replacement);
    },
  };
  readonly parallel = createParallelApi(this);
  readonly optimization = createOptimizationApi(this);

  private buildScopeContext(factoryId?: string, projectId?: string): ScopePathContext {
    if (!factoryId) {
      try {
        const entry = this.resolveFactoryEntry(undefined);
        const dirs = this.getFactoryDirs(entry);
        let projectRepo: string | undefined;
        let integrationMode: ProjectIntegrationMode | undefined;
        if (projectId) {
          try {
            const p = this.projects.get(projectId, entry.id);
            projectRepo = path.isAbsolute(p.config.target.repo)
              ? p.config.target.repo
              : path.resolve(dirs.rootDir, p.config.target.repo);
            integrationMode = p.summary.integrationMode;
          } catch {
            // project optional
          }
        }
        return {
          homeDir: this.homeDir,
          factoryRoot: dirs.rootDir,
          factoryId: entry.id,
          projectRepo,
          integrationMode,
        };
      } catch {
        return { homeDir: this.homeDir };
      }
    }
    const entry = this.resolveFactoryEntry(factoryId);
    const dirs = this.getFactoryDirs(entry);
    let projectRepo: string | undefined;
    let integrationMode: ProjectIntegrationMode | undefined;
    if (projectId) {
      try {
        const p = this.projects.get(projectId, entry.id);
        projectRepo = path.isAbsolute(p.config.target.repo)
          ? p.config.target.repo
          : path.resolve(dirs.rootDir, p.config.target.repo);
        integrationMode = p.summary.integrationMode;
      } catch {
        // ignore missing project
      }
    }
    return {
      homeDir: this.homeDir,
      factoryRoot: dirs.rootDir,
      factoryId: entry.id,
      projectRepo,
      integrationMode,
    };
  }

  readonly scopes = {
    get: (
      scope: PersistenceScope,
      opts?: { factoryId?: string; id?: string; ledgerLimit?: number }
    ): ScopeSnapshot => {
      const ctx =
        scope === "global"
          ? { homeDir: this.homeDir }
          : this.buildScopeContext(opts?.factoryId, scope === "project" ? opts?.id : undefined);
      return readScopeSnapshot(scope, opts?.id, ctx, opts?.ledgerLimit ?? 25);
    },

    updateMemory: (
      scope: PersistenceScope,
      markdown: string,
      opts?: { factoryId?: string; id?: string; append?: boolean }
    ): ScopeSnapshot => {
      const ctx =
        scope === "global"
          ? { homeDir: this.homeDir }
          : this.buildScopeContext(opts?.factoryId, scope === "project" ? opts?.id : undefined);
      const snap = writeScopeMemory(scope, opts?.id, ctx, markdown, Boolean(opts?.append));
      this.eventBus.emit({
        factoryId: ctx.factoryId ?? "global",
        type: "scope.updated",
        payload: { scope, id: opts?.id ?? null, field: "memory" },
      });
      return snap;
    },

    updateContext: (
      scope: PersistenceScope,
      patch: Record<string, unknown>,
      opts?: { factoryId?: string; id?: string; merge?: boolean }
    ): ScopeSnapshot => {
      const ctx =
        scope === "global"
          ? { homeDir: this.homeDir }
          : this.buildScopeContext(opts?.factoryId, scope === "project" ? opts?.id : undefined);
      const snap = writeScopeContext(scope, opts?.id, ctx, patch, opts?.merge !== false);
      this.eventBus.emit({
        factoryId: ctx.factoryId ?? "global",
        type: "scope.updated",
        payload: { scope, id: opts?.id ?? null, field: "context" },
      });
      return snap;
    },
  };

  readonly adrs = {
    list: (opts?: {
      factoryId?: string;
      projectId?: string;
      scopes?: AdrScope[];
      pipelineId?: string;
      roleId?: string;
      stage?: string;
      tags?: string[];
      queryText?: string;
      includeInactive?: boolean;
      limit?: number;
    }): AdrRecord[] => {
      const ctx = this.buildScopeContext(opts?.factoryId, opts?.projectId);
      return recallAdrs(
        {
          homeDir: this.homeDir,
          factoryRoot: ctx.factoryRoot,
          factoryId: ctx.factoryId,
          projectId: opts?.projectId,
          projectRepo: ctx.projectRepo,
          nativePreferred: ctx.integrationMode === "factory-native",
        },
        {
          scopes: opts?.scopes,
          pipelineId: opts?.pipelineId,
          roleId: opts?.roleId,
          stage: opts?.stage,
          tags: opts?.tags,
          queryText: opts?.queryText,
          includeInactive: opts?.includeInactive ?? true,
          limit: opts?.limit ?? 100,
        }
      );
    },

    record: (
      input: CreateAdrInput & { factoryId?: string; projectId?: string }
    ): AdrRecord => {
      const ctx =
        input.scope === "global"
          ? { homeDir: this.homeDir }
          : this.buildScopeContext(input.factoryId, input.projectId);
      const rec = recordAdr(
        {
          homeDir: this.homeDir,
          factoryRoot: ctx.factoryRoot,
          factoryId: ctx.factoryId,
          projectId: input.projectId,
          projectRepo: ctx.projectRepo,
          nativePreferred: ctx.integrationMode === "factory-native",
        },
        input
      );
      this.eventBus.emit({
        factoryId: ctx.factoryId ?? "global",
        type: "adr.recorded",
        payload: {
          adrId: rec.id,
          scope: rec.scope,
          projectId: rec.projectId ?? null,
          autonomyRule: rec.autonomyRule,
          title: rec.title,
        },
      });
      return rec;
    },

    supersede: (
      adrId: string,
      opts: {
        scope: AdrScope;
        factoryId?: string;
        projectId?: string;
        supersededBy?: string | null;
        status?: "superseded" | "deprecated";
      }
    ): AdrRecord | null => {
      const ctx =
        opts.scope === "global"
          ? { homeDir: this.homeDir }
          : this.buildScopeContext(opts.factoryId, opts.projectId);
      return supersedeAdr(
        {
          homeDir: this.homeDir,
          factoryRoot: ctx.factoryRoot,
          factoryId: ctx.factoryId,
          projectId: opts.projectId,
          projectRepo: ctx.projectRepo,
          nativePreferred: ctx.integrationMode === "factory-native",
        },
        opts.scope,
        adrId,
        opts.supersededBy ?? null,
        opts.status ?? "superseded"
      );
    },
  };

  readonly decisions = {
    listUnits: (factoryId?: string): Record<string, DecisionUnitConfig> => {
      const entry = this.resolveFactoryEntry(factoryId);
      const config = this.loadConfigForEntry(entry);
      return config.decisionUnits ?? {};
    },

    listGates: (factoryId?: string): Record<string, DecisionGateConfig> => {
      const entry = this.resolveFactoryEntry(factoryId);
      const config = this.loadConfigForEntry(entry);
      return config.decisionGates ?? {};
    },

    evaluate: async (input: EvaluateDecisionInput): Promise<DecisionExecutionResult> => {
      const entry = this.resolveFactoryEntry(input.factoryId);
      const config = this.loadConfigForEntry(entry);
      const units = config.decisionUnits ?? {};
      const gate: DecisionGateConfig | undefined =
        input.gate ?? (input.gateId ? config.decisionGates?.[input.gateId] : undefined);
      if (!gate) {
        throw new Error(
          input.gateId
            ? `DecisionGate '${input.gateId}' not found in factory '${entry.id}'.`
            : "Either 'gate' or 'gateId' must be provided."
        );
      }
      const queryText =
        input.state ?? input.item?.state ?? input.items?.map((i) => i.state).join(" ") ?? "";
      const adrs = this.adrs.list({
        factoryId: entry.id,
        projectId: input.projectId,
        scopes: gate.adrScopes,
        pipelineId: input.pipelineId,
        roleId: input.roleId,
        tags: gate.adrTags,
        queryText,
        includeInactive: false,
        limit: 10,
      });
      const res = await executeDecisionGate({
        gate,
        units,
        state: input.state,
        item: input.item,
        items: input.items,
        adrs,
        transport: input.transport,
      });
      this.eventBus.emit({
        factoryId: entry.id,
        type: "decision.completed",
        payload: {
          gateId: res.gateId ?? null,
          unitId: res.unitId,
          strategy: res.strategy,
          status: res.status,
          decision: res.decision,
          confidence: res.confidence ?? null,
          needsReview: res.needsReview,
          matchedAdrIds: res.matchedAdrIds,
          elapsedMs: res.elapsedMs,
        },
      });
      return res;
    },
  };

  readonly workspaces = {
    list: (
      opts?: ListWorkspacesFilter & { factoryId?: string }
    ): Array<WorkspaceRecord & { existsOnDisk: boolean }> => {
      const entry = this.resolveFactoryEntry(opts?.factoryId);
      const dirs = this.getFactoryDirs(entry);
      return listWorkspaces(dirs.rootDir, opts);
    },

    prune: (opts?: PruneWorkspacesOptions & { factoryId?: string }): PruneWorkspacesResult => {
      const entry = this.resolveFactoryEntry(opts?.factoryId);
      const dirs = this.getFactoryDirs(entry);
      const config = this.loadConfigForEntry(entry);
      const runsDir = resolveRunsDirForConfig(config, entry.configPath, dirs.runsDirOverride);
      const result = pruneWorkspaces(dirs.rootDir, opts, runsDir);
      this.eventBus.emit({
        factoryId: entry.id,
        type: "workspace.pruned",
        payload: {
          prunedCount: result.pruned.length,
          pruned: result.pruned,
        },
      });
      return result;
    },
  };

  readonly artifacts = {
    list: (opts?: ListArtifactsFilter & { factoryId?: string }): SideEffectRecord[] => {
      const entry = this.resolveFactoryEntry(opts?.factoryId);
      const dirs = this.getFactoryDirs(entry);
      return listArtifacts(dirs.rootDir, opts);
    },
  };

  readonly daemon = {
    descriptor: () => readDaemonDescriptor(this.homeDir),
    lock: () => inspectDaemonLock(this.homeDir),
    status: (opts?: {
      includeCoherence?: boolean;
      timeoutMs?: number;
      probeRemotePeers?: boolean;
      packageRoot?: string;
    }) => getDaemonStatus(this.homeDir, opts),
    start: (opts?: Omit<StartDaemonDetachedOptions, "homeDir">) =>
      startDaemonDetached({ ...opts, homeDir: this.homeDir }),
    stop: (opts?: { timeoutMs?: number; forceKillOnTimeout?: boolean }) =>
      stopDaemon(this.homeDir, opts),
    restart: (opts?: Omit<RestartDaemonOptions, "homeDir">) =>
      restartDaemon({ ...opts, homeDir: this.homeDir }),
  };

  readonly version = {
    fingerprint: (packageRoot?: string, webDirOverride?: string) =>
      computeBuildFingerprint(packageRoot, webDirOverride),
    check: (opts?: Omit<InspectVersionCoherenceOptions, "homeDir">) =>
      inspectVersionCoherence({ ...opts, homeDir: this.homeDir }),
    history: () => readVersionHistory(this.homeDir),
    record: (opts?: { packageRoot?: string; note?: string; source?: VersionSnapshot["source"] }) =>
      recordVersionSnapshot({ ...opts, homeDir: this.homeDir }),
    plan: (opts?: {
      packageRoot?: string;
      action?: "upgrade" | "rollback";
      targetVersion?: string;
      targetId?: string;
      daemonRunning?: boolean;
    }) => planUpgradeOrRollback({ ...opts, homeDir: this.homeDir }),
    rollback: (opts?: {
      packageRoot?: string;
      targetId?: string;
      targetVersion?: string;
      dryRun?: boolean;
    }) => rollbackVersion({ ...opts, homeDir: this.homeDir }),
  };

  readonly events = {
    subscribe: (filter: EventSubscriptionFilter, listener: FactoryEventListener): (() => void) => {
      return this.eventBus.subscribe(filter, listener);
    },
  };

  readonly recovery = {
    reconcileAll: (opts?: ReconcileStartupOptions) => reconcileOnStartup(this, opts),
    reconcileRun: async (
      runId: string,
      factoryId?: string,
      opts?: { dryRun?: boolean; expectedSnapshot?: string; now?: () => Date }
    ) => {
      const loc = this.findSessionLocation(runId, factoryId);
      const dirs = this.getFactoryDirs(loc.entry);
      return reconcileRun({
        runDir: loc.runDir, homeDir: this.homeDir, configPath: loc.entry.configPath,
        expectedSnapshot: opts?.expectedSnapshot, recoveryHost: this.recoveryHost,
        factoryId: loc.entry.id,
        config: loc.config,
        projectsDir: dirs.projectsDir,
        pipelinesDir: dirs.pipelinesDir,
        activeRunIds: this.getActiveRunIds(loc.entry.id),
        now: opts?.now,
        dryRun: opts?.dryRun,
      });
    },
  };
}

export async function resolveKernelException(
  kernel: SoftwareFactoryKernel,
  id: string,
  action: string,
  opts?: Pick<ResolveExceptionOptions, "note" | "replanHint">
) {
  return kernel.exceptions.resolve(id, action, {
    ...opts,
    onResetCircuit: (circuitKey) => {
      kernel.pool.resetCircuit(circuitKey);
    },
    onCancelRun: async (runId, factoryId) => {
      await kernel.sessions.cancel(runId, factoryId === "_global" ? undefined : factoryId);
    },
    onDiscardReconciliation: (item) => {
      if (!item.runId || !item.factoryId || item.factoryId === "_global") return;
      try {
        const factory = kernel.factories.get(item.factoryId);
        const recPath = path.join(factory.runsDir, item.runId, RECONCILIATION_FILENAME);
        if (fs.existsSync(recPath)) {
          const parsed = JSON.parse(fs.readFileSync(recPath, "utf8")) as Record<string, unknown>;
          writeJsonAtomic(recPath, { ...parsed, status: "discarded", discardedAt: new Date().toISOString() });
        }
      } catch {
        // Ignore if run directory or reconciliation file no longer exists
      }
    },
    onReplanHint: () => undefined,
  });
}

export function createConfiguredScheduler(
  kernel: SoftwareFactoryKernel,
  opts?: Partial<Omit<AutonomousSchedulerOptions, "kernel">>
): AutonomousScheduler {
  return new AutonomousScheduler({
    kernel,
    poolCheck: ({ factoryId, requiresProvider }) => {
      if (requiresProvider === false) return { available: true };
      try {
        const entry = kernel.registry.getEntry(factoryId);
        if (!entry) return { available: true };
        const cfg = loadFactoryConfig(entry.configPath, { homeDir: kernel.homeDir });
        const keys = new Set<string>();
        for (const role of Object.values(cfg.roles)) {
          const targets = [role.primary, ...(role.fallback ?? [])];
          for (const t of targets) {
            const providerId = typeof t === "string" ? t : t.provider;
            const prov = cfg.providers[providerId];
            const model =
              (typeof t === "string" ? role.model : t.model ?? role.model) ??
              (prov && "model" in prov ? prov.model : undefined);
            keys.add(model ? `${providerId}::${model}` : providerId);
          }
        }
        if (keys.size === 0) return { available: true };
        for (const key of keys) {
          if (kernel.pool.isAvailable(key).available) {
            return { available: true };
          }
        }
        return {
          available: false,
          reason: `All provider circuits open for factory '${factoryId}'`,
        };
      } catch {
        return { available: true };
      }
    },
    listQueuedCandidates: (factoryId) => {
      const factory = kernel.factories.get(factoryId);
      const records = listQueuedWorkOrders(factory.runsDir, {
        factoryId,
        status: "queued",
      });
      return records.map((r) => ({
        id: `${r.requirementId}:${r.specId}`,
        factoryId: r.factoryId,
        specPath: r.specPath,
        specId: r.specId,
        projectId: r.projectId,
        status: "queued",
      }));
    },
    onDispatch: (result) => {
      if (result.kind === "queued_spec" && result.outcome === "dispatched" && result.specId) {
        try {
          const factory = kernel.factories.get(result.factoryId);
          markQueuedWorkOrderDispatched(
            factory.runsDir,
            { specId: result.specId },
            result.runId
          );
        } catch {
          // Best-effort queue status update
        }
      }
    },
    ...opts,
  });
}

export async function buildGlobalOverview(
  kernel: SoftwareFactoryKernel,
  opts?: {
    probeRemotePeers?: boolean;
    probeVersionCli?: boolean;
    autonomyEnabled?: boolean;
    watchdogStatus?: unknown;
  }
) {
  const factories = kernel.factories.list();
  const sessions = kernel.sessions.list();
  const byStatus: Record<string, number> = {};
  let active = 0;
  let ownerChecks = 0;
  let waitingInputs = 0;
  let pausedForApproval = 0;
  let planPreviews = 0;
  let comparisonRequired = 0;
  let passed = 0;
  let failed = 0;
  for (const s of sessions) {
    byStatus[s.status] = (byStatus[s.status] ?? 0) + 1;
    if (isActiveSession(s)) active += 1;
    if (s.health?.status === "needs_reconciliation" || s.health?.status === "unconfirmed") ownerChecks += 1;
    if (s.status === "waiting_inputs") waitingInputs += 1;
    if (s.actions?.kind === "approval") pausedForApproval += 1;
    if (s.actions?.kind === "preview") planPreviews += 1;
    if (s.actions?.kind === "compare") comparisonRequired += 1;
    if (s.status === "passed") passed += 1;
    if (s.status.startsWith("failed_") || s.status === "blocked_red_gate") failed += 1;
  }

  const poolSnapshot = kernel.pool.status();
  const schedulerStatus = kernel.getSchedulerStatus();
  const watchdogAlerts = kernel.getWatchdogAlerts();
  const openExceptions = kernel.exceptions.list();
  const unreadNotifications = kernel.notifications.list({ unreadOnly: true });
  const parallelPlans = kernel.parallel.list();

  let versionCoherence: {
    coherent: boolean;
    checkedAt: string;
    localVersion: string;
    localBuildHash: string;
    mismatchesCount: number;
    mismatches: unknown[];
    targets: unknown[];
  } | null = null;
  try {
    const coherence = await inspectVersionCoherence({
      homeDir: kernel.homeDir,
      probeRemotePeers: false,
      probeGlobalCli: opts?.probeVersionCli
        ? undefined
        : async () => ({ found: false, detail: "skipped in overview" }),
    });
    versionCoherence = {
      coherent: coherence.coherent,
      checkedAt: coherence.checkedAt,
      localVersion: coherence.localVersion,
      localBuildHash: coherence.localBuildHash,
      mismatchesCount: coherence.mismatches.length,
      mismatches: coherence.mismatches,
      targets: coherence.targets,
    };
  } catch {
    versionCoherence = null;
  }

  let costCoverage: ReturnType<typeof kernel.traces.costCoverage> | null = null;
  try {
    costCoverage = kernel.traces.costCoverage();
  } catch {
    costCoverage = null;
  }

  let peersInfo: {
    configured: boolean;
    online: boolean;
    peers: unknown[];
    reason?: string;
  } = { configured: false, online: false, peers: [] };
  const probePeers = opts?.probeRemotePeers !== false;
  let hubCfg: FactoryConfig["aetherHub"];
  let hasHubTransport = false;
  for (const f of factories) {
    if (!f.valid || !f.enabled) continue;
    try {
      const cfg = loadFactoryConfig(f.configPath, { homeDir: kernel.homeDir });
      if (cfg.runtime.transportMode !== "local-only") {
        hasHubTransport = true;
      }
      if (!hubCfg && cfg.aetherHub) {
        hubCfg = cfg.aetherHub;
      }
    } catch {
      // Ignore broken factory config
    }
  }
  if (probePeers && (hasHubTransport || hubCfg)) {
    const { loadAetherHubDescriptor } = await import("../aether/hub-client.js");
    const { descriptor } = loadAetherHubDescriptor(hubCfg);
    if (!descriptor) {
      peersInfo = {
        configured: Boolean(hubCfg),
        online: false,
        peers: [],
        reason: "AetherDesk Hub descriptor not found",
      };
    } else {
      const hub = new AetherHubClient(hubCfg);
      const health = await hub.checkHealth();
      if (!health.online) {
        peersInfo = {
          configured: true,
          online: false,
          peers: [],
          reason: health.error ?? "AetherDesk Hub offline",
        };
      } else {
        try {
          const discovered = await hub.discoverPeers(3);
          peersInfo = {
            configured: true,
            online: true,
            peers: discovered,
          };
        } catch (err) {
          peersInfo = {
            configured: true,
            online: true,
            peers: [],
            reason: err instanceof Error ? err.message : String(err),
          };
        }
      }
    }
  } else if (!probePeers) {
    peersInfo = { configured: hasHubTransport, online: false, peers: [], reason: "skipped" };
  }

  return {
    ts: new Date().toISOString(),
    homeDir: kernel.homeDir,
    ...(opts?.autonomyEnabled !== undefined ? { autonomyEnabled: opts.autonomyEnabled } : {}),
    factories,
    sessions: {
      total: sessions.length,
      active,
      ownerChecks,
      waitingInputs,
      pausedForApproval,
      planPreviews, comparisonRequired,
      passed,
      failed,
      byStatus,
    },
    pool: poolSnapshot,
    scheduler: schedulerStatus,
    watchdog: {
      ...(opts?.watchdogStatus !== undefined ? { status: opts.watchdogStatus } : {}),
      alerts: watchdogAlerts,
    },
    exceptions: {
      openCount: openExceptions.length,
      criticalCount: openExceptions.filter((e) => e.severity === "critical").length,
      warningCount: openExceptions.filter((e) => e.severity === "warning").length,
      items: openExceptions,
    },
    notifications: {
      unreadCount: unreadNotifications.length,
      recent: unreadNotifications.slice(0, 10),
    },
    parallelPlans,
    peers: peersInfo,
    ...(versionCoherence ? { versionCoherence } : {}),
    ...(costCoverage ? { costCoverage } : {}),
  };
}

export function createFactoryKernel(opts?: FactoryKernelOptions): SoftwareFactoryKernel {
  return new SoftwareFactoryKernel(opts);
}
