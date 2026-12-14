import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  checkProject, createFactoryKernel, loadProjectConfig, onboardProject, runWorkOrder, validateProjectConfig, validateWorkOrder,
  type DeliveryTrace, type ProjectConfig, type ProjectCheckOptions, type ProbeRequest,
} from "../src/kernel/index.js";

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-check-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "legacy");
  const write = (file: string, value: unknown) => {
    const dest = path.join(repo, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, typeof value === "string" ? value : JSON.stringify(value));
    return dest;
  };
  write("SOP.md", "- 安装依赖\n- 静态检查\n- 单元测试\n- 构建");
  write("apps/web/package-lock.json", { name: "demo", version: "1.0.0", lockfileVersion: 3,
    packages: { "": { name: "demo", version: "1.0.0" } } });
  write("apps/web/package.json", { name: "demo", version: "1.0.0", scripts: {
    lint: "node lint.js", test: "node test.js", build: "node build.js",
  } });
  write("apps/web/lint.js", "require('node:fs').writeFileSync('lint.ok', '1')");
  write("apps/web/test.js", "require('node:fs').writeFileSync('test.ok', '1')");
  write("apps/web/build.js", [
    "const fs = require('node:fs')",
    "if (!fs.existsSync('lint.ok') || !fs.existsSync('test.ok')) process.exit(7)",
    "fs.writeFileSync('build.ok', '1')",
  ].join("\n"));
  write(".github/workflows/jobs.yml", "jobs:\n  install: {}\n  lint: {needs: install}\n  test: {needs: install}\n  build: {needs: [lint, test]}\n");
  const trace = (requirementId: string): DeliveryTrace => ({
    requirementId, events: ["install", "lint", "test", "build"].map(step =>
      ({ step, status: "passed", evidenceRef: "proof-" + step })),
  });
  const options = { repo, history: [trace("old")], replay: [trace("new")], projectId: "sample" };
  return { root, repo, write, options };
}

function order(project: string) {
  return {
    apiVersion: "software-factory/v1", kind: "WorkOrder", project,
    metadata: { id: "task-1", title: "Verify", riskLevel: "green" },
    intent: { goal: "Verify", requirements: ["Check the sample"] },
    scope: { allowedPaths: ["src/**"] },
    gates: { deterministic: [], review: { enabled: false } },
    limits: { maxRepairRounds: 0 },
  };
}

async function runInFactory(root: string, project: ProjectConfig) {
  const repo = project.target.repo;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, windowsHide: true, encoding: "utf8" }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("add", ".");
  git("commit", "-m", "synthetic baseline");
  const base = git("rev-parse", "HEAD");
  const configPath = path.join(root, "factory.json");
  const specPath = path.join(root, "spec.json");
  const projectPath = path.join(root, "projects", "sample.json");
  fs.mkdirSync(path.dirname(projectPath));
  fs.mkdirSync(path.join(root, "holdout"));
  const scenarioPath = path.join(root, "scenario.json");
  fs.writeFileSync(scenarioPath, JSON.stringify({
    builds: { default: { operations: [{ action: "write", path: "src/sample.txt", content: "sample" }] } },
  }));
  const role = { primary: "mock" };
  fs.writeFileSync(configPath, JSON.stringify({
    apiVersion: "software-factory/v1", kind: "FactoryConfig", metadata: { name: "demo" },
    runtime: { silentExecMode: "node-hidden", transportMode: "local-only", useSharedAgentPool: false },
    providers: { mock: { kind: "mock", scenarioPath } }, roles: { planner: role, builder: role, reviewer: role },
  }));
  fs.writeFileSync(projectPath, JSON.stringify(project));
  fs.writeFileSync(specPath, JSON.stringify(order("sample")));
  const receipt = await runWorkOrder({ configPath, specPath, homeDir: root });
  assert.equal(git("rev-parse", "HEAD"), base);
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(receipt.workspace.commitSha, null);
  return receipt;
}

