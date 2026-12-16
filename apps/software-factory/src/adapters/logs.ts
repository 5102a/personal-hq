import { randomUUID } from "node:crypto";
import path from "node:path";
import { publishOnce, sanitizeOutput } from "../verifier/evidence.js";
import type { AdapterRuntimeContext } from "./types.js";

export function roleLogPath(runtime: AdapterRuntimeContext, name: string): string {
  const { name: stem, ext } = path.parse(name);
  const node = (runtime.traceNodeId ?? "role").replace(/[^a-z0-9_-]/gi, "_");
  return path.join(runtime.logsDir, `${stem}-${node}-a${runtime.traceAttempt ?? 1}-${randomUUID()}${ext}`);
}

export function writeRoleLog(file: string, content: string): void {
  if (file.endsWith(".json")) {
    const data = JSON.parse(content);
    const safe = JSON.stringify(data, (key, value) => {
      if (/(?:authorization|cookie|api[_-]?key|token|password|secret)$/i.test(key)) return "[redacted]";
      return typeof value === "string" ? sanitizeOutput(value) : value;
    }, 2);
    publishOnce(file, safe);
  } else {
    publishOnce(file, sanitizeOutput(content));
  }
}
