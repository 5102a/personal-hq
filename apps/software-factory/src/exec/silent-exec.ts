import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SilentExecMode } from "../types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function findSilentExecPyw(startDir: string): string {
  let cur = startDir;
  for (let i = 0; i < 6; i++) {
    const candidate = path.join(cur, "scripts", "silent_exec.pyw");
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return path.resolve(startDir, "..", "..", "scripts", "silent_exec.pyw");
}

const SILENT_EXEC_PYW = findSilentExecPyw(__dirname);

export interface SilentExecOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutSec?: number;
  shell?: boolean;
  stdin?: string;
  mode?: SilentExecMode;
  pythonwPath?: string;
  onStdout?: (text: string) => void;
  onStderr?: (text: string) => void;
  /** Include package-manager children in POSIX timeout cleanup. */
  killProcessGroup?: boolean;
}

export interface SilentExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
  error?: string;
  modeUsed: "pythonw" | "node-hidden";
}

let cachedPythonwPath: string | null | undefined;

export function normalizeChildEnv(
  extraEnv?: Record<string, string | undefined>
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined) {
        delete env[k];
      } else {
        env[k] = v;
      }
    }
  }

  if (process.platform === "win32") {
    const systemRoot = env.SystemRoot || "C:\\Windows";
    const system32 = path.join(systemRoot, "System32");
    const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH";
    const curPath = env[pathKey] ?? "";
    if (!curPath.toLowerCase().includes(system32.toLowerCase())) {
      env[pathKey] = curPath ? `${curPath};${system32}` : system32;
    }
    if (!env.ComSpec) {
      env.ComSpec = path.join(system32, "cmd.exe");
    }
    let pathext = env.PATHEXT ?? "";
    for (const ext of [".COM", ".EXE", ".BAT", ".CMD"]) {
      if (!pathext.toUpperCase().includes(ext)) {
        pathext = pathext ? `${pathext};${ext}` : ext;
      }
    }
    env.PATHEXT = pathext;
  }

  return env;
}

export function findPythonw(explicitPath?: string): string | null {
  if (explicitPath && fs.existsSync(explicitPath)) {
    return explicitPath;
  }
  if (cachedPythonwPath !== undefined) {
    return cachedPythonwPath;
  }
  if (process.platform !== "win32") {
    cachedPythonwPath = null;
    return null;
  }
  const res = spawnSync("where.exe", ["pythonw.exe"], {
    windowsHide: true,
    encoding: "utf8",
    timeout: 5000,
    env: normalizeChildEnv(),
  });
  if (res.status === 0 && res.stdout) {
    const first = res.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find((s) => s.length > 0 && fs.existsSync(s));
    if (first) {
      cachedPythonwPath = first;
      return first;
    }
  }
  cachedPythonwPath = null;
  return null;
}

function shouldUsePythonw(opts: SilentExecOptions, pythonw: string | null): boolean {
  if (process.platform !== "win32") return false;
  if (!pythonw || !fs.existsSync(SILENT_EXEC_PYW)) return false;
  const mode = opts.mode ?? "auto";
  if (mode === "node-hidden") return false;
  if (mode === "pythonw") return true;
  // In auto mode, use pythonw trampoline for shell commands and non-.exe commands
  // (e.g. npm global .cmd shims like codex/claude/pnpm/aap) so Windows never flashes a console.
  if (opts.shell) return true;
  const lower = path.basename(opts.command).toLowerCase();
  if (lower.endsWith(".exe") || lower === "git" || lower === "node") {
    return false;
  }
  return true;
}

