#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { reviewLimits, runReview } from "../dist/src/adapters/claude-review.js";

process.umask(0o077);
const args = process.argv.slice(2);
const project = process.env.SF_REVIEW_PROJECT_ROOT;
const home = process.env.SF_HOME;
const required = [
  "--allowed-tools", "Read,Grep,Glob", "--disallowed-tools", "Write,Edit,Bash",
  "--permission-mode", "plan", "--tools", "Read,Grep,Glob", "--no-session-persistence",
  "--strict-mcp-config", "--disable-slash-commands", "--setting-sources", "user",
];
const extra = args.slice(5, -required.length);
if (process.platform !== "darwin" || !home || !path.isAbsolute(home) || !project || !path.isAbsolute(project) ||
    args[0] !== "-p" || args[1] !== "--agents" || !path.isAbsolute(args[2] ?? "") ||
    args[3] !== "--agent" || args[4] !== "sf-reviewer" ||
    extra.length !== 2 || extra[0] !== "--effort" || !/^(low|medium|high|xhigh|max)$/.test(extra[1]) ||
    !required.every((a, i) => args[args.length - required.length + i] === a)) {
  console.error("review_invalid_config: expected the native read-only reviewer profile and absolute protected roots");
  process.exit(1);
}
const schema = {
  type: "object", required: ["approved", "summary", "blockers", "suggestions"], additionalProperties: false,
  properties: { approved: { type: "boolean" }, summary: { type: "string" },
    blockers: { type: "array", items: { type: "string" } }, suggestions: { type: "array", items: { type: "string" } } },
};
const policy = '(version 1)(allow default)(deny file-write* (subpath (param "WORKSPACE"))(subpath (param "HOST"))(subpath (param "PROJECT")))';
const command = [
  "-D", "WORKSPACE=" + fs.realpathSync(process.cwd()), "-D", "HOST=" + fs.realpathSync(home),
  "-D", "PROJECT=" + fs.realpathSync(project), "-p", policy, path.join(os.homedir(), ".local/bin/claude"),
  ...args, "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--json-schema", JSON.stringify(schema),
];
const input = fs.readFileSync(0, "utf8");
if (!input.trim()) throw new Error("review_empty_input");
try {
  const result = await runReview(() => spawn("/usr/bin/sandbox-exec", command, { detached: true, windowsHide: true }),
    input + "\nBatch independent reads and searches. Check every changed file, including omitted hunks, against the requirements and callers. Do not repeat completed checks. Return only the strict JSON decision. If evidence is insufficient, reject with specific gaps. Never modify files.\n",
    reviewLimits(process.env), line => console.error(line));
  console.log(JSON.stringify(result));
} catch (e) {
  const reason = e.message;
  console.error(reason + ". No decision accepted. Check provider status, limits and read-only profile. After correction start a new SF run with --previous-run; independent review is required.");
  process.exitCode = reason === "review_timeout_exhausted" ? 124 : 1;
}