test("the verifier holds failed descendants but still runs an independent sibling", async t => {
  const { root, repo } = fixture(t);
  const deterministic = [
    { name: "lint", command: 'node -e "process.exit(9)"' },
    { name: "test", command: "node --version" },
    { name: "build", command: 'node -e "require(\'node:fs\').writeFileSync(\'unexpected\',\'1\')"', requires: ["lint", "test"] },
  ];
  const project: ProjectConfig = {
    apiVersion: "software-factory/v1", kind: "ProjectConfig", metadata: { id: "sample", name: "Demo" },
    target: { repo }, requiredGates: { deterministic },
  };
  const run = await runInFactory(root, project);
  assert.equal(run.status, "failed_exhausted", JSON.stringify(run.checks));
  assert.equal(run.checks.find(c => c.name === "test")?.passed, true);
  assert.equal(fs.existsSync(path.join(run.workspace.worktreePath, "unexpected")), false);
  assert.deepEqual(run.checks.find(c => c.name === "build")?.blockedBy, ["lint"]);
  for (const requires of [["later"], ["build"], ["lint", "lint"], "lint"]) {
    const gates = { deterministic: [...deterministic.slice(0, 2), { ...deterministic[2], requires }] };
    assert.equal(validateWorkOrder({ ...order("sample"), target: { repo }, gates }).valid, false);
    assert.equal(validateProjectConfig({ ...project, requiredGates: gates }).valid, false);
  }
});

test("a checked project remains executable and non-replaceable in the six-stage engine", async t => {
  const { repo, root, options } = fixture(t);
  const { tree } = await onboardProject(options);
  const { report, project } = await checkProject(tree, options);
  assert.equal(report.localStatus, "ready");
  assert.ok(report.nodes.every(row => row.compiled && row.execution === "not_run" && !row.results));
  assert.ok(project && validateProjectConfig(project).valid);
  assert.equal(project.metadata.integrationMode, "attached");
  const gates = project.requiredGates!.deterministic!;
  assert.deepEqual(gates.map(g => g.command), ["npm ci", "npm run lint", "npm run test", "npm run build"]);
  assert.deepEqual(gates.at(-1)!.requires, ["apps/web:lint", "apps/web:test"]);
  assert.deepEqual(validateWorkOrder(order("sample"), undefined, { project }).spec?.gates.deterministic, gates);
  assert.equal(validateWorkOrder({ ...order("sample"), gates: {
    deterministic: [{ ...gates[3], requires: [] }],
  } }, undefined, { project }).valid, false);
  const original = process.env;
  process.env = { ...original, npm_config_offline: "true", npm_config_cache: path.join(root, "cache") };
  t.after(() => { process.env = original; });
  const receipt = await runInFactory(root, project);
  assert.equal(receipt.status, "passed", JSON.stringify(receipt.checks));
  assert.deepEqual(receipt.checks.filter(c => c.layer === "deterministic" && c.passed).map(c => c.name), gates.map(g => g.name));
  assert.ok(fs.existsSync(path.join(receipt.workspace.worktreePath, "apps/web/build.ok")));
  assert.ok(!fs.existsSync(path.join(repo, "apps/web/build.ok")));
});

test("a trial runs a mapped DAG in a clean copy without emitting command output or inheriting host state", async t => {
  const { repo, root, write, options } = fixture(t);
  const marker = path.join(root, "location");
  const previous = process.env.SF_TEST_MARKER;
  process.env.SF_TEST_MARKER = "do-not-inherit";
  t.after(() => {
    if (previous === undefined) delete process.env.SF_TEST_MARKER;
    else process.env.SF_TEST_MARKER = previous;
  });
  for (const name of [".env", ".env.local", ".npmrc", ".git/x", "holdout/private", "node_modules/old", ".software-factory/a"]) {
    write(name, "not-for-the-trial");
  }
  write("apps/web/test.js", [
    "const fs = require('node:fs')",
    'fs.writeFileSync(' + JSON.stringify(marker) + ', process.cwd())',
    "if (process.env.SF_TEST_MARKER || ['.env', '.env.local', '.npmrc', '.git', 'holdout', 'node_modules', '.software-factory'].some(n => fs.existsSync('../../' + n))) process.exit(6)",
    "console.log('do-not-emit-this-output')",
    "fs.writeFileSync('test.ok', '1')",
  ].join("\n"));
  const { tree } = await onboardProject({ ...options, agent: async ({ draft }) => ({ nodes: draft }) });
  const before = fs.readdirSync(repo, { recursive: true });
  const dry = await checkProject(tree, options);
  assert.equal(fs.existsSync(marker), false);
  const result = await checkProject(JSON.parse(JSON.stringify(tree)), { ...options, runChecks: true });
  assert.deepEqual(result.project, dry.project);
  assert.equal(result.report.localStatus, "passed", JSON.stringify(result.report));
  assert.ok(result.report.nodes.every(n => n.execution === "passed" && n.results?.[0]?.exitCode === 0));
  const scratch = fs.readFileSync(marker, "utf8");
  assert.notEqual(scratch, path.join(repo, "apps/web"));
  assert.equal(fs.existsSync(scratch), false);
  assert.deepEqual(fs.readdirSync(repo, { recursive: true }), before);
  assert.doesNotMatch(JSON.stringify(result.report), /do-not-emit|do-not-inherit|not-for-the-trial/);
  assert.ok(!JSON.stringify(result.report).includes(repo));
});

