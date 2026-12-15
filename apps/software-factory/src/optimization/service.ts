import fs from "node:fs";
import path from "node:path";
import type { SoftwareFactoryKernel } from "../kernel/kernel.js";
import type { ProjectCheckOptions } from "../onboarding/check.js";
import type { DeliveryTree } from "../onboarding/model.js";
import { digest } from "../state/actions.js";
import type { TraceDetail } from "../trace/api.js";
import { projectTrace } from "../trace/project.js";
import { readTrace } from "../trace/store.js";
import type {
  AdrRecord,
  FactoryConfig,
  PipelineConfig,
  ResolvedRoleTarget,
  RunState,
} from "../types.js";
import {
  calibrateDecisions,
  type CalibrationRunRecord,
  type DecisionCalibrationReport,
} from "./calibration.js";
import {
  evaluatePolicyOffline,
  PolicyManager,
  type ManagedPolicyRecord,
  type OfflineEvalDatasetItem,
  type OptimizationPolicy,
  type PolicyEvaluationReport,
  type PolicyLifecycleMode,
  type PolicyStoreFile,
  type SimulateRunFn,
} from "./evaluator.js";
import {
  ExperienceStore,
  type ApproveExperienceOptions,
  type ExperienceCandidate,
  type ExperienceKind,
  type ExperienceScopeContext,
  type ExperienceStatus,
  type ExtractCandidatesOptions,
} from "./experience.js";
import {
  buildCapabilityProfiles,
  loadCapabilityProfiles,
  type BuildCapabilityProfilesOptions,
  type CapabilityProfilesSnapshot,
  type RoleLedgerProfilerEntry,
} from "./profiler.js";
import {
  evaluateDataReadiness,
  type DataReadinessInput,
  type DataReadinessOptions,
  type DataReadinessReport,
} from "./readiness.js";
import {
  rankTargetsDynamically,
  type DynamicRoutingResult,
  type RouterMode,
  type RouterWeights,
} from "./router.js";
import {
  adviseWorkflowOptimizations,
  type WorkflowOptimizationReport,
} from "./workflow-advisor.js";

export interface OptimizationScopeFilter {
  factoryId?: string;
  projectId?: string;
  limit?: number;
}

export interface ReadinessServiceOptions extends OptimizationScopeFilter, DataReadinessOptions {
  records?: readonly DataReadinessInput[];
}

export interface ProfilesServiceOptions extends OptimizationScopeFilter, BuildCapabilityProfilesOptions {
  refresh?: boolean;
}

export interface RankTargetsServiceInput {
  factoryId?: string;
  projectId?: string;
  role: string;
  taskType?: string;
  targets?: readonly ResolvedRoleTarget[];
  fallbackTargets?: readonly ResolvedRoleTarget[];
  policyId?: string;
  mode?: RouterMode;
  weights?: Partial<RouterWeights>;
  allowList?: readonly string[];
  denyList?: readonly string[];
  readinessOptions?: DataReadinessOptions;
  nowMs?: number;
}

export interface RankTargetsServiceResult extends DynamicRoutingResult {
  policyId?: string;
  policyMode: RouterMode;
  readiness: DataReadinessReport;
}

export interface EvaluatePolicyServiceInput extends OptimizationScopeFilter {
  policyId?: string;
  candidatePolicy?: OptimizationPolicy;
  baselinePolicy?: OptimizationPolicy;
  dataset?: OfflineEvalDatasetItem[];
  simulateRun?: SimulateRunFn;
  register?: boolean;
}

export interface SetPolicyModeServiceOptions extends OptimizationScopeFilter {
  confirm?: boolean;
  readinessOptions?: DataReadinessOptions;
  policy?: OptimizationPolicy;
}

export interface ExtractExperiencesServiceOptions extends OptimizationScopeFilter, ExtractCandidatesOptions {
  traces?: TraceDetail[];
}

export interface ApproveExperienceServiceOptions extends ApproveExperienceOptions {
  factoryId?: string;
  projectId?: string;
}

export interface CalibrateServiceOptions extends OptimizationScopeFilter {
  currentMinConfidence?: number;
  runs?: CalibrationRunRecord[];
}

