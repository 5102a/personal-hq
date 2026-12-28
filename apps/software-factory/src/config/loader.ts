import { validVisualOrder } from "../delivery/visual.js";
import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { validBinding } from "../adapters/agentos.js";
import { codexPatchConfigIssue } from "../profiles/compiler.js";
import { importNativeAgentFile } from "../profiles/importer.js";
import type {
  AetherHubConfig,
  ConcreteReasoningEffort,
  DecisionBackendKind,
  DecisionGateConfig,
  DecisionUnitConfig,
  ExecutionNode,
  FactoryConfig,
  FactoryDefaults,
  LocalCliPreset,
  PipelineConfig,
  ProjectConfig,
  ProviderConfig,
  ReasoningEffort,
  ResolvedRoleContext,
  ResolvedRoleTarget,
  RiskLevel,
  RoleCapabilities,
  RoleOverride,
  RoleProfile,
  RoleSkillRef,
  RoleTarget,
  SharedAgentPoolConfig,
  SharedCapabilityConfig,
  SharedCapabilityKind,
  StageName,
  TransportMode,
  ValidationIssue,
  WorkOrder,
  WorkOrderPipelineInline,
} from "../types.js";

const VALID_RISKS: readonly RiskLevel[] = ["green", "yellow", "red"];
const VALID_CAPABILITY_KINDS: readonly SharedCapabilityKind[] = ["cli", "mcp", "sdk", "skill"];
export const VALID_REASONING_EFFORTS: readonly ReasoningEffort[] = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "auto",
];
const VALID_DECISION_BACKENDS: readonly DecisionBackendKind[] = [
  "decision-api",
  "openai-compatible",
  "mcp-decision",
];
const VALID_STAGES: readonly StageName[] = [
  "intake",
  "plan",
  "build",
  "verify",
  "repair",
  "gate",
];
const VALID_LOCAL_CLI_PRESETS: readonly LocalCliPreset[] = ["agy", "codex", "claude", "custom"];
const SPEC_ID_PATTERN = /^[a-z0-9][a-z0-9-_]{1,63}$/;

export function parseStructuredFile(filePath: string): unknown {
  const raw = fs.readFileSync(filePath, "utf8");
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".json") {
    return JSON.parse(raw);
  }
  return parseYaml(raw);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim().length > 0);
}

function isOptionalStringArray(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every((item) => typeof item === "string"));
}

function validateCapabilities(cap: unknown, prefix: string, issues: ValidationIssue[]): void {
  if (cap === undefined) return;
  if (!isRecord(cap)) {
    issues.push({ path: prefix, message: "capabilities must be an object" });
    return;
  }
  if (cap.tools !== undefined) {
    if (!isRecord(cap.tools)) {
      issues.push({ path: `${prefix}.tools`, message: "Must be an object with allow/deny arrays" });
    } else {
      if (!isOptionalStringArray(cap.tools.allow)) {
        issues.push({ path: `${prefix}.tools.allow`, message: "Must be an array of strings" });
      }
      if (!isOptionalStringArray(cap.tools.deny)) {
        issues.push({ path: `${prefix}.tools.deny`, message: "Must be an array of strings" });
      }
    }
  }
  if (cap.mcpServers !== undefined) {
    if (!isRecord(cap.mcpServers)) {
      issues.push({ path: `${prefix}.mcpServers`, message: "Must be an object with allow/deny arrays" });
    } else {
      if (!isOptionalStringArray(cap.mcpServers.allow)) {
        issues.push({ path: `${prefix}.mcpServers.allow`, message: "Must be an array of strings" });
      }
      if (!isOptionalStringArray(cap.mcpServers.deny)) {
        issues.push({ path: `${prefix}.mcpServers.deny`, message: "Must be an array of strings" });
      }
    }
  }
  if (cap.skills !== undefined) {
    if (!Array.isArray(cap.skills)) {
      issues.push({ path: `${prefix}.skills`, message: "Must be an array of skill names or {name, path} objects" });
    } else {
      cap.skills.forEach((s, idx) => {
        if (typeof s === "string") {
          if (!s.trim()) {
            issues.push({ path: `${prefix}.skills[${idx}]`, message: "Skill name cannot be empty" });
          }
        } else if (!isRecord(s) || !isNonEmptyString(s.name)) {
          issues.push({ path: `${prefix}.skills[${idx}]`, message: "Skill entry requires non-empty 'name'" });
        }
      });
    }
  }
  if (cap.directories !== undefined) {
    if (!isRecord(cap.directories)) {
      issues.push({ path: `${prefix}.directories`, message: "Must be an object with read/write/deny glob arrays" });
    } else {
      if (!isOptionalStringArray(cap.directories.read)) {
        issues.push({ path: `${prefix}.directories.read`, message: "Must be an array of path globs" });
      }
      if (!isOptionalStringArray(cap.directories.write)) {
        issues.push({ path: `${prefix}.directories.write`, message: "Must be an array of path globs" });
      }
      if (!isOptionalStringArray(cap.directories.deny)) {
        issues.push({ path: `${prefix}.directories.deny`, message: "Must be an array of path globs" });
      }
    }
  }
}

function isValidReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === "string" && VALID_REASONING_EFFORTS.includes(value as ReasoningEffort);
}

function validateProviderEntry(
  id: string,
  prov: unknown,
  issues: ValidationIssue[],
  transportModeRaw?: unknown
): void {
  if (!isRecord(prov) || !isNonEmptyString(prov.kind)) {
    issues.push({ path: `providers.${id}`, message: "Provider must be an object with 'kind'" });
    return;
  }
  if (prov.model !== undefined && !isNonEmptyString(prov.model)) {
    issues.push({ path: `providers.${id}.model`, message: "Must be a non-empty string when set" });
  }
  if (prov.reasoningEffort !== undefined && !isValidReasoningEffort(prov.reasoningEffort)) {
    issues.push({
      path: `providers.${id}.reasoningEffort`,
      message: `Must be one of: ${VALID_REASONING_EFFORTS.join(", ")}`,
    });
  }
  if (prov.claudeNativeSession !== undefined &&
      (typeof prov.claudeNativeSession !== "boolean" || prov.kind !== "local-cli" || prov.preset !== "claude" ||
        (prov.claudeNativeSession && prov.extraArgs !== undefined &&
          (!Array.isArray(prov.extraArgs) || prov.extraArgs.length > 0)))) {
    issues.push({ path: `providers.${id}.claudeNativeSession`,
      message: "Expected a boolean for local-cli Claude; native sessions require factory-controlled flags (no extraArgs)" });
  }
  if (prov.agentOs !== undefined && (!validBinding(prov.agentOs) || prov.kind !== "local-cli" ||
      prov.preset !== "codex" || prov.codexBuildMode !== "patch" ||
      ["env","command","args","extraArgs","model","reasoningEffort","claudeNativeSession"].some(k => prov[k] !== undefined))) {
    issues.push({ path: `providers.${id}.agentOs`, message: "Invalid AgentOS binding or native override" });
  }
  const patchIssue = codexPatchConfigIssue(prov);
  if (patchIssue) {
    issues.push({
      path: `providers.${id}.${patchIssue}`,
      message: patchIssue === "codexBuildMode"
        ? "Only 'patch' is supported, with kind='local-cli' and preset='codex'"
        : "Unsupported extraArgs for read-only Codex patch execution",
    });
  }
  if (prov.kind === "local-cli") {
    if (!VALID_LOCAL_CLI_PRESETS.includes(prov.preset as LocalCliPreset)) {
      issues.push({
        path: `providers.${id}.preset`,
        message: `Must be one of: ${VALID_LOCAL_CLI_PRESETS.join(", ")}`,
      });
    }
    if (prov.preset === "custom" && !isNonEmptyString(prov.command)) {
      issues.push({ path: `providers.${id}.command`, message: "Required when preset='custom'" });
    }
  } else if (prov.kind === "aether-a2a") {
    if (!isNonEmptyString(prov.agentId)) {
      issues.push({ path: `providers.${id}.agentId`, message: "Required for aether-a2a provider" });
    }
    if (prov.remoteMode !== undefined && prov.remoteMode !== "patch" && prov.remoteMode !== "native") {
      issues.push({ path: `providers.${id}.remoteMode`, message: "Must be 'patch' or 'native'" });
    }
    if ("authToken" in prov && isNonEmptyString(prov.authToken)) {
      issues.push({
        path: `providers.${id}.authToken`,
        message: "Do not hardcode AetherDesk authToken; it is loaded dynamically from agent-hub.json",
      });
    }
  } else if (prov.kind === "openai-compatible") {
    if (!isNonEmptyString(prov.baseUrl)) {
      issues.push({ path: `providers.${id}.baseUrl`, message: "Required for openai-compatible provider" });
    }
    if (!isNonEmptyString(prov.model)) {
      issues.push({ path: `providers.${id}.model`, message: "Required for openai-compatible provider" });
    }
    if ("apiKey" in prov && isNonEmptyString(prov.apiKey)) {
      issues.push({
        path: `providers.${id}.apiKey`,
        message: "Do not hardcode apiKey in declarative config; use apiKeyEnv instead",
      });
    }
  } else if (prov.kind === "cli-agent") {
    if (!isNonEmptyString(prov.command)) {
      issues.push({ path: `providers.${id}.command`, message: "Required for cli-agent provider" });
    }
    if (!Array.isArray(prov.args)) {
      issues.push({ path: `providers.${id}.args`, message: "Must be an array of strings" });
    }
  } else if (prov.kind !== "mock") {
    issues.push({
      path: `providers.${id}.kind`,
      message: `Unsupported provider kind '${String(prov.kind)}'`,
    });
  }

  // Enforce single unified transport track when runtime.transportMode is declared
  if (transportModeRaw === "aether-hub" && (prov.kind === "local-cli" || prov.kind === "cli-agent")) {
    issues.push({
      path: `providers.${id}.kind`,
      message: `Cannot mix '${prov.kind}' when runtime.transportMode='aether-hub' (use kind='aether-a2a' with peer='local' to avoid duplicate local agents)`,
    });
  }
  if (transportModeRaw === "local-only" && prov.kind === "aether-a2a") {
    issues.push({
      path: `providers.${id}.kind`,
      message: `Cannot use 'aether-a2a' when runtime.transportMode='local-only'`,
    });
  }
}

