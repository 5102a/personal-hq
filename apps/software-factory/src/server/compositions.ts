import { FlowError, isFlowGoal, type FlowRequest } from "../compositions/types.js";
import { flowRef } from "../compositions/definition.js";
import type { SoftwareFactoryKernel } from "../kernel/kernel.js";

function invalid(): never {
  throw new FlowError("INVALID_REQUEST", "组合流水线请求参数不合法。");
}

function segment(encoded: string, ref = false): string {
  let value: string;
  try { value = decodeURIComponent(encoded); } catch { return invalid(); }
  if (ref && flowRef(value)) return value;
  if (!value.trim() || /[/\\\x00-\x1f]/.test(value)) invalid();
  return value;
}

export async function handleFlowRequest(
  kernel: Pick<SoftwareFactoryKernel, "compositions" | "checkpoints">,
  method: string,
  url: URL,
  readBody: () => Promise<Record<string, unknown>>,
) {
  const route = url.pathname.match(/^\/api\/v2\/factories\/([^/]+)\/projects\/([^/]+)\/(flows|flow-runs|checkpoints)(?:\/([^/]+)(?:\/([^/]+))?)?$/);
  if (!route) return { status: 404, body: { error: "Unknown flow route" } };
  const ok = (body: unknown) => ({ status: 200, body });
  try {
    const scope = { factoryId: segment(route[1]!), projectId: segment(route[2]!) };
    if (route[3] === "checkpoints") {
      if (route[4]) return { status: 404, body: { error: "Unknown checkpoint route" } };
      if (method !== "GET") return { status: 405, body: { error: "Checkpoints are read-only" } };
      if (url.search) invalid();
      const checkpoints = kernel.checkpoints.list(scope);
      if (checkpoints.some(record => record.factoryId !== scope.factoryId || record.projectId !== scope.projectId)) {
        throw new FlowError("CHECKPOINT_SCOPE_MISMATCH", "审批记录与当前项目不匹配。");
      }
      return ok({ checkpoints });
    }
    const service = kernel.compositions;
    const catalog = route[3] === "flows";
    const id = route[4] && segment(route[4], catalog);
    const action = route[5];
    if (method === "GET" && catalog && id === "diff" && !action) {
      const from = url.searchParams.get("from"), to = url.searchParams.get("to");
      if (url.searchParams.size !== 2 || !from || !to) invalid();
      return ok(await service.diff({ ...scope, from, to }));
    }
    if (url.search && (method !== "GET" || catalog || action !== "explain" ||
        url.searchParams.size !== 1 || !url.searchParams.get("nodePath")?.trim())) invalid();

    if (method === "GET") {
      if (!id) return ok(catalog ? { flows: await service.list(scope) } : { runs: await service.listRuns(scope) });
      if (catalog && !action) return ok(await service.get({ ...scope, ref: id }));
      if (!catalog && !action) return ok(await service.getRun({ ...scope, rootRunId: id }));
      if (!catalog && action === "explain") {
        return ok(await service.explain({ ...scope, rootRunId: id, nodePath: url.searchParams.get("nodePath") ?? undefined }));
      }
    }

    if (method === "POST" && id) {
      const body = await readBody().catch(invalid);
      const allow = (...keys: string[]) => {
        if (Object.keys(body).some(key => !keys.includes(key))) invalid();
      };
      const required = (key: string) => {
        const value = body[key];
        if (typeof value !== "string" || !value.trim()) invalid();
        return value;
      };
      if (catalog && !action && (id === "preview" || id === "start" || id === "recommend")) {
        allow("goal", "requirementId", "specId", "inputs", id === "recommend" ? "workflowVersion" : "ref",
          ...(id === "start" ? ["planDigest", "requestId"] : []));
        const { goal, inputs } = body;
        if (!isFlowGoal(goal)) invalid();
        if (inputs !== undefined && (!inputs || typeof inputs !== "object" || Array.isArray(inputs) ||
            Object.values(inputs).some(v => typeof v !== "string"))) invalid();
        const params: Omit<FlowRequest, "ref"> = {
          ...scope, goal, requirementId: required("requirementId"),
          specId: goal === "develop" || body.specId !== undefined ? required("specId") : undefined,
          inputs: inputs as Record<string, string> | undefined,
        };
        if (id === "recommend") {
          const workflowVersion = body.workflowVersion === undefined ? undefined : required("workflowVersion");
          return ok({ recommendations: await service.recommend({ ...params, workflowVersion }) });
        }
        const request = { ...params, ref: required("ref") };
        if (id === "preview") return ok(await service.preview(request));
        return ok(await service.start({ ...request, planDigest: required("planDigest"), requestId: required("requestId") }));
      }
      if (!catalog && action === "preview-retry") {
        allow("nodePath");
        return ok(await service.previewRetry({ ...scope, rootRunId: id, nodePath: required("nodePath") }));
      }
      if (!catalog && (action === "resume" || action === "cancel" || action === "retry")) {
        allow("revision", "requestId", ...(action === "retry" ? ["nodePath", "retryDigest"] : []));
        const { revision } = body;
        if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) invalid();
        const request = { ...scope, rootRunId: id, revision, requestId: required("requestId") };
        if (action === "retry") return ok(await service.retry({
          ...request, nodePath: required("nodePath"), retryDigest: required("retryDigest"),
        }));
        return ok(await service[action](request));
      }
    }
    return { status: 404, body: { error: "Unknown flow route" } };
  } catch (error) {
    if (!(error instanceof FlowError)) return { status: 500, body: { error: "Unable to process flow request" } };
    const status = /CONFLICT|STALE|CHANGED/.test(error.code) ? 409 : /NOT_FOUND/.test(error.code) ? 404 : 400;
    return { status, body: { code: error.code, error: error.message } };
  }
}
