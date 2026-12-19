#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { runFlowCommand, flowCliError } from "./compositions/cli.js";
import { configuredTraces } from "./trace/api.js";
import { traceError, traceFilters, traceIdParam } from "./trace/http.js";
import { AetherHubClient } from "./aether/hub-client.js";
import {
  loadFactoryConfig, loadProjectConfig, loadWorkOrder, parseStructuredFile, validateProjectConfig, VALID_REASONING_EFFORTS,
} from "./config/loader.js";
import {
  getDaemonStatus,
  readDaemonDescriptor,
  restartDaemon,
  startDaemonDetached,
  stopDaemon,
} from "./daemon/lifecycle.js";
import {
  computeBuildFingerprint,
  inspectVersionCoherence,
  planUpgradeOrRollback,
  readVersionHistory,
  recordVersionSnapshot,
  rollbackVersion,
} from "./daemon/version.js";
import type { DecomposeTaskInput } from "./delivery/decompose.js";
import { listSessionSummariesInRunsDir, loadSessionDetail } from "./kernel/session-store.js";
import { decorateDelivery, type DeliveryEvidence } from "./delivery/target.js";
import { PENDING_RECOVERY } from "./runtime/recovery-check.js";
import { parseWatchdogSilentTimeoutMs } from "./runtime/watchdog.js";
import { decorateNodes } from "./delivery/nodes.js";
import { checkRunId, resumeRun, runWorkOrder, verifyRevision } from "./engine/orchestrator.js";
import {
  createFactoryKernel,
  resolveKernelException,
  type ExperienceKind,
  type ExperienceStatus,
  type ExperienceTargetType,
  type OptimizationPolicy,
  type ParallelFailurePolicy,
  type ParallelTaskInput,
  type PolicyLifecycleMode,
  type ScopeOverlapPolicy,
  type SoftwareFactoryKernel,
} from "./kernel/index.js";
import type { ExceptionCategory, ExceptionSeverity } from "./runtime/exceptions.js";
import type { NotificationCategory } from "./runtime/notifier.js";
import { localMappingAgent } from "./onboarding/agent.js";
import { checkProject } from "./onboarding/check.js";
import { inside } from "./onboarding/trial.js";
import { onboardProject } from "./onboarding/map.js";
import { replayDelivery } from "./onboarding/replay.js";
import type { DeliveryTrace, DeliveryTree } from "./onboarding/model.js";
import { startMcpStdioServer } from "./mcp/index.js";
import type { CompiledStage } from "./profiles/compiler.js";
import { startFactoryServer } from "./server/index.js";
import type {
  AdrAutonomyRule,
  AdrScope,
  DecisionDownstreamTolerance,
  DecisionGateConfig,
  DecisionPrimitive,
  DecisionStrategy,
  PersistenceScope,
  ReasoningEffort,
  RiskLevel,
  ExecutionMode,
  RunReceipt,
  SessionSummary,
  RunState,
  RunStatus,
  SideEffectKind,
  TransportMode,
  WorkspaceStatus,
} from "./types.js";
import { removeWorktree } from "./workspace/git-worktree.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function findAppRoot(startDir: string): string {
  let cur = startDir;
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(cur, "package.json"))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return path.resolve(startDir, "..");
}

const APP_ROOT = findAppRoot(__dirname);
const DEFAULT_CONFIG = path.join(APP_ROOT, "factory.yaml");

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseCliArgs(argv: string[]): ParsedArgs {
  const command = argv[0] ?? "help";
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 1; i < argv.length; i++) {
    const token = argv[i]!;
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (command === "flow") {
        const key = token.slice(2, eq > 2 ? eq : undefined);
        if (!/^[a-z][a-z-]*$/.test(key) || Object.hasOwn(flags, key)) throw new Error("Invalid or repeated flow flag");
      }
      if (command === "trace" && Object.hasOwn(flags, token.slice(2, eq > 2 ? eq : undefined))) {
        throw new Error("Repeated trace flag");
      }
      if (eq > 2) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }

  return { command, positionals, flags };
}

function getStringFlag(
  flags: Record<string, string | boolean>,
  key: string,
  fallback?: string
): string | undefined {
  const v = flags[key];
  if (typeof v === "string" && v.length > 0) return v;
  return fallback;
}

function printHelp(): void {
  console.log(`Software Factory CLI (Kernel SDK + CLI + MCP + HTTP/WS Service + Web Console)

Usage:
  Official Presets, Shared Agent Pool & Multi-Factory Management:
    sf preset list
    sf preset show <preset-id>
    sf agent-pool show | path
    sf factory list
    sf factory create <id> [--preset software-dev|software-dev-local|minimal] [--transport aether-hub|local-only] [--name <name>] [--description <desc>] [--tags a,b] [--default]
    sf factory use <id>
    sf factory path [id]
    sf factory register <factory.yaml> [--id <id>] [--name <name>] [--specs-dir <dir>] [--projects-dir <dir>] [--pipelines-dir <dir>] [--runs-dir <dir>] [--default]
    sf factory unregister <id>
    sf factory inspect [id]

  Project & Pipeline Management:
    sf project onboard --repo <dir> [--sop <file.md>] [--history <references.json>] [--replay <holdout.json>] [--base-project <project.yaml>] [--agent <local-provider-id> --config <factory.yaml>]
    sf project replay --tree <onboarding-report.json> --replay <holdout.json>
    sf project check <project-id> --tree <report.json> --repo <dir> [--sop <file.md>] [--history <references.json>] --replay <holdout.json> [--base-project <project.yaml>] [--out <project.json>] [--run-checks]
    sf project list [--factory <id>]
    sf project show <project-id> [--factory <id>]
    sf project add <project-id> --repo <path> [--name <name>] [--branch main] [--pipeline feature-dev] [--risk green|yellow|red] [--test <cmd>] [--allowed <globs>] [--repo-url <url>] [--agents-guide AGENTS.md] [--tags a,b] [--factory <id>]
    sf project bootstrap <project-id> --repo <path> [--name <name>] [--factory <id>]
    sf project promote <project-id> [--factory <id>]
    sf project remove <project-id> [--factory <id>]
    sf pipeline list [--factory <id>]
    sf pipeline show <pipeline-id> [--factory <id>]

  Compositions (each command requires --factory <id> --project <id>):
    sf flow list|runs
    sf flow show <ref>
    sf flow diff <from-ref> <to-ref>
    sf flow recommend --goal <goal> --requirement <id> [--workflow-version <id>] [--spec <id>] [--inputs <json>]
    sf flow preview <ref> --goal inspect|develop|review|verify|acceptance|delivery|live --requirement <id> [--spec <id>] [--inputs <json>]
    sf flow start <ref> --goal <goal> --requirement <id> --plan-digest <digest> --request-id <id> [--spec <id>] [--inputs <json>] [--previous-run <id>]
    sf flow status <root-run-id>
    sf flow explain <root-run-id> [--node <path>]
    sf flow resume|cancel <root-run-id> --revision <number> --request-id <id>
    sf flow retry <root-run-id> --node <path> [--execute --revision <number> --retry-digest <digest> --request-id <id>]

  5-Scope Persistence, ADRs, Fast Decisions & Workspaces:
    sf scope show|memory|context <global|factory|project|pipeline|role> [id] [--factory <id>] [--set <text> | --append <text> | --file <path>]
    sf adr list [--scope global|factory|project] [--factory <id>] [--project <id>] [--query <text>]
    sf adr add --scope global|factory|project --title <title> --trigger <when> --decision <choice> [--rationale <why>] [--autonomy auto_allow|auto_deny|ask_human|escalate_human] [--factory <id>] [--project <id>]
    sf adr supersede <adr-id> --scope global|factory|project [--by <new-id>] [--factory <id>] [--project <id>]
    sf decide [--gate <gate-id> | --unit <unit-id> --kind yes_no|choose_one|score_levels --state <text> --question <q> [--options a,b,c] [--levels l1,l2,l3]] [--strategy direct|exclusive_route|...] [--factory <id>] [--project <id>]
    sf workspace list|prune [--factory <id>] [--project <id>] [--role <role>] [--include-active] [--delete-branch]
    sf artifact list [--factory <id>] [--run <run-id>] [--project <id>] [--role <role>] [--limit <n>]

  WorkOrder Dispatch & Execution (pass --factory <id> to target any factory):
    sf pa                       Read one delegated PA operation (JSON) from stdin
    sf init <spec-id> [--execution native|managed|auto] [--requirement <id>] [--factory <id>] [--project <project-id>] [--pipeline <pipeline-id>] [--effort auto|low|medium|high|xhigh|max] [--repo <path>] [--title <title>] [--goal <goal>] [--risk green|yellow|red] [--test <cmd>] [--holdout] [--visual-states <id,id>]
    sf validate <spec-path-or-id> [--factory <id> | --config <factory.yaml>]
    sf agents [--factory <id> | --config <factory.yaml>]
    sf discover [--factory <id> | --config <factory.yaml>]
    sf compile-role <role-name> [--target agy|codex|claude|aether-a2a] [--stage plan|build|review] [--model <model>] [--effort <level>] [--factory <id> | --config <factory.yaml>]
    sf plan <spec-path-or-id> [--effort <level>] [--factory <id> | --config <factory.yaml>]
    sf verify-revision <spec-path-or-id> --base-sha <sha> --head-sha <sha> [--unit <id>] [--project <id>] [--factory <id> | --config <factory.yaml>]
    sf run <spec-path-or-id> [--previous-run <run-id>] [--effort <level>] [--factory <id> | --config <factory.yaml>] [--approve] [--dry-run]
    sf resume <run-id> [--continue-plan | --approve [--compared-run <id>]] [--approval-id <id>] [--grant <ref>] [--effort <level>] [--factory <id> | --config <factory.yaml>]
    sf signals --factory <id>  (foreground, one input-readiness event per JSON line on stdin)
    sf status [run-id] [--factory <id> | --config <factory.yaml>]
    sf visual-check <run-id> --factory <id>  (read only; exits nonzero until cleared)
    sf clean <run-id> [--factory <id> | --config <factory.yaml>] [--delete-branch]
    sf doctor [--factory <id> | --config <factory.yaml>] [--live]

  Session Management:
    sf trace list (--factory <id> | --config <file>) [--project <id>] [--q <text>] [--status <status>] [--from <iso>] [--to <iso>] [--offset <n>] [--limit <n>]
    sf trace get <run-id> (--factory <id> | --config <file>) [--project <id>] [--after-seq <n>] [--limit <n>]
    sf trace replay <run-id> (--factory <id> | --config <file>) [--project <id>] [--at-seq <n>] [--after-seq <n>] [--limit <n>]
    sf trace compare <run-a> <run-b> (--factory <id> | --config <file>) [--project <id>]
    sf trace diagnose <run-id> (--factory <id> | --config <file>) [--project <id>]
    sf trace critical-path <run-id> (--factory <id> | --config <file>) [--project <id>] [--top <n>]
    sf trace cost-coverage [--factory <id> | --config <file>] [--project <id>] [--requirement <id>] [--q <text>] [--status <status>] [--from <iso>] [--to <iso>] [--limit <n>]
    sf trace sandbox-replay <run-id> (--factory <id> | --config <file>) [--project <id>] --authorized [--target-repo <dir>] [--base-sha <sha>] [--temp-root <dir>]
    sf session list [--factory <id>] [--project <project-id>] [--status <status>] [--limit <n>]
    sf session show <session-id> [--factory <id>]
    sf session events <session-id> [--after <seq>]
    sf session reconcile <session-id> --factory <id> [--confirm <snapshot-digest>]
    sf session approval-audit [--factory <id>] [--project <project-id>]
    sf session approve <session-id> [--approval-id <id>] [--grant <ref>] [--reject] [--comment <text>]
    sf session cancel <session-id>

  Service & Protocol Interfaces:
    sf serve [--host 127.0.0.1] [--port 18920] [--home <dir>] [--watchdog-silent-timeout-ms <ms>]
    sf daemon status|start|stop|restart [--host 127.0.0.1] [--port 18920] [--home <dir>] [--watchdog-silent-timeout-ms <ms>] [--json]
    sf version check|history|rollback [--id <snapshot-id>] [--version <ver>] [--dry-run] [--home <dir>] [--json]
    sf mcp [--home <dir>]
    sf --version [--json]

  Autonomous Runtime & Requirement Decomposition:
    sf scheduler status|tick [--home <dir>]
    sf pool status|reset <key> [--home <dir>]
    sf exceptions list|ack <id>|resolve <id> --action <action> [--factory <id>] [--project <id>] [--category <cat>] [--severity <sev>] [--all] [--note <text>] [--replan-hint <text>]
    sf notifications list|read <id>|read-all [--unread] [--limit <n>] [--category <cat>] [--factory <id>]
    sf requirement decompose <req-id> --project <id> [--factory <id>] [--risk green|yellow|red] [--no-enqueue] [--overwrite] [--goal <text>] [--tasks <json>]
    sf parallel plan --project <id> --requirement <id> (--nodes <json> | --file <path>) [--plan-id <id>] [--failure-policy isolate|fail_fast] [--overlap-policy auto_serialize|shared_lock] [--base-sha <sha>] [--factory <id>]
    sf parallel list [--factory <id>] [--project <id>]
    sf parallel status <plan-id> [--factory <id>]
    sf parallel run <plan-id> [--factory <id>] [--step] [--max-concurrency <n>] [--approve] [--integrate]
    sf parallel integrate <plan-id> [--factory <id>] [--branch-prefix <prefix>] [--checks <json>]
    sf parallel rollback <plan-id> --task <task-id> [--factory <id>] [--no-preserve-worktrees]

  Self-Learning & Optimization (v0.9):
    sf opt readiness [--factory <id>] [--project <id>] [--min-samples <n>] [--min-total <n>]
    sf opt profiles [--factory <id>] [--project <id>] [--cached] [--exclude-synthetic] [--exclude-incomplete]
    sf opt evaluate <policy-id> [--factory <id>] [--project <id>] [--min-confidence <n>] [--max-repair-rounds <n>] [--skip-nodes a,b]
    sf opt policy list|register <id>|mode <id> <disabled|shadow|active|rolled_back>|activate <id>|shadow <id>|disable <id>|rollback [<id>] [--confirm] [--factory <id>] [--project <id>]
    sf opt experience list|extract|approve <id>|reject <id>|rollback <id> [--factory <id>] [--project <id>] [--status <status>] [--target memory|adr] [--scope <scope>] [--reason <text>]
    sf opt calibrate [--factory <id>] [--project <id>] [--min-confidence <n>]
    sf opt workflow-advice [--factory <id>] [--project <id>] [--pipeline <id>] [--top <n>]
`);
}

