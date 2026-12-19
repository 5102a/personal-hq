import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "../engine/gate.js";
import {
  currentProcessInstanceId,
  instanceTokenSuffix,
  isProcessInstanceAlive,
  parseLockOwner,
} from "../runtime/process-instance.js";

export function digest(value: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// Local filesystem only. A dead process loses ownership, never the pending write record.
export function claim(file: string, reclaimDead = true): () => void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const owner = `${process.pid}-${crypto.randomUUID()}${instanceTokenSuffix(currentProcessInstanceId())}`;
  const temp = `${file}.${owner}`;
  fs.writeFileSync(temp, owner, { flag: "wx" });
  try {
    if (reclaimDead && fs.existsSync(file)) {
      const previous = fs.readFileSync(file, "utf8");
      const parsed = parseLockOwner(previous);
      if (!parsed) throw new Error("Invalid lock owner");
      // A process-instance token is authoritative for Windows PID reuse. Old
      // locks without one keep the conservative PID liveness behavior.
      const instanceAlive = parsed.instanceId ? isProcessInstanceAlive(parsed.instanceId) : undefined;
      if (instanceAlive === true) throw new Error("Target already in use");
      try {
        process.kill(parsed.pid, 0);
        if (instanceAlive !== false) throw new Error("Target already in use");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
      }
      const reclaim = `${file}.reclaim`;
      fs.mkdirSync(reclaim);
      try {
        if (fs.readFileSync(file, "utf8") === previous) fs.unlinkSync(file);
      } finally {
        fs.rmdirSync(reclaim);
      }
    }
    fs.linkSync(temp, file);
  } finally {
    fs.unlinkSync(temp);
  }
  return () => {
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() && fs.readFileSync(file, "utf8") === owner) fs.unlinkSync(file);
  };
}

export interface ExternalAction {
  id: string;
  action: string;
  target: string;
  environment: string;
  scope: string;
  version: string;
}

export interface ActionGrant extends ExternalAction {
  expiresAt: string;
}

export type ActionObservation = "applied" | "absent" | "unknown";

export async function coordinateAction(
  homeDir: string,
  action: ExternalAction,
  adapter: {
    query: () => Promise<ActionObservation>;
    authorize: () => Promise<ActionGrant | undefined>;
    execute: () => Promise<void>;
  }
): Promise<ActionObservation> {
  const keys = ["id", "action", "target", "environment", "scope", "version"] as const;
  const values = keys.map(k => action[k]);
  if (!values.every(v => typeof v === "string" && v.trim())) throw new Error("Incomplete action");
  const dir = path.join(homeDir, "actions", digest([action.environment, action.target]));
  const release = claim(path.join(dir, "writer.lock"));
  try {
    const record = path.join(dir, "pending.json");
    const fingerprint = digest(values);
    const confirmed = path.join(dir, fingerprint + ".confirmed");
    if (fs.existsSync(record) && JSON.parse(fs.readFileSync(record, "utf8")).fingerprint !== fingerprint) {
      throw new Error("Reconcile the previous action on this target first");
    }
    const observed = await adapter.query();
    const confirm = () => {
      writeJsonAtomic(confirmed, { confirmedAt: new Date().toISOString() });
      fs.rmSync(record, { force: true });
      return "applied" as const;
    };
    if (observed === "applied") return confirm();
    if (observed !== "absent" || fs.existsSync(confirmed)) return "unknown";
    const grant = await adapter.authorize();
    if (!grant || !keys.every((key, i) => grant[key] === values[i] && action[key] === values[i]) ||
        !(Date.parse(grant.expiresAt) > Date.now())) {
      throw new Error("Missing, expired or mismatched action authorization");
    }
    writeJsonAtomic(record, { fingerprint });
    try {
      await adapter.execute();
    } catch {
      // A transport error cannot establish whether the remote write took effect.
    }
    const result = await adapter.query();
    return result === "applied" ? confirm() : result;
  } finally {
    release();
  }
}