export interface WorkflowAdviceServiceOptions extends OptimizationScopeFilter {
  pipelineId?: string;
  bottleneckShareThreshold?: number;
  reworkAttemptThreshold?: number;
  topN?: number;
  tree?: DeliveryTree;
  checkOptions?: ProjectCheckOptions;
  pipeline?: PipelineConfig;
  saveDraft?: boolean;
  traces?: TraceDetail[];
}

export class OptimizationGateError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = "OptimizationGateError";
    this.statusCode = statusCode;
  }
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  return items.length > 0 ? items : undefined;
}

function extractRoutingConfig(policy: OptimizationPolicy | undefined): {
  weights?: Partial<RouterWeights>;
  allowList?: string[];
  denyList?: string[];
  readinessOptions?: DataReadinessOptions;
} {
  if (!policy?.metadata || typeof policy.metadata !== "object") return {};
  const meta = policy.metadata as Record<string, unknown>;
  const routing =
    meta.routing && typeof meta.routing === "object" && !Array.isArray(meta.routing)
      ? (meta.routing as Record<string, unknown>)
      : meta;
  const weights =
    routing.weights && typeof routing.weights === "object" && !Array.isArray(routing.weights)
      ? (routing.weights as Partial<RouterWeights>)
      : undefined;
  const allowList = asStringArray(routing.allowList);
  const denyList = asStringArray(routing.denyList);
  const readinessOptions =
    meta.readinessOptions && typeof meta.readinessOptions === "object" && !Array.isArray(meta.readinessOptions)
      ? (meta.readinessOptions as DataReadinessOptions)
      : undefined;
  return { weights, allowList, denyList, readinessOptions };
}

function selectActiveOrShadowPolicy(state: PolicyStoreFile): ManagedPolicyRecord | undefined {
  if (state.activePolicyId) {
    const active = state.policies[state.activePolicyId];
    if (active && active.mode === "active") return active;
  }
  const shadows = Object.values(state.policies)
    .filter((p) => p.mode === "shadow")
    .sort((a, b) => (b.shadowedAt ?? b.updatedAt).localeCompare(a.shadowedAt ?? a.updatedAt));
  return shadows[0];
}

function readRoleLedgerFile(
  ledgerPath: string,
  factoryId: string,
  roleId: string,
  projectIdFilter?: string
): RoleLedgerProfilerEntry[] {
  if (!fs.existsSync(ledgerPath)) return [];
  const entries: RoleLedgerProfilerEntry[] = [];
  const lines = fs.readFileSync(ledgerPath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object") continue;
      if (typeof parsed.runId !== "string" || typeof parsed.providerId !== "string") continue;
      const entryProjectId = typeof parsed.projectId === "string" ? parsed.projectId : undefined;
      if (projectIdFilter && entryProjectId !== projectIdFilter) continue;
      entries.push({
        roleId: typeof parsed.roleId === "string" ? parsed.roleId : roleId,
        role: typeof parsed.role === "string" ? parsed.role : roleId,
        runId: parsed.runId,
        nodeId: typeof parsed.nodeId === "string" ? parsed.nodeId : undefined,
        stage: typeof parsed.stage === "string" ? parsed.stage : undefined,
        pipelineId: typeof parsed.pipelineId === "string" ? parsed.pipelineId : undefined,
        taskType: typeof parsed.taskType === "string" ? parsed.taskType : undefined,
        providerId: parsed.providerId,
        model: typeof parsed.model === "string" ? parsed.model : undefined,
        success: parsed.success === true,
        firstPass: typeof parsed.firstPass === "boolean" ? parsed.firstPass : undefined,
        repairRounds: typeof parsed.repairRounds === "number" ? parsed.repairRounds : undefined,
        durationMs: typeof parsed.durationMs === "number" ? parsed.durationMs : undefined,
        costUsd: typeof parsed.costUsd === "number" ? parsed.costUsd : null,
        error: typeof parsed.error === "string" ? parsed.error : undefined,
        failureMode: typeof parsed.failureMode === "string" ? parsed.failureMode : undefined,
        synthetic: typeof parsed.synthetic === "boolean" ? parsed.synthetic : undefined,
        specId: typeof parsed.specId === "string" ? parsed.specId : undefined,
        coverageComplete:
          typeof parsed.coverageComplete === "boolean" ? parsed.coverageComplete : undefined,
        ts: typeof parsed.ts === "string" ? parsed.ts : undefined,
      });
    } catch {
      // Ignore malformed ledger lines
    }
  }
  void factoryId;
  return entries;
}

