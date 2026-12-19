import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { deliverBundle } from "../src/bundle.ts";
import type { Task } from "../src/store.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const audio = "master", report = JSON.stringify({ output_sha256: sha(audio) });
function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "pa-bundle-"));
  const url = process.env.PA_ACP_URL;
  process.env.PA_ACP_URL = "http://127.0.0.1:31111";
  t.after(() => {
    if (url === undefined) delete process.env.PA_ACP_URL; else process.env.PA_ACP_URL = url;
    rmSync(home, { recursive: true, maxRetries: 3 });
  });
  const master = { projectId: "p", jobId: "j", runId: "r", sourceSha256: sha("source"),
    audioId: "a", audioSha256: sha(audio), reportId: "m", reportSha256: sha(report) };
  const acceptance = { operationId: "aap", receiptId: "receipt", signature: "x".repeat(86),
    commitCount: 1, businessResult: "private " + sha(audio), target: process.env.PA_ACP_URL };
  const tasks = (["acp", "aap"] as const).map((system): Task => {
    const evidence = system === "acp" ? master : acceptance;
    return { id: system, goalId: "g", title: "private", owner: system, dependsOn: system === "acp" ? [] : ["acp"],
      version: 1, status: "completed", evidence: [evidence], delegation: { system, operationId: system,
        planDigest: sha(system), receipt: { status: "completed", evidence } } };
  });
  const server = { body: audio, role: "test", size: audio.length, calls: 0 };
  t.mock.method(globalThis, "fetch", (input: string, init: RequestInit) => {
    server.calls++;
    assert.equal(init.redirect, "error");
    assert.equal(new URL(input).origin, process.env.PA_ACP_URL);
    switch (new URL(input).pathname) {
      case "/healthz": return Response.json({ ok: true, service: "acp-runtime", instance_role: server.role });
      case "/materials-v2/a": return Response.json({ project_id: "p", material_id: "a", type_id: "audio",
        size_bytes: server.size, sha256: sha(audio) });
      case "/materials-v2/m": return Response.json({ project_id: "p", material_id: "m", type_id: "structured-data",
        size_bytes: report.length, sha256: sha(report) });
      case "/materials/a/download": return new Response(server.body);
      case "/materials/m/download": return new Response(report);
      default: throw Error("unexpected_request");
    }
  });
  const root = join(home, "deliveries");
  return { home, root, server, acceptance, tasks, deliver: (guard = () => {}) => deliverBundle(home, "g", tasks, guard) };
}

test("concurrent exports converge and replay verifies every byte offline", async t => {
  const { root, server, deliver, acceptance } = setup(t);
  const [first, second] = await Promise.all([deliver(), deliver()]);
  assert.deepEqual(first, second);
  assert.deepEqual(readdirSync(root), [first.bundleId]);
  const dir = join(root, first.bundleId);
  const json = readFileSync(join(dir, "manifest.json"), "utf8");
  assert.equal(sha(json), first.manifestSha256);
  assert.ok(json.includes(acceptance.signature) && json.includes(sha(audio)));
  assert.doesNotMatch(json, /private|http:/);
  assert.equal(readFileSync(join(dir, "measurement.json"), "utf8"), report);
  const calls = server.calls;
  assert.deepEqual(await deliver(), first);
  assert.equal(server.calls, calls);
  acceptance.receiptId = "changed";
  await assert.rejects(deliver());
  acceptance.receiptId = "receipt";
  const file = join(dir, "master.wav");
  linkSync(file, join(root, "link"));
  await assert.rejects(deliver());
  rmSync(join(root, "link"));
  writeFileSync(file, "broken");
  await assert.rejects(deliver());
  assert.equal(readFileSync(file, "utf8"), "broken");
  assert.deepEqual(readdirSync(root), [first.bundleId]);
});

test("rejects unsafe or unbound evidence, changed downloads and access loss before publish", async t => {
  const { root, server, deliver, acceptance } = setup(t);
  acceptance.businessResult = sha("other");
  await assert.rejects(deliver());
  assert.equal(server.calls, 0);
  acceptance.businessResult = sha(audio);
  server.role = "production";
  await assert.rejects(deliver());
  server.role = "isolated";
  server.size++;
  await assert.rejects(deliver());
  server.size--;
  server.body = "broken";
  await assert.rejects(deliver());
  server.body = audio;
  server.calls = 0;
  await assert.rejects(deliver(() => { if (server.calls >= 5) throw Error("expired"); }), /expired/);
  assert.deepEqual(readdirSync(root), []);
});

test("rejects a redirected delivery directory", async t => {
  const { home, root, deliver } = setup(t);
  const other = join(home, "other");
  mkdirSync(other);
  symlinkSync(other, root, "junction");
  await assert.rejects(deliver());
  assert.deepEqual(readdirSync(other), []);
});

test("checks the current evidence and refuses a linked home before downloading", async t => {
  const { home, tasks, server, deliver } = setup(t);
  const alias = join(home, "alias");
  const other = join(home, "other");
  mkdirSync(other);
  symlinkSync(other, alias, "junction");
  await assert.rejects(deliverBundle(alias, "g", tasks, () => {}));
  tasks[1]!.evidence = [{ receiptId: "different" }];
  await assert.rejects(deliver());
  assert.equal(server.calls, 0);
});

