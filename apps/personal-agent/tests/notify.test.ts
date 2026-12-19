import { test } from "node:test";
import assert from "node:assert/strict";
import { subscribeAcp } from "../src/notify.ts";

test("subscribe before reading, ignore unrelated jobs and coalesce repeated terminal notifications", async () => {
  const job = { job_id: "original", status: "queued" };
  let listener: ((value: typeof job) => void) | undefined;
  let calls = 0;
  const source = {
    subscribe(fn: (value: typeof job) => void) { listener = fn; return () => { listener = undefined; }; },
    get(id: string) { assert.equal(id, job.job_id); assert.ok(listener); return job; },
  };
  const notify = async () => { calls++; return true; };
  const stop = subscribeAcp(source, job.job_id, notify);
  listener!({ job_id: "foreign", status: "succeeded" });
  assert.equal(calls, 0);
  job.status = "succeeded";
  const send = listener!;
  send(job); send(job);
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.equal(listener, undefined);
  stop();
  subscribeAcp(source, job.job_id, notify);
  await Promise.resolve();
  assert.equal(calls, 2); // reconnect sends a hint; PA owns durable deduplication
});
