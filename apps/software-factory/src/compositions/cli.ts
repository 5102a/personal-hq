import type { SoftwareFactoryKernel } from "../kernel/kernel.js";
import { validId } from "../onboarding/model.js";
import { isFlowGoal, FlowError, type FlowRequest } from "./types.js";

type Flags = Record<string, string | boolean>;

function parseInputs(raw: string): Record<string, string> {
  try {
    const inputs = JSON.parse(raw);
    if (inputs && typeof inputs === "object" && !Array.isArray(inputs) &&
        Object.entries(inputs).every(([key, value]) => validId(key) && !Object.hasOwn(Object.prototype, key) && validId(value))) {
      return inputs;
    }
  } catch {
    // JSON parser messages may contain user input.
  }
  throw new FlowError("INVALID_REQUEST", "--inputs requires a JSON object of safe references.");
}

export async function runFlowCommand(
  flows: SoftwareFactoryKernel["compositions"], positionals: string[], flags: Flags,
) {
  const [command, id, to] = positionals;
  const required = (key: string) => {
    const value = flags[key];
    if (typeof value !== "string" || !value.trim()) throw new FlowError("INVALID_REQUEST", "Missing --" + key);
    return value;
  };
  const optional = (key: string) => Object.hasOwn(flags, key) ? required(key) : undefined;
  const validate = (count: number, ...keys: string[]) => {
    if (positionals.length !== count + 1 || positionals.some(arg => !arg.trim()) ||
        Object.keys(flags).some(k => !["home", "factory", "project", ...keys].includes(k))) {
      throw new FlowError("INVALID_REQUEST", "Unexpected flow arguments. Run 'sf help' for usage.");
    }
  };
  const scope = { factoryId: required("factory"), projectId: required("project") };
  optional("home");
  const run = { ...scope, rootRunId: id! };
  const mutation = () => {
    const revision = required("revision");
    if (!/^[1-9]\d*$/.test(revision) || !Number.isSafeInteger(Number(revision))) throw new FlowError("INVALID_REQUEST", "Invalid --revision");
    return { ...run, revision: Number(revision), requestId: required("request-id") };
  };
  switch (command) {
    case "list":
    case "runs":
      validate(0);
      return command === "list" ? flows.list(scope) : flows.listRuns(scope);
    case "show":
      validate(1);
      return flows.get({ ...scope, ref: id! });
    case "diff":
      validate(2);
      return flows.diff({ ...scope, from: id!, to: to! });
    case "recommend":
    case "preview":
    case "start": {
      validate(command === "recommend" ? 0 : 1, "goal", "requirement", "inputs", "spec",
        ...(command === "start" ? ["plan-digest", "request-id", "previous-run"] : command === "recommend" ? ["workflow-version"] : []));
      const goal = required("goal");
      if (!isFlowGoal(goal)) {
        throw new FlowError("INVALID_REQUEST", "Invalid --goal");
      }
      const inputs = optional("inputs");
      const query = {
        ...scope, goal, requirementId: required("requirement"), specId: optional("spec"),
        inputs: inputs ? parseInputs(inputs) : undefined,
      };
      if (command === "recommend") return flows.recommend({ ...query, workflowVersion: optional("workflow-version") });
      const request: FlowRequest = { ...query, ref: id! };
      if (command === "preview") return flows.preview(request);
      return flows.start({
        ...request, planDigest: required("plan-digest"), requestId: required("request-id"),
        previousRunId: optional("previous-run"),
      });
    }
    case "status":
      validate(1);
      return flows.getRun(run);
    case "explain":
      validate(1, "node");
      return flows.explain({ ...run, nodePath: optional("node") });
    case "resume":
    case "cancel":
      validate(1, "revision", "request-id");
      return flows[command](mutation());
    case "retry": {
      const nodePath = required("node");
      if (flags.execute !== true) {
        validate(1, "node");
        return flows.previewRetry({ ...run, nodePath });
      }
      validate(1, "node", "execute", "revision", "retry-digest", "request-id");
      return flows.retry({ ...mutation(), nodePath, retryDigest: required("retry-digest") });
    }
    default:
      throw new FlowError("INVALID_REQUEST", "Unknown flow command. Run 'sf help' for usage.");
  }
}

export function flowCliError(error: unknown): Error {
  return error instanceof FlowError ? new Error(error.code + ": " + error.message) :
    new Error("Flow request failed. Check the project, arguments and configuration.");
}
