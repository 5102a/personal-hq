import { guardTree } from "./process-tree.js";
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
  signal?: AbortSignal;
}

export interface SilentExecResult {
  processExited?: boolean;
  spawnFailed?: boolean;
  peakProcesses?: number;
  stoppedBy?: "cancelled" | "process_limit" | "output_limit" | "cleanup_unconfirmed" | "stdin_error" | "output_error" | "monitor_unavailable";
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
    const abort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", abort);
      if (child.pid) killTreeHidden(child.pid);
      cleanup();
      const cancelled = opts.signal?.aborted && opts.signal.reason?.name !== "TimeoutError";
      resolve({
        exitCode: cancelled ? 130 : 124,
        stoppedBy: cancelled ? "cancelled" : undefined,
        stdout: "",
        stderr: cancelled ? "Cancelled" : `Outer watchdog timed out after ${timeoutSec}s`,
        timedOut: !cancelled,
        durationMs: Date.now() - started,
        modeUsed: "pythonw",
      });
    };
    const timer = setTimeout(abort, outerWatchdogMs);
    opts.signal?.addEventListener("abort", abort, { once: true });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", abort);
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
      opts.signal?.removeEventListener("abort", abort);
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
    let stoppedBy: SilentExecResult["stoppedBy"];
    let bytes = 0;
    let brokenInput = false;
    let completed = false;
    let cleanup: Promise<{ processExited: boolean; peakProcesses: number }> | undefined;
    let drain: NodeJS.Timeout | undefined;
    const tree = group && child.pid ? guardTree(child.pid, stop) : undefined;
    const timer = setTimeout(() => stop(), timeoutMs);
    const abort = () => stop(opts.signal?.reason?.name === "TimeoutError" ? undefined : "cancelled");
    opts.signal?.addEventListener("abort", abort, { once: true });

    function cleanupTree(terminate: boolean) {
      if (tree) cleanup ??= tree(terminate);
      else if (terminate && child.pid && child.exitCode === null && child.signalCode === null) killTreeHidden(child.pid);
      // A descendant can inherit pipes and outlive the leader. Never wait for EOF forever.
      drain ??= setTimeout(() => {
        if (completed) return;
        stoppedBy ??= "cleanup_unconfirmed";
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.stdin?.destroy();
        child.unref();
        void finish(1);
      }, 3000);
    }

    function stop(reason?: SilentExecResult["stoppedBy"]) {
      if (completed || stoppedBy || timedOut) return;
      timedOut = !reason;
      stoppedBy = reason;
      cleanupTree(true);
    }

    function capture(chunks: Buffer[], forward?: (text: string) => void) {
      return (data: Buffer) => {
        bytes += data.length;
        if (opts.killProcessGroup && bytes > 16 * 1024 * 1024) return stop("output_limit");
        chunks.push(data);
        try { forward?.(data.toString("utf8")); }
        catch { stop("output_error"); }
      };
    }

    async function finish(code: number | null, error?: string) {
      if (completed) return;
      completed = true;
      clearTimeout(timer);
      clearTimeout(drain);
      opts.signal?.removeEventListener("abort", abort);
      const observation = await cleanup;
      if (brokenInput && code === 0 && !timedOut) stoppedBy ??= "stdin_error";
      if (observation?.processExited === false) stoppedBy ??= "cleanup_unconfirmed";
      resolve({
        ...observation,
        ...(error && !child.pid && { spawnFailed: true }),
        stoppedBy,
        exitCode: timedOut ? 124 : stoppedBy === "cancelled" ? 130 : stoppedBy && !code ? 1 : code ?? 1,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: error ?? Buffer.concat(errChunks).toString("utf8"),
        timedOut, durationMs: Date.now() - started,
        error: error ?? stoppedBy, modeUsed: "node-hidden",
      });
    }

    child.stdout?.on("data", capture(outChunks, opts.onStdout));
    child.stderr?.on("data", capture(errChunks, opts.onStderr));
    child.once("error", err => {
      if (!child.pid) void finish(127, err.message);
      else stop("cleanup_unconfirmed");
    });
    child.once("exit", () => { if (!completed && tree) cleanupTree(false); });
    child.once("close", code => { void finish(code); });
    child.stdin?.on("error", err => {
      if ((err as NodeJS.ErrnoException).code === "EPIPE") brokenInput = true;
      else stop("stdin_error");
    });
    child.stdin?.end(opts.stdin);
  });
}

export async function execSilent(opts: SilentExecOptions): Promise<SilentExecResult> {
  opts.signal?.throwIfAborted();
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
    killProcessGroup: true,
    ...opts,
    command: commandLine,
    args: [],
    shell: true,
  });
}
