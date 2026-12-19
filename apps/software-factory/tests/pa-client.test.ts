import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Readable } from "node:stream";
import { createPaClient, readPaInput } from "../src/pa/client.js";

const examples = JSON.parse(readFileSync(new URL("../../docs/examples/pa-v0.11.json", import.meta.url), "utf8"));
const config = { url: "http://127.0.0.1:12345", token: "synthetic", scope: examples.submit.request.scope };
function fixture(...steps: (string | number | Error | object)[]) {
  const calls: any[] = [];
  const client = createPaClient({ ...config, fetch: async (url, init) => {
    const req = JSON.parse(String(init?.body));
    calls.push(req);
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer synthetic");
    assert.ok(String(url).startsWith(config.url + "/api/pa/v0.11/factories/sample/projects/demo/"));
    const step = steps.shift();
    if (step instanceof Error) throw step;
    if (typeof step === "number") return new Response("", { status: step });
    const message = typeof step === "string" ? examples[step].response : step;
    return Response.json({ ...message, requestId: (step as any)?.requestId ?? req.requestId },
      { status: (message as any)?.body.code === "not_found" ? 404 : (message as any)?.body.code === "cursor_expired" ? 410 : 200 });
  } });
  return { client, calls };
}

test("PA only contacts local origins and checks grants before submit", async () => {
  for (const url of ["https://example.invalid", "http://localhost/admin", "http://user@localhost"]) {
    assert.throws(() => createPaClient({ ...config, url }));
  }
  const { client, calls } = fixture({ ...examples.capabilities.response, requestId: undefined,
    body: { op: "capabilities", operations: ["capabilities"] } });
  await assert.rejects(client.request(examples.submit.request.body), /capability/);
  assert.equal(calls.length, 1);
});

const fault = (op: string, code: string) => ({ apiVersion: examples.submit.request.apiVersion, scope: config.scope,
  kind: "PAError", body: { op, code } });
const disconnect = new DOMException("lost", "TimeoutError");

test("submit loss checks state before one exact retry and never reports completion", async () => {
  const { client, calls } = fixture("capabilities", disconnect, fault("get", "not_found"), "retry");
  const result = await client.request(examples.submit.request.body);
  assert.equal(result.body.outcome, "accepted");
  assert.deepEqual(calls.map(c => c.body.op), ["capabilities", "submit", "get", "submit"]);
  assert.deepEqual(calls[1].body, calls[3].body);
  assert.notEqual(calls[1].requestId, calls[3].requestId);
});

test("an existing requirement stops automatic submission", async () => {
  const { client, calls } = fixture("capabilities", disconnect, "pending", "events");
  await assert.rejects(client.request(examples.submit.request.body), /reconciliation/);
  assert.deepEqual(calls.map(c => c.body.op), ["capabilities", "submit", "get", "events"]);
});

test("events reuses the acknowledged cursor, resyncs after expiry and checks exceptions", async () => {
  const { client, calls } = fixture("capabilities", disconnect, fault("events", "cursor_expired"), "pending",
    { ...examples.exceptions.response, requestId: undefined, body: { ...examples.exceptions.response.body, revision: 2, items: [] } }, "events");
  const result = await client.request(examples.events.request.body);
  assert.equal(result.recovery?.snapshot.body.status, examples.pending.response.body.status);
  assert.equal(result.body.next.seq, 8);
  assert.deepEqual(calls[1].body, calls[2].body);
  assert.deepEqual(calls.at(-1).body.after, examples.pending.response.body.cursor);
});

test("get rejects unrelated replies and missing live evidence", async () => {
  const broken = structuredClone(examples.completed.response);
  delete broken.requestId;
  delete broken.body.criteria[0].live.evidenceRef;
  for (const reply of [broken, examples.completed.response]) {
    await assert.rejects(fixture("capabilities", reply).client.request(examples.completed.request.body));
  }
});

test("PA input rejects duplicate fields, invalid UTF-8 and oversized bodies", async () => {
  for (const bad of [Buffer.from('{"op":"get","op":"list"}'), Buffer.from([34, 255, 34]),
    Buffer.from('"' + "x".repeat(1024 * 1024) + '"')]) {
    await assert.rejects(readPaInput(Readable.from([bad])));
  }
});

test("a sequence gap recovers using a fresh snapshot cursor", async () => {
  const gap = structuredClone(examples.events.response);
  delete gap.requestId;
  gap.body.events.shift();
  const { client, calls } = fixture("capabilities", gap, "pending",
    { ...examples.exceptions.response, requestId: undefined, body: { ...examples.exceptions.response.body, revision: 2, items: [] } }, "events");
  const result = await client.request({ ...examples.events.request.body, after: { seq: 4, token: "older" } });
  assert.deepEqual(calls.at(-1).body.after, examples.pending.response.body.cursor);
  assert.equal(result.recovery?.exceptions.body.revision, 2);
});

test("duplicate event identifiers cannot advance a cursor twice", async () => {
  const duplicate = structuredClone(examples.events.response);
  delete duplicate.requestId;
  duplicate.body.events[1].eventId = duplicate.body.events[0].eventId;
  await assert.rejects(fixture("capabilities", duplicate).client.request(examples.events.request.body), /duplicate/i);
});

test("the host can revoke a request while its capability check backs off", async () => {
  const { client, calls } = fixture(new TypeError("offline"), "capabilities");
  let checks = 0;
  await assert.rejects(client.request({ op: "capabilities" }, () => {
    if (++checks > 1) throw Error("lease expired");
  }), /lease expired/);
  assert.equal(checks, 2);
  assert.equal(calls.length, 1);
});
