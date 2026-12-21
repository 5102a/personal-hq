import { check, fields, key, Store, text } from "./store.ts";
import { isAdTarget, readAdTask } from "./ad.ts";

export async function execute(store: Store, input: Record<string, unknown>) {
  const { op } = input;
  if (op === "goalDraft") {
    fields(input, ["op", "text", "decider", "goalId"]);
    return store.goalDraft(input.text, input.decider, input.goalId);
  }
  if (op === "goalReviseConfirm") {
    fields(input, ["op", "goalId", "text", "decider", "idempotencyKey", "confirmDigest"]);
    return store.goalReviseConfirm({
      goalId: input.goalId,
      text: input.text,
      decider: input.decider,
      idempotencyKey: input.idempotencyKey,
      confirmDigest: input.confirmDigest,
    });
  }
  if (op === "goalProposalPreview") {
    fields(input, ["op", "goalId", "text", "decider", "proposalId", "acceptanceChange"]);
    return store.goalProposalPreview({
      goalId: input.goalId,
      text: input.text,
      decider: input.decider,
      proposalId: input.proposalId,
      acceptanceChange: input.acceptanceChange,
    });
  }
  if (op === "goalProposalConfirm") {
    fields(input, [
      "op", "goalId", "text", "decider", "idempotencyKey", "confirmDigest",
      "proposalId", "acceptanceChange",
    ]);
    return store.goalProposalConfirm({
      goalId: input.goalId,
      text: input.text,
      decider: input.decider,
      idempotencyKey: input.idempotencyKey,
      confirmDigest: input.confirmDigest,
      proposalId: input.proposalId,
      acceptanceChange: input.acceptanceChange,
    });
  }
  if (op === "goalWorkspace") {
    fields(input, ["op"]);
    return store.goalWorkspace();
  }
  if (op === "operatingView") {
    fields(input, ["op"]);
    return store.operatingView();
  }
  if (op === "adjustmentExecution") {
    fields(input, ["op"]);
    return store.adjustmentExecution();
  }
  if (op === "deliveryAcceptance") {
    fields(input, ["op"]);
    return store.deliveryAcceptance();
  }
  if (op === "outcomeProgress") {
    fields(input, ["op"]);
    return store.outcomeProgress();
  }
  if (op === "acceptanceRework") {
    fields(input, ["op"]);
    return store.acceptanceRework();
  }
  if (op === "decisionInbox") {
    fields(input, ["op"]);
    return store.decisionInbox();
  }
  if (op === "changeBriefing") {
    fields(input, ["op"]);
    return store.changeBriefing();
  }
  if (op === "projects") {
    fields(input, ["op"]);
    const { loadProjects, projectSummary } = await import("./projects.ts");
    return { projects: projectSummary(loadProjects(process.env.PA_PROJECTS_FILE ?? store.projectsFile)) };
  }
  if (op === "history") {
    fields(input, ["op", "after"]);
    const after = input.after ?? 0;
    check(typeof after === "number");
    return { entries: store.history(after) };
  }
  if (op === "brief") {
    fields(input, ["op"]);
    return store.brief();
  }
  if (
    op === "goal" || op === "task" || op === "decision" ||
    op === "unassignedTask" || op === "project" || op === "keyResult" ||
    op === "artifact" || op === "source" || op === "focusDelivery" ||
    op === "blocker" || op === "deliveryReceipt" || op === "orderUpdate" ||
    op === "executionReceipt" || op === "writeInterface" ||
    op === "deliverable" || op === "deliverableCriterion" ||
    op === "acceptanceToolReceipt" || op === "workOrder" ||
    op === "outcomeItem" || op === "outcomeEvidence" ||
    op === "outcomeVerification" || op === "decisionRecord" ||
    op === "decisionRevoke" || op === "decisionConsume" ||
    op === "decisionExpire" || op === "decisionRequest" ||
    op === "inboxItem" || op === "acceptanceStandard" ||
    op === "failedSample" || op === "reworkItem" ||
    op === "reworkReturn" || op === "reworkVersion" ||
    op === "reworkRetest" || op === "reworkRecurrence" ||
    op === "briefingSource" || op === "briefingEvent" ||
    op === "briefingRun" || op === "briefingSendRequest"
  ) {
    return store.record(input);
  }
  let task = store.task(key(input.id));
  store.assertAccess(task.id);
  if (input.system === "acp" || input.system === "aap" ||
      task.delegation?.system === "acp" || task.delegation?.system === "aap") {
    const { delegate } = await import("./delegate.ts");
    const { acp } = await import("./acp.ts");
    const { aap } = await import("./aap.ts");
    return delegate(store, input, process.env.PA_PLAN_DIR ?? "", system => system === "acp" ? acp : aap);
  }
  if (op === "trackAd") {
    fields(input, ["op", "id", "agentId", "taskId", "peer"]);
    const target = { system: "ad" as const, agentId: text(input.agentId), taskId: text(input.taskId),
      peer: text(input.peer ?? "local").toLowerCase() };
    check(isAdTarget(target), "invalid_target");
    task = store.update(task, "trackAd", { delegation: target, status: "observing" }, true);
  }
  if (task.delegation?.system === "ad") {
    if (op !== "trackAd") {
      fields(input, ["op", "id"]);
      check(op === "sync", "read_only");
    }
    const seen = await readAdTask(task.delegation);
    return store.update(task, "observeAd", {
      status: seen.state === "unknown" ? "paused" : "observing",
      exception: seen.state === "unknown" ? seen.reason : seen.state === "completed" ? "verify_artifact" :
        seen.state === "working" || seen.state === "submitted" ? undefined : "review_outcome",
      evidence: [{ transportState: seen.state }], observedAt: new Date().toISOString(),
    });
  }
  if (op === "sync") fields(input, ["op", "id"]);
  const { projectId, ...body } = input;
  check(projectId === undefined || (op === "submit" && typeof projectId === "string"), "invalid_project");
  async function connection() {
    const { createPaClient } = await import("../../software-factory/dist/src/pa/client.js");
    const { runSf } = await import("./sf.ts");
    const env = process.env;
    const previous = task.delegation?.system === "sf" ? task.delegation : undefined;
    if ((!previous && env.PA_PROJECTS_FILE) || projectId !== undefined || previous?.profileDigest) {
      const { loadProjects, projectRoute } = await import("./projects.ts");
      const { scope, token, profile, profileDigest } =
        projectRoute(loadProjects(env.PA_PROJECTS_FILE ?? store.projectsFile), projectId, previous?.scope);
      if (op === "submit") {
        const criteria = (input.intent as { acceptance?: { criterionId: string }[] })?.acceptance;
        check(Array.isArray(criteria) && criteria.length === profile.checks.length &&
          profile.checks.every(c => criteria.some(a => a.criterionId === c.name)), "invalid_criteria");
      }
      return { runSf, scope, profileDigest, client: createPaClient({ scope, url: env.SF_PA_URL ?? "", token, timeoutMs: 30000 }) };
    }
    const scope = { factoryId: key(env.SF_PA_FACTORY), projectId: key(env.SF_PA_PROJECT), callerId: key(env.SF_PA_CALLER) };
    const client = createPaClient({ scope, url: env.SF_PA_URL ?? "", token: env.SF_PA_TOKEN ?? "", timeoutMs: 30000 });
    return { runSf, scope, client, profileDigest: undefined };
  }
  const connected = await connection().catch(error => {
    if (op !== "sync") throw error;
    return undefined;
  });
  if (!connected && op === "sync" && task.delegation?.system === "sf") {
    return store.update(task, "sync", { status: "paused", evidence: [], exception: "connection_unavailable",
      observedAt: new Date().toISOString() });
  }
  check(connected, "connection_unavailable");
  const { runSf, scope, client } = connected;
  return runSf(store, body, scope, client.request, connected.profileDigest);
}
