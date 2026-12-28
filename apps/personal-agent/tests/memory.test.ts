import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectFactories, type HostProfile } from "../src/agentos.ts";

import { memoryResponse, projectMemory, reviewMemory, type RecallAction, type ReviewAction } from "../src/memory.ts";
// Pure protocol tests. No subprocess, catalog or AgentOS installation required.
const id = "0123456789abcdef0123456789abcdef";
const note = { id, source: "guide", revision: 1, text: "Run the smoke tests." };
const hit = { ...note, created: "2026-01-01T00:00:00.000Z" };
const search = { op: "search", query: "smoke" } as const;
const local = { mode: "local", calls: 0, hits: [hit] };
const deep = { ...search, deep: true };
const fallback = { ...local, mode: "local_fallback", calls: 1, reason: "scoring_failed" };
function reply(action: RecallAction | ReviewAction, row: unknown) {
  return memoryResponse(action, { status: 0, stdout: JSON.stringify(row), stderr: "" });
}

test("v1 action objects and strict versioned envelopes preserve all seven result types", () => {
  const cases: [RecallAction | ReviewAction, unknown][] = [
    [{ op: "status" }, { active: 0, can_propose: true, can_score: false }],
    [{ op: "propose", source: note.source, text: note.text }, { id, revision: 1, status: "pending" }],
    [{ op: "pending" }, { pending: [{ ...note, task: "issue", app: "assistant" }] }],
    [{ op: "review", id, accept: false }, { id, accepted: false }],
    [search, local], [{ op: "resolve", id }, hit], [{ op: "forget", id }, { forgotten: true }],
    [deep, { mode: "deep", calls: 1, hits: [{ ...hit, score: 0.7, hop: 0 }] }],
    [{ ...deep, allow_fallback: true }, fallback],
  ];
  for (const [action, data] of cases) {
    assert.deepEqual(reply(action, data), data);
    assert.deepEqual(reply(action, { version: 1, data }), data);
  }
});

test("malformed, non-object, cross-protocol and partial replies fail closed without parser text", () => {
  const invalid = { message: "memory_invalid_response" };
  for (const stdout of ["", "synthetic diagnostic", '{"hits":[', "null", "1", "[]", '"secret diagnostic"']) {
    assert.throws(() => memoryResponse(search, { status: 0, stdout, stderr: "" }), invalid);
  }
  for (const row of [{}, { version: 1 }, { data: local }, { version: "1", data: local },
    { version: 2, data: local }, { version: 1, data: null }, { version: 1, data: [] },
    { version: 1, data: local, error: "extra" }, { version: 1, data: { ...local, trace: [] } },
    { version: 1, status: "ok", request: "other" }, { jsonrpc: "2.0", result: local },
    { forgotten: true }, { hits: [] }]) {
    assert.throws(() => reply(search, row), invalid);
  }
});

test("hit, mode, call count and fallback fields are scoped to the request", () => {
  for (const row of [{ ...local, calls: 1 }, { ...local, mode: "remote" }, { ...local, hits: {} },
    { ...local, hits: Array(6).fill(hit) }, fallback]) {
    assert.throws(() => reply(search, row), { message: "memory_invalid_response" });
  }
  for (const item of [null, [], { ...hit, id: 1 }, { ...hit, revision: 1.1 }, { ...hit, created: "invalid" },
    { ...hit, source: "" }, { ...hit, text: " " }, { ...hit, text: "测".repeat(1400) }, { ...hit, score: 1 }]) {
    assert.throws(() => reply(search, { ...local, hits: [item] }), { message: "memory_invalid_response" });
  }
  for (const row of [local, fallback, { mode: "deep", calls: 1, hits: [{ ...hit, score: 2, hop: 0 }] },
    { mode: "deep", calls: 1, hits: [{ ...hit, score: 0.8, hop: 1 }] }]) {
    assert.throws(() => reply(deep, row), { message: "memory_invalid_response" });
  }
  assert.throws(() => reply({ ...deep, allow_fallback: true }, { ...fallback, reason: "diagnostic" }),
    { message: "memory_invalid_response" });
});

