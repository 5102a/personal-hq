import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const shardUrl = new URL("../../scripts/run-test-shard.mjs", import.meta.url);
const { assignShards, discoverTestFiles, parseShardArgs } = await import(shardUrl.href);

const testsDir = fileURLToPath(new URL(".", import.meta.url));

test("every compiled test file is assigned to exactly one shard", () => {
  const files = discoverTestFiles(testsDir);
  assert.ok(files.length > 0, "expected compiled test files");
  const all = files.map((file: { path: string }) => file.path).sort();
  for (const total of [1, 2, 3, 4]) {
    const shards = assignShards(files, total);
    assert.equal(shards.length, total);
    assert.ok(shards.every((shard: string[]) => shard.length > 0), `shard ${total} left empty`);
    const assigned = shards.flat().sort();
    assert.deepEqual(assigned, all, `shards ${total} must partition every test file`);
  }
});

test("shard assignment is deterministic and keeps weight balanced", () => {
  const files = [
    { path: "e.test.js", size: 20 },
    { path: "a.test.js", size: 100 },
    { path: "d.test.js", size: 40 },
    { path: "c.test.js", size: 60 },
    { path: "b.test.js", size: 80 },
  ];
  const first = assignShards(files, 3);
  const reordered = assignShards([...files].reverse(), 3);
  assert.deepEqual(reordered, first);
  const sizes = new Map(files.map((file) => [file.path, file.size]));
  const weights = first.map((shard: string[]) => shard.reduce((sum: number, name: string) => sum + sizes.get(name)!, 0));
  assert.ok(Math.max(...weights) - Math.min(...weights) <= 100);
  assert.deepEqual(first.flat().sort(), files.map((file) => file.path).sort());
});

test("shard arguments fail closed on invalid indices and unusable totals", () => {
  assert.deepEqual(parseShardArgs(["1", "4"]), { index: 1, total: 4 });
  for (const args of [[], ["1"], ["0", "4"], ["5", "4"], ["1", "0"], ["x", "4"], ["1.5", "4"], ["1", "4", "extra"]]) {
    assert.throws(() => parseShardArgs(args), /shard|usage/, `expected rejection for ${JSON.stringify(args)}`);
  }
  const files = [{ path: "a.test.js", size: 10 }];
  assert.throws(() => assignShards(files, 0), /shard total/);
  assert.throws(() => assignShards(files, 2), /not enough test files/);
});
