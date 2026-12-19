import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { assertPaRequest, assertPaResult, paPath, parsePaJson, paStatus, type PaMessage, type PaScope } from "./protocol.js";

interface ClientOptions {
  url: string;
  token: string;
  scope: PaScope;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export type PaReply = PaMessage & { recovery?: { snapshot: PaMessage; exceptions: PaMessage } };
class Interrupted extends Error {}

export async function readPaInput(stream: AsyncIterable<Uint8Array>) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > 1024 * 1024) throw Error("PA message too large");
    chunks.push(chunk);
  }
  try {
    return parsePaJson(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw Error("Invalid PA JSON");
  }
}

export function createPaClient(options: ClientOptions) {
  const { token, timeoutMs = 5000, fetch: send = fetch } = options;
  const endpoint = new URL(options.url);
  if (!["http:", "https:"].includes(endpoint.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname) ||
      endpoint.username || endpoint.password || endpoint.pathname !== "/" || endpoint.search || endpoint.hash ||
      !token || /[^!-~]/.test(token) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) {
    throw Error("Invalid PA client configuration");
  }
  const scope = structuredClone(options.scope);
  function envelope(body: unknown) {
    const request = { apiVersion: "software-factory/pa-v0.11", kind: "PARequest", requestId: randomUUID(), scope, body };
    assertPaRequest(request);
    return request;
  }

  async function sendOnce(request: PaMessage) {
    const body = JSON.stringify(request);
    if (Buffer.byteLength(body) > 1024 * 1024) throw Error("PA request too large");
    const signal = AbortSignal.timeout(timeoutMs);
    let response: Response;
    let reply: unknown;
    try {
      response = await send(endpoint.origin + paPath(request), {
        method: "POST", redirect: "error", signal, body,
        headers: { "content-type": "application/json", authorization: "Bearer " + token },
      });
      if (!response.body || ![200, 400, 403, 404, 409, 410, 503].includes(response.status)) {
        await response.body?.cancel();
        throw Error("Unexpected PA HTTP status");
      }
      reply = await readPaInput(response.body);
    } catch (error) {
      if (signal.aborted || error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError"))
        throw new Interrupted("PA connection interrupted");
      throw error;
    }
    assertPaResult(reply, request);
    if (response.status !== paStatus(reply)) throw Error("PA status mismatch");
    if (reply.body.events) {
      const ids = new Set(reply.body.events.map((event: { eventId: string }) => event.eventId));
      if (ids.size !== reply.body.events.length) throw Error("Duplicate PA event identifier");
    }
    return reply;
  }

  async function readWithRetry(body: PaMessage["body"], exchange: typeof sendOnce) {
    try {
      const result = await exchange(envelope(body));
      if (result.body.code !== "unavailable") return result;
    } catch (error) {
      if (!(error instanceof Interrupted)) throw error;
    }
    await delay(50);
    return exchange(envelope(body));
  }

  // Re-check the current host before each wire attempt, including recovery and retry.
  async function request(input: unknown, beforeSend?: () => void): Promise<PaReply> {
    const exchange = (message: PaMessage) => {
      beforeSend?.();
      return sendOnce(message);
    };
    const read = (body: PaMessage["body"]) => readWithRetry(body, exchange);
    const { body } = envelope(structuredClone(input));
    const caps = await read({ op: "capabilities" });
    if (caps.kind === "PAError" || body.op === "capabilities") return caps;
    function requireOps(...ops: string[]) {
      if (!ops.every(op => caps.body.operations.includes(op))) throw Error("Missing PA capability");
    }
    requireOps(body.op);
    const { requirementId } = body;
    const get = () => read({ op: "get", requirementId });

    if (body.op === "events") {
      try {
        const page = await read(body);
        if (!["cursor_expired", "invalid_cursor"].includes(page.body.code)) return page;
      } catch (error) {
        if (!(error instanceof Error && error.message === "Invalid PA event stream")) throw error;
      }
      requireOps("get", "exceptions");
      const snapshot = await get();
      if (snapshot.kind === "PAError") return snapshot;
      const exceptions = await read({ op: "exceptions", requirementId, revision: snapshot.body.revision });
      if (exceptions.kind === "PAError") return exceptions;
      const page = await read({ ...body, after: snapshot.body.cursor });
      return { ...page, recovery: { snapshot, exceptions } };
    }

    if (body.op !== "submit") {
      return body.idempotencyKey ? exchange(envelope(body)) : read(body);
    }
    requireOps("get", "events");
    try {
      const receipt = await exchange(envelope(body));
      if (receipt.body.code !== "unavailable") return receipt;
    } catch (error) {
      if (!(error instanceof Interrupted)) throw error;
    }
    // Only explicit, correlated absence allows one retry with the original business payload.
    await delay(50);
    const snapshot = await get();
    if (snapshot.body.code === "not_found") return exchange(envelope(body));
    if (snapshot.kind === "PAError") return snapshot;
    const page = await read({ op: "events", requirementId, after: snapshot.body.cursor, limit: 100 });
    if (page.kind === "PAError") return page;
    if (snapshot.body.revision !== 1 || !isDeepStrictEqual(snapshot.body.intent, body.intent) ||
        page.body.events.length) throw Error("PA submit needs reconciliation");
    // A matching current snapshot is not an idempotency receipt.
    return snapshot;
  }
  return { request };
}
