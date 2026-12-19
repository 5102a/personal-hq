import { isDeepStrictEqual as same } from "node:util";
import { startPaDelegation, type SoftwareFactoryKernel } from "../../software-factory/dist/src/kernel/index.js";
import { loadProjects, projectRoute, registerProjects } from "./projects.ts";
import { check, type Task } from "./store.ts";
import { iterationFeedback, iterationRunId } from "./iteration-feedback.ts";

// Trusted SF operator API. Submission and human/host approval remain separate operations.
export async function openProjectHost(kernel: SoftwareFactoryKernel, file: string, env = process.env) {
  const catalog = loadProjects(file);
  const routes = catalog.projects.map(p => projectRoute(catalog, p.id, undefined, env));
  const projects = await registerProjects(kernel, catalog);
  const operations = ["capabilities", "submit", "get", "list", "cancel", "events", "exceptions"];
  const service = await startPaDelegation({ kernel,
    grants: () => routes.map(({ scope, token }) => ({ scope, token, operations })) });
  function resolve(task: Task) {
    const link = task.delegation;
    check(link?.system === "sf", "not_delegated");
    const route = routes.find(r => same(r.scope, link.scope));
    check(route && link.profileDigest === route.profileDigest, "project_conflict");
    const { factoryId, projectId } = route.scope;
    check(same(kernel.projects.get(projectId, factoryId).config, route.profile.config), "project_conflict");
    return { ...route, link };
  }
  return {
    projects, url: service.url, close: service.close,
    async dispatch(approved: Task) {
      const { scope, profile, link } = resolve(approved);
      check(approved.status === "accepted" && !link.cancelKey, "not_accepted");
      const row = service.pending(scope).find(r => r.requirementId === link.requirementId);
      if (!row) return false;
      check(row.revision === link.revision && same(row.intent, link.intent), "intent_conflict");
      const checks = profile.checks.map(({ name }) => ({ criterionId: name, layer: "deterministic" as const, name }));
      return service.dispatch(scope, link.requirementId, link.revision, { execution: "native", checks });
    },
    refresh(task: Task) { return service.refresh(resolve(task).scope); },
    async feedback(task: Task) {
      const { scope: { factoryId, projectId } } = resolve(task);
      const detail = await kernel.traces.get(iterationRunId(task), { factoryId, projectId });
      check(detail, "missing_trace");
      return iterationFeedback(task, detail);
    },
  };
}
