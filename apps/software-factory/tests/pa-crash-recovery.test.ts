import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { execSilent } from "../src/exec/silent-exec.js";
import { createFactoryKernel } from "../src/kernel/kernel.js";
import { createPaClient } from "../src/pa/client.js";
import { startPaDelegation, type PaPlan } from "../src/pa/delegation.js";
import { PaLedger } from "../src/pa/ledger.js";
import { digest } from "../src/state/actions.js";

const scope = { factoryId: "factory", projectId: "project", callerId: "assistant" };
const requirementId = "brief";
const submit = {
  op: "submit", requirementId, expectedRevision: 0, idempotencyKey: "first",
  intent: { goal: "Create greeting", constraints: ["Only text"], deliveryTarget: { level: "local" },
    acceptance: [{ criterionId: "greeting", text: "The greeting is Hello" }] },
};
const plan: PaPlan = {
  execution: "managed", checks: [{ criterionId: "greeting", layer: "deterministic", name: "hello" }],
};

function kernelAt(dir: string) {
  return createFactoryKernel({ homeDir: path.join(dir, "home"), autoSeedDefaultFactory: false });
}

async function open(kernel: ReturnType<typeof kernelAt>) {
  const token = randomBytes(32).toString("hex");
  const grants = () => [{ token, scope, operations: ["capabilities", "submit", "get", "events", "revise", "exceptions"] }];
  const service = await startPaDelegation({ kernel, grants });
  const client = createPaClient({ url: service.url, token, scope, timeoutMs: 30000 });
  return { service, client };
}

async function crashHost(dir: string, point: string) {
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  const git = async (...args: string[]) => {
    const result = await execSilent({ command: "git", args, cwd: repo, mode: "pythonw", timeoutSec: 15 });
    assert.equal(result.exitCode, 0, result.stderr);
  };
  await git("init", "-q", "-b", "main");
  await git("-c", "user.name=Test", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
  const scenarioPath = path.join(dir, "scenario.json");
  fs.writeFileSync(scenarioPath, JSON.stringify({ builds: { default: {
    operations: [{ action: "write", path: "result.txt", content: "Hello" }],
  } } }));
  const configPath = path.join(dir, "factory.json");
  const role = { primary: "fake" };
  fs.writeFileSync(configPath, JSON.stringify({
    apiVersion: "software-factory/v1", kind: "FactoryConfig", metadata: { name: "Example" },
    providers: { fake: { kind: "mock", scenarioPath } },
    runtime: { runsDir: "runs", silentExecMode: "pythonw", commitMode: "verify-only" },
    roles: { planner: role, builder: role, reviewer: role },
  }));
  const kernel = kernelAt(dir);
  kernel.factories.register({ id: scope.factoryId, configPath });
  kernel.projects.upsert({ id: scope.projectId, repo, config: {
    apiVersion: "software-factory/v1", kind: "ProjectConfig",
    metadata: { id: scope.projectId, name: "Demo" }, target: { repo, baseBranch: "main" },
    defaults: { riskLevel: "green", scope: { allowedPaths: ["result.txt"] }, gates: {
      deterministic: [{ name: "hello", command: "node -e \"require('node:assert').equal(require('node:fs').readFileSync('result.txt','utf8'),'Hello')\"" }],
      review: { enabled: true, requireApprove: true },
    } },
  } }, scope.factoryId);
  const { service, client } = await open(kernel);
  const ack = await client.request(submit);
  assert.equal(ack.body.outcome, "accepted", JSON.stringify(ack.body));

  // Exit inside dispatch. Throwing here would let its catch block update the ledger.
  function crash(at: string): never {
    fs.writeFileSync(path.join(dir, "crash-point"), at, { flag: "wx" });
    process.kill(process.pid, "SIGKILL");
    throw Error("Host survived SIGKILL");
  }
  if (point === "claim") {
    kernel.factories.createSpec = () => crash("claim");
  } else {
    const start = kernel.sessions.start;
    kernel.sessions.start = async options => {
      const result = await start(options);
      assert.equal(result.receipt?.status, "passed");
      crash("receipt");
    };
  }
  await service.dispatch(scope, requirementId, 1, plan);
  assert.fail("Dispatch returned without reaching the crash point");
}

if (process.argv[2] === "--pa-crash") {
  await crashHost(process.argv[3]!, process.argv[4]!);
} else {
  for (const point of ["claim", "receipt"]) {
    test("PA host dies after " + point + " and recovers without redelivery", { timeout: 150000 }, async t => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-crash-"));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
      const child = await execSilent({
        command: process.execPath, args: [fileURLToPath(import.meta.url), "--pa-crash", dir, point],
        mode: "pythonw", timeoutSec: 90,
        env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(dir, "empty.gitconfig"), GIT_TERMINAL_PROMPT: "0" },
      });
      assert.equal(child.timedOut, false);
      assert.notEqual(child.exitCode, 0);
      const marker = path.join(dir, "crash-point");
      assert.ok(fs.existsSync(marker), child.stderr || child.error);
      assert.equal(fs.readFileSync(marker, "utf8"), point);

      const kernel = kernelAt(dir);
      const ledger = new PaLedger(kernel.homeDir);
      const before = ledger.get(scope, requirementId);
      assert.equal(before.status, "running");
      assert.equal(before.criteria[0].local.status, "unknown");
      const { runId } = before;
      assert.match(runId, /^pa-[a-f0-9]{40}$/);
      const sessions = () => kernel.sessions.list({ factoryId: scope.factoryId }).map(s => s.sessionId);
      const ids = point === "claim" ? [] : [runId];
      assert.deepEqual(sessions(), ids);
      const receipt = point === "receipt" ? (await kernel.sessions.get(runId, scope.factoryId)).receipt : undefined;
      if (point === "receipt") assert.equal(receipt?.status, "passed");

      const start = t.mock.method(kernel.sessions, "start");
      const { service, client } = await open(kernel);
      try {
        const dispatch = () => service.dispatch(scope, requirementId, 1, plan);
        const get = async () => (await client.request({ op: "get", requirementId })).body;
        assert.equal(await dispatch(), false);
        await service.refresh(scope);
        const recovered = await get();
        assert.equal(recovered.revision, 1);
        assert.equal(ledger.get(scope, requirementId).runId, runId);
        if (point === "claim") {
          assert.equal(recovered.status, "blocked");
          assert.equal(recovered.nextAction, "reconcile");
          assert.equal(recovered.criteria[0].local.status, "unknown");
          const errors = await client.request({ op: "exceptions", requirementId, revision: 1 });
          assert.equal(errors.body.items[0].category, "needs_reconciliation");
          const revise = await client.request({ ...submit, op: "revise", expectedRevision: 1, idempotencyKey: "retry" });
          assert.equal(revise.body.code, "needs_reconciliation");
        } else {
          assert.equal(recovered.status, "completed");
          const row = recovered.criteria[0];
          assert.equal(row.runId, runId);
          assert.equal(row.receiptDigest, digest(receipt));
          assert.equal(row.criterionId, "greeting");
          assert.equal(row.local.status, "passed");
          assert.match(row.local.evidenceRef, /^[a-f0-9]{64}$/);
          assert.equal(row.live.status, "unknown");
          assert.equal(row.delivery.status, "unknown");
        }
        assert.equal((await client.request(submit)).body.revision, 1);
        assert.equal(await dispatch(), false);
        await service.refresh(scope);
        assert.deepEqual(await get(), recovered);
        assert.equal(start.mock.callCount(), 0);
        assert.deepEqual(sessions(), ids);
      } finally {
        await service.close();
      }
    });
  }
}
