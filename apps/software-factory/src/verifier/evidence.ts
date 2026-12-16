import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CheckResult, RunState, VerificationRound } from "../types.js";
import type { SilentExecResult } from "../exec/silent-exec.js";

export function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

// Publish a complete file without replacing an earlier invocation, even across processes.
export function publishOnce(file: string, data: string): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error("Invalid evidence directory");
  const temp = path.join(dir, ".pending-" + randomUUID());
  try {
    fs.writeFileSync(temp, data, { flag: "wx", flush: true, mode: 0o600 });
    fs.linkSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function sanitizeOutput(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/-----BEGIN [^\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\r\n]*PRIVATE KEY-----|$)/g, "[redacted]")
    .replace(/(?:authorization|cookie|(?:api[_-]?)?key|token|password|secret)\b["']?\s*[:=]\s*[^\r\n]+/gi, "[redacted]")
    .replace(/\b(?:Bearer\s+\S+|sk-[\w-]{12,}|gh[pousr]_[\w-]+|github_pat_[\w-]+)/gi, "[redacted]");
}

export function saveCheckLog(
  logsDir: string, attempt: number, index: number, layer: "deterministic" | "holdout", res: SilentExecResult,
) {
  const hidden = layer === "holdout";
  const content = [
    "exitCode: " + res.exitCode, "timedOut: " + res.timedOut, "stoppedBy: " + (res.stoppedBy ?? "none"),
    "--- STDOUT ---", sanitizeOutput(res.stdout), "--- STDERR ---", sanitizeOutput(res.stderr),
  ].join("\n");
  const logDigest = sha256(content);
  const name = (hidden ? "holdout" : "det") + `-r${attempt}-c${index}-${randomUUID()}-${logDigest}.log`;
  const file = path.join(hidden ? path.join(path.dirname(logsDir), "private-checks") : logsDir, name);
  publishOnce(file, content);
  return { logDigest, logBytes: Buffer.byteLength(content), ...(hidden ? { privateLog: name } : { logPath: file }) };
}

export function saveRound(
  dir: string, runId: string, attempt: number, checks: CheckResult[], complete: boolean, changeDigest?: string,
): string {
  const data = JSON.stringify({
    runId, attempt, complete, changeDigest,
    checks: checks.map(c => ({ ...c, logPath: c.logPath && path.basename(c.logPath) })),
  });
  const ref = `checks/r${attempt}-${sha256(data)}.json`;
  const file = path.join(dir, ref);
  try {
    publishOnce(file, data);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !fs.lstatSync(file).isFile() ||
        fs.readFileSync(file, "utf8") !== data) throw error;
  }
  return ref;
}

export function readRounds(dir: string, state: RunState): VerificationRound[] {
  const root = path.join(dir, "checks");
  const refs = new Set<string>();
  for (const n of state.nodes ?? []) if (n.verificationRef) refs.add(n.verificationRef);
  const available = fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory();
  if (available) {
    // Cover a crash after publishing the manifest but before saving node state.
    for (const name of fs.readdirSync(root)) if (/^r\d+-[a-f0-9]{64}\.json$/.test(name)) refs.add("checks/" + name);
  }
  return [...refs].map(ref => {
    const match = /^checks\/r(\d+)-([a-f0-9]{64})\.json$/.exec(ref);
    const attempt = Number(match?.[1] ?? 0);
    try {
      const file = path.join(dir, ref);
      if (!available || !match || !fs.lstatSync(file).isFile()) throw new Error();
      const data = fs.readFileSync(file);
      if (sha256(data) !== match[2]) throw new Error();
      const record = JSON.parse(data.toString("utf8"));
      if (record.runId !== state.runId || record.attempt !== attempt || !Array.isArray(record.checks)) throw new Error();
      for (const check of record.checks as CheckResult[]) {
        const filename = check.logPath ?? check.privateLog;
        if (!filename) continue;
        const folder = path.join(dir, check.privateLog ? "private-checks" : "logs");
        if (typeof filename !== "string" || !/^(?:det|holdout)-r[1-9]\d*-c[1-9]\d*-[a-f0-9-]{36}-[a-f0-9]{64}\.log$/.test(filename) ||
            !filename.startsWith((check.privateLog ? "holdout" : "det") + "-r" + attempt + "-") ||
            !filename.endsWith("-" + check.logDigest + ".log")) throw new Error();
        const stat = fs.lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()
          ? fs.lstatSync(path.join(folder, filename), { throwIfNoEntry: false }) : undefined;
        if (!stat?.isFile() || stat.size !== check.logBytes) check.logUnavailable = true;
      }
      return { ...record, ref } as VerificationRound;
    } catch {
      return { ref, attempt, complete: false, unavailable: true, checks: [] };
    }
  }).sort((a, b) => a.attempt - b.attempt);
}
