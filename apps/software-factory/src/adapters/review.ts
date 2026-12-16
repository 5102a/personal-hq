import type { ReviewOutcome } from "../types.js";

type Decision = Pick<ReviewOutcome, "approved" | "summary" | "blockers" | "suggestions">;

export class InvalidReviewDecision extends Error {
  constructor() {
    super("Invalid review decision. Require one JSON object with a boolean approved and no blockers on approval.");
  }
}

export function invalidReviewDiagnostic(message: string): boolean {
  return /(?:review_invalid_decision|Read-only CLI contract failed \(invalid (?:decision|JSON|list|fields)\))\. No decision accepted\./.test(message);
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string");
}

export function parseReviewObject(json: string): Record<string, unknown> {
  // A duplicate key can replace a refusal in the decision or its CLI envelope.
  let keyCount = 0;
  let value: unknown;
  try {
    value = JSON.parse(json, (_, item: unknown) => {
      if (item && typeof item === "object" && !Array.isArray(item)) keyCount += Object.keys(item).length;
      return item;
    });
  } catch {
    throw new InvalidReviewDecision();
  }
  const separators = json.replace(/"[^"\\]*(?:\\.[^"\\]*)*"/g, "").split(":").length - 1;
  if (separators !== keyCount || !value || typeof value !== "object" || Array.isArray(value)) throw new InvalidReviewDecision();
  return value as Record<string, unknown>;
}

export function parseReviewDecision(raw: string): Decision {
  const text = raw.trim();
  const data = parseReviewObject(text.startsWith("```") && text.endsWith("```")
    ? text.slice(3, -3).replace(/^json\b/i, "").trim() : text);
  if (!Object.hasOwn(data, "approved") ||
      Object.keys(data).some(k => !["approved", "summary", "blockers", "suggestions"].includes(k))) {
    throw new InvalidReviewDecision();
  }
  const { approved, summary = "", blockers = [], suggestions = [] } = data;
  if (typeof approved !== "boolean" || typeof summary !== "string" ||
      !stringList(blockers) || !stringList(suggestions) || (approved && blockers.length > 0)) {
    throw new InvalidReviewDecision();
  }
  return { approved, summary, blockers, suggestions };
}

export class ReviewEvidenceError extends Error {
  constructor(readonly reason: string, readonly proofDigest?: string) {
    super("review_evidence_invalid (" + reason + "). Independent verification required. No repair dispatched.");
  }
}
