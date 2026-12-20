import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { defaultFactoryHomeDir, getPackageVersion } from "../kernel/registry.js";

export interface DaemonLockRecord {
  pid: number;
  nonce: string;
  startedAt: string;
  version: string;
}

export interface DaemonLockHandle {
  lockPath: string;
  record: DaemonLockRecord;
  release(): void;
}

export interface DaemonLockInspection {
  lockPath: string;
  exists: boolean;
  record: DaemonLockRecord | null;
  pidAlive: boolean;
  stale: boolean;
}

export class DaemonLockError extends Error {
  constructor(
    message: string,
    readonly existingLock?: DaemonLockRecord | null
  ) {
    super(message);
    this.name = "DaemonLockError";
  }
}

export function resolveDaemonLockPath(homeDir?: string): string {
  return path.join(path.resolve(homeDir ?? defaultFactoryHomeDir()), "daemon.lock");
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    return false;
  }
}

export function readDaemonLock(lockPath: string): DaemonLockRecord | null {
  if (!fs.existsSync(lockPath)) return null;
  try {
    const raw = fs.readFileSync(lockPath, "utf8").trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DaemonLockRecord>;
    if (
      typeof parsed.pid !== "number" ||
      !Number.isSafeInteger(parsed.pid) ||
      parsed.pid <= 0 ||
      typeof parsed.nonce !== "string" ||
      !parsed.nonce
    ) {
      return null;
    }
    return {
      pid: parsed.pid,
      nonce: parsed.nonce,
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
      version: typeof parsed.version === "string" ? parsed.version : "0.0.0",
    };
  } catch {
    return null;
  }
}

export function inspectDaemonLock(homeDir?: string): DaemonLockInspection {
  const lockPath = resolveDaemonLockPath(homeDir);
  if (!fs.existsSync(lockPath)) {
    return {
      lockPath,
      exists: false,
      record: null,
      pidAlive: false,
      stale: false,
    };
  }
  const record = readDaemonLock(lockPath);
  const pidAlive = record ? isPidAlive(record.pid) : false;
  return {
    lockPath,
    exists: true,
    record,
    pidAlive,
    stale: !pidAlive,
  };
}

const sleepBuf = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  Atomics.wait(sleepBuf, 0, 0, ms);
}

const releasePause = new Int32Array(new SharedArrayBuffer(4));
const releaseAttemptsPerBurst = 16;
const releaseRetryDelaysMs = [2, 4, 8, 16, 32, 64];

// Windows can briefly deny unlink while another handle closes. Retry only the
// removal of the same lock file with bounded backoff; ENOENT means already gone.
function unlinkLockFile(lockPath: string): void {
  const deadline = performance.now() + 350;
  for (let attempt = 1; ; attempt++) {
    try {
      fs.unlinkSync(lockPath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") return;
      if (performance.now() >= deadline || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) {
        throw error;
      }
      if (attempt % releaseAttemptsPerBurst === 0) {
        const delay = releaseRetryDelaysMs[attempt / releaseAttemptsPerBurst - 1];
        if (delay === undefined || performance.now() + delay > deadline) throw error;
        Atomics.wait(releasePause, 0, 0, delay);
      }
    }
  }
}

export function acquireDaemonLock(
  homeDir?: string,
  opts?: {
    version?: string;
    pid?: number;
    nonce?: string;
    startedAt?: string;
  }
): DaemonLockHandle {
  const lockPath = resolveDaemonLockPath(homeDir);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  const record: DaemonLockRecord = {
    pid: opts?.pid ?? process.pid,
    nonce: opts?.nonce ?? crypto.randomUUID(),
    startedAt: opts?.startedAt ?? new Date().toISOString(),
    version: opts?.version ?? getPackageVersion(),
  };

  const payload = JSON.stringify(record, null, 2) + "\n";
  const tempPath = `${lockPath}.tmp.${record.pid}.${record.nonce}`;

  for (let attempt = 0; attempt < 8; attempt++) {
    fs.writeFileSync(tempPath, payload, { flag: "wx", encoding: "utf8" });
    try {
      fs.linkSync(tempPath, lockPath);
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // ignore temp cleanup failure after link succeeded
      }

      let released = false;
      return {
        lockPath,
        record,
        release(): void {
          if (released) return;
          const current = readDaemonLock(lockPath);
          if (!current) {
            if (!fs.existsSync(lockPath)) {
              released = true;
              return;
            }
            throw new DaemonLockError(
              `Unable to verify daemon lock ownership while releasing: ${lockPath}`,
              null
            );
          }
          if (current.pid !== record.pid || current.nonce !== record.nonce) {
            released = true;
            return;
          }
          try {
            unlinkLockFile(lockPath);
            released = true;
          } catch (error) {
            const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown";
            throw new DaemonLockError(
              `Failed to release daemon lock (${code}): ${lockPath}`,
              current
            );
          }
        },
      };
    } catch (err) {
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch {
        // ignore
      }

      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST") {
        throw err;
      }

      const existing = readDaemonLock(lockPath);
      if (existing && isPidAlive(existing.pid)) {
        throw new DaemonLockError(
          `Software Factory daemon is already running (pid=${existing.pid}, version=${existing.version}, startedAt=${existing.startedAt}). Lock: ${lockPath}`,
          existing
        );
      }

      // Stale lock recovery under an atomic reclaim directory guard
      const reclaimDir = `${lockPath}.reclaim`;
      try {
        fs.mkdirSync(reclaimDir);
      } catch (mkErr) {
        if ((mkErr as NodeJS.ErrnoException | undefined)?.code === "EEXIST") {
          sleepSyncMs(25);
          continue;
        }
        throw mkErr;
      }

      try {
        const current = readDaemonLock(lockPath);
        if (current && isPidAlive(current.pid)) {
          throw new DaemonLockError(
            `Software Factory daemon is already running (pid=${current.pid}, version=${current.version}, startedAt=${current.startedAt}). Lock: ${lockPath}`,
            current
          );
        }
        const sameStale =
          (!existing && !current) ||
          (existing && current && existing.pid === current.pid && existing.nonce === current.nonce);
        if (sameStale && fs.existsSync(lockPath)) {
          fs.unlinkSync(lockPath);
        }
      } finally {
        try {
          fs.rmdirSync(reclaimDir);
        } catch {
          // ignore
        }
      }
    }
  }

  throw new DaemonLockError(`Unable to acquire daemon lock after retries: ${lockPath}`, readDaemonLock(lockPath));
}
