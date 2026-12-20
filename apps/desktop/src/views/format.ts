import type { JsonValue } from "../ipc";

export const UNKNOWN_TEXT = "unknown";

/**
 * Formats a possibly missing value. `null`, `undefined` and blank strings
 * render as `unknown`; numbers (including `0`) stay literal so a real zero is
 * never confused with missing data.
 */
export function formatUnknown(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) {
    return UNKNOWN_TEXT;
  }
  if (typeof value === "string") {
    return value.trim().length === 0 ? UNKNOWN_TEXT : value;
  }
  return String(value);
}

export function formatBooleanUnknown(value: boolean | null | undefined): string {
  if (value === null || value === undefined) {
    return UNKNOWN_TEXT;
  }
  return value ? "true" : "false";
}

export function formatUnknownList(values: readonly string[] | null | undefined): string {
  if (values === null || values === undefined) {
    return UNKNOWN_TEXT;
  }
  return values.length === 0 ? "无" : values.join(", ");
}

export function formatJsonValue(value: JsonValue | null | undefined): string {
  if (value === null || value === undefined) {
    return UNKNOWN_TEXT;
  }
  if (typeof value === "string") {
    return formatUnknown(value);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    return JSON.stringify(value) ?? UNKNOWN_TEXT;
  } catch {
    return UNKNOWN_TEXT;
  }
}
