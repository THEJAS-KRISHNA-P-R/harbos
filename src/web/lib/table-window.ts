export interface VirtualWindowInput {
  totalRows: number;
  scrollTop: number;
  viewportHeight: number;
  rowHeight: number;
  overscan?: number;
  threshold?: number;
}

export interface VirtualWindowResult {
  virtualized: boolean;
  startIndex: number;
  endIndex: number;
  topSpacerPx: number;
  bottomSpacerPx: number;
  totalHeightPx: number;
}

export const DEFAULT_VIRTUAL_THRESHOLD = 60;
export const DEFAULT_VIRTUAL_ROW_HEIGHT = 48;
export const DEFAULT_VIRTUAL_OVERSCAN = 8;

/**
 * Pure row-windowing calculator for HarbourOS DataTable.
 * Keeps DOM node count O(visible) for large audit logs, ledgers, and sales tables
 * while leaving compact tables (<= threshold) unvirtualized with natural auto-height.
 */
export function computeVirtualWindow(input: VirtualWindowInput): VirtualWindowResult {
  const totalRows = Math.max(0, Math.floor(input.totalRows));
  const rowHeight = Math.max(24, Math.floor(input.rowHeight || DEFAULT_VIRTUAL_ROW_HEIGHT));
  const viewportHeight = Math.max(rowHeight, Math.floor(input.viewportHeight || 560));
  const overscan = Math.max(0, Math.floor(input.overscan ?? DEFAULT_VIRTUAL_OVERSCAN));
  const threshold = Math.max(1, Math.floor(input.threshold ?? DEFAULT_VIRTUAL_THRESHOLD));
  const totalHeightPx = totalRows * rowHeight;

  if (totalRows <= threshold) {
    return {
      virtualized: false,
      startIndex: 0,
      endIndex: totalRows,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      totalHeightPx,
    };
  }

  const maxScrollTop = Math.max(0, totalHeightPx - viewportHeight);
  const clampedScrollTop = Math.min(Math.max(0, input.scrollTop || 0), maxScrollTop);

  const visibleStart = Math.floor(clampedScrollTop / rowHeight);
  const visibleCount = Math.ceil(viewportHeight / rowHeight);

  const startIndex = Math.max(0, visibleStart - overscan);
  const endIndex = Math.min(totalRows, visibleStart + visibleCount + overscan);

  const topSpacerPx = startIndex * rowHeight;
  const bottomSpacerPx = Math.max(0, (totalRows - endIndex) * rowHeight);

  return {
    virtualized: true,
    startIndex,
    endIndex,
    topSpacerPx,
    bottomSpacerPx,
    totalHeightPx,
  };
}