test("trial failure stops only dependents and does not expose raw stderr", async t => {
  const { write, options } = fixture(t);
  write("apps/web/lint.js", "console.error('do-not-expose-diagnostic');process.exit(8)");
  const { tree } = await onboardProject(options);
  const { report } = await checkProject(tree, { ...options, runChecks: true });
  assert.equal(report.localStatus, "failed");
  assert.deepEqual(report.nodes.map(n => n.execution), ["passed", "failed", "passed", "blocked"]);
  assert.equal(report.nodes[1]?.results?.[0]?.exitCode, 8);
  assert.equal(report.nodes.at(-1)?.results, undefined);
  assert.deepEqual(report.nodes.at(-1)?.blockedBy, ["lint"]);
  assert.ok(!JSON.stringify(report).includes("do-not-expose-diagnostic"));
});

test("requires fresh sources, independently matched replay and authentic commands even after rehashing", async t => {
  const { repo, write, options } = fixture(t);
  const { tree } = await onboardProject(options);
  const opts = { ...options, runChecks: true };
  const missing = await checkProject(tree, { ...opts, replay: [] });
  assert.equal(missing.project, undefined);
  assert.equal(missing.report.localStatus, "unverified");
  assert.ok(missing.report.nodes.every(n => !n.results && !n.compiled));
  const mismatch = structuredClone(options.replay);
  mismatch[0]!.events[0]!.environment = "production";
  const bad = await checkProject(tree, { ...opts, replay: mismatch });
  assert.equal(bad.project, undefined);
  assert.equal(bad.report.replay.status, "mismatch");
  await assert.rejects(checkProject(tree, { ...opts, replay: options.history }), /overlap/);
  const edited = structuredClone(tree);
  edited.checks[0]!.command = 'node -e "process.exit(15)"';
  await assert.rejects(checkProject(edited, opts), /digest/);
  const { digest, ...body } = edited;
  edited.digest = createHash("sha256").update(JSON.stringify(body)).digest("hex");
  await assert.rejects(checkProject(edited, opts), /changed/);
  write("apps/web/package.json", { scripts: { test: "new-script" } });
  await assert.rejects(checkProject(tree, opts), /changed/);
  assert.equal(fs.existsSync(path.join(repo, "apps/web/lint.ok")), false);
});

test("a command beyond approval never becomes a local gate or runs even if every adapter is ready", async t => {
  const { write, options } = fixture(t);
  write("SOP.md", "安装依赖 → 静态检查 → 单元测试 → 发布审批 → 构建 → 生产部署 → 线上生效 → 投递报告");
  for (const { events } of [...options.history, ...options.replay]) {
    events.splice(3, 0, { step: "approval", status: "approved", evidenceRef: "historical-approval" });
    events.push(
      { step: "deploy", status: "passed", environment: "production", version: "v2", evidenceRef: "old-release" },
      { step: "live", status: "live", environment: "production", version: "v2", evidenceRef: "old-live" },
      { step: "delivery", status: "delivered", version: "v2", evidenceRef: "old-delivery" },
    );
  }
  const { tree } = await onboardProject(options);
  const requests: ProbeRequest[] = [];
  const { project, report } = await checkProject(tree, {
    ...options, runChecks: true, probe: async request => {
      requests.push(request);
      return { ...request, status: "available", evidenceRef: "capability-1" };
    },
  });
  assert.equal(report.localStatus, "passed", JSON.stringify(report));
  assert.equal(project?.requiredGates?.deterministic?.length, 3);
  assert.equal(report.nodes.find(n => n.id === "approval")?.capability, "manual");
  const build = report.nodes.find(n => n.id === "build")!;
  assert.deepEqual(build.blockedBy, ["approval"]);
  assert.equal(build.compiled, false);
  assert.equal(build.results, undefined);
  assert.deepEqual(requests.map(r => r.id), ["deploy", "live", "delivery"]);
  assert.ok(requests.every(r => r.treeDigest === tree.digest && r.projectId === "sample"));
  assert.ok(report.nodes.slice(-3).every(n => n.capability === "host_ready" && n.execution === "blocked"));
  assert.doesNotMatch(JSON.stringify(requests), /historical-approval|old-release|old-live|old-delivery/);
});

