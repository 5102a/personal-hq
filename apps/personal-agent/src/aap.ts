import { createPublicKey, verify as verifySignature } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { Adapter, Outcome } from "./adapter.ts";
import { check, fields, key, text } from "./store.ts";

function batch(input: unknown) {
  fields(input, ["provider", "startUrl", "button", "result", "expected", "waitMs", "receiptKey"]);
  const { provider, startUrl, button, result, expected, waitMs, receiptKey } = input;
  check(receiptKey === undefined || (typeof receiptKey === "string" && /^[\w-]{43}$/.test(receiptKey) &&
    Buffer.from(receiptKey, "base64url").toString("base64url") === receiptKey));
  check(typeof provider === "string" && /^[\p{L}\p{N}_][\p{L}\p{N}_. -]{0,99}$/u.test(provider) && provider === provider.trim());
  check(typeof startUrl === "string" && startUrl.length <= 2048 &&
    /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}(?:\/[A-Za-z0-9._/-]*)?$/.test(startUrl));
  const url = new URL(startUrl);
  check(url.href === startUrl || url.href === startUrl + "/");
  const id = /^#[A-Za-z_][A-Za-z0-9_-]{0,99}$/;
  check(typeof button === "string" && id.test(button) && typeof result === "string" && id.test(result));
  check(text(expected).length <= 1000 && typeof expected === "string" && expected.replace(/\s+/gu, " ").trim() === expected);
  check(waitMs === undefined || (typeof waitMs === "number" && Number.isInteger(waitMs) && waitMs >= 50 && waitMs <= 15000));
  const steps = [
    ...(waitMs ? [{ op: "wait", ms: waitMs }] : []),
    { op: "click", selector: button },
    { op: "wait", selector: result },
    { op: "read", selector: result, text: expected },
  ];
  return { provider, startUrl, expected, steps, button, receiptKey };
}

