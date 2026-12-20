import { describe, expect, it } from "vitest";
import contractFixture from "../src/ipc/botConfigContract.json";
import type { BotCatalogDto, BotRoleDto } from "../src/ipc";
import { isForeignScopedKey, queryScopeOf } from "../src/store/queryKeys";
import {
  appendPreviewAuditEvent,
  botCatalogQueryKey,
  canonicalJson,
  compileBotRole,
  normalizeList,
  previewBotConfig,
  sha256Hex,
  type BotConfigDraft,
} from "../src/views/botConfig";

const CATALOG = (contractFixture as unknown as { catalog: BotCatalogDto }).catalog;

function cloneCatalog(): BotCatalogDto {
  return JSON.parse(JSON.stringify(CATALOG)) as BotCatalogDto;
}

function baseDraft(overrides: Partial<BotConfigDraft> = {}): BotConfigDraft {
  return {
    roleName: "planner",
    projectId: "project-alpha",
    pipelineId: "pipeline-alpha",
    workOrderId: null,
    ...overrides,
  };
}

describe("bot catalog contract fixture", () => {
  it("matches the documented DTO key sets", () => {
    expect(Object.keys(CATALOG).sort()).toEqual(
      [
        "factoryId",
        "factoryName",
        "transportMode",
        "providers",
        "roles",
        "projects",
        "pipelines",
        "workOrders",
        "health",
        "gaps",
      ].sort(),
    );
    expect(Object.keys(CATALOG.providers[0] ?? {}).sort()).toEqual(
      [
        "id",
        "kind",
        "preset",
        "model",
        "reasoningEffort",
        "peer",
        "agentId",
        "remoteMode",
        "fromSharedPool",
        "health",
        "healthDetail",
        "redactedFields",
      ].sort(),
    );
    expect(Object.keys(CATALOG.roles[0] ?? {}).sort()).toEqual(
      [
        "name",
        "primary",
        "fallback",
        "model",
        "reasoningEffort",
        "escalateAfterFailures",
        "nativeAgent",
        "sourceFormat",
        "personaTitle",
        "capabilities",
        "health",
        "redactedFields",
      ].sort(),
    );
    expect(Object.keys(CATALOG.roles[0]?.capabilities ?? {}).sort()).toEqual(
      [
        "toolsAllow",
        "toolsDeny",
        "mcpAllow",
        "mcpDeny",
        "skills",
        "readDirs",
        "writeDirs",
        "denyDirs",
      ].sort(),
    );
    expect(Object.keys(CATALOG.projects[0] ?? {}).sort()).toEqual(
      [
        "id",
        "name",
        "defaultPipeline",
        "riskLevel",
        "forbiddenPaths",
        "allowedPaths",
        "capabilities",
      ].sort(),
    );
    expect(Object.keys(CATALOG.pipelines[0] ?? {}).sort()).toEqual(
      ["id", "name", "stages", "reasoningEffort", "roles", "roleOverrides"].sort(),
    );
    expect(Object.keys(CATALOG.pipelines[0]?.roleOverrides?.planner ?? {}).sort()).toEqual(
      ["primary", "fallback", "model", "reasoningEffort", "nativeAgent", "capabilities"].sort(),
    );
    expect(Object.keys(CATALOG.workOrders[0] ?? {}).sort()).toEqual(
      ["id", "title", "riskLevel", "projectId", "pipelineId", "detailAvailable"].sort(),
    );
    expect(Object.keys(CATALOG.health).sort()).toEqual(
      ["aetherHubOnline", "source", "detail"].sort(),
    );
  });

  it("is factory-level and never collides with scoped project keys", () => {
    const keyA = botCatalogQueryKey("factory-a");
    const keyB = botCatalogQueryKey("factory-b");
    const keyNull = botCatalogQueryKey(null);
    expect(keyA).not.toEqual(keyB);
    expect(keyA).not.toEqual(keyNull);
    expect(queryScopeOf(keyA)).toBeNull();
    expect(isForeignScopedKey(keyA, { factoryId: "other", projectId: "other" })).toBe(false);
  });
});

