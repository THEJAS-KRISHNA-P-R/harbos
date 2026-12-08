import React, { useMemo, useState } from 'react';
import { ChevronDown, ChevronUp, Search } from 'lucide-react';
import { Badge, Button, SkeletonList } from '@web/ui/index.tsx';
import {
  countUtrImportHistoryByFilter,
  filterAuditLogsByActionOrTarget,
  type AuditLogRow,
  type UtrImportHistoryEntry,
  type UtrImportHistoryFilter,
} from '@web/lib/api.ts';

function formatUtcTimestampCompact(iso: string): string {
  const cleaned = iso.replace('T', ' ').replace('Z', '');
  return cleaned.length >= 19 ? cleaned.slice(0, 19) : cleaned;
}

export interface SqlLruCacheBadgeInfo {
  cacheStatus: 'HIT' | 'MISS' | 'BYPASS';
  hits: number;
  misses: number;
  hitRatioPct: number;
  cachedAtIso: string;
}

export interface UtrBulkHistoryTableProps {
  auditLogs?: ReadonlyArray<AuditLogRow>;
  importHistoryEntries: ReadonlyArray<UtrImportHistoryEntry>;
  filteredHistoryEntries: ReadonlyArray<UtrImportHistoryEntry>;
  totalHistoricalBatchesReconciled: number;
  historyFilter: UtrImportHistoryFilter;
  onFilterChange: (filter: UtrImportHistoryFilter) => void;
  expandedHistoryId: string | null;
  onToggleExpand: (importId: string) => void;
  lruCacheInfo?: SqlLruCacheBadgeInfo | null;
  loading?: boolean;
}