/**
 * Resolves dynamic routing for a role invocation inside the execution engine.
 * Fast-paths to static targets with zero trace overhead when no active/shadow policy exists.
 */
export function resolveEngineDynamicRouting(params: {
  homeDir: string;
  runsDir: string;
  currentRunId: string;
  roleId: string;
  taskType?: string;
  targets: readonly ResolvedRoleTarget[];
  poolSnapshot: ReturnType<SoftwareFactoryKernel["pool"]["getSnapshot"]>;
  config?: FactoryConfig;
}): {
  effectiveTargets: ResolvedRoleTarget[];
  result?: DynamicRoutingResult;
  policyId?: string;
  policyMode?: RouterMode;
  readiness?: DataReadinessReport;
} {
  const staticTargets = params.targets.map((t) => ({ ...t }));
  const policyManager = new PolicyManager(params.homeDir);
  if (!fs.existsSync(policyManager.filePath)) {
    return { effectiveTargets: staticTargets };
  }

  let policyState: PolicyStoreFile;
  try {
    policyState = policyManager.getState();
  } catch {
    return { effectiveTargets: staticTargets };
  }

  const policyRec = selectActiveOrShadowPolicy(policyState);
  if (!policyRec) {
    return { effectiveTargets: staticTargets };
  }

  const mode: RouterMode = policyRec.mode === "active" ? "active" : "shadow";
  const routingCfg = extractRoutingConfig(policyRec.policy);
  const profilesSnapshot = loadCapabilityProfiles({ homeDir: params.homeDir }) ?? {
    apiVersion: "software-factory/v1" as const,
    kind: "CapabilityProfiles" as const,
    updatedAt: new Date(0).toISOString(),
    totalSamples: 0,
    profiles: [],
  };

  // Evaluate Cold-Start Data Readiness Gate directly from historical runs on disk (excluding currentRunId)
  const records: DataReadinessInput[] = [];
  if (fs.existsSync(params.runsDir)) {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(params.runsDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name === params.currentRunId) continue;
      const runDir = path.join(params.runsDir, ent.name);
      const statePath = path.join(runDir, "state.json");
      if (!fs.existsSync(statePath)) continue;
      try {
        const st = JSON.parse(fs.readFileSync(statePath, "utf8")) as Partial<RunState>;
        const journal = readTrace(runDir);
        const projection = projectTrace(journal.events);
        const complete =
          !journal.coverage.legacy &&
          journal.coverage.gaps.length === 0 &&
          journal.coverage.issues.length === 0 &&
          projection.gaps.length === 0 &&
          projection.issues.length === 0;
        const roles = Array.from(
          new Set(
            projection.spans
              .filter((s) => !s.superseded && s.role)
              .map((s) => s.role!.trim())
              .filter(Boolean)
          )
        );
        const providersUsed = Array.from(
          new Set([
            ...(Array.isArray(st.providersUsed) ? st.providersUsed : []),
            ...projection.spans
              .filter((s) => !s.superseded && s.providerId)
              .map((s) => s.providerId!.trim()),
          ])
        );
        records.push({
          runId: st.runId ?? ent.name,
          specId: st.specId,
          pipelineId: st.pipelineId,
          taskType: st.pipelineId ?? "default",
          roles: roles.length > 0 ? roles : ["default"],
          providersUsed,
          coverage: {
            complete,
            rate: complete ? 1 : 0,
            gaps: journal.coverage.gaps,
            issues: journal.coverage.issues,
            lastSeq: journal.coverage.lastSeq,
          },
          status: projection.status,
        });
      } catch {
        // Skip unreadable historical run directories
      }
    }
  }

  const readiness = evaluateDataReadiness(records, routingCfg.readinessOptions);
  const result = rankTargetsDynamically({
    targets: staticTargets,
    profiles: profilesSnapshot,
    poolSnapshot: params.poolSnapshot,
    weights: routingCfg.weights,
    allowList: routingCfg.allowList,
    denyList: routingCfg.denyList,
    mode,
    role: params.roleId,
    taskType: params.taskType ?? "default",
    readiness,
  });

  return {
    effectiveTargets: result.effectiveTargets,
    result,
    policyId: policyRec.policy.id,
    policyMode: mode,
    readiness,
  };
}

