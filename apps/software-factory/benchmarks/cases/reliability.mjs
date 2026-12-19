// Each check runs in its own process outside the candidate checkout.
const prelude = `import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const load = file => import(pathToFileURL(resolve(process.argv[2], "src", file)).href);
`;

const receiptSmoke = prelude + `
const { openBook } = await load("book.mjs");
const book = openBook();
const first = { account: "foo", op: "a", status: "ok", cents: 50 };
assert.equal(book.apply(first), true);
assert.equal(book.apply({ ...first }), false);
assert.equal(book.apply({ ...first, op: "b" }), true);
assert.equal(book.balance("foo"), 100);
assert.equal(book.snapshot().length, 2);
`;

const receiptHoldout = prelude + `
const { openBook } = await load("book.mjs");
const book = openBook();
const a = { account: "x:y", op: "z", status: "ok", cents: 0 };
const b = { account: "x", op: "y:z", status: "ok", cents: -4 };
const c = { ...b, account: "__proto__" };
assert.equal(book.apply({ ...a, status: "failed" }), false);
assert.throws(() => book.apply({ ...a, cents: 1.5 }), TypeError);
assert.equal(book.apply(a), true);
assert.equal(book.apply(b), true);
assert.equal(book.apply(c), true);
assert.equal(book.apply({ ...a, cents: 23 }), false);
assert.throws(() => book.apply({ ...b, cents: null }), TypeError);
const rows = [
  { account: "x:y", op: "z", cents: 0 },
  { account: "x", op: "y:z", cents: -4 },
  { account: "__proto__", op: "y:z", cents: -4 }
];
assert.deepEqual(book.snapshot(), rows);
const copy = openBook(JSON.parse(JSON.stringify(rows)));
assert.equal(copy.apply({ ...b }), false);
assert.equal(copy.balance("x"), -4);
assert.equal(copy.apply({ ...a, op: "next", cents: 3 }), true);
assert.equal(copy.balance("x:y"), 3);
assert.deepEqual(book.snapshot(), rows);
assert.equal(openBook().apply(b), true);
`;

const peerSmoke = prelude + `
const { createLink } = await load("link.mjs");
const seen = [];
const link = createLink(id => { seen.push(id); return "done"; });
link.send("job");
link.send("job");
assert.deepEqual(seen, []);
link.connect();
assert.deepEqual(seen, ["job"]);
assert.deepEqual(link.local(), [["job", "done"]]);
assert.deepEqual(link.remote(), link.local());
`;

const peerHoldout = prelude + `
const { createLink } = await load("link.mjs");
const seen = [];
const link = createLink(id => { seen.push(id); return seen.length - 1; });
link.send("B");
link.send("A");
link.connect();
link.send("C");
link.disconnect();
link.send("D");
link.send("B");
link.send("E");
link.send("D");
assert.deepEqual(seen, ["B", "A", "C"]);
assert.deepEqual(link.local(), [["B", 0], ["A", 1], ["C", 2]]);
assert.deepEqual(link.remote(), link.local());
link.connect();
link.connect();
link.send("B");
link.send("F");
assert.deepEqual(seen, ["B", "A", "C", "D", "E", "F"]);
assert.deepEqual(link.local(), seen.map((id, i) => [id, i]));
assert.deepEqual(link.remote(), link.local());
const other = createLink(() => false);
other.connect();
other.send("B");
other.send("B");
assert.deepEqual(other.local(), [["B", false]]);
assert.deepEqual(other.remote(), other.local());
`;

const ackSmoke = prelude + `
const { createStore, deliver } = await load("delivery.mjs");
const store = createStore();
assert.throws(() => deliver(store, "task", 7, true), /lost ack/);
assert.equal(store.entries().length, 1);
assert.deepEqual(store.receipts(), []);
const receipt = deliver(store, "task", 7);
assert.equal(store.entries().length, 1);
assert.deepEqual(receipt, { id: "task", seq: 1, units: 7 });
assert.deepEqual(store.receipts(), [receipt]);
`;

const ackHoldout = prelude + `
const { createStore, deliver } = await load("delivery.mjs");
const store = createStore();
const a = { id: "a", seq: 1, units: 0 };
const b = { id: "b", seq: 2, units: 8 };
assert.throws(() => deliver(store, "a", 0, true), /lost ack/);
assert.deepEqual(deliver(store, "b", 8), b);
assert.throws(() => deliver(store, "a", 2), /conflict/);
assert.deepEqual(store.entries(), [a, b]);
assert.deepEqual(store.receipts(), [b]);
assert.deepEqual(deliver(store, "a", 0, true), a);
assert.deepEqual(deliver(store, "a", 0), a);
assert.deepEqual(deliver(store, "b", 8), b);
assert.throws(() => deliver(store, "b", 0), /conflict/);
assert.deepEqual(store.entries(), [a, b]);
assert.deepEqual(store.receipts(), [b, a]);
const other = createStore();
assert.deepEqual(deliver(other, "b", 0), { id: "b", seq: 1, units: 0 });
`;

