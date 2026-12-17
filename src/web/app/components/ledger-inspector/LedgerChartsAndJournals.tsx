import React, { useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { Badge } from '@web/ui/index.tsx';
import {
  formatInrFromPaise,
  type BootstrapData,
  type LedgerCsvExportScope,
} from '@web/lib/api.ts';
import type { GoldenVectorRow } from '@web/app/components/LedgerInspectorDrawer.tsx';

export interface LedgerChartsAndJournalsProps {
  bootstrap: BootstrapData;
  goldenVectorRows: ReadonlyArray<GoldenVectorRow>;
  expandedJournalId: string | null;
  onToggleJournal: (journalId: string) => void;
  onOpenCsvImport: (triggerFileDialog?: boolean) => void;
  onDownloadCsv: (scope: LedgerCsvExportScope) => void;
}

export const LedgerChartsAndJournals: React.FC<LedgerChartsAndJournalsProps> = ({
  bootstrap,
  goldenVectorRows,
  expandedJournalId,
  onToggleJournal,
}) => {
  const [hoveredJournalId, setHoveredJournalId] = useState<string | null>(null);

  const chartBars = bootstrap.journals.map((j) => ({
    journalCode: j.journal_id.replace('JRN-ALLOC-', ''),
    fullJournalId: j.journal_id,
    description: j.description,
    amountRupees: Number(BigInt(j.total_amount_paise)) / 100,
    formattedInr: formatInrFromPaise(j.total_amount_paise),
  }));
  const maxRupees = Math.max(1000, ...chartBars.map((b) => b.amountRupees));
  const hoveredBar = chartBars.find((b) => b.fullJournalId === hoveredJournalId) ?? null;

  return (
    <div className="flex flex-col gap-5">
      {/* Pure SVG Volume Distribution Bar Chart */}
      <section className="flex flex-col gap-2">
        <div className="flex items-baseline justify-between gap-2 flex-wrap">
          <div>
            <h4 className="text-sm font-semibold text-[var(--text-primary)]">
              Journal Volume Distribution
            </h4>
            <p className="text-xs text-[var(--text-muted)]">
              Settlement value per double-entry journal (₹)
            </p>
          </div>
          {hoveredBar && (
            <span className="text-[11px] font-semibold tabular-nums text-[var(--brand)] bg-[var(--bg-tint)] border border-[var(--tint-border)] px-2.5 py-0.5 rounded-[var(--radius-chip)]">
              {hoveredBar.journalCode} · {hoveredBar.formattedInr}
            </span>
          )}
        </div>
        <div className="w-full p-3.5 rounded-[var(--radius-panel)] bg-[var(--bg-sunken)]/70 border border-[var(--border-hair)]">
          {chartBars.length === 0 ? (
            <div className="h-36 flex items-center justify-center text-xs text-[var(--text-muted)]">
              No posted journals yet.
            </div>
          ) : (
            <div className="flex items-end gap-2.5 h-40 pt-4">
              {chartBars.map((bar) => {
                const pct = Math.max(8, Math.round((bar.amountRupees / maxRupees) * 100));
                const active = hoveredJournalId === bar.fullJournalId || expandedJournalId === bar.fullJournalId;
                return (
                  <button
                    key={bar.fullJournalId}
                    type="button"
                    onMouseEnter={() => setHoveredJournalId(bar.fullJournalId)}
                    onMouseLeave={() => setHoveredJournalId(null)}
                    onClick={() => onToggleJournal(bar.fullJournalId)}
                    title={`${bar.fullJournalId}: ${bar.formattedInr}`}
                    className="flex-1 min-w-0 h-full flex flex-col justify-end items-center gap-1.5 group cursor-pointer rounded-[var(--radius-control)]"
                  >
                    <span className="text-[10px] font-mono-code font-semibold tabular-nums text-[var(--text-secondary)] truncate max-w-full">
                      ₹{(bar.amountRupees / 1000).toFixed(0)}k
                    </span>
                    <div className="w-full flex-1 flex items-end justify-center">
                      <div
                        style={{ height: `${pct}%` }}
                        className={`w-full max-w-[44px] rounded-t-[var(--radius-chip)] transition-colors ${
                          active
                            ? 'bg-[var(--status-ok)]'
                            : 'bg-[var(--brand)] group-hover:bg-[var(--brand-hover)]'
                        }`}
                      />
                    </div>
                    <span className="text-[10px] font-mono-code text-[var(--text-muted)] truncate max-w-full">
                      {bar.journalCode}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* Recent Double-Entry Journals with Interactive T-Account Entry Drilldown */}
      <section className="flex flex-col gap-2">
        <div className="flex items-baseline justify-between gap-2">
          <div>
            <h4 className="text-sm font-semibold text-[var(--text-primary)]">
              Double-Entry Journals
            </h4>
            <p className="text-xs text-[var(--text-muted)]">
              Select a journal to inspect balanced debit and credit lines
            </p>
          </div>
          <span className="text-[11px] font-semibold tabular-nums text-[var(--text-muted)]">
            {bootstrap.journals.length} total
          </span>
        </div>

        <div className="rounded-[var(--radius-card)] bg-[var(--bg-surface)] border border-[var(--border-hair)] divide-y divide-[var(--border-hair)] overflow-hidden">
          {bootstrap.journals.map((j) => {
            const isExpanded = expandedJournalId === j.journal_id;
            const jEntries = bootstrap.entries.filter(
              (e) => e.journal_id === j.journal_id
            );
            return (
              <div key={j.journal_id}>
                <button
                  type="button"
                  onClick={() => onToggleJournal(j.journal_id)}
                  className={`w-full px-4 py-3 text-left text-xs flex items-center justify-between gap-3 hover:bg-[var(--bg-tint)] cursor-pointer transition-colors ${
                    isExpanded ? 'bg-[var(--bg-tint)]/70' : ''
                  }`}
                >
                  <div className="min-w-0">
                    <div className="font-semibold text-[var(--text-primary)] tabular-nums flex items-center gap-2">
                      <span className="truncate">{j.journal_id}</span>
                      <span className="text-[11px] font-medium text-[var(--text-muted)] shrink-0">
                        · {jEntries.length} lines
                      </span>
                    </div>
                    <div className="text-[11px] text-[var(--text-secondary)] truncate mt-0.5">
                      {j.description}
                    </div>
                  </div>
                  <div className="flex items-center gap-2.5 shrink-0">
                    <span className="text-[13px] font-bold text-[var(--text-primary)] tabular-nums whitespace-nowrap">
                      {formatInrFromPaise(j.total_amount_paise)}
                    </span>
                    {isExpanded ? (
                      <ChevronUp className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                    )}
                  </div>
                </button>

                {isExpanded && (
                  <div className="px-4 py-3 bg-[var(--bg-sunken)]/70 border-t border-[var(--border-hair)] flex flex-col gap-2 animate-utr-row-in">
                    <div className="text-[11px] font-semibold text-[var(--text-secondary)]">
                      T-Account Lines (Debits = Credits)
                    </div>
                    <div className="rounded-[var(--radius-control)] bg-[var(--bg-surface)] border border-[var(--border-hair)] divide-y divide-[var(--border-hair)] overflow-hidden">
                      {jEntries.map((ent) => (
                        <div
                          key={ent.entry_seq}
                          className="px-3 py-2 text-[11px] flex items-center justify-between gap-3 tabular-nums"
                        >
                          <div className="min-w-0">
                            <div className="font-semibold text-[var(--text-primary)] truncate">
                              #{ent.entry_seq} · {ent.account_id}
                            </div>
                            <div className="text-[10px] text-[var(--text-muted)] truncate">
                              {ent.row_hash.slice(0, 20)}…
                            </div>
                          </div>
                          <div className="flex items-center gap-2.5 shrink-0">
                            <Badge
                              tone={ent.direction === 'D' ? 'info' : 'ok'}
                              label={ent.direction === 'D' ? 'DEBIT' : 'CREDIT'}
                            />
                            <span className="font-bold text-[var(--text-primary)] min-w-[84px] text-right whitespace-nowrap">
                              {formatInrFromPaise(ent.amount_paise)}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* Reference Settlement Vectors */}
      <section className="flex flex-col gap-2">
        <div>
          <h4 className="text-sm font-semibold text-[var(--text-primary)]">
            Reference Settlement Vectors
          </h4>
          <p className="text-xs text-[var(--text-muted)]">
            Statutory split benchmarks for a ₹1,00,000 sale
          </p>
        </div>
        <div className="rounded-[var(--radius-card)] bg-[var(--bg-surface)] border border-[var(--border-hair)] divide-y divide-[var(--border-hair)] overflow-hidden">
          {goldenVectorRows.map((gv) => (
            <div key={gv.mode} className="px-4 py-3 text-xs flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-[var(--text-primary)]">{gv.mode}</span>
                <span className="font-bold text-[var(--brand)] tabular-nums whitespace-nowrap">
                  {gv.payable}
                </span>
              </div>
              <dl className="grid grid-cols-2 sm:grid-cols-3 gap-x-3 gap-y-1.5 text-[11px] tabular-nums">
                <div>
                  <dt className="text-[var(--text-muted)]">Fisherman</dt>
                  <dd className="font-medium text-[var(--text-primary)]">{gv.fisherman}</dd>
                </div>
                <div>
                  <dt className="text-[var(--text-muted)]">Bonus Escrow</dt>
                  <dd className="font-medium text-[var(--text-primary)]">{gv.bonus}</dd>
                </div>
                <div>
                  <dt className="text-[var(--text-muted)]">Auctioneer</dt>
                  <dd className="font-medium text-[var(--text-primary)]">{gv.auctioneer}</dd>
                </div>
                <div>
                  <dt className="text-[var(--text-muted)]">HMS</dt>
                  <dd className="font-medium text-[var(--text-primary)]">{gv.hms}</dd>
                </div>
                <div>
                  <dt className="text-[var(--text-muted)]">Co-op</dt>
                  <dd className="font-medium text-[var(--text-primary)]">{gv.coop}</dd>
                </div>
                <div>
                  <dt className="text-[var(--text-muted)]">Platform (HOS)</dt>
                  <dd className="font-medium text-[var(--text-primary)]">{gv.hos}</dd>
                </div>
              </dl>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
};
