import fs from "node:fs";
import path from "node:path";
import type {
  BuildOutcome,
  ExecutionPlan,
  FileOperation,
  MockProviderConfig,
  ReviewOutcome,
} from "../types.js";
import { applyFileOperations } from "../workspace/patch-applier.js";
import { buildBuildPrompt, buildPlanPrompt, buildReviewPrompt } from "./prompts.js";
import type { AgentAdapter, BuildRequest, PlanRequest, ReviewRequest } from "./types.js";

export interface MockScenario {
  plan?: {
    summary?: string;
    steps?: string[];
    plannedFiles?: string[];
    risks?: string[];
  };
  /** Map of round number ("1", "2", ...) or "default" to file operations. */
  builds?: Record<
    string,
    {
      summary?: string;
      operations?: FileOperation[];
      /** Set true in tests to simulate a rogue CLI bypassing pre-write scope guard. */
      bypassPreWriteScopeGuard?: boolean;
      throwError?: string;
    }
  >;
  review?: {
    approved?: boolean;
    summary?: string;
    blockers?: string[];
    suggestions?: string[];
  };
}

export class MockAgentAdapter implements AgentAdapter {
  constructor(
    public readonly providerId: string,
    private readonly config: MockProviderConfig,
    private readonly configDir: string
  ) {}

  private loadScenario(): MockScenario {
    if (!this.config.scenarioPath) return {};
    const resolved = path.isAbsolute(this.config.scenarioPath)
      ? this.config.scenarioPath
      : path.resolve(this.configDir, this.config.scenarioPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Mock scenario file not found: ${resolved}`);
    }
    return JSON.parse(fs.readFileSync(resolved, "utf8")) as MockScenario;
  }

  private recordPrompt(logsDir: string, stage: string, prompt: string): void {
    const file = path.join(logsDir, "mock-prompts.jsonl");
    fs.appendFileSync(
      file,
      JSON.stringify({
        ts: new Date().toISOString(),
        providerId: this.providerId,
        stage,
        prompt,
      }) + "\n",
      "utf8"
    );
  }

  async plan(req: PlanRequest): Promise<ExecutionPlan> {
    const scenario = this.loadScenario();
    this.recordPrompt(req.runtime.logsDir, "plan", buildPlanPrompt(req));
    const summary = scenario.plan?.summary ?? `Mock plan for ${req.specView.id}`;
    const steps = scenario.plan?.steps ?? ["Implement requirements", "Verify deterministic checks"];
    req.runtime.onOutput?.({
      stage: "plan",
      role: req.role?.roleName ?? "planner",
      providerId: this.providerId,
      stream: "text",
      text: `${summary}\n${steps.map((s, i) => `${i + 1}. ${s}`).join("\n")}\n`,
      final: true,
    });
    return {
      summary,
      steps,
      plannedFiles: scenario.plan?.plannedFiles ?? [],
      risks: scenario.plan?.risks ?? [],
      providerId: this.providerId,
      createdAt: new Date().toISOString(),
    };
  }

  async build(req: BuildRequest): Promise<BuildOutcome> {
    const started = Date.now();
    const scenario = this.loadScenario();
    this.recordPrompt(req.runtime.logsDir, `build-r${req.round}`, buildBuildPrompt(req, true));

    const roundSpec = scenario.builds?.[String(req.round)] ?? scenario.builds?.default;
    if (roundSpec?.throwError) {
      throw new Error(roundSpec.throwError);
    }

    const ops = roundSpec?.operations ?? [];
    const applied = applyFileOperations({
      worktreePath: req.runtime.worktreePath,
      operations: ops,
      allowedPaths: req.specView.scope.allowedPaths,
      forbiddenPaths: req.specView.scope.forbiddenPaths,
      enforceScopePreWrite: !roundSpec?.bypassPreWriteScopeGuard,
    });

    const summary = roundSpec?.summary ?? `Mock build round ${req.round} applied ${applied.length} ops`;
    req.runtime.onOutput?.({
      stage: "build",
      role: req.role?.roleName ?? "builder",
      providerId: this.providerId,
      stream: "text",
      text: `${summary}${applied.length ? `\nFiles: ${applied.join(", ")}` : ""}\n`,
      final: true,
    });
    return {
      providerId: this.providerId,
      summary,
      operationsApplied: applied,
      durationMs: Date.now() - started,
    };
  }

  async review(req: ReviewRequest): Promise<ReviewOutcome> {
    const started = Date.now();
    const scenario = this.loadScenario();
    this.recordPrompt(req.runtime.logsDir, "review", buildReviewPrompt(req));

    const allChecksPassed = req.checks.every((c) => c.passed);
    const approved = scenario.review?.approved ?? allChecksPassed;
    const summary =
      scenario.review?.summary ??
      (approved ? "Mock independent review approved." : "Mock independent review rejected.");
    req.runtime.onOutput?.({
      stage: "verify",
      role: req.role?.roleName ?? "reviewer",
      providerId: this.providerId,
      stream: "text",
      text: `[${approved ? "APPROVED" : "REJECTED"}] ${summary}\n`,
      final: true,
    });
    return {
      providerId: this.providerId,
      approved,
      summary,
      blockers: scenario.review?.blockers ?? (approved ? [] : ["Verification checks did not pass"]),
      suggestions: scenario.review?.suggestions ?? [],
      durationMs: Date.now() - started,
    };
  }
}