function childEnv() {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ["USERPROFILE", "HOME", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP", "TMPDIR", "PATH",
    "SystemRoot", "WINDIR", "ProgramFiles", "ProgramFiles(x86)", "AAP_DATA_DIR", "AAP_BROWSER_TASK_CONFIG", "AAP_STATE_DB"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  if (process.platform === "win32") {
    check(env.SystemRoot);
    const system = join(env.SystemRoot, "System32");
    env.PATH = system + ";" + (env.PATH ?? "");
    env.ComSpec = join(system, "cmd.exe");
    env.PATHEXT = ".COM;.EXE;.BAT;.CMD";
  }
  return env;
}

async function context(plan: unknown, operationId: string) {
  const { startUrl, provider, steps, expected, button, receiptKey } = batch(plan);
  const root = process.env.PA_AAP_MCP;
  check(root && isAbsolute(root), "aap_mcp_required");
  check(key(operationId).length <= 120);
  const env = childEnv();
  const load = (name: string) => import(pathToFileURL(join(root, "shared", name)).href);
  const { resolveStateDbPath, computeActionFingerprint } = await load("state-kernel.mjs");
  const path = resolveStateDbPath(env);
  check(isAbsolute(path), "aap_persistent_db_required");
  const bindingHash = computeActionFingerprint({ domain: "browser", target: startUrl, steps });
  // openStateKernel performs migrations and corruption recovery, even for a lookup.
  const lookup = () => {
    if (!existsSync(path)) return;
    const db = new DatabaseSync(path, { readOnly: true, timeout: 1000 });
    try {
      const row = db.prepare("SELECT domain, target, binding_hash, state, effect, trace_id FROM operations WHERE operation_id = ?").get(operationId);
      if (!row) return;
      check(row.domain === "browser" && row.target === startUrl && row.binding_hash === bindingHash, "aap_binding_mismatch");
      const { state, effect, trace_id: traceId } = row;
      check(typeof state === "string" && typeof effect === "string" && typeof traceId === "string");
      return { operationId, bindingHash, provider, state, effect, traceId };
    } finally { db.close(); }
  };
  return { root, env, load, lookup, expected, button, receiptKey, bindingHash, args: { startUrl, provider, steps, operationId,
    humanize: "natural", keepOpen: false, keepSession: false, timeoutMs: 35000 } };
}

type Context = Awaited<ReturnType<typeof context>>;
const pause = (exception: string): Outcome => ({ status: "paused", exception });

async function businessReceipt(ctx: Context, row: NonNullable<ReturnType<Context["lookup"]>>, previous?: Outcome): Promise<Outcome> {
  const { receiptKey, args: { startUrl }, button, expected } = ctx;
  check(receiptKey);
  // Verify the browser actually clicked this target and closed its own tab.
  // A business commit proves the effect, not that the browser read the reply.
  const events = (await trace(ctx, row.traceId)).map(line => JSON.parse(line));
  const last = events.at(-1);
  const clicks = events.filter(e => e.event === "batch_step" && e.op === "click");
  check(events.some(e => e.event === "task_started" && e.tool === "browser_batch" &&
    e.replayUrl === startUrl && e.humanizePreset === "natural") &&
    events.some(e => e.event === "page_navigated" && e.url === startUrl) &&
    clicks.length === 1 && clicks[0].ok === true && clicks[0].stepSpec?.selector === button &&
    ["task_failed", "task_completed"].includes(last.event) && last.tool === "browser_batch" &&
    last.provider === row.provider && last.tabCleanup === "closed", "aap_cleanup_unverified");

  const url = startUrl.replace(/\/$/, "") + "/receipts/" + encodeURIComponent(row.operationId);
  const response = await fetch(url, { method: "GET", redirect: "error", cache: "no-store",
    credentials: "omit", signal: AbortSignal.timeout(4000) });
  check(response.status === 200 && response.body &&
    response.headers.get("content-type")?.split(";")[0]?.trim() === "application/json");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    check(size <= 16384);
    chunks.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  fields(data, ["schema", "operationId", "target", "button", "status", "count", "result", "receiptId", "signature"]);
  const receiptId = key(data.receiptId);
  const { schema, operationId, target, status, count, result, signature } = data;
  check(schema === "pa-receipt-v1" && operationId === row.operationId && target === startUrl &&
    data.button === button && status === "committed" && count === 1 && result === expected &&
    typeof signature === "string" && /^[\w-]{86}$/.test(signature));
  const payload = JSON.stringify([schema, operationId, target, button, status, count, result, receiptId]);
  const publicKey = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: receiptKey } });
  check(verifySignature(null, Buffer.from(payload), publicKey, Buffer.from(signature, "base64url")), "aap_signature");
  const evidence = { ...row, receiptId, businessResult: result, commitCount: count, signature,
    tabCleanup: "closed", humanize: "natural" };
  if (previous?.status === "completed") check(isDeepStrictEqual(previous.evidence, evidence), "aap_changed");
  return { status: "completed", evidence };
}

async function trace(ctx: Context, traceId: string) {
  const { resolveBrowserConfigPath } = await ctx.load("aap-paths.mjs");
  const root = dirname(resolveBrowserConfigPath(ctx.env));
  const file = join(root, "browser-recovery", "traces", traceId + ".jsonl");
  return readFileSync(file, "utf8").trimEnd().split("\n");
}