test("probe receipts must match project, tree, node, kind and environment and never confirm delivery", async t => {
  const { write, options } = fixture(t);
  write("SOP.md", "- 安装依赖\n- 静态检查\n- 单元测试\n- 构建\n- 预发部署\n- 预发验收\n- 发布审批\n- 生产部署\n- 线上生效");
  for (const { events } of [...options.history, ...options.replay]) {
    events.push(
      { step: "deploy-stage", label: "预发部署", status: "passed", environment: "staging", version: "v2", evidenceRef: "e1" },
      { step: "acceptance", status: "passed", environment: "staging", version: "v2", evidenceRef: "e2" },
      { step: "approval", status: "approved", evidenceRef: "e3" },
      { step: "deploy-prod", label: "生产部署", status: "passed", environment: "production", version: "v2", evidenceRef: "e4" },
      { step: "live", status: "live", environment: "production", version: "v2", evidenceRef: "e5" },
    );
  }
  const { tree } = await onboardProject(options);
  const baseline = await checkProject(tree, options);
  assert.deepEqual(baseline.report.nodes.slice(-5).map(n => n.capability),
    ["missing_adapter", "missing_adapter", "manual", "missing_adapter", "missing_adapter"]);
  const probe: ProjectCheckOptions["probe"] = async req => {
    if (req.id === "live") throw new Error("private-host-detail");
    if (req.id === "deploy-prod") return { ...req, environment: "staging", status: "available", evidenceRef: "wrong" };
    if (req.id === "acceptance") return { ...req, status: "missing_environment", evidenceRef: "environment-unavailable" };
    return { ...req, status: "available", evidenceRef: "reachable" };
  };
  const { report } = await checkProject(tree, { ...options, probe });
  assert.deepEqual(report.nodes.slice(-5).map(n => n.capability),
    ["host_ready", "missing_environment", "manual", "unknown", "unknown"]);
  assert.equal(report.nodes.at(-5)?.execution, "not_run");
  assert.equal(report.nodes.at(-4)?.execution, "blocked");
  assert.doesNotMatch(JSON.stringify(report), /private-host-detail|wrong/);
  for (const change of [{ id: "other" }, { treeDigest: "old" }, { projectId: "different" }, { kind: "live" as const }]) {
    const mismatched = await checkProject(tree, { ...options, probe: async req => ({
      ...req, ...change, status: "available", evidenceRef: "wrong",
    }) });
    assert.equal(mismatched.report.nodes.at(-5)?.capability, "unknown");
  }
});

