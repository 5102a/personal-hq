import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CheckpointStore } from "../src/delivery/checkpoint-store.js";
import { createFactoryKernel } from "../src/kernel/kernel.js";
import { startFactoryServer } from "../src/server/index.js";

const { checkpointMarkup, createFlowBoard } = await import(new URL("../../web/compositions.js", import.meta.url).href);
const scope = { factoryId: "demo", projectId: "alpha", requirementId: "feature", cycleId: "cycle-one" };
const escapeText = (value: unknown) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

test("checkpoint HTTP is scoped, authenticated and read-only for legacy and populated projects", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-checkpoints-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kernel = createFactoryKernel({ homeDir: path.join(root, "home"), autoSeedDefaultFactory: false });
  const factory = kernel.factories.create({ id: scope.factoryId, preset: "minimal", transportMode: "local-only" });
  for (const id of [scope.projectId, "other"]) kernel.projects.upsert({ id, repo: root }, factory.id);
  const sibling = kernel.factories.create({ id: "second", preset: "minimal", transportMode: "local-only" });
  kernel.projects.upsert({ id: scope.projectId, repo: root }, sibling.id);
  const server = await startFactoryServer({ kernel, port: 0, writeDescriptor: false });
  try {
    const url = server.url + "/api/v2/factories/demo/projects/alpha/checkpoints";
    const headers = { "x-sf-token": server.token };
    const snapshot = () => fs.readdirSync(factory.runsDir, { recursive: true, encoding: "utf8" }).sort().map(file => {
      const stat = fs.statSync(path.join(factory.runsDir, file));
      return [file, stat.size, stat.mtimeMs];
    });
    assert.match(await (await fetch(server.url)).text(), /id="flow-checkpoints"[^>]*hidden/);
    const initial = snapshot();
    assert.deepEqual(await (await fetch(url, { headers })).json(), { checkpoints: [] });
    assert.deepEqual(snapshot(), initial);
    const store = new CheckpointStore(factory.runsDir, scope);
    store.request("development", "b".repeat(64), "historical material");
    store.request("development", "a".repeat(64), "two checks");
    const before = snapshot();
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(url, { headers: { ...headers, Origin: "https://example.invalid" } })).status, 403);
    assert.equal((await fetch(url + "?approved=true", { headers })).status, 400);
    assert.equal((await fetch(url + "/approve", { headers, method: "POST" })).status, 404);
    for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
      assert.equal((await fetch(url, { method, headers, body: JSON.stringify({ approved: true }) })).status, 405);
    }
    assert.deepEqual(await (await fetch(url.replace("/alpha/", "/other/"), { headers })).json(), { checkpoints: [] });
    assert.deepEqual(await (await fetch(url.replace("/demo/", "/second/"), { headers })).json(), { checkpoints: [] });
    const response = await fetch(url, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const data = await response.json();
    assert.equal(data.checkpoints.length, 1);
    assert.equal(data.checkpoints[0].current.development.status, "pending");
    assert.equal(data.checkpoints[0].current.development.summary, "two checks");
    assert.deepEqual(data.checkpoints, JSON.parse(JSON.stringify(kernel.checkpoints.list({ factoryId: factory.id, projectId: scope.projectId }))));
    assert.ok(!JSON.stringify(data).includes(root));
    assert.doesNotMatch(JSON.stringify(data), /historical material|"history"|"actorId"|"evidenceRef"/);
    assert.deepEqual(snapshot(), before);

    const row = store.read().current.development!;
    store.decide({
      ...scope, stage: "development", requestId: row.requestId, subjectDigest: row.subjectDigest,
      source: "human", decision: "approved", actorId: "fixture-approver", evidenceRef: "fixture-proof",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const decided = snapshot();
    const approval = await (await fetch(url, { headers })).json();
    assert.equal(approval.checkpoints[0].current.development.status, "approved");
    assert.equal(approval.checkpoints[0].interventionCount, 1);
    assert.doesNotMatch(JSON.stringify(approval), /fixture-approver|fixture-proof|"decision"|"history"/);
    assert.deepEqual(snapshot(), decided);
  } finally {
    await server.close();
  }
});

