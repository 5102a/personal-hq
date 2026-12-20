import { describe, expect, it } from "vitest";
import { DEFAULT_VIEW_SOURCES, UNAVAILABLE_REASONS } from "../src/views/data/sources";
import { createFixtureViewSources } from "./fixtures/viewFixtures";

describe("default view sources", () => {
  it("marks every unimplemented source unavailable with the registered-command note", () => {
    for (const source of [
      DEFAULT_VIEW_SOURCES.pipelines,
      DEFAULT_VIEW_SOURCES.sessions,
      DEFAULT_VIEW_SOURCES.logs,
      DEFAULT_VIEW_SOURCES.traces,
      DEFAULT_VIEW_SOURCES.bots,
    ]) {
      expect(source.available).toBe(false);
      expect(source.unavailableReason).toContain("desktop_get_status");
      expect(source.unavailableReason).toContain("unavailable");
    }
    expect(UNAVAILABLE_REASONS.pipelines).toContain("SF 流水线只读代理尚未注册");
    expect(UNAVAILABLE_REASONS.traces).toContain("Trace 流只读代理尚未注册");
  });

  it("rejects instead of fabricating data when called directly", async () => {
    await expect(
      DEFAULT_VIEW_SOURCES.pipelines.list({ scope: { factoryId: "factory-a", projectId: "proj-a" } }),
    ).rejects.toThrow("unavailable");
    await expect(DEFAULT_VIEW_SOURCES.sessions.list(null)).rejects.toThrow("unavailable");
    await expect(DEFAULT_VIEW_SOURCES.sessions.detail("sess-1")).rejects.toThrow("unavailable");
    await expect(
      DEFAULT_VIEW_SOURCES.logs.load({ sessionId: "sess-1", afterSeq: null }),
    ).rejects.toThrow("unavailable");
    await expect(
      DEFAULT_VIEW_SOURCES.traces.load({ scope: null, afterSeq: null }),
    ).rejects.toThrow("unavailable");
    await expect(DEFAULT_VIEW_SOURCES.bots.list()).rejects.toThrow("unavailable");
  });

  it("fixture sources are explicitly available for injection", () => {
    const fixture = createFixtureViewSources();
    expect(fixture.pipelines.available).toBe(true);
    expect(fixture.sessions.available).toBe(true);
    expect(fixture.logs.available).toBe(true);
    expect(fixture.traces.available).toBe(true);
    expect(fixture.bots.available).toBe(true);
  });
});