test("registered policies and hidden checks survive compilation without leaking or running in a trial", async t => {
  const { root, repo, options } = fixture(t);
  const configPath = path.join(root, "factory.json");
  const role = { primary: "mock" };
  fs.writeFileSync(configPath, JSON.stringify({
    apiVersion: "software-factory/v1", kind: "FactoryConfig", metadata: { name: "demo" },
    runtime: { transportMode: "local-only", useSharedAgentPool: false },
    providers: { mock: { kind: "mock" } }, roles: { planner: role, builder: role, reviewer: role },
  }));
  const kernel = createFactoryKernel({ homeDir: path.join(root, "home"), autoSeedDefaultFactory: false });
  kernel.factories.register({ configPath });
  const base: ProjectConfig = {
    apiVersion: "software-factory/v1", kind: "ProjectConfig", metadata: { id: "sample", name: "Original" },
    target: { repo, baseBranch: "release" }, defaults: { riskLevel: "yellow" },
    externalInputs: { artifact: { owner: "release", version: "old", expiresAt: "2020-01-01T00:00:00Z" } },
    requiredGates: {
      deterministic: [{ name: "audit", command: "hidden-policy", inputs: ["artifact"] }],
      holdout: [{ name: "hidden-gate", type: "command", command: "hidden-verifier" }],
    },
  };
  const summary = kernel.projects.upsert({ id: "sample", repo, config: base }, "demo");
  const before = fs.readFileSync(summary.projectPath, "utf8");
  for (const { events } of [...options.history, ...options.replay]) {
    events.push(
      { step: "audit", status: "passed", kind: "verification", evidenceRef: "check-1", requires: [] },
      { step: "protected-1", status: "passed", kind: "verification", evidenceRef: "check-2", requires: [] },
    );
  }
  const { history, replay } = options;
  const { tree } = await kernel.projects.onboard("sample", { history, replay }, "demo");
  const { report, project } = await kernel.projects.check("sample", tree, { history, replay, runChecks: true }, "demo");
  assert.equal(report.localStatus, "passed", JSON.stringify(report));
  assert.deepEqual(report.nodes.slice(-2).map(n => n.capability), ["missing_environment", "project_verifier"]);
  assert.ok(report.nodes.slice(-2).every(n => !n.results));
  assert.doesNotMatch(JSON.stringify(report), /hidden-|release/);
  assert.equal(project?.requiredGates?.deterministic?.length, 5);
  assert.deepEqual(project?.requiredGates?.deterministic?.[0], base.requiredGates?.deterministic?.[0]);
  assert.deepEqual(project?.requiredGates?.holdout, base.requiredGates?.holdout);
  assert.deepEqual(project?.defaults, base.defaults);
  assert.deepEqual(project?.externalInputs, base.externalInputs);
  assert.equal(project?.target.baseBranch, "release");
  assert.equal(fs.readFileSync(summary.projectPath, "utf8"), before);
  assert.equal(kernel.sessions.list().length, 0);
});

test("an environment-bound package script and an approval-only path cannot produce a green empty project", async t => {
  const { root, repo } = fixture(t);
  fs.mkdirSync(path.join(root, "other"));
  const isolated = path.join(root, "other");
  fs.writeFileSync(path.join(isolated, "SOP.md"), "1. 发布审批\n2. 生产验收");
  fs.writeFileSync(path.join(isolated, "Makefile"), "acceptance-production:\n\tnot-to-be-run\n");
  const replay: DeliveryTrace[] = [{ requirementId: "other", events: [
    { step: "approval", status: "approved", evidenceRef: "approval" },
    { step: "acceptance", environment: "production", status: "passed", version: "v1", evidenceRef: "acceptance" },
  ] }];
  const { tree } = await onboardProject({ repo: isolated, replay });
  assert.ok(tree.checks.length);
  const result = await checkProject(tree, { repo: isolated, projectId: "sample", replay, runChecks: true });
  assert.equal(result.project, undefined);
  assert.equal(result.report.localStatus, "unavailable");
  assert.deepEqual(result.report.nodes.map(n => n.capability), ["manual", "missing_adapter"]);
  assert.ok(result.report.nodes.every(n => !n.results));
  const project: ProjectConfig = { apiVersion: "software-factory/v1", kind: "ProjectConfig",
    metadata: { id: "sample", name: "Other" }, target: { repo } };
  await assert.rejects(checkProject(tree, { repo: isolated, projectId: "sample", project, replay }), /mismatched/);
});

