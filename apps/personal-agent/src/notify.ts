import { execFile } from "node:child_process";
import { isAbsolute, join, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { check, key } from "./store.ts";

type Job = { job_id: string; status: string };
type Source = { subscribe(listener: (value: Job) => void): () => void; get(id: string): Job };

// The event carries no authority. PA reads its own immutable plan and checks the original key.
export function subscribeAcp(source: Source, jobId: string, notify: () => Promise<boolean>) {
  key(jobId);
  let closed = false;
  let off: (() => void) | undefined;
  const stop = () => {
    closed = true;
    const unsubscribe = off;
    off = undefined;
    unsubscribe?.();
  };
  const onJob = (job: Job) => {
    if (closed || job.job_id !== jobId || !["succeeded", "failed", "canceled"].includes(job.status)) return;
    stop();
    // Keep the Runtime observer independent of notification errors. Timer handles missed hints.
    void Promise.resolve().then(notify).catch(() => false);
  };
  off = source.subscribe(onJob);
  if (closed) stop();
  else {
    try { onJob(source.get(jobId)); }
    catch (error) { stop(); throw error; }
  }
  return stop;
}

export function notifyWatch(pythonw: string, config: string): Promise<boolean> {
  check(process.platform === "win32" && isAbsolute(config) && isAbsolute(pythonw) &&
    win32.basename(pythonw).toLowerCase() === "pythonw.exe");
  const script = fileURLToPath(new URL("../scripts/schedule.pyw", import.meta.url));
  const system = join(process.env.SystemRoot!, "System32");
  const env: NodeJS.ProcessEnv = { PATH: system, ComSpec: join(system, "cmd.exe"), PATHEXT: ".COM;.EXE;.BAT;.CMD" };
  for (const k of ["SystemRoot", "USERPROFILE", "TEMP", "TMP", "WINDIR", "LOCALAPPDATA", "APPDATA"]) {
    if (process.env[k]) env[k] = process.env[k];
  }
  return new Promise(resolve => {
    const child = execFile(pythonw, ["-I", "-B", script, "event", config],
      { windowsHide: true, env, timeout: 165000, maxBuffer: 8192 }, error => resolve(!error));
    child.stdin?.end();
  });
}