test("checkpoint presentation distinguishes approvals from completion and escapes materials and grouped exceptions", () => {
  const stage = { requestedAt: "now", subjectDigest: "digest", summary: "<script>data</script>" };
  const record = {
    ...scope, requirementId: "<feature>", interventionCount: 3, exceptions: [{ reason: "<reason>", nodes: ["<node>"] }],
    current: {
      release: { ...stage, status: "pending" },
      merge: { ...stage, status: "approved" },
      development: { ...stage, status: "completed" },
    },
  };
  assert.equal(checkpointMarkup([], escapeText, String), "");
  const html = checkpointMarkup([record], escapeText, String);
  assert.match(html, /开发前[\s\S]*已确认完成[\s\S]*合码前[\s\S]*已批准[\s\S]*上线前[\s\S]*待人工决策/);
  assert.match(html, /人工干预 3 次/);
  assert.match(html, /1 项待人工决策 · 1 组例外/);
  assert.match(html, /&lt;script&gt;data/);
  assert.match(html, /&lt;reason&gt;[\s\S]*&lt;node&gt;/);
  assert.doesNotMatch(html, /<(?:form|input|button|script|feature|reason|node)\b/i);
  const missing = checkpointMarkup([{ ...record, current: {} }], escapeText, String);
  assert.equal(missing.match(/待准备/g)?.length, 3);
  const ordered = checkpointMarkup([
    { ...record, requirementId: "finished", current: {}, exceptions: [] },
    { ...record, requirementId: "exception", current: {} },
    { ...record, requirementId: "pending-review" },
  ], escapeText, String);
  assert.match(ordered, /pending-review[\s\S]*exception[\s\S]*finished/);
});

test("switching projects clears approval information before the next read and drops stale responses", async t => {
  const requests: Array<(data: unknown) => void> = [];
  const element = () => ({
    value: "", innerHTML: "", textContent: "", hidden: false, classList: { toggle() {} },
    replaceChildren() { this.innerHTML = this.textContent = ""; },
  });
  const ids = ["project", "refresh", "notice", "list", "count", "detail", "checkpoints"];
  const controls = new Map(ids.map(id => ["flow-" + id, element()]));
  const original = Object.getOwnPropertyDescriptor(globalThis, "document");
  Reflect.set(globalThis, "document", { getElementById: (id: string) => controls.get(id), querySelectorAll: () => [] });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "document", original);
    else Reflect.deleteProperty(globalThis, "document");
  });
  const board = createFlowBoard({
    api(method: string, url: string, body: unknown, options: { sendAuthOnGet: boolean }) {
      assert.equal(method, "GET");
      assert.equal(body, undefined);
      assert.equal(options.sendAuthOnGet, true);
      return url.endsWith("/checkpoints") ? new Promise(resolve => requests.push(resolve)) : { flows: [] };
    },
    esc: escapeText, fmtTime: String,
  });
  const box = controls.get("flow-checkpoints")!;
  const load = async (id: string) => {
    controls.get("flow-project")!.value = id;
    await board.load();
  };
  const record = { ...scope, current: {}, exceptions: [], interventionCount: 0 };
  board.reset(scope.factoryId);
  await load("alpha");
  await load("other");
  requests[1]!({ checkpoints: [{ ...record, projectId: "other", requirementId: "second" }] });
  await Promise.resolve();
  assert.match(box.innerHTML, /second/);
  requests[0]!({ checkpoints: [record] });
  await Promise.resolve();
  assert.doesNotMatch(box.innerHTML, /feature/);
  await load("alpha");
  assert.equal(box.hidden, true);
  assert.equal(box.innerHTML, "");
  requests[2]!({ checkpoints: [{ ...record, projectId: "other", requirementId: "outside-scope" }] });
  await Promise.resolve();
  assert.match(box.innerHTML, /无法读取/);
  assert.doesNotMatch(box.innerHTML, /outside-scope/);
  await load("alpha");
  requests[3]!({ checkpoints: [] });
  await Promise.resolve();
  assert.equal(box.hidden, true);
});
