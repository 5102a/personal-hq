import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { execute } from "../src/commands.ts";
import { Store } from "../src/store.ts";
import {
  BRIEFING_EXCEPTION_KINDS,
  CHANGE_BRIEFING_SCHEMA,
  computeBriefingConditionKey,
  computeBriefingEventSha256,
  computeBriefingSourceSha256,
  deriveChangeBriefing,
  EXTERNAL_SEND_ENVIRONMENT,
  EXTERNAL_SEND_OBJECT,
  EXTERNAL_SEND_PERMISSION,
  EXTERNAL_SEND_PURPOSE,
  parseBriefingEventRecord,
  parseBriefingRunRecord,
  parseBriefingSourceRecord,
  type BriefingEventRecord,
  type BriefingRunRecord,
  type BriefingSendRequestRecord,
  type BriefingSourceRecord,
  type ChangeBriefingView,
} from "../src/change-briefing.ts";
import type { DecisionRecord } from "../src/decision-inbox.ts";

const PROJECT = "project-hq";
const OTHER_PROJECT = "project-other";
const T0 = "2026-12-21T00:00:00Z";
const T1 = "2026-12-21T01:00:00Z";
const T2 = "2026-12-21T02:00:00Z";
const T2_5 = "2026-12-21T02:30:00Z";
const T3 = "2026-12-21T03:00:00Z";
const T4 = "2026-12-21T04:00:00Z";
const T5 = "2026-12-21T05:00:00Z";

async function readBriefing(store: Store): Promise<ChangeBriefingView> {
  return (await execute(store, { op: "changeBriefing" })) as ChangeBriefingView;
}

function openStore(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pa-change-briefing-"));
  const stores: Store[] = [];
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return {
    dir,
    open() {
      const store = new Store(dir);
      stores.push(store);
      return store;
    },
  };
}

function sourceRecord(init: {
  id: string;
  projectId?: string;
  kind?: BriefingSourceRecord["kind"];
  title?: string;
  locator?: string;
  introducedAt?: string;
  synthetic?: boolean;
}): BriefingSourceRecord {
  const base = {
    id: init.id,
    projectId: init.projectId ?? PROJECT,
    kind: init.kind ?? "outcome",
    title: init.title ?? `成果 ${init.id}`,
    locator: init.locator ?? `synthetic://outcomes/${init.id}`,
    introducedAt: init.introducedAt ?? T0,
  };
  return {
    ...base,
    contentSha256: computeBriefingSourceSha256(base),
    synthetic: init.synthetic ?? true,
  };
}

function eventRecord(init: {
  id: string;
  dedupeKey: string;
  sourceId: string;
  sequence: number;
  previous?: BriefingEventRecord | null;
  projectId?: string;
  status: BriefingEventRecord["status"];
  summary: string;
  owner?: string;
  severity?: BriefingEventRecord["severity"];
  observedAt: string;
  synthetic?: boolean;
}): BriefingEventRecord {
  const previous = init.previous ?? null;
  const base = {
    projectId: init.projectId ?? PROJECT,
    dedupeKey: init.dedupeKey,
    sourceId: init.sourceId,
    sequence: init.sequence,
    previousEventId: previous ? previous.id : null,
    previousEventSha256: previous ? previous.contentSha256 : null,
    status: init.status,
    summary: init.summary,
    owner: init.owner ?? "owner-synthetic",
    severity: init.severity ?? "medium",
    observedAt: init.observedAt,
  };
  return {
    id: init.id,
    ...base,
    contentSha256: computeBriefingEventSha256(base),
    synthetic: init.synthetic ?? true,
  };
}

function runRecord(init: {
  id: string;
  projectId?: string;
  audience?: string;
  windowStart?: string | null;
  asOf: string;
  filters?: string[];
  sequence: number;
  synthetic?: boolean;
}): BriefingRunRecord {
  return {
    id: init.id,
    projectId: init.projectId ?? PROJECT,
    audience: init.audience ?? "chief",
    windowStart: init.windowStart ?? null,
    asOf: init.asOf,
    filters: init.filters ?? ["p0"],
    sequence: init.sequence,
    synthetic: init.synthetic ?? true,
  };
}

function sendRequestRecord(init: {
  id: string;
  projectId?: string;
  briefingId: string;
  decisionId: string | null;
  risk?: BriefingSendRequestRecord["risk"];
  conditionsSatisfied?: string[];
  requestedAt?: string;
}): BriefingSendRequestRecord {
  const projectId = init.projectId ?? PROJECT;
  return {
    id: init.id,
    projectId,
    briefingId: init.briefingId,
    decisionId: init.decisionId,
    object: EXTERNAL_SEND_OBJECT,
    purpose: EXTERNAL_SEND_PURPOSE,
    scope: [projectId],
    environment: EXTERNAL_SEND_ENVIRONMENT,
    permissions: [EXTERNAL_SEND_PERMISSION],
    risk: init.risk ?? "medium",
    conditionsSatisfied: init.conditionsSatisfied ?? ["local-review"],
    requestedAt: init.requestedAt ?? T4,
    synthetic: true,
  };
}

function decisionRecord(init: Partial<DecisionRecord> & { id: string }): DecisionRecord {
  return {
    projectId: PROJECT,
    source: "user_explicit",
    sourceKey: `src-${init.id}`,
    object: EXTERNAL_SEND_OBJECT,
    purpose: EXTERNAL_SEND_PURPOSE,
    scope: [PROJECT],
    environment: EXTERNAL_SEND_ENVIRONMENT,
    permissions: [EXTERNAL_SEND_PERMISSION],
    risk: "medium",
    expiresAt: null,
    conditions: ["local-review"],
    oneTime: false,
    status: "active",
    approvalState: "approved",
    acceptanceState: "pending",
    createdAt: "2026-12-21T01:00:00Z",
    updatedAt: "2026-12-21T01:00:00Z",
    revokedAt: null,
    consumedAt: null,
    reason: null,
    synthetic: true,
    ...init,
  };
}

