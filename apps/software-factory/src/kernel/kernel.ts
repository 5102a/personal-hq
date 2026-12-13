import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AetherHubClient } from "../aether/hub-client.js";
import { loadFactoryConfig, loadWorkOrder, resolveRoleDefinition } from "../config/loader.js";
import { loadRunState, saveRunState, writeRunReceipt } from "../engine/gate.js";
import { resumeRun, runWorkOrder } from "../engine/orchestrator.js";
import { execSilent, findPythonw } from "../exec/silent-exec.js";
import {
  buildA2aRoleMetadata,
  compileRoleForLocalCli,
  type CompiledStage,
} from "../profiles/compiler.js";
import type {
  FactoryConfig,
  FactoryEvent,
  FactoryRegistryEntry,
  FactorySummary,
  LocalCliPreset,
  ProviderConfig,
  ResolvedRoleContext,
  RunReceipt,
  RunState,
  RunStatus,
  SessionDetail,
  SessionSummary,
  SpecSummary,
} from "../types.js";
import { removeWorktree } from "../workspace/git-worktree.js";
import {
  FactoryEventBus,
  readSessionEvents,
  type EventSubscriptionFilter,
  type FactoryEventListener,
} from "./event-bus.js";
import {
  FactoryRegistryStore,
  type RegisterFactoryInput,
} from "./registry.js";
import {
  listSessionSummariesInRunsDir,
  loadSessionDetail,
  readSessionLogSafe,
  resolveRunsDirForConfig,
} from "./session-store.js";

export interface FactoryKernelOptions {
  homeDir?: string;
  autoSeedDefaultFactory?: boolean;
  defaultConfigPath?: string;
}

export interface StartSessionOptions {
  factoryId?: string;
  specPath: string;
  mode?: "run" | "plan";
  approve?: boolean;
  wait?: boolean;
  runId?: string;
}

export interface StartSessionResult {
  sessionId: string;
  factoryId: string;
  status: RunStatus;
  receipt?: RunReceipt;
}

export interface ResumeSessionOptions {
  factoryId?: string;
  approve?: boolean;
  wait?: boolean;
}

export interface ApproveSessionOptions {
  factoryId?: string;
  decision: "approve" | "reject";
  comment?: string;
  wait?: boolean;
}

