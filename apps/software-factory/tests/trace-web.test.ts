import assert from "node:assert/strict";
import { test } from "node:test";

const { TraceHistory, consumeTraceStream, traceLanes, abnormal, retryIndex, followSpan, applyLiveHealth, handleTraceKey } =
  await import(new URL("../../web/trace-stream.js", import.meta.url).href);

const scope = { factoryId: "demo", projectId: "sample", runId: "run", traceId: "trace" };
const event = (seq: number, ms = seq) => ({
  ...scope, seq, ts: new Date(ms).toISOString(), eventId: "id" + seq,
  source: "engine", type: "stage.started", status: "running",
});
const coverage = (lastSeq: number, missing: number[] = []) => ({
  lastSeq, gaps: missing.map(n => ({ from: n, to: n })),
});

test("Trace Web recovers a permanent trailing gap only once and notices same-frontier repairs", () => {
  const h = new TraceHistory({ ...scope, coverage: coverage(5, [2, 5]) });
  h.merge([event(4), event(3), event(1)]);
  assert.equal(h.contiguous, 1);
  const initial = h.recoveryKey();
  assert.ok(initial);
  assert.equal(h.merge([event(3), event(4)]), false);
  assert.equal(h.recoveryKey(), initial);
  h.coverage = coverage(5, [5]);
  assert.notEqual(h.recoveryKey(), initial);
  h.merge([event(2), event(3), event(4)]);
  const tail = h.recoveryKey();
  assert.ok(tail);
  for (let i = 0; i < 5; i++) {
    h.coverage = coverage(5, [5]);
    assert.equal(h.recoveryKey(), tail);
  }
  h.coverage = coverage(5);
  assert.notEqual(h.recoveryKey(), tail);
  h.merge([event(5)]);
  assert.equal(h.recoveryKey(), "");
  assert.equal(h.contiguous, 5);
  assert.deepEqual(h.ordered().map((e: { seq: number }) => e.seq), [1, 2, 3, 4, 5]);
  h.merge([{ ...event(3), status: "failed" }]);
  assert.equal(h.conflict, true);
  assert.equal(h.ordered()[2].status, "running");
  assert.throws(() => h.merge([{ ...event(6), projectId: "other" }]));
});

