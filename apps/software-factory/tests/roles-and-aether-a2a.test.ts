import { sha256 } from "../src/verifier/evidence.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { stringify as stringifyYaml } from "yaml";
import { AetherHubClient } from "../src/aether/hub-client.js";
import { resolveRoleDefinition } from "../src/config/loader.js";
import { runWorkOrder } from "../src/engine/orchestrator.js";
import { buildA2aRoleMetadata, compileRoleForLocalCli } from "../src/profiles/compiler.js";
import { importNativeAgentFile } from "../src/profiles/importer.js";
import type { FactoryConfig, ResolvedRoleContext } from "../src/types.js";

function createTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-a2a-repo-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: dir, windowsHide: true });
  fs.writeFileSync(path.join(dir, "README.md"), "# repo\n", "utf8");
  execFileSync("git", ["add", "-A"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, windowsHide: true });
  return dir;
}

describe("Native Agent Definition Importer & Heterogeneous Compiler", () => {
  it("imports Claude/Antigravity .md, Claude .json, and Codex .toml definitions into canonical role profiles", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-import-"));
    try {
      const mdPath = path.join(tmp, "sec-auditor.md");
      fs.writeFileSync(
        mdPath,
        `---
name: security-auditor
description: Security Review Specialist
tools: Read, Grep, Glob
disallowedTools: Write, Edit, Bash
mcpServers: [agy-fast_fast]
skills: [a11y-debugging]
---
You audit diffs strictly for auth, injection, and secret leaks.
`,
        "utf8"
      );
      const fromMd = importNativeAgentFile(mdPath);
      assert.equal(fromMd.sourceFormat, "claude-md");
      assert.equal(fromMd.persona?.title, "Security Review Specialist");
      assert.match(fromMd.persona?.background ?? "", /secret leaks/);
      assert.deepEqual(fromMd.capabilities?.tools?.allow, ["Read", "Grep", "Glob"]);
      assert.deepEqual(fromMd.capabilities?.tools?.deny, ["Write", "Edit", "Bash"]);
      assert.deepEqual(fromMd.capabilities?.mcpServers?.allow, ["agy-fast_fast"]);

      const jsonPath = path.join(tmp, "claude-agents.json");
      fs.writeFileSync(
        jsonPath,
        JSON.stringify({
          reviewer: {
            description: "JSON Reviewer",
            prompt: "Review carefully.",
            tools: ["Read"],
            disallowedTools: ["Write"],
          },
        }),
        "utf8"
      );
      const fromJson = importNativeAgentFile(jsonPath, "reviewer");
      assert.equal(fromJson.sourceFormat, "claude-json");
      assert.equal(fromJson.persona?.title, "JSON Reviewer");
      assert.deepEqual(fromJson.capabilities?.tools?.allow, ["Read"]);

      const tomlPath = path.join(tmp, "codex-agent.toml");
      fs.writeFileSync(
        tomlPath,
        `name = "codex-reviewer"
description = "Codex Read-Only Reviewer"
sandbox_mode = "read-only"
developer_instructions = """
Inspect git diffs and report regressions only.
"""

[mcp_servers.truenas]
enabled = false
`,
        "utf8"
      );
      const fromToml = importNativeAgentFile(tomlPath);
      assert.equal(fromToml.sourceFormat, "codex-toml");
      assert.equal(fromToml.persona?.title, "Codex Read-Only Reviewer");
      assert.deepEqual(fromToml.capabilities?.mcpServers?.deny, ["truenas"]);
      assert.deepEqual(fromToml.capabilities?.directories?.write, []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("compiles one canonical role definition down to agy, codex, claude, and aether-a2a", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-compile-"));
    try {
      const role: ResolvedRoleContext = {
        roleName: "frontend-builder",
        persona: {
          title: "Frontend Specialist",
          background: "Builds clean modern web components.",
          instructions: ["Prefer semantic HTML"],
        },
        capabilities: {
          toolsAllow: ["read_file", "write_file", "edit_file"],
          toolsDeny: ["shell_write"],
          mcpAllow: ["agy-fast_fast"],
          mcpDeny: ["truenas"],
          skills: [{ name: "modern-web-guidance" }],
          readDirs: ["src/**"],
          writeDirs: ["src/ui/**"],
          denyDirs: [".env*"],
        },
      };

      const agy = compileRoleForLocalCli({
        provider: { kind: "local-cli", preset: "agy" },
        role,
        stage: "plan",
        worktreePath: tmp,
        artifactsDir: path.join(tmp, "agy"),
      });
      assert.equal(agy.command, "agy");
      assert.ok(agy.args.includes("--mode"));
      assert.ok(agy.args.includes("plan"));
      assert.ok(agy.args.includes("--json-schema"));

      const codex = compileRoleForLocalCli({
        provider: { kind: "local-cli", preset: "codex" },
        role,
        stage: "build",
        worktreePath: tmp,
        artifactsDir: path.join(tmp, "codex"),
      });
      assert.equal(codex.command, "codex");
      assert.ok(codex.args.includes("workspace-write"));
      assert.ok(codex.args.includes("mcp_servers.truenas.enabled=false"));

      const claude = compileRoleForLocalCli({
        provider: { kind: "local-cli", preset: "claude" },
        role,
        stage: "review",
        worktreePath: tmp,
        artifactsDir: path.join(tmp, "claude"),
      });
      assert.equal(claude.command, "claude");
      assert.ok(claude.args.includes("--agents"));
      const allowIdx = claude.args.indexOf("--allowed-tools");
      assert.ok(allowIdx >= 0);
      assert.match(claude.args[allowIdx + 1]!, /Read/);
      assert.match(claude.args[allowIdx + 1]!, /mcp__agy-fast_fast__\*/);

      const a2aMeta = buildA2aRoleMetadata(role, "build");
      assert.equal(a2aMeta.roleName, "frontend-builder");
      assert.equal(a2aMeta.softwareFactoryStage, "build");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Role Skill Injection, Directory Intersection & AetherDesk A2A Hub", () => {
  it("injects SKILL.md into role prompt and enforces role writeDirs intersection as a hard scope guard", async () => {
    const repoDir = createTempGitRepo();
    const factoryDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-role-scope-"));
    try {
      const skillPath = path.join(factoryDir, "CUSTOM_SKILL.md");
      fs.writeFileSync(skillPath, "# Custom Skill\nSKILL_MARKER_XYZ_42\n", "utf8");

      const scenarioPath = path.join(factoryDir, "scenario.json");
      fs.writeFileSync(
        scenarioPath,
        JSON.stringify({
          builds: {
            "1": {
              // WorkOrder allows src/** and tests/**, but role writeDirs restricts builder to src/** only!
              bypassPreWriteScopeGuard: true,
              operations: [
                { action: "write", path: "tests/unauthorized.test.mjs", content: "// nope\n" },
              ],
            },
          },
        }),
        "utf8"
      );

      const configPath = path.join(factoryDir, "factory.yaml");
      fs.writeFileSync(
        configPath,
        stringifyYaml({
          apiVersion: "software-factory/v1",
          kind: "FactoryConfig",
          metadata: { name: "role-scope-factory" },
          runtime: { runsDir: "./runs", silentExecMode: "node-hidden" },
          providers: { mock: { kind: "mock", scenarioPath } },
          roles: {
            planner: { primary: "mock" },
            builder: {
              primary: "mock",
              persona: { title: "Src-Only Engineer", background: "Only writes under src/." },
              capabilities: {
                tools: { allow: ["read_file", "write_file"] },
                mcpServers: { allow: ["agy-fast_fast"], deny: ["truenas"] },
                skills: [{ name: "custom-skill", path: skillPath }],
                directories: { write: ["src/**"], deny: [".env*"] },
              },
            },
            reviewer: { primary: "mock" },
          },
        }),
        "utf8"
      );

      const specPath = path.join(factoryDir, "specs", "role-guard.yaml");
      fs.mkdirSync(path.dirname(specPath), { recursive: true });
      fs.writeFileSync(
        specPath,
        stringifyYaml({
          apiVersion: "software-factory/v1",
          kind: "WorkOrder",
          metadata: { id: "role-guard", title: "Role scope test", riskLevel: "green" },
          target: { repo: repoDir, baseBranch: "main" },
          intent: { goal: "Test role write intersection", requirements: ["Stay inside src/"] },
          scope: { allowedPaths: ["src/**", "tests/**"] },
          gates: { review: { enabled: false } },
        }),
        "utf8"
      );

      const receipt = await runWorkOrder({ specPath, configPath });
      assert.equal(receipt.status, "failed_scope_violation");
      assert.ok(
        receipt.workspace.scopeViolations.some((v) =>
          v.includes("Outside role capabilities.directories.write")
        )
      );

      const promptLog = fs.readFileSync(
        path.join(factoryDir, "runs", receipt.runId, "logs", "mock-prompts.jsonl"),
        "utf8"
      );
      assert.ok(promptLog.includes("SKILL_MARKER_XYZ_42"));
      assert.ok(promptLog.includes("Src-Only Engineer"));
      assert.ok(promptLog.includes("Forbidden MCP Servers: truenas"));
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(factoryDir, { recursive: true, force: true });
    }
  });

  it("dispatches Plan/Build/Review across AetherDesk A2A v0.3.0 Hub peer RPC route", async () => {
    const authToken = "ephemeral-aether-hub-token";
    const seenPaths: string[] = [];
    const seenCaller: string[] = [];
    const seenRoleMeta: unknown[] = [];
    let attest = true;

    const server = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            device_name: "BOYNEXTDOOR",
            endpoint_id: "ep-local",
            app_version: "0.9.0",
          })
        );
        return;
      }

      if (req.headers.authorization !== `Bearer ${authToken}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }

      if (req.method === "GET" && req.url === "/hub/v1/agents") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            device_name: "BOYNEXTDOOR",
            endpoint_id: "ep-local",
            gateway_url: "http://127.0.0.1",
            local_agents: [],
            remote_peers: [
              {
                peer_id: "ep-mac",
                peer_label: "MacBook-Pro",
                discovery_enabled: true,
                online: true,
                agents: [
                  {
                    id: "claude",
                    name: "Claude Code",
                    description: "macOS coding agent",
                    adapter: "claude-cli",
                    skills: ["coding", "xcode"],
                    streaming: true,
                    auto_wake: true,
                    available: true,
                    model: "",
                  },
                ],
              },
            ],
          })
        );
        return;
      }

      if (req.method === "POST" && req.url === "/a2a/peers/MacBook-Pro/claude/rpc") {
        seenPaths.push(req.url);
        seenCaller.push(String(req.headers["x-aether-caller-agent"] ?? ""));
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            id: string;
            method: string;
            params: {
              message: {
                parts: Array<{ kind: string; text: string }>;
                metadata?: Record<string, unknown>;
              };
            };
          };
          assert.ok(rpc.method === "message/stream" || rpc.method === "message/send");
          seenRoleMeta.push(rpc.params.message.metadata);
          const promptText = rpc.params.message.parts[0]?.text ?? "";
          let payload: unknown;
          if (promptText.includes("You are the PLANNER")) {
            payload = {
              summary: "Remote MacBook-Pro plan",
              steps: ["Write src/math.mjs"],
              plannedFiles: ["src/math.mjs"],
              risks: [],
            };
          } else if (promptText.includes("You are the BUILDER")) {
            payload = {
              summary: "Remote MacBook-Pro patch",
              operations: [
                {
                  action: "write",
                  path: "src/math.mjs",
                  content: "export const double = (n) => n * 2;\n",
                },
              ],
            };
          } else {
            payload = {
              approved: true,
              summary: "Remote MacBook-Pro approved",
              blockers: [],
              suggestions: [],
            };
          }

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                id: "task-remote-1",
                contextId: "ctx-1",
                metadata: attest && rpc.params.message.metadata?.reviewIsolation ? { reviewIsolation: {
                  mode: "artifact-only", promptDigest: sha256(promptText), resultDigest: sha256(JSON.stringify(payload)),
                  deniedReads: 0,
                } } : undefined,
                status: {
                  state: "completed",
                  timestamp: new Date().toISOString(),
                  message: {
                    role: "agent",
                    parts: [{ kind: "text", text: JSON.stringify(payload) }],
                  },
                },
                artifacts: [],
              },
            })
          );
        });
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    const repoDir = createTempGitRepo();
    const factoryDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-aether-e2e-"));
    try {
      const descriptorPath = path.join(factoryDir, "agent-hub.json");
      fs.writeFileSync(
        descriptorPath,
        JSON.stringify({
          pid: process.pid,
          bind_addr: `127.0.0.1:${addr.port}`,
          base_url: `http://127.0.0.1:${addr.port}`,
          auth_token: authToken,
          endpoint_id: "ep-local",
          device_name: "BOYNEXTDOOR",
          app_version: "0.9.0",
        }),
        "utf8"
      );

      // Verify discovery client
      const hub = new AetherHubClient({ descriptorPath, callerAgent: "software-factory" });
      const health = await hub.checkHealth();
      assert.equal(health.online, true);
      const catalog = await hub.listAgents();
      assert.equal(catalog.remote_peers[0]?.peer_label, "MacBook-Pro");

      const configPath = path.join(factoryDir, "factory.yaml");
      fs.writeFileSync(
        configPath,
        stringifyYaml({
          apiVersion: "software-factory/v1",
          kind: "FactoryConfig",
          metadata: { name: "aether-a2a-factory" },
          runtime: { runsDir: "./runs", silentExecMode: "node-hidden" },
          aetherHub: { descriptorPath, callerAgent: "software-factory" },
          providers: {
            "mac-claude": {
              kind: "aether-a2a",
              peer: "MacBook-Pro",
              agentId: "claude",
              remoteMode: "patch",
              timeoutSec: 30,
            },
          },
          roles: {
            planner: { primary: "mac-claude" },
            builder: {
              primary: "mac-claude",
              persona: { title: "Mac Remote Builder", background: "Builds via AetherDesk A2A." },
            },
            reviewer: { primary: "mac-claude" },
          },
        }),
        "utf8"
      );

      const specPath = path.join(factoryDir, "specs", "remote-math.yaml");
      fs.mkdirSync(path.dirname(specPath), { recursive: true });
      fs.writeFileSync(
        specPath,
        stringifyYaml({
          apiVersion: "software-factory/v1",
          kind: "WorkOrder",
          metadata: { id: "remote-math", title: "Remote A2A double()", riskLevel: "green" },
          target: { repo: repoDir, baseBranch: "main" },
          intent: { goal: "Export double(n)", requirements: ["Export double from src/math.mjs"] },
          scope: { allowedPaths: ["src/**"] },
          gates: {
            deterministic: [
              {
                name: "check-double",
                command:
                  'node -e "import(\'./src/math.mjs\').then(m => { if (m.double(6) !== 12) process.exit(1); })"',
                timeoutSec: 15,
              },
            ],
            review: { enabled: true, requireApprove: true },
          },
        }),
        "utf8"
      );

      const receipt = await runWorkOrder({ specPath, configPath });
      assert.equal(receipt.status, "passed");
      assert.equal(seenPaths.length, 3);
      assert.equal(receipt.reviewProof?.status, "approved");
      assert.equal((seenRoleMeta[2] as { reviewIsolation: { mode: string } }).reviewIsolation.mode, "artifact-only");
      assert.ok(seenCaller.every((c) => c === "software-factory"));
      assert.equal((seenRoleMeta[1] as Record<string, unknown>)?.roleName, "builder");
      assert.deepEqual(receipt.workspace.changedFiles, ["src/math.mjs"]);
      attest = false;
      const untrusted = await runWorkOrder({ specPath, configPath });
      assert.equal(untrusted.status, "failed_error");
      assert.equal(untrusted.review, null);
      assert.equal(untrusted.reviewProof?.reason, "hub_proof_invalid");
      assert.equal(untrusted.repairRounds, 0);
    } finally {
      server.close();
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(factoryDir, { recursive: true, force: true });
    }
  });

  it("resolves roles importing native fromFile definitions seamlessly", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-fromfile-"));
    try {
      const mdPath = path.join(tmp, "custom-reviewer.md");
      fs.writeFileSync(
        mdPath,
        `---
name: strict-reviewer
description: Imported Reviewer
tools: Read, Grep
---
Check every edge case.
`,
        "utf8"
      );
      const fakeCfg: FactoryConfig = {
        apiVersion: "software-factory/v1",
        kind: "FactoryConfig",
        metadata: { name: "x" },
        runtime: { runsDir: "./runs", silentExecMode: "node-hidden" },
        providers: { mock: { kind: "mock" } },
        roles: {
          planner: { primary: "mock" },
          builder: { primary: "mock" },
          reviewer: {
            primary: "mock",
            fromFile: mdPath,
            capabilities: { directories: { deny: [".env*"] } },
          },
        },
        defaults: {
          maxRepairRounds: 2,
          escalateAfterSameCause: 2,
          stepTimeoutSec: 60,
          maxTotalMinutes: 10,
          cleanupWorktreeOnPass: false,
        },
      };
      const resolved = resolveRoleDefinition(fakeCfg, "reviewer", undefined, tmp);
      assert.equal(resolved.roleContext.sourceFormat, "claude-md");
      assert.equal(resolved.roleContext.nativeAgent, "strict-reviewer");
      assert.deepEqual(resolved.roleContext.capabilities.toolsAllow, ["Read", "Grep"]);
      assert.deepEqual(resolved.roleContext.capabilities.denyDirs, [".env*"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
