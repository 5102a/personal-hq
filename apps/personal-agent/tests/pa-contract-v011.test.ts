import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
import type { PaReply } from "../../software-factory/dist/src/pa/client.js";
import { execute } from "../src/commands.ts";
import { runSf } from "../src/sf.ts";
import { Store } from "../src/store.ts";

/**
 * Consumer-side linkage between personal-agent and the SF pa-v0.11 contract (P1-3).
 * Reads the contract artifacts published by software-factory and drives PA only
 * through in-process fakes: no daemon, no network.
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
  const submit = structuredClone(examples.submit!.request);
  const completed = structuredClone(examples.completed!);
  const cases: Array<[string, () => void]> = [
    ["unknown operation", () => { (submit.body as { op: string }).op = "delete"; assertPaRequest(submit); }],
    ["unknown intent field", () => {
      (submit.body.intent as Record<string, unknown>).executor = "admin";
      assertPaRequest(submit);
    }],
    ["unknown top-level field", () => {
      (submit as unknown as Record<string, unknown>).approved = true;
      assertPaRequest(submit);
    }],
    ["wrong api version", () => { (submit as { apiVersion: string }).apiVersion = "software-factory/pa-v0.10"; assertPaRequest(submit); }],
    ["missing scope member", () => { delete (submit.scope as Partial<typeof scope>).callerId; assertPaRequest(submit); }],
    ["result passed as request", () => { assertPaRequest(completed.response); }],
    ["request passed as result", () => { assertPaResult(completed.request, completed.request); }],
    ["duplicate criterion", () => {
      submit.body.intent.acceptance[1] = submit.body.intent.acceptance[0];
      assertPaRequest(submit);
    }],
    ["unrelated request id", () => {
      completed.response.requestId = "other-request";
      assertPaResult(completed.response, completed.request);
    }],
    ["unrelated operation", () => {
      (completed.response.body as { op: string }).op = "list";
      assertPaResult(completed.response, completed.request);
    }],
    ["unrelated scope", () => {
      completed.response.scope.projectId = "other";
      assertPaResult(completed.response, completed.request);
    }],
    ["unrelated revision", () => {
      completed.response.body.revision = 99;
      assertPaResult(completed.response, completed.request);
    }],
    ["missing criterion evidence", () => {
      completed.response.body.criteria.pop();
      assertPaResult(completed.response, completed.request);
    }],
  ];
  for (const [name, act] of cases) {
    assert.throws(act, Error, name);
  }

  // Event pages must be contiguous and resume from the cursor the caller already holds.
  const events = structuredClone(examples.events!);
  const page = events.response.body as unknown as { events: Array<{ seq: number }>; next: { seq: number } };
  const before = structuredClone(events.response);
  page.events[page.events.length - 1]!.seq += 1;
  assert.throws(() => assertPaResult(events.response, events.request), /Invalid PA event stream/);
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
    assert.throws(() => parsePaJson(bad), /Invalid PA JSON/, bad);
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
      return { apiVersion: "software-factory/pa-v0.11", kind: "PAError", requestId: message.requestId, scope, body: { op: "get", requirementId: body.requirementId, code: "not_found" } } as PaReply;
    }
    if (body.op === "events") {
      return reply({ events: body.after.seq === seq ? [] : [{ seq, eventId: "c" + seq }], next: { seq, token: "c" + seq } }) as PaReply;
    }
    if (body.op === "exceptions") return reply({ items: [] }) as PaReply;
    return reply({ intent, status, criteria: [], cursor: { seq, token: "c" + seq } }) as PaReply;
  };
  return { sent, store, request: (body: unknown) => respond(body) };
}

test("PA emits only contract-valid envelopes and refuses a contract-invalid intent before sending", async t => {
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