function validateRoleTarget(
  raw: unknown,
  fieldPath: string,
  providerIds: Set<string> | undefined,
  issues: ValidationIssue[]
): void {
  if (typeof raw === "string") {
    if (!raw.trim()) {
      issues.push({ path: fieldPath, message: "Required provider id" });
      return;
    }
    if (providerIds && !providerIds.has(raw)) {
      issues.push({ path: fieldPath, message: `References unknown provider '${raw}'` });
    }
    return;
  }
  if (!isRecord(raw) || !isNonEmptyString(raw.provider)) {
    issues.push({
      path: fieldPath,
      message: "Must be a provider id string or object { provider, model?, reasoningEffort? }",
    });
    return;
  }
  if (providerIds && !providerIds.has(raw.provider)) {
    issues.push({ path: `${fieldPath}.provider`, message: `References unknown provider '${raw.provider}'` });
  }
  if (raw.model !== undefined && !isNonEmptyString(raw.model)) {
    issues.push({ path: `${fieldPath}.model`, message: "Must be a non-empty string when set" });
  }
  if (raw.reasoningEffort !== undefined && !isValidReasoningEffort(raw.reasoningEffort)) {
    issues.push({
      path: `${fieldPath}.reasoningEffort`,
      message: `Must be one of: ${VALID_REASONING_EFFORTS.join(", ")}`,
    });
  }
}

function validateDecisionUnitEntry(
  id: string,
  unit: unknown,
  issues: ValidationIssue[]
): void {
  const prefix = `decisionUnits.${id}`;
  if (!isRecord(unit) || !isNonEmptyString(unit.kind)) {
    issues.push({ path: prefix, message: "DecisionUnit must be an object with 'kind'" });
    return;
  }
  if (!VALID_DECISION_BACKENDS.includes(unit.kind as DecisionBackendKind)) {
    issues.push({
      path: `${prefix}.kind`,
      message: `Must be one of: ${VALID_DECISION_BACKENDS.join(", ")}`,
    });
    return;
  }
  if ("apiKey" in unit && isNonEmptyString(unit.apiKey)) {
    issues.push({
      path: `${prefix}.apiKey`,
      message: "Do not hardcode apiKey in declarative config; use apiKeyEnv instead",
    });
  }
  if (unit.kind === "decision-api" || unit.kind === "openai-compatible") {
    if (!isNonEmptyString(unit.baseUrl)) {
      issues.push({ path: `${prefix}.baseUrl`, message: `Required for ${unit.kind} decision unit` });
    }
    if (!isNonEmptyString(unit.model)) {
      issues.push({ path: `${prefix}.model`, message: `Required for ${unit.kind} decision unit` });
    }
  }
  if (unit.reasoningEffort !== undefined) {
    if (!isValidReasoningEffort(unit.reasoningEffort) || unit.reasoningEffort === "auto") {
      issues.push({
        path: `${prefix}.reasoningEffort`,
        message: "Must be a concrete effort: none, minimal, low, medium, high, xhigh, or max",
      });
    }
  }
  if (unit.fallback !== undefined && !isOptionalStringArray(unit.fallback)) {
    issues.push({ path: `${prefix}.fallback`, message: "Must be an array of DecisionUnit ids" });
  }
}

export function validateAgentPoolConfig(raw: unknown): {
  valid: boolean;
  issues: ValidationIssue[];
  pool?: SharedAgentPoolConfig;
} {
  const issues: ValidationIssue[] = [];
  if (!isRecord(raw)) {
    return { valid: false, issues: [{ path: "$", message: "AgentPoolConfig root must be an object" }] };
  }
  if (raw.apiVersion !== "software-factory/v1") {
    issues.push({ path: "apiVersion", message: "Must equal 'software-factory/v1'" });
  }
  if (raw.kind !== "AgentPoolConfig") {
    issues.push({ path: "kind", message: "Must equal 'AgentPoolConfig'" });
  }
  if (!isRecord(raw.providers)) {
    issues.push({ path: "providers", message: "Must be an object mapping provider id -> ProviderConfig" });
  } else {
    for (const [id, prov] of Object.entries(raw.providers)) {
      validateProviderEntry(id, prov, issues);
    }
  }
  if (raw.decisionUnits !== undefined) {
    if (!isRecord(raw.decisionUnits)) {
      issues.push({ path: "decisionUnits", message: "Must be an object mapping unit id -> DecisionUnitConfig" });
    } else {
      for (const [id, unit] of Object.entries(raw.decisionUnits)) {
        validateDecisionUnitEntry(id, unit, issues);
      }
    }
  }
  if (issues.length > 0) {
    return { valid: false, issues };
  }
  return {
    valid: true,
    issues: [],
    pool: {
      apiVersion: "software-factory/v1",
      kind: "AgentPoolConfig",
      ...(isRecord(raw.metadata)
        ? {
            metadata: {
              ...(isNonEmptyString(raw.metadata.name) ? { name: String(raw.metadata.name) } : {}),
              ...(isNonEmptyString(raw.metadata.description)
                ? { description: String(raw.metadata.description) }
                : {}),
            },
          }
        : {}),
      providers: raw.providers as Record<string, ProviderConfig>,
      ...(isRecord(raw.decisionUnits)
        ? { decisionUnits: raw.decisionUnits as Record<string, DecisionUnitConfig> }
        : {}),
    },
  };
}

export function loadSharedAgentPool(poolPath: string): SharedAgentPoolConfig {
  const absPath = path.resolve(poolPath);
  const parsed = parseStructuredFile(absPath);
  const res = validateAgentPoolConfig(parsed);
  if (!res.valid || !res.pool) {
    const detail = res.issues.map((i) => `  - ${i.path}: ${i.message}`).join("\n");
    throw new Error(`Invalid AgentPoolConfig (${absPath}):\n${detail}`);
  }
  return res.pool;
}

export function isProviderCompatibleWithTransport(
  prov: ProviderConfig,
  transportMode?: TransportMode
): boolean {
  if (!transportMode) return true;
  if (transportMode === "aether-hub") {
    return prov.kind !== "local-cli" && prov.kind !== "cli-agent";
  }
  if (transportMode === "local-only") {
    return prov.kind !== "aether-a2a";
  }
  return true;
}

export interface LoadFactoryConfigOptions {
  homeDir?: string;
  sharedPoolPath?: string;
}

