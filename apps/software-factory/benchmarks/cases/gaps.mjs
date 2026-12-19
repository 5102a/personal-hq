// Offline external checks for the three BASELINE-v0.9 scenarios that had not
// been run in the 2026-12-17 trial: error-contract, stream-export, path-roundtrip.
// Each check runs in its own process outside the candidate checkout.

const contractPrelude = `import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const load = file => import(pathToFileURL(resolve(process.argv[2], "src", file)).href);
const memoryStore = () => {
  const rows = [];
  return {
    append(row) { rows.push({ ...row }); },
    snapshot() { return rows.map(row => ({ ...row })); }
  };
};
`;

const contractSmoke = contractPrelude + `
const { ERROR_CODES, validateRecord } = await load("validate.mjs");
const { createRecord } = await load("api.mjs");
const { run } = await load("cli.mjs");

const codes = [ERROR_CODES.shape, ERROR_CODES.id, ERROR_CODES.amount];
assert.ok(codes.every(code => typeof code === "string" && code.length > 0));
assert.equal(new Set(codes).size, 3);

const good = { id: "ab", amount: 5 };
assert.deepEqual(validateRecord(good), { ok: true, record: good });
const s1 = memoryStore();
assert.deepEqual(createRecord(good, s1), { ok: true, record: good });
assert.deepEqual(s1.snapshot(), [good]);
const s2 = memoryStore();
assert.deepEqual(run([JSON.stringify(good)], s2), { exitCode: 0, stdout: JSON.stringify(good), stderr: "" });
assert.deepEqual(s2.snapshot(), [good]);

const bad = { id: "Bad", amount: 5 };
const expected = { ok: false, code: ERROR_CODES.id };
assert.deepEqual(validateRecord(bad), expected);
const s3 = memoryStore();
assert.deepEqual(createRecord(bad, s3), expected);
assert.deepEqual(s3.snapshot(), []);
assert.deepEqual(run([JSON.stringify(bad)], s3), { exitCode: 1, stdout: "", stderr: ERROR_CODES.id });
assert.deepEqual(s3.snapshot(), []);
`;

const contractHoldout = contractPrelude + `
const { ERROR_CODES, validateRecord } = await load("validate.mjs");
const { createRecord } = await load("api.mjs");
const { run } = await load("cli.mjs");

const invalid = [
  [null, "shape"],
  [[], "shape"],
  ["text", "shape"],
  [42, "shape"],
  [{ id: "1ab", amount: 5 }, "id"],
  [{ id: "A", amount: 5 }, "id"],
  [{ id: "ab cd", amount: 5 }, "id"],
  [{ id: "ab_cd", amount: 5 }, "id"],
  [{ id: "a".repeat(17), amount: 5 }, "id"],
  [{ id: 123, amount: 5 }, "id"],
  [{ amount: 5 }, "id"],
  [{ id: "Bad", amount: 0 }, "id"],
  [{ id: "ab", amount: 0 }, "amount"],
  [{ id: "ab", amount: -1 }, "amount"],
  [{ id: "ab", amount: 1.5 }, "amount"],
  [{ id: "ab", amount: 1001 }, "amount"],
  [{ id: "ab", amount: "5" }, "amount"],
  [{ id: "ab", amount: Number.NaN }, "amount"],
  [{ id: "ab" }, "amount"]
];
for (const [input, kind] of invalid) {
  const expected = { ok: false, code: ERROR_CODES[kind] };
  assert.deepEqual(validateRecord(input), expected);
  const store = memoryStore();
  assert.deepEqual(createRecord(input, store), expected);
  assert.deepEqual(store.snapshot(), []);
  const args = input === undefined ? [] : [JSON.stringify(input)];
  assert.deepEqual(run(args, store), { exitCode: 1, stdout: "", stderr: ERROR_CODES[kind] });
  assert.deepEqual(store.snapshot(), []);
}

for (const args of [[], ["{bad"], [""]]) {
  const store = memoryStore();
  assert.deepEqual(run(args, store), { exitCode: 1, stdout: "", stderr: ERROR_CODES.shape });
  assert.deepEqual(store.snapshot(), []);
}

const valid = [
  { id: "ab", amount: 1 },
  { id: "a0-z", amount: 1000 },
  { id: "a" + "b".repeat(15), amount: 250 }
];
const validStore = memoryStore();
for (const item of valid) {
  assert.deepEqual(validateRecord(item), { ok: true, record: item });
  assert.deepEqual(createRecord(item, validStore), { ok: true, record: item });
}
for (const item of valid) {
  assert.deepEqual(run([JSON.stringify(item)], validStore), {
    exitCode: 0, stdout: JSON.stringify(item), stderr: ""
  });
}
assert.deepEqual(validStore.snapshot(), [...valid, ...valid]);

const original = { id: "ab", amount: 7 };
const clone = structuredClone(original);
createRecord(original, memoryStore());
assert.deepEqual(original, clone);
`;

