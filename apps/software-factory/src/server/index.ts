import { revisionRequest } from "../workspace/revision.js";
import { handleFlowRequest } from "./compositions.js";
import type { ApprovalDecision } from "../delivery/approvals.js";
import { createTraceStreams, traceError, traceIdParam, traceQuery, watchTraceRecovery } from "../trace/http.js";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { acquireDaemonLock, type DaemonLockHandle } from "../daemon/lock.js";
import {
  computeBuildFingerprint,
  inspectVersionCoherence,
  planUpgradeOrRollback,
  recordVersionSnapshot,
  rollbackVersion,
} from "../daemon/version.js";
import { writeJsonAtomic } from "../engine/gate.js";
import { VALID_REASONING_EFFORTS } from "../config/loader.js";
import { type DecomposeTaskInput } from "../delivery/decompose.js";
import {
  buildGlobalOverview,
  createConfiguredScheduler,
  createFactoryKernel,
  resolveKernelException,
  type SoftwareFactoryKernel,
} from "../kernel/kernel.js";
import { OptimizationGateError } from "../optimization/service.js";
import type {
  ExperienceKind,
  ExperienceStatus,
  ExperienceTargetType,
  OptimizationPolicy,
  PolicyLifecycleMode,
} from "../kernel/index.js";
import {
  type ExceptionCategory,
  type ExceptionSeverity,
} from "../runtime/exceptions.js";
import type { ParallelFailurePolicy, ParallelTaskInput, ScopeOverlapPolicy } from "../kernel/index.js";
import { type NotificationCategory } from "../runtime/notifier.js";
import { reconcileOnStartup } from "../runtime/recovery.js";
import { isActiveSession, resolveWatchdogSilentTimeoutMs, TaskWatchdog } from "../runtime/watchdog.js";
import { findPackageRoot } from "../kernel/registry.js";
import { handleMcpJsonRpc, type JsonRpcRequest } from "../mcp/handler.js";
import type { CompiledStage } from "../profiles/compiler.js";
import type {
  AdrAutonomyRule,
  AdrScope,
  DaemonDescriptor,
  DecisionGateConfig,
  DeterministicCheck,
  FactoryEvent,
  ExecutionNode,
  WorkOrder,
  PersistenceScope,
  ReasoningEffort,
  RiskLevel,
  RunStatus,
  SharedAgentPoolConfig,
  SideEffectKind,
  TransportMode,
  WorkspaceStatus,
} from "../types.js";

export interface FactoryServerOptions {
  kernel?: SoftwareFactoryKernel;
  homeDir?: string;
  host?: string;
  port?: number;
  token?: string;
  webDir?: string;
  writeDescriptor?: boolean;
  enableAutonomy?: boolean;
  schedulerIntervalMs?: number;
  watchdogIntervalMs?: number;
  watchdogSilentTimeoutMs?: number;
  wsTicketTtlMs?: number;
  onShutdown?: () => void;
}

export interface RunningFactoryServer {
  host: string;
  port: number;
  url: string;
  wsUrl: string;
  token: string;
  descriptorPath: string | null;
  kernel: SoftwareFactoryKernel;
  close(): Promise<void>;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

async function readJsonBody(req: http.IncomingMessage, maxBytes = 1_048_576): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error("Request body too large");
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("JSON body must be an object");
  }
  return parsed as Record<string, unknown>;
}

function isAllowedLoopbackOrigin(origin: string | undefined, port: number): boolean {
  if (!origin) return true;
  try {
    const u = new URL(origin);
    const isLoopback = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1";
    const reqPort = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
    return isLoopback && reqPort === port;
  } catch {
    return false;
  }
}

function extractBearerToken(req: http.IncomingMessage): string | undefined {
  if (
    (req.headersDistinct.authorization?.length ?? 0) > 1 ||
    (req.headersDistinct["x-sf-token"]?.length ?? 0) > 1
  ) {
    return undefined;
  }
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  const headerToken = req.headers["x-sf-token"];
  if (typeof headerToken === "string" && headerToken.trim()) {
    return headerToken.trim();
  }
  return undefined;
}

function extractWsHeaderToken(req: http.IncomingMessage): string | undefined {
  const authHeaders = req.headersDistinct.authorization ?? [];
  const xTokenHeaders = req.headersDistinct["x-sf-token"] ?? [];
  if (authHeaders.length + xTokenHeaders.length !== 1) return undefined;
  if (authHeaders.length === 1) {
    const auth = req.headers.authorization;
    if (typeof auth !== "string" || !auth.toLowerCase().startsWith("bearer ")) return undefined;
    const token = auth.slice(7).trim();
    return token || undefined;
  }
  const xToken = req.headers["x-sf-token"];
  return typeof xToken === "string" && xToken.trim() ? xToken.trim() : undefined;
}

function extractWsTicket(req: http.IncomingMessage): string | undefined {
  if ((req.headersDistinct["sec-websocket-protocol"]?.length ?? 0) > 1) return undefined;
  const raw = req.headers["sec-websocket-protocol"];
  if (typeof raw !== "string" || !raw) return undefined;
  const protocols = raw.split(",").map((part) => part.trim());
  if (protocols.length !== 2) return undefined;
  if (protocols.filter((part) => part === "sf-ws").length !== 1) return undefined;
  const ticketProtocols = protocols.filter((part) => part.startsWith("sf-ws-ticket."));
  if (ticketProtocols.length !== 1) return undefined;
  const ticket = ticketProtocols[0]!.slice("sf-ws-ticket.".length);
  if (!/^[A-Za-z0-9_-]{43}$/.test(ticket)) return undefined;
  return ticket;
}

function rejectUpgrade(socket: Duplex, status: 401 | 403, error: string): void {
  const body = JSON.stringify({ error });
  const reason = status === 401 ? "Unauthorized" : "Forbidden";
  const response =
    `HTTP/1.1 ${status} ${reason}\r\n` +
    `Content-Type: application/json; charset=utf-8\r\n` +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    `Cache-Control: no-store\r\n` +
    `Connection: close\r\n\r\n` +
    body;
  let timer: NodeJS.Timeout | undefined;
  const cleanup = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  socket.once("close", cleanup);
  socket.once("error", () => {
    cleanup();
    socket.destroy();
  });
  socket.once("finish", () => {
    cleanup();
    socket.destroy();
  });
  timer = setTimeout(() => {
    cleanup();
    socket.destroy();
  }, 500);
  timer.unref();
  try {
    socket.end(response);
  } catch {
    cleanup();
    socket.destroy();
  }
}

function timingSafeEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

