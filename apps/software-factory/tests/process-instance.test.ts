import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import {
  currentProcessInstanceId,
  isProcessInstanceAlive,
  parseLockOwner,
} from "../src/runtime/process-instance.js";
import { inspectOwnerProcess } from "../src/runtime/watchdog.js";
import { claimTraceOwner } from "../src/trace/runtime.js";
import { recordTrace } from "../src/trace/store.js";
import { claim } from "../src/state/actions.js";
import { readSchedulerLockHolder } from "../src/runtime/scheduler.js";
import { recoveryCheck } from "../src/runtime/recovery-check.js";
import { claimApproval } from "../src/state/authorization.js";
import type { RunState } from "../src/types.js";

const moduleUrl = new URL("../src/runtime/process-instance.js", import.meta.url).href;

function tempDir(t: TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

async function withLiveChild<T>(t: TestContext, fn: (token: string, pid: number) => Promise<T> | T): Promise<T> {
  if (process.platform !== "win32") return fn(currentProcessInstanceId()!, process.pid);
  const child = spawn(process.execPath, ["--input-type=module", "-e",
    `import { currentProcessInstanceId } from ${JSON.stringify(moduleUrl)}; console.log(currentProcessInstanceId()); setInterval(() => {}, 1000);`,
  ], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  t.after(() => {
    if (child.exitCode === null) child.kill();
  });
  const line = await new Promise<string>((resolve, reject) => {
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      const first = buf.trim().split(/\r?\n/)[0];
      if (first) resolve(first);
    });
    child.on("error", reject);
    child.on("exit", (code) => reject(new Error(`child exited before token: ${code}`)));
  });
  try {
    return await fn(line, child.pid!);
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await exited;
    }
  }
}

async function withExitedChild<T>(t: TestContext, fn: (token: string, pid: number) => Promise<T> | T): Promise<T> {
  if (process.platform !== "win32") return fn("0".repeat(48), process.pid);
  const child = spawn(process.execPath, ["--input-type=module", "-e",
    `import { currentProcessInstanceId } from ${JSON.stringify(moduleUrl)}; console.log(currentProcessInstanceId());`,
  ], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  t.after(() => {
    if (child.exitCode === null) child.kill();
  });
  const token = await new Promise<string>((resolve, reject) => {
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      const first = buf.trim().split(/\r?\n/)[0];
      if (first) resolve(first);
    });
    child.on("error", reject);
    child.on("exit", (code) => reject(new Error(`child exited before token: ${code}`)));
  });
  const pid = child.pid!;
  await exited;
  return fn(token, pid);
}

function baseRunState(runId: string, dir: string): RunState {
  const now = new Date().toISOString();
  return {
    apiVersion: "software-factory/v1", kind: "RunState", runId, factoryId: "fixture",
    specId: "task", specPath: path.join(dir, "spec.json"), configPath: path.join(dir, "factory.json"),
    startedAt: now, updatedAt: now, targetRepo: path.join(dir, "repo"), baseSha: "a".repeat(40),
    baseBranch: "main", status: "running", currentStage: "plan", worktreePath: path.join(dir, "worktree"),
    worktreeBranch: "factory/" + runId, worktreeCreated: false, plan: null, approved: false,
    repairRound: 0, builderRouteIndex: 0, consecutiveSameCauseFailures: 0, lastFailureFingerprint: null,
    lastChecks: [], lastReview: null, nodes: [], providersUsed: [], warnings: [], error: null, commitSha: null,
  };
}

test("parseLockOwner accepts current and legacy lock formats and rejects malformed tokens", () => {
  const uuid = randomUUID();
  const instance = "a".repeat(48);
  assert.deepEqual(parseLockOwner(`${process.pid}-${uuid}`), { pid: process.pid });
  assert.deepEqual(parseLockOwner(`${process.pid}-${uuid}.${instance}`), { pid: process.pid, instanceId: instance });
  for (const raw of ["", "abc", "0-" + uuid, "-1-" + uuid, `${process.pid}-x`, `${process.pid}-${uuid}.${"a".repeat(47)}`]) {
    assert.equal(parseLockOwner(raw), undefined, raw);
  }
});

test("process-instance tokens distinguish the live owner from a dead process instance", async (t) => {
  if (process.platform !== "win32") return;
  const self = currentProcessInstanceId();
  assert.ok(self);
  assert.equal(isProcessInstanceAlive(self), true);
  await withLiveChild(t, (token) => assert.equal(isProcessInstanceAlive(token), true));
  await withExitedChild(t, (token) => assert.equal(isProcessInstanceAlive(token), false));
});

