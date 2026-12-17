import type { CheckResult, ExternalInput, ProjectConfig, RunWait, WorkOrder } from "../types.js";

export function currentVersion(input?: ExternalInput): string | undefined {
  if (!input || (input.expiresAt && Date.parse(input.expiresAt) <= Date.now())) return undefined;
  return input.version;
}

export function resolveInputs(spec: Pick<WorkOrder, "gates">, project?: ProjectConfig) {
  const ids = new Set([...(spec.gates.deterministic ?? []), ...(spec.gates.holdout ?? [])].flatMap(c => c.inputs ?? []));
  const versions: Record<string, string> = {};
  const missing = new Map<string, string[]>();
  for (const id of ids) {
    const input = project?.externalInputs?.[id];
    const version = currentVersion(input);
    if (version) versions[id] = version;
    else {
      const owner = input?.owner ?? "project";
      const group = missing.get(owner) ?? [];
      group.push(id);
      missing.set(owner, group);
    }
  }
  const gaps: RunWait["gaps"] = Array.from(missing, ([owner, inputs]) => ({ owner, inputs }));
  return { versions, gaps };
}

export function staleChecks(checks: CheckResult[], project?: ProjectConfig): CheckResult[] {
  return checks.filter(check => Object.entries(check.inputVersions ?? {}).some(
    ([id, version]) => currentVersion(project?.externalInputs?.[id]) !== version
  ));
}
