import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { normalizeChildEnv } from "../exec/silent-exec.js";
import { defaultFactoryHomeDir, findPackageRoot } from "../kernel/registry.js";
import type { DaemonDescriptor, DaemonStatusView } from "../types.js";
import { inspectDaemonLock, isPidAlive, resolveDaemonLockPath } from "./lock.js";
import { inspectVersionCoherence, recordVersionSnapshot } from "./version.js";

export interface StartDaemonDetachedOptions {
  homeDir?: string;
  host?: string;
  port?: number;
  entryPath?: string;
  waitReadyMs?: number;
  watchdogSilentTimeoutMs?: number;
  env?: Record<string, string | undefined>;
}

export interface StopDaemonResult {
  stopped: boolean;
  alreadyStopped: boolean;
  method: "none" | "http_shutdown" | "sigterm" | "sigkill" | "stale_cleanup";
  pid: number | null;
  descriptorRemoved: boolean;
  lockRemoved: boolean;
  error?: string;
}

export interface RestartDaemonOptions extends StartDaemonDetachedOptions {
  stopTimeoutMs?: number;
  forceKillOnTimeout?: boolean;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function resolveDaemonDescriptorPath(homeDir?: string): string {
  return path.join(path.resolve(homeDir ?? defaultFactoryHomeDir()), "daemon.json");
}

export function readDaemonDescriptor(homeDir?: string): DaemonDescriptor | null {
  const descriptorPath = resolveDaemonDescriptorPath(homeDir);
  if (!fs.existsSync(descriptorPath)) return null;
  try {
    const raw = fs.readFileSync(descriptorPath, "utf8").trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DaemonDescriptor>;
    if (
      typeof parsed.pid !== "number" ||
      !Number.isSafeInteger(parsed.pid) ||
      typeof parsed.host !== "string" ||
      typeof parsed.port !== "number" ||
      typeof parsed.url !== "string" ||
      typeof parsed.token !== "string"
    ) {
      return null;
    }
    return {
      pid: parsed.pid,
      host: parsed.host,
      port: parsed.port,
      url: parsed.url,
      wsUrl: typeof parsed.wsUrl === "string" ? parsed.wsUrl : parsed.url.replace(/^http/i, "ws") + "/api/v1/ws",
      token: parsed.token,
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
      homeDir: typeof parsed.homeDir === "string" ? parsed.homeDir : path.resolve(homeDir ?? defaultFactoryHomeDir()),
      ...(typeof parsed.version === "string" ? { version: parsed.version } : {}),
      ...(typeof parsed.buildHash === "string" ? { buildHash: parsed.buildHash } : {}),
      ...(typeof parsed.packageRoot === "string" ? { packageRoot: parsed.packageRoot } : {}),
      ...(typeof parsed.entryPath === "string" ? { entryPath: parsed.entryPath } : {}),
    };
  } catch {
    return null;
  }
}

export async function getDaemonStatus(
  homeDir?: string,
  opts?: {
    includeCoherence?: boolean;
    timeoutMs?: number;
    probeRemotePeers?: boolean;
    packageRoot?: string;
  }
): Promise<DaemonStatusView> {
  const resolvedHome = path.resolve(homeDir ?? defaultFactoryHomeDir());
  const descriptorPath = resolveDaemonDescriptorPath(resolvedHome);
  const lockPath = resolveDaemonLockPath(resolvedHome);
  const desc = readDaemonDescriptor(resolvedHome);
  const lock = inspectDaemonLock(resolvedHome);
  const timeoutMs = opts?.timeoutMs ?? 2000;

  const pid = desc?.pid ?? lock.record?.pid ?? null;
  const pidAlive = pid !== null ? isPidAlive(pid) : false;

  let health: Record<string, unknown> | null = null;
  let healthError: string | undefined;

  if (desc?.url) {
    try {
      const resp = await fetch(`${desc.url.replace(/\/+$/, "")}/api/v1/health`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (resp.ok) {
        health = (await resp.json()) as Record<string, unknown>;
      } else {
        healthError = `Health check returned HTTP ${resp.status}`;
      }
    } catch (err) {
      healthError = err instanceof Error ? err.message : String(err);
    }
  }

  const healthy = Boolean(health && health.ok === true);
  const running = healthy || pidAlive;

  const coherence =
    opts?.includeCoherence !== false
      ? await inspectVersionCoherence({
          homeDir: resolvedHome,
          packageRoot: opts?.packageRoot,
          probeRemotePeers: opts?.probeRemotePeers ?? false,
          fetchTimeoutMs: timeoutMs,
        })
      : undefined;

  return {
    running,
    healthy,
    homeDir: resolvedHome,
    descriptorPath,
    lockPath,
    pid,
    pidAlive,
    ...(desc ? { host: desc.host, port: desc.port, url: desc.url, wsUrl: desc.wsUrl, startedAt: desc.startedAt } : {}),
    version:
      (health && typeof health.version === "string" ? health.version : undefined) ??
      desc?.version ??
      lock.record?.version,
    buildHash:
      (health && typeof health.buildHash === "string" ? health.buildHash : undefined) ??
      desc?.buildHash,
    packageRoot:
      (health && typeof health.packageRoot === "string" ? health.packageRoot : undefined) ??
      desc?.packageRoot,
    entryPath: desc?.entryPath,
    lockPresent: lock.exists,
    lockStale: lock.stale,
    ...(lock.record ? { lockPid: lock.record.pid, lockNonce: lock.record.nonce } : {}),
    health,
    ...(coherence ? { coherence } : {}),
    ...(healthError && !healthy && running ? { error: healthError } : {}),
  };
}

function cleanupStaleFilesForDeadPid(homeDir: string, deadPid: number | null): {
  descriptorRemoved: boolean;
  lockRemoved: boolean;
} {
  let descriptorRemoved = false;
  let lockRemoved = false;

  const descPath = resolveDaemonDescriptorPath(homeDir);
  if (fs.existsSync(descPath)) {
    try {
      const cur = readDaemonDescriptor(homeDir);
      if (!cur || deadPid === null || (cur.pid === deadPid && !isPidAlive(cur.pid))) {
        fs.unlinkSync(descPath);
        descriptorRemoved = true;
      }
    } catch {
      // ignore
    }
  }

  const lock = inspectDaemonLock(homeDir);
  if (lock.exists && lock.stale) {
    try {
      if (!lock.record || deadPid === null || lock.record.pid === deadPid) {
        fs.unlinkSync(lock.lockPath);
        lockRemoved = true;
      }
    } catch {
      // ignore
    }
  }

  return { descriptorRemoved, lockRemoved };
}

export async function stopDaemon(
  homeDir?: string,
  opts?: { timeoutMs?: number; forceKillOnTimeout?: boolean }
): Promise<StopDaemonResult> {
  const resolvedHome = path.resolve(homeDir ?? defaultFactoryHomeDir());
  const timeoutMs = opts?.timeoutMs ?? 8000;
  const desc = readDaemonDescriptor(resolvedHome);
  const lock = inspectDaemonLock(resolvedHome);
  const pid = desc?.pid ?? lock.record?.pid ?? null;

  if (!desc && !lock.exists) {
    return {
      stopped: true,
      alreadyStopped: true,
      method: "none",
      pid: null,
      descriptorRemoved: false,
      lockRemoved: false,
    };
  }

  if (pid !== null && !isPidAlive(pid)) {
    const cleaned = cleanupStaleFilesForDeadPid(resolvedHome, pid);
    return {
      stopped: true,
      alreadyStopped: true,
      method: "stale_cleanup",
      pid,
      ...cleaned,
    };
  }

  let method: StopDaemonResult["method"] = "none";
  const deadline = Date.now() + timeoutMs;

  if (desc?.url && desc?.token) {
    try {
      const resp = await fetch(`${desc.url.replace(/\/+$/, "")}/api/v1/daemon/shutdown`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${desc.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(Math.min(timeoutMs, 4000)),
      });
      if (resp.ok || resp.status === 202) {
        method = "http_shutdown";
        while (Date.now() < deadline) {
          const alive = pid !== null && pid !== process.pid ? isPidAlive(pid) : false;
          const lockNow = inspectDaemonLock(resolvedHome);
          if (!alive && !lockNow.exists) {
            return {
              stopped: true,
              alreadyStopped: false,
              method,
              pid,
              descriptorRemoved: !fs.existsSync(resolveDaemonDescriptorPath(resolvedHome)),
              lockRemoved: true,
            };
          }
          await sleepMs(75);
        }
      }
    } catch {
      // Fall through to signal fallback
    }
  }

  if (pid !== null && pid !== process.pid && isPidAlive(pid)) {
    try {
      process.kill(pid, "SIGTERM");
      method = "sigterm";
    } catch {
      // ignore
    }
    const sigtermDeadline = Math.min(deadline, Date.now() + 2500);
    while (Date.now() < sigtermDeadline) {
      if (!isPidAlive(pid)) break;
      await sleepMs(75);
    }
  }

  if (pid !== null && pid !== process.pid && isPidAlive(pid) && opts?.forceKillOnTimeout !== false) {
    try {
      process.kill(pid, "SIGKILL");
      method = "sigkill";
    } catch {
      // ignore
    }
    const killDeadline = Date.now() + 2000;
    while (Date.now() < killDeadline) {
      if (!isPidAlive(pid)) break;
      await sleepMs(75);
    }
  }

  const stillAlive = pid !== null && pid !== process.pid ? isPidAlive(pid) : false;
  if (!stillAlive) {
    const cleaned = cleanupStaleFilesForDeadPid(resolvedHome, pid);
    return {
      stopped: true,
      alreadyStopped: false,
      method: method === "none" ? "stale_cleanup" : method,
      pid,
      ...cleaned,
    };
  }

  return {
    stopped: false,
    alreadyStopped: false,
    method,
    pid,
    descriptorRemoved: false,
    lockRemoved: false,
    error: `Daemon process ${pid} did not exit within ${timeoutMs}ms`,
  };
}

export async function startDaemonDetached(
  opts?: StartDaemonDetachedOptions
): Promise<DaemonStatusView> {
  const homeDir = path.resolve(opts?.homeDir ?? defaultFactoryHomeDir());
  const host = opts?.host ?? "127.0.0.1";
  const port = opts?.port ?? 18920;
  const waitReadyMs = opts?.waitReadyMs ?? 10_000;

  const existingLock = inspectDaemonLock(homeDir);
  if (existingLock.exists && !existingLock.stale && existingLock.record) {
    throw new Error(
      `Software Factory daemon is already running (pid=${existingLock.record.pid}, version=${existingLock.record.version}).`
    );
  }

  const entryPath = path.resolve(
    opts?.entryPath ?? path.join(findPackageRoot(), "dist", "src", "cli.js")
  );
  if (!fs.existsSync(entryPath)) {
    throw new Error(`Daemon CLI entry not found at '${entryPath}'. Run 'pnpm run build' first.`);
  }

  fs.mkdirSync(homeDir, { recursive: true });
  const args = [
    entryPath,
    "serve",
    "--home",
    homeDir,
    "--host",
    host,
    "--port",
    String(port),
    ...(opts?.watchdogSilentTimeoutMs !== undefined
      ? ["--watchdog-silent-timeout-ms", String(opts.watchdogSilentTimeoutMs)]
      : []),
  ];

  const child = spawn(process.execPath, args, {
    detached: true,
    windowsHide: true,
    stdio: "ignore",
    env: normalizeChildEnv(opts?.env),
  });
  child.unref();

  const childPid = child.pid;
  const deadline = Date.now() + waitReadyMs;
  while (Date.now() < deadline) {
    const desc = readDaemonDescriptor(homeDir);
    if (desc && (!childPid || desc.pid === childPid)) {
      try {
        const resp = await fetch(`${desc.url.replace(/\/+$/, "")}/api/v1/health`, {
          signal: AbortSignal.timeout(1500),
        });
        if (resp.ok) {
          try {
            recordVersionSnapshot({
              homeDir,
              packageRoot: desc.packageRoot,
              source: "daemon_start",
              note: `Daemon started (pid=${desc.pid}, port=${desc.port})`,
            });
          } catch {
            // Non-fatal if history write fails
          }
          return await getDaemonStatus(homeDir, { includeCoherence: false });
        }
      } catch {
        // Server still starting
      }
    }
    if (childPid && !isPidAlive(childPid)) {
      throw new Error(`Detached daemon process (pid=${childPid}) exited before becoming healthy.`);
    }
    await sleepMs(100);
  }

  throw new Error(`Timed out after ${waitReadyMs}ms waiting for daemon to become healthy.`);
}

export async function restartDaemon(
  opts?: RestartDaemonOptions
): Promise<{ stopped: StopDaemonResult; status: DaemonStatusView }> {
  const homeDir = path.resolve(opts?.homeDir ?? defaultFactoryHomeDir());
  const prevDesc = readDaemonDescriptor(homeDir);
  const host = opts?.host ?? prevDesc?.host ?? "127.0.0.1";
  const port = opts?.port ?? prevDesc?.port ?? 18920;

  const stopped = await stopDaemon(homeDir, {
    timeoutMs: opts?.stopTimeoutMs,
    forceKillOnTimeout: opts?.forceKillOnTimeout,
  });
  if (!stopped.stopped) {
    throw new Error(stopped.error ?? "Failed to stop existing daemon before restart.");
  }

  const status = await startDaemonDetached({
    homeDir,
    host,
    port,
    entryPath: opts?.entryPath,
    waitReadyMs: opts?.waitReadyMs,
    watchdogSilentTimeoutMs: opts?.watchdogSilentTimeoutMs,
    env: opts?.env,
  });

  if (!status.healthy) {
    throw new Error("Restarted daemon did not pass health verification.");
  }

  return { stopped, status };
}
