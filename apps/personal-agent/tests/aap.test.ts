import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import type { Outcome } from "../src/adapter.ts";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { aap } from "../src/aap.ts";

const plan = { startUrl: "http://127.0.0.1:49001/probe", provider: "fixture", button: "#go", result: "#done", expected: "Ready" };
const op = "synthetic-id", traceId = "test-trace-1234";
const steps = [{ op: "click", selector: "#go" }, { op: "wait", selector: "#done" }, { op: "read", selector: "#done", text: "Ready" }];
const allow = () => {};
const fingerprint = (o: object) => JSON.stringify(o);

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pa-aap-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, "synthetic.sqlite");
  const dir = join(root, "shared");
  mkdirSync(dir);
  const env = { PA_AAP_MCP: root, AAP_STATE_DB: dbPath, AAP_BROWSER_TASK_CONFIG: join(root, "local.json"),
    PA_LEASE_TOKEN: "synthetic", UNRELATED_SECRET: "synthetic" };
  for (const [name, value] of Object.entries(env)) {
    const previous = process.env[name];
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
    process.env[name] = value;
  }
  const hub = join(dir, "hub-stdio.mjs");
  writeFileSync(hub, "export const hooks = {}; export function createStdioMcpChild(...args) { return hooks.open(...args); }");
  writeFileSync(join(dir, "state-kernel.mjs"), "export const resolveStateDbPath = env => env.AAP_STATE_DB; export const computeActionFingerprint = JSON.stringify;");
  writeFileSync(join(dir, "aap-paths.mjs"), "export const resolveBrowserConfigPath = env => env.AAP_BROWSER_TASK_CONFIG;");
  const { hooks } = await import(pathToFileURL(hub).href);
  const controller = new AbortController();
  const signals: number[] = [];
  let sent = 0, closed = 0;
  const record = (state: string, args: { startUrl: string; steps: object[] }) => {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("CREATE TABLE IF NOT EXISTS operations (operation_id TEXT PRIMARY KEY, domain, target, binding_hash, state, effect, trace_id)");
      const hash = fingerprint({ domain: "browser", target: args.startUrl, steps: args.steps });
      db.prepare("INSERT OR REPLACE INTO operations VALUES (?, 'browser', ?, ?, ?, ?, ?)").run(op, args.startUrl, hash, state, state, traceId);
    } finally { db.close(); }
  };
  hooks.open = (_entry: string, { env }: { env: NodeJS.ProcessEnv }) => {
    assert.equal(env.AAP_STATE_DB, dbPath);
    assert.equal(env.PA_LEASE_TOKEN, undefined);
    assert.equal(env.UNRELATED_SECRET, undefined);
    return {
      async callTool(name: string, args: any, options: any) {
        assert.equal(name, "browser_batch");
        assert.equal(args.operationId, op);
        assert.equal(args.humanize, "natural");
        assert.equal(args.keepOpen, false);
        assert.equal(args.keepSession, false);
        assert.equal(options.signal, controller.signal);
        options.onRequestId(17);
        sent++;
        return hooks.reply(args);
      },
      cancelRequest(id: number) { signals.push(id); },
      close() { closed++; },
    };
  };
  hooks.reply = (args: any) => {
    assert.deepEqual(args.steps, steps);
    record("applied", args);
    return { structuredContent: { operationId: op, traceId, provider: plan.provider, effect: "applied", url: plan.startUrl,
      humanize: { preset: "natural" }, tabCleanup: { status: "closed" }, steps } };
  };
  const trace = (tabCleanup: string) => {
    const folder = join(root, "browser-recovery", "traces");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, traceId + ".jsonl"), JSON.stringify({ event: "task_failed", tool: "browser_batch", provider: plan.provider, tabCleanup }));
  };
  return { hooks, dbPath, controller, record, trace, signals, counts: () => [sent, closed] };
}

