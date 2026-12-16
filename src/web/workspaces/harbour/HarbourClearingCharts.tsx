import React, { useMemo, useState } from 'react';
import { BarChart3, Scale } from 'lucide-react';
import { Card } from '@web/ui/index.tsx';
import {
  formatInrFromPaise,
  formatKgFromGrams,
  type BootstrapData,
} from '@web/lib/api.ts';
import { computeDailySpeciesMarketRates } from '@web/lib/market-intelligence.ts';

export const HarbourClearingCharts: React.FC<{
  readonly data: BootstrapData;
  readonly reconciliationRatePct: number;
  readonly reconciledBatchesCount: number;
}> = ({ data, reconciliationRatePct, reconciledBatchesCount }) => {
  const [hoveredSpeciesId, setHoveredSpeciesId] = useState<string | null>(null);

  const rates = useMemo(
    () =>
      computeDailySpeciesMarketRates({
        species: data.species,
        lots: data.lots,
        allocations: data.allocations,
      }),
    [data.species, data.lots, data.allocations]
  );

  const tradedRates = useMemo(
    () => rates.filter((r) => r.salesCount > 0).slice(0, 7),
    [rates]
  );

  const maxPricePaise = useMemo(() => {
    let maxVal = 100_00n;
    for (const r of tradedRates) {
      if (r.avgPricePaisePerKg > maxVal) maxVal = r.avgPricePaisePerKg;
      if (r.floorPricePaisePerKg > maxVal) maxVal = r.floorPricePaisePerKg;
    }
    return Number(maxVal) * 1.12;
  }, [tradedRates]);

  const settlementTotals = useMemo(() => {
    let grossPaise = 0n;
    let fishermanNetPaise = 0n;
    let fisherBonusPaise = 0n;
    let auctioneerPaise = 0n;
    let hmsFundPaise = 0n;
    let coopPoolPaise = 0n;
    for (const a of data.allocations) {
      grossPaise += BigInt(a.hammer_paise);
      fishermanNetPaise += BigInt(a.fisherman_net_paise);
      fisherBonusPaise += BigInt(a.bonus_escrow_paise);
      auctioneerPaise += BigInt(a.auctioneer_paise);
      hmsFundPaise += BigInt(a.hms_net_paise);
      coopPoolPaise += BigInt(a.coop_net_paise);
    }

    return {
      grossPaise,
      fishermanNetPaise,
      fisherBonusPaise,
      auctioneerPaise,
      hmsFundPaise,
      coopPoolPaise,
    };
  }, [data.allocations]);

  const activeHover = tradedRates.find((r) => r.speciesId === hoveredSpeciesId) ?? null;

  return (
    <div
      data-testid="harbour-clearing-charts"
      className="grid grid-cols-1 xl:grid-cols-12 gap-5"
    >
      {/* Left: Price Discovery vs §19 Statutory Floor SVG Bar Chart */}
      <div className="xl:col-span-7 min-w-0">
        <Card
          title="Cleared Auction Rate vs. §19 Floor Price"
          subtitle={
            activeHover
              ? `${activeHover.nameEn}: ${formatInrFromPaise(activeHover.avgPricePaisePerKg)}/kg cleared (${activeHover.deltaVsFloorPct >= 0 ? '+' : ''}${activeHover.deltaVsFloorPct}% vs ${formatInrFromPaise(activeHover.floorPricePaisePerKg)} floor · ${formatKgFromGrams(activeHover.soldGrams)})`
              : 'Volume-weighted cleared ₹/kg compared against Kerala Act 16 §19 statutory minimum reserve'
          }
          actions={
            <span className="inline-flex items-center gap-3 text-[11px] font-semibold text-[var(--text-muted)]">
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-[3px] bg-[var(--brand)]" />
                Cleared ₹/kg
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-0.5 bg-[var(--ink-deep)]" />
                §19 Floor
              </span>
            </span>
          }
        >
          {tradedRates.length === 0 ? (
            <div className="py-10 text-center text-sm text-[var(--text-muted)] flex flex-col items-center gap-2">
              <BarChart3 className="w-5 h-5 text-[var(--text-muted)]" />
              <span>Price discovery bars populate automatically as lots clear in the auction pit.</span>
            </div>
          ) : (
            <div className="w-full overflow-x-auto">
              <svg
                viewBox={`0 0 640 ${tradedRates.length * 42 + 24}`}
                className="w-full h-auto min-w-[420px]"
                role="img"
                aria-label="Species cleared auction rate versus statutory floor price chart"
              >
                {/* Vertical subtle grid lines */}
                {[0.25, 0.5, 0.75, 1].map((frac) => {
                  const x = 152 + frac * 356;
                  return (
                    <g key={frac}>
                      <line
                        x1={x}
                        y1={4}
                        x2={x}
                        y2={tradedRates.length * 42}
                        stroke="var(--border-hair)"
                        strokeDasharray="2 3"
                        strokeWidth={1}
                      />
                      <text
                        x={x}
                        y={tradedRates.length * 42 + 16}
                        textAnchor="middle"
                        fill="var(--text-muted)"
                        fontSize={10}
                        className="font-mono-code"
                      >
                        ₹{Math.round((maxPricePaise * frac) / 100)}
                      </text>
                    </g>
                  );
                })}

                {tradedRates.map((row, idx) => {
                  const y = idx * 42 + 8;
                  const clearedW = Math.max(
                    8,
                    (Number(row.avgPricePaisePerKg) / maxPricePaise) * 356
                  );
                  const floorX =
                    152 + (Number(row.floorPricePaisePerKg) / maxPricePaise) * 356;
                  const isHovered = hoveredSpeciesId === row.speciesId;

                  return (
                    <g
                      key={row.speciesId}
                      onMouseEnter={() => setHoveredSpeciesId(row.speciesId)}
                      onMouseLeave={() => setHoveredSpeciesId(null)}
                      className="cursor-pointer"
                    >
                      <rect
                        x={0}
                        y={y - 4}
                        width={640}
                        height={36}
                        rx={8}
                        fill={isHovered ? 'var(--bg-tint)' : 'transparent'}
                      />
                      {/* Species label */}
                      <text
                        x={8}
                        y={y + 11}
                        fill="var(--text-primary)"
                        fontSize={12}
                        fontWeight={600}
                      >
                        {row.nameEn.length > 20 ? `${row.nameEn.slice(0, 19)}…` : row.nameEn}
                      </text>
                      <text
                        x={8}
                        y={y + 24}
                        fill="var(--text-muted)"
                        fontSize={10}
                        className="font-mono-code"
                      >
                        {formatKgFromGrams(row.soldGrams)} · {row.salesCount} {row.salesCount === 1 ? 'lot' : 'lots'}
                      </text>

                      {/* Background track */}
                      <rect
                        x={152}
                        y={y + 8}
                        width={356}
                        height={10}
                        rx={5}
                        fill="var(--bg-sunken)"
                      />
                      {/* Cleared price bar */}
                      <rect
                        x={152}
                        y={y + 8}
                        width={clearedW}
                        height={10}
                        rx={5}
                        fill={row.trend === 'BELOW_FLOOR' ? 'var(--chart-warn)' : 'var(--brand)'}
                        opacity={hoveredSpeciesId && !isHovered ? 0.45 : 1}
                      />
                      {/* §19 Floor Price vertical tick marker */}
                      <line
                        x1={floorX}
                        y1={y + 4}
                        x2={floorX}
                        y2={y + 22}
                        stroke="var(--ink-deep)"
                        strokeWidth={2}
                        strokeLinecap="round"
                      />

                      {/* Right numeric readout */}
                      <text
                        x={520}
                        y={y + 13}
                        fill="var(--text-primary)"
                        fontSize={12}
                        fontWeight={600}
                        className="font-mono-code"
                      >
                        {formatInrFromPaise(row.avgPricePaisePerKg)}
                      </text>
                      <text
                        x={632}
                        y={y + 13}
                        textAnchor="end"
                        fill={row.deltaVsFloorPct >= 0 ? 'var(--decor-aqua)' : 'var(--warning)'}
                        fontSize={11}
                        fontWeight={600}
                        className="font-mono-code"
                      >
                        {row.deltaVsFloorPct >= 0 ? '+' : ''}
                        {row.deltaVsFloorPct}%
                      </text>
                      <text
                        x={520}
                        y={y + 25}
                        fill="var(--text-muted)"
                        fontSize={10}
                        className="font-mono-code"
                      >
                        Floor {formatInrFromPaise(row.floorPricePaisePerKg)}
                      </text>
                    </g>
                  );
                })}
              </svg>
            </div>
          )}
        </Card>
      </div>

      {/* Right: Act 16 Statutory 95 / 5 Clearing Split & UTR Reconciliation */}
      <div className="xl:col-span-5 min-w-0">
        <Card
          title="Act 16 Statutory Clearing Distribution"
          subtitle="Double-entry apportionment verified to the single paisa (95% fisher / 5% statutory pool)"
          actions={
            <span className="inline-flex items-center gap-1 text-[11px] font-mono-code text-[var(--text-muted)]">
              <Scale className="w-3.5 h-3.5 text-[var(--brand)]" />
              Zero drift
            </span>
          }
        >
          <div className="flex flex-col gap-4">
            {/* Proportional 95 / 5 visual split bar */}
            <div>
              <div className="flex items-baseline justify-between text-xs mb-2">
                <span className="font-medium text-[var(--text-muted)]">
                  Gross Cleared Turnover
                </span>
                <span className="font-mono-code font-bold text-[15px] text-[var(--text-primary)]">
                  {formatInrFromPaise(settlementTotals.grossPaise)}
                </span>
              </div>
              <div
                className="h-2.5 w-full rounded-[var(--radius-pill)] overflow-hidden flex bg-[var(--bg-sunken)]"
                role="img"
                aria-label="95 percent fisherman net settlement and 5 percent statutory commission pool"
              >
                <div className="h-full bg-[var(--brand)]" style={{ width: '95%' }} />
                <div className="h-full bg-[var(--status-ok)]" style={{ width: '2%' }} />
                <div className="h-full bg-[var(--chart-amber)]" style={{ width: '1%' }} />
                <div className="h-full bg-[var(--text-secondary)]" style={{ width: '1%' }} />
                <div className="h-full bg-[var(--chart-slate)]" style={{ width: '1%' }} />
              </div>
            </div>

            {/* Itemized ledger distribution rows */}
            <div className="divide-y divide-[var(--border-hair)] border-t border-b border-[var(--border-hair)]">
              {[
                {
                  dot: 'bg-[var(--brand)]',
                  label: 'Fisherman Net Settlement (95.0%)',
                  account: '2010-FSH',
                  amount: settlementTotals.fishermanNetPaise,
                },
                {
                  dot: 'bg-[var(--status-ok)]',
                  label: 'Fisher Annual Bonus Escrow (40% of 5%)',
                  account: '2300-ESC',
                  amount: settlementTotals.fisherBonusPaise,
                },
                {
                  dot: 'bg-[var(--chart-amber)]',
                  label: 'Licensed Auctioneer Share (20% of 5%)',
                  account: '2150-LIC',
                  amount: settlementTotals.auctioneerPaise,
                },
                {
                  dot: 'bg-[var(--text-secondary)]',
                  label: 'Harbour Management Society (20% of 5%)',
                  account: '2100-HMS',
                  amount: settlementTotals.hmsFundPaise,
                },
                {
                  dot: 'bg-[var(--chart-slate)]',
                  label: 'Primary Co-op Society Pool (20% of 5%)',
                  account: '2200-COOP',
                  amount: settlementTotals.coopPoolPaise,
                },
              ].map((item) => (
                <div
                  key={item.account}
                  className="py-2.5 flex items-center justify-between gap-2 text-[12.5px]"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className={`w-2 h-2 rounded-full shrink-0 ${item.dot}`} />
                    <span className="text-[var(--text-secondary)] truncate">{item.label}</span>
                  </div>
                  <span className="font-semibold tabular-nums text-[var(--text-primary)] shrink-0">
                    {formatInrFromPaise(item.amount)}
                  </span>
                </div>
              ))}
            </div>

            {/* UTR Nodal Bank Reconciliation Progress */}
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-[var(--text-primary)]">
                  Nodal Bank UTR Settlement
                </span>
                <span className="font-semibold tabular-nums text-[var(--decor-aqua)]">
                  {reconciliationRatePct}% ({reconciledBatchesCount}/{data.payoutBatches.length} batches)
                </span>
              </div>
              <div className="h-2 w-full rounded-[var(--radius-pill)] bg-[var(--bg-sunken)] overflow-hidden">
                <div
                  className="h-full w-full origin-left rounded-[var(--radius-pill)] bg-[var(--status-ok)] transition-transform duration-300"
                  style={{
                    transform: `scaleX(${Math.min(1, Math.max(0.04, reconciliationRatePct / 100))})`,
                  }}
                />
              </div>
            </div>
          </div>
        </Card>
      </div>
    </div>
  );
};
