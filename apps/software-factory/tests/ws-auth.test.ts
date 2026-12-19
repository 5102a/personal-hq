import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import WebSocket from "ws";
import { createFactoryKernel, createRemoteFactoryClient } from "../src/kernel/index.js";
import { startFactoryServer, type RunningFactoryServer } from "../src/server/index.js";
import type { FactoryEvent } from "../src/types.js";

async function withServer(
  opts: { token?: string; wsTicketTtlMs?: number } | undefined,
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
    wsTicketTtlMs: opts?.wsTicketTtlMs,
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
  options?: {
    headers?: Record<string, string | string[]>;
    protocols?: string | string[];
  }
): Promise<{
  statusCode: number;
  body: string;
  headers: http.IncomingHttpHeaders;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(
      url,
      options?.protocols,
      options?.headers ? { headers: options.headers } : undefined
    );
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    ws.on("open", () => {
      ws.close();
      finish(() => resolve({ statusCode: 101, body: "", headers: {} }));
    });
    ws.on("unexpected-response", (_req, res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on("end", () => {
        finish(() =>
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            headers: res.headers,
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
  options?: {
    headers?: Record<string, string | string[]>;
    protocols?: string | string[];
  }
): Promise<{
  ws: WebSocket;
  connectedMsg: Record<string, unknown>;
  nextMessage: () => Promise<Record<string, unknown>>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(
      url,
      options?.protocols,
      options?.headers ? { headers: options.headers } : undefined
    );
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

async function issueTicket(
  server: RunningFactoryServer,
  opts?: { token?: string; origin?: string }
): Promise<Response> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const token = opts?.token === undefined ? server.token : opts.token;
  if (token) headers.Authorization = `Bearer ${token}`;
  if (opts?.origin) headers.Origin = opts.origin;
  return fetch(`${server.url}/api/v1/ws-ticket`, {
    method: "POST",
    headers,
    body: "{}",
  });
}

async function getTicket(server: RunningFactoryServer): Promise<string> {
  const resp = await issueTicket(server);
  assert.equal(resp.status, 200);
  const data = (await resp.json()) as { ticket: string; expiresAt: string };
  assert.match(data.ticket, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(Date.parse(data.expiresAt) >= Date.now() - 1000);
  return data.ticket;
}

function rawRejectedUpgradeCloses(server: RunningFactoryServer): Promise<{
  statusCode: number;
  headers: string;
  closedCleanly: boolean;
}> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port: server.port }, () => {
      socket.write(
        [
          "GET /api/v1/ws HTTP/1.1",
          `Host: 127.0.0.1:${server.port}`,
          "Connection: Upgrade",
          "Upgrade: websocket",
          "Sec-WebSocket-Version: 13",
          `Sec-WebSocket-Key: ${Buffer.from("sf-ws-auth-test-key").toString("base64")}`,
          "",
          "",
        ].join("\r\n")
      );
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("Timed out waiting for rejected upgrade socket to close"));
    }, 2000);
    let raw = "";
    let hadError = false;
    socket.on("data", (chunk) => {
      raw += chunk.toString("utf8");
    });
    socket.once("error", (err) => {
      hadError = true;
      clearTimeout(timer);
      reject(err);
    });
    socket.once("close", () => {
      clearTimeout(timer);
      if (hadError) return;
      const statusLine = raw.split("\r\n", 1)[0] ?? "";
      const statusCode = Number(statusLine.split(" ")[1] ?? 0);
      resolve({ statusCode, headers: raw, closedCleanly: true });
    });
  });
}

function postJsonWithHeaders(
  url: string,
  rawHeaders: Record<string, string | string[]>
): Promise<number> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: `${parsed.pathname}${parsed.search}`,
        method: "POST",
        headers: rawHeaders,
      },
      (res) => {
        res.resume();
        res.once("end", () => resolve(res.statusCode ?? 0));
      }
    );
    req.once("error", reject);
    req.end("{}");
  });
}

function rawUpgradeStatus(
  server: RunningFactoryServer,
  extraHeaders: Record<string, string | string[]>
): Promise<{ statusCode: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port: server.port,
      path: "/api/v1/ws",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": Buffer.from("sf-ws-auth-test-key").toString("base64"),
        ...extraHeaders,
      },
    });
    req.once("upgrade", (_res, socket) => {
      socket.destroy();
      reject(new Error("Expected upgrade rejection"));
    });
    req.once("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.once("end", () => {
        resolve({
          statusCode: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString("utf8"),
          headers: res.headers,
        });
      });
    });
    req.once("error", reject);
    req.end();
  });
}

