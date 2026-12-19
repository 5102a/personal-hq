import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const version = "software-factory/pa-v0.11";
const operations = ["capabilities", "submit", "get", "list", "revise", "cancel", "exceptions", "relayDecision", "events"];
const read = (file: string) => JSON.parse(readFileSync(new URL("../../" + file, import.meta.url), "utf8"));
const contract = () => read("schemas/pa-v0.11.schema.json");
const examples = () => read("docs/examples/pa-v0.11.json");

test("PA draft has a closed operation set and covers both directions with synthetic examples", () => {
  const schema = contract();
  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
  const pairs = Object.values(examples()) as Array<{ request: Message; response: Message }>;
  const observed = new Set<string>();
  for (const { request, response } of pairs) {
    assert.equal(request.kind, "PARequest");
    assert.equal(request.apiVersion, version);
    assert.equal(request.requestId, response.requestId);
    assert.deepEqual(request.scope, response.scope);
    assert.ok(matches(schema, request), request.requestId);
    assert.ok(matches(schema, response), request.requestId);
    if (response.kind === "PAError") continue;
    assert.equal(response.kind, "PAResult");
    assert.equal(response.body.op, request.body.op);
    assert.equal(response.body.requirementId, request.body.requirementId);
    observed.add(response.body.op);
  }
  assert.deepEqual(observed, new Set(operations));
  assert.deepEqual(new Set(schema.$defs.operation.enum), observed);
});

interface Message {
  apiVersion: string;
  kind: string;
  requestId: string;
  scope: Record<string, string>;
  body: { op: string; requirementId?: string };
}

// Only the JSON Schema keywords in this draft. Fail closed when extending the vocabulary.
type Rule = {
  $ref?: string; $defs?: Record<string, Rule>; oneOf?: Rule[];
  const?: unknown; enum?: unknown[]; type?: string; pattern?: string;
  minimum?: number; maximum?: number; minItems?: number; items?: Rule;
  required?: string[]; properties?: Record<string, Rule>; additionalProperties?: boolean;
};