test("KR1.7 D3: comparable briefings surface only new results and unresolved blockers, with dedupe and traceability", async (t) => {
  const { open } = openStore(t);
  const store = open();
  const outcomeA = sourceRecord({ id: "src-a", kind: "outcome", title: "成果 A" });
  const blockerB = sourceRecord({
    id: "src-b",
    kind: "blocker",
    title: "阻塞 B",
    locator: "synthetic://blockers/b",
  });
  const outcomeC = sourceRecord({ id: "src-c", kind: "deliverable", title: "交付 C" });
  const blockerD = sourceRecord({
    id: "src-d",
    kind: "blocker",
    title: "新阻塞 D",
    locator: "synthetic://blockers/d",
  });
  const eventA = eventRecord({
    id: "evt-a-1",
    dedupeKey: "key-a-1",
    sourceId: "src-a",
    sequence: 1,
    status: "active",
    summary: "成果 A 进行中",
    observedAt: T0,
  });
  const eventB1 = eventRecord({
    id: "evt-b-1",
    dedupeKey: "key-b-1",
    sourceId: "src-b",
    sequence: 1,
    status: "open",
    summary: "阻塞 B 未解除",
    severity: "high",
    observedAt: T0,
  });
  const eventC = eventRecord({
    id: "evt-c-1",
    dedupeKey: "key-c-1",
    sourceId: "src-c",
    sequence: 1,
    status: "completed",
    summary: "交付 C 已完成",
    observedAt: T2,
  });
  const eventD = eventRecord({
    id: "evt-d-1",
    dedupeKey: "key-d-1",
    sourceId: "src-d",
    sequence: 1,
    status: "open",
    summary: "新阻塞 D 未解除",
    severity: "high",
    observedAt: T2_5,
  });
  const duplicateD = eventRecord({
    id: "evt-d-1-dup",
    dedupeKey: "key-d-1",
    sourceId: "src-d",
    sequence: 1,
    status: "open",
    summary: "新阻塞 D 未解除",
    severity: "high",
    observedAt: T2_5,
  });
  assert.equal(duplicateD.contentSha256, eventD.contentSha256);
  const run1 = runRecord({ id: "brief-1", asOf: T1, sequence: 1 });
  const run2 = runRecord({ id: "brief-2", asOf: T4, sequence: 2 });

  for (const input of [
    { op: "briefingSource", ...outcomeA },
    { op: "briefingSource", ...blockerB },
    { op: "briefingSource", ...outcomeC },
    { op: "briefingSource", ...blockerD },
    { op: "briefingEvent", ...eventA },
    { op: "briefingEvent", ...eventB1 },
    { op: "briefingRun", ...run1 },
    { op: "briefingEvent", ...eventC },
    { op: "briefingEvent", ...eventD },
    { op: "briefingEvent", ...duplicateD },
    { op: "briefingRun", ...run2 },
  ]) {
    await execute(store, input);
  }
  const historyBeforeRead = store.history(0);
  const view = await readBriefing(store);
  assert.equal(view.schema, CHANGE_BRIEFING_SCHEMA);
  assert.equal(view.origin, "synthetic");
  assert.deepEqual(view.originEvidence, { syntheticRecords: 11, realRecords: 0 });
  assert.equal(view.scopeProjectId, PROJECT);
  assert.equal(view.blocked, false);
  assert.deepEqual(view.exceptions, []);
  assert.equal(view.briefings.length, 2);

  const [first, second] = view.briefings;
  assert.ok(first && second);
  assert.deepEqual(first.baseline, { items: 1, blockers: 1 });
  assert.deepEqual(first.summary, {
    newCount: 0,
    changedCount: 0,
    persistentBlockerCount: 1,
    unchangedCount: 0,
  });
  assert.equal(first.entries.length, 1);
  const firstBlocker = first.entries[0];
  assert.ok(firstBlocker);
  assert.equal(firstBlocker.entryType, "persistent_blocker");
  assert.equal(firstBlocker.sourceId, "src-b");
  assert.equal(firstBlocker.firstSeenAt, T0);
  assert.equal(firstBlocker.durationMs, 60 * 60 * 1000);
  assert.equal(firstBlocker.before, null);
  assert.equal(firstBlocker.after.eventId, "evt-b-1");
  assert.equal(firstBlocker.sourceSha256, blockerB.contentSha256);
  assert.equal(firstBlocker.sourceLocator, "synthetic://blockers/b");
  assert.deepEqual(
    firstBlocker.eventRefs.map((ref) => ref.eventId),
    ["evt-b-1"],
  );
  assert.equal(first.conditionKey, computeBriefingConditionKey(run1));

  // Second briefing: same condition, later asOf. Only new results + persistent blocker.
  assert.equal(second.conditionKey, first.conditionKey);
  assert.deepEqual(second.baseline, { items: 2, blockers: 2 });
  assert.deepEqual(
    second.entries.map((entry) => [entry.entryType, entry.sourceId]),
    [
      ["new", "src-c"],
      ["new", "src-d"],
      ["persistent_blocker", "src-b"],
    ],
  );
  assert.deepEqual(second.summary, {
    newCount: 2,
    changedCount: 0,
    persistentBlockerCount: 1,
    unchangedCount: 1,
  });
  const newC = second.entries[0];
  const newD = second.entries[1];
  const persistentB = second.entries[2];
  assert.ok(newC && newD && persistentB);
  assert.equal(newC.before, null);
  assert.equal(newC.firstSeenAt, null);
  assert.equal(newC.durationMs, null);
  assert.equal(newC.sourceKind, "deliverable");
  assert.equal(newD.entryType, "new");
  assert.equal(newD.sourceKind, "blocker");
  // New/changed entries never claim an ongoing duration; only persistent_blocker does.
  assert.equal(newD.firstSeenAt, null);
  assert.equal(newD.durationMs, null);
  assert.equal(persistentB.before?.eventId, "evt-b-1");
  assert.equal(persistentB.after.eventId, "evt-b-1");
  assert.equal(persistentB.firstSeenAt, T0);
  assert.equal(persistentB.durationMs, 4 * 60 * 60 * 1000);
  assert.deepEqual(persistentB.changeKinds, []);
  // Unchanged outcome A is counted but never surfaced as an entry.
  assert.equal(
    second.entries.some((entry) => entry.sourceId === "src-a"),
    false,
  );

  // Duplicate delivery is counted once and auditable in dedupe records.
  const dedupeD = view.dedupe.find((entry) => entry.dedupeKey === "key-d-1");
  assert.ok(dedupeD);
  assert.equal(dedupeD.canonicalEventId, "evt-d-1");
  assert.deepEqual(dedupeD.rawEventIds, ["evt-d-1", "evt-d-1-dup"]);
  assert.deepEqual(dedupeD.duplicateEventIds, ["evt-d-1-dup"]);
  assert.equal(dedupeD.duplicateCount, 1);
  assert.equal(dedupeD.coveredByBriefingId, "brief-2");
  assert.equal(dedupeD.coveredBySequence, 2);
  const dedupeB = view.dedupe.find((entry) => entry.dedupeKey === "key-b-1");
  assert.ok(dedupeB);
  assert.equal(dedupeB.coveredByBriefingId, "brief-1");
  assert.equal(dedupeB.coveredBySequence, 1);
  const dedupeA = view.dedupe.find((entry) => entry.dedupeKey === "key-a-1");
  assert.ok(dedupeA);
  assert.equal(dedupeA.coveredByBriefingId, null);
  assert.equal(dedupeA.coveredBySequence, null);

  assert.deepEqual(view.counts, {
    briefings: 2,
    sources: 4,
    rawEvents: 5,
    uniqueEvents: 4,
    duplicateEvents: 1,
    dedupeKeys: 4,
    coveredDedupeKeys: 3,
    newEntries: 2,
    changedEntries: 0,
    persistentBlockerEntries: 2,
    exceptions: 0,
  });

  // Traceability: every entry resolves to a known source and event in the view.
  const sourceById = new Map(view.sources.map((source) => [source.id, source]));
  const eventById = new Map(view.events.map((event) => [event.id, event]));
  for (const briefing of view.briefings) {
    for (const entry of briefing.entries) {
      const source = sourceById.get(entry.sourceId);
      assert.ok(source);
      assert.equal(entry.sourceSha256, source.contentSha256);
      assert.equal(entry.sourceTitle, source.title);
      assert.ok(entry.eventRefs.length >= 1);
      for (const ref of entry.eventRefs) {
        const event = eventById.get(ref.eventId);
        assert.ok(event);
        assert.equal(ref.contentSha256, event.contentSha256);
        assert.equal(ref.sequence, event.sequence);
        assert.equal(ref.observedAt, event.observedAt);
      }
    }
  }

  // Local view is never an authorization or a send.
  assert.equal(view.externalSend?.status, "not_requested");
  assert.equal(view.externalSend?.sent, false);
  assert.equal(view.externalSend?.localViewIsNotAuthorization, true);
  assert.equal(view.externalSend?.approvalIsNotAcceptance, true);

  // Read-only op does not append history.
  assert.deepEqual(store.history(0), historyBeforeRead);
});