const exportPrelude = `import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const load = file => import(pathToFileURL(resolve(process.argv[2], "src", file)).href);
const line = i => i + ",row " + i + "," + ((i * 37) % 1000) + "\\n";
const expected = count => {
  let text = "";
  for (let i = 0; i < count; i += 1) text += line(i);
  return text;
};
`;

const exportSmoke = exportPrelude + `
const { exportRows } = await load("export.mjs");
const collect = count => {
  const chunks = [];
  exportRows(count, chunk => chunks.push(chunk));
  return chunks;
};

assert.equal(collect(3).join(""), expected(3));
assert.deepEqual(collect(0), []);
assert.throws(() => exportRows(-1, () => {}), TypeError);
assert.throws(() => exportRows(1.5, () => {}), TypeError);
assert.throws(() => exportRows("2", () => {}), TypeError);

const chunks = collect(5000);
assert.ok(chunks.length > 1, "writer must receive multiple bounded chunks");
assert.ok(chunks.every(chunk => typeof chunk === "string" && chunk.length > 0 && chunk.length <= 65536));
assert.equal(chunks.join(""), expected(5000));
`;

const exportHoldout = `import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const COUNT = 1000000;

if (process.argv[3] === "--child") {
  const mode = process.argv[4];
  const hash = createHash("sha256");
  let writes = 0;
  let maxChunk = 0;
  const write = chunk => {
    assert.equal(typeof chunk, "string");
    writes += 1;
    if (chunk.length > maxChunk) maxChunk = chunk.length;
    hash.update(chunk);
  };
  if (mode === "baseline") {
    const lines = [];
    for (let i = 0; i < COUNT; i += 1) {
      lines.push(i + ",row " + i + "," + ((i * 37) % 1000) + "\\n");
    }
    write(lines.join(""));
  } else {
    const { exportRows } = await import(pathToFileURL(resolve(process.argv[2], "src/export.mjs")).href);
    exportRows(COUNT, write);
  }
  console.log(JSON.stringify({ digest: hash.digest("hex"), maxRSS: process.resourceUsage().maxRSS, maxChunk, writes }));
} else {
  const runChild = mode => {
    const result = spawnSync(process.execPath,
      [...process.execArgv, process.argv[1], process.argv[2], "--child", mode],
      { cwd: process.cwd(), encoding: "utf8", timeout: 15000, windowsHide: true });
    assert.equal(result.status, 0, "child " + mode + " failed: " + (result.error?.message ?? result.stderr.slice(-300)));
    return JSON.parse(result.stdout.trim().split(/\\r?\\n/).at(-1));
  };
  const baselineRuns = [];
  const candidateRuns = [];
  for (let round = 0; round < 3; round += 1) {
    candidateRuns.push(runChild("candidate"));
    baselineRuns.push(runChild("baseline"));
  }
  const expectedHash = createHash("sha256");
  for (let i = 0; i < COUNT; i += 1) {
    expectedHash.update(i + ",row " + i + "," + ((i * 37) % 1000) + "\\n");
  }
  const digest = expectedHash.digest("hex");
  for (const run of [...baselineRuns, ...candidateRuns]) assert.equal(run.digest, digest);
  assert.ok(candidateRuns.every(run => run.writes > 1));
  assert.ok(candidateRuns.every(run => run.maxChunk <= 65536));
  const median = values => values.slice().sort((a, b) => a - b)[1];
  const baseMedian = median(baselineRuns.map(run => run.maxRSS));
  const candMedian = median(candidateRuns.map(run => run.maxRSS));
  console.log(JSON.stringify({ baseMedian, candMedian, ratio: candMedian / baseMedian }));
  assert.ok(candMedian < baseMedian * 0.75,
    "median peak RSS " + candMedian + "KB must be below 75% of " + baseMedian + "KB");
}
`;

