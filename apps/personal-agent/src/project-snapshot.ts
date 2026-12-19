import { mkdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, sep } from "node:path";
import { execSilent } from "../../software-factory/dist/src/exec/silent-exec.js";
import { check } from "./store.ts";

// Trusted onboarding only. Never clone local configuration, dirty files or a shared object store.
export async function snapshotProject(source: string, destination: string, baseSha: string) {
  check(isAbsolute(source) && isAbsolute(destination) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseSha), "invalid_project");
  const repo = realpathSync.native(source);
  const dest = realpathSync.native(dirname(destination));
  const rel = relative(repo, dest);
  check(isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep), "invalid_project");
  mkdirSync(destination); // Exclusive. A failed or occupied snapshot is never reused or removed.
  const env = Object.fromEntries(Object.keys(process.env).filter(k => /^(GIT_|SF_|PA_)/i.test(k)).map(k => [k, undefined]));
  const git = async (...args: string[]) => {
    const result = await execSilent({ command: "git", cwd: destination, timeoutSec: 90,
      mode: process.platform === "win32" ? "pythonw" : "node-hidden", pythonwPath: process.env.PA_PYTHONW,
      env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
        GIT_ALLOW_PROTOCOL: "file", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
      args: ["-c", "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"), ...args] });
    check(result.exitCode === 0 && !result.error && !result.timedOut && !result.stoppedBy, "snapshot_failed");
    return result.stdout.trim();
  };
  await git("init", "--quiet", "--template=", "--object-format=" + (baseSha.length === 40 ? "sha1" : "sha256"));
  await git("config", "--local", "core.autocrlf", "false");
  if (process.platform === "win32") await git("config", "--local", "core.longpaths", "true");
  await git("fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--depth=1", "--", repo, baseSha);
  await git("checkout", "--quiet", "--detach", baseSha);
  check(await git("rev-parse", "HEAD") === baseSha && !await git("status", "--porcelain") &&
    !await git("remote"), "snapshot_failed");
  return { repo: realpathSync.native(destination), baseSha };
}
