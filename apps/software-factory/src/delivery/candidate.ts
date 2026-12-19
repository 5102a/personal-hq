import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { FlowError } from "../compositions/types.js";

export interface CandidateFile {
  path: string;
  digest: string | null;
  executable: boolean;
}

function invalid(): never {
  throw new FlowError("INVALID_CANDIDATE", "Verify the base, exact file set and unambiguous regular file contents.");
}

function relative(name: string) {
  if (typeof name !== "string" || !name || /[\\:\x00-\x1f\x7f]/.test(name) ||
      name.split("/").some(part => !part || /[. ]$/.test(part) || part.toLowerCase() === ".git")) invalid();
  return name;
}

export function aggregateCandidate(parts: CandidateFile[][]): CandidateFile[] {
  const files = new Map<string, CandidateFile>();
  for (const part of parts) {
    for (const file of part) {
      const name = relative(file.path);
      const { digest, executable } = file;
      if (typeof executable !== "boolean" || (digest === null ? executable :
          typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest))) invalid();
      const previous = files.get(name);
      if (previous && (previous.digest !== digest || previous.executable !== executable)) {
        throw new FlowError("CANDIDATE_CONFLICT", "Candidate files disagree on contents or permissions.");
      }
      files.set(name, { path: name, digest, executable });
    }
  }
  return [...files.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

function git(cwd: string, ...args: string[]) {
  const result = spawnSync("git", ["--no-pager", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", ...args], {
    cwd, windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 * 1024,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_NO_LAZY_FETCH: "1",
      GIT_ALLOW_PROTOCOL: "", GIT_NO_REPLACE_OBJECTS: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0",
    },
  });
  if (result.status !== 0 || result.error) invalid();
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.stdout);
}

function records(raw: string) {
  if (!raw) return [];
  if (!raw.endsWith("\0")) invalid();
  return raw.slice(0, -1).split("\0");
}

function entries(raw: string, format: RegExp) {
  const result = new Map<string, string>();
  for (const record of records(raw)) {
    const match = format.exec(record);
    if (!match) invalid();
    const name = relative(match[3]!);
    if (result.has(name)) invalid();
    result.set(name, match[1] + " " + match[2]);
  }
  return result;
}

// Compare real bytes to Git blob identifiers. Git status/diff could invoke checkout-specific clean filters.
function inspect(root: string, name: string, algorithm: string, buffer: Buffer, expected: boolean, trackedExecutable: boolean) {
  let file = root;
  const parts = name.split("/");
  for (const dir of parts.slice(0, -1)) {
    file = path.join(file, dir);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory()) invalid();
  }
  file = path.join(file, parts.at(-1)!);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) invalid();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev) invalid();
    const blob = createHash(algorithm).update("blob " + stat.size + "\0");
    const hash = expected ? createHash("sha256") : undefined;
    let size = 0;
    for (;;) {
      const count = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!count) break;
      size += count;
      blob.update(buffer.subarray(0, count));
      hash?.update(buffer.subarray(0, count));
    }
    const after = fs.lstatSync(file);
    if (size !== stat.size || after.ino !== stat.ino || after.dev !== stat.dev ||
        after.ctimeMs !== stat.ctimeMs || after.mtimeMs !== stat.mtimeMs) invalid();
    // Windows stat does not expose Git's executable bit. Only inherit an unchanged
    // tracked mode. Bytes still come from the open file, never from the index.
    const executable = trackedExecutable || (stat.mode & 0o100) !== 0;
    return { oid: (executable ? "100755 " : "100644 ") + blob.digest("hex"), executable, digest: hash?.digest("hex") };
  } finally {
    fs.closeSync(fd);
  }
}

// A reviewed read-only input may have been checked out as CRLF from an LF blob.
// Require both exact object IDs. No filters, mixed endings, staged edits or mode changes.
function reviewedCheckout(text: string, algorithm: string, current: string, base: string) {
  const lf = text.replaceAll("\r\n", "\n");
  if (lf === text || lf.includes("\r") || lf.includes("\0") || lf.replaceAll("\n", "\r\n") !== text) return false;
  const blob = (value: string) => createHash(algorithm)
    .update("blob " + Buffer.byteLength(value) + "\0").update(value).digest("hex");
  return current === "100644 " + blob(text) && base === "100644 " + blob(lf);
}

export function candidateFiles(worktree: string, expectedFiles: string[], baseSha: string,
  reviewedInputs?: ReadonlyMap<string, string>): CandidateFile[] {
  try {
    if (typeof baseSha !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseSha) ||
        !Array.isArray(expectedFiles) || !fs.lstatSync(worktree).isDirectory()) invalid();
    const expected = new Set(expectedFiles.map(relative));
    if (expected.size !== expectedFiles.length) invalid();
    // Use native realpath so Windows 8.3 short paths (e.g. RUNNER~1) match git rev-parse --show-toplevel.
    const root = fs.realpathSync.native(worktree);
    if (fs.lstatSync(path.join(root, ".git")).isSymbolicLink() ||
        fs.realpathSync.native(git(root, "rev-parse", "--show-toplevel").trimEnd()) !== root) invalid();
    const snapshot = () => {
      if (git(root, "rev-parse", "--verify", "HEAD^{commit}").trim() !== baseSha) invalid();
      return {
        index: git(root, "ls-files", "--stage", "-v", "-z"),
        others: git(root, "ls-files", "--others", "--exclude-standard", "-z"),
      };
    };
    const before = snapshot();
    const head = entries(git(root, "ls-tree", "-rz", baseSha), /^(100644|100755) blob ([a-f0-9]+)\t(.+)$/);
    const index = entries(before.index, /^H (100644|100755) ([a-f0-9]+) 0\t(.+)$/);
    const names = new Set([...head.keys(), ...index.keys(), ...records(before.others).map(relative)]);
    const files: CandidateFile[] = [];
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (const name of names) {
      const staged = index.get(name);
      const base = head.get(name);
      if (process.platform === "win32" && staged && staged.slice(0, 6) !== (base?.slice(0, 6) ?? "100644")) invalid();
      const trackedExecutable = process.platform === "win32" && staged?.startsWith("100755 ") === true;
      const current = inspect(root, name, baseSha.length === 40 ? "sha1" : "sha256", buffer, expected.has(name), trackedExecutable);
      if (!current && !head.has(name) && !staged) invalid();
      if (head.get(name) !== staged && staged !== current?.oid) invalid();
      if (head.get(name) === current?.oid) continue;
      const input = reviewedInputs?.get(name);
      if (input !== undefined && !expected.has(name) && current && staged && staged === head.get(name) &&
          reviewedCheckout(input, baseSha.length === 40 ? "sha1" : "sha256", current.oid, staged)) continue;
      if (!expected.delete(name)) invalid();
      files.push({ path: name, digest: current?.digest ?? null, executable: current?.executable ?? false });
    }
    const after = snapshot();
    if (expected.size || before.index !== after.index || before.others !== after.others) invalid();
    return aggregateCandidate([files]);
  } catch {
    return invalid();
  }
}
