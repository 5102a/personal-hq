import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectFactories, projectCheck, type HostProfile } from "../src/agentos.ts";

test("AgentOS binds one factory per project, refuses drift and preserves gates", async t => {
  const temp = mkdtempSync(join(tmpdir(), "factory-binding-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const catalog = join(temp, "catalog.json");
  const profile: HostProfile = {
    binary: join(temp, "no-runtime"), app: "assistant", factoryHome: join(temp, "factories-home"),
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
  const duplicate = structuredClone(profile);
  duplicate.projects.beta!.space = "alpha";
  await assert.rejects(connectFactories(catalog, duplicate), /duplicate_binding/);
  const result = await connectFactories(catalog, profile);
  assert.equal(result.length, 2);
  assert.deepEqual(await connectFactories(catalog, profile), result);
  const configPath = join(profile.factoryHome, "factories", "alpha", "factory.yaml");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  assert.equal(config.runtime.useSharedAgentPool, false);
  assert.equal(config.runtime.approvalMode, "three-gates");
  assert.equal(config.runtime.commitMode, "verify-only");
  assert.equal(config.providers.builder.agentOs.space, "alpha");
  assert.equal(config.providers.builder.agentOs.required, "codex");
  assert.throws(() => projectCheck(catalog, profile.factoryHome, "other", "builder", "task", "attempt",
    { operation: "probe" }), /unknown_route/);
  assert.throws(() => projectCheck(catalog, profile.factoryHome, "alpha", "planner", "task", "attempt",
    { operation: "plan" }), /agentos_unavailable/);
  writeFileSync(configPath, "changed");
  await assert.rejects(connectFactories(catalog, profile), /factory_conflict/);
  assert.equal(readFileSync(configPath, "utf8"), "changed");
});
