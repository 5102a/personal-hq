import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  AetherHttpError,
  AetherHubClient,
  agentRpcPath,
  descriptorBinding,
  loadAetherHubDescriptor,
  resolveAetherDescriptorPath,
  taskControl,
  type A2aTask,
} from "../src/aether/hub-client.js";
import { recoverAetherTask, rememberAetherTask } from "../src/aether/task-recovery.js";

/**
 * Offline gateway/routing regression (P1-3).
 * Every case runs against a loopback HTTP fixture and a synthetic descriptor in a
 * temporary directory: no real AetherDesk Hub, no real peer, no network egress.
 */

interface Recorded {
  url: string;
  rpcMethod?: string;
  authorization?: string;
}

type Responder = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  body: { id?: string; method?: string; params?: unknown },
  recorded: Recorded,
) => void;

interface Hub {
  baseUrl: string;
  requests: Recorded[];
  close: () => Promise<void>;
}

async function startHub(responder: Responder): Promise<Hub> {
  const requests: Recorded[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let body: { id?: string; method?: string; params?: unknown } = {};
      try {
        body = text ? JSON.parse(text) : {};
      } catch {
        body = {};
      }
      const recorded: Recorded = {
        url: req.url ?? "",
        rpcMethod: typeof body.method === "string" ? body.method : undefined,
        authorization: req.headers.authorization,
      };
      requests.push(recorded);
      responder(req, res, body, recorded);
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

function json(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

const TOKEN = "hub-token-fixture";
const ENDPOINT = "a".repeat(64);

function writeDescriptor(dir: string, baseUrl: string, overrides: Record<string, unknown> = {}): string {
  const file = path.join(dir, "agent-hub.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      pid: process.pid,
      bind_addr: baseUrl.replace("http://", ""),
      base_url: baseUrl,
      auth_token: TOKEN,
      endpoint_id: ENDPOINT,
      device_name: "FixtureHost",
      app_version: "0.0.0-fixture",
      ...overrides,
    }),
    "utf8",
  );
  return file;
}

function completedTask(id = "task-fixture"): A2aTask {
  return {
    id,
    contextId: "ctx-fixture",
    status: {
      state: "completed",
      timestamp: "2026-01-01T00:00:00.000Z",
      message: { role: "agent", parts: [{ kind: "text", text: "fixture output" }] },
    },
  };
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sf-gateway-"));
}

describe("gateway dispatch without usable credentials", () => {
  it("never reaches the Hub when the descriptor is missing, malformed or has no credential", async () => {
    const hub = await startHub((_req, res) => json(res, 200, { ok: true }));
    const dir = tempDir();
    try {
      const missing = path.join(dir, "absent", "agent-hub.json");
      const malformed = path.join(dir, "malformed.json");
      fs.writeFileSync(malformed, "{ not json", "utf8");
      const credentialLess = [
        writeDescriptor(dir, hub.baseUrl, { auth_token: "" }),
        writeDescriptor(dir, hub.baseUrl, { base_url: "" }),
        writeDescriptor(dir, hub.baseUrl, { auth_token: null }),
        writeDescriptor(dir, hub.baseUrl, { base_url: null }),
      ];

      for (const descriptorPath of [missing, malformed, ...credentialLess]) {
        const loaded = loadAetherHubDescriptor({ descriptorPath });
        assert.equal(loaded.descriptor, null, descriptorPath);
        assert.equal(loaded.descriptorPath, descriptorPath);

        const client = new AetherHubClient({ descriptorPath });
        const health = await client.checkHealth();
        assert.equal(health.online, false, descriptorPath);
        assert.equal(health.descriptorPath, descriptorPath);
        assert.equal(health.baseUrl, undefined);
        // Assert the error shape, not an exact wording: a non-empty message with no credential leak.
        assert.equal(typeof health.error, "string", descriptorPath);
        assert.ok((health.error ?? "").length > 0, descriptorPath);
        assert.ok(!(health.error ?? "").includes(TOKEN), descriptorPath);
        await assert.rejects(
          client.sendMessage({ agentId: "codex", text: "goal" }),
          /Agent Hub is not running or descriptor not found/,
        );
        await assert.rejects(
          client.sendMessageStream({ agentId: "codex", text: "goal" }),
          /Agent Hub is not running or descriptor not found/,
        );
      }
      assert.deepEqual(hub.requests, []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      await hub.close();
    }
  });

  it("probes health without the Hub token and reports an unauthenticated Hub as offline", async () => {
    const hub = await startHub((req, res) => {
      if (req.url === "/health") {
        json(res, 401, { error: "unauthorized" });
        return;
      }
      json(res, 200, { jsonrpc: "2.0", id: "x", result: completedTask() });
    });
    const dir = tempDir();
    try {
      const descriptorPath = writeDescriptor(dir, hub.baseUrl);
      const health = await new AetherHubClient({ descriptorPath }).checkHealth();
      assert.equal(health.online, false);
      assert.equal(health.descriptorPath, descriptorPath);
      assert.equal(health.baseUrl, hub.baseUrl);
      assert.match(health.error ?? "", /HTTP 401/);
      assert.deepEqual(hub.requests.map(r => r.url), ["/health"]);
      assert.equal(hub.requests[0]?.authorization, undefined);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      await hub.close();
    }
  });

  it("resolves the descriptor path from explicit config, then AETHER_CONFIG_DIR, then the platform default", () => {
    const previous = process.env.AETHER_CONFIG_DIR;
    const dir = tempDir();
    try {
      const explicit = path.join(dir, "explicit.json");
      process.env.AETHER_CONFIG_DIR = path.join(os.tmpdir(), "sf-aether-env");
      assert.equal(resolveAetherDescriptorPath({ descriptorPath: explicit }), path.resolve(explicit));
      assert.equal(
        resolveAetherDescriptorPath(),
        path.join(path.resolve(process.env.AETHER_CONFIG_DIR), "agent-hub.json"),
      );
      delete process.env.AETHER_CONFIG_DIR;
      const fallback = resolveAetherDescriptorPath();
      assert.equal(path.basename(fallback), "agent-hub.json");
      assert.match(fallback, /AetherDesk|aether-desk/);
    } finally {
      if (previous === undefined) delete process.env.AETHER_CONFIG_DIR;
      else process.env.AETHER_CONFIG_DIR = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("gateway credential and route mismatch", () => {
  it("accepts the descriptor token and turns a rejected credential into an error instead of a fallback", async () => {
    const hub = await startHub((req, res, body) => {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        json(res, 403, { error: "invalid token" });
        return;
      }
      json(res, 200, { jsonrpc: "2.0", id: body.id, result: completedTask() });
    });
    const unauthorized = await startHub((_req, res) => json(res, 401, { error: "unauthorized" }));
    const dir = tempDir();
    try {
      const descriptorPath = writeDescriptor(dir, hub.baseUrl);
      const accepted = await new AetherHubClient({ descriptorPath }).sendMessageStream({
        agentId: "codex",
        text: "goal",
      });
      assert.equal(accepted.id, "task-fixture");
      assert.deepEqual(hub.requests.map(r => r.rpcMethod), ["message/stream"]);
      assert.equal(hub.requests[0]?.authorization, `Bearer ${TOKEN}`);

      // A rotated/mismatched token is rejected by the Hub: no fallback, no second dispatch per call.
      hub.requests.length = 0;
      const wrongToken = writeDescriptor(dir, hub.baseUrl, { auth_token: "rotated-token" });
      await assert.rejects(
        new AetherHubClient({ descriptorPath: wrongToken }).sendMessageStream({ agentId: "codex", text: "goal" }),
        (error: unknown) => {
          assert.ok(error instanceof AetherHttpError);
          assert.equal(error.status, 403);
          return true;
        },
      );
      assert.deepEqual(hub.requests.map(r => r.rpcMethod), ["message/stream"]);
      assert.equal(hub.requests[0]?.authorization, "Bearer rotated-token");

      const rejectedPath = writeDescriptor(dir, unauthorized.baseUrl);
      for (const call of [
        (client: AetherHubClient) => client.sendMessageStream({ agentId: "codex", text: "goal" }),
        (client: AetherHubClient) => client.sendMessage({ agentId: "codex", text: "goal" }),
      ]) {
        unauthorized.requests.length = 0;
        await assert.rejects(call(new AetherHubClient({ descriptorPath: rejectedPath })), (error: unknown) => {
          assert.ok(error instanceof AetherHttpError);
          assert.equal(error.status, 401);
          return true;
        });
        assert.equal(unauthorized.requests.length, 1);
        assert.equal(unauthorized.requests[0]?.authorization, `Bearer ${TOKEN}`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      await hub.close();
      await unauthorized.close();
    }
  });

  it("treats a contradictory task receipt as evidence of dispatch, not as a retryable failure", async () => {
    const hub = await startHub((_req, res) => {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: "sf-1", result: completedTask("task-evidence") }));
    });
    const dir = tempDir();
    try {
      const descriptorPath = writeDescriptor(dir, hub.baseUrl);
      const client = new AetherHubClient({ descriptorPath });
      await assert.rejects(
        client.sendMessageStream({ agentId: "codex", text: "goal" }),
        /conflicting task evidence/,
      );
      await assert.rejects(
        client.sendMessage({ agentId: "codex", text: "goal" }),
        /conflicting task evidence/,
      );
      assert.deepEqual(hub.requests.map(r => r.rpcMethod), ["message/stream", "message/send"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      await hub.close();
    }
  });

  it("refuses a malformed task result and an unusable control readback", async () => {
    const hub = await startHub((req, res, body) => {
      if (req.url === "/health") {
        json(res, 200, { ok: true, endpoint_id: ENDPOINT });
        return;
      }
      json(res, 200, { jsonrpc: "2.0", id: body.id, result: { id: "task-fixture" } });
    });
    const dir = tempDir();
    try {
      const descriptorPath = writeDescriptor(dir, hub.baseUrl);
      const client = new AetherHubClient({ descriptorPath });
      await assert.rejects(
        client.sendMessageStream({ agentId: "codex", text: "goal" }),
        /malformed result without task status/,
      );
      await assert.rejects(
        client.sendMessage({ agentId: "codex", text: "goal" }),
        /malformed result without task status/,
      );
      assert.deepEqual(hub.requests.map(r => r.rpcMethod), ["message/stream", "message/send"]);

      // The loopback Hub answers synchronously, far inside taskControl's built-in 1500ms bound.
      // The onRead spy proves the control read parsed the task instead of timing out silently.
      const observed: string[] = [];
      const control = taskControl(`${hub.baseUrl}/a2a/local/codex/rpc`, { Authorization: `Bearer ${TOKEN}` },
        task => observed.push(String(task.id)));
      assert.equal(await control("tasks/get", "task-fixture"), undefined);
      assert.equal(await control("tasks/cancel", "task-fixture"), undefined);
      assert.deepEqual(observed, ["task-fixture"]);
      assert.deepEqual(hub.requests.slice(2).map(r => r.rpcMethod), ["tasks/get", "tasks/cancel"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      await hub.close();
    }
  });
});

describe("gateway protocol mismatch fallback", () => {
  it("degrades from message/stream to message/send exactly once for an unsupported stream route", async () => {
    for (const status of [404, 405, 501]) {
      const hub = await startHub((_req, res, body) => {
        if (body.method === "message/stream") {
          json(res, status, { error: "stream unsupported" });
          return;
        }
        json(res, 200, { jsonrpc: "2.0", id: body.id, result: completedTask("task-send") });
      });
      const dir = tempDir();
      try {
        const descriptorPath = writeDescriptor(dir, hub.baseUrl);
        const task = await new AetherHubClient({ descriptorPath }).sendMessageStream({
          agentId: "codex",
          text: "goal",
        });
        assert.equal(task.id, "task-send");
        assert.deepEqual(hub.requests.map(r => r.rpcMethod), ["message/stream", "message/send"]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        await hub.close();
      }
    }
  });

  it("never degrades when the RPC error already carries a task result or is not a method error", async () => {
    const cases: Array<{ payload: (id?: string) => unknown; pattern: RegExp }> = [
      {
        payload: id => ({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" }, result: completedTask() }),
        pattern: /\[-32601\]/,
      },
      {
        payload: id => ({ jsonrpc: "2.0", id, error: { code: -32000, message: "backend failure" } }),
        pattern: /\[-32000\]/,
      },
    ];
    for (const { payload, pattern } of cases) {
      const hub = await startHub((_req, res, body) => json(res, 200, payload(body.id)));
      const dir = tempDir();
      try {
        const descriptorPath = writeDescriptor(dir, hub.baseUrl);
        await assert.rejects(
          new AetherHubClient({ descriptorPath }).sendMessageStream({ agentId: "codex", text: "goal" }),
          pattern,
        );
        assert.deepEqual(hub.requests.map(r => r.rpcMethod), ["message/stream"]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        await hub.close();
      }
    }
  });

  it("aborts a stalled dispatch on its own deadline without a second dispatch", async () => {
    const hub = await startHub(() => {
      // Never respond: the client deadline is the only thing that ends this exchange.
    });
    const dir = tempDir();
    try {
      const descriptorPath = writeDescriptor(dir, hub.baseUrl);
      const dispatched: string[] = [];
      const client = new AetherHubClient({ descriptorPath });
      await assert.rejects(
        client.sendMessageStream({
          agentId: "codex",
          text: "goal",
          timeoutSec: 1,
          onDispatch: method => dispatched.push(method),
        }),
      );
      assert.deepEqual(dispatched, ["stream"]);
      assert.deepEqual(hub.requests.map(r => r.rpcMethod), ["message/stream"]);
      await assert.rejects(client.sendMessage({ agentId: "codex", text: "goal", timeoutSec: 1 }));
      assert.deepEqual(hub.requests.map(r => r.rpcMethod), ["message/stream", "message/send"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      await hub.close();
    }
  });
});

describe("gateway routing and recovery binding", () => {
  it("routes local and peer agents and percent-encodes both path segments", () => {
    assert.equal(agentRpcPath("codex"), "/a2a/local/codex/rpc");
    assert.equal(agentRpcPath("codex", "local"), "/a2a/local/codex/rpc");
    assert.equal(agentRpcPath("claude", "MacBook-Pro"), "/a2a/peers/MacBook-Pro/claude/rpc");
    assert.equal(agentRpcPath("a b/c", "peer/../x"), "/a2a/peers/peer%2F..%2Fx/a%20b%2Fc/rpc");
  });

  it("binds a dispatch to the exact endpoint, base URL and token", () => {
    const base = {
      pid: 1,
      bind_addr: "127.0.0.1:1",
      base_url: "http://127.0.0.1:1",
      auth_token: TOKEN,
      endpoint_id: ENDPOINT,
      device_name: "FixtureHost",
      app_version: "0.0.0-fixture",
    };
    const binding = descriptorBinding(base);
    assert.equal(descriptorBinding({ ...base }), binding);
    assert.equal(descriptorBinding({ ...base, pid: 999, device_name: "Other", app_version: "9.9.9" }), binding);
    assert.notEqual(descriptorBinding({ ...base, auth_token: "rotated" }), binding);
    assert.notEqual(descriptorBinding({ ...base, base_url: "http://127.0.0.1:2" }), binding);
    assert.notEqual(descriptorBinding({ ...base, endpoint_id: "b".repeat(64) }), binding);
  });

  it("refuses recovery when the Hub endpoint, the token or the binding no longer matches", async () => {
    const hub = await startHub((req, res, body) => {
      if (req.url === "/health") {
        json(res, 200, { ok: true, endpoint_id: "c".repeat(64) });
        return;
      }
      json(res, 200, {
        jsonrpc: "2.0",
        id: body.id,
        result: { id: "remote-task", status: { state: "completed", timestamp: "2026-01-01T00:00:00.000Z" } },
      });
    });
    const dir = tempDir();
    try {
      const descriptorPath = writeDescriptor(dir, hub.baseUrl);
      const { descriptor } = loadAetherHubDescriptor({ descriptorPath });
      assert.ok(descriptor);
      const runId = "run-fixture";
      const taskId = "task:" + createHash("sha256").update("remote-task").digest("hex");
      const remembered = rememberAetherTask(
        { runId, agentId: "codex", hub: { descriptorPath } },
        "remote-task",
        descriptorBinding(descriptor),
        [],
      );
      assert.equal(typeof remembered, "function");

      const request = { runId, agentId: "codex", taskId, hub: { descriptorPath } } as const;
      const mismatch = await recoverAetherTask({ ...request, action: "inspect" });
      assert.deepEqual(mismatch, {
        state: "unconfirmed",
        cancelRequested: false,
        reason: "endpoint_mismatch",
      });
      // A mismatched endpoint never reaches the task route and never cancels.
      assert.deepEqual(hub.requests.map(r => r.url), ["/health"]);

      hub.requests.length = 0;
      const unknownTask = await recoverAetherTask({
        ...request,
        taskId: "task:" + createHash("sha256").update("never-dispatched").digest("hex"),
        action: "inspect",
      });
      assert.deepEqual(unknownTask, {
        state: "unconfirmed",
        cancelRequested: false,
        reason: "binding_unavailable",
      });
      assert.deepEqual(hub.requests, []);

      // A rotated Hub token invalidates the binding: the old record can no longer be read.
      writeDescriptor(dir, hub.baseUrl, { auth_token: "rotated-token" });
      const rotated = await recoverAetherTask({ ...request, action: "inspect" });
      assert.deepEqual(rotated, {
        state: "unconfirmed",
        cancelRequested: false,
        reason: "binding_unavailable",
      });
      assert.deepEqual(hub.requests, []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      await hub.close();
    }
  });

  it("reads back a completed task only while the original binding still holds", async () => {
    const hub = await startHub((req, res, body) => {
      if (req.url === "/health") {
        json(res, 200, { ok: true, endpoint_id: ENDPOINT });
        return;
      }
      json(res, 200, {
        jsonrpc: "2.0",
        id: body.id,
        result: { id: "remote-task", status: { state: "completed", timestamp: "2026-01-01T00:00:00.000Z" } },
      });
    });
    const dir = tempDir();
    try {
      const descriptorPath = writeDescriptor(dir, hub.baseUrl);
      const { descriptor } = loadAetherHubDescriptor({ descriptorPath });
      assert.ok(descriptor);
      const runId = "run-fixture";
      const taskId = "task:" + createHash("sha256").update("remote-task").digest("hex");
      rememberAetherTask(
        { runId, agentId: "codex", hub: { descriptorPath } },
        "remote-task",
        descriptorBinding(descriptor),
        [],
      );
      const recovered = await recoverAetherTask({
        runId,
        agentId: "codex",
        taskId,
        hub: { descriptorPath },
        action: "inspect",
      });
      assert.deepEqual(recovered, { state: "completed", hostState: "completed", cancelRequested: false });
      assert.deepEqual(hub.requests.map(r => r.url), ["/health", "/a2a/local/codex/rpc"]);
      assert.equal(hub.requests[1]?.rpcMethod, "tasks/get");
      assert.equal(hub.requests[1]?.authorization, `Bearer ${TOKEN}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      await hub.close();
    }
  });
});