function execViaPythonw(opts: SilentExecOptions, pythonw: string): Promise<SilentExecResult> {
  return new Promise((resolve) => {
    const token = crypto.randomBytes(6).toString("hex");
    const tmpDir = os.tmpdir();
    const jobFile = path.join(tmpDir, `sf-job-${token}.json`);
    const outFile = path.join(tmpDir, `sf-out-${token}.json`);
    const timeoutSec = opts.timeoutSec ?? 300;
    const started = Date.now();

    const envRecord: Record<string, string> = {};
    if (opts.env) {
      for (const [k, v] of Object.entries(opts.env)) {
        if (v !== undefined) envRecord[k] = v;
      }
    }

    fs.writeFileSync(
      jobFile,
      JSON.stringify({
        command: opts.command,
        args: opts.args ?? [],
        cwd: opts.cwd,
        env: envRecord,
        timeoutSec,
        shell: Boolean(opts.shell),
        stdin: opts.stdin,
      }),
      "utf8"
    );

    const cleanup = () => {
      try {
        if (fs.existsSync(jobFile)) fs.unlinkSync(jobFile);
      } catch {
        // ignore
      }
      try {
        if (fs.existsSync(outFile)) fs.unlinkSync(outFile);
      } catch {
        // ignore
      }
    };

    const child = spawn(pythonw, [SILENT_EXEC_PYW, jobFile, outFile], {
      windowsHide: true,
      shell: false,
      stdio: "ignore",
      env: normalizeChildEnv(),
    });

    const outerWatchdogMs = Math.ceil((timeoutSec + 15) * 1000);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
      cleanup();
      resolve({
        exitCode: 124,
        stdout: "",
        stderr: `Outer watchdog timed out after ${timeoutSec}s`,
        timedOut: true,
        durationMs: Date.now() - started,
        modeUsed: "pythonw",
      });
    }, outerWatchdogMs);

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve({
        exitCode: 127,
        stdout: "",
        stderr: err.message,
        timedOut: false,
        durationMs: Date.now() - started,
        error: err.message,
        modeUsed: "pythonw",
      });
    });

    child.on("close", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (fs.existsSync(outFile)) {
          const parsed = JSON.parse(fs.readFileSync(outFile, "utf8")) as Omit<SilentExecResult, "modeUsed">;
          cleanup();
          resolve({ ...parsed, modeUsed: "pythonw" });
          return;
        }
      } catch (err) {
        cleanup();
        resolve({
          exitCode: 1,
          stdout: "",
          stderr: `Failed reading pythonw result: ${err instanceof Error ? err.message : String(err)}`,
          timedOut: false,
          durationMs: Date.now() - started,
          modeUsed: "pythonw",
        });
        return;
      }
      cleanup();
      resolve({
        exitCode: 1,
        stdout: "",
        stderr: "pythonw helper exited without writing output file",
        timedOut: false,
        durationMs: Date.now() - started,
        modeUsed: "pythonw",
      });
    });
  });
}

function killTreeHidden(pid: number): void {
  if (process.platform === "win32") {
    spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
      timeout: 5000,
    });
  } else {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // ignore
    }
  }
}

function execViaNodeHidden(opts: SilentExecOptions): Promise<SilentExecResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const timeoutMs = Math.ceil((opts.timeoutSec ?? 300) * 1000);
    const group = process.platform !== "win32" && opts.killProcessGroup === true;
    const child = spawn(opts.command, opts.args ?? [], {
      detached: group,
      cwd: opts.cwd,
      env: normalizeChildEnv(opts.env),
      shell: Boolean(opts.shell),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        killTreeHidden(group ? -child.pid : child.pid);
      } else {
        child.kill();
      }
    }, timeoutMs);

    child.stdout?.on("data", (d: Buffer) => {
      outChunks.push(d);
      opts.onStdout?.(d.toString("utf8"));
    });
    child.stderr?.on("data", (d: Buffer) => {
      errChunks.push(d);
      opts.onStderr?.(d.toString("utf8"));
    });

    if (opts.stdin !== undefined) {
      child.stdin?.write(opts.stdin, "utf8");
    }
    child.stdin?.end();

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: 127,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: err.message,
        timedOut,
        durationMs: Date.now() - started,
        error: err.message,
        modeUsed: "node-hidden",
      });
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: timedOut ? 124 : code ?? 1,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        timedOut,
        durationMs: Date.now() - started,
        modeUsed: "node-hidden",
      });
    });
  });
}

export async function execSilent(opts: SilentExecOptions): Promise<SilentExecResult> {
  const pythonw = findPythonw(opts.pythonwPath);
  if (shouldUsePythonw(opts, pythonw) && pythonw) {
    return execViaPythonw(opts, pythonw);
  }
  return execViaNodeHidden(opts);
}

/**
 * Execute a shell command string cleanly without console window flashes.
 */
export async function execShellSilent(
  commandLine: string,
  opts: Omit<SilentExecOptions, "command" | "args" | "shell"> = {}
): Promise<SilentExecResult> {
  return execSilent({
    ...opts,
    command: commandLine,
    args: [],
    shell: true,
  });
}
