import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  assertPaRequest,
  assertPaResult,
  paPath,
  paStatus,
  parsePaJson,
  type PaMessage,
} from "../../software-factory/dist/src/pa/protocol.js";
import { createPaClient, type PaReply } from "../../software-factory/dist/src/pa/client.js";
import { execute } from "../src/commands.ts";
import { runSf } from "../src/sf.ts";
import { Store } from "../src/store.ts";

/**
 * Consumer-side linkage between personal-agent and the SF pa-v0.11 contract (P1-3).
 * Reads the contract artifacts published by software-factory and drives PA only
 * through in-process fakes or a loopback contract server: no daemon, no external network.
 */

const readContract = (relative: string) =>
  JSON.parse(readFileSync(new URL("../../software-factory/" + relative, import.meta.url), "utf8"));
const schema = readContract("schemas/pa-v0.11.schema.json") as { $defs: { operation: { enum: string[] } } };
const examples = readContract("docs/examples/pa-v0.11.json") as Record<string, { request: PaMessage; response: PaMessage }>;
const operations = schema.$defs.operation.enum;

const scope = { factoryId: "sample", projectId: "demo", callerId: "pa-demo" };
const intent = {
  goal: "Total",
  constraints: ["Only text"],
  deliveryTarget: { level: "local" },
  acceptance: [{ criterionId: "count", text: "Check the count" }],
};

function withStore(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "pa-contract-"));
  const store = new Store(home);
  store.record({ op: "goal", id: "g", title: "Totals", acceptance: "Correct" });
  store.record({ op: "task", goalId: "g", id: "a", title: "Total" });
  t.after(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  return store;
}

test("PA consumes the SF pa-v0.11 examples in both directions with the shared operation set", () => {
  const pairs = Object.values(examples);
  assert.ok(pairs.length > 0);
  const observed = new Set<string>();
  for (const { request, response } of pairs) {
    assertPaRequest(request);
    assertPaResult(response, request);
    observed.add(request.body.op);
    assert.equal(response.apiVersion, request.apiVersion);
    assert.equal(response.requestId, request.requestId);
    assert.deepEqual(response.scope, request.scope);
    const base = `/api/pa/v0.11/factories/${scope.factoryId}/projects/${scope.projectId}`;
    const action = request.body.op === "relayDecision" ? "relay-decision" : request.body.op;
    assert.equal(
      paPath(request),
      action === "capabilities" ? `${base}/capabilities` : `${base}/requirements/${action}`,
    );
    if (response.kind === "PAResult") assert.equal(paStatus(response), 200);
    else assert.ok([400, 403, 404, 409, 410, 503].includes(paStatus(response)));
  }
  assert.deepEqual(observed, new Set(operations));
  for (const op of ["delete", "approve", "relaydecision", ""]) {
    assert.ok(!operations.includes(op), `${op} must not be a contract operation`);
  }
});