function splitCsv(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function parseEffortFlag(flags: Record<string, string | boolean>): ReasoningEffort | undefined {
  const raw = getStringFlag(flags, "effort") ?? getStringFlag(flags, "reasoning-effort");
  if (!raw) return undefined;
  if (!VALID_REASONING_EFFORTS.includes(raw as ReasoningEffort)) {
    throw new Error(`Invalid --effort '${raw}'. Allowed: ${VALID_REASONING_EFFORTS.join(", ")}.`);
  }
  return raw as ReasoningEffort;
}

function cmdInit(
  kernel: SoftwareFactoryKernel,
  specId: string,
  flags: Record<string, string | boolean>
): void {
  const factoryId = getStringFlag(flags, "factory");
  const created = kernel.factories.createSpec(factoryId, {
    id: specId,
    ...(flags["visual-states"] !== undefined ? {
      visualAcceptance: { required: true, states: splitCsv(getStringFlag(flags, "visual-states")) ?? [] },
    } : {}),
    execution: flags.execution === undefined ? undefined : { mode: flags.execution as ExecutionMode },
    requirementId: getStringFlag(flags, "requirement"),
    project: getStringFlag(flags, "project"),
    pipeline: getStringFlag(flags, "pipeline"),
    reasoningEffort: parseEffortFlag(flags),
    repo: getStringFlag(flags, "repo"),
    baseBranch: getStringFlag(flags, "branch"),
    title: getStringFlag(flags, "title"),
    goal: getStringFlag(flags, "goal"),
    riskLevel: getStringFlag(flags, "risk") as RiskLevel | undefined,
    allowedPaths: splitCsv(getStringFlag(flags, "allowed")),
    forbiddenPaths: splitCsv(getStringFlag(flags, "forbidden")),
    testCommand: getStringFlag(flags, "test"),
    createHoldout: Boolean(flags.holdout),
    overwrite: Boolean(flags.overwrite),
  });

  console.log(`Created declarative WorkOrder (factory=${created.factoryId}): ${created.specPath}`);
  if (created.holdoutPath) {
    console.log(`Created isolated Holdout check: ${created.holdoutPath}`);
  }
}

function resolveFactoryOrConfig(
  kernel: SoftwareFactoryKernel,
  flags: Record<string, string | boolean>
): { factoryId?: string; configPath?: string } {
  const explicitFactory = getStringFlag(flags, "factory");
  const explicitConfig = getStringFlag(flags, "config");
  if (explicitConfig) {
    const abs = path.resolve(explicitConfig);
    const matched = kernel.registry.findByConfigPath(abs);
    return { factoryId: matched?.id, configPath: abs };
  }
  if (explicitFactory) {
    return { factoryId: explicitFactory };
  }
  const defId = kernel.factories.getDefaultId();
  if (defId) {
    return { factoryId: defId };
  }
  return { configPath: DEFAULT_CONFIG };
}

function printReceiptSummary(receipt: RunReceipt): void {
  console.log(JSON.stringify(receipt, null, 2));
}

async function cmdStatusExplicitConfig(runId: string | undefined, configPath: string, homeDir: string) {
  const absConfig = path.resolve(configPath);
  const config = loadFactoryConfig(absConfig);
  const runsDir = path.isAbsolute(config.runtime.runsDir)
    ? config.runtime.runsDir
    : path.resolve(path.dirname(absConfig), config.runtime.runsDir);

  if (!fs.existsSync(runsDir)) {
    console.log("No runs yet.");
    return;
  }

  if (runId) {
    checkRunId(runId);
    const dir = path.join(runsDir, runId);
    const detail = await loadSessionDetail({ runDir: dir, config, factoryId: config.metadata.name, homeDir, live: false, skipExtras: true });
    decorateNodes(detail, dir, config);
    await decorateDelivery(detail, dir, { configPath: absConfig, homeDir });
    printStatus(detail.state, detail.receipt, detail.summary.actions, detail.summary.health, detail.deliveryEvidence, detail.progress?.visualAcceptance);
    return;
  }
  const summary = listSessionSummariesInRunsDir(config.metadata.name, runsDir, new Set(), homeDir)
    .map(({ sessionId, specId, status, currentStage, repairRound, updatedAt, health, actions }) =>
      ({ runId: sessionId, specId, status, stage: currentStage, repairRound, updatedAt, health, actions }));
  console.log(JSON.stringify(summary, null, 2));
}

function printStatus(
  state: RunState,
  receipt: RunReceipt | null,
  actions?: SessionSummary["actions"],
  health?: SessionSummary["health"],
  deliveryEvidence?: DeliveryEvidence,
  visualAcceptance?: RunReceipt["visualAcceptance"]
) {
  const current = receipt?.status === state.status && receipt.runId === state.runId ? receipt : state;
  const nextAction = visualAcceptance?.cleared && visualAcceptance.required
    ? "Visual gate cleared. Check delivery and live evidence."
    : actions?.nextAction;
  console.log(JSON.stringify({
    ...current,
    ...(visualAcceptance ? { visualAcceptance } : {}),
    health, actions, deliveryEvidence,
    ...(nextAction ? { nextAction } : {}),
  }, null, 2));
}

async function handlePresetCommand(
  kernel: SoftwareFactoryKernel,
  parsed: ParsedArgs
): Promise<void> {
  const sub = parsed.positionals[0] ?? "list";
  switch (sub) {
    case "list": {
      console.log(JSON.stringify({ presets: kernel.presets.list() }, null, 2));
      return;
    }
    case "show": {
      const id = parsed.positionals[1];
      if (!id) throw new Error("Missing <preset-id>");
      console.log(JSON.stringify(kernel.presets.get(id), null, 2));
      return;
    }
    default:
      throw new Error(`Unknown preset subcommand '${sub}'. Use list|show.`);
  }
}

async function handleFactoryCommand(
  kernel: SoftwareFactoryKernel,
  parsed: ParsedArgs
): Promise<void> {
  const sub = parsed.positionals[0] ?? "list";
  switch (sub) {
    case "list": {
      console.log(
        JSON.stringify(
          {
            defaultFactoryId: kernel.factories.getDefaultId() ?? null,
            registryPath: kernel.registry.registryPath,
            factories: kernel.factories.list(),
          },
          null,
          2
        )
      );
      return;
    }
    case "create": {
      const id = parsed.positionals[1];
      if (!id) throw new Error("Missing <factory-id>");
      const summary = kernel.factories.create({
        id,
        name: getStringFlag(parsed.flags, "name"),
        description: getStringFlag(parsed.flags, "description"),
        preset: getStringFlag(parsed.flags, "preset"),
        transportMode: getStringFlag(parsed.flags, "transport") as TransportMode | undefined,
        tags: splitCsv(getStringFlag(parsed.flags, "tags")),
        setDefault: Boolean(parsed.flags.default || parsed.flags["set-default"]),
        overwrite: Boolean(parsed.flags.overwrite),
      });
      console.log(JSON.stringify(summary, null, 2));
      return;
    }
    case "use": {
      const id = parsed.positionals[1];
      if (!id) throw new Error("Missing <factory-id>");
      console.log(JSON.stringify(kernel.factories.setDefault(id), null, 2));
      return;
    }
    case "path": {
      const id = parsed.positionals[1] ?? getStringFlag(parsed.flags, "factory");
      console.log(JSON.stringify(kernel.factories.getPath(id), null, 2));
      return;
    }
    case "register": {
      const cfgPath = parsed.positionals[1];
      if (!cfgPath) throw new Error("Missing <factory.yaml> path");
      const summary = kernel.factories.register({
        id: getStringFlag(parsed.flags, "id"),
        configPath: cfgPath,
        name: getStringFlag(parsed.flags, "name"),
        description: getStringFlag(parsed.flags, "description"),
        specsDir: getStringFlag(parsed.flags, "specs-dir"),
        projectsDir: getStringFlag(parsed.flags, "projects-dir"),
        pipelinesDir: getStringFlag(parsed.flags, "pipelines-dir"),
        runsDir: getStringFlag(parsed.flags, "runs-dir"),
        tags: splitCsv(getStringFlag(parsed.flags, "tags")),
        setDefault: Boolean(parsed.flags.default || parsed.flags["set-default"]),
      });
      console.log(JSON.stringify(summary, null, 2));
      return;
    }
    case "unregister": {
      const id = parsed.positionals[1];
      if (!id) throw new Error("Missing <factory-id>");
      const removed = kernel.factories.unregister(id);
      console.log(JSON.stringify({ factoryId: id, removed }, null, 2));
      if (!removed) process.exitCode = 1;
      return;
    }
    case "inspect": {
      const id = parsed.positionals[1] ?? getStringFlag(parsed.flags, "factory");
      const cfg = kernel.factories.getConfig(id);
      const specs = kernel.factories.listSpecs(cfg.entry.id);
      const projects = kernel.projects.list(cfg.entry.id);
      const pipelines = kernel.pipelines.list(cfg.entry.id);
      console.log(
        JSON.stringify(
          {
            entry: cfg.entry,
            providers: cfg.config.providers,
            roles: cfg.resolvedRoles,
            sharedCapabilities: cfg.config.sharedCapabilities ?? [],
            defaults: cfg.config.defaults,
            projects,
            pipelines,
            specs,
          },
          null,
          2
        )
      );
      return;
    }
    default:
      throw new Error(
        `Unknown factory subcommand '${sub}'. Use list|create|use|path|register|unregister|inspect.`
      );
  }
}

async function handleProjectCommand(
  kernel: SoftwareFactoryKernel,
  parsed: ParsedArgs
): Promise<void> {
  const sub = parsed.positionals[0] ?? "list";
  const factoryId = getStringFlag(parsed.flags, "factory");
  switch (sub) {
    case "list": {
      const resolvedId = factoryId ?? kernel.factories.getDefaultId() ?? null;
      console.log(
        JSON.stringify(
          {
            factoryId: resolvedId,
            projects: kernel.projects.list(factoryId),
          },
          null,
          2
        )
      );
      return;
    }
    case "show": {
      const pid = parsed.positionals[1];
      if (!pid) throw new Error("Missing <project-id>");
      console.log(JSON.stringify(kernel.projects.get(pid, factoryId), null, 2));
      return;
    }
    case "add":
    case "upsert": {
      const pid = parsed.positionals[1];
      if (!pid) throw new Error("Missing <project-id>");
      const repo = getStringFlag(parsed.flags, "repo");
      if (!repo) throw new Error("Missing --repo <path>");
      const testCmd = getStringFlag(parsed.flags, "test");
      const summary = kernel.projects.upsert(
        {
          id: pid,
          name: getStringFlag(parsed.flags, "name"),
          description: getStringFlag(parsed.flags, "description"),
          repo,
          baseBranch: getStringFlag(parsed.flags, "branch"),
          branchPrefix: getStringFlag(parsed.flags, "branch-prefix"),
          agentsGuide: getStringFlag(parsed.flags, "agents-guide"),
          repositoryUrl: getStringFlag(parsed.flags, "repo-url"),
          tags: splitCsv(getStringFlag(parsed.flags, "tags")),
          defaultPipeline: getStringFlag(parsed.flags, "pipeline"),
          riskLevel: getStringFlag(parsed.flags, "risk") as RiskLevel | undefined,
          allowedPaths: splitCsv(getStringFlag(parsed.flags, "allowed")),
          forbiddenPaths: splitCsv(getStringFlag(parsed.flags, "forbidden")),
          deterministicChecks: testCmd
            ? [{ name: "tests", command: testCmd, timeoutSec: 120 }]
            : undefined,
          ciProvider: getStringFlag(parsed.flags, "ci-provider"),
          releaseTagPrefix: getStringFlag(parsed.flags, "release-tag-prefix"),
        },
        factoryId
      );
      console.log(JSON.stringify(summary, null, 2));
      return;
    }
    case "promote": {
      const pid = parsed.positionals[1];
      if (!pid) throw new Error("Missing <project-id>");
      console.log(JSON.stringify(kernel.projects.promote(pid, factoryId), null, 2));
      return;
    }
    case "bootstrap": {
      const pid = parsed.positionals[1];
      if (!pid) throw new Error("Missing <project-id>");
      const repo = getStringFlag(parsed.flags, "repo");
      if (!repo) throw new Error("Missing --repo <path>");
      const testCmd = getStringFlag(parsed.flags, "test");
      const res = kernel.projects.bootstrap(
        {
          id: pid,
          name: getStringFlag(parsed.flags, "name"),
          description: getStringFlag(parsed.flags, "description"),
          repo,
          baseBranch: getStringFlag(parsed.flags, "branch"),
          tags: splitCsv(getStringFlag(parsed.flags, "tags")),
          defaultPipeline: getStringFlag(parsed.flags, "pipeline"),
          riskLevel: getStringFlag(parsed.flags, "risk") as RiskLevel | undefined,
          deterministicChecks: testCmd
            ? [{ name: "tests", command: testCmd, timeoutSec: 120 }]
            : undefined,
        },
        factoryId
      );
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    case "remove": {
      const pid = parsed.positionals[1];
      if (!pid) throw new Error("Missing <project-id>");
      const removed = kernel.projects.remove(pid, factoryId);
      console.log(JSON.stringify({ projectId: pid, removed }, null, 2));
      if (!removed) process.exitCode = 1;
      return;
    }
    default:
      throw new Error(`Unknown project subcommand '${sub}'. Use list|show|add|bootstrap|promote|remove.`);
  }
}

async function handlePipelineCommand(
  kernel: SoftwareFactoryKernel,
  parsed: ParsedArgs
): Promise<void> {
  const sub = parsed.positionals[0] ?? "list";
  const factoryId = getStringFlag(parsed.flags, "factory");
  switch (sub) {
    case "list": {
      const resolvedId = factoryId ?? kernel.factories.getDefaultId() ?? null;
      console.log(
        JSON.stringify(
          {
            factoryId: resolvedId,
            pipelines: kernel.pipelines.list(factoryId),
          },
          null,
          2
        )
      );
      return;
    }
    case "show": {
      const plId = parsed.positionals[1];
      if (!plId) throw new Error("Missing <pipeline-id>");
      console.log(JSON.stringify(kernel.pipelines.get(plId, factoryId), null, 2));
      return;
    }
    default:
      throw new Error(`Unknown pipeline subcommand '${sub}'. Use list|show.`);
  }
}

async function handleTraceCommand(parsed: ParsedArgs, homeDir?: string): Promise<void> {
  const [op, id, id2] = parsed.positionals;
  const { config, factory, home, ...flags } = parsed.flags;
  if (home !== undefined && !homeDir) throw new Error("Missing --home value");
  if (op !== "cost-coverage" && (config === undefined) === (factory === undefined)) {
    throw new Error("Specify either --factory or --config");
  }
  if (op === "cost-coverage" && config !== undefined && factory !== undefined) {
    throw new Error("Specify either --factory or --config");
  }

  if (op === "list" || op === "get" || op === "replay") {
    if (parsed.positionals.length !== (op === "list" ? 1 : 2)) {
      throw new Error("Use sf trace list|get <run-id>|replay <run-id>");
    }
    const names = new Map([["project", "projectId"], ["after-seq", "afterSeq"], ["at-seq", "atSeq"]]);
    const filters = Object.fromEntries(Object.entries(flags).map(([key, value]) => [names.get(key) ?? key, value]));
    if (Object.keys(filters).length !== Object.keys(flags).length) throw new Error("Repeated trace filter");
    const query = traceFilters(op, filters);
    try {
      if (config !== undefined) {
        if (typeof config !== "string" || !config.trim()) throw new Error("Invalid config");
        const api = configuredTraces(path.resolve(config));
        const result = op === "list" ? { traces: api.list(query) } : api[op](traceIdParam(id), query);
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
      const options = { ...query, factoryId: traceIdParam(factory) };
      const result = op === "list" ? { traces: kernel.traces.list(options) } : kernel.traces[op](traceIdParam(id), options);
      console.log(JSON.stringify(result, null, 2));
    } catch (err) {
      throw new Error(traceError(err));
    }
    return;
  }

  if (op === "compare") {
    if (parsed.positionals.length !== 3 || !id || !id2) {
      throw new Error("Use sf trace compare <run-a> <run-b> (--factory <id> | --config <file>)");
    }
    const projectRaw = flags.project ?? flags.projectId;
    const projectId = projectRaw !== undefined ? traceIdParam(projectRaw) : undefined;
    try {
      const runA = traceIdParam(id);
      const runB = traceIdParam(id2);
      if (config !== undefined) {
        if (typeof config !== "string" || !config.trim()) throw new Error("Invalid config");
        const api = configuredTraces(path.resolve(config));
        console.log(JSON.stringify(api.compare(runA, runB, { projectId }), null, 2));
        return;
      }
      const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
      console.log(JSON.stringify(kernel.traces.compare(runA, runB, { factoryId: traceIdParam(factory), projectId }), null, 2));
    } catch (err) {
      throw new Error(traceError(err));
    }
    return;
  }

  if (op === "diagnose" || op === "critical-path") {
    if (parsed.positionals.length !== 2 || !id) {
      throw new Error(`Use sf trace ${op} <run-id> (--factory <id> | --config <file>)`);
    }
    const projectRaw = flags.project ?? flags.projectId;
    const projectId = projectRaw !== undefined ? traceIdParam(projectRaw) : undefined;
    const topRaw = flags.top ?? flags.topN;
    let topN: number | undefined;
    if (op === "critical-path" && topRaw !== undefined) {
      const n = typeof topRaw === "string" && /^\d+$/.test(topRaw) ? Number(topRaw) : NaN;
      if (!Number.isSafeInteger(n) || n < 1) throw new Error("Invalid trace topN");
      topN = n;
    }
    try {
      const runId = traceIdParam(id);
      if (config !== undefined) {
        if (typeof config !== "string" || !config.trim()) throw new Error("Invalid config");
        const api = configuredTraces(path.resolve(config));
        const res = op === "diagnose"
          ? api.diagnose(runId, { projectId })
          : api.criticalPath(runId, { projectId, topN });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
      const scope = { factoryId: traceIdParam(factory), projectId };
      const res = op === "diagnose"
        ? kernel.traces.diagnose(runId, scope)
        : kernel.traces.criticalPath(runId, { ...scope, topN });
      console.log(JSON.stringify(res, null, 2));
    } catch (err) {
      throw new Error(traceError(err));
    }
    return;
  }

  if (op === "cost-coverage") {
    if (parsed.positionals.length !== 1) {
      throw new Error("Use sf trace cost-coverage [--factory <id> | --config <file>]");
    }
    const projectRaw = flags.project ?? flags.projectId;
    const reqRaw = flags.requirement ?? flags.requirementId;
    const limitRaw = flags.limit;
    let limit: number | undefined;
    if (limitRaw !== undefined) {
      const n = typeof limitRaw === "string" && /^\d+$/.test(limitRaw) ? Number(limitRaw) : NaN;
      if (!Number.isSafeInteger(n) || n < 1) throw new Error("Invalid trace limit");
      limit = n;
    }
    try {
      const filter = {
        projectId: projectRaw !== undefined ? traceIdParam(projectRaw) : undefined,
        requirementId: reqRaw !== undefined ? traceIdParam(reqRaw) : undefined,
        q: typeof flags.q === "string" ? flags.q : undefined,
        status: typeof flags.status === "string" ? flags.status : undefined,
        from: typeof flags.from === "string" ? flags.from : undefined,
        to: typeof flags.to === "string" ? flags.to : undefined,
        limit,
      };
      if (config !== undefined) {
        if (typeof config !== "string" || !config.trim()) throw new Error("Invalid config");
        const api = configuredTraces(path.resolve(config));
        console.log(JSON.stringify(api.costCoverage(filter), null, 2));
        return;
      }
      const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
      console.log(
        JSON.stringify(
          kernel.traces.costCoverage({
            ...(factory !== undefined ? { factoryId: traceIdParam(factory) } : {}),
            ...filter,
          }),
          null,
          2,
        ),
      );
    } catch (err) {
      throw new Error(traceError(err));
    }
    return;
  }

  if (op === "sandbox-replay") {
    if (parsed.positionals.length !== 2 || !id) {
      throw new Error("Use sf trace sandbox-replay <run-id> (--factory <id> | --config <file>) --authorized");
    }
    const authorized = flags.authorized === true;
    if (!authorized) {
      throw new Error(
        "Unauthorized sandbox replay: pass --authorized to create an isolated verify-only worktree; default replay is read-only.",
      );
    }
    const projectRaw = flags.project ?? flags.projectId;
    const projectId = projectRaw !== undefined ? traceIdParam(projectRaw) : undefined;
    const targetRepo = getStringFlag(flags, "target-repo");
    const baseSha = getStringFlag(flags, "base-sha");
    const tempRootDir = getStringFlag(flags, "temp-root");
    try {
      const runId = traceIdParam(id);
      const handle = config !== undefined
        ? await (() => {
            if (typeof config !== "string" || !config.trim()) throw new Error("Invalid config");
            return configuredTraces(path.resolve(config)).sandboxReplay(runId, {
              projectId,
              authorized: true,
              targetRepo,
              baseSha,
              tempRootDir,
            });
          })()
        : await createFactoryKernel({ homeDir, autoSeedDefaultFactory: false }).traces.sandboxReplay(runId, {
            factoryId: traceIdParam(factory),
            projectId,
            authorized: true,
            targetRepo,
            baseSha,
            tempRootDir,
          });
      console.log(
        JSON.stringify(
          {
            sandbox: handle.sandbox,
            authorized: handle.authorized,
            sandboxDir: handle.sandboxDir,
            runId: handle.runId,
            baseSha: handle.baseSha,
            targetRepo: handle.targetRepo,
            commitMode: handle.commitMode,
            externalSideEffectsBlocked: handle.externalSideEffectsBlocked,
            blockedOperations: handle.blockedOperations,
            createdAt: handle.createdAt,
            cleanupNote: `Isolated verify-only worktree created. Clean up when finished: git -C "${handle.targetRepo}" worktree remove --force "${handle.sandboxDir}"`,
          },
          null,
          2,
        ),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/unauthorized/i.test(msg)) throw new Error(msg);
      throw new Error(traceError(err));
    }
    return;
  }

  throw new Error("Use sf trace list|get <run-id>|replay <run-id>|compare <run-a> <run-b>|diagnose <run-id>|critical-path <run-id>|cost-coverage|sandbox-replay <run-id>");
}

async function handleSessionCommand(
  kernel: SoftwareFactoryKernel,
  parsed: ParsedArgs
): Promise<void> {
  const sub = parsed.positionals[0] ?? "list";
  const factoryId = getStringFlag(parsed.flags, "factory");
  switch (sub) {
    case "list": {
      const projectId = getStringFlag(parsed.flags, "project");
      const status = getStringFlag(parsed.flags, "status") as RunStatus | undefined;
      const limitStr = getStringFlag(parsed.flags, "limit");
      const limit = limitStr ? Number(limitStr) : undefined;
      console.log(
        JSON.stringify(kernel.sessions.list({ factoryId, projectId, status, limit }), null, 2)
      );
      return;
    }
    case "show": {
      const sid = parsed.positionals[1];
      if (!sid) throw new Error("Missing <session-id>");
      console.log(JSON.stringify(await kernel.sessions.get(sid, factoryId), null, 2));
      return;
    }
    case "events": {
      const sid = parsed.positionals[1];
      if (!sid) throw new Error("Missing <session-id>");
      const afterSeq = Number(getStringFlag(parsed.flags, "after", "0")) || 0;
      console.log(
        JSON.stringify(kernel.sessions.getEvents(sid, { factoryId, afterSeq }), null, 2)
      );
      return;
    }
    case "reconcile": {
      const id = parsed.positionals[1];
      if (!id || !factoryId) throw new Error("Missing session id or --factory");
      const expectedSnapshot = getStringFlag(parsed.flags, "confirm");
      if (parsed.flags.confirm !== undefined && !expectedSnapshot) throw new Error("Missing recovery snapshot");
      console.log(JSON.stringify(await kernel.recovery.reconcileRun(id, factoryId, {
        dryRun: !expectedSnapshot, expectedSnapshot,
      }), null, 2));
      return;
    }
    case "approval-audit":
      console.log(JSON.stringify(await kernel.approvals.audit({ factoryId, projectId: getStringFlag(parsed.flags, "project") }), null, 2));
      return;
    case "approve": {
      const sid = parsed.positionals[1];
      if (!sid) throw new Error("Missing <session-id>");
      const res = await kernel.sessions.approve(sid, {
        factoryId,
        approvalId: getStringFlag(parsed.flags, "approval-id"),
        grantRef: getStringFlag(parsed.flags, "grant"),
        decision: parsed.flags.reject ? "reject" : "approve",
        comment: getStringFlag(parsed.flags, "comment"),
        wait: true,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    case "cancel": {
      const sid = parsed.positionals[1];
      if (!sid) throw new Error("Missing <session-id>");
      console.log(JSON.stringify(await kernel.sessions.cancel(sid, factoryId), null, 2));
      return;
    }
    default:
      throw new Error(`Unknown session subcommand '${sub}'. Use list|show|events|reconcile|approval-audit|approve|cancel.`);
  }
}

async function handleScopeCommand(
  kernel: SoftwareFactoryKernel,
  parsed: ParsedArgs
): Promise<void> {
  const sub = parsed.positionals[0] ?? "show";
  const scopeRaw = (parsed.positionals[1] ?? "factory") as PersistenceScope;
  const id = parsed.positionals[2];
  const factoryId = getStringFlag(parsed.flags, "factory");
  if (!["global", "factory", "project", "pipeline", "role"].includes(scopeRaw)) {
    throw new Error(`Invalid scope '${scopeRaw}'. Allowed: global|factory|project|pipeline|role.`);
  }
  if (sub === "show") {
    console.log(JSON.stringify(kernel.scopes.get(scopeRaw, { factoryId, id }), null, 2));
    return;
  }
  if (sub === "memory") {
    const fileFlag = getStringFlag(parsed.flags, "file");
    const setFlag = getStringFlag(parsed.flags, "set");
    const appendFlag = getStringFlag(parsed.flags, "append");
    if (fileFlag || setFlag || appendFlag) {
      const text = fileFlag
        ? fs.readFileSync(path.resolve(fileFlag), "utf8")
        : (setFlag ?? appendFlag ?? "");
      const snap = kernel.scopes.updateMemory(scopeRaw, text, {
        factoryId,
        id,
        append: Boolean(appendFlag),
      });
      console.log(JSON.stringify({ updated: true, memoryPath: snap.memoryPath, length: snap.memory.length }, null, 2));
      return;
    }
    const snap = kernel.scopes.get(scopeRaw, { factoryId, id });
    console.log(snap.memory);
    return;
  }
  if (sub === "context") {
    const setJson = getStringFlag(parsed.flags, "set");
    if (setJson) {
      const patch = JSON.parse(setJson) as Record<string, unknown>;
      const snap = kernel.scopes.updateContext(scopeRaw, patch, { factoryId, id });
      console.log(JSON.stringify(snap.context, null, 2));
      return;
    }
    const snap = kernel.scopes.get(scopeRaw, { factoryId, id });
    console.log(JSON.stringify(snap.context, null, 2));
    return;
  }
  throw new Error(`Unknown scope subcommand '${sub}'. Use show|memory|context.`);
}

async function handleAdrCommand(
  kernel: SoftwareFactoryKernel,
  parsed: ParsedArgs
): Promise<void> {
  const sub = parsed.positionals[0] ?? "list";
  const factoryId = getStringFlag(parsed.flags, "factory");
  const projectId = getStringFlag(parsed.flags, "project");
  if (sub === "list") {
    const scope = getStringFlag(parsed.flags, "scope") as AdrScope | undefined;
    const adrs = kernel.adrs.list({
      factoryId,
      projectId,
      scopes: scope ? [scope] : undefined,
      queryText: getStringFlag(parsed.flags, "query"),
      includeInactive: Boolean(parsed.flags.all),
    });
    console.log(JSON.stringify({ count: adrs.length, adrs }, null, 2));
    return;
  }
  if (sub === "add" || sub === "record") {
    const scope = (getStringFlag(parsed.flags, "scope") ?? (projectId ? "project" : "factory")) as AdrScope;
    const title = getStringFlag(parsed.flags, "title");
    const trigger = getStringFlag(parsed.flags, "trigger");
    const decision = getStringFlag(parsed.flags, "decision");
    if (!title || !trigger || !decision) {
      throw new Error("Missing required flags: --title, --trigger, --decision");
    }
    const rec = kernel.adrs.record({
      scope,
      factoryId,
      projectId,
      title,
      trigger,
      decision,
      rationale: getStringFlag(parsed.flags, "rationale"),
      category: getStringFlag(parsed.flags, "category"),
      autonomyRule: (getStringFlag(parsed.flags, "autonomy") ?? "ask_human") as AdrAutonomyRule,
      supersedesId: getStringFlag(parsed.flags, "supersedes"),
      source: "manual_cli",
    });
    console.log(JSON.stringify(rec, null, 2));
    return;
  }
  if (sub === "supersede") {
    const adrId = parsed.positionals[1];
    if (!adrId) throw new Error("Missing <adr-id>");
    const scope = (getStringFlag(parsed.flags, "scope") ?? (projectId ? "project" : "factory")) as AdrScope;
    const res = kernel.adrs.supersede(adrId, {
      scope,
      factoryId,
      projectId,
      supersededBy: getStringFlag(parsed.flags, "by") ?? null,
    });
    console.log(JSON.stringify({ updated: Boolean(res), adr: res }, null, 2));
    return;
  }
  throw new Error(`Unknown adr subcommand '${sub}'. Use list|add|supersede.`);
}

async function handleDecideCommand(
  kernel: SoftwareFactoryKernel,
  parsed: ParsedArgs
): Promise<void> {
  const factoryId = getStringFlag(parsed.flags, "factory");
  const projectId = getStringFlag(parsed.flags, "project");
  const sub = parsed.positionals[0];
  if (sub === "units") {
    console.log(JSON.stringify({ decisionUnits: kernel.decisions.listUnits(factoryId) }, null, 2));
    return;
  }
  const gateId = getStringFlag(parsed.flags, "gate");
  const state = getStringFlag(parsed.flags, "state") ?? "";
  if (gateId) {
    const res = await kernel.decisions.evaluate({ factoryId, projectId, gateId, state });
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  const units = kernel.decisions.listUnits(factoryId);
  const unitId = getStringFlag(parsed.flags, "unit") ?? Object.keys(units)[0];
  if (!unitId) {
    throw new Error("No DecisionUnit configured. Pass --unit <id> or define decisionUnits in agents.yaml.");
  }
  const primitive = (getStringFlag(parsed.flags, "kind") ?? "yes_no") as DecisionPrimitive;
  const questionText = getStringFlag(parsed.flags, "question") ?? getStringFlag(parsed.flags, "proposition");
  if (!state || !questionText) {
    throw new Error("Missing --state <text> and --question <text> (or --gate <gate-id>).");
  }
  const options = splitCsv(getStringFlag(parsed.flags, "options"));
  const levels = splitCsv(getStringFlag(parsed.flags, "levels"));
  const strategy = (getStringFlag(parsed.flags, "strategy") ??
    (primitive === "choose_one" ? "exclusive_route" : "direct")) as DecisionStrategy;
  const downstream = (getStringFlag(parsed.flags, "downstream") ?? "advisory") as DecisionDownstreamTolerance;
  const gate: DecisionGateConfig = {
    id: "cli-ad-hoc",
    unit: unitId,
    strategy,
    downstream,
    adrScopes: ["global", "factory", "project"],
    questions: [
      {
        id: "q1",
        primitive,
        ...(primitive === "yes_no" ? { proposition: questionText } : { question: questionText }),
        ...(options ? { options } : {}),
        ...(levels ? { levels } : {}),
      },
    ],
  };
  const res = await kernel.decisions.evaluate({ factoryId, projectId, gate, state });
  console.log(JSON.stringify(res, null, 2));
}

async function handleWorkspaceCommand(
  kernel: SoftwareFactoryKernel,
  parsed: ParsedArgs
): Promise<void> {
  const sub = parsed.positionals[0] ?? "list";
  const factoryId = getStringFlag(parsed.flags, "factory");
  const projectId = getStringFlag(parsed.flags, "project");
  const roleId = getStringFlag(parsed.flags, "role");
  if (sub === "list") {
    const status = getStringFlag(parsed.flags, "status") as WorkspaceStatus | undefined;
    console.log(
      JSON.stringify(
        { workspaces: kernel.workspaces.list({ factoryId, projectId, roleId, status }) },
        null,
        2
      )
    );
    return;
  }
  if (sub === "prune") {
    const res = kernel.workspaces.prune({
      factoryId,
      projectId,
      roleId,
      includeActive: Boolean(parsed.flags["include-active"]),
      deleteBranch: Boolean(parsed.flags["delete-branch"]),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  throw new Error(`Unknown workspace subcommand '${sub}'. Use list|prune.`);
}

async function handleArtifactCommand(
  kernel: SoftwareFactoryKernel,
  parsed: ParsedArgs
): Promise<void> {
  const factoryId = getStringFlag(parsed.flags, "factory");
  const artifacts = kernel.artifacts.list({
    factoryId,
    runId: getStringFlag(parsed.flags, "run"),
    projectId: getStringFlag(parsed.flags, "project"),
    roleId: getStringFlag(parsed.flags, "role"),
    kind: getStringFlag(parsed.flags, "kind") as SideEffectKind | undefined,
    limit: parsed.flags.limit ? Number(parsed.flags.limit) : undefined,
  });
  console.log(JSON.stringify({ count: artifacts.length, artifacts }, null, 2));
}

async function handleSchedulerCommand(
  kernel: SoftwareFactoryKernel,
  parsed: ParsedArgs
): Promise<void> {
  const sub = parsed.positionals[0] ?? "status";
  if (sub !== "status" && sub !== "tick") {
    throw new Error(`Unknown scheduler subcommand '${sub}'. Use status|tick.`);
  }
  const desc = readDaemonDescriptor(kernel.homeDir);
  if (desc) {
    try {
      const endpoint = sub === "status" ? "/api/v1/scheduler/status" : "/api/v1/scheduler/tick";
      const resp = await fetch(`${desc.url.replace(/\/+$/, "")}${endpoint}`, {
        method: sub === "status" ? "GET" : "POST",
        headers: {
          ...(sub === "tick"
            ? {
                Authorization: `Bearer ${desc.token}`,
                "Content-Type": "application/json",
              }
            : {}),
        },
        body: sub === "tick" ? JSON.stringify({ waitForInFlight: true }) : undefined,
        signal: AbortSignal.timeout(5000),
      });
      if (resp.ok) {
        console.log(JSON.stringify(await resp.json(), null, 2));
        return;
      }
    } catch {
      // Daemon unreachable; fall back to local kernel scheduler
    }
  }
  if (sub === "status") {
    console.log(JSON.stringify(kernel.getSchedulerStatus(), null, 2));
    return;
  }
  console.log(JSON.stringify(await kernel.tickScheduler({ waitForInFlight: true }), null, 2));
}

async function handlePoolCommand(
  kernel: SoftwareFactoryKernel,
  parsed: ParsedArgs
): Promise<void> {
  const sub = parsed.positionals[0] ?? "status";
  if (sub === "status") {
    console.log(JSON.stringify(kernel.pool.status(), null, 2));
    return;
  }
  if (sub === "reset") {
    const key = parsed.positionals[1];
    if (!key) throw new Error("Missing <key>");
    const circuit = kernel.pool.reset(key);
    console.log(JSON.stringify({ reset: true, key, circuit }, null, 2));
    return;
  }
  throw new Error(`Unknown pool subcommand '${sub}'. Use status|reset <key>.`);
}

async function handleExceptionsCommand(
  kernel: SoftwareFactoryKernel,
  parsed: ParsedArgs
): Promise<void> {
  const sub = parsed.positionals[0] ?? "list";
  if (sub === "list") {
    const items = kernel.exceptions.list({
      factoryId: getStringFlag(parsed.flags, "factory"),
      projectId: getStringFlag(parsed.flags, "project"),
      requirementId: getStringFlag(parsed.flags, "requirement"),
      specId: getStringFlag(parsed.flags, "spec"),
      runId: getStringFlag(parsed.flags, "run"),
      category: getStringFlag(parsed.flags, "category") as ExceptionCategory | undefined,
      severity: getStringFlag(parsed.flags, "severity") as ExceptionSeverity | undefined,
      includeResolved: Boolean(parsed.flags.all),
    });
    console.log(JSON.stringify({ count: items.length, exceptions: items }, null, 2));
    return;
  }
  if (sub === "ack") {
    const id = parsed.positionals[1];
    if (!id) throw new Error("Missing <exception-id>");
    console.log(JSON.stringify(kernel.exceptions.acknowledge(id), null, 2));
    return;
  }
  if (sub === "resolve") {
    const id = parsed.positionals[1];
    if (!id) throw new Error("Missing <exception-id>");
    const action = getStringFlag(parsed.flags, "action") ?? parsed.positionals[2];
    if (!action) throw new Error("Missing --action <action>");
    const resolved = await resolveKernelException(kernel, id, action, {
      note: getStringFlag(parsed.flags, "note"),
      replanHint: getStringFlag(parsed.flags, "replan-hint"),
    });
    console.log(JSON.stringify(resolved, null, 2));
    return;
  }
  throw new Error(`Unknown exceptions subcommand '${sub}'. Use list|ack|resolve <id>.`);
}

async function handleNotificationsCommand(
  kernel: SoftwareFactoryKernel,
  parsed: ParsedArgs
): Promise<void> {
  const sub = parsed.positionals[0] ?? "list";
  if (sub === "list") {
    const notifications = kernel.notifications.list({
      unreadOnly: Boolean(parsed.flags.unread),
      limit: parsed.flags.limit ? Number(parsed.flags.limit) : undefined,
      category: getStringFlag(parsed.flags, "category") as NotificationCategory | undefined,
      factoryId: getStringFlag(parsed.flags, "factory"),
    });
    const unreadCount = kernel.notifications.list({ unreadOnly: true }).length;
    console.log(
      JSON.stringify({ unreadCount, count: notifications.length, notifications }, null, 2)
    );
    return;
  }
  if (sub === "read-all") {
    console.log(JSON.stringify({ ok: true, updatedCount: kernel.notifications.markAllRead() }, null, 2));
    return;
  }
  if (sub === "read") {
    const id = parsed.positionals[1];
    if (!id) throw new Error("Missing <notification-id>");
    if (id === "all") {
      console.log(JSON.stringify({ ok: true, updatedCount: kernel.notifications.markAllRead() }, null, 2));
      return;
    }
    const ok = kernel.notifications.markRead(id);
    if (!ok) {
      throw new Error(`Notification not found: ${id}`);
    }
    console.log(JSON.stringify({ ok: true, id, read: true }, null, 2));
    return;
  }
  throw new Error(`Unknown notifications subcommand '${sub}'. Use list|read <id>|read-all.`);
}

async function handleRequirementCommand(
  kernel: SoftwareFactoryKernel,
  parsed: ParsedArgs
): Promise<void> {
  const sub = parsed.positionals[0];
  if (sub !== "decompose") {
    throw new Error(`Unknown requirement subcommand '${sub ?? ""}'. Use decompose <reqId> --project <id>.`);
  }
  const requirementId = parsed.positionals[1];
  if (!requirementId) throw new Error("Missing <requirement-id>");
  const projectId = getStringFlag(parsed.flags, "project");
  if (!projectId) throw new Error("Missing --project <project-id>");
  const tasksJson = getStringFlag(parsed.flags, "tasks");
  const goal = getStringFlag(parsed.flags, "goal");
  let tasks: DecomposeTaskInput[] | undefined;
  if (tasksJson) {
    const parsedTasks = JSON.parse(tasksJson);
    if (!Array.isArray(parsedTasks)) throw new Error("--tasks must be a JSON array");
    tasks = parsedTasks as DecomposeTaskInput[];
  } else if (goal) {
    tasks = [{ goal }];
  }
  const plan = await kernel.requirements.decompose({
    factoryId: getStringFlag(parsed.flags, "factory"),
    projectId,
    requirementId,
    riskLevel: getStringFlag(parsed.flags, "risk") as RiskLevel | undefined,
    tasks,
    autoEnqueue: parsed.flags["no-enqueue"] ? false : undefined,
    overwrite: Boolean(parsed.flags.overwrite),
  });
  console.log(JSON.stringify(plan, null, 2));
}

async function handleParallelCommand(
  kernel: SoftwareFactoryKernel,
  parsed: ParsedArgs
): Promise<void> {
  const sub = parsed.positionals[0] ?? "list";
  const factoryId = getStringFlag(parsed.flags, "factory");

  switch (sub) {
    case "plan": {
      const projectId = getStringFlag(parsed.flags, "project");
      const requirementId = getStringFlag(parsed.flags, "requirement");
      if (!projectId) throw new Error("Missing --project <project-id>");
      if (!requirementId) throw new Error("Missing --requirement <requirement-id>");

      const fileFlag = getStringFlag(parsed.flags, "file");
      const nodesJson = getStringFlag(parsed.flags, "nodes");
      let nodesRaw: unknown;
      if (fileFlag) {
        nodesRaw = JSON.parse(fs.readFileSync(path.resolve(fileFlag), "utf8"));
      } else if (nodesJson) {
        nodesRaw = JSON.parse(nodesJson);
      } else {
        throw new Error("Missing --nodes <json> or --file <path>");
      }

      const nodes = Array.isArray(nodesRaw)
        ? (nodesRaw as ParallelTaskInput[])
        : nodesRaw &&
            typeof nodesRaw === "object" &&
            Array.isArray((nodesRaw as { nodes?: unknown }).nodes)
          ? ((nodesRaw as { nodes: ParallelTaskInput[] }).nodes)
          : null;
      if (!nodes) {
        throw new Error("Parallel plan nodes must be a JSON array or an object with a nodes array");
      }

      const res = await kernel.parallel.plan({
        factoryId,
        planId: getStringFlag(parsed.flags, "plan-id"),
        projectId,
        requirementId,
        repoPath: getStringFlag(parsed.flags, "repo"),
        baseSha: getStringFlag(parsed.flags, "base-sha"),
        failurePolicy: getStringFlag(parsed.flags, "failure-policy") as ParallelFailurePolicy | undefined,
        overlapPolicy: getStringFlag(parsed.flags, "overlap-policy") as ScopeOverlapPolicy | undefined,
        nodes,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    case "list": {
      const projectId = getStringFlag(parsed.flags, "project");
      const plans = kernel.parallel.list(factoryId, projectId);
      console.log(JSON.stringify({ count: plans.length, plans }, null, 2));
      return;
    }
    case "status": {
      const planId = parsed.positionals[1];
      if (!planId) throw new Error("Missing <plan-id>");
      console.log(JSON.stringify(kernel.parallel.get(planId, factoryId), null, 2));
      return;
    }
    case "run": {
      const planId = parsed.positionals[1];
      if (!planId) throw new Error("Missing <plan-id>");
      const maxConcurrencyRaw = getStringFlag(parsed.flags, "max-concurrency");
      const maxConcurrency = maxConcurrencyRaw ? Number(maxConcurrencyRaw) : undefined;
      const opts = {
        maxConcurrency,
        approve: Boolean(parsed.flags.approve),
        retryFailedOrRolledBack: Boolean(parsed.flags.retry),
        autoIntegrate: Boolean(parsed.flags.integrate),
      };
      const res = parsed.flags.step
        ? await kernel.parallel.step(planId, factoryId, opts)
        : await kernel.parallel.run(planId, factoryId, opts);
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    case "integrate": {
      const planId = parsed.positionals[1];
      if (!planId) throw new Error("Missing <plan-id>");
      const checksRaw = getStringFlag(parsed.flags, "checks");
      const deterministicChecks = checksRaw ? JSON.parse(checksRaw) : undefined;
      const receipt = await kernel.parallel.integrate(planId, factoryId, {
        branchPrefix: getStringFlag(parsed.flags, "branch-prefix"),
        prepareFresh: Boolean(parsed.flags.fresh),
        deterministicChecks,
      });
      console.log(JSON.stringify(receipt, null, 2));
      return;
    }
    case "rollback": {
      const planId = parsed.positionals[1];
      if (!planId) throw new Error("Missing <plan-id>");
      const failedTaskId = getStringFlag(parsed.flags, "task") ?? parsed.positionals[2];
      if (!failedTaskId) throw new Error("Missing --task <task-id>");
      const rb = await kernel.parallel.rollback(planId, failedTaskId, factoryId, {
        preserveWorktrees: !parsed.flags["no-preserve-worktrees"],
      });
      console.log(JSON.stringify(rb, null, 2));
      return;
    }
    default:
      throw new Error(
        `Unknown parallel subcommand '${sub}'. Use plan|list|status|run|integrate|rollback.`
      );
  }
}

async function handleOptCommand(
  kernel: SoftwareFactoryKernel,
  parsed: ParsedArgs
): Promise<void> {
  const sub = parsed.positionals[0] ?? "readiness";
  const factoryId = getStringFlag(parsed.flags, "factory");
  const projectId = getStringFlag(parsed.flags, "project");
  const limitStr = getStringFlag(parsed.flags, "limit");
  const limit = limitStr ? Number(limitStr) : undefined;

  switch (sub) {
    case "readiness": {
      const minSamples = getStringFlag(parsed.flags, "min-samples");
      const minTotal = getStringFlag(parsed.flags, "min-total");
      const minCov = getStringFlag(parsed.flags, "min-coverage");
      const report = kernel.optimization.readiness({
        factoryId,
        projectId,
        limit,
        minSamplesPerBucket: minSamples ? Number(minSamples) : undefined,
        minTotalValidSamples: minTotal ? Number(minTotal) : undefined,
        minCoverageRate: minCov ? Number(minCov) : undefined,
      });
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    case "profiles": {
      const opts = {
        factoryId,
        projectId,
        limit,
        excludeSynthetic: Boolean(parsed.flags["exclude-synthetic"]),
        excludeIncomplete: Boolean(parsed.flags["exclude-incomplete"]),
      };
      const snap = parsed.flags.cached
        ? kernel.optimization.getProfiles(opts)
        : kernel.optimization.profiles({ ...opts, persist: true });
      console.log(JSON.stringify(snap, null, 2));
      return;
    }
    case "evaluate": {
      const policyId = parsed.positionals[1] ?? getStringFlag(parsed.flags, "policy-id") ?? "candidate";
      const candidateRaw = getStringFlag(parsed.flags, "candidate");
      const baselineRaw = getStringFlag(parsed.flags, "baseline");
      const minConfRaw = getStringFlag(parsed.flags, "min-confidence");
      const maxRepairRaw = getStringFlag(parsed.flags, "max-repair-rounds");
      const skipNodes = splitCsv(getStringFlag(parsed.flags, "skip-nodes"));

      let candidatePolicy: OptimizationPolicy | undefined;
      if (candidateRaw) {
        candidatePolicy = JSON.parse(candidateRaw) as OptimizationPolicy;
      } else if (minConfRaw || maxRepairRaw || skipNodes) {
        candidatePolicy = {
          id: policyId,
          ...(minConfRaw ? { minConfidence: Number(minConfRaw) } : {}),
          ...(maxRepairRaw ? { maxRepairRounds: Number(maxRepairRaw) } : {}),
          ...(skipNodes ? { skipNodes } : {}),
        };
      }
      const baselinePolicy = baselineRaw
        ? (JSON.parse(baselineRaw) as OptimizationPolicy)
        : undefined;
      const report = await kernel.optimization.evaluatePolicy({
        policyId,
        candidatePolicy,
        baselinePolicy,
        factoryId,
        projectId,
        limit,
      });
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    case "policy": {
      const action = parsed.positionals[1] ?? "list";
      if (action === "list") {
        const state = kernel.optimization.policyState();
        console.log(
          JSON.stringify(
            {
              activePolicyId: state.activePolicyId,
              updatedAt: state.updatedAt,
              policies: kernel.optimization.policies(),
            },
            null,
            2
          )
        );
        return;
      }
      if (action === "register") {
        const id = parsed.positionals[2];
        if (!id) throw new Error("Missing <policy-id>");
        const policyJson = getStringFlag(parsed.flags, "policy");
        const parsedPolicy = policyJson
          ? ({ ...(JSON.parse(policyJson) as OptimizationPolicy), id })
          : ({ id, name: getStringFlag(parsed.flags, "name") } as OptimizationPolicy);
        console.log(JSON.stringify(kernel.optimization.registerPolicy(parsedPolicy), null, 2));
        return;
      }
      if (action === "rollback") {
        const id = parsed.positionals[2];
        console.log(JSON.stringify(kernel.optimization.rollbackPolicy(id), null, 2));
        return;
      }
      let policyId = parsed.positionals[2];
      let mode: PolicyLifecycleMode | undefined;
      if (action === "mode") {
        mode = parsed.positionals[3] as PolicyLifecycleMode | undefined;
      } else if (action === "activate") {
        mode = "active";
      } else if (action === "shadow") {
        mode = "shadow";
      } else if (action === "disable") {
        mode = "disabled";
      } else {
        throw new Error(
          `Unknown opt policy action '${action}'. Use list|register|mode|activate|shadow|disable|rollback.`
        );
      }
      if (!policyId) throw new Error("Missing <policy-id>");
      if (!mode || !["disabled", "shadow", "active", "rolled_back"].includes(mode)) {
        throw new Error("Invalid policy mode. Expected disabled|shadow|active|rolled_back.");
      }
      const policyJson = getStringFlag(parsed.flags, "policy");
      const policy = policyJson ? (JSON.parse(policyJson) as OptimizationPolicy) : undefined;
      const updated = kernel.optimization.setPolicyMode(policyId, mode, {
        confirm: Boolean(parsed.flags.confirm),
        factoryId,
        projectId,
        policy,
      });
      console.log(JSON.stringify(updated, null, 2));
      return;
    }
    case "experience": {
      const action = parsed.positionals[1] ?? "list";
      if (action === "list") {
        const items = kernel.optimization.experiences({
          status: getStringFlag(parsed.flags, "status") as ExperienceStatus | undefined,
          kind: getStringFlag(parsed.flags, "kind") as ExperienceKind | undefined,
          factoryId,
          projectId,
          roleId: getStringFlag(parsed.flags, "role"),
        });
        console.log(JSON.stringify({ count: items.length, experiences: items }, null, 2));
        return;
      }
      if (action === "extract") {
        const minRep = getStringFlag(parsed.flags, "min-repeats");
        const added = kernel.optimization.extractExperiences({
          factoryId,
          projectId,
          limit,
          minSuccessRepeats: minRep ? Number(minRep) : undefined,
        });
        console.log(JSON.stringify({ count: added.length, added }, null, 2));
        return;
      }
      const expId = parsed.positionals[2];
      if (!expId) throw new Error("Missing <experience-id>");
      if (action === "approve") {
        const approved = kernel.optimization.approveExperience(expId, {
          targetType: getStringFlag(parsed.flags, "target") as ExperienceTargetType | undefined,
          scope: getStringFlag(parsed.flags, "scope") as PersistenceScope | undefined,
          scopeId: getStringFlag(parsed.flags, "scope-id"),
          adrTitle: getStringFlag(parsed.flags, "title"),
          category: getStringFlag(parsed.flags, "category"),
          factoryId,
          projectId,
        });
        console.log(JSON.stringify(approved, null, 2));
        return;
      }
      if (action === "reject") {
        const rejected = kernel.optimization.rejectExperience(
          expId,
          getStringFlag(parsed.flags, "reason")
        );
        console.log(JSON.stringify(rejected, null, 2));
        return;
      }
      if (action === "rollback") {
        console.log(JSON.stringify(kernel.optimization.rollbackExperience(expId), null, 2));
        return;
      }
      throw new Error(
        `Unknown opt experience action '${action}'. Use list|extract|approve|reject|rollback.`
      );
    }
    case "calibrate": {
      const minConf = getStringFlag(parsed.flags, "min-confidence");
      const report = await kernel.optimization.calibrate({
        factoryId,
        projectId,
        limit,
        currentMinConfidence: minConf ? Number(minConf) : undefined,
      });
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    case "workflow-advice": {
      const topRaw = getStringFlag(parsed.flags, "top");
      const report = await kernel.optimization.workflowAdvice({
        factoryId,
        projectId,
        pipelineId: getStringFlag(parsed.flags, "pipeline"),
        topN: topRaw ? Number(topRaw) : undefined,
      });
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    default:
      throw new Error(
        `Unknown opt subcommand '${sub}'. Use readiness|profiles|evaluate|policy|experience|calibrate|workflow-advice.`
      );
  }
}

async function handleServeCommand(
  kernel: SoftwareFactoryKernel,
  parsed: ParsedArgs
): Promise<void> {
  const host = getStringFlag(parsed.flags, "host", "127.0.0.1")!;
  const port = Number(getStringFlag(parsed.flags, "port", "18920"));
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${String(parsed.flags.port)}`);
  }
  const watchdogSilentTimeoutRaw = getStringFlag(parsed.flags, "watchdog-silent-timeout-ms");
  const watchdogSilentTimeoutMs =
    watchdogSilentTimeoutRaw !== undefined
      ? parseWatchdogSilentTimeoutMs(watchdogSilentTimeoutRaw, "--watchdog-silent-timeout-ms")
      : undefined;

  let resolveWait!: () => void;
  const waitUntilClosed = new Promise<void>((resolve) => {
    resolveWait = resolve;
  });

  const running = await startFactoryServer({
    kernel,
    host,
    port,
    watchdogSilentTimeoutMs,
    onShutdown: resolveWait,
  });

  console.log(
    JSON.stringify(
      {
        status: "listening",
        url: running.url,
        wsUrl: running.wsUrl,
        mcpHttpUrl: `${running.url}/mcp`,
        descriptorPath: running.descriptorPath,
        homeDir: kernel.homeDir,
        factoriesCount: kernel.factories.list().length,
      },
      null,
      2
    )
  );

  const shutdown = () => {
    void running.close().finally(() => resolveWait());
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  await waitUntilClosed;
}

async function handleDaemonCommand(parsed: ParsedArgs, homeDir?: string): Promise<void> {
  const sub = parsed.positionals[0] ?? "status";
  switch (sub) {
    case "status": {
      const status = await getDaemonStatus(homeDir, {
        includeCoherence: parsed.flags["no-coherence"] !== true,
        probeRemotePeers: Boolean(parsed.flags.peers),
      });
      console.log(JSON.stringify(status, null, 2));
      return;
    }
    case "start": {
      const host = getStringFlag(parsed.flags, "host", "127.0.0.1")!;
      const port = Number(getStringFlag(parsed.flags, "port", "18920"));
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error(`Invalid port: ${String(parsed.flags.port)}`);
      }
      const waitReadyMs = parsed.flags["wait-ms"] ? Number(parsed.flags["wait-ms"]) : undefined;
      const watchdogSilentTimeoutRaw = getStringFlag(parsed.flags, "watchdog-silent-timeout-ms");
      const watchdogSilentTimeoutMs =
        watchdogSilentTimeoutRaw !== undefined
          ? parseWatchdogSilentTimeoutMs(watchdogSilentTimeoutRaw, "--watchdog-silent-timeout-ms")
          : undefined;
      const status = await startDaemonDetached({
        homeDir,
        host,
        port,
        waitReadyMs,
        watchdogSilentTimeoutMs,
      });
      console.log(JSON.stringify(status, null, 2));
      return;
    }
    case "stop": {
      const timeoutMs = parsed.flags.timeout ? Number(parsed.flags.timeout) : undefined;
      const res = await stopDaemon(homeDir, { timeoutMs });
      console.log(JSON.stringify(res, null, 2));
      if (!res.stopped) process.exitCode = 1;
      return;
    }
    case "restart": {
      const host = getStringFlag(parsed.flags, "host");
      const portFlag = getStringFlag(parsed.flags, "port");
      const port = portFlag !== undefined ? Number(portFlag) : undefined;
      if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
        throw new Error(`Invalid port: ${String(parsed.flags.port)}`);
      }
      const stopTimeoutMs = parsed.flags.timeout ? Number(parsed.flags.timeout) : undefined;
      const watchdogSilentTimeoutRaw = getStringFlag(parsed.flags, "watchdog-silent-timeout-ms");
      const watchdogSilentTimeoutMs =
        watchdogSilentTimeoutRaw !== undefined
          ? parseWatchdogSilentTimeoutMs(watchdogSilentTimeoutRaw, "--watchdog-silent-timeout-ms")
          : undefined;
      const res = await restartDaemon({
        homeDir,
        host,
        port,
        stopTimeoutMs,
        watchdogSilentTimeoutMs,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    default:
      throw new Error(`Unknown daemon subcommand '${sub}'. Use status|start|stop|restart.`);
  }
}

async function handleVersionCommand(parsed: ParsedArgs, homeDir?: string): Promise<void> {
  const sub = parsed.positionals[0] ?? "check";
  switch (sub) {
    case "check": {
      const report = await inspectVersionCoherence({
        homeDir,
        probeRemotePeers: parsed.flags["no-peers"] !== true,
      });
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    case "history": {
      if (parsed.flags.record) {
        const recorded = recordVersionSnapshot({
          homeDir,
          note: getStringFlag(parsed.flags, "note"),
          source: "manual",
        });
        console.log(JSON.stringify(recorded, null, 2));
        return;
      }
      console.log(JSON.stringify(readVersionHistory(homeDir), null, 2));
      return;
    }
    case "plan": {
      const action = getStringFlag(parsed.flags, "action") === "rollback" ? "rollback" : "upgrade";
      const coherence = await inspectVersionCoherence({
        homeDir,
        probeRemotePeers: false,
      });
      const plan = planUpgradeOrRollback({
        homeDir,
        action,
        targetVersion: getStringFlag(parsed.flags, "version"),
        targetId: getStringFlag(parsed.flags, "id"),
        coherence,
      });
      console.log(JSON.stringify({ coherence, plan }, null, 2));
      return;
    }
    case "rollback": {
      const res = rollbackVersion({
        homeDir,
        targetId: getStringFlag(parsed.flags, "id"),
        targetVersion: getStringFlag(parsed.flags, "version"),
        dryRun: Boolean(parsed.flags["dry-run"]),
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    default:
      throw new Error(`Unknown version subcommand '${sub}'. Use check|history|rollback.`);
  }
}

async function runOnboarding(parsed: ParsedArgs) {
  const flag = (name: string) => {
    const value = getStringFlag(parsed.flags, name);
    if (!value) throw new Error(`Missing --${name}`);
    return value;
  };
  const json = (key: string) => {
    const file = flag(key);
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.size > 8 * 1024 * 1024) throw new Error(`Expected a regular JSON file under 8 MiB for --${key}`);
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      throw new Error(`Invalid JSON for --${key}`);
    }
  };
  const onlyReplay = parsed.positionals[0] === "replay";
  const replay: DeliveryTrace[] = onlyReplay || parsed.flags.replay ? json("replay") : [];
  if (onlyReplay) {
    const input = json("tree");
    const tree: DeliveryTree = input.tree ?? input;
    const result = replayDelivery(tree, replay);
    console.log(JSON.stringify({ digest: tree.digest, replay: result }, null, 2));
    if (result.status !== "matched") process.exitCode = result.status === "mismatch" ? 2 : 3;
    return;
  }
  const repo = fs.realpathSync(flag("repo"));
  const sop = parsed.flags.sop ? flag("sop") : undefined;
  const history: DeliveryTrace[] = parsed.flags.history ? json("history") : [];
  const readProject = (file: string) => {
    const native = fs.realpathSync(file) === path.join(repo, ".software-factory", "project.yaml");
    const { project } = validateProjectConfig(parseStructuredFile(file));
    if (!project) throw new Error("Invalid base ProjectConfig");
    if (native && project.target.repo === ".") project.target.repo = repo;
    if (fs.realpathSync(project.target.repo) !== repo) throw new Error("Base project targets another repository");
    return native ? project : loadProjectConfig(file);
  };
  const project = parsed.flags["base-project"] !== undefined ? readProject(flag("base-project")) : undefined;
  if (parsed.positionals[0] === "check") {
    const projectId = parsed.positionals[1];
    if (!projectId || parsed.positionals.length !== 2) throw new Error("Expected one project id");
    if (parsed.flags.agent !== undefined) throw new Error("Use project onboard to change the mapping agent");
    if (parsed.flags["run-checks"] !== undefined && parsed.flags["run-checks"] !== true) {
      throw new Error("--run-checks is a switch and takes no value");
    }
    const out = parsed.flags.out === undefined ? undefined : flag("out");
    if (out && (!out.endsWith(".json") || inside(repo, fs.realpathSync(path.dirname(out))) || fs.lstatSync(out, { throwIfNoEntry: false }))) {
      throw new Error("Choose a new .json file outside the project for --out");
    }
    const input = json("tree");
    const result = await checkProject(input.tree ?? input, {
      repo, sop, projectId, project, history, replay, runChecks: parsed.flags["run-checks"] === true,
    });
    if (out && result.project) {
      fs.writeFileSync(out, JSON.stringify(result.project, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    }
    const { report } = result;
    console.log(JSON.stringify(report, null, 2));
    if (report.replay.status !== "matched") process.exitCode = report.replay.status === "mismatch" ? 2 : 3;
    else if (report.localStatus === "failed") process.exitCode = 5;
    else if (report.nodes.some(n => !n.compiled || n.capability !== "automatic")) process.exitCode = 4;
    return;
  }
  const agent = parsed.flags.agent
    ? localMappingAgent(loadFactoryConfig(flag("config"), { homeDir: getStringFlag(parsed.flags, "home") }), flag("agent"))
    : undefined;
  const report = await onboardProject({
    repo, sop, history, replay, agent, requiredGates: project?.requiredGates,
  });
  console.log(JSON.stringify(report, null, 2));
  if (report.replay.status !== "matched") process.exitCode = report.replay.status === "mismatch" ? 2 : 3;
}

async function main(): Promise<void> {
  if (process.argv[2] === "pa") {
    if (process.argv.length !== 3) throw new Error("sf pa reads one operation from stdin");
    return (await import("./pa/cli.js")).runPaCli();
  }
  const parsed = parseCliArgs(process.argv.slice(2));
  const homeDir = getStringFlag(parsed.flags, "home");

  if (parsed.command === "--version" || parsed.command === "-v") {
    const fp = computeBuildFingerprint(APP_ROOT);
    if (parsed.flags.json) {
      console.log(JSON.stringify({ version: fp.version, buildHash: fp.buildHash, webVersion: fp.webVersion }, null, 2));
    } else {
      console.log(fp.version);
    }
    return;
  }

  if (parsed.command === "daemon") {
    await handleDaemonCommand(parsed, homeDir);
    return;
  }

  if (parsed.command === "version") {
    await handleVersionCommand(parsed, homeDir);
    return;
  }

  if (parsed.command === "flow") {
    const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
    try {
      const result = await runFlowCommand(kernel.compositions, parsed.positionals, parsed.flags);
      console.log(JSON.stringify(result, null, 2));
    } catch (err) {
      throw flowCliError(err);
    }
    return;
  }

  if (parsed.command === "trace") {
    await handleTraceCommand(parsed, homeDir);
    return;
  }

  // Offline onboarding must not initialize a registry or seed a factory.
  if (parsed.command === "project" && ["onboard", "replay", "check"].includes(parsed.positionals[0] ?? "")) {
    await runOnboarding(parsed);
    return;
  }

  if (parsed.command === "mcp") {
    const kernel = createFactoryKernel({ homeDir });
    await startMcpStdioServer({ kernel });
    return;
  }

  if (parsed.command === "help" || parsed.command === "--help" || parsed.command === "-h") {
    printHelp();
    return;
  }

  const kernel = createFactoryKernel({ homeDir });

  if (parsed.command === "signals") {
    const factoryId = getStringFlag(parsed.flags, "factory");
    if (!factoryId) throw new Error("Missing --factory");
    for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      try {
        if (line.length > 4096) throw new Error("Oversized signal");
        const signal = JSON.parse(line);
        if (signal.factoryId !== factoryId || !["dependencies", "resources", "external_inputs", "verifier_environment"].includes(signal.trigger)) {
          throw new Error("Unexpected signal source or trigger");
        }
        const result = await kernel.sessions.signal(signal);
        console.log(JSON.stringify({ eventId: signal.eventId, ...result }));
      } catch {
        console.log(JSON.stringify({ outcome: "rejected" }));
        process.exitCode = 1;
      }
    }
    return;
  }

  if (parsed.command === "init") {
    const specId = parsed.positionals[0];
    if (!specId) throw new Error("Missing <spec-id>");
    cmdInit(kernel, specId, parsed.flags);
    return;
  }

  if (parsed.command === "preset") {
    await handlePresetCommand(kernel, parsed);
    return;
  }

  if (parsed.command === "agent-pool") {
    const sub = parsed.positionals[0] ?? "show";
    if (sub === "path") {
      console.log(JSON.stringify({ poolPath: kernel.agentPool.getPath() }, null, 2));
      return;
    }
    if (sub === "show") {
      console.log(JSON.stringify(kernel.agentPool.get(), null, 2));
      return;
    }
    throw new Error(`Unknown agent-pool subcommand '${sub}'. Use show|path.`);
  }

  if (parsed.command === "factory") {
    await handleFactoryCommand(kernel, parsed);
    return;
  }

  if (parsed.command === "project") {
    await handleProjectCommand(kernel, parsed);
    return;
  }

  if (parsed.command === "pipeline") {
    await handlePipelineCommand(kernel, parsed);
    return;
  }

  if (parsed.command === "session") {
    await handleSessionCommand(kernel, parsed);
    return;
  }

  if (parsed.command === "scope") {
    await handleScopeCommand(kernel, parsed);
    return;
  }

  if (parsed.command === "adr") {
    await handleAdrCommand(kernel, parsed);
    return;
  }

  if (parsed.command === "decide") {
    await handleDecideCommand(kernel, parsed);
    return;
  }

  if (parsed.command === "workspace") {
    await handleWorkspaceCommand(kernel, parsed);
    return;
  }

  if (parsed.command === "artifact") {
    await handleArtifactCommand(kernel, parsed);
    return;
  }

  if (parsed.command === "serve") {
    await handleServeCommand(kernel, parsed);
    return;
  }

  if (parsed.command === "scheduler") {
    await handleSchedulerCommand(kernel, parsed);
    return;
  }

  if (parsed.command === "pool") {
    await handlePoolCommand(kernel, parsed);
    return;
  }

  if (parsed.command === "exceptions") {
    await handleExceptionsCommand(kernel, parsed);
    return;
  }

  if (parsed.command === "notifications") {
    await handleNotificationsCommand(kernel, parsed);
    return;
  }

  if (parsed.command === "requirement" || parsed.command === "requirements") {
    await handleRequirementCommand(kernel, parsed);
    return;
  }

  if (parsed.command === "parallel") {
    await handleParallelCommand(kernel, parsed);
    return;
  }

  if (parsed.command === "opt") {
    await handleOptCommand(kernel, parsed);
    return;
  }

  const target = resolveFactoryOrConfig(kernel, parsed.flags);
  const previousRunId = parsed.flags["previous-run"] === undefined ? undefined : traceIdParam(parsed.flags["previous-run"]);

  switch (parsed.command) {
    case "validate": {
      const specPath = parsed.positionals[0];
      if (!specPath) throw new Error("Missing <spec-path>");
      if (target.factoryId && !parsed.flags.config) {
        console.log(JSON.stringify(kernel.factories.validateSpec(target.factoryId, specPath), null, 2));
      } else {
        const cfgPath = target.configPath ?? DEFAULT_CONFIG;
        const config = loadFactoryConfig(cfgPath);
        const spec = loadWorkOrder(specPath, config);
        console.log(
          JSON.stringify(
            {
              valid: true,
              factory: config.metadata.name,
              specId: spec.metadata.id,
              riskLevel: spec.metadata.riskLevel,
              roles: {
                planner: spec.pipeline?.roles?.planner ?? "planner",
                builder: spec.pipeline?.roles?.builder ?? "builder",
                reviewer: spec.pipeline?.roles?.reviewer ?? "reviewer",
              },
              deterministicChecks: (spec.gates.deterministic ?? []).length,
              holdoutChecks: (spec.gates.holdout ?? []).length,
            },
            null,
            2
          )
        );
      }
      return;
    }
    case "agents": {
      const res = await kernel.factories.discoverAgents(target.factoryId);
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    case "discover": {
      const cfgPath =
        target.configPath ??
        (target.factoryId ? kernel.factories.get(target.factoryId).configPath : DEFAULT_CONFIG);
      const config = loadFactoryConfig(cfgPath);
      const hub = new AetherHubClient(config.aetherHub);
      const peers = await hub.discoverPeers();
      console.log(JSON.stringify({ discoveredPeers: peers }, null, 2));
      return;
    }
    case "compile-role": {
      const roleName = parsed.positionals[0];
      if (!roleName) throw new Error("Missing <role-name>");
      const compileTarget = getStringFlag(parsed.flags, "target", "claude")!;
      const stage = getStringFlag(parsed.flags, "stage", "build") as CompiledStage;
      const out = kernel.factories.compileRole(target.factoryId, roleName, {
        target: compileTarget,
        stage,
        model: getStringFlag(parsed.flags, "model"),
        reasoningEffort: parseEffortFlag(parsed.flags),
      });
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    case "plan": {
      const specPath = parsed.positionals[0];
      if (!specPath) throw new Error("Missing <spec-path>");
      const effort = parseEffortFlag(parsed.flags);
      if (target.factoryId && !parsed.flags.config) {
        const res = await kernel.sessions.start({
          factoryId: target.factoryId,
          specPath,
          previousRunId,
          mode: "plan",
          reasoningEffort: effort,
          wait: true,
        });
        printReceiptSummary(res.receipt!);
      } else {
        const receipt = await runWorkOrder({
          factoryId: target.factoryId,
          previousRunId,
          specPath,
          configPath: target.configPath ?? DEFAULT_CONFIG,
          homeDir: kernel.homeDir,
          reasoningEffort: effort,
          dryRunPlanOnly: true,
        });
        printReceiptSummary(receipt);
      }
      return;
    }
    case "verify-revision": {
      const specPath = parsed.positionals[0];
      if (!specPath) throw new Error("Missing <spec-path>");
      if (parsed.flags.approve !== undefined || parsed.flags["dry-run"] !== undefined || parsed.flags.mode !== undefined) {
        throw new Error("Revision verification requires separate admission");
      }
      const request = {
        specPath, previousRunId, factoryId: target.factoryId, reasoningEffort: parseEffortFlag(parsed.flags),
        baseSha: getStringFlag(parsed.flags, "base-sha") ?? "", headSha: getStringFlag(parsed.flags, "head-sha") ?? "",
        unitId: getStringFlag(parsed.flags, "unit"), projectId: getStringFlag(parsed.flags, "project"),
      };
      const receipt = target.factoryId && !parsed.flags.config
        ? (await kernel.sessions.verifyRevision({ ...request, wait: true })).receipt!
        : await verifyRevision({ ...request, configPath: target.configPath ?? DEFAULT_CONFIG, homeDir: kernel.homeDir });
      printReceiptSummary(receipt);
      if (!["passed", "paused_for_approval", "waiting_inputs"].includes(receipt.status)) process.exitCode = 1;
      return;
    }
    case "run": {
      if (["head-sha", "base-sha", "verify-only", "read-only", "mode"].some(k => parsed.flags[k] !== undefined)) {
        throw new Error("Use sf verify-revision with both SHAs");
      }
      const specPath = parsed.positionals[0];
      if (!specPath) throw new Error("Missing <spec-path>");
      const effort = parseEffortFlag(parsed.flags);
      let receipt: RunReceipt;
      if (target.factoryId && !parsed.flags.config) {
        const res = await kernel.sessions.start({
          factoryId: target.factoryId,
          specPath,
          previousRunId,
          mode: parsed.flags["dry-run"] ? "plan" : "run",
          approve: parsed.flags.approve === true || parsed.flags.approve === "true",
          reasoningEffort: effort,
          wait: true,
        });
        receipt = res.receipt!;
      } else {
        receipt = await runWorkOrder({
          factoryId: target.factoryId,
          previousRunId,
          specPath,
          configPath: target.configPath ?? DEFAULT_CONFIG,
          homeDir: kernel.homeDir,
          approve: parsed.flags.approve === true || parsed.flags.approve === "true",
          reasoningEffort: effort,
          dryRunPlanOnly: Boolean(parsed.flags["dry-run"]),
        });
      }
      printReceiptSummary(receipt);
      if (receipt.status !== "passed" && receipt.status !== "paused_for_approval" && receipt.status !== "waiting_inputs") {
        process.exitCode = 1;
      }
      return;
    }
    case "resume": {
      const runId = parsed.positionals[0];
      if (!runId) throw new Error("Missing <run-id>");
      const effort = parseEffortFlag(parsed.flags);
      let receipt: RunReceipt;
      if (target.factoryId && !parsed.flags.config) {
        const res = await kernel.sessions.resume(runId, {
          factoryId: target.factoryId,
          approvalId: getStringFlag(parsed.flags, "approval-id"),
          grantRef: getStringFlag(parsed.flags, "grant"),
          continuePlan: parsed.flags["continue-plan"] === true,
          comparedRunId: getStringFlag(parsed.flags, "compared-run"),
          approve: parsed.flags.approve === true || parsed.flags.approve === "true",
          reasoningEffort: effort,
          wait: true,
        });
        receipt = res.receipt!;
      } else {
        receipt = await resumeRun({
          factoryId: target.factoryId,
          runId,
          configPath: target.configPath ?? DEFAULT_CONFIG,
          homeDir: kernel.homeDir,
          approvalId: getStringFlag(parsed.flags, "approval-id"),
          grantRef: getStringFlag(parsed.flags, "grant"),
          continuePlan: parsed.flags["continue-plan"] === true,
          comparedRunId: getStringFlag(parsed.flags, "compared-run"),
          approve: parsed.flags.approve === true || parsed.flags.approve === "true",
          reasoningEffort: effort,
        });
      }
      printReceiptSummary(receipt);
      if (receipt.status !== "passed" && receipt.status !== "paused_for_approval" && receipt.status !== "waiting_inputs") {
        process.exitCode = 1;
      }
      return;
    }
    case "visual-check": {
      const runId = parsed.positionals[0];
      if (!runId || !target.factoryId) throw new Error("Expected run ID and registered factory");
      const detail = await kernel.sessions.get(runId, target.factoryId, { skipExtras: true });
      const visualAcceptance = detail.progress?.visualAcceptance;
      console.log(JSON.stringify({ runId, visualAcceptance: visualAcceptance ?? null }, null, 2));
      if (detail.state.status !== "passed" || !visualAcceptance?.cleared) process.exitCode = 1;
      return;
    }
    case "status": {
      const runId = parsed.positionals[0];
      if (parsed.flags.config && (!runId || !target.factoryId)) {
        await cmdStatusExplicitConfig(runId, path.resolve(String(parsed.flags.config)), kernel.homeDir);
      } else if (runId) {
        const detail = await kernel.sessions.get(runId, target.factoryId);
        printStatus(detail.state, detail.receipt, detail.summary.actions, detail.summary.health, detail.deliveryEvidence, detail.progress?.visualAcceptance);
      } else {
        console.log(JSON.stringify(kernel.sessions.list({ factoryId: target.factoryId }), null, 2));
      }
      return;
    }
    case "clean": {
      const runId = parsed.positionals[0];
      if (!runId) throw new Error("Missing <run-id>");
      checkRunId(runId);
      const deleteBranch = Boolean(parsed.flags["delete-branch"]);
      if (parsed.flags.config) {
        const absConfig = path.resolve(String(parsed.flags.config));
        const config = loadFactoryConfig(absConfig);
        const runsDir = path.isAbsolute(config.runtime.runsDir)
          ? config.runtime.runsDir
          : path.resolve(path.dirname(absConfig), config.runtime.runsDir);
        const stateFile = path.join(runsDir, runId, "state.json");
        if (!fs.existsSync(stateFile)) throw new Error(`Run state not found: ${stateFile}`);
        const st = JSON.parse(fs.readFileSync(stateFile, "utf8")) as RunState;
        if (st.status === "running" || fs.existsSync(path.join(runsDir, runId, PENDING_RECOVERY))) {
          throw new Error("Cannot clean an active or unconfirmed execution");
        }
        if (st.worktreeCreated === false) throw new Error("Run does not own a worktree");
        await removeWorktree(st.targetRepo, st.worktreePath, st.worktreeBranch, deleteBranch, {
          silentExecMode: config.runtime.silentExecMode,
          pythonwPath: config.runtime.pythonwPath,
        });
        console.log(
          `Cleaned worktree for run '${runId}' (branch '${st.worktreeBranch}' ${deleteBranch ? "deleted" : "preserved"}).`
        );
      } else {
        const res = await kernel.sessions.clean(runId, {
          factoryId: target.factoryId,
          deleteBranch,
        });
        console.log(
          `Cleaned worktree for run '${res.sessionId}' (branch '${res.branch}' ${res.branchDeleted ? "deleted" : "preserved"}).`
        );
      }
      return;
    }
    case "doctor": {
      const res = await kernel.factories.doctor(target.factoryId, {
        live: Boolean(parsed.flags.live),
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    default:
      throw new Error(`Unknown command '${parsed.command}'. Run 'sf help' for usage.`);
  }
}

main().catch((err) => {
  console.error(`[software-factory] ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