test("verify-only never recreates a missing delivery", async t => {
  const { home, server, tasks } = setup(t);
  await assert.rejects(deliverBundle(home, "g", tasks, () => {}, true));
  assert.equal(server.calls, 0);
});

function engineering(t: TestContext) {
  const { home, tasks, root, server } = setup(t);
  const plan = { projectId: "p", nodeId: "node", sourceId: "input", sourceSha256: sha("source") };
  Object.assign(tasks[0]!.evidence[0] as object, plan);
  tasks[0]!.dependsOn = ["code"];
  const criteria = ["one", "two"].map(criterionId => ({
    criterionId, runId: "build", receiptDigest: sha("receipt"), local: { status: "passed", evidenceRef: sha(criterionId) },
    delivery: { status: "unknown" }, live: { status: "unknown" },
  }));
  tasks.unshift({ id: "code", goalId: "g", title: "private", owner: "hq", dependsOn: [], version: 1,
    status: "completed", evidence: criteria, delegation: { system: "sf", requirementId: "req", revision: 1,
      idempotencyKey: "req", scope: { factoryId: "factory", projectId: "proj", callerId: "hq" },
      intent: { goal: "private", deliveryTarget: { level: "local" },
        acceptance: criteria.map(({ criterionId }) => ({ criterionId, text: "private" })) } } });
  const handoff = { plan, candidateSha256: sha(JSON.stringify(plan)) };
  return { home, tasks, root, server, handoff,
    deliver: (verify = false) => deliverBundle(home, "g", tasks, () => {}, verify, handoff) };
}

test("SF handoff exports only normalized plan and traceable local proof, with offline conflict detection", async t => {
  const { root, deliver, handoff, server } = engineering(t);
  const expected = { ...handoff.plan };
  Object.assign(handoff.plan, { extra: "private" });
  const [result, concurrent] = await Promise.all([deliver(), deliver()]);
  assert.deepEqual(result, concurrent);
  assert.deepEqual(readdirSync(root), [result.bundleId]);
  const dir = join(root, result.bundleId);
  assert.deepEqual(readdirSync(dir).sort(), ["manifest.json", "master-plan.json", "master.wav", "measurement.json"]);
  const file = join(dir, "master-plan.json");
  const bytes = readFileSync(file, "utf8");
  assert.deepEqual(JSON.parse(bytes), expected);
  const manifest = readFileSync(join(dir, "manifest.json"), "utf8");
  assert.doesNotMatch(manifest, /private|http:/);
  assert.equal(sha(manifest), result.manifestSha256);
  const { software } = JSON.parse(manifest);
  assert.notEqual(software.candidateSha256, software.masterPlanSha256);
  assert.deepEqual(software, { taskId: "code", requirementId: "req", revision: 1, runId: "build",
    receiptDigest: sha("receipt"), candidateSha256: handoff.candidateSha256, masterPlanSha256: sha(bytes),
    criteria: ["one", "two"].map(criterionId => ({ criterionId, evidenceRef: sha(criterionId) })) });
  const calls = server.calls;
  assert.deepEqual(await deliver(true), result);
  const raw = handoff.candidateSha256;
  handoff.candidateSha256 = sha("changed");
  await assert.rejects(deliver(true), /bundle_conflict/);
  handoff.candidateSha256 = raw;
  writeFileSync(file, bytes.replace("node", "mode"));
  await assert.rejects(deliver(), /bundle_conflict/);
  assert.equal(server.calls, calls);
});

test("SF export requires a current linear chain, complete local proof and the exact ACP input before any download", async t => {
  const { home, tasks, server, handoff, deliver } = engineering(t);
  await assert.rejects(deliverBundle(home, "g", tasks, () => {}));
  await assert.rejects(deliverBundle(home, "g", tasks.slice(1), () => {}, false, handoff));
  for (const field of Object.keys(handoff.plan) as (keyof typeof handoff.plan)[]) {
    const original = handoff.plan[field];
    handoff.plan[field] = sha("wrong");
    await assert.rejects(deliver(), /bundle_plan/);
    handoff.plan[field] = original;
  }
  const invalid: ((chain: Task[]) => void)[] = [
    c => { c[0]!.status = "running"; },
    c => { c[0]!.goalId = "other"; },
    c => { c[0]!.dependsOn = ["other"]; },
    c => { c[1]!.dependsOn = []; },
    c => { c[2]!.dependsOn = ["code"]; },
    c => { c[2]!.delegation = c[1]!.delegation; },
    c => { c[0]!.evidence.pop(); },
    c => { c[0]!.evidence[1] = c[0]!.evidence[0]; },
    c => { Object.assign(c[0]!.evidence[1] as object, { receiptDigest: sha("other") }); },
    c => { Object.assign(c[0]!.evidence[1] as object, { local: { status: "failed", evidenceRef: sha("two") } }); },
  ];
  for (const mutate of invalid) {
    const chain = structuredClone(tasks);
    mutate(chain);
    await assert.rejects(deliverBundle(home, "g", chain, () => {}, false, handoff));
  }
  assert.equal(server.calls, 0);
});
