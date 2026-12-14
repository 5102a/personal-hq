import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  createFactoryKernel, localMappingAgent, onboardProject, replayDelivery, validateFactoryConfig,
  type DeliveryTrace, type DeliveryEvent,
} from "../src/kernel/index.js";

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-onboard-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "legacy");
  const write = (name: string, data: unknown) => {
    const file = path.join(repo, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data));
    return file;
  };
  write("SOP.md", "# Delivery\n1. 安装依赖\n2. 单元测试\n3. 构建\n4. 发布审批\n5. 生产部署\n6. 线上生效\n7. 投递报告\n");
  write("apps/web/package-lock.json", {});
  write("apps/web/package.json", { scripts: {
    test: "node --test", build: "node build.mjs", postinstall: "node do-not-run.mjs",
  } });
  write(".github/workflows/check.yml", "jobs:\n  test:\n    runs-on: linux\n  build:\n    needs: test\n");
  return { root, repo, write };
}

function trace(requirementId: string): DeliveryTrace {
  const events: DeliveryEvent[] = ["install", "test", "build", "approval", "deploy", "live", "delivery"]
    .map((step, i) => ({
      step, evidenceRef: "proof-" + i,
      status: step === "approval" ? "approved" : step === "live" ? "live" : step === "delivery" ? "delivered" : "passed",
      ...(["deploy", "live"].includes(step) ? { environment: "production" } : {}),
      ...(i >= 2 ? { version: "build-7" } : {}),
    }));
  return { requirementId, version: "build-7", events };
}

test("maps existing SOP, package checks, CI and discovery traces independently of holdout", async t => {
  const { repo } = fixture(t);
  const result = await onboardProject({ repo, history: [trace("ref-1")], replay: [trace("case-2")] });
  assert.equal(result.replay.status, "matched", JSON.stringify(result));
  assert.equal(result.tree.nodes.length, 7);
  const build = result.tree.nodes.find(n => n.id === "build")!;
  assert.deepEqual(build.requires, ["test"]);
  assert.deepEqual(new Set(build.sources.map(ref => result.tree.sources.find(s => s.ref === ref)!.type)),
    new Set(["sop", "repository", "history"]));
  assert.equal(result.tree.nodes.find(n => n.id === "approval")?.confirm, "human");
  assert.equal(result.tree.nodes.find(n => n.id === "live")?.environment, "production");
  assert.ok(result.tree.checks.some(c => c.command === "npm run test" && c.cwd === "apps/web"));
  assert.ok(!JSON.stringify(result).includes("do-not-run"));
  assert.ok(!JSON.stringify(result).includes(repo));
  assert.equal(fs.existsSync(path.join(repo, ".software-factory")), false);
});

test("replay catches missing, extra, out-of-order, duplicate, rollback and version drift", async t => {
  const { repo } = fixture(t);
  const { tree } = await onboardProject({ repo, history: [trace("ref-1")] });
  const cases: Array<[string, (events: DeliveryEvent[]) => void]> = [
    ["missing", events => events.splice(3, 1)],
    ["unexpected", events => events.push({ step: "mystery", status: "passed", evidenceRef: "e1" })],
    ["order", events => { [events[3], events[4]] = [events[4]!, events[3]!]; }],
    ["duplicate", events => events.push(events[4]!)],
    ["rolled_back", events => { events[4]!.status = "rolled_back"; }],
    ["version", events => { events[5]!.version = "other"; }],
    ["environment", events => { events[5]!.environment = "staging"; }],
    ["unconfirmed", events => { events[3]!.status = "passed"; }],
    ["evidence", events => { delete events[6]!.evidenceRef; }],
  ];
  for (const [code, change] of cases) {
    const sample = trace("holdout");
    change(sample.events);
    const report = replayDelivery(tree, [sample]);
    assert.equal(report.status, "mismatch", code);
    assert.ok(report.cases[0]!.issues.some(i => i.code === code), JSON.stringify(report));
  }
  assert.throws(() => replayDelivery(tree, [trace("ref-1")]), /overlap/i);
  assert.equal(replayDelivery(tree, []).status, "unverified");
});