export function resolveSharedAgentPoolPath(
  configPath: string,
  opts?: LoadFactoryConfigOptions,
  explicitFlag?: boolean
): string | undefined {
  if (explicitFlag === false) return undefined;
  if (opts?.sharedPoolPath) {
    const abs = path.resolve(opts.sharedPoolPath);
    return fs.existsSync(abs) ? abs : undefined;
  }
  if (opts?.homeDir) {
    const abs = path.join(path.resolve(opts.homeDir), "agents.yaml");
    return fs.existsSync(abs) ? abs : undefined;
  }
  // Auto-detect managed layout: <home>/factories/<factoryId>/factory.yaml -> <home>/agents.yaml
  const factoryDir = path.dirname(path.resolve(configPath));
  const parentDir = path.dirname(factoryDir);
  if (path.basename(parentDir).toLowerCase() === "factories") {
    const inferredHome = path.dirname(parentDir);
    const candidate = path.join(inferredHome, "agents.yaml");
    if (fs.existsSync(candidate)) return candidate;
  }
  if (explicitFlag === true) {
    const envHome = process.env.SF_HOME?.trim();
    const home = envHome ? path.resolve(envHome) : path.join(os.homedir(), ".software-factory");
    const candidate = path.join(home, "agents.yaml");
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

export function validateFactoryConfig(raw: unknown): {
  valid: boolean;
  issues: ValidationIssue[];
  config?: FactoryConfig;
} {
  const issues: ValidationIssue[] = [];
  if (!isRecord(raw)) {
    return { valid: false, issues: [{ path: "$", message: "Config root must be an object" }] };
  }

  if (raw.apiVersion !== "software-factory/v1") {
    issues.push({ path: "apiVersion", message: "Must equal 'software-factory/v1'" });
  }
  if (raw.kind !== "FactoryConfig") {
    issues.push({ path: "kind", message: "Must equal 'FactoryConfig'" });
  }

  if (!isRecord(raw.metadata) || !isNonEmptyString(raw.metadata.name)) {
    issues.push({ path: "metadata.name", message: "Must be a non-empty string" });
  }

  const runtimeRaw = isRecord(raw.runtime) ? raw.runtime : {};
  if (runtimeRaw.recoveryMode !== undefined && (typeof runtimeRaw.recoveryMode !== "string" || !["inspect", "manual", "startup"].includes(runtimeRaw.recoveryMode))) {
    issues.push({ path: "runtime.recoveryMode", message: "Expected inspect, manual or startup" });
  }
  if (runtimeRaw.approvalProvenance !== undefined && runtimeRaw.approvalProvenance !== "audit" && runtimeRaw.approvalProvenance !== "strict") {
    issues.push({ path: "runtime.approvalProvenance", message: "Expected audit or strict" });
  }
  if (runtimeRaw.commitMode !== undefined && runtimeRaw.commitMode !== "verify-only" && runtimeRaw.commitMode !== "commit") {
    issues.push({ path: "runtime.commitMode", message: "Expected verify-only or commit" });
  }
  if (runtimeRaw.approvalMode !== undefined &&
      (runtimeRaw.approvalMode !== "three-gates" || runtimeRaw.commitMode === "commit")) {
    issues.push({ path: "runtime.approvalMode", message: "three-gates requires verify-only execution" });
  }
  if (runtimeRaw.worktreesDir !== undefined && !isNonEmptyString(runtimeRaw.worktreesDir)) {
    issues.push({ path: "runtime.worktreesDir", message: "Expected a directory" });
  }
  if (runtimeRaw.resources !== undefined) {
    if (!isRecord(runtimeRaw.resources)) {
      issues.push({ path: "runtime.resources", message: "Expected a resource map" });
    } else {
      for (const [id, resource] of Object.entries(runtimeRaw.resources)) {
        if (!SPEC_ID_PATTERN.test(id) || !isRecord(resource) || !isStringArray(resource.capabilities) ||
            !resource.capabilities.length || (resource.enabled !== undefined && typeof resource.enabled !== "boolean") ||
            (resource.expiresAt !== undefined && !isInstant(resource.expiresAt))) {
          issues.push({ path: `runtime.resources.${id}`, message: "Invalid resource id, capabilities, availability or expiry" });
        }
      }
    }
  }
  const silentExecMode = runtimeRaw.silentExecMode ?? "auto";
  if (silentExecMode !== "auto" && silentExecMode !== "pythonw" && silentExecMode !== "node-hidden") {
    issues.push({ path: "runtime.silentExecMode", message: "Must be 'auto', 'pythonw', or 'node-hidden'" });
  }
  const transportModeRaw = runtimeRaw.transportMode;
  if (
    transportModeRaw !== undefined &&
    transportModeRaw !== "aether-hub" &&
    transportModeRaw !== "local-only"
  ) {
    issues.push({
      path: "runtime.transportMode",
      message: "Must be 'aether-hub' (all local & remote via AetherDesk Hub) or 'local-only' (direct local CLIs only)",
    });
  }

  if (!isRecord(raw.providers) || Object.keys(raw.providers).length === 0) {
    issues.push({ path: "providers", message: "Must define at least one provider" });
  } else {
    for (const [id, prov] of Object.entries(raw.providers)) {
      validateProviderEntry(id, prov, issues, transportModeRaw);
    }
  }

  const providerIds = isRecord(raw.providers) ? new Set(Object.keys(raw.providers)) : new Set<string>();

  if (!isRecord(raw.roles)) {
    issues.push({ path: "roles", message: "Must define planner, builder, and reviewer roles" });
  } else {
    for (const requiredRole of ["planner", "builder", "reviewer"] as const) {
      if (!isRecord(raw.roles[requiredRole])) {
        issues.push({ path: `roles.${requiredRole}`, message: "Required role definition" });
      }
    }
    for (const [roleName, route] of Object.entries(raw.roles)) {
      if (!isRecord(route)) {
        issues.push({ path: `roles.${roleName}`, message: "Role definition must be an object" });
        continue;
      }
      validateRoleTarget(route.primary, `roles.${roleName}.primary`, providerIds, issues);
      if (route.model !== undefined && !isNonEmptyString(route.model)) {
        issues.push({ path: `roles.${roleName}.model`, message: "Must be a non-empty string when set" });
      }
      if (route.reasoningEffort !== undefined && !isValidReasoningEffort(route.reasoningEffort)) {
        issues.push({
          path: `roles.${roleName}.reasoningEffort`,
          message: `Must be one of: ${VALID_REASONING_EFFORTS.join(", ")}`,
        });
      }
      if (route.fallback !== undefined) {
        if (!Array.isArray(route.fallback)) {
          issues.push({
            path: `roles.${roleName}.fallback`,
            message: "Must be an array of provider ids or { provider, model?, reasoningEffort? } objects",
          });
        } else {
          route.fallback.forEach((fb, idx) => {
            validateRoleTarget(fb, `roles.${roleName}.fallback[${idx}]`, providerIds, issues);
          });
        }
      }
      if (route.persona !== undefined) {
        if (!isRecord(route.persona) || !isNonEmptyString(route.persona.title) || !isNonEmptyString(route.persona.background)) {
          issues.push({
            path: `roles.${roleName}.persona`,
            message: "Persona requires non-empty 'title' and 'background'",
          });
        }
        if (isRecord(route.persona) && !isOptionalStringArray(route.persona.instructions)) {
          issues.push({
            path: `roles.${roleName}.persona.instructions`,
            message: "Must be an array of strings",
          });
        }
      }
      validateCapabilities(route.capabilities, `roles.${roleName}.capabilities`, issues);
    }
  }

  let sharedCapabilities: SharedCapabilityConfig[] | undefined;
  if (raw.sharedCapabilities !== undefined) {
    if (!Array.isArray(raw.sharedCapabilities)) {
      issues.push({ path: "sharedCapabilities", message: "Must be an array of SharedCapability entries" });
    } else {
      const parsedCaps: SharedCapabilityConfig[] = [];
      raw.sharedCapabilities.forEach((cap, idx) => {
        if (!isRecord(cap)) {
          issues.push({ path: `sharedCapabilities[${idx}]`, message: "Must be an object" });
          return;
        }
        if (!isNonEmptyString(cap.id) || !SPEC_ID_PATTERN.test(cap.id)) {
          issues.push({
            path: `sharedCapabilities[${idx}].id`,
            message: "Must match /^[a-z0-9][a-z0-9-_]{1,63}$/",
          });
        }
        if (!VALID_CAPABILITY_KINDS.includes(cap.kind as SharedCapabilityKind)) {
          issues.push({
            path: `sharedCapabilities[${idx}].kind`,
            message: `Must be one of: ${VALID_CAPABILITY_KINDS.join(", ")}`,
          });
        }
        if (!isOptionalStringArray(cap.tags)) {
          issues.push({
            path: `sharedCapabilities[${idx}].tags`,
            message: "Must be an array of strings",
          });
        }
        parsedCaps.push({
          id: String(cap.id ?? ""),
          kind: cap.kind as SharedCapabilityKind,
          ...(isNonEmptyString(cap.description) ? { description: String(cap.description) } : {}),
          ...(isNonEmptyString(cap.providedByProject)
            ? { providedByProject: String(cap.providedByProject) }
            : {}),
          ...(isNonEmptyString(cap.entry) ? { entry: String(cap.entry) } : {}),
          ...(isNonEmptyString(cap.mcpServer) ? { mcpServer: String(cap.mcpServer) } : {}),
          ...(isNonEmptyString(cap.skillPath) ? { skillPath: String(cap.skillPath) } : {}),
          ...(Array.isArray(cap.tags) ? { tags: cap.tags.map(String) } : {}),
        });
      });
      sharedCapabilities = parsedCaps;
    }
  }

  if (raw.decisionUnits !== undefined) {
    if (!isRecord(raw.decisionUnits)) {
      issues.push({ path: "decisionUnits", message: "Must be an object mapping unit id -> DecisionUnitConfig" });
    } else {
      for (const [id, unit] of Object.entries(raw.decisionUnits)) {
        validateDecisionUnitEntry(id, unit, issues);
      }
    }
  }

  if (issues.length > 0) {
    return { valid: false, issues };
  }

  const defaultsRaw = isRecord(raw.defaults) ? raw.defaults : {};
  const defaults: FactoryDefaults = {
    maxRepairRounds: typeof defaultsRaw.maxRepairRounds === "number" ? defaultsRaw.maxRepairRounds : 2,
    escalateAfterSameCause:
      typeof defaultsRaw.escalateAfterSameCause === "number" ? defaultsRaw.escalateAfterSameCause : 2,
    stepTimeoutSec: typeof defaultsRaw.stepTimeoutSec === "number" ? defaultsRaw.stepTimeoutSec : 300,
    maxTotalMinutes: typeof defaultsRaw.maxTotalMinutes === "number" ? defaultsRaw.maxTotalMinutes : 20,
    cleanupWorktreeOnPass: Boolean(defaultsRaw.cleanupWorktreeOnPass ?? false),
  };

  const aetherRaw = isRecord(raw.aetherHub) ? raw.aetherHub : undefined;
  const aetherHub: AetherHubConfig | undefined = aetherRaw
    ? {
        autoDiscover: aetherRaw.autoDiscover !== false,
        descriptorPath: isNonEmptyString(aetherRaw.descriptorPath)
          ? String(aetherRaw.descriptorPath)
          : undefined,
        callerAgent: isNonEmptyString(aetherRaw.callerAgent)
          ? String(aetherRaw.callerAgent)
          : "software-factory",
      }
    : { autoDiscover: true, callerAgent: "software-factory" };

  const config: FactoryConfig = {
    apiVersion: "software-factory/v1",
    kind: "FactoryConfig",
    metadata: {
      name: String((raw.metadata as Record<string, unknown>).name),
      description: isNonEmptyString((raw.metadata as Record<string, unknown>).description)
        ? String((raw.metadata as Record<string, unknown>).description)
        : undefined,
    },
    runtime: {
      ...(runtimeRaw.resources ? { resources: runtimeRaw.resources as FactoryConfig["runtime"]["resources"] } : {}),
      ...(runtimeRaw.recoveryMode === "inspect" || runtimeRaw.recoveryMode === "manual" || runtimeRaw.recoveryMode === "startup"
        ? { recoveryMode: runtimeRaw.recoveryMode } : {}),
      ...(runtimeRaw.approvalProvenance === "strict" || runtimeRaw.approvalProvenance === "audit"
        ? { approvalProvenance: runtimeRaw.approvalProvenance } : {}),
      commitMode: runtimeRaw.commitMode === "commit" ? "commit" : "verify-only",
      ...(runtimeRaw.approvalMode === "three-gates" ? { approvalMode: "three-gates" } : {}),
      ...(isNonEmptyString(runtimeRaw.worktreesDir) ? { worktreesDir: runtimeRaw.worktreesDir } : {}),
      runsDir: isNonEmptyString(runtimeRaw.runsDir) ? String(runtimeRaw.runsDir) : "./runs",
      ledgerPath: isNonEmptyString(runtimeRaw.ledgerPath) ? String(runtimeRaw.ledgerPath) : undefined,
      ...(transportModeRaw ? { transportMode: transportModeRaw as FactoryConfig["runtime"]["transportMode"] } : {}),
      ...(typeof runtimeRaw.useSharedAgentPool === "boolean"
        ? { useSharedAgentPool: runtimeRaw.useSharedAgentPool }
        : {}),
      silentExecMode: silentExecMode as FactoryConfig["runtime"]["silentExecMode"],
      pythonwPath: isNonEmptyString(runtimeRaw.pythonwPath) ? String(runtimeRaw.pythonwPath) : undefined,
    },
    aetherHub,
    providers: raw.providers as Record<string, ProviderConfig>,
    ...(isRecord(raw.decisionUnits)
      ? { decisionUnits: raw.decisionUnits as Record<string, DecisionUnitConfig> }
      : {}),
    ...(isRecord(raw.decisionGates)
      ? { decisionGates: raw.decisionGates as Record<string, DecisionGateConfig> }
      : {}),
    roles: raw.roles as FactoryConfig["roles"],
    ...(sharedCapabilities ? { sharedCapabilities } : {}),
    defaults,
  };

  return { valid: true, issues: [], config };
}

function isInstant(value: unknown): value is string {
  return typeof value === "string" && /T.*(Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value));
}

function validateCheckOrder(checks: unknown, prefix: string, issues: ValidationIssue[]): void {
  if (!Array.isArray(checks) || !checks.some(c => c?.requires?.length)) return;
  const positions = new Map<string, number>();
  checks.forEach((check, index) => {
    if (isRecord(check) && isNonEmptyString(check.name)) {
      positions.set(check.name, positions.has(check.name) ? Infinity : index);
    }
  });
  for (const [index, check] of checks.entries()) {
    if (!isRecord(check) || !isNonEmptyString(check.name)) continue;
    if (isStringArray(check.requires) && check.requires.some(name => (positions.get(name) ?? Infinity) >= index)) {
      issues.push({ path: `${prefix}.deterministic[${index}].requires`, message: "Expected unique earlier deterministic checks" });
    }
  }
}

function validateGatesObject(gates: unknown, prefix: string, issues: ValidationIssue[]): void {
  if (!isRecord(gates)) {
    issues.push({ path: prefix, message: "Must be an object declaring deterministic/holdout/review gates" });
    return;
  }
  for (const layer of ["deterministic", "holdout"]) {
    const list = gates[layer];
    if (!Array.isArray(list)) continue;
    list.forEach((check, index) => {
      if (isRecord(check) && !isOptionalStringArray(check.inputs)) {
        issues.push({ path: `${prefix}.${layer}[${index}].inputs`, message: "Expected input ids" });
      }
    });
  }
  if (gates.deterministic !== undefined) {
    if (!Array.isArray(gates.deterministic)) {
      issues.push({ path: `${prefix}.deterministic`, message: "Must be an array" });
    } else {
      gates.deterministic.forEach((item, idx) => {
        if (!isRecord(item) || !isNonEmptyString(item.name) || !isNonEmptyString(item.command)) {
          issues.push({
            path: `${prefix}.deterministic[${idx}]`,
            message: "Each deterministic check requires non-empty 'name' and 'command'",
          });
        } else if (item.requires !== undefined && (!isStringArray(item.requires) ||
            new Set(item.requires).size !== item.requires.length)) {
          issues.push({ path: `${prefix}.deterministic[${idx}].requires`, message: "Expected distinct check names" });
        }
      });
    }
  }
  if (gates.holdout !== undefined) {
    if (!Array.isArray(gates.holdout)) {
      issues.push({ path: `${prefix}.holdout`, message: "Must be an array" });
    } else {
      gates.holdout.forEach((item, idx) => {
        if (!isRecord(item) || !isNonEmptyString(item.name)) {
          issues.push({ path: `${prefix}.holdout[${idx}]`, message: "Requires non-empty 'name'" });
          return;
        }
        if (item.type === "command") {
          if (!isNonEmptyString(item.command)) {
            issues.push({ path: `${prefix}.holdout[${idx}].command`, message: "Required when type='command'" });
          }
        } else if (item.type === "aap-recipe") {
          if (!isNonEmptyString(item.recipeId)) {
            issues.push({ path: `${prefix}.holdout[${idx}].recipeId`, message: "Required when type='aap-recipe'" });
          }
        } else {
          issues.push({
            path: `${prefix}.holdout[${idx}].type`,
            message: "Must be 'command' or 'aap-recipe'",
          });
        }
      });
    }
  }
}

export function validateProjectConfig(raw: unknown): {
  valid: boolean;
  issues: ValidationIssue[];
  project?: ProjectConfig;
} {
  const issues: ValidationIssue[] = [];
  if (!isRecord(raw)) {
    return { valid: false, issues: [{ path: "$", message: "ProjectConfig root must be an object" }] };
  }
  if (raw.apiVersion !== "software-factory/v1") {
    issues.push({ path: "apiVersion", message: "Must equal 'software-factory/v1'" });
  }
  if (raw.kind !== "ProjectConfig") {
    issues.push({ path: "kind", message: "Must equal 'ProjectConfig'" });
  }
  if (!isRecord(raw.metadata)) {
    issues.push({ path: "metadata", message: "Required object" });
  } else {
    if (!isNonEmptyString(raw.metadata.id) || !SPEC_ID_PATTERN.test(raw.metadata.id)) {
      issues.push({ path: "metadata.id", message: "Must match /^[a-z0-9][a-z0-9-_]{1,63}$/" });
    }
    if (!isNonEmptyString(raw.metadata.name)) {
      issues.push({ path: "metadata.name", message: "Required non-empty string" });
    }
    if (!isOptionalStringArray(raw.metadata.tags)) {
      issues.push({ path: "metadata.tags", message: "Must be an array of strings" });
    }
  }
  if (!isRecord(raw.target) || !isNonEmptyString(raw.target.repo)) {
    issues.push({ path: "target.repo", message: "Required non-empty repository path" });
  }
  if (raw.requiredGates !== undefined) {
    validateGatesObject(raw.requiredGates, "requiredGates", issues);
    if (isRecord(raw.requiredGates)) validateCheckOrder(raw.requiredGates.deterministic, "requiredGates", issues);
    if (isRecord(raw.requiredGates) && Object.keys(raw.requiredGates).some(k => !["deterministic", "holdout"].includes(k))) {
      issues.push({ path: "requiredGates", message: "Only deterministic and holdout checks are supported" });
    }
  }
  if (raw.externalInputs !== undefined) {
    if (!isRecord(raw.externalInputs)) {
      issues.push({ path: "externalInputs", message: "Expected input declarations" });
    } else {
      for (const [id, input] of Object.entries(raw.externalInputs)) {
        if (!SPEC_ID_PATTERN.test(id) || !isRecord(input) || !isNonEmptyString(input.owner) ||
            (input.version !== undefined && !isNonEmptyString(input.version)) ||
            (input.expiresAt !== undefined && !isInstant(input.expiresAt))) {
          issues.push({ path: `externalInputs.${id}`, message: "Invalid id, owner, version or expiration" });
        }
      }
    }
  }
  if (raw.defaults !== undefined) {
    if (!isRecord(raw.defaults)) {
      issues.push({ path: "defaults", message: "Must be an object" });
    } else {
      if (raw.defaults.pipeline !== undefined && !isNonEmptyString(raw.defaults.pipeline)) {
        issues.push({ path: "defaults.pipeline", message: "Must be a non-empty pipeline id" });
      }
      if (
        raw.defaults.riskLevel !== undefined &&
        !VALID_RISKS.includes(raw.defaults.riskLevel as RiskLevel)
      ) {
        issues.push({ path: "defaults.riskLevel", message: "Must be 'green', 'yellow', or 'red'" });
      }
      if (raw.defaults.scope !== undefined) {
        if (!isRecord(raw.defaults.scope)) {
          issues.push({ path: "defaults.scope", message: "Must be an object" });
        } else {
          if (!isOptionalStringArray(raw.defaults.scope.allowedPaths)) {
            issues.push({ path: "defaults.scope.allowedPaths", message: "Must be an array of path globs" });
          }
          if (!isOptionalStringArray(raw.defaults.scope.forbiddenPaths)) {
            issues.push({ path: "defaults.scope.forbiddenPaths", message: "Must be an array of path globs" });
          }
        }
      }
      if (raw.defaults.gates !== undefined) {
        validateGatesObject(raw.defaults.gates, "defaults.gates", issues);
      }
      if (raw.defaults.capabilities !== undefined) {
        validateCapabilities(raw.defaults.capabilities, "defaults.capabilities", issues);
      }
    }
  }
  if (issues.length > 0) {
    return { valid: false, issues };
  }
  return { valid: true, issues: [], project: raw as unknown as ProjectConfig };
}

function validateExecutionNodes(raw: unknown, issues: ValidationIssue[]): ExecutionNode[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    issues.push({ path: "executionNodes", message: "Expected an array" });
    return [];
  }
  const ids = new Set<string>();
  for (const [index, node] of raw.entries()) {
    const key = `executionNodes[${index}]`;
    if (!isRecord(node) || !isNonEmptyString(node.id) || !SPEC_ID_PATTERN.test(node.id) || ids.has(node.id)) {
      issues.push({ path: key, message: "Expected a unique node id" });
      continue;
    }
    ids.add(node.id);
    const fields = ["kind", "id", "decisionGate"];
    if (node.kind === "resource") fields.push("capabilities");
    if (node.kind === "work_order") fields.push("specId");
    if (node.kind === "pipeline") fields.push("version", "environment", "live");
    if (node.kind === "delivery") fields.push("target");
    if (Object.keys(node).some(name => !fields.includes(name))) {
      issues.push({ path: key, message: "Unexpected execution node field" });
    }
    if (node.decisionGate !== undefined && (!isNonEmptyString(node.decisionGate) || node.kind === "resource")) {
      issues.push({ path: key, message: "Only confirmation nodes accept a named decision gate" });
    }
    const valid = node.kind === "approval" ||
      (node.kind === "work_order" && isNonEmptyString(node.specId) && SPEC_ID_PATTERN.test(node.specId)) ||
      (node.kind === "resource" && isStringArray(node.capabilities) && node.capabilities.length > 0) ||
      (node.kind === "delivery" && isNonEmptyString(node.target)) ||
      (node.kind === "pipeline" && isNonEmptyString(node.version) && isNonEmptyString(node.environment) &&
        (node.live === undefined || typeof node.live === "boolean"));
    if (!valid) issues.push({ path: key, message: "Unknown execution node kind or missing required fields" });
  }
  return raw as ExecutionNode[];
}

