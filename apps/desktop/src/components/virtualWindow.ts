export interface VirtualWindowInput {
  readonly itemCount: number;
  readonly rowHeight: number;
  readonly viewportHeight: number;
  readonly scrollOffset: number;
  readonly overscan?: number;
}

export interface VirtualWindowRange {
  readonly start: number;
  readonly end: number;
}

/**
 * Pure windowing math for a fixed-row-height list. Returns the half-open range
 * `[start, end)` of rows to mount for the current scroll position. A 50k-row
 * log with a 320px viewport and 20px rows mounts ~20 rows instead of 50k.
 */
export function computeVirtualWindow({
  itemCount,
  rowHeight,
  viewportHeight,
  scrollOffset,
  overscan = 4,
}: VirtualWindowInput): VirtualWindowRange {
  const count = Math.max(0, Math.floor(itemCount));
  if (count === 0) {
    return { start: 0, end: 0 };
  }
  const safeRowHeight = rowHeight > 0 ? rowHeight : 1;
  const safeViewport = Math.max(0, viewportHeight);
  const maxScroll = Math.max(0, count * safeRowHeight - safeViewport);
  const clampedOffset = Math.min(Math.max(0, scrollOffset), maxScroll);
  const firstVisible = Math.floor(clampedOffset / safeRowHeight);
  const lastVisible = Math.ceil((clampedOffset + safeViewport) / safeRowHeight);
  const overscanCount = Math.max(0, Math.floor(overscan));
  const start = Math.max(0, firstVisible - overscanCount);
  const end = Math.min(count, Math.max(start, lastVisible + overscanCount));
  return { start, end };
}