export const cases = [
  {
    id: "retry-receipt",
    goal: "Prevent replayed success receipts from crediting an account twice in src/book.mjs.",
    requirements: [
      "Keep openBook(seed = []) and its synchronous apply, balance and snapshot methods. Each book is independent. Seed rows are valid, unique prior credits from snapshot().",
      "Only status 'ok' can post. Validate cents as a safe integer before deduplication, throwing TypeError for invalid success receipts. Zero and negative credits are valid.",
      "The first success per exact (account, op) string pair wins, even after loading a snapshot. Strings may contain separators. Return true only for a new posting. Ignore later valid replays even if cents differs. Other statuses return false and reserve nothing.",
      "Keep snapshot rows { account, op, cents } in posting order and preserve per-account balances."
    ],
    files: {
      "src/book.mjs": `/**
 * Reopen a book from a saved snapshot or start an empty one.
 * apply({ account, op, status, cents }) returns whether a posting was added.
 * Failed attempts may later be retried with the same operation ID.
 * The book stores integer credits, including adjustments and reversals.
 */
export function openBook(seed = []) {
  const credits = seed.map(row => ({ ...row }));

  function balance(account) {
    return credits.reduce((sum, row) =>
      row.account === account ? sum + row.cents : sum, 0);
  }

  function apply(receipt) {
    if (receipt.status !== "ok") return false;
    const { account, op, cents } = receipt;
    if (!Number.isSafeInteger(cents)) {
      throw new TypeError("Invalid credit amount");
    }
    credits.push({ account, op, cents });
    return true;
  }

  function snapshot() {
    return credits.map(row => ({ ...row }));
  }

  return { apply, balance, snapshot };
}
`
    },
    smoke: receiptSmoke,
    holdout: receiptHoldout
  },
  {
    id: "offline-peer",
    goal: "Fix duplicate work and divergent results after reconnecting a simulated in-memory peer in src/link.mjs.",
    requirements: [
      "Keep the synchronous createLink(run) API. Each link starts offline with independent state. send(id) queues while offline and delivers immediately while online. IDs are strings.",
      "connect() drains pending work in first-send order. disconnect() pauses delivery without losing results. Repeated connect() calls must be safe.",
      "For each ID, call run(id) exactly once per link across queued, online and reconnected deliveries. The callback never throws and may return a falsy value.",
      "local() and remote() must each return the same ordered array of [id, firstResult] pairs for completed work only, one per ID. No network or timers."
    ],
    files: {
      "src/link.mjs": `/**
 * Local simulation of a sender and a worker. Retries can arrive while
 * the original message is still queued or after it has been delivered.
 * The sender keeps a result index and the worker keeps a completion log.
 * Both sides expose completed pairs for reconciliation.
 */
export function createLink(run) {
  let online = false;
  const pending = [];
  const localResults = new Map();
  const remoteResults = [];

  function deliver(id) {
    const result = run(id);
    remoteResults.push([id, result]);
    localResults.set(id, result);
  }

  function send(id) {
    if (online) deliver(id);
    else pending.push(id);
  }

  function connect() {
    online = true;
    for (const id of pending.splice(0)) deliver(id);
  }

  function disconnect() {
    online = false;
  }

  return {
    send, connect, disconnect,
    local: () => Array.from(localResults),
    remote: () => remoteResults.map(pair => [...pair])
  };
}
`
    },
    smoke: peerSmoke,
    holdout: peerHoldout
  },
  {
    id: "lost-ack",
    goal: "Recover a missing acknowledgement without repeating an append in the local in-memory simulation in src/delivery.mjs.",
    requirements: [
      "Keep createStore() and synchronous deliver(store, id, units, interrupt = false). IDs are strings and units are nonnegative integers. Use only the supplied store methods. Stores are independent.",
      "Reconcile against entries() before appending. For a new ID append exactly once. Only a fresh append with interrupt=true throws Error('lost ack') immediately after the append and before acknowledgement.",
      "On retry with the same units, reuse the original row even when interrupt=true. Acknowledge it only if its receipt is missing. Return the original { id, seq, units } values on every successful call.",
      "Different units for an existing ID must throw Error('conflict') without changes, even if the receipt is missing. Keep entries in append order and receipts in first acknowledgement order."
    ],
    files: {
      "src/delivery.mjs": `/**
 * Simulated durable state for a series of delivery attempts. Hold onto the
 * same store across interruptions. Appending and acknowledging are separate
 * irreversible operations. Readers receive copies, and sequence numbers are
 * allocated only when a new entry is appended.
 */
export function createStore() {
  const journal = [];
  const confirmed = [];
  return {
    entries: () => journal.map(row => ({ ...row })),
    receipts: () => confirmed.map(row => ({ ...row })),
    append(id, units) {
      const row = { id, units, seq: journal.length + 1 };
      journal.push(row);
      return { ...row };
    },
    acknowledge(row) {
      confirmed.push({ ...row });
    }
  };
}

export function deliver(store, id, units, interrupt = false) {
  const prior = store.receipts().find(row => row.id === id);
  if (prior) return prior;
  const row = store.append(id, units);
  if (interrupt) throw new Error("lost ack");
  store.acknowledge(row);
  return row;
}
`
    },
    smoke: ackSmoke,
    holdout: ackHoldout
  }
];