test("CLI dry check is read-only, isolates failures and distinguishes missing tools, unverified drafts and replay mismatch", async t => {
  const { root, repo, options, write } = fixture(t);
  const cli = path.resolve("dist/src/cli.js");
  const home = path.join(root, "no-factory");
  const marker = path.join(root, "invoked");
  write("apps/web/lint.js", "require('node:fs').writeFileSync(" + JSON.stringify(marker) + ", 'called');process.exit(5)");
  const { tree } = await onboardProject(options);
  fs.writeFileSync(path.join(root, "report.json"), JSON.stringify({ tree }));
  fs.writeFileSync(path.join(root, "history.json"), JSON.stringify(options.history));
  fs.writeFileSync(path.join(root, "hold.json"), JSON.stringify(options.replay));
  fs.writeFileSync(path.join(root, "mismatch.json"), JSON.stringify([{ requirementId: "wrong", events: [
    { step: "test", status: "passed", evidenceRef: "proof" },
  ] }]));
  const check = (code: number, args: string[], env = process.env) => {
    const res = spawnSync(process.execPath, [cli, "project", "check", "sample",
      "--tree", "report.json", "--repo", repo, "--history", "history.json", ...args], {
      windowsHide: true, encoding: "utf8", cwd: root, env: { ...env, SF_HOME: home },
    });
    assert.equal(res.status, code, res.stderr + res.stdout);
    return code === 1 ? undefined : JSON.parse(res.stdout);
  };
  const replay = ["--replay", "hold.json"];
  const out = ["--out", "sample.json"];
  assert.equal(check(3, [...out, "--run-checks"]).localStatus, "unverified");
  assert.equal(check(2, [...out, "--run-checks", "--replay", "mismatch.json"]).replay.status, "mismatch");
  assert.equal(fs.existsSync(path.join(root, "sample.json")), false);
  assert.equal(check(0, [...replay, ...out]).localStatus, "ready");
  const file = path.join(root, "sample.json");
  assert.ok(loadProjectConfig(file).requiredGates?.deterministic?.length === 4);
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  check(1, [...replay, ...out, "--run-checks"]);
  check(1, [...replay, "--out", path.join(repo, "unexpected.json")]);
  check(1, [...replay, "--run-checks=false"]);
  const absent = check(4, [...replay, "--run-checks"], { ...process.env, PATH: root });
  assert.equal(absent.localStatus, "blocked");
  assert.ok(absent.nodes.every((n: { capability: string }) => n.capability === "missing_environment"));
  assert.ok(absent.nodes[0].missing.includes("npm"));
  assert.equal(fs.existsSync(marker), false);
  assert.equal(check(5, [...replay, "--run-checks"]).localStatus, "failed");
  assert.equal(fs.existsSync(marker), true);
  assert.equal(fs.existsSync(home), false);
  assert.equal(fs.existsSync(path.join(repo, "unexpected.json")), false);
});

test("rejects symlinks in a trial and a conflicting default check without touching the original", async t => {
  const { root, repo, options } = fixture(t);
  const { tree } = await onboardProject(options);
  const project: ProjectConfig = {
    apiVersion: "software-factory/v1", kind: "ProjectConfig", metadata: { id: "sample", name: "Demo" },
    target: { repo }, defaults: { gates: { deterministic: [{ name: "apps/web:build", command: "other" }] } },
  };
  await assert.rejects(checkProject(tree, { ...options, project }), /conflicts/);
  if (process.platform !== "win32") {
    const outside = path.join(root, "private.txt");
    fs.writeFileSync(outside, "unchanged");
    fs.symlinkSync(outside, path.join(repo, "link"));
    await assert.rejects(checkProject(tree, { ...options, runChecks: true }), /regular files/);
    assert.equal(fs.readFileSync(outside, "utf8"), "unchanged");
  }
});

