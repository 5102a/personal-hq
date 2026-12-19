import { randomBytes } from "node:crypto";
import { execSilent } from "../../software-factory/dist/src/exec/silent-exec.js";
import { openProjectHost } from "../src/project-host.ts";
import { snapshotProject } from "../src/project-snapshot.ts";
import { execute } from "../src/commands.ts";
import { Store } from "../src/store.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProjects, projectRoute, projectSummary, registerProjects } from "../src/projects.ts";
import { createFactoryKernel } from "../../software-factory/dist/src/kernel/index.js";

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "pa-projects-"));
  const file = join(home, "projects.json");
  const projects = ["first", "second"].map(id => {
    mkdirSync(join(home, id));
    return { id, repo: id, baseSha: "c".repeat(40), allowedPaths: ["src/**"],
      checks: [{ name: "unit", command: "synthetic --private", timeoutSec: 60 }] };
  });
  const load = () => {
    writeFileSync(file, JSON.stringify({ schema: "pa-projects-v1", factoryId: "lab", callerId: "hq", projects }));
    return loadProjects(file);
  };
  return { home, file, load, projects, close: () => rmSync(home, { recursive: true, force: true }) };
}

test("a catalog routes arbitrary projects without exposing private paths, commands or other credentials", t => {
  const f = fixture(); t.after(f.close);
  const catalog = f.load();
  assert.doesNotMatch(JSON.stringify(projectSummary(catalog)), /synthetic|private|repo|command/);
  const env = { SF_PA_PROJECT_TOKENS: JSON.stringify({ first: "token-one", second: "token-two" }) };
  const first = projectRoute(catalog, "first", undefined, env);
  assert.equal(first.token, "token-one");
  assert.equal(first.scope.projectId, "first");
  assert.throws(() => projectRoute(catalog, "second", first.scope, env));
  assert.equal(projectRoute(catalog, undefined, first.scope, env).token, first.token);
  assert.throws(() => projectRoute(catalog, "other", undefined, env));
  assert.throws(() => projectRoute(catalog, "first", undefined, { SF_PA_TOKEN: "default" }));
  assert.throws(() => projectRoute(catalog, "first", undefined, { SF_PA_PROJECT_TOKENS: '{"first":"same","second":"same"}' }));
});

test("reject ambiguous names, unsafe paths, missing checks and unpinned baselines", t => {
  for (const bad of [{ id: "FIRST" }, { id: "../secret" }, { repo: "first" }, { allowedPaths: ["../"] },
    { checks: [] }, { baseSha: "main" }, { allowedPaths: ["**"] }]) {
    const f = fixture(); t.after(f.close);
    Object.assign(f.projects[1]!, bad);
    assert.throws(f.load);
  }
});

test("registration round-trips through SF and refuses to silently replace existing gates", async t => {
  const f = fixture(); t.after(f.close);
  const kernel = createFactoryKernel({ homeDir: join(f.home, "state"), autoSeedDefaultFactory: false });
  const factory = join(f.home, "factory.json");
  writeFileSync(factory, JSON.stringify({ apiVersion: "software-factory/v1", kind: "FactoryConfig", metadata: { name: "Test" },
    providers: { mock: { kind: "mock" } }, roles: { planner: { primary: "mock" }, builder: { primary: "mock" }, reviewer: { primary: "mock" } } }));
  kernel.factories.register({ id: "lab", configPath: factory });
  const resolve = async () => "c".repeat(40);
  await assert.rejects(registerProjects(kernel, f.load(), async () => "d".repeat(40)));
  assert.equal(kernel.projects.list("lab").length, 0);
  await registerProjects(kernel, f.load(), resolve);
  await registerProjects(kernel, f.load(), resolve);
  assert.equal(kernel.projects.list("lab").length, 2);
  f.projects[0]!.checks[0]!.command = "other";
  await assert.rejects(registerProjects(kernel, f.load(), resolve));
  assert.equal(kernel.projects.get("first", "lab").config.defaults?.gates?.deterministic?.[0]?.command, "synthetic --private");
});

test("CLI exposes only the catalog summary and fails closed before reserving an incomplete or unknown project", async t => {
  const f = fixture();
  const store = new Store(f.home);
  const old = process.env;
  process.env = { ...old, PA_PROJECTS_FILE: f.file, SF_PA_PROJECT_TOKENS: JSON.stringify({ first: "one", second: "two" }) };
  t.after(() => { process.env = old; store.close(); f.close(); });
  const catalog = f.load();
  assert.deepEqual(await execute(store, { op: "projects" }), { projects: projectSummary(catalog) });
  mkdirSync(join(f.home, "software-projects"));
  const local = JSON.parse(readFileSync(f.file, "utf8"));
  local.projects = local.projects.slice(0, 1);
  local.projects[0].repo = "../first";
  writeFileSync(store.projectsFile, JSON.stringify(local));
  delete process.env.PA_PROJECTS_FILE;
  assert.deepEqual(await execute(store, { op: "projects" }), { projects: projectSummary(catalog).slice(0, 1) });
  process.env.PA_PROJECTS_FILE = f.file;
  store.record({ op: "goal", id: "g", title: "Totals", acceptance: "Correct" });
  store.record({ op: "task", goalId: "g", id: "t", title: "Compute" });
  const order = { op: "submit", id: "t", intent: { acceptance: [{ criterionId: "other" }] } };
  await assert.rejects(execute(store, order), /invalid_project/);
  await assert.rejects(execute(store, { ...order, projectId: "unknown" }), /unknown_project/);
  await assert.rejects(execute(store, { ...order, projectId: "first" }), /invalid_criteria/);
  assert.equal(store.task("t").delegation, undefined);
});

