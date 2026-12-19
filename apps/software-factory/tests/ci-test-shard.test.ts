import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const shardUrl = new URL("../../scripts/run-test-shard.mjs", import.meta.url);
const { assignShards, discoverTestFiles, loadShardWeights, parseShardArgs, weightTestFiles } = await import(shardUrl.href);

const testsDir = fileURLToPath(new URL(".", import.meta.url));

test("every compiled test file is assigned to exactly one shard", () => {
  const files = discoverTestFiles(testsDir);
  assert.ok(files.length > 0, "expected compiled test files");
  const weighted = weightTestFiles(files, loadShardWeights());
  assert.ok(weighted.every((file: { weight: number }) => file.weight > 0), "every test file needs a positive weight");
  const all = files.map((file: { path: string }) => file.path).sort();
  for (const total of [1, 2, 3, 4]) {
    const shards = assignShards(weighted, total);
    assert.equal(shards.length, total);
    assert.ok(shards.every((shard: string[]) => shard.length > 0), `shard ${total} left empty`);
    const assigned = shards.flat().sort();
    assert.deepEqual(assigned, all, `shards ${total} must partition every test file`);
  }
});

test("shard assignment is deterministic and keeps weight balanced", () => {
  const files = [
    { path: "e.test.js", size: 20, weight: 20 },
    { path: "a.test.js", size: 100, weight: 100 },
    { path: "d.test.js", size: 40, weight: 40 },
    { path: "c.test.js", size: 60, weight: 60 },
    { path: "b.test.js", size: 80, weight: 80 },
  ];
  const first = assignShards(files, 3);
  const reordered = assignShards([...files].reverse(), 3);
  assert.deepEqual(reordered, first);
  const byName = new Map(files.map((file) => [file.path, file.weight]));
  const weights = first.map((shard: string[]) => shard.reduce((sum: number, name: string) => sum + byName.get(name)!, 0));
  assert.ok(Math.max(...weights) - Math.min(...weights) <= 20);
  assert.deepEqual(first.flat().sort(), files.map((file) => file.path).sort());
});

test("weights catalog validates entries and falls back to size for new files", () => {
  const weights = loadShardWeights();
  const known = Object.entries(weights.secondsByFile);
  assert.ok(known.length > 0, "expected measured weights");
  assert.ok(known.every(([name, seconds]) => name.endsWith(".test.js") && typeof seconds === "number" && seconds > 0));
  const weighted = weightTestFiles(
    [
      { path: "resume-and-evidence.test.js", size: 1 },
      { path: "brand-new.test.js", size: 2048 },
    ],
    weights,
  );
  assert.equal(weighted[0].weight, weights.secondsByFile["resume-and-evidence.test.js"]);
  assert.equal(weighted[1].weight, 2 * weights.fallbackSecondsPerKb);

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-shard-weights-"));
  try {
    const badPath = path.join(temp, "bad.json");
    fs.writeFileSync(badPath, JSON.stringify({ fallbackSecondsPerKb: 1, secondsByFile: { "a.test.js": 0 } }));
    assert.throws(() => loadShardWeights(badPath), /positive number/);
    fs.writeFileSync(badPath, JSON.stringify({ fallbackSecondsPerKb: 0, secondsByFile: {} }));
    assert.throws(() => loadShardWeights(badPath), /fallbackSecondsPerKb/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("shard arguments fail closed on invalid indices and unusable totals", () => {
  assert.deepEqual(parseShardArgs(["1", "4"]), { index: 1, total: 4 });
  for (const args of [[], ["1"], ["0", "4"], ["5", "4"], ["1", "0"], ["x", "4"], ["1.5", "4"], ["1", "4", "extra"]]) {
    assert.throws(() => parseShardArgs(args), /shard|usage/, `expected rejection for ${JSON.stringify(args)}`);
  }
  const files = [{ path: "a.test.js", size: 10, weight: 10 }];
  assert.throws(() => assignShards(files, 0), /shard total/);
  assert.throws(() => assignShards(files, 2), /not enough test files/);
  assert.throws(() => assignShards([{ path: "a.test.js", size: 10 }], 1), /test file weight/);
});