test("a local mapping agent can recover a custom SOP gate without seeing the held-out request", async t => {
  const { repo, write } = fixture(t);
  write("SOP.md", "1. 安装依赖\n2. 单元测试\n3. 构建\n4. 值班负责人签发通行卡\n");
  const historical = trace("old");
  historical.events.length = 3;
  historical.events.push({ step: "clearance", status: "approved", evidenceRef: "past-proof" });
  const held = trace("held-out");
  held.events.length = 3;
  held.events.push({ step: "clearance", status: "approved", evidenceRef: "private-held-proof" });
  const opts = { repo, history: [historical], replay: [held] };
  assert.notEqual((await onboardProject(opts)).replay.status, "matched");
  let calls = 0;
  const result = await onboardProject({
    ...opts,
    agent: async ({ draft, sources }) => {
      calls++;
      assert.doesNotMatch(JSON.stringify({ draft, sources }), /held-out|private-held-proof/);
      const key = sources.find(s => s.hint?.includes("通行卡"))!;
      const approval = draft.find(n => n.id === "clearance")!;
      approval.sources.push(key.ref);
      return { nodes: draft };
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.replay.status, "matched", JSON.stringify(result.tree));
  assert.equal(result.tree.mapper, "agent");
  assert.equal(result.tree.nodes.at(-1)?.confirm, "human");
  assert.doesNotMatch(JSON.stringify(result.tree), /通行卡|held-out|private-held-proof/);
  const modified = structuredClone(result.tree);
  modified.nodes[0]!.kind = "action";
  assert.throws(() => replayDelivery(modified, [held]), /digest/);
});

test("an agent cannot invent provenance, create cycles, omit a mandatory approval or turn it into a command", async t => {
  const { repo } = fixture(t);
  await assert.rejects(onboardProject({ repo, agent: async ({ draft }) => {
    draft[0]!.sources.push("invented");
    return { nodes: draft };
  } }), /source reference/);
  await assert.rejects(onboardProject({ repo, agent: async ({ draft }) => {
    draft[0]!.requires = ["live"];
    return { nodes: draft };
  } }), /Cyclic/);
  await assert.rejects(onboardProject({ repo, agent: async ({ draft }) => {
    Object.assign(draft[0]!, { command: "echo forbidden" });
    return { nodes: draft };
  } }), /proposal|proposed/);
  const changed = await onboardProject({ repo, agent: async ({ draft }) => {
    draft.find(n => n.id === "approval")!.kind = "action";
    return { nodes: draft };
  } });
  assert.ok(changed.tree.gaps.some(g => g.startsWith("conflicting-kind")));
  assert.notEqual(changed.replay.status, "matched");
  await assert.rejects(onboardProject({ repo, history: [trace("same")], replay: [trace("same")],
    agent: async () => assert.fail("overlap must be rejected before invocation"),
  }), /overlap/i);
});

test("CI fan-in is not flattened to historical order; reversed branches can both pass", async t => {
  const { repo, write } = fixture(t);
  write("SOP.md", "- 安装依赖\n- 单元测试\n- 静态检查\n- 构建\n");
  write(".github/workflows/check.yml", "jobs:\n  install: {}\n  lint: {needs: install}\n  test: {needs: install}\n  build: {needs: [lint, test]}\n");
  const example = (id: string, steps: string[]): DeliveryTrace => ({
    requirementId: id, events: steps.map(step => ({ step, status: "passed", evidenceRef: "proof-" + step })),
  });
  const { tree, replay } = await onboardProject({ repo,
    history: [example("one", ["install", "test", "lint", "build"])],
    replay: [example("two", ["install", "lint", "test", "build"])],
  });
  assert.equal(replay.status, "matched", JSON.stringify(tree));
  assert.deepEqual(tree.nodes.find(n => n.id === "build")?.requires, ["lint", "test"]);
  assert.equal(replayDelivery(tree, [example("three", ["install", "test", "build", "lint"])]).status, "mismatch");
});

test("onboarding and replay via installed-style CLI do not seed a factory or run repository code", t => {
  const { root, repo, write } = fixture(t);
  const cli = path.resolve("dist/src/cli.js");
  const home = path.join(root, "empty-home");
  const run = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [cli, "project", ...args], {
    windowsHide: true, cwd: root, encoding: "utf8", env: { ...process.env, SF_HOME: home },
  }));
  const config = path.join(root, "config.json");
  const agent = path.join(root, "trusted.mjs");
  const role = { primary: "mapper" };
  fs.writeFileSync(config, JSON.stringify({
    apiVersion: "software-factory/v1", kind: "FactoryConfig", metadata: { name: "synthetic" },
    runtime: { transportMode: "local-only", useSharedAgentPool: false, silentExecMode: "node-hidden" },
    providers: { mapper: { kind: "local-cli", preset: "custom", command: process.execPath, args: [agent] } },
    roles: { planner: role, builder: role, reviewer: role },
  }));
  fs.writeFileSync(agent, [
    'import fs from "node:fs";',
    'const prompt = fs.readFileSync(0,"utf8");',
    'if (prompt.includes("held-out") || prompt.includes("DO_NOT_FORWARD") || prompt.includes("do-not-run")) process.exit(8);',
    'const { draft, sources } = JSON.parse(prompt.trim().split("\\n").at(-1));',
    'if (!sources.some(s => s.type === "history") || !sources.some(s => s.type === "sop")) process.exit(9);',
    'console.log(JSON.stringify({nodes:draft}));',
  ].join("\n"));
  write(".env", "DO_NOT_FORWARD");
  write("apps/web/do-not-run.mjs", 'import fs from "node:fs";fs.writeFileSync("unexpected-file","x");');
  const history = path.join(root, "learn.json");
  const holdout = path.join(root, "case.json");
  fs.writeFileSync(history, JSON.stringify([trace("previous")]));
  fs.writeFileSync(holdout, JSON.stringify([trace("held-out")]));
  const before = fs.readdirSync(repo, { recursive: true });
  const output = run("onboard", "--repo", repo, "--config", config, "--agent", "mapper",
    "--history", history, "--replay", holdout);
  assert.equal(output.tree.mapper, "agent");
  assert.equal(output.replay.status, "matched");
  const report = path.join(root, "result.json");
  fs.writeFileSync(report, JSON.stringify(output));
  fs.unlinkSync(agent);
  assert.deepEqual(run("replay", "--tree", report, "--replay", holdout).replay, output.replay);
  assert.deepEqual(fs.readdirSync(repo, { recursive: true }), before);
  assert.equal(fs.existsSync(home), false);
});

