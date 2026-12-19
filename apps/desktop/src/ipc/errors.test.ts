import { describe, expect, it } from "vitest";
import {
  HOST_ERROR_CODES,
  RENDERER_DERIVED_CODES,
  RENDERER_ERROR_CODES,
  RESERVED_ERROR_CODES,
  hostUnavailableView,
  isRegisteredErrorCode,
  presentIpcError,
  toIpcErrorView,
} from "./errors";

/** Every code the Rust host can emit today (`lib.rs`, `pa_client.rs`, `ad_probe.rs`, `desktop_db.rs`). */
const HOST_CODES_FROM_RUST = [
  "PA_NODE_NOT_FOUND",
  "PA_RUNTIME_VERSION_UNKNOWN",
  "PA_RUNTIME_INCOMPATIBLE",
  "PA_CLI_SCRIPT_MISSING",
  "PA_REQUEST_TOO_LARGE",
  "PA_CLI_SPAWN_FAILED",
  "PA_CLI_PROCESS_FAILED",
  "PA_CLI_TIMEOUT",
  "PA_CLI_CANCELLED",
  "PA_OUTPUT_TRUNCATED",
  "PA_OUTPUT_EMPTY",
  "PA_OUTPUT_MALFORMED",
  "PA_CLI_REJECTED",
  "PA_CLI_FAILED",
  "AD_HUB_DESCRIPTOR_MISSING",
  "AD_HUB_DESCRIPTOR_UNREADABLE",
  "AD_HUB_DESCRIPTOR_UNSAFE_PATH",
  "AD_HUB_DESCRIPTOR_TOO_LARGE",
  "AD_HUB_DESCRIPTOR_MALFORMED",
  "AD_HUB_SCHEMA_UNSUPPORTED",
  "AD_HUB_DESCRIPTOR_UNKNOWN_FIELD",
  "AD_HUB_BASE_URL_INVALID",
  "AD_HUB_TOKEN_INVALID",
  "AD_HUB_ENDPOINT_ID_INVALID",
  "AD_HUB_OPTIONAL_FIELD_INVALID",
  "DESKTOP_DB_MISSING",
  "DESKTOP_DB_OPEN_FAILED",
  "DESKTOP_DB_VERSION_TOO_NEW",
  "DESKTOP_DB_SCHEMA_MISSING",
  "DESKTOP_DB_BACKUP_FAILED",
  "DESKTOP_DB_MIGRATION_FAILED",
  "DESKTOP_DB_DATA_DIR_UNAVAILABLE",
  "IPC_WINDOW_NOT_ALLOWED",
] as const;

const MALFORMED_REJECTIONS: readonly unknown[] = [null, undefined, 42, {}, ["code"], true];

describe("toIpcErrorView", () => {
  it("normalizes a host IpcCommandError payload", () => {
    expect(toIpcErrorView({ code: "PA_RUNTIME_INCOMPATIBLE", detectedNode: "v22.14.0" })).toEqual({
      code: "PA_RUNTIME_INCOMPATIBLE",
      cliCode: null,
      detectedNode: "v22.14.0",
      foundVersion: null,
      supportedVersion: null,
      rawMessage: null,
      opaque: false,
    });
  });

  it("keeps every optional field null when serde omitted it", () => {
    const view = toIpcErrorView({ code: "AD_HUB_DESCRIPTOR_MISSING" });
    expect(view.cliCode).toBeNull();
    expect(view.detectedNode).toBeNull();
    expect(view.foundVersion).toBeNull();
    expect(view.supportedVersion).toBeNull();
    expect(view.opaque).toBe(false);
  });

  it("keeps the numeric evidence the host attached", () => {
    const view = toIpcErrorView({
      code: "DESKTOP_DB_VERSION_TOO_NEW",
      foundVersion: 7,
      supportedVersion: 3,
    });
    expect(view.foundVersion).toBe(7);
    expect(view.supportedVersion).toBe(3);
  });

  it("classifies a plain string rejection without inventing a host code", () => {
    const view = toIpcErrorView("tray not registered");
    expect(view.code).toBe(RENDERER_ERROR_CODES.rejectedString);
    expect(view.rawMessage).toBe("tray not registered");
    expect(view.opaque).toBe(true);
  });

  for (const rejection of MALFORMED_REJECTIONS) {
    it(`classifies ${JSON.stringify(rejection) ?? "undefined"} as a malformed rejection`, () => {
      const view = toIpcErrorView(rejection);
      expect(view.code).toBe(RENDERER_ERROR_CODES.malformedRejection);
      expect(view.opaque).toBe(true);
    });
  }
});

