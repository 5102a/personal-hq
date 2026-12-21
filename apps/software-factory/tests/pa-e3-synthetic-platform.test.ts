import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { execSilent } from "../src/exec/silent-exec.js";
import { createFactoryKernel } from "../src/kernel/kernel.js";
import { createPaClient } from "../src/pa/client.js";
import { startPaDelegation, type PaPlan } from "../src/pa/delegation.js";
import { PaLedger } from "../src/pa/ledger.js";
import { digest } from "../src/state/actions.js";

// This is a LOCAL SYNTHETIC drill over loopback HTTP and isolated temp dirs.
// The current PA v0.11 contract only enables the `local` delivery pilot and has
// no internal-platform/delivery adapter wired in. The class below models the
// target platform's receipt/notification sink in memory to exercise duplicate
// delivery, idempotency and cancellation bookkeeping; it is NOT a real
// internal-platform integration and must not be reported as one.

const scope = { factoryId: "factory", projectId: "project", callerId: "assistant" };
const operations = ["capabilities", "submit", "get", "list", "events", "revise", "cancel", "exceptions"];
const plan: PaPlan = {
  execution: "managed",
  checks: [{ criterionId: "greeting", layer: "deterministic", name: "hello" }],
};
const deliverSubmit = {
  op: "submit",
  requirementId: "deliver-1",
  expectedRevision: 0,
  idempotencyKey: "deliver-first",
  intent: {
    goal: "Deliver greeting",
    constraints: ["Local only"],
    deliveryTarget: { level: "local" },
    acceptance: [{ criterionId: "greeting", text: "The greeting is Hello" }],
  },
};
const cancelSubmit = {
  op: "submit",
  requirementId: "cancel-1",
  expectedRevision: 0,
  idempotencyKey: "cancel-first",
  intent: {
    goal: "Cancelable greeting",
    constraints: ["Local only"],
    deliveryTarget: { level: "local" },
    acceptance: [{ criterionId: "greeting", text: "The greeting is Hello" }],
  },
};

interface PlatformReceipt {
  readonly requestRef: string;
  readonly requirementId: string;
  readonly revision: number;
  readonly runId: string;
  readonly receiptDigest: string;
  readonly status: string;
}

interface PlatformCancellation {
  readonly requestRef: string;
  readonly requirementId: string;
  readonly revision: number;
  readonly idempotencyKey: string;
  readonly status: "cancelled";
}

interface PlatformDeliveryResult {
  readonly applied: boolean;
  readonly duplicateNotification: boolean;
  readonly duplicateEffect: boolean;
}

class SyntheticInternalPlatform {
  private readonly notifications = new Map<string, { kind: "receipt" | "cancelled"; payload: unknown }>();
  private readonly receiptEffects = new Map<string, PlatformReceipt>();
  private readonly cancellationEffects = new Map<string, PlatformCancellation>();
  readonly appliedReceipts = { count: 0 };
  readonly appliedCancellations = { count: 0 };

  private receive(
    notificationId: string,
    kind: "receipt" | "cancelled",
    payload: unknown,
  ): { seen: boolean } {
    const previous = this.notifications.get(notificationId);
    if (previous !== undefined) {
      if (previous.kind !== kind || !isDeepStrictEqual(previous.payload, payload)) {
        throw Error("platform_notification_conflict");
      }
      return { seen: true };
    }
    this.notifications.set(notificationId, { kind, payload: structuredClone(payload) });
    return { seen: false };
  }

  deliverReceipt(notificationId: string, receipt: PlatformReceipt): PlatformDeliveryResult {
    const { seen } = this.receive(notificationId, "receipt", receipt);
    if (seen) return { applied: false, duplicateNotification: true, duplicateEffect: false };
    const existing = this.receiptEffects.get(receipt.requestRef);
    if (existing !== undefined) {
      if (!isDeepStrictEqual(existing, receipt)) throw Error("platform_idempotency_conflict");
      return { applied: false, duplicateNotification: false, duplicateEffect: true };
    }
    this.receiptEffects.set(receipt.requestRef, structuredClone(receipt));
    this.appliedReceipts.count += 1;
    return { applied: true, duplicateNotification: false, duplicateEffect: false };
  }