export function createOptimizationApi(kernel: SoftwareFactoryKernel) {
  let _policyManager: PolicyManager | undefined;
  let _experienceStore: ExperienceStore | undefined;
  const getPolicyManager = () => (_policyManager ??= new PolicyManager(kernel.homeDir));
  const getExperienceStore = () => (_experienceStore ??= new ExperienceStore(kernel.homeDir));

  function targetFactoryIds(explicitFactoryId?: string): string[] {
    if (explicitFactoryId !== undefined) {
      kernel.factories.get(explicitFactoryId);
      return [explicitFactoryId];
    }
    if (!fs.existsSync(kernel.registry.registryPath)) {
      return [];
    }
    return kernel.factories
      .list()
      .filter((f) => f.valid && f.enabled !== false)
      .map((f) => f.id);
  }

  function collectTraces(opts?: OptimizationScopeFilter): TraceDetail[] {
    const factoryIds = targetFactoryIds(opts?.factoryId);
    const details: TraceDetail[] = [];
    for (const fid of factoryIds) {
      try {
        const summaries = kernel.traces.list({
          factoryId: fid,
          ...(opts?.projectId ? { projectId: opts.projectId } : {}),
        });
        for (const s of summaries) {
          try {
            details.push(
              kernel.traces.get(s.runId, {
                factoryId: fid,
                ...(s.projectId ? { projectId: s.projectId } : {}),
              })
            );
          } catch {
            // Skip unreadable run traces
          }
        }
      } catch {
        if (opts?.factoryId) throw new Error(`Failed to collect traces for factory '${fid}'`);
      }
    }
    details.sort(
      (a, b) =>
        b.summary.startedAt.localeCompare(a.summary.startedAt) ||
        a.summary.runId.localeCompare(b.summary.runId)
    );
    if (opts?.limit !== undefined && opts.limit > 0) {
      return details.slice(0, opts.limit);
    }
    return details;
  }

  function collectRoleLedgerEntries(opts?: OptimizationScopeFilter): RoleLedgerProfilerEntry[] {
    const factoryIds = targetFactoryIds(opts?.factoryId);
    const entries: RoleLedgerProfilerEntry[] = [];
    for (const fid of factoryIds) {
      try {
        const summary = kernel.factories.get(fid);
        const rolesDir = path.join(summary.rootDir, "roles");
        if (!fs.existsSync(rolesDir)) continue;
        for (const ent of fs.readdirSync(rolesDir, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          const ledgerPath = path.join(rolesDir, ent.name, "ledger.jsonl");
          entries.push(...readRoleLedgerFile(ledgerPath, fid, ent.name, opts?.projectId));
        }
      } catch {
        // Ignore broken factory dir
      }
    }
    return entries;
  }

  function buildExperienceScopeContext(
    factoryId?: string,
    projectId?: string
  ): ExperienceScopeContext {
    if (!factoryId) {
      const defId = kernel.factories.getDefaultId();
      if (!defId) return { homeDir: kernel.homeDir };
      factoryId = defId;
    }
    try {
      const f = kernel.factories.get(factoryId);
      let projectRepo: string | undefined;
      let nativePreferred = false;
      if (projectId) {
        try {
          const p = kernel.projects.get(projectId, f.id);
          projectRepo = path.isAbsolute(p.config.target.repo)
            ? p.config.target.repo
            : path.resolve(f.rootDir, p.config.target.repo);
          nativePreferred = p.summary.integrationMode === "factory-native";
        } catch {
          // Project may have been removed or omitted
        }
      }
      return {
        homeDir: kernel.homeDir,
        factoryRoot: f.rootDir,
        factoryId: f.id,
        projectId,
        projectRepo,
        nativePreferred,
      };
    } catch {
      return { homeDir: kernel.homeDir, factoryId, projectId };
    }
  }

  function collectExistingMemoryAndAdrs(opts?: OptimizationScopeFilter): {
    memoryTexts: string[];
    adrs: AdrRecord[];
  } {
    const memoryTexts: string[] = [];
    const adrs: AdrRecord[] = [];
    const seenAdrKeys = new Set<string>();

    try {
      const globalSnap = kernel.scopes.get("global");
      if (globalSnap.memory.trim()) memoryTexts.push(globalSnap.memory);
    } catch {
      // ignore
    }

    const factoryIds = targetFactoryIds(opts?.factoryId);
    for (const fid of factoryIds) {
      try {
        const fSnap = kernel.scopes.get("factory", { factoryId: fid });
        if (fSnap.memory.trim()) memoryTexts.push(fSnap.memory);
      } catch {
        // ignore
      }

      const projectIds = opts?.projectId
        ? [opts.projectId]
        : kernel.projects.list(fid).map((p) => p.id);
      for (const pid of projectIds) {
        try {
          const pSnap = kernel.scopes.get("project", { factoryId: fid, id: pid });
          if (pSnap.memory.trim()) memoryTexts.push(pSnap.memory);
        } catch {
          // ignore
        }
        try {
          for (const adr of kernel.adrs.list({
            factoryId: fid,
            projectId: pid,
            includeInactive: false,
          })) {
            const key = `${adr.scope}:${adr.id}`;
            if (!seenAdrKeys.has(key)) {
              seenAdrKeys.add(key);
              adrs.push(adr);
            }
          }
        } catch {
          // ignore
        }
      }

      try {
        for (const adr of kernel.adrs.list({ factoryId: fid, includeInactive: false })) {
          const key = `${adr.scope}:${adr.id}`;
          if (!seenAdrKeys.has(key)) {
            seenAdrKeys.add(key);
            adrs.push(adr);
          }
        }
      } catch {
        // ignore
      }

      try {
        const summary = kernel.factories.get(fid);
        const rolesDir = path.join(summary.rootDir, "roles");
        if (fs.existsSync(rolesDir)) {
          for (const ent of fs.readdirSync(rolesDir, { withFileTypes: true })) {
            if (!ent.isDirectory()) continue;
            const memPath = path.join(rolesDir, ent.name, "memory.md");
            if (fs.existsSync(memPath)) {
              const txt = fs.readFileSync(memPath, "utf8");
              if (txt.trim()) memoryTexts.push(txt);
            }
          }
        }
      } catch {
        // ignore
      }
    }

    return { memoryTexts, adrs };
  }

  function readiness(opts: ReadinessServiceOptions = {}): DataReadinessReport {
    const records = opts.records ?? collectTraces(opts);
    return evaluateDataReadiness(records, {
      minSamplesPerBucket: opts.minSamplesPerBucket,
      minTotalValidSamples: opts.minTotalValidSamples,
      minCoverageRate: opts.minCoverageRate,
      requiredBuckets: opts.requiredBuckets,
      requireAllObservedBuckets: opts.requireAllObservedBuckets,
    });
  }

  function profiles(opts: ProfilesServiceOptions = {}): CapabilityProfilesSnapshot {
    const traces = collectTraces(opts);
    const roleLedgerEntries = collectRoleLedgerEntries(opts);
    return buildCapabilityProfiles(
      { traces, roleLedgerEntries },
      {
        homeDir: kernel.homeDir,
        filePath: opts.filePath,
        persist: opts.persist ?? true,
        excludeSynthetic: opts.excludeSynthetic,
        excludeIncomplete: opts.excludeIncomplete,
        now: opts.now,
      }
    );
  }

  function getProfiles(opts: ProfilesServiceOptions = {}): CapabilityProfilesSnapshot {
    if (!opts.refresh && !opts.factoryId && !opts.projectId && !opts.limit) {
      const cached = loadCapabilityProfiles({ homeDir: kernel.homeDir, filePath: opts.filePath });
      if (cached) return cached;
    }
    return profiles({ ...opts, persist: opts.persist ?? false });
  }

  function rankTargets(input: RankTargetsServiceInput): RankTargetsServiceResult {
    const role = input.role.trim();
    if (!role) {
      throw new Error("rankTargets requires a non-empty role.");
    }

    let targets: readonly ResolvedRoleTarget[] | undefined = input.targets;
    if (!targets) {
      const fid = input.factoryId ?? kernel.factories.getDefaultId();
      if (fid) {
        const cfg = kernel.factories.getConfig(fid);
        const roleDef = cfg.resolvedRoles.find((r) => r.role === role);
        targets = roleDef?.targets;
      }
    }
    if (!targets || targets.length === 0) {
      throw new Error(`No targets available for role '${role}'.`);
    }

    const storeState = getPolicyManager().getState();
    const policyRec = input.policyId
      ? getPolicyManager().getPolicy(input.policyId)
      : selectActiveOrShadowPolicy(storeState);

    if (input.policyId && !policyRec) {
      throw new Error(`Policy '${input.policyId}' is not registered.`);
    }

    const policyMode: RouterMode =
      input.mode ??
      (policyRec?.mode === "active"
        ? "active"
        : policyRec?.mode === "shadow"
          ? "shadow"
          : "disabled");

    const routingCfg = extractRoutingConfig(policyRec?.policy);
    const readinessReport = readiness({
      factoryId: input.factoryId,
      projectId: input.projectId,
      ...routingCfg.readinessOptions,
      ...input.readinessOptions,
    });

    const effectiveProfiles =
      loadCapabilityProfiles({ homeDir: kernel.homeDir }) ??
      buildCapabilityProfiles(
        {
          traces: collectTraces({ factoryId: input.factoryId, projectId: input.projectId }),
          roleLedgerEntries: collectRoleLedgerEntries({
            factoryId: input.factoryId,
            projectId: input.projectId,
          }),
        },
        { homeDir: kernel.homeDir, persist: false }
      );

    const poolSnapshot = kernel.pool.getSnapshot();
    const ranked = rankTargetsDynamically({
      targets,
      fallbackTargets: input.fallbackTargets,
      profiles: effectiveProfiles,
      poolSnapshot,
      weights: input.weights ?? routingCfg.weights,
      allowList: input.allowList ?? routingCfg.allowList,
      denyList: input.denyList ?? routingCfg.denyList,
      mode: policyMode,
      role,
      taskType: input.taskType ?? "default",
      readiness: readinessReport,
      nowMs: input.nowMs,
    });

    return {
      ...ranked,
      ...(policyRec ? { policyId: policyRec.policy.id } : {}),
      policyMode,
      readiness: readinessReport,
    };
  }

  async function evaluatePolicy(
    input: EvaluatePolicyServiceInput
  ): Promise<PolicyEvaluationReport> {
    let candidatePolicy = input.candidatePolicy;
    if (!candidatePolicy && input.policyId) {
      const existing = getPolicyManager().getPolicy(input.policyId);
      if (!existing) {
        throw new Error(`Policy '${input.policyId}' is not registered.`);
      }
      candidatePolicy = existing.policy;
    }
    if (!candidatePolicy) {
      throw new Error("Either candidatePolicy or a registered policyId is required.");
    }
    if (input.policyId && candidatePolicy.id !== input.policyId) {
      candidatePolicy = { ...candidatePolicy, id: input.policyId };
    }
    if (!candidatePolicy.id?.trim()) {
      throw new Error("candidatePolicy requires a non-empty id.");
    }

    const baselinePolicy: OptimizationPolicy = input.baselinePolicy ?? {
      id: "baseline",
      name: "Static Baseline",
    };

    let dataset: OfflineEvalDatasetItem[];
    if (input.dataset) {
      dataset = input.dataset;
    } else {
      const traces = collectTraces({
        factoryId: input.factoryId,
        projectId: input.projectId,
        limit: input.limit,
      });
      dataset = await Promise.all(
        traces.map(async (trace) => {
          try {
            const session = await kernel.sessions.get(
              trace.summary.runId,
              trace.summary.factoryId,
              { skipExtras: true }
            );
            return {
              trace,
              ...(session.state.decisions && session.state.decisions.length > 0
                ? { decisions: session.state.decisions }
                : {}),
            };
          } catch {
            return { trace };
          }
        })
      );
    }

    const report = await evaluatePolicyOffline({
      dataset,
      baselinePolicy,
      candidatePolicy,
      simulateRun: input.simulateRun,
    });

    const exists = Boolean(getPolicyManager().getPolicy(candidatePolicy.id));
    if (exists || input.register !== false) {
      if (!exists) {
        getPolicyManager().registerPolicy(candidatePolicy);
      }
      getPolicyManager().recordEvaluation(candidatePolicy.id, report);
    }

    return report;
  }

  function policies(): ManagedPolicyRecord[] {
    return getPolicyManager().listPolicies();
  }

  function policyState(): PolicyStoreFile {
    return getPolicyManager().getState();
  }

  function registerPolicy(policy: OptimizationPolicy): ManagedPolicyRecord {
    return getPolicyManager().registerPolicy(policy);
  }

  function setPolicyMode(
    policyId: string,
    mode: PolicyLifecycleMode,
    opts: SetPolicyModeServiceOptions = {}
  ): ManagedPolicyRecord {
    if (opts.policy) {
      getPolicyManager().registerPolicy({ ...opts.policy, id: policyId });
    }
    const existing = getPolicyManager().getPolicy(policyId);
    if (!existing) {
      throw new OptimizationGateError(`Policy '${policyId}' is not registered.`, 404);
    }

    const routingCfg = extractRoutingConfig(existing.policy);
    const readinessReport = readiness({
      factoryId: opts.factoryId,
      projectId: opts.projectId,
      ...routingCfg.readinessOptions,
      ...opts.readinessOptions,
    });

    if (mode === "active") {
      if (!readinessReport.ready) {
        throw new OptimizationGateError(
          `Cannot activate policy '${policyId}': cold-start data readiness gate is not satisfied (${readinessReport.reason})`,
          409
        );
      }
      if (opts.confirm !== true) {
        throw new OptimizationGateError(
          `Cannot activate policy '${policyId}': explicit maintenance confirmation (confirm: true) is required.`,
          400
        );
      }
    }

    const updated = getPolicyManager().setMode(policyId, mode, {
      readiness: readinessReport,
      confirm: opts.confirm,
    });
    kernel.eventBus.emit({
      factoryId: opts.factoryId ?? kernel.factories.getDefaultId() ?? "_global",
      type: "optimization.policy_changed",
      payload: {
        policyId: updated.policy.id,
        mode: updated.mode,
        readinessReady: readinessReport.ready,
      },
    });
    return updated;
  }

  function rollbackPolicy(policyId?: string): ManagedPolicyRecord {
    const updated = getPolicyManager().rollback(policyId);
    kernel.eventBus.emit({
      factoryId: kernel.factories.getDefaultId() ?? "_global",
      type: "optimization.policy_changed",
      payload: {
        policyId: updated.policy.id,
        mode: updated.mode,
        rolledBack: true,
      },
    });
    return updated;
  }

  function experiences(filter?: {
    status?: ExperienceStatus;
    kind?: ExperienceKind;
    factoryId?: string;
    projectId?: string;
    roleId?: string;
  }): ExperienceCandidate[] {
    return getExperienceStore().list(filter);
  }

  function extractExperiences(
    opts: ExtractExperiencesServiceOptions = {}
  ): ExperienceCandidate[] {
    const traces = opts.traces ?? collectTraces(opts);
    const { memoryTexts, adrs } = collectExistingMemoryAndAdrs(opts);
    const added = getExperienceStore().extractCandidates(traces, memoryTexts, adrs, {
      minSuccessRepeats: opts.minSuccessRepeats,
    });
    if (added.length > 0) {
      kernel.eventBus.emit({
        factoryId: opts.factoryId ?? kernel.factories.getDefaultId() ?? "_global",
        type: "optimization.experience_extracted",
        payload: {
          count: added.length,
          ids: added.map((c) => c.id),
        },
      });
    }
    return added;
  }

  function approveExperience(
    id: string,
    opts: ApproveExperienceServiceOptions = {}
  ): ExperienceCandidate {
    const candidate = getExperienceStore().get(id);
    if (!candidate) {
      throw new Error(`Experience candidate '${id}' not found.`);
    }
    const scopeCtx = buildExperienceScopeContext(
      opts.factoryId ?? candidate.factoryId,
      opts.projectId ?? candidate.projectId
    );
    const approved = getExperienceStore().approve(id, scopeCtx, opts);
    kernel.eventBus.emit({
      factoryId: candidate.factoryId || "_global",
      type: "optimization.experience_decided",
      payload: { id, status: approved.status, targetType: approved.targetType },
    });
    return approved;
  }

  function rejectExperience(id: string, reason?: string): ExperienceCandidate {
    const rejected = getExperienceStore().reject(id, reason);
    kernel.eventBus.emit({
      factoryId: rejected.factoryId || "_global",
      type: "optimization.experience_decided",
      payload: { id, status: rejected.status },
    });
    return rejected;
  }

  function rollbackExperience(id: string): ExperienceCandidate {
    const candidate = getExperienceStore().get(id);
    if (!candidate) {
      throw new Error(`Experience candidate '${id}' not found.`);
    }
    const scopeCtx = buildExperienceScopeContext(candidate.factoryId, candidate.projectId);
    const rolledBack = getExperienceStore().rollback(id, scopeCtx);
    kernel.eventBus.emit({
      factoryId: candidate.factoryId || "_global",
      type: "optimization.experience_decided",
      payload: { id, status: rolledBack.status },
    });
    return rolledBack;
  }

  async function calibrate(
    opts: CalibrateServiceOptions = {}
  ): Promise<DecisionCalibrationReport> {
    let runs: CalibrationRunRecord[];
    if (opts.runs) {
      runs = opts.runs;
    } else {
      const summaries = kernel.sessions.list({
        factoryId: opts.factoryId,
        projectId: opts.projectId,
        limit: opts.limit,
      });
      const loaded = await Promise.all(
        summaries.map(async (s): Promise<CalibrationRunRecord | null> => {
          try {
            const detail = await kernel.sessions.get(s.sessionId, s.factoryId, {
              skipExtras: true,
            });
            return {
              runId: s.sessionId,
              state: detail.state,
              receipt: detail.receipt ?? undefined,
              progress: detail.progress,
            };
          } catch {
            return null;
          }
        })
      );
      runs = loaded.filter((r): r is CalibrationRunRecord => r !== null);
    }

    const currentMinConfidence =
      opts.currentMinConfidence ??
      getPolicyManager().getActivePolicy()?.policy.minConfidence ??
      0.8;

    return calibrateDecisions({ runs, currentMinConfidence });
  }

  async function workflowAdvice(
    opts: WorkflowAdviceServiceOptions = {}
  ): Promise<WorkflowOptimizationReport> {
    const traces = opts.traces ?? collectTraces(opts);
    let pipeline = opts.pipeline;
    if (!pipeline && opts.pipelineId) {
      try {
        const fid = opts.factoryId ?? kernel.factories.getDefaultId();
        if (fid) {
          pipeline = kernel.pipelines.get(opts.pipelineId, fid).config;
        }
      } catch {
        pipeline = undefined;
      }
    }

    let storeTarget: { configDir: string; factoryId: string; projectId: string } | undefined;
    let checkOptions = opts.checkOptions;
    if (opts.saveDraft && opts.tree && opts.projectId) {
      const fid = opts.factoryId ?? kernel.factories.getDefaultId();
      if (fid) {
        const summary = kernel.factories.get(fid);
        storeTarget = {
          configDir: path.dirname(summary.configPath),
          factoryId: summary.id,
          projectId: opts.projectId,
        };
        if (!checkOptions) {
          const proj = kernel.projects.get(opts.projectId, summary.id);
          checkOptions = {
            projectId: opts.projectId,
            repo: proj.summary.repo,
            project: { ...proj.config, target: { ...proj.config.target, repo: proj.summary.repo } },
          };
        }
      }
    }

    return adviseWorkflowOptimizations({
      traces,
      bottleneckShareThreshold: opts.bottleneckShareThreshold,
      reworkAttemptThreshold: opts.reworkAttemptThreshold,
      topN: opts.topN,
      tree: opts.tree,
      checkOptions,
      pipeline,
      storeTarget,
    });
  }

  return {
    readiness,
    profiles,
    getProfiles,
    rankTargets,
    evaluatePolicy,
    policies,
    policyState,
    registerPolicy,
    setPolicyMode,
    rollbackPolicy,
    experiences,
    extractExperiences,
    approveExperience,
    rejectExperience,
    rollbackExperience,
    calibrate,
    workflowAdvice,
  };
}

export function formatRoutingDiagnosticsDigest(diff: DynamicRoutingResult["shadowDiff"]): string {
  return digest(diff);
}
