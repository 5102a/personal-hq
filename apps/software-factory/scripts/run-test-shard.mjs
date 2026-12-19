#!/usr/bin/env node
// Run a deterministic, runtime-weighted shard of the compiled node:test suite.
// CI uses this to split the slow Windows suite across runners without changing
// per-runner test concurrency. Every compiled test file belongs to exactly one shard.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const defaultTestsDir = path.join(packageRoot, "dist", "tests");
const defaultWeightsPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "test-shard-weights.json");

export function parseShardArgs(args) {
  if (args.length !== 2) {
    throw new Error("usage: run-test-shard.mjs <shard-index> <shard-total>");
  }
  const index = Number(args[0]);
  const total = Number(args[1]);
  if (!Number.isInteger(total) || total < 1) {
    throw new Error("shard total must be a positive integer");
  }
  if (!Number.isInteger(index) || index < 1 || index > total) {
    throw new Error("shard index must be an integer between 1 and shard total");
  }
  return { index, total };
}

export function discoverTestFiles(testsDir) {
  const names = fs.readdirSync(testsDir)
    .filter((name) => name.endsWith(".test.js"))
    .sort();
  return names.map((name) => {
    const absolute = path.join(testsDir, name);
    return { path: name, size: fs.statSync(absolute).size };
  });
}

export function loadShardWeights(weightsPath = defaultWeightsPath) {
  const raw = JSON.parse(fs.readFileSync(weightsPath, "utf8"));
  const secondsByFile = raw?.secondsByFile;
  const fallbackSecondsPerKb = raw?.fallbackSecondsPerKb;
  if (!secondsByFile || typeof secondsByFile !== "object" || Array.isArray(secondsByFile)) {
    throw new Error("shard weights file must define secondsByFile");
  }
  if (typeof fallbackSecondsPerKb !== "number" || !Number.isFinite(fallbackSecondsPerKb) || fallbackSecondsPerKb <= 0) {
    throw new Error("shard weights file must define a positive fallbackSecondsPerKb");
  }
  for (const [name, seconds] of Object.entries(secondsByFile)) {
    if (!name.endsWith(".test.js")) {
      throw new Error(`shard weight key must be a compiled test file: ${name}`);
    }
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
      throw new Error(`shard weight for ${name} must be a positive number`);
    }
  }
  return { secondsByFile, fallbackSecondsPerKb };
}

export function weightTestFiles(files, weights) {
  return files.map((file) => ({
    ...file,
    weight: weights.secondsByFile[file.path] ?? (file.size / 1024) * weights.fallbackSecondsPerKb,
  }));
}

export function assignShards(files, total) {
  if (!Number.isInteger(total) || total < 1) {
    throw new Error("shard total must be a positive integer");
  }
  if (files.length < total) {
    throw new Error("not enough test files to fill every shard");
  }
  for (const file of files) {
    if (typeof file.weight !== "number" || !Number.isFinite(file.weight) || file.weight <= 0) {
      throw new Error(`test file weight must be a positive number: ${file.path}`);
    }
  }
  const ordered = [...files].sort((a, b) => b.weight - a.weight || a.path.localeCompare(b.path));
  const shards = Array.from({ length: total }, () => ({ weight: 0, files: [] }));
  for (const file of ordered) {
    let target = shards[0];
    for (const shard of shards) {
      if (shard.weight < target.weight) target = shard;
    }
    target.files.push(file.path);
    target.weight += file.weight;
  }
  return shards.map((shard) => shard.files.sort());
}

function main() {
  let parsed;
  try {
    parsed = parseShardArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
    return;
  }
  let files;
  try {
    files = discoverTestFiles(defaultTestsDir);
  } catch (error) {
    console.error(`cannot read compiled tests in ${defaultTestsDir}: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
    return;
  }
  let selected;
  try {
    const weighted = weightTestFiles(files, loadShardWeights());
    selected = assignShards(weighted, parsed.total)[parsed.index - 1];
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
    return;
  }
  console.log(`test shard ${parsed.index}/${parsed.total}: ${selected.length} of ${files.length} files`);
  for (const name of selected) console.log(`  - ${name}`);
  const child = spawn(process.execPath, ["--test", ...selected.map((name) => path.join(defaultTestsDir, name))], {
    cwd: packageRoot,
    stdio: "inherit",
    windowsHide: true,
  });
  child.on("error", (error) => {
    console.error(`failed to start node --test: ${error.message}`);
    process.exitCode = 1;
  });
  child.on("exit", (code, signal) => {
    process.exitCode = signal ? 1 : code ?? 1;
  });
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]).toLowerCase() : "";
if (invokedPath === fileURLToPath(import.meta.url).toLowerCase()) {
  main();
}
