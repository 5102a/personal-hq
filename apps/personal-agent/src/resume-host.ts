import { execFile } from "node:child_process";
import { win32 } from "node:path";
import { fileURLToPath } from "node:url";

import { createHash } from "node:crypto";

type Context = { eventId: string; goal: string; acceptance: string;
  steps: { name: string; system: string; state: string; proof: string }[]; next: number };
type Receipt = { ack: string; decision: "advance"; contextDigest: string; nonce: string;
  inputTokens?: number; outputTokens?: number; costUsd?: number };

function serialize(context: Context) {
  try {
    const raw = JSON.stringify(context);
    const data: Context = JSON.parse(raw);
    if (Buffer.byteLength(raw) > 65536 || Object.keys(data).length !== 5 ||
      ![data.eventId, data.goal, data.acceptance].every(s => typeof s === "string") ||
      !data.eventId || !Array.isArray(data.steps) || !Number.isSafeInteger(data.next) ||
      data.next < 0 || data.next >= data.steps.length ||
      !data.steps.every(s => Object.keys(s).length === 4 &&
        [s.name, s.system, s.state, s.proof].every(v => typeof v === "string"))) throw Error();
    return { raw, eventId: data.eventId };
  } catch {
    throw Error("resume_context");
  }
}

export function resumeResult(raw: string, eventId: string, contextDigest: string): Receipt {
  try {
    const envelope = JSON.parse(raw);
    const { nonce, echo } = envelope;
    if (typeof nonce !== "string" || !/^[a-f0-9]{32}$/.test(nonce) || echo !== nonce) throw Error();
    const receipt: Receipt = { ack: eventId, decision: "advance", contextDigest, nonce };
    const usage = envelope.usage;
    if (Number.isSafeInteger(usage?.input_tokens) && usage.input_tokens >= 0) receipt.inputTokens = usage.input_tokens;
    if (Number.isSafeInteger(usage?.output_tokens) && usage.output_tokens >= 0) receipt.outputTokens = usage.output_tokens;
    if (Number.isFinite(envelope.total_cost_usd) && envelope.total_cost_usd >= 0) receipt.costUsd = envelope.total_cost_usd;
    return receipt;
  } catch {
    throw Error("resume_response");
  }
}

const helper = fileURLToPath(new URL("../scripts/resume.pyw", import.meta.url));
const errors = new Map([[2, "resume_credentials"], [3, "resume_timeout"], [4, "resume_output"], [5, "resume_response"]]);

export async function resumeHost({ pythonw, claude }: { pythonw: string; claude: string }, context: Context): Promise<Receipt> {
  const { raw: payload, eventId } = serialize(context);
  for (const [path, name] of [[pythonw, "pythonw.exe"], [claude, "claude.exe"]] as const) {
    if (process.platform !== "win32" || typeof path !== "string" || !/^[a-z]:[\\/]/i.test(path)
      || path.includes("\0") || win32.basename(path).toLowerCase() !== name) throw Error("resume_config");
  }
  const system32 = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  const env: NodeJS.ProcessEnv = { PATH: system32, ComSpec: win32.join(system32, "cmd.exe"), PATHEXT: ".COM;.EXE;.BAT;.CMD" };
  for (const key of ["SystemRoot", "USERPROFILE", "TEMP", "TMP", "ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_MODEL"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const raw = await new Promise<string>((resolve, reject) => {
    const child = execFile(pythonw, ["-I", "-B", helper, claude],
      { windowsHide: true, env, timeout: 64000, maxBuffer: 65536, encoding: "utf8" },
      (error, stdout) => {
        if (!error) return resolve(stdout);
        reject(Error(error.killed ? "resume_timeout" : errors.get(Number(error.code)) ?? "resume_failed"));
      });
    child.stdin?.on("error", () => reject(Error("resume_failed")));
    child.stdin?.end(payload);
  }).catch(error => { throw Error(/^resume_(credentials|timeout|output|response)$/.test(error.message) ? error.message : "resume_failed"); });
  return resumeResult(raw, eventId, createHash("sha256").update(payload).digest("hex"));
}