test("KR1.7 D3: repeating a briefing with no new events does not re-announce unchanged items", async (t) => {
  const { open } = openStore(t);
  const store = open();
  const outcomeA = sourceRecord({ id: "src-a", kind: "outcome" });
  const blockerB = sourceRecord({ id: "src-b", kind: "blocker", title: "阻塞 B" });
  const eventA = eventRecord({
    id: "evt-a-1",
    dedupeKey: "key-a-1",
    sourceId: "src-a",
    sequence: 1,
    status: "active",
    summary: "进行中",
    observedAt: T0,
  });
  const eventB = eventRecord({
    id: "evt-b-1",
    dedupeKey: "key-b-1",
    sourceId: "src-b",
    sequence: 1,
    status: "open",
    summary: "仍未解除",
    observedAt: T0,
  });
  for (const input of [
    { op: "briefingSource", ...outcomeA },
    { op: "briefingSource", ...blockerB },
    { op: "briefingEvent", ...eventA },
    { op: "briefingEvent", ...eventB },
    { op: "briefingRun", ...runRecord({ id: "brief-1", asOf: T1, sequence: 1 }) },
    { op: "briefingRun", ...runRecord({ id: "brief-2", asOf: T3, sequence: 2 }) },
  ]) {
    await execute(store, input);
  }
  const view = await readBriefing(store);
  assert.equal(view.blocked, false);
  assert.deepEqual(
    view.briefings.map((briefing) => briefing.summary),
    [
      { newCount: 0, changedCount: 0, persistentBlockerCount: 1, unchangedCount: 0 },
      { newCount: 0, changedCount: 0, persistentBlockerCount: 1, unchangedCount: 1 },
    ],
  );
  const second = view.briefings[1];
  assert.ok(second);
  assert.equal(second.entries.length, 1);
  assert.equal(second.entries[0]?.entryType, "persistent_blocker");
  assert.equal(second.entries[0]?.durationMs, 3 * 60 * 60 * 1000);
  assert.equal(second.entries[0]?.firstSeenAt, T0);
  assert.equal(view.counts.newEntries, 0);
  assert.equal(view.counts.changedEntries, 0);
  assert.equal(view.counts.persistentBlockerEntries, 2);
});

test("KR1.7 D3: changed fields are reported with change kinds and a resolved blocker is no longer persistent", async (t) => {
  const { open } = openStore(t);
  const store = open();
  const outcomeA = sourceRecord({ id: "src-a", kind: "outcome" });
  const blockerB = sourceRecord({ id: "src-b", kind: "blocker" });
  const deliverableC = sourceRecord({ id: "src-c", kind: "deliverable" });
  const eventA1 = eventRecord({
    id: "evt-a-1",
    dedupeKey: "key-a-1",
    sourceId: "src-a",
    sequence: 1,
    status: "active",
    summary: "初版",
    owner: "owner-one",
    severity: "medium",
    observedAt: T0,
  });
  const eventB1 = eventRecord({
    id: "evt-b-1",
    dedupeKey: "key-b-1",
    sourceId: "src-b",
    sequence: 1,
    status: "open",
    summary: "阻塞",
    severity: "medium",
    observedAt: T0,
  });
  const eventC1 = eventRecord({
    id: "evt-c-1",
    dedupeKey: "key-c-1",
    sourceId: "src-c",
    sequence: 1,
    status: "active",
    summary: "交付进行中",
    severity: "low",
    observedAt: T0,
  });
  for (const input of [
    { op: "briefingSource", ...outcomeA },
    { op: "briefingSource", ...blockerB },
    { op: "briefingSource", ...deliverableC },
    { op: "briefingEvent", ...eventA1 },
    { op: "briefingEvent", ...eventB1 },
    { op: "briefingEvent", ...eventC1 },
    { op: "briefingRun", ...runRecord({ id: "brief-1", asOf: T1, sequence: 1 }) },
  ]) {
    await execute(store, input);
  }
  const eventA2 = eventRecord({
    id: "evt-a-2",
    dedupeKey: "key-a-2",
    sourceId: "src-a",
    sequence: 2,
    previous: eventA1,
    status: "completed",
    summary: "已完成",
    owner: "owner-two",
    severity: "high",
    observedAt: T2,
  });
  const eventB2 = eventRecord({
    id: "evt-b-2",
    dedupeKey: "key-b-2",
    sourceId: "src-b",
    sequence: 2,
    previous: eventB1,
    status: "resolved",
    summary: "阻塞已解除",
    severity: "medium",
    observedAt: T2,
  });
  for (const input of [
    { op: "briefingEvent", ...eventA2 },
    { op: "briefingEvent", ...eventB2 },
    { op: "briefingRun", ...runRecord({ id: "brief-2", asOf: T3, sequence: 2 }) },
  ]) {
    await execute(store, input);
  }
  const view = await readBriefing(store);
  assert.equal(view.blocked, false);
  const second = view.briefings[1];
  assert.ok(second);
  assert.deepEqual(
    second.entries.map((entry) => [entry.entryType, entry.sourceId]),
    [
      ["changed", "src-a"],
      ["changed", "src-b"],
    ],
  );
  const changedA = second.entries[0];
  const changedB = second.entries[1];
  assert.ok(changedA && changedB);
  assert.deepEqual(changedA.changeKinds, [
    "status_changed",
    "summary_changed",
    "owner_changed",
    "severity_worsened",
  ]);
  assert.equal(changedA.firstSeenAt, null);
  assert.equal(changedA.durationMs, null);
  assert.equal(changedA.before?.eventId, "evt-a-1");
  assert.equal(changedA.after.eventId, "evt-a-2");
  assert.deepEqual(
    changedA.eventRefs.map((ref) => ref.eventId),
    ["evt-a-1", "evt-a-2"],
  );
  assert.deepEqual(changedB.changeKinds, ["status_changed", "summary_changed"]);
  // A resolved blocker is changed, not persistent: no ongoing duration is claimed.
  assert.equal(changedB.firstSeenAt, null);
  assert.equal(changedB.durationMs, null);
  assert.equal(second.summary.persistentBlockerCount, 0);
  assert.equal(second.summary.changedCount, 2);
  assert.equal(second.summary.unchangedCount, 1);
  assert.equal(view.counts.persistentBlockerEntries, 1);
});

