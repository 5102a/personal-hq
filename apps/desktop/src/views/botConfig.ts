import type {
  BotCapabilitiesDto,
  BotCatalogDto,
  BotHealthStatus,
  BotPipelineDto,
  BotProjectDto,
  BotProviderDto,
  BotRoleDto,
  BotRoleOverrideDto,
  BotTargetDto,
  BotWorkOrderSummaryDto,
} from "../ipc";
import { globalQueryKey, type DesktopQueryKey } from "../store/queryKeys";

/**
 * M2-03 read-only Bot configuration compiler and preview engine.
 *
 * Everything in this module is pure and in-memory: it never writes YAML/JSON,
 * never calls IPC and never logs. It mirrors Software Factory's monotonic
 * inheritance (`Factory < Pipeline < Project < WorkOrder`) closely enough to
 * preview a role and diff an in-memory draft, while being explicit about what
 * SF does not expose (WorkOrder detail, raw YAML, paths, credentials).
 */

export const INHERITANCE_LAYERS = ["factory", "pipeline", "project", "workOrder"] as const;
export type InheritanceLayer = (typeof INHERITANCE_LAYERS)[number];

export const VALID_REASONING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "auto",
] as const;

export const RISK_LEVELS = ["green", "yellow", "red"] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

const RISK_RANK: Readonly<Record<RiskLevel, number>> = {
  green: 0,
  yellow: 1,
  red: 2,
};

const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Query key for the factory-level Bot catalog (distinct per factory). */
export function botCatalogQueryKey(factoryId: string | null): DesktopQueryKey {
  return globalQueryKey("bot-catalog", { factoryId });
}

export interface BotConfigContext {
  readonly projectId: string | null;
  readonly pipelineId: string | null;
  readonly workOrderId: string | null;
}

export interface CompiledTarget {
  readonly provider: string | null;
  readonly model: string | null;
  readonly reasoningEffort: string | null;
}

export interface CompiledCapabilities {
  readonly toolsAllow: readonly string[] | null;
  readonly toolsDeny: readonly string[];
  readonly mcpAllow: readonly string[] | null;
  readonly mcpDeny: readonly string[];
  readonly skills: readonly string[];
  readonly readDirs: readonly string[] | null;
  readonly writeDirs: readonly string[] | null;
  readonly denyDirs: readonly string[];
}

export type TraceValue = string | readonly string[] | null;

export interface InheritanceTraceEntry {
  readonly field: string;
  readonly value: TraceValue;
  readonly source: string;
}

export interface CompiledRole {
  readonly roleName: string;
  readonly context: BotConfigContext;
  readonly roleDefaults: {
    readonly model: string | null;
    readonly reasoningEffort: string | null;
  };
  readonly targets: readonly CompiledTarget[];
  readonly primary: CompiledTarget | null;
  readonly fallbackChain: readonly CompiledTarget[];
  readonly effectiveModel: string | null;
  readonly effectiveEffort: string | null;
  readonly capabilities: CompiledCapabilities;
  readonly forbiddenPaths: readonly string[];
  readonly forbiddenPathSources: Readonly<Record<string, string>>;
  readonly allowedPaths: readonly string[] | null;
  readonly allowedPathSource: string;
  readonly riskLevel: string | null;
  readonly riskSource: string;
  readonly health: BotHealthStatus;
  readonly inheritanceChain: readonly string[];
  readonly trace: readonly InheritanceTraceEntry[];
  readonly gaps: readonly string[];
  readonly warnings: readonly string[];
}

export interface DraftTargetChange {
  readonly provider?: string | null;
  readonly model?: string | null;
  readonly reasoningEffort?: string | null;
}

export interface DraftCapabilitiesChange {
  readonly toolsAllow?: readonly string[] | null;
  readonly toolsDeny?: readonly string[];
  readonly mcpAllow?: readonly string[] | null;
  readonly mcpDeny?: readonly string[];
  readonly skills?: readonly string[];
  readonly readDirs?: readonly string[] | null;
  readonly writeDirs?: readonly string[] | null;
  readonly denyDirs?: readonly string[];
}

export interface DraftChanges {
  readonly primary?: DraftTargetChange;
  readonly fallback?: readonly DraftTargetChange[];
  readonly model?: string | null;
  readonly reasoningEffort?: string | null;
  readonly capabilities?: DraftCapabilitiesChange;
  readonly forbiddenPaths?: readonly string[];
  readonly allowedPaths?: readonly string[];
  readonly riskLevel?: string;
}

export interface BotConfigDraft {
  readonly roleName: string;
  readonly projectId?: string | null;
  readonly pipelineId?: string | null;
  readonly workOrderId?: string | null;
  readonly changes?: DraftChanges;
  readonly allowModelSwitch?: boolean;
  readonly reason?: string;
}

export interface BotConfigValidationIssue {
  readonly code: string;
  readonly severity: "error" | "warning";
  readonly path: string;
  readonly message: string;
}

export interface BotConfigDiffEntry {
  readonly path: string;
  readonly kind: "added" | "removed" | "changed";
  readonly before: TraceValue;
  readonly after: TraceValue;
  readonly source: string;
  readonly baselineSource: string | null;
}

export interface BotConfigAuditEvent {
  readonly type: "bot_config.preview";
  readonly actor: "desktop-renderer";
  readonly readOnly: true;
  readonly writesPerformed: false;
  readonly previewDigest: string;
  readonly factoryId: string;
  readonly roleName: string;
  readonly allowed: boolean;
  readonly errorCodes: readonly string[];
  readonly diffCount: number;
}

export interface BotConfigPreviewReceipt {
  readonly schemaVersion: 1;
  readonly kind: "bot_config_preview_receipt";
  readonly operation: "preview";
  readonly readOnly: true;
  readonly writesPerformed: false;
  readonly idempotent: true;
  readonly factoryId: string;
  readonly roleName: string;
  readonly context: BotConfigContext;
  readonly baselineDigest: string;
  readonly draftDigest: string;
  readonly previewDigest: string;
  readonly allowed: boolean;
  readonly errorCodes: readonly string[];
  readonly warningCodes: readonly string[];
  readonly diffCount: number;
  readonly modelSwitchAcknowledged: boolean;
  readonly auditEvent: BotConfigAuditEvent;
}

export interface BotConfigPreview {
  readonly baseline: CompiledRole | null;
  readonly proposed: CompiledRole | null;
  readonly diff: readonly BotConfigDiffEntry[];
  readonly errors: readonly BotConfigValidationIssue[];
  readonly warnings: readonly BotConfigValidationIssue[];
  readonly allowed: boolean;
  readonly receipt: BotConfigPreviewReceipt;
}

const CAPABILITY_FIELDS = [
  "toolsAllow",
  "toolsDeny",
  "mcpAllow",
  "mcpDeny",
  "skills",
  "readDirs",
  "writeDirs",
  "denyDirs",
] as const;

