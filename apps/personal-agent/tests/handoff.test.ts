import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { Store } from "../src/store.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createFactoryKernel, createPaClient, startPaDelegation } from "../../software-factory/dist/src/kernel/index.js";

const scope = { factoryId: "factory", projectId: "project", callerId: "assistant" };
const intent = {
  goal: "Create greeting", constraints: ["Only text"], deliveryTarget: { level: "local" },
  acceptance: [{ criterionId: "greeting", text: "The greeting is Hello" }],
};
const cli = path.resolve(import.meta.dirname, "../src/cli.ts");

function childEnvironment(dir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(dir, "empty.gitconfig") };
  if (process.platform === "win32") {
    const root = process.env.SystemRoot!;
    const system = path.join(root, "System32");
    Object.assign(env, { SystemRoot: root, ComSpec: path.join(system, "cmd.exe"),
      PATHEXT: ".COM;.EXE;.BAT;.CMD", PATH: system + ";" + env.PATH });
  }
  return env;
}

function factory(dir: string, env: NodeJS.ProcessEnv) {
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args,
    { cwd: repo, env, windowsHide: true, timeout: 10_000, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");

  const scenarioPath = path.join(dir, "scenario.json");
  fs.writeFileSync(scenarioPath, JSON.stringify({ builds: { default: { operations: [
    { action: "write", path: "result.txt", content: "Hello" },
  ] } } }));
  const configPath = path.join(dir, "factory.json");
  const role = { primary: "fake" };
  fs.writeFileSync(configPath, JSON.stringify({
    apiVersion: "software-factory/v1", kind: "FactoryConfig", metadata: { name: "Example" },
    providers: { fake: { kind: "mock", scenarioPath } },
    runtime: { runsDir: "runs", silentExecMode: "pythonw", commitMode: "verify-only" },
    roles: { planner: role, builder: role, reviewer: role },
  }));
  const kernel = createFactoryKernel({ homeDir: path.join(dir, "sf"), autoSeedDefaultFactory: false });
  kernel.factories.register({ id: scope.factoryId, configPath });
  kernel.projects.upsert({ id: scope.projectId, repo, config: {
    apiVersion: "software-factory/v1", kind: "ProjectConfig", metadata: { id: scope.projectId, name: "Demo" },
    target: { repo, baseBranch: "main" },
    defaults: { riskLevel: "green", scope: { allowedPaths: ["result.txt"] }, gates: {
      deterministic: [{ name: "hello", command: "node -e \"require('node:assert').equal(require('node:fs').readFileSync('result.txt','utf8'),'Hello')\"" }],
      review: { enabled: true, requireApprove: true },
    } },
  } }, scope.factoryId);
  return kernel;
}

test("separate PA processes share one delegation and suspend completion when access or proof expires",
  { timeout: 120_000 }, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-handoff-"));
    const env = childEnvironment(dir);
    const token = randomBytes(32).toString("hex");
    const operations = ["capabilities", "submit", "get", "events", "exceptions"];
    let authorized = true;
    t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
    const kernel = factory(dir, env);
    const host = await startPaDelegation({ kernel, grants: () => authorized ? [{ token, scope, operations }] : [] });
    t.after(() => host.close());
    const client = createPaClient({ url: host.url, scope, token });
    const workerEnv: NodeJS.ProcessEnv = {};
    const cliEnv = { ...env, PA_HOME: path.join(dir, "pa"), SF_PA_URL: host.url, SF_PA_TOKEN: token,
      SF_PA_FACTORY: scope.factoryId, SF_PA_PROJECT: scope.projectId, SF_PA_CALLER: scope.callerId };

    // Leave the event loop free to serve SF requests while the CLI runs in a fresh process.
    async function run(command: { op: string; [key: string]: unknown }, allowFailure = false) {
      const { code, stdout, stderr } = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
        const child = execFile(process.execPath, [cli], {
          cwd: dir, env: { ...cliEnv, ...workerEnv }, windowsHide: true, timeout: 30_000, killSignal: "SIGKILL", encoding: "utf8",
        }, (error, stdout, stderr) => {
          if (error && (error.killed || typeof error.code !== "number")) return reject(error);
          resolve({ code: Number(error?.code ?? 0), stdout, stderr });
        });
        child.stdin!.on("error", reject).end(JSON.stringify(command) + "\n", "utf8");
      });
      assert.ok(!(stdout + stderr).includes(token), "PA leaked the test credential");
      if (workerEnv.PA_LEASE_TOKEN) assert.ok(!(stdout + stderr).includes(workerEnv.PA_LEASE_TOKEN));
      if (!allowFailure) assert.equal(code, 0, command.op + " failed: " + stdout + stderr);
      if (code !== 0 && !stdout) return { code, body: undefined };
      assert.match(stdout, /^[^\r\n]+\r?\n?$/);
      return { code, body: JSON.parse(stdout) };
    }

    await run({ op: "goal", id: "demo", title: "本地问候", acceptance: "问候内容为 Hello" });
    await run({ op: "task", id: "work", goalId: "demo", title: "写入问候" });
    const submit = { op: "submit", id: "work", intent };
    const replies = await Promise.all([run(submit, true), run(submit, true)]);
    assert.ok(replies.some(reply => reply.code === 0), JSON.stringify(replies));
    const pending = host.pending(scope);
    assert.equal(pending.length, 1);
    const { requirementId, revision } = pending[0]!;
    assert.equal(revision, 1);
    assert.deepEqual(pending[0]!.intent, intent);
    const sessions = () => kernel.sessions.list({ factoryId: scope.factoryId });
    assert.equal(sessions().length, 0);

    async function brief() {
      const { goals, tasks } = (await run({ op: "brief" })).body;
      assert.equal(goals.length, 1);
      assert.equal(goals[0].id, "demo");
      assert.ok(goals[0].status && goals[0].status !== "completed");
      assert.equal(tasks.length, 1);
      const task = tasks[0];
      assert.equal(task.id, "work");
      assert.equal(task.delegation.requirementId, requirementId);
      assert.equal(task.delegation.revision, revision);
      assert.deepEqual(task.delegation.scope, scope);
      return task;
    }

    assert.notEqual((await brief()).status, "completed");
    assert.equal(await host.dispatch(scope, requirementId, revision, {
      execution: "managed", checks: [{ criterionId: "greeting", layer: "deterministic", name: "hello" }],
    }), true);
    const snapshot = await client.request({ op: "get", requirementId });
    assert.equal(snapshot.body.status, "completed");
    const detail = await kernel.sessions.get(snapshot.body.criteria[0].runId, scope.factoryId);
    const file = path.join(detail.state.worktreePath, "result.txt");
    assert.equal(fs.readFileSync(file, "utf8"), "Hello");

    const sync = { op: "sync", id: "work" };
    await run(sync);
    const done = await brief();
    assert.equal(done.status, "completed");
    assert.ok(Array.isArray(done.evidence) && done.evidence.length > 0);
    cliEnv.SF_PA_TOKEN = "";
    await run(sync, true);
    const withoutCredentials = await brief();
    assert.equal(withoutCredentials.status, "paused");
    assert.deepEqual(withoutCredentials.evidence, []);
    cliEnv.SF_PA_TOKEN = token;
    await run(sync);
    assert.equal((await brief()).status, "completed");
    authorized = false;
    await run(sync, true);
    assert.equal((await brief()).status, "paused");
    authorized = true;
    await run(sync);
    assert.equal((await brief()).status, "completed");

    fs.writeFileSync(file, "tampered");
    assert.equal((await client.request({ op: "get", requirementId })).body.code, "unavailable");
    await run(sync);
    assert.equal((await brief()).status, "paused");
    await host.refresh(scope);
    assert.equal((await client.request({ op: "get", requirementId })).body.status, "reopened");
    await run(sync);
    assert.equal((await brief()).status, "reopened");
    assert.equal(sessions().length, 1);

    // A new process may use a fresh grant to reconcile the binding. A stale grant
    // must not contact SF or write a newer PA snapshot.
    const admin = new Store(cliEnv.PA_HOME);
    try {
      function grant(holder: string, expected: number) {
        const secret = randomBytes(32).toString("hex");
        const lease = admin.transfer("work", expected, holder, secret, 60000);
        return { PA_LEASE_TASK: "work", PA_LEASE_EPOCH: String(lease.epoch), PA_LEASE_TOKEN: secret };
      }
      const old = grant("first", 0);
      const current = grant("second", 1);
      const sequence = admin.brief().sequence;
      Object.assign(workerEnv, old);
      assert.notEqual((await run(submit, true)).code, 0);
      assert.equal(admin.brief().sequence, sequence);
      Object.assign(workerEnv, current);
      assert.notEqual((await run({ op: "brief" }, true)).code, 0);
      const handoff = (await run(submit)).body;
      assert.equal(handoff.status, "reopened");
      assert.equal(handoff.delegation.requirementId, requirementId);
      assert.equal(sessions().length, 1);
    } finally { admin.close(); }
  });
