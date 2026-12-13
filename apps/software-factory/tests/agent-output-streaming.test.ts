import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { AetherHubClient } from "../src/aether/hub-client.js";
import { execSilent } from "../src/exec/silent-exec.js";
import { createFactoryKernel, createRemoteFactoryClient } from "../src/kernel/index.js";
import { startFactoryServer } from "../src/server/index.js";
import type { FactoryEvent } from "../src/types.js";

async function initTempGitRepo(dir: string): Promise<void> {
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "index.mjs"), "export const v = 1;\n", "utf8");
  await execSilent({ command: "git", args: ["init", "-b", "main"], cwd: dir, mode: "node-hidden" });
  await execSilent({ command: "git", args: ["config", "user.email", "test@local"], cwd: dir, mode: "node-hidden" });
  await execSilent({ command: "git", args: ["config", "user.name", "Test"], cwd: dir, mode: "node-hidden" });
  await execSilent({ command: "git", args: ["add", "-A"], cwd: dir, mode: "node-hidden" });
  await execSilent({ command: "git", args: ["commit", "-m", "init"], cwd: dir, mode: "node-hidden" });
}

describe("Live Agent Output Streaming (A2A SSE + WebSocket + Persistence)", () => {
  it("streams AetherDesk A2A message/stream SSE deltas into agent.output events and WebSocket", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-stream-test-"));
    const repoDir = path.join(tmp, "repo");
    await initTempGitRepo(repoDir);

    const planJson = JSON.stringify({
      summary: "Streamed SSE execution plan",
      steps: ["Inspect src/index.mjs", "Verify tests"],
      plannedFiles: ["src/index.mjs"],
      risks: [],
    });

    const aetherServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { method?: string; id?: string };

      if (body.method === "message/stream") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
        });
        const sendEvent = (result: unknown) => {
          res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id ?? "1", result })}\n\n`);
        };
        sendEvent({
          kind: "status-update",
          taskId: "t-stream-1",
          contextId: "ctx-1",
          final: false,
          status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Waking local agent...\n" }] } },
        });
        sendEvent({
          kind: "status-update",
          taskId: "t-stream-1",
          contextId: "ctx-1",
          final: false,
          status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: planJson.slice(0, 40) }] } },
        });
        sendEvent({
          kind: "status-update",
          taskId: "t-stream-1",
          contextId: "ctx-1",
          final: false,
          status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: planJson.slice(40) }] } },
        });
        sendEvent({
          kind: "status-update",
          taskId: "t-stream-1",
          contextId: "ctx-1",
          final: true,
          status: { state: "completed", message: { role: "agent", parts: [{ kind: "text", text: planJson }] } },
        });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => aetherServer.listen(0, "127.0.0.1", () => resolve()));
    const aetherAddr = aetherServer.address();
    const aetherPort = typeof aetherAddr === "object" && aetherAddr ? aetherAddr.port : 0;

    const descPath = path.join(tmp, "agent-hub.json");
    fs.writeFileSync(
      descPath,
      JSON.stringify({
        pid: process.pid,
        bind_addr: `127.0.0.1:${aetherPort}`,
        base_url: `http://127.0.0.1:${aetherPort}`,
        auth_token: "test-token",
        endpoint_id: "ep-test",
        device_name: "test-host",
        app_version: "0.1.0",
      }),
      "utf8"
    );

    const homeDir = path.join(tmp, "sf-home");
    const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
    const fDir = path.join(tmp, "factory");
    fs.mkdirSync(path.join(fDir, "specs"), { recursive: true });
    const cfgPath = path.join(fDir, "factory.yaml");
    fs.writeFileSync(
      cfgPath,
      `apiVersion: software-factory/v1
kind: FactoryConfig
metadata:
  name: stream-factory
runtime:
  runsDir: ./runs
  transportMode: aether-hub
  silentExecMode: node-hidden
aetherHub:
  autoDiscover: true
  descriptorPath: ${JSON.stringify(descPath.replace(/\\/g, "/"))}
providers:
  local-claude:
    kind: aether-a2a
    peer: local
    agentId: claude
roles:
  planner:
    primary: local-claude
  builder:
    primary: local-claude
  reviewer:
    primary: local-claude
defaults:
  maxRepairRounds: 1
  escalateAfterSameCause: 2
  stepTimeoutSec: 30
  maxTotalMinutes: 5
  cleanupWorktreeOnPass: false
`,
      "utf8"
    );
    kernel.factories.register({ id: "stream-factory", configPath: cfgPath, setDefault: true });
    const createdSpec = kernel.factories.createSpec("stream-factory", {
      id: "stream-plan",
      repo: repoDir,
      riskLevel: "yellow",
      title: "Stream plan smoke",
      goal: "Generate streamed plan",
    });

    const sfServer = await startFactoryServer({ kernel, port: 0, host: "127.0.0.1" });
    try {
      const client = createRemoteFactoryClient({ baseUrl: sfServer.url, token: sfServer.token });
      const wsOutputEvents: FactoryEvent[] = [];
      let resolvePaused!: () => void;
      const pausedDone = new Promise<void>((r) => {
        resolvePaused = r;
      });
      const unsub = client.subscribe({ factoryId: "stream-factory" }, (evt) => {
        if (evt.type === "agent.output") wsOutputEvents.push(evt);
        if (evt.type === "session.paused") resolvePaused();
      });
      await new Promise((r) => setTimeout(r, 150));

      const started = await client.sessions.start("stream-factory", {
        specPath: createdSpec.specPath,
        mode: "plan",
        wait: false,
      });

      await Promise.race([
        pausedDone,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("Timed out waiting for session.paused")), 10_000)),
      ]);
      unsub();

      assert.ok(wsOutputEvents.length >= 2, `Expected live agent.output events over WS, got ${wsOutputEvents.length}`);
      const combinedText = wsOutputEvents.map((e) => String(e.payload.text ?? "")).join("");
      assert.ok(combinedText.includes("Streamed SSE execution plan"));

      const detail = await client.sessions.get(started.sessionId);
      assert.equal(detail.summary.status, "paused_for_approval");
      assert.ok(detail.events.some((e) => e.type === "agent.output"));
      assert.ok(detail.logs.some((l) => l.name === "agent-stream.log"));
    } finally {
      await sfServer.close();
      await new Promise<void>((resolve) => aetherServer.close(() => resolve()));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back cleanly from message/stream to message/send on -32601", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-stream-fb-"));
    const seenMethods: string[] = [];
    const srv = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { method?: string; id?: string };
      seenMethods.push(body.method ?? "");
      res.writeHead(200, { "Content-Type": "application/json" });
      if (body.method === "message/stream") {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Method not found" } }));
        return;
      }
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            id: "t-fb-1",
            contextId: "c1",
            status: {
              state: "completed",
              timestamp: new Date().toISOString(),
              message: { role: "agent", parts: [{ kind: "text", text: "fallback ok" }] },
            },
          },
        })
      );
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const addr = srv.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const descPath = path.join(tmp, "agent-hub.json");
    fs.writeFileSync(
      descPath,
      JSON.stringify({
        pid: process.pid,
        bind_addr: `127.0.0.1:${port}`,
        base_url: `http://127.0.0.1:${port}`,
        auth_token: "tok",
        endpoint_id: "ep",
        device_name: "host",
        app_version: "0.1.0",
      }),
      "utf8"
    );
    try {
      const client = new AetherHubClient({ descriptorPath: descPath });
      const task = await client.sendMessageStream({ agentId: "claude", text: "hi", timeoutSec: 10 });
      assert.equal(task.id, "t-fb-1");
      assert.deepEqual(seenMethods, ["message/stream", "message/send"]);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