test("AAP limits trusted plans to a loopback fixture with two ID selectors", () => {
  aap.validate(plan);
  for (const startUrl of ["https://127.0.0.1:8900", "http://127.0.0.1", "http://127.0.0.1:80@example.org", "http://user@127.0.0.1:9000",
    "http://127.1:9000", plan.startUrl + "?q=x", plan.startUrl + "#hash", plan.startUrl + "/../special"]) {
    assert.throws(() => aap.validate({ ...plan, startUrl }));
  }
  for (const change of [{ button: "#x, #y" }, { result: ":root" }, { steps }, { waitMs: 15001 }, { waitMs: -1 }, { expected: "  " }]) {
    assert.throws(() => aap.validate({ ...plan, ...change }));
  }
});

test("AAP completion binds the original operation and read proof, with no re-dispatch during reconciliation", async t => {
  const f = await fixture(t);
  assert.equal((await aap.inspect(plan, op)).status, "paused");
  assert.equal(existsSync(f.dbPath), false);
  const result = await aap.run(plan, op, f.controller.signal, allow);
  assert.equal(result.status, "completed");
  assert.equal(result.evidence?.readText, "Ready");
  assert.deepEqual(await aap.inspect(plan, op, result), result);
  assert.equal((await aap.inspect(plan, op)).status, "paused");
  for (const k of ["traceId", "readText", "provider", "operationId", "tabCleanup", "bindingHash"]) {
    const tampered: Outcome = { ...result, evidence: { ...result.evidence, [k]: "forged" } };
    assert.equal((await aap.inspect(plan, op, tampered)).status, "paused");
  }
  assert.equal((await aap.inspect({ ...plan, button: "#changed" }, op, result)).status, "paused");
  assert.equal((await aap.run(plan, op, f.controller.signal, allow)).status, "paused");
  assert.deepEqual(f.counts(), [1, 1]);
});

test("AAP rechecks access after handshake and does not send a stale write", async t => {
  const f = await fixture(t);
  let checks = 0;
  await assert.rejects(aap.run(plan, op, f.controller.signal, () => { if (++checks === 2) throw Error("fenced"); }), /fenced/);
  assert.deepEqual(f.counts(), [0, 1]);
});

test("AAP cancellation sends the active RPC ID and waits for ledger transition and tab cleanup", async t => {
  const f = await fixture(t);
  const waiting = { ...plan, waitMs: 5000 };
  f.hooks.reply = (args: any) => {
    assert.deepEqual(args.steps, [{ op: "wait", ms: 5000 }, ...steps]);
    f.record("dispatching", args);
    f.controller.abort();
    setTimeout(() => { f.trace("closed"); f.record("not_dispatched", args); }, 20);
    throw Error("suppressed reply");
  };
  const result = await aap.run(waiting, op, f.controller.signal, allow);
  assert.deepEqual(f.signals, [17]);
  assert.deepEqual(f.counts(), [1, 1]);
  assert.equal(result.status, "cancelled");
  assert.equal(result.evidence?.effect, "not_dispatched");
  f.trace("unverified");
  assert.equal((await aap.inspect(waiting, op, result)).status, "paused");
  f.record("unknown", { ...waiting, steps: [{ op: "wait", ms: 5000 }, ...steps] });
  assert.equal((await aap.inspect(waiting, op, result)).status, "paused");
});

test("AAP refuses a successful RPC with mismatched text and never replays an unconfirmed write", async t => {
  const f = await fixture(t);
  const reply = f.hooks.reply;
  f.hooks.reply = (args: unknown) => {
    const { structuredContent } = reply(args);
    return { structuredContent: { ...structuredContent, steps: [...steps.slice(0, -1), { op: "read", text: "Ready?" }] } };
  };
  const unconfirmed = await aap.run(plan, op, f.controller.signal, allow);
  assert.equal(unconfirmed.status, "paused");
  assert.equal(unconfirmed.evidence, undefined);
  assert.equal((await aap.inspect(plan, op, unconfirmed)).status, "paused");
  assert.equal((await aap.run(plan, op, f.controller.signal, allow)).status, "paused");
  assert.deepEqual(f.counts(), [1, 1]);
});

