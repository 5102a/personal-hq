import { homedir } from "node:os";
import { join } from "node:path";
import { check, key, Store, text } from "./store.ts";
import { execute } from "./commands.ts";

async function readCommand() {
  check(!process.stdin.isTTY && process.argv.length === 2);
  const chunks: Buffer[] = [];
  let size = 0;
  const timeout = setTimeout(() => process.stdin.destroy(Error("input_timeout")), 30000);
  try {
    for await (const chunk of process.stdin) {
      size += chunk.length;
      check(size <= 1024 * 1024);
      chunks.push(chunk);
    }
    const body = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    // Reject duplicate field names, including escaped aliases, before choosing an operation.
    let count = 0;
    const value = JSON.parse(body, (_, item) => {
      if (item && typeof item === "object" && !Array.isArray(item)) count += Object.keys(item).length;
      return item;
    });
    check(count === body.replace(/"[^"\\]*(?:\\.[^"\\]*)*"/g, "").split(":").length - 1);
    check(value && typeof value === "object" && !Array.isArray(value));
    return value;
  } finally { clearTimeout(timeout); }
}

try {
  const input = await readCommand();
  const { PA_LEASE_TASK: id, PA_LEASE_EPOCH: epoch, PA_LEASE_TOKEN: token } = process.env;
  const leased = id !== undefined || epoch !== undefined || token !== undefined;
  if (leased) {
    check(input.id === id && ["submit", "sync", "cancel", "trackAd"].includes(input.op), "lease_invalid");
    check(epoch && /^[1-9][0-9]*$/.test(epoch) && token, "lease_invalid");
  }
  const store = new Store(process.env.PA_HOME ?? join(homedir(), ".personal-agent"),
    leased ? { id: key(id), epoch: Number(epoch), token: text(token) } : undefined);
  try {
    process.stdout.write(JSON.stringify(await execute(store, input)) + "\n");
  } finally { store.close(); }
} catch (error) {
  const known = ["invalid_project", "unknown_project", "invalid_criteria", "project_conflict", "plan_unavailable", "plan_mismatch", "missing_evidence", "lease_invalid", "lease_expired", "lease_required", "connection_unavailable", "absolute_home_required", "unsupported_database", "unknown_task", "unknown_goal", "invalid_dependency",
    "observation_superseded", "dependency_pending", "already_bound", "invalid_target", "read_only", "not_delegated",
    "scope_mismatch", "id_conflict", "intent_conflict", "local_only", "missing_capability",
    "proposal_mismatch", "idempotency_conflict", "invalid_acceptance", "invalid_briefing",
    "unknown_adjustment", "goal_mismatch", "unknown_deliverable",
    "invalid_decision", "unknown_decision"];
  const message = error instanceof Error ? error.message : "";
  process.stderr.write(JSON.stringify({ error: known.includes(message) ? message : "invalid_or_unavailable" }) + "\n");
  process.exitCode = 1;
}