test("staging and production remain distinct even when the SOP uses the same action twice", async t => {
  const { repo, write } = fixture(t);
  write("SOP.md", "安装依赖 → 单元测试 → 构建 → 预发部署 → 发布审批 → 生产部署 → 线上生效 → 投递报告");
  const release = (id: string) => {
    const sample = trace(id);
    sample.events[4]!.step = "deploy-prod";
    sample.events.splice(3, 0, {
      step: "deploy-staging", kind: "pipeline", status: "succeeded",
      environment: "staging", version: "build-7", evidenceRef: "stage-ok",
    });
    return sample;
  };
  const { tree, replay } = await onboardProject({ repo, history: [release("ref")], replay: [release("new")] });
  assert.equal(replay.status, "matched", JSON.stringify(tree.gaps));
  assert.deepEqual(tree.nodes.filter(n => n.kind === "pipeline").map(n => n.environment), ["staging", "production"]);
  assert.deepEqual(tree.nodes.find(n => n.id === "approval")?.requires, ["deploy-staging"]);
  assert.deepEqual(tree.nodes.find(n => n.id === "deploy-prod")?.requires, ["approval"]);
  const wrong = release("other");
  wrong.events[5]!.requires = ["build"];
  assert.ok(replayDelivery(tree, [wrong]).cases[0]?.issues.some(i => i.code === "dependencies"));
});

test("reference conflicts cannot be hidden behind a successful holdout", async t => {
  const { repo } = fixture(t);
  const old = trace("before");
  [old.events[3], old.events[4]] = [old.events[4]!, old.events[3]!];
  const { tree, replay } = await onboardProject({ repo, history: [old], replay: [trace("after")] });
  assert.notEqual(replay.status, "matched");
  assert.ok(tree.gaps.some(g => g.includes("history")), JSON.stringify(tree.gaps));
});

test("a stale, missing or unbound release cannot be counted as verified", async t => {
  const { repo } = fixture(t);
  const { tree } = await onboardProject({ repo, history: [trace("reference")] });
  const missing = trace("without-build");
  delete missing.events[2]!.version;
  const report = replayDelivery(tree, [missing]);
  assert.equal(report.status, "mismatch");
  assert.ok(report.cases[0]?.issues.some(i => i.code === "version"));
});

test("unknown instructions, symlinks and sensitive values are not silently trusted", async t => {
  const { repo, root, write } = fixture(t);
  const outside = path.join(root, "untouched.txt");
  fs.writeFileSync(outside, "outside-content");
  fs.mkdirSync(path.join(repo, "docs"));
  if (process.platform !== "win32") fs.symlinkSync(outside, path.join(repo, "docs", "delivery.md"));
  write("SOP.md", "1. 安装依赖\n2. 可选单测\n3. 构建\n4. 令牌 token=never-forward\n5. 手工站点交接\n");
  const result = await onboardProject({ repo, agent: async input => {
    assert.doesNotMatch(JSON.stringify(input), /outside-content|never-forward|do-not-run/);
    return { nodes: input.draft };
  } });
  assert.ok(result.tree.gaps.includes("omitted-sop-content"));
  if (process.platform !== "win32") assert.ok(result.tree.gaps.includes("skipped-symlink"));
  assert.ok(result.tree.gaps.some(g => g.startsWith("unmapped:")));
  assert.equal(result.replay.status, "unverified");
  assert.equal(fs.readFileSync(outside, "utf8"), "outside-content");
});