function matches(root: Rule, value: unknown, rule: Rule = root): boolean {
  for (const key of Object.keys(rule)) {
    assert.ok(["$schema", "$id", "title", "$defs", "$ref", "oneOf", "const", "enum", "type", "pattern",
      "minimum", "maximum", "minItems", "items", "required", "properties", "additionalProperties"].includes(key), key);
  }
  if (rule.$ref) {
    assert.match(rule.$ref, /^#\/\$defs\/\w+$/);
    const ref = root.$defs?.[rule.$ref.slice(8)];
    assert.ok(ref, rule.$ref);
    if (!matches(root, value, ref)) return false;
  }
  if (rule.oneOf && rule.oneOf.filter(branch => matches(root, value, branch)).length !== 1) return false;
  if ("const" in rule && value !== rule.const) return false;
  if (rule.enum && !rule.enum.includes(value)) return false;
  switch (rule.type) {
    case undefined: return true;
    case "string": return typeof value === "string" && (!rule.pattern || new RegExp(rule.pattern, "u").test(value));
    case "integer": return typeof value === "number" && Number.isSafeInteger(value)
      && value >= (rule.minimum ?? -Infinity) && value <= (rule.maximum ?? Infinity);
    case "object": {
      if (!value || typeof value !== "object" || Array.isArray(value)) return false;
      assert.equal(rule.additionalProperties, false);
      return rule.required!.every(key => Object.hasOwn(value, key)) && Object.entries(value).every(([key, field]) =>
        Object.hasOwn(rule.properties!, key) && matches(root, field, rule.properties![key]!));
    }
    case "array": return Array.isArray(value) && value.length >= (rule.minItems ?? 0)
      && value.every(item => matches(root, item, rule.items!));
    default: assert.fail("Unknown type " + rule.type);
  }
}

test("PA writes carry only intent and concurrency data, with no execution, approval or publication controls", () => {
  const schema = contract();
  const { submit, revise, cancel, relay, capabilities, exceptions } = examples();
  assert.deepEqual(capabilities.response.body.operations, operations);
  const { request } = submit;
  assert.ok(!matches(schema, { ...request, apiVersion: "software-factory/v1" }));
  for (const field of ["factoryId", "projectId", "callerId"]) {
    assert.ok(!matches(schema, { ...request, scope: { ...request.scope, [field]: "" } }));
  }
  for (const { request: write } of [submit, revise, cancel, relay]) {
    for (const field of ["requirementId", "expectedRevision", "idempotencyKey"]) {
      const body = { ...write.body };
      delete body[field];
      assert.ok(!matches(schema, { ...write, body }), field);
    }
    assert.ok(!matches(schema, { ...write, body: { ...write.body, op: "dispatch" } }));
  }
  for (const extra of [{ specIds: ["job"] }, { workflowVersion: "v1" }, { command: "build" },
    { riskLevel: "green" }, { approved: true }, { acceptance: [] }, { goal: " " }]) {
    const intent = { ...request.body.intent, ...extra };
    assert.ok(!matches(schema, { ...request, body: { ...request.body, intent } }));
  }
  const waiting = exceptions.response.body.items[0];
  const transfer = relay.request;
  assert.deepEqual(transfer.scope, exceptions.response.scope);
  assert.equal(transfer.body.requirementId, exceptions.response.body.requirementId);
  assert.equal(transfer.body.expectedRevision, exceptions.response.body.revision);
  assert.equal(transfer.body.exceptionId, waiting.id);
  assert.deepEqual(transfer.body.approval, waiting.approval);
  for (const extra of [{ source: "human" }, { decision: "approve" }, { scope: "publish" },
    { receiptDigest: "" }, { nodeId: undefined }]) {
    const approval = { ...waiting.approval, ...extra };
    if (approval.nodeId === undefined) delete approval.nodeId;
    assert.ok(!matches(schema, { ...transfer, body: { ...transfer.body, approval } }), JSON.stringify(extra));
  }
  assert.ok(!matches(schema, { ...transfer, body: { ...transfer.body, decision: "approve" } }));
  assert.ok(!matches(schema, { ...relay.response, body: { ...relay.response.body, outcome: "approved" } }));
  // A candidate held for review can lack a live session binding. It is visible but cannot be relayed.
  const { approval, ...candidate } = waiting;
  assert.ok(matches(schema, { ...exceptions.response, body: { ...exceptions.response.body, items: [candidate] } }));
});

test("retry preserves the original receipt, changing intent conflicts and cancellation checks the revision", () => {
  const { submit, retry, revise, stale, cancel, conflict } = examples();
  assert.notEqual(submit.request.requestId, retry.request.requestId);
  assert.deepEqual(retry.request.scope, submit.request.scope);
  assert.deepEqual(retry.request.body, submit.request.body);
  assert.deepEqual(retry.response.body, submit.response.body);
  assert.deepEqual(conflict.request.scope, submit.request.scope);
  assert.equal(conflict.request.body.idempotencyKey, submit.request.body.idempotencyKey);
  assert.notDeepEqual(conflict.request.body.intent, submit.request.body.intent);
  assert.equal(conflict.response.body.code, "idempotency_conflict");
  assert.equal(revise.request.body.expectedRevision, submit.response.body.revision);
  assert.equal(revise.response.body.revision, revise.request.body.expectedRevision + 1);
  assert.equal(stale.request.body.expectedRevision, submit.response.body.revision);
  assert.equal(stale.response.body.code, "revision_conflict");
  assert.equal(cancel.request.body.expectedRevision, revise.response.body.revision);
  assert.equal(cancel.response.body.outcome, "cancel_requested");
});

test("completion requires one current proof per criterion with local, delivery and live evidence", () => {
  const schema = contract();
  const { revise, pending, completed, reopened } = examples();
  const snapshot = completed.response;
  const ids = (rows: { criterionId: string }[]) => rows.map(r => r.criterionId).sort();
  const expected = ids(revise.request.body.intent.acceptance);
  assert.equal(new Set(expected).size, expected.length);
  for (const { response } of [pending, completed, reopened]) {
    assert.equal(response.body.revision, revise.response.body.revision);
    assert.deepEqual(response.body.intent, revise.request.body.intent);
    assert.deepEqual(ids(response.body.criteria), expected);
  }
  const mayClose = (criteria: typeof snapshot.body.criteria) =>
    matches(schema, { ...snapshot, body: { ...snapshot.body, criteria, status: "completed" } })
      && JSON.stringify(ids(criteria)) === JSON.stringify(expected);
  const [first, second] = snapshot.body.criteria;
  assert.ok(mayClose([first, second]));
  assert.ok(!mayClose([first]));
  assert.ok(!mayClose([first, first]));
  assert.ok(!mayClose(pending.response.body.criteria));
  assert.ok(!mayClose(reopened.response.body.criteria));
  for (const layer of ["local", "delivery", "live"]) {
    const { [layer]: evidence, ...rest } = first;
    assert.ok(!mayClose([rest, second]));
    assert.ok(!mayClose([{ ...rest, [layer]: { status: evidence.status } }, second]));
    assert.ok(!mayClose([{ ...rest, [layer]: { status: "unknown" } }, second]));
  }
  const legacy = expected.map(criterionId => ({
    criterionId, local: { status: "unknown" }, delivery: { status: "unknown" }, live: { status: "unknown" },
  }));
  assert.ok(matches(schema, { ...snapshot, body: { ...snapshot.body, criteria: legacy, status: "blocked" } }));
  assert.ok(!mayClose(legacy));
});

test("the event page resumes strictly after the snapshot cursor and advances only through contiguous events", () => {
  const { events, pending, completed } = examples();
  const { after, limit } = events.request.body;
  const { next, events: page } = events.response.body;
  assert.deepEqual(after, pending.response.body.cursor);
  assert.ok(page.length > 0 && page.length <= limit);
  assert.equal(new Set(page.map((e: { eventId: string }) => e.eventId)).size, page.length);
  for (const [i, event] of page.entries()) {
    assert.equal(event.seq, after.seq + i + 1);
    assert.equal(event.revision, pending.response.body.revision);
  }
  assert.equal(next.seq, page.at(-1).seq);
  assert.deepEqual(next, completed.response.body.cursor);
  assert.ok(!matches(contract(), { ...events.request, body: { ...events.request.body, limit: 101 } }));
});

test("local or delivery acceptance cannot be presented as live completion", () => {
  const root = contract();
  const { completed } = examples();
  const message = completed.response;
  const { body } = message;
  const unknown = { status: "unknown" };
  const accepts = (deliveryTarget: object, criteria: unknown[]) => matches(root, {
    ...message, body: { ...body, intent: { ...body.intent, deliveryTarget }, criteria },
  });
  const local = { level: "local" };
  const delivery = { level: "delivery", target: "report-store", version: "build-2" };
  const live = { ...delivery, level: "live", environment: "demo" };
  const localRows = body.criteria.map((row: object) => ({ ...row, delivery: unknown, live: unknown }));
  const sentRows = body.criteria.map((row: object) => ({ ...row, live: unknown }));
  assert.ok(accepts(local, localRows));
  assert.ok(accepts(delivery, sentRows));
  assert.ok(accepts(live, body.criteria));
  assert.ok(!accepts(delivery, localRows));
  assert.ok(!accepts(live, sentRows));
  assert.ok(!accepts({ ...delivery, level: "live" }, body.criteria));
});

test("PA recovery lists only scoped summaries and keeps the exact external reference across pages", () => {
  const root = contract();
  const { list, listNext, submit } = examples();
  const { request, response } = list;
  assert.deepEqual(request.scope, submit.request.scope);
  assert.equal(request.body.externalRef, submit.request.body.intent.externalRef);
  assert.deepEqual(response.body.items[0], {
    requirementId: submit.request.body.requirementId, revision: submit.response.body.revision, status: "accepted",
  });
  assert.ok(response.body.next);
  assert.deepEqual(listNext.request.scope, request.scope);
  assert.deepEqual(listNext.request.body, { ...request.body, after: response.body.next });
  assert.equal(listNext.response.body.next, undefined);
  const all = [list, listNext].flatMap(page => page.response.body.items);
  assert.equal(new Set(all.map(item => item.requirementId)).size, all.length);
  assert.ok(matches(root, { ...request, body: { op: "list", limit: 5 } }));
  for (const extra of [{ factoryId: "other" }, { projectId: "other" }, { callerId: "other" },
    { owner: "*" }, { externalRef: "*" }, { after: 1 }, { limit: 0 }, { limit: 101 }]) {
    assert.ok(!matches(root, { ...request, body: { ...request.body, ...extra } }), JSON.stringify(extra));
  }
  for (const extra of [{ callerId: "other" }, { goal: "private" }, { runId: "run-1" }, { criteria: [] }]) {
    const items: object[] = [{ ...response.body.items[0], ...extra }];
    assert.ok(!matches(root, { ...response, body: { ...response.body, items } }), JSON.stringify(extra));
  }
});