test("PA rejects requests and results outside the closed contract", () => {
  // Every case builds its own fresh fixture from the published examples and asserts the
  // exact error its named violation must produce, so no earlier mutation can mask it.
  type Negative = { name: string; act: () => void; error: RegExp };
  const cases: Negative[] = [
    {
      name: "unknown operation",
      act: () => {
        const request = structuredClone(examples.submit!.request);
        request.body.op = "delete";
        assertPaRequest(request);
      },
      error: /^Error: Invalid PA message$/,
    },
    {
      name: "unknown intent field",
      act: () => {
        const request = structuredClone(examples.submit!.request);
        (request.body.intent as Record<string, unknown>).executor = "admin";
        assertPaRequest(request);
      },
      error: /^Error: Invalid PA message$/,
    },
    {
      name: "unknown top-level field",
      act: () => {
        const request = structuredClone(examples.submit!.request) as unknown as Record<string, unknown>;
        request.approved = true;
        assertPaRequest(request);
      },
      error: /^Error: Invalid PA message$/,
    },
    {
      name: "wrong api version",
      act: () => {
        const request = structuredClone(examples.submit!.request);
        request.apiVersion = "software-factory/pa-v0.10";
        assertPaRequest(request);
      },
      error: /^Error: Invalid PA message$/,
    },
    {
      name: "missing scope member",
      act: () => {
        const request = structuredClone(examples.submit!.request);
        delete (request.scope as Partial<typeof scope>).callerId;
        assertPaRequest(request);
      },
      error: /^Error: Invalid PA message$/,
    },
    {
      name: "result passed as request",
      act: () => assertPaRequest(structuredClone(examples.completed!.response)),
      error: /^Error: Expected PA request$/,
    },
    {
      name: "request passed as result",
      act: () => {
        const { request } = structuredClone(examples.completed!);
        assertPaResult(request, request);
      },
      error: /^Error: Expected PA response$/,
    },
    {
      name: "duplicate criterion",
      act: () => {
        const request = structuredClone(examples.submit!.request);
        request.body.intent.acceptance[1] = structuredClone(request.body.intent.acceptance[0]);
        assertPaRequest(request);
      },
      error: /^Error: Duplicate PA criterion$/,
    },
    {
      name: "criterion not declared in intent",
      act: () => {
        const { request, response } = structuredClone(examples.completed!);
        response.body.criteria[0].criterionId = "undeclared";
        assertPaResult(response, request);
      },
      error: /^Error: Invalid PA criterion$/,
    },
    {
      name: "unrelated request id",
      act: () => {
        const { request, response } = structuredClone(examples.completed!);
        response.requestId = "other-request";
        assertPaResult(response, request);
      },
      error: /^Error: Unrelated PA response$/,
    },
    {
      name: "unrelated operation",
      act: () => {
        // A schema-valid list result claiming the get request's id/scope must be rejected by
        // the operation association check, not by schema shape.
        const { request } = structuredClone(examples.completed!);
        const response = structuredClone(examples.list!.response);
        response.requestId = request.requestId;
        response.scope = structuredClone(request.scope);
        assertPaResult(response, request);
      },
      error: /^Error: Unrelated PA response$/,
    },
    {
      name: "unrelated scope",
      act: () => {
        const { request, response } = structuredClone(examples.completed!);
        response.scope.projectId = "other";
        assertPaResult(response, request);
      },
      error: /^Error: Unrelated PA response$/,
    },
    {
      name: "unrelated revision",
      act: () => {
        // The revise example carries expectedRevision=1 / revision=2 in its request.
        const { request, response } = structuredClone(examples.revise!);
        response.body.revision = 99;
        assertPaResult(response, request);
      },
      error: /^Error: Unrelated PA result$/,
    },
    {
      name: "missing criterion evidence",
      act: () => {
        const { request, response } = structuredClone(examples.completed!);
        response.body.criteria.pop();
        assertPaResult(response, request);
      },
      error: /^Error: Missing PA criterion$/,
    },
  ];
  for (const { name, act, error } of cases) {
    assert.throws(act, error, name);
  }

  // Positive controls: each mutated fixture's unmodified original is accepted.
  for (const key of ["submit", "completed", "list", "revise"] as const) {
    const { request, response } = structuredClone(examples[key]!);
    assertPaRequest(request);
    assertPaResult(response, request);
  }

  // Event pages must be contiguous and resume from the cursor the caller already holds.
  const events = structuredClone(examples.events!);
  const page = events.response.body as unknown as { events: Array<{ seq: number }>; next: { seq: number } };
  const before = structuredClone(events.response);
  page.events[page.events.length - 1]!.seq += 1;
  assert.throws(() => assertPaResult(events.response, events.request), /^Error: Invalid PA event stream$/);
  assert.ok(before.body.events.length > 0);
});

test("PA rejects ambiguous JSON before trusting any contract field", () => {
  assert.deepEqual(parsePaJson('{"a":1,"nested":{"b":"ok"}}'), { a: 1, nested: { b: "ok" } });
  for (const bad of [
    '{"a":1,"a":2}',
    '{"a":1,"\\u0061":2}',
    '{"expectedRevision":1e-999}',
    '{"revision":0.5}',
    "{",
  ]) {
    assert.throws(() => parsePaJson(bad), /^Error: Invalid PA JSON$/, bad);
  }
});

