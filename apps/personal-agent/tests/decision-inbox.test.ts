import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { execute } from "../src/commands.ts";
import {
  DECISION_INBOX_SCHEMA,
  deriveDecisionInbox,
  evaluateDecisionMatch,
  parseStrictTimestampMillis,
  type DecisionRecord,
  type DecisionRequestContext,
  type DecisionRequestRecord,
  type DecisionView,
  type InboxItemRecord,
} from "../src/decision-inbox.ts";
import { Store } from "../src/store.ts";

const PROJECT = "project-hq";
const T0 = "2026-12-21T00:00:00Z";

function decision(init: Partial<DecisionRecord> & { id: string }): DecisionRecord {
  return {
    projectId: PROJECT,
    source: "user_explicit",
    sourceKey: `src-${init.id}`,
    object: "release.publish",
    purpose: "release",
    scope: ["project-hq"],
    environment: "local",
    permissions: ["publish"],
    risk: "medium",
    expiresAt: null,
    conditions: [],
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

function requestContext(
  init: Partial<DecisionRequestContext> = {},
): DecisionRequestContext {
  return {
    object: "release.publish",
    purpose: "release",
    scope: ["project-hq"],
    environment: "local",
    permissions: ["publish"],
    risk: "medium",
    conditionsSatisfied: [],
    requestedAt: "2026-12-21T02:00:00Z",
    ...init,
  };
}

function requestRecord(
  init: Partial<DecisionRequestRecord> & { id: string; decisionId: string },
): DecisionRequestRecord {
  const { id, decisionId, ...rest } = init;
  return {
    id,
    projectId: PROJECT,
    decisionId,
    ...requestContext(rest),
    synthetic: true,
    ...rest,
  };
}

function inboxItem(
  init: Partial<InboxItemRecord> & { id: string },
): InboxItemRecord {
  return {
    projectId: PROJECT,
    source: "orca",
    kind: "approval_request",
    title: `待决定 ${init.id}`,
    owner: "owner-synthetic",
    object: "release.publish",
    purpose: "release",
    scope: ["project-hq"],
    expiresAt: "2026-12-22T00:00:00Z",
    conditions: ["manual-confirm"],
    blocking: true,
    priority: "high",
    locator: `synthetic://inbox/${init.id}`,
    basis: "合成依据：仅本地收件箱记录",
    decisionId: null,
    reachability: "reachable",
    recordedAt: "2026-12-21T01:00:00Z",
    changedAt: "2026-12-21T01:30:00Z",
    synthetic: true,
    ...init,
  };
}

function revocation(init: {
  id: string;
  decisionId: string;
  revokedAt?: string;
  reason?: string;
  synthetic?: boolean;
}) {
  return {
    revokedAt: "2026-12-21T01:40:00Z",
    reason: "用户撤回（合成）",
    synthetic: true,
    ...init,
  };
}

function consumption(init: {
  id: string;
  decisionId: string;
  consumedAt?: string;
  synthetic?: boolean;
}) {
  return {
    consumedAt: "2026-12-21T01:40:00Z",
    synthetic: true,
    ...init,
  };
}

function expiry(init: {
  id: string;
  decisionId: string;
  expiredAt?: string;
  synthetic?: boolean;
}) {
  return {
    expiredAt: "2026-12-21T01:40:00Z",
    synthetic: true,
    ...init,
  };
}

function openStore(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pa-decision-inbox-"));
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

test("KR1.7: strict timestamp parser rejects invalid calendar dates and out-of-range offsets", () => {
  assert.equal(parseStrictTimestampMillis("2026-12-21T00:00:00Z"), Date.UTC(2026, 11, 21));
  assert.equal(
    parseStrictTimestampMillis("2024-02-29T12:30:45.123+08:00"),
    Date.UTC(2024, 1, 29, 4, 30, 45, 123),
  );
  assert.equal(parseStrictTimestampMillis("2026-02-30T00:00:00Z"), null);
  assert.equal(parseStrictTimestampMillis("2026-02-29T00:00:00Z"), null);
  assert.equal(parseStrictTimestampMillis("2026-04-31T00:00:00Z"), null);
  assert.equal(parseStrictTimestampMillis("2026-12-21T24:00:00Z"), null);
  assert.equal(parseStrictTimestampMillis("2026-12-21T00:60:00Z"), null);
  assert.equal(parseStrictTimestampMillis("2026-12-21T00:00:00+24:00"), null);
  assert.equal(parseStrictTimestampMillis("2026-12-21T00:00:00+08:60"), null);
  assert.equal(parseStrictTimestampMillis("2026-12-21T00:00:00+14:00"), Date.UTC(2026, 11, 20, 10));
  assert.equal(parseStrictTimestampMillis("2026-12-21 00:00:00Z"), null);
  assert.equal(parseStrictTimestampMillis("2026-12-21T00:00:00.1234Z"), null);
});

test("KR1.7 D1: inbox aggregates multiple sources, separates user decisions from routine items, and fails closed", () => {
  const activeDecision = decision({ id: "dec-active" });
  const revokedDecision = decision({
    id: "dec-revoked",
    status: "revoked",
    revokedAt: "2026-12-21T01:30:00Z",
    updatedAt: "2026-12-21T01:30:00Z",
    reason: "用户撤回",
  });
  const expiredDecision = decision({
    id: "dec-expired",
    createdAt: "2026-12-20T00:00:00Z",
    expiresAt: "2026-12-20T12:00:00Z",
    updatedAt: "2026-12-20T13:00:00Z",
    status: "expired",
  });
  const rejectedDecision = decision({
    id: "dec-rejected",
    source: "rejection",
    status: "rejected",
    approvalState: "rejected",
    acceptanceState: "pending",
    reason: "用户拒绝",
  });
  const otherProjectItem = inboxItem({
    id: "item-other-project",
    projectId: "project-other",
  });
  const items: InboxItemRecord[] = [
    inboxItem({
      id: "item-orca-confirm",
      source: "orca",
      kind: "confirmation_request",
      priority: "medium",
      blocking: false,
      decisionId: "dec-active",
    }),
    inboxItem({
      id: "item-orca-approval",
      source: "orca",
      kind: "approval_request",
      priority: "high",
      blocking: true,
      decisionId: "dec-active",
      basis: "需要本人裁决：是否发布（合成）",
    }),
    inboxItem({
      id: "item-pa-blocker",
      source: "personal_agent",
      kind: "blocker",
      priority: "low",
      blocking: true,
      locator: "synthetic://pa/blocker/1",
    }),
    inboxItem({
      id: "item-sf-routine",
      source: "software_factory",
      kind: "routine_request",
      priority: "high",
      blocking: true,
      locator: "synthetic://sf/routine/1",
      basis: "常规重试，可由执行体自行处理",
    }),
    inboxItem({
      id: "item-unreachable",
      source: "personal_agent",
      kind: "blocker",
      reachability: "unreachable",
      blocking: false,
      decisionId: "dec-active",
    }),
    inboxItem({
      id: "item-missing",
      source: "orca",
      kind: "confirmation_request",
      reachability: "missing",
      blocking: false,
    }),
    inboxItem({
      id: "item-unknown",
      source: "orca",
      kind: "approval_request",
      reachability: "unknown",
      blocking: false,
    }),
    inboxItem({ id: "item-orphan", decisionId: "dec-missing" }),
    inboxItem({ id: "item-revoked-link", decisionId: "dec-revoked" }),
    inboxItem({ id: "item-expired-link", decisionId: "dec-expired" }),
    inboxItem({ id: "item-rejected-link", decisionId: "dec-rejected" }),
    inboxItem({ id: "item-bad-locator", locator: "javascript:alert(1)" }),
    inboxItem({ id: "item-duplicate", kind: "confirmation_request" }),
    inboxItem({ id: "item-duplicate", kind: "confirmation_request" }),
  ];

  const view = deriveDecisionInbox(
    {
      decisions: [
        activeDecision,
        revokedDecision,
        expiredDecision,
        rejectedDecision,
      ],
      inboxItems: [otherProjectItem, ...items],
    },
    { scopeProjectId: PROJECT },
  );

  assert.equal(view.schema, DECISION_INBOX_SCHEMA);
  assert.equal(view.origin, "synthetic");
  assert.equal(view.scopeProjectId, PROJECT);

  const byId = new Map(view.items.map((entry) => [entry.id, entry]));
  assert.equal(byId.has("item-other-project"), false);
  assert.equal(byId.has("item-bad-locator"), false);
  assert.ok(byId.has("item-orca-approval"));

  const approval = byId.get("item-orca-approval");
  assert.ok(approval);
  assert.equal(approval.source, "orca");
  assert.equal(approval.bucket, "must_user_decide");
  assert.equal(approval.owner, "owner-synthetic");
  assert.equal(approval.object, "release.publish");
  assert.deepEqual(approval.scope, ["project-hq"]);
  assert.equal(approval.purpose, "release");
  assert.equal(approval.expiresAt, "2026-12-22T00:00:00Z");
  assert.deepEqual(approval.conditions, ["manual-confirm"]);
  assert.equal(approval.blocking, true);
  assert.equal(approval.blocked, true);
  assert.equal(approval.priority, "high");
  assert.equal(approval.locator, "synthetic://inbox/item-orca-approval");
  assert.equal(approval.basis, "需要本人裁决：是否发布（合成）");
  assert.equal(approval.state, "pending");
  assert.equal(approval.decisionId, "dec-active");
  assert.equal(approval.decisionStatus, "active");

  const confirm = byId.get("item-orca-confirm");
  assert.ok(confirm);
  assert.equal(confirm.bucket, "await_user_confirmation");
  assert.equal(confirm.blocking, false);
  assert.equal(confirm.blocked, false);

  const routine = byId.get("item-sf-routine");
  assert.ok(routine);
  assert.equal(routine.bucket, "autonomous");
  assert.equal(routine.source, "software_factory");
  assert.equal(routine.blocked, true);

  for (const [id, state] of [
    ["item-unreachable", "unreachable"],
    ["item-missing", "missing"],
    ["item-unknown", "unknown"],
  ] as const) {
    const entry = byId.get(id);
    assert.ok(entry, id);
    assert.equal(entry.state, state);
    assert.equal(entry.blocked, true);
  }

  const orphan = byId.get("item-orphan");
  assert.ok(orphan);
  assert.equal(orphan.decisionId, "dec-missing");
  assert.equal(orphan.decisionStatus, "unknown");
  assert.equal(orphan.blocked, true);
  assert.equal(byId.get("item-revoked-link")?.decisionStatus, "revoked");
  assert.equal(byId.get("item-revoked-link")?.blocked, true);
  assert.equal(byId.get("item-expired-link")?.decisionStatus, "expired");
  assert.equal(byId.get("item-expired-link")?.blocked, true);
  assert.equal(byId.get("item-rejected-link")?.decisionStatus, "rejected");
  assert.equal(byId.get("item-rejected-link")?.blocked, true);

  // Sorting: user buckets before autonomous, blocked first, then priority, then id.
  assert.deepEqual(
    view.items.slice(0, 5).map((entry) => entry.id),
    [
      "item-expired-link",
      "item-orca-approval",
      "item-orphan",
      "item-rejected-link",
      "item-revoked-link",
    ],
  );
  assert.equal(view.items.at(-1)?.id, "item-sf-routine");

  // Routine items are routed to the autonomous bucket and never mixed into the user buckets.
  const userFacing = view.items.filter((entry) => entry.bucket !== "autonomous");
  assert.equal(userFacing.some((entry) => entry.id === "item-sf-routine"), false);

  assert.equal(view.counts.items, 12);
  assert.equal(view.counts.mustUserDecide, 8);
  assert.equal(view.counts.awaitUserConfirmation, 3);
  assert.equal(view.counts.autonomous, 1);
  assert.equal(view.counts.blocking, 8);
  assert.equal(view.counts.blocked, 11);
  assert.equal(view.counts.pending, 9);
  assert.equal(view.counts.unknown, 1);
  assert.equal(view.counts.missing, 1);
  assert.equal(view.counts.unreachable, 1);
  assert.equal(view.counts.high, 10);
  assert.equal(view.counts.medium, 1);
  assert.equal(view.counts.low, 1);
  assert.equal(view.counts.decisions, 4);

  const exceptionKinds = view.exceptions.map((entry) => entry.kind);
  assert.ok(exceptionKinds.includes("cross_project_record"));
  assert.ok(exceptionKinds.includes("invalid_record"));
  assert.ok(exceptionKinds.includes("duplicate_id"));
  assert.ok(exceptionKinds.includes("orphan_reference"));
  const orphanException = view.exceptions.find((entry) => entry.kind === "orphan_reference");
  assert.equal(orphanException?.identity, "item-orphan");

  // Empty input is an explicit empty state rather than a fake green result.
  const empty = deriveDecisionInbox({});
  assert.equal(empty.schema, DECISION_INBOX_SCHEMA);
  assert.equal(empty.origin, "unknown");
  assert.deepEqual(empty.items, []);
  assert.deepEqual(empty.decisions, []);
  assert.deepEqual(empty.matches, []);
  assert.deepEqual(empty.exceptions, []);
  assert.equal(empty.counts.items, 0);
  assert.equal(empty.counts.decisions, 0);
  assert.equal(empty.counts.matches, 0);
});

test("KR1.7 D2: decision records fail closed on contradictions, bad calendars, duplicates and cross-project records", () => {
  const valid = decision({ id: "dec-valid" });
  const duplicateSource = decision({ id: "dec-duplicate", sourceKey: valid.sourceKey });
  const duplicateId = decision({ id: "dec-valid" });
  const crossProject = decision({ id: "dec-cross", projectId: "project-other" });
  const invalidRecords: unknown[] = [
    decision({ id: "bad-active-revoked", revokedAt: "2026-12-21T01:10:00Z" }),
    decision({
      id: "bad-active-expired",
      expiresAt: "2026-12-21T01:00:00Z",
      updatedAt: "2026-12-21T01:00:00Z",
    }),
    decision({ id: "bad-expired-no-expiry", status: "expired" }),
    decision({ id: "bad-rejected-source", status: "rejected", approvalState: "rejected", reason: "x" }),
    decision({
      id: "bad-acceptance-without-approval",
      approvalState: "pending",
      acceptanceState: "accepted",
    }),
    decision({
      id: "bad-accepted-rejected",
      approvalState: "rejected",
      acceptanceState: "accepted",
    }),
    decision({
      id: "bad-consumed-not-one-time",
      status: "consumed",
      consumedAt: "2026-12-21T01:10:00Z",
      updatedAt: "2026-12-21T01:10:00Z",
    }),
    decision({
      id: "bad-revoked-no-reason",
      status: "revoked",
      revokedAt: "2026-12-21T01:10:00Z",
      updatedAt: "2026-12-21T01:10:00Z",
    }),
    decision({ id: "bad-revoked-no-time", status: "revoked", reason: "x" }),
    decision({ id: "bad-order", updatedAt: "2026-12-21T00:30:00Z" }),
    decision({ id: "bad-calendar", createdAt: "2026-02-30T00:00:00Z", updatedAt: "2026-02-30T00:00:00Z" }),
    decision({ id: "bad-offset", createdAt: "2026-12-21T01:00:00+25:00", updatedAt: "2026-12-21T01:00:00Z" }),
    decision({ id: "bad-scope", scope: [] }),
    decision({ id: "bad-permissions", permissions: [] }),
    decision({ id: "bad-conditions", conditions: ["c1", "c1"] }),
    decision({ id: "bad-source", source: "admin" as unknown as DecisionRecord["source"] }),
    decision({ id: "bad-unknown-field", extra: true } as unknown as DecisionRecord),
  ];

  const view = deriveDecisionInbox(
    {
      decisions: [valid, duplicateSource, duplicateId, crossProject, ...invalidRecords],
      inboxItems: [
        inboxItem({ id: "item-valid", decisionId: "dec-valid" }),
      ],
    },
    { scopeProjectId: PROJECT },
  );

  assert.deepEqual(
    view.decisions.map((entry) => entry.id),
    ["dec-valid"],
  );
  const issues = view.exceptions.map((entry) => entry.kind);
  assert.ok(issues.includes("cross_project_record"));
  assert.ok(issues.includes("duplicate_id"));
  assert.ok(issues.includes("duplicate_decision"));
  assert.equal(issues.filter((kind) => kind === "invalid_record").length, invalidRecords.length);

  const mismatchView = deriveDecisionInbox(
    {
      decisions: [valid],
      inboxItems: [
        inboxItem({ id: "item-mismatch", projectId: "project-other", decisionId: "dec-valid" }),
      ],
    },
    { scopeProjectId: null },
  );
  const mismatch = mismatchView.exceptions.find((entry) => entry.kind === "project_mismatch");
  assert.equal(mismatch?.identity, "item-mismatch");
  const mismatchItem = mismatchView.items.find((entry) => entry.id === "item-mismatch");
  assert.equal(mismatchItem?.decisionStatus, "unknown");
  assert.equal(mismatchItem?.blocked, true);

  // origin reflects record flags deterministically.
  assert.equal(view.origin, "synthetic");
  const mixed = deriveDecisionInbox({
    decisions: [
      decision({ id: "dec-s" }),
      decision({ id: "dec-r", synthetic: false, sourceKey: "src-real" }),
    ],
  });
  assert.equal(mixed.origin, "mixed");
  const real = deriveDecisionInbox({
    decisions: [decision({ id: "dec-real", synthetic: false })],
  });
  assert.equal(real.origin, "real");
});

test("KR1.7 D2: hit matrix reuses only exact authorization and never expands scope, permission, risk or history", () => {
  const approved = decision({
    id: "dec-approved",
    scope: ["project-hq", "local"],
    permissions: ["publish", "read"],
    risk: "high",
    conditions: ["condition-a"],
  }) as DecisionView;
  const base: DecisionView = { ...approved, blocked: false };

  assert.deepEqual(evaluateDecisionMatch(base, requestContext({ conditionsSatisfied: ["condition-a"] })), {
    outcome: "reuse",
    reusable: true,
    action: "reuse",
    reason: "命中：对象、用途、范围、环境、权限与风险均在决定授权内，且条件已满足。",
  });

  // Subset scope/permissions and lower risk/conditions are inside the granted authorization.
  const narrower = evaluateDecisionMatch(
    base,
    requestContext({
      scope: ["project-hq"],
      permissions: ["read"],
      risk: "low",
      conditionsSatisfied: ["condition-a"],
    }),
  );
  assert.equal(narrower.outcome, "reuse");

  const cases: Array<[string, DecisionRequestContext, string, string]> = [
    ["object mismatch", requestContext({ conditionsSatisfied: ["condition-a"], object: "release.delete" }), "object_mismatch", "ask_user"],
    ["purpose mismatch", requestContext({ conditionsSatisfied: ["condition-a"], purpose: "cleanup" }), "purpose_mismatch", "ask_user"],
    ["environment mismatch", requestContext({ conditionsSatisfied: ["condition-a"], environment: "production" }), "environment_mismatch", "ask_user"],
    ["scope expanded", requestContext({ conditionsSatisfied: ["condition-a"], scope: ["project-hq", "workspace-wide"] }), "scope_expanded", "ask_user"],
    ["permission mismatch", requestContext({ conditionsSatisfied: ["condition-a"], permissions: ["publish", "delete"] }), "permission_mismatch", "ask_user"],
    ["condition unmet", requestContext({ conditionsSatisfied: [] }), "condition_unmet", "ask_user"],
  ];
  for (const [label, context, outcome, action] of cases) {
    const result = evaluateDecisionMatch(base, context);
    assert.equal(result.outcome, outcome, label);
    assert.equal(result.reusable, false, label);
    assert.equal(result.action, action, label);
  }

  const medium = { ...base, risk: "medium" as const };
  const riskResult = evaluateDecisionMatch(medium, requestContext({ conditionsSatisfied: ["condition-a"], risk: "high" }));
  assert.equal(riskResult.outcome, "risk_exceeded");

  const pendingApproval = { ...base, approvalState: "pending" as const, conditions: [] };
  const notApproved = evaluateDecisionMatch(pendingApproval, requestContext());
  assert.equal(notApproved.outcome, "not_approved");
  assert.equal(notApproved.action, "ask_user");
  // Approved is not accepted: approval grants reuse while acceptance stays pending.
  assert.equal(base.acceptanceState, "pending");
  assert.equal(evaluateDecisionMatch(base, requestContext({ conditionsSatisfied: ["condition-a"] })).outcome, "reuse");

  const accepted = { ...base, acceptanceState: "accepted" as const, conditions: [] };
  assert.equal(accepted.acceptanceState, "accepted");
  assert.equal(evaluateDecisionMatch(accepted, requestContext()).outcome, "reuse");

  // Approving does not fabricate acceptance, and acceptance without approval is blocked as invalid.
  const forgedAcceptance = { ...base, approvalState: "pending" as const, acceptanceState: "accepted" as const } as DecisionView;
  const forgedResult = evaluateDecisionMatch(forgedAcceptance, requestContext());
  assert.equal(forgedResult.outcome, "unknown");
  assert.equal(forgedResult.action, "block");

  const revoked = { ...base, status: "revoked" as const, revokedAt: "2026-12-21T01:30:00Z", updatedAt: "2026-12-21T01:30:00Z", reason: "撤回", conditions: [] };
  assert.equal(evaluateDecisionMatch(revoked, requestContext()).outcome, "revoked");

  const expired = {
    ...base,
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T13:00:00Z",
    expiresAt: "2026-12-20T12:00:00Z",
    status: "expired" as const,
    conditions: [],
  };
  assert.equal(evaluateDecisionMatch(expired, requestContext()).outcome, "expired");

  const expiring = { ...base, expiresAt: "2026-12-21T02:00:00Z", conditions: [] };
  assert.equal(
    evaluateDecisionMatch(expiring, requestContext({ requestedAt: "2026-12-21T01:59:59Z" })).outcome,
    "reuse",
  );
  assert.equal(
    evaluateDecisionMatch(expiring, requestContext({ requestedAt: "2026-12-21T02:00:00Z" })).outcome,
    "expired",
  );

  const consumed = {
    ...base,
    oneTime: true,
    status: "consumed" as const,
    consumedAt: "2026-12-21T01:30:00Z",
    updatedAt: "2026-12-21T01:30:00Z",
    conditions: [],
  };
  const consumedResult = evaluateDecisionMatch(consumed, requestContext());
  assert.equal(consumedResult.outcome, "one_time_consumed");
  assert.equal(consumedResult.reusable, false);
  assert.equal(consumedResult.action, "ask_user");

  const rejected = {
    ...base,
    source: "rejection" as const,
    status: "rejected" as const,
    approvalState: "rejected" as const,
    acceptanceState: "pending" as const,
    reason: "拒绝",
    conditions: [],
  };
  assert.equal(evaluateDecisionMatch(rejected, requestContext()).outcome, "rejected");

  // Unknown/missing/blocked inputs fail closed with action=block.
  assert.equal(evaluateDecisionMatch(null, requestContext()).outcome, "unknown");
  assert.equal(evaluateDecisionMatch(null, requestContext()).action, "block");
  assert.equal(evaluateDecisionMatch(base, { ...requestContext(), scope: [] }).outcome, "unknown");
  assert.equal(evaluateDecisionMatch(base, null).outcome, "unknown");
  const blocked = { ...base, blocked: true };
  assert.equal(evaluateDecisionMatch(blocked, requestContext({ conditionsSatisfied: ["condition-a"] })).outcome, "unknown");
  assert.equal(evaluateDecisionMatch(blocked, requestContext({ conditionsSatisfied: ["condition-a"] })).action, "block");

  // Historical preference (old user_explicit record) never auto-expands authorization.
  const historicalPreference = decision({
    id: "dec-pref",
    source: "user_explicit",
    scope: ["project-hq"],
    permissions: ["publish"],
    risk: "medium",
  }) as DecisionView;
  const historical = { ...historicalPreference, blocked: false };
  const expanded = evaluateDecisionMatch(
    historical,
    requestContext({ scope: ["project-hq", "workspace-wide"] }),
  );
  assert.equal(expanded.outcome, "scope_expanded");
  assert.equal(expanded.reusable, false);
  assert.equal(evaluateDecisionMatch(historical, requestContext({ object: "device.pair" })).outcome, "object_mismatch");
});

test("KR1.7 D2: derivation evaluates requests, records exceptions, and keeps approval separate from acceptance", () => {
  const approved = decision({ id: "dec-approved", acceptanceState: "pending" });
  const accepted = decision({ id: "dec-accepted", approvalState: "approved", acceptanceState: "accepted" });
  const unconsumedOneTime = decision({ id: "dec-one-time", oneTime: true });
  const requests: DecisionRequestRecord[] = [
    requestRecord({ id: "req-reuse", decisionId: "dec-approved" }),
    requestRecord({ id: "req-accepted", decisionId: "dec-accepted" }),
    requestRecord({ id: "req-expanded", decisionId: "dec-approved", scope: ["project-hq", "workspace-wide"] }),
    requestRecord({ id: "req-orphan", decisionId: "dec-missing" }),
    requestRecord({ id: "req-mismatch", projectId: "project-other", decisionId: "dec-approved" }),
    requestRecord({ id: "req-one-time", decisionId: "dec-one-time" }),
  ];
  const view = deriveDecisionInbox({
    decisions: [approved, accepted, unconsumedOneTime],
    requests,
  });

  const matches = new Map(view.matches.map((entry) => [entry.requestId, entry]));
  assert.equal(view.matches.length, 4);
  assert.equal(matches.get("req-reuse")?.outcome, "reuse");
  assert.equal(matches.get("req-reuse")?.action, "reuse");
  assert.equal(matches.get("req-accepted")?.outcome, "reuse");
  assert.equal(matches.get("req-expanded")?.outcome, "scope_expanded");
  assert.equal(matches.get("req-expanded")?.action, "ask_user");
  assert.equal(matches.get("req-one-time")?.outcome, "reuse");

  // Acceptance state stays independent: accepted approval and accepted acceptance are tracked separately.
  const acceptedView = view.decisions.find((entry) => entry.id === "dec-accepted");
  assert.ok(acceptedView);
  assert.equal(acceptedView.approvalState, "approved");
  assert.equal(acceptedView.acceptanceState, "accepted");
  const approvedView = view.decisions.find((entry) => entry.id === "dec-approved");
  assert.equal(approvedView?.approvalState, "approved");
  assert.equal(approvedView?.acceptanceState, "pending");

  const exceptionIdentities = view.exceptions.map((entry) => `${entry.kind}:${entry.identity}`);
  assert.ok(exceptionIdentities.includes("orphan_reference:req-orphan"));
  assert.ok(exceptionIdentities.includes("project_mismatch:req-mismatch"));
  assert.equal(view.counts.matches, 4);
  assert.equal(view.counts.reusableMatches, 3);
  assert.equal(view.counts.askUserMatches, 1);
  assert.equal(view.counts.blockedMatches, 0);
});

test("KR1.7 D2: revoke, expire and one-time consumption are append-only, traceable and non-reusable", () => {
  const revoked = deriveDecisionInbox({
    decisions: [decision({ id: "dec-rev", oneTime: false })],
    revocations: [revocation({ id: "rev-1", decisionId: "dec-rev" })],
    requests: [requestRecord({ id: "req-rev", decisionId: "dec-rev" })],
  });
  const revokedView = revoked.decisions[0];
  assert.ok(revokedView);
  assert.equal(revokedView.status, "revoked");
  assert.equal(revokedView.revokedAt, "2026-12-21T01:40:00Z");
  assert.equal(revokedView.reason, "用户撤回（合成）");
  assert.equal(revokedView.updatedAt, "2026-12-21T01:40:00Z");
  assert.equal(revoked.decisions[0]?.blocked, false);
  assert.equal(revoked.matches[0]?.outcome, "revoked");
  assert.equal(revoked.matches[0]?.reusable, false);

  const consumed = deriveDecisionInbox({
    decisions: [decision({ id: "dec-consume", oneTime: true })],
    consumptions: [
      consumption({ id: "consume-1", decisionId: "dec-consume" }),
      consumption({ id: "consume-2", decisionId: "dec-consume", consumedAt: "2026-12-21T01:50:00Z" }),
    ],
  });
  // Two consumption events are contradictory and block the decision.
  assert.equal(consumed.decisions[0]?.blocked, true);
  assert.ok(consumed.exceptions.some((entry) => entry.kind === "contradictory_record"));

  const singleConsume = deriveDecisionInbox({
    decisions: [decision({ id: "dec-consume", oneTime: true })],
    consumptions: [consumption({ id: "consume-1", decisionId: "dec-consume" })],
    requests: [requestRecord({ id: "req-consume", decisionId: "dec-consume" })],
  });
  assert.equal(singleConsume.decisions[0]?.status, "consumed");
  assert.equal(singleConsume.decisions[0]?.consumedAt, "2026-12-21T01:40:00Z");
  assert.equal(singleConsume.matches[0]?.outcome, "one_time_consumed");
  assert.equal(singleConsume.matches[0]?.action, "ask_user");

  const expired = deriveDecisionInbox({
    decisions: [
      decision({
        id: "dec-exp",
        expiresAt: "2026-12-21T02:00:00Z",
      }),
    ],
    expiries: [expiry({ id: "exp-1", decisionId: "dec-exp", expiredAt: "2026-12-21T02:00:00Z" })],
    requests: [requestRecord({ id: "req-exp", decisionId: "dec-exp" })],
  });
  assert.equal(expired.decisions[0]?.status, "expired");
  assert.equal(expired.decisions[0]?.updatedAt, "2026-12-21T02:00:00Z");
  assert.equal(expired.matches[0]?.outcome, "expired");

  // Contradictory events block the decision and fail closed in matches.
  const contradictory = deriveDecisionInbox({
    decisions: [
      decision({ id: "dec-non-one-time" }),
      decision({ id: "dec-rejected", source: "rejection", status: "rejected", approvalState: "rejected", reason: "拒绝" }),
      decision({ id: "dec-both" }),
      decision({ id: "dec-no-expiry" }),
    ],
    revocations: [
      revocation({ id: "rev-rejected", decisionId: "dec-rejected" }),
      revocation({ id: "rev-both", decisionId: "dec-both" }),
      revocation({ id: "rev-orphan", decisionId: "dec-missing" }),
    ],
    consumptions: [
      consumption({ id: "cons-non-one-time", decisionId: "dec-non-one-time" }),
      consumption({ id: "cons-both", decisionId: "dec-both" }),
    ],
    expiries: [
      expiry({ id: "exp-no-expiry", decisionId: "dec-no-expiry" }),
      expiry({ id: "exp-without-expiry", decisionId: "dec-both" }),
    ],
    requests: [
      requestRecord({ id: "req-non-one-time", decisionId: "dec-non-one-time" }),
      requestRecord({ id: "req-rejected", decisionId: "dec-rejected" }),
      requestRecord({ id: "req-both", decisionId: "dec-both" }),
    ],
  });
  for (const id of ["dec-non-one-time", "dec-rejected", "dec-both", "dec-no-expiry"]) {
    assert.equal(contradictory.decisions.find((entry) => entry.id === id)?.blocked, true, id);
  }
  for (const match of contradictory.matches) {
    assert.equal(match.outcome, "unknown", match.requestId);
    assert.equal(match.action, "block", match.requestId);
  }
  const contradictionKinds = contradictory.exceptions.map((entry) => entry.kind);
  assert.ok(contradictionKinds.includes("orphan_reference"));
  assert.ok(contradictionKinds.filter((kind) => kind === "contradictory_record").length >= 5);
});

test("KR1.7 D1+D2: store and CLI persist append-only decisions, events, requests and inbox items read-only", async (t) => {
  const { open } = openStore(t);
  const store = open();

  await execute(store, { op: "decisionRecord", ...decision({ id: "dec-one-time", oneTime: true }) });
  await execute(store, { op: "decisionRecord", ...decision({ id: "dec-revoke" }) });
  await execute(store, {
    op: "decisionRecord",
    ...decision({ id: "dec-expire", expiresAt: "2026-12-21T05:00:00Z" }),
  });
  await execute(store, {
    op: "decisionRecord",
    ...decision({ id: "dec-not-one-time", sourceKey: "src-plain" }),
  });
  await execute(store, {
    op: "decisionRequest",
    ...requestRecord({ id: "req-before", decisionId: "dec-one-time" }),
  });
  await execute(store, {
    op: "inboxItem",
    ...inboxItem({ id: "item-approval", decisionId: "dec-one-time" }),
  });
  await execute(store, {
    op: "inboxItem",
    ...inboxItem({
      id: "item-routine",
      kind: "routine_request",
      source: "software_factory",
      priority: "low",
      blocking: false,
      locator: "synthetic://sf/routine/2",
    }),
  });

  const historyBefore = store.history(0);
  const first = await execute(store, { op: "decisionInbox" });
  const second = await execute(store, { op: "decisionInbox" });
  assert.deepEqual(first, second);
  assert.deepEqual(store.history(0), historyBefore);
  assert.equal(first.schema, DECISION_INBOX_SCHEMA);
  assert.equal(first.origin, "synthetic");
  assert.equal(first.items.length, 2);
  assert.equal(first.matches.length, 1);
  assert.equal(first.matches[0]?.outcome, "reuse");
  assert.equal(first.items[0]?.id, "item-approval");
  assert.equal(first.items[0]?.bucket, "must_user_decide");
  assert.equal(first.items[1]?.id, "item-routine");
  assert.equal(first.items[1]?.bucket, "autonomous");

  // Consume the one-time decision: status changes through an appended event, never an overwrite.
  await execute(store, {
    op: "decisionConsume",
    id: "consume-dec-one-time",
    decisionId: "dec-one-time",
    consumedAt: "2026-12-21T01:40:00Z",
    synthetic: true,
  });
  await execute(store, {
    op: "decisionRevoke",
    id: "revoke-dec-revoke",
    decisionId: "dec-revoke",
    revokedAt: "2026-12-21T01:41:00Z",
    reason: "用户撤回（合成）",
    synthetic: true,
  });
  await execute(store, {
    op: "decisionExpire",
    id: "expire-dec-expire",
    decisionId: "dec-expire",
    expiredAt: "2026-12-21T05:00:00Z",
    synthetic: true,
  });
  await execute(store, {
    op: "decisionRequest",
    ...requestRecord({
      id: "req-after-consume",
      decisionId: "dec-one-time",
      requestedAt: "2026-12-21T02:00:00Z",
    }),
  });
  await execute(store, {
    op: "decisionRequest",
    ...requestRecord({ id: "req-after-revoke", decisionId: "dec-revoke" }),
  });
  await execute(store, {
    op: "decisionRequest",
    ...requestRecord({ id: "req-after-expire", decisionId: "dec-expire" }),
  });

  const after = store.decisionInbox();
  const decisionById = new Map(after.decisions.map((entry) => [entry.id, entry]));
  assert.equal(decisionById.get("dec-one-time")?.status, "consumed");
  assert.equal(decisionById.get("dec-one-time")?.consumedAt, "2026-12-21T01:40:00Z");
  assert.equal(decisionById.get("dec-revoke")?.status, "revoked");
  assert.equal(decisionById.get("dec-revoke")?.revokedAt, "2026-12-21T01:41:00Z");
  assert.equal(decisionById.get("dec-revoke")?.reason, "用户撤回（合成）");
  assert.equal(decisionById.get("dec-expire")?.status, "expired");
  const matchById = new Map(after.matches.map((entry) => [entry.requestId, entry]));
  assert.equal(matchById.get("req-before")?.outcome, "one_time_consumed");
  assert.equal(matchById.get("req-after-consume")?.outcome, "one_time_consumed");
  assert.equal(matchById.get("req-after-revoke")?.outcome, "revoked");
  assert.equal(matchById.get("req-after-expire")?.outcome, "expired");
  assert.equal(after.items[0]?.decisionStatus, "consumed");
  assert.equal(after.items[0]?.blocked, true);
  assert.equal(after.counts.consumedDecisions, 1);
  assert.equal(after.counts.revokedDecisions, 1);
  assert.equal(after.counts.expiredDecisions, 1);
  assert.equal(after.counts.activeDecisions, 1);
  assert.equal(after.counts.reusableMatches, 0);
  assert.equal(after.counts.askUserMatches, 4);

  // Append-only history contains event records.
  const kinds = new Set(store.history(0).map((entry) => String(entry.kind)));
  for (const kind of [
    "decisionRecord",
    "decisionRevocation",
    "decisionConsumption",
    "decisionExpiry",
    "decisionRequest",
    "inboxItem",
  ]) {
    assert.ok(kinds.has(kind), kind);
  }

  // Write boundary validation fails closed with explicit codes.
  await assert.rejects(
    () => execute(store, { op: "decisionConsume", id: "consume-again", decisionId: "dec-one-time", consumedAt: "2026-12-21T02:10:00Z" }),
    /invalid_decision/,
  );
  await assert.rejects(
    () => execute(store, { op: "decisionConsume", id: "consume-not-one-time", decisionId: "dec-not-one-time", consumedAt: "2026-12-21T02:10:00Z" }),
    /invalid_decision/,
  );
  await assert.rejects(
    () => execute(store, { op: "decisionRevoke", id: "revoke-again", decisionId: "dec-revoke", revokedAt: "2026-12-21T02:10:00Z", reason: "再次撤回" }),
    /invalid_decision/,
  );
  await assert.rejects(
    () => execute(store, { op: "decisionExpire", id: "expire-too-early", decisionId: "dec-not-one-time", expiredAt: "2026-12-21T02:10:00Z" }),
    /invalid_decision/,
  );
  await assert.rejects(
    () => execute(store, { op: "decisionRevoke", id: "revoke-unknown", decisionId: "dec-missing", revokedAt: "2026-12-21T02:10:00Z", reason: "x" }),
    /unknown_decision/,
  );
  await assert.rejects(
    () =>
      execute(store, {
        op: "decisionRecord",
        ...decision({ id: "bad-store", revokedAt: "2026-12-21T01:10:00Z" }),
      }),
    /invalid_decision/,
  );
  await assert.rejects(
    () =>
      execute(store, {
        op: "decisionRecord",
        ...decision({
          id: "bad-store-calendar",
          createdAt: "2026-02-30T00:00:00Z",
          updatedAt: "2026-02-30T00:00:00Z",
        }),
      }),
    /invalid_decision/,
  );
  await assert.rejects(
    () =>
      execute(store, {
        op: "inboxItem",
        ...inboxItem({ id: "item-unknown-decision", decisionId: "dec-missing" }),
      }),
    /unknown_decision/,
  );
  await assert.rejects(
    () =>
      execute(store, {
        op: "inboxItem",
        ...inboxItem({ id: "item-bad-locator", locator: "javascript:alert(1)" }),
      }),
    /invalid_decision/,
  );
  await assert.rejects(
    () =>
      execute(store, {
        op: "decisionRequest",
        ...requestRecord({ id: "req-store-mismatch", projectId: "project-other", decisionId: "dec-one-time" }),
      }),
    /invalid_decision/,
  );
  await assert.rejects(
    () => execute(store, { op: "decisionInbox", unexpected: true }),
    /invalid_input/,
  );
});