test("discovers Make targets and GitLab stages without running recipes or serializing sibling jobs", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-make-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "Makefile"), "test:\n\tprogram-not-to-run\nlint:\n\tprogram-not-to-run\n");
  fs.writeFileSync(path.join(root, ".gitlab-ci.yml"), [
    "stages: [quality, bundle]", "lint: { stage: quality, script: [make lint] }",
    "test: { stage: quality, script: [make test] }", "build: { stage: bundle, script: [make build] }",
  ].join("\n"));
  fs.writeFileSync(path.join(root, "SOP.md"), "- Lint\n- Unit tests\n- Build");
  const example = (id: string, steps: string[]): DeliveryTrace => ({
    requirementId: id, events: steps.map(step => ({ step, status: "passed", evidenceRef: "proof-" + step })),
  });
  const { tree, replay } = await onboardProject({ repo: root,
    history: [example("before", ["lint", "test", "build"])],
    replay: [example("after", ["test", "lint", "build"])],
  });
  assert.equal(replay.status, "matched", JSON.stringify(tree));
  assert.equal(tree.nodes.find(n => n.id === "lint")?.binding, "local-check");
  assert.equal(tree.nodes.find(n => n.id === "build")?.binding, "unresolved");
  assert.deepEqual(tree.nodes.at(-1)?.requires.sort(), ["lint", "test"]);
  assert.ok(tree.checks.some(c => c.command === "make test"));
  assert.doesNotMatch(JSON.stringify(tree), /program-not-to-run/);
});

test("missing sources and a changed SOP are visible even if the trace shape is unchanged", async t => {
  const { repo, write } = fixture(t);
  const { tree } = await onboardProject({ repo });
  const file = write("SOP.md", fs.readFileSync(path.join(repo, "SOP.md"), "utf8").replace("审批", "审批（负责人确认）"));
  const changed = await onboardProject({ repo });
  assert.notEqual(tree.digest, changed.tree.digest);
  fs.unlinkSync(file);
  const none = await onboardProject({ repo, history: [trace("old")], replay: [trace("holdout")] });
  assert.ok(none.tree.gaps.includes("no-sop"));
  assert.equal(none.replay.status, "unverified");
});

test("registered project gates are included without exposing holdout names, commands or contents", async t => {
  const { root, repo } = fixture(t);
  const configPath = path.join(root, "factory.json");
  const homeDir = path.join(root, "home");
  const role = { primary: "mock" };
  fs.writeFileSync(configPath, JSON.stringify({
    apiVersion: "software-factory/v1", kind: "FactoryConfig", metadata: { name: "demo" },
    runtime: { transportMode: "local-only", useSharedAgentPool: false },
    providers: { mock: { kind: "mock" } }, roles: { planner: role, builder: role, reviewer: role },
  }));
  const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
  kernel.factories.register({ configPath });
  kernel.projects.upsert({ id: "legacy", repo, config: {
    apiVersion: "software-factory/v1", kind: "ProjectConfig", metadata: { id: "legacy", name: "Example" },
    target: { repo }, requiredGates: {
      deterministic: [{ name: "test", command: "hidden-check-command" }],
      holdout: [{ name: "hidden-contract", type: "command", command: "hidden-test-command" }],
    },
  } }, "demo");
  const result = await kernel.projects.onboard("legacy", {
    history: [trace("past")], replay: [trace("new")],
    agent: async input => {
      assert.doesNotMatch(JSON.stringify(input), /hidden-/);
      return { nodes: input.draft };
    },
  }, "demo");
  assert.equal(result.tree.nodes.find(n => n.id === "test")?.binding, "project-policy");
  assert.doesNotMatch(JSON.stringify(result), /hidden-/);
  assert.ok(result.replay.cases[0]?.issues.some(i => i.step === "protected-1" && i.code === "missing"));
  assert.equal(kernel.sessions.list().length, 0);
});