describe("compileBotRole", () => {
  it("resolves targets, last-wins allow lists, monotonic deny unions and source layers", () => {
    const compiled = compileBotRole(CATALOG, {
      roleName: "planner",
      projectId: "project-alpha",
      pipelineId: "pipeline-alpha",
    });
    expect(compiled).not.toBeNull();
    if (compiled === null) return;

    expect(compiled.targets).toEqual([
      { provider: "local-agy", model: "model-alpha", reasoningEffort: "high" },
      { provider: "mock-local", model: null, reasoningEffort: "high" },
    ]);
    expect(compiled.primary?.provider).toBe("local-agy");
    expect(compiled.fallbackChain).toHaveLength(1);
    expect(compiled.effectiveModel).toBe("model-alpha");
    expect(compiled.effectiveEffort).toBe("high");
    expect(compiled.health).toBe("healthy");

    // Security monotonicity: deny lists are unioned across every layer.
    expect(compiled.capabilities.toolsDeny).toEqual(["edit", "shell_write"]);
    expect(compiled.capabilities.mcpDeny).toEqual(["acp"]);
    expect(compiled.capabilities.denyDirs).toEqual([".env*"]);
    // Last defined wins for allow/read/write/skills.
    expect(compiled.capabilities.toolsAllow).toEqual(["read_file"]);
    expect(compiled.capabilities.readDirs).toEqual(["docs/**"]);
    expect(compiled.capabilities.writeDirs).toBeNull();
    expect(compiled.capabilities.mcpAllow).toBeNull();
    expect(compiled.capabilities.skills).toEqual(["workorder-authoring"]);
    expect(compiled.forbiddenPaths).toEqual([".env*", "holdout/**"]);
    expect(compiled.allowedPaths).toEqual(["apps/**", "docs/**"]);
    expect(compiled.riskLevel).toBe("yellow");

    const sourceOf = (field: string): string =>
      compiled.trace.find((entry) => entry.field === field)?.source ?? "missing";
    expect(sourceOf("primary.provider")).toContain("factory:factory-synthetic:roles.planner");
    expect(sourceOf("primary.reasoningEffort")).toBe(
      "pipeline:pipeline-alpha:roleOverrides.planner",
    );
    expect(sourceOf("capabilities.toolsAllow")).toBe(
      "project:project-alpha:defaults.capabilities",
    );
    expect(sourceOf("capabilities.toolsDeny")).toContain("union(");
    expect(sourceOf("capabilities.toolsDeny")).toContain("factory:factory-synthetic:roles.planner");
    expect(sourceOf("capabilities.toolsDeny")).toContain(
      "pipeline:pipeline-alpha:roleOverrides.planner",
    );
    expect(sourceOf("capabilities.toolsDeny")).toContain(
      "project:project-alpha:defaults.capabilities",
    );
    expect(sourceOf("capabilities.mcpDeny")).not.toContain("pipeline:pipeline-alpha");
    expect(sourceOf("forbiddenPaths")).toBe(
      "project:project-alpha:defaults.scope.forbiddenPaths",
    );
    expect(sourceOf("riskLevel")).toBe("project:project-alpha:defaults.riskLevel");

    expect(compiled.inheritanceChain).toContain("factory:factory-synthetic:roles.planner");
    expect(compiled.inheritanceChain).toContain(
      "pipeline:pipeline-alpha:roleOverrides.planner",
    );
    expect(compiled.inheritanceChain).toContain("pipeline:pipeline-alpha:reasoningEffort=medium");
    expect(compiled.inheritanceChain.some((entry) => entry.includes("project:project-alpha"))).toBe(
      true,
    );
    expect(compiled.gaps).toContain("work-order-detail-unavailable");
  });

  it("keeps the WorkOrder layer explicitly unknown while surfacing summary risk", () => {
    const compiled = compileBotRole(CATALOG, {
      roleName: "planner",
      projectId: "project-alpha",
      pipelineId: "pipeline-alpha",
      workOrderId: "wo-1",
    });
    expect(compiled).not.toBeNull();
    if (compiled === null) return;
    expect(compiled.riskLevel).toBe("yellow");
    expect(compiled.riskSource).toBe("workOrder:wo-1:summary.riskLevel");
    expect(compiled.forbiddenPaths).toEqual([".env*", "holdout/**"]);
    expect(compiled.gaps).toContain("work-order-scope-unavailable");
    expect(compiled.gaps).toContain("work-order-role-overrides-unavailable");
    expect(compiled.warnings.some((warning) => warning.includes("WorkOrder detail"))).toBe(true);
    expect(compiled.inheritanceChain.at(-1)).toContain("workOrder:wo-1:summary-only");
  });

  it("omits project/pipeline layers when not selected and reports gaps", () => {
    const compiled = compileBotRole(CATALOG, { roleName: "planner" });
    expect(compiled).not.toBeNull();
    if (compiled === null) return;
    expect(compiled.gaps).toContain("project-not-selected");
    expect(compiled.gaps).toContain("pipeline-not-selected");
    expect(compiled.capabilities.toolsDeny).toEqual(["edit", "shell_write"]);
    expect(compiled.forbiddenPaths).toEqual([]);
    expect(compiled.riskLevel).toBeNull();
    expect(compiled.riskSource).toBe("unknown");
    expect(compiled.allowedPaths).toBeNull();
  });

  it("does not apply project capabilities when the role is not mapped to a stage", () => {
    const catalog = cloneCatalog();
    const planner = catalog.roles[0] as BotRoleDto;
    const custom: BotRoleDto = {
      ...planner,
      name: "auditor",
      primary: { provider: "mock-local", model: null, reasoningEffort: null },
      fallback: [],
    };
    const withCustom: BotCatalogDto = {
      ...catalog,
      roles: [...catalog.roles, custom],
      pipelines: catalog.pipelines.map((pipeline) => ({
        ...pipeline,
        roleOverrides: null,
      })),
    };
    const compiled = compileBotRole(withCustom, {
      roleName: "auditor",
      projectId: "project-alpha",
      pipelineId: "pipeline-alpha",
    });
    expect(compiled).not.toBeNull();
    if (compiled === null) return;
    expect(compiled.gaps).toContain("project-capabilities-not-applied");
    expect(compiled.capabilities.toolsDeny).toEqual(["edit", "shell_write"]);
    expect(compiled.capabilities.toolsAllow).toEqual(["read_file"]);
    expect(compiled.capabilities.mcpDeny).toEqual(["acp"]);
  });

  it("returns null for unknown roles and never mutates the catalog", () => {
    const before = JSON.stringify(CATALOG);
    expect(compileBotRole(CATALOG, { roleName: "missing-role" })).toBeNull();
    compileBotRole(CATALOG, {
      roleName: "planner",
      projectId: "project-alpha",
      pipelineId: "pipeline-alpha",
    });
    expect(JSON.stringify(CATALOG)).toBe(before);
  });
});

