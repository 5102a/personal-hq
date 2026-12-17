/**
 * agy (Antigravity CLI) headless `--output-format json` contract helpers.
 *
 * agy 1.5.32 changed the non-interactive permission contract: in print/headless
 * mode a tool call that would normally prompt for approval is auto-denied because
 * there is no TTY to answer the prompt. The process still exits 0 and reports
 * `status: "SUCCESS"`, but the structured text field (`response`) is empty and the
 * envelope carries `denied_actions` (and/or `permission_denials`). Older SF logic
 * only saw an empty payload and either produced a meaningless plan or collapsed the
 * real cause into a generic "contract failed" message.
 *
 * Evidence (captured 2026-12-16, agy 1.5.32, macOS):
 *   { "status":"SUCCESS", "response":"",
 *     "denied_actions":[{"action":"command","display_name":"Bash"}] }
 *   stderr: "a tool required the \"command\" permission that headless mode cannot
 *   prompt for, so it was auto-denied. Add an allow-rule under permissions.allow in
 *   settings.json ... Alternatively, re-run with --dangerously-skip-permissions."
 *
 * The outer `/usr/bin/sandbox-exec` write-deny profile is independent of this: even
 * with `--dangerously-skip-permissions`, writes inside the protected subpaths are
 * still rejected by the kernel sandbox (verified with a write probe).
 */

export const AGY_HEADLESS_PERMISSION_CODE = "AGY_HEADLESS_PERMISSION_DENIED";

/** Version at which the observed headless auto-deny contract is mandatory. */
export const AGY_HEADLESS_CONTRACT_MIN_VERSION = "1.5.32";

export interface AgyDenialInfo {
  deniedActions: unknown[];
  permissionDenials: unknown[];
  isError: boolean;
  /** No usable structured/text payload was present in the envelope. */
  emptyOutput: boolean;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function nonEmptyObject(value: unknown): boolean {
  const rec = asRecord(value);
  return rec !== null && Object.keys(rec).length > 0;
}

/**
 * Detect the agy headless permission-denial envelope. Returns null when the envelope
 * does not look like a denial/error. `emptyOutput` distinguishes the 1.5.32 failure
 * (denial + empty `response`) from a denial that still carried usable text.
 */
export function detectAgyHeadlessDenial(envelope: unknown): AgyDenialInfo | null {
  const rec = asRecord(envelope);
  if (!rec) return null;

  const deniedActions = Array.isArray(rec.denied_actions) ? rec.denied_actions : [];
  const permissionDenials = Array.isArray(rec.permission_denials) ? rec.permission_denials : [];
  const isError = rec.is_error === true;

  const structured = rec.structured_output;
  const hasStructured = nonEmptyObject(structured) || nonEmptyString(structured);
  const emptyOutput =
    !nonEmptyString(rec.response) &&
    !nonEmptyString(rec.result) &&
    !nonEmptyString(rec.text) &&
    !hasStructured;

  if (deniedActions.length === 0 && permissionDenials.length === 0 && !isError) {
    return null;
  }
  return { deniedActions, permissionDenials, isError, emptyOutput };
}

/** Stable, human-readable list of denied actions for logs/errors. */
export function formatAgyDeniedTargets(info: Pick<AgyDenialInfo, "deniedActions" | "permissionDenials">): string {
  const targets = [...info.deniedActions, ...info.permissionDenials]
    .map((entry) => {
      const rec = asRecord(entry);
      if (!rec) return String(entry);
      const action = typeof rec.action === "string" ? rec.action : undefined;
      const display = typeof rec.display_name === "string" ? rec.display_name : undefined;
      return [display, action].filter(Boolean).join("/") || JSON.stringify(rec);
    })
    .filter((s) => s.length > 0);
  return Array.from(new Set(targets)).join(", ");
}

/** Actionable remediation shared by the adapter error, doctor and probe script. */
export function agyPermissionRemediation(): string {
  return (
    "agy >=1.5.32 auto-denies tools in headless mode when no permission allow-rule " +
    "matches. Either (1) add read-only rules under permissions.allow in an --settings " +
    "JSON (e.g. Read/Grep/Glob/read_file/grep/glob; scoped command(<exact-command>) " +
    "rules for shell), or (2) pass --dangerously-skip-permissions when an outer " +
    "sandbox-exec/workspace sandbox still enforces read-only writes. Do not run an " +
    "interactive prompt as a headless fallback."
  );
}

export class AgyHeadlessPermissionError extends Error {
  readonly code = AGY_HEADLESS_PERMISSION_CODE;
  readonly denial: AgyDenialInfo;

  constructor(denial: AgyDenialInfo) {
    const target = formatAgyDeniedTargets(denial);
    const where = target ? ` (${target})` : "";
    super(
      `CLI headless execution returned an empty/incomplete response due to ` +
        `denied_actions/permission_denials${where}. ${agyPermissionRemediation()}`
    );
    this.name = "AgyHeadlessPermissionError";
    this.denial = denial;
  }
}

export function isAgyPermissionDeniedError(error: unknown): boolean {
  return error instanceof AgyHeadlessPermissionError ||
    (error instanceof Error && (error as { code?: string }).code === AGY_HEADLESS_PERMISSION_CODE);
}

/** Parse `agy --version` output such as "1.5.32" (optionally with a prefix). */
export function parseAgyVersion(output: string): { major: number; minor: number; patch: number; raw: string } | null {
  const match = output.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    raw: match[0],
  };
}

function compareSemver(a: { major: number; minor: number; patch: number }, b: { major: number; minor: number; patch: number }): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

/** True for agy versions known to enforce the headless auto-deny contract. */
export function agyUsesHeadlessPermissionContract(versionOutput: string): boolean {
  const v = parseAgyVersion(versionOutput);
  if (!v) return false;
  return compareSemver(v, parseAgyVersion(AGY_HEADLESS_CONTRACT_MIN_VERSION)!) >= 0;
}

/**
 * Extract the usable text payload from an agy/CLI JSON envelope. Mirrors the
 * historical `result` -> `response` -> `text` precedence but fails loudly on the
 * 1.5.32 denial shape instead of returning an empty/non-JSON string.
 */
export function unwrapAgyEnvelopeText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return trimmed;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return trimmed;
  }

  const denial = detectAgyHeadlessDenial(parsed);
  if (denial && (denial.deniedActions.length > 0 || denial.permissionDenials.length > 0)) {
    throw new AgyHeadlessPermissionError(denial);
  }
  if (denial?.isError) {
    const rec = asRecord(parsed);
    const message = rec && typeof rec.error === "string" ? rec.error
      : rec && typeof rec.message === "string" ? rec.message
      : "provider reported is_error";
    throw new Error(`CLI headless execution reported an error: ${message}`);
  }

  const rec = asRecord(parsed);
  if (rec && nonEmptyString(rec.result)) return rec.result;
  if (rec && nonEmptyString(rec.response)) return rec.response;
  if (rec && nonEmptyString(rec.text)) return rec.text;
  return trimmed;
}