export function validatePipelineConfig(
  raw: unknown,
  config?: FactoryConfig
): {
  valid: boolean;
  issues: ValidationIssue[];
  pipeline?: PipelineConfig;
} {
  const issues: ValidationIssue[] = [];
  if (!isRecord(raw)) {
    return { valid: false, issues: [{ path: "$", message: "PipelineConfig root must be an object" }] };
  }
  if (raw.apiVersion !== "software-factory/v1") {
    issues.push({ path: "apiVersion", message: "Must equal 'software-factory/v1'" });
  }
  if (raw.kind !== "PipelineConfig") {
    issues.push({ path: "kind", message: "Must equal 'PipelineConfig'" });
  }
  if (!isRecord(raw.metadata)) {
    issues.push({ path: "metadata", message: "Required object" });
  } else {
    if (!isNonEmptyString(raw.metadata.id) || !SPEC_ID_PATTERN.test(raw.metadata.id)) {
      issues.push({ path: "metadata.id", message: "Must match /^[a-z0-9][a-z0-9-_]{1,63}$/" });
    }
    if (!isNonEmptyString(raw.metadata.name)) {
      issues.push({ path: "metadata.name", message: "Required non-empty string" });
    }
    if (!isOptionalStringArray(raw.metadata.tags)) {
      issues.push({ path: "metadata.tags", message: "Must be an array of strings" });
    }
  }
  validateExecutionNodes(raw.executionNodes, issues);
  if (raw.stages !== undefined) {
    if (
      !Array.isArray(raw.stages) ||
      !raw.stages.every((s) => VALID_STAGES.includes(s as StageName))
    ) {
      issues.push({ path: "stages", message: `Allowed stages: ${VALID_STAGES.join(", ")}` });
    }
  }
  if (raw.roles !== undefined) {
    if (!isRecord(raw.roles)) {
      issues.push({ path: "roles", message: "Must be an object mapping planner/builder/reviewer" });
    } else if (config) {
      for (const [k, roleName] of Object.entries(raw.roles)) {
        if (typeof roleName !== "string" || !config.roles[roleName]) {
          issues.push({
            path: `roles.${k}`,
            message: `Unknown role '${String(roleName)}' in FactoryConfig`,
          });
        }
      }
    }
  }
  if (raw.reasoningEffort !== undefined && !isValidReasoningEffort(raw.reasoningEffort)) {
    issues.push({
      path: "reasoningEffort",
      message: `Must be one of: ${VALID_REASONING_EFFORTS.join(", ")}`,
    });
  }
  if (raw.roleOverrides !== undefined) {
    if (!isRecord(raw.roleOverrides)) {
      issues.push({ path: "roleOverrides", message: "Must be an object" });
    } else {
      const providerIds = config ? new Set(Object.keys(config.providers)) : undefined;
      for (const [roleKey, ov] of Object.entries(raw.roleOverrides)) {
        if (!isRecord(ov)) {
          issues.push({ path: `roleOverrides.${roleKey}`, message: "Must be an object" });
          continue;
        }
        if (ov.primary !== undefined) {
          validateRoleTarget(ov.primary, `roleOverrides.${roleKey}.primary`, providerIds, issues);
        }
        if (ov.fallback !== undefined) {
          if (!Array.isArray(ov.fallback)) {
            issues.push({ path: `roleOverrides.${roleKey}.fallback`, message: "Must be an array" });
          } else {
            ov.fallback.forEach((fb, idx) => {
              validateRoleTarget(fb, `roleOverrides.${roleKey}.fallback[${idx}]`, providerIds, issues);
            });
          }
        }
        if (ov.model !== undefined && !isNonEmptyString(ov.model)) {
          issues.push({ path: `roleOverrides.${roleKey}.model`, message: "Must be a non-empty string when set" });
        }
        if (ov.reasoningEffort !== undefined && !isValidReasoningEffort(ov.reasoningEffort)) {
          issues.push({
            path: `roleOverrides.${roleKey}.reasoningEffort`,
            message: `Must be one of: ${VALID_REASONING_EFFORTS.join(", ")}`,
          });
        }
        validateCapabilities(ov.capabilities, `roleOverrides.${roleKey}.capabilities`, issues);
      }
    }
  }
  if (issues.length > 0) {
    return { valid: false, issues };
  }
  return { valid: true, issues: [], pipeline: raw as unknown as PipelineConfig };
}

