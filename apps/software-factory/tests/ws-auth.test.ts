import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import WebSocket from "ws";
import { createFactoryKernel, createRemoteFactoryClient } from "../src/kernel/index.js";
import { startFactoryServer, type RunningFactoryServer } from "../src/server/index.js";
import type { FactoryEvent } from "../src/types.js";

async function withServer(
  opts: { token?: string } | undefined,
  fn: (server: RunningFactoryServer) => Promise<void>
): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-ws-auth-"));
  const kernel = createFactoryKernel({
    homeDir: path.join(tmp, "sf-home"),
    autoSeedDefaultFactory: false,
  });
  const server = await startFactoryServer({
    kernel,
    host: "127.0.0.1",
    port: 0,
    writeDescriptor: false,
    enableAutonomy: false,
    token: opts?.token,
  });
  try {
    await fn(server);
  } finally {
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function attemptWsUpgrade(
  url: string,
  headers?: Record<string, string | string[]>
): Promise<{
  statusCode: number;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    ws.on("open", () => {
      ws.close();
      finish(() => resolve({ statusCode: 101, body: "" }));
    });
    ws.on("unexpected-response", (_req, res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on("end", () => {
        finish(() =>
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          })
        );
      });
    });
    ws.on("error", (err) => {
      finish(() => reject(err));
    });
  });
}

function openAuthenticatedWs(
  url: string,
  headers?: Record<string, string>
): Promise<{
  ws: WebSocket;
  connectedMsg: Record<string, unknown>;
  nextMessage: () => Promise<Record<string, unknown>>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    const queue: Array<Record<string, unknown>> = [];
    const waiters: Array<(msg: Record<string, unknown>) => void> = [];

    ws.on("message", (raw) => {
      const parsed = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      const waiter = waiters.shift();
      if (waiter) waiter(parsed);
      else queue.push(parsed);
    });

    const nextMessage = () =>
      new Promise<Record<string, unknown>>((res, rej) => {
        const queued = queue.shift();
        if (queued) return res(queued);
        const timer = setTimeout(() => rej(new Error("Timed out waiting for WS frame")), 5000);
        waiters.push((msg) => {
          clearTimeout(timer);
          res(msg);
        });
      });

    ws.once("error", reject);
    ws.once("open", () => {
      ws.removeListener("error", reject);
      nextMessage()
        .then((connectedMsg) => resolve({ ws, connectedMsg, nextMessage }))
        .catch(reject);
    });
  });
}

function extractCookiePair(setCookieHeader: string | null, expectedName: string): string {
  assert.ok(setCookieHeader, "Expected Set-Cookie header on index.html");
  assert.ok(setCookieHeader.includes("HttpOnly"), "WS auth cookie must be HttpOnly");
  assert.ok(setCookieHeader.includes("SameSite=Strict"), "WS auth cookie must be SameSite=Strict");
  assert.ok(setCookieHeader.includes("Path=/api/v1/ws"), "WS auth cookie must be scoped to /api/v1/ws");
  const pair = setCookieHeader.split(";")[0]!.trim();
  assert.ok(pair.startsWith(`${expectedName}=`), `Expected port-scoped cookie ${expectedName}`);
  return pair;
}