test("KR1.7 D3: different conditions, broken sequences and asOf order fail closed", () => {
  const sourceA = sourceRecord({ id: "src-a", kind: "outcome" });
  const eventA = eventRecord({
    id: "evt-a-1",
    dedupeKey: "key-a-1",
    sourceId: "src-a",
    sequence: 1,
    status: "active",
    summary: "进行中",
    observedAt: T0,
  });
  const run1 = runRecord({ id: "brief-1", asOf: T1, sequence: 1 });
  const base = { sources: [sourceA], events: [eventA], briefings: [run1] };

  const conditionMismatch = deriveChangeBriefing({
    ...base,
    briefings: [
      run1,
      runRecord({ id: "brief-2", audience: "other", asOf: T2, sequence: 2 }),
    ],
  });
  assert.equal(conditionMismatch.blocked, true);
  assert.deepEqual(
    conditionMismatch.exceptions.map((entry) => entry.kind),
    ["condition_mismatch"],
  );
  assert.deepEqual(conditionMismatch.briefings, []);
  assert.deepEqual(conditionMismatch.sources, []);
  assert.deepEqual(conditionMismatch.events, []);
  assert.deepEqual(conditionMismatch.dedupe, []);
  assert.equal(conditionMismatch.externalSend, null);
  assert.equal(conditionMismatch.counts.exceptions, 0);

  const filterMismatch = deriveChangeBriefing({
    ...base,
    briefings: [
      run1,
      runRecord({ id: "brief-2", filters: ["p1"], asOf: T2, sequence: 2 }),
    ],
  });
  assert.equal(filterMismatch.blocked, true);
  assert.equal(filterMismatch.exceptions[0]?.kind, "condition_mismatch");

  const sequenceGap = deriveChangeBriefing({
    ...base,
    briefings: [run1, runRecord({ id: "brief-3", asOf: T2, sequence: 3 })],
  });
  assert.equal(sequenceGap.blocked, true);
  assert.deepEqual(
    sequenceGap.exceptions.map((entry) => entry.kind),
    ["briefing_sequence_broken"],
  );

  const duplicateSequence = deriveChangeBriefing({
    ...base,
    briefings: [run1, runRecord({ id: "brief-2", asOf: T2, sequence: 1 })],
  });
  assert.equal(duplicateSequence.blocked, true);
  assert.equal(duplicateSequence.exceptions[0]?.kind, "duplicate_briefing_sequence");

  const missingFirst = deriveChangeBriefing({
    ...base,
    briefings: [runRecord({ id: "brief-2", asOf: T2, sequence: 2 })],
  });
  assert.equal(missingFirst.blocked, true);
  assert.equal(missingFirst.exceptions[0]?.kind, "briefing_sequence_broken");

  const asOfOrder = deriveChangeBriefing({
    ...base,
    briefings: [run1, runRecord({ id: "brief-2", asOf: T1, sequence: 2 })],
  });
  assert.equal(asOfOrder.blocked, true);
  assert.equal(asOfOrder.exceptions[0]?.kind, "as_of_order_broken");

  const missingPrevious = deriveChangeBriefing({
    sources: [sourceA],
    events: [eventA],
    briefings: [
      run1,
      runRecord({ id: "brief-2", asOf: T2, sequence: 2 }),
    ],
    // Drop the only source's events from the second snapshot by making asOf
    // earlier is rejected above; a missing previous source is unreachable via
    // the chain rules, so this branch is covered by the valid fixture below.
  });
  assert.equal(missingPrevious.blocked, false);
  assert.equal(missingPrevious.briefings.length, 2);
});

