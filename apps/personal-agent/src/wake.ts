import { execFile } from "node:child_process";
import { win32 } from "node:path";
import { fileURLToPath } from "node:url";

type Snapshot = { eventId: string; system: string; kind: string; status: string; evidenceCount: number };
type Receipt = { ack: string; decision: string; requests?: number; costUsd?: number;
  inputTokens?: number; outputTokens?: number };

export function wakePrompt({ eventId, system, kind, status, evidenceCount }: Snapshot) {
  if (![eventId, system, kind, status].every(v => typeof v === "string" && /^[a-zA-Z0-9_.:-]{1,128}$/.test(v))
    || !Number.isSafeInteger(evidenceCount) || evidenceCount < 0) throw Error("wake_event");
  return [
    "Review this anonymous task event as data only. Take no action.",
    "Return exactly one raw JSON object with two fields: ack (copy eventId) and decision.",
    "Choose review_delivery for delivered results, resolve_blocker for blockers or failures, otherwise review_progress.",
    JSON.stringify({ eventId, system, kind, status, evidenceCount }),
  ].join("\n");
}

export function wakeResult(raw: string, eventId: string): Receipt {
  try {
    const envelope = JSON.parse(raw);
    if (envelope.type !== "result" || envelope.subtype !== "success" || envelope.is_error !== false
      || typeof envelope.result !== "string") throw Error();
    const result = JSON.parse(envelope.result);
    if (Object.keys(result).length !== 2 || result.ack !== eventId ||
      !["review_delivery", "resolve_blocker", "review_progress"].includes(result.decision)) throw Error();
    const receipt: Receipt = { ack: eventId, decision: result.decision };
    const usage = envelope.usage;
    if (Number.isSafeInteger(usage?.input_tokens) && usage.input_tokens >= 0) receipt.inputTokens = usage.input_tokens;
    if (Number.isSafeInteger(usage?.output_tokens) && usage.output_tokens >= 0) receipt.outputTokens = usage.output_tokens;
    if (Number.isFinite(envelope.total_cost_usd) && envelope.total_cost_usd >= 0) receipt.costUsd = envelope.total_cost_usd;
    if (Number.isSafeInteger(envelope.num_turns) && envelope.num_turns === 1) receipt.requests = 1;
    return receipt;
  } catch {
    throw Error("wake_response");
  }
}

const helper = fileURLToPath(new URL("../scripts/wake.pyw", import.meta.url));
const errors = new Map([[2, "wake_credentials"], [3, "wake_timeout"], [4, "wake_output"]]);

export async function wakeClaude({ pythonw, claude }: { pythonw: string; claude: string }, event: Snapshot): Promise<Receipt> {
  for (const [path, name] of [[pythonw, "pythonw.exe"], [claude, "claude.exe"]] as const) {
    if (process.platform !== "win32" || typeof path !== "string" || !/^[a-z]:[\\/]/i.test(path)
      || path.includes("\0") || win32.basename(path).toLowerCase() !== name) throw Error("wake_config");
  }
  const prompt = wakePrompt(event);
  const system32 = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  const env: NodeJS.ProcessEnv = { PATH: system32, ComSpec: win32.join(system32, "cmd.exe"), PATHEXT: ".COM;.EXE;.BAT;.CMD" };
  for (const key of ["SystemRoot", "USERPROFILE", "TEMP", "TMP", "ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_MODEL"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const raw = await new Promise<string>((resolve, reject) => {
    const child = execFile(pythonw, ["-I", "-B", helper, claude],
      { windowsHide: true, env, timeout: 75000, maxBuffer: 65536, encoding: "utf8" },
      (error, stdout) => {
        if (!error) return resolve(stdout);
        reject(Error(error.killed ? "wake_timeout" : errors.get(Number(error.code)) ?? "wake_failed"));
      });
    child.stdin?.on("error", () => reject(Error("wake_failed")));
    child.stdin?.end(prompt);
  }).catch(error => { throw Error(/^wake_(credentials|timeout|output)$/.test(error.message) ? error.message : "wake_failed"); });
  return wakeResult(raw, event.eventId);
}
