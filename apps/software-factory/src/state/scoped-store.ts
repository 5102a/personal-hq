import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { stringify as stringifyYaml } from "yaml";
import type {
  ConcreteReasoningEffort,
  HydratedContextBundle,
  HydratedContextLayer,
  PersistenceScope,
  ProjectConfig,
  ProjectIntegrationMode,
  ProviderMetricEntry,
  RolePersistentState,
  ScopeSnapshot,
} from "../types.js";
import { formatAdrsForPrompt, recallAdrs } from "./adr-store.js";

function atomicWriteText(filePath: string, text: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    fs.copyFileSync(tmp, filePath);
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
  }
}

function readJsonSafe(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function readTextSafe(filePath: string, maxChars = 24_000): string {
  if (!fs.existsSync(filePath)) return "";
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return raw.length > maxChars ? raw.slice(0, maxChars) + "\n...[truncated]" : raw;
  } catch {
    return "";
  }
}

function readRecentJsonl(filePath: string, limit = 25): Array<Record<string, unknown>> {
  if (!fs.existsSync(filePath)) return [];
  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/).filter(Boolean);
  const out: Array<Record<string, unknown>> = [];
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    try {
      const parsed = JSON.parse(lines[i]!);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        out.push(parsed as Record<string, unknown>);
      }
    } catch {
      // skip
    }
  }
  return out;
}

function appendJsonl(filePath: string, entry: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, JSON.stringify(entry) + "\n", "utf8");
}

function assertSafeSlug(id: string, label: string): string {
  const trimmed = id.trim();
  if (!trimmed || trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\")) {
    throw new Error(`Invalid ${label} id '${id}'.`);
  }
  return trimmed;
}

export interface ScopePathContext {
  homeDir: string;
  factoryRoot?: string;
  factoryId?: string;
  projectRepo?: string;
  integrationMode?: ProjectIntegrationMode;
}

export interface ScopeFiles {
  scope: PersistenceScope;
  id?: string;
  rootDir: string;
  memoryPath: string;
  contextPath: string;
  statePath: string;
  ledgerPath: string;
  integrationMode?: ProjectIntegrationMode;
  nativeDir?: string | null;
}

/**
 * Resolves the canonical filesystem paths for each of the 5 orthogonal persistence scopes:
 * global -> factory -> project -> pipeline -> role.
 */
export function resolveScopeFiles(
  scope: PersistenceScope,
  id: string | undefined,
  ctx: ScopePathContext
): ScopeFiles {
  if (scope === "global") {
    const rootDir = ctx.homeDir;
    return {
      scope,
      rootDir,
      memoryPath: path.join(rootDir, "context", "memory.md"),
      contextPath: path.join(rootDir, "context", "context.json"),
      statePath: path.join(rootDir, "state.json"),
      ledgerPath: path.join(rootDir, "ledger.jsonl"),
    };
  }
  if (!ctx.factoryRoot) {
    throw new Error(`factoryRoot is required to resolve scope '${scope}'.`);
  }
  if (scope === "factory") {
    const rootDir = ctx.factoryRoot;
    return {
      scope,
      id: ctx.factoryId,
      rootDir,
      memoryPath: path.join(rootDir, "context", "memory.md"),
      contextPath: path.join(rootDir, "context", "context.json"),
      statePath: path.join(rootDir, "state.json"),
      ledgerPath: path.join(rootDir, "ledger", "runs.jsonl"),
    };
  }
  const safeId = assertSafeSlug(id ?? "", scope);
  if (scope === "project") {
    const managedDir = path.join(ctx.factoryRoot, "projects", safeId);
    const nativeDir = ctx.projectRepo
      ? path.join(ctx.projectRepo, ".software-factory")
      : null;
    const isNative =
      ctx.integrationMode === "factory-native" ||
      Boolean(nativeDir && fs.existsSync(nativeDir));
    const memoryBase = isNative && nativeDir ? nativeDir : managedDir;
    return {
      scope,
      id: safeId,
      rootDir: managedDir,
      memoryPath: path.join(memoryBase, "memory.md"),
      contextPath: path.join(memoryBase, "context.json"),
      // Machine-local runtime state & ledger always stay under ~/.software-factory to keep Git clean
      statePath: path.join(managedDir, "state.json"),
      ledgerPath: path.join(managedDir, "ledger.jsonl"),
      integrationMode: isNative ? "factory-native" : "attached",
      nativeDir,
    };
  }
  if (scope === "pipeline") {
    const dir = path.join(ctx.factoryRoot, "pipelines", safeId);
    return {
      scope,
      id: safeId,
      rootDir: dir,
      memoryPath: path.join(dir, "memory.md"),
      contextPath: path.join(dir, "context.json"),
      statePath: path.join(dir, "state.json"),
      ledgerPath: path.join(dir, "ledger.jsonl"),
    };
  }
  // role scope
  const dir = path.join(ctx.factoryRoot, "roles", safeId);
  return {
    scope: "role",
    id: safeId,
    rootDir: dir,
    memoryPath: path.join(dir, "memory.md"),
    contextPath: path.join(dir, "context.json"),
    statePath: path.join(dir, "state.json"),
    ledgerPath: path.join(dir, "ledger.jsonl"),
  };
}

