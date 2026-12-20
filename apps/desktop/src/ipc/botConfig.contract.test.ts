import { describe, expect, it } from "vitest";
import { IPC_COMMAND_NAMES, MUTATION_IPC_COMMANDS } from "./commands";
import {
  HOST_ERROR_CODES,
  isRegisteredErrorCode,
  presentIpcError,
  toIpcErrorView,
} from "./errors";

const BOT_CONFIG_ERRORS = [
  "BOT_CONFIG_INVALID_REQUEST",
  "BOT_CONFIG_BLOCKED",
  "BOT_CONFIG_FORBIDDEN",
  "BOT_CONFIG_NOT_FOUND",
  "BOT_CONFIG_RATE_LIMITED",
  "BOT_CONFIG_UPSTREAM",
] as const;

describe("M2-03 bot catalog IPC contract", () => {
  it("registers sf_bot_catalog as a read-only command", () => {
    expect(IPC_COMMAND_NAMES).toContain("sf_bot_catalog");
    expect(MUTATION_IPC_COMMANDS).not.toContain("sf_bot_catalog");
  });

  it("registers every BOT_CONFIG error code as a host error", () => {
    for (const code of BOT_CONFIG_ERRORS) {
      expect(HOST_ERROR_CODES, code).toContain(code);
      expect(isRegisteredErrorCode(code), code).toBe(true);
    }
  });

  it("presents BOT_CONFIG errors with stable kinds and retry flags", () => {
    const expected: Record<(typeof BOT_CONFIG_ERRORS)[number], [string, boolean]> = {
      BOT_CONFIG_INVALID_REQUEST: ["blocked", false],
      BOT_CONFIG_BLOCKED: ["blocked", false],
      BOT_CONFIG_FORBIDDEN: ["blocked", false],
      BOT_CONFIG_NOT_FOUND: ["unavailable", true],
      BOT_CONFIG_RATE_LIMITED: ["degraded", true],
      BOT_CONFIG_UPSTREAM: ["degraded", true],
    };
    for (const code of BOT_CONFIG_ERRORS) {
      const view = toIpcErrorView({ code, message: "synthetic" });
      expect(view.code, code).toBe(code);
      const presentation = presentIpcError(view);
      expect(presentation.kind, code).toBe(expected[code][0]);
      expect(presentation.allowsManualRetry, code).toBe(expected[code][1]);
      expect(presentation.detail.length, code).toBeGreaterThan(0);
    }
  });
});