test("Trace Web reassembles split UTF-8 frames and ignores an incomplete final event", async () => {
  const payload = ': heartbeat\r\n\r\nevent: trace\r\ndata: {"seq":1,"note":"示例"}\r\n\r\n' +
    'event: coverage\ndata: {"lastSeq":1}\n\nevent: trace\ndata: {"seq":2}';
  const frames: unknown[] = [];
  const response = new Response(new ReadableStream({
    start(controller) {
      for (const byte of new TextEncoder().encode(payload)) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  }), { headers: { "Content-Type": "text/event-stream" } });
  await consumeTraceStream(response, (type: string, data: unknown) => frames.push([type, data]), () => {});
  assert.deepEqual(frames, [["trace", { seq: 1, note: "示例" }], ["coverage", { lastSeq: 1 }]]);
});

test("Trace Web timeline keeps millisecond clusters, long waits and retries beyond page one", () => {
  const events = [
    ...Array.from({ length: 12 }, (_, i) => event(i + 1, i)),
    { ...event(13, 30000), reason: "provider_timeout" },
    { ...event(14, 30000), providerId: "backup", previousSpanId: "first" },
    { ...event(15, 60000), providerId: "backup", previousSpanId: "second" },
  ];
  const { lanes, duration } = traceLanes(events);
  assert.equal(duration, 60000);
  assert.equal(lanes[0].groups[0].items.length, 12);
  assert.equal(lanes[0].groups[1].at, 0.5);
  assert.equal(lanes[1].groups[1].at, 1);
  assert.equal(events.findIndex(abnormal), 12);
  assert.equal(retryIndex(events, 12), 13);
  assert.equal(retryIndex(events, 13), 14);
  assert.equal(retryIndex(events, 14), 13);
  assert.equal(retryIndex([event(1)], 0), -1);
  assert.equal(traceLanes([event(1, 0), event(2, 0)]).lanes[0].groups.length, 1);
});

test("Trace Web follows pending approvals and active work instead of root updates", () => {
  const root = { ...event(6), kind: "run", spanId: "run" };
  const wait = { ...event(4), kind: "approval", spanId: "approval", status: "waiting" };
  const agent = { ...event(3), kind: "agent", spanId: "agent" };
  const tool = { ...event(5), kind: "tool", spanId: "tool" };
  assert.equal(followSpan([root, wait, agent], "waiting"), wait);
  assert.equal(followSpan([root, agent, tool], "running"), tool);
  assert.equal(followSpan([root, agent, { ...tool, superseded: true }], "running"), agent);
  assert.equal(followSpan([], "unknown"), undefined);
});

test("Trace Web masks unsynchronized business state and unconfirmed ownership only at the live edge", () => {
  const projection = { status: "running", local: "passed", delivery: "confirmed", live: "confirmed" };
  const health = { liveness: "unconfirmed", issues: ["business_pending"] };
  assert.deepEqual(applyLiveHealth(projection, health, true), {
    status: "unknown", local: "passed", delivery: "unknown", live: "unknown",
  });
  assert.equal(applyLiveHealth(projection, health, false), projection);
  assert.deepEqual(applyLiveHealth(projection, { issues: [] }, true), projection);
});

test("Trace Web treats a mismatched receipt as unknown without rewriting replay or requesting gap repairs", () => {
  const projection = { status: "passed", local: "passed", delivery: "confirmed", live: "confirmed" };
  const mismatch = { ...coverage(3, [3]), issues: ["receipt_mismatch"] };
  const unknown = { status: "unknown", local: "unknown", delivery: "unknown", live: "unknown" };
  const journal = new TraceHistory({ ...scope, coverage: mismatch });
  journal.merge([event(1), event(2)]);
  const key = journal.recoveryKey();
  assert.ok(key);
  assert.deepEqual(applyLiveHealth(projection, mismatch, true), unknown);
  const combined = { ...mismatch, liveness: "unconfirmed", issues: ["business_pending", "receipt_mismatch"] };
  journal.coverage = combined;
  assert.equal(journal.recoveryKey(), key);
  assert.deepEqual(applyLiveHealth(projection, combined, true), unknown);
  assert.equal(applyLiveHealth(projection, combined, false), projection);
  assert.deepEqual(applyLiveHealth(projection, { issues: [], liveness: "unconfirmed" }, true),
    { ...projection, status: "unknown" });
  assert.equal(projection.live, "confirmed");
});

test("Trace Web range keyboard navigation steps once, clamps and respects modified keys", () => {
  const steps: number[] = [];
  const press = (key: string, cursor: number, extra: Record<string, boolean> = {}) => {
    const event = { key, defaultPrevented: false, ...extra, preventDefault() { this.defaultPrevented = true; } };
    handleTraceKey(event, cursor, 93, (index: number) => steps.push(index));
    return event.defaultPrevented;
  };
  assert.equal(press("ArrowRight", 9), true);
  assert.equal(press("ArrowRight", 10, { repeat: true }), true);
  assert.equal(press("ArrowLeft", 10), true);
  assert.equal(press("ArrowUp", 22), true);
  assert.equal(press("ArrowDown", 23), true);
  assert.equal(press("End", 46), true);
  assert.equal(press("Home", 92), true);
  assert.equal(press("ArrowLeft", 0), true);
  assert.equal(press("ArrowRight", 92), true);
  assert.equal(press("Tab", 0), false);
  assert.equal(press("ArrowRight", 4, { altKey: true }), false);
  assert.equal(press("ArrowRight", 4, { defaultPrevented: true }), true);
  assert.deepEqual(steps, [10, 9, 23, 22, 92, 0, 0, 92]);
});
