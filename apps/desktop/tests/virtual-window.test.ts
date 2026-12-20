import { describe, expect, it } from "vitest";
import { computeVirtualWindow } from "../src/components/virtualWindow";

describe("computeVirtualWindow", () => {
  it("returns an empty range when there are no items", () => {
    expect(
      computeVirtualWindow({
        itemCount: 0,
        rowHeight: 20,
        viewportHeight: 320,
        scrollOffset: 0,
      }),
    ).toEqual({ start: 0, end: 0 });
  });

  it("mounts only the viewport plus overscan for a 50k-row list", () => {
    const range = computeVirtualWindow({
      itemCount: 50_000,
      rowHeight: 20,
      viewportHeight: 320,
      scrollOffset: 0,
      overscan: 4,
    });
    expect(range).toEqual({ start: 0, end: 20 });
  });

  it("windows to the scrolled region and clamps at the tail", () => {
    const middle = computeVirtualWindow({
      itemCount: 50_000,
      rowHeight: 20,
      viewportHeight: 320,
      scrollOffset: 500_000,
      overscan: 4,
    });
    expect(middle).toEqual({ start: 24_996, end: 25_020 });

    const tail = computeVirtualWindow({
      itemCount: 50_000,
      rowHeight: 20,
      viewportHeight: 320,
      scrollOffset: 10_000_000,
      overscan: 4,
    });
    expect(tail.end).toBe(50_000);
    expect(tail.end - tail.start).toBeLessThanOrEqual(24);
  });

  it("handles degenerate inputs without throwing", () => {
    expect(
      computeVirtualWindow({
        itemCount: -3,
        rowHeight: 0,
        viewportHeight: -5,
        scrollOffset: -10,
        overscan: -2,
      }),
    ).toEqual({ start: 0, end: 0 });

    const single = computeVirtualWindow({
      itemCount: 1,
      rowHeight: 0,
      viewportHeight: 0,
      scrollOffset: 0,
      overscan: 0,
    });
    expect(single).toEqual({ start: 0, end: 0 });
  });
});
