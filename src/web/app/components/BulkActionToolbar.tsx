import React from 'react';
import { Archive, CheckCircle2, X } from 'lucide-react';

export interface BulkActionToolbarProps {
  selectedCount: number;
  totalCount: number;
  itemNounSingular: string;
  itemNounPlural: string;
  datasetLabel?: string | undefined;
  busy?: boolean | undefined;
  approveLabel?: string | undefined;
  archiveLabel?: string | undefined;
  onSelectAll?: (() => void) | undefined;
  onApproveSelected?: (() => void) | undefined;
  onArchiveSelected?: (() => void) | undefined;
  onClearSelection: () => void;
}

export const BulkActionToolbar: React.FC<BulkActionToolbarProps> = ({
  selectedCount,
  totalCount,
  itemNounSingular,
  itemNounPlural,
  datasetLabel,
  busy = false,
  approveLabel = 'Approve Selected',
  archiveLabel = 'Archive Selected',
  onSelectAll,
  onApproveSelected,
  onArchiveSelected,
  onClearSelection,
}) => {
  if (selectedCount <= 0) return null;

  const noun = selectedCount === 1 ? itemNounSingular : itemNounPlural;

  return (
    <div
      role="region"
      aria-label="Bulk actions toolbar"
      data-testid="bulk-action-toolbar"
      className="sticky top-[60px] sm:top-[68px] z-20 px-4 py-3 rounded-[var(--radius-card)] harbour-hero-gradient text-white flex flex-wrap items-center justify-between gap-2.5 animate-utr-row-in no-print"
    >
      <div className="flex flex-wrap items-center gap-2 sm:gap-3 min-w-0">
        <span
          data-testid="bulk-selection-count"
          className="h-6 min-w-6 px-2 rounded-[var(--radius-chip)] bg-white text-[var(--brand)] text-xs font-extrabold tabular-nums inline-flex items-center justify-center shrink-0"
        >
          {selectedCount}
        </span>
        <span className="text-xs sm:text-sm font-bold tracking-tight truncate">
          {selectedCount} {noun} selected
        </span>
        {datasetLabel && (
          <span className="hidden sm:inline text-[var(--hero-ink-soft)] text-xs font-semibold">
            · {datasetLabel}
          </span>
        )}
        {onSelectAll && selectedCount < totalCount && (
          <button
            type="button"
            disabled={busy}
            data-testid="bulk-action-select-all"
            onClick={onSelectAll}
            className="text-xs font-bold underline underline-offset-2 text-white/95 hover:text-white cursor-pointer disabled:opacity-50"
          >
            Select all {totalCount}
          </button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-3 shrink-0">
        {onApproveSelected && (
          <button
            type="button"
            disabled={busy}
            data-testid="bulk-action-approve"
            onClick={onApproveSelected}
            className="harbour-press h-8.5 px-3.5 rounded-[var(--radius-control)] bg-white text-[var(--brand)] hover:bg-[var(--tint-hover)] font-semibold text-xs inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed shadow-sm"
          >
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>{busy ? 'Processing…' : approveLabel}</span>
          </button>
        )}

        {onArchiveSelected && (
          <button
            type="button"
            disabled={busy}
            data-testid="bulk-action-archive"
            onClick={onArchiveSelected}
            className="harbour-press h-8.5 px-3.5 rounded-[var(--radius-control)] bg-white/12 hover:bg-white/22 text-white border border-white/25 font-semibold text-xs inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Archive className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>{archiveLabel}</span>
          </button>
        )}

        <button
          type="button"
          disabled={busy}
          data-testid="bulk-action-clear"
          onClick={onClearSelection}
          aria-label="Clear selection"
          title="Clear selection"
          className="harbour-press harbour-hit-target h-8 w-8 rounded-[var(--radius-control)] text-white/85 hover:text-white hover:bg-black/20 inline-flex items-center justify-center cursor-pointer disabled:opacity-50"
        >
          <X className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
};