const manifestPrelude = `import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const load = file => import(pathToFileURL(resolve(process.argv[2], "src", file)).href);
const sha = text => createHash("sha256").update(text, "utf8").digest("hex");
const bytes = text => Buffer.byteLength(text, "utf8");
`;

const manifestSmoke = manifestPrelude + `
const { normalizePath, serializeManifest, parseManifest } = await load("manifest.mjs");

assert.equal(normalizePath("a\\\\b\\\\c.txt"), "a/b/c.txt");
assert.equal(normalizePath("目录/含 空格 文件.txt"), "目录/含 空格 文件.txt");
assert.throws(() => normalizePath("C:\\\\temp\\\\a.txt"));
assert.throws(() => normalizePath("a/../b"));

const content = "内容\\n";
const files = [{ path: "docs/报告 2026/一 二.md", content }];
const win = JSON.parse(serializeManifest(files, "win32"));
const mac = JSON.parse(serializeManifest(files, "darwin"));
assert.equal(win.files[0].path, "docs\\\\报告 2026\\\\一 二.md");
const expected = { path: "docs/报告 2026/一 二.md", digest: sha(content), bytes: bytes(content) };
assert.deepEqual(mac.files, [expected]);
assert.deepEqual(parseManifest(serializeManifest(files, "win32"), "darwin"), [expected]);
assert.deepEqual(parseManifest(serializeManifest(files, "darwin"), "win32"), [expected]);
`;

const manifestHoldout = manifestPrelude + `
const { normalizePath, serializeManifest, parseManifest } = await load("manifest.mjs");

const rejected = [
  "", "/etc/passwd", "\\\\rooted\\\\path", "C:/temp/a.txt", "c:\\\\temp\\\\a.txt",
  "C:relative.txt", "\\\\\\\\server\\\\share\\\\a.txt", "..", "../a", "..\\\\a",
  "a/../b", "a\\\\..\\\\b", "a/..", "a/.", "./a", "a//b", "a\\\\\\\\b", "a/", "/a",
  "a\\u0000b", 5, null
];
for (const bad of rejected) assert.throws(() => normalizePath(bad));

assert.equal(normalizePath("a\\\\b\\\\c"), "a/b/c");
assert.equal(normalizePath("a b/中文/二 层.txt"), "a b/中文/二 层.txt");
assert.equal(normalizePath("a..b/c."), "a..b/c.");

const files = [
  { path: "资料 包/第一 章/说明.md", content: "alpha\\n中文\\r\\n" },
  { path: "src\\\\子 目录\\\\util.mjs", content: "" },
  { path: "empty/空 文件.txt", content: "z" }
];
const before = structuredClone(files);
const expectedEntries = [
  { path: "资料 包/第一 章/说明.md", digest: sha(files[0].content), bytes: bytes(files[0].content) },
  { path: "src/子 目录/util.mjs", digest: sha(files[1].content), bytes: bytes(files[1].content) },
  { path: "empty/空 文件.txt", digest: sha(files[2].content), bytes: bytes(files[2].content) }
];
const winText = serializeManifest(files, "win32");
const macText = serializeManifest(files, "darwin");
assert.deepEqual(files, before);
assert.deepEqual(parseManifest(winText, "darwin"), expectedEntries);
assert.deepEqual(parseManifest(macText, "win32"), expectedEntries);
assert.deepEqual(parseManifest(winText, "win32"), expectedEntries);
assert.deepEqual(parseManifest(serializeManifest(files.map(file => ({ path: file.path.replaceAll("/", "\\\\"), content: file.content })), "darwin"), "win32"), expectedEntries);
const winParsed = JSON.parse(winText);
assert.deepEqual(winParsed, { version: 1, files: [
  { path: "资料 包\\\\第一 章\\\\说明.md", digest: expectedEntries[0].digest, bytes: expectedEntries[0].bytes },
  { path: "src\\\\子 目录\\\\util.mjs", digest: expectedEntries[1].digest, bytes: expectedEntries[1].bytes },
  { path: "empty\\\\空 文件.txt", digest: expectedEntries[2].digest, bytes: expectedEntries[2].bytes }
] });
assert.deepEqual(parseManifest(serializeManifest([], "win32"), "darwin"), []);

assert.throws(() => serializeManifest(files, "linux"));
assert.throws(() => parseManifest(macText, "linux"));
assert.throws(() => serializeManifest(files, undefined));
assert.throws(() => serializeManifest([{ path: "a/b", content: "x" }, { path: "a\\\\b", content: "y" }], "win32"));
assert.throws(() => serializeManifest([{ path: "a/b", content: 5 }], "win32"));
assert.throws(() => serializeManifest([{ path: "../../x", content: "x" }], "darwin"));

const goodDigest = sha("x");
const badManifests = [
  "{not json",
  JSON.stringify({ version: 2, files: [] }),
  JSON.stringify({ version: 1, files: "none" }),
  JSON.stringify({ version: 1, files: [{ path: "../x", digest: goodDigest, bytes: 1 }] }),
  JSON.stringify({ version: 1, files: [{ path: "C:\\\\x", digest: goodDigest, bytes: 1 }] }),
  JSON.stringify({ version: 1, files: [{ path: "a/b", digest: "short", bytes: 1 }] }),
  JSON.stringify({ version: 1, files: [{ path: "a/b", digest: goodDigest.toUpperCase(), bytes: 1 }] }),
  JSON.stringify({ version: 1, files: [{ path: "a/b", digest: goodDigest, bytes: -1 }] }),
  JSON.stringify({ version: 1, files: [{ path: "a/b", digest: goodDigest, bytes: 1.5 }] }),
  JSON.stringify({ version: 1, files: [{ path: "a/b", digest: goodDigest, bytes: 1 }, { path: "a\\\\b", digest: goodDigest, bytes: 1 }] })
];
for (const text of badManifests) assert.throws(() => parseManifest(text, "darwin"));
`;

