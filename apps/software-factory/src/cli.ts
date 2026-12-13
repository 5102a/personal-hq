#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AetherHubClient } from "./aether/hub-client.js";
import { loadFactoryConfig, loadWorkOrder } from "./config/loader.js";
import { resumeRun, runWorkOrder } from "./engine/orchestrator.js";
import { createFactoryKernel, type SoftwareFactoryKernel } from "./kernel/kernel.js";
import { startMcpStdioServer } from "./mcp/index.js";
import type { CompiledStage } from "./profiles/compiler.js";
import { startFactoryServer } from "./server/index.js";
import type { RunReceipt, RunState, RunStatus } from "./types.js";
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
  WorkOrder & Pipeline:
    sf init <spec-id> [--repo <path>]
    sf validate <spec-path> [--factory <id> | --config <factory.yaml>]
    sf agents [--factory <id> | --config <factory.yaml>]
    sf discover [--factory <id> | --config <factory.yaml>]
    sf compile-role <role-name> [--target agy|codex|claude|aether-a2a] [--stage plan|build|review] [--factory <id> | --config <factory.yaml>]
    sf plan <spec-path> [--factory <id> | --config <factory.yaml>]
    sf run <spec-path> [--factory <id> | --config <factory.yaml>] [--approve] [--dry-run]
    sf resume <run-id> [--factory <id> | --config <factory.yaml>] [--approve]
    sf status [run-id] [--factory <id> | --config <factory.yaml>]
    sf clean <run-id> [--factory <id> | --config <factory.yaml>] [--delete-branch]
    sf doctor [--factory <id> | --config <factory.yaml>] [--live]

  Multi-Factory Management:
    sf factory list
    sf factory register <factory.yaml> [--id <id>] [--name <name>] [--specs-dir <dir>] [--default]
    sf factory unregister <id>
    sf factory inspect [id]

  Session Management:
    sf session list [--factory <id>] [--status <status>] [--limit <n>]
    sf session show <session-id> [--factory <id>]
    sf session events <session-id> [--after <seq>]
    sf session approve <session-id> [--reject] [--comment <text>]
    sf session cancel <session-id>

  Service & Protocol Interfaces:
    sf serve [--host 127.0.0.1] [--port 18920] [--home <dir>]
    sf mcp [--home <dir>]
`);
}

function cmdInit(specId: string, repoPath: string): void {
  if (!/^[a-z0-9][a-z0-9-_]{1,63}$/.test(specId)) {
    throw new Error(`Invalid spec-id '${specId}'. Use lowercase letters, digits, '-' or '_'.`);
  }
  const specFile = path.join(APP_ROOT, "specs", `${specId}.yaml`);
  const holdoutFile = path.join(APP_ROOT, "holdout", specId, "verify.mjs");

  if (fs.existsSync(specFile)) {
    throw new Error(`Spec already exists: ${specFile}`);
  }

  fs.mkdirSync(path.dirname(specFile), { recursive: true });
  fs.mkdirSync(path.dirname(holdoutFile), { recursive: true });

  const specYaml = `apiVersion: software-factory/v1
kind: WorkOrder
metadata:
  id: ${specId}
  title: Describe the deliverable for ${specId}
  riskLevel: green
target:
  repo: ${repoPath}
  baseBranch: main
  branchPrefix: factory/
intent:
  goal: State one clear, verifiable outcome.
  requirements:
    - Requirement 1 (concrete & testable)
  nonGoals:
    - Do not modify unrelated files.
scope:
  allowedPaths:
    - "src/**"
    - "tests/**"
  forbiddenPaths:
    - ".env*"
    - "holdout/**"
pipeline:
  roles:
    planner: planner
    builder: builder
    reviewer: reviewer
gates:
  deterministic:
    - name: unit-tests
      command: "node --test"
      timeoutSec: 60
  holdout:
    - name: holdout-contract
      type: command
      command: 'node "{{holdoutDir}}/verify.mjs" "{{worktree}}"'
      timeoutSec: 60
      redactOutputOnFailure: true
  review:
    enabled: true
    requireApprove: true