export async function startFactoryServer(opts?: FactoryServerOptions): Promise<RunningFactoryServer> {
  const kernel = opts?.kernel ?? createFactoryKernel({ homeDir: opts?.homeDir });
  const host = opts?.host ?? "127.0.0.1";
  const requestedPort = opts?.port ?? 18920;
  const token = opts?.token ?? crypto.randomBytes(24).toString("hex");
  const webDir = path.resolve(opts?.webDir ?? path.join(findPackageRoot(), "web"));
  const writeDescriptor = opts?.writeDescriptor !== false;
  const enableAutonomy = opts?.enableAutonomy ?? writeDescriptor;
  const packageRoot = findPackageRoot();
  const buildFingerprint = computeBuildFingerprint(packageRoot, webDir);
  const entryPath = fs.existsSync(buildFingerprint.cliEntryPath)
    ? buildFingerprint.cliEntryPath
    : path.resolve(process.argv[1] ?? buildFingerprint.cliEntryPath);

  let lockHandle: DaemonLockHandle | null = null;
  if (writeDescriptor) {
    lockHandle = acquireDaemonLock(kernel.homeDir, {
      version: buildFingerprint.version,
      startedAt: new Date().toISOString(),
    });
  }

  let actualPort = requestedPort;
  const startedAt = new Date().toISOString();
  const wsTicketTtlMs = Math.max(0, opts?.wsTicketTtlMs ?? 30_000);
  const wsTickets = new Map<string, number>();
  const pendingUpgradeSockets = new Set<Duplex>();

  const pruneExpiredWsTickets = (now = Date.now()): void => {
    for (const [ticket, expiresAt] of wsTickets) {
      if (expiresAt <= now) wsTickets.delete(ticket);
    }
  };

  const issueWsTicket = (): { ticket: string; expiresAt: string } => {
    const now = Date.now();
    pruneExpiredWsTickets(now);
    while (wsTickets.size >= 256) {
      const oldest = wsTickets.keys().next().value;
      if (oldest === undefined) break;
      wsTickets.delete(oldest);
    }
    const ticket = crypto.randomBytes(32).toString("base64url");
    const expiresAt = now + wsTicketTtlMs;
    wsTickets.set(ticket, expiresAt);
    return { ticket, expiresAt: new Date(expiresAt).toISOString() };
  };

  const consumeWsTicket = (ticket: string): boolean => {
    const now = Date.now();
    pruneExpiredWsTickets(now);
    const expiresAt = wsTickets.get(ticket);
    if (expiresAt === undefined) return false;
    wsTickets.delete(ticket);
    return expiresAt > now;
  };

  const server = http.createServer((req, res) => {
    void handleHttpRequest(req, res);
  });

  const checkWriteAuth = (req: http.IncomingMessage, res: http.ServerResponse): boolean => {
    const origin = req.headers.origin;
    if (origin && !isAllowedLoopbackOrigin(origin, actualPort)) {
      sendJson(res, 403, { error: "Cross-origin write request rejected" });
      return false;
    }
    const provided = extractBearerToken(req);
    if (!provided || !timingSafeEquals(provided, token)) {
      sendJson(res, 401, { error: "Missing or invalid daemon token. Read ~/.software-factory/daemon.json." });
      return false;
    }
    return true;
  };

  const traceStreams = createTraceStreams(kernel);
  const watchdog = new TaskWatchdog({
    kernel,
    intervalMs: opts?.watchdogIntervalMs,
    silentTimeoutMs: resolveWatchdogSilentTimeoutMs(opts?.watchdogSilentTimeoutMs),
    onEscalate: (alert) => {
      const kind =
        alert.status === "owner_dead"
          ? "watchdog_owner_dead"
          : alert.status === "timeout"
            ? "watchdog_timeout"
            : "watchdog_escalated";
      kernel.notifications.notify({
        kind,
        severity:
          alert.status === "owner_dead" || alert.status === "timeout" ? "critical" : "warning",
        title: `Watchdog ${alert.status}`,
        message: `Run '${alert.runId}' (${alert.stage}): ${alert.reason}`,
        dedupeKey: `watchdog:${alert.factoryId}:${alert.runId}:${alert.stage}:${alert.status}`,
        factoryId: alert.factoryId,
        projectId: alert.projectId,
        specId: alert.specId,
        runId: alert.runId,
        source: "watchdog",
        metadata: {
          status: alert.status,
          stage: alert.stage,
          nodeId: alert.nodeId,
          silentMs: alert.silentMs,
        },
      });
    },
  });
  kernel.setWatchdogAlertsProvider(() =>
    watchdog.getAlerts().map((a) => ({
      ...a,
      silentMs: a.silentMs ?? undefined,
    }))
  );

  const scheduler = createConfiguredScheduler(kernel, {
    intervalMs: opts?.schedulerIntervalMs,
  });
  kernel.setSchedulerProvider(scheduler);

  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => (protocols.has("sf-ws") ? "sf-ws" : false),
  });
  const wsClients = new Map<
    WebSocket,
    { factoryId?: string; sessionId?: string; unsubscribe: () => void }
  >();

  server.on("upgrade", (req, socket, head) => {
    pendingUpgradeSockets.add(socket);
    socket.once("close", () => pendingUpgradeSockets.delete(socket));
    const url = new URL(req.url ?? "/", `http://${host}:${actualPort}`);
    if (url.pathname !== "/api/v1/ws") {
      socket.destroy();
      return;
    }
    const origin = req.headers.origin;
    if (origin && !isAllowedLoopbackOrigin(origin, actualPort)) {
      rejectUpgrade(socket, 403, "Cross-origin WebSocket request rejected");
      return;
    }
    const hasAuthHeader =
      req.headers.authorization !== undefined || req.headers["x-sf-token"] !== undefined;
    if (hasAuthHeader) {
      const provided = extractWsHeaderToken(req);
      if (!provided || !timingSafeEquals(provided, token)) {
        rejectUpgrade(
          socket,
          401,
          "Missing or invalid daemon token. Read ~/.software-factory/daemon.json."
        );
        return;
      }
    } else {
      const ticket = extractWsTicket(req);
      if (!ticket || !consumeWsTicket(ticket)) {
        rejectUpgrade(socket, 401, "Missing or invalid WebSocket ticket.");
        return;
      }
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      const bindSubscription = (filter: { factoryId?: string; sessionId?: string }) => {
        const existing = wsClients.get(ws);
        existing?.unsubscribe();
        const unsubscribe = kernel.events.subscribe(filter, (event: FactoryEvent) => {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: "event", event }));
          }
        });
        wsClients.set(ws, { ...filter, unsubscribe });
      };

      // Default: subscribe to all events
      bindSubscription({});
      ws.send(JSON.stringify({ type: "connected", ts: new Date().toISOString() }));

      ws.on("message", (raw) => {
        try {
          const msg = JSON.parse(raw.toString("utf8")) as {
            type?: string;
            factoryId?: string;
            sessionId?: string;
          };
          if (msg.type === "subscribe") {
            bindSubscription({
              factoryId: msg.factoryId || undefined,
              sessionId: msg.sessionId || undefined,
            });
            ws.send(
              JSON.stringify({
                type: "subscribed",
                factoryId: msg.factoryId ?? null,
                sessionId: msg.sessionId ?? null,
              })
            );
          } else if (msg.type === "ping") {
            ws.send(JSON.stringify({ type: "pong", ts: new Date().toISOString() }));
          }
        } catch {
          // Ignore invalid client frames
        }
      });

      const cleanupWs = () => {
        const st = wsClients.get(ws);
        if (st) {
          wsClients.delete(ws);
          st.unsubscribe();
        }
      };
      ws.on("close", cleanupWs);
      ws.on("error", () => {
        cleanupWs();
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      });
    });
  });

  async function handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const url = new URL(req.url ?? "/", `http://${host}:${actualPort}`);
    const pathname = url.pathname;

    // Reject cross-origin requests to API endpoints
    if (pathname.startsWith("/api/") || pathname === "/mcp") {
      const origin = req.headers.origin;
      if (origin && !isAllowedLoopbackOrigin(origin, actualPort)) {
        sendJson(res, 403, { error: "Cross-origin access denied" });
        return;
      }
    }

    try {
      // Streamable HTTP MCP endpoint (write-protected)
      if (pathname === "/mcp" && method === "POST") {
        if (!checkWriteAuth(req, res)) return;
        const body = (await readJsonBody(req)) as unknown as JsonRpcRequest;
        const rpcResp = await handleMcpJsonRpc(kernel, body);
        if (!rpcResp) {
          res.writeHead(204);
          res.end();
          return;
        }
        sendJson(res, 200, rpcResp);
        return;
      }

      if (pathname.startsWith("/api/v2/")) {
        if (!checkWriteAuth(req, res)) return;
        const { status, body } = await handleFlowRequest(kernel, method, url, () => readJsonBody(req));
        sendJson(res, status, body);
        return;
      }

      // API routes
      if (pathname.startsWith("/api/v1/")) {
        // Health
        if (pathname === "/api/v1/health" && method === "GET") {
          const factories = kernel.factories.list();
          const sessions = kernel.sessions.list();
          sendJson(res, 200, {
            ok: true,
            service: "software-factory",
            version: buildFingerprint.version,
            buildHash: buildFingerprint.buildHash,
            packageRoot: buildFingerprint.packageRoot,
            webVersion: buildFingerprint.webVersion,
            pid: process.pid,
            host,
            port: actualPort,
            startedAt,
            homeDir: kernel.homeDir,
            factoryCount: factories.length,
            sessionCount: sessions.length,
            activeSessions: sessions.filter(isActiveSession).length,
          });
          return;
        }

        // Short-lived, one-time WebSocket-only capability for the same-origin browser UI.
        if (pathname === "/api/v1/ws-ticket") {
          if (method !== "POST") {
            sendJson(res, 405, { error: `Method not allowed: ${method}` });
            return;
          }
          if (!checkWriteAuth(req, res)) return;
          await readJsonBody(req);
          sendJson(res, 200, issueWsTicket());
          return;
        }

        // Daemon shutdown (authenticated)
        if (pathname === "/api/v1/daemon/shutdown" && method === "POST") {
          if (!checkWriteAuth(req, res)) return;
          await readJsonBody(req);
          sendJson(res, 202, {
            ok: true,
            shuttingDown: true,
            pid: process.pid,
          });
          setImmediate(() => {
            void close();
          });
          return;
        }

        // Version coherence check (read-only)
        if (pathname === "/api/v1/version/check" && method === "GET") {
          const probePeers = url.searchParams.get("peers") !== "0";
          const report = await inspectVersionCoherence({
            homeDir: kernel.homeDir,
            packageRoot: buildFingerprint.packageRoot,
            webDir,
            probeRemotePeers: probePeers,
          });
          sendJson(res, 200, report);
          return;
        }

        // Version upgrade / rollback planner (explicitly guarded)
        if (pathname === "/api/v1/version/upgrade" && method === "POST") {
          if (!checkWriteAuth(req, res)) return;
          const body = await readJsonBody(req);
          const action =
            body.action === "rollback"
              ? "rollback"
              : body.action === "record"
                ? "record"
                : "plan";
          const confirm = body.confirm === true;
          const dryRun = body.dryRun === true || !confirm;
          const targetVersion =
            typeof body.targetVersion === "string" ? body.targetVersion : undefined;
          const targetId = typeof body.targetId === "string" ? body.targetId : undefined;

          if ((action === "record" || action === "rollback") && !confirm && body.dryRun !== true) {
            sendJson(res, 400, {
              error: `Explicit confirm: true is required for '${action}' mutation (or pass dryRun: true to preview).`,
            });
            return;
          }

          if (action === "record") {
            const recorded = recordVersionSnapshot({
              homeDir: kernel.homeDir,
              packageRoot: buildFingerprint.packageRoot,
              note: typeof body.note === "string" ? body.note : undefined,
              source: "upgrade_plan",
            });
            sendJson(res, 200, {
              action,
              mutated: true,
              ...recorded,
            });
            return;
          }

          if (action === "rollback") {
            const rb = rollbackVersion({
              homeDir: kernel.homeDir,
              packageRoot: buildFingerprint.packageRoot,
              targetId,
              targetVersion,
              dryRun,
            });
            sendJson(res, 200, {
              action,
              mutated: !rb.dryRun,
              ...rb,
            });
            return;
          }

          const coherence = await inspectVersionCoherence({
            homeDir: kernel.homeDir,
            packageRoot: buildFingerprint.packageRoot,
            webDir,
            probeRemotePeers: false,
          });
          const plan = planUpgradeOrRollback({
            homeDir: kernel.homeDir,
            packageRoot: buildFingerprint.packageRoot,
            action: targetId ? "rollback" : "upgrade",
            targetVersion,
            targetId,
            coherence,
            daemonRunning: true,
          });
          sendJson(res, 200, {
            action: "plan",
            mutated: false,
            coherence,
            plan,
          });
          return;
        }

        // Global shared Agent Pool
        if (pathname === "/api/v1/agent-pool" && method === "GET") {
          sendJson(res, 200, kernel.agentPool.get());
          return;
        }
        if (pathname === "/api/v1/agent-pool" && method === "PUT") {
          if (!checkWriteAuth(req, res)) return;
          const body = await readJsonBody(req);
          const saved = kernel.agentPool.save(body as unknown as SharedAgentPoolConfig);
          sendJson(res, 200, saved);
          return;
        }

        // Global Overview (aggregated factories, sessions, pool, scheduler, watchdog, exceptions, notifications, peers)
        if (pathname === "/api/v1/global/overview" && method === "GET") {
          const probePeers = url.searchParams.get("peers") !== "0";
          const overview = await buildGlobalOverview(kernel, {
            probeRemotePeers: probePeers,
            autonomyEnabled: enableAutonomy,
            watchdogStatus: watchdog.getStatus(),
          });
          sendJson(res, 200, overview);
          return;
        }

        // Global Cost & Tool-Span Coverage (honest accounting: missing costs/tokens explicitly tracked as unreported)
        if (pathname === "/api/v1/global/cost-coverage" && method === "GET") {
          try {
            const filters = Object.fromEntries(url.searchParams);
            if (Object.keys(filters).length !== url.searchParams.size) {
              throw new Error("Invalid repeated filter");
            }
            const allowed = new Set(["factoryId", "projectId", "requirementId", "q", "status", "from", "to", "limit"]);
            for (const k of Object.keys(filters)) {
              if (!allowed.has(k)) throw new Error("Invalid trace query parameter");
            }
            let limit: number | undefined;
            if (filters.limit !== undefined) {
              if (!/^\d+$/.test(filters.limit)) throw new Error("Invalid trace limit");
              limit = Number(filters.limit);
              if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid trace limit");
            }
            const summary = kernel.traces.costCoverage({
              factoryId: filters.factoryId !== undefined ? traceIdParam(filters.factoryId) : undefined,
              projectId: filters.projectId !== undefined ? traceIdParam(filters.projectId) : undefined,
              requirementId: filters.requirementId !== undefined ? traceIdParam(filters.requirementId) : undefined,
              q: filters.q,
              status: filters.status,
              from: filters.from,
              to: filters.to,
              limit,
            });
            sendJson(res, 200, summary);
          } catch (err) {
            const error = traceError(err);
            sendJson(res, error === "Trace not found" ? 404 : error === "Invalid trace request" ? 400 : 503, { error });
          }
          return;
        }

        // Global Pool Runtime & Circuit Breakers
        if (pathname === "/api/v1/pool/runtime" && method === "GET") {
          sendJson(res, 200, kernel.pool.status());
          return;
        }
        const poolResetMatch = pathname.match(/^\/api\/v1\/pool\/breakers\/([^/]+)\/reset$/);
        if (poolResetMatch && method === "POST") {
          if (!checkWriteAuth(req, res)) return;
          const key = decodeURIComponent(poolResetMatch[1]!);
          await readJsonBody(req);
          const circuit = kernel.pool.reset(key);
          sendJson(res, 200, { reset: true, key, circuit });
          return;
        }

        // Exception Center
        if (pathname === "/api/v1/exceptions" && method === "GET") {
          const factoryId = url.searchParams.get("factoryId") || undefined;
          const projectId = url.searchParams.get("projectId") || undefined;
          const requirementId = url.searchParams.get("requirementId") || undefined;
          const specId = url.searchParams.get("specId") || undefined;
          const runId = url.searchParams.get("runId") || undefined;
          const category = (url.searchParams.get("category") || undefined) as ExceptionCategory | undefined;
          const severity = (url.searchParams.get("severity") || undefined) as ExceptionSeverity | undefined;
          const includeResolvedRaw = url.searchParams.get("includeResolved");
          const includeResolved = includeResolvedRaw === "1" || includeResolvedRaw === "true";
          const ackRaw = url.searchParams.get("acknowledged");
          const acknowledged =
            ackRaw === "true" || ackRaw === "1"
              ? true
              : ackRaw === "false" || ackRaw === "0"
                ? false
                : undefined;
          const items = kernel.exceptions.list({
            factoryId,
            projectId,
            requirementId,
            specId,
            runId,
            category,
            severity,
            includeResolved,
            acknowledged,
          });
          sendJson(res, 200, { count: items.length, exceptions: items });
          return;
        }
        const excAckMatch = pathname.match(/^\/api\/v1\/exceptions\/([^/]+)\/ack$/);
        if (excAckMatch && method === "POST") {
          if (!checkWriteAuth(req, res)) return;
          const id = decodeURIComponent(excAckMatch[1]!);
          await readJsonBody(req);
          const updated = kernel.exceptions.acknowledge(id);
          sendJson(res, 200, updated);
          return;
        }
        const excResolveMatch = pathname.match(/^\/api\/v1\/exceptions\/([^/]+)\/resolve$/);
        if (excResolveMatch && method === "POST") {
          if (!checkWriteAuth(req, res)) return;
          const id = decodeURIComponent(excResolveMatch[1]!);
          const body = await readJsonBody(req);
          const action = typeof body.action === "string" ? body.action.trim() : "";
          if (!action) {
            sendJson(res, 400, { error: "Missing resolution action" });
            return;
          }
          try {
            const resolved = await resolveKernelException(kernel, id, action, {
              note: typeof body.note === "string" ? body.note : undefined,
              replanHint: typeof body.replanHint === "string" ? body.replanHint : undefined,
            });
            sendJson(res, 200, resolved);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const status = /not found/i.test(msg)
              ? 404
              : /cannot bypass|cannot be resolved directly/i.test(msg)
                ? 403
                : 400;
            sendJson(res, status, { error: msg });
          }
          return;
        }

        // Quiet Notifications
        if (pathname === "/api/v1/notifications" && method === "GET") {
          const unreadRaw = url.searchParams.get("unreadOnly");
          const unreadOnly = unreadRaw === "1" || unreadRaw === "true";
          const limitRaw = url.searchParams.get("limit");
          const limit = limitRaw ? Number(limitRaw) : undefined;
          const category = (url.searchParams.get("category") || undefined) as NotificationCategory | undefined;
          const factoryId = url.searchParams.get("factoryId") || undefined;
          const notifications = kernel.notifications.list({
            unreadOnly,
            limit,
            category,
            factoryId,
          });
          const unreadCount = kernel.notifications.list({ unreadOnly: true }).length;
          sendJson(res, 200, {
            unreadCount,
            count: notifications.length,
            notifications,
          });
          return;
        }
        if (pathname === "/api/v1/notifications/read-all" && method === "POST") {
          if (!checkWriteAuth(req, res)) return;
          await readJsonBody(req);
          const updatedCount = kernel.notifications.markAllRead();
          sendJson(res, 200, { ok: true, updatedCount });
          return;
        }
        const notifReadMatch = pathname.match(/^\/api\/v1\/notifications\/([^/]+)\/read$/);
        if (notifReadMatch && method === "POST") {
          if (!checkWriteAuth(req, res)) return;
          const id = decodeURIComponent(notifReadMatch[1]!);
          await readJsonBody(req);
          const updated = kernel.notifications.markRead(id);
          if (!updated) {
            sendJson(res, 404, { error: `Notification not found: ${id}` });
            return;
          }
          sendJson(res, 200, { ok: true, id, read: true });
          return;
        }

        // Autonomous Scheduler
        if (pathname === "/api/v1/scheduler/status" && method === "GET") {
          sendJson(res, 200, scheduler.getStatus());
          return;
        }
        if (pathname === "/api/v1/scheduler/tick" && method === "POST") {
          if (!checkWriteAuth(req, res)) return;
          const body = await readJsonBody(req);
          const waitForInFlight =
            typeof body.waitForInFlight === "boolean" ? body.waitForInFlight : true;
          const summary = await scheduler.tickOnce({ waitForInFlight });
          sendJson(res, 200, summary);
          return;
        }

        // Official presets collection
        if (pathname === "/api/v1/presets" && method === "GET") {
          sendJson(res, 200, { presets: kernel.presets.list() });
          return;
        }

        // Factories collection
        if (pathname === "/api/v1/factories" && method === "GET") {
          const discover = url.searchParams.get("discover") === "1";
          if (discover && !checkWriteAuth(req, res)) return;
          sendJson(res, 200, {
            defaultFactoryId: kernel.factories.getDefaultId() ?? null,
            factories: kernel.factories.list(),
            ...(discover ? { candidates: kernel.registry.discover() } : {}),
          });
          return;
        }
        if (pathname === "/api/v1/factories/attach" && method === "POST") {
          if (!checkWriteAuth(req, res)) return;
          const { id } = await readJsonBody(req);
          const candidate = kernel.registry.discover().find(c => c.id === id);
          if (!candidate) {
            sendJson(res, 409, { error: "Local candidate is no longer available. Refresh the factory list." });
            return;
          }
          const configPath = path.join(kernel.registry.factoriesDir, candidate.id, "factory.yaml");
          sendJson(res, 201, kernel.factories.register({ id: candidate.id, configPath }));
          return;
        }
        if (pathname === "/api/v1/factories/create" && method === "POST") {
          if (!checkWriteAuth(req, res)) return;
          const body = await readJsonBody(req);
          const created = kernel.factories.create({
            id: String(body.id ?? ""),
            name: typeof body.name === "string" ? body.name : undefined,
            description: typeof body.description === "string" ? body.description : undefined,
            preset: typeof body.preset === "string" ? body.preset : undefined,
            transportMode:
              body.transportMode === "aether-hub" || body.transportMode === "local-only"
                ? (body.transportMode as TransportMode)
                : undefined,
            tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
            setDefault: Boolean(body.setDefault),
            overwrite: Boolean(body.overwrite),
          });
          sendJson(res, 201, created);
          return;
        }
        if (pathname === "/api/v1/factories" && method === "POST") {
          if (!checkWriteAuth(req, res)) return;
          const body = await readJsonBody(req);
          const created = kernel.factories.register({
            id: typeof body.id === "string" ? body.id : undefined,
            configPath: String(body.configPath ?? ""),
            name: typeof body.name === "string" ? body.name : undefined,
            description: typeof body.description === "string" ? body.description : undefined,
            specsDir: typeof body.specsDir === "string" ? body.specsDir : undefined,
            projectsDir: typeof body.projectsDir === "string" ? body.projectsDir : undefined,
            pipelinesDir: typeof body.pipelinesDir === "string" ? body.pipelinesDir : undefined,
            runsDir: typeof body.runsDir === "string" ? body.runsDir : undefined,
            tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
            setDefault: Boolean(body.setDefault),
          });
          sendJson(res, 201, created);
          return;
        }

        // Factory-scoped routes: /api/v1/factories/:id...
        const factoryMatch = pathname.match(/^\/api\/v1\/factories\/([^/]+)(?:\/(.*))?$/);
        if (factoryMatch) {
          const factoryId = decodeURIComponent(factoryMatch[1]!);
          const sub = factoryMatch[2] ?? "";
          if (sub === "traces" || sub.startsWith("traces/")) {
            if (!checkWriteAuth(req, res)) return;
            const sandboxMatch = sub.match(/^traces\/([^/]+)\/sandbox-replay$/);
            if (sandboxMatch && method === "POST") {
              const body = await readJsonBody(req);
              if (!Object.hasOwn(body, "authorized") || typeof body.authorized !== "boolean") {
                sendJson(res, 400, {
                  error: "Explicit { authorized: true } boolean is required; default replay is read-only.",
                });
                return;
              }
              if (body.authorized !== true) {
                sendJson(res, 403, {
                  error: "Unauthorized sandbox replay: explicit { authorized: true } is required; default replay is read-only.",
                });
                return;
              }
              try {
                const filters = Object.fromEntries(url.searchParams);
                if (Object.keys(filters).length !== url.searchParams.size) {
                  throw new Error("Invalid repeated filter");
                }
                for (const k of Object.keys(filters)) {
                  if (k !== "projectId") throw new Error("Invalid trace query parameter");
                }
                const queryProject = filters.projectId !== undefined ? traceIdParam(filters.projectId) : undefined;
                const bodyProject = body.projectId !== undefined ? traceIdParam(body.projectId) : undefined;
                if (queryProject && bodyProject && queryProject !== bodyProject) {
                  throw new Error("Invalid trace scope");
                }
                const projectId = queryProject ?? bodyProject;
                const runId = traceIdParam(decodeURIComponent(sandboxMatch[1]!));
                const handle = await kernel.traces.sandboxReplay(runId, {
                  factoryId: traceIdParam(factoryId),
                  projectId,
                  authorized: true,
                  targetRepo: typeof body.targetRepo === "string" ? body.targetRepo : undefined,
                  baseSha: typeof body.baseSha === "string" ? body.baseSha : undefined,
                  tempRootDir: typeof body.tempRootDir === "string" ? body.tempRootDir : undefined,
                });
                sendJson(res, 200, {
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
                  cleanupNote:
                    "Verify-only sandbox worktree created. Remove via cleanupSandboxReplay or git worktree remove when finished.",
                });
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                if (/unauthorized/i.test(msg)) {
                  sendJson(res, 403, { error: msg });
                } else {
                  const error = traceError(err);
                  sendJson(res, error === "Trace not found" ? 404 : error === "Invalid trace request" ? 400 : 503, { error });
                }
              }
              return;
            }
            if (method !== "GET") return sendJson(res, 405, { error: "Trace is read-only" });
            if (sub === "traces/compare") {
              try {
                const filters = Object.fromEntries(url.searchParams);
                if (Object.keys(filters).length !== url.searchParams.size) {
                  throw new Error("Invalid repeated filter");
                }
                for (const k of Object.keys(filters)) {
                  if (k !== "runA" && k !== "runB" && k !== "projectId") {
                    throw new Error("Invalid trace query parameter");
                  }
                }
                const runA = traceIdParam(filters.runA);
                const runB = traceIdParam(filters.runB);
                const projectId = filters.projectId !== undefined ? traceIdParam(filters.projectId) : undefined;
                sendJson(
                  res,
                  200,
                  kernel.traces.compare(runA, runB, { factoryId: traceIdParam(factoryId), projectId })
                );
              } catch (err) {
                const error = traceError(err);
                sendJson(res, error === "Trace not found" ? 404 : error === "Invalid trace request" ? 400 : 503, { error });
              }
              return;
            }
            const analyticsMatch = sub.match(/^traces\/([^/]+)\/(diagnose|critical-path)$/);
            if (analyticsMatch) {
              try {
                const filters = Object.fromEntries(url.searchParams);
                if (Object.keys(filters).length !== url.searchParams.size) {
                  throw new Error("Invalid repeated filter");
                }
                const action = analyticsMatch[2]!;
                for (const k of Object.keys(filters)) {
                  if (k !== "projectId" && !(action === "critical-path" && k === "topN")) {
                    throw new Error("Invalid trace query parameter");
                  }
                }
                const runId = traceIdParam(decodeURIComponent(analyticsMatch[1]!));
                const projectId = filters.projectId !== undefined ? traceIdParam(filters.projectId) : undefined;
                const scope = { factoryId: traceIdParam(factoryId), projectId };
                if (action === "diagnose") {
                  sendJson(res, 200, kernel.traces.diagnose(runId, scope));
                } else {
                  let topN: number | undefined;
                  if (filters.topN !== undefined) {
                    if (!/^\d+$/.test(filters.topN)) throw new Error("Invalid trace topN");
                    topN = Number(filters.topN);
                    if (!Number.isSafeInteger(topN) || topN < 1) throw new Error("Invalid trace topN");
                  }
                  sendJson(res, 200, kernel.traces.criticalPath(runId, { ...scope, topN }));
                }
              } catch (err) {
                const error = traceError(err);
                sendJson(res, error === "Trace not found" ? 404 : error === "Invalid trace request" ? 400 : 503, { error });
              }
              return;
            }
            const match = sub.match(/^traces(?:\/([^/]+)(?:\/(replay|stream))?)?$/);
            if (!match) return sendJson(res, 404, { error: "Trace not found" });
            try {
              const filters = Object.fromEntries(url.searchParams);
              if (Object.keys(filters).length !== url.searchParams.size) throw new Error("Invalid repeated filter");
              const op = match[2] === "stream" ? "stream" : match[2] === "replay" ? "replay" : match[1] ? "get" : "list";
              const query = traceQuery(op, factoryId, filters);
              if (op === "list") return sendJson(res, 200, { traces: kernel.traces.list(query) });
              const runId = traceIdParam(decodeURIComponent(match[1]!));
              if (op === "stream") {
                const lastId = req.headers["last-event-id"];
                if (Array.isArray(lastId)) throw new Error("Invalid trace cursor");
                return traceStreams.open(runId, query, lastId, res);
              }
              sendJson(res, 200, kernel.traces[op](runId, query));
            } catch (err) {
              const error = traceError(err);
              sendJson(res, error === "Trace not found" ? 404 : error === "Invalid trace request" ? 400 : 503, { error });
            }
            return;
          }
          const decomposeMatch = sub.match(/^delivery\/requirements\/([^/]+)\/decompose$/);
          if (decomposeMatch && method === "POST") {
            if (!checkWriteAuth(req, res)) return;
            const requirementId = decodeURIComponent(decomposeMatch[1]!);
            const body = await readJsonBody(req);
            const queryProject = url.searchParams.get("projectId")?.trim();
            const bodyProject =
              typeof body.projectId === "string" ? body.projectId.trim() : undefined;
            if (queryProject && bodyProject && queryProject !== bodyProject) {
              throw new Error("Invalid delivery scope");
            }
            const projectId = queryProject || bodyProject;
            if (!projectId) {
              throw new Error("Invalid or missing projectId");
            }
            if (body.factoryId !== undefined && body.factoryId !== factoryId) {
              throw new Error("Invalid delivery scope");
            }
            const riskLevel =
              body.riskLevel === "green" || body.riskLevel === "yellow" || body.riskLevel === "red"
                ? (body.riskLevel as RiskLevel)
                : undefined;
            const plan = await kernel.requirements.decompose({
              factoryId,
              projectId,
              requirementId,
              riskLevel,
              tasks: Array.isArray(body.tasks)
                ? (body.tasks as DecomposeTaskInput[])
                : undefined,
              autoEnqueue:
                typeof body.autoEnqueue === "boolean" ? body.autoEnqueue : undefined,
              overwrite: typeof body.overwrite === "boolean" ? body.overwrite : undefined,
            });
            if (enableAutonomy && plan.autoEnqueued) {
              setImmediate(() => {
                void scheduler.tickOnce({ waitForInFlight: false }).catch(() => undefined);
              });
            }
            sendJson(res, 200, plan);
            return;
          }
          if (sub.startsWith("delivery/")) {
            if (method !== "GET" && !checkWriteAuth(req, res)) return;
            const query = (name: string) => {
              const values = url.searchParams.getAll(name);
              if (values.length !== 1 || !values[0]?.trim()) throw new Error("Invalid or missing " + name);
              return values[0];
            };
            const projectId = query("projectId");
            const resource = sub.slice("delivery/".length);
            const item = resource.match(/^(requirements|workflows)\/([^/]+)$/);
            const activate = resource.match(/^workflows\/([^/]+)\/activate$/);
            if (method === "GET") {
              if (resource === "requirements") {
                sendJson(res, 200, { requirements: await kernel.requirements.list(projectId, factoryId) });
              } else if (resource === "workflows") {
                sendJson(res, 200, { workflows: kernel.workflows.list(projectId, factoryId) });
              } else if (resource === "workflows/compare") {
                sendJson(res, 200, kernel.workflows.compare(projectId, query("from"), query("to"), factoryId));
              } else if (resource === "nodes") {
                sendJson(res, 200, { nodes: await kernel.nodes.list(query("runId"), projectId, factoryId) });
              } else if (resource === "approvals") {
                sendJson(res, 200, { approvals: await kernel.approvals.list(projectId, factoryId) });
              } else if (item) {
                const id = decodeURIComponent(item[2]!);
                sendJson(res, 200, item[1] === "requirements"
                  ? await kernel.requirements.get(id, projectId, factoryId)
                  : kernel.workflows.get(projectId, id, factoryId));
              } else {
                sendJson(res, 404, { error: "Delivery route not found" });
              }
              return;
            }
            if (method === "POST") {
              const body = await readJsonBody(req);
              if ((body.factoryId !== undefined && body.factoryId !== factoryId) ||
                  (body.projectId !== undefined && body.projectId !== projectId)) {
                throw new Error("Invalid delivery scope");
              }
              if (resource === "requirements") {
                sendJson(res, 200, kernel.requirements.save({
                  projectId, requirementId: body.requirementId as string, title: body.title as string,
                  acceptance: body.acceptance as string[], specIds: body.specIds as string[] | undefined,
                  requiredRunIds: body.requiredRunIds as string[] | undefined,
                }, factoryId));
              } else if (activate) {
                sendJson(res, 200, kernel.workflows.activate(projectId, decodeURIComponent(activate[1]!), factoryId));
              } else if (resource === "approvals/decide") {
                if (body.factoryId !== factoryId || body.projectId !== projectId || typeof body.runId !== "string") {
                  throw new Error("Invalid approval scope");
                }
                sendJson(res, 200, await kernel.approvals.decide(body as unknown as ApprovalDecision));
              } else {
                sendJson(res, 404, { error: "Delivery route not found" });
              }
              return;
            }
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }


          if (sub === "" && method === "GET") {
            sendJson(res, 200, kernel.factories.get(factoryId));
            return;
          }
          if (sub === "" && method === "DELETE") {
            if (!checkWriteAuth(req, res)) return;
            const removed = kernel.factories.unregister(factoryId);
            sendJson(res, removed ? 200 : 404, { removed, factoryId });
            return;
          }
          if (sub === "default" && method === "POST") {
            if (!checkWriteAuth(req, res)) return;
            sendJson(res, 200, kernel.factories.setDefault(factoryId));
            return;
          }
          if (sub === "config" && method === "GET") {
            sendJson(res, 200, kernel.factories.getConfig(factoryId));
            return;
          }
          if (sub === "projects" && method === "GET") {
            sendJson(res, 200, { factoryId, projects: kernel.projects.list(factoryId) });
            return;
          }
          if (sub === "projects" && method === "POST") {
            if (!checkWriteAuth(req, res)) return;
            const body = await readJsonBody(req);
            const testCmd = typeof body.testCommand === "string" && body.testCommand.trim()
              ? body.testCommand.trim()
              : undefined;
            const created = kernel.projects.upsert(
              {
                id: String(body.id ?? ""),
                name: typeof body.name === "string" ? body.name : undefined,
                description: typeof body.description === "string" ? body.description : undefined,
                repo: String(body.repo ?? ""),
                baseBranch: typeof body.baseBranch === "string" ? body.baseBranch : undefined,
                branchPrefix: typeof body.branchPrefix === "string" ? body.branchPrefix : undefined,
                agentsGuide: typeof body.agentsGuide === "string" ? body.agentsGuide : undefined,
                repositoryUrl: typeof body.repositoryUrl === "string" ? body.repositoryUrl : undefined,
                defaultPipeline:
                  typeof body.defaultPipeline === "string" ? body.defaultPipeline : undefined,
                riskLevel:
                  body.riskLevel === "green" || body.riskLevel === "yellow" || body.riskLevel === "red"
                    ? (body.riskLevel as RiskLevel)
                    : undefined,
                allowedPaths: Array.isArray(body.allowedPaths)
                  ? body.allowedPaths.map(String)
                  : undefined,
                forbiddenPaths: Array.isArray(body.forbiddenPaths)
                  ? body.forbiddenPaths.map(String)
                  : undefined,
                deterministicChecks: testCmd
                  ? [{ name: "tests", command: testCmd, timeoutSec: 120 }]
                  : undefined,
                tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
              },
              factoryId
            );
            sendJson(res, 201, created);
            return;
          }
          const projectPromoteMatch = sub.match(/^projects\/([^/]+)\/promote$/);
          if (projectPromoteMatch && method === "POST") {
            if (!checkWriteAuth(req, res)) return;
            const projectId = decodeURIComponent(projectPromoteMatch[1]!);
            sendJson(res, 200, kernel.projects.promote(projectId, factoryId));
            return;
          }
          const projectItemMatch = sub.match(/^projects\/([^/]+)$/);
          if (projectItemMatch) {
            const projectId = decodeURIComponent(projectItemMatch[1]!);
            if (method === "GET") {
              sendJson(res, 200, kernel.projects.get(projectId, factoryId));
              return;
            }
            if (method === "DELETE") {
              if (!checkWriteAuth(req, res)) return;
              const removed = kernel.projects.remove(projectId, factoryId);
              sendJson(res, removed ? 200 : 404, { removed, projectId });
              return;
            }
          }
          if (sub === "pipelines" && method === "GET") {
            sendJson(res, 200, { factoryId, pipelines: kernel.pipelines.list(factoryId) });
            return;
          }
          const pipelineItemMatch = sub.match(/^pipelines\/([^/]+)$/);
          if (pipelineItemMatch && method === "GET") {
            const pipelineId = decodeURIComponent(pipelineItemMatch[1]!);
            sendJson(res, 200, kernel.pipelines.get(pipelineId, factoryId));
            return;
          }
          if (sub === "specs" && method === "GET") {
            sendJson(res, 200, { factoryId, specs: kernel.factories.listSpecs(factoryId) });
            return;
          }
          if (sub === "specs" && method === "POST") {
            if (!checkWriteAuth(req, res)) return;
            const body = await readJsonBody(req);
            const effortRaw =
              typeof body.reasoningEffort === "string" &&
              VALID_REASONING_EFFORTS.includes(body.reasoningEffort as ReasoningEffort)
                ? (body.reasoningEffort as ReasoningEffort)
                : undefined;
            const created = kernel.factories.createSpec(factoryId, {
              id: String(body.id ?? ""),
              title: typeof body.title === "string" ? body.title : undefined,
              execution: body.execution as WorkOrder["execution"],
              executionNodes: body.executionNodes as ExecutionNode[] | undefined,
              visualAcceptance: body.visualAcceptance as import("../delivery/visual.js").VisualOrder | undefined,
              requirementId: typeof body.requirementId === "string" ? body.requirementId : undefined,
              project: typeof body.project === "string" ? body.project : undefined,
              pipeline: typeof body.pipeline === "string" ? body.pipeline : undefined,
              reasoningEffort: effortRaw,
              repo: typeof body.repo === "string" ? body.repo : undefined,
              riskLevel:
                body.riskLevel === "green" || body.riskLevel === "yellow" || body.riskLevel === "red"
                  ? (body.riskLevel as RiskLevel)
                  : undefined,
              goal: typeof body.goal === "string" ? body.goal : undefined,
              requirements: Array.isArray(body.requirements)
                ? body.requirements.map(String)
                : undefined,
              nonGoals: Array.isArray(body.nonGoals) ? body.nonGoals.map(String) : undefined,
              allowedPaths: Array.isArray(body.allowedPaths)
                ? body.allowedPaths.map(String)
                : undefined,
              forbiddenPaths: Array.isArray(body.forbiddenPaths)
                ? body.forbiddenPaths.map(String)
                : undefined,
              testCommand: typeof body.testCommand === "string" ? body.testCommand : undefined,
              overwrite: Boolean(body.overwrite),
            });
            sendJson(res, 201, created);
            return;
          }
          if (sub === "agents" && method === "GET") {
            const probe = url.searchParams.get("probe") === "1";
            sendJson(res, 200, await kernel.factories.discoverAgents(factoryId, { probeRemote: probe }));
            return;
          }
          if (sub === "doctor" && method === "GET") {
            const live = url.searchParams.get("live") === "1";
            sendJson(res, 200, await kernel.factories.doctor(factoryId, { live }));
            return;
          }
          const roleCompileMatch = sub.match(/^roles\/([^/]+)\/compile$/);
          if (roleCompileMatch && method === "POST") {
            if (!checkWriteAuth(req, res)) return;
            const roleName = decodeURIComponent(roleCompileMatch[1]!);
            const body = await readJsonBody(req);
            const effortRaw =
              typeof body.reasoningEffort === "string" &&
              VALID_REASONING_EFFORTS.includes(body.reasoningEffort as ReasoningEffort)
                ? (body.reasoningEffort as ReasoningEffort)
                : undefined;
            const compiled = kernel.factories.compileRole(factoryId, roleName, {
              target: typeof body.target === "string" ? body.target : undefined,
              stage: typeof body.stage === "string" ? (body.stage as CompiledStage) : undefined,
              model: typeof body.model === "string" ? body.model : undefined,
              reasoningEffort: effortRaw,
            });
            sendJson(res, 200, compiled);
            return;
          }
          if (sub === "decision-units" && method === "GET") {
            sendJson(res, 200, {
              factoryId,
              decisionUnits: kernel.decisions.listUnits(factoryId),
              decisionGates: kernel.decisions.listGates(factoryId),
            });
            return;
          }
          if (sub === "decide" && method === "POST") {
            if (!checkWriteAuth(req, res)) return;
            const body = await readJsonBody(req);
            const result = await kernel.decisions.evaluate({
              factoryId,
              projectId: typeof body.projectId === "string" ? body.projectId : undefined,
              pipelineId: typeof body.pipelineId === "string" ? body.pipelineId : undefined,
              roleId: typeof body.roleId === "string" ? body.roleId : undefined,
              gateId: typeof body.gateId === "string" ? body.gateId : undefined,
              gate:
                body.gate && typeof body.gate === "object" && !Array.isArray(body.gate)
                  ? (body.gate as DecisionGateConfig)
                  : undefined,
              state: typeof body.state === "string" ? body.state : undefined,
              items: Array.isArray(body.items) ? (body.items as never) : undefined,
            });
            sendJson(res, 200, result);
            return;
          }
          if (sub === "workspaces" && method === "GET") {
            const projectId = url.searchParams.get("projectId") || undefined;
            const roleId = url.searchParams.get("roleId") || undefined;
            const status = (url.searchParams.get("status") || undefined) as WorkspaceStatus | undefined;
            sendJson(res, 200, {
              factoryId,
              workspaces: kernel.workspaces.list({ factoryId, projectId, roleId, status }),
            });
            return;
          }
          if (sub === "workspaces/prune" && method === "POST") {
            if (!checkWriteAuth(req, res)) return;
            const body = await readJsonBody(req);
            const result = kernel.workspaces.prune({
              factoryId,
              workspaceIds: Array.isArray(body.workspaceIds) ? body.workspaceIds.map(String) : undefined,
              projectId: typeof body.projectId === "string" ? body.projectId : undefined,
              roleId: typeof body.roleId === "string" ? body.roleId : undefined,
              includeActive: Boolean(body.includeActive),
              deleteBranch: Boolean(body.deleteBranch),
            });
            sendJson(res, 200, result);
            return;
          }
          if (sub === "artifacts" && method === "GET") {
            const runId = url.searchParams.get("runId") || undefined;
            const projectId = url.searchParams.get("projectId") || undefined;
            const roleId = url.searchParams.get("roleId") || undefined;
            const kind = (url.searchParams.get("kind") || undefined) as SideEffectKind | undefined;
            const limit = url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : undefined;
            sendJson(res, 200, {
              factoryId,
              artifacts: kernel.artifacts.list({ factoryId, runId, projectId, roleId, kind, limit }),
            });
            return;
          }
          if ((sub === "sessions" || sub === "verify-revision") && method === "POST") {
            if (!checkWriteAuth(req, res)) return;
            const body = await readJsonBody(req);
            const effortRaw =
              typeof body.reasoningEffort === "string" &&
              VALID_REASONING_EFFORTS.includes(body.reasoningEffort as ReasoningEffort)
                ? (body.reasoningEffort as ReasoningEffort)
                : undefined;
            const common = {
              factoryId,
              previousRunId: body.previousRunId === undefined ? undefined : traceIdParam(body.previousRunId),
              specPath: String(body.specPath ?? ""),
              reasoningEffort: effortRaw, wait: Boolean(body.wait ?? false),
            };
            if (sub === "sessions" && ((body.mode !== undefined && body.mode !== "run" && body.mode !== "plan") ||
                "baseSha" in body || "headSha" in body || "revision" in body)) {
              throw new Error("Use the dedicated verify-revision endpoint");
            }
            if (sub === "verify-revision" && ("approve" in body || "mode" in body)) throw new Error("Separate admission required");
            const result = sub === "verify-revision"
              ? await kernel.sessions.verifyRevision({ ...common, ...revisionRequest(body) })
              : await kernel.sessions.start({ ...common, mode: body.mode === "plan" ? "plan" : "run", approve: body.approve === true });
            sendJson(res, result.status === "running" ? 202 : 200, result);
            return;
          }

          // Parallel DAG Planning, Execution, Integration & Selective Rollback (v0.8)
          if (sub === "parallel/plans" && method === "GET") {
            const projectId = url.searchParams.get("projectId") || undefined;
            sendJson(res, 200, {
              factoryId,
              plans: kernel.parallel.list(factoryId, projectId),
            });
            return;
          }
          if (sub === "parallel/plans" && method === "POST") {
            if (!checkWriteAuth(req, res)) return;
            const body = await readJsonBody(req);
            const nodes = Array.isArray(body.nodes)
              ? (body.nodes as ParallelTaskInput[])
              : Array.isArray(body.tasks)
                ? (body.tasks as ParallelTaskInput[])
                : [];
            const created = await kernel.parallel.plan({
              factoryId,
              planId: typeof body.planId === "string" ? body.planId : undefined,
              projectId: String(body.projectId ?? ""),
              requirementId: String(body.requirementId ?? ""),
              repoPath: typeof body.repoPath === "string" ? body.repoPath : undefined,
              baseSha: typeof body.baseSha === "string" ? body.baseSha : undefined,
              integrationBranch:
                typeof body.integrationBranch === "string" ? body.integrationBranch : undefined,
              failurePolicy:
                body.failurePolicy === "fail_fast" || body.failurePolicy === "isolate"
                  ? (body.failurePolicy as ParallelFailurePolicy)
                  : undefined,
              overlapPolicy:
                body.overlapPolicy === "shared_lock" || body.overlapPolicy === "auto_serialize"
                  ? (body.overlapPolicy as ScopeOverlapPolicy)
                  : undefined,
              nodes,
            });
            sendJson(res, 201, created);
            return;
          }
          const parallelPlanMatch = sub.match(/^parallel\/plans\/([^/]+)$/);
          if (parallelPlanMatch && method === "GET") {
            const planId = decodeURIComponent(parallelPlanMatch[1]!);
            sendJson(res, 200, kernel.parallel.get(planId, factoryId));
            return;
          }
          const parallelActionMatch = sub.match(/^parallel\/plans\/([^/]+)\/(run|integrate|rollback)$/);
          if (parallelActionMatch && method === "POST") {
            if (!checkWriteAuth(req, res)) return;
            const planId = decodeURIComponent(parallelActionMatch[1]!);
            const action = parallelActionMatch[2]!;
            const body = await readJsonBody(req);
            if (action === "run") {
              const opts = {
                maxConcurrency:
                  typeof body.maxConcurrency === "number" ? body.maxConcurrency : undefined,
                approve: typeof body.approve === "boolean" ? body.approve : undefined,
                retryFailedOrRolledBack:
                  typeof body.retryFailedOrRolledBack === "boolean"
                    ? body.retryFailedOrRolledBack
                    : undefined,
                autoIntegrate:
                  typeof body.autoIntegrate === "boolean" ? body.autoIntegrate : undefined,
              };
              const resRun =
                body.stepOnly === true
                  ? await kernel.parallel.step(planId, factoryId, opts)
                  : await kernel.parallel.run(planId, factoryId, opts);
              sendJson(res, 200, resRun);
              return;
            }
            if (action === "integrate") {
              try {
                const receipt = await kernel.parallel.integrate(planId, factoryId, {
                  integrationRootDir:
                    typeof body.integrationRootDir === "string"
                      ? body.integrationRootDir
                      : undefined,
                  branchPrefix:
                    typeof body.branchPrefix === "string" ? body.branchPrefix : undefined,
                  prepareFresh:
                    typeof body.prepareFresh === "boolean" ? body.prepareFresh : undefined,
                  forbiddenPaths: Array.isArray(body.forbiddenPaths)
                    ? body.forbiddenPaths.map(String)
                    : undefined,
                  highRiskPaths: Array.isArray(body.highRiskPaths)
                    ? body.highRiskPaths.map(String)
                    : undefined,
                  mechanicalFileThreshold:
                    typeof body.mechanicalFileThreshold === "number"
                      ? body.mechanicalFileThreshold
                      : undefined,
                  deterministicChecks: Array.isArray(body.deterministicChecks)
                    ? (body.deterministicChecks as DeterministicCheck[])
                    : undefined,
                });
                sendJson(res, 200, receipt);
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                if (/escalate_human|unresolved/i.test(msg)) {
                  sendJson(res, 409, { error: msg });
                  return;
                }
                throw err;
              }
              return;
            }
            if (action === "rollback") {
              const failedTaskId =
                typeof body.failedTaskId === "string" ? body.failedTaskId.trim() : "";
              if (!failedTaskId) {
                sendJson(res, 400, { error: "Missing failedTaskId" });
                return;
              }
              const rb = await kernel.parallel.rollback(planId, failedTaskId, factoryId, {
                preserveWorktrees:
                  typeof body.preserveWorktrees === "boolean" ? body.preserveWorktrees : true,
                forbiddenPaths: Array.isArray(body.forbiddenPaths)
                  ? body.forbiddenPaths.map(String)
                  : undefined,
                highRiskPaths: Array.isArray(body.highRiskPaths)
                  ? body.highRiskPaths.map(String)
                  : undefined,
              });
              sendJson(res, 200, rb);
              return;
            }
          }
        }

        // 5-Scope persistence API: GET/PUT /api/v1/scopes/:scope
        const scopeMatch = pathname.match(/^\/api\/v1\/scopes\/(global|factory|project|pipeline|role)$/);
        if (scopeMatch) {
          const scope = scopeMatch[1] as PersistenceScope;
          const factoryId = url.searchParams.get("factoryId") || undefined;
          const id = url.searchParams.get("id") || undefined;
          if (method === "GET") {
            sendJson(res, 200, kernel.scopes.get(scope, { factoryId, id }));
            return;
          }
          if (method === "PUT") {
            if (!checkWriteAuth(req, res)) return;
            const body = await readJsonBody(req);
            const fId = typeof body.factoryId === "string" ? body.factoryId : factoryId;
            const eId = typeof body.id === "string" ? body.id : id;
            let snap = kernel.scopes.get(scope, { factoryId: fId, id: eId });
            if (typeof body.memory === "string") {
              snap = kernel.scopes.updateMemory(scope, body.memory, {
                factoryId: fId,
                id: eId,
                append: Boolean(body.append),
              });
            }
            if (body.context && typeof body.context === "object" && !Array.isArray(body.context)) {
              snap = kernel.scopes.updateContext(scope, body.context as Record<string, unknown>, {
                factoryId: fId,
                id: eId,
                merge: body.merge !== false,
              });
            }
            sendJson(res, 200, snap);
            return;
          }
        }

        // Layered ADR decision preference store: GET/POST /api/v1/adrs
        if (pathname === "/api/v1/adrs" && method === "GET") {
          const factoryId = url.searchParams.get("factoryId") || undefined;
          const projectId = url.searchParams.get("projectId") || undefined;
          const scopeParam = url.searchParams.get("scope") as AdrScope | null;
          const queryText = url.searchParams.get("query") || undefined;
          const includeInactive = url.searchParams.get("all") !== "0";
          sendJson(res, 200, {
            adrs: kernel.adrs.list({
              factoryId,
              projectId,
              scopes: scopeParam ? [scopeParam] : undefined,
              queryText,
              includeInactive,
            }),
          });
          return;
        }
        if (pathname === "/api/v1/adrs" && method === "POST") {
          if (!checkWriteAuth(req, res)) return;
          const body = await readJsonBody(req);
          const rec = kernel.adrs.record({
            scope: (typeof body.scope === "string" ? body.scope : "factory") as AdrScope,
            factoryId: typeof body.factoryId === "string" ? body.factoryId : undefined,
            projectId: typeof body.projectId === "string" ? body.projectId : undefined,
            title: String(body.title ?? ""),
            category: typeof body.category === "string" ? body.category : undefined,
            trigger: String(body.trigger ?? ""),
            decision: String(body.decision ?? ""),
            rationale: typeof body.rationale === "string" ? body.rationale : undefined,
            autonomyRule: (typeof body.autonomyRule === "string"
              ? body.autonomyRule
              : "ask_human") as AdrAutonomyRule,
            supersedesId: typeof body.supersedesId === "string" ? body.supersedesId : undefined,
            source: "manual_api",
          });
          sendJson(res, 201, rec);
          return;
        }
        const adrSupersedeMatch = pathname.match(/^\/api\/v1\/adrs\/([^/]+)\/supersede$/);
        if (adrSupersedeMatch && method === "POST") {
          if (!checkWriteAuth(req, res)) return;
          const adrId = decodeURIComponent(adrSupersedeMatch[1]!);
          const body = await readJsonBody(req);
          const updated = kernel.adrs.supersede(adrId, {
            scope: (typeof body.scope === "string" ? body.scope : "factory") as AdrScope,
            factoryId: typeof body.factoryId === "string" ? body.factoryId : undefined,
            projectId: typeof body.projectId === "string" ? body.projectId : undefined,
            supersededBy: typeof body.supersededBy === "string" ? body.supersededBy : null,
          });
          sendJson(res, updated ? 200 : 404, { updated: Boolean(updated), adr: updated });
          return;
        }

        // Optimization & Self-Learning Center (v0.9)
        if (pathname === "/api/v1/optimization/readiness" && method === "GET") {
          const factoryId = url.searchParams.get("factoryId") || undefined;
          const projectId = url.searchParams.get("projectId") || undefined;
          const limitRaw = url.searchParams.get("limit");
          const minSamplesRaw = url.searchParams.get("minSamplesPerBucket");
          const minTotalRaw = url.searchParams.get("minTotalValidSamples");
          const minCovRaw = url.searchParams.get("minCoverageRate");
          sendJson(
            res,
            200,
            kernel.optimization.readiness({
              factoryId,
              projectId,
              limit: limitRaw ? Number(limitRaw) : undefined,
              minSamplesPerBucket: minSamplesRaw ? Number(minSamplesRaw) : undefined,
              minTotalValidSamples: minTotalRaw ? Number(minTotalRaw) : undefined,
              minCoverageRate: minCovRaw ? Number(minCovRaw) : undefined,
            })
          );
          return;
        }
        if (pathname === "/api/v1/optimization/profiles" && method === "GET") {
          const factoryId = url.searchParams.get("factoryId") || undefined;
          const projectId = url.searchParams.get("projectId") || undefined;
          const limitRaw = url.searchParams.get("limit");
          sendJson(
            res,
            200,
            kernel.optimization.getProfiles({
              factoryId,
              projectId,
              limit: limitRaw ? Number(limitRaw) : undefined,
              excludeSynthetic: url.searchParams.get("excludeSynthetic") === "1",
              excludeIncomplete: url.searchParams.get("excludeIncomplete") === "1",
            })
          );
          return;
        }
        if (pathname === "/api/v1/optimization/profiles/refresh" && method === "POST") {
          if (!checkWriteAuth(req, res)) return;
          const body = await readJsonBody(req);
          const snap = kernel.optimization.profiles({
            factoryId: typeof body.factoryId === "string" ? body.factoryId : undefined,
            projectId: typeof body.projectId === "string" ? body.projectId : undefined,
            limit: typeof body.limit === "number" ? body.limit : undefined,
            excludeSynthetic: typeof body.excludeSynthetic === "boolean" ? body.excludeSynthetic : undefined,
            excludeIncomplete: typeof body.excludeIncomplete === "boolean" ? body.excludeIncomplete : undefined,
            persist: true,
          });
          sendJson(res, 200, snap);
          return;
        }
        if (pathname === "/api/v1/optimization/policies" && method === "GET") {
          const storeState = kernel.optimization.policyState();
          sendJson(res, 200, {
            activePolicyId: storeState.activePolicyId,
            updatedAt: storeState.updatedAt,
            policies: kernel.optimization.policies(),
          });
          return;
        }
        if (pathname === "/api/v1/optimization/policies" && method === "POST") {
          if (!checkWriteAuth(req, res)) return;
          const body = await readJsonBody(req);
          const policy = (body.policy ?? body) as OptimizationPolicy;
          const rec = kernel.optimization.registerPolicy(policy);
          sendJson(res, 201, rec);
          return;
        }
        const optPolicyEvalMatch = pathname.match(/^\/api\/v1\/optimization\/policies\/([^/]+)\/evaluate$/);
        if (optPolicyEvalMatch && method === "POST") {
          if (!checkWriteAuth(req, res)) return;
          const policyId = decodeURIComponent(optPolicyEvalMatch[1]!);
          const body = await readJsonBody(req);
          const report = await kernel.optimization.evaluatePolicy({
            policyId,
            candidatePolicy:
              body.candidatePolicy && typeof body.candidatePolicy === "object"
                ? (body.candidatePolicy as OptimizationPolicy)
                : undefined,
            baselinePolicy:
              body.baselinePolicy && typeof body.baselinePolicy === "object"
                ? (body.baselinePolicy as OptimizationPolicy)
                : undefined,
            factoryId: typeof body.factoryId === "string" ? body.factoryId : undefined,
            projectId: typeof body.projectId === "string" ? body.projectId : undefined,
            limit: typeof body.limit === "number" ? body.limit : undefined,
          });
          sendJson(res, 200, report);
          return;
        }
        const optPolicyModeMatch = pathname.match(/^\/api\/v1\/optimization\/policies\/([^/]+)\/mode$/);
        if (optPolicyModeMatch && method === "POST") {
          if (!checkWriteAuth(req, res)) return;
          const policyId = decodeURIComponent(optPolicyModeMatch[1]!);
          const body = await readJsonBody(req);
          const mode = body.mode;
          if (mode !== "disabled" && mode !== "shadow" && mode !== "active" && mode !== "rolled_back") {
            sendJson(res, 400, {
              error: "Invalid policy mode. Expected 'disabled' | 'shadow' | 'active' | 'rolled_back'.",
            });
            return;
          }
          const updated = kernel.optimization.setPolicyMode(policyId, mode as PolicyLifecycleMode, {
            confirm: body.confirm === true,
            factoryId: typeof body.factoryId === "string" ? body.factoryId : undefined,
            projectId: typeof body.projectId === "string" ? body.projectId : undefined,
            policy:
              body.policy && typeof body.policy === "object"
                ? (body.policy as OptimizationPolicy)
                : undefined,
          });
          sendJson(res, 200, updated);
          return;
        }
        const optPolicyRollbackMatch = pathname.match(/^\/api\/v1\/optimization\/policies\/([^/]+)\/rollback$/);
        if (optPolicyRollbackMatch && method === "POST") {
          if (!checkWriteAuth(req, res)) return;
          const policyId = decodeURIComponent(optPolicyRollbackMatch[1]!);
          await readJsonBody(req);
          const updated = kernel.optimization.rollbackPolicy(policyId);
          sendJson(res, 200, updated);
          return;
        }
        if (pathname === "/api/v1/optimization/experiences" && method === "GET") {
          const status = (url.searchParams.get("status") || undefined) as ExperienceStatus | undefined;
          const kind = (url.searchParams.get("kind") || undefined) as ExperienceKind | undefined;
          const factoryId = url.searchParams.get("factoryId") || undefined;
          const projectId = url.searchParams.get("projectId") || undefined;
          const roleId = url.searchParams.get("roleId") || undefined;
          const experiences = kernel.optimization.experiences({
            status,
            kind,
            factoryId,
            projectId,
            roleId,
          });
          sendJson(res, 200, { count: experiences.length, experiences });
          return;
        }
        if (pathname === "/api/v1/optimization/experiences/extract" && method === "POST") {
          if (!checkWriteAuth(req, res)) return;
          const body = await readJsonBody(req);
          const added = kernel.optimization.extractExperiences({
            factoryId: typeof body.factoryId === "string" ? body.factoryId : undefined,
            projectId: typeof body.projectId === "string" ? body.projectId : undefined,
            limit: typeof body.limit === "number" ? body.limit : undefined,
            minSuccessRepeats:
              typeof body.minSuccessRepeats === "number" ? body.minSuccessRepeats : undefined,
          });
          sendJson(res, 200, {
            count: added.length,
            added,
            total: kernel.optimization.experiences().length,
          });
          return;
        }
        const optExpActionMatch = pathname.match(
          /^\/api\/v1\/optimization\/experiences\/([^/]+)\/(approve|reject|rollback)$/
        );
        if (optExpActionMatch && method === "POST") {
          if (!checkWriteAuth(req, res)) return;
          const expId = decodeURIComponent(optExpActionMatch[1]!);
          const action = optExpActionMatch[2]!;
          const body = await readJsonBody(req);
          if (action === "approve") {
            const approved = kernel.optimization.approveExperience(expId, {
              targetType:
                body.targetType === "memory" || body.targetType === "adr"
                  ? (body.targetType as ExperienceTargetType)
                  : undefined,
              scope:
                typeof body.scope === "string" ? (body.scope as PersistenceScope) : undefined,
              scopeId: typeof body.scopeId === "string" ? body.scopeId : undefined,
              adrTitle: typeof body.adrTitle === "string" ? body.adrTitle : undefined,
              category: typeof body.category === "string" ? body.category : undefined,
              autonomyRule:
                typeof body.autonomyRule === "string"
                  ? (body.autonomyRule as AdrAutonomyRule)
                  : undefined,
              factoryId: typeof body.factoryId === "string" ? body.factoryId : undefined,
              projectId: typeof body.projectId === "string" ? body.projectId : undefined,
            });
            sendJson(res, 200, approved);
            return;
          }
          if (action === "reject") {
            const rejected = kernel.optimization.rejectExperience(
              expId,
              typeof body.reason === "string" ? body.reason : undefined
            );
            sendJson(res, 200, rejected);
            return;
          }
          const rolledBack = kernel.optimization.rollbackExperience(expId);
          sendJson(res, 200, rolledBack);
          return;
        }
        if (pathname === "/api/v1/optimization/calibration" && method === "GET") {
          const factoryId = url.searchParams.get("factoryId") || undefined;
          const projectId = url.searchParams.get("projectId") || undefined;
          const limitRaw = url.searchParams.get("limit");
          const minConfRaw = url.searchParams.get("currentMinConfidence");
          const report = await kernel.optimization.calibrate({
            factoryId,
            projectId,
            limit: limitRaw ? Number(limitRaw) : undefined,
            currentMinConfidence: minConfRaw ? Number(minConfRaw) : undefined,
          });
          sendJson(res, 200, report);
          return;
        }
        if (pathname === "/api/v1/optimization/workflow-advice" && method === "GET") {
          const factoryId = url.searchParams.get("factoryId") || undefined;
          const projectId = url.searchParams.get("projectId") || undefined;
          const pipelineId = url.searchParams.get("pipelineId") || undefined;
          const bottleneckRaw = url.searchParams.get("bottleneckShareThreshold");
          const reworkRaw = url.searchParams.get("reworkAttemptThreshold");
          const topNRaw = url.searchParams.get("topN");
          const report = await kernel.optimization.workflowAdvice({
            factoryId,
            projectId,
            pipelineId,
            bottleneckShareThreshold: bottleneckRaw ? Number(bottleneckRaw) : undefined,
            reworkAttemptThreshold: reworkRaw ? Number(reworkRaw) : undefined,
            topN: topNRaw ? Number(topNRaw) : undefined,
          });
          sendJson(res, 200, report);
          return;
        }

        // Sessions collection
        if (pathname === "/api/v1/sessions" && method === "GET") {
          const factoryId = url.searchParams.get("factoryId") || undefined;
          const projectId = url.searchParams.get("projectId") || undefined;
          const status = (url.searchParams.get("status") || undefined) as RunStatus | undefined;
          const limitRaw = url.searchParams.get("limit");
          const limit = limitRaw ? Number(limitRaw) : undefined;
          sendJson(res, 200, {
            sessions: kernel.sessions.list({ factoryId, projectId, status, limit }),
          });
          return;
        }

        // Session-scoped routes: /api/v1/sessions/:sid...
        const sessionMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)(?:\/(.*))?$/);
        if (sessionMatch) {
          const sessionId = decodeURIComponent(sessionMatch[1]!);
          const sub = sessionMatch[2] ?? "";
          function sessionFactory(value: unknown): string | undefined {
            if (value === undefined) return undefined;
            if (typeof value !== "string" || !value.trim()) throw new Error("Invalid factory id");
            return value;
          }

          if (sub === "" && method === "GET") {
            sendJson(res, 200, await kernel.sessions.get(sessionId, sessionFactory(url.searchParams.get("factoryId") ?? undefined)));
            return;
          }
          if (sub === "events" && method === "GET") {
            const afterSeq = Number(url.searchParams.get("afterSeq") ?? "0") || 0;
            sendJson(res, 200, {
              sessionId,
              events: kernel.sessions.getEvents(sessionId, { afterSeq }),
            });
            return;
          }
          if (sub === "stream" && method === "GET") {
            // SSE fallback stream for a single session
            const afterSeq = Number(url.searchParams.get("afterSeq") ?? "0") || 0;
            res.writeHead(200, {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache",
              Connection: "keep-alive",
            });
            const existing = kernel.sessions.getEvents(sessionId, { afterSeq });
            for (const evt of existing) {
              res.write(`id: ${evt.seq}\nevent: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`);
            }
            const unsub = kernel.events.subscribe({ sessionId }, (evt) => {
              res.write(`id: ${evt.seq}\nevent: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`);
            });
            req.on("close", () => {
              unsub();
            });
            return;
          }
          const logMatch = sub.match(/^logs\/(.+)$/);
          if (logMatch && method === "GET") {
            const logName = decodeURIComponent(logMatch[1]!);
            const content = kernel.sessions.readLog(sessionId, logName);
            sendJson(res, 200, { sessionId, name: logName, content });
            return;
          }
          if (sub === "reconcile" && method === "POST") {
            if (!checkWriteAuth(req, res)) return;
            const body = await readJsonBody(req);
            const factoryId = sessionFactory(body.factoryId);
            if (!factoryId || (body.dryRun !== undefined && typeof body.dryRun !== "boolean")) {
              throw new Error("Explicit factory and valid recovery operation required");
            }
            sendJson(res, 200, await kernel.recovery.reconcileRun(sessionId, factoryId, {
              dryRun: body.dryRun !== false, expectedSnapshot: typeof body.expectedSnapshot === "string" ? body.expectedSnapshot : undefined,
            }));
            return;
          }
          if (sub === "resume" && method === "POST") {
            if (!checkWriteAuth(req, res)) return;
            const body = await readJsonBody(req);
            const effortRaw =
              typeof body.reasoningEffort === "string" &&
              VALID_REASONING_EFFORTS.includes(body.reasoningEffort as ReasoningEffort)
                ? (body.reasoningEffort as ReasoningEffort)
                : undefined;
            const result = await kernel.sessions.resume(sessionId, {
              factoryId: sessionFactory(body.factoryId),
              approvalId: typeof body.approvalId === "string" ? body.approvalId : undefined,
              grantRef: typeof body.grantRef === "string" ? body.grantRef : undefined,
              approve: body.approve === true,
              continuePlan: body.continuePlan === true,
              comparedRunId: typeof body.comparedRunId === "string" ? body.comparedRunId : undefined,
              expectedReceiptDigest: typeof body.expectedReceiptDigest === "string" ? body.expectedReceiptDigest : undefined,
              reasoningEffort: effortRaw,
              wait: Boolean(body.wait ?? false),
            });
            sendJson(res, result.status === "running" ? 202 : 200, result);
            return;
          }
          if (sub === "approve" && method === "POST") {
            if (!checkWriteAuth(req, res)) return;
            const body = await readJsonBody(req);
            const decision = body.decision;
            if (decision !== "approve" && decision !== "reject") {
              sendJson(res, 400, { error: "Explicit decision required" });
              return;
            }
            const result = await kernel.sessions.approve(sessionId, {
              factoryId: sessionFactory(body.factoryId),
              approvalId: typeof body.approvalId === "string" ? body.approvalId : undefined,
              grantRef: typeof body.grantRef === "string" ? body.grantRef : undefined,
              decision,
              expectedReceiptDigest: typeof body.expectedReceiptDigest === "string" ? body.expectedReceiptDigest : undefined,
              comment: typeof body.comment === "string" ? body.comment : undefined,
              wait: Boolean(body.wait ?? false),
            });
            sendJson(res, result.status === "running" ? 202 : 200, result);
            return;
          }
          if (sub === "cancel" && method === "POST") {
            if (!checkWriteAuth(req, res)) return;
            const body = await readJsonBody(req);
            sendJson(res, 200, await kernel.sessions.cancel(sessionId, sessionFactory(body.factoryId)));
            return;
          }
          if (sub === "clean" && method === "POST") {
            if (!checkWriteAuth(req, res)) return;
            const body = await readJsonBody(req);
            sendJson(
              res,
              200,
              await kernel.sessions.clean(sessionId, { deleteBranch: Boolean(body.deleteBranch) })
            );
            return;
          }
        }

        sendJson(res, 404, { error: `API route not found: ${method} ${pathname}` });
        return;
      }

      if (pathname === "/trace-project.js" && method === "GET") {
        const script = fs.readFileSync(new URL("../trace/project.js", import.meta.url));
        res.writeHead(200, { "Content-Type": MIME_TYPES[".js"]!, "Cache-Control": "no-store" });
        res.end(script);
        return;
      }

      // Static Web Control Panel hosting
      if (method === "GET") {
        serveWebStatic(pathname, res);
        return;
      }

      sendJson(res, 405, { error: `Method not allowed: ${method}` });
    } catch (err) {
      if (err instanceof OptimizationGateError) {
        sendJson(res, err.statusCode, { error: err.message });
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const status = /not found|not registered/i.test(msg) ? 404 :
        /invalid|missing|recovery preflight snapshot|required.*factory|explicit.*confirm|full Git commit|dedicated verify-revision|revision rerun|separate admission|wrong revision|verification requires|pipeline version/i.test(msg) ? 400 :
        /stale recovery|unconfirmed recovery|already in use|stale or unverified delivery|cold-start|readiness gate|cannot be approved|cannot be rejected|cannot be rolled back|superseded|compare newer run|stale comparison|plan preview/i.test(msg) ? 409 :
        pathname.includes("/delivery/") && /expired|stale|expected|workflow|locked/i.test(msg) ? 409 : 500;
      sendJson(res, status, { error: msg });
    }
  }

  function serveWebStatic(pathname: string, res: http.ServerResponse): void {
    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const resolved = path.resolve(webDir, rel);
    if (!resolved.startsWith(webDir + path.sep) && resolved !== path.join(webDir, "index.html")) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }

    const ext = path.extname(resolved).toLowerCase();
    const mime = MIME_TYPES[ext] ?? "application/octet-stream";

    if (rel === "index.html") {
      // Inject same-origin daemon token into index.html meta tag for seamless local control panel actions
      let html = fs.readFileSync(resolved, "utf8");
      const metaTag = `<meta name="sf-daemon-token" content="${token}">`;
      html = html.includes("</head>") ? html.replace("</head>", `  ${metaTag}\n</head>`) : `${metaTag}\n${html}`;
      res.writeHead(200, {
        "Content-Type": mime,
        "Cache-Control": "no-store",
      });
      res.end(html);
      return;
    }

    res.writeHead(200, { "Content-Type": mime, "Cache-Control": "no-store" });
    fs.createReadStream(resolved).pipe(res);
  }

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(requestedPort, host, () => {
        server.removeListener("error", reject);
        const addr = server.address();
        if (addr && typeof addr === "object") {
          actualPort = addr.port;
        }
        resolve();
      });
    });
  } catch (err) {
    lockHandle?.release();
    throw err;
  }

  const urlStr = `http://${host}:${actualPort}`;
  const wsUrlStr = `ws://${host}:${actualPort}/api/v1/ws`;
  let descriptorPath: string | null = null;

  if (writeDescriptor) {
    fs.mkdirSync(kernel.homeDir, { recursive: true });
    descriptorPath = path.join(kernel.homeDir, "daemon.json");
    const desc: DaemonDescriptor = {
      pid: process.pid,
      host,
      port: actualPort,
      url: urlStr,
      wsUrl: wsUrlStr,
      token,
      startedAt,
      homeDir: kernel.homeDir,
      version: buildFingerprint.version,
      buildHash: buildFingerprint.buildHash,
      packageRoot: buildFingerprint.packageRoot,
      entryPath,
    };
    writeJsonAtomic(descriptorPath, desc);
  }

  const recovery = writeDescriptor ? watchTraceRecovery(kernel) : undefined;
  let startedAutonomy = false;
  if (enableAutonomy) {
    try {
      const startupSummary = await reconcileOnStartup(kernel);
      for (const rec of startupSummary.needsReconciliation) {
        kernel.notifications.notify({
          kind: "needs_reconciliation",
          factoryId: rec.factoryId,
          runId: rec.runId,
          message: `Run '${rec.runId}' needs reconciliation: ${rec.reason}`,
          source: "startup_recovery",
          dedupeKey: `reconciliation:${rec.factoryId}:${rec.runId}`,
        });
      }
      kernel.notifications.start();
      watchdog.start();
      scheduler.start();
      startedAutonomy = true;
    } catch (err) {
      await scheduler.stop().catch(() => undefined);
      await watchdog.stop().catch(() => undefined);
      kernel.notifications.stop();
      kernel.setWatchdogAlertsProvider(undefined);
      kernel.setSchedulerProvider(undefined);
      clearInterval(recovery);
      if (descriptorPath && fs.existsSync(descriptorPath)) {
        try {
          fs.unlinkSync(descriptorPath);
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => {
        wss.close(() => {
          server.close(() => resolve());
        });
      });
      lockHandle?.release();
      throw err;
    }
  }

  let closingPromise: Promise<void> | null = null;
  const close = async (): Promise<void> => {
    if (closingPromise) return closingPromise;
    closingPromise = (async () => {
      if (startedAutonomy) {
        await scheduler.stop().catch(() => undefined);
        await watchdog.stop().catch(() => undefined);
        kernel.notifications.stop();
      }
      kernel.setWatchdogAlertsProvider(undefined);
      kernel.setSchedulerProvider(undefined);
      clearInterval(recovery);
      traceStreams.close();
      wsTickets.clear();
      for (const socket of pendingUpgradeSockets) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
      pendingUpgradeSockets.clear();
      for (const [ws, st] of wsClients.entries()) {
        st.unsubscribe();
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      }
      wsClients.clear();
      for (const ws of wss.clients) {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => {
        wss.close(() => {
          server.close(() => resolve());
        });
      });
      if (descriptorPath && fs.existsSync(descriptorPath)) {
        try {
          const cur = JSON.parse(fs.readFileSync(descriptorPath, "utf8")) as Partial<DaemonDescriptor>;
          if (cur.pid === process.pid) {
            fs.unlinkSync(descriptorPath);
          }
        } catch {
          // ignore
        }
      }
      lockHandle?.release();
      opts?.onShutdown?.();
    })();
    return closingPromise;
  };

  return {
    host,
    port: actualPort,
    url: urlStr,
    wsUrl: wsUrlStr,
    token,
    descriptorPath,
    kernel,
    close,
  };
}