export const UtrBulkHistoryTable: React.FC<UtrBulkHistoryTableProps> = ({
  auditLogs = [],
  importHistoryEntries,
  filteredHistoryEntries,
  totalHistoricalBatchesReconciled,
  historyFilter,
  onFilterChange,
  expandedHistoryId,
  onToggleExpand,
  lruCacheInfo = null,
  loading = false,
}) => {
  const [auditFilterText, setAuditFilterText] = useState('');
  const counts = countUtrImportHistoryByFilter(importHistoryEntries);

  const filteredAuditLogs = useMemo(
    () => filterAuditLogsByActionOrTarget(auditLogs, auditFilterText),
    [auditLogs, auditFilterText]
  );

  const filterTabs: ReadonlyArray<{
    id: UtrImportHistoryFilter;
    label: string;
  }> = [
    { id: 'ALL', label: `All (${counts.all})` },
    { id: 'SUCCESSFULLY_MAPPED', label: `Mapped (${counts.successfullyMapped})` },
    { id: 'INVALID', label: `Invalid (${counts.invalid})` },
  ];

  return (
    <div className="flex flex-col gap-5">
      {/* CSV Import Runs */}
      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="text-sm font-semibold text-[var(--text-primary)]">
              CSV Import History
            </h4>
            <p className="text-xs text-[var(--text-muted)] tabular-nums">
              {totalHistoricalBatchesReconciled} reconciled batches across {importHistoryEntries.length} runs
            </p>
          </div>

          <div
            role="group"
            aria-label="Filter CSV Import History"
            className="inline-flex items-center p-1 rounded-[var(--radius-control)] bg-[var(--bg-tint)] border border-[var(--border-hair)] gap-0.5"
          >
            {filterTabs.map((tab) => {
              const active =
                historyFilter === tab.id ||
                (tab.id === 'SUCCESSFULLY_MAPPED' && historyFilter === 'RECONCILED') ||
                (tab.id === 'INVALID' && historyFilter === 'ISSUES');
              return (
                <button
                  key={tab.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onFilterChange(tab.id)}
                  className={`px-2.5 py-1.5 rounded-[var(--radius-chip)] text-[11px] font-semibold whitespace-nowrap shrink-0 leading-none cursor-pointer transition-colors ${
                    active
                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
        </div>

        {historyFilter === 'ALL' && lruCacheInfo && (
          <div data-testid="all-imports-lru-cache-badge" className="sr-only">
            SQL LRU {lruCacheInfo.cacheStatus} · {lruCacheInfo.hits} HITS
          </div>
        )}

        {loading && filteredHistoryEntries.length === 0 ? (
          <SkeletonList
            items={3}
            variant="compact"
            surface="sunken"
            testId="utr-history-skeleton"
            label="Loading reconciliation history…"
          />
        ) : filteredHistoryEntries.length === 0 ? (
          <div className="p-4 rounded-[var(--radius-card)] bg-[var(--bg-sunken)] border border-[var(--border-hair)] text-xs text-[var(--text-secondary)] flex items-center justify-between gap-2">
            <span>No CSV import runs match the selected filter.</span>
            <Button variant="secondary" size="sm" onClick={() => onFilterChange('ALL')}>
              Show All
            </Button>
          </div>
        ) : (
          <div className="rounded-[var(--radius-card)] bg-[var(--bg-surface)] border border-[var(--border-hair)] divide-y divide-[var(--border-hair)] overflow-hidden">
            {filteredHistoryEntries.map((entry) => {
              const isExpanded = expandedHistoryId === entry.importId;
              return (
                <div key={entry.importId} className="animate-utr-row-in">
                  <button
                    type="button"
                    aria-expanded={isExpanded}
                    aria-label={`${isExpanded ? 'Hide details' : 'View details'} for ${entry.sourceLabel}`}
                    onClick={() => onToggleExpand(entry.importId)}
                    className={`w-full px-4 py-3 text-left flex flex-col gap-1.5 hover:bg-[var(--bg-tint)] transition-colors cursor-pointer ${
                      isExpanded ? 'bg-[var(--bg-tint)]/70' : ''
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className="text-xs font-semibold text-[var(--text-primary)] truncate"
                        title={entry.sourceLabel}
                      >
                        {entry.sourceLabel}
                      </span>
                      <div className="flex items-center gap-2 shrink-0">
                        <Badge
                          tone={
                            entry.status === 'RECONCILED'
                              ? 'ok'
                              : entry.status === 'PARTIAL_RECONCILED'
                                ? 'info'
                                : entry.status === 'VALIDATION_WARN'
                                  ? 'warn'
                                  : 'danger'
                          }
                          label={
                            entry.status === 'PARTIAL_RECONCILED'
                              ? 'PARTIAL'
                              : entry.status === 'VALIDATION_WARN'
                                ? 'INVALID_UTR'
                                : entry.status
                          }
                        />
                        {isExpanded ? (
                          <ChevronUp className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                        ) : (
                          <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-[11px] tabular-nums text-[var(--text-muted)]">
                      <span>
                        {formatUtcTimestampCompact(entry.timestampIso)} · {entry.actorName}
                      </span>
                      <span className="font-semibold text-[var(--text-secondary)] whitespace-nowrap">
                        {entry.batchesReconciledCount} / {entry.totalRowsParsed}{' '}
                        {entry.totalRowsParsed === 1 ? 'batch' : 'batches'}
                      </span>
                    </div>
                  </button>

                  {isExpanded && (
                    <div
                      role="region"
                      aria-label={`UTR Breakdown for ${entry.sourceLabel}`}
                      className="px-4 py-3 bg-[var(--bg-sunken)]/70 border-t border-[var(--border-hair)] flex flex-col gap-3 animate-utr-row-in text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
                        <span className="tabular-nums">Audit ID: {entry.importId}</span>
                        <div className="flex items-center gap-2 tabular-nums">
                          <span className="font-semibold text-[var(--brand)]">
                            {entry.mappedItems.length} mapped
                          </span>
                          <span aria-hidden="true">·</span>
                          <span
                            className={
                              entry.invalidItems.length > 0
                                ? 'font-semibold text-[var(--warning)]'
                                : 'text-[var(--text-muted)]'
                            }
                          >
                            {entry.invalidItems.length} invalid
                          </span>
                        </div>
                      </div>

                      {entry.mappedItems.length > 0 && (
                        <div className="rounded-[var(--radius-control)] bg-[var(--bg-surface)] border border-[var(--border-hair)] divide-y divide-[var(--border-hair)] overflow-hidden">
                          {entry.mappedItems.map((item, idx) => (
                            <div
                              key={`mapped-${entry.importId}-${item.batchCode}-${idx}`}
                              className="px-3 py-2 flex items-center justify-between gap-2"
                            >
                              <div className="min-w-0">
                                <div className="font-semibold text-[var(--text-primary)] tabular-nums truncate">
                                  {item.batchCode}
                                </div>
                                <div className="text-[11px] text-[var(--text-muted)] tabular-nums truncate">
                                  UTR {item.bankUtr}
                                </div>
                              </div>
                              <Badge tone="ok" label={item.status} />
                            </div>
                          ))}
                        </div>
                      )}

                      {entry.invalidItems.length > 0 && (
                        <div className="rounded-[var(--radius-control)] bg-[var(--warning-bg)]/70 border border-[var(--warning)]/30 divide-y divide-[var(--warning)]/20 overflow-hidden">
                          {entry.invalidItems.map((item, idx) => (
                            <div
                              key={`invalid-${entry.importId}-${item.batchCode}-${idx}`}
                              className="px-3 py-2 flex items-center justify-between gap-2"
                            >
                              <div className="min-w-0">
                                <div className="font-semibold text-[var(--text-primary)] tabular-nums truncate">
                                  {item.batchCode} · {item.bankUtr}
                                </div>
                                <div className="text-[11px] text-[var(--warning)] truncate">
                                  {item.reason}
                                </div>
                              </div>
                              <Badge
                                tone={item.status === 'UNMATCHED_BATCH' ? 'danger' : 'warn'}
                                label={item.status}
                              />
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Audit Log Search */}
      <section className="pt-4 border-t border-[var(--border-hair)] flex flex-col gap-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h4 className="text-sm font-semibold text-[var(--text-primary)]">
              Audit Log Search
            </h4>
            <p className="text-xs text-[var(--text-muted)] tabular-nums">
              Showing {filteredAuditLogs.length} of {auditLogs.length} statutory entries
            </p>
          </div>
          {auditFilterText.trim() && (
            <Button variant="ghost" size="sm" onClick={() => setAuditFilterText('')}>
              Clear
            </Button>
          )}
        </div>

        <div className="relative">
          <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={auditFilterText}
            onChange={(e) => setAuditFilterText(e.target.value)}
            aria-label="Filter audit logs by action_code or target_id"
            placeholder="Filter by action code or target ID (e.g. PAYOUT_BATCH, LOT-2026)…"
            className="w-full h-9 pl-8 pr-3 rounded-[var(--radius-control)] bg-[var(--bg-surface)] border border-[var(--border-strong)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--brand)]"
          />
        </div>

        <div className="rounded-[var(--radius-card)] bg-[var(--bg-surface)] border border-[var(--border-hair)] divide-y divide-[var(--border-hair)] max-h-60 overflow-y-auto">
          {filteredAuditLogs.length === 0 ? (
            <div className="p-3.5 text-xs text-[var(--text-secondary)]">
              No audit log entries match &ldquo;{auditFilterText}&rdquo;.
            </div>
          ) : (
            filteredAuditLogs.slice(0, 10).map((log) => (
              <div
                key={log.audit_id}
                className="px-4 py-2.5 flex items-center justify-between gap-3 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <div className="font-semibold text-[var(--text-primary)] truncate">
                    {log.action_code}
                  </div>
                  <div className="text-[11px] text-[var(--text-muted)] tabular-nums truncate mt-0.5">
                    {log.target_id} ({log.target_type}) · {formatUtcTimestampCompact(log.created_at)}
                  </div>
                </div>
                <Badge tone="info" label={log.actor_role} />
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
};
