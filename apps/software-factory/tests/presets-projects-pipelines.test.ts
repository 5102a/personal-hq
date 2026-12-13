import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { stringify as stringifyYaml } from "yaml";
import {
  resolveEffectiveWorkOrder,
  resolveRoleDefinition,
  validateFactoryConfig,
} from "../src/config/loader.js";
import { execSilent } from "../src/exec/silent-exec.js";
import {
  createFactoryKernel,
  createRemoteFactoryClient,
  DEFAULT_OFFICIAL_PRESET_ID,
} from "../src/kernel/index.js";
import { handleMcpJsonRpc } from "../src/mcp/handler.js";
import { startFactoryServer } from "../src/server/index.js";

async function initTempGitRepo(dir: string): Promise<void> {
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
  fs.writeFileSync(path.join(dir, "AGENTS.md"), "# Project Guide\nKeep diffs minimal.\n", "utf8");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "demo", type: "module" }), "utf8");
  fs.writeFileSync(path.join(dir, "src", "greet.mjs"), `export function greet(name) { return "Hi " + name; }\n`, "utf8");
  fs.writeFileSync(
    path.join(dir, "tests", "greet.test.mjs"),
    `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { greet } from "../src/greet.mjs";\ntest("greet", () => { assert.equal(greet("World"), "Hello, World!"); });\n`,
    "utf8"
  );
  await execSilent({ command: "git", args: ["init", "-b", "main"], cwd: dir, mode: "node-hidden" });
  await execSilent({ command: "git", args: ["config", "user.email", "test@local"], cwd: dir, mode: "node-hidden" });
  await execSilent({ command: "git", args: ["config", "user.name", "Test"], cwd: dir, mode: "node-hidden" });
  await execSilent({ command: "git", args: ["add", "-A"], cwd: dir, mode: "node-hidden" });
  await execSilent({ command: "git", args: ["commit", "-m", "init"], cwd: dir, mode: "node-hidden" });
}