function fakeContractServer(store: Store, revision = 1) {
  const sent: PaMessage[] = [];
  let seq = 1;
  let status = "accepted";
  let calls = 0;
  const respond = async (body: any): Promise<PaReply> => {
    const message: PaMessage = {
      apiVersion: "software-factory/pa-v0.11",
      kind: "PARequest",
      requestId: "req-" + (sent.length + 1),
      scope,
      body,
    };
    assertPaRequest(message);
    assert.ok(operations.includes(message.body.op), `unexpected operation ${message.body.op}`);
    sent.push(message);
    const replyBody = { op: body.op, requirementId: body.requirementId, revision };
    const reply = (fields: object) => ({
      apiVersion: "software-factory/pa-v0.11",
      kind: "PAResult",
      requestId: message.requestId,
      scope,
      body: { ...replyBody, ...fields },
    });
    if (body.op === "capabilities") return reply({ operations: ["submit", "get", "events", "exceptions", "cancel"] }) as PaReply;
    if (body.op === "submit") { calls++; return reply({ outcome: "accepted" }) as PaReply; }
    if (body.op === "get" && !calls) {
      return { apiVersion: "software-factory/pa-v0.11", kind: "PAError", requestId: message.requestId, scope, body: { op: "get", code: "not_found" } } as PaReply;
    }
    if (body.op === "events") {
      return reply({ events: body.after.seq === seq ? [] : [{ seq, eventId: "c" + seq }], next: { seq, token: "c" + seq } }) as PaReply;
    }
    if (body.op === "exceptions") return reply({ items: [] }) as PaReply;
    return reply({ intent, status, criteria: [], cursor: { seq, token: "c" + seq } }) as PaReply;
  };
  return { sent, store, request: (body: unknown) => respond(body) };
}

test("PA request bodies stay inside the contract and invalid intents never reach the wire", async t => {
  const store = withStore(t);
  const server = fakeContractServer(store);
  const accepted = await runSf(store, { op: "submit", id: "a", intent }, scope, server.request);
  assert.equal(accepted.status, "accepted");

  const ops = server.sent.map(message => message.body.op);
  assert.equal(ops[0], "capabilities");
  assert.ok(ops.includes("submit"));
  assert.ok(ops.every(op => operations.includes(op)));
  const submit = server.sent.find(message => message.body.op === "submit")!;
  assert.equal(submit.kind, "PARequest");
  assert.equal(submit.apiVersion, "software-factory/pa-v0.11");
  assert.deepEqual(submit.scope, scope);
  assert.equal(submit.body.expectedRevision, 0);
  assert.equal(submit.body.idempotencyKey, submit.body.requirementId);
  assert.equal(typeof submit.body.requirementId, "string");
  assert.ok(paPath(submit).startsWith("/api/pa/v0.11/factories/sample/projects/demo/requirements/"));

  // Before: an unknown intent field never reaches the wire and never binds the task.
  const freshStore = withStore(t);
  const fresh = fakeContractServer(freshStore);
  await assert.rejects(
    runSf(freshStore, { op: "submit", id: "a", intent: { ...intent, command: "unexpected" } }, scope, fresh.request),
    /Invalid PA message/,
  );
  assert.equal(freshStore.task("a").delegation, undefined);
  assert.equal(fresh.sent.length, 0);

  await assert.rejects(
    runSf(freshStore, { op: "delete", id: "a" }, scope, fresh.request),
    /invalid_input/,
  );
  assert.equal(fresh.sent.length, 0);

  // A schema-valid live delivery target is refused before the capability probe,
  // and an incomplete live target is already refused by the contract itself.
  await assert.rejects(
    runSf(
      freshStore,
      {
        op: "submit",
        id: "a",
        intent: {
          ...intent,
          deliveryTarget: { level: "live", target: "report-store", version: "build-2", environment: "demo" },
        },
      },
      scope,
      fresh.request,
    ),
    /local_only/,
  );
  await assert.rejects(
    runSf(freshStore, { op: "submit", id: "a", intent: { ...intent, deliveryTarget: { level: "live" } } }, scope, fresh.request),
    /Invalid PA message/,
  );
  assert.equal(fresh.sent.length, 0);
  assert.equal(freshStore.task("a").delegation, undefined);
});

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