test("CLI binds a native project to its repo, keeps its existing gates and does not overwrite it", async t => {
  const { root, repo, write, options } = fixture(t);
  const native = write(".software-factory/project.yaml", {
    apiVersion: "software-factory/v1", kind: "ProjectConfig", metadata: { id: "sample", name: "Native" },
    target: { repo: "." }, requiredGates: { holdout: [{ type: "command", name: "hidden-name", command: "private-check" }] },
  });
  const original = fs.readFileSync(native, "utf8");
  const { tree } = await onboardProject(options);
  await assert.rejects(checkProject(tree, options), /native project/);
  for (const { events } of [...options.history, ...options.replay]) {
    events.push({ step: "protected-1", kind: "verification", status: "passed", evidenceRef: "check", requires: [] });
  }
  fs.writeFileSync(path.join(root, "history.json"), JSON.stringify(options.history));
  fs.writeFileSync(path.join(root, "case.json"), JSON.stringify(options.replay));
  const call = (...args: string[]) => spawnSync(process.execPath, [path.resolve("dist/src/cli.js"), "project", ...args,
    "--repo", repo, "--history", "history.json", "--replay", "case.json", "--base-project", native], {
    windowsHide: true, encoding: "utf8", cwd: root, env: { ...process.env, SF_HOME: path.join(root, "no-factory") },
  });
  const draft = call("onboard");
  assert.equal(draft.status, 0, draft.stderr + draft.stdout);
  fs.writeFileSync(path.join(root, "report.json"), draft.stdout);
  const checked = call("check", "sample", "--tree", "report.json", "--out", "sample.json");
  assert.equal(checked.status, 4, checked.stderr + checked.stdout);
  assert.doesNotMatch(draft.stdout + checked.stdout, /hidden-name|private-check/);
  assert.equal(JSON.parse(checked.stdout).nodes.at(-1).capability, "project_verifier");
  const project = loadProjectConfig(path.join(root, "sample.json"));
  assert.equal(project.target.repo, fs.realpathSync(repo));
  assert.deepEqual(project.requiredGates?.holdout?.map(c => c.name), ["hidden-name"]);
  assert.equal(project.requiredGates?.deterministic?.length, 4);
  assert.equal(fs.readFileSync(native, "utf8"), original);
});

test("never choose between two repository commands with the same discovered name", async t => {
  const { write, options } = fixture(t);
  write("apps/web/Makefile", "test:\n\tnot-for-trial\n");
  write("apps/web/package.json", { scripts: { "make-test": "node test.js", lint: "node lint.js", build: "node build.js" } });
  const { tree, replay } = await onboardProject(options);
  assert.equal(replay.status, "matched");
  assert.equal(tree.checks.filter(c => c.name === "apps/web:make-test").length, 2);
  await assert.rejects(checkProject(tree, options), /Ambiguous/);
});

test("a grouped node attempts each independent subproject and propagates the whole fan-in to its children", async t => {
  const { options, write } = fixture(t);
  write("apps/other/package-lock.json", { name: "other", version: "1.0.0", lockfileVersion: 3,
    packages: { "": { name: "other", version: "1.0.0" } } });
  write("apps/other/package.json", { name: "other", version: "1.0.0", scripts: { test: "node test.js" } });
  write("apps/other/test.js", "console.error('ENOTCACHED');process.exit(1)");
  const { tree } = await onboardProject(options);
  const { report, project } = await checkProject(tree, { ...options, runChecks: true });
  assert.equal(report.localStatus, "blocked");
  const tests = report.nodes.find(n => n.id === "test")!;
  assert.equal(tests.capability, "missing_environment");
  assert.deepEqual(tests.results?.map(r => r.exitCode), [1, 0]);
  assert.deepEqual(tests.missing, ["offline-dependencies"]);
  assert.deepEqual(report.nodes.at(-1)?.blockedBy, ["test"]);
  assert.deepEqual(project?.requiredGates?.deterministic?.at(-1)?.requires,
    ["apps/web:lint", "apps/other:test", "apps/web:test"]);
});

test("a timeout stops the whole trial command including children before cleanup", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-trial-timeout-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, "SOP.md"), "- 单元测试");
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: { test: "node wait.js" } }));
  fs.writeFileSync(path.join(repo, "package-lock.json"), "{}");
  const late = path.join(root, "late");
  fs.writeFileSync(path.join(repo, "wait.js"),
    "setTimeout(() => require('node:fs').writeFileSync(" + JSON.stringify(late) + ", 'unexpected'), 1600)");
  const replay: DeliveryTrace[] = [{ requirementId: "case", events: [
    { step: "test", status: "passed", evidenceRef: "checked" },
    { step: "install", status: "passed", evidenceRef: "installed" },
  ] }];
  const { tree } = await onboardProject({ repo, replay });
  const project: ProjectConfig = {
    apiVersion: "software-factory/v1", kind: "ProjectConfig", metadata: { id: "sample", name: "Demo" },
    target: { repo }, defaults: { limits: { stepTimeoutSec: 1 } },
  };
  const { report } = await checkProject(tree, { repo, projectId: "sample", project, replay, runChecks: true });
  assert.equal(report.nodes.find(n => n.id === "test")?.results?.[0]?.timedOut, true);
  assert.equal(fs.existsSync(late), false);
});
