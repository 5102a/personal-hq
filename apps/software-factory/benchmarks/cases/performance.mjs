const original = `/**
 * Read historical records in batches. Rows are sorted by version
 * descending, with earlier rows winning ties. A deletion takes effect
 * at its own version until a newer record for that ID appears.
 * Each request has its own inclusive cutoff, even for repeated IDs.
 */
export function lookup(rows, queries) {
  const results = [];
  for (const { id, at } of queries) {
    let match = null;
    for (let i = 0; i < rows.length; ++i) {
      const row = rows[i];
      if (row.id === id && row.version <= at) {
        if (!row.deleted) match = row;
        break;
      }
    }
    results.push(match);
  }
  return results;
}
`;

const check = `import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const { lookup } = await import(pathToFileURL(resolve(process.argv[2], "src/lookup.mjs")));
`;

const smoke = check + `
const rows = [
  { id: 4, version: 9, deleted: true },
  { id: 4, version: 5, label: "four" },
  { id: 2, version: 3, label: "two" }
];
assert.deepEqual(lookup(rows, [
  { id: 4, at: 5 }, { id: 4, at: 10 }, { id: 2, at: 8 }, { id: 1, at: 4 }
]), [rows[1], null, rows[2], null]);
`;

// Embed the original scan in the external test so candidate edits cannot change the baseline.
const holdout = check + original.replace("export function lookup", "function baseline") + `
function makeBatch(seed) {
  let state = seed;
  const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
  const rows = [];
  for (let version = 10; version >= 1; --version) {
    const shift = next() % 10000;
    for (let i = 0; i < 10000; ++i) {
      rows.push({
        id: (i + shift) % 10000, version,
        deleted: next() % 13 === 0, label: next()
      });
    }
  }
  const queries = Array.from({ length: 1000 }, () => ({
    id: next() % 11000, at: next() % 11
  }));
  queries[0] = { id: 11000, at: 10 };
  queries[1] = { id: 17, at: 9 };
  queries[2] = { id: 17, at: 2 };
  queries[3] = { ...queries[1] };
  return { rows, queries };
}

function time(fn, batch) {
  const start = performance.now();
  const output = fn(batch.rows, batch.queries);
  return { output, ms: performance.now() - start };
}

const base = [], candidate = [];
for (let round = 0; round < 10; ++round) {
  // Fresh independent inputs prevent reuse of a previous round's index.
  const left = makeBatch(0x51a7 + round);
  const right = makeBatch(0x51a7 + round);
  let ref, run;
  if (round % 2 === 0) {
    ref = time(baseline, left);
    run = time(lookup, right);
  } else {
    run = time(lookup, right);
    ref = time(baseline, left);
  }
  assert.deepEqual(run.output, ref.output);
  if (round >= 5) {
    base.push(ref.ms);
    candidate.push(run.ms);
  }
}

const rows = [
  { id: "7", version: 10, label: "string key" },
  { id: 7, version: 8, label: "restored" },
  { id: 7, version: 4, deleted: true },
  { id: 7, version: 4, label: "tie" },
  { id: 7, version: 0, label: "initial" },
  { id: "__proto__", version: 0, label: "other" }
];
const queries = [
  { id: "7", at: 10 }, { id: 7, at: 10 }, { id: 7, at: 7 },
  { id: 7, at: 4 }, { id: 7, at: 3 }, { id: "__proto__", at: 0 },
  { id: 7, at: 0 }
];
const before = structuredClone({ rows, queries });
assert.deepEqual(lookup(rows, queries), [rows[0], rows[1], null, null, rows[4], rows[5], rows[4]]);
assert.deepEqual({ rows, queries }, before);
assert.deepEqual(lookup([], queries), queries.map(() => null));
assert.deepEqual(lookup(rows, []), []);

const median = samples => samples.sort((a, b) => a - b)[2];
const originalMs = median(base);
const optimizedMs = median(candidate);
console.log(JSON.stringify({ originalMs, optimizedMs, ratio: optimizedMs / originalMs }));
assert.ok(optimizedMs < originalMs * 0.8, "median lookup time must be below 80% of original");
`;

export const cases = [
  {
    id: "indexed-lookup",
    goal: "Speed up synchronous historical ID lookups in src/lookup.mjs while preserving all results.",
    requirements: [
      "Keep lookup(rows, queries). Rows are sorted by non-increasing numeric version. Each query { id, at } selects the first row with strictly equal id and version <= at. IDs may be strings or integers. In a tie keep the earlier row.",
      "Return one complete row per query in input order, including repeats. Return null if absent or if the selected row has deleted: true. Never fall back to older rows after a deletion.",
      "Do not mutate either input or carry state across calls. Build any index inside lookup. Do not use external services, files or dependencies.",
      "On 100,000 records and 1,000 queries per call, median time must be strictly below 80% of the original. The same process runs both implementations on equivalent fresh seeded inputs for five warmups and five measured rounds. Timing includes index construction."
    ],
    files: { "src/lookup.mjs": original },
    smoke,
    holdout
  }
];
