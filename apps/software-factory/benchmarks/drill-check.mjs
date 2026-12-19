// Read-only validator for Windows <-> macOS cross-device recovery drill records.
// It never runs a drill, contacts a device or writes files. It fails closed:
// "passed" can only be claimed when every required scenario ran against the
// real two-device AetherDesk setup and carries an evidence reference.
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const SCHEMA = "o3-cross-device-drill/v1";
export const REQUIRED_SCENARIOS = [
  "handoff-single-writer",
  "partition-claim-recovery",
  "late-receipt-reconcile",
  "cancel-across-device",
  "lease-expiry-clock-skew",
];
const PLATFORMS = ["darwin", "win32"];
const STATUSES = ["not-run", "passed", "failed", "blocked"];
const SOURCES = ["not-run", "real", "synthetic"];
const VERDICTS = ["not-executed", "passed", "failed", "blocked"];

const isText = value => typeof value === "string" && value.length > 0 && value.trim() === value;
const isTimestamp = value => isText(value) && !Number.isNaN(Date.parse(value));

export function validateDrillRecord(record) {
  const errors = [];
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return { ok: false, status: "invalid", executed: false, errors: ["record must be an object"] };
  }
  if (record.schema !== SCHEMA) errors.push("schema must be " + SCHEMA);
  if (!isText(record.drillId)) errors.push("drillId must be a non-empty trimmed string");
  if (typeof record.executed !== "boolean") errors.push("executed must be a boolean");
  if (record.transport !== "aether-hub") errors.push("transport must be aether-hub");
  if (!Array.isArray(record.platforms) || record.platforms.length !== 2
    || [...record.platforms].sort().join(",") !== PLATFORMS.join(",")) {
    errors.push("platforms must be exactly win32 and darwin");
  }
  if (!VERDICTS.includes(record.verdict)) errors.push("verdict must be one of " + VERDICTS.join(", "));
  if (!Array.isArray(record.limitations) || record.limitations.some(item => typeof item !== "string")) {
    errors.push("limitations must be an array of strings");
  }
  const env = record.environment;
  const envOk = !!env && typeof env === "object" && !Array.isArray(env);
  if (!envOk) errors.push("environment must be an object");

  let passed = false;
  let failed = false;
  let blocked = false;
  let notRun = false;
  const scenarios = record.scenarios;
  if (!Array.isArray(scenarios)) {
    errors.push("scenarios must be an array");
  } else {
    const seen = new Set();
    for (const scenario of scenarios) {
      if (!scenario || typeof scenario !== "object" || Array.isArray(scenario)) {
        errors.push("scenario entries must be objects");
        continue;
      }
      const id = String(scenario.id);
      if (!REQUIRED_SCENARIOS.includes(id)) {
        errors.push("unknown scenario id " + id);
        continue;
      }
      if (seen.has(id)) errors.push("duplicate scenario id " + id);
      seen.add(id);
      if (!STATUSES.includes(scenario.status)) errors.push("status for " + id + " must be one of " + STATUSES.join(", "));
      if (!SOURCES.includes(scenario.source)) errors.push("source for " + id + " must be one of " + SOURCES.join(", "));
      if (typeof scenario.evidenceRef !== "string") errors.push("evidenceRef for " + id + " must be a string");
      if (typeof scenario.observations !== "string") errors.push("observations for " + id + " must be a string");
      if (scenario.status === "not-run") {
        if (scenario.source !== "not-run") errors.push("not-run scenario " + id + " must have source not-run");
        if (scenario.evidenceRef !== "") errors.push("not-run scenario " + id + " must have an empty evidenceRef");
        notRun = true;
      } else {
        if (scenario.source === "not-run") errors.push("executed scenario " + id + " must declare a source");
        if (!isText(scenario.evidenceRef)) errors.push("executed scenario " + id + " needs a non-empty evidenceRef");
        if (scenario.status === "passed" && scenario.source !== "real") {
          errors.push("passed scenario " + id + " must come from the real two-device run");
        }
        if (scenario.status === "passed") passed = true;
        if (scenario.status === "failed") failed = true;
        if (scenario.status === "blocked") blocked = true;
      }
    }
    for (const id of REQUIRED_SCENARIOS) if (!seen.has(id)) errors.push("missing required scenario " + id);
  }

  const executed = record.executed === true;
  if (!executed) {
    if (record.startedAt !== null || record.completedAt !== null) {
      errors.push("unexecuted records must leave startedAt and completedAt null");
    }
    if (record.verdict !== "not-executed") errors.push("unexecuted records must use verdict not-executed");
    if (passed || failed || blocked) errors.push("unexecuted records cannot contain executed scenario results");
    if (envOk) {
      for (const key of ["hubVersion", "sfVersion", "network"]) {
        if (env[key] !== "") errors.push("unexecuted records must leave environment." + key + " empty");
      }
      if (env.modelsUsed !== false) errors.push("unexecuted records must set environment.modelsUsed to false");
    }
  } else {
    if (!isTimestamp(record.startedAt) || !isTimestamp(record.completedAt)) {
      errors.push("executed records need ISO startedAt and completedAt");
    } else if (Date.parse(record.completedAt) < Date.parse(record.startedAt)) {
      errors.push("completedAt must not precede startedAt");
    }
    if (envOk) {
      for (const key of ["hubVersion", "sfVersion", "network"]) {
        if (!isText(env[key])) errors.push("executed records need environment." + key);
      }
      if (typeof env.modelsUsed !== "boolean") errors.push("executed records need a boolean environment.modelsUsed");
    }
    const derived = failed ? "failed" : (blocked || notRun || !passed) ? "blocked" : "passed";
    if (record.verdict !== derived) errors.push("verdict must be " + derived + " for the recorded scenario results");
  }

  return { ok: errors.length === 0, status: errors.length ? "invalid" : record.verdict, executed, errors };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2);
  const files = argv.filter(arg => !arg.startsWith("--"));
  const unknown = argv.filter(arg => arg.startsWith("--") && arg !== "--require-passed");
  if (files.length !== 1 || unknown.length) {
    console.error("Usage: node benchmarks/drill-check.mjs <record.json> [--require-passed]");
    process.exitCode = 2;
  } else {
    let report;
    try {
      report = validateDrillRecord(JSON.parse(readFileSync(files[0], "utf8")));
    } catch (error) {
      report = {
        ok: false, status: "invalid", executed: false,
        errors: [error instanceof Error ? error.message : "unreadable record"],
      };
    }
    if (report.ok && argv.includes("--require-passed") && !(report.executed && report.status === "passed")) {
      report = { ...report, ok: false, errors: [...report.errors, "passed real two-device evidence is required"] };
    }
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.ok ? 0 : 1;
  }
}
