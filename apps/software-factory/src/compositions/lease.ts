import fs from "node:fs";
import path from "node:path";
import { reserveResource, resourceLockPath } from "../engine/execution-nodes.js";
import { writeJsonAtomic } from "../engine/gate.js";
import { ScopeLockManager } from "../parallel/scope-locks.js";
import { claim, digest } from "../state/actions.js";
import type { Lease } from "./store.js";

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

// A TTL alone cannot prove that a paused process or its children have exited.
export class LeafLock {
  private readonly manager: ScopeLockManager;
  private readonly marker: string;
  private readonly taskId: string;
  private releaseResource?: () => void;

  constructor(private homeDir: string, private ownerRunId: string, nodePath: string, private lease: Lease) {
    this.manager = new ScopeLockManager(homeDir);
    this.taskId = digest([nodePath, lease.epoch]);
    this.marker = path.join(homeDir, "resources", digest(lease.resourceKey) + ".pending.json");
  }

  private fields(nowMs: number) {
    return { key: this.lease.resourceKey!, ownerRunId: this.ownerRunId, taskId: this.taskId, nowMs };
  }

  acquire(now: number, ttlMs: number): boolean {
    const key = this.lease.resourceKey!;
    const reserved = reserveResource(this.homeDir, [key]);
    if (!reserved) return false;
    try {
      if (fs.existsSync(this.marker)) return false;
      if (!this.manager.acquireScopeLock({ ...this.fields(now), ttlMs }).acquired) return false;
      this.releaseResource = reserved.release;
      return true;
    } finally {
      if (!this.releaseResource) reserved.release();
    }
  }

  markPending() {
    writeJsonAtomic(this.marker, { ownerRunId: this.ownerRunId, taskId: this.taskId });
  }

  renew(now: number, ttlMs: number) {
    return this.manager.renewScopeLock({ ...this.fields(now), ttlMs }).renewed;
  }

  confirmExit() {
    if (!fs.existsSync(this.marker)) return;
    const mark = JSON.parse(fs.readFileSync(this.marker, "utf8"));
    if (mark.ownerRunId === this.ownerRunId && mark.taskId === this.taskId) fs.unlinkSync(this.marker);
  }

  reconcileExit(now: number) {
    // Only called after host readback confirms the crashed attempt exited; reclaim dead lock owner atomically.
    let release: (() => void) | undefined;
    try {
      release = claim(resourceLockPath(this.homeDir, this.lease.resourceKey!), true);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST" || (err as Error).message === "Target already in use") return false;
      throw err;
    }
    try {
      this.confirmExit();
      this.manager.releaseScopeLock(this.fields(now));
      return true;
    } finally {
      release();
    }
  }

  release(now: number) {
    try {
      this.manager.releaseScopeLock(this.fields(now));
    } finally {
      this.releaseResource?.();
    }
  }
}
