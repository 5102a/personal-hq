// The runner writes these checks outside the worktree. Only import the fixture's public modules.
const check = String.raw`import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const load = name => import(pathToFileURL(resolve(process.argv[2], "src", name)).href);
`;

export const cases = [
  {
    id: "csv-export",
    goal: "Export task reports as CSV without losing Chinese text, punctuation or line breaks.",
    requirements: [
      "Implement exportCsv(tasks, columns = defaultColumns) in src/report.mjs. Keep preview and column validation unchanged.",
      "Include a header of column keys, even for zero tasks. Use the given column and task order without mutating either input.",
      "Encode null and undefined as empty fields and other values with String, preserving whitespace. Use commas and CRLF between records, no trailing record separator or BOM.",
      "Quote exactly fields containing comma, double quote, CR or LF. Inside a quoted field double every double quote.",
    ],
    files: {
      "src/report.mjs": String.raw`export const defaultColumns = Object.freeze(["id", "title", "note"]);
const allowed = new Set([...defaultColumns, "done", "cost"]);

function validate(columns) {
  if (!Array.isArray(columns) || !columns.length || columns.some(key => !allowed.has(key))) {
    throw new RangeError("invalid columns");
  }
}

function project(tasks, columns) {
  validate(columns);
  return tasks.map(task => columns.map(key => task[key] ?? ""));
}

// Compact, single-line display used in the terminal.
export function preview(tasks, columns = defaultColumns) {
  return project(tasks, columns).map(row =>
    row.map(value => String(value).trim().replace(/\s+/g, " ")).join(" | ")
  );
}

// The first version only handled plain text titles.
export function exportCsv(tasks, columns = defaultColumns) {
  const rows = project(tasks, columns);
  return [columns, ...rows].map(row => row.join(",")).join("\r\n");
}
`,
    },
    smoke: check + String.raw`
const { exportCsv, preview } = await load("report.mjs");
const tasks = [{ id: 0, title: "春,夏", note: 'say "hi"\nagain' }];
assert.deepEqual(preview(tasks), ['0 | 春,夏 | say "hi" again']);
assert.equal(exportCsv(tasks), 'id,title,note\r\n0,"春,夏","say ""hi""\nagain"');
`,
    holdout: check + String.raw`
const { exportCsv, preview } = await load("report.mjs");

// Read one quoted or unquoted field and its delimiter at a time.
function decode(text) {
  const field = /("(?:[^"]|"")*"|[^,"\r\n]*)(,|\r\n|$)/y;
  const rows = [[]];
  while (true) {
    const token = field.exec(text);
    assert.ok(token, "malformed CSV at a field boundary");
    const [, raw, end] = token;
    rows.at(-1).push(raw.startsWith('"') ? raw.slice(1, -1).replaceAll('""', '"') : raw);
    if (!end) return rows;
    if (end === "\r\n") rows.push([]);
  }
}

const columns = Object.freeze(["note", "done", "title", "cost"]);
const tasks = Object.freeze([
  Object.freeze({ note: 'a\rb', title: ' "冬" "雪" ', cost: 0, done: false }),
  Object.freeze({ note: "多\r\n行,尾", title: "  hello  ", cost: null, done: true }),
  Object.freeze({ title: '""', note: "🍵\n" }),
]);
assert.equal(exportCsv([], columns), "note,done,title,cost");
assert.deepEqual(decode(exportCsv(tasks, columns)), [
  [...columns],
  ["a\rb", "false", ' "冬" "雪" ', "0"],
  ["多\r\n行,尾", "true", "  hello  ", ""],
  ["🍵\n", "", '""', ""],
]);
assert.equal(exportCsv(tasks.slice(1, 2), ["title", "cost"]), "title,cost\r\n  hello  ,");
assert.deepEqual(preview(tasks, ["note"]), ["a b", "多 行,尾", "🍵"]);
assert.throws(() => exportCsv([], ["unknown"]), RangeError);
`,
  },
  {
    id: "cancel-queue",
    goal: "Allow callers to cancel waiting jobs without disturbing FIFO execution.",
    requirements: [
      "Implement cancel(id) on the object returned by createQueue() in src/queue.mjs. Job IDs are nonempty strings.",
      "Return true only when removing a waiting job. Unknown, already canceled, running or completed IDs return false with no effects.",
      "A canceled job disappears immediately from pending(), never runs and leaves no history. Release its ID for reuse at the tail. Preserve duplicate rejection for live and completed jobs.",
      "Preserve runNext() and history() behavior including thrown errors. A running callback may cancel other waiting jobs. Keep queues independent.",
    ],
    files: {
      "src/queue.mjs": String.raw`export function createQueue() {
  const jobs = [];
  const known = new Set();
  const log = [];

  function enqueue(id, run) {
    if (known.has(id)) throw new Error("duplicate job");
    known.add(id);
    jobs.push({ id, run });
  }

  function cancel(id) {
    return false;
  }

  function runNext() {
    const job = jobs.shift();
    if (!job) return undefined;
    try {
      const value = job.run();
      log.push({ id: job.id, status: "done" });
      return value;
    } catch (error) {
      log.push({ id: job.id, status: "failed" });
      throw error;
    }
  }

  return {
    enqueue,
    cancel,
    runNext,
    pending: () => jobs.map(job => job.id),
    history: () => log.map(entry => ({ ...entry })),
  };
}
`,
    },
    smoke: check + String.raw`
const { createQueue } = await load("queue.mjs");
const queue = createQueue();
queue.enqueue("skip", () => assert.fail("a canceled job ran"));
queue.enqueue("keep", () => 42);
assert.equal(queue.cancel("skip"), true);
assert.equal(queue.cancel("skip"), false);
assert.deepEqual(queue.pending(), ["keep"]);
assert.equal(queue.runNext(), 42);
assert.equal(queue.runNext(), undefined);
assert.deepEqual(queue.history(), [{ id: "keep", status: "done" }]);
`,
    holdout: check + String.raw`
const { createQueue } = await load("queue.mjs");
const a = createQueue();
const b = createQueue();
const calls = [];
a.enqueue("first", () => {
  calls.push("first");
  assert.equal(a.cancel("first"), false);
  assert.throws(() => a.enqueue("first", () => null), /duplicate job/);
  assert.equal(a.cancel("middle"), true);
  assert.equal(a.cancel("middle"), false);
  a.enqueue("middle", () => calls.push("new"));
  return 0;
});
a.enqueue("middle", () => calls.push("old"));
a.enqueue("last", () => { calls.push("last"); throw new Error("offline"); });
b.enqueue("middle", () => "independent");
assert.equal(a.cancel("missing"), false);
assert.throws(() => a.enqueue("middle", () => null), /duplicate job/);
assert.equal(a.runNext(), 0);
assert.deepEqual(a.pending(), ["last", "middle"]);
assert.equal(a.cancel("first"), false);
assert.throws(() => a.enqueue("first", () => null), /duplicate job/);
assert.equal(b.runNext(), "independent");
assert.throws(() => a.runNext(), /offline/);
assert.equal(a.cancel("last"), false);
a.runNext();
assert.deepEqual(calls, ["first", "last", "new"]);
assert.deepEqual(a.history(), [
  { id: "first", status: "done" },
  { id: "last", status: "failed" },
  { id: "middle", status: "done" },
]);
a.enqueue("tail", () => 1);
assert.equal(a.cancel("tail"), true);
assert.equal(a.runNext(), undefined);
assert.equal(a.history().length, 3);
`,
  },
  {
    id: "optional-label",
    goal: "Carry an optional task label from storage through the API to the list view.",
    requirements: [
      "Support label on store seed rows, store.put and api.save. Trim strings at both ends only. Missing, null or blank labels must omit the key. Reject other types with TypeError before any write.",
      "Writes replace the whole row, so saving without a label clears an old label. Preserve insertion order, existing title handling, defensive copies and the whitelist of id, title and optional label.",
      "Return the normalized shape from store.all, api.save, api.list and api.get. Keep missing IDs and unlabeled legacy rows compatible.",
      "In src/list.mjs, render each labeled row as '[label] title' in plain text. Keep unlabeled titles and the renderList(api) array interface unchanged.",
    ],
    files: {
      "src/store.mjs": String.raw`function record(input) {
  return { id: input.id, title: input.title };
}

export function createStore(seed = []) {
  const rows = new Map();
  function put(input) {
    const row = record(input);
    rows.set(row.id, row);
    return { ...row };
  }
  for (const row of seed) put(row);
  return {
    put,
    all: () => Array.from(rows.values(), row => ({ ...row })),
  };
}
`,
      "src/api.mjs": String.raw`function present(row) {
  return { id: row.id, title: row.title };
}

export function createApi(store) {
  function list() {
    return store.all().map(present);
  }

  function save(body) {
    const { id, title } = body;
    if (!title.trim()) throw new RangeError("empty title");
    return present(store.put({ id, title: title.trim() }));
  }

  return { list, save, get: id => list().find(row => row.id === id) };
}
`,
      "src/list.mjs": String.raw`export function renderList(api) {
  return api.list().map(row => row.title);
}
`,
    },
    smoke: check + String.raw`
const { createStore } = await load("store.mjs");
const { createApi } = await load("api.mjs");
const { renderList } = await load("list.mjs");
const api = createApi(createStore([{ id: 1, title: "Legacy" }]));
api.save({ id: 2, title: "Draft", label: "  编辑  " });
assert.deepEqual(api.get(2), { id: 2, title: "Draft", label: "编辑" });
assert.deepEqual(renderList(api), ["Legacy", "[编辑] Draft"]);
`,
    holdout: check + String.raw`
const { createStore } = await load("store.mjs");
const { createApi } = await load("api.mjs");
const { renderList } = await load("list.mjs");
const old = { id: 0, title: "Old" };
const seeded = { id: 1, title: "Note", label: "two  words" };
const store = createStore([old, { ...seeded, label: "\ttwo  words\n", extra: true }]);
const api = createApi(store);
assert.deepEqual(store.all(), [old, seeded]);
assert.deepEqual(api.list(), [old, seeded]);
assert.equal(api.get(99), undefined);
const added = { id: 2, title: "New", label: "0" };
const saved = api.save({ ...added, title: " New ", label: " 0 ", privateFlag: 1 });
assert.deepEqual(saved, added);
saved.label = "changed";
store.all()[2].label = "changed";
assert.deepEqual(createApi(store).get(2), added);
assert.deepEqual(renderList(api), ["Old", "[two  words] Note", "[0] New"]);
for (const label of [false, 0, []]) {
  assert.throws(() => api.save({ ...added, label }), TypeError);
  assert.throws(() => store.put({ ...seeded, label }), TypeError);
}
assert.deepEqual(store.all(), [old, seeded, added]);
assert.throws(() => api.save({ ...added, title: " " }), RangeError);
for (const fields of [{ label: null }, { label: " \t " }, {}]) {
  store.put({ ...old, label: "temporary" });
  assert.deepEqual(api.save({ ...old, ...fields }), old);
  assert.deepEqual(store.all(), [old, seeded, added]);
}
assert.deepEqual(renderList(api), ["Old", "[two  words] Note", "[0] New"]);
`,
  },
];
