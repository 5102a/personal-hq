import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

export function reviewLimits(env: NodeJS.ProcessEnv) {
  function number(key: string, fallback: number, min: number, max: number) {
    const raw = env[key];
    if (raw !== undefined && !/^\d+$/.test(raw)) throw new Error("Invalid " + key);
    const value = Number(raw ?? fallback);
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error("Invalid " + key);
    return value;
  }
  return {
    idleMs: number("SF_REVIEW_IDLE_SEC", 360, 1, 86400) * 1000,
    deadlineMs: number("SF_REVIEW_DEADLINE_SEC", 1800, 1, 86400) * 1000,
    retries: number("SF_REVIEW_RETRIES", 3, 0, 8),
    baseMs: number("SF_REVIEW_BACKOFF_SEC", 30, 1, 3600) * 1000,
  };
}

export function backoffMs(base: number, retry: number) {
  return Math.round(base * 2 ** retry * (0.8 + Math.random() * 0.4));
}

type Decision = { approved: boolean; summary: string; blockers: string[]; suggestions: string[] };

function decision(raw: unknown): Decision {
  const d = typeof raw === "string" ? JSON.parse(raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1")) : raw;
  if (!d || typeof d.approved !== "boolean" || typeof d.summary !== "string" || !d.summary.trim() ||
      ![d.blockers, d.suggestions].every(a => Array.isArray(a) && a.every(s => typeof s === "string")) ||
      Object.keys(d).length !== 4 || (d.approved && d.blockers.length)) throw new Error("invalid decision");
  return d;
}

type Start = () => ChildProcessWithoutNullStreams;
type Log = (event: string, fields: Record<string, number | string | null>) => void;

function providerError(text: string) {
  if (/authentication_error|invalid_request_error|permission_error|\b(400|401|403|404|422)\b|invalid (api key|argument)|not logged in|unrecognized option|has no effect/i.test(text)) return "rejected";
  if (/rate_limit|rate limit exceeded|\b429\b|too many requests/i.test(text)) return "rate_limit";
  if (/\b(408|500|502|503|504|529|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED)\b|overloaded_error|server_error|connection error|request timed out|temporarily unavailable/i.test(text)) return "transient";
  return "provider_failed";
}

async function attempt(child: ChildProcessWithoutNullStreams, input: string, idleMs: number, end: number, log: Log) {
  const started = performance.now();
  let last = started, events = 0, chunks = 0, calls = 0;
  let stop = "", stderr = "", pending = "", failure = "";
  let final: Record<string, unknown> | undefined;
  const stats = () => ({ events, chunks, calls, idleMs: Math.round(performance.now() - last) });
  let cleanup: NodeJS.Timeout | undefined;
  function kill(reason: string) {
    if (stop) return;
    stop = reason;
    if (child.pid) {
      try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      // Never wait indefinitely on an inherited pipe or retry with an unconfirmed child.
      cleanup = setTimeout(() => {
        stop = "cleanup_unconfirmed";
        child.stdout.destroy();
        child.stderr.destroy();
        child.stdin.destroy();
        child.unref();
        finish({ code: null, signal: null });
      }, 2000);
    }
  }
  const abort = () => kill("cancelled");
  process.on("SIGTERM", abort);
  process.on("SIGINT", abort);
  const idle = setTimeout(() => kill("idle_timeout"), idleMs);
  const deadline = setTimeout(() => kill("deadline"), Math.max(1, end - started));
  const heartbeat = setInterval(() => log("progress", stats()), 15000);
  type Exit = { code: number | null; signal: string | null };
  let finish: (exit: Exit) => void;
  const closed = new Promise<Exit>(resolve => {
    finish = resolve;
    child.on("error", () => { failure = "spawn_error"; });
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  child.stdin.on("error", () => { /* An early exit is classified from the terminal event and exit status. */ });
  child.stderr.setEncoding("utf8").on("data", text => { stderr = (stderr + text).slice(-8192); });
  function consume(text: string) {
    if (stop) return;
    pending += text;
    const lines = pending.split("\n");
    pending = lines.pop()!;
    if (pending.length > 8 * 1024 * 1024) return kill("invalid_stream");
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        events++;
        if (e.type === "stream_event" || e.type === "assistant" || e.type === "user" || e.type === "result") {
          last = performance.now();
          idle.refresh();
        }
        if (e.type === "stream_event" && e.event?.type === "content_block_delta" && ++chunks === 1) log("first_delta", stats());
        if (e.type === "stream_event" && e.event?.content_block?.type === "tool_use") calls++;
        if (e.type === "system" && e.subtype === "init") log("init", stats());
        if (e.type === "assistant" && e.error) failure = providerError(String(e.error));
        if (e.type === "error") failure = providerError(JSON.stringify(e.error) ?? "");
        if (failure === "rejected") return kill("rejected");
        if (e.type === "result") {
          if (final) return kill("invalid_stream");
          final = e;
        }
      } catch { return kill("invalid_stream"); }
    }
  }
  child.stdout.setEncoding("utf8").on("data", consume).on("end", () => { if (pending.trim()) consume("\n"); });
  child.stdin.end(input);
  const { code, signal } = await closed;
  clearTimeout(cleanup);
  clearInterval(heartbeat);
  clearTimeout(idle);
  clearTimeout(deadline);
  process.off("SIGTERM", abort);
  process.off("SIGINT", abort);
  log("exit", { ...stats(), code, signal, stop });
  if (stop === "idle_timeout" && (failure === "rejected" || providerError(stderr) === "rejected")) return { reason: "rejected" };
  if (stop) return { reason: stop };
  if (signal || code === 143 || code === 137) return { reason: "interrupted" };
  if (pending.trim()) return { reason: "invalid_stream" };
  if (/has no effect|unrecognized option/i.test(stderr) ||
      (final?.permission_denials !== undefined && (!Array.isArray(final.permission_denials) || final.permission_denials.length))) {
    return { reason: "rejected" };
  }
  if (code !== 0 || !final || final.is_error !== false || final.subtype !== "success") {
    const reason = providerError(stderr + "\n" + JSON.stringify([final?.error, final?.errors, final?.result]));
    return { reason: reason === "provider_failed" && failure ? failure : reason };
  }
  try { return { value: decision(final.structured_output ?? final.result) }; }
  catch { return { reason: "invalid_decision" }; }
}

export async function runReview(start: Start, input: string, limits: ReturnType<typeof reviewLimits>, write: (line: string) => void) {
  const began = performance.now(), end = began + limits.deadlineMs;
  for (let i = 0; i <= limits.retries && performance.now() < end; i++) {
    const log: Log = (event, fields) => write(JSON.stringify({ event, attempt: i + 1, elapsedMs: Math.round(performance.now() - began), ...fields }));
    log("start", limits);
    let child: ChildProcessWithoutNullStreams;
    try { child = start(); } catch { throw new Error("review_spawn_error"); }
    const result = await attempt(child, input, limits.idleMs, end, log);
    if (performance.now() >= end || result.reason === "deadline") break;
    if (result.value) return result.value;
    const reason = result.reason!;
    log("failure", { reason });
    if (!["idle_timeout", "rate_limit", "transient"].includes(reason)) throw new Error("review_" + reason);
    if (process.platform !== "win32" && child.pid) {
      let gone = false;
      try { process.kill(-child.pid, 0); }
      catch (e) { gone = (e as NodeJS.ErrnoException).code === "ESRCH"; }
      if (!gone) throw new Error("review_cleanup_unconfirmed");
    }
    if (i === limits.retries) {
      if (reason === "idle_timeout") break;
      throw new Error("review_retry_exhausted:" + reason);
    }
    const delayMs = backoffMs(limits.baseMs, i);
    if (performance.now() + delayMs >= end) {
      log("backoff_exceeds_deadline", { reason, delayMs });
      break;
    }
    log("backoff", { reason, delayMs });
    await sleep(delayMs);
  }
  throw new Error("review_timeout_exhausted");
}