type CapabilityField = (typeof CAPABILITY_FIELDS)[number];
export type BotCapabilityFieldList = CapabilityField;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeList(values: readonly string[] | null | undefined): string[] {
  if (values === null || values === undefined) {
    return [];
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeNullableList(values: readonly string[] | null | undefined): string[] | null {
  if (values === null || values === undefined) {
    return null;
  }
  return normalizeList(values);
}

function sameStringList(
  left: readonly string[] | null | undefined,
  right: readonly string[] | null | undefined,
): boolean {
  const a = normalizeNullableList(left);
  const b = normalizeNullableList(right);
  if (a === null || b === null) {
    return a === b;
  }
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

interface CapabilityLayer {
  readonly source: string;
  readonly caps: BotCapabilitiesDto | null | undefined;
}

function mergeCapabilityLayers(layers: readonly CapabilityLayer[]): {
  readonly caps: CompiledCapabilities;
  readonly sources: Readonly<Record<CapabilityField, string>>;
} {
  const allowSource = (field: "toolsAllow" | "mcpAllow" | "readDirs" | "writeDirs"): {
    value: string[] | null;
    source: string;
  } => {
    let value: string[] | null = null;
    let source = "unknown";
    for (const layer of layers) {
      if (layer.caps === null || layer.caps === undefined) {
        continue;
      }
      const candidate = layer.caps[field];
      if (candidate !== null && candidate !== undefined) {
        value = normalizeList(candidate);
        source = layer.source;
      }
    }
    return { value, source };
  };

  const denySource = (field: "toolsDeny" | "mcpDeny" | "denyDirs"): {
    value: string[];
    source: string;
  } => {
    const merged: string[] = [];
    const seen = new Set<string>();
    const contributors: string[] = [];
    for (const layer of layers) {
      if (layer.caps === null || layer.caps === undefined) {
        continue;
      }
      const candidate = normalizeList(layer.caps[field]);
      if (candidate.length === 0) {
        continue;
      }
      contributors.push(layer.source);
      for (const item of candidate) {
        if (!seen.has(item)) {
          seen.add(item);
          merged.push(item);
        }
      }
    }
    return {
      value: merged,
      source: contributors.length === 0 ? "unknown" : `union(${contributors.join(",")})`,
    };
  };

  const toolsAllow = allowSource("toolsAllow");
  const mcpAllow = allowSource("mcpAllow");
  const readDirs = allowSource("readDirs");
  const writeDirs = allowSource("writeDirs");
  const toolsDeny = denySource("toolsDeny");
  const mcpDeny = denySource("mcpDeny");
  const denyDirs = denySource("denyDirs");

  const skills = new Map<string, string>();
  for (const layer of layers) {
    if (layer.caps === null || layer.caps === undefined) {
      continue;
    }
    for (const skill of normalizeList(layer.caps.skills)) {
      skills.set(skill, layer.source);
    }
  }
  const skillNames = [...skills.keys()];
  const skillSources = new Set(skills.values());
  const skillSource =
    skillNames.length === 0
      ? "unknown"
      : skillSources.size === 1
        ? [...skillSources][0] ?? "unknown"
        : `union(${[...skillSources].join(",")})`;

  return {
    caps: {
      toolsAllow: toolsAllow.value,
      toolsDeny: toolsDeny.value,
      mcpAllow: mcpAllow.value,
      mcpDeny: mcpDeny.value,
      skills: skillNames,
      readDirs: readDirs.value,
      writeDirs: writeDirs.value,
      denyDirs: denyDirs.value,
    },
    sources: {
      toolsAllow: toolsAllow.source,
      toolsDeny: toolsDeny.source,
      mcpAllow: mcpAllow.source,
      mcpDeny: mcpDeny.source,
      skills: skillSource,
      readDirs: readDirs.source,
      writeDirs: writeDirs.source,
      denyDirs: denyDirs.source,
    },
  };
}

function stageForRole(
  roleName: string,
  pipeline: BotPipelineDto | null,
): "planner" | "builder" | "reviewer" | null {
  if (pipeline?.roles !== null && pipeline?.roles !== undefined) {
    for (const stage of ["planner", "builder", "reviewer"] as const) {
      if (pipeline.roles[stage] === roleName) {
        return stage;
      }
    }
  }
  if (roleName === "planner" || roleName === "builder" || roleName === "reviewer") {
    return roleName;
  }
  return null;
}

interface ResolvedOverrideLookup {
  readonly override: BotRoleOverrideDto | null;
  readonly key: string | null;
}

function findRoleOverride(
  pipeline: BotPipelineDto | null,
  roleName: string,
  stage: "planner" | "builder" | "reviewer" | null,
): ResolvedOverrideLookup {
  if (pipeline?.roleOverrides === null || pipeline?.roleOverrides === undefined) {
    return { override: null, key: null };
  }
  const byRole = pipeline.roleOverrides[roleName];
  if (byRole !== undefined) {
    return { override: byRole, key: roleName };
  }
  if (stage !== null) {
    const byStage = pipeline.roleOverrides[stage];
    if (byStage !== undefined) {
      return { override: byStage, key: stage };
    }
  }
  return { override: null, key: null };
}

interface RawTargetEntry {
  readonly target: BotTargetDto | null;
  readonly origin: "factory" | "pipeline" | "draft";
}

interface ResolvedTargets {
  readonly targets: CompiledTarget[];
  readonly sources: readonly {
    readonly provider: string;
    readonly model: string;
    readonly reasoningEffort: string;
  }[];
}

function draftTargetToDto(target: DraftTargetChange): BotTargetDto {
  return {
    provider: target.provider ?? null,
    model: target.model ?? null,
    reasoningEffort: target.reasoningEffort ?? null,
  };
}

function resolveTargets(
  catalog: BotCatalogDto,
  role: BotRoleDto,
  pipeline: BotPipelineDto | null,
  overrideLookup: ResolvedOverrideLookup,
  draftTargets: {
    readonly primary?: DraftTargetChange;
    readonly fallback?: readonly DraftTargetChange[];
    readonly model?: string | null;
    readonly reasoningEffort?: string | null;
  } | null,
): ResolvedTargets {
  const override = overrideLookup.override;
  const pipelineSource = overrideLookup.key
    ? `pipeline:${pipeline?.id ?? "unknown"}:roleOverrides.${overrideLookup.key}`
    : `pipeline:${pipeline?.id ?? "unknown"}`;

  let primaryEntry: RawTargetEntry;
  if (draftTargets?.primary !== undefined) {
    primaryEntry = { target: draftTargetToDto(draftTargets.primary), origin: "draft" };
  } else if (override?.primary !== null && override?.primary !== undefined) {
    primaryEntry = { target: override.primary, origin: "pipeline" };
  } else {
    primaryEntry = { target: role.primary, origin: "factory" };
  }

  const fallbackEntries: RawTargetEntry[] = [];
  if (draftTargets?.fallback !== undefined) {
    for (const target of draftTargets.fallback) {
      fallbackEntries.push({ target: draftTargetToDto(target), origin: "draft" });
    }
  } else if (override?.fallback !== null && override?.fallback !== undefined) {
    for (const target of override.fallback) {
      fallbackEntries.push({ target, origin: "pipeline" });
    }
  } else {
    for (const target of role.fallback) {
      fallbackEntries.push({ target, origin: "factory" });
    }
  }

  const modelOverride =
    draftTargets?.model !== undefined ? draftTargets.model : (override?.model ?? null);
  const modelOverrideSource =
    draftTargets?.model !== undefined
      ? "draft"
      : override?.model !== null && override?.model !== undefined
        ? pipelineSource
        : "unknown";
  const effortOverride =
    draftTargets?.reasoningEffort !== undefined
      ? draftTargets.reasoningEffort
      : (override?.reasoningEffort ?? null);
  const effortOverrideSource =
    draftTargets?.reasoningEffort !== undefined
      ? "draft"
      : override?.reasoningEffort !== null && override?.reasoningEffort !== undefined
        ? pipelineSource
        : "unknown";

  const roleDefaultModel = modelOverride ?? role.model;
  const roleDefaultEffort = role.reasoningEffort;
  const scopedOverrideEffort = effortOverride ?? pipeline?.reasoningEffort ?? null;
  const scopedEffortSource =
    effortOverride !== null && effortOverride !== undefined
      ? effortOverrideSource
      : pipeline?.reasoningEffort !== null && pipeline?.reasoningEffort !== undefined
        ? `pipeline:${pipeline.id}:reasoningEffort`
        : "unknown";

  const providers = new Map<string, BotProviderDto>();
  for (const provider of catalog.providers) {
    providers.set(provider.id, provider);
  }

  const seen = new Set<string>();
  const targets: CompiledTarget[] = [];
  const sources: { provider: string; model: string; reasoningEffort: string }[] = [];

  for (const entry of [primaryEntry, ...fallbackEntries]) {
    const raw = entry.target;
    if (raw === null) {
      continue;
    }
    const provider = raw.provider?.trim() || null;
    const providerConfig = provider !== null ? providers.get(provider) : undefined;
    const rawModel = raw.model?.trim() || null;
    const rawEffort = raw.reasoningEffort?.trim() || null;

    const model = rawModel ?? roleDefaultModel ?? providerConfig?.model ?? null;
    const reasoningEffort =
      scopedOverrideEffort ?? rawEffort ?? roleDefaultEffort ?? providerConfig?.reasoningEffort ?? null;

    const providerSource =
      entry.origin === "draft"
        ? "draft"
        : entry.origin === "pipeline"
          ? pipelineSource
          : `factory:${catalog.factoryId}:roles.${role.name}`;

    const modelSource = rawModel
      ? providerSource
      : modelOverride !== null && modelOverride !== undefined
        ? modelOverrideSource
        : role.model !== null && role.model !== undefined
          ? `factory:${catalog.factoryId}:roles.${role.name}.model`
          : providerConfig?.model !== null && providerConfig?.model !== undefined
            ? `factory:providers.${provider ?? "unknown"}.model`
            : "unknown";

    const reasoningEffortSource = scopedOverrideEffort
      ? scopedEffortSource
      : rawEffort
        ? providerSource
        : role.reasoningEffort !== null && role.reasoningEffort !== undefined
          ? `factory:${catalog.factoryId}:roles.${role.name}.reasoningEffort`
          : providerConfig?.reasoningEffort !== null &&
              providerConfig?.reasoningEffort !== undefined
            ? `factory:providers.${provider ?? "unknown"}.reasoningEffort`
            : "unknown";

    const key = `${provider ?? ""}|${model ?? ""}|${reasoningEffort ?? ""}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    targets.push({ provider, model, reasoningEffort });
    sources.push({
      provider: providerSource,
      model: modelSource,
      reasoningEffort: reasoningEffortSource,
    });
  }

  return { targets, sources };
}

function roleHealth(
  targets: readonly CompiledTarget[],
  providers: readonly BotProviderDto[],
): BotHealthStatus {
  if (targets.length === 0) {
    return "unknown";
  }
  const map = new Map<string, BotHealthStatus>();
  for (const provider of providers) {
    map.set(provider.id, provider.health);
  }
  const statuses = targets.map((target) =>
    target.provider !== null ? (map.get(target.provider) ?? "unknown") : "unknown",
  );
  const primary = statuses[0] ?? "unknown";
  if (primary === "healthy") {
    return "healthy";
  }
  if (statuses.includes("healthy") || statuses.includes("degraded")) {
    return "degraded";
  }
  if (statuses.includes("offline")) {
    return "offline";
  }
  return "unknown";
}

function buildTargetTrace(
  prefix: string,
  target: CompiledTarget,
  sources: { provider: string; model: string; reasoningEffort: string },
): InheritanceTraceEntry[] {
  return [
    { field: `${prefix}.provider`, value: target.provider, source: sources.provider },
    { field: `${prefix}.model`, value: target.model, source: sources.model },
    {
      field: `${prefix}.reasoningEffort`,
      value: target.reasoningEffort,
      source: sources.reasoningEffort,
    },
  ];
}

export function compileBotRole(
  catalog: BotCatalogDto,
  options: {
    readonly roleName: string;
    readonly projectId?: string | null;
    readonly pipelineId?: string | null;
    readonly workOrderId?: string | null;
  },
): CompiledRole | null {
  const role = catalog.roles.find((entry) => entry.name === options.roleName);
  if (role === undefined) {
    return null;
  }
  const projectId = options.projectId ?? null;
  const pipelineId = options.pipelineId ?? null;
  const workOrderId = options.workOrderId ?? null;
  const project: BotProjectDto | null =
    projectId !== null ? (catalog.projects.find((entry) => entry.id === projectId) ?? null) : null;
  const pipeline: BotPipelineDto | null =
    pipelineId !== null
      ? (catalog.pipelines.find((entry) => entry.id === pipelineId) ?? null)
      : null;
  const workOrder: BotWorkOrderSummaryDto | null =
    workOrderId !== null
      ? (catalog.workOrders.find((entry) => entry.id === workOrderId) ?? null)
      : null;

  const stage = stageForRole(role.name, pipeline);
  const overrideLookup = findRoleOverride(pipeline, role.name, stage);
  const pipelineSource = overrideLookup.key
    ? `pipeline:${pipeline?.id ?? "unknown"}:roleOverrides.${overrideLookup.key}`
    : `pipeline:${pipeline?.id ?? "unknown"}`;

  const layers: CapabilityLayer[] = [
    { source: `factory:${catalog.factoryId}:roles.${role.name}`, caps: role.capabilities },
    { source: pipelineSource, caps: overrideLookup.override?.capabilities ?? null },
    {
      source: `project:${project?.id ?? "unknown"}:defaults.capabilities`,
      caps: stage !== null ? (project?.capabilities ?? null) : null,
    },
  ];
  const mergedCaps = mergeCapabilityLayers(layers);

  const resolved = resolveTargets(catalog, role, pipeline, overrideLookup, null);
  const primary = resolved.targets[0] ?? null;
  const fallbackChain = resolved.targets.slice(1);

  const forbiddenPaths = normalizeList(project?.forbiddenPaths ?? null);
  const forbiddenPathSource =
    project !== null ? `project:${project.id}:defaults.scope.forbiddenPaths` : "unknown";
  const forbiddenPathSources: Record<string, string> = {};
  for (const path of forbiddenPaths) {
    forbiddenPathSources[path] = forbiddenPathSource;
  }

  const allowedPaths = normalizeNullableList(project?.allowedPaths ?? null);
  const allowedPathSource =
    project !== null ? `project:${project.id}:defaults.scope.allowedPaths` : "unknown";

  const riskLevel = workOrder?.riskLevel ?? project?.riskLevel ?? null;
  const riskSource =
    workOrder?.riskLevel !== null && workOrder?.riskLevel !== undefined
      ? `workOrder:${workOrder.id}:summary.riskLevel`
      : project?.riskLevel !== null && project?.riskLevel !== undefined
        ? `project:${project.id}:defaults.riskLevel`
        : "unknown";

  const trace: InheritanceTraceEntry[] = [];
  if (primary !== null) {
    const primarySources = resolved.sources[0];
    if (primarySources !== undefined) {
      trace.push(...buildTargetTrace("primary", primary, primarySources));
    }
  } else {
    trace.push(
      { field: "primary.provider", value: null, source: "unknown" },
      { field: "primary.model", value: null, source: "unknown" },
      { field: "primary.reasoningEffort", value: null, source: "unknown" },
    );
  }
  fallbackChain.forEach((target, index) => {
    const targetSources = resolved.sources[index + 1];
    if (targetSources !== undefined) {
      trace.push(...buildTargetTrace(`fallback[${index}]`, target, targetSources));
    }
  });
  for (const field of CAPABILITY_FIELDS) {
    trace.push({
      field: `capabilities.${field}`,
      value: mergedCaps.caps[field],
      source: mergedCaps.sources[field],
    });
  }
  trace.push({
    field: "forbiddenPaths",
    value: forbiddenPaths,
    source: forbiddenPathSource,
  });
  trace.push({ field: "allowedPaths", value: allowedPaths, source: allowedPathSource });
  trace.push({ field: "riskLevel", value: riskLevel, source: riskSource });

  const inheritanceChain: string[] = [`factory:${catalog.factoryId}:roles.${role.name}`];
  if (pipeline !== null) {
    inheritanceChain.push(
      overrideLookup.key
        ? `pipeline:${pipeline.id}:roleOverrides.${overrideLookup.key}`
        : `pipeline:${pipeline.id}`,
    );
    if (pipeline.reasoningEffort !== null && pipeline.reasoningEffort !== undefined) {
      inheritanceChain.push(
        `pipeline:${pipeline.id}:reasoningEffort=${pipeline.reasoningEffort}`,
      );
    }
  }
  if (project !== null) {
    inheritanceChain.push(
      stage !== null
        ? `project:${project.id}:defaults (capabilities applied via stage ${stage})`
        : `project:${project.id}:defaults (capabilities not applied: role is not mapped to a stage)`,
    );
  }
  if (workOrder !== null) {
    inheritanceChain.push(`workOrder:${workOrder.id}:summary-only (detail unavailable)`);
  }

  const gaps = new Set<string>(catalog.gaps);
  if (project === null) {
    gaps.add("project-not-selected");
  }
  if (pipeline === null) {
    gaps.add("pipeline-not-selected");
  }
  if (workOrder !== null) {
    gaps.add("work-order-detail-unavailable");
    gaps.add("work-order-scope-unavailable");
    gaps.add("work-order-role-overrides-unavailable");
  }
  if (project !== null && stage === null && project.capabilities !== null) {
    gaps.add("project-capabilities-not-applied");
  }

  const warnings = new Set<string>();
  const effectiveEffort = primary?.reasoningEffort ?? null;
  if (effectiveEffort === "auto") {
    warnings.add("auto effort is resolved at runtime from risk level, stage and round");
  }
  if (workOrder !== null) {
    warnings.add("WorkOrder detail is unavailable; inherited restrictions may be under-validated");
  }

  return {
    roleName: role.name,
    context: { projectId, pipelineId, workOrderId },
    roleDefaults: { model: role.model, reasoningEffort: role.reasoningEffort },
    targets: resolved.targets,
    primary,
    fallbackChain,
    effectiveModel: primary?.model ?? null,
    effectiveEffort,
    capabilities: mergedCaps.caps,
    forbiddenPaths,
    forbiddenPathSources,
    allowedPaths,
    allowedPathSource,
    riskLevel,
    riskSource,
    health: roleHealth(resolved.targets, catalog.providers),
    inheritanceChain,
    trace,
    gaps: [...gaps],
    warnings: [...warnings],
  };
}

/* -------------------------------------------------------------------------- */
/* Draft validation, proposed compile, diff and deterministic preview receipt  */
/* -------------------------------------------------------------------------- */

function isCredentialLikeKey(key: string): boolean {
  const norm = key.toLowerCase().replace(/[_-]/g, "");
  return [
    "apikey",
    "token",
    "secret",
    "password",
    "passwd",
    "credential",
    "auth",
    "privatekey",
    "bearer",
    "header",
    "env",
    "command",
    "args",
    "baseurl",
  ].some((token) => norm.includes(token));
}

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{8,}\b/,
  /\bghp_[A-Za-z0-9]{8,}\b/,
  /\bAIza[0-9A-Za-z_-]{10,}\b/,
  /\bAKIA[0-9A-Z]{8,}\b/,
  /\bBearer\s+\S+/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(api[_-]?key|token|secret|password|passwd)\s*[:=]\s*\S+/i,
];

function containsSecretValue(value: string): boolean {
  return SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value));
}

function keyForPath(key: string): string {
  return containsSecretValue(key) ? "[redacted]" : key;
}

/** Only whitelist-valid, non-secret identifiers may be echoed in receipts/audit events. */
function identifierForReceipt(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || containsSecretValue(trimmed)) {
    return null;
  }
  return IDENTIFIER_PATTERN.test(trimmed) ? trimmed : null;
}

function scanDraftSecrets(
  value: unknown,
  path: string,
  issues: BotConfigValidationIssue[],
  seenPaths: Set<string>,
): void {
  if (typeof value === "string") {
    if (containsSecretValue(value) && !seenPaths.has(path)) {
      seenPaths.add(path);
      issues.push({
        code: "CREDENTIAL_VALUE_FORBIDDEN",
        severity: "error",
        path,
        message: "草稿包含疑似凭据/令牌值；已阻断且不会回显该值。",
      });
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => scanDraftSecrets(item, `${path}[${index}]`, issues, seenPaths));
    return;
  }
  if (!isRecord(value)) {
    return;
  }
  for (const [key, nested] of Object.entries(value)) {
    const safeKey = keyForPath(key);
    const nestedPath = path.length === 0 ? safeKey : `${path}.${safeKey}`;
    if (containsSecretValue(key)) {
      if (!seenPaths.has(nestedPath)) {
        seenPaths.add(nestedPath);
        issues.push({
          code: "CREDENTIAL_VALUE_FORBIDDEN",
          severity: "error",
          path: nestedPath,
          message: "草稿包含疑似凭据/令牌值；已阻断且不会回显该值。",
        });
      }
      continue;
    }
    if (isCredentialLikeKey(key) && !seenPaths.has(nestedPath)) {
      seenPaths.add(nestedPath);
      issues.push({
        code: "CREDENTIAL_FIELD_FORBIDDEN",
        severity: "error",
        path: nestedPath,
        message: "凭据/认证类字段禁止进入 Bot 配置草稿；草稿只接受声明式角色配置。",
      });
      continue;
    }
    scanDraftSecrets(nested, nestedPath, issues, seenPaths);
  }
}

const TOP_LEVEL_KEYS = new Set([
  "roleName",
  "projectId",
  "pipelineId",
  "workOrderId",
  "changes",
  "allowModelSwitch",
  "reason",
]);
const CHANGE_KEYS = new Set([
  "primary",
  "fallback",
  "model",
  "reasoningEffort",
  "capabilities",
  "forbiddenPaths",
  "allowedPaths",
  "riskLevel",
]);
const TARGET_KEYS = new Set(["provider", "model", "reasoningEffort"]);
const CAPABILITY_KEYS = new Set<string>(CAPABILITY_FIELDS);

function isValidEffort(value: string): boolean {
  return (VALID_REASONING_EFFORTS as readonly string[]).includes(value);
}

function isValidRiskLevel(value: string): value is RiskLevel {
  return (RISK_LEVELS as readonly string[]).includes(value);
}

function validateDraftStructure(
  draft: unknown,
  issues: BotConfigValidationIssue[],
): BotConfigDraft | null {
  if (!isRecord(draft)) {
    issues.push({
      code: "INVALID_DRAFT",
      severity: "error",
      path: "draft",
      message: "草稿必须是对象。",
    });
    return null;
  }

  const seenSecretPaths = new Set<string>();
  scanDraftSecrets(draft, "", issues, seenSecretPaths);

  const addIssue = (code: string, path: string, message: string): void => {
    issues.push({ code, severity: "error", path, message });
  };

  for (const key of Object.keys(draft)) {
    if (!TOP_LEVEL_KEYS.has(key) && !isCredentialLikeKey(key) && !containsSecretValue(key)) {
      addIssue("UNSUPPORTED_FIELD", keyForPath(key), "草稿包含不支持的字段。");
    }
  }

  const roleName = draft["roleName"];
  if (typeof roleName !== "string" || roleName.trim().length === 0) {
    addIssue("INVALID_DRAFT", "roleName", "roleName 必须是非空字符串。");
  }

  for (const contextKey of ["projectId", "pipelineId", "workOrderId"] as const) {
    const value = draft[contextKey];
    if (value !== undefined && value !== null && typeof value !== "string") {
      addIssue("INVALID_DRAFT", contextKey, `${contextKey} 必须是字符串或 null。`);
    }
  }
  if (draft["allowModelSwitch"] !== undefined && typeof draft["allowModelSwitch"] !== "boolean") {
    addIssue("INVALID_DRAFT", "allowModelSwitch", "allowModelSwitch 必须是布尔值。");
  }
  if (draft["reason"] !== undefined && typeof draft["reason"] !== "string") {
    addIssue("INVALID_DRAFT", "reason", "reason 必须是字符串。");
  }

  const changesRaw = draft["changes"];
  if (changesRaw === undefined) {
    return draft as unknown as BotConfigDraft;
  }
  if (!isRecord(changesRaw)) {
    addIssue("INVALID_DRAFT", "changes", "changes 必须是对象。");
    return null;
  }

  for (const key of Object.keys(changesRaw)) {
    if (!CHANGE_KEYS.has(key) && !isCredentialLikeKey(key) && !containsSecretValue(key)) {
      addIssue("UNSUPPORTED_FIELD", `changes.${keyForPath(key)}`, "草稿包含不支持的变更字段。");
    }
  }

  const validateTarget = (
    value: unknown,
    path: string,
    requireProvider: boolean,
  ): void => {
    if (!isRecord(value)) {
      addIssue("INVALID_TARGET", path, "目标必须是对象。");
      return;
    }
    for (const key of Object.keys(value)) {
      if (!TARGET_KEYS.has(key) && !isCredentialLikeKey(key) && !containsSecretValue(key)) {
        addIssue("UNSUPPORTED_FIELD", `${path}.${keyForPath(key)}`, "目标包含不支持的字段。");
      }
    }
    const provider = value["provider"];
    if (requireProvider) {
      if (typeof provider !== "string" || provider.trim().length === 0) {
        addIssue("INVALID_PROVIDER", `${path}.provider`, "目标必须指定非空 provider。");
      }
    } else if (provider !== undefined && provider !== null && typeof provider !== "string") {
      addIssue("INVALID_PROVIDER", `${path}.provider`, "provider 必须是字符串或 null。");
    }
    const model = value["model"];
    if (model !== undefined && model !== null) {
      if (typeof model !== "string") {
        addIssue("INVALID_MODEL", `${path}.model`, "model 必须是字符串或 null。");
      } else if (model.trim().length > 0 && !MODEL_PATTERN.test(model.trim())) {
        addIssue("INVALID_MODEL", `${path}.model`, "model 形态非法。");
      }
    }
    const effort = value["reasoningEffort"];
    if (effort !== undefined && effort !== null) {
      if (typeof effort !== "string") {
        addIssue("INVALID_REASONING_EFFORT", `${path}.reasoningEffort`, "effort 必须是字符串或 null。");
      } else if (!isValidEffort(effort.trim())) {
        addIssue(
          "INVALID_REASONING_EFFORT",
          `${path}.reasoningEffort`,
          "reasoningEffort 不在允许集合内（none|minimal|low|medium|high|xhigh|max|auto）。",
        );
      }
    }
  };

  if (changesRaw["primary"] !== undefined) {
    validateTarget(changesRaw["primary"], "changes.primary", true);
  }
  const fallback = changesRaw["fallback"];
  if (fallback !== undefined) {
    if (!Array.isArray(fallback)) {
      addIssue("INVALID_FALLBACK_CHAIN", "changes.fallback", "fallback 必须是数组。");
    } else {
      const keys = new Set<string>();
      fallback.forEach((item, index) => {
        validateTarget(item, `changes.fallback[${index}]`, true);
        if (isRecord(item)) {
          const key = `${String(item["provider"] ?? "")}|${String(item["model"] ?? "")}|${String(item["reasoningEffort"] ?? "")}`;
          if (keys.has(key)) {
            addIssue(
              "INVALID_FALLBACK_CHAIN",
              `changes.fallback[${index}]`,
              "fallback 链包含重复目标。",
            );
          }
          keys.add(key);
        }
      });
    }
  }
  const model = changesRaw["model"];
  if (model !== undefined && model !== null) {
    if (typeof model !== "string") {
      addIssue("INVALID_MODEL", "changes.model", "model 必须是字符串或 null。");
    } else if (model.trim().length > 0 && !MODEL_PATTERN.test(model.trim())) {
      addIssue("INVALID_MODEL", "changes.model", "model 形态非法。");
    }
  }
  const effort = changesRaw["reasoningEffort"];
  if (effort !== undefined && effort !== null) {
    if (typeof effort !== "string") {
      addIssue(
        "INVALID_REASONING_EFFORT",
        "changes.reasoningEffort",
        "reasoningEffort 必须是字符串或 null。",
      );
    } else if (!isValidEffort(effort.trim())) {
      addIssue(
        "INVALID_REASONING_EFFORT",
        "changes.reasoningEffort",
        "reasoningEffort 不在允许集合内（none|minimal|low|medium|high|xhigh|max|auto）。",
      );
    }
  }

  const capabilities = changesRaw["capabilities"];
  if (capabilities !== undefined) {
    if (!isRecord(capabilities)) {
      addIssue("INVALID_CAPABILITY_LIST", "changes.capabilities", "capabilities 必须是对象。");
    } else {
      for (const [key, value] of Object.entries(capabilities)) {
        if (!CAPABILITY_KEYS.has(key) && !isCredentialLikeKey(key)) {
          if (!containsSecretValue(key)) {
            addIssue(
              "UNSUPPORTED_FIELD",
              `changes.capabilities.${keyForPath(key)}`,
              "权限对象包含不支持的字段。",
            );
          }
          continue;
        }
        if (!CAPABILITY_KEYS.has(key)) {
          continue;
        }
        const nullable = key === "toolsAllow" || key === "mcpAllow" || key === "readDirs" || key === "writeDirs";
        if (value === null && nullable) {
          continue;
        }
        if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
          addIssue(
            "INVALID_CAPABILITY_LIST",
            `changes.capabilities.${key}`,
            "权限列表必须是字符串数组。",
          );
        }
      }
    }
  }

  for (const listKey of ["forbiddenPaths", "allowedPaths"] as const) {
    const value = changesRaw[listKey];
    if (value !== undefined) {
      if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
        addIssue(
          "INVALID_PATH_LIST",
          `changes.${listKey}`,
          `${listKey} 必须是字符串数组。`,
        );
      }
    }
  }

  const riskLevel = changesRaw["riskLevel"];
  if (riskLevel !== undefined) {
    if (typeof riskLevel !== "string" || !isValidRiskLevel(riskLevel.trim())) {
      addIssue(
        "INVALID_RISK_LEVEL",
        "changes.riskLevel",
        "riskLevel 只能是 green / yellow / red。",
      );
    }
  }

  return draft as unknown as BotConfigDraft;
}

function traceSourceOf(compiled: CompiledRole, field: string): string {
  const entry = compiled.trace.find((item) => item.field === field);
  return entry?.source ?? "unknown";
}

function targetsChanged(
  baseline: CompiledRole,
  proposed: CompiledRole,
): boolean {
  const signature = (targets: readonly CompiledTarget[]): string =>
    targets
      .map((target) => `${target.provider ?? ""}|${target.model ?? ""}|${target.reasoningEffort ?? ""}`)
      .join("\n");
  return signature(baseline.targets) !== signature(proposed.targets);
}

function applyDraftCapabilities(
  baseline: CompiledCapabilities,
  change: DraftCapabilitiesChange | undefined,
): CompiledCapabilities {
  if (change === undefined) {
    return baseline;
  }
  const pickNullable = (
    current: readonly string[] | null,
    next: readonly string[] | null | undefined,
  ): readonly string[] | null =>
    next === undefined ? current : next === null ? null : normalizeList(next);
  const pickList = (
    current: readonly string[],
    next: readonly string[] | undefined,
  ): readonly string[] => (next === undefined ? current : normalizeList(next));
  return {
    toolsAllow: pickNullable(baseline.toolsAllow, change.toolsAllow),
    toolsDeny: pickList(baseline.toolsDeny, change.toolsDeny),
    mcpAllow: pickNullable(baseline.mcpAllow, change.mcpAllow),
    mcpDeny: pickList(baseline.mcpDeny, change.mcpDeny),
    skills: pickList(baseline.skills, change.skills),
    readDirs: pickNullable(baseline.readDirs, change.readDirs),
    writeDirs: pickNullable(baseline.writeDirs, change.writeDirs),
    denyDirs: pickList(baseline.denyDirs, change.denyDirs),
  };
}

function buildProposed(
  catalog: BotCatalogDto,
  baseline: CompiledRole,
  draft: BotConfigDraft,
): CompiledRole {
  const role = catalog.roles.find((entry) => entry.name === draft.roleName);
  if (role === undefined) {
    return baseline;
  }
  const pipeline =
    baseline.context.pipelineId !== null
      ? (catalog.pipelines.find((entry) => entry.id === baseline.context.pipelineId) ?? null)
      : null;
  const stage = stageForRole(role.name, pipeline);
  const overrideLookup = findRoleOverride(pipeline, role.name, stage);
  const changes = draft.changes;

  const draftTargets =
    changes !== undefined &&
    (changes.primary !== undefined ||
      changes.fallback !== undefined ||
      changes.model !== undefined ||
      changes.reasoningEffort !== undefined)
      ? {
          ...(changes.primary !== undefined ? { primary: changes.primary } : {}),
          ...(changes.fallback !== undefined ? { fallback: changes.fallback } : {}),
          ...(changes.model !== undefined ? { model: changes.model } : {}),
          ...(changes.reasoningEffort !== undefined
            ? { reasoningEffort: changes.reasoningEffort }
            : {}),
        }
      : null;

  const resolved = resolveTargets(catalog, role, pipeline, overrideLookup, draftTargets);
  const primary = resolved.targets[0] ?? null;
  const fallbackChain = resolved.targets.slice(1);

  const capabilities = applyDraftCapabilities(baseline.capabilities, changes?.capabilities);
  const forbiddenPaths =
    changes?.forbiddenPaths !== undefined
      ? normalizeList(changes.forbiddenPaths)
      : baseline.forbiddenPaths;
  const forbiddenPathSources: Record<string, string> = {};
  for (const path of forbiddenPaths) {
    forbiddenPathSources[path] = baseline.forbiddenPathSources[path] ?? "draft";
  }
  const allowedPaths =
    changes?.allowedPaths !== undefined
      ? normalizeList(changes.allowedPaths)
      : baseline.allowedPaths;
  const allowedPathSource =
    changes?.allowedPaths !== undefined ? "draft" : baseline.allowedPathSource;
  const riskLevel =
    changes?.riskLevel !== undefined ? changes.riskLevel.trim() : baseline.riskLevel;
  const riskSource = changes?.riskLevel !== undefined ? "draft" : baseline.riskSource;

  const baselineTrace = new Map<string, string>();
  for (const entry of baseline.trace) {
    baselineTrace.set(entry.field, entry.source);
  }
  const baselineValues = new Map<string, TraceValue>();
  for (const entry of baseline.trace) {
    baselineValues.set(entry.field, entry.value);
  }

  const trace: InheritanceTraceEntry[] = [];
  const pushTargetTrace = (
    prefix: string,
    target: CompiledTarget,
    sources: { provider: string; model: string; reasoningEffort: string },
  ): void => {
    const fields: readonly (readonly [string, TraceValue, string])[] = [
      [`${prefix}.provider`, target.provider, sources.provider],
      [`${prefix}.model`, target.model, sources.model],
      [`${prefix}.reasoningEffort`, target.reasoningEffort, sources.reasoningEffort],
    ];
    for (const [field, value, fallbackSource] of fields) {
      const before = baselineValues.get(field);
      const unchanged = before === value;
      trace.push({
        field,
        value,
        source: unchanged ? (baselineTrace.get(field) ?? fallbackSource) : "draft",
      });
    }
  };

  if (primary !== null) {
    const primarySources = resolved.sources[0];
    if (primarySources !== undefined) {
      pushTargetTrace("primary", primary, primarySources);
    }
  } else {
    trace.push(
      { field: "primary.provider", value: null, source: "unknown" },
      { field: "primary.model", value: null, source: "unknown" },
      { field: "primary.reasoningEffort", value: null, source: "unknown" },
    );
  }
  fallbackChain.forEach((target, index) => {
    const targetSources = resolved.sources[index + 1];
    if (targetSources !== undefined) {
      pushTargetTrace(`fallback[${index}]`, target, targetSources);
    }
  });
  for (const field of CAPABILITY_FIELDS) {
    const value = capabilities[field];
    const before = baseline.capabilities[field];
    const unchanged = sameStringList(before, value);
    trace.push({
      field: `capabilities.${field}`,
      value,
      source: unchanged
        ? (baselineTrace.get(`capabilities.${field}`) ?? "unknown")
        : "draft",
    });
  }
  trace.push({
    field: "forbiddenPaths",
    value: forbiddenPaths,
    source: sameStringList(baseline.forbiddenPaths, forbiddenPaths)
      ? (baselineTrace.get("forbiddenPaths") ?? "unknown")
      : "draft",
  });
  trace.push({
    field: "allowedPaths",
    value: allowedPaths,
    source: sameStringList(baseline.allowedPaths, allowedPaths)
      ? (baselineTrace.get("allowedPaths") ?? baseline.allowedPathSource)
      : "draft",
  });
  trace.push({
    field: "riskLevel",
    value: riskLevel,
    source: baseline.riskLevel === riskLevel ? (baselineTrace.get("riskLevel") ?? baseline.riskSource) : "draft",
  });

  const hasDraftChanges = changes !== undefined && Object.keys(changes).length > 0;
  const inheritanceChain = hasDraftChanges
    ? [...baseline.inheritanceChain, "draft:in-memory (read-only, not persisted)"]
    : baseline.inheritanceChain;

  const warnings = new Set(baseline.warnings);
  const effectiveEffort = primary?.reasoningEffort ?? null;
  if (effectiveEffort === "auto") {
    warnings.add("auto effort is resolved at runtime from risk level, stage and round");
  }

  return {
    roleName: role.name,
    context: baseline.context,
    roleDefaults: baseline.roleDefaults,
    targets: resolved.targets,
    primary,
    fallbackChain,
    effectiveModel: primary?.model ?? null,
    effectiveEffort,
    capabilities,
    forbiddenPaths,
    forbiddenPathSources,
    allowedPaths,
    allowedPathSource,
    riskLevel,
    riskSource,
    health: roleHealth(resolved.targets, catalog.providers),
    inheritanceChain,
    trace,
    gaps: baseline.gaps,
    warnings: [...warnings],
  };
}

function validateMonotonicity(
  baseline: CompiledRole,
  proposed: CompiledRole,
  draft: BotConfigDraft,
  issues: BotConfigValidationIssue[],
): void {
  const addError = (code: string, path: string, message: string): void => {
    issues.push({ code, severity: "error", path, message });
  };

  const proposedForbidden = new Set(proposed.forbiddenPaths);
  const removedForbidden = baseline.forbiddenPaths.filter(
    (path) => !proposedForbidden.has(path),
  );
  if (removedForbidden.length > 0) {
    addError(
      "FORBIDDEN_PATHS_WIDENED",
      "changes.forbiddenPaths",
      "禁止移除继承基线中的 forbiddenPaths。",
    );
  }

  const changes = draft.changes;
  if (changes?.capabilities !== undefined) {
    const capChange = changes.capabilities;
    for (const field of ["toolsDeny", "mcpDeny", "denyDirs"] as const) {
      if (capChange[field] === undefined) {
        continue;
      }
      const next = new Set(proposed.capabilities[field]);
      const removed = baseline.capabilities[field].filter((item) => !next.has(item));
      if (removed.length > 0) {
        addError(
          "PERMISSION_BOUNDARY_WIDENED",
          `changes.capabilities.${field}`,
          `禁止移除继承基线中的 ${field}。`,
        );
      }
    }
    for (const field of ["toolsAllow", "mcpAllow", "readDirs", "writeDirs"] as const) {
      if (capChange[field] === undefined) {
        continue;
      }
      const baselineList = baseline.capabilities[field];
      const proposedList = proposed.capabilities[field];
      if (baselineList === null) {
        if (proposedList !== null && proposedList.length > 0) {
          addError(
            "PERMISSION_BOUNDARY_WIDENED",
            `changes.capabilities.${field}`,
            `继承基线未声明 ${field}（unknown），草稿不允许新增条目。`,
          );
        }
        continue;
      }
      if (baselineList.length > 0 && (proposedList === null || proposedList.length === 0)) {
        addError(
          "PERMISSION_BOUNDARY_WIDENED",
          `changes.capabilities.${field}`,
          `禁止清空或置空继承基线中的 ${field} 允许列表。`,
        );
        continue;
      }
      const baselineSet = new Set(baselineList);
      const extras = (proposedList ?? []).filter((item) => !baselineSet.has(item));
      if (extras.length > 0) {
        addError(
          "PERMISSION_BOUNDARY_WIDENED",
          `changes.capabilities.${field}`,
          `禁止在 ${field} 中新增继承基线之外的条目。`,
        );
      }
    }
    if (capChange.skills !== undefined) {
      const baselineSet = new Set(baseline.capabilities.skills);
      const extras = proposed.capabilities.skills.filter((item) => !baselineSet.has(item));
      if (extras.length > 0) {
        addError(
          "PERMISSION_BOUNDARY_WIDENED",
          "changes.capabilities.skills",
          "禁止新增继承基线之外的 skills。",
        );
      }
    }
  }

  if (changes?.allowedPaths !== undefined) {
    const baselineList = baseline.allowedPaths;
    const proposedList = proposed.allowedPaths ?? [];
    if (baselineList === null) {
      if (proposedList.length > 0) {
        addError(
          "ALLOWED_PATHS_WIDENED",
          "changes.allowedPaths",
          "继承基线未声明 allowedPaths（unknown），草稿不允许新增条目。",
        );
      }
    } else {
      const baselineSet = new Set(baselineList);
      const extras = proposedList.filter((item) => !baselineSet.has(item));
      if (extras.length > 0) {
        addError(
          "ALLOWED_PATHS_WIDENED",
          "changes.allowedPaths",
          "禁止新增继承基线之外的 allowedPaths。",
        );
      }
    }
  }

  if (changes?.riskLevel !== undefined) {
    const proposedRisk = proposed.riskLevel ?? "";
    const baselineRisk = baseline.riskLevel;
    if (isValidRiskLevel(proposedRisk)) {
      if (baselineRisk === null || !isValidRiskLevel(baselineRisk)) {
        if (proposedRisk === "green") {
          addError(
            "RISK_LEVEL_DOWNGRADED",
            "changes.riskLevel",
            "继承基线未声明 riskLevel（unknown），保守阻断将草稿设为 green。",
          );
        } else {
          issues.push({
            code: "RISK_LEVEL_BASELINE_UNKNOWN",
            severity: "warning",
            path: "changes.riskLevel",
            message: "继承基线未声明 riskLevel（unknown），无法证明草稿未降级，已给出保守提示。",
          });
        }
      } else if (RISK_RANK[proposedRisk] < RISK_RANK[baselineRisk]) {
        addError(
          "RISK_LEVEL_DOWNGRADED",
          "changes.riskLevel",
          `禁止降低风险级别：${baselineRisk} -> ${proposedRisk}`,
        );
      }
    }
  }

  if (targetsChanged(baseline, proposed)) {
    if (draft.allowModelSwitch !== true) {
      addError(
        "SILENT_MODEL_SWITCH",
        "changes.primary",
        "切换 provider/model/effort 或主备链必须显式设置 allowModelSwitch=true 并填写 reason。",
      );
    } else if ((draft.reason ?? "").trim().length === 0) {
      addError(
        "MODEL_SWITCH_REASON_REQUIRED",
        "reason",
        "已显式允许模型/主备链切换，但必须填写非空 reason。",
      );
    } else {
      issues.push({
        code: "MODEL_SWITCH_ACKNOWLEDGED",
        severity: "warning",
        path: "allowModelSwitch",
        message: "模型/主备链切换已显式确认（in-memory 预览，不落盘）。",
      });
    }
  }

  if (baseline.context.workOrderId !== null) {
    issues.push({
      code: "WORK_ORDER_BASELINE_UNKNOWN",
      severity: "warning",
      path: "workOrderId",
      message: "SF 仅提供 WorkOrder 摘要；其 scope/roleOverrides 继承项未知，校验可能不完整。",
    });
  }
  if (proposed.effectiveEffort === "auto") {
    issues.push({
      code: "AUTO_EFFORT_RUNTIME_RESOLVED",
      severity: "warning",
      path: "changes.reasoningEffort",
      message: "reasoningEffort=auto 在运行时按风险级别、阶段与轮次解析。",
    });
  }
}

function flattenCompiled(
  compiled: CompiledRole,
): Map<string, { value: TraceValue; source: string }> {
  const map = new Map<string, { value: TraceValue; source: string }>();
  const addTarget = (prefix: string, target: CompiledTarget | null): void => {
    if (target === null) {
      return;
    }
    for (const field of ["provider", "model", "reasoningEffort"] as const) {
      map.set(`${prefix}.${field}`, {
        value: target[field],
        source: traceSourceOf(compiled, `${prefix}.${field}`),
      });
    }
  };
  addTarget("primary", compiled.primary);
  compiled.fallbackChain.forEach((target, index) => addTarget(`fallback[${index}]`, target));
  map.set("effectiveModel", {
    value: compiled.effectiveModel,
    source: traceSourceOf(compiled, "primary.model"),
  });
  map.set("effectiveEffort", {
    value: compiled.effectiveEffort,
    source: traceSourceOf(compiled, "primary.reasoningEffort"),
  });
  for (const field of CAPABILITY_FIELDS) {
    map.set(`capabilities.${field}`, {
      value: compiled.capabilities[field],
      source: traceSourceOf(compiled, `capabilities.${field}`),
    });
  }
  map.set("forbiddenPaths", {
    value: compiled.forbiddenPaths,
    source: traceSourceOf(compiled, "forbiddenPaths"),
  });
  map.set("allowedPaths", {
    value: compiled.allowedPaths,
    source: compiled.allowedPathSource,
  });
  map.set("riskLevel", {
    value: compiled.riskLevel,
    source: compiled.riskSource,
  });
  return map;
}

function diffValues(
  baseline: CompiledRole,
  proposed: CompiledRole,
): BotConfigDiffEntry[] {
  const before = flattenCompiled(baseline);
  const after = flattenCompiled(proposed);
  const orderedKeys: string[] = [];
  const seen = new Set<string>();
  for (const key of before.keys()) {
    if (!seen.has(key)) {
      seen.add(key);
      orderedKeys.push(key);
    }
  }
  for (const key of after.keys()) {
    if (!seen.has(key)) {
      seen.add(key);
      orderedKeys.push(key);
    }
  }
  // Keep fallback indices sorted before later keys if the proposed chain grew.
  const priority = (key: string): number => {
    if (key.startsWith("primary.")) return 0;
    if (key.startsWith("fallback[")) {
      const match = /^fallback\[(\d+)\]/.exec(key);
      const index = match?.[1] !== undefined ? Number.parseInt(match[1], 10) : 0;
      return 10 + index;
    }
    if (key === "effectiveModel") return 1000;
    if (key === "effectiveEffort") return 1001;
    if (key.startsWith("capabilities.")) return 2000;
    if (key === "forbiddenPaths") return 3000;
    if (key === "allowedPaths") return 3001;
    if (key === "riskLevel") return 3002;
    return 4000;
  };
  orderedKeys.sort((left, right) => priority(left) - priority(right));

  const entries: BotConfigDiffEntry[] = [];
  for (const key of orderedKeys) {
    const beforeEntry = before.get(key);
    const afterEntry = after.get(key);
    const beforeValue = beforeEntry?.value ?? null;
    const afterValue = afterEntry?.value ?? null;
    if (beforeEntry === undefined && afterEntry === undefined) {
      continue;
    }
    let kind: BotConfigDiffEntry["kind"] | null = null;
    if (beforeEntry === undefined) {
      if (afterValue !== null && !(Array.isArray(afterValue) && afterValue.length === 0)) {
        kind = "added";
      }
    } else if (afterEntry === undefined) {
      if (beforeValue !== null && !(Array.isArray(beforeValue) && beforeValue.length === 0)) {
        kind = "removed";
      }
    } else if (
      typeof beforeValue === "string" &&
      typeof afterValue === "string"
    ) {
      if (beforeValue !== afterValue) {
        kind = "changed";
      }
    } else if (Array.isArray(beforeValue) && Array.isArray(afterValue)) {
      if (!sameStringList(beforeValue, afterValue)) {
        kind = "changed";
      }
    } else if (beforeValue !== afterValue) {
      if (beforeValue === null) {
        kind = "added";
      } else if (afterValue === null) {
        kind = "removed";
      } else {
        kind = "changed";
      }
    }
    if (kind === null) {
      continue;
    }
    entries.push({
      path: key,
      kind,
      before: beforeValue,
      after: afterValue,
      source: afterEntry?.source ?? "removed",
      baselineSource: beforeEntry?.source ?? null,
    });
  }
  return entries;
}

/* ------------------------------ SHA-256 -------------------------------- */

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
  0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
  0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
  0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
  0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
  0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
  0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

/** Synchronous SHA-256 (UTF-8) used for deterministic preview digests. */
export function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLength = bytes.length * 8;
  const paddedLength = (((bytes.length + 9 + 63) >> 6) << 6);
  const data = new Uint8Array(paddedLength);
  data.set(bytes);
  data[bytes.length] = 0x80;
  const highBits = Math.floor(bitLength / 0x100000000);
  const lowBits = bitLength >>> 0;
  data[paddedLength - 8] = (highBits >>> 24) & 0xff;
  data[paddedLength - 7] = (highBits >>> 16) & 0xff;
  data[paddedLength - 6] = (highBits >>> 8) & 0xff;
  data[paddedLength - 5] = highBits & 0xff;
  data[paddedLength - 4] = (lowBits >>> 24) & 0xff;
  data[paddedLength - 3] = (lowBits >>> 16) & 0xff;
  data[paddedLength - 2] = (lowBits >>> 8) & 0xff;
  data[paddedLength - 1] = lowBits & 0xff;

  const hash = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
    0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      const base = offset + index * 4;
      w[index] =
        ((data[base] ?? 0) << 24) |
        ((data[base + 1] ?? 0) << 16) |
        ((data[base + 2] ?? 0) << 8) |
        (data[base + 3] ?? 0);
    }
    for (let index = 16; index < 64; index += 1) {
      const w15 = w[index - 15] ?? 0;
      const w2 = w[index - 2] ?? 0;
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
      w[index] = ((w[index - 16] ?? 0) + s0 + (w[index - 7] ?? 0) + s1) >>> 0;
    }
    let a = hash[0] ?? 0;
    let b = hash[1] ?? 0;
    let c = hash[2] ?? 0;
    let d = hash[3] ?? 0;
    let e = hash[4] ?? 0;
    let f = hash[5] ?? 0;
    let g = hash[6] ?? 0;
    let h = hash[7] ?? 0;
    for (let index = 0; index < 64; index += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + (SHA256_K[index] ?? 0) + (w[index] ?? 0)) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    hash[0] = ((hash[0] ?? 0) + a) >>> 0;
    hash[1] = ((hash[1] ?? 0) + b) >>> 0;
    hash[2] = ((hash[2] ?? 0) + c) >>> 0;
    hash[3] = ((hash[3] ?? 0) + d) >>> 0;
    hash[4] = ((hash[4] ?? 0) + e) >>> 0;
    hash[5] = ((hash[5] ?? 0) + f) >>> 0;
    hash[6] = ((hash[6] ?? 0) + g) >>> 0;
    hash[7] = ((hash[7] ?? 0) + h) >>> 0;
  }
  return [...hash].map((word) => word.toString(16).padStart(8, "0")).join("");
}

/** Stable JSON with sorted object keys, so equivalent drafts digest equally. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

function normalizeContextValue(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/**
 * Compile the baseline role for the draft's selected scope, apply the
 * in-memory draft, validate it against monotonic inheritance and produce a
 * deterministic preview receipt + audit event. Pure: no writes, no clock.
 */
export function previewBotConfig(
  catalog: BotCatalogDto,
  draftInput: BotConfigDraft,
): BotConfigPreview {
  const rawDraft: unknown = draftInput;
  const issues: BotConfigValidationIssue[] = [];
  const validated = validateDraftStructure(rawDraft, issues);

  const rawRoleName =
    isRecord(rawDraft) && typeof rawDraft["roleName"] === "string"
      ? rawDraft["roleName"].trim()
      : "unknown";
  const roleName = identifierForReceipt(rawRoleName) ?? "unknown";
  const rawContext: BotConfigContext = {
    projectId: isRecord(rawDraft) ? normalizeContextValue(rawDraft["projectId"]) : null,
    pipelineId: isRecord(rawDraft) ? normalizeContextValue(rawDraft["pipelineId"]) : null,
    workOrderId: isRecord(rawDraft) ? normalizeContextValue(rawDraft["workOrderId"]) : null,
  };
  const context: BotConfigContext = {
    projectId: identifierForReceipt(rawContext.projectId),
    pipelineId: identifierForReceipt(rawContext.pipelineId),
    workOrderId: identifierForReceipt(rawContext.workOrderId),
  };

  const baseline =
    validated !== null && rawRoleName !== "unknown"
      ? compileBotRole(catalog, {
          roleName: rawRoleName,
          projectId: context.projectId,
          pipelineId: context.pipelineId,
          workOrderId: context.workOrderId,
        })
      : null;

  if (validated !== null && baseline === null && rawRoleName !== "unknown") {
    issues.push({
      code: "ROLE_NOT_FOUND",
      severity: "error",
      path: "roleName",
      message: "工厂目录中不存在所选角色。",
    });
  }

  const hasBlockingStructureIssue = issues.some((issue) => issue.severity === "error");
  let proposed: CompiledRole | null = null;
  let diff: BotConfigDiffEntry[] = [];

  if (validated !== null && baseline !== null && !hasBlockingStructureIssue) {
    proposed = buildProposed(catalog, baseline, validated);
    validateMonotonicity(baseline, proposed, validated, issues);
    diff = diffValues(baseline, proposed);
  }

  const errors = issues.filter((issue) => issue.severity === "error");
  const warnings = issues.filter((issue) => issue.severity === "warning");
  const allowed = errors.length === 0;

  const draftForDigest = isRecord(rawDraft) ? rawDraft : {};
  const draftDigest = sha256Hex(canonicalJson(draftForDigest));
  const baselineDigest = baseline !== null ? sha256Hex(canonicalJson(baseline)) : sha256Hex("null");
  const errorCodes = [...new Set(errors.map((issue) => issue.code))].sort();
  const warningCodes = [...new Set(warnings.map((issue) => issue.code))].sort();
  const modelSwitchAcknowledged =
    baseline !== null &&
    proposed !== null &&
    targetsChanged(baseline, proposed) &&
    validated?.allowModelSwitch === true &&
    (validated.reason ?? "").trim().length > 0;

  const previewDigest = sha256Hex(
    canonicalJson({
      schemaVersion: 1,
      kind: "bot_config_preview",
      factoryId: catalog.factoryId,
      roleName,
      context,
      baselineDigest,
      draftDigest,
      allowed,
      errorCodes,
      warningCodes,
      diff,
      proposed,
    }),
  );

  const auditEvent: BotConfigAuditEvent = {
    type: "bot_config.preview",
    actor: "desktop-renderer",
    readOnly: true,
    writesPerformed: false,
    previewDigest,
    factoryId: catalog.factoryId,
    roleName,
    allowed,
    errorCodes,
    diffCount: diff.length,
  };

  const receipt: BotConfigPreviewReceipt = {
    schemaVersion: 1,
    kind: "bot_config_preview_receipt",
    operation: "preview",
    readOnly: true,
    writesPerformed: false,
    idempotent: true,
    factoryId: catalog.factoryId,
    roleName,
    context,
    baselineDigest,
    draftDigest,
    previewDigest,
    allowed,
    errorCodes,
    warningCodes,
    diffCount: diff.length,
    modelSwitchAcknowledged,
    auditEvent,
  };

  return { baseline, proposed, diff, errors, warnings, allowed, receipt };
}

/** Idempotent in-memory audit append: identical preview digests never duplicate. */
export function appendPreviewAuditEvent(
  events: readonly BotConfigAuditEvent[],
  event: BotConfigAuditEvent,
): readonly BotConfigAuditEvent[] {
  if (
    events.some(
      (existing) =>
        existing.type === event.type && existing.previewDigest === event.previewDigest,
    )
  ) {
    return events;
  }
  return [...events, event];
}
