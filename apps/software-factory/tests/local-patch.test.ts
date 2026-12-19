import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { LocalCliAdapter } from "../src/adapters/local-cli-adapter.js";
import type { BuildRequest } from "../src/adapters/types.js";
import { validateAgentPoolConfig } from "../src/config/loader.js";
import { compileRoleForLocalCli } from "../src/profiles/compiler.js";
import { readTrace } from "../src/trace/store.js";
import type { LocalCliProviderConfig, ResolvedRoleContext } from "../src/types.js";

const provider = { kind: "local-cli", preset: "codex", codexBuildMode: "patch" } as const;
const role: ResolvedRoleContext = {
  roleName: "builder",
  capabilities: {
    toolsAllow: [], toolsDeny: [], mcpAllow: [], mcpDeny: [], skills: [],
    readDirs: [".."], writeDirs: ["src/**"], denyDirs: ["src/private/**"],
  },
};

function temporary(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-patch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("Codex patch builds are opt-in, read-only and reject unsafe overrides", t => {
  const worktreePath = temporary(t);
  const compile = (provider: LocalCliProviderConfig) => compileRoleForLocalCli({
    provider, role, stage: "build", worktreePath, artifactsDir: worktreePath,
  });
  const valid = (agent: unknown) => validateAgentPoolConfig({
    apiVersion: "software-factory/v1", kind: "AgentPoolConfig", providers: { agent },
  }).valid;
  assert.ok(compile({ kind: "local-cli", preset: "codex" }).args.includes("workspace-write"));
  const extraArgs = [
    "--ignore-user-config", "--disable", "shell_tool", "--disable", "multi_agent",
    "--json", "--enable", "respect_system_proxy", "-c", 'windows.sandbox="elevated"',
  ];
  const config = { ...provider, extraArgs, codexBuildSandbox: "danger-full-access" as const };
  assert.ok(valid(config));
  const { args } = compile(config);
  assert.equal(args[args.indexOf("-s") + 1], "read-only");
  assert.ok(!args.includes("--add-dir"));
  assert.deepEqual(args.slice(-extraArgs.length), extraArgs);
  const schema = JSON.parse(fs.readFileSync(args[args.indexOf("--output-schema") + 1]!, "utf8"));
  assert.deepEqual(schema.properties.operations.items.properties.action.enum, ["write"]);
  for (const invalid of [
    { ...provider, preset: "agy" }, { ...provider, kind: "mock" },
    { ...provider, codexBuildMode: "direct" }, { ...provider, codexBuildMode: null },
    ...[
      ["--sandbox=workspace-write"], ["--full-auto"], ["-s", "danger-full-access"],
      ["-c", 'sandbox_mode="danger-full-access"'], ["--disable", "shell_tool", "--yolo"],
      ["--enable", "shell_tool"], ["-c"], "--json",
    ].map(extraArgs => ({ ...provider, extraArgs })),
  ]) {
    assert.equal(valid(invalid), false, JSON.stringify(invalid));
    assert.throws(() => compile(invalid as LocalCliProviderConfig), /codexBuildMode|extraArgs/);
  }
});

const write = { action: "write", path: "src/greeting.txt", content: "Hello!" };
const response = { summary: "Updated greeting", operations: [write] };

function fixture(t: TestContext) {
  const dir = temporary(t);
  const runId = path.basename(dir);
  const worktreePath = path.join(dir, "tree");
  fs.mkdirSync(worktreePath);
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ runId, factoryId: "factory" }));
  // Node treats the first Codex argument ("exec") as a script in the isolated worktree.
  fs.writeFileSync(path.join(worktreePath, "exec"), [
    'const fs = require("node:fs")',
    'fs.writeFileSync("../prompt", fs.readFileSync(0))',
    'if (fs.existsSync("../reply")) fs.copyFileSync("../reply", process.argv[process.argv.indexOf("-o") + 1])',
    'process.stdout.write(fs.readFileSync("../stream"))',
  ].join(";"));
  fs.writeFileSync(path.join(dir, "stream"), JSON.stringify(response));
  const reply = (value: unknown) => fs.writeFileSync(path.join(dir, "reply"), JSON.stringify(value));
  reply(response);
  const adapter = new LocalCliAdapter("agent", { ...provider, command: process.execPath, timeoutSec: 10 });
  const req: BuildRequest = {
    providerId: "agent", round: 1, role, contextSnippets: [],
    runtime: { runId, runDir: dir, logsDir: dir, worktreePath, silentExecMode: "pythonw" },
    specView: {
      id: "order", title: "Greeting", riskLevel: "green",
      intent: { goal: "Welcome visitors", requirements: [], nonGoals: ["No HTML"] },
      scope: { allowedPaths: ["**/*.txt"], forbiddenPaths: ["src/blocked.txt"] },
      deterministicCheckNames: [],
    },
    plan: {
      summary: "factory-plan", steps: [], plannedFiles: [], risks: [],
      providerId: "planner", createdAt: new Date().toISOString(),
    },
  };
  return { dir, worktreePath, req, adapter, reply };
}

