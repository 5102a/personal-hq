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

  it("blocks a WAL-mode desktop.sqlite without implying it is readable or auto-rewritten", () => {
    const presentation = presentIpcError(toIpcErrorView({ code: "DESKTOP_DB_WAL_UNSUPPORTED" }));
    expect(presentation.kind).toBe("blocked");
    expect(presentation.source).toBe("host");
    expect(presentation.allowsManualRetry).toBe(false);
    expect(presentation.title).toContain("WAL");
    expect(presentation.detail).toContain("WAL");
    expect(presentation.detail).toContain("不改写该库");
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
    const presentation = presentIpcError(toIpcErrorView({ code: "MODEL_DRIFT" }));
    expect(presentation.kind).toBe("drift");
    expect(presentation.source).toBe("reserved");
    expect(presentation.detail).toContain("宿主当前尚未发出此错误码");
  });

  it("presents SF read-only proxy codes as host-emitted with honest kinds", () => {
    const expectations: readonly (readonly [string, string])[] = [
      ["SF_UNAVAILABLE", "offline"],
      ["SF_AUTH_STALE", "degraded"],
      ["SF_BLOCKED", "blocked"],
      ["SF_NOT_FOUND", "unavailable"],
      ["SF_UPSTREAM", "degraded"],
      ["SF_PROTOCOL", "degraded"],
      ["STREAM_GAP", "gap"],
    ];
    for (const [code, kind] of expectations) {
      const presentation = presentIpcError(toIpcErrorView({ code }));
      expect(presentation.known, code).toBe(true);
      expect(presentation.source, code).toBe("host");
      expect(presentation.kind, code).toBe(kind);
      expect(presentation.detail, code).not.toContain("宿主当前尚未发出此错误码");
    }
  });

  it("presents M2-01 write codes as host-emitted with honest kinds", () => {
    const conflict = presentIpcError(toIpcErrorView({ code: "WRITE_OPS_CONFLICT" }));
    expect(conflict.kind).toBe("blocked");
    expect(conflict.source).toBe("host");
    expect(conflict.allowsManualRetry).toBe(false);
    expect(presentIpcError(toIpcErrorView({ code: "RECONCILE_REQUIRED" })).source).toBe("host");
    expect(presentIpcError(toIpcErrorView({ code: "SF_UNAVAILABLE" })).kind).toBe("offline");
    const upstream = presentIpcError(toIpcErrorView({ code: "WRITE_OPS_UPSTREAM" }));
    expect(upstream.kind).toBe("degraded");
    expect(upstream.allowsManualRetry).toBe(false);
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
  // The host code set itself is derived from the Rust sources in
  // `errors.hostContract.test.ts`; here we only check registry self-consistency.
  it("presents every registered host code as a known host error", () => {
    for (const code of HOST_ERROR_CODES) {
      expect(isRegisteredErrorCode(code), code).toBe(true);
      const presentation = presentIpcError(toIpcErrorView({ code }));
      expect(presentation.known, code).toBe(true);
      expect(presentation.source, code).toBe("host");
      expect(presentation.title.length, code).toBeGreaterThan(0);
      expect(presentation.detail.length, code).toBeGreaterThan(0);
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
