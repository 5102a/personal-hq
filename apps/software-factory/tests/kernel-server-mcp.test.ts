import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { execSilent } from "../src/exec/silent-exec.js";
import { createFactoryKernel, createRemoteFactoryClient } from "../src/kernel/index.js";
import { startFactoryServer } from "../src/server/index.js";
import type { FactoryEvent } from "../src/types.js";

async function initTempGitRepo(dir: string): Promise<void> {
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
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

function writeFactoryFixture(root: string, name: string, repoDir: string, riskLevel: "green" | "yellow" = "green") {
  const fDir = path.join(root, name);
  const specsDir = path.join(fDir, "specs");
  fs.mkdirSync(specsDir, { recursive: true });

  const scenarioPath = path.join(fDir, "mock-scenario.json");
  fs.writeFileSync(
    scenarioPath,
    JSON.stringify({
      plan: {
        summary: "Update greet implementation",
        steps: ["Update src/greet.mjs"],
        plannedFiles: ["src/greet.mjs"],
        risks: [],
      },
      builds: {
        default: {
          summary: "Implemented greet",
          operations: [
            {
              action: "write",
              path: "src/greet.mjs",
              content: `export function greet(name) { return \`Hello, \${name}!\`; }\n`,
            },
          ],
        },
      },
      review: { approved: true, summary: "Clean minimal diff", blockers: [], suggestions: [] },
    }),
    "utf8"
  );

  const configPath = path.join(fDir, "factory.yaml");
  fs.writeFileSync(
    configPath,
    `apiVersion: software-factory/v1
kind: FactoryConfig
metadata:
  name: ${name}
  description: Test factory ${name}
runtime:
  runsDir: ./runs
  commitMode: commit
  silentExecMode: node-hidden
providers:
  mock-main:
    kind: mock
    scenarioPath: ${scenarioPath.replace(/\\/g, "/")}
roles:
  planner:
    primary: mock-main
    persona:
      title: Architect
      background: Plans minimal changes
    capabilities:
      tools:
        allow: [read_file, search]
        deny: [write_file]
  builder:
    primary: mock-main
    persona:
      title: Engineer
      background: Implements cleanly
    capabilities:
      tools:
        allow: [read_file, write_file, edit_file]
      directories:
        read: ["**"]
        write: ["src/**"]
  reviewer:
    primary: mock-main
    persona:
      title: Reviewer
      background: Reviews diffs
    capabilities:
      tools:
        allow: [read_file]
        deny: [write_file]
defaults:
  maxRepairRounds: 1
  escalateAfterSameCause: 2
  stepTimeoutSec: 30
  maxTotalMinutes: 5
  cleanupWorktreeOnPass: false
`,
    "utf8"
  );

  const specPath = path.join(specsDir, "greet-task.yaml");
  fs.writeFileSync(
    specPath,
    `apiVersion: software-factory/v1
kind: WorkOrder
metadata:
  id: greet-task
  title: Fix greet output
  riskLevel: ${riskLevel}
target:
  repo: ${repoDir.replace(/\\/g, "/")}
  baseBranch: main
intent:
  goal: Return Hello, <name>!
  requirements:
    - greet("World") === "Hello, World!"
scope:
  allowedPaths:
    - "src/**"
gates:
  deterministic:
    - name: unit-tests
      command: "node --test"
      timeoutSec: 30
  review:
    enabled: true
    requireApprove: true
`,
    "utf8"
  );

  return { fDir, configPath, specPath };
}

describe("Kernel SDK, Multi-Factory Registry, HTTP/WS Server & MCP", () => {
  it("manages multiple factories, persists events.jsonl, and supports yellow-gate approve/reject", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-kernel-test-"));
    try {
      const homeDir = path.join(tmp, "sf-home");
      const repoDir = path.join(tmp, "repo");
      await initTempGitRepo(repoDir);

      const f1 = writeFactoryFixture(tmp, "alpha-factory", repoDir, "green");
      const f2 = writeFactoryFixture(tmp, "beta-yellow", repoDir, "yellow");

      const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
      kernel.factories.register({ configPath: f1.configPath, tags: ["alpha"] });
      kernel.factories.register({ configPath: f2.configPath, tags: ["beta"] });

      const listed = kernel.factories.list();
      assert.equal(listed.length, 2);
      assert.equal(listed[0]!.id, "alpha-factory");
      assert.equal(listed[1]!.id, "beta-yellow");

      const cfg = kernel.factories.getConfig("alpha-factory");
      assert.equal(cfg.resolvedRoles.length, 3);
      assert.ok(cfg.rawYaml.includes("alpha-factory"));

      const specs = kernel.factories.listSpecs("alpha-factory");
      assert.equal(specs.length, 1);
      assert.equal(specs[0]!.id, "greet-task");

      const compiled = kernel.factories.compileRole("alpha-factory", "builder", {
        target: "claude",
        stage: "build",
      });
      assert.equal(compiled.target, "claude");

      // Run green session and capture live events
      const seenEvents: FactoryEvent[] = [];
      const unsub = kernel.events.subscribe({ factoryId: "alpha-factory" }, (e) => seenEvents.push(e));
      const res = await kernel.sessions.start({
        factoryId: "alpha-factory",
        specPath: f1.specPath,
        wait: true,
      });
      unsub();

      assert.equal(res.status, "passed");
      assert.ok(res.receipt?.workspace.commitSha);
      assert.ok(seenEvents.some((e) => e.type === "session.created"));
      assert.ok(seenEvents.some((e) => e.type === "session.completed"));

      const detail = await kernel.sessions.get(res.sessionId);
      assert.equal(detail.summary.factoryId, "alpha-factory");
      assert.ok(detail.events.length >= 4);
      assert.throws(() => kernel.sessions.readLog(res.sessionId, "../state.json"), /Invalid log file name/);

      // Yellow-gate pause -> approve -> pass
      const yellowRes = await kernel.sessions.start({
        factoryId: "beta-yellow",
        specPath: f2.specPath,
        wait: true,
      });
      assert.equal(yellowRes.status, "paused_for_approval");

      const approved = await kernel.sessions.approve(yellowRes.sessionId, {
        decision: "approve",
        comment: "LGTM",
        wait: true,
      });
      assert.equal(approved.status, "passed");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("serves HTTP REST API, WebSocket real-time events, auth guard, and static Web UI", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-server-test-"));
    const homeDir = path.join(tmp, "sf-home");
    const repoDir = path.join(tmp, "repo");
    await initTempGitRepo(repoDir);
    const f1 = writeFactoryFixture(tmp, "svc-factory", repoDir, "green");

    const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
    kernel.factories.register({ configPath: f1.configPath });

    const server = await startFactoryServer({ kernel, port: 0, host: "127.0.0.1" });
    try {
      assert.ok(server.descriptorPath && fs.existsSync(server.descriptorPath));

      // Static Web UI with injected token
      const htmlResp = await fetch(server.url + "/");
      assert.equal(htmlResp.status, 200);
      const html = await htmlResp.text();
      assert.ok(html.includes(`meta name="sf-daemon-token" content="${server.token}"`));
      assert.ok(html.includes("Software Factory 控制台"));

      const jsResp = await fetch(server.url + "/app.js");
      assert.equal(jsResp.status, 200);

      // Auth guard on write endpoint
      const unauth = await fetch(server.url + "/api/v1/factories", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ configPath: f1.configPath }),
      });
      assert.equal(unauth.status, 401);

      const badOrigin = await fetch(server.url + "/api/v1/factories", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${server.token}`,
          Origin: "https://evil.example",
        },
        body: JSON.stringify({ configPath: f1.configPath }),
      });
      assert.equal(badOrigin.status, 403);

      // Remote SDK Client + WebSocket live event stream
      const client = createRemoteFactoryClient({ baseUrl: server.url, token: server.token });
      const health = await client.health();
      assert.equal(health.ok, true);

      const wsEvents: FactoryEvent[] = [];
      let resolveDone!: () => void;
      const donePromise = new Promise<void>((r) => {
        resolveDone = r;
      });

      const unsubWs = client.subscribe({ factoryId: "svc-factory" }, (evt) => {
        wsEvents.push(evt);
        if (evt.type === "session.completed") resolveDone();
      });

      // Give WS a brief moment to complete subscribe handshake
      await new Promise((r) => setTimeout(r, 150));

      const started = await client.sessions.start("svc-factory", {
        specPath: f1.specPath,
        wait: false,
      });
      assert.equal(started.status, "running");

      await Promise.race([
        donePromise,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("Timed out waiting for WS session.completed")), 15_000)),
      ]);
      unsubWs();

      assert.ok(wsEvents.some((e) => e.sessionId === started.sessionId && e.type === "session.completed"));

      const detail = await client.sessions.get(started.sessionId);
      assert.equal(detail.summary.status, "passed");

      // Streamable HTTP /mcp endpoint
      const mcpResp = await fetch(server.url + "/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${server.token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(mcpResp.status, 200);
      const mcpJson = (await mcpResp.json()) as { result: { tools: Array<{ name: string }> } };
      assert.ok(mcpJson.result.tools.some((t) => t.name === "sf_list_factories"));
    } finally {
      const descPath = server.descriptorPath;
      await server.close();
      if (descPath) {
        assert.equal(fs.existsSync(descPath), false, "daemon.json should be cleaned up on close");
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("speaks clean JSON-RPC 2.0 over stdio via `sf mcp`", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-mcp-test-"));
    try {
      const homeDir = path.join(tmp, "sf-home");
      const repoDir = path.join(tmp, "repo");
      await initTempGitRepo(repoDir);
      const f1 = writeFactoryFixture(tmp, "mcp-factory", repoDir, "green");
      const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
      kernel.factories.register({ configPath: f1.configPath });

      const cliEntry = path.resolve(process.cwd(), "dist", "src", "cli.js");
      const child = spawn(process.execPath, [cliEntry, "mcp", "--home", homeDir], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });

      const responses: Array<Record<string, unknown>> = [];
      let buf = "";
      child.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? "";
        for (const l of lines) {
          if (l.trim()) responses.push(JSON.parse(l) as Record<string, unknown>);
        }
      });

      const send = (obj: unknown) => {
        child.stdin.write(JSON.stringify(obj) + "\n");
      };

      send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
      send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "sf_list_factories", arguments: {} },
      });
      send({
        jsonrpc: "2.0",
        id: 4,
        method: "resources/read",
        params: { uri: "sf://factories/mcp-factory/config" },
      });
      child.stdin.end();

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("MCP stdio process timed out")), 10_000);
        child.on("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });

      assert.equal(responses.length, 4);
      const r1 = responses.find((r) => r.id === 1) as { result: { serverInfo: { name: string } } };
      assert.equal(r1.result.serverInfo.name, "software-factory");

      const r3 = responses.find((r) => r.id === 3) as {
        result: { structuredContent: { factories: Array<{ id: string }> } };
      };
      assert.equal(r3.result.structuredContent.factories[0]?.id, "mcp-factory");

      const r4 = responses.find((r) => r.id === 4) as {
        result: { contents: Array<{ text: string }> };
      };
      assert.ok(r4.result.contents[0]!.text.includes("mcp-factory"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
