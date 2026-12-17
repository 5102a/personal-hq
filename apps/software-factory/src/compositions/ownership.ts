import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "../engine/gate.js";
import { claim, digest } from "../state/actions.js";
import { FlowStore } from "./store.js";
import { FlowError, type FlowRun } from "./types.js";

/** Only the local kernel can supply this key. It cannot be deserialized from a request. */
export const sessionOwner = Symbol("flowSessionOwner");

export function withSpecAdmission<T>(runsDir: string, specId: string, admit: () => T): T {
  let release;
  try {
    release = claim(path.join(runsDir, ".admission-" + digest(specId) + ".lock"));
  } catch {
    throw new FlowError("ADMISSION_CONFLICT", "Another client is claiming this work order.");
  }
  try {
    return admit();
  } finally {
    release();
  }
}

function ownerPath(runsDir: string, specId: string) {
  return path.join(runsDir, ".compositions", "owners", digest(specId) + ".json");
}

export function bindOwner(runsDir: string, specId: string, run: FlowRun) {
  const { factoryId, projectId, rootRunId } = run;
  writeJsonAtomic(ownerPath(runsDir, specId), { factoryId, projectId, rootRunId });
}

export function activeOwner(runsDir: string, factoryId: string | undefined, specId: string): FlowRun | undefined {
  if (!fs.existsSync(path.join(runsDir, ".compositions"))) return;
  const store = new FlowStore(runsDir);
  const active = (run: FlowRun) => run.plan.request.goal === "develop" && run.plan.request.specId === specId &&
    !["succeeded", "cancelled", "failed", "skipped"].includes(run.status);
  const file = ownerPath(runsDir, specId);
  if (fs.existsSync(file)) {
    // A corrupt or lost owner record is never permission to dispatch another session.
    const owner = store.get(JSON.parse(fs.readFileSync(file, "utf8"))).run;
    if (owner.plan.request.specId !== specId) throw new FlowError("INVALID_SNAPSHOT", "Check the original work order owner.");
    if (active(owner)) return owner;
  }
  // Also cover a crash between the state commit and creation of the owner index.
  return store.listFactory(factoryId).find(active);
}
