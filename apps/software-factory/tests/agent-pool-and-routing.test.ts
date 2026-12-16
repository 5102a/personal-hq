import { sha256 } from "../src/verifier/evidence.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import {
  buildA2aRoleMetadata,
  compileRoleForLocalCli,
  createFactoryKernel,
  loadFactoryConfig,
  resolveEffectiveReasoningEffort,
  resolveRoleDefinition,
} from "../src/kernel/index.js";

function initTempGitRepo(dir: string): void {
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "index.ts"), "export const ok = true;\n", "utf8");
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test Bot"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
}

test("shared AgentPool inherits transport-compatible providers across managed factories", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "sf-pool-test-"));
  try {
    const kernel = createFactoryKernel({ homeDir: tmpHome, autoSeedDefaultFactory: false });
    kernel.agentPool.save({
      apiVersion: "software-factory/v1",
      kind: "AgentPoolConfig",
      metadata: { name: "Shared Pool" },
      providers: {
        "local-agy": {
          kind: "aether-a2a",
          peer: "local",
          agentId: "agy",
          model: "gemini-4-neon",
          reasoningEffort: "high",
        },
        "mac-claude": {
          kind: "aether-a2a",
          peer: "MacBook-Pro",
          agentId: "claude",
          model: "claude-opus-5.5",
          reasoningEffort: "high",
        },
        "direct-codex": {
          kind: "local-cli",
          preset: "codex",
          model: "gpt-6.3-astra",
          reasoningEffort: "medium",
        },
      },
    });

    const facDir = path.join(tmpHome, "factories", "proj-a");
    fs.mkdirSync(facDir, { recursive: true });
    const cfgPath = path.join(facDir, "factory.yaml");
    // Notice: factory.yaml does NOT redeclare mac-claude or local-agy; it inherits them from agents.yaml!
    fs.writeFileSync(
      cfgPath,
      `apiVersion: software-factory/v1
kind: FactoryConfig
metadata:
  name: Project A Factory
runtime:
  runsDir: ./runs
  transportMode: aether-hub
  silentExecMode: node-hidden
providers:
  local-codex:
    kind: aether-a2a
    peer: local
    agentId: codex
    model: gpt-6.3-astra
roles:
  planner:
    primary:
      provider: local-agy
      model: gemini-4-neon
      reasoningEffort: high
    fallback:
      - provider: local-codex
        model: gpt-6.3-astra
        reasoningEffort: high
      - provider: mac-claude
        model: claude-opus-5.5
        reasoningEffort: xhigh
  builder:
    primary:
      provider: local-codex
      reasoningEffort: auto
    fallback:
      - provider: mac-claude
        reasoningEffort: high
      - provider: local-agy
        reasoningEffort: medium
  reviewer:
    primary:
      provider: mac-claude
      reasoningEffort: high
    fallback:
      - local-agy
      - local-codex
`,
      "utf8"
    );

    const cfg = loadFactoryConfig(cfgPath);
    assert.ok(cfg.providers["local-agy"], "should inherit aether-a2a local-agy from shared pool");
    assert.ok(cfg.providers["mac-claude"], "should inherit aether-a2a mac-claude from shared pool");
    assert.equal(
      cfg.providers["direct-codex"],
      undefined,
      "must NOT inherit local-cli provider when factory transportMode=aether-hub"
    );

    const planner = resolveRoleDefinition(cfg, "planner", undefined, facDir);
    assert.deepEqual(planner.providers, ["local-agy", "local-codex", "mac-claude"]);
    assert.equal(planner.targets.length, 3);
    assert.equal(planner.targets[0]?.model, "gemini-4-neon");
    assert.equal(planner.targets[2]?.model, "claude-opus-5.5");
    assert.equal(planner.targets[2]?.reasoningEffort, "xhigh");

    // Runtime dynamic reasoningEffort override takes precedence over static role targets
    const plannerLow = resolveRoleDefinition(cfg, "planner", undefined, facDir, {
      runtimeEffortOverride: "low",
    });
    assert.equal(plannerLow.targets[0]?.reasoningEffort, "low");
    assert.equal(plannerLow.targets[2]?.reasoningEffort, "low");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("resolveEffectiveReasoningEffort dynamically escalates auto effort by risk and repair round", () => {
  assert.equal(
    resolveEffectiveReasoningEffort({ configured: "low", riskLevel: "yellow", stage: "plan" }),
    "low"
  );
  assert.equal(
    resolveEffectiveReasoningEffort({ configured: "auto", riskLevel: "green", stage: "plan" }),
    "medium"
  );
  assert.equal(
    resolveEffectiveReasoningEffort({ configured: "auto", riskLevel: "yellow", stage: "plan" }),
    "high"
  );
  assert.equal(
    resolveEffectiveReasoningEffort({ configured: "auto", riskLevel: "green", stage: "build", round: 1 }),
    "medium"
  );
  assert.equal(
    resolveEffectiveReasoningEffort({ configured: "auto", riskLevel: "green", stage: "repair", round: 2 }),
    "high"
  );
  assert.equal(
    resolveEffectiveReasoningEffort({ configured: "auto", riskLevel: "green", stage: "repair", round: 3 }),
    "xhigh"
  );
});

test("compileRoleForLocalCli and buildA2aRoleMetadata emit model and reasoningEffort flags for agy/codex/claude", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-compile-effort-"));
  try {
    const role = {
      roleName: "builder",
      capabilities: {
        toolsAllow: ["read_file", "edit_file"],
        toolsDeny: ["web_fetch"],
        mcpAllow: [],
        mcpDeny: [],
        skills: [],
        readDirs: ["**"],
        writeDirs: ["src/**"],
        denyDirs: [".env*"],
      },
    };

    const agy = compileRoleForLocalCli({
      provider: { kind: "local-cli", preset: "agy" },
      role,
      stage: "plan",
      worktreePath: tmpDir,
      artifactsDir: tmpDir,
      execution: { model: "gemini-4-neon", reasoningEffort: "high" },
    });
    assert.ok(agy.args.includes("--model") && agy.args.includes("gemini-4-neon"));
    assert.ok(agy.args.includes("--effort") && agy.args.includes("high"));

    const codex = compileRoleForLocalCli({
      provider: { kind: "local-cli", preset: "codex" },
      role,
      stage: "build",
      worktreePath: tmpDir,
      artifactsDir: tmpDir,
      execution: { model: "gpt-6.3-astra", reasoningEffort: "max" },
    });
    assert.ok(codex.args.includes("--model") && codex.args.includes("gpt-6.3-astra"));
    assert.ok(codex.args.includes("model_reasoning_effort=xhigh"));

    const claude = compileRoleForLocalCli({
      provider: { kind: "local-cli", preset: "claude" },
      role,
      stage: "review",
      worktreePath: tmpDir,
      artifactsDir: tmpDir,
      execution: { model: "claude-opus-5.5", reasoningEffort: "xhigh" },
    });
    assert.ok(claude.args.includes("--model") && claude.args.includes("claude-opus-5.5"));
    assert.ok(claude.args.includes("--effort") && claude.args.includes("xhigh"));

    const meta = buildA2aRoleMetadata(role, "build", {
      model: "deepseek-v4.1-flash",
      reasoningEffort: "medium",
    });
    assert.equal(meta.model, "deepseek-v4.1-flash");
    assert.equal(meta.reasoningEffort, "medium");
    assert.deepEqual(meta.executionConfig, {
      model: "deepseek-v4.1-flash",
      reasoningEffort: "medium",
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("AetherA2a fallback chain degrades automatically on primary failure and forwards model + reasoningEffort metadata", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sf-fallback-a2a-"));
  const repoDir = path.join(tmpRoot, "repo");
  const homeDir = path.join(tmpRoot, "home");
  initTempGitRepo(repoDir);

  const recordedCalls: Array<{
    url: string;
    model?: string;
    effort?: string;
    stage?: string;
  }> = [];

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    const url = req.url ?? "/";

    if (url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, device_name: "TestHost", endpoint_id: "ep1", app_version: "0.6.1" }));
      return;
    }

    const meta = body?.params?.message?.metadata ?? {};
    recordedCalls.push({
      url,
      model: meta.model,
      effort: meta.reasoningEffort,
      stage: meta.softwareFactoryStage,
    });

    // Simulate primary planner (local:agy) failing so it MUST fall back to local:codex!
    if (url.includes("/a2a/local/agy/rpc")) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "agy rate limited" }));
      return;
    }

    const stage = meta.softwareFactoryStage;
    const responsePayload =
      stage === "plan"
        ? JSON.stringify({
            summary: "Fallback plan from codex",
            steps: ["Update src/index.ts"],
            plannedFiles: ["src/index.ts"],
            risks: [],
          })
        : stage === "build"
          ? JSON.stringify({
              summary: "Updated src/index.ts",
              operations: [
                {
                  action: "write",
                  path: "src/index.ts",
                  content: "export const ok = true;\nexport const routed = true;\n",
                },
              ],
            })
          : JSON.stringify({
              approved: true,
              summary: "Looks clean",
              blockers: [],
              suggestions: [],
            });

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id ?? "1",
        result: {
          id: "t-1",
          contextId: "ctx-1",
          metadata: stage === "review" ? { reviewIsolation: {
            mode: "artifact-only", promptDigest: sha256(body.params.message.parts[0].text),
            resultDigest: sha256(responsePayload), deniedReads: 0,
          } } : undefined,
          status: {
            state: "completed",
            timestamp: new Date().toISOString(),
            message: { role: "agent", parts: [{ kind: "text", text: responsePayload }] },
          },
        },
      })
    );
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");

  try {
    const descPath = path.join(tmpRoot, "agent-hub.json");
    fs.writeFileSync(
      descPath,
      JSON.stringify({
        pid: process.pid,
        bind_addr: `127.0.0.1:${addr.port}`,
        base_url: `http://127.0.0.1:${addr.port}`,
        auth_token: "test-token",
        endpoint_id: "ep1",
        device_name: "TestHost",
        app_version: "0.6.1",
      }),
      "utf8"
    );

    const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
    kernel.agentPool.save({
      apiVersion: "software-factory/v1",
      kind: "AgentPoolConfig",
      providers: {
        "local-agy": { kind: "aether-a2a", peer: "local", agentId: "agy", model: "gemini-4-neon" },
        "local-codex": { kind: "aether-a2a", peer: "local", agentId: "codex", model: "gpt-6.3-astra" },
        "mac-claude": { kind: "aether-a2a", peer: "MacBook-Pro", agentId: "claude", model: "claude-opus-5.5" },
      },
    });

    const facDir = path.join(homeDir, "factories", "demo");
    fs.mkdirSync(path.join(facDir, "specs"), { recursive: true });
    const cfgPath = path.join(facDir, "factory.yaml");
    fs.writeFileSync(
      cfgPath,
      `apiVersion: software-factory/v1
kind: FactoryConfig
metadata:
  name: Demo Factory
runtime:
  runsDir: ./runs
  transportMode: aether-hub
  silentExecMode: node-hidden
aetherHub:
  descriptorPath: ${JSON.stringify(descPath)}
roles:
  planner:
    primary:
      provider: local-agy
      model: gemini-4-neon
      reasoningEffort: high
    fallback:
      - provider: local-codex
        model: gpt-6.3-astra
        reasoningEffort: high
      - provider: mac-claude
        model: claude-opus-5.5
        reasoningEffort: high
  builder:
    primary:
      provider: local-codex
      model: gpt-6.3-astra
      reasoningEffort: medium
    fallback:
      - provider: mac-claude
        model: claude-opus-5.5
        reasoningEffort: high
  reviewer:
    primary:
      provider: mac-claude
      model: claude-opus-5.5
      reasoningEffort: high
    fallback:
      - provider: local-codex
        model: gpt-6.3-astra
        reasoningEffort: high
`,
      "utf8"
    );

    kernel.factories.register({ id: "demo", configPath: cfgPath, setDefault: true });
    const specCreated = kernel.factories.createSpec("demo", {
      id: "fallback-smoke",
      repo: repoDir,
      riskLevel: "green",
      goal: "Verify fallback and dynamic effort",
      requirements: ["Add routed export"],
      allowedPaths: ["src/**"],
      testCommand: "node -e \"process.exit(0)\"",
    });

    const res = await kernel.sessions.start({
      factoryId: "demo",
      specPath: specCreated.specPath,
      reasoningEffort: "xhigh",
      wait: true,
    });

    assert.equal(res.status, "passed");
    // Planner tried local-agy (failed 503), then automatically degraded to local-codex
    assert.equal(recordedCalls[0]?.url, "/a2a/local/agy/rpc");
    assert.equal(recordedCalls[0]?.model, "gemini-4-neon");
    assert.equal(recordedCalls[0]?.effort, "xhigh");
    assert.equal(recordedCalls[1]?.url, "/a2a/local/codex/rpc");
    assert.equal(recordedCalls[1]?.model, "gpt-6.3-astra");
    assert.equal(recordedCalls[1]?.effort, "xhigh");
    // Reviewer went to remote MacBook-Pro:claude with claude-opus-5.5 + xhigh
    const reviewCall = recordedCalls.find((c) => c.stage === "review");
    assert.equal(reviewCall?.url, "/a2a/peers/MacBook-Pro/claude/rpc");
    assert.equal(reviewCall?.model, "claude-opus-5.5");
    assert.equal(reviewCall?.effort, "xhigh");
  } finally {
    server.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
