import fs from "node:fs";
import path from "node:path";
import type { SilentExecOptions } from "./silent-exec.js";
import { ReviewEvidenceError } from "../adapters/review.js";

const sandbox = `(version 1)
(deny default)
(allow process-exec (literal (param "PROGRAM")))
(allow sysctl-read file-map-executable)
(allow signal (target self))
(allow file-read* (literal "/") (literal "/dev/null") (literal "/dev/urandom")
  (literal "/private/etc/localtime") (subpath "/System/Library") (subpath "/usr/lib")
  (literal (param "PROGRAM")) (subpath (param "VIEW")) (subpath (param "SCRATCH")))
(allow file-write* (literal "/dev/null") (subpath (param "SCRATCH")))`;

// A verifier may need a checkout and a toolchain. A reviewer sees only the supplied snapshot.
export function reviewCommand(options: SilentExecOptions, scratch: string): SilentExecOptions {
  if (options.shell || !options.cwd || !options.command) throw new ReviewEvidenceError("isolation_unavailable");
  const view = fs.realpathSync(options.cwd);
  if (view !== options.cwd || fs.realpathSync(scratch) !== scratch || path.dirname(view) !== path.dirname(scratch) ||
      view === scratch || !fs.lstatSync(view).isDirectory() || !fs.lstatSync(scratch).isDirectory()) {
    throw new ReviewEvidenceError("unsafe_view");
  }
  const env: Record<string, string | undefined> = Object.fromEntries(Object.keys(process.env).map(k => [k, undefined]));
  Object.assign(env, { HOME: scratch, USERPROFILE: scratch, TMPDIR: scratch, TMP: scratch, TEMP: scratch, CI: "true", PATH: "/usr/bin:/bin" });
  const safe = { ...options, env, shell: false, mode: "node-hidden" as const, killProcessGroup: true };
  const program = options.command === "node" ? process.execPath : path.isAbsolute(options.command)
    ? options.command : (process.env.PATH ?? "").split(path.delimiter).filter(path.isAbsolute)
      .map(dir => path.join(dir, options.command)).find(file => fs.statSync(file, { throwIfNoEntry: false })?.isFile());
  if (!program) throw new ReviewEvidenceError("isolation_unavailable");
  const executable = fs.realpathSync(program);
  const args = [...options.args ?? []];
  // Copy only the configured Node entry point. Never grant read access to its parent or project config.
  if (executable === fs.realpathSync(process.execPath) && args[0] && path.isAbsolute(args[0]) && /\.[cm]?js$/.test(args[0])) {
    const entry = fs.lstatSync(args[0]);
    if (!entry.isFile() || entry.nlink !== 1) throw new ReviewEvidenceError("unsafe_launcher");
    const dest = path.join(scratch, "entry" + path.extname(args[0]));
    fs.copyFileSync(args[0], dest, fs.constants.COPYFILE_EXCL);
    args[0] = dest;
  }
  if (process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec")) {
    // Node resolves its entry point with lstat on each ancestor. This grants no directory listing.
    const parents: string[] = [];
    for (let dir = path.dirname(view); dir !== "/"; dir = path.dirname(dir)) parents.push(dir);
    const metadata = parents.map((_, i) => `(literal (param "P${i}"))`).join(" ");
    return { ...safe, command: "/usr/bin/sandbox-exec", args: [...parents.flatMap((p, i) => ["-D", "P" + i + "=" + p]),
      "-D", "PROGRAM=" + executable,
      "-D", "SCRATCH=" + scratch, "-D", "VIEW=" + view, "-p", sandbox + "(allow file-read-metadata " + metadata + ")", executable, ...args] };
  }
  if (process.platform === "linux" && fs.existsSync("/usr/bin/bwrap")) {
    const mounts = ["/usr/lib", "/usr/lib64", "/lib", "/lib64", "/etc/ld.so.cache", executable, view]
      .filter(p => fs.existsSync(p)).flatMap(p => ["--ro-bind", p, p]);
    return { ...safe, command: "/usr/bin/bwrap", args: ["--die-with-parent", "--unshare-all", "--new-session",
      "--dev", "/dev", "--proc", "/proc", ...mounts, "--bind", scratch, scratch,
      "--chdir", view, "--", executable, ...args] };
  }
  throw new ReviewEvidenceError("isolation_unavailable");
}
