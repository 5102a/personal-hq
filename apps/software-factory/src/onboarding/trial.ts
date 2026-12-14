import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSilent } from "../exec/silent-exec.js";
import type { DeterministicCheck } from "../types.js";

const excluded = /^(?:\.git|\.hg|\.svn|\.software-factory|\.ssh|\.aws|\.env.*|.*\.local(?:\..*)?|\.npmrc|\.yarnrc.*|\.netrc|.*\.(?:key|pem|p12)|holdout|node_modules|dist|coverage)$/i;

export function inside(root: string, filename: string) {
  const rel = path.relative(root, filename);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

// Never let a relative PATH entry or a repository-local shim satisfy a host prerequisite.
export function toolchain(repo: string) {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(dir => {
    if (!path.isAbsolute(dir)) return false;
    try { return !inside(repo, fs.realpathSync(dir)); } catch { return false; }
  });
  const binaries = new Map<string, string>();
  const find = (name: string) => {
    if (binaries.has(name)) return binaries.get(name);
    for (const dir of dirs) {
      for (const suffix of process.platform === "win32" ? [".exe", ".cmd", ".bat"] : [""]) {
        const file = path.join(dir, name + suffix);
        try {
          fs.accessSync(file, fs.constants.X_OK);
          if (!fs.statSync(file).isFile() || inside(repo, fs.realpathSync(file))) continue;
          binaries.set(name, file);
          return file;
        } catch { /* Continue searching the host PATH. */ }
      }
    }
  };
  return { path: dirs.join(path.delimiter), find };
}

export interface TrialResult {
  name: string;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  missing?: "executable" | "offline-dependencies";
}

/** Only trusted project scripts may be run. A scratch copy is not an OS sandbox. */
export function openTrial(repo: string, tools: ReturnType<typeof toolchain>) {
  const tmp = fs.realpathSync(os.tmpdir());
  if (inside(repo, tmp)) throw new Error("Choose a temporary directory outside the project");
  const root = fs.mkdtempSync(path.join(tmp, "sf-check-"));
  const close = () => fs.rmSync(root, { recursive: true, force: true });
  const copy = path.join(root, "source");
  try {
    fs.cpSync(repo, copy, {
      recursive: true, filter: file => {
        if (file !== repo && excluded.test(path.basename(file))) return false;
        const stat = fs.lstatSync(file);
        if (!stat.isDirectory() && !stat.isFile()) throw new Error("Trial requires regular files and directories");
        return true;
      },
    });
  } catch (err) {
    close();
    throw err;
  }
  const env: Record<string, string | undefined> = Object.fromEntries(Object.keys(process.env).map(k => [k, undefined]));
  Object.assign(env, {
    PATH: tools.path, HOME: root, USERPROFILE: root, TMPDIR: root, TMP: root, TEMP: root, CI: "true",
    npm_config_offline: "true", npm_config_audit: "false", npm_config_fund: "false",
    COREPACK_ENABLE_NETWORK: "0", YARN_ENABLE_NETWORK: "0", YARN_OFFLINE: "true",
  });
  if (process.platform === "win32") env.SystemRoot = process.env.SystemRoot;
  async function run(check: DeterministicCheck, timeoutSec: number): Promise<TrialResult> {
    const cwd = path.resolve(copy, check.cwd ?? ".");
    if (!inside(copy, cwd) || fs.realpathSync(cwd) !== cwd) throw new Error("Invalid trial working directory");
    const [tool, ...args] = check.command.split(" ");
    const command = tools.find(tool!);
    if (!command) throw new Error("Trial tool no longer available");
    const shim = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(command);
    const result = await execSilent({
      command: shim ? '"' + command + '"' : command, args, cwd, env, shell: shim,
      mode: "node-hidden", killProcessGroup: true, timeoutSec,
    });
    const { exitCode, timedOut, durationMs } = result;
    const missing = !timedOut && exitCode !== 0 && (
      exitCode === 127 || result.error ? "executable"
      : /ENOTCACHED|ERR_PNPM_NO_OFFLINE|cache mode is 'only-if-cached'|Can't make a request in offline mode/i.test(result.stderr)
        ? "offline-dependencies" : undefined);
    return { name: check.name, exitCode, timedOut, durationMs, ...(missing ? { missing } : {}) };
  }
  return { copy, close, run };
}
