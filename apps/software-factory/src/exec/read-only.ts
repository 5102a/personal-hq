import fs from "node:fs";
import path from "node:path";
import { toolchain } from "../onboarding/trial.js";
import type { SilentExecOptions } from "./silent-exec.js";

const profile = "(version 1)(allow default)(deny file-write*)(deny network*)" +
  '(allow file-write* (subpath (param "SCRATCH")) (literal "/dev/null"))';

// Apply OS enforcement to the entire process tree. Changing cwd or checking Git afterwards cannot prevent writes.
export function readOnlyCommand(options: SilentExecOptions, scratch: string): SilentExecOptions {
  if (!fs.lstatSync(scratch).isDirectory() || fs.realpathSync(scratch) !== scratch) throw new Error("Invalid verification scratch directory");
  const env: Record<string, string | undefined> =
    Object.fromEntries(Object.keys(process.env).map(k => [k, undefined]));
  Object.assign(env, {
    PATH: toolchain(options.cwd!).path, HOME: scratch, USERPROFILE: scratch, TMPDIR: scratch, TMP: scratch, TEMP: scratch,
    CI: "true", GIT_OPTIONAL_LOCKS: "0", GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", COREPACK_ENABLE_NETWORK: "0", npm_config_offline: "true",
    SF_RESOURCE_ID: options.env?.SF_RESOURCE_ID,
  });
  const target = options.shell ? ["/bin/sh", "-c", options.command] : [options.command, ...options.args ?? []];
  const safe = { ...options, env, shell: false, mode: "node-hidden" as const, killProcessGroup: true };
  if (process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec")) {
    return { ...safe, command: "/usr/bin/sandbox-exec", args: ["-D", "SCRATCH=" + scratch, "-p", profile, ...target] };
  }
  if (process.platform === "linux" && fs.existsSync("/usr/bin/bwrap")) {
    return { ...safe, command: "/usr/bin/bwrap", args: ["--die-with-parent", "--unshare-all", "--ro-bind", "/", "/",
      "--dev", "/dev", "--proc", "/proc", "--bind", scratch, scratch, "--chdir", path.resolve(options.cwd!), "--", ...target] };
  }
  throw new Error("Read-only command isolation unavailable. No unrestricted fallback is allowed.");
}
