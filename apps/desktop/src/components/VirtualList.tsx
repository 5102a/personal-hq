import { useState, type ReactNode } from "react";
import { computeVirtualWindow } from "./virtualWindow";

export interface VirtualListProps<T> {
  readonly items: readonly T[];
  readonly rowHeight: number;
  readonly height: number;
  readonly overscan?: number;
  readonly testId: string;
  readonly getKey: (item: T, index: number) => string | number;
  readonly renderRow: (item: T, index: number) => ReactNode;
}

/**
 * Windowed list for large read-only sequences (logs/traces). Only the visible
 * window plus overscan is mounted; the full scroll height is represented by a
 * spacer so scrolling stays smooth without creating one DOM node per item.
 */
export function VirtualList<T>({
  items,
  rowHeight,
  height,
  overscan = 4,
  testId,
  getKey,
  renderRow,
}: VirtualListProps<T>) {
  const [scrollOffset, setScrollOffset] = useState(0);
  const range = computeVirtualWindow({
    itemCount: items.length,
    rowHeight,
    viewportHeight: height,
    scrollOffset,
    overscan,
  });
  const visible = items.slice(range.start, range.end);

  return (
    <div
      className="hq-vlist"
      style={{ height, overflowY: "auto" }}
      onScroll={(event) => setScrollOffset(event.currentTarget.scrollTop)}
      data-testid={testId}
      data-total-count={items.length}
      data-rendered-count={visible.length}
      data-window-start={range.start}
      data-window-end={range.end}
    >
      <div className="hq-vlist-inner" style={{ height: items.length * rowHeight }}>
        <div className="hq-vlist-window" style={{ top: range.start * rowHeight }}>
          {visible.map((item, offset) => {
            const index = range.start + offset;
            return (
              <div key={getKey(item, index)} style={{ height: rowHeight }} data-virtual-row="true">
                {renderRow(item, index)}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
