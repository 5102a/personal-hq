import type http from "node:http";
import type { SoftwareFactoryKernel } from "../kernel/kernel.js";
import type { TraceQuery, TraceDetail } from "./api.js";

type Operation = "list" | "get" | "replay" | "stream";

export function traceIdParam(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.trim() !== value ||
      /[/\\\x00-\x1f]/.test(value) || value === "." || value === "..") {
    throw new Error("Invalid trace identifier");
  }
  return value;
}

function sequence(value: unknown, strings: boolean): number {
  const n = strings && typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) throw new Error("Invalid trace cursor");
  return n;
}

// Shared by URL, CLI and MCP so malformed filters cannot silently broaden the query.
export function traceQuery(
  op: Operation, factoryId: unknown, filters: Record<string, unknown>, strings = true,
): TraceQuery {
  return { factoryId: traceIdParam(factoryId), ...traceFilters(op, filters, strings) };
}

export function traceFilters(op: Operation, filters: Record<string, unknown>, strings = true): Omit<TraceQuery, "factoryId"> {
  const query: Omit<TraceQuery, "factoryId"> = {};
  for (const [key, value] of Object.entries(filters)) {
    if (key === "projectId") query.projectId = traceIdParam(value);
    else if (op === "list" && (key === "q" || key === "status" || key === "from" || key === "to")) {
      if (typeof value !== "string" || !value.trim()) throw new Error("Invalid trace filter");
      query[key] = value;
    } else if (key === "limit" && op !== "stream") {
      query.limit = sequence(value, strings);
      if (!query.limit) throw new Error("Invalid trace limit");
    } else if (key === "offset" && op === "list") query.offset = sequence(value, strings);
    else if (key === "afterSeq" && op !== "list") query.afterSeq = sequence(value, strings);
    else if (key === "atSeq" && op === "replay") query.atSeq = sequence(value, strings);
    else throw new Error("Invalid trace query parameter");
  }
  return query;
}

export function traceError(err: unknown): string {
  const message = err instanceof Error ? err.message : "";
  if (/not found|scope mismatch/i.test(message)) return "Trace not found";
  if (/invalid|missing|expected|must be/i.test(message)) return "Invalid trace request";
  return "Trace unavailable";
}

interface Subscriber {
  res: http.ServerResponse;
  cursor: number;
  coverage?: string;
  heartbeat: number;
  catchUp: boolean;
}

interface Tail {
  clients: Set<Subscriber>;
  stamp?: string;
  lastRead: number;
  timer: NodeJS.Timeout;
}

// Only the daemon consumes pending writes. Neither replay nor subscriptions call recovery.
export function watchTraceRecovery(kernel: SoftwareFactoryKernel): NodeJS.Timeout {
  const recover = () => {
    try { kernel.traces.recoverPending(16); }
    catch { /* A transient registry error will be retried on the next tick. */ }
  };
  recover();
  return setInterval(recover, 3000).unref();
}

export function createTraceStreams(kernel: SoftwareFactoryKernel) {
  const tails = new Map<string, Tail>();

  function open(runId: string, query: TraceQuery, lastId: string | undefined, res: http.ServerResponse) {
    const cursor = Math.max(query.afterSeq ?? 0, lastId === undefined ? 0 : sequence(lastId, true));
    const key = JSON.stringify([query.factoryId, query.projectId, runId]);
    const scope = { factoryId: query.factoryId, projectId: query.projectId };
    // Validate scope before sending headers. A write racing the read invalidates the next tick.
    const stamp = kernel.traces.stamp(runId, scope);
    const initial = kernel.traces.get(runId, { ...scope, afterSeq: cursor });
    let tail = tails.get(key);
    if (!tail) {
      const clients = new Set<Subscriber>();
      const timer = setInterval(() => {
        try {
          refresh(kernel, runId, scope, tail!);
        } catch {
          // Reconnect through the normal auth and scope checks.
          clearInterval(timer);
          tails.delete(key);
          for (const client of clients) client.res.end();
        }
      }, 750);
      tail = { clients, stamp, timer, lastRead: Date.now() };
      tails.set(key, tail);
    }

    const client: Subscriber = { res, cursor, heartbeat: Date.now(), catchUp: false };
    tail.clients.add(client);
    res.once("close", () => {
      tail.clients.delete(client);
      if (!tail.clients.size && tails.get(key) === tail) {
        clearInterval(tail.timer);
        tails.delete(key);
      }
    });
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    publish(client, initial);
  }

  function close() {
    for (const tail of tails.values()) {
      clearInterval(tail.timer);
      for (const client of tail.clients) client.res.end();
    }
    tails.clear();
  }
  return { open, close };
}

// One filesystem probe per scope. Share changed events across clients without a resident log cache.
function refresh(kernel: SoftwareFactoryKernel, runId: string, scope: TraceQuery, tail: Tail) {
  const stamp = kernel.traces.stamp(runId, scope);
  // While a pending write or busy lock makes the stamp unstable, probe at the recovery cadence.
  const changed = stamp !== tail.stamp || (stamp === undefined && Date.now() - tail.lastRead >= 3000);
  const ready: Subscriber[] = [];
  let afterSeq = Number.MAX_SAFE_INTEGER;
  for (const client of tail.clients) {
    const { res } = client;
    if (res.destroyed || res.writableEnded) continue;
    if (res.writableNeedDrain) {
      client.catchUp ||= changed;
      continue;
    }
    if (changed || client.catchUp) {
      ready.push(client);
      afterSeq = Math.min(afterSeq, client.cursor);
    } else heartbeat(client);
  }
  tail.stamp = stamp;
  if (!ready.length) return;
  tail.lastRead = Date.now();
  const detail = kernel.traces.get(runId, { ...scope, afterSeq });
  for (const client of ready) publish(client, detail);
}

function heartbeat(client: Subscriber) {
  if (Date.now() - client.heartbeat >= 15000) {
    client.heartbeat = Date.now();
    client.res.write(": heartbeat\n\n");
  }
}

function publish(client: Subscriber, detail: TraceDetail, start = 0) {
  if (!start) client.catchUp = false;
  for (let i = start; i < detail.events.length; i++) {
    const event = detail.events[i]!;
    if (event.seq <= client.cursor) continue;
    client.cursor = event.seq;
    if (!client.res.write(`id: ${event.seq}\nevent: trace\ndata: ${JSON.stringify(event)}\n\n`)) {
      // Resume this batch at the exact position. Never re-project a large run per socket buffer.
      client.res.once("drain", () => {
        if (!client.res.destroyed && !client.res.writableEnded) publish(client, detail, i + 1);
      });
      return;
    }
  }
  const coverage = JSON.stringify(detail.coverage);
  if (coverage !== client.coverage) {
    client.coverage = coverage;
    client.res.write(`event: coverage\ndata: ${coverage}\n\n`);
  } else heartbeat(client);
}