export const cases = [
  {
    id: "error-contract",
    goal: "Unify the invalid-input error codes returned by the validator, API and CLI in src/validate.mjs, src/api.mjs and src/cli.mjs.",
    requirements: [
      "Keep the exported ERROR_CODES object with keys shape, id and amount whose values are distinct non-empty strings. Keep validateRecord(input), createRecord(input, store) and run(args, store) importable from the same three modules.",
      "Validation order: input must be a non-null, non-array object, otherwise shape; id must be a string matching /^[a-z][a-z0-9-]{1,15}$/, otherwise id; amount must be a safe integer from 1 through 1000 inclusive, otherwise amount. Never coerce or trim values.",
      "validateRecord returns { ok: true, record: { id, amount } } or { ok: false, code } from ERROR_CODES, and must not throw for any invalid input value.",
      "createRecord delegates to validateRecord, appends the returned record to store.append exactly once only when valid, and returns the validateRecord result unchanged. Invalid input returns { ok: false, code } without touching the store.",
      "run parses args[0] as JSON; a missing or malformed argument is a shape error. For valid input it returns { exitCode: 0, stdout: JSON.stringify(record), stderr: \"\" } after appending once. For invalid input it returns { exitCode: 1, stdout: \"\", stderr: code } where code matches validateRecord, leaving the store unchanged."
    ],
    files: {
      "src/validate.mjs": `/**
 * Shared validation for creating a record. Invalid input returns the
 * exported error code for its category instead of throwing.
 */
export const ERROR_CODES = {
  shape: "BAD_INPUT",
  id: "BAD_ID",
  amount: "BAD_AMOUNT"
};

export function validateRecord(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, code: ERROR_CODES.shape };
  }
  if (!/^[a-z0-9-]{2,16}$/.test(input.id ?? "")) {
    return { ok: false, code: ERROR_CODES.id };
  }
  if (typeof input.amount !== "number") {
    return { ok: false, code: ERROR_CODES.amount };
  }
  return { ok: true, record: { id: input.id, amount: input.amount } };
}
`,
      "src/api.mjs": `import { validateRecord } from "./validate.mjs";

/**
 * Append a validated record to a store exposing append(record) and snapshot().
 */
export function createRecord(input, store) {
  store.append({ ...input });
  const result = validateRecord(input);
  if (!result.ok) return { ok: false, code: "invalid" };
  return { ok: true, record: result.record };
}
`,
      "src/cli.mjs": `import { createRecord } from "./api.mjs";

/**
 * Run the command with args[0] as JSON input.
 * Returns { exitCode, stdout, stderr }.
 */
export function run(args, store) {
  let input;
  try {
    input = JSON.parse(args?.[0] ?? "null");
  } catch {
    input = null;
  }
  const result = createRecord(input, store);
  if (!result.ok) return { exitCode: 0, stdout: "", stderr: "error" };
  return { exitCode: 0, stdout: JSON.stringify(result.record), stderr: "" };
}
`
    },
    smoke: contractSmoke,
    holdout: contractHoldout
  },
  {
    id: "stream-export",
    goal: "Reduce the peak memory of exporting one million synthetic rows to CSV in src/export.mjs without changing the output.",
    requirements: [
      "Keep exportRows(count, write) synchronous. Reject a non-safe-integer or negative count with TypeError. For 0 <= i < count emit the exact line i + \",row \" + i + \",\" + ((i * 37) % 1000) + \"\\n\" in order by calling write(chunk) with non-empty strings. Do not call write when count is 0. The concatenation of all chunks must equal that output exactly.",
      "For count >= 1 never pass a chunk longer than 65536 UTF-16 code units, and never call write after returning. Do not retain all rows or the full export in memory.",
      "On 1,000,000 rows, the median peak RSS across three fresh Node processes must be strictly below 75% of the original implementation's median, while the SHA-256 of the concatenated output stays identical. Timing and memory include only the synchronous export."
    ],
    files: {
      "src/export.mjs": `/**
 * Export count synthetic rows as CSV text. write(chunk) receives non-empty
 * string chunks whose concatenation is the exact export.
 * Row i is i,row i,(i * 37) % 1000 followed by a newline.
 */
export function exportRows(count, write) {
  if (!Number.isSafeInteger(count) || count < 0) throw new TypeError("Invalid row count");
  const lines = [];
  for (let i = 0; i < count; i += 1) {
    lines.push(i + ",row " + i + "," + ((i * 37) % 1000) + "\\n");
  }
  if (lines.length) write(lines.join(""));
}
`
    },
    smoke: exportSmoke,
    holdout: exportHoldout,
    checkFlags: ["--allow-child-process"],
    checkTimeoutSec: 60
  },
  {
    id: "path-roundtrip",
    goal: "Make the cross-platform relative path manifest in src/manifest.mjs preserve digests across Windows and macOS separators while rejecting absolute paths and parent traversal.",
    requirements: [
      "normalizePath(raw) returns a portable relative path joined with '/'. Accept both '/' and '\\' as separators. Reject by throwing an Error any non-string, empty string, NUL character, leading separator, Windows drive prefix at the start, empty segment, or segment exactly '.' or '..'. Preserve spaces, Unicode, case and non-reserved dot segments such as '..name' or 'name.' exactly; never trim or use a host-OS path library.",
      "serializeManifest(files, platform) accepts an array of { path, content } with string content and platform 'win32' or 'darwin'; throw Error otherwise. Normalize every path, reject duplicate normalized paths, compute digest as lowercase hex SHA-256 of the UTF-8 content and bytes as its UTF-8 byte length, and return JSON.stringify({ version: 1, files }) with entries { path, digest, bytes } in input order. Store paths with '\\' separators for win32 and '/' otherwise. Never mutate inputs.",
      "parseManifest(text, platform) validates platform, parses JSON produced by either platform, and requires version === 1, an array files field, valid portable paths through normalizePath, digest matching /^[0-9a-f]{64}$/, bytes a nonnegative safe integer, and no duplicate normalized paths. Return new { path, digest, bytes } objects with portable '/' paths in manifest order; throw Error on any violation."
    ],
    files: {
      "src/manifest.mjs": `import { createHash } from "node:crypto";

/**
 * Cross-platform relative path manifest helpers.
 * normalizePath(raw) converts a path from either platform to portable form.
 * serializeManifest(files, platform) renders { path, digest, bytes } entries
 * as JSON text with platform-specific separators.
 * parseManifest(text, platform) decodes the same text back to portable entries.
 */
export function normalizePath(raw) {
  return String(raw).replaceAll("\\\\", "/").replace(/\\/+/g, "/").replace(/^\\//, "");
}

export function serializeManifest(files, platform) {
  const entries = files.map(file => {
    const path = normalizePath(file.path);
    const digest = createHash("sha256").update(file.content, "utf8").digest("hex");
    return {
      path: platform === "win32" ? path.replaceAll("/", "\\\\") : path,
      digest,
      bytes: Buffer.byteLength(file.content, "utf8")
    };
  });
  return JSON.stringify({ version: 1, files: entries });
}

export function parseManifest(text, platform) {
  const manifest = JSON.parse(text);
  return manifest.files.map(file => ({
    path: normalizePath(file.path),
    digest: file.digest,
    bytes: file.bytes
  }));
}
`
    },
    smoke: manifestSmoke,
    holdout: manifestHoldout
  }
];