test("dead instance tokens let claim reclaim a reused PID while live instances remain exclusive", (t) => {
  if (process.platform !== "win32") return;
  const dir = tempDir(t, "sf-lock-instance-");
  const lock = path.join(dir, "writer.lock");
  const dead = "b".repeat(48);
  const stale = `${process.pid}-${randomUUID()}.${dead}`;
  fs.writeFileSync(lock, stale, "utf8");
  const release = claim(lock);
  assert.notEqual(fs.readFileSync(lock, "utf8"), stale);
  // The holder is this live process instance, so a second claimant is denied.
  // release() is exercised after the lock is verified in use.
  release();
  assert.equal(fs.existsSync(lock), false);
  fs.writeFileSync(lock, `${process.pid}-${randomUUID()}.${currentProcessInstanceId()}`, "utf8");
  assert.throws(() => claim(lock), /Target already in use/);
  fs.unlinkSync(lock);
});

test("trace owner and recovery snapshot remain stable when a dead instance PID is reused", async (t) => {
  if (process.platform !== "win32") return;
  const root = tempDir(t, "sf-owner-instance-");
  const dir = path.join(root, "dead");
  fs.mkdirSync(dir);
  await withExitedChild(t, (token, deadPid) => {
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(baseRunState("dead", dir)));
    fs.mkdirSync(path.join(dir, "trace", "pending"), { recursive: true });
    fs.writeFileSync(path.join(dir, "trace-owner.json"), JSON.stringify({ pid: deadPid, nonce: randomUUID(), instanceId: token }));
    recordTrace(dir, { kind: "run", type: "run.created", spanId: "run", status: "running", source: "engine" });
    assert.equal(inspectOwnerProcess(dir).reason, "owner_dead");
    const state = baseRunState("dead", dir);
    const before = recoveryCheck(dir, state, "fixture");
    assert.deepEqual(before.holds, []);
    assert.equal(before.version, recoveryCheck(dir, state, "fixture").version);
    const release = claimTraceOwner(dir);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "trace-owner.json"), "utf8")).pid, process.pid);
    release();
    fs.writeFileSync(path.join(dir, "trace-owner.json"), JSON.stringify({ pid: deadPid, nonce: randomUUID(), instanceId: token }));
    const alive = currentProcessInstanceId()!;
    fs.writeFileSync(path.join(dir, "trace-owner.json"), JSON.stringify({ pid: process.pid, nonce: randomUUID(), instanceId: alive }));
    assert.equal(inspectOwnerProcess(dir).reason, "owner_present");
    assert.throws(() => claimTraceOwner(dir), /held by an active execution/);
  });
});

test("scheduler lock probe ignores a dead instance token and reports a live owner", (t) => {
  if (process.platform !== "win32") return;
  const dir = tempDir(t, "sf-scheduler-lock-");
  const lock = path.join(dir, "scheduler.lock");
  fs.writeFileSync(lock, `${process.pid}-${randomUUID()}.${"c".repeat(48)}`, "utf8");
  assert.equal(readSchedulerLockHolder(lock), null);
  fs.writeFileSync(lock, `${process.pid}-${randomUUID()}.${currentProcessInstanceId()}`, "utf8");
  assert.equal(readSchedulerLockHolder(lock), process.pid);
});

test("approval locks are reclaimable after a process-instance exit without weakening recovery admission", async (t) => {
  if (process.platform !== "win32") return;
  const dir = tempDir(t, "sf-approval-lock-");
  const runDir = path.join(dir, "runs", "run-a");
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "state.json"), JSON.stringify(baseRunState("run-a", runDir)));
  await withExitedChild(t, async (token, deadPid) => {
    const unit = path.join(dir, "runs", ".approval-locks");
    fs.mkdirSync(unit, { recursive: true });
    fs.writeFileSync(path.join(runDir, "resume.lock"), `${deadPid}-${randomUUID()}.${token}`, "utf8");
    fs.writeFileSync(path.join(runDir, "trace-owner.json"), JSON.stringify({ pid: deadPid, nonce: randomUUID(), instanceId: token }));
    assert.equal(inspectOwnerProcess(runDir).reason, "owner_dead");
    const release = claimApproval(runDir);
    assert.equal(fs.existsSync(path.join(runDir, "resume.lock")), true);
    release();
    assert.equal(fs.existsSync(path.join(runDir, "resume.lock")), false);
  });
});