describe("previewBotConfig validation, diff and deterministic receipt", () => {
  it("produces an allowed, zero-diff, read-only receipt for an unchanged draft", () => {
    const catalog = cloneCatalog();
    const before = JSON.stringify(catalog);
    const preview = previewBotConfig(catalog, baseDraft());
    expect(preview.allowed).toBe(true);
    expect(preview.errors).toEqual([]);
    expect(preview.diff).toEqual([]);
    expect(preview.baseline).not.toBeNull();
    expect(preview.proposed).not.toBeNull();
    expect(preview.receipt.readOnly).toBe(true);
    expect(preview.receipt.writesPerformed).toBe(false);
    expect(preview.receipt.idempotent).toBe(true);
    expect(preview.receipt.allowed).toBe(true);
    expect(preview.receipt.previewDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(preview.receipt.auditEvent).toMatchObject({
      type: "bot_config.preview",
      actor: "desktop-renderer",
      readOnly: true,
      writesPerformed: false,
      factoryId: "factory-synthetic",
      roleName: "planner",
      allowed: true,
      diffCount: 0,
    });
    expect(JSON.stringify(catalog)).toBe(before);
  });

  it("blocks silent model/provider/effort switches unless explicitly acknowledged", () => {
    const silent = previewBotConfig(
      CATALOG,
      baseDraft({
        changes: { primary: { provider: "local-agy", model: "model-beta" } },
      }),
    );
    expect(silent.allowed).toBe(false);
    expect(silent.errors.map((issue) => issue.code)).toContain("SILENT_MODEL_SWITCH");
    expect(silent.receipt.errorCodes).toContain("SILENT_MODEL_SWITCH");
    const paths = silent.diff.map((entry) => entry.path);
    expect(paths).toContain("primary.model");
    expect(paths).toContain("effectiveModel");
    // Target-level model does not change the role-level default, so the
    // fallback target keeps resolving to its provider default (unknown).
    expect(paths).not.toContain("fallback[0].model");
    const primaryModel = silent.diff.find((entry) => entry.path === "primary.model");
    expect(primaryModel).toMatchObject({
      kind: "changed",
      before: "model-alpha",
      after: "model-beta",
      source: "draft",
    });

    const missingReason = previewBotConfig(
      CATALOG,
      baseDraft({
        changes: { primary: { provider: "local-agy", model: "model-beta" } },
        allowModelSwitch: true,
        reason: "   ",
      }),
    );
    expect(missingReason.allowed).toBe(false);
    expect(missingReason.errors.map((issue) => issue.code)).toContain(
      "MODEL_SWITCH_REASON_REQUIRED",
    );

    const acknowledged = previewBotConfig(
      CATALOG,
      baseDraft({
        changes: { primary: { provider: "mock-local", model: "model-beta" } },
        allowModelSwitch: true,
        reason: "synthetic failover drill",
      }),
    );
    expect(acknowledged.allowed).toBe(true);
    expect(acknowledged.errors).toEqual([]);
    expect(acknowledged.warnings.map((issue) => issue.code)).toContain(
      "MODEL_SWITCH_ACKNOWLEDGED",
    );
    expect(acknowledged.receipt.modelSwitchAcknowledged).toBe(true);
    expect(acknowledged.diff.find((entry) => entry.path === "primary.provider")).toMatchObject({
      kind: "changed",
      before: "local-agy",
      after: "mock-local",
    });
  });

  it("applies role-level effort override ahead of target effort, matching SF precedence", () => {
    const roleLevel = previewBotConfig(
      CATALOG,
      baseDraft({
        changes: { reasoningEffort: "low" },
        allowModelSwitch: true,
        reason: "synthetic effort change",
      }),
    );
    expect(roleLevel.allowed).toBe(true);
    expect(roleLevel.proposed?.effectiveEffort).toBe("low");
    expect(roleLevel.diff.find((entry) => entry.path === "primary.reasoningEffort")).toMatchObject({
      kind: "changed",
      before: "high",
      after: "low",
    });

    // The pipeline override sets role-level effort "high", which outranks the
    // target-level effort; changing only target effort is therefore a no-op.
    const targetOnly = previewBotConfig(
      CATALOG,
      baseDraft({
        changes: {
          primary: { provider: "local-agy", model: "model-alpha", reasoningEffort: "low" },
        },
      }),
    );
    expect(targetOnly.proposed?.effectiveEffort).toBe("high");
    expect(targetOnly.diff).toEqual([]);
    expect(targetOnly.allowed).toBe(true);
  });

  it("blocks removing inherited deny/forbidden entries and widening allow lists", () => {
    const denyRemoval = previewBotConfig(
      CATALOG,
      baseDraft({
        changes: { capabilities: { toolsDeny: ["edit"] } },
      }),
    );
    expect(denyRemoval.allowed).toBe(false);
    expect(denyRemoval.errors.map((issue) => issue.code)).toContain(
      "PERMISSION_BOUNDARY_WIDENED",
    );
    expect(denyRemoval.diff.find((entry) => entry.path === "capabilities.toolsDeny")).toMatchObject({
      kind: "changed",
      before: ["edit", "shell_write"],
      after: ["edit"],
    });

    const forbiddenRemoval = previewBotConfig(
      CATALOG,
      baseDraft({ changes: { forbiddenPaths: [".env*"] } }),
    );
    expect(forbiddenRemoval.allowed).toBe(false);
    expect(forbiddenRemoval.errors.map((issue) => issue.code)).toContain(
      "FORBIDDEN_PATHS_WIDENED",
    );
    expect(forbiddenRemoval.diff.find((entry) => entry.path === "forbiddenPaths")).toMatchObject({
      kind: "changed",
      before: [".env*", "holdout/**"],
      after: [".env*"],
    });
    expect(
      forbiddenRemoval.errors.find((issue) => issue.code === "FORBIDDEN_PATHS_WIDENED")?.message,
    ).not.toContain("holdout/**");

    const allowWiden = previewBotConfig(
      CATALOG,
      baseDraft({
        changes: { capabilities: { toolsAllow: ["read_file", "write_file"] } },
      }),
    );
    expect(allowWiden.allowed).toBe(false);
    expect(allowWiden.errors.map((issue) => issue.code)).toContain("PERMISSION_BOUNDARY_WIDENED");
    expect(allowWiden.diff.find((entry) => entry.path === "capabilities.toolsAllow")).toMatchObject({
      kind: "changed",
      before: ["read_file"],
      after: ["read_file", "write_file"],
    });
    expect(
      allowWiden.errors.find((issue) => issue.code === "PERMISSION_BOUNDARY_WIDENED")?.message,
    ).not.toContain("write_file");

    // Baseline allow list is null (unknown) -> any non-empty addition is blocked.
    const mcpAllowWiden = previewBotConfig(
      CATALOG,
      baseDraft({ changes: { capabilities: { mcpAllow: ["acp"] } } }),
    );
    expect(mcpAllowWiden.allowed).toBe(false);
    expect(mcpAllowWiden.errors.map((issue) => issue.code)).toContain(
      "PERMISSION_BOUNDARY_WIDENED",
    );

    const allowedWiden = previewBotConfig(
      CATALOG,
      baseDraft({ changes: { allowedPaths: ["apps/**", "docs/**", "secrets/**"] } }),
    );
    expect(allowedWiden.allowed).toBe(false);
    expect(allowedWiden.errors.map((issue) => issue.code)).toContain("ALLOWED_PATHS_WIDENED");

    const skillWiden = previewBotConfig(
      CATALOG,
      baseDraft({ changes: { capabilities: { skills: ["workorder-authoring", "extra"] } } }),
    );
    expect(skillWiden.allowed).toBe(false);
    expect(skillWiden.errors.map((issue) => issue.code)).toContain(
      "PERMISSION_BOUNDARY_WIDENED",
    );

    // Narrowing (adding deny entries / removing forbidden entries) stays allowed.
    const narrowed = previewBotConfig(
      CATALOG,
      baseDraft({
        changes: {
          capabilities: {
            toolsDeny: ["edit", "shell_write", "network"],
            mcpDeny: ["acp", "filesystem"],
            denyDirs: [".env*", "secrets/**"],
          },
          allowedPaths: ["docs/**"],
          forbiddenPaths: [".env*", "holdout/**", "secrets/**"],
        },
      }),
    );
    expect(narrowed.allowed).toBe(true);
    expect(narrowed.errors).toEqual([]);
    expect(
      narrowed.diff.find((entry) => entry.path === "capabilities.toolsAllow"),
    ).toBeUndefined();
  });

  it("blocks clearing inherited allow/read/write lists via null or []", () => {
    const catalog = cloneCatalog();
    const projectCaps = catalog.projects[0]?.capabilities;
    expect(projectCaps).not.toBeNull();
    if (projectCaps === null || projectCaps === undefined) {
      return;
    }
    projectCaps.toolsAllow = ["read_file"];
    projectCaps.mcpAllow = ["acp"];
    projectCaps.readDirs = ["docs/**"];
    projectCaps.writeDirs = ["docs/**"];

    const baseline = compileBotRole(catalog, {
      roleName: "planner",
      projectId: "project-alpha",
      pipelineId: "pipeline-alpha",
    });
    expect(baseline?.capabilities).toMatchObject({
      toolsAllow: ["read_file"],
      mcpAllow: ["acp"],
      readDirs: ["docs/**"],
      writeDirs: ["docs/**"],
    });

    for (const field of ["toolsAllow", "mcpAllow", "readDirs", "writeDirs"] as const) {
      for (const list of [null, []] as const) {
        const preview = previewBotConfig(catalog, baseDraft({
          changes: {
            capabilities: { [field]: list },
          } as unknown as BotConfigDraft["changes"],
        }));
        expect(preview.allowed).toBe(false);
        expect(preview.errors.map((issue) => issue.code)).toContain(
          "PERMISSION_BOUNDARY_WIDENED",
        );
      }
    }
  });

  it("blocks risk downgrades and allows risk upgrades", () => {
    const downgrade = previewBotConfig(
      CATALOG,
      baseDraft({ changes: { riskLevel: "green" } }),
    );
    expect(downgrade.allowed).toBe(false);
    expect(downgrade.errors.map((issue) => issue.code)).toContain("RISK_LEVEL_DOWNGRADED");

    const upgrade = previewBotConfig(CATALOG, baseDraft({ changes: { riskLevel: "red" } }));
    expect(upgrade.allowed).toBe(true);
    expect(upgrade.diff.find((entry) => entry.path === "riskLevel")).toMatchObject({
      kind: "changed",
      before: "yellow",
      after: "red",
    });

    // Unknown baseline risk: setting green is conservatively blocked, while
    // non-green risk levels carry an explicit warning.
    const unknownRiskCatalog = cloneCatalog();
    if (unknownRiskCatalog.projects[0] !== undefined) {
      unknownRiskCatalog.projects[0].riskLevel = null;
    }
    unknownRiskCatalog.workOrders = [];
    const greenFromUnknown = previewBotConfig(
      unknownRiskCatalog,
      baseDraft({ changes: { riskLevel: "green" } }),
    );
    expect(greenFromUnknown.allowed).toBe(false);
    expect(greenFromUnknown.errors.map((issue) => issue.code)).toContain(
      "RISK_LEVEL_DOWNGRADED",
    );

    const yellowFromUnknown = previewBotConfig(
      unknownRiskCatalog,
      baseDraft({ changes: { riskLevel: "yellow" } }),
    );
    expect(yellowFromUnknown.allowed).toBe(true);
    expect(yellowFromUnknown.warnings.map((issue) => issue.code)).toContain(
      "RISK_LEVEL_BASELINE_UNKNOWN",
    );
  });

  it("blocks credentials by key and by value without echoing the secret", () => {
    const secret = "sk-synthetic-1234";
    const byKey = previewBotConfig(CATALOG, {
      ...baseDraft(),
      changes: { apiKey: secret } as unknown as BotConfigDraft["changes"],
    });
    expect(byKey.allowed).toBe(false);
    expect(byKey.errors.map((issue) => issue.code)).toContain("CREDENTIAL_FIELD_FORBIDDEN");
    expect(byKey.proposed).toBeNull();
    expect(byKey.diff).toEqual([]);
    expect(JSON.stringify(byKey)).not.toContain(secret);
    expect(byKey.errors.find((issue) => issue.code === "CREDENTIAL_FIELD_FORBIDDEN")?.message).not.toContain(
      "apiKey",
    );

    const byValue = previewBotConfig(
      CATALOG,
      baseDraft({ changes: { model: secret } }),
    );
    expect(byValue.allowed).toBe(false);
    expect(byValue.errors.map((issue) => issue.code)).toContain("CREDENTIAL_VALUE_FORBIDDEN");
    expect(byValue.proposed).toBeNull();
    expect(byValue.diff).toEqual([]);
    expect(JSON.stringify(byValue)).not.toContain(secret);
    expect(byValue.receipt.errorCodes).toContain("CREDENTIAL_VALUE_FORBIDDEN");

    const inReason = previewBotConfig(
      CATALOG,
      baseDraft({
        changes: { reasoningEffort: "low" },
        allowModelSwitch: true,
        reason: "Bearer leaked-token-value",
      }),
    );
    expect(inReason.allowed).toBe(false);
    expect(inReason.errors.map((issue) => issue.code)).toContain("CREDENTIAL_VALUE_FORBIDDEN");
    expect(JSON.stringify(inReason)).not.toContain("leaked-token-value");
  });

  it("does not echo user input in INVALID_REASONING_EFFORT across all three channels", () => {
    const secret = "sk-synthetic-1234";
    const drafts: readonly BotConfigDraft[] = [
      baseDraft({ changes: { reasoningEffort: secret } }),
      baseDraft({ changes: { primary: { provider: "local-agy", reasoningEffort: secret } } }),
      baseDraft({
        changes: {
          fallback: [{ provider: "mock-local", model: null, reasoningEffort: secret }],
        },
      }),
    ];
    for (const draft of drafts) {
      const preview = previewBotConfig(CATALOG, draft);
      expect(preview.allowed).toBe(false);
      const codes = preview.errors.map((issue) => issue.code);
      expect(codes).toContain("CREDENTIAL_VALUE_FORBIDDEN");
      expect(codes).toContain("INVALID_REASONING_EFFORT");
      expect(JSON.stringify(preview)).not.toContain(secret);
    }
  });

  it("echoes roleName/context only when identifier whitelist passes and never leaks secrets", () => {
    const secretRoleName = "sk-synthetic-role-1234";
    const secretRole = previewBotConfig(CATALOG, baseDraft({ roleName: secretRoleName }));
    expect(secretRole.allowed).toBe(false);
    expect(secretRole.errors.map((issue) => issue.code)).toContain("ROLE_NOT_FOUND");
    expect(JSON.stringify(secretRole)).not.toContain(secretRoleName);
    expect(secretRole.receipt.roleName).toBe("unknown");
    expect(secretRole.receipt.auditEvent.roleName).toBe("unknown");

    const secretContext = previewBotConfig(
      CATALOG,
      baseDraft({
        projectId: "Bearer leaked-context",
        pipelineId: "sk-synthetic-ctx-1234",
        workOrderId: "bad id with spaces",
      }),
    );
    expect(JSON.stringify(secretContext)).not.toContain("Bearer");
    expect(JSON.stringify(secretContext)).not.toContain("sk-synthetic-ctx-1234");
    expect(JSON.stringify(secretContext)).not.toContain("bad id with spaces");
    expect(secretContext.receipt.context).toEqual({
      projectId: null,
      pipelineId: null,
      workOrderId: null,
    });
    expect(secretContext.receipt.roleName).toBe("planner");
    expect(secretContext.receipt.auditEvent.roleName).toBe("planner");

    const ghost = previewBotConfig(CATALOG, baseDraft({ roleName: "ghost" }));
    expect(ghost.receipt.roleName).toBe("ghost");
    expect(
      ghost.errors.find((issue) => issue.code === "ROLE_NOT_FOUND")?.message,
    ).not.toContain("ghost");

    const valid = previewBotConfig(CATALOG, baseDraft());
    expect(valid.receipt.context).toEqual({
      projectId: "project-alpha",
      pipelineId: "pipeline-alpha",
      workOrderId: null,
    });
  });

  it("rejects malformed drafts and unknown roles with stable codes", () => {
    const nonObject = previewBotConfig(CATALOG, null as unknown as BotConfigDraft);
    expect(nonObject.allowed).toBe(false);
    expect(nonObject.errors.map((issue) => issue.code)).toContain("INVALID_DRAFT");
    expect(nonObject.baseline).toBeNull();

    const unknownRole = previewBotConfig(CATALOG, baseDraft({ roleName: "ghost" }));
    expect(unknownRole.allowed).toBe(false);
    expect(unknownRole.errors.map((issue) => issue.code)).toContain("ROLE_NOT_FOUND");

    const invalidModel = previewBotConfig(
      CATALOG,
      baseDraft({ changes: { model: "bad model with spaces" } }),
    );
    expect(invalidModel.errors.map((issue) => issue.code)).toContain("INVALID_MODEL");
    expect(invalidModel.proposed).toBeNull();

    const invalidEffort = previewBotConfig(
      CATALOG,
      baseDraft({ changes: { reasoningEffort: "turbo" } }),
    );
    expect(invalidEffort.errors.map((issue) => issue.code)).toContain(
      "INVALID_REASONING_EFFORT",
    );
    expect(
      invalidEffort.errors.find((issue) => issue.code === "INVALID_REASONING_EFFORT")?.message,
    ).not.toContain("turbo");

    const invalidProvider = previewBotConfig(
      CATALOG,
      baseDraft({ changes: { primary: { provider: "  " } } }),
    );
    expect(invalidProvider.errors.map((issue) => issue.code)).toContain("INVALID_PROVIDER");

    const duplicateFallback = previewBotConfig(
      CATALOG,
      baseDraft({
        changes: {
          fallback: [
            { provider: "mock-local", model: "m", reasoningEffort: "low" },
            { provider: "mock-local", model: "m", reasoningEffort: "low" },
          ],
        },
      }),
    );
    expect(duplicateFallback.errors.map((issue) => issue.code)).toContain(
      "INVALID_FALLBACK_CHAIN",
    );

    const unsupported = previewBotConfig(
      CATALOG,
      baseDraft({
        changes: { surprise: true } as unknown as BotConfigDraft["changes"],
      }),
    );
    expect(unsupported.errors.map((issue) => issue.code)).toContain("UNSUPPORTED_FIELD");

    const badRisk = previewBotConfig(
      CATALOG,
      baseDraft({ changes: { riskLevel: "purple" } }),
    );
    expect(badRisk.errors.map((issue) => issue.code)).toContain("INVALID_RISK_LEVEL");
  });

  it("warns when the WorkOrder layer is selected but detail is unavailable", () => {
    const preview = previewBotConfig(
      CATALOG,
      baseDraft({ workOrderId: "wo-1" }),
    );
    expect(preview.allowed).toBe(true);
    expect(preview.warnings.map((issue) => issue.code)).toContain("WORK_ORDER_BASELINE_UNKNOWN");
    expect(preview.receipt.warningCodes).toContain("WORK_ORDER_BASELINE_UNKNOWN");
    expect(preview.baseline?.gaps).toContain("work-order-scope-unavailable");
    expect(preview.diff).toEqual([]);
  });

  it("produces idempotent digests and deduplicated in-memory audit events", () => {
    const draft = baseDraft({
      changes: { primary: { provider: "local-agy", model: "model-beta" } },
      allowModelSwitch: true,
      reason: "synthetic switch",
    });
    const first = previewBotConfig(CATALOG, draft);
    const second = previewBotConfig(CATALOG, draft);
    expect(first.receipt.previewDigest).toBe(second.receipt.previewDigest);
    expect(first.receipt.baselineDigest).toBe(second.receipt.baselineDigest);
    expect(first.receipt.draftDigest).toBe(second.receipt.draftDigest);
    expect(first.receipt).toEqual(second.receipt);

    // Key insertion order must not affect the digest.
    const reordered: BotConfigDraft = {
      reason: draft.reason,
      allowModelSwitch: draft.allowModelSwitch,
      workOrderId: draft.workOrderId,
      pipelineId: draft.pipelineId,
      projectId: draft.projectId,
      roleName: draft.roleName,
      changes: draft.changes,
    };
    const third = previewBotConfig(CATALOG, reordered);
    expect(third.receipt.previewDigest).toBe(first.receipt.previewDigest);
    expect(third.receipt.draftDigest).toBe(first.receipt.draftDigest);

    const different = previewBotConfig(
      CATALOG,
      baseDraft({
        changes: { primary: { provider: "local-agy", model: "model-gamma" } },
        allowModelSwitch: true,
        reason: "synthetic switch",
      }),
    );
    expect(different.receipt.previewDigest).not.toBe(first.receipt.previewDigest);

    let events = appendPreviewAuditEvent([], first.receipt.auditEvent);
    events = appendPreviewAuditEvent(events, first.receipt.auditEvent);
    expect(events).toHaveLength(1);
    events = appendPreviewAuditEvent(events, different.receipt.auditEvent);
    expect(events).toHaveLength(2);
    expect(events[0]).toEqual(first.receipt.auditEvent);
    expect(events.every((event) => event.readOnly && !event.writesPerformed)).toBe(true);
  });
});

describe("pure helpers", () => {
  it("implements SHA-256 and canonical JSON deterministically", () => {
    expect(sha256Hex("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(sha256Hex("中文")).toMatch(/^[0-9a-f]{64}$/);
    expect(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] })).toBe(
      '{"a":[2,{"c":4,"d":3}],"b":1}',
    );
  });

  it("normalizes lists deterministically", () => {
    expect(normalizeList([" a ", "a", "", "b", "b "])).toEqual(["a", "b"]);
    expect(normalizeList(null)).toEqual([]);
  });
});