const LEGACY_PROJECT_GUIDE_CANDIDATES = [
  "AGENTS.md",
  "CLAUDE.md",
  ".cursorrules",
  ".github/copilot-instructions.md",
];

/**
 * Discovers existing agent guidance files in an attached legacy repository without mutating the repo.
 */
export function discoverBridgedProjectGuides(
  repoPath: string | undefined,
  explicitGuide?: string,
  maxCharsEach = 2200
): Array<{ path: string; excerpt: string }> {
  if (!repoPath || !fs.existsSync(repoPath)) return [];
  const candidates = Array.from(
    new Set([
      ...(explicitGuide ? [explicitGuide] : []),
      ...LEGACY_PROJECT_GUIDE_CANDIDATES,
    ])
  );
  const found: Array<{ path: string; excerpt: string }> = [];
  for (const rel of candidates) {
    const abs = path.isAbsolute(rel) ? rel : path.join(repoPath, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    const excerpt = readTextSafe(abs, maxCharsEach).trim();
    if (excerpt) {
      found.push({ path: abs, excerpt });
    }
  }
  return found;
}

export function readScopeSnapshot(
  scope: PersistenceScope,
  id: string | undefined,
  ctx: ScopePathContext,
  ledgerLimit = 20
): ScopeSnapshot {
  const files = resolveScopeFiles(scope, id, ctx);
  const bridgedGuides =
    scope === "project" && ctx.projectRepo
      ? discoverBridgedProjectGuides(ctx.projectRepo).map((g) => g.path)
      : undefined;

  return {
    scope,
    id: files.id,
    factoryId: scope === "global" ? undefined : ctx.factoryId,
    rootDir: files.rootDir,
    integrationMode: files.integrationMode,
    nativeDir: files.nativeDir,
    memoryPath: files.memoryPath,
    contextPath: files.contextPath,
    statePath: files.statePath,
    ledgerPath: files.ledgerPath,
    memory: readTextSafe(files.memoryPath),
    context: readJsonSafe(files.contextPath),
    state: readJsonSafe(files.statePath),
    recentLedger: readRecentJsonl(files.ledgerPath, ledgerLimit),
    bridgedGuides,
  };
}

export function writeScopeMemory(
  scope: PersistenceScope,
  id: string | undefined,
  ctx: ScopePathContext,
  markdown: string,
  append = false
): ScopeSnapshot {
  const files = resolveScopeFiles(scope, id, ctx);
  const next = append
    ? [readTextSafe(files.memoryPath).trim(), markdown.trim()].filter(Boolean).join("\n\n") + "\n"
    : markdown.endsWith("\n")
      ? markdown
      : markdown + "\n";
  atomicWriteText(files.memoryPath, next);
  return readScopeSnapshot(scope, id, ctx);
}

export function writeScopeContext(
  scope: PersistenceScope,
  id: string | undefined,
  ctx: ScopePathContext,
  patch: Record<string, unknown>,
  merge = true
): ScopeSnapshot {
  const files = resolveScopeFiles(scope, id, ctx);
  const current = merge ? readJsonSafe(files.contextPath) : {};
  const next = {
    ...current,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  atomicWriteText(files.contextPath, JSON.stringify(next, null, 2) + "\n");
  return readScopeSnapshot(scope, id, ctx);
}

export function updateScopeState(
  scope: PersistenceScope,
  id: string | undefined,
  ctx: ScopePathContext,
  patch: Record<string, unknown>
): Record<string, unknown> {
  const files = resolveScopeFiles(scope, id, ctx);
  const current = readJsonSafe(files.statePath);
  const next = {
    ...current,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  atomicWriteText(files.statePath, JSON.stringify(next, null, 2) + "\n");
  return next;
}

export function appendScopeLedger(
  scope: PersistenceScope,
  id: string | undefined,
  ctx: ScopePathContext,
  entry: Record<string, unknown>
): void {
  const files = resolveScopeFiles(scope, id, ctx);
  appendJsonl(files.ledgerPath, {
    ts: new Date().toISOString(),
    ...entry,
  });
}

export interface RoleInvocationRecord {
  factoryId: string;
  roleId: string;
  runId: string;
  nodeId: string;
  stage: string;
  projectId?: string;
  pipelineId?: string;
  providerId: string;
  model?: string;
  reasoningEffort?: ConcreteReasoningEffort;
  success: boolean;
  durationMs: number;
  summary?: string;
  error?: string;
  cooldownUntil?: string | null;
  worktreePath?: string;
  artifactDir?: string;
}

/**
 * Persists implicit runtime metrics & personal ledger for a Role after an execution attempt.
 */
export function recordRoleInvocation(
  ctx: ScopePathContext,
  inv: RoleInvocationRecord
): RolePersistentState {
  const files = resolveScopeFiles("role", inv.roleId, ctx);
  const raw = readJsonSafe(files.statePath) as Partial<RolePersistentState>;
  const now = new Date().toISOString();
  const prevStats = raw.stats ?? {
    totalInvocations: 0,
    successCount: 0,
    failureCount: 0,
    firstPassRate: 0,
    avgDurationMs: 0,
  };
  const totalInvocations = prevStats.totalInvocations + 1;
  const successCount = prevStats.successCount + (inv.success ? 1 : 0);
  const failureCount = prevStats.failureCount + (inv.success ? 0 : 1);
  const avgDurationMs = Math.round(
    (prevStats.avgDurationMs * prevStats.totalInvocations + inv.durationMs) / totalInvocations
  );

  const metrics: Record<string, ProviderMetricEntry> = { ...(raw.providerMetrics ?? {}) };
  const metricKey = inv.model ? `${inv.providerId}::${inv.model}` : inv.providerId;
  const curMetric = metrics[metricKey] ?? {
    success: 0,
    failure: 0,
    consecutiveFailures: 0,
    avgDurationMs: 0,
    lastUsedAt: now,
    lastError: null,
    cooldownUntil: null,
  };
  const prevMetricTotal = curMetric.success + curMetric.failure;
  const nextMetricTotal = prevMetricTotal + 1;
  metrics[metricKey] = {
    success: curMetric.success + (inv.success ? 1 : 0),
    failure: curMetric.failure + (inv.success ? 0 : 1),
    consecutiveFailures: inv.success ? 0 : curMetric.consecutiveFailures + 1,
    avgDurationMs: Math.round(
      (curMetric.avgDurationMs * prevMetricTotal + inv.durationMs) / nextMetricTotal
    ),
    lastUsedAt: now,
    lastError: inv.success ? null : (inv.error ?? "unknown error"),
    cooldownUntil:
      inv.cooldownUntil !== undefined
        ? inv.cooldownUntil
        : (curMetric.cooldownUntil ?? null),
  };

  const nextState: RolePersistentState = {
    roleId: inv.roleId,
    factoryId: inv.factoryId,
    updatedAt: now,
    stats: {
      totalInvocations,
      successCount,
      failureCount,
      firstPassRate: Number((successCount / totalInvocations).toFixed(3)),
      avgDurationMs,
    },
    providerMetrics: metrics,
  };

  atomicWriteText(files.statePath, JSON.stringify(nextState, null, 2) + "\n");
  appendJsonl(files.ledgerPath, {
    ts: now,
    runId: inv.runId,
    nodeId: inv.nodeId,
    stage: inv.stage,
    projectId: inv.projectId,
    pipelineId: inv.pipelineId,
    providerId: inv.providerId,
    model: inv.model,
    reasoningEffort: inv.reasoningEffort,
    success: inv.success,
    durationMs: inv.durationMs,
    summary: inv.summary,
    error: inv.error,
    worktreePath: inv.worktreePath,
    artifactDir: inv.artifactDir,
  });

  // Refresh short-term handoff context with latest summary
  const prevCtx = readJsonSafe(files.contextPath);
  const recentRuns = Array.isArray(prevCtx.recentRuns)
    ? (prevCtx.recentRuns as Array<Record<string, unknown>>)
    : [];
  const nextRuns = [
    {
      ts: now,
      runId: inv.runId,
      stage: inv.stage,
      projectId: inv.projectId,
      success: inv.success,
      providerId: inv.providerId,
      model: inv.model,
      summary: (inv.summary ?? inv.error ?? "").slice(0, 300),
    },
    ...recentRuns.filter((r) => r.runId !== inv.runId || r.stage !== inv.stage),
  ].slice(0, 8);
  atomicWriteText(
    files.contextPath,
    JSON.stringify(
      {
        ...prevCtx,
        roleId: inv.roleId,
        lastRunId: inv.runId,
        lastUpdatedAt: now,
        recentRuns: nextRuns,
      },
      null,
      2
    ) + "\n"
  );

  return nextState;
}

/**
 * Synchronizes active circuit cooldown state into `roles/<role>/state.json`
 * without altering existing invocation stats or schema.
 */
export function syncRoleCooldown(
  ctx: ScopePathContext,
  roleId: string,
  providerId: string,
  model: string | undefined,
  cooldownUntil: string | null,
  lastError?: string | null
): RolePersistentState {
  const files = resolveScopeFiles("role", roleId, ctx);
  const raw = readJsonSafe(files.statePath) as Partial<RolePersistentState>;
  const now = new Date().toISOString();
  const prevStats = raw.stats ?? {
    totalInvocations: 0,
    successCount: 0,
    failureCount: 0,
    firstPassRate: 0,
    avgDurationMs: 0,
  };
  const metrics: Record<string, ProviderMetricEntry> = { ...(raw.providerMetrics ?? {}) };
  const metricKey = model ? `${providerId}::${model}` : providerId;
  const curMetric = metrics[metricKey] ?? {
    success: 0,
    failure: 0,
    consecutiveFailures: 0,
    avgDurationMs: 0,
    lastUsedAt: now,
    lastError: null,
    cooldownUntil: null,
  };
  metrics[metricKey] = {
    ...curMetric,
    cooldownUntil,
    ...(lastError !== undefined ? { lastError } : {}),
  };

  const nextState: RolePersistentState = {
    roleId,
    factoryId: raw.factoryId ?? ctx.factoryId ?? "",
    updatedAt: now,
    stats: prevStats,
    providerMetrics: metrics,
  };

  atomicWriteText(files.statePath, JSON.stringify(nextState, null, 2) + "\n");
  return nextState;
}

export interface HydrateBundleInput {
  homeDir: string;
  factoryRoot: string;
  factoryId: string;
  projectId?: string;
  projectRepo?: string;
  projectIntegrationMode?: ProjectIntegrationMode;
  projectAgentsGuide?: string;
  pipelineId?: string;
  roleId: string;
  runId: string;
  nodeId: string;
  stage: string;
  queryText?: string;
  layerCharBudget?: number;
}

function clip(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  return trimmed.length > maxChars ? trimmed.slice(0, maxChars) + "\n...[truncated]" : trimmed;
}

/**
 * Hydrates a deterministic 5-layer context bundle (Global -> Factory -> Project -> Pipeline -> Role)
 * plus matching Active ADRs and bridged legacy project guides for injection into any stateless Agent.
 */
export function hydrateContextBundle(input: HydrateBundleInput): HydratedContextBundle {
  const budget = input.layerCharBudget ?? 2400;
  const ctx: ScopePathContext = {
    homeDir: input.homeDir,
    factoryRoot: input.factoryRoot,
    factoryId: input.factoryId,
    projectRepo: input.projectRepo,
    integrationMode: input.projectIntegrationMode,
  };

  const layerSpecs: Array<{ scope: PersistenceScope; id?: string }> = [
    { scope: "global" },
    { scope: "factory", id: input.factoryId },
    ...(input.projectId ? [{ scope: "project" as const, id: input.projectId }] : []),
    ...(input.pipelineId ? [{ scope: "pipeline" as const, id: input.pipelineId }] : []),
    { scope: "role", id: input.roleId },
  ];

  const layers: HydratedContextLayer[] = [];
  for (const spec of layerSpecs) {
    const snap = readScopeSnapshot(spec.scope, spec.id, ctx, 0);
    const mem = clip(snap.memory, budget);
    if (mem || Object.keys(snap.context).length > 0) {
      layers.push({
        scope: spec.scope,
        id: spec.id,
        source: snap.memoryPath,
        memory: mem,
        context: snap.context,
      });
    }
  }

  const adrs = recallAdrs(
    {
      homeDir: input.homeDir,
      factoryRoot: input.factoryRoot,
      factoryId: input.factoryId,
      projectId: input.projectId,
      projectRepo: input.projectRepo,
      nativePreferred: input.projectIntegrationMode === "factory-native",
    },
    {
      pipelineId: input.pipelineId,
      roleId: input.roleId,
      stage: input.stage,
      queryText: input.queryText,
      limit: 10,
    }
  );

  const bridgedProjectGuides = discoverBridgedProjectGuides(
    input.projectRepo,
    input.projectAgentsGuide,
    1800
  );

  const sections: string[] = [];
  for (const layer of layers) {
    const title = `### [${layer.scope.toUpperCase()}${layer.id ? `:${layer.id}` : ""}] Layered Memory & Context`;
    const parts = [title];
    if (layer.memory) parts.push(layer.memory);
    if (Object.keys(layer.context).length > 0) {
      const ctxStr = clip(JSON.stringify(layer.context, null, 2), 1200);
      parts.push("```json\n" + ctxStr + "\n```");
    }
    sections.push(parts.join("\n"));
  }

  if (bridgedProjectGuides.length > 0) {
    const guideParts = ["### Project Repository Guides (Bridged)"];
    for (const g of bridgedProjectGuides) {
      guideParts.push(`#### ${path.basename(g.path)}\n${g.excerpt}`);
    }
    sections.push(guideParts.join("\n\n"));
  }

  const adrPrompt = formatAdrsForPrompt(adrs, 3200);
  if (adrPrompt) {
    sections.push(adrPrompt);
  }

  return {
    factoryId: input.factoryId,
    projectId: input.projectId,
    pipelineId: input.pipelineId,
    roleId: input.roleId,
    runId: input.runId,
    nodeId: input.nodeId,
    layers,
    adrs,
    bridgedProjectGuides,
    renderedPromptPrefix: sections.join("\n\n"),
    createdAt: new Date().toISOString(),
  };
}

/**
 * Bootstraps or promotes a repository into `factory-native` mode by writing `<repo>/.software-factory/`.
 */
export function initializeNativeProjectDir(
  repoPath: string,
  project: ProjectConfig,
  initialMemory?: string
): { nativeDir: string; createdFiles: string[] } {
  const absRepo = path.resolve(repoPath);
  if (!fs.existsSync(absRepo)) {
    throw new Error(`Repository directory does not exist: ${absRepo}`);
  }
  const nativeDir = path.join(absRepo, ".software-factory");
  fs.mkdirSync(nativeDir, { recursive: true });
  for (const sub of ["adrs", "pipelines", "roles", "specs"]) {
    fs.mkdirSync(path.join(nativeDir, sub), { recursive: true });
  }

  const createdFiles: string[] = [];
  const nativeProject: ProjectConfig = {
    ...project,
    metadata: {
      ...project.metadata,
      integrationMode: "factory-native",
    },
    target: {
      ...project.target,
      repo: ".",
    },
  };
  const projYamlPath = path.join(nativeDir, "project.yaml");
  atomicWriteText(projYamlPath, stringifyYaml(nativeProject));
  createdFiles.push(projYamlPath);

  const memPath = path.join(nativeDir, "memory.md");
  if (!fs.existsSync(memPath) || initialMemory) {
    const content =
      initialMemory?.trim() ||
      `# ${project.metadata.name} — Project Memory\n\nRecord durable architectural constraints, testing conventions, and repository pitfalls here.\n`;
    atomicWriteText(memPath, content.endsWith("\n") ? content : content + "\n");
    createdFiles.push(memPath);
  }

  const ctxPath = path.join(nativeDir, "context.json");
  if (!fs.existsSync(ctxPath)) {
    atomicWriteText(
      ctxPath,
      JSON.stringify(
        {
          projectId: project.metadata.id,
          integrationMode: "factory-native",
          updatedAt: new Date().toISOString(),
        },
        null,
        2
      ) + "\n"
    );
    createdFiles.push(ctxPath);
  }

  const gitignorePath = path.join(nativeDir, ".gitignore");
  if (!fs.existsSync(gitignorePath)) {
    atomicWriteText(
      gitignorePath,
      "# Machine-local volatile files (never commit)\n*.tmp\nstate.json\nruns/\nworktree/\n"
    );
    createdFiles.push(gitignorePath);
  }

  return { nativeDir, createdFiles };
}