describe("Official Presets, Managed Per-Factory Storage, Projects & Pipelines (v0.2.0)", () => {
  it("auto-installs editable official preset under SF_HOME without touching package dir", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-preset-home-"));
    try {
      const kernel = createFactoryKernel({ homeDir: tmp });
      const presets = kernel.presets.list();
      assert.ok(presets.some((p) => p.id === DEFAULT_OFFICIAL_PRESET_ID));
      assert.ok(presets.some((p) => p.id === "software-dev-local"));

      const factories = kernel.factories.list();
      assert.equal(factories.length, 1);
      const def = factories[0]!;
      assert.equal(def.id, DEFAULT_OFFICIAL_PRESET_ID);
      assert.equal(def.storageMode, "managed");
      assert.equal(def.preset, DEFAULT_OFFICIAL_PRESET_ID);
      assert.equal(def.isDefault, true);
      assert.equal(def.valid, true);
      assert.ok(def.configPath.startsWith(path.join(tmp, "factories", DEFAULT_OFFICIAL_PRESET_ID)));
      assert.equal(def.pipelineCount, 3);

      // User can edit the materialized factory.yaml freely and reload
      const raw = fs.readFileSync(def.configPath, "utf8");
      const edited = raw.replace("maxRepairRounds: 2", "maxRepairRounds: 4");
      fs.writeFileSync(def.configPath, edited, "utf8");
      const reloadedCfg = kernel.factories.getConfig(def.id);
      assert.equal(reloadedCfg.config.defaults.maxRepairRounds, 4);

      // User can create additional custom factories and switch default
      const personal = kernel.factories.create({
        id: "personal-dev",
        name: "Personal Software R&D Factory",
        preset: "software-dev-local",
        setDefault: true,
      });
      assert.equal(personal.id, "personal-dev");
      assert.equal(personal.storageMode, "managed");
      assert.equal(personal.preset, "software-dev-local");
      assert.equal(personal.isDefault, true);
      assert.equal(kernel.factories.getDefaultId(), "personal-dev");

      const switched = kernel.factories.setDefault(DEFAULT_OFFICIAL_PRESET_ID);
      assert.equal(switched.isDefault, true);
      assert.equal(kernel.factories.getDefaultId(), DEFAULT_OFFICIAL_PRESET_ID);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("merges Pipeline < Project < WorkOrder with security monotonicity and runs end-to-end", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-proj-pipe-"));
    try {
      const homeDir = path.join(tmp, "sf-home");
      const repoDir = path.join(tmp, "demo-repo");
      await initTempGitRepo(repoDir);

      const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
      const createdFactory = kernel.factories.create({
        id: "personal-dev",
        preset: "minimal",
        setDefault: true,
      });

      // Configure mock scenario + sharedCapabilities inside editable factory.yaml
      const scenarioPath = path.join(createdFactory.rootDir, "scenario.json");
      fs.writeFileSync(
        scenarioPath,
        JSON.stringify({
          plan: {
            summary: "Fix greet output",
            steps: ["Update src/greet.mjs"],
            plannedFiles: ["src/greet.mjs"],
            risks: [],
          },
          buildRounds: [
            {
              summary: "Implemented greet fix",
              operations: [
                {
                  action: "write",
                  path: "src/greet.mjs",
                  content: `export function greet(name) { return \`Hello, \${name}!\`; }\n`,
                },
              ],
            },
          ],
          review: { approved: true, summary: "Minimal clean fix", blockers: [], suggestions: [] },
        }),
        "utf8"
      );

      const cfgRaw = fs
        .readFileSync(createdFactory.configPath, "utf8")
        .replace(
          "  mock-local:\n    kind: mock",
          `  mock-local:\n    kind: mock\n    scenarioPath: ${JSON.stringify(scenarioPath.replace(/\\/g, "/"))}`
        )
        .replace(
          "sharedCapabilities: []",
          `sharedCapabilities:\n  - id: demo-cli\n    kind: cli\n    description: Demo capability provided by demo-app\n    providedByProject: demo-app\n    entry: "node src/greet.mjs"`
        );
      fs.writeFileSync(createdFactory.configPath, cfgRaw, "utf8");

      const cfgView = kernel.factories.getConfig("personal-dev");
      assert.equal(cfgView.config.sharedCapabilities?.length, 1);
      assert.equal(cfgView.config.sharedCapabilities?.[0]?.providedByProject, "demo-app");

      // Add a custom bugfix pipeline with stricter deny rule & repair round override
      fs.writeFileSync(
        path.join(createdFactory.pipelinesDir, "bugfix.yaml"),
        stringifyYaml({
          apiVersion: "software-factory/v1",
          kind: "PipelineConfig",
          metadata: { id: "bugfix", name: "Bugfix" },
          roleOverrides: {
            builder: {
              capabilities: {
                tools: { deny: ["shell_push"] },
                directories: { deny: ["secrets/**"] },
              },
            },
          },
          limits: { maxRepairRounds: 3 },
        }),
        "utf8"
      );

      // Register project with forbiddenPaths & capabilities deny
      const projSummary = kernel.projects.upsert(
        {
          id: "demo-app",
          repo: repoDir,
          config: {
            apiVersion: "software-factory/v1",
            kind: "ProjectConfig",
            metadata: {
              id: "demo-app",
              name: "Demo App",
              tags: ["node", "esm"],
              repositoryUrl: "https://github.com/example/demo-app",
            },
            target: {
              repo: repoDir,
              baseBranch: "main",
              branchPrefix: "factory/demo-app/",
              agentsGuide: "AGENTS.md",
            },
            defaults: {
              pipeline: "bugfix",
              riskLevel: "green",
              scope: {
                allowedPaths: ["src/**", "tests/**"],
                forbiddenPaths: [".env*", "deploy/**"],
              },
              gates: {
                deterministic: [{ name: "unit-tests", command: "node --test", timeoutSec: 30 }],
                review: { enabled: true, requireApprove: true },
              },
              capabilities: {
                mcpServers: { deny: ["truenas"] },
              },
            },
          },
        },
        "personal-dev"
      );
      assert.equal(projSummary.id, "demo-app");
      assert.equal(projSummary.repoExists, true);

      // Create minimal WorkOrder referencing only project + goal + extra forbidden path
      const createdSpec = kernel.factories.createSpec("personal-dev", {
        id: "fix-greet",
        project: "demo-app",
        title: "Fix greet return format",
        goal: "Return Hello, <name>! from greet()",
        requirements: ['greet("World") === "Hello, World!"'],
        forbiddenPaths: ["README.md"],
      });

      const resolved = resolveEffectiveWorkOrder(createdSpec.specPath, cfgView.config, {
        projectsDir: createdFactory.projectsDir,
        pipelinesDir: createdFactory.pipelinesDir,
      });
      assert.equal(resolved.projectId, "demo-app");
      assert.equal(resolved.pipelineId, "bugfix");
      assert.equal(resolved.spec.target.repo, repoDir);
      assert.equal(resolved.spec.metadata.riskLevel, "green");
      assert.equal(resolved.spec.limits?.maxRepairRounds, 3);
      assert.ok(resolved.spec.intent.contextFiles?.includes("AGENTS.md"));
      // Security monotonicity: Project forbiddenPaths + WorkOrder forbiddenPaths are unioned
      assert.ok(resolved.spec.scope.forbiddenPaths?.includes(".env*"));
      assert.ok(resolved.spec.scope.forbiddenPaths?.includes("deploy/**"));
      assert.ok(resolved.spec.scope.forbiddenPaths?.includes("README.md"));
      // Role capabilities deny rules from Pipeline + Project are unioned
      const builderDef = resolveRoleDefinition(
        cfgView.config,
        "builder",
        resolved.spec.pipeline?.roleOverrides?.builder,
        createdFactory.rootDir
      );
      assert.ok(builderDef.roleContext.capabilities.toolsDeny.includes("shell_push"));
      assert.ok(builderDef.roleContext.capabilities.mcpDeny.includes("truenas"));
      assert.ok(builderDef.roleContext.capabilities.denyDirs.includes("secrets/**"));

      // Run end-to-end session targeting personal-dev explicitly
      const runRes = await kernel.sessions.start({
        factoryId: "personal-dev",
        specPath: "fix-greet",
        wait: true,
      });
      assert.equal(runRes.status, "passed");
      assert.equal(runRes.receipt?.projectId, "demo-app");
      assert.equal(runRes.receipt?.pipelineId, "bugfix");

      // Filter sessions by projectId
      const projSessions = kernel.sessions.list({ factoryId: "personal-dev", projectId: "demo-app" });
      assert.equal(projSessions.length, 1);
      assert.equal(projSessions[0]!.projectId, "demo-app");
      assert.equal(kernel.sessions.list({ factoryId: "personal-dev", projectId: "other" }).length, 0);

      // Verify ledger recorded projectId & pipelineId
      const ledgerFile = path.join(createdFactory.rootDir, "ledger", "runs.jsonl");
      const ledgerLine = JSON.parse(fs.readFileSync(ledgerFile, "utf8").trim()) as Record<string, unknown>;
      assert.equal(ledgerLine.projectId, "demo-app");
      assert.equal(ledgerLine.pipelineId, "bugfix");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("exposes presets, managed factory creation, projects & pipelines across HTTP REST and MCP", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-api-v02-"));
    const homeDir = path.join(tmp, "sf-home");
    const repoDir = path.join(tmp, "repo");
    await initTempGitRepo(repoDir);

    const kernel = createFactoryKernel({ homeDir });
    const server = await startFactoryServer({ kernel, port: 0, host: "127.0.0.1" });
    try {
      const client = createRemoteFactoryClient({ baseUrl: server.url, token: server.token });

      const presets = await client.presets.list();
      assert.ok(presets.presets.length >= 3);

      const createdFactory = await client.factories.create({
        id: "work-dev",
        name: "Work Software Factory",
        preset: "software-dev-local",
        setDefault: true,
      });
      assert.equal(createdFactory.id, "work-dev");
      assert.equal(createdFactory.isDefault, true);

      const proj = await client.projects.upsert("work-dev", {
        id: "alpha",
        name: "Alpha Service",
        repo: repoDir,
        defaultPipeline: "feature-dev",
        riskLevel: "green",
        tags: ["node"],
      });
      assert.equal(proj.id, "alpha");

      const projList = await client.projects.list("work-dev");
      assert.equal(projList.projects.length, 1);

      const plList = await client.pipelines.list("work-dev");
      assert.equal(plList.pipelines.length, 3);

      const specRes = await client.factories.createSpec("work-dev", {
        id: "alpha-task",
        project: "alpha",
        pipeline: "bugfix",
        title: "Alpha bugfix",
        goal: "Fix alpha edge case",
      });
      assert.equal(specRes.spec.project, "alpha");
      assert.equal(specRes.spec.pipeline?.ref, "bugfix");

      // MCP JSON-RPC direct verification
      const mcpProjects = await handleMcpJsonRpc(kernel, {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "sf_project_list", arguments: { factoryId: "work-dev" } },
      });
      const sc = (mcpProjects?.result as { structuredContent: { projects: Array<{ id: string }> } })
        .structuredContent;
      assert.equal(sc.projects[0]?.id, "alpha");

      const mcpRes = await handleMcpJsonRpc(kernel, {
        jsonrpc: "2.0",
        id: 11,
        method: "resources/read",
        params: { uri: "sf://factories/work-dev/pipelines" },
      });
      const text = (mcpRes?.result as { contents: Array<{ text: string }> }).contents[0]!.text;
      assert.ok(text.includes("feature-dev"));
      assert.ok(text.includes("bugfix"));

      // Validate invalid sharedCapability is rejected
      const badCap = validateFactoryConfig({
        apiVersion: "software-factory/v1",
        kind: "FactoryConfig",
        metadata: { name: "bad-cap" },
        providers: { m: { kind: "mock" } },
        roles: { planner: { primary: "m" }, builder: { primary: "m" }, reviewer: { primary: "m" } },
        sharedCapabilities: [{ id: "Bad ID", kind: "invalid" }],
      });
      assert.equal(badCap.valid, false);

      const removed = await client.projects.remove("work-dev", "alpha");
      assert.equal(removed.removed, true);
    } finally {
      await server.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
