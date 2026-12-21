import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { assertPaRequest, assertPaResult, paPath, paStatus, parsePaJson, type PaMessage, type PaScope } from "./protocol.js";

export interface PaGrant {
  token: string;
  scope: PaScope;
  operations: string[];
}

interface Options {
  port?: number;
  grants: () => PaGrant[];
  handle: (request: any, allowed: string[]) => unknown;
  // Opt-in for short-lived embedded servers: reply with Connection: close so
  // clients do not pool keep-alive sockets across server restarts/port reuse.
  keepAlive?: boolean;
}

function authenticate(req: IncomingMessage, options: Options): PaGrant | undefined {
  const auth = req.headersDistinct.authorization;
  if (auth?.length !== 1) return;
  const token = /^Bearer ([A-Za-z0-9._~+\/-]+=*)$/i.exec(auth[0]!)?.[1];
  if (!token) return;
  const matches = options.grants().filter(grant => grant.token === token);
  if (matches.length === 1) return matches[0];
}

async function readRequest(req: IncomingMessage): Promise<PaMessage> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 1024 * 1024) throw Error("PA request too large");
    chunks.push(chunk);
  }
  const value = parsePaJson(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  assertPaRequest(value);
  return value;
}

async function dispatch(req: IncomingMessage, res: ServerResponse, options: Options) {
  function send(status: number, payload: unknown = { error: "request_rejected" }) {
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...(options.keepAlive === false ? { Connection: "close" } : {}),
    });
    res.end(JSON.stringify(payload));
  }
  if (!authenticate(req, options)) return send(401);
  if (req.method !== "POST") return send(405);
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "")
      || req.headers["content-encoding"]) return send(415);
  let request: PaMessage;
  try {
    request = await readRequest(req);
    if (req.url !== paPath(request)) return send(400);
  } catch {
    return send(400);
  }
  const { scope, body } = request;
  const error = (code: string) => ({ ...request, kind: "PAError", body: { op: body.op, code } });
  function authorize(): string[] | void {
    const grant = authenticate(req, options);
    if (!grant) return send(401);
    if (scope.factoryId !== grant.scope.factoryId || scope.projectId !== grant.scope.projectId ||
        scope.callerId !== grant.scope.callerId || !Array.isArray(grant.operations) ||
        !grant.operations.includes(body.op)) return send(403, error("forbidden"));
    return [...grant.operations];
  }
  // Check after reading the request and again after the handler yields.
  const allowed = authorize();
  if (!allowed) return;
  let result: PaMessage;
  try {
    const reply = await options.handle(structuredClone(request), [...allowed]);
    const wire = parsePaJson(JSON.stringify(reply));
    assertPaResult(wire, request);
    if (wire.body.operations?.some((op: string) => !allowed.includes(op))) throw Error("Invalid PA capabilities");
    result = wire;
  } catch {
    result = error("unavailable");
  }
  const current = authorize();
  if (!current) return;
  if (result.body.operations?.some((op: string) => !current.includes(op))) return send(403, error("forbidden"));
  send(paStatus(result), result);
}

export async function startPaServer(options: Options) {
  const server = createServer({ requestTimeout: 30_000 }, (req, res) => {
    void dispatch(req, res, options).catch(() => {
      if (!res.headersSent) {
        if (options.keepAlive === false) res.writeHead(503, { Connection: "close" });
        else res.writeHead(503);
      }
      res.end();
    });
  });
  server.listen(options.port ?? 0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing PA listener");
  return {
    url: "http://127.0.0.1:" + address.port,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(err => err ? reject(err) : resolve());
      server.closeAllConnections();
    }),
  };
}