function firstIdenticalCheck(check: unknown, index: number, all: unknown[]): boolean {
  return all.findIndex(other => isDeepStrictEqual(other, check)) === index;
}

export function loadProjectConfig(projectPath: string): ProjectConfig {
  const absPath = path.resolve(projectPath);
  const parsed = parseStructuredFile(absPath);
  const res = validateProjectConfig(parsed);
  if (!res.valid || !res.project) {
    const detail = res.issues.map((i) => `  - ${i.path}: ${i.message}`).join("\n");
    throw new Error(`Invalid ProjectConfig (${absPath}):\n${detail}`);
  }
  const project = res.project;
  const repoDir = project.target.repo;
  if (repoDir && fs.existsSync(repoDir)) {
    const nativeProjectYaml = path.join(repoDir, ".software-factory", "project.yaml");
    if (fs.existsSync(nativeProjectYaml) && path.resolve(nativeProjectYaml) !== absPath) {
      const nativeRaw = parseStructuredFile(nativeProjectYaml);
      const nativeCheck = validateProjectConfig(nativeRaw);
      if (nativeCheck.valid && nativeCheck.project) {
        const np = nativeCheck.project;
        return {
          ...np,
          ...project,
          ...((np.requiredGates || project.requiredGates) ? {
            requiredGates: {
              deterministic: [...(np.requiredGates?.deterministic ?? []), ...(project.requiredGates?.deterministic ?? [])].filter(firstIdenticalCheck),
              holdout: [...(np.requiredGates?.holdout ?? []), ...(project.requiredGates?.holdout ?? [])].filter(firstIdenticalCheck),
            },
          } : {}),
          ...((np.externalInputs || project.externalInputs) ? {
            externalInputs: { ...np.externalInputs, ...project.externalInputs },
          } : {}),
          metadata: {
            ...np.metadata,
            ...project.metadata,
            integrationMode: project.metadata.integrationMode ?? "factory-native",
          },
          target: {
            ...np.target,
            ...project.target,
            repo: project.target.repo,
          },
          defaults: {
            ...(np.defaults ?? {}),
            ...(project.defaults ?? {}),
          },
        };
      }
      if (isRecord(nativeRaw) && (nativeRaw.requiredGates || nativeRaw.externalInputs)) {
        throw new Error("Invalid native project verification policy");
      }
    }
  }
  return project;
}

export function loadPipelineConfig(pipelinePath: string, config?: FactoryConfig): PipelineConfig {
  const absPath = path.resolve(pipelinePath);
  const parsed = parseStructuredFile(absPath);
  const res = validatePipelineConfig(parsed, config);
  if (!res.valid || !res.pipeline) {
    const detail = res.issues.map((i) => `  - ${i.path}: ${i.message}`).join("\n");
    throw new Error(`Invalid PipelineConfig (${absPath}):\n${detail}`);
  }
  return res.pipeline;
}