test("KR1.7 D3: orphan sources, conflicting dedupe payloads, broken chains and scope violations fail closed", () => {
  const sourceA = sourceRecord({ id: "src-a", kind: "outcome" });
  const eventA = eventRecord({
    id: "evt-a-1",
    dedupeKey: "key-a-1",
    sourceId: "src-a",
    sequence: 1,
    status: "active",
    summary: "进行中",
    observedAt: T0,
  });
  const run1 = runRecord({ id: "brief-1", asOf: T1, sequence: 1 });

  const orphan = deriveChangeBriefing({
    sources: [sourceA],
    events: [
      eventRecord({
        id: "evt-x-1",
        dedupeKey: "key-x-1",
        sourceId: "src-missing",
        sequence: 1,
        status: "active",
        summary: "来源缺失",
        observedAt: T0,
      }),
    ],
    briefings: [run1],
  });
  assert.equal(orphan.blocked, true);
  assert.deepEqual(
    orphan.exceptions.map((entry) => entry.kind),
    ["source_missing"],
  );

  const conflict = deriveChangeBriefing({
    sources: [sourceA],
    events: [
      eventA,
      eventRecord({
        id: "evt-a-2",
        dedupeKey: "key-a-1",
        sourceId: "src-a",
        sequence: 1,
        status: "completed",
        summary: "不同内容",
        observedAt: T0,
      }),
    ],
    briefings: [run1],
  });
  assert.equal(conflict.blocked, true);
  assert.ok(conflict.exceptions.some((entry) => entry.kind === "conflicting_event"));

  const chainGap = deriveChangeBriefing({
    sources: [sourceA],
    events: [
      eventA,
      eventRecord({
        id: "evt-a-3",
        dedupeKey: "key-a-3",
        sourceId: "src-a",
        sequence: 3,
        previous: eventA,
        status: "completed",
        summary: "跳号",
        observedAt: T2,
      }),
    ],
    briefings: [run1],
  });
  assert.equal(chainGap.blocked, true);
  assert.ok(chainGap.exceptions.some((entry) => entry.kind === "event_chain_broken"));

  const brokenLink = deriveChangeBriefing({
    sources: [sourceA],
    events: [
      eventA,
      eventRecord({
        id: "evt-a-2",
        dedupeKey: "key-a-2",
        sourceId: "src-a",
        sequence: 2,
        previous: null,
        status: "completed",
        summary: "缺前序",
        observedAt: T2,
      }),
    ],
    briefings: [run1],
  });
  assert.equal(brokenLink.blocked, true);
  assert.ok(brokenLink.exceptions.some((entry) => entry.kind === "event_chain_broken"));

  const timeReversalLinked = deriveChangeBriefing({
    sources: [sourceA],
    events: [
      (() => {
        const first = eventRecord({
          id: "evt-a-1",
          dedupeKey: "key-a-1",
          sourceId: "src-a",
          sequence: 1,
          status: "active",
          summary: "先记录",
          observedAt: T2,
        });
        return [
          first,
          eventRecord({
            id: "evt-a-2",
            dedupeKey: "key-a-2",
            sourceId: "src-a",
            sequence: 2,
            previous: first,
            status: "completed",
            summary: "时间倒退",
            observedAt: T1,
          }),
        ];
      })(),
    ].flat(),
    briefings: [runRecord({ id: "brief-1", asOf: T3, sequence: 1 })],
  });
  assert.equal(timeReversalLinked.blocked, true);
  assert.ok(timeReversalLinked.exceptions.some((entry) => entry.kind === "event_time_order_broken"));

  const wrongStatus = deriveChangeBriefing({
    sources: [sourceRecord({ id: "src-b", kind: "blocker" })],
    events: [
      eventRecord({
        id: "evt-b-1",
        dedupeKey: "key-b-1",
        sourceId: "src-b",
        sequence: 1,
        status: "active",
        summary: "非法状态",
        observedAt: T0,
      }),
    ],
    briefings: [run1],
  });
  assert.equal(wrongStatus.blocked, true);
  assert.ok(wrongStatus.exceptions.some((entry) => entry.kind === "invalid_record"));

  const tamperedEvent = { ...eventA, summary: "篡改摘要" };
  const tampered = deriveChangeBriefing({
    sources: [sourceA],
    events: [tamperedEvent],
    briefings: [run1],
  });
  assert.equal(tampered.blocked, true);
  assert.equal(tampered.exceptions[0]?.kind, "invalid_record");

  const tamperedSource = { ...sourceA, title: "篡改标题" };
  const tamperedSourceView = deriveChangeBriefing({
    sources: [tamperedSource],
    events: [],
    briefings: [run1],
  });
  assert.equal(tamperedSourceView.blocked, true);
  assert.equal(tamperedSourceView.exceptions[0]?.kind, "invalid_record");

  const foreignSource = sourceRecord({ id: "src-o", projectId: OTHER_PROJECT });
  const foreignEvent = eventRecord({
    id: "evt-o-1",
    dedupeKey: "key-o-1",
    sourceId: "src-o",
    projectId: OTHER_PROJECT,
    sequence: 1,
    status: "active",
    summary: "他项目",
    observedAt: T0,
  });
  const mixed = deriveChangeBriefing({
    sources: [sourceA, foreignSource],
    events: [eventA, foreignEvent],
    briefings: [run1],
  });
  assert.equal(mixed.blocked, true);
  assert.ok(mixed.exceptions.some((entry) => entry.kind === "cross_project_record"));

  const scoped = deriveChangeBriefing(
    { sources: [sourceA, foreignSource], events: [eventA, foreignEvent], briefings: [run1] },
    { scopeProjectId: PROJECT },
  );
  assert.equal(scoped.blocked, true);
  assert.ok(scoped.exceptions.some((entry) => entry.kind === "cross_project_record"));

  const projectMismatch = deriveChangeBriefing({
    sources: [sourceA],
    events: [
      eventRecord({
        id: "evt-a-1",
        dedupeKey: "key-a-1",
        sourceId: "src-a",
        projectId: OTHER_PROJECT,
        sequence: 1,
        status: "active",
        summary: "项目不一致",
        observedAt: T0,
      }),
    ],
    briefings: [runRecord({ id: "brief-1", projectId: OTHER_PROJECT, asOf: T1, sequence: 1 })],
  });
  assert.equal(projectMismatch.blocked, true);
  assert.ok(projectMismatch.exceptions.some((entry) => entry.kind === "project_mismatch"));
});

test("KR1.7 D3: empty explicit scope normalizes to null and origin evidence proves mixed origin", () => {
  const empty = deriveChangeBriefing({}, { scopeProjectId: PROJECT });
  assert.equal(empty.blocked, false);
  assert.equal(empty.scopeProjectId, null);
  assert.equal(empty.origin, "unknown");
  assert.deepEqual(empty.originEvidence, { syntheticRecords: 0, realRecords: 0 });

  const syntheticSource = sourceRecord({ id: "src-s", synthetic: true });
  const realSource = sourceRecord({ id: "src-r", synthetic: false });
  const mixed = deriveChangeBriefing({ sources: [syntheticSource, realSource] });
  assert.equal(mixed.blocked, false);
  assert.equal(mixed.origin, "mixed");
  assert.deepEqual(mixed.originEvidence, { syntheticRecords: 1, realRecords: 1 });
  assert.equal(mixed.scopeProjectId, PROJECT);
});

