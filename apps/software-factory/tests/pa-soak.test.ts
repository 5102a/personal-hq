import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

const { runSoak, checkedGap } = await import(new URL("../../scripts/pa-soak.mjs", import.meta.url).href);
const dist = new URL("../", import.meta.url).href;

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-observer-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, maxRetries: 3 }));
  const out = path.join(dir, "evidence");
  const status = () => JSON.parse(fs.readFileSync(path.join(out, "status.json"), "utf8"));
  return { dir, out, status };
}

test("smoke reads the same in-flight sample across restarts without certifying 72 hours", { timeout: 45_000 }, async t => {
  const { out, status } = fixture(t);
  const report = await runSoak("smoke", out, dist);
  assert.deepEqual(status(), report);
  assert.equal(report.status, "passed");
  assert.equal(report.mode, "smoke");
  assert.equal(report.qualified72h, false);
  assert.ok(report.observedMs >= 1000);
  assert.ok(report.rounds >= 2);
  const rows = fs.readFileSync(path.join(out, "rounds.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(rows.length, report.rounds);
  assert.match(rows[0].anchor.digest, /^[a-f0-9]{64}$/);
  for (const [i, row] of rows.entries()) {
    assert.deepEqual(row.anchor, rows[0].anchor);
    assert.equal(row.anchor.status, "running");
    assert.equal(row.round, i + 1);
    assert.equal(row.requirementId, "probe-" + (i + 1));
    assert.equal(row.attemptsBeforeReplay, 1);
    assert.equal(row.redelivered, false);
    assert.equal(row.exception, "needs_reconciliation");
    assert.deepEqual(row.sequences, [2, 3, 4]);
    assert.equal(row.revokedStatus, 401);
  }
  await assert.rejects(runSoak("smoke", out, dist), { code: "EEXIST" });
  assert.deepEqual(status(), report);
});

test("failed worker leaves a failed report and no credited samples", async t => {
  const { dir, out, status } = fixture(t);
  const engine = path.join(dir, "src", "engine");
  fs.mkdirSync(engine, { recursive: true });
  fs.writeFileSync(path.join(engine, "gate.js"), 'exports.writeJsonAtomic = (file, data) => require("node:fs").writeFileSync(file, JSON.stringify(data));');
  await assert.rejects(runSoak("smoke", out, pathToFileURL(dir + path.sep).href), /http\.js/);
  assert.equal(status().status, "failed");
  assert.equal(status().rounds, 0);
  assert.equal(status().qualified72h, false);
  assert.match(status().error, /http\.js/);
});

test("stalls, wall clock jumps, suspension and skipped samples cannot count as continuous observation", () => {
  const start = { wall: 100, steady: 100 };
  assert.equal(checkedGap(start, { wall: 60_100, steady: 60_099 }), 60_000);
  for (const [wall, steady] of [[100, 101], [101, 100], [99, 102], [100_000, 60_100], [60_100, 100_000]]) {
    assert.throws(() => checkedGap(start, { wall, steady }), /clock|gap/);
  }
});