export interface SanitizedFactoryConfigView {
  entry: FactoryRegistryEntry;
  config: FactoryConfig;
  resolvedRoles: Array<{
    role: string;
    providers: string[];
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
  readonly registry: FactoryRegistryStore;
  readonly eventBus: FactoryEventBus;
  private readonly activeSessions = new Map<string, ActiveSessionHandle>();

  constructor(opts?: FactoryKernelOptions) {
    this.registry = new FactoryRegistryStore({
      homeDir: opts?.homeDir,
      autoSeedDefaultFactory: opts?.autoSeedDefaultFactory,
      defaultConfigPath: opts?.defaultConfigPath,
    });
    this.eventBus = new FactoryEventBus();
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

  private getActiveRunIds(): Set<string> {
    return new Set(this.activeSessions.keys());
  }

  private resolveSpecPath(entry: FactoryRegistryEntry, specPathOrId: string): string {
    if (path.isAbsolute(specPathOrId) && fs.existsSync(specPathOrId)) {
      return specPathOrId;
    }
    if (fs.existsSync(specPathOrId)) {
      return path.resolve(specPathOrId);
    }
    const specsDir = entry.specsDir ?? path.join(path.dirname(entry.configPath), "specs");
    const directInSpecs = path.resolve(specsDir, specPathOrId);
    if (fs.existsSync(directInSpecs)) return directInSpecs;
    const withYaml = path.resolve(specsDir, `${specPathOrId}.yaml`);
    if (fs.existsSync(withYaml)) return withYaml;
    const relToConfig = path.resolve(path.dirname(entry.configPath), specPathOrId);
    if (fs.existsSync(relToConfig)) return relToConfig;
    return path.resolve(specPathOrId);
  }

  private findSessionLocation(
    sessionId: string,
    factoryId?: string
  ): { entry: FactoryRegistryEntry; config: FactoryConfig; runsDir: string; runDir: string } {
    const candidates = factoryId
      ? [this.resolveFactoryEntry(factoryId)]
      : this.registry.listEntries();

    for (const entry of candidates) {
      if (!fs.existsSync(entry.configPath)) continue;
      try {
        const config = loadFactoryConfig(entry.configPath);
        const runsDir = resolveRunsDirForConfig(config, entry.configPath);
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
    const specsDir = entry.specsDir ?? path.join(path.dirname(entry.configPath), "specs");
    const exists = fs.existsSync(entry.configPath);
    if (!exists) {
      return {
        id: entry.id,
        name: entry.name ?? entry.id,
        description: entry.description,
        configPath: entry.configPath,
        specsDir,
        runsDir: path.join(path.dirname(entry.configPath), "runs"),
        tags: entry.tags ?? [],
        enabled: entry.enabled !== false,
        exists: false,
        valid: false,
        error: `Config file not found: ${entry.configPath}`,
        providerCount: 0,
        roleCount: 0,
        specCount: 0,
        sessionCount: 0,
        activeSessions: 0,
        lastSessionAt: null,
        lastSessionStatus: null,
      };
    }

    try {
      const config = loadFactoryConfig(entry.configPath);
      const runsDir = resolveRunsDirForConfig(config, entry.configPath);
      const sessions = listSessionSummariesInRunsDir(entry.id, runsDir, this.getActiveRunIds());
      const activeCount = sessions.filter((s) => s.live || s.status === "running").length;
      const specFiles = fs.existsSync(specsDir)
        ? fs
            .readdirSync(specsDir)
            .filter((f) => f.endsWith(".yaml") || f.endsWith(".yml") || f.endsWith(".json"))
        : [];
      return {
        id: entry.id,
        name: entry.name || config.metadata.name,
        description: entry.description ?? config.metadata.description,
        configPath: entry.configPath,
        specsDir,
        runsDir,
        tags: entry.tags ?? [],
        enabled: entry.enabled !== false,
        exists: true,
        valid: true,
        providerCount: Object.keys(config.providers).length,
        roleCount: Object.keys(config.roles).length,
        specCount: specFiles.length,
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
        configPath: entry.configPath,
        specsDir,
        runsDir: path.join(path.dirname(entry.configPath), "runs"),
        tags: entry.tags ?? [],
        enabled: entry.enabled !== false,
        exists: true,
        valid: false,
        error: err instanceof Error ? err.message : String(err),
        providerCount: 0,
        roleCount: 0,
        specCount: 0,
        sessionCount: 0,
        activeSessions: 0,
        lastSessionAt: null,
        lastSessionStatus: null,
      };
    }
  }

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
      const config = loadFactoryConfig(entry.configPath);
      const configDir = path.dirname(entry.configPath);
      const rawYaml = fs.readFileSync(entry.configPath, "utf8");
      const resolvedRoles = Object.keys(config.roles).map((role) => {
        const def = resolveRoleDefinition(config, role, undefined, configDir);
        return { role, providers: def.providers, roleContext: def.roleContext };
      });
      return {
        entry,
        config: {
          ...config,
          providers: sanitizeProvidersForView(config.providers),
        },
        resolvedRoles,
        rawYaml,
      };
    },

    listSpecs: (factoryId?: string): SpecSummary[] => {
      const entry = this.resolveFactoryEntry(factoryId);
      const config = loadFactoryConfig(entry.configPath);
      const specsDir = entry.specsDir ?? path.join(path.dirname(entry.configPath), "specs");
      if (!fs.existsSync(specsDir)) return [];

      const files = fs
        .readdirSync(specsDir)
        .filter((f) => f.endsWith(".yaml") || f.endsWith(".yml") || f.endsWith(".json"))
        .sort();

      return files.map((fileName) => {
        const specPath = path.join(specsDir, fileName);
        try {
          const spec = loadWorkOrder(specPath, config);
          return {
            id: spec.metadata.id,
            title: spec.metadata.title,
            riskLevel: spec.metadata.riskLevel,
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

    validateSpec: (factoryId: string | undefined, specPathOrId: string) => {
      const entry = this.resolveFactoryEntry(factoryId);
      const config = loadFactoryConfig(entry.configPath);
      const absSpec = this.resolveSpecPath(entry, specPathOrId);
      const spec = loadWorkOrder(absSpec, config);
      return {
        valid: true,
        factoryId: entry.id,
        factory: config.metadata.name,
        specPath: absSpec,
        specId: spec.metadata.id,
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
      const config = loadFactoryConfig(entry.configPath);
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
        providers: Object.entries(config.providers).map(([id, p]) => ({
          id,
          kind: p.kind,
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
      opts?: { target?: string; stage?: CompiledStage }
    ) => {
      const entry = this.resolveFactoryEntry(factoryId);
      const configDir = path.dirname(entry.configPath);
      const config = loadFactoryConfig(entry.configPath);
      const resolved = resolveRoleDefinition(config, roleName, undefined, configDir);
      const target = opts?.target ?? "claude";
      const stage: CompiledStage = opts?.stage ?? "build";

      if (target === "aether-a2a") {
        return {
          factoryId: entry.id,
          target: "aether-a2a",
          role: roleName,
          stage,
          a2aMetadata: buildA2aRoleMetadata(resolved.roleContext, stage),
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
      const config = loadFactoryConfig(entry.configPath);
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

  readonly sessions = {
    list: (filter?: {
      factoryId?: string;
      status?: RunStatus;
      limit?: number;
    }): SessionSummary[] => {
      const entries = filter?.factoryId
        ? [this.resolveFactoryEntry(filter.factoryId)]
        : this.registry.listEntries();
      const activeIds = this.getActiveRunIds();
      const all: SessionSummary[] = [];

      for (const entry of entries) {
        if (!fs.existsSync(entry.configPath)) continue;
        try {
          const config = loadFactoryConfig(entry.configPath);
          const runsDir = resolveRunsDirForConfig(config, entry.configPath);
          all.push(...listSessionSummariesInRunsDir(entry.id, runsDir, activeIds));
        } catch {
          // Skip invalid factory configs
        }
      }

      all.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
      const filtered = filter?.status ? all.filter((s) => s.status === filter.status) : all;
      return filter?.limit && filter.limit > 0 ? filtered.slice(0, filter.limit) : filtered;
    },

    get: async (sessionId: string, factoryId?: string): Promise<SessionDetail> => {
      const loc = this.findSessionLocation(sessionId, factoryId);
      return loadSessionDetail({
        factoryId: loc.entry.id,
        config: loc.config,
        runDir: loc.runDir,
        live: this.activeSessions.has(sessionId),
      });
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
      const entry = this.resolveFactoryEntry(opts.factoryId);
      const config = loadFactoryConfig(entry.configPath);
      const absSpec = this.resolveSpecPath(entry, opts.specPath);
      const spec = loadWorkOrder(absSpec, config);
      const runsDir = resolveRunsDirForConfig(config, entry.configPath);
      const sessionId = opts.runId ?? generateSessionId(spec.metadata.id);
      const runDir = path.join(runsDir, sessionId);

      const controller = new AbortController();
      const promise = runWorkOrder({
        specPath: absSpec,
        configPath: entry.configPath,
        factoryId: entry.id,
        runId: sessionId,
        approve: opts.approve,
        dryRunPlanOnly: opts.mode === "plan",
        signal: controller.signal,
        onEvent: (type, payload) => {
          this.eventBus.emit({
            factoryId: entry.id,
            sessionId,
            runDir,
            type,
            payload,
          });
        },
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

      if (opts.wait !== false) {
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
    },

    resume: async (
      sessionId: string,
      opts?: ResumeSessionOptions
    ): Promise<StartSessionResult> => {
      if (this.activeSessions.has(sessionId)) {
        throw new Error(`Session '${sessionId}' is already running.`);
      }
      const loc = this.findSessionLocation(sessionId, opts?.factoryId);
      const controller = new AbortController();
      const promise = resumeRun({
        runId: sessionId,
        configPath: loc.entry.configPath,
        factoryId: loc.entry.id,
        approve: opts?.approve,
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
      }).finally(() => {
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
      const state = loadRunState(loc.runDir);
      if (state.status !== "paused_for_approval") {
        throw new Error(
          `Session '${sessionId}' is in status '${state.status}', not 'paused_for_approval'.`
        );
      }

      if (opts.decision === "reject") {
        const spec = loadWorkOrder(state.specPath, loc.config);
        state.status = "cancelled";
        state.error = opts.comment?.trim() || "Rejected at approval gate";
        saveRunState(loc.runDir, state);
        const ledgerPath = loc.config.runtime.ledgerPath
          ? path.isAbsolute(loc.config.runtime.ledgerPath)
            ? loc.config.runtime.ledgerPath
            : path.resolve(path.dirname(loc.entry.configPath), loc.config.runtime.ledgerPath)
          : undefined;
        const receipt = writeRunReceipt(loc.runDir, state, spec, [], [], ledgerPath);
        this.eventBus.emit({
          factoryId: loc.entry.id,
          sessionId,
          runDir: loc.runDir,
          type: "session.rejected",
          payload: { comment: opts.comment ?? "" },
        });
        return {
          sessionId,
          factoryId: loc.entry.id,
          status: "cancelled",
          receipt,
        };
      }

      this.eventBus.emit({
        factoryId: loc.entry.id,
        sessionId,
        runDir: loc.runDir,
        type: "session.approved",
        payload: { comment: opts.comment ?? "" },
      });
      return this.sessions.resume(sessionId, {
        factoryId: loc.entry.id,
        approve: true,
        wait: opts.wait,
      });
    },

    cancel: async (sessionId: string, factoryId?: string): Promise<{ sessionId: string; cancelled: boolean }> => {
      const active = this.activeSessions.get(sessionId);
      if (active) {
        active.controller.abort();
        return { sessionId, cancelled: true };
      }
      const loc = this.findSessionLocation(sessionId, factoryId);
      const state: RunState = loadRunState(loc.runDir);
      if (state.status === "paused_for_approval" || state.status === "running") {
        const spec = loadWorkOrder(state.specPath, loc.config);
        state.status = "cancelled";
        state.error = "Cancelled by operator";
        saveRunState(loc.runDir, state);
        writeRunReceipt(loc.runDir, state, spec, [], []);
        this.eventBus.emit({
          factoryId: loc.entry.id,
          sessionId,
          runDir: loc.runDir,
          type: "session.cancelled",
          payload: { reason: "operator_cancel" },
        });
        return { sessionId, cancelled: true };
      }
      return { sessionId, cancelled: false };
    },

    clean: async (
      sessionId: string,
      opts?: { factoryId?: string; deleteBranch?: boolean }
    ): Promise<{ sessionId: string; branch: string; branchDeleted: boolean }> => {
      const loc = this.findSessionLocation(sessionId, opts?.factoryId);
      const state = loadRunState(loc.runDir);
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

  readonly events = {
    subscribe: (filter: EventSubscriptionFilter, listener: FactoryEventListener): (() => void) => {
      return this.eventBus.subscribe(filter, listener);
    },
  };
}

export function createFactoryKernel(opts?: FactoryKernelOptions): SoftwareFactoryKernel {
  return new SoftwareFactoryKernel(opts);
}
