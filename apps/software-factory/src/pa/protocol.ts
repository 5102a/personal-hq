import assert from "node:assert/strict";
import schema from "../../schemas/pa-v0.11.schema.json" with { type: "json" };

export type PaScope = { factoryId: string; projectId: string; callerId: string };
export interface PaMessage {
  apiVersion: string;
  kind: string;
  requestId: string;
  scope: PaScope;
  body: { op: string; [key: string]: any };
}

export function paPath({ scope, body }: PaMessage): string {
  if (!schema.$defs.operation.enum.includes(body.op)) throw Error("Unknown PA operation");
  const action = body.op === "relayDecision" ? "relay-decision" : body.op;
  return "/api/pa/v0.11/factories/" + scope.factoryId + "/projects/" + scope.projectId
    + (action === "capabilities" ? "/" : "/requirements/") + action;
}

export function paStatus({ kind, body }: PaMessage): number {
  if (kind === "PAResult") return 200;
  switch (body.code) {
    case "forbidden": return 403;
    case "not_found": return 404;
    case "cursor_expired": return 410;
    case "unavailable": return 503;
    case "invalid_request": case "unsupported_version": case "invalid_cursor": return 400;
    default: return 409;
  }
}

// Each key in valid JSON has one colon outside strings. JSON.parse collapses
// duplicates (including escaped aliases), leaving fewer own keys than colons.
export function parsePaJson(text: string): unknown {
  try {
    let count = 0;
    const result = JSON.parse(text, (_, value) => {
      if (value && typeof value === "object" && !Array.isArray(value)) count += Object.keys(value).length;
      return value;
    });
    const outside = text.replace(/"[^"\\]*(?:\\.[^"\\]*)*"/g, "");
    // All PA numbers are integers. Check their decimal scale before trusting
    // IEEE-754 rounding (a tiny nonzero expectedRevision can become zero).
    for (const [, whole, fraction = "", exponent = "0"] of outside.matchAll(/(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?/g)) {
      const digits = whole + fraction;
      let zeros = 0;
      while (digits[digits.length - 1 - zeros] === "0") zeros++;
      if (zeros < digits.length && Number(exponent) + zeros < fraction.length) throw Error();
    }
    if (count === outside.split(":").length - 1) return result;
  } catch { /* Do not echo a parser excerpt. */ }
  throw Error("Invalid PA JSON");
}

// Only the JSON Schema keywords in this draft. Fail closed when extending the vocabulary.
type Rule = {
  $ref?: string; $defs?: Record<string, Rule>; oneOf?: Rule[];
  const?: unknown; enum?: unknown[]; type?: string; pattern?: string;
  minimum?: number; maximum?: number; minItems?: number; items?: Rule;
  required?: string[]; properties?: Record<string, Rule | undefined>; additionalProperties?: boolean;
};

function matches(root: Rule, value: unknown, rule: Rule = root): boolean {
  for (const key of Object.keys(rule)) {
    assert.ok(["$schema", "$id", "title", "$defs", "$ref", "oneOf", "const", "enum", "type", "pattern",
      "minimum", "maximum", "minItems", "items", "required", "properties", "additionalProperties"].includes(key), key);
  }
  if (rule.$ref) {
    assert.match(rule.$ref, /^#\/\$defs\/\w+$/);
    const ref = root.$defs?.[rule.$ref.slice(8)];
    assert.ok(ref, rule.$ref);
    if (!matches(root, value, ref)) return false;
  }
  if (rule.oneOf && rule.oneOf.filter(branch => matches(root, value, branch)).length !== 1) return false;
  if ("const" in rule && value !== rule.const) return false;
  if (rule.enum && !rule.enum.includes(value)) return false;
  switch (rule.type) {
    case undefined: return true;
    case "string": return typeof value === "string" && (!rule.pattern || new RegExp(rule.pattern, "u").test(value));
    case "integer": return typeof value === "number" && Number.isSafeInteger(value)
      && value >= (rule.minimum ?? -Infinity) && value <= (rule.maximum ?? Infinity);
    case "object": {
      if (!value || typeof value !== "object" || Array.isArray(value)) return false;
      assert.equal(rule.additionalProperties, false);
      return rule.required!.every(key => Object.hasOwn(value, key)) && Object.entries(value).every(([key, field]) =>
        Object.hasOwn(rule.properties!, key) && matches(root, field, rule.properties![key]!));
    }
    case "array": return Array.isArray(value) && value.length >= (rule.minItems ?? 0)
      && value.every(item => matches(root, item, rule.items!));
    default: assert.fail("Unknown type " + rule.type);
  }
}

function check(value: unknown): asserts value is PaMessage {
  if (!matches(schema, value)) throw Error("Invalid PA message");
  const { intent, criteria } = (value as PaMessage).body;
  if (intent) {
    const ids = new Set(intent.acceptance.map((item: any) => item.criterionId));
    if (ids.size !== intent.acceptance.length) throw Error("Duplicate PA criterion");
    if (criteria) {
      for (const row of criteria) if (!ids.delete(row.criterionId)) throw Error("Invalid PA criterion");
      if (ids.size) throw Error("Missing PA criterion");
    }
  }
}

export function assertPaRequest(value: unknown): asserts value is PaMessage {
  check(value);
  if (value.kind !== "PARequest") throw Error("Expected PA request");
}

export function assertPaResult(value: unknown, request?: PaMessage): asserts value is PaMessage {
  check(value);
  if (value.kind === "PARequest") throw Error("Expected PA response");
  if (!request) return;
  const { scope, body } = value;
  const input = request.body;
  if (value.requestId !== request.requestId || body.op !== input.op ||
      scope.factoryId !== request.scope.factoryId || scope.projectId !== request.scope.projectId ||
      scope.callerId !== request.scope.callerId) throw Error("Unrelated PA response");
  if (value.kind === "PAError") return;
  if (body.requirementId !== input.requirementId || body.exceptionId !== input.exceptionId ||
      (input.revision !== undefined && input.revision !== body.revision) ||
      (input.expectedRevision !== undefined && body.revision !== input.expectedRevision +
        Number(input.op === "submit" || input.op === "revise"))) throw Error("Unrelated PA result");
  if (body.op === "events") {
    let seq = input.after.seq;
    if (body.events.length > input.limit || body.events.some((event: any) => event.seq !== ++seq) ||
        body.next.seq !== seq || (!body.events.length && body.next.token !== input.after.token)) {
      throw Error("Invalid PA event stream");
    }
  }
  if (body.op === "list" && body.items.length > input.limit) throw Error("Invalid PA page");
}