test("AAP cancellation before handoff never starts a child or produces a ledger entry", async t => {
  const f = await fixture(t);
  f.controller.abort();
  const outcome = await aap.run(plan, op, f.controller.signal, allow);
  assert.equal(outcome.status, "cancelled");
  assert.equal(outcome.evidence?.effect, "not_dispatched");
  assert.equal(existsSync(f.dbPath), false);
  assert.deepEqual(f.counts(), [0, 0]);
});

test("only an authentic, unique commit for the original click can resolve an unknown or lost applied reply", async t => {
  const f = await fixture(t);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  assert.throws(() => aap.validate({ ...plan, receiptKey: "bad" }));
  const bound = { ...plan, receiptKey: publicKey.export({ format: "jwk" }).x! };
  const base = { schema: "pa-receipt-v1", operationId: op, target: plan.startUrl, button: plan.button,
    status: "committed", count: 1, result: plan.expected, receiptId: "commit-1" };
  const signed = (change = {}) => {
    const data = { ...base, ...change };
    return { ...data, signature: sign(null, Buffer.from(JSON.stringify(Object.values(data))), privateKey).toString("base64url") };
  };
  let response = () => Response.json(signed());
  let queries = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    queries++;
    assert.equal(url, plan.startUrl + "/receipts/" + op);
    assert.equal(init.redirect, "error");
    assert.equal(init.method, "GET");
    return response();
  });
  const inspect = (prev?: Outcome) => aap.inspect(bound, op, prev);
  const traceFile = join(process.env.PA_AAP_MCP!, "browser-recovery", "traces", traceId + ".jsonl");
  const trace = (cleanup: string) => {
    f.trace(cleanup);
    writeFileSync(traceFile, [
      { event: "task_started", tool: "browser_batch", replayUrl: plan.startUrl, humanizePreset: "natural" },
      { event: "page_navigated", url: plan.startUrl },
      { event: "batch_step", op: "click", ok: true, stepSpec: { selector: plan.button } },
      { event: "task_failed", tool: "browser_batch", provider: plan.provider, tabCleanup: cleanup },
    ].map(e => JSON.stringify(e)).join("\n"));
  };
  const record = (state: string) => f.record(state, { ...plan, steps });
  trace("closed");
  for (const state of ["reserved", "dispatching", "not_dispatched", "approval_required"]) {
    record(state);
    assert.notEqual((await inspect()).status, "completed");
  }
  record("unknown");
  trace("unverified"); assert.equal((await inspect()).status, "paused");
  assert.equal(queries, 0);
  trace("closed");
  for (const wrong of [{ operationId: "other" }, { count: 2 }, { status: "pending" }, { result: "Wrong" },
    { target: plan.startUrl + "2" }, { button: "#other" }, { schema: "v2" }]) {
    response = () => Response.json(signed(wrong));
    assert.equal((await inspect()).status, "paused");
  }
  response = () => Response.json({ ...signed(), receiptId: "forged" });
  assert.equal((await inspect()).status, "paused");
  response = () => new Response(null, { status: 404 });
  assert.equal((await inspect()).status, "paused");
  response = () => Response.json(signed());
  const otherKey = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x;
  assert.equal((await aap.inspect({ ...plan, receiptKey: otherKey }, op)).status, "paused");
  const done = await inspect({ status: "cancel_requested" });
  assert.equal(done.status, "completed");
  assert.equal(done.evidence?.receiptId, "commit-1");
  assert.equal(done.evidence?.effect, "unknown");
  assert.equal(done.evidence?.readText, undefined);
  assert.deepEqual(await inspect(done), done);
  response = () => Response.json(signed({ receiptId: "substituted" }));
  assert.equal((await inspect(done)).status, "paused");
  response = () => Response.json(signed());
  record("applied");
  assert.equal((await inspect()).status, "completed");
  assert.deepEqual(f.counts(), [0, 0]);
});
