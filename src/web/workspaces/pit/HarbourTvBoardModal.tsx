import React, { useEffect, useMemo, useState } from 'react';
import { Monitor, Radio, X, Timer, Gavel, TrendingUp } from 'lucide-react';
import {
  formatInrFromPaise,
  formatKgFromGrams,
  type BootstrapData,
} from '@web/lib/api.ts';
import type { LiveAuctionFloorView } from '@web/lib/useAuctionFloor.ts';
import {
  computeDailySpeciesMarketRates,
  computeDutchClockCurrentPricePaise,
} from '@web/lib/market-intelligence.ts';
import { extractManglishName } from '@web/lib/ui-formatters.ts';
import { SpeciesGlyph, humanizeCode } from '@web/ui/index.tsx';

export interface HarbourTvBoardModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly data: BootstrapData;
  readonly floor: LiveAuctionFloorView | null;
  readonly fallbackLotId?: string | null;
}

export const HarbourTvBoardModal: React.FC<HarbourTvBoardModalProps> = ({
  open,
  onClose,
  data,
  floor,
  fallbackLotId,
}) => {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!open) return;
    const interval = setInterval(() => setNowMs(Date.now()), 500);
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      clearInterval(interval);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose]);

  const marketRates = useMemo(
    () =>
      computeDailySpeciesMarketRates({
        species: data.species,
        lots: data.lots,
        allocations: data.allocations,
      }),
    [data.species, data.lots, data.allocations]
  );

  if (!open) return null;

  const activeLotId = floor?.activeLotId ?? fallbackLotId ?? data.lots[0]?.lot_id ?? null;
  const activeLot = data.lots.find((l) => l.lot_id === activeLotId) ?? data.lots[0];
  const activeSpecies = data.species.find((s) => s.species_id === activeLot?.species_id);
  const activeVessel = data.vessels.find((v) => v.vessel_id === activeLot?.vessel_id);
  const activeBids = (floor?.bids ?? []).filter((b) => b.lotId === activeLot?.lot_id);
  const highestBid = activeBids[0] ?? null;

  const floorPaise = BigInt(activeSpecies?.floor_price_paise_per_kg ?? '0');
  const isDutchActive =
    floor?.auctionMode === 'DUTCH_CLOCK' &&
    Boolean(floor.dutchStartPricePaise && floor.dutchStartedAtIso);

  const dutchTick = isDutchActive
    ? computeDutchClockCurrentPricePaise({
        startPricePaise: BigInt(floor!.dutchStartPricePaise!),
        stepPaise: BigInt(floor!.dutchStepPaise ?? '1000'),
        floorPricePaise: floorPaise,
        intervalSec: floor!.dutchIntervalSec,
        startedAtMs: Date.parse(floor!.dutchStartedAtIso!),
        nowMs,
      })
    : null;

  const displayRatePaise = dutchTick
    ? dutchTick.currentPricePaise
    : highestBid
    ? BigInt(highestBid.pricePerKgPaise)
    : floorPaise;

  const displayRateLabel = dutchTick
    ? dutchTick.atFloor
      ? 'DUTCH CLOCK AT STATUTORY FLOOR'
      : `LIVE DUTCH CLOCK · DROPS EVERY ${floor?.dutchIntervalSec ?? 3}s`
    : highestBid
    ? `HIGHEST LIVE FLOOR BID · PADDLE #${highestBid.paddleNo}`
    : 'STATUTORY FLOOR RATE · OPEN FOR BIDS';

  const recentSales = data.allocations.slice(0, 5);
  const clockStr = new Date(nowMs).toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Harbour Public LED Auction Display Board"
      data-testid="harbour-tv-board-modal"
      className="fixed inset-0 z-50 bg-[var(--navy-950)] text-[var(--brand-fg)] flex flex-col overflow-y-auto"
    >
      {/* Top Broadcast Header */}
      <header className="px-6 py-4 bg-[var(--navy-900)] border-b border-[var(--navy-700)] flex flex-wrap items-center justify-between gap-4 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <span className="w-10 h-10 rounded-[var(--radius-control)] bg-[var(--navy-800)] border border-[var(--navy-600)] inline-flex items-center justify-center shrink-0">
            <Monitor className="w-5 h-5 text-[var(--brand-fg)]" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-2.5 flex-wrap">
              <h2 className="text-lg sm:text-xl font-bold tracking-tight truncate">
                {data.tenant?.name_en ?? 'Munambam Harbour'} · Live Auction Floor Board
              </h2>
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[var(--navy-100)] bg-[var(--navy-800)] border border-[var(--navy-600)] px-2.5 py-0.5 rounded-[var(--radius-control)]">
                <Radio className="w-3.5 h-3.5 text-[var(--amber-500)]" aria-hidden="true" />
                {floor?.activeLotId ? 'On Air' : 'Standby'}
              </span>
            </div>
            <p className="text-xs text-[var(--navy-200)]">
              Kerala Act 16 of 2021 Transparent Floor Display · {humanizeCode(floor?.auctionMode ?? 'PHYSICAL_SHOUT')} · {clockStr}
            </p>
          </div>
        </div>

        <button
          type="button"
          data-testid="close-tv-board-btn"
          onClick={onClose}
          className="h-10 px-4 rounded-[var(--radius-control)] bg-[var(--navy-800)] hover:bg-[var(--navy-700)] border border-[var(--navy-500)] text-[var(--brand-fg)] text-sm font-semibold inline-flex items-center gap-2 cursor-pointer transition-colors"
        >
          <X className="w-4 h-4" aria-hidden="true" />
          Exit TV Board
        </button>
      </header>

      {/* Main Split Stage */}
      <div className="flex-1 p-5 sm:p-6 grid grid-cols-1 lg:grid-cols-12 gap-5 items-stretch">
        {/* Left 7 cols: Active Lot On The Block */}
        <section className="lg:col-span-7 rounded-[var(--radius-card)] bg-[var(--navy-900)] border border-[var(--navy-700)] p-6 flex flex-col justify-between gap-6">
          {activeLot ? (
            <>
              <div className="flex flex-col gap-4">
                <div className="flex items-start justify-between gap-4">
                  <div className="flex items-center gap-3.5 min-w-0">
                    <span className="w-14 h-14 rounded-[var(--radius-panel)] bg-[var(--navy-800)] border border-[var(--navy-600)] inline-flex items-center justify-center shrink-0">
                      <SpeciesGlyph
                        code={`${activeSpecies?.code ?? ''} ${activeSpecies?.name_en ?? ''}`}
                        size={34}
                      />
                    </span>
                    <div className="min-w-0">
                      <div className="text-xs font-semibold uppercase tracking-widest text-[var(--navy-200)]">
                        Active Lot On The Block · {activeLot.lot_code}
                      </div>
                      <h3
                        data-testid="tv-board-active-species"
                        className="text-3xl sm:text-4xl font-bold tracking-tight text-[var(--brand-fg)] truncate mt-0.5"
                      >
                        {activeSpecies?.name_en ?? activeLot.species_id}
                      </h3>
                      <div className="text-sm sm:text-base text-[var(--navy-200)] mt-0.5">
                        {activeSpecies ? extractManglishName(activeSpecies.name_ml, activeSpecies.code) : ''}
                        {activeVessel ? ` · ${activeVessel.vessel_name_en} (${activeVessel.registration_no})` : ''}
                      </div>
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className="text-xs uppercase tracking-wider text-[var(--navy-300)]">Grade</div>
                    <div className="text-lg font-bold text-[var(--brand-fg)]">
                      {humanizeCode(activeLot.inspection_grade ?? 'PENDING')}
                    </div>
                  </div>
                </div>

                {/* Big Live Rate Display */}
                <div className="rounded-[var(--radius-panel)] bg-[var(--navy-950)] border border-[var(--navy-700)] p-6 flex flex-col sm:flex-row sm:items-end justify-between gap-4">
                  <div>
                    <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-widest text-[var(--navy-200)]">
                      {dutchTick ? (
                        <Timer className="w-4 h-4 text-[var(--amber-500)]" aria-hidden="true" />
                      ) : (
                        <Gavel className="w-4 h-4 text-[var(--amber-500)]" aria-hidden="true" />
                      )}
                      <span>{displayRateLabel}</span>
                    </div>
                    <div
                      data-testid="tv-board-live-rate"
                      className="mt-2 text-5xl sm:text-6xl font-bold tabular-nums tracking-tight text-[var(--brand-fg)] leading-none"
                    >
                      {formatInrFromPaise(displayRatePaise)}
                      <span className="text-xl sm:text-2xl font-semibold text-[var(--navy-200)] ml-2">/ kg</span>
                    </div>
                    {highestBid && (
                      <div className="mt-3 text-sm text-[var(--navy-100)]">
                        Leading buyer: <strong>#{highestBid.paddleNo} {highestBid.buyerName}</strong> ·{' '}
                        {highestBid.boxesRequested} {highestBid.boxesRequested === 1 ? 'box' : 'boxes'} requested
                      </div>
                    )}
                  </div>

                  <div className="text-left sm:text-right border-t sm:border-t-0 pt-3 sm:pt-0 border-[var(--navy-700)] shrink-0">
                    <div className="text-xs uppercase tracking-wider text-[var(--navy-300)]">
                      Statutory Floor (§19)
                    </div>
                    <div className="text-2xl font-bold tabular-nums text-[var(--navy-100)] mt-0.5">
                      {formatInrFromPaise(floorPaise)}/kg
                    </div>
                  </div>
                </div>
              </div>

              {/* Lot Physical Specs Strip */}
              <dl className="grid grid-cols-3 gap-3 pt-4 border-t border-[var(--navy-700)]">
                <div className="rounded-[var(--radius-control)] bg-[var(--navy-800)]/60 p-3.5">
                  <dt className="text-xs text-[var(--navy-200)]">Available Boxes</dt>
                  <dd className="mt-1 text-2xl font-bold tabular-nums text-[var(--brand-fg)]">
                    {activeLot.available_boxes} / {activeLot.total_boxes}
                  </dd>
                </div>
                <div className="rounded-[var(--radius-control)] bg-[var(--navy-800)]/60 p-3.5">
                  <dt className="text-xs text-[var(--navy-200)]">Available Net Weight</dt>
                  <dd className="mt-1 text-2xl font-bold tabular-nums text-[var(--brand-fg)]">
                    {formatKgFromGrams(activeLot.available_grams)}
                  </dd>
                </div>
                <div className="rounded-[var(--radius-control)] bg-[var(--navy-800)]/60 p-3.5">
                  <dt className="text-xs text-[var(--navy-200)]">Core Temp</dt>
                  <dd className="mt-1 text-2xl font-bold tabular-nums text-[var(--brand-fg)]">
                    {activeLot.core_temp_c ? `${activeLot.core_temp_c}°C` : 'Chilled'}
                  </dd>
                </div>
              </dl>
            </>
          ) : (
            <div className="flex-1 flex items-center justify-center text-[var(--navy-200)] text-lg">
              No active landed lots available for broadcast.
            </div>
          )}
        </section>

        {/* Right 5 cols: Live Buyer Bid Queue + Last 5 Cleared Sales */}
        <div className="lg:col-span-5 flex flex-col gap-5">
          <section className="rounded-[var(--radius-card)] bg-[var(--navy-900)] border border-[var(--navy-700)] p-5 flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-bold uppercase tracking-wider text-[var(--navy-100)]">
                Live Floor Bid Queue
              </h3>
              <span className="text-xs tabular-nums text-[var(--navy-200)]">
                {activeBids.length} {activeBids.length === 1 ? 'bid' : 'bids'} on active lot
              </span>
            </div>
            {activeBids.length === 0 ? (
              <p className="text-xs text-[var(--navy-300)] py-2">
                Awaiting live buyer paddle bids for {activeLot?.lot_code ?? 'current lot'}.
              </p>
            ) : (
              <ul className="flex flex-col divide-y divide-[var(--navy-700)]">
                {activeBids.slice(0, 4).map((bid, idx) => (
                  <li key={bid.bidId} className="py-2.5 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-sm font-bold text-[var(--brand-fg)] truncate">
                        #{bid.paddleNo} {bid.buyerName}
                        {idx === 0 && (
                          <span className="ml-2 text-[11px] font-semibold text-[var(--amber-500)]">
                            LEADING
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-[var(--navy-200)] tabular-nums">
                        {bid.boxesRequested} {bid.boxesRequested === 1 ? 'box' : 'boxes'} · {bid.bidId}
                      </div>
                    </div>
                    <div className="text-right text-lg font-bold tabular-nums text-[var(--brand-fg)] shrink-0">
                      {formatInrFromPaise(bid.pricePerKgPaise)}/kg
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="flex-1 rounded-[var(--radius-card)] bg-[var(--navy-900)] border border-[var(--navy-700)] p-5 flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-bold uppercase tracking-wider text-[var(--navy-100)]">
                Recent Cleared Sales
              </h3>
              <span className="text-xs tabular-nums text-[var(--navy-200)]">
                Last {recentSales.length} hammers
              </span>
            </div>
            {recentSales.length === 0 ? (
              <p className="text-xs text-[var(--navy-300)] py-2">
                No lots hammered yet in this session.
              </p>
            ) : (
              <ul className="flex flex-col divide-y divide-[var(--navy-700)]">
                {recentSales.map((alloc) => {
                  const lot = data.lots.find((l) => l.lot_id === alloc.lot_id);
                  const sp = data.species.find((s) => s.species_id === lot?.species_id);
                  const grams = BigInt(alloc.grams_allocated);
                  const clearedRatePaise =
                    grams > 0n ? (BigInt(alloc.hammer_paise) * 1000n) / grams : 0n;
                  return (
                    <li key={alloc.allocation_id} className="py-2.5 flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-sm font-semibold text-[var(--brand-fg)] truncate">
                          {sp?.name_en ?? lot?.lot_code ?? alloc.lot_id}
                        </div>
                        <div className="text-xs text-[var(--navy-200)] tabular-nums">
                          {alloc.boxes_allocated} boxes · {formatKgFromGrams(alloc.grams_allocated)} ·{' '}
                          {formatInrFromPaise(clearedRatePaise)}/kg
                        </div>
                      </div>
                      <div className="text-right font-bold tabular-nums text-[var(--brand-fg)] shrink-0">
                        {formatInrFromPaise(alloc.hammer_paise)}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>
      </div>

      {/* Bottom Strip: Daily Harbour Catch Rate Ticker */}
      <footer className="px-6 py-4 bg-[var(--navy-900)] border-t border-[var(--navy-700)] shrink-0">
        <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-[var(--navy-200)] mb-2.5">
          <TrendingUp className="w-4 h-4 text-[var(--amber-500)]" aria-hidden="true" />
          <span>Today&apos;s Harbour Catch Rates (Weighted Avg ₹/kg vs §19 Floor)</span>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
          {marketRates.slice(0, 5).map((row) => (
            <div
              key={row.speciesId}
              className="rounded-[var(--radius-control)] bg-[var(--navy-950)] border border-[var(--navy-700)] px-3.5 py-2.5 flex flex-col gap-0.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-[var(--brand-fg)] truncate">
                  {row.nameEn}
                </span>
                <span className="text-[11px] font-semibold tabular-nums text-[var(--navy-200)] shrink-0">
                  {row.salesCount > 0
                    ? `${row.deltaVsFloorPct >= 0 ? '+' : ''}${row.deltaVsFloorPct}%`
                    : 'Floor'}
                </span>
              </div>
              <div className="text-base font-bold tabular-nums text-[var(--brand-fg)]">
                {formatInrFromPaise(row.avgPricePaisePerKg)}/kg
              </div>
              <div className="text-[11px] tabular-nums text-[var(--navy-300)] truncate">
                {row.salesCount > 0
                  ? `${formatInrFromPaise(row.lowPricePaisePerKg)}–${formatInrFromPaise(row.highPricePaisePerKg)} · ${formatKgFromGrams(row.soldGrams)} sold`
                  : `${formatKgFromGrams(row.landedGrams)} landed · Floor`}
              </div>
            </div>
          ))}
        </div>
      </footer>
    </div>
  );
};