function assertRejectHeaders(resp: { headers: http.IncomingHttpHeaders; body: string }, secret: string) {
  assert.equal(resp.headers["content-type"], "application/json; charset=utf-8");
  assert.equal(resp.headers["cache-control"], "no-store");
  assert.equal(resp.headers["connection"], "close");
  assert.ok(resp.headers["content-length"]);
  assert.ok(!resp.body.includes(secret), "Reject response must not echo credentials");
}

describe("WebSocket /api/v1/ws handshake authentication (M1-00b)", () => {
  it("rejects unauthenticated, invalid-token, query-token, and cross-origin upgrades before establishing WS", async () => {
    await withServer(undefined, async (server) => {
      // Index page no longer issues a WebSocket cookie containing the bearer token.
      const indexResp = await fetch(`${server.url}/`);
      assert.equal(indexResp.status, 200);
      assert.equal(indexResp.headers.get("set-cookie"), null);
      assert.ok(!(await indexResp.text()).includes("sf-ws-token"));

      // 1. No token, no Origin
      const noToken = await attemptWsUpgrade(server.wsUrl);
      assert.equal(noToken.statusCode, 401);
      assertRejectHeaders(noToken, server.token);

      // 2. No token with matching loopback Origin
      const loopbackNoToken = await attemptWsUpgrade(server.wsUrl, {
        headers: { Origin: server.url },
      });
      assert.equal(loopbackNoToken.statusCode, 401);
      assertRejectHeaders(loopbackNoToken, server.token);

      // 3. Invalid Bearer token
      const badBearer = await attemptWsUpgrade(server.wsUrl, {
        headers: { Authorization: "Bearer wrong-token" },
      });
      assert.equal(badBearer.statusCode, 401);
      assertRejectHeaders(badBearer, server.token);

      // 4. Invalid x-sf-token header
      const badXToken = await attemptWsUpgrade(server.wsUrl, {
        headers: { "x-sf-token": "wrong-token" },
      });
      assert.equal(badXToken.statusCode, 401);

      // 4b. Duplicate x-sf-token headers (even with valid token) rejected
      const dupXToken = await attemptWsUpgrade(server.wsUrl, {
        headers: { "x-sf-token": [server.token, "wrong-token"] },
      });
      assert.equal(dupXToken.statusCode, 401);

      // 4c. Duplicate Authorization headers (even with valid token first) rejected
      const dupAuthorization = await attemptWsUpgrade(server.wsUrl, {
        headers: { Authorization: [`Bearer ${server.token}`, "Bearer wrong-token"] },
      });
      assert.equal(dupAuthorization.statusCode, 401);

      // 5. Token in URL query string must NOT be accepted
      const queryToken = await attemptWsUpgrade(
        `${server.wsUrl}?token=${encodeURIComponent(server.token)}`
      );
      assert.equal(queryToken.statusCode, 401);
      assertRejectHeaders(queryToken, server.token);

      // 6. Invalid Authorization header must NOT fall back to a valid ticket
      const ticketForFallback = await getTicket(server);
      const badAuthWithTicket = await attemptWsUpgrade(server.wsUrl, {
        protocols: ["sf-ws", `sf-ws-ticket.${ticketForFallback}`],
        headers: { Authorization: "Bearer wrong-token" },
      });
      assert.equal(badAuthWithTicket.statusCode, 401);

      // 7. Non-Bearer Authorization header must NOT fall back to a valid ticket
      const ticketForBasic = await getTicket(server);
      const basicAuthWithTicket = await attemptWsUpgrade(server.wsUrl, {
        protocols: ["sf-ws", `sf-ws-ticket.${ticketForBasic}`],
        headers: { Authorization: "Basic Zm9vOmJhcg==" },
      });
      assert.equal(basicAuthWithTicket.statusCode, 401);

      // 8. Legacy cookies (including duplicate Cookie headers) are never authentication
      const legacyCookie = `sf-ws-token-${server.port}=${encodeURIComponent(server.token)}`;
      const legacyCookieOnly = await attemptWsUpgrade(server.wsUrl, {
        headers: { Cookie: legacyCookie },
      });
      assert.equal(legacyCookieOnly.statusCode, 401);
      const duplicateCookies = await attemptWsUpgrade(server.wsUrl, {
        headers: { Cookie: [legacyCookie, "other=1"] },
      });
      assert.equal(duplicateCookies.statusCode, 401);

      // 9. External Origin rejected with 403 even with valid Bearer token
      const externalOrigin = await attemptWsUpgrade(server.wsUrl, {
        headers: {
          Origin: "https://evil.example",
          Authorization: `Bearer ${server.token}`,
        },
      });
      assert.equal(externalOrigin.statusCode, 403);
      assertRejectHeaders(externalOrigin, server.token);

      // 10. Different loopback port Origin rejected with 403 even with valid ticket
      const ticketForOrigin = await getTicket(server);
      const otherPort = server.port === 18999 ? 18998 : 18999;
      const otherLoopbackOrigin = await attemptWsUpgrade(server.wsUrl, {
        protocols: ["sf-ws", `sf-ws-ticket.${ticketForOrigin}`],
        headers: { Origin: `http://127.0.0.1:${otherPort}` },
      });
      assert.equal(otherLoopbackOrigin.statusCode, 403);

      // 11. Sandboxed null Origin rejected with 403 even with valid token
      const nullOrigin = await attemptWsUpgrade(server.wsUrl, {
        headers: {
          Origin: "null",
          Authorization: `Bearer ${server.token}`,
        },
      });
      assert.equal(nullOrigin.statusCode, 403);

      // 12. Non-WS upgrade path still fails cleanly without establishing WS
      await assert.rejects(() =>
        attemptWsUpgrade(`ws://127.0.0.1:${server.port}/api/v1/not-ws`, {
          headers: { Authorization: `Bearer ${server.token}` },
        })
      );

      // 13. Existing HTTP API behavior remains intact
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

  it("issues short-lived single-use WS tickets only to authenticated same-origin callers", async () => {
    await withServer(undefined, async (server) => {
      const unauth = await issueTicket(server, { token: "" });
      assert.equal(unauth.status, 401);

      const wrongToken = await issueTicket(server, { token: "wrong-token" });
      assert.equal(wrongToken.status, 401);

      const externalOrigin = await issueTicket(server, { origin: "https://evil.example" });
      assert.equal(externalOrigin.status, 403);

      const duplicateAuth = await postJsonWithHeaders(`${server.url}/api/v1/ws-ticket`, {
        "Content-Type": "application/json",
        Authorization: [`Bearer ${server.token}`, "Bearer wrong-token"],
      });
      assert.equal(duplicateAuth, 401);

      const valid = await issueTicket(server);
      assert.equal(valid.status, 200);
      assert.equal(valid.headers.get("cache-control"), "no-store");
      const data = (await valid.json()) as { ticket: string; expiresAt: string };
      assert.match(data.ticket, /^[A-Za-z0-9_-]{43}$/);
      assert.notEqual(data.ticket, server.token);
      assert.ok(Date.parse(data.expiresAt) > Date.now());

      // A ticket is WS-only and cannot authorize HTTP writes or act as a bearer token.
      const ticketAsBearer = await fetch(`${server.url}/api/v1/factories`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${data.ticket}`,
        },
        body: JSON.stringify({}),
      });
      assert.equal(ticketAsBearer.status, 401);
      const ticketAsXsftoken = await fetch(`${server.url}/api/v1/ws-ticket`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-sf-token": data.ticket },
        body: "{}",
      });
      assert.equal(ticketAsXsftoken.status, 401);
    });
  });

  it("authenticates upgrades with a single-use protocol ticket and rejects malformed, reused, expired, or swapped credentials", async () => {
    await withServer(undefined, async (server) => {
      // Valid ticket + matching loopback Origin.
      const ticket = await getTicket(server);
      const viaTicket = await openAuthenticatedWs(server.wsUrl, {
        protocols: ["sf-ws", `sf-ws-ticket.${ticket}`],
        headers: { Origin: server.url },
      });
      try {
        assert.equal(viaTicket.connectedMsg.type, "connected");
        assert.equal(viaTicket.ws.protocol, "sf-ws");
        viaTicket.ws.send(JSON.stringify({ type: "ping" }));
        assert.equal((await viaTicket.nextMessage()).type, "pong");
      } finally {
        viaTicket.ws.close();
      }

      // Ticket reuse is rejected after first consumption.
      const reused = await attemptWsUpgrade(server.wsUrl, {
        protocols: ["sf-ws", `sf-ws-ticket.${ticket}`],
      });
      assert.equal(reused.statusCode, 401);

      // Bearer token used as a ticket is rejected.
      const bearerAsTicket = await attemptWsUpgrade(server.wsUrl, {
        protocols: ["sf-ws", `sf-ws-ticket.${server.token}`],
      });
      assert.equal(bearerAsTicket.statusCode, 401);

      // Ticket used as a Bearer token is rejected.
      const ticketForBearer = await getTicket(server);
      const ticketAsBearer = await attemptWsUpgrade(server.wsUrl, {
        headers: { Authorization: `Bearer ${ticketForBearer}` },
      });
      assert.equal(ticketAsBearer.statusCode, 401);

      // Ticket in URL query string is rejected.
      const ticketForQuery = await getTicket(server);
      const queryTicket = await attemptWsUpgrade(
        `${server.wsUrl}?ticket=${encodeURIComponent(ticketForQuery)}`
      );
      assert.equal(queryTicket.statusCode, 401);

      // Missing sf-ws marker or duplicate/malformed ticket protocols are rejected.
      const ticketForMalformed = await getTicket(server);
      const missingMarker = await attemptWsUpgrade(server.wsUrl, {
        protocols: [`sf-ws-ticket.${ticketForMalformed}`],
      });
      assert.equal(missingMarker.statusCode, 401);
      // `ws` refuses duplicate subprotocols client-side, so test a distinct duplicate
      // ticket protocol at the raw HTTP upgrade boundary.
      const duplicateTicket = await rawUpgradeStatus(server, {
        "Sec-WebSocket-Protocol": `sf-ws, sf-ws-ticket.${ticketForMalformed}, sf-ws-ticket.${"A".repeat(43)}`,
      });
      assert.equal(duplicateTicket.statusCode, 401);
      const malformedTicket = await attemptWsUpgrade(server.wsUrl, {
        protocols: ["sf-ws", "sf-ws-ticket.not-valid!"],
      });
      assert.equal(malformedTicket.statusCode, 401);

      // Legacy cookie alone cannot establish a WS session.
      const legacyCookie = `sf-ws-token-${server.port}=${encodeURIComponent(server.token)}`;
      const cookieOnly = await attemptWsUpgrade(server.wsUrl, {
        headers: { Origin: server.url, Cookie: legacyCookie },
      });
      assert.equal(cookieOnly.statusCode, 401);

      // Duplicate Authorization and x-sf-token headers remain rejected for header auth.
      const validHeader = await openAuthenticatedWs(server.wsUrl, {
        headers: { Authorization: `Bearer ${server.token}` },
      });
      try {
        assert.equal(validHeader.connectedMsg.type, "connected");
      } finally {
        validHeader.ws.close();
      }
      const dupXToken = await attemptWsUpgrade(server.wsUrl, {
        headers: { "x-sf-token": [server.token, "other"] },
      });
      assert.equal(dupXToken.statusCode, 401);
    });

    await withServer({ wsTicketTtlMs: 0 }, async (server) => {
      const resp = await issueTicket(server);
      assert.equal(resp.status, 200);
      const { ticket: expiredTicket } = (await resp.json()) as { ticket: string };
      const expired = await attemptWsUpgrade(server.wsUrl, {
        protocols: ["sf-ws", `sf-ws-ticket.${expiredTicket}`],
      });
      assert.equal(expired.statusCode, 401);
    });
  });

  it("keeps authentication headers working for RemoteFactoryClient and custom tokens", async () => {
    const specialToken = "tok;a=b/c+d%e&f";
    await withServer({ token: specialToken }, async (server) => {
      const viaBearer = await openAuthenticatedWs(server.wsUrl, {
        headers: { Authorization: `Bearer ${specialToken}` },
      });
      try {
        assert.equal(viaBearer.connectedMsg.type, "connected");
      } finally {
        viaBearer.ws.close();
      }

      const ticket = await getTicket(server);
      const viaTicket = await openAuthenticatedWs(server.wsUrl, {
        protocols: ["sf-ws", `sf-ws-ticket.${ticket}`],
      });
      try {
        assert.equal(viaTicket.connectedMsg.type, "connected");
      } finally {
        viaTicket.ws.close();
      }
    });
  });

  it("does not expose an authentication cookie to another loopback port and keeps tickets server-bound", async () => {
    await withServer(undefined, async (serverA) => {
      const receivedCookies: string[] = [];
      const otherServer = http.createServer((req, res) => {
        if (req.headers.cookie) receivedCookies.push(req.headers.cookie);
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("ok");
      });
      await new Promise<void>((resolve) => otherServer.listen(0, "127.0.0.1", resolve));
      try {
        const addr = otherServer.address();
        assert.ok(addr && typeof addr === "object");
        const otherUrl = `http://127.0.0.1:${addr.port}`;

        const indexResp = await fetch(`${serverA.url}/`);
        assert.equal(indexResp.status, 200);
        assert.equal(indexResp.headers.get("set-cookie"), null);
        const html = await indexResp.text();
        assert.ok(!html.includes(`sf-ws-token-${serverA.port}`));

        // The browser's cookie jar has no SF auth cookie to send to another port.
        const otherResp = await fetch(`${otherUrl}/api/v1/ws`, {
          headers: { Cookie: "unrelated=1" },
        });
        assert.equal(otherResp.status, 200);
        assert.ok(!receivedCookies.some((cookie) => cookie.includes(serverA.token)));

        await withServer(undefined, async (serverB) => {
          const ticketA = await getTicket(serverA);
          const crossServer = await attemptWsUpgrade(serverB.wsUrl, {
            protocols: ["sf-ws", `sf-ws-ticket.${ticketA}`],
          });
          assert.equal(crossServer.statusCode, 401);
        });
      } finally {
        await new Promise<void>((resolve) => otherServer.close(() => resolve()));
      }
    });
  });

  it("authenticates RemoteFactoryClient.subscribe, rejects missing token, and resends auth headers on resubscribe", async () => {
    await withServer(undefined, async (server) => {
      // Unauthenticated client emits error and receives no events.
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

      // Authenticated client receives live events; onOpen replaces fixed sleeps.
      const authClient = createRemoteFactoryClient({ baseUrl: server.url, token: server.token });
      const received: FactoryEvent[] = [];
      let resolveEvent!: () => void;
      const gotEvent = new Promise<void>((r) => {
        resolveEvent = r;
      });
      let resolveOpen!: () => void;
      const opened = new Promise<void>((r) => {
        resolveOpen = r;
      });
      let capturedError: Error | null = null;
      const unsub = authClient.subscribe(
        { factoryId: "alpha" },
        (evt) => {
          received.push(evt);
          if (evt.type === "session.completed") resolveEvent();
        },
        (err) => {
          capturedError = err;
        },
        () => resolveOpen()
      );
      try {
        await Promise.race([
          opened,
          new Promise<never>((_, rej) =>
            setTimeout(() => rej(new Error("Timed out waiting for WS open")), 5000)
          ),
        ]);
        assert.equal(capturedError, null);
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

      // A fresh subscription (reconnect path) re-sends the bearer header.
      let resolveReopen!: () => void;
      const reopened = new Promise<void>((r) => {
        resolveReopen = r;
      });
      const reconnectedEvents: FactoryEvent[] = [];
      const unsub2 = authClient.subscribe(
        { factoryId: "alpha" },
        (evt) => reconnectedEvents.push(evt),
        (err) => {
          capturedError = err;
        },
        () => resolveReopen()
      );
      try {
        await Promise.race([
          reopened,
          new Promise<never>((_, rej) =>
            setTimeout(() => rej(new Error("Timed out waiting for WS reconnect open")), 5000)
          ),
        ]);
        assert.equal(capturedError, null);
        server.kernel.eventBus.emit({
          type: "session.completed",
          factoryId: "alpha",
          payload: { ok: true },
        });
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("Timed out waiting for reconnect event")), 5000);
          const check = () => {
            if (reconnectedEvents.length > 0) {
              clearTimeout(timer);
              resolve();
            } else {
              setTimeout(check, 10);
            }
          };
          check();
        });
        assert.equal(reconnectedEvents[0]!.type, "session.completed");
      } finally {
        unsub2();
      }
    });
  });

  it("closes rejected upgrade sockets and terminates live WS clients on server shutdown", async () => {
    await withServer(undefined, async (server) => {
      const rejected = await rawRejectedUpgradeCloses(server);
      assert.equal(rejected.statusCode, 401);
      assert.equal(rejected.closedCleanly, true);
      assert.match(rejected.headers, /Cache-Control: no-store/i);
      assert.match(rejected.headers, /Connection: close/i);
      assert.ok(!rejected.headers.includes(server.token));

      const ticket = await getTicket(server);
      const ws = new WebSocket(server.wsUrl, ["sf-ws", `sf-ws-ticket.${ticket}`]);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for WS open")), 5000);
        ws.once("open", () => {
          clearTimeout(timer);
          resolve();
        });
        ws.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      const wsClosed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
      await server.close();
      await Promise.race([
        wsClosed,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Timed out waiting for WS shutdown cleanup")), 2000)
        ),
      ]);
    });
  });
});