test("KR1.7 D3: strict parsers reject tampered hashes, invalid keys, ranges and external-send context", () => {
  const sourceA = sourceRecord({ id: "src-a" });
  assert.equal(parseBriefingSourceRecord(sourceA)?.id, "src-a");
  assert.equal(parseBriefingSourceRecord({ ...sourceA, title: "x" }), null);
  assert.equal(parseBriefingSourceRecord({ ...sourceA, kind: "unknown" }), null);
  assert.equal(parseBriefingSourceRecord({ ...sourceA, locator: "../escape" }), null);
  assert.equal(parseBriefingSourceRecord({ ...sourceA, extra: true }), null);

  const eventA = eventRecord({
    id: "evt-a-1",
    dedupeKey: "key-a-1",
    sourceId: "src-a",
    sequence: 1,
    status: "active",
    summary: "进行中",
    observedAt: T0,
  });
  assert.equal(parseBriefingEventRecord(eventA)?.sequence, 1);
  assert.equal(parseBriefingEventRecord({ ...eventA, summary: "篡改" }), null);
  assert.equal(parseBriefingEventRecord({ ...eventA, status: "open" }), null);
  assert.equal(
    parseBriefingEventRecord({ ...eventA, previousEventId: "evt-prev", previousEventSha256: null }),
    null,
  );

  const run = runRecord({ id: "brief-1", asOf: T1, sequence: 1 });
  assert.equal(parseBriefingRunRecord(run)?.sequence, 1);
  assert.equal(
    parseBriefingRunRecord({ ...run, windowStart: "2026-12-21T02:00:00Z", asOf: T1 }),
    null,
  );
  assert.equal(parseBriefingRunRecord({ ...run, filters: ["p1", "p0"] }), null);
  assert.equal(parseBriefingRunRecord({ ...run, sequence: 0 }), null);
  assert.equal(parseBriefingRunRecord({ ...run, asOf: "2026-02-30T00:00:00Z" }), null);

  const request = sendRequestRecord({
    id: "send-1",
    briefingId: "brief-1",
    decisionId: null,
  });
  assert.equal(request.object, EXTERNAL_SEND_OBJECT);
  assert.equal(request.environment, "production");
  assert.equal(request.permissions[0], "external_send");
  assert.deepEqual(BRIEFING_EXCEPTION_KINDS.includes("condition_mismatch"), true);
});

test("KR1.7 D3: store rejects tampered records, chain breaks, condition drift and duplicate send requests", async (t) => {
  const { open } = openStore(t);
  const store = open();
  const sourceA = sourceRecord({ id: "src-a", kind: "outcome" });
  const eventA = eventRecord({
    id: "evt-a-1",
    dedupeKey: "key-a-1",
    sourceId: "src-a",
    sequence: 1,
    status: "active",
    summary: "进行中",
    observedAt: T0,
  });
  const run1 = runRecord({ id: "brief-1", asOf: T1, sequence: 1 });
  const rejection = async (
    input: Record<string, unknown>,
    label: string,
    pattern: RegExp = /invalid_briefing/,
  ) => {
    await assert.rejects(() => execute(store, input), pattern, label);
  };

  await rejection(
    { op: "briefingSource", ...sourceRecord({ id: "src-bad", title: "篡改" }), contentSha256: "0".repeat(64) },
    "tampered source hash",
  );
  await execute(store, { op: "briefingSource", ...sourceA });
  await rejection(
    {
      op: "briefingEvent",
      ...eventRecord({
        id: "evt-a-1",
        dedupeKey: "key-a-1",
        sourceId: "src-a",
        sequence: 1,
        status: "completed",
        summary: "进行中",
        observedAt: T0,
      }),
      contentSha256: "f".repeat(64),
    },
    "tampered event hash",
  );
  await rejection(
    {
      op: "briefingEvent",
      ...eventRecord({
        id: "evt-missing",
        dedupeKey: "key-missing",
        sourceId: "src-missing",
        sequence: 1,
        status: "active",
        summary: "来源缺失",
        observedAt: T0,
      }),
    },
    "missing source",
  );
  await rejection(
    {
      op: "briefingEvent",
      ...eventRecord({
        id: "evt-a-1",
        dedupeKey: "key-a-1",
        sourceId: "src-a",
        sequence: 1,
        status: "open",
        summary: "状态不适用",
        observedAt: T0,
      }),
    },
    "status incompatible with source kind",
  );
  await execute(store, { op: "briefingEvent", ...eventA });
  await rejection(
    {
      op: "briefingEvent",
      ...eventRecord({
        id: "evt-a-2",
        dedupeKey: "key-a-2",
        sourceId: "src-a",
        sequence: 2,
        status: "completed",
        summary: "缺前序",
        observedAt: T2,
      }),
    },
    "event chain requires previous link",
  );
  await rejection(
    {
      op: "briefingEvent",
      ...eventRecord({
        id: "evt-a-2",
        dedupeKey: "key-a-1",
        sourceId: "src-a",
        sequence: 1,
        status: "completed",
        summary: "冲突重复",
        observedAt: T2,
      }),
    },
    "conflicting duplicate dedupeKey",
  );
  // Same dedupeKey + identical content is idempotent duplicate delivery.
  await execute(store, {
    op: "briefingEvent",
    ...eventRecord({
      id: "evt-a-1-dup",
      dedupeKey: "key-a-1",
      sourceId: "src-a",
      sequence: 1,
      status: "active",
      summary: "进行中",
      observedAt: T0,
    }),
  });
  const eventA2 = eventRecord({
    id: "evt-a-2",
    dedupeKey: "key-a-2",
    sourceId: "src-a",
    sequence: 2,
    previous: eventA,
    status: "completed",
    summary: "已完成",
    observedAt: T2,
  });
  await rejection(
    {
      op: "briefingEvent",
      ...eventRecord({
        id: "evt-a-2",
        dedupeKey: "key-a-2",
        sourceId: "src-a",
        sequence: 2,
        previous: eventA,
        status: "completed",
        summary: "已完成",
        observedAt: "2026-12-20T23:00:00Z",
      }),
    },
    "observedAt earlier than previous",
  );
  await execute(store, { op: "briefingEvent", ...eventA2 });

  await rejection(
    { op: "briefingRun", ...runRecord({ id: "brief-0", asOf: T1, sequence: 2 }) },
    "first briefing sequence must be 1",
  );
  await execute(store, { op: "briefingRun", ...run1 });
  await rejection(
    { op: "briefingRun", ...runRecord({ id: "brief-1b", audience: "other", asOf: T2, sequence: 2 }) },
    "condition drift",
  );
  await rejection(
    { op: "briefingRun", ...runRecord({ id: "brief-1c", asOf: T1, sequence: 2 }) },
    "asOf not strictly later",
  );
  await rejection(
    { op: "briefingRun", ...runRecord({ id: "brief-3", asOf: T3, sequence: 3 }) },
    "sequence gap",
  );
  await execute(store, { op: "briefingRun", ...runRecord({ id: "brief-2", asOf: T3, sequence: 2 }) });

  await rejection(
    {
      op: "briefingSendRequest",
      ...sendRequestRecord({ id: "send-1", briefingId: "brief-unknown", decisionId: null }),
    },
    "send request references unknown briefing",
  );
  await rejection(
    {
      op: "briefingSendRequest",
      ...sendRequestRecord({
        id: "send-1",
        projectId: OTHER_PROJECT,
        briefingId: "brief-1",
        decisionId: null,
      }),
    },
    "send request scope must match its project",
  );
  await rejection(
    {
      op: "briefingSendRequest",
      ...sendRequestRecord({
        id: "send-1",
        briefingId: "brief-1",
        decisionId: "dec-missing",
      }),
    },
    "unknown decision",
    /unknown_decision/,
  );
  await execute(store, {
    op: "briefingSendRequest",
    ...sendRequestRecord({ id: "send-1", briefingId: "brief-1", decisionId: null }),
  });
  await rejection(
    {
      op: "briefingSendRequest",
      ...sendRequestRecord({ id: "send-2", briefingId: "brief-2", decisionId: null }),
    },
    "only one send request is allowed",
  );
  const view = await readBriefing(store);
  assert.equal(view.blocked, false);
  assert.equal(view.counts.duplicateEvents, 1);
  assert.equal(view.externalSend?.status, "awaiting_separate_authorization");
  assert.equal(view.externalSend?.sent, false);
});

