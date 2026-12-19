import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { aggregateCandidate, candidateFiles, type CandidateFile } from "../src/delivery/candidate.js";

function fixture(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sf-candidate-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "source");
  fs.mkdirSync(path.join(repo, "dir"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: repo, windowsHide: true, encoding: "utf8", env: {
      HOME: root, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();
  const write = (file: string, value: string | Buffer) => fs.writeFileSync(path.join(repo, file), value);
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "core.autocrlf", "false");
  write("dir/file.txt", "original");
  write("a.bin", Buffer.from([0, 255, 10]));
  write("old.txt", "remove");
  write(".gitignore", "ignored\n");
  write(".gitattributes", "*.txt filter=example\n");
  git("add", ".");
  git("commit", "-qm", "fixture");
  return { root, repo, git, write, base: git("rev-parse", "HEAD") };
}

function hash(bytes: string | Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

test("candidate covers raw staged binary bytes, deletion, edits and untracked files without changing Git", t => {
  const { repo, write, base, git } = fixture(t);
  assert.deepEqual(candidateFiles(repo, [], base), []);
  const bytes = Buffer.from([0xff, 0, 0xc0, 0x80, 0x0a]);
  write("a.bin", bytes);
  git("add", "a.bin");
  git("rm", "-q", "old.txt");
  write("dir/file.txt", "edited\n");
  write("dir/new file.txt", "new");
  write("ignored", "cache");
  const index = path.join(repo, ".git", "index");
  const before = fs.readFileSync(index);
  const modified = fs.statSync(index).mtimeMs;
  const expected = ["old.txt", "a.bin", "dir/new file.txt", "dir/file.txt"];
  assert.deepEqual(candidateFiles(repo, expected, base), [
    { path: "a.bin", digest: hash(bytes), executable: false },
    { path: "dir/file.txt", digest: hash("edited\n"), executable: false },
    { path: "dir/new file.txt", digest: hash("new"), executable: false },
    { path: "old.txt", digest: null, executable: false },
  ]);
  assert.equal(git("rev-parse", "HEAD"), base);
  assert.deepEqual(fs.readFileSync(index), before);
  assert.equal(fs.statSync(index).mtimeMs, modified);
  for (const bad of [expected.slice(1), [...expected, "missing"], [...expected, "a.bin"], [...expected, "ignored"]]) {
    assert.throws(() => candidateFiles(repo, bad, base), { code: "INVALID_CANDIDATE" });
  }
  write("other", "added after validation");
  assert.throws(() => candidateFiles(repo, expected, base));
});

test("rename requires the missing source as well as the destination and ambiguous staged work fails closed", t => {
  const { repo, git, base, write } = fixture(t);
  git("mv", "old.txt", "new.txt");
  assert.throws(() => candidateFiles(repo, ["new.txt"], base));
  const files = ["new.txt", "old.txt"];
  assert.deepEqual(candidateFiles(repo, files, base), [
    { path: "new.txt", digest: hash("remove"), executable: false },
    { path: "old.txt", digest: null, executable: false },
  ]);
  write("new.txt", "different from index");
  assert.throws(() => candidateFiles(repo, files, base));
  git("commit", "-qm", "rename");
  assert.throws(() => candidateFiles(repo, ["new.txt"], base));
});

test("file mode is part of the candidate and links or unsupported paths never become trusted bytes", t => {
  const { repo, root, base, write } = fixture(t);
  for (const file of ["", "/etc", "../escape", "dir//file", "dir/./file", "dir/../file", ".git/config",
    "dir\\file", "C:/file", "name\u0000suffix", "trailing.", "trailing "]) {
    assert.throws(() => aggregateCandidate([[{ path: file, executable: false, digest: null }]]));
  }
  if (process.platform === "win32") return;
  fs.chmodSync(path.join(repo, "a.bin"), 0o755);
  assert.equal(candidateFiles(repo, ["a.bin"], base)[0]?.executable, true);
  fs.chmodSync(path.join(repo, "a.bin"), 0o644);
  write("dir/file.txt", "changed");
  fs.renameSync(path.join(repo, "dir"), path.join(root, "outside"));
  fs.symlinkSync(path.join(root, "outside"), path.join(repo, "dir"), "dir");
  assert.throws(() => candidateFiles(repo, ["dir", "dir/file.txt"], base));
  fs.unlinkSync(path.join(repo, "dir"));
  fs.renameSync(path.join(root, "outside"), path.join(repo, "dir"));
  fs.symlinkSync(path.join(repo, "a.bin"), path.join(repo, "linked"));
  assert.throws(() => candidateFiles(repo, ["dir/file.txt", "linked"], base));
});

test("candidate inspection never executes clean filters or repository filesystem monitors", t => {
  const { repo, root, base, git, write } = fixture(t);
  const marker = path.join(root, "invoked");
  fs.writeFileSync(path.join(root, "marker.cjs"), 'require("fs").writeFileSync("../invoked", "called")');
  git("config", "filter.example.clean", "node ../marker.cjs");
  git("config", "core.fsmonitor", "node ../marker.cjs");
  write("old.txt", "candidate");
  assert.equal(candidateFiles(repo, ["old.txt"], base)[0]?.digest, hash("candidate"));
  assert.equal(fs.existsSync(marker), false);
});

test("aggregation deduplicates exact matches and rejects content, mode or deletion conflicts", () => {
  const first: CandidateFile = { path: "a", digest: hash("sample"), executable: false };
  const other: CandidateFile = { path: "b", digest: null, executable: false };
  assert.deepEqual(aggregateCandidate([[other, first], [{ ...first }]]), [first, other]);
  for (const change of [{ digest: hash("other") }, { executable: true }, { digest: null }]) {
    assert.throws(() => aggregateCandidate([[first], [{ ...first, ...change }]]), { code: "CANDIDATE_CONFLICT" });
  }
  assert.throws(() => aggregateCandidate([[{ ...other, executable: true }]]));
  assert.throws(() => aggregateCandidate([[{ ...first, digest: "invalid" }]]));
});

test("an untracked file with a leading byte order mark cannot disappear from the comparison", t => {
  const { repo, base, write } = fixture(t);
  const name = "\uFEFFextra.txt";
  write(name, "added");
  assert.throws(() => candidateFiles(repo, [], base), { code: "INVALID_CANDIDATE" });
});

test("Windows retains a tracked executable from the index without hiding byte or staged mode changes",
  { skip: process.platform !== "win32" }, t => {
    const { repo, git, write } = fixture(t);
    git("config", "core.filemode", "false");
    git("update-index", "--chmod=+x", "old.txt");
    git("commit", "-qm", "executable script");
    const base = git("rev-parse", "HEAD");
    write("dir/file.txt", "change");
    assert.deepEqual(candidateFiles(repo, ["dir/file.txt"], base),
      [{ path: "dir/file.txt", digest: hash("change"), executable: false }]);
    write("old.txt", "changed script");
    assert.throws(() => candidateFiles(repo, ["dir/file.txt"], base));
    assert.equal(candidateFiles(repo, ["dir/file.txt", "old.txt"], base)[1]?.executable, true);
    git("update-index", "--chmod=-x", "old.txt");
    assert.throws(() => candidateFiles(repo, ["dir/file.txt", "old.txt"], base));
  });