describe("presentIpcError", () => {
  it("degrades PA on an incompatible Node runtime and shows the detected version", () => {
    const presentation = presentIpcError(
      toIpcErrorView({ code: "PA_RUNTIME_INCOMPATIBLE", detectedNode: "v22.14.0" }),
    );
    expect(presentation.kind).toBe("degraded");
    expect(presentation.source).toBe("host");
    expect(presentation.known).toBe(true);
    expect(presentation.allowsManualRetry).toBe(true);
    expect(presentation.detail).toContain("24.12");
    expect(presentation.detail).toContain("v22.14.0");
  });

  it("blocks on a newer desktop.sqlite schema and carries both versions", () => {
    const presentation = presentIpcError(
      toIpcErrorView({ code: "DESKTOP_DB_VERSION_TOO_NEW", foundVersion: 7, supportedVersion: 3 }),
    );
    expect(presentation.kind).toBe("blocked");
    expect(presentation.allowsManualRetry).toBe(false);
    expect(presentation.detail).toContain("库 user_version：7");
    expect(presentation.detail).toContain("本端支持版本：3");
  });

  it("blocks a non-main-window IPC call", () => {
    expect(presentIpcError(toIpcErrorView({ code: "IPC_WINDOW_NOT_ALLOWED" })).kind).toBe("blocked");
  });

  it("marks a missing AD Hub descriptor as unavailable", () => {
    expect(presentIpcError(toIpcErrorView({ code: "AD_HUB_DESCRIPTOR_MISSING" })).kind).toBe(
      "unavailable",
    );
  });

  it("carries the whitelisted CLI code on a rejected PA request", () => {
    const presentation = presentIpcError(
      toIpcErrorView({ code: "PA_CLI_REJECTED", cliCode: "lease_expired" }),
    );
    expect(presentation.kind).toBe("blocked");
    expect(presentation.detail).toContain("lease_expired");
  });

  it("marks reserved §3.8 codes as reserved instead of host-emitted", () => {
    const presentation = presentIpcError(toIpcErrorView({ code: "SF_UNAVAILABLE" }));
    expect(presentation.kind).toBe("offline");
    expect(presentation.source).toBe("reserved");
    expect(presentation.detail).toContain("宿主当前尚未发出此错误码");
  });

  it("reports an unregistered code as unknown instead of guessing", () => {
    const presentation = presentIpcError(toIpcErrorView({ code: "BRAND_NEW_HOST_CODE" }));
    expect(presentation.kind).toBe("unknown");
    expect(presentation.source).toBe("unknown");
    expect(presentation.known).toBe(false);
    expect(presentation.allowsManualRetry).toBe(false);
    expect(presentation.title).toBe("未登记错误码");
    expect(presentation.detail).toContain("unknown");
    expect(presentation.detail).toContain("BRAND_NEW_HOST_CODE");
  });

  it("treats a renderer-derived host-unavailable code as offline", () => {
    const presentation = presentIpcError(hostUnavailableView());
    expect(presentation.code).toBe(RENDERER_ERROR_CODES.hostUnavailable);
    expect(presentation.kind).toBe("offline");
    expect(presentation.source).toBe("renderer");
  });
});

describe("error-code registry", () => {
  it("registers every code the Rust host can emit", () => {
    for (const code of HOST_CODES_FROM_RUST) {
      expect(isRegisteredErrorCode(code), code).toBe(true);
      expect(HOST_ERROR_CODES, code).toContain(code);
    }
  });

  it("never presents a renderer-derived or reserved code as a host code", () => {
    for (const code of [...RENDERER_DERIVED_CODES, ...RESERVED_ERROR_CODES]) {
      expect(HOST_ERROR_CODES, code).not.toContain(code);
    }
  });

  it("keeps the reserved and renderer code lists non-empty", () => {
    expect(RESERVED_ERROR_CODES.length).toBeGreaterThan(0);
    expect(RENDERER_DERIVED_CODES).toContain(RENDERER_ERROR_CODES.hostUnavailable);
  });
});
