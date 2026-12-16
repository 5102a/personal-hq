import type { TraceInput } from "../trace/model.js";

type Usage = Pick<TraceInput, "tokensIn" | "tokensOut" | "costUsd">;

function tokens(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

// Only trust the provider envelope, never text from a tool, model answer or stderr.
export function cliUsage(stdout: string, codex = false): Usage {
  const text = stdout.trim();
  if (!text.startsWith("{")) return {};
  try {
    const record = JSON.parse(codex ? text.slice(text.lastIndexOf("\n") + 1) : text);
    if (codex ? record?.type !== "turn.completed"
      : !(record?.type === "result" || typeof record?.response === "string" || typeof record?.result === "string")) return {};
    const usage = record.usage;
    const cost = record.total_cost_usd ?? usage?.cost_usd;
    return {
      tokensIn: tokens(usage?.input_tokens ?? usage?.prompt_tokens),
      tokensOut: tokens(usage?.output_tokens ?? usage?.completion_tokens),
      costUsd: typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : undefined,
    };
  } catch { return {}; }
}