test("Codex mapping compiles a read-only invocation with the mapping schema in a scratch directory", async t => {
  const { repo } = fixture(t);
  const role = { primary: "mapper" };
  const { config } = validateFactoryConfig({
    apiVersion: "software-factory/v1", kind: "FactoryConfig", metadata: { name: "demo" },
    runtime: { transportMode: "local-only", silentExecMode: "node-hidden" },
    providers: { mapper: { kind: "local-cli", preset: "codex", command: "synthetic-mapper" } },
    roles: { planner: role, builder: role, reviewer: role },
  });
  assert.ok(config);
  const { default: child } = await import("node:child_process");
  const { syncBuiltinESMExports } = await import("node:module");
  const spawn = child.spawn;
  let dir = "";
  const helper = [
    'import fs from "node:fs";',
    'const data = JSON.parse(fs.readFileSync(0, "utf8").trim().split("\\n").at(-1));',
    'fs.writeFileSync(process.argv[1], JSON.stringify({nodes:data.draft}));',
  ].join("\n");
  try {
    t.mock.method(child, "spawn", (cmd: string, args: string[], opts: Parameters<typeof spawn>[2]) => {
      assert.equal(cmd, "synthetic-mapper");
      assert.equal(args[args.indexOf("-s") + 1], "read-only");
      dir = String(opts?.cwd);
      assert.notEqual(dir, repo);
      assert.equal(args[args.indexOf("-C") + 1], dir);
      const schema = JSON.parse(fs.readFileSync(args[args.indexOf("--output-schema") + 1]!, "utf8"));
      assert.deepEqual(schema.required, ["nodes"]);
      assert.equal(JSON.stringify(args).includes(repo), false);
      return spawn(process.execPath, ["--input-type=module", "-e", helper, args[args.indexOf("-o") + 1]!], opts);
    });
    syncBuiltinESMExports();
    const { replay } = await onboardProject({ repo, history: [trace("ref")], replay: [trace("held")],
      agent: localMappingAgent(config, "mapper") });
    assert.equal(replay.status, "matched");
    assert.ok(dir && !fs.existsSync(dir));
    config.runtime.transportMode = "aether-hub";
    assert.throws(() => localMappingAgent(config, "mapper"), /local-only/);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("CLI distinguishes invalid, mismatched, and unverified inputs without creating runs", t => {
  const { repo, root } = fixture(t);
  const cli = path.resolve("dist/src/cli.js");
  const call = (...args: string[]) => spawnSync(process.execPath, [cli, "project", "onboard", "--repo", repo, ...args],
    { windowsHide: true, encoding: "utf8", cwd: root, env: { ...process.env, SF_HOME: path.join(root, "no-factory") } });
  const noReplay = call();
  assert.equal(noReplay.status, 3);
  assert.equal(JSON.parse(noReplay.stdout).replay.status, "unverified");
  const file = path.join(root, "replay.json");
  const sample = trace("holdout");
  sample.events.pop();
  fs.writeFileSync(file, JSON.stringify([sample]));
  const mismatched = call("--replay", file);
  assert.equal(mismatched.status, 2);
  assert.equal(JSON.parse(mismatched.stdout).replay.status, "mismatch");
  const invalid = call("--history", file, "--replay", file);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /overlap/i);
  assert.equal(fs.existsSync(path.join(root, "no-factory")), false);
});

test("conflicting historical order yields a reviewable draft instead of an artificial cycle", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-orders-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "Makefile"), "test:\nlint:\nbuild:\n");
  fs.writeFileSync(path.join(root, "SOP.md"), "- Unit tests\n- Lint\n- Build");
  const record = (id: string, order: string[]): DeliveryTrace => ({
    requirementId: id, events: order.map(step => ({ step, status: "passed", evidenceRef: step })),
  });
  const { tree, replay } = await onboardProject({
    repo: root, history: [record("a", ["lint", "test", "build"]), record("b", ["test", "lint", "build"])],
    replay: [record("c", ["test", "lint", "build"])],
  });
  assert.equal(replay.status, "unverified");
  assert.ok(tree.gaps.some(g => g.startsWith("ambiguous-history-order")));
  assert.deepEqual(new Set(tree.nodes.at(-1)?.requires), new Set(["test", "lint"]));
});

test("omitting approval evidence cannot produce a matched report even if an export also omits it", async t => {
  const { repo } = fixture(t);
  const past = trace("sample");
  past.events.splice(3, 1);
  const { tree, replay } = await onboardProject({
    repo, replay: [past], agent: async ({ draft }) => ({
      nodes: draft.filter(n => n.id !== "approval").map(n =>
        n.id === "deploy" ? { ...n, requires: ["build"] } : n),
    }),
  });
  assert.equal(replay.status, "unverified");
  assert.ok(tree.gaps.some(g => g.startsWith("unmapped:")));
});
