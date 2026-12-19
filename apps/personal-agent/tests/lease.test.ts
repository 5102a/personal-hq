import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Store } from "../src/store.ts";

const secret = () => randomBytes(32).toString("base64url");
const task = { op: "task", id: "work", goalId: "g", title: "Compute" };

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "pa-lease-"));
  const stores: Store[] = [];
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
  function open(lease?: ConstructorParameters<typeof Store>[1]) {
    const store = new Store(home, lease);
    stores.push(store);
    return store;
  }
  const host = open();
  host.record({ op: "goal", id: "g", title: "Report", acceptance: "Verified" });
  host.record(task);
  return { host, open, home };
}

test("transfer preserves a binding, invalidates earlier writers and persists without plaintext credentials", t => {
  const { host, open, home } = fixture(t);
  const legacy = open();
  const initial = host.task("work");
  const bound = legacy.update(initial, "trackAd", {
    status: "observing", delegation: { system: "ad", agentId: "agent", taskId: "original", peer: "peer" },
  }, true);
  const token = secret();
  assert.equal(host.leaseInfo("work"), undefined);
  const grant = host.transfer("work", 0, "first", token, 60000);
  assert.deepEqual(grant, { epoch: 1, holder: "first", expiresAt: grant.expiresAt });
  assert.deepEqual(open().leaseInfo("work"), grant);
  assert.deepEqual(host.history(0).at(-1)?.data.lease, grant);
  assert.deepEqual(legacy.task("work"), { ...bound, version: bound.version + 1 });
  assert.throws(() => legacy.assertAccess("work"), /lease_required/);
  assert.throws(() => legacy.update(legacy.task("work"), "sync", {}), /lease_required/);

  const first = open({ id: "work", epoch: 1, token });
  first.assertAccess("work");
  const pending = first.update(first.task("work"), "sync", { status: "paused" });
  const next = secret();
  const takeover = host.transfer("work", 1, "second", next, 60000);
  assert.equal(takeover.epoch, 2);
  assert.throws(() => first.assertAccess("work"), /lease_invalid/);
  assert.throws(() => first.update(pending, "sync", { status: "completed" }), /lease_invalid/);
  assert.throws(() => first.update(first.task("work"), "sync", {}), /lease_invalid/);

  const second = open({ id: "work", epoch: 2, token: next });
  assert.throws(() => second.update(pending, "sync", {}), /observation_superseded/);
  const current = second.task("work");
  assert.deepEqual(current, { ...pending, version: pending.version + 1 });
  assert.throws(() => second.update(current, "reserve", {}, true), /already_bound/);
  assert.deepEqual(second.update(current, "sync", { status: "observing" }).delegation, bound.delegation);
  const bytes = readFileSync(join(home, "pa.local.sqlite"));
  for (const credential of [token, next]) assert.equal(bytes.includes(credential), false);
});

test("expiry never restores unleased access and recovery needs a fresh credential", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 10000 });
  const { host, open } = fixture(t);
  const token = secret();
  const grant = host.transfer("work", 0, "first", token, 5000);
  assert.equal(grant.expiresAt, 15000);
  const first = open({ id: "work", epoch: 1, token });
  first.assertAccess("work");
  t.mock.timers.tick(5000);
  assert.throws(() => first.assertAccess("work"), /lease_expired/);
  assert.throws(() => first.update(first.task("work"), "sync", {}), /lease_expired/);
  assert.throws(() => open().assertAccess("work"), /lease_required/);
  assert.deepEqual(open().leaseInfo("work"), grant);
  assert.throws(() => host.transfer("work", 1, "second", token, 5000), /lease_token_reused/);
  const next = secret();
  host.transfer("work", 1, "second", next, 5000);
  open({ id: "work", epoch: 2, token: next }).assertAccess("work");
  assert.throws(() => first.assertAccess("work"), /lease_invalid/);
});

