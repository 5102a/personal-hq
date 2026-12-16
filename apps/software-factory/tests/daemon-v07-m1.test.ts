import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { execSilent } from "../src/exec/silent-exec.js";
import {
  DaemonLockError,
  acquireDaemonLock,
  computeBuildFingerprint,
  createFactoryKernel,
  getDaemonStatus,
  inspectDaemonLock,
  inspectVersionCoherence,
  planUpgradeOrRollback,
  readDaemonDescriptor,
  readVersionHistory,
  recordVersionSnapshot,
  restartDaemon,
  rollbackVersion,
  startDaemonDetached,
  stopDaemon,
} from "../src/kernel/index.js";
import { handleMcpJsonRpc } from "../src/mcp/handler.js";
import { startFactoryServer } from "../src/server/index.js";

function createFakePackageRoot(baseDir: string, version: string, cliBody: string, htmlBody: string): string {
  const pkgRoot = path.join(baseDir, `pkg-${version}`);
  fs.mkdirSync(path.join(pkgRoot, "dist", "src"), { recursive: true });
  fs.mkdirSync(path.join(pkgRoot, "web"), { recursive: true });
  fs.writeFileSync(
    path.join(pkgRoot, "package.json"),
    JSON.stringify({ name: "@5102a/software-factory", version }, null, 2),
    "utf8"
  );
  fs.writeFileSync(path.join(pkgRoot, "dist", "src", "cli.js"), cliBody, "utf8");
  fs.writeFileSync(path.join(pkgRoot, "web", "index.html"), htmlBody, "utf8");
  return pkgRoot;
}