function closeServer(t: TestContext, server: ReturnType<typeof createServer>) {
  t.after(() => new Promise<void>(resolve => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
}

async function readMessage(req: IncomingMessage): Promise<PaMessage> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const message = parsePaJson(Buffer.concat(chunks).toString("utf8")) as PaMessage;
  assertPaRequest(message);
  return message;
}

test("PA submits through the real SF PA client against a loopback contract server", async t => {
  const store = withStore(t);
  const localIntent = {
    goal: "Totals",
    constraints: ["Only text"],
    deliveryTarget: { level: "local" },
    acceptance: [
      { criterionId: "count", text: "Check the count" },
      { criterionId: "label", text: "Check the label" },
    ],
  };
  const wire: Array<{ path: string; op: string; auth?: string; contentType?: string }> = [];
  let requirementId = "";
  const server = createServer(async (req, res) => {
    const message = await readMessage(req);
    wire.push({ path: req.url ?? "", op: message.body.op, auth: req.headers.authorization, contentType: req.headers["content-type"] });
    const reply = (body: object, kind: "PAResult" | "PAError" = "PAResult") => {
      const response: PaMessage = {
        apiVersion: "software-factory/pa-v0.11",
        kind,
        requestId: message.requestId,
        scope: structuredClone(message.scope),
        body: body as PaMessage["body"],
      };
      assertPaResult(response, message);
      res.writeHead(paStatus(response), { "content-type": "application/json" });
      res.end(JSON.stringify(response));
    };
    const op = message.body.op;
    if (op === "capabilities") {
      reply(structuredClone(examples.capabilities!.response.body));
      return;
    }
    if (op === "get" && !wire.some(entry => entry.op === "submit")) {
      reply({ op: "get", code: "not_found" }, "PAError");
      return;
    }
    if (op === "submit") {
      requirementId = message.body.requirementId;
      reply({ op: "submit", requirementId, revision: 1, outcome: "accepted" });
      return;
    }
    if (op === "get") {
      reply({
        op: "get",
        requirementId,
        revision: 1,
        intent: structuredClone(localIntent),
        cursor: { seq: 2, token: "page-2" },
        status: "accepted",
        criteria: localIntent.acceptance.map(item => ({
          criterionId: item.criterionId,
          local: { status: "unknown" },
          delivery: { status: "unknown" },
          live: { status: "unknown" },
        })),
        nextAction: "wait",
      });
      return;
    }
    if (op === "exceptions") {
      reply({ op: "exceptions", requirementId, revision: 1, items: [] });
      return;
    }
    if (op === "events") {
      reply({ op: "events", requirementId, revision: 1, events: [], next: structuredClone(message.body.after) });
      return;
    }
    assert.fail(`unexpected PA operation on the wire: ${op}`);
  });
  const port = await listen(server);
  closeServer(t, server);

  const old = process.env;
  process.env = {
    ...old,
    SF_PA_URL: `http://127.0.0.1:${port}`,
    SF_PA_TOKEN: "token-fixture",
    SF_PA_FACTORY: scope.factoryId,
    SF_PA_PROJECT: scope.projectId,
    SF_PA_CALLER: scope.callerId,
  };
  delete process.env.PA_PROJECTS_FILE;
  t.after(() => { process.env = old; });

  const task = await execute(store, { op: "submit", id: "a", intent: localIntent });
  assert.equal(task.status, "accepted");
  assert.equal((task.delegation as { requirementId?: string }).requirementId, requirementId);
  assert.match(requirementId, /^hq-[a-f0-9]{64}$/);

  const ops = wire.map(entry => entry.op);
  assert.equal(ops[0], "capabilities");
  for (const required of ["get", "submit", "exceptions", "events"]) {
    assert.ok(ops.includes(required), `expected ${required} on the wire`);
  }
  for (const entry of wire) {
    assert.ok(operations.includes(entry.op), `unexpected operation ${entry.op}`);
    assert.equal(entry.auth, "Bearer token-fixture");
    assert.equal(entry.contentType, "application/json");
    assert.ok(entry.path.startsWith("/api/pa/v0.11/factories/sample/projects/demo/"), entry.path);
  }
  const submit = wire.find(entry => entry.op === "submit")!;
  assert.equal(submit.path, "/api/pa/v0.11/factories/sample/projects/demo/requirements/submit");
});

test("the real SF PA client retries one transient unavailable reply and keeps the envelope valid", async t => {
  let attempts = 0;
  const seen: PaMessage[] = [];
  const server = createServer(async (req, res) => {
    const message = await readMessage(req);
    seen.push(message);
    attempts++;
    const response: PaMessage = attempts === 1
      ? {
          apiVersion: "software-factory/pa-v0.11",
          kind: "PAError",
          requestId: message.requestId,
          scope: structuredClone(message.scope),
          body: { op: "capabilities", code: "unavailable" },
        }
      : {
          apiVersion: "software-factory/pa-v0.11",
          kind: "PAResult",
          requestId: message.requestId,
          scope: structuredClone(message.scope),
          body: structuredClone(examples.capabilities!.response.body),
        };
    assertPaResult(response, message);
    res.writeHead(paStatus(response), { "content-type": "application/json" });
    res.end(JSON.stringify(response));
  });
  const port = await listen(server);
  closeServer(t, server);

  const client = createPaClient({ url: `http://127.0.0.1:${port}`, token: "token-fixture", scope });
  const reply = await client.request({ op: "capabilities" });
  assert.equal(reply.kind, "PAResult");
  assert.equal(attempts, 2);
  assert.notEqual(seen[0]!.requestId, seen[1]!.requestId);
  assert.deepEqual(reply.body.operations, examples.capabilities!.response.body.operations);
});

test("PA reports missing or mismatched SF credentials as connection_unavailable on sync", async t => {
  const store = withStore(t);
  const old = process.env;
  process.env = { ...old };
  t.after(() => { process.env = old; });
  delete process.env.PA_PROJECTS_FILE;
  delete process.env.SF_PA_URL;
  delete process.env.SF_PA_TOKEN;
  delete process.env.SF_PA_FACTORY;
  delete process.env.SF_PA_PROJECT;
  delete process.env.SF_PA_CALLER;

  // Submitting without credentials fails closed before reserving the task.
  await assert.rejects(execute(store, { op: "submit", id: "a", intent }), /invalid_input/);
  assert.equal(store.task("a").delegation, undefined);

  store.update(store.task("a"), "reserve", {
    status: "sending",
    delegation: { system: "sf", scope, intent, requirementId: "missing", revision: 1, idempotencyKey: "first" },
  });

  process.env.SF_PA_FACTORY = "factory";
  process.env.SF_PA_PROJECT = "project";
  process.env.SF_PA_CALLER = "hq";
  const mismatched: Array<Record<string, string>> = [
    {},
    { SF_PA_URL: "http://192.0.2.10:18920", SF_PA_TOKEN: "t".repeat(32) },
    { SF_PA_URL: "http://127.0.0.1:18920", SF_PA_TOKEN: "" },
  ];
  for (const env of mismatched) {
    delete process.env.SF_PA_URL;
    delete process.env.SF_PA_TOKEN;
    Object.assign(process.env, env);
    const out = await execute(store, { op: "sync", id: "a" });
    assert.equal(out.status, "paused", JSON.stringify(env));
    assert.equal(out.exception, "connection_unavailable", JSON.stringify(env));
    assert.deepEqual(out.evidence, []);
    // The original delegation is retained so a later sync can reconcile it.
    assert.equal((store.task("a").delegation as { requirementId?: string }).requirementId, "missing");
  }
});