test("wrong decision, id, pending rows and status types cannot pass as valid receipts", () => {
  const cases: [RecallAction | ReviewAction, unknown][] = [
    [{ op: "status" }, { active: -1, can_propose: true, can_score: false }],
    [{ op: "status" }, { active: 1, can_propose: 1, can_score: false }],
    [{ op: "propose", source: "guide", text: "sample" }, { id, revision: 1, status: "active" }],
    [{ op: "pending" }, { pending: [note] }],
    [{ op: "review", id, accept: true }, { id, accepted: false }],
    [{ op: "resolve", id }, { ...hit, id: "a".repeat(32) }],
    [{ op: "forget", id }, { forgotten: false }],
  ];
  for (const [action, row] of cases) {
    assert.throws(() => reply(action, row), { message: "memory_invalid_response" });
  }
});

test("process failures map only to static codes without leaking child diagnostics", () => {
  const failed = { status: 2, stdout: "synthetic output", stderr: "synthetic diagnostic" };
  for (const stderr of ["synthetic diagnostic", '{"error":"internal_detail"}', '{"error":"__proto__"}',
    '{"error":"external_scoring_denied","detail":"diagnostic"}', '{"error":"proposal_denied"}']) {
    assert.throws(() => memoryResponse(search, { ...failed, stderr }), { message: "memory_denied" });
  }
  for (const code of ["memory_read_denied", "remote_scorer_disabled", "external_scoring_denied",
    "memory_missing", "memory_invalid_response", "memory_unavailable"]) {
    assert.throws(() => memoryResponse(search, { ...failed, stderr: JSON.stringify({ error: code }) }), { message: code });
  }
  for (const result of [{ ...failed, status: null }, { ...failed, error: new Error("synthetic diagnostic") }]) {
    assert.throws(() => memoryResponse(search, result), { message: "memory_unavailable" });
  }
});