export function findStructuredFileById(dir: string, id: string): string | undefined {
  if (!fs.existsSync(dir)) return undefined;
  for (const ext of [".yaml", ".yml", ".json"]) {
    const candidate = path.join(dir, `${id}${ext}`);
    if (fs.existsSync(candidate)) return candidate;
  }
  const subDir = path.join(dir, id);
  if (fs.existsSync(subDir) && fs.statSync(subDir).isDirectory()) {
    for (const base of ["project", "pipeline", "profile"]) {
      for (const ext of [".yaml", ".yml", ".json"]) {
        const candidate = path.join(subDir, `${base}${ext}`);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

export interface ResolveWorkOrderOptions {
  projectsDir?: string;
  pipelinesDir?: string;
  project?: ProjectConfig;
  pipeline?: PipelineConfig;
}

export interface ResolvedWorkOrderResult {
  spec: WorkOrder;
  project?: ProjectConfig;
  pipeline?: PipelineConfig;
  projectId?: string;
  pipelineId?: string;
}

function mergeCapabilitiesStrict(
  ...layers: Array<RoleCapabilities | undefined>
): RoleCapabilities | undefined {
  const present = layers.filter((l): l is RoleCapabilities => Boolean(l));
  if (present.length === 0) return undefined;

  let toolsAllow: string[] | undefined;
  const toolsDeny: string[] = [];
  let mcpAllow: string[] | undefined;
  const mcpDeny: string[] = [];
  const skillsMap = new Map<string, RoleSkillRef>();
  let readDirs: string[] | undefined;
  let writeDirs: string[] | undefined;
  const denyDirs: string[] = [];

  for (const cap of present) {
    if (cap.tools?.allow !== undefined) toolsAllow = cap.tools.allow;
    if (cap.tools?.deny) toolsDeny.push(...cap.tools.deny);
    if (cap.mcpServers?.allow !== undefined) mcpAllow = cap.mcpServers.allow;
    if (cap.mcpServers?.deny) mcpDeny.push(...cap.mcpServers.deny);
    for (const s of normalizeSkills(cap.skills)) {
      skillsMap.set(s.name, s);
    }
    if (cap.directories?.read !== undefined) readDirs = cap.directories.read;
    if (cap.directories?.write !== undefined) writeDirs = cap.directories.write;
    if (cap.directories?.deny) denyDirs.push(...cap.directories.deny);
  }

  return {
    ...(toolsAllow !== undefined || toolsDeny.length > 0
      ? {
          tools: {
            ...(toolsAllow !== undefined ? { allow: toolsAllow } : {}),
            ...(toolsDeny.length > 0 ? { deny: dedupe(toolsDeny) } : {}),
          },
        }
      : {}),
    ...(mcpAllow !== undefined || mcpDeny.length > 0
      ? {
          mcpServers: {
            ...(mcpAllow !== undefined ? { allow: mcpAllow } : {}),
            ...(mcpDeny.length > 0 ? { deny: dedupe(mcpDeny) } : {}),
          },
        }
      : {}),
    ...(skillsMap.size > 0 ? { skills: Array.from(skillsMap.values()) } : {}),
    ...(readDirs !== undefined || writeDirs !== undefined || denyDirs.length > 0
      ? {
          directories: {
            ...(readDirs !== undefined ? { read: readDirs } : {}),
            ...(writeDirs !== undefined ? { write: writeDirs } : {}),
            ...(denyDirs.length > 0 ? { deny: dedupe(denyDirs) } : {}),
          },
        }
      : {}),
  };
}

function mergeRoleOverrides(
  pipelineOverrides?: Record<string, RoleOverride>,
  projectCaps?: RoleCapabilities,
  workOrderOverrides?: Record<string, RoleOverride>
): Record<string, RoleOverride> | undefined {
  const keys = new Set<string>([
    ...Object.keys(pipelineOverrides ?? {}),
    ...Object.keys(workOrderOverrides ?? {}),
  ]);
  if (projectCaps) {
    keys.add("planner");
    keys.add("builder");
    keys.add("reviewer");
  }
  if (keys.size === 0) return undefined;

  const out: Record<string, RoleOverride> = {};
  for (const roleKey of keys) {
    const pOv = pipelineOverrides?.[roleKey];
    const wOv = workOrderOverrides?.[roleKey];
    const mergedCaps = mergeCapabilitiesStrict(pOv?.capabilities, projectCaps, wOv?.capabilities);
    const mergedInstructions = dedupe([
      ...(pOv?.persona?.instructions ?? []),
      ...(wOv?.persona?.instructions ?? []),
    ]);
    const hasPersona = Boolean(pOv?.persona || wOv?.persona);
    out[roleKey] = {
      ...(pOv?.primary || wOv?.primary ? { primary: wOv?.primary ?? pOv?.primary } : {}),
      ...(pOv?.fallback || wOv?.fallback ? { fallback: wOv?.fallback ?? pOv?.fallback } : {}),
      ...(pOv?.model || wOv?.model ? { model: wOv?.model ?? pOv?.model } : {}),
      ...(pOv?.reasoningEffort || wOv?.reasoningEffort
        ? { reasoningEffort: wOv?.reasoningEffort ?? pOv?.reasoningEffort }
        : {}),
      ...(pOv?.fromFile || wOv?.fromFile ? { fromFile: wOv?.fromFile ?? pOv?.fromFile } : {}),
      ...(pOv?.nativeAgent || wOv?.nativeAgent
        ? { nativeAgent: wOv?.nativeAgent ?? pOv?.nativeAgent }
        : {}),
      ...(hasPersona
        ? {
            persona: {
              ...(pOv?.persona?.title || wOv?.persona?.title
                ? { title: wOv?.persona?.title ?? pOv?.persona?.title }
                : {}),
              ...(pOv?.persona?.background || wOv?.persona?.background
                ? { background: wOv?.persona?.background ?? pOv?.persona?.background }
                : {}),
              ...(mergedInstructions.length > 0 ? { instructions: mergedInstructions } : {}),
            },
          }
        : {}),
      ...(mergedCaps ? { capabilities: mergedCaps } : {}),
    };
  }
  return out;
}

export function validateWorkOrder(
  raw: unknown,
  config?: FactoryConfig,
  resolveOpts?: ResolveWorkOrderOptions
): {
  valid: boolean;
  issues: ValidationIssue[];
  spec?: WorkOrder;
  project?: ProjectConfig;
  pipeline?: PipelineConfig;
  projectId?: string;
  pipelineId?: string;
} {
  const issues: ValidationIssue[] = [];
  if (!isRecord(raw)) {
    return { valid: false, issues: [{ path: "$", message: "WorkOrder root must be an object" }] };
  }

  if (raw.apiVersion !== "software-factory/v1") {
    issues.push({ path: "apiVersion", message: "Must equal 'software-factory/v1'" });
  }
  if (raw.kind !== "WorkOrder") {
    issues.push({ path: "kind", message: "Must equal 'WorkOrder'" });
  }

  if (raw.visualAcceptance !== undefined && !validVisualOrder(raw.visualAcceptance)) {
    issues.push({ path: "visualAcceptance", message: "Expected required: true and optional unique state IDs. Decisions belong to the trusted host." });
  }
  let execution: WorkOrder["execution"];
  if (raw.execution !== undefined) {
    const config = raw.execution;
    if (!isRecord(config) || Object.keys(config).some(key => key !== "mode")) {
      issues.push({ path: "execution", message: "Expected an object containing only mode" });
    } else if (config.mode === "native" || config.mode === "managed" || config.mode === "auto") {
      execution = { mode: config.mode };
    } else {
      issues.push({ path: "execution.mode", message: "Expected native, managed or auto" });
    }
  }

  // Optional Project reference
  let projectId: string | undefined;
  let project: ProjectConfig | undefined = resolveOpts?.project;
  if (raw.project !== undefined) {
    if (!isNonEmptyString(raw.project) || !SPEC_ID_PATTERN.test(raw.project)) {
      issues.push({
        path: "project",
        message: "Must be a valid project id matching /^[a-z0-9][a-z0-9-_]{1,63}$/",
      });
    } else {
      projectId = raw.project.trim();
      if (!project && resolveOpts?.projectsDir) {
        const projFile = findStructuredFileById(resolveOpts.projectsDir, projectId);
        if (!projFile) {
          issues.push({
            path: "project",
            message: `Project '${projectId}' not found in ${resolveOpts.projectsDir}`,
          });
        } else {
          try {
            project = loadProjectConfig(projFile);
          } catch (err) {
            issues.push({
              path: "project",
              message: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
    }
  } else if (project) {
    projectId = project.metadata.id;
  }

  // Optional Pipeline reference (supports shorthand `pipeline: bugfix` OR object `{ ref, stages, roles, roleOverrides }`)
  let explicitPipelineRef: string | undefined;
  let inlinePipeline: WorkOrderPipelineInline | undefined;
  if (raw.pipeline !== undefined) {
    if (typeof raw.pipeline === "string") {
      if (!SPEC_ID_PATTERN.test(raw.pipeline.trim())) {
        issues.push({
          path: "pipeline",
          message: "Pipeline id must match /^[a-z0-9][a-z0-9-_]{1,63}$/",
        });
      } else {
        explicitPipelineRef = raw.pipeline.trim();
        inlinePipeline = { ref: explicitPipelineRef };
      }
    } else if (!isRecord(raw.pipeline)) {
      issues.push({ path: "pipeline", message: "Must be a pipeline id string or object" });
    } else {
      if (raw.pipeline.ref !== undefined) {
        if (!isNonEmptyString(raw.pipeline.ref) || !SPEC_ID_PATTERN.test(raw.pipeline.ref.trim())) {
          issues.push({
            path: "pipeline.ref",
            message: "Must match /^[a-z0-9][a-z0-9-_]{1,63}$/",
          });
        } else {
          explicitPipelineRef = raw.pipeline.ref.trim();
        }
      }
      if (raw.pipeline.stages !== undefined) {
        if (
          !Array.isArray(raw.pipeline.stages) ||
          !raw.pipeline.stages.every((s) => VALID_STAGES.includes(s as StageName))
        ) {
          issues.push({ path: "pipeline.stages", message: `Allowed stages: ${VALID_STAGES.join(", ")}` });
        }
      }
      if (config && isRecord(raw.pipeline.roles)) {
        for (const [k, roleName] of Object.entries(raw.pipeline.roles)) {
          if (typeof roleName !== "string" || !config.roles[roleName]) {
            issues.push({
              path: `pipeline.roles.${k}`,
              message: `Unknown role '${String(roleName)}' in FactoryConfig`,
            });
          }
        }
      }
      if (raw.pipeline.reasoningEffort !== undefined && !isValidReasoningEffort(raw.pipeline.reasoningEffort)) {
        issues.push({
          path: "pipeline.reasoningEffort",
          message: `Must be one of: ${VALID_REASONING_EFFORTS.join(", ")}`,
        });
      }
      if (isRecord(raw.pipeline.roleOverrides)) {
        const providerIds = config ? new Set(Object.keys(config.providers)) : undefined;
        for (const [roleKey, ov] of Object.entries(raw.pipeline.roleOverrides)) {
          if (!isRecord(ov)) {
            issues.push({ path: `pipeline.roleOverrides.${roleKey}`, message: "Must be an object" });
            continue;
          }
          if (ov.primary !== undefined) {
            validateRoleTarget(ov.primary, `pipeline.roleOverrides.${roleKey}.primary`, providerIds, issues);
          }
          if (ov.fallback !== undefined) {
            if (!Array.isArray(ov.fallback)) {
              issues.push({ path: `pipeline.roleOverrides.${roleKey}.fallback`, message: "Must be an array" });
            } else {
              ov.fallback.forEach((fb, idx) => {
                validateRoleTarget(fb, `pipeline.roleOverrides.${roleKey}.fallback[${idx}]`, providerIds, issues);
              });
            }
          }
          if (ov.model !== undefined && !isNonEmptyString(ov.model)) {
            issues.push({
              path: `pipeline.roleOverrides.${roleKey}.model`,
              message: "Must be a non-empty string when set",
            });
          }
          if (ov.reasoningEffort !== undefined && !isValidReasoningEffort(ov.reasoningEffort)) {
            issues.push({
              path: `pipeline.roleOverrides.${roleKey}.reasoningEffort`,
              message: `Must be one of: ${VALID_REASONING_EFFORTS.join(", ")}`,
            });
          }
          validateCapabilities(ov.capabilities, `pipeline.roleOverrides.${roleKey}.capabilities`, issues);
        }
      }
      inlinePipeline = raw.pipeline as unknown as WorkOrderPipelineInline;
    }
  }

  const pipelineId = explicitPipelineRef ?? project?.defaults?.pipeline;
  let pipeline: PipelineConfig | undefined = resolveOpts?.pipeline;
  if (!pipeline && pipelineId && resolveOpts?.pipelinesDir) {
    const plFile = findStructuredFileById(resolveOpts.pipelinesDir, pipelineId);
    if (!plFile) {
      if (explicitPipelineRef) {
        issues.push({
          path: "pipeline",
          message: `Pipeline '${pipelineId}' not found in ${resolveOpts.pipelinesDir}`,
        });
      }
    } else {
      try {
        pipeline = loadPipelineConfig(plFile, config);
      } catch (err) {
        issues.push({
          path: "pipeline",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  if (!isRecord(raw.metadata)) {
    issues.push({ path: "metadata", message: "Required object" });
  } else {
    if (!isNonEmptyString(raw.metadata.id) || !SPEC_ID_PATTERN.test(raw.metadata.id)) {
      issues.push({
        path: "metadata.id",
        message: "Must match /^[a-z0-9][a-z0-9-_]{1,63}$/",
      });
    }
    if (!isNonEmptyString(raw.metadata.title)) {
      issues.push({ path: "metadata.title", message: "Required non-empty string" });
    }
    if (raw.metadata.requirementId !== undefined && !isNonEmptyString(raw.metadata.requirementId)) {
      issues.push({ path: "metadata.requirementId", message: "Expected a non-empty requirement id" });
    }
    const effectiveRisk = raw.metadata.riskLevel ?? project?.defaults?.riskLevel;
    if (!VALID_RISKS.includes(effectiveRisk as RiskLevel)) {
      issues.push({ path: "metadata.riskLevel", message: "Must be 'green', 'yellow', or 'red'" });
    }
  }

  const rawTarget = isRecord(raw.target) ? raw.target : undefined;
  const effectiveRepo =
    (rawTarget && isNonEmptyString(rawTarget.repo) ? rawTarget.repo : undefined) ??
    project?.target.repo;
  if (!isNonEmptyString(effectiveRepo)) {
    issues.push({ path: "target.repo", message: "Required non-empty repository path" });
  }

  if (!isRecord(raw.intent)) {
    issues.push({ path: "intent", message: "Required object" });
  } else {
    if (!isNonEmptyString(raw.intent.goal)) {
      issues.push({ path: "intent.goal", message: "Required non-empty goal" });
    }
    if (!isStringArray(raw.intent.requirements) || raw.intent.requirements.length === 0) {
      issues.push({ path: "intent.requirements", message: "Must have at least one requirement" });
    }
  }

  const rawScope = isRecord(raw.scope) ? raw.scope : undefined;
  const effectiveAllowedPaths =
    rawScope?.allowedPaths !== undefined
      ? rawScope.allowedPaths
      : project?.defaults?.scope?.allowedPaths;
  if (!isStringArray(effectiveAllowedPaths) || effectiveAllowedPaths.length === 0) {
    issues.push({ path: "scope.allowedPaths", message: "Must declare at least one allowed path glob" });
  }
  if (rawScope?.forbiddenPaths !== undefined && !isOptionalStringArray(rawScope.forbiddenPaths)) {
    issues.push({ path: "scope.forbiddenPaths", message: "Must be an array of path globs" });
  }

  const nodes = validateExecutionNodes(raw.executionNodes, issues);
  const inherited = validateExecutionNodes(pipeline?.executionNodes, issues);
  if (issues.length) return { valid: false, issues };
  const executionNodes = [...inherited, ...nodes];
  if (new Set(executionNodes.map(n => n.id)).size !== executionNodes.length) {
    issues.push({ path: "executionNodes", message: "Cannot replace pipeline nodes" });
  }
  for (const node of executionNodes) {
    if (node.id === "visual-acceptance" && (pipelineId === "feature-dev" || raw.visualAcceptance)) {
      issues.push({ path: "executionNodes", message: "visual-acceptance is a reserved human gate" });
    }
    if (node.kind === "work_order" && isRecord(raw.metadata) &&
        (!isNonEmptyString(raw.metadata.requirementId) || node.specId === raw.metadata.id)) {
      issues.push({ path: "executionNodes", message: "Dependencies require a requirementId and another work order id" });
    }
    if (node.decisionGate && config && !Object.hasOwn(config.decisionGates ?? {}, node.decisionGate)) {
      issues.push({ path: "executionNodes", message: "Unknown factory decision gate" });
    }
  }
  const stages = executionNodes.filter(n => n.kind === "pipeline");
  if (stages.some((n, index) => (n.live && index !== stages.length - 1) ||
      n.environment !== stages[0]?.environment || n.version !== stages[0]?.version)) {
    issues.push({ path: "executionNodes", message: "Pipeline nodes must share environment and version, with live last" });
  }
  if (executionNodes.filter(n => n.kind === "resource").length > 1) {
    issues.push({ path: "executionNodes", message: "Combine required capabilities on one resource node" });
  }
  if (raw.gates !== undefined) {
    validateGatesObject(raw.gates, "gates", issues);
  } else if (!project) {
    issues.push({ path: "gates", message: "Required object declaring deterministic/holdout/review gates" });
  }

  if (issues.length > 0) {
    return { valid: false, issues };
  }

  // Merge strictly in precedence order: Factory < Pipeline < Project < WorkOrder
  // Security monotonicity: forbiddenPaths and capability deny lists are ALWAYS unioned.
  const rawMeta = raw.metadata as Record<string, unknown>;
  const rawIntent = raw.intent as Record<string, unknown>;
  const rawGates = isRecord(raw.gates) ? (raw.gates as WorkOrder["gates"]) : undefined;
  const projGates = project?.defaults?.gates;
  const mergedForbiddenPaths = dedupe([
    ...(project?.defaults?.scope?.forbiddenPaths ?? []),
    ...(Array.isArray(rawScope?.forbiddenPaths) ? rawScope.forbiddenPaths.map(String) : []),
  ]);

  const contextFiles = dedupe([
    ...(project?.target.agentsGuide ? [project.target.agentsGuide] : []),
    ...(Array.isArray(rawIntent.contextFiles) ? rawIntent.contextFiles.map(String) : []),
  ]);

  const mergedRoleOverrides = mergeRoleOverrides(
    pipeline?.roleOverrides,
    project?.defaults?.capabilities,
    inlinePipeline?.roleOverrides
  );
  const mergedRoles =
    pipeline?.roles || inlinePipeline?.roles
      ? {
          ...(pipeline?.roles ?? {}),
          ...(inlinePipeline?.roles ?? {}),
        }
      : undefined;
  const mergedStages = inlinePipeline?.stages ?? pipeline?.stages;
  const mergedReasoningEffort = inlinePipeline?.reasoningEffort ?? pipeline?.reasoningEffort;
  const effectivePipeline: WorkOrderPipelineInline | undefined =
    pipelineId || mergedStages || mergedRoles || mergedReasoningEffort || mergedRoleOverrides
      ? {
          ...(pipelineId ? { ref: pipelineId } : {}),
          ...(mergedStages ? { stages: mergedStages } : {}),
          ...(mergedRoles ? { roles: mergedRoles } : {}),
          ...(mergedReasoningEffort ? { reasoningEffort: mergedReasoningEffort } : {}),
          ...(mergedRoleOverrides ? { roleOverrides: mergedRoleOverrides } : {}),
        }
      : undefined;

  const mergedLimits =
    pipeline?.limits || project?.defaults?.limits || isRecord(raw.limits)
      ? {
          ...(pipeline?.limits ?? {}),
          ...(project?.defaults?.limits ?? {}),
          ...(isRecord(raw.limits) ? (raw.limits as WorkOrder["limits"]) : {}),
        }
      : undefined;

  const mergedGovernance =
    pipeline?.governance || project?.defaults?.governance || isRecord(raw.governance)
      ? {
          ...(pipeline?.governance ?? {}),
          ...(project?.defaults?.governance ?? {}),
          ...(isRecord(raw.governance) ? (raw.governance as WorkOrder["governance"]) : {}),
        }
      : undefined;

  const mergedReview =
    projGates?.review || rawGates?.review
      ? {
          ...(projGates?.review ?? {}),
          ...(rawGates?.review ?? {}),
        }
      : undefined;

  function earliest(key: string, ...values: unknown[]) {
    let result: string | undefined;
    for (const value of values) {
      if (value === undefined) continue;
      if (!isInstant(value)) issues.push({ path: key, message: "Expected ISO timestamp with timezone" });
      else if (!result || Date.parse(value) < Date.parse(result)) result = value;
    }
    return result;
  }
  if (mergedLimits) {
    mergedLimits.deadlineAt = earliest("limits.deadlineAt", pipeline?.limits?.deadlineAt,
      project?.defaults?.limits?.deadlineAt, mergedLimits.deadlineAt);
  }
  if (mergedGovernance) {
    mergedGovernance.approvalExpiresAt = earliest("governance.approvalExpiresAt",
      pipeline?.governance?.approvalExpiresAt, project?.defaults?.governance?.approvalExpiresAt,
      mergedGovernance.approvalExpiresAt);
  }
  const gates: WorkOrder["gates"] = {};
  for (const layer of ["deterministic", "holdout"] as const) {
    const required = (project?.requiredGates?.[layer] ?? []).filter(firstIdenticalCheck);
    const selected = rawGates?.[layer] ?? projGates?.[layer];
    if (!required.length && !selected) continue;
    const checks = [...required];
    for (const check of selected ?? []) {
      const prior = required.find(c => c.name === check.name);
      if (!prior) checks.push(check);
      else if (!isDeepStrictEqual(prior, check)) {
        issues.push({ path: `gates.${layer}`, message: `Cannot override required check '${check.name}'` });
      }
    }
    if (new Set(required.map(c => c.name)).size !== required.length) {
      issues.push({ path: `requiredGates.${layer}`, message: "Duplicate required check name" });
    }
    for (const check of checks) {
      for (const id of check.inputs ?? []) {
        if (!Object.hasOwn(project?.externalInputs ?? {}, id)) {
          issues.push({ path: `gates.${layer}`, message: `Undeclared external input '${id}'` });
        }
      }
    }
    Object.assign(gates, { [layer]: checks });
  }
  validateCheckOrder(gates.deterministic, "gates", issues);
  if (issues.length) return { valid: false, issues };

  const spec: WorkOrder = {
    ...(validVisualOrder(raw.visualAcceptance) ? { visualAcceptance: raw.visualAcceptance } : {}),
    apiVersion: "software-factory/v1",
    kind: "WorkOrder",
    ...(execution ? { execution } : {}),
    ...(executionNodes.length ? { executionNodes } : {}),
    metadata: {
      id: String(rawMeta.id),
      title: String(rawMeta.title),
      ...(isNonEmptyString(rawMeta.requirementId) ? { requirementId: rawMeta.requirementId.trim() } : {}),
      riskLevel: (rawMeta.riskLevel ?? project?.defaults?.riskLevel) as RiskLevel,
      ...(isNonEmptyString(rawMeta.owner) ? { owner: String(rawMeta.owner) } : {}),
      ...(Array.isArray(rawMeta.tags) ? { tags: rawMeta.tags.map(String) } : {}),
    },
    ...(projectId ? { project: projectId } : {}),
    target: {
      repo: effectiveRepo!,
      ...(isNonEmptyString(rawTarget?.baseBranch)
        ? { baseBranch: String(rawTarget.baseBranch) }
        : project?.target.baseBranch
          ? { baseBranch: project.target.baseBranch }
          : {}),
      ...(isNonEmptyString(rawTarget?.branchPrefix)
        ? { branchPrefix: String(rawTarget.branchPrefix) }
        : project?.target.branchPrefix
          ? { branchPrefix: project.target.branchPrefix }
          : {}),
    },
    intent: {
      goal: String(rawIntent.goal),
      requirements: (rawIntent.requirements as string[]).slice(),
      ...(Array.isArray(rawIntent.nonGoals) ? { nonGoals: rawIntent.nonGoals.map(String) } : {}),
      ...(contextFiles.length > 0 ? { contextFiles } : {}),
    },
    scope: {
      allowedPaths: (effectiveAllowedPaths as string[]).slice(),
      ...(mergedForbiddenPaths.length > 0 ? { forbiddenPaths: mergedForbiddenPaths } : {}),
    },
    ...(effectivePipeline ? { pipeline: effectivePipeline } : {}),
    gates: {
      ...gates,
      ...(mergedReview ? { review: mergedReview } : {}),
    },
    ...(mergedLimits ? { limits: mergedLimits } : {}),
    ...(mergedGovernance ? { governance: mergedGovernance } : {}),
  };

  return {
    valid: true,
    issues: [],
    spec,
    project,
    pipeline,
    projectId,
    pipelineId,
  };
}

export function loadFactoryConfig(
  configPath: string,
  opts?: LoadFactoryConfigOptions
): FactoryConfig {
  const absPath = path.resolve(configPath);
  const parsed = parseStructuredFile(absPath);
  let effectiveRaw: unknown = parsed;

  if (isRecord(parsed)) {
    const runtimeRaw = isRecord(parsed.runtime) ? parsed.runtime : undefined;
    const useSharedFlag =
      typeof runtimeRaw?.useSharedAgentPool === "boolean"
        ? runtimeRaw.useSharedAgentPool
        : undefined;
    const poolPath = resolveSharedAgentPoolPath(absPath, opts, useSharedFlag);
    if (poolPath) {
      const pool = loadSharedAgentPool(poolPath);
      const transportMode =
        runtimeRaw?.transportMode === "aether-hub" || runtimeRaw?.transportMode === "local-only"
          ? (runtimeRaw.transportMode as TransportMode)
          : undefined;
      const inherited: Record<string, ProviderConfig> = {};
      for (const [id, prov] of Object.entries(pool.providers)) {
        if (isProviderCompatibleWithTransport(prov, transportMode)) {
          inherited[id] = prov;
        }
      }
      const localProviders = isRecord(parsed.providers)
        ? (parsed.providers as Record<string, ProviderConfig>)
        : {};
      const inheritedDecisionUnits = pool.decisionUnits ?? {};
      const localDecisionUnits = isRecord(parsed.decisionUnits)
        ? (parsed.decisionUnits as Record<string, DecisionUnitConfig>)
        : {};
      const mergedDecisionUnits = {
        ...inheritedDecisionUnits,
        ...localDecisionUnits,
      };
      effectiveRaw = {
        ...parsed,
        providers: {
          ...inherited,
          ...localProviders,
        },
        ...(Object.keys(mergedDecisionUnits).length > 0
          ? { decisionUnits: mergedDecisionUnits }
          : {}),
      };
    }
  }

  const res = validateFactoryConfig(effectiveRaw);
  if (!res.valid || !res.config) {
    const detail = res.issues.map((i) => `  - ${i.path}: ${i.message}`).join("\n");
    throw new Error(`Invalid FactoryConfig (${absPath}):\n${detail}`);
  }
  return res.config;
}

export function resolveEffectiveWorkOrder(
  specPath: string,
  config?: FactoryConfig,
  resolveOpts?: ResolveWorkOrderOptions
): ResolvedWorkOrderResult {
  const absPath = path.resolve(specPath);
  const parsed = parseStructuredFile(absPath);
  const res = validateWorkOrder(parsed, config, resolveOpts);
  if (!res.valid || !res.spec) {
    const detail = res.issues.map((i) => `  - ${i.path}: ${i.message}`).join("\n");
    throw new Error(`Invalid WorkOrder (${absPath}):\n${detail}`);
  }
  return {
    spec: res.spec,
    project: res.project,
    pipeline: res.pipeline,
    projectId: res.projectId,
    pipelineId: res.pipelineId,
  };
}

export function loadWorkOrder(
  specPath: string,
  config?: FactoryConfig,
  resolveOpts?: ResolveWorkOrderOptions
): WorkOrder {
  return resolveEffectiveWorkOrder(specPath, config, resolveOpts).spec;
}

function normalizeSkills(skills: RoleCapabilities["skills"]): RoleSkillRef[] {
  if (!skills) return [];
  return skills.map((item) => (typeof item === "string" ? { name: item } : item));
}

function dedupe(arr: string[]): string[] {
  return Array.from(new Set(arr.filter((s) => s.trim().length > 0)));
}

function normalizeRoleTargetEntry(
  raw: RoleTarget,
  config: FactoryConfig,
  roleDefaultModel?: string,
  roleDefaultEffort?: ReasoningEffort,
  overrideEffort?: ReasoningEffort,
  runtimeEffortOverride?: ReasoningEffort
): ResolvedRoleTarget {
  const providerId = typeof raw === "string" ? raw : raw.provider;
  const prov = config.providers[providerId];
  const provModel =
    prov && ("model" in prov) && typeof prov.model === "string" && prov.model.trim()
      ? prov.model.trim()
      : undefined;
  const provEffort =
    prov && ("reasoningEffort" in prov) && prov.reasoningEffort
      ? prov.reasoningEffort
      : undefined;

  const targetModel = typeof raw === "string" ? undefined : raw.model?.trim() || undefined;
  const targetEffort = typeof raw === "string" ? undefined : raw.reasoningEffort;

  const model = targetModel ?? roleDefaultModel ?? provModel;
  const reasoningEffort =
    runtimeEffortOverride ?? overrideEffort ?? targetEffort ?? roleDefaultEffort ?? provEffort;

  return {
    provider: providerId,
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

export function resolveEffectiveReasoningEffort(opts: {
  configured?: ReasoningEffort;
  riskLevel: RiskLevel;
  stage: "plan" | "build" | "repair" | "review";
  round?: number;
}): ConcreteReasoningEffort {
  if (opts.configured && opts.configured !== "auto") {
    return opts.configured;
  }
  const round = opts.round ?? 1;
  if (opts.stage === "plan" || opts.stage === "review") {
    return opts.riskLevel === "green" ? "medium" : "high";
  }
  if (round >= 3) return "xhigh";
  if (round === 2) return "high";
  return opts.riskLevel === "green" ? "medium" : "high";
}

export function resolveRoleDefinition(
  config: FactoryConfig,
  roleName: string,
  override?: RoleOverride,
  configDir?: string,
  opts?: {
    pipelineEffort?: ReasoningEffort;
    runtimeEffortOverride?: ReasoningEffort;
  }
): { providers: string[]; targets: ResolvedRoleTarget[]; roleContext: ResolvedRoleContext } {
  const base: RoleProfile | undefined = config.roles[roleName];
  if (!base) {
    throw new Error(`Role '${roleName}' is not defined in FactoryConfig`);
  }

  const fromFileRaw = override?.fromFile ?? base.fromFile;
  let imported: ReturnType<typeof importNativeAgentFile> | undefined;
  if (fromFileRaw && fromFileRaw.trim()) {
    const resolvedPath =
      configDir && !path.isAbsolute(fromFileRaw)
        ? path.resolve(configDir, fromFileRaw)
        : path.resolve(fromFileRaw);
    imported = importNativeAgentFile(resolvedPath, roleName);
  }

  const primaryRaw = override?.primary ?? base.primary;
  const fallbackRaw = override?.fallback ?? base.fallback ?? [];
  const roleDefaultModel = override?.model ?? base.model;
  const roleDefaultEffort = base.reasoningEffort;
  const scopedOverrideEffort = override?.reasoningEffort ?? opts?.pipelineEffort;

  const seenTargetKeys = new Set<string>();
  const targets: ResolvedRoleTarget[] = [];
  for (const rawTarget of [primaryRaw, ...fallbackRaw]) {
    const norm = normalizeRoleTargetEntry(
      rawTarget,
      config,
      roleDefaultModel,
      roleDefaultEffort,
      scopedOverrideEffort,
      opts?.runtimeEffortOverride
    );
    const key = `${norm.provider}|${norm.model ?? ""}|${norm.reasoningEffort ?? ""}`;
    if (!seenTargetKeys.has(key)) {
      seenTargetKeys.add(key);
      targets.push(norm);
    }
  }
  const providers = dedupe(targets.map((t) => t.provider));

  const importedPersona = imported?.persona;
  const basePersona = base.persona;
  const ovPersona = override?.persona;
  const persona =
    importedPersona || basePersona || ovPersona
      ? {
          title: ovPersona?.title ?? basePersona?.title ?? importedPersona?.title ?? roleName,
          background:
            ovPersona?.background ?? basePersona?.background ?? importedPersona?.background ?? "",
          instructions: dedupe([
            ...(importedPersona?.instructions ?? []),
            ...(basePersona?.instructions ?? []),
            ...(ovPersona?.instructions ?? []),
          ]),
        }
      : undefined;

  const impCap = imported?.capabilities ?? {};
  const baseCap = base.capabilities ?? {};
  const ovCap = override?.capabilities ?? {};

  const mergedSkillsMap = new Map<string, RoleSkillRef>();
  for (const s of [
    ...normalizeSkills(impCap.skills),
    ...normalizeSkills(baseCap.skills),
    ...normalizeSkills(ovCap.skills),
  ]) {
    mergedSkillsMap.set(s.name, s);
  }

  const roleContext: ResolvedRoleContext = {
    roleName,
    nativeAgent: override?.nativeAgent ?? base.nativeAgent ?? imported?.name,
    sourceFormat: imported?.sourceFormat ?? "yaml",
    persona,
    capabilities: {
      toolsAllow: ovCap.tools?.allow ?? baseCap.tools?.allow ?? impCap.tools?.allow ?? [],
      toolsDeny: dedupe([
        ...(impCap.tools?.deny ?? []),
        ...(baseCap.tools?.deny ?? []),
        ...(ovCap.tools?.deny ?? []),
      ]),
      mcpAllow:
        ovCap.mcpServers?.allow ?? baseCap.mcpServers?.allow ?? impCap.mcpServers?.allow ?? [],
      mcpDeny: dedupe([
        ...(impCap.mcpServers?.deny ?? []),
        ...(baseCap.mcpServers?.deny ?? []),
        ...(ovCap.mcpServers?.deny ?? []),
      ]),
      skills: Array.from(mergedSkillsMap.values()),
      readDirs: ovCap.directories?.read ?? baseCap.directories?.read ?? impCap.directories?.read ?? [],
      writeDirs:
        ovCap.directories?.write ?? baseCap.directories?.write ?? impCap.directories?.write ?? [],
      denyDirs: dedupe([
        ...(impCap.directories?.deny ?? []),
        ...(baseCap.directories?.deny ?? []),
        ...(ovCap.directories?.deny ?? []),
      ]),
    },
  };

  return { providers, targets, roleContext };
}

export function resolveRoleProviders(config: FactoryConfig, roleName: string): string[] {
  return resolveRoleDefinition(config, roleName).providers;
}