describe("WebSocket /api/v1/ws handshake authentication (M1-00b)", () => {
  it("rejects unauthenticated, invalid-token, query-token, and cross-origin upgrades before establishing WS", async () => {
    await withServer(undefined, async (server) => {
      const cookieName = `sf-ws-token-${server.port}`;

      const indexResp = await fetch(`${server.url}/`);
      assert.equal(indexResp.status, 200);
      const validCookie = extractCookiePair(indexResp.headers.get("set-cookie"), cookieName);

      // 1. No token, no Origin
      const noToken = await attemptWsUpgrade(server.wsUrl);
      assert.equal(noToken.statusCode, 401);
      assert.ok(!noToken.body.includes(server.token));

      // 2. No token with matching loopback Origin
      const loopbackNoToken = await attemptWsUpgrade(server.wsUrl, {
        Origin: server.url,
      });
      assert.equal(loopbackNoToken.statusCode, 401);
      assert.ok(!loopbackNoToken.body.includes(server.token));

      // 3. Invalid Bearer token
      const badBearer = await attemptWsUpgrade(server.wsUrl, {
        Authorization: "Bearer wrong-token",
      });
      assert.equal(badBearer.statusCode, 401);
      assert.ok(!badBearer.body.includes(server.token));

      // 4. Invalid x-sf-token header
      const badXToken = await attemptWsUpgrade(server.wsUrl, {
        "x-sf-token": "wrong-token",
      });
      assert.equal(badXToken.statusCode, 401);

      // 4b. Duplicate x-sf-token headers (even with valid token) rejected
      const dupXToken = await attemptWsUpgrade(server.wsUrl, {
        "x-sf-token": [server.token, "wrong-token"],
      });
      assert.equal(dupXToken.statusCode, 401);

      // 5. Token in URL query string must NOT be accepted
      const queryToken = await attemptWsUpgrade(
        `${server.wsUrl}?token=${encodeURIComponent(server.token)}`
      );
      assert.equal(queryToken.statusCode, 401);
      assert.ok(!queryToken.body.includes(server.token));

      // 6. Invalid Authorization header must NOT fall back to a valid cookie
      const badAuthWithCookie = await attemptWsUpgrade(server.wsUrl, {
        Authorization: "Bearer wrong-token",
        Cookie: validCookie,
      });
      assert.equal(badAuthWithCookie.statusCode, 401);

      // 7. Non-Bearer Authorization header must NOT fall back to a valid cookie
      const basicAuthWithCookie = await attemptWsUpgrade(server.wsUrl, {
        Authorization: "Basic Zm9vOmJhcg==",
        Cookie: validCookie,
      });
      assert.equal(basicAuthWithCookie.statusCode, 401);

      // 8. Duplicate WS auth cookies (cookie tossing) rejected
      const dupCookie = await attemptWsUpgrade(server.wsUrl, {
        Cookie: `${validCookie}; ${cookieName}=other`,
      });
      assert.equal(dupCookie.statusCode, 401);

      // 9. Malformed percent-encoding or wrong cookie rejected
      const malformedCookie = await attemptWsUpgrade(server.wsUrl, {
        Cookie: `${cookieName}=%E0%A4%A`,
      });
      assert.equal(malformedCookie.statusCode, 401);

      const wrongCookie = await attemptWsUpgrade(server.wsUrl, {
        Cookie: `${cookieName}=wrong-value`,
      });
      assert.equal(wrongCookie.statusCode, 401);

      // 10. External Origin rejected with 403 even with valid Bearer token
      const externalOrigin = await attemptWsUpgrade(server.wsUrl, {
        Origin: "https://evil.example",
        Authorization: `Bearer ${server.token}`,
      });
      assert.equal(externalOrigin.statusCode, 403);
      assert.ok(!externalOrigin.body.includes(server.token));

      // 11. Different loopback port Origin rejected with 403 even with valid cookie
      const otherPort = server.port === 18999 ? 18998 : 18999;
      const otherLoopbackOrigin = await attemptWsUpgrade(server.wsUrl, {
        Origin: `http://127.0.0.1:${otherPort}`,
        Cookie: validCookie,
      });
      assert.equal(otherLoopbackOrigin.statusCode, 403);

      // 12. Sandboxed null Origin rejected with 403 even with valid token
      const nullOrigin = await attemptWsUpgrade(server.wsUrl, {
        Origin: "null",
        Authorization: `Bearer ${server.token}`,
      });
      assert.equal(nullOrigin.statusCode, 403);

      // 13. Non-WS upgrade path still fails cleanly without establishing WS
      await assert.rejects(() =>
        attemptWsUpgrade(`ws://127.0.0.1:${server.port}/api/v1/not-ws`, {
          Authorization: `Bearer ${server.token}`,
        })
      );

      // 14. Existing HTTP API behavior remains intact
      const health = await fetch(`${server.url}/api/v1/health`);
      assert.equal(health.status, 200);
      const unauthWrite = await fetch(`${server.url}/api/v1/factories`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(unauthWrite.status, 401);
      const badOriginWrite = await fetch(`${server.url}/api/v1/factories`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${server.token}`,
          Origin: "https://evil.example",
        },
        body: JSON.stringify({}),
      });
      assert.equal(badOriginWrite.status, 403);
    });
  });

  it("allows authenticated upgrades via Bearer, x-sf-token, and same-origin index.html cookie", async () => {
    await withServer(undefined, async (server) => {
      // Bearer header + subscribe/ping/event round-trip
      const bearer = await openAuthenticatedWs(server.wsUrl, {
        Authorization: `Bearer ${server.token}`,
      });
      try {
        assert.equal(bearer.connectedMsg.type, "connected");
        bearer.ws.send(JSON.stringify({ type: "subscribe", factoryId: "alpha" }));
        const sub = await bearer.nextMessage();
        assert.equal(sub.type, "subscribed");
        assert.equal(sub.factoryId, "alpha");

        bearer.ws.send(JSON.stringify({ type: "ping" }));
        const pong = await bearer.nextMessage();
        assert.equal(pong.type, "pong");

        server.kernel.eventBus.emit({
          type: "session.created",
          factoryId: "alpha",
          payload: { ok: true },
        });
        const evtMsg = await bearer.nextMessage();
        assert.equal(evtMsg.type, "event");
        assert.equal((evtMsg.event as FactoryEvent).factoryId, "alpha");
        assert.equal((evtMsg.event as FactoryEvent).type, "session.created");
      } finally {
        bearer.ws.close();
      }

      // x-sf-token header
      const xToken = await openAuthenticatedWs(server.wsUrl, {
        "x-sf-token": server.token,
      });
      try {
        assert.equal(xToken.connectedMsg.type, "connected");
        xToken.ws.send(JSON.stringify({ type: "ping" }));
        assert.equal((await xToken.nextMessage()).type, "pong");
      } finally {
        xToken.ws.close();
      }

      // Legacy Web UI cookie from GET / with matching loopback Origin
      const indexResp = await fetch(`${server.url}/`);
      const validCookie = extractCookiePair(
        indexResp.headers.get("set-cookie"),
        `sf-ws-token-${server.port}`
      );
      const viaCookie = await openAuthenticatedWs(server.wsUrl, {
        Origin: server.url,
        Cookie: validCookie,
      });
      try {
        assert.equal(viaCookie.connectedMsg.type, "connected");
        viaCookie.ws.send(JSON.stringify({ type: "ping" }));
        assert.equal((await viaCookie.nextMessage()).type, "pong");
      } finally {
        viaCookie.ws.close();
      }
    });
  });

  it("round-trips custom tokens with special characters in cookie and Bearer headers", async () => {
    const specialToken = "tok;a=b/c+d%e&f";
    await withServer({ token: specialToken }, async (server) => {
      const indexResp = await fetch(`${server.url}/`);
      const validCookie = extractCookiePair(
        indexResp.headers.get("set-cookie"),
        `sf-ws-token-${server.port}`
      );
      const viaCookie = await openAuthenticatedWs(server.wsUrl, {
        Origin: server.url,
        Cookie: validCookie,
      });
      try {
        assert.equal(viaCookie.connectedMsg.type, "connected");
      } finally {
        viaCookie.ws.close();
      }

      const viaBearer = await openAuthenticatedWs(server.wsUrl, {
        Authorization: `Bearer ${specialToken}`,
      });
      try {
        assert.equal(viaBearer.connectedMsg.type, "connected");
      } finally {
        viaBearer.ws.close();
      }
    });
  });

  it("authenticates RemoteFactoryClient.subscribe and rejects missing/wrong token", async () => {
    await withServer(undefined, async (server) => {
      // Unauthenticated client emits error and receives no events
      const unauthClient = createRemoteFactoryClient({ baseUrl: server.url });
      const unauthErr = await new Promise<Error>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Expected WS auth error")), 5000);
        const unsub = unauthClient.subscribe(
          { factoryId: "alpha" },
          () => {
            clearTimeout(timer);
            unsub();
            reject(new Error("Unauthenticated client must not receive events"));
          },
          (err) => {
            clearTimeout(timer);
            unsub();
            resolve(err);
          }
        );
      });
      assert.match(unauthErr.message, /401/);

      // Authenticated client receives live events
      const authClient = createRemoteFactoryClient({ baseUrl: server.url, token: server.token });
      const received: FactoryEvent[] = [];
      let resolveEvent!: () => void;
      const gotEvent = new Promise<void>((r) => {
        resolveEvent = r;
      });
      const unsub = authClient.subscribe(
        { factoryId: "alpha" },
        (evt) => {
          received.push(evt);
          if (evt.type === "session.completed") resolveEvent();
        },
        (err) => {
          throw err;
        }
      );
      try {
        await new Promise((r) => setTimeout(r, 120));
        server.kernel.eventBus.emit({
          type: "session.completed",
          factoryId: "alpha",
          payload: { ok: true },
        });
        await Promise.race([
          gotEvent,
          new Promise<never>((_, rej) =>
            setTimeout(() => rej(new Error("Timed out waiting for event")), 5000)
          ),
        ]);
        assert.equal(received.length, 1);
        assert.equal(received[0]!.type, "session.completed");
      } finally {
        unsub();
      }
    });
  });
});