test("catalog failures stay private and a missing factory registry may be written during lookup", t => {
  const temp = mkdtempSync(join(tmpdir(), "memory-contract-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const file = join(temp, "catalog.json");
  const host = { factoryHome: join(temp, "home"), projects: {}, binary: join(temp, "unused"), app: "demo" };
  const lookup = () => projectMemory(host, file, "demo", "planner", "task", { op: "status" });
  writeFileSync(file, "synthetic invalid catalog");
  assert.throws(lookup, { message: "memory_binding_changed" });
  const project = { id: "demo", factoryId: "demo", repo: temp, baseSha: "a".repeat(40), allowedPaths: ["src/**"],
    checks: [{ name: "sample", command: "git diff --check HEAD", timeoutSec: 10 }] };
  writeFileSync(file, JSON.stringify({ schema: "pa-projects-v1", callerId: "demo", projects: [project] }));
  const registry = join(host.factoryHome, "registry.yaml");
  assert.equal(existsSync(registry), false);
  assert.throws(lookup, { message: "memory_binding_changed" });
  assert.match(readFileSync(registry, "utf8"), /factories: \[\]/);
});

test("workers cannot request approval or external review", () => {
  const host = {} as HostProfile;
  assert.throws(() => projectMemory(host,"","a","reviewer","issue",{op:"search",query:"example",deep:true}),/review_offline/);
  assert.throws(() => projectMemory(host,"","a","planner","issue",{op:"forget"} as unknown as RecallAction),/operation_denied/);
  const changing = { op: "status", toJSON: () => ({ ...search, deep: true }) } as const;
  assert.throws(() => projectMemory(host,"","a","reviewer","issue",changing), { message: "review_offline" });
  assert.throws(() => projectMemory(host,"","a","planner","issue",null as unknown as RecallAction),
    { message: "memory_operation_denied" });
  assert.throws(() => reviewMemory(host,"","a",{op:"grant"} as unknown as ReviewAction),/operation_denied/);
});

// Integration only. Set an absolute path to the pinned AgentOS test build.
const bin = process.env.AGENTOS_TEST_BINARY;
test("factory to SDK: independent memory rights, offline scoring denial, approval, lookup, isolation and forgetting", {skip: !bin}, async t => {
  const temp = mkdtempSync(join(tmpdir(), "factory-binding-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const catalog = join(temp, "catalog.json");
  const profile: HostProfile = {
    binary: bin!, home: join(temp,"state"), app: "assistant", factoryHome: join(temp, "factories-home"),
    projects: {}, roles: {
      planner: { candidates: ["codex", "claude"] },
      builder: { candidates: ["codex"], required: "codex" },
      reviewer: { candidates: ["claude"] },
    },
  };
  const projects = ["alpha", "beta"].map(id => {
    const repo = join(temp, id);
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true }).trim();
    git("init", "--quiet");
    git("-c", "user.name=Synthetic", "-c", "user.email=synthetic@example.invalid", "-c", "commit.gpgSign=false",
      "commit", "--quiet", "--allow-empty", "-m", "sample");
    profile.projects[id] = { space: id, runsDir: join(temp, "runs", id), worktreesDir: join(temp, "trees", id) };
    return { repo, id, factoryId: id, baseSha: git("rev-parse", "HEAD"), allowedPaths: ["src/**"],
      checks: [{ name: "sample", command: "git diff --check HEAD", timeoutSec: 30 }], riskLevel: "yellow" };
  });
  writeFileSync(catalog, JSON.stringify({ schema: "pa-projects-v1", callerId: "assistant", projects }));

  await connectFactories(catalog, profile);
  const call = (args: string[], input?: string) => execFileSync(profile.binary,
    ["--home",profile.home!,...args],{input,windowsHide:true,encoding:"utf8"});
  const ask = (action: RecallAction, task="issue", project="alpha") =>
    projectMemory(profile,catalog,project,"builder",task,action).data;
  for (const p of projects) {
    // Exercise the full lifecycle on alpha without granting file reads.
    const read = p.id === "beta";
    call(["register", p.id, p.repo, ...(read ? ["--read"] : []), "--agent", "demo"]);
    assert.throws(() => ask({op:"status"}, "issue", p.id), { message: "memory_read_denied" });
    const flags = JSON.parse(call(["memory-read", p.id, "true"]));
    assert.equal(flags.read, read);
    assert.equal(flags.memory_read, true);
    call(["memory-admin"],JSON.stringify({version:1, app:profile.app, role:"builder", task:"issue",
      space:p.id, cwd:p.repo,action:{op:"grant",propose:true}}));
  }
  const review = (a: ReviewAction) => reviewMemory(profile,catalog,"alpha",a).data;
  const search = {op:"search", query:"smoke"} as const;
  const id = ask({op:"propose",source:"guide",text:"Run the smoke tests."}).id as string;
  assert.equal(ask({op:"status"}).active,0);
  assert.deepEqual(ask(search).hits,[]);
  assert.throws(() => ask({op:"resolve",id}), /memory_missing/);
  assert.equal((review({op:"pending"}).pending as unknown[]).length,1);
  assert.equal(review({op:"review",id,accept:true}).accepted,true);
  assert.equal(ask({op:"status"}).active,1);
  assert.equal(ask({op:"resolve",id}).text,"Run the smoke tests.");
  assert.equal((ask(search).hits as {id:string}[])[0]?.id,id);
  assert.deepEqual(ask(search,"other").hits,[]);
  assert.deepEqual(ask(search,"issue","beta").hits,[]);
  assert.throws(() => ask({...search,deep:true}), { message: "remote_scorer_disabled" });
  assert.throws(() => ask({...search,deep:true,allow_fallback:true}), { message: "remote_scorer_disabled" });
  assert.throws(() => projectMemory({...profile,app:"another"},catalog,"alpha","builder","issue",search),/binding_changed/);
  assert.equal(review({op:"forget",id}).forgotten,true);
  assert.equal(ask({op:"status"}).active,0);
  assert.throws(() => ask({op:"resolve",id}), /memory_missing/);
  assert.deepEqual(ask(search).hits,[]);
  call(["memory-read", "alpha", "false"]);
  assert.throws(() => ask(search), { message: "memory_read_denied" });
});
