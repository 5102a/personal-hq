import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import test from "node:test";
import { execSilent } from "../src/exec/silent-exec.js";

const posix = { skip: process.platform === "win32" };
const fixture = `
  const spawn = require('node:child_process').spawn;
  for (const detached of [false, true]) {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 6000)'], {detached, stdio: 'ignore'});
    child.unref();
    console.log(child.pid);
  }
`;

function isLive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (err) { assert.equal((err as NodeJS.ErrnoException).code, "ESRCH"); return false; }
}

for (const scenario of ["timeout", "parent exit", "cancel"]) {
  test("guarded CLI reaps only its own workers on " + scenario, posix, async t => {
    const sibling = spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], {
      stdio: "ignore", windowsHide: true,
    });
    t.after(() => { sibling.kill(); });
    const controller = new AbortController();
    const quickExit = scenario === "parent exit";
    const options = {
      command: process.execPath,
      args: ["-e", fixture + `setTimeout(() => process.exit(1), ${quickExit ? 850 : 3000})`],
      timeoutSec: scenario === "timeout" ? 1.1 : 5,
      signal: controller.signal, killProcessGroup: true,
    };
    const timer = scenario === "cancel" ? setTimeout(() => controller.abort(), 1000) : undefined;
    const result = await execSilent(options);
    clearTimeout(timer);
    const pids = result.stdout.trim().split(/\s+/).map(Number);
    assert.equal(pids.length, 2);
    assert.ok(pids.every(pid => Number.isSafeInteger(pid) && pid > 1));
    for (let i = 0; i < 10 && pids.some(isLive); i++) await wait(30);
    assert.deepEqual(pids.filter(isLive), []);
    assert.ok(sibling.pid && isLive(sibling.pid));
    assert.equal(result.timedOut, scenario === "timeout");
    assert.equal(result.exitCode, scenario === "timeout" ? 124 : scenario === "cancel" ? 130 : 1);
  });
}

test("guarded CLI handles an early stdin close without crashing its host", async () => {
  const result = await execSilent({
    command: process.execPath, args: ["-e", "process.exit(3)"], stdin: "x".repeat(1024 * 1024),
    killProcessGroup: true, timeoutSec: 5, mode: "node-hidden",
  });
  assert.equal(result.exitCode, 3);
});

test("a guarded command cannot fill unbounded output buffers or report success after overflow", posix, async () => {
  const result = await execSilent({ command: process.execPath, killProcessGroup: true, timeoutSec: 10,
    args: ["-e", "process.stdout.write(Buffer.alloc(17*1024*1024))"] });
  assert.equal(result.stoppedBy, "output_limit");
  assert.notEqual(result.exitCode, 0);
  assert.ok(Buffer.byteLength(result.stdout) <= 16 * 1024 * 1024);
  assert.equal(result.processExited, true);
});

test("descendant tracking rejects reused pids and keeps reparented workers", async () => {
  const { ownedProcesses } = await import("../src/exec/process-tree.js");
  const pid = process.pid + 200;
  const leader = { pid, group: pid, parent: process.pid, birth: "T0" };
  const worker = { pid: pid + 1, group: pid + 1, parent: pid, birth: "T1" };
  const other = { pid: pid + 2, group: pid + 2, parent: 1, birth: "T2" };
  const first = ownedProcesses(pid, [leader, worker, other], new Map());
  assert.deepEqual([...first.keys()], [pid, worker.pid]);
  const orphan = { ...worker, parent: 1 };
  const next = ownedProcesses(pid, [other, orphan], first);
  assert.deepEqual([...next.keys()], [worker.pid]);
  assert.equal(ownedProcesses(pid, [{ ...orphan, birth: "T3" }, other], next).size, 0);
});

test("the process guard stops a growing group with an isolated low ceiling", posix, async t => {
  const { guardTree } = await import("../src/exec/process-tree.js");
  const child = spawn(process.execPath, ["-e", fixture + "setTimeout(()=>{},5000)"], {
    detached: true, stdio: "ignore", windowsHide: true,
  });
  const pid = child.pid!;
  assert.ok(pid > 1);
  let trip!: () => void;
  let expired!: (error: Error) => void;
  const limited = new Promise<void>((resolve, reject) => { trip = resolve; expired = reject; });
  const stop = guardTree(pid, trip, 2);
  let killed = false;
  t.after(async () => { if (!killed) await stop(true); });
  const timer = setTimeout(() => expired(new Error("process cap was not enforced")), 4000);
  try {
    await limited;
    const observation = await stop(true);
    killed = true;
    assert.ok(observation.peakProcesses >= 3);
    assert.equal(observation.processExited, true);
    assert.equal(isLive(pid), false);
  } finally { clearTimeout(timer); }
});

test("a broken output consumer stops the command instead of crashing the host", async () => {
  const result = await execSilent({ command: process.execPath, killProcessGroup: true, mode: "node-hidden",
    args: ["-e", "console.log('message'); setTimeout(()=>{},5000)"], timeoutSec: 3,
    onStdout() { throw new Error("private receiver details"); } });
  assert.equal(result.stoppedBy, "output_error");
  assert.notEqual(result.exitCode, 0);
  assert.doesNotMatch(result.error ?? "", /private/);
});