limits:
  maxRepairRounds: 2
  escalateAfterSameCause: 2
  stepTimeoutSec: 300
  maxTotalMinutes: 20
governance:
  onYellow: pause_for_approval
  onRed: block
  autoMergeOnGreen: false
`;

  const holdoutScript = `import assert from "node:assert/strict";
import path from "node:path";

const worktree = process.argv[2];
assert.ok(worktree, "Expected worktree path as argv[2]");
console.log("Holdout verification placeholder against:", path.resolve(worktree));
`;

  fs.writeFileSync(specFile, specYaml, "utf8");
  fs.writeFileSync(holdoutFile, holdoutScript, "utf8");

  console.log(`Created declarative WorkOrder: ${specFile}`);
  console.log(`Created isolated Holdout check: ${holdoutFile}`);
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

function cmdStatusExplicitConfig(runId: string | undefined, configPath: string): void {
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
    const runDir = path.join(runsDir, runId);
    const receiptPath = path.join(runDir, "receipt.json");
    const statePath = path.join(runDir, "state.json");
    if (fs.existsSync(receiptPath)) {
      console.log(fs.readFileSync(receiptPath, "utf8"));
      return;
    }
    if (fs.existsSync(statePath)) {
      console.log(fs.readFileSync(statePath, "utf8"));
      return;
    }
    throw new Error(`Run not found: ${runId}`);
  }

  const dirs = fs
    .readdirSync(runsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .reverse();

  const summary = dirs.map((id) => {
    const stateFile = path.join(runsDir, id, "state.json");
    if (!fs.existsSync(stateFile)) return { runId: id, status: "unknown" };
    const st = JSON.parse(fs.readFileSync(stateFile, "utf8")) as RunState;
    return {
      runId: st.runId,
      specId: st.specId,
      status: st.status,
      stage: st.currentStage,
      repairRound: st.repairRound,
      updatedAt: st.updatedAt,
    };
  });
  console.log(JSON.stringify(summary, null, 2));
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
    case "register": {
      const cfgPath = parsed.positionals[1];
      if (!cfgPath) throw new Error("Missing <factory.yaml> path");
      const tagsRaw = getStringFlag(parsed.flags, "tags");
      const summary = kernel.factories.register({
        id: getStringFlag(parsed.flags, "id"),
        configPath: cfgPath,
        name: getStringFlag(parsed.flags, "name"),
        description: getStringFlag(parsed.flags, "description"),
        specsDir: getStringFlag(parsed.flags, "specs-dir"),
        tags: tagsRaw ? tagsRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
        setDefault: Boolean(parsed.flags.default),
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
      console.log(
        JSON.stringify(
          {
            entry: cfg.entry,
            providers: cfg.config.providers,
            roles: cfg.resolvedRoles,
            defaults: cfg.config.defaults,
            specs,
          },
          null,
          2
        )
      );
      return;
    }
    default:
      throw new Error(`Unknown factory subcommand '${sub}'. Use list|register|unregister|inspect.`);
  }
}

async function handleSessionCommand(
  kernel: SoftwareFactoryKernel,
  parsed: ParsedArgs
): Promise<void> {
  const sub = parsed.positionals[0] ?? "list";
  const factoryId = getStringFlag(parsed.flags, "factory");
  switch (sub) {
    case "list": {
      const status = getStringFlag(parsed.flags, "status") as RunStatus | undefined;
      const limitStr = getStringFlag(parsed.flags, "limit");
      const limit = limitStr ? Number(limitStr) : undefined;
      console.log(JSON.stringify(kernel.sessions.list({ factoryId, status, limit }), null, 2));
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
    case "approve": {
      const sid = parsed.positionals[1];
      if (!sid) throw new Error("Missing <session-id>");
      const res = await kernel.sessions.approve(sid, {
        factoryId,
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
      throw new Error(`Unknown session subcommand '${sub}'. Use list|show|events|approve|cancel.`);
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

  const running = await startFactoryServer({
    kernel,
    host,
    port,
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

  await new Promise<void>((resolve) => {
    const shutdown = () => {
      void running.close().finally(() => resolve());
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}

async function main(): Promise<void> {
  const parsed = parseCliArgs(process.argv.slice(2));
  const homeDir = getStringFlag(parsed.flags, "home");

  if (parsed.command === "mcp") {
    const kernel = createFactoryKernel({ homeDir });
    await startMcpStdioServer({ kernel });
    return;
  }

  if (parsed.command === "help" || parsed.command === "--help" || parsed.command === "-h") {
    printHelp();
    return;
  }

  if (parsed.command === "init") {
    const specId = parsed.positionals[0];
    if (!specId) throw new Error("Missing <spec-id>");
    const repo = getStringFlag(parsed.flags, "repo", ".")!;
    cmdInit(specId, repo);
    return;
  }

  const kernel = createFactoryKernel({ homeDir });

  if (parsed.command === "factory") {
    await handleFactoryCommand(kernel, parsed);
    return;
  }

  if (parsed.command === "session") {
    await handleSessionCommand(kernel, parsed);
    return;
  }

  if (parsed.command === "serve") {
    await handleServeCommand(kernel, parsed);
    return;
  }

  const target = resolveFactoryOrConfig(kernel, parsed.flags);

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
      });
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    case "plan": {
      const specPath = parsed.positionals[0];
      if (!specPath) throw new Error("Missing <spec-path>");
      if (target.factoryId && !parsed.flags.config) {
        const res = await kernel.sessions.start({
          factoryId: target.factoryId,
          specPath,
          mode: "plan",
          wait: true,
        });
        printReceiptSummary(res.receipt!);
      } else {
        const receipt = await runWorkOrder({
          specPath,
          configPath: target.configPath ?? DEFAULT_CONFIG,
          dryRunPlanOnly: true,
        });
        printReceiptSummary(receipt);
      }
      return;
    }
    case "run": {
      const specPath = parsed.positionals[0];
      if (!specPath) throw new Error("Missing <spec-path>");
      let receipt: RunReceipt;
      if (target.factoryId && !parsed.flags.config) {
        const res = await kernel.sessions.start({
          factoryId: target.factoryId,
          specPath,
          mode: parsed.flags["dry-run"] ? "plan" : "run",
          approve: Boolean(parsed.flags.approve),
          wait: true,
        });
        receipt = res.receipt!;
      } else {
        receipt = await runWorkOrder({
          specPath,
          configPath: target.configPath ?? DEFAULT_CONFIG,
          approve: Boolean(parsed.flags.approve),
          dryRunPlanOnly: Boolean(parsed.flags["dry-run"]),
        });
      }
      printReceiptSummary(receipt);
      if (receipt.status !== "passed" && receipt.status !== "paused_for_approval") {
        process.exitCode = 1;
      }
      return;
    }
    case "resume": {
      const runId = parsed.positionals[0];
      if (!runId) throw new Error("Missing <run-id>");
      let receipt: RunReceipt;
      if (target.factoryId && !parsed.flags.config) {
        const res = await kernel.sessions.resume(runId, {
          factoryId: target.factoryId,
          approve: Boolean(parsed.flags.approve),
          wait: true,
        });
        receipt = res.receipt!;
      } else {
        receipt = await resumeRun({
          runId,
          configPath: target.configPath ?? DEFAULT_CONFIG,
          approve: Boolean(parsed.flags.approve),
        });
      }
      printReceiptSummary(receipt);
      if (receipt.status !== "passed" && receipt.status !== "paused_for_approval") {
        process.exitCode = 1;
      }
      return;
    }
    case "status": {
      const runId = parsed.positionals[0];
      if (parsed.flags.config) {
        cmdStatusExplicitConfig(runId, path.resolve(String(parsed.flags.config)));
      } else if (runId) {
        const detail = await kernel.sessions.get(runId, target.factoryId);
        console.log(JSON.stringify(detail.receipt ?? detail.state, null, 2));
      } else {
        console.log(JSON.stringify(kernel.sessions.list({ factoryId: target.factoryId }), null, 2));
      }
      return;
    }
    case "clean": {
      const runId = parsed.positionals[0];
      if (!runId) throw new Error("Missing <run-id>");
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
