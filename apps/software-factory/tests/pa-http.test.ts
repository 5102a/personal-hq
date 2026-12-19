import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { assertPaRequest, assertPaResult, paPath } from "../src/pa/protocol.js";
import { startPaServer } from "../src/pa/http.js";

const examples = JSON.parse(readFileSync(new URL("../../docs/examples/pa-v0.11.json", import.meta.url), "utf8"));

test("PA validates both directions and binds results to the original request", () => {
  for (const { request, response } of Object.values(examples) as any[]) {
    assertPaRequest(request);
    assertPaResult(response, request);
    assert.throws(() => assertPaResult(request, request));
    assert.throws(() => assertPaResult({ ...response, requestId: "other" }, request));
  }
  const { request, response } = structuredClone(examples.completed);
  response.body.criteria.pop();
  assert.throws(() => assertPaResult(response, request));
  const bad = structuredClone(examples.submit.request);
  bad.body.intent.acceptance[1] = bad.body.intent.acceptance[0];
  assert.throws(() => assertPaRequest(bad));
});

test("PA requires a fresh scoped grant and exact POST route before dispatch", async t => {
  const { request, response } = examples.submit;
  const token = randomUUID();
  let grants = [{ token, scope: request.scope, operations: ["submit"] }];
  let calls = 0;
  const server = await startPaServer({ grants: () => grants, handle: () => { calls++; return response; } });
  t.after(server.close);
  const path = "/api/pa/v0.11/factories/sample/projects/demo/requirements/submit";
  assert.equal(paPath(request), path);
  const raw = JSON.stringify(request);
  const post = async (body = raw, url = path, key: string = token) => (await fetch(server.url + url, {
    method: "POST", headers: { "content-type": "application/json", ...(key && { authorization: "Bearer " + key }) }, body,
  })).status;
  assert.equal(await post(raw, path, ""), 401);
  assert.equal(await post(raw, path, randomUUID()), 401);
  assert.equal(await post(raw, path + "?ignored"), 400);
  assert.equal(await post(raw.replace("pa-demo", "another")), 403);
  assert.equal(await post(raw.replace('"op":', '"op":"cancel","op":')), 400);
  assert.equal(await post(raw.replace('"goal":', '"executor":"admin","goal":')), 400);
  assert.equal(await post(raw.replace('"goal":', '"g\\u006fal":"other","goal":')), 400);
  assert.equal(await post(raw.replace('"expectedRevision":0', '"expectedRevision":1e-999')), 400);
  assert.equal(await post(raw.replace('"goal":', '"__proto__":{},"goal":')), 400);
  assert.equal(await post(raw.replace('sample', 'other'), path.replace('sample', 'other')), 403);
  assert.equal(await post(raw.replace('demo', 'other'), path.replace('demo', 'other')), 403);
  assert.equal(await post(raw, "/api/requirements/decompose"), 400);
  assert.equal(await post(), 200);
  grants[0]!.operations = ["get"];
  assert.equal(await post(), 403);
  grants = [];
  assert.equal(await post(), 401);
  assert.equal(calls, 1);
});

test("PA suppresses private exceptions and malformed replies, maps contract conflicts", async t => {
  const { request, response } = examples.conflict;
  const token = randomUUID();
  const replies = [response, { ...response, detail: token }, { ...response, scope: { ...request.scope, callerId: "another" } }];
  const server = await startPaServer({
    grants: () => [{ token, scope: request.scope, operations: ["submit"] }],
    handle: () => { if (!replies.length) throw Error(token); return replies.shift(); },
  });
  t.after(server.close);
  for (const status of [409, 503, 503, 503]) {
    const res = await fetch(server.url + paPath(request), {
      method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    assert.equal(res.status, status);
    const text = await res.text();
    assert.ok(!text.includes(token));
    assertPaResult(JSON.parse(text), request);
  }
});

test("PA rejects ambiguous grants and prevents overreporting capabilities", async t => {
  const { request, response } = examples.capabilities;
  const token = randomUUID();
  const grant = { token, scope: request.scope, operations: ["capabilities"] };
  let grants = [grant, grant];
  let hits = 0;
  const server = await startPaServer({
    grants: () => grants,
    handle: () => { hits++; return response; },
  });
  t.after(server.close);
  const url = server.url + paPath(request);
  const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
  const post = () => fetch(url, { method: "POST", headers, body: JSON.stringify(request) });
  assert.equal((await post()).status, 401);
  grants = [grant];
  assert.equal((await fetch(url, { headers })).status, 405);
  assert.equal((await post()).status, 503);
  assert.equal(hits, 1);
});

test("PA rechecks the token, scope, operation and advertised capabilities after asynchronous work", async t => {
  const { request, response } = examples.capabilities;
  const token = randomUUID();
  const grant = { token, scope: request.scope, operations: response.body.operations };
  let grants = [grant];
  let revoke: () => void;
  const server = await startPaServer({
    grants: () => grants,
    handle: async () => {
      await Promise.resolve();
      revoke();
      return response;
    },
  });
  t.after(server.close);
  for (const [replacement, status] of [
    [[], 401],
    [[{ ...grant, scope: { ...grant.scope, projectId: "other" } }], 403],
    [[{ ...grant, operations: ["get"] }], 403],
    [[{ ...grant, operations: ["capabilities"] }], 403],
  ] as [typeof grants, number][]) {
    grants = [grant];
    revoke = () => { grants = replacement; };
    const res = await fetch(server.url + paPath(request), {
      method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    assert.equal(res.status, status);
    assert.ok(!(await res.text()).includes("operations"));
  }
});