describe("v0.7-M1: Single-Instance Daemon, Graceful Restart & Multi-End Version Coherence", () => {
  it("enforces single-instance daemon.lock, recovers stale locks, and releases safely by pid+nonce", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-m1-lock-"));
    try {
      const homeDir = path.join(tmp, "sf-home");
      const lock1 = acquireDaemonLock(homeDir, { version: "0.6.0" });
      assert.equal(fs.existsSync(lock1.lockPath), true);
      assert.equal(lock1.record.pid, process.pid);
      assert.ok(lock1.record.nonce);

      // Duplicate live lock must fail clearly
      assert.throws(
        () => acquireDaemonLock(homeDir, { version: "0.6.0" }),
        (err: unknown) => err instanceof DaemonLockError && /already running/i.test(err.message)
      );

      // Safe release must NOT unlink a lock owned by a different nonce
      const saved = lock1.record;
      fs.writeFileSync(
        lock1.lockPath,
        JSON.stringify({ ...saved, nonce: "different-nonce" }),
        "utf8"
      );
      lock1.release();
      assert.equal(fs.existsSync(lock1.lockPath), true, "release must not delete lock with mismatched nonce");

      // Simulate stale lock from a dead PID (spawn a quick exited node process so PID is guaranteed dead)
      const exited = await execSilent({
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
        mode: "node-hidden",
        timeoutSec: 5,
      });
      assert.equal(exited.exitCode, 0);

      fs.writeFileSync(
        lock1.lockPath,
        JSON.stringify({
          pid: 99999991,
          nonce: "dead-nonce",
          startedAt: new Date(Date.now() - 60_000).toISOString(),
          version: "0.5.0",
        }),
        "utf8"
      );
      const staleInspection = inspectDaemonLock(homeDir);
      assert.equal(staleInspection.exists, true);
      assert.equal(staleInspection.stale, true);

      const lock2 = acquireDaemonLock(homeDir, { version: "0.6.0" });
      assert.equal(lock2.record.pid, process.pid);
      assert.notEqual(lock2.record.nonce, "dead-nonce");
      lock2.release();
      assert.equal(fs.existsSync(lock2.lockPath), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("populates extended DaemonDescriptor and /api/v1/health and rejects duplicate live server", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-m1-server-"));
    const homeDir = path.join(tmp, "sf-home");
    const kernel1 = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
    const server1 = await startFactoryServer({ kernel: kernel1, host: "127.0.0.1", port: 0 });

    try {
      const desc = readDaemonDescriptor(homeDir);
      assert.ok(desc);
      assert.equal(desc.pid, process.pid);
      assert.ok(desc.version);
      assert.ok(desc.buildHash);
      assert.ok(desc.packageRoot);
      assert.ok(desc.entryPath);

      const healthResp = await fetch(`${server1.url}/api/v1/health`);
      assert.equal(healthResp.status, 200);
      const health = (await healthResp.json()) as Record<string, unknown>;
      assert.equal(health.ok, true);
      assert.equal(health.version, desc.version);
      assert.equal(health.buildHash, desc.buildHash);
      assert.equal(health.packageRoot, desc.packageRoot);
      assert.ok(typeof health.webVersion === "string" && health.webVersion.length > 0);

      // Duplicate live server on same homeDir must fail with DaemonLockError
      const kernel2 = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
      await assert.rejects(
        () => startFactoryServer({ kernel: kernel2, host: "127.0.0.1", port: 0 }),
        (err: unknown) => err instanceof DaemonLockError && /already running/i.test(err.message)
      );

      // Ephemeral server with writeDescriptor: false is still allowed on same homeDir
      const serverNoDesc = await startFactoryServer({
        kernel: kernel2,
        host: "127.0.0.1",
        port: 0,
        writeDescriptor: false,
      });
      await serverNoDesc.close();

      // Backward compatibility: legacy v0.5/v0.6 daemon.json without extended fields still parses
      const legacyHome = path.join(tmp, "legacy-home");
      fs.mkdirSync(legacyHome, { recursive: true });
      fs.writeFileSync(
        path.join(legacyHome, "daemon.json"),
        JSON.stringify({
          pid: 12345,
          host: "127.0.0.1",
          port: 18920,
          url: "http://127.0.0.1:18920",
          wsUrl: "ws://127.0.0.1:18920/api/v1/ws",
          token: "legacy-token",
          startedAt: "2026-01-01T00:00:00.000Z",
          homeDir: legacyHome,
        }),
        "utf8"
      );
      const legacyDesc = readDaemonDescriptor(legacyHome);
      assert.ok(legacyDesc);
      assert.equal(legacyDesc.token, "legacy-token");
      assert.equal(legacyDesc.version, undefined);
    } finally {
      await server1.close();
      assert.equal(fs.existsSync(path.join(homeDir, "daemon.lock")), false);
      assert.equal(fs.existsSync(path.join(homeDir, "daemon.json")), false);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fingerprints nested runtime modules and served assets even when both entry points stay unchanged", t => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-build-id-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const root = createFakePackageRoot(tmp, "0.9.0", "cli", "shell");
    const modules = path.join(root, "dist", "src", "trace");
    fs.mkdirSync(modules);
    const baseline = computeBuildFingerprint(root);
    fs.writeFileSync(path.join(modules, "analytics.js"), "first");
    const runtime = computeBuildFingerprint(root);
    assert.notEqual(runtime.buildHash, baseline.buildHash);
    assert.equal(runtime.webVersion, baseline.webVersion);
    fs.writeFileSync(path.join(modules, "analytics.js.map"), "source paths are not runtime files");
    assert.equal(computeBuildFingerprint(root).buildHash, runtime.buildHash);
    fs.writeFileSync(path.join(modules, "project.js"), "shared");
    const shared = computeBuildFingerprint(root);
    assert.notEqual(shared.webVersion, runtime.webVersion);
    fs.writeFileSync(path.join(root, "web", "trace.js"), "new");
    const ui = computeBuildFingerprint(root);
    assert.notEqual(ui.webVersion, shared.webVersion);
    assert.notEqual(ui.buildHash, shared.buildHash);
    fs.writeFileSync(path.join(root, "web", "trace.js"), "alt");
    const changed = computeBuildFingerprint(root);
    assert.notEqual(changed.webVersion, ui.webVersion);
    const moved = path.join(tmp, "relocated");
    fs.renameSync(root, moved);
    assert.equal(computeBuildFingerprint(moved).buildHash, changed.buildHash);
  });

  it("computes deterministic build fingerprints and detects version mismatches across daemon/web/cli/peers", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-m1-coherence-"));
    const homeDir = path.join(tmp, "sf-home");
    fs.mkdirSync(homeDir, { recursive: true });

    const pkgRoot = createFakePackageRoot(tmp, "0.7.0", "console.log('cli-v1');\n", "<html>v1</html>");
    const fp1 = computeBuildFingerprint(pkgRoot);
    const fp2 = computeBuildFingerprint(pkgRoot);
    assert.equal(fp1.buildHash, fp2.buildHash);
    assert.equal(fp1.version, "0.7.0");

    // Mutating web/index.html changes buildHash and webVersion deterministically
    const pkgRootChanged = createFakePackageRoot(tmp, "0.7.0-alt", "console.log('cli-v1');\n", "<html>v2</html>");
    const fpChanged = computeBuildFingerprint(pkgRootChanged);
    assert.notEqual(fp1.buildHash, fpChanged.buildHash);
    assert.notEqual(fp1.webVersion, fpChanged.webVersion);

    // Mock live daemon reporting mismatched version, buildHash, and webVersion
    const mockDaemon = http.createServer((req, res) => {
      if (req.url === "/api/v1/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            version: "0.6.0",
            buildHash: "old-hash-000",
            webVersion: "0.6.0+staleweb",
            packageRoot: "/old/path",
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockDaemon.listen(0, "127.0.0.1", () => resolve()));
    try {
      const addr = mockDaemon.address() as { port: number };
      fs.writeFileSync(
        path.join(homeDir, "daemon.json"),
        JSON.stringify({
          pid: process.pid,
          host: "127.0.0.1",
          port: addr.port,
          url: `http://127.0.0.1:${addr.port}`,
          wsUrl: `ws://127.0.0.1:${addr.port}/api/v1/ws`,
          token: "tok",
          startedAt: new Date().toISOString(),
          homeDir,
          version: "0.6.0",
        }),
        "utf8"
      );

      // Case 1: Mismatches across daemon, web, global CLI, and online remote peer
      const mismatchReport = await inspectVersionCoherence({
        homeDir,
        packageRoot: pkgRoot,
        probeGlobalCli: async () => ({
          found: true,
          path: "/usr/local/bin/sf",
          version: "0.5.9",
          buildHash: "cli-old",
        }),
        aetherHubClient: {
          checkHealth: async () => ({
            online: true,
            descriptorPath: "mock",
            baseUrl: "http://127.0.0.1:9",
            deviceName: "mock-hub",
          }),
          discoverPeers: async () => [
            {
              peer_id: "peer-1",
              peer_label: "peer-alpha",
              discovery_enabled: true,
              online: true,
              agents: [],
              sfVersion: "0.6.1",
            } as never,
          ],
        },
      });

      assert.equal(mismatchReport.coherent, false);
      const mismatchKinds = new Set(mismatchReport.mismatches.map((m) => m.kind));
      assert.ok(mismatchKinds.has("running_daemon"));
      assert.ok(mismatchKinds.has("web_assets"));
      assert.ok(mismatchKinds.has("global_cli"));
      assert.ok(mismatchKinds.has("remote_peer"));

      // Case 2: Graceful "unknown" when global CLI absent and "offline" in local-only mode
      fs.unlinkSync(path.join(homeDir, "daemon.json"));
      const cleanReport = await inspectVersionCoherence({
        homeDir,
        packageRoot: pkgRoot,
        transportMode: "local-only",
        probeGlobalCli: async () => ({ found: false, detail: "not on PATH" }),
      });
      assert.equal(cleanReport.coherent, true);
      assert.equal(cleanReport.mismatches.length, 0);
      assert.equal(
        cleanReport.targets.find((t) => t.kind === "global_cli")?.status,
        "unknown"
      );
      assert.equal(
        cleanReport.targets.find((t) => t.kind === "remote_peer")?.status,
        "offline"
      );
    } finally {
      await new Promise<void>((resolve) => mockDaemon.close(() => resolve()));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("manages local version history, upgrade/rollback planning, and guarded HTTP upgrade/rollback endpoints", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-m1-history-"));
    const homeDir = path.join(tmp, "sf-home");
    const pkgV1 = createFakePackageRoot(tmp, "0.6.0", "console.log('1');\n", "<html>1</html>");
    const pkgV2 = createFakePackageRoot(tmp, "0.7.0", "console.log('2');\n", "<html>2</html>");

    const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
    const server = await startFactoryServer({ kernel, host: "127.0.0.1", port: 0 });

    try {
      const snap1 = recordVersionSnapshot({
        homeDir,
        packageRoot: pkgV1,
        note: "initial v0.6.0",
        source: "manual",
      });
      const snap2 = recordVersionSnapshot({
        homeDir,
        packageRoot: pkgV2,
        note: "upgraded v0.7.0",
        source: "manual",
      });
      assert.equal(readVersionHistory(homeDir).entries.length, 2);
      assert.equal(readVersionHistory(homeDir).currentId, snap2.snapshot.id);

      const dryPlan = planUpgradeOrRollback({
        homeDir,
        packageRoot: pkgV2,
        action: "rollback",
      });
      assert.equal(dryPlan.feasible, true);
      assert.equal(dryPlan.targetSnapshotId, snap1.snapshot.id);
      assert.equal(dryPlan.requiresDaemonRestart, true);

      const rbDry = rollbackVersion({ homeDir, packageRoot: pkgV2, dryRun: true });
      assert.equal(rbDry.dryRun, true);
      assert.equal(readVersionHistory(homeDir).currentId, snap2.snapshot.id);

      // HTTP GET /api/v1/version/check
      const checkResp = await fetch(`${server.url}/api/v1/version/check?peers=0`);
      assert.equal(checkResp.status, 200);
      const checkJson = (await checkResp.json()) as { localVersion: string; targets: unknown[] };
      assert.ok(checkJson.localVersion);
      assert.ok(Array.isArray(checkJson.targets));

      // HTTP POST /api/v1/version/upgrade requires auth and explicit confirm: true for mutations
      const unauthResp = await fetch(`${server.url}/api/v1/version/upgrade`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "plan" }),
      });
      assert.equal(unauthResp.status, 401);

      const unconfirmedRollback = await fetch(`${server.url}/api/v1/version/upgrade`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${server.token}`,
        },
        body: JSON.stringify({ action: "rollback" }),
      });
      assert.equal(unconfirmedRollback.status, 400);

      const confirmedRollback = await fetch(`${server.url}/api/v1/version/upgrade`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${server.token}`,
        },
        body: JSON.stringify({ action: "rollback", confirm: true, targetId: snap1.snapshot.id }),
      });
      assert.equal(confirmedRollback.status, 200);
      const rbBody = (await confirmedRollback.json()) as {
        mutated: boolean;
        rolledBackTo: { id: string };
        restartRequired: boolean;
      };
      assert.equal(rbBody.mutated, true);
      assert.equal(rbBody.rolledBackTo.id, snap1.snapshot.id);
      assert.equal(rbBody.restartRequired, true);
      assert.equal(readVersionHistory(homeDir).currentId, snap1.snapshot.id);

      // MCP read-only tools sf_daemon_status & sf_version_check
      const mcpStatus = await handleMcpJsonRpc(kernel, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sf_daemon_status", arguments: { includeCoherence: false } },
      });
      assert.ok(mcpStatus?.result);
      const statusStructured = (mcpStatus.result as { structuredContent: { running: boolean; healthy: boolean } }).structuredContent;
      assert.equal(statusStructured.running, true);
      assert.equal(statusStructured.healthy, true);

      const mcpVer = await handleMcpJsonRpc(kernel, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sf_version_check", arguments: { probeRemotePeers: false } },
      });
      assert.ok(mcpVer?.result);
      const verStructured = (mcpVer.result as { structuredContent: { localVersion: string; targets: unknown[] } }).structuredContent;
      assert.ok(verStructured.localVersion);
      assert.ok(verStructured.targets.length >= 4);
    } finally {
      await server.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("supports detached start, graceful restart, authenticated shutdown, and CLI commands without popups", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-m1-lifecycle-"));
    const homeDir = path.join(tmp, "sf-home");
    const cliEntry = computeBuildFingerprint().cliEntryPath;

    try {
      const started = await startDaemonDetached({
        homeDir,
        host: "127.0.0.1",
        port: 0,
        waitReadyMs: 10_000,
      });
      assert.equal(started.running, true);
      assert.equal(started.healthy, true);
      assert.ok(started.pid && started.pid !== process.pid);
      const firstPid = started.pid;

      // Duplicate detached start must be rejected by single-instance lock check
      await assert.rejects(
        () =>
          startDaemonDetached({
            homeDir,
            host: "127.0.0.1",
            port: 0,
            entryPath: cliEntry,
          }),
        /already running/i
      );

      // CLI `sf daemon status` & `sf version check` & `sf --version`
      const cliStatus = await execSilent({
        command: process.execPath,
        args: [cliEntry, "daemon", "status", "--home", homeDir, "--no-coherence", "--json"],
        mode: "node-hidden",
        timeoutSec: 10,
      });
      assert.equal(cliStatus.exitCode, 0);
      const parsedStatus = JSON.parse(cliStatus.stdout) as { running: boolean; pid: number };
      assert.equal(parsedStatus.running, true);
      assert.equal(parsedStatus.pid, firstPid);

      const cliVer = await execSilent({
        command: process.execPath,
        args: [cliEntry, "--version", "--json"],
        mode: "node-hidden",
        timeoutSec: 10,
      });
      assert.equal(cliVer.exitCode, 0);
      assert.ok(JSON.parse(cliVer.stdout).version);

      const cliVerCheck = await execSilent({
        command: process.execPath,
        args: [cliEntry, "version", "check", "--home", homeDir, "--no-peers", "--json"],
        mode: "node-hidden",
        timeoutSec: 10,
      });
      assert.equal(cliVerCheck.exitCode, 0);
      const parsedVerCheck = JSON.parse(cliVerCheck.stdout) as { localVersion: string; targets: unknown[] };
      assert.ok(parsedVerCheck.localVersion);
      assert.ok(parsedVerCheck.targets.length >= 4);

      const cliVerHist = await execSilent({
        command: process.execPath,
        args: [cliEntry, "version", "history", "--home", homeDir, "--record", "--note", "cli-test", "--json"],
        mode: "node-hidden",
        timeoutSec: 10,
      });
      assert.equal(cliVerHist.exitCode, 0);
      assert.ok(JSON.parse(cliVerHist.stdout).snapshot?.id);

      const cliVerRbDry = await execSilent({
        command: process.execPath,
        args: [cliEntry, "version", "rollback", "--home", homeDir, "--dry-run", "--json"],
        mode: "node-hidden",
        timeoutSec: 10,
      });
      assert.equal(cliVerRbDry.exitCode, 0);
      assert.equal(JSON.parse(cliVerRbDry.stdout).dryRun, true);

      // Graceful restart -> new PID, healthy, single-instance lock updated
      const restarted = await restartDaemon({
        homeDir,
        port: 0,
        entryPath: cliEntry,
        waitReadyMs: 10_000,
      });
      assert.equal(restarted.stopped.stopped, true);
      assert.equal(restarted.stopped.method, "http_shutdown");
      assert.equal(restarted.status.running, true);
      assert.equal(restarted.status.healthy, true);
      assert.ok(restarted.status.pid && restarted.status.pid !== firstPid);

      // Graceful stop via authenticated POST /api/v1/daemon/shutdown
      const stopped = await stopDaemon(homeDir, { timeoutMs: 8000 });
      assert.equal(stopped.stopped, true);
      assert.equal(stopped.method, "http_shutdown");

      const afterStop = await getDaemonStatus(homeDir, { includeCoherence: false });
      assert.equal(afterStop.running, false);
      assert.equal(afterStop.lockPresent, false);
    } finally {
      await stopDaemon(homeDir, { timeoutMs: 3000 }).catch(() => undefined);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
