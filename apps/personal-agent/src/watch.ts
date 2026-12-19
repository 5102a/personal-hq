import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { execute } from "./commands.ts";
import { check, fields, key, Store } from "./store.ts";
import { supervise, watchStatus } from "./supervision.ts";
import { wakeClaude } from "./wake.ts";

async function run() {
  const [path, option, hint] = process.argv.slice(2);
  check(path && isAbsolute(path) && process.argv.length <= 5);
  const bytes = readFileSync(path);
  const bound = process.env.PA_WATCH_CONFIG_SHA256;
  check(bound === undefined || bound === createHash("sha256").update(bytes).digest("hex"), "policy_changed");
  const raw = bytes.toString("utf8");
  const cfg = JSON.parse(raw.replace(/^\uFEFF/, ""));
  fields(cfg, ["home", "node", "id", "intervalMinutes", "until", "stalledMinutes", "maxWakes",
    "pythonw", "claude", "planDir", "acpUrl", "aapMcp", "handoffDir", "continuation"]);
  const { home, pythonw, claude } = cfg;
  const id = key(cfg.id);
  check(typeof home === "string" && isAbsolute(home) && existsSync(join(home, "pa.local.sqlite")));
  const { PA_LEASE_TASK: task, PA_LEASE_EPOCH: epoch, PA_LEASE_TOKEN: token } = process.env;
  const scoped = task !== undefined || epoch !== undefined || token !== undefined;
  if (scoped) check(task === id && epoch && /^[1-9]\d*$/.test(epoch) && token);
  const store = new Store(home, scoped ? { id, epoch: Number(epoch), token: token! } : undefined);
  try {
    if (option === "--status") {
      check(hint === undefined);
      store.assertAccess(id);
      if (cfg.continuation !== undefined) {
        check(!scoped);
        const { continuationStatus } = await import("./continuation.ts");
        return { continuation: continuationStatus(home, id), stages: (cfg.continuation as { steps: { id: string }[] }).steps.map(step => {
          store.assertAccess(key(step.id));
          return { id: step.id, ...watchStatus(home, step.id) };
        }) };
      }
      return watchStatus(home, id);
    }
    check((!option && hint === undefined) || (option === "--event" && hint === id));
    for (const [name, value] of Object.entries({ PA_PLAN_DIR: cfg.planDir, PA_ACP_URL: cfg.acpUrl, PA_AAP_MCP: cfg.aapMcp })) {
      if (value !== undefined) {
        check(typeof value === "string" && value.length > 0);
        process.env[name] = value;
      }
    }
    check(typeof pythonw === "string" && typeof claude === "string" && isAbsolute(pythonw) && isAbsolute(claude));
    const { intervalMinutes, stalledMinutes, maxWakes, until } = cfg;
    check(typeof intervalMinutes === "number" && typeof stalledMinutes === "number" &&
      typeof maxWakes === "number" && typeof until === "number");
    if (cfg.continuation !== undefined) {
      // A single-task lease cannot authorize a distinct task or read the rest of a goal.
      check(!scoped && typeof cfg.planDir === "string" && isAbsolute(cfg.planDir));
      const { continueWork } = await import("./continuation.ts");
      const { resumeHost } = await import("./resume-host.ts");
      const { deliverBundle } = await import("./bundle.ts");
      const { acp } = await import("./acp.ts");
      const { aap } = await import("./aap.ts");
      const handoffDir = cfg.handoffDir;
      check(handoffDir === undefined || (typeof handoffDir === "string" && isAbsolute(handoffDir)));
      const outcome = await continueWork({ home, id, until, intervalMinutes, stalledMinutes, maxWakes,
        planDir: cfg.planDir, handoffDir, continuation: cfg.continuation as Parameters<typeof continueWork>[0]["continuation"] },
        store, option ? "event" : "timer", {
          guard() { check(readFileSync(path, "utf8") === raw, "policy_changed"); },
          resolve: system => system === "acp" ? acp : aap,
          host: context => resumeHost({ pythonw, claude }, context),
          async syncSf(task) {
            check(task.delegation?.system === "sf");
            const result = await execute(store, { op: "sync", id: task.id });
            check("version" in result && "goalId" in result);
            return result;
          },
          deliver: deliverBundle,
        });
      if (["continuation_stopped", "plan_mismatch", "handoff_pending", "resource_busy", "reopened", "paused", "failed", "blocked", "dependency_pending", "delivery_unverified", "needs_reconciliation", "not_sent", "wake_failed", "uncertain", "budget_exhausted"].includes(outcome)) process.exitCode = 2;
      return { outcome };
    }
    const outcome = await supervise(home, store, { id, intervalMinutes, stalledMinutes, maxWakes, until },
      async () => {
        const observed = await execute(store, { op: "sync", id });
        check("version" in observed && "goalId" in observed);
        return observed;
      }, event => wakeClaude({ pythonw, claude }, event), option ? "event" : "timer");
    if (["lease_invalid", "lease_expired", "lease_required", "not_sent", "wake_failed", "uncertain", "budget_exhausted"].includes(outcome)) {
      process.exitCode = 2;
    }
    return { outcome };
  } finally { store.close(); }
}

try {
  process.stdout.write(JSON.stringify(await run()) + "\n");
} catch {
  process.stderr.write("watch_unavailable\n");
  process.exitCode = 1;
}
