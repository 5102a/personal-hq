// @vitest-environment node
import { describe, expect, it } from "vitest";
import contractFixture from "../../../src/ipc/botConfigContract.json";
import type { BotCatalogDto } from "../../../src/ipc";
import {
  previewBotConfig,
  type BotConfigDraft,
} from "../../../src/views/botConfig";

const CATALOG = (contractFixture as unknown as { catalog: BotCatalogDto }).catalog;

function baseDraft(overrides: Partial<BotConfigDraft> = {}): BotConfigDraft {
  return {
    roleName: "planner",
    projectId: "project-alpha",
    pipelineId: "pipeline-alpha",
    workOrderId: null,
    ...overrides,
  };
}

function errorCodes(preview: ReturnType<typeof previewBotConfig>): readonly string[] {
  return preview.errors.map((issue) => issue.code);
}

describe("bot config preview fail-closed boundaries", () => {
  it("produces an allowed zero-diff read-only receipt for the unchanged draft", () => {
    const before = JSON.stringify(CATALOG);
    const preview = previewBotConfig(CATALOG, baseDraft());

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
    expect(JSON.stringify(CATALOG)).toBe(before);
  });

  it("blocks permission widening and deny/forbidden removals", () => {
    const denyRemoval = previewBotConfig(
      CATALOG,
      baseDraft({ changes: { capabilities: { toolsDeny: ["edit"] } } }),
    );
    expect(denyRemoval.allowed).toBe(false);
    expect(errorCodes(denyRemoval)).toContain("PERMISSION_BOUNDARY_WIDENED");
    expect(denyRemoval.receipt.writesPerformed).toBe(false);
    expect(denyRemoval.receipt.errorCodes).toContain("PERMISSION_BOUNDARY_WIDENED");
    expect(
      denyRemoval.diff.find((entry) => entry.path === "capabilities.toolsDeny"),
    ).toMatchObject({
      kind: "changed",
      before: ["edit", "shell_write"],
      after: ["edit"],
    });

    const forbiddenRemoval = previewBotConfig(
      CATALOG,
      baseDraft({ changes: { forbiddenPaths: [".env*"] } }),
    );
    expect(forbiddenRemoval.allowed).toBe(false);
    expect(errorCodes(forbiddenRemoval)).toContain("FORBIDDEN_PATHS_WIDENED");

    const allowWiden = previewBotConfig(
      CATALOG,
      baseDraft({
        changes: { capabilities: { toolsAllow: ["read_file", "write_file"] } },
      }),
    );
    expect(allowWiden.allowed).toBe(false);
    expect(errorCodes(allowWiden)).toContain("PERMISSION_BOUNDARY_WIDENED");
  });

  it("requires explicit acknowledgment for model switches and blocks silent switches", () => {
    const silent = previewBotConfig(
      CATALOG,
      baseDraft({ changes: { primary: { provider: "local-agy", model: "model-beta" } } }),
    );
    expect(silent.allowed).toBe(false);
    expect(errorCodes(silent)).toContain("SILENT_MODEL_SWITCH");
    expect(silent.receipt.errorCodes).toContain("SILENT_MODEL_SWITCH");

    const missingReason = previewBotConfig(
      CATALOG,
      baseDraft({
        changes: { primary: { provider: "local-agy", model: "model-beta" } },
        allowModelSwitch: true,
        reason: "   ",
      }),
    );
    expect(missingReason.allowed).toBe(false);
    expect(errorCodes(missingReason)).toContain("MODEL_SWITCH_REASON_REQUIRED");

    const acknowledged = previewBotConfig(
      CATALOG,
      baseDraft({
        changes: { primary: { provider: "mock-local", model: "model-beta" } },
        allowModelSwitch: true,
        reason: "synthetic failover drill",
      }),
    );
    expect(acknowledged.allowed).toBe(true);
    expect(acknowledged.receipt.modelSwitchAcknowledged).toBe(true);
    expect(acknowledged.warnings.map((issue) => issue.code)).toContain(
      "MODEL_SWITCH_ACKNOWLEDGED",
    );
    expect(acknowledged.receipt.writesPerformed).toBe(false);
  });

  it("forbids credential keys and values without echoing secrets", () => {
    const secret = "sk-synthetic-1234";
    const byKey = previewBotConfig(CATALOG, {
      ...baseDraft(),
      changes: { apiKey: secret } as unknown as BotConfigDraft["changes"],
    });
    expect(byKey.allowed).toBe(false);
    expect(errorCodes(byKey)).toContain("CREDENTIAL_FIELD_FORBIDDEN");
    expect(byKey.proposed).toBeNull();
    expect(byKey.diff).toEqual([]);
    expect(JSON.stringify(byKey)).not.toContain(secret);

    const byValue = previewBotConfig(CATALOG, baseDraft({ changes: { model: secret } }));
    expect(byValue.allowed).toBe(false);
    expect(errorCodes(byValue)).toContain("CREDENTIAL_VALUE_FORBIDDEN");
    expect(byValue.receipt.errorCodes).toContain("CREDENTIAL_VALUE_FORBIDDEN");
    expect(byValue.proposed).toBeNull();
    expect(byValue.diff).toEqual([]);
    expect(JSON.stringify(byValue)).not.toContain(secret);

    const inReason = previewBotConfig(
      CATALOG,
      baseDraft({
        changes: { reasoningEffort: "low" },
        allowModelSwitch: true,
        reason: "Bearer leaked-token-value",
      }),
    );
    expect(inReason.allowed).toBe(false);
    expect(errorCodes(inReason)).toContain("CREDENTIAL_VALUE_FORBIDDEN");
    expect(JSON.stringify(inReason)).not.toContain("leaked-token-value");
  });
});