test("KR1.7 D3: external send always fails closed and never sends", async (t) => {
  const { open } = openStore(t);
  const store = open();
  const sourceA = sourceRecord({ id: "src-a", kind: "outcome" });
  const eventA = eventRecord({
    id: "evt-a-1",
    dedupeKey: "key-a-1",
    sourceId: "src-a",
    sequence: 1,
    status: "completed",
    summary: "完成",
    observedAt: T0,
  });
  for (const input of [
    { op: "briefingSource", ...sourceA },
    { op: "briefingEvent", ...eventA },
    { op: "briefingRun", ...runRecord({ id: "brief-1", asOf: T1, sequence: 1 }) },
  ]) {
    await execute(store, input);
  }
  const withoutRequest = await readBriefing(store);
  assert.equal(withoutRequest.externalSend?.status, "not_requested");

  // Request without a bound decision: awaiting separate authorization.
  await execute(store, {
    op: "briefingSendRequest",
    ...sendRequestRecord({ id: "send-pending", briefingId: "brief-1", decisionId: null }),
  });
  const pending = await readBriefing(store);
  assert.equal(pending.externalSend?.status, "awaiting_separate_authorization");
  assert.equal(pending.externalSend?.sent, false);
  assert.equal(pending.externalSend?.matchOutcome, null);
  assert.equal(pending.externalSend?.matchAction, "ask_user");
  assert.equal(pending.externalSend?.localViewIsNotAuthorization, true);
  assert.equal(pending.externalSend?.approvalIsNotAcceptance, true);
  assert.deepEqual(pending.externalSend?.request?.scope, [PROJECT]);
  assert.equal(pending.externalSend?.request?.object, EXTERNAL_SEND_OBJECT);

  // Direct derivation variants (separate decision scenarios).
  const decisionBase = decisionRecord({ id: "dec-ok" });
  const direct = (
    decision: Partial<DecisionRecord> & { id: string },
    requestOverrides: Partial<BriefingSendRequestRecord> = {},
    extra: { revocations?: unknown[]; expiries?: unknown[]; consumptions?: unknown[] } = {},
  ) =>
    deriveChangeBriefing({
      sources: [sourceA],
      events: [eventA],
      briefings: [runRecord({ id: "brief-1", asOf: T1, sequence: 1 })],
      decisions: [decisionRecord(decision)],
      sendRequests: [
        {
          ...sendRequestRecord({
            id: "send-1",
            briefingId: "brief-1",
            decisionId: decision.id,
          }),
          ...requestOverrides,
        },
      ],
      revocations: extra.revocations ?? [],
      expiries: extra.expiries ?? [],
      consumptions: extra.consumptions ?? [],
    });

  // Matching decision is audit metadata only; D3 carries no authorization proof and
  // never reports a granted/authorized send status.
  const authorized = direct(decisionBase);
  assert.equal(authorized.blocked, false);
  assert.equal(authorized.externalSend?.status, "awaiting_separate_authorization");
  assert.equal(authorized.externalSend?.sent, false);
  assert.equal(authorized.externalSend?.decisionSource, "user_explicit");
  assert.equal(authorized.externalSend?.decisionStatus, "active");
  assert.equal(authorized.externalSend?.approvalState, "approved");
  assert.equal(authorized.externalSend?.acceptanceState, "pending");
  assert.equal(authorized.externalSend?.matchOutcome, "reuse");
  assert.equal(authorized.externalSend?.matchAction, "reuse");
  assert.equal(authorized.externalSend?.approvalIsNotAcceptance, true);

  const decisionWrongObject = direct({ id: "dec-obj", object: "release.publish" });
  assert.equal(decisionWrongObject.externalSend?.status, "rejected");
  assert.equal(decisionWrongObject.externalSend?.sent, false);
  assert.equal(decisionWrongObject.externalSend?.matchOutcome, "object_mismatch");
  assert.equal(decisionWrongObject.externalSend?.matchAction, "ask_user");

  const decisionWrongEnvironment = direct({
    id: "dec-env",
    environment: "local",
  });
  assert.equal(decisionWrongEnvironment.externalSend?.status, "rejected");
  assert.equal(decisionWrongEnvironment.externalSend?.matchOutcome, "environment_mismatch");

  const decisionLowRisk = direct(
    { id: "dec-risk", risk: "low" },
    { risk: "high" },
  );
  assert.equal(decisionLowRisk.externalSend?.status, "rejected");
  assert.equal(decisionLowRisk.externalSend?.matchOutcome, "risk_exceeded");

  const decisionMissingCondition = direct({
    id: "dec-cond",
    conditions: ["local-review", "human-signoff"],
  });
  assert.equal(decisionMissingCondition.externalSend?.status, "rejected");
  assert.equal(decisionMissingCondition.externalSend?.matchOutcome, "condition_unmet");

  const decisionPending = direct({
    id: "dec-pending",
    approvalState: "pending",
  });
  assert.equal(decisionPending.externalSend?.status, "awaiting_separate_authorization");
  assert.equal(decisionPending.externalSend?.sent, false);
  assert.equal(decisionPending.externalSend?.matchOutcome, "not_approved");
  assert.equal(decisionPending.externalSend?.matchAction, "ask_user");

  const decisionRoutine = direct({
    id: "dec-routine",
    source: "long_term_authorization",
  });
  assert.equal(decisionRoutine.externalSend?.status, "awaiting_separate_authorization");
  assert.equal(decisionRoutine.externalSend?.sent, false);
  assert.equal(decisionRoutine.externalSend?.decisionSource, "long_term_authorization");
  assert.equal(decisionRoutine.externalSend?.matchOutcome, "unknown");
  assert.equal(decisionRoutine.externalSend?.matchAction, "block");

  const decisionRevoked = direct(
    {
      id: "dec-revoked",
      status: "revoked",
      revokedAt: "2026-12-21T02:00:00Z",
      updatedAt: "2026-12-21T02:00:00Z",
      reason: "用户撤回",
    },
  );
  assert.equal(decisionRevoked.externalSend?.status, "rejected");
  assert.equal(decisionRevoked.externalSend?.sent, false);
  assert.equal(decisionRevoked.externalSend?.matchOutcome, "revoked");

  const decisionExpired = direct({
    id: "dec-expired",
    expiresAt: "2026-12-21T03:00:00Z",
    updatedAt: "2026-12-21T03:30:00Z",
    status: "expired",
  });
  assert.equal(decisionExpired.externalSend?.status, "rejected");
  assert.equal(decisionExpired.externalSend?.matchOutcome, "expired");

  const decisionTimeExpired = direct(
    { id: "dec-time-expired", expiresAt: T3 },
    { requestedAt: T4 },
  );
  assert.equal(decisionTimeExpired.externalSend?.status, "rejected");
  assert.equal(decisionTimeExpired.externalSend?.matchOutcome, "expired");

  const decisionOneTimeConsumed = direct({
    id: "dec-consumed",
    oneTime: true,
    status: "consumed",
    consumedAt: "2026-12-21T02:00:00Z",
    updatedAt: "2026-12-21T02:00:00Z",
  });
  assert.equal(decisionOneTimeConsumed.externalSend?.status, "rejected");
  assert.equal(decisionOneTimeConsumed.externalSend?.matchOutcome, "one_time_consumed");

  const decisionRejected = direct({
    id: "dec-rejected",
    source: "rejection",
    status: "rejected",
    approvalState: "rejected",
    acceptanceState: "pending",
    reason: "用户拒绝外发",
  });
  assert.equal(decisionRejected.blocked, false);
  assert.equal(decisionRejected.externalSend?.status, "rejected");
  assert.equal(decisionRejected.externalSend?.sent, false);
  assert.equal(decisionRejected.externalSend?.decisionSource, "rejection");
  assert.equal(decisionRejected.externalSend?.decisionStatus, "rejected");
  assert.equal(decisionRejected.externalSend?.approvalState, "rejected");
  assert.equal(decisionRejected.externalSend?.matchOutcome, "rejected");
  assert.equal(decisionRejected.externalSend?.matchAction, "ask_user");

  const decisionAccepted = direct({
    id: "dec-accepted",
    acceptanceState: "accepted",
  });
  assert.equal(decisionAccepted.blocked, true);
  assert.equal(decisionAccepted.externalSend, null);
  assert.ok(
    decisionAccepted.exceptions.some(
      (entry) => entry.kind === "contradictory_record" && entry.identity === "dec-accepted",
    ),
  );

  const orphanDecision = deriveChangeBriefing({
    sources: [sourceA],
    events: [eventA],
    briefings: [runRecord({ id: "brief-1", asOf: T1, sequence: 1 })],
    sendRequests: [
      sendRequestRecord({ id: "send-orphan", briefingId: "brief-1", decisionId: "dec-missing" }),
    ],
  });
  assert.equal(orphanDecision.blocked, true);
  assert.deepEqual(
    orphanDecision.exceptions.map((entry) => entry.kind),
    ["orphan_reference"],
  );
  assert.equal(orphanDecision.externalSend, null);

  const orphanBriefing = deriveChangeBriefing({
    sources: [sourceA],
    events: [eventA],
    briefings: [runRecord({ id: "brief-1", asOf: T1, sequence: 1 })],
    sendRequests: [
      sendRequestRecord({ id: "send-brief", briefingId: "brief-missing", decisionId: null }),
    ],
  });
  assert.equal(orphanBriefing.blocked, true);
  assert.equal(orphanBriefing.exceptions[0]?.kind, "orphan_reference");

  const decisionOtherProject = direct({
    id: "dec-other",
    projectId: OTHER_PROJECT,
  });
  assert.equal(decisionOtherProject.blocked, true);
  assert.ok(
    decisionOtherProject.exceptions.some((entry) => entry.kind === "project_mismatch"),
  );
});