test("reject malformed grants, epoch replays and credential reuse across all tasks and epochs", t => {
  const { host, open } = fixture(t);
  host.record({ ...task, id: "other" });
  const start = host.brief();
  for (const bad of ["", " ".repeat(32), "a".repeat(31)]) {
    assert.throws(() => host.transfer("work", 0, "first", bad, 5000), /lease_invalid/);
  }
  for (const ttl of [0, -1, 1.1, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => host.transfer("work", 0, "first", secret(), ttl), /lease_invalid/);
  }
  assert.throws(() => host.transfer("work", 0, "", secret(), 5000));
  assert.throws(() => host.transfer("missing", 0, "first", secret(), 5000), /unknown_task/);
  assert.throws(() => host.transfer("work", 1, "first", secret(), 5000), /lease_conflict/);
  assert.deepEqual(host.brief(), start);
  const token = secret();
  host.transfer("work", 0, "first", token, 5000);
  const first = open({ id: "work", epoch: 1, token });
  assert.throws(() => first.assertAccess("other"), /lease_invalid/);
  assert.throws(() => first.transfer("work", 1, "second", secret(), 5000), /lease_invalid/);
  assert.throws(() => open({ id: "other", epoch: 1, token }).assertAccess("work"), /lease_invalid/);
  assert.throws(() => open({ id: "work", epoch: 1, token: secret() }).assertAccess("work"), /lease_invalid/);
  host.transfer("work", 1, "second", secret(), 5000);
  const current = host.brief();
  assert.throws(() => host.transfer("work", 1, "third", secret(), 5000), /lease_conflict/);
  assert.throws(() => host.transfer("work", 2, "third", token, 5000), /lease_token_reused/);
  assert.throws(() => host.transfer("other", 0, "third", token, 5000), /lease_token_reused/);
  assert.deepEqual(host.brief(), current);
});

test("upgrade v1 tasks in place and prevent clients already running v1 from writing after takeover", t => {
  const home = mkdtempSync(join(tmpdir(), "pa-upgrade-"));
  const old = new DatabaseSync(join(home, "pa.local.sqlite"));
  old.exec(`
    CREATE TABLE records(kind TEXT, id TEXT, original TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(kind,id));
    CREATE TABLE history(seq INTEGER PRIMARY KEY, kind TEXT, id TEXT, action TEXT, at TEXT NOT NULL, data TEXT NOT NULL);
    PRAGMA user_version=1;
  `);
  const write = old.prepare("INSERT INTO records VALUES (?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data");
  const original = { id: "work", goalId: "g", title: "Compute", owner: "hq", dependsOn: [],
    status: "ready", version: 1, evidence: [] };
  write.run("task", "work", JSON.stringify(original), JSON.stringify(original));
  const host = new Store(home);
  t.after(() => {
    host.close();
    old.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
  assert.deepEqual(host.task("work"), original);
  host.update(host.task("work"), "sync", { status: "paused" });
  host.transfer("work", 0, "first", secret(), 5000);
  assert.throws(() => write.run("task", "work", "{}", JSON.stringify(original)));
  assert.equal(host.task("work").version, 3);
  assert.equal(host.task("work").status, "paused");
});

test("a lease cannot write another record via creation or an observation patch", t => {
  const { host, open } = fixture(t);
  const token = secret();
  host.transfer("work", 0, "first", token, 5000);
  const first = open({ id: "work", token, epoch: 1 });
  const patch = { id: "other", status: "completed" };
  assert.throws(() => first.update(first.task("work"), "sync", patch));
  assert.throws(() => first.record({ ...task, id: "other" }), /lease_invalid/);
  assert.throws(() => host.task("other"), /unknown_task/);
});

test("a failed audit write rolls back the grant, token reservation and task together", t => {
  const { host, open, home } = fixture(t);
  const db = new DatabaseSync(join(home, "pa.local.sqlite"));
  const token = secret();
  const next = secret();
  const grant = host.transfer("work", 0, "first", token, 5000);
  const previous = host.brief();
  try {
    db.exec(`
      CREATE TRIGGER reject_history BEFORE INSERT ON history
      BEGIN SELECT RAISE(ABORT, 'audit_unavailable'); END;
    `);
    assert.throws(() => host.transfer("work", 1, "second", next, 5000), /audit_unavailable/);
    assert.deepEqual(host.brief(), previous);
    assert.deepEqual(host.leaseInfo("work"), grant);
    open({ id: "work", epoch: 1, token }).assertAccess("work");
    db.exec("DROP TRIGGER reject_history");
  } finally { db.close(); }
  assert.equal(host.transfer("work", 1, "second", next, 5000).epoch, 2);
});