for (const native of [false, true]) {
  test("Codex applies traced writes from " + (native ? "submitGoal" : "build"), async t => {
    const { dir, worktreePath, req, adapter } = fixture(t);
    const result = native ? await adapter.harness.submitGoal(req) : await adapter.build(req);
    assert.deepEqual(result.operationsApplied, ["write:src/greeting.txt"]);
    assert.equal(result.summary, response.summary);
    assert.equal(fs.readFileSync(path.join(worktreePath, write.path), "utf8"), write.content);
    const prompt = fs.readFileSync(path.join(dir, "prompt"), "utf8");
    assert.equal(prompt.includes("factory-plan"), !native);
    assert.match(prompt, /No HTML/);
    assert.match(prompt, /"operations"/);
    assert.doesNotMatch(prompt, /"delete"|"replace"|Edit files directly/);
    const completed = readTrace(dir).events.filter(e => e.type === "tool.completed");
    assert.deepEqual(completed.map(e => e.tool), ["local-cli", "workspace.patch"]);
  });
}

test("Codex never applies CLI stream data or an earlier attempt's patch", async t => {
  const { dir, worktreePath, req, adapter } = fixture(t);
  await adapter.build(req);
  fs.mkdirSync(path.join(worktreePath, "src"), { recursive: true });
  fs.writeFileSync(path.join(worktreePath, write.path), "Keep this");
  fs.unlinkSync(path.join(dir, "reply"));
  await assert.rejects(adapter.build(req), /missing|empty/i);
  assert.equal(fs.readFileSync(path.join(worktreePath, write.path), "utf8"), "Keep this");
});

test("Codex rejects malformed messages and unsafe batches before any write", async t => {
  const { dir, worktreePath, req, adapter, reply } = fixture(t);
  const src = path.join(worktreePath, "src");
  fs.mkdirSync(src);
  const outside = path.join(dir, "outside.txt");
  fs.writeFileSync(outside, "Keep this");
  fs.linkSync(outside, path.join(src, "alias.txt"));
  fs.symlinkSync(dir, path.join(src, "escape"), "junction");
  for (const invalid of [
    null, { ...response, operations: [] }, { ...response, summary: " " },
    { ...response, text: JSON.stringify(response) },
    ...[
      write, null, { ...write, action: "delete" }, { ...write, content: false },
      { ...write, target: "unexpected" },
      ...[
        "src/greeting.txt/nested.txt", "src/blocked.txt", "src/BLOCKED.txt",
        "src/private/hidden.txt", "other.txt", "src/file.js",
        "src/../outside.txt", "src//blocked.txt", "src/./blocked.txt", "src/file:ads.txt",
        "src/.git/config.txt", "src/alias.txt", "src/escape/outside.txt", outside,
      ].map(path => ({ ...write, path })),
    ].map(operation => ({ ...response, operations: [write, operation] })),
  ]) {
    reply(invalid);
    await assert.rejects(adapter.build(req), /patch|scope/i, JSON.stringify(invalid));
    assert.ok(!fs.existsSync(path.join(worktreePath, write.path)));
    assert.equal(fs.readFileSync(outside, "utf8"), "Keep this");
  }
});

test("native Claude sessions require an explicit compatible provider without competing flags", () => {
  const valid = (agent: object) => validateAgentPoolConfig({
    apiVersion: "software-factory/v1", kind: "AgentPoolConfig", providers: { agent },
  }).valid;
  const session = { kind: "local-cli", preset: "claude", claudeNativeSession: true };
  assert.ok(valid(session));
  for (const invalid of [
    { ...session, preset: "codex" }, { ...session, claudeNativeSession: "yes" },
    { ...session, extraArgs: ["--continue"] }, { ...session, extraArgs: ["--resume", "another"] },
  ]) assert.equal(valid(invalid), false);
});

test("a patch waiting for input cannot apply writes", async t => {
  const { worktreePath, req, adapter, reply } = fixture(t);
  const summary = "SF_WAITING_INPUTS\nNeed approval";
  reply({ summary, operations: [] });
  const result = await adapter.harness.submitGoal(req);
  assert.equal(result.needsInput, true);
  assert.deepEqual(result.operationsApplied, []);
  reply({ summary, operations: [write] });
  await assert.rejects(adapter.build(req), /cannot include writes/);
  assert.equal(fs.existsSync(path.join(worktreePath, write.path)), false);
});