  confirmCancellation(
    notificationId: string,
    cancellation: PlatformCancellation,
  ): PlatformDeliveryResult {
    const { seen } = this.receive(notificationId, "cancelled", cancellation);
    if (seen) return { applied: false, duplicateNotification: true, duplicateEffect: false };
    const existing = this.cancellationEffects.get(cancellation.requestRef);
    if (existing !== undefined) {
      if (!isDeepStrictEqual(existing, cancellation)) throw Error("platform_idempotency_conflict");
      return { applied: false, duplicateNotification: false, duplicateEffect: true };
    }
    this.cancellationEffects.set(cancellation.requestRef, structuredClone(cancellation));
    this.appliedCancellations.count += 1;
    return { applied: true, duplicateNotification: false, duplicateEffect: false };
  }

  receiptFor(requestRef: string): PlatformReceipt | undefined {
    return this.receiptEffects.get(requestRef);
  }

  cancellationFor(requestRef: string): PlatformCancellation | undefined {
    return this.cancellationEffects.get(requestRef);
  }
}

function fixturePaths(dir: string) {
  return {
    repo: path.join(dir, "repo"),
    scenarioPath: path.join(dir, "scenario.json"),
    configPath: path.join(dir, "factory.json"),
  };
}

async function createFixture(dir: string) {
  const { repo, scenarioPath, configPath } = fixturePaths(dir);
  fs.mkdirSync(repo, { recursive: true });
  const git = async (...args: string[]) => {
    const result = await execSilent({ command: "git", args, cwd: repo, mode: "pythonw", timeoutSec: 15 });
    assert.equal(result.exitCode, 0, result.stderr);
  };
  await git("init", "-q", "-b", "main");
  await git("-c", "user.name=Test", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
  fs.writeFileSync(scenarioPath, JSON.stringify({ builds: { default: {
    operations: [{ action: "write", path: "result.txt", content: "Hello" }],
  } } }));
  const role = { primary: "fake" };
  fs.writeFileSync(configPath, JSON.stringify({
    apiVersion: "software-factory/v1", kind: "FactoryConfig", metadata: { name: "Example" },
    providers: { fake: { kind: "mock", scenarioPath } },
    runtime: { runsDir: "runs", silentExecMode: "pythonw", commitMode: "verify-only" },
    roles: { planner: role, builder: role, reviewer: role },
  }));
}

function kernelAt(dir: string) {
  return createFactoryKernel({ homeDir: path.join(dir, "home"), autoSeedDefaultFactory: false });
}

function registerFixture(kernel: ReturnType<typeof kernelAt>, dir: string) {
  const { repo, configPath } = fixturePaths(dir);
  kernel.factories.register({ id: scope.factoryId, configPath });
  kernel.projects.upsert({ id: scope.projectId, repo, config: {
    apiVersion: "software-factory/v1", kind: "ProjectConfig",
    metadata: { id: scope.projectId, name: "Demo" }, target: { repo, baseBranch: "main" },
    defaults: { riskLevel: "green", scope: { allowedPaths: ["result.txt"] }, gates: {
      deterministic: [{ name: "hello", command: "node -e \"require('node:assert').equal(require('node:fs').readFileSync('result.txt','utf8'),'Hello')\"" }],
      review: { enabled: true, requireApprove: true },
    } },
  } }, scope.factoryId);
}

async function open(kernel: ReturnType<typeof kernelAt>) {
  const token = randomBytes(32).toString("hex");
  const grants = () => [{ token, scope, operations }];
  const service = await startPaDelegation({ kernel, grants });
  const client = createPaClient({ url: service.url, token, scope, timeoutMs: 30000 });
  return { service, client, token };
}

// Child host phase: submit with a dropped reply, replay/conflict probes, record
// a second accepted requirement for cancellation, then die with SIGKILL right
// after the kernel receipt exists but before the host can sync the ledger.
async function hostBeforeCrash(dir: string) {
  await createFixture(dir);
  const kernel = kernelAt(dir);
  registerFixture(kernel, dir);
  const { service, client, token } = await open(kernel);
  try {
    const flakyCalls: string[] = [];
    let originalRequestId: string | null = null;
    const flaky = createPaClient({
      url: service.url,
      token,
      scope,
      timeoutMs: 30000,
      fetch: async (url, init) => {
        const request = JSON.parse(String(init?.body ?? ""));
        flakyCalls.push(request.body.op);
        if (
          request.body.op === "submit" &&
          request.body.requirementId === "deliver-1" &&
          request.body.idempotencyKey === "deliver-first" &&
          originalRequestId === null
        ) {
          originalRequestId = request.requestId;
          const response = await fetch(url, init);
          assert.equal(response.status, 200);
          await response.body?.cancel();
          throw new DOMException("synthetic dropped reply", "TimeoutError");
        }
        return fetch(url, init);
      },
    });

    const afterDrop = await flaky.request(deliverSubmit);
    assert.equal(afterDrop.body.op, "get");
    assert.equal(afterDrop.body.status, "accepted");
    assert.equal(afterDrop.body.revision, 1);
    assert.deepEqual(flakyCalls, ["capabilities", "submit", "get", "events"]);
    assert.equal(flakyCalls.filter((op) => op === "submit").length, 1);

    const replay = await client.request(deliverSubmit);
    assert.equal(replay.kind, "PAResult");
    assert.deepEqual(replay.body, {
      op: "submit",
      requirementId: "deliver-1",
      revision: 1,
      outcome: "accepted",
    });
    const conflict = await client.request({
      ...deliverSubmit,
      intent: { ...deliverSubmit.intent, goal: "Tampered payload" },
    });
    assert.equal(conflict.kind, "PAError");
    assert.equal(conflict.body.code, "idempotency_conflict");

    const deliverSnapshot = (await client.request({ op: "get", requirementId: "deliver-1" })).body;
    assert.equal(deliverSnapshot.status, "accepted");
    assert.equal(deliverSnapshot.cursor.seq, 1);
    const ledgerFile = path.join(kernel.homeDir, "pa-v0.11", "ledger.json");
    const ledgerOnDisk = JSON.parse(fs.readFileSync(ledgerFile, "utf8"));
    assert.equal(ledgerOnDisk.receipts.length, 1);
    assert.equal(ledgerOnDisk.entries.length, 1);
    assert.equal(ledgerOnDisk.entries[0].events.length, 1);

    const cancelAccepted = await client.request(cancelSubmit);
    assert.equal(cancelAccepted.body.outcome, "accepted");
    assert.equal(cancelAccepted.body.revision, 1);
    const cancelSnapshot = (await client.request({ op: "get", requirementId: "cancel-1" })).body;
    assert.equal(cancelSnapshot.status, "accepted");
    assert.equal(cancelSnapshot.cursor.seq, 1);

    fs.writeFileSync(path.join(dir, "child-summary.json"), JSON.stringify({
      flakyCalls,
      originalRequestId,
      acceptedAfterDrop: afterDrop.body,
      replay: replay.body,
      conflictCode: conflict.body.code,
      deliverCursorAfterReplays: deliverSnapshot.cursor,
      cancelCursorAfterSubmit: cancelSnapshot.cursor,
      ledgerAfterReplays: {
        receipts: ledgerOnDisk.receipts.length,
        entries: ledgerOnDisk.entries.length,
        events: ledgerOnDisk.entries[0].events.length,
      },
    }), "utf8");

    // Exit inside dispatch. Throwing would let the catch block finish the ledger.
    const start = kernel.sessions.start;
    kernel.sessions.start = async options => {
      const result = await start(options);
      assert.equal(result.receipt?.status, "passed");
      fs.writeFileSync(path.join(dir, "crash-point"), "receipt", { flag: "wx" });
      process.kill(process.pid, "SIGKILL");
      throw Error("Host survived SIGKILL");
    };
    await service.dispatch(scope, "deliver-1", 1, plan);
    assert.fail("Dispatch returned without reaching the crash point");
  } finally {
    await service.close();
  }
}

if (process.argv[2] === "--e3-host") {
  await hostBeforeCrash(process.argv[3]!);
} else {
  test("E3 synthetic internal-platform drill covers restart, duplicate receipts and cancel states", { timeout: 180000 }, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-e3-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
    const child = await execSilent({
      command: process.execPath,
      args: [fileURLToPath(import.meta.url), "--e3-host", dir],
      mode: "pythonw",
      timeoutSec: 120,
      env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(dir, "empty.gitconfig"), GIT_TERMINAL_PROMPT: "0" },
    });
    assert.equal(child.timedOut, false, child.stderr);
    assert.notEqual(child.exitCode, 0, child.stdout + child.stderr);
    const marker = path.join(dir, "crash-point");
    assert.ok(fs.existsSync(marker), child.stderr || child.error);
    assert.equal(fs.readFileSync(marker, "utf8"), "receipt");
    const childSummary = JSON.parse(fs.readFileSync(path.join(dir, "child-summary.json"), "utf8"));
    assert.deepEqual(childSummary.flakyCalls, ["capabilities", "submit", "get", "events"]);
    assert.deepEqual(childSummary.acceptedAfterDrop, {
      op: "get",
      requirementId: "deliver-1",
      revision: 1,
      status: "accepted",
      nextAction: "wait",
      cursor: childSummary.acceptedAfterDrop.cursor,
      intent: deliverSubmit.intent,
      criteria: childSummary.acceptedAfterDrop.criteria,
    });
    assert.equal(childSummary.conflictCode, "idempotency_conflict");
    assert.deepEqual(childSummary.ledgerAfterReplays, { receipts: 1, entries: 1, events: 1 });
    assert.equal(typeof childSummary.originalRequestId, "string");
    assert.ok(childSummary.originalRequestId.length > 0);

    const kernel = kernelAt(dir);
    registerFixture(kernel, dir);
    const ledger = new PaLedger(kernel.homeDir);
    const beforeRefresh = ledger.get(scope, "deliver-1");
    assert.equal(beforeRefresh.status, "running");
    assert.equal(beforeRefresh.criteria[0].local.status, "unknown");
    assert.match(beforeRefresh.runId, /^pa-[a-f0-9]{40}$/);
    const cancelBeforeRefresh = ledger.get(scope, "cancel-1");
    assert.equal(cancelBeforeRefresh.status, "accepted");
    assert.equal(cancelBeforeRefresh.runId, undefined);

    const { service, client } = await open(kernel);
    const platform = new SyntheticInternalPlatform();
    let serviceClosed = false;
    try {
      // After restart, look up the original order first; nothing auto-replays.
      const runningView = (await client.request({ op: "get", requirementId: "deliver-1" })).body;
      assert.equal(runningView.status, "running");
      assert.equal(runningView.criteria[0].local.status, "unknown");
      assert.equal(runningView.cursor.seq, 2);
      const cancelView = (await client.request({ op: "get", requirementId: "cancel-1" })).body;
      assert.equal(cancelView.status, "accepted");

      const startSpy = t.mock.method(kernel.sessions, "start");
      assert.equal(await service.dispatch(scope, "deliver-1", 1, plan), false);
      assert.equal(startSpy.mock.callCount(), 0);
      assert.deepEqual(
        kernel.sessions.list({ factoryId: scope.factoryId }).map((session) => session.sessionId),
        [beforeRefresh.runId],
      );

      await service.refresh(scope);
      const recovered = (await client.request({ op: "get", requirementId: "deliver-1" })).body;
      assert.equal(recovered.status, "completed");
      const row = recovered.criteria[0];
      assert.equal(row.criterionId, "greeting");
      assert.equal(row.runId, beforeRefresh.runId);
      assert.equal(row.local.status, "passed");
      assert.match(row.local.evidenceRef, /^[a-f0-9]{64}$/);
      assert.equal(row.delivery.status, "unknown");
      assert.equal(row.live.status, "unknown");
      const receipt = (await kernel.sessions.get(beforeRefresh.runId, scope.factoryId)).receipt;
      assert.equal(receipt?.status, "passed");
      assert.equal(row.receiptDigest, digest(receipt));
      assert.equal(startSpy.mock.callCount(), 0);
      assert.deepEqual(
        kernel.sessions.list({ factoryId: scope.factoryId }).map((session) => session.sessionId),
        [beforeRefresh.runId],
      );
      const cancelAfterRefresh = (await client.request({ op: "get", requirementId: "cancel-1" })).body;
      assert.equal(cancelAfterRefresh.status, "accepted");

      // Repeated refresh/get is a no-op with an unchanged event cursor.
      await service.refresh(scope);
      assert.deepEqual((await client.request({ op: "get", requirementId: "deliver-1" })).body, recovered);
      assert.deepEqual(
        (await client.request({ op: "get", requirementId: "cancel-1" })).body,
        cancelAfterRefresh,
      );

      // Replays and conflicts still resolve against the persisted ledger after restart.
      const replayAfterRestart = await client.request(deliverSubmit);
      assert.equal(replayAfterRestart.kind, "PAResult");
      assert.deepEqual(replayAfterRestart.body, {
        op: "submit",
        requirementId: "deliver-1",
        revision: 1,
        outcome: "accepted",
      });
      const conflictAfterRestart = await client.request({
        ...deliverSubmit,
        intent: { ...deliverSubmit.intent, goal: "Tampered after restart" },
      });
      assert.equal(conflictAfterRestart.kind, "PAError");
      assert.equal(conflictAfterRestart.body.code, "idempotency_conflict");

      const deliverEvents = (await client.request({
        op: "events",
        requirementId: "deliver-1",
        after: childSummary.deliverCursorAfterReplays,
        limit: 10,
      })).body;
      assert.deepEqual(
        deliverEvents.events.map((event: { type: string }) => event.type),
        ["status_changed", "evidence_changed", "status_changed"],
      );
      assert.equal(
        new Set(deliverEvents.events.map((event: { eventId: string }) => event.eventId)).size,
        3,
      );
      assert.deepEqual(deliverEvents.next, recovered.cursor);

      // Target-side synthetic adapter: duplicate notifications and replays have one effect.
      const receiptRecord: PlatformReceipt = {
        requestRef: childSummary.originalRequestId,
        requirementId: "deliver-1",
        revision: recovered.revision,
        runId: beforeRefresh.runId,
        receiptDigest: row.receiptDigest,
        status: recovered.status,
      };
      assert.deepEqual(platform.deliverReceipt("notify-receipt-1", receiptRecord), {
        applied: true,
        duplicateNotification: false,
        duplicateEffect: false,
      });
      assert.deepEqual(platform.deliverReceipt("notify-receipt-1", receiptRecord), {
        applied: false,
        duplicateNotification: true,
        duplicateEffect: false,
      });
      assert.deepEqual(platform.deliverReceipt("notify-receipt-2", receiptRecord), {
        applied: false,
        duplicateNotification: false,
        duplicateEffect: true,
      });
      assert.equal(platform.appliedReceipts.count, 1);
      assert.throws(
        () => platform.deliverReceipt("notify-receipt-3", {
          ...receiptRecord,
          receiptDigest: "0".repeat(64),
        }),
        /platform_idempotency_conflict/,
      );
      assert.equal(platform.appliedReceipts.count, 1);
      assert.deepEqual(platform.receiptFor(childSummary.originalRequestId), receiptRecord);

      // Cancel request: ack is cancel_requested, confirmed state is cancelled.
      const cancelRequest = {
        op: "cancel",
        requirementId: "cancel-1",
        expectedRevision: 1,
        idempotencyKey: "cancel-key-1",
      };
      const cancelAck = await client.request(cancelRequest);
      assert.equal(cancelAck.kind, "PAResult");
      assert.deepEqual(cancelAck.body, {
        op: "cancel",
        requirementId: "cancel-1",
        revision: 1,
        outcome: "cancel_requested",
      });
      const cancelledView = (await client.request({ op: "get", requirementId: "cancel-1" })).body;
      assert.equal(cancelledView.status, "cancelled");
      assert.equal(cancelledView.nextAction, "none");
      assert.equal(cancelledView.cursor.seq, 3);

      const cancelReplay = await client.request(cancelRequest);
      assert.equal(cancelReplay.kind, "PAResult");
      assert.deepEqual(cancelReplay.body, cancelAck.body);
      assert.deepEqual(
        (await client.request({ op: "get", requirementId: "cancel-1" })).body,
        cancelledView,
      );
      const cancelConflict = await client.request({ ...cancelRequest, expectedRevision: 2 });
      assert.equal(cancelConflict.kind, "PAError");
      assert.equal(cancelConflict.body.code, "idempotency_conflict");
      const cancelNewKey = await client.request({ ...cancelRequest, idempotencyKey: "cancel-key-2" });
      assert.equal(cancelNewKey.kind, "PAError");
      assert.equal(cancelNewKey.body.code, "invalid_transition");

      const cancelEvents = (await client.request({
        op: "events",
        requirementId: "cancel-1",
        after: childSummary.cancelCursorAfterSubmit,
        limit: 10,
      })).body;
      assert.deepEqual(
        cancelEvents.events.map((event: { type: string }) => event.type),
        ["cancel_requested", "cancelled"],
      );
      assert.equal(new Set(
        cancelEvents.events.map((event: { eventId: string }) => event.eventId),
      ).size, 2);
      assert.deepEqual(cancelEvents.next, cancelledView.cursor);
      assert.equal(new PaLedger(kernel.homeDir).get(scope, "cancel-1").cursor.seq, 3);

      const cancellationRecord: PlatformCancellation = {
        requestRef: `cancel-1@rev1#${cancelRequest.idempotencyKey}`,
        requirementId: "cancel-1",
        revision: 1,
        idempotencyKey: cancelRequest.idempotencyKey,
        status: "cancelled",
      };
      assert.deepEqual(platform.confirmCancellation("notify-cancel-1", cancellationRecord), {
        applied: true,
        duplicateNotification: false,
        duplicateEffect: false,
      });
      assert.deepEqual(platform.confirmCancellation("notify-cancel-1", cancellationRecord), {
        applied: false,
        duplicateNotification: true,
        duplicateEffect: false,
      });
      assert.deepEqual(platform.confirmCancellation("notify-cancel-2", cancellationRecord), {
        applied: false,
        duplicateNotification: false,
        duplicateEffect: true,
      });
      assert.equal(platform.appliedCancellations.count, 1);
      assert.deepEqual(platform.cancellationFor(cancellationRecord.requestRef), cancellationRecord);

      // Another fresh host instance reads back the same persisted states.
      await service.close();
      serviceClosed = true;
      const reopenedKernel = kernelAt(dir);
      registerFixture(reopenedKernel, dir);
      const reopened = await open(reopenedKernel);
      try {
        assert.equal(
          (await reopened.client.request({ op: "get", requirementId: "deliver-1" })).body.status,
          "completed",
        );
        assert.equal(
          (await reopened.client.request({ op: "get", requirementId: "cancel-1" })).body.status,
          "cancelled",
        );
        assert.equal(await reopened.service.dispatch(scope, "deliver-1", 1, plan), false);
        assert.equal(await reopened.service.dispatch(scope, "cancel-1", 1, plan), false);
      } finally {
        await reopened.service.close();
      }
    } finally {
      if (!serviceClosed) await service.close();
    }
  });
}