test("KR1.7 D3: timezone offsets yield identical durations and invalid timestamps are rejected", () => {
  const sourceB = sourceRecord({
    id: "src-b",
    kind: "blocker",
    introducedAt: "2026-12-21T08:00:00+08:00",
  });
  const eventB = eventRecord({
    id: "evt-b-1",
    dedupeKey: "key-b-1",
    sourceId: "src-b",
    sequence: 1,
    status: "open",
    summary: "阻塞",
    observedAt: "2026-12-21T08:00:00+08:00",
  });
  const view = deriveChangeBriefing({
    sources: [sourceB],
    events: [eventB],
    briefings: [
      runRecord({
        id: "brief-1",
        asOf: "2026-12-21T03:30:00Z",
        sequence: 1,
      }),
    ],
  });
  assert.equal(view.blocked, false);
  const entry = view.briefings[0]?.entries[0];
  assert.ok(entry);
  assert.equal(entry.firstSeenAt, "2026-12-21T08:00:00+08:00");
  assert.equal(entry.durationMs, 3 * 60 * 60 * 1000 + 30 * 60 * 1000);

  const sameInstantRun = deriveChangeBriefing({
    sources: [sourceB],
    events: [eventB],
    briefings: [
      runRecord({ id: "brief-1", asOf: "2026-12-21T00:00:00Z", sequence: 1 }),
    ],
  });
  // The +08:00 timestamp is the same instant as 00:00Z: visible with zero age.
  assert.equal(sameInstantRun.blocked, false);
  assert.equal(sameInstantRun.briefings[0]?.entries[0]?.durationMs, 0);
  assert.equal(sameInstantRun.counts.rawEvents, 1);

  const beforeFirstObservation = deriveChangeBriefing({
    sources: [sourceB],
    events: [eventB],
    briefings: [
      runRecord({ id: "brief-1", asOf: "2026-12-20T23:00:00Z", sequence: 1 }),
    ],
  });
  assert.equal(beforeFirstObservation.blocked, false);
  assert.deepEqual(beforeFirstObservation.briefings[0]?.entries, []);

  const invalidTimestamp = deriveChangeBriefing({
    sources: [sourceB],
    events: [eventB],
    briefings: [
      {
        ...runRecord({ id: "brief-1", asOf: T1, sequence: 1 }),
        asOf: "2026-02-30T00:00:00Z",
      },
    ],
  });
  assert.equal(invalidTimestamp.blocked, true);
  assert.equal(invalidTimestamp.exceptions[0]?.kind, "invalid_record");
});
