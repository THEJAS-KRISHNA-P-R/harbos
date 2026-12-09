import React, { useMemo } from 'react';
import { TrendingUp, ArrowUpRight, ArrowDownRight, Minus } from 'lucide-react';
import { SpeciesGlyph } from '@web/ui/index.tsx';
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
    <section
      aria-label="Today's Harbour Catch Rates"
      className="bg-[var(--bg-surface)] border border-[var(--border-hair)] rounded-[var(--radius-card)] shadow-[var(--shadow-card)] overflow-hidden"
    >
      <header className="px-5 py-3.5 border-b border-[var(--border-hair)] flex flex-wrap items-start sm:items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-[14px] leading-5 font-semibold text-[var(--text-primary)] tracking-[-0.015em]">
            Today&apos;s Harbour Catch Rates
          </h3>
          <p className="text-[12px] text-[var(--text-muted)] mt-0.5 leading-snug">
            Volume-weighted cleared ₹/kg, daily spread, and performance vs §19 statutory floor
          </p>
        </div>
        <span className="text-[12px] font-medium text-[var(--text-muted)] inline-flex items-center gap-1.5 shrink-0">
          <TrendingUp className="w-3.5 h-3.5 text-[var(--brand)]" />
          {clearedSpeciesCount} of {rates.length} species trading
        </span>
      </header>

      <div
        data-testid="harbour-daily-market-rates"
        className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 -mr-px -mb-px"
      >
        {rates.slice(0, 8).map((row) => {
          const manglish = extractManglishName(row.nameMl, row.code);
          return (
            <div
              key={row.speciesId}
              className="px-5 py-4 border-b border-r border-[var(--border-hair)] flex flex-col gap-2.5 min-w-0"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="w-8 h-8 rounded-[var(--radius-control)] bg-[var(--bg-tint)] inline-flex items-center justify-center shrink-0">
                    <SpeciesGlyph code={`${row.code} ${row.nameEn}`} size={18} />
                  </span>
                  <div className="min-w-0">
                    <div className="text-[13px] font-semibold text-[var(--text-primary)] tracking-[-0.01em] truncate">
                      {row.nameEn}
                    </div>
                    <div className="text-[11.5px] text-[var(--text-muted)] truncate">
                      {manglish || row.code}
                    </div>
                  </div>
                </div>
                <span
                  className={`text-[11.5px] font-semibold tabular-nums inline-flex items-center gap-0.5 shrink-0 ${
                    row.trend === 'BELOW_FLOOR'
                      ? 'text-[var(--warning)]'
                      : row.trend === 'ABOVE_FLOOR'
                      ? 'text-[var(--decor-aqua)]'
                      : 'text-[var(--text-muted)]'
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

              <div className="flex items-baseline justify-between gap-2">
                <div className="text-[18px] font-bold tabular-nums tracking-[-0.02em] text-[var(--text-primary)]">
                  {formatInrFromPaise(row.avgPricePaisePerKg)}
                  <span className="text-[11.5px] font-medium text-[var(--text-muted)]">/kg</span>
                </div>
                <div className="text-[11.5px] tabular-nums text-[var(--text-muted)]">
                  Floor {formatInrFromPaise(row.floorPricePaisePerKg)}
                </div>
              </div>

              <div className="text-[11.5px] tabular-nums text-[var(--text-muted)] flex items-center justify-between gap-2">
                <span className="truncate">
                  {row.salesCount > 0
                    ? `${formatInrFromPaise(row.lowPricePaisePerKg)}–${formatInrFromPaise(row.highPricePaisePerKg)}`
                    : 'No hammers yet'}
                </span>
                <span className="shrink-0 font-medium text-[var(--text-secondary)]">
                  {row.salesCount > 0
                    ? `${formatKgFromGrams(row.soldGrams)} sold`
                    : `${formatKgFromGrams(row.landedGrams)} landed`}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
};
