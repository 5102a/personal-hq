import assert from "node:assert/strict";
import { test } from "node:test";
import type { TraceEvent } from "../src/trace/model.js";
import { projectTrace } from "../src/trace/project.js";

const { buildTraceGraph } = await import(new URL("../../web/trace-graph.js", import.meta.url).href);

function entry(seq: number, spanId: string, kind: TraceEvent["kind"], fields: Partial<TraceEvent> = {}): TraceEvent {
  const ts = new Date(seq * 1000).toISOString();
  return {
    runId: "sample", traceId: "t", seq, eventId: "e" + seq, ts, occurredAt: ts,
    source: "engine", spanId, kind, type: kind + ".started", status: "running", ...fields,
  };
}

const rows = [
  entry(1, "run", "run"),
  entry(2, "stage", "stage", { parentSpanId: "run" }),
  entry(3, "first", "dispatch", { parentSpanId: "stage" }),
  entry(4, "a", "agent", { parentSpanId: "first", attempt: 1 }),
  entry(5, "x", "tool", { parentSpanId: "a", status: "failed", reason: "timeout" }),
  entry(6, "a", "agent", { attempt: 1, status: "failed" }),
  entry(7, "gate", "gate", { parentSpanId: "run", status: "waiting", links: ["a"] }),
  entry(8, "retry", "decision", { parentSpanId: "stage", links: ["a"] }),
  entry(9, "second", "dispatch", { parentSpanId: "stage" }),
  entry(10, "b", "agent", { parentSpanId: "second", attempt: 2, previousSpanId: "a", links: ["retry"] }),
  entry(11, "y", "tool", { parentSpanId: "b" }),
  entry(12, "gate", "gate", { status: "passed", links: ["a", "y"] }),
];

test("dispatch, retry reference, decision and tool edges come from the selected projection only", () => {
  const before = buildTraceGraph(projectTrace(rows, 7));
  assert.equal(before.nodes.has("b"), false);
  assert.equal(before.nodes.get("gate").span.status, "waiting");
  const projection = projectTrace(rows);
  const unchanged = structuredClone(projection);
  const graph = buildTraceGraph(projection);
  const inbound = (id: string) => graph.nodes.get(id).incoming.map(
    (e: { type: string; id: string; seq: number }) => [e.type, e.id, e.seq],
  );
  assert.deepEqual(inbound("b"), [["dispatch", "second", 10], ["previous", "a", 10], ["link", "retry", 10]]);
  assert.deepEqual(inbound("gate"), [["parent", "run", 7], ["link", "a", 7], ["link", "y", 12]]);
  assert.deepEqual(inbound("y"), [["call", "b", 11]]);
  assert.deepEqual(inbound("x"), [["call", "a", 5]]);
  assert.deepEqual(projection, unchanged);
  const occupied = new Set<string>();
  for (const node of graph.nodes.values()) {
    occupied.add(node.x + "," + node.y);
    assert.ok(node.x >= 0 && node.x < graph.width && node.y >= 0 && node.y < graph.height);
  }
  assert.equal(occupied.size, projection.spans.length);
  for (const edge of graph.edges) assert.ok(edge.from.x < edge.to.x);
  const folded = buildTraceGraph(projection, true);
  assert.equal(folded.nodes.get("y").hidden, true);
  assert.equal(folded.nodes.get("gate").incoming.at(-1).id, "y");
  assert.ok(folded.width < graph.width);
  const focused = buildTraceGraph(projection, false, "b");
  assert.equal(focused.nodes.get("x").hidden, true);
  for (const id of ["b", "second", "a", "retry", "y"]) assert.equal(focused.nodes.get(id).hidden, false);
  assert.equal(focused.columns.flat().length, 5);
});

test("missing sources, self-links and cycles are inspectable without adding inferred nodes", () => {
  const graph = buildTraceGraph(projectTrace([
    entry(1, "a", "agent", { parentSpanId: "missing", links: ["b"] }),
    entry(2, "b", "agent", { links: ["a"] }),
    entry(3, "c", "wait", { parentSpanId: "c" }),
    entry(4, "d", "approval"),
  ]));
  assert.equal(graph.nodes.size, 4);
  assert.equal(graph.nodes.get("d").incoming.length, 0);
  assert.equal(graph.edges.filter((e: { issue?: string }) => e.issue).length, 3);
  assert.equal(graph.nodes.get("a").incoming[0].id, "missing");
  assert.equal(graph.columns.flat().length, 4);
});

test("a long reverse-arrival chain can be laid out without recursive traversal", () => {
  const spans = Array.from({ length: 12000 }, (_, i) => ({
    spanId: "s" + i, startSeq: i + 1, parentSpanId: i < 11999 ? "s" + (i + 1) : undefined,
  }));
  const graph = buildTraceGraph({ spans });
  assert.equal(graph.columns.length, spans.length);
  assert.equal(graph.nodes.get("s0").rank, spans.length - 1);
});

test("overview compresses only proven dispatch paths, retains failures and the exact sent event", () => {
  const events = rows.map(e => e.kind === "dispatch" ? { ...e, type: "dispatch.sent", status: "passed" as const } : e);
  const p = projectTrace(events);
  const graph = buildTraceGraph(p, false, undefined, "b");
  assert.equal(graph.columns.length, 4);
  assert.equal(graph.nodes.get("first").hidden, true);
  for (const id of ["a", "b", "x", "y", "gate"]) assert.equal(graph.nodes.get(id).hidden, false);
  const routes = graph.overviewEdges.filter((edge: { type: string }) => edge.type === "dispatch");
  assert.equal(routes.length, 2);
  assert.equal(routes[1].from.span.spanId, "run");
  assert.equal(routes[1].to.span.spanId, "b");
  assert.equal(routes[1].seq, 9);
  assert.equal(routes[1].via[0].spanId, "stage");
  assert.equal(routes[1].via[1].spanId, "second");
  const jump = buildTraceGraph(p, false, undefined, "second");
  assert.equal(jump.nodes.get("second").hidden, false);
  const broken = buildTraceGraph(projectTrace(events.filter(e => e.seq !== 2)), false, undefined, "run");
  for (const edge of broken.overviewEdges) {
    assert.ok(edge.type !== "dispatch" || edge.from.span.kind === "dispatch");
  }
  const blocked = buildTraceGraph(projectTrace([
    entry(1, "run", "run"),
    entry(2, "failed", "dispatch", { status: "failed" }),
    entry(3, "review", "approval", { status: "waiting" }),
    entry(4, "exception", "signal", { status: "rolled_back" }),
  ]), false, undefined, "run");
  assert.equal(blocked.columns.flat().length, 4);
});