async function verify(ctx: Context, previous?: Outcome): Promise<Outcome> {
  const row = ctx.lookup();
  if (!row || !/^[A-Za-z0-9_-]{8,80}$/.test(row.traceId)) return pause("aap_missing_receipt");
  const { state, effect, traceId, provider } = row;
  if (ctx.receiptKey && state === effect && (state === "unknown" || state === "applied")) {
    return businessReceipt(ctx, row, previous);
  }
  if (state === "applied" && effect === "applied") {
    const proof = previous?.evidence;
    if (previous?.status === "completed" && proof && Object.entries(row).every(([k, v]) => proof[k] === v) &&
      proof.readText === ctx.expected && proof.tabCleanup === "closed" && proof.humanize === "natural") {
      return { status: "completed", evidence: { ...row, readText: ctx.expected, tabCleanup: "closed", humanize: "natural" } };
    }
    return pause("aap_missing_read_proof");
  }
  if (state === "not_dispatched" && effect === "not_dispatched") {
    if (previous?.status !== "cancel_requested" && previous?.status !== "cancelled") {
      return { status: "failed", evidence: row, exception: "aap_not_dispatched" };
    }
    // Cancelled MCP requests can suppress the RPC reply. Verify actual tab cleanup in the original trace.
    const last = JSON.parse((await trace(ctx, traceId)).at(-1)!);
    if (last.event === "task_failed" && last.tool === "browser_batch" && last.provider === provider && last.tabCleanup === "closed") {
      return { status: "cancelled", evidence: { ...row, tabCleanup: "closed", cancelRequested: true } };
    }
    return pause("aap_cleanup_unverified");
  }
  return pause("aap_needs_reconciliation");
}

export const aap: Adapter = {
  validate(plan) { batch(plan); },
  async inspect(plan, operationId, previous) {
    try { return await verify(await context(plan, operationId), previous); }
    catch { return pause("aap_needs_reconciliation"); }
  },
  async run(plan, operationId, signal, checkAccess) {
    const ctx = await context(plan, operationId);
    const { args, env, root } = ctx;
    const { createStdioMcpChild } = await ctx.load("hub-stdio.mjs");
    if (ctx.lookup()) return pause("aap_operation_exists");
    if (signal.aborted) return { status: "cancelled", evidence: { operationId, effect: "not_dispatched" } };
    const child = createStdioMcpChild(join(root, "browser_task", "server.mjs"), { env });
    let requestId: number | undefined;
    const cancel = () => {
      if (requestId !== undefined) child.cancelRequest(requestId, "PA cancellation");
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      checkAccess();
      const response = await child.callTool("browser_batch", args, {
        signal, timeoutMs: 55000,
        onRequestId(id: number) {
          // AAP invokes this synchronously after initialization and immediately before sending tools/call.
          check(!ctx.lookup(), "aap_operation_exists");
          checkAccess();
          signal.throwIfAborted();
          requestId = id;
        },
      });
      const sc = response?.structuredContent;
      if (sc?.status === "approval_required" || sc?.accessGate?.detected) return pause("aap_human_required");
      if (!response?.isError && sc?.ok !== false && !sc?.error && sc?.effect === "applied" && sc.operationId === operationId &&
        sc.provider === args.provider && sc.url === new URL(args.startUrl).href &&
        sc.humanize?.preset === "natural" && sc.tabCleanup?.status === "closed" &&
        Array.isArray(sc.steps) && sc.steps.length === args.steps.length &&
        args.steps.every((s, i) => sc.steps[i]?.op === s.op) && sc.steps.at(-1).text === ctx.expected) {
        if (ctx.receiptKey) return await verify(ctx);
        const evidence = { operationId, bindingHash: ctx.bindingHash, provider: sc.provider, state: "applied",
          effect: sc.effect, traceId: sc.traceId, readText: sc.steps.at(-1).text, tabCleanup: sc.tabCleanup.status,
          humanize: sc.humanize.preset };
        return await verify(ctx, { status: "completed", evidence });
      }
    } catch (error) {
      if (requestId === undefined) {
        if (!signal.aborted) throw error;
        return { status: "cancelled", evidence: { operationId, effect: "not_dispatched" } };
      }
    } finally {
      signal.removeEventListener("abort", cancel);
      try {
        // The RPC can time out before native finish() and the final ledger transition.
        if (signal.aborted && requestId !== undefined) {
          const until = Date.now() + 16000;
          while (Date.now() < until) {
            const row = ctx.lookup();
            if (row && row.state !== "reserved" && row.state !== "dispatching") break;
            await delay(100);
          }
        }
      } finally { await child.close(); }
    }
    return aap.inspect(plan, operationId, signal.aborted ? { status: "cancel_requested" } : undefined);
  },
};
