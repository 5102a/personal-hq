import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import { writeJsonAtomic } from "../src/engine/gate.js";

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-atomic-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const file = path.join(root, "state.json");
  writeJsonAtomic(file, { revision: 0 });
  return { file, entries: () => fs.readdirSync(root), read: () => JSON.parse(fs.readFileSync(file, "utf8")) };
}

test("Windows sharing violations retry a single prepared file and leave the destination readable", t => {
  const { file, entries, read } = fixture(t);
  const rename = fs.renameSync;
  const temporary = new Set<fs.PathLike>();
  const failures = ["EPERM", "EACCES", "EBUSY"];
  const hook = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to !== file) return rename(from, to);
    temporary.add(from);
    assert.deepEqual(read(), { revision: 0 });
    const code = failures.shift();
    if (code) throw Object.assign(new Error("reader busy"), { code });
    rename(from, to);
  });
  const write = () => writeJsonAtomic(file, { revision: 1 });
  if (process.platform === "win32") {
    write();
    assert.equal(hook.mock.callCount(), 4);
    assert.deepEqual(read(), { revision: 1 });
  } else {
    assert.throws(write, /reader busy/);
    assert.equal(hook.mock.callCount(), 1);
    assert.deepEqual(read(), { revision: 0 });
  }
  assert.equal(temporary.size, 1);
  assert.deepEqual(entries(), ["state.json"]);
});

test("persistent denial is bounded, preserves the prior state and only removes the writer's temporary file", t => {
  const { file, entries, read } = fixture(t);
  const other = file + ".tmp." + process.pid;
  fs.writeFileSync(other, "other writer");
  const failure = Object.assign(new Error("persistent denial"), { code: "EPERM" });
  const hook = t.mock.method(fs, "renameSync", () => { throw failure; });
  assert.throws(() => writeJsonAtomic(file, { revision: 1 }), error => error === failure);
  const attempts = hook.mock.callCount();
  if (process.platform === "win32") assert.ok(attempts > 1 && attempts <= 112);
  else assert.equal(attempts, 1);
  assert.deepEqual(read(), { revision: 0 });
  assert.equal(fs.readFileSync(other, "utf8"), "other writer");
  assert.deepEqual(entries().sort(), ["state.json", path.basename(other)]);
});

test("unrelated failures propagate immediately and nested writes have distinct temporary files", t => {
  const { file, entries, read } = fixture(t);
  const rename = fs.renameSync;
  const failure = Object.assign(new Error("disk error"), { code: "EIO" });
  const sources: fs.PathLike[] = [];
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    sources.push(from);
    if (sources.length === 1) {
      writeJsonAtomic(file, { revision: 2 });
      throw failure;
    }
    rename(from, to);
  });
  assert.throws(() => writeJsonAtomic(file, { revision: 1 }), error => error === failure);
  assert.equal(sources.length, 2);
  assert.notEqual(sources[0], sources[1]);
  assert.deepEqual(read(), { revision: 2 });
  assert.deepEqual(entries(), ["state.json"]);
});

test("concurrent filesystem reads observe complete JSON snapshots throughout atomic replacement", { timeout: 15000 }, async t => {
  const { file, entries, read } = fixture(t);
  const reader = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const fs = require("node:fs");
    let reads = 0;
    let last = 0;
    const deadline = Date.now() + 10000;
    while (last < workerData.final && Date.now() < deadline) {
      const { revision, payload } = JSON.parse(fs.readFileSync(workerData.file, "utf8"));
      if (revision < last || (revision && payload !== String(revision).repeat(4096))) {
        throw new Error("Torn or out-of-order snapshot");
      }
      if (reads === 0 || (last === 0 && revision === 1)) parentPort.postMessage(revision);
      last = revision;
      reads++;
    }
    parentPort.postMessage({ reads, last });
  `, { eval: true, workerData: { file, final: 64 } });
  try {
    assert.deepEqual(await once(reader, "message"), [0]);
    const next = once(reader, "message");
    writeJsonAtomic(file, { revision: 1, payload: "1".repeat(4096) });
    assert.deepEqual(await next, [1]);
    const done = once(reader, "message");
    for (let revision = 2; revision <= 64; revision++) {
      writeJsonAtomic(file, { revision, payload: String(revision).repeat(4096) });
    }
    const [summary] = await done;
    assert.equal(summary.last, 64);
    assert.ok(summary.reads >= 3);
    assert.equal(read().revision, 64);
    assert.deepEqual(entries(), ["state.json"]);
  } finally {
    await reader.terminate();
  }
});