test("pin only committed input and recover through the catalog after restarting the trusted host", async t => {
  const f = fixture();
  const old = process.env;
  const store = new Store(join(f.home, "pa"));
  t.after(() => { process.env = old; store.close(); f.close(); });
  const source = join(f.home, "source");
  mkdirSync(source);
  const git = async (...args: string[]) => {
    const r = await execSilent({ command: "git", cwd: source, timeoutSec: 20, mode: process.platform === "win32" ? "pythonw" : "node-hidden",
      pythonwPath: old.PA_PYTHONW, args: ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
        "-c", "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"), "-c", "commit.gpgsign=false", ...args] });
    assert.equal(r.exitCode, 0);
    return r.stdout.trim();
  };
  await git("init", "--template=");
  writeFileSync(join(source, "sample.txt"), "pinned");
  await git("add", "sample.txt");
  await git("commit", "-qm", "initial");
  const baseSha = await git("rev-parse", "HEAD");
  writeFileSync(join(source, "sample.txt"), "dirty");
  writeFileSync(join(source, "untracked"), "excluded");
  const dst = join(f.home, "copy");
  await snapshotProject(source, dst, baseSha);
  await assert.rejects(snapshotProject(source, dst, baseSha));
  await assert.rejects(snapshotProject(source, join(source, "nested"), baseSha));
  assert.equal(readFileSync(join(dst, "sample.txt"), "utf8"), "pinned");
  assert.equal(existsSync(join(dst, "untracked")), false);
  assert.equal(existsSync(join(dst, ".git", "objects", "info", "alternates")), false);
  f.projects.splice(1);
  Object.assign(f.projects[0]!, { repo: "copy", baseSha });
  f.load();
  const kernel = createFactoryKernel({ homeDir: join(f.home, "state"), autoSeedDefaultFactory: false });
  const factory = join(f.home, "factory.json");
  writeFileSync(factory, JSON.stringify({ apiVersion: "software-factory/v1", kind: "FactoryConfig", metadata: { name: "Test" },
    providers: { mock: { kind: "mock" } }, roles: { planner: { primary: "mock" }, builder: { primary: "mock" }, reviewer: { primary: "mock" } } }));
  kernel.factories.register({ id: "lab", configPath: factory });
  const env = { SF_PA_PROJECT_TOKENS: JSON.stringify({ first: randomBytes(32).toString("hex") }) };
  const order = { op: "submit", projectId: "first", id: "t", intent: { goal: "Compute totals", constraints: ["Only text"],
    acceptance: [{ criterionId: "unit", text: "Check the result" }], deliveryTarget: { level: "local" } } };
  store.record({ op: "goal", id: "g", title: "Totals", acceptance: "Correct" });
  store.record({ op: "task", goalId: "g", id: "t", title: "Compute" });
  for (let i = 0; i < 2; i++) {
    const host = await openProjectHost(kernel, f.file, env);
    try {
      process.env = { ...old, ...env, PA_PROJECTS_FILE: f.file, SF_PA_URL: host.url };
      await execute(store, i ? { op: "sync", id: "t" } : order);
      const task = store.task("t");
      assert.equal(task.status, "accepted");
      assert.ok(task.delegation?.system === "sf" && task.delegation.profileDigest);
      await assert.rejects(host.dispatch({ ...task, delegation: { ...task.delegation, intent: {} } }), /intent_conflict/);
      await assert.rejects(host.dispatch({ ...task, delegation: { ...task.delegation, profileDigest: "forged" } }), /project_conflict/);
    } finally { await host.close(); }
  }
});

test("one PA catalog selects distinct factories and retains the project's approval level", async t => {
  const f = fixture(); t.after(f.close);
  const kernel = createFactoryKernel({ homeDir: join(f.home, "state"), autoSeedDefaultFactory: false });
  for (const id of ["lab", "other"]) {
    const dir = join(f.home, id);
    mkdirSync(dir);
    const configPath = join(dir, "factory.json");
    writeFileSync(configPath, JSON.stringify({ apiVersion: "software-factory/v1", kind: "FactoryConfig", metadata: { name: id },
      providers: { mock: { kind: "mock" } }, roles: { planner: { primary: "mock" }, builder: { primary: "mock" }, reviewer: { primary: "mock" } } }));
    kernel.factories.register({ id, configPath });
  }
  const second = f.projects[1]!;
  Object.assign(second, { factoryId: "other", riskLevel: "yellow" });
  const catalog = f.load();
  const env = { SF_PA_PROJECT_TOKENS: JSON.stringify({ first: "one", second: "two" }) };
  const prior = projectRoute(catalog, "second", undefined, env).scope;
  assert.equal(prior.factoryId, "other");
  const resolve = async () => "c".repeat(40);
  await registerProjects(kernel, catalog, resolve);
  await registerProjects(kernel, catalog, resolve);
  assert.deepEqual(kernel.projects.list("lab").map(p => p.id), ["first"]);
  assert.deepEqual(kernel.projects.list("other").map(p => p.id), ["second"]);
  assert.equal(kernel.projects.get("second", "other").config.defaults?.riskLevel, "yellow");
  Object.assign(second, { factoryId: "lab" });
  assert.throws(() => projectRoute(f.load(), undefined, prior, env), /scope_mismatch/);
  Object.assign(second, { riskLevel: "invalid" });
  assert.throws(f.load, /invalid_project/);
});
