import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const worktree = process.argv[2];
assert.ok(worktree, "Expected worktree path in argv[2]");

const modPath = path.join(
  worktree,
  "apps",
  "software-factory",
  "sandbox-demo",
  "src",
  "greet.mjs"
);
const { greet } = await import(pathToFileURL(modPath).href);

assert.equal(typeof greet, "function", "Expected greet export to be a function");
assert.equal(greet("Alice"), "Hello, Alice!");
assert.equal(greet("  Bob  "), "Hello, Bob!");
assert.throws(() => greet("   "), /empty|non-empty|name/i, "Expected whitespace-only name to throw");
assert.throws(() => greet(""), /empty|non-empty|name/i, "Expected empty name to throw");

console.log("HOLDOUT_OK: greet contract satisfied");
