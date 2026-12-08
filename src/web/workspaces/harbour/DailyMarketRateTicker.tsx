import React, { useMemo } from 'react';
import { TrendingUp, ArrowUpRight, ArrowDownRight, Minus } from 'lucide-react';
import { Card, SpeciesGlyph } from '@web/ui/index.tsx';
import {
  formatInrFromPaise,
  formatKgFromGrams,
  type BootstrapData,
} from '@web/lib/api.ts';
import { computeDailySpeciesMarketRates } from '@web/lib/market-intelligence.ts';
import { extractManglishName } from '@web/lib/ui-formatters.ts';

export const DailyMarketRateTicker: React.FC<{
  readonly data: BootstrapData;
}> = ({ data }) => {
  const rates = useMemo(
    () =>
      computeDailySpeciesMarketRates({
        species: data.species,
        lots: data.lots,
        allocations: data.allocations,
      }),
    [data.species, data.lots, data.allocations]
  );

  const clearedSpeciesCount = rates.filter((r) => r.salesCount > 0).length;

  return (
    <Card
      title="Today's Harbour Catch Rates (Live Mandi Ticker)"
      subtitle="Volume-weighted cleared ₹/kg, daily high/low spread, and performance vs §19 statutory floor"
      actions={
        <span className="text-xs font-mono-code text-[var(--text-muted)] inline-flex items-center gap-1.5">
          <TrendingUp className="w-3.5 h-3.5 text-[var(--brand)]" />
          {clearedSpeciesCount} of {rates.length} species actively trading
        </span>
      }
    >
      <div
        data-testid="harbour-daily-market-rates"
        className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3"
      >
        {rates.slice(0, 8).map((row) => {
          const manglish = extractManglishName(row.nameMl, row.code);
          return (
            <div
              key={row.speciesId}
              className="rounded-[var(--radius-panel)] border border-[var(--border-hair)] bg-[var(--bg-surface)] shadow-[var(--shadow-subtle)] hover:shadow-[var(--shadow-card-hover)] hover:border-[var(--tint-border)] transition-all p-3.5 flex flex-col gap-2.5"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="w-9 h-9 rounded-[var(--radius-control)] bg-[var(--brand-soft)] border border-[var(--tint-soft-border)] inline-flex items-center justify-center shrink-0">
                    <SpeciesGlyph code={`${row.code} ${row.nameEn}`} size={20} />
                  </span>
                  <div className="min-w-0">
                    <div className="text-xs sm:text-sm font-bold text-[var(--text-primary)] tracking-[-0.01em] truncate">
                      {row.nameEn}
                    </div>
                    <div className="text-[11px] font-medium text-[var(--text-muted)] truncate">
                      {manglish || row.code}
                    </div>
                  </div>
                </div>
                <span
                  className={`px-1.5 py-0.5 rounded-[6px] text-[11px] font-bold tabular-nums inline-flex items-center gap-0.5 shrink-0 ${
                    row.trend === 'BELOW_FLOOR'
                      ? 'bg-[var(--warning-bg)] text-[var(--warning)]'
                      : row.trend === 'ABOVE_FLOOR'
                      ? 'bg-[var(--decor-aqua-soft)] text-[var(--decor-aqua)]'
                      : 'bg-[var(--bg-sunken)] text-[var(--text-muted)]'
                  }`}
                >
                  {row.trend === 'ABOVE_FLOOR' ? (
                    <ArrowUpRight className="w-3.5 h-3.5" />
                  ) : row.trend === 'BELOW_FLOOR' ? (
                    <ArrowDownRight className="w-3.5 h-3.5" />
                  ) : (
                    <Minus className="w-3 h-3" />
                  )}
                  {row.salesCount > 0
                    ? `${row.deltaVsFloorPct >= 0 ? '+' : ''}${row.deltaVsFloorPct}%`
                    : 'Floor'}
                </span>
              </div>

              <div className="flex items-baseline justify-between gap-2 pt-1.5 border-t border-[var(--border-hair)]">
                <div className="text-lg font-extrabold tabular-nums tracking-[-0.02em] text-[var(--text-primary)]">
                  {formatInrFromPaise(row.avgPricePaisePerKg)}
                  <span className="text-xs font-semibold text-[var(--text-muted)]">/kg</span>
                </div>
                <div className="text-[11px] font-medium tabular-nums text-[var(--text-secondary)]">
                  Floor {formatInrFromPaise(row.floorPricePaisePerKg)}
                </div>
              </div>

              <div className="text-[11px] tabular-nums text-[var(--text-muted)] flex items-center justify-between gap-2">
                <span className="truncate">
                  {row.salesCount > 0
                    ? `Range ${formatInrFromPaise(row.lowPricePaisePerKg)}–${formatInrFromPaise(row.highPricePaisePerKg)}`
                    : 'No hammers yet'}
                </span>
                <span className="shrink-0 font-semibold text-[var(--text-secondary)]">
                  {row.salesCount > 0
                    ? `${formatKgFromGrams(row.soldGrams)} sold`
                    : `${formatKgFromGrams(row.landedGrams)} landed`}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </Card>
  );
};
