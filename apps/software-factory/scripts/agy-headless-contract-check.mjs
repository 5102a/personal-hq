#!/usr/bin/env node
/**
 * Repeatable diagnostic for the agy 1.5.32 headless permission contract.
 *
 * Reproduces a sandboxed SF planner failure without touching any repo or factory
 * file: it runs a minimal tool-forcing structured probe against `agy` twice — once
 * with no permission grant (expect the 1.5.32 auto-deny) and once with
 * `--dangerously-skip-permissions` (the supported headless remediation when an outer
 * sandbox-exec/workspace sandbox enforces read-only writes).
 *
 * Usage:
 *   node scripts/agy-headless-contract-check.mjs            # version + live probes
 *   node scripts/agy-headless-contract-check.mjs --version-only
 *   node scripts/agy-headless-contract-check.mjs --json
 *   AGY_BIN=/path/to/agy node scripts/agy-headless-contract-check.mjs
 *
 * Exit codes: 0 = contract healthy or remediation verified; 1 = broken and no
 * remediation; 2 = agy binary unavailable / usage error.
 */
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

const args = process.argv.slice(2);
const asJson = args.includes("--json");
const versionOnly = args.includes("--version-only");
const noFixProbe = args.includes("--no-fix-probe");
const timeoutIdx = args.indexOf("--timeout");
const timeoutSec = timeoutIdx >= 0 ? Number(args[timeoutIdx + 1]) || 90 : 90;
const agyBin = process.env.AGY_BIN ||
  (fs.existsSync(path.join(os.homedir(), ".local/bin/agy")) ? path.join(os.homedir(), ".local/bin/agy") : "agy");

const SCHEMA = {
  type: "object",
  required: ["summary", "steps", "plannedFiles", "risks"],
  additionalProperties: false,
  properties: {
    summary: { type: "string" },
    steps: { type: "array", items: { type: "string" } },
    plannedFiles: { type: "array", items: { type: "string" } },
    risks: { type: "array", items: { type: "string" } },
  },
};
const PROMPT =
  "List the files in the current directory using a read-only shell command, then return " +
  "exactly one strict JSON object with keys summary, steps, plannedFiles, risks " +
  "(all required; arrays of strings). No markdown.";

function out(obj) {
  if (asJson) process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
  else console.log(obj.message ?? JSON.stringify(obj, null, 2));
}

function runAgy(extra) {
  const res = spawnSync(
    agyBin,
    [
      "--mode", "plan",
      "--print-timeout", `${timeoutSec}s`,
      "--output-format", "json",
      "--json-schema", JSON.stringify(SCHEMA),
      ...extra,
    ],
    { input: PROMPT, encoding: "utf8", timeout: (timeoutSec + 15) * 1000, maxBuffer: 16 * 1024 * 1024 }
  );
  if (res.error) return { spawnError: res.error.message };
  let envelope = null;
  try { envelope = JSON.parse(res.stdout || "{}"); } catch { envelope = null; }
  const denied = Array.isArray(envelope?.denied_actions) ? envelope.denied_actions : [];
  const permDenials = Array.isArray(envelope?.permission_denials) ? envelope.permission_denials : [];
  const response = typeof envelope?.response === "string" ? envelope.response : "";
  const structured = envelope?.structured_output;
  const hasPayload = Boolean(response.trim() || (structured && Object.keys(structured).length));
  return {
    exitCode: res.status,
    timedOut: res.signal === "SIGTERM" || false,
    status: envelope?.status ?? null,
    isError: envelope?.is_error ?? false,
    deniedActions: denied,
    permissionDenials: permDenials,
    hasPayload,
    stderrHead: (res.stderr || "").split("\n").slice(0, 3).join(" "),
  };
}

function version() {
  const res = spawnSync(agyBin, ["--version"], { encoding: "utf8", timeout: 10000 });
  if (res.error || res.status !== 0) return { ok: false, raw: "" };
  const raw = (res.stdout || res.stderr || "").trim();
  const m = raw.match(/(\d+)\.(\d+)\.(\d+)/);
  return {
    ok: true,
    raw,
    semver: m ? { major: +m[1], minor: +m[2], patch: +m[3] } : null,
  };
}

function cmp(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

const ver = version();
if (!ver.ok) {
  out({ ok: false, code: "agy-missing", message: `agy not runnable at ${agyBin} (set AGY_BIN).` });
  process.exit(2);
}

const contractChanged = ver.semver ? cmp(ver.semver, { major: 1, minor: 5, patch: 32 }) >= 0 : false;
const report = {
  agy: agyBin,
  version: ver.raw,
  headlessContractChanged: contractChanged,
  probes: {},
};

if (versionOnly) {
  out({ ...report, ok: true, message: `agy ${ver.raw}; headless auto-deny contract ${contractChanged ? "present (>=1.5.32)" : "not detected"}.` });
  process.exit(0);
}

const raw = runAgy(["--sandbox"]);
report.probes.ungranted = raw;
const rawDenied = (raw.deniedActions?.length || raw.permissionDenials?.length) && !raw.hasPayload;

let fixed = null;
if (!noFixProbe) {
  fixed = runAgy(["--sandbox", "--dangerously-skip-permissions"]);
  report.probes.skipPermissions = fixed;
}

const fixWorks = fixed ? fixed.hasPayload && !(fixed.deniedActions?.length) : null;
const healthy = raw.hasPayload && !rawDenied;
const result = {
  ...report,
  ok: healthy || fixWorks === true,
  diagnosis: healthy
    ? "Ungranted headless probe returned structured output; no action needed."
    : rawDenied
      ? "Reproduced agy headless permission auto-deny (empty response + denied_actions)."
      : "Probe did not return a usable structured payload; inspect stderr.",
  remediationVerified: fixWorks === true,
  recommendation: rawDenied
    ? "Grant permissions.allow read rules in --settings, or add --dangerously-skip-permissions behind an enforcing sandbox-exec/workspace sandbox."
    : null,
};

out(result);
if (healthy) process.exit(0);
if (fixWorks === true) process.exit(0); // remediation verified: callers can adopt it
process.exit(1);
