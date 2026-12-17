import React, { useEffect, useMemo, useState } from 'react';
import { Gavel, FileDown, Printer, Minus, Plus, ArchiveRestore, Radio, Timer, Truck, ShieldCheck } from 'lucide-react';
import {
  Button,
  Card,
  Badge,
  Disclosure,
  DataTable,
  Modal,
  Toast,
  SpeciesGlyph,
  WorkspaceSkeleton,
  type DataTableColumn,
} from '@web/ui/index.tsx';
import {
  apiRequest,
  downloadTextFile,
  formatInrFromPaise,
  formatKgFromGrams,
  type BootstrapData,
  type BuyerSummaryResponse,
  type LotRow,
  type AllocationRow,
} from '@web/lib/api.ts';
import { ACT_16_2021_CITATIONS } from '@shared/contracts/statute.ts';
import { computeDutchClockPrice } from '@shared/domain/dutch-clock.ts';
import { useI18n } from '@web/i18n/index.tsx';
import { BulkActionToolbar } from '@web/app/components/BulkActionToolbar.tsx';
import { useBulkSelection } from '@web/app/components/useBulkSelection.ts';
import { DocksidePrintSlip } from '@web/shared/DocksidePrintSlip.tsx';
import { extractManglishName } from '@web/lib/ui-formatters.ts';
import { useAuctionFloor } from '@web/lib/useAuctionFloor.ts';
import type { WorkspaceId } from '@shared/contracts/rbac.ts';
import { BuyerUpiPayCard, GateExitPassModal } from './BuyerUpiAndGateModals.tsx';
import { BuyerPaymentIntentsCard } from './BuyerPaymentIntentsCard.tsx';

const getPurchaseRowId = (r: AllocationRow): string => r.allocation_id;

export const BuyerWorkspace: React.FC<{
  data: BootstrapData;
  token: string;
  realtimeTick?: number;
  currentUserEntityRefId?: string | null;
  loading?: boolean;
  refreshing?: boolean;
  onNavigateWorkspace?: ((ws: WorkspaceId) => void) | undefined;
  onRefresh: () => Promise<void>;
}> = ({
  data,
  token,
  realtimeTick = 0,
  currentUserEntityRefId = null,
  loading = false,
  refreshing = false,
  onNavigateWorkspace,
  onRefresh,
}) => {
  const { t } = useI18n();
  const [selectedFloorId, setSelectedFloorId] = useState<string>('');
  const { floors, floor, serverTimeOffsetMs, placeLiveBid, stopDutchClock } = useAuctionFloor({
    token,
    floorId: selectedFloorId || null,
    realtimeTick,
  });
  const buyer = useMemo(
    () =>
      (currentUserEntityRefId
        ? data.buyers.find((b) => b.buyer_id === currentUserEntityRefId)
        : undefined) ?? data.buyers[0],
    [data.buyers, currentUserEntityRefId]
  );
  const [scopedSummary, setScopedSummary] = useState<BuyerSummaryResponse | null>(null);

  useEffect(() => {
    if (!token || !buyer?.buyer_id) return;
    let cancelled = false;
    void apiRequest<BuyerSummaryResponse>(
      `/api/v1/buyers/${encodeURIComponent(buyer.buyer_id)}/summary?limit=100`,
      { method: 'GET', token }
    )
      .then((res) => {
        if (!cancelled) setScopedSummary(res);
      })
      .catch((err: unknown) => {
        void err;
      });
    return () => {
      cancelled = true;
    };
  }, [token, buyer?.buyer_id, realtimeTick, data.allocations.length]);

  const buyerAllocations = useMemo(() => {
    if (scopedSummary && scopedSummary.buyer.buyer_id === buyer?.buyer_id) {
      return scopedSummary.purchases.items;
    }
    if (!buyer) return data.allocations;
    const own = data.allocations.filter((a) => a.buyer_id === buyer.buyer_id);
    return own.length > 0 ? own : data.allocations;
  }, [scopedSummary, data.allocations, buyer]);

  const [bidPriceRupees, setBidPriceRupees] = useState('760');
  const [bidBoxes, setBidBoxes] = useState('2');
  const [submittingLotId, setSubmittingLotId] = useState<string | null>(null);
  const [slipAlloc, setSlipAlloc] = useState<AllocationRow | null>(null);
  const [gatePassAlloc, setGatePassAlloc] = useState<AllocationRow | null>(null);
  const [slipFormat, setSlipFormat] = useState<'80mm' | 'A4'>('80mm');
  const [upiManualOpen, setUpiManualOpen] = useState<boolean | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [feedback, setFeedback] = useState<{
    tone: 'ok' | 'warn' | 'danger' | 'info';
    title: string;
    msg: string;
  } | null>(null);

  useEffect(() => {
    if (floor?.auctionMode !== 'DUTCH_CLOCK' || !floor.dutchStartedAtIso) return;
    const timer = setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(timer);
  }, [floor?.auctionMode, floor?.dutchStartedAtIso]);

  const tenantScope = data.tenant?.tenant_id ?? 'TEN-MUN';
  const purchaseSelection = useBulkSelection({
    rows: buyerAllocations,
    getRowId: getPurchaseRowId,
    archiveScopeKey: `${tenantScope}.buyer.purchases`,
  });

  const activeBuyerRow =
    scopedSummary && scopedSummary.buyer.buyer_id === buyer?.buyer_id
      ? scopedSummary.buyer
      : buyer;
  const escrowPaise = BigInt(activeBuyerRow?.escrow_balance_paise ?? '0');
  const creditPaise = BigInt(activeBuyerRow?.approved_credit_paise ?? '0');
  const payablesPaise = BigInt(activeBuyerRow?.unsettled_payables_paise ?? '0');
  const holdsPaise = BigInt(activeBuyerRow?.active_holds_paise ?? '0');
  const availablePaise = escrowPaise + creditPaise - payablesPaise - holdsPaise;

  const liveBlockLot = useMemo(
    () => (floor?.activeLotId ? data.lots.find((l) => l.lot_id === floor.activeLotId) : undefined),
    [floor?.activeLotId, data.lots]
  );
  const liveBlockSpecies = useMemo(
    () =>
      liveBlockLot ? data.species.find((s) => s.species_id === liveBlockLot.species_id) : undefined,
    [liveBlockLot, data.species]
  );
  const liveBlockBids = useMemo(
    () => (floor?.bids ?? []).filter((b) => b.lotId === liveBlockLot?.lot_id),
    [floor?.bids, liveBlockLot?.lot_id]
  );
  const liveDutchTick = useMemo(() => {
    if (
      !liveBlockLot ||
      floor?.auctionMode !== 'DUTCH_CLOCK' ||
      !floor.dutchStartPricePaise ||
      !floor.dutchStartedAtIso
    ) {
      return null;
    }
    const evalMs = floor.dutchStoppedAtIso
      ? Date.parse(floor.dutchStoppedAtIso)
      : nowMs + serverTimeOffsetMs;
    return computeDutchClockPrice({
      startPricePaise: BigInt(floor.dutchStartPricePaise),
      stepPaise: BigInt(floor.dutchStepPaise ?? '1000'),
      intervalSec: floor.dutchIntervalSec,
      startedAtIso: floor.dutchStartedAtIso,
      nowMs: Number.isNaN(evalMs) ? nowMs + serverTimeOffsetMs : evalMs,
      speciesFloorPricePaise: BigInt(liveBlockSpecies?.floor_price_paise_per_kg ?? '0'),
      explicitDutchFloorPaise: floor.dutchFloorPricePaise
        ? BigInt(floor.dutchFloorPricePaise)
        : null,
      floorEnforcement: data.tenant?.floor_enforcement ?? 'WARN',
    });
  }, [liveBlockLot, liveBlockSpecies, floor, nowMs, serverTimeOffsetMs, data.tenant?.floor_enforcement]);

  const handleStopDutchClock = async (lot: LotRow): Promise<void> => {
    if (!buyer) return;
    setSubmittingLotId(lot.lot_id);
    setFeedback(null);
    try {
      const boxes = Math.min(lot.available_boxes, Math.max(1, Number(bidBoxes) || 1));
      const res = await stopDutchClock({
        floorId: selectedFloorId || floor?.floorId || null,
        lotId: lot.lot_id,
        buyerId: buyer.buyer_id,
        boxesRequested: boxes,
      });
      setFeedback({
        tone: 'ok',
        title: `Dutch Clock stopped · ${res.winningBid.bidId}`,
        msg: `Server locked winning price ${formatInrFromPaise(res.serverComputedPricePaise)}/kg (${boxes} ${
          boxes === 1 ? 'box' : 'boxes'
        }) on ${lot.lot_code}.`,
      });
      await onRefresh();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Dutch stop rejected',
        msg: err instanceof Error ? err.message : 'Unable to stop Dutch clock',
      });
    } finally {
      setSubmittingLotId(null);
    }
  };

  const handleRemoteBid = async (lot: LotRow, overridePricePaise?: bigint): Promise<void> => {
    if (!buyer) return;
    setSubmittingLotId(lot.lot_id);
    setFeedback(null);
    try {
      const pricePaise =
        overridePricePaise ?? BigInt(Math.round((Number(bidPriceRupees) || 500) * 100));
      const boxes = Math.min(lot.available_boxes, Math.max(1, Number(bidBoxes) || 1));
      const res = await placeLiveBid({
        floorId: selectedFloorId || floor?.floorId || null,
        lotId: lot.lot_id,
        buyerId: buyer.buyer_id,
        boxesRequested: boxes,
        pricePerKgPaise: pricePaise.toString(),
      });
      setFeedback({
        tone: 'ok',
        title: `Live floor bid submitted · ${res.bid.bidId}`,
        msg: `Sent credit-verified bid of ${formatInrFromPaise(res.bid.pricePerKgPaise)}/kg (${boxes} ${
          boxes === 1 ? 'box' : 'boxes'
        }) on ${lot.lot_code} straight to the auctioneer's Pit Pad.`,
      });
      await onRefresh();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Live bid rejected',
        msg: err instanceof Error ? err.message : 'Bid failed',
      });
    } finally {
      setSubmittingLotId(null);
    }
  };

  const handleDownloadDossier = (alloc: AllocationRow): void => {
    const lot = data.lots.find((l) => l.lot_id === alloc.lot_id);
    const vessel = data.vessels.find((v) => v.vessel_id === lot?.vessel_id);
    const species = data.species.find((s) => s.species_id === lot?.species_id);
    const dossier = {
      status: 'DRAFT_TEMPLATE_UNVERIFIED',
      generatedAt: new Date().toISOString(),
      harbour: data.tenant?.name_en,
      statutoryBasis: `${ACT_16_2021_CITATIONS.QUALITY_INSPECTION_GATE} Quality & Traceability Record`,
      buyer: {
        name: buyer?.buyer_name,
        gstin: buyer?.gstin,
        mpedaExportReg: buyer?.export_reg_no,
      },
      allocation: {
        allocationId: alloc.allocation_id,
        journalId: alloc.journal_id,
        boxes: alloc.boxes_allocated,
        grams: alloc.grams_allocated,
        hammerPaise: alloc.hammer_paise,
        buyerPayablePaise: alloc.buyer_payable_paise,
      },
      traceability: {
        lotCode: lot?.lot_code,
        qrSignature: lot?.qr_signature,
        vesselRegistration: vessel?.registration_no,
        vesselName: vessel?.vessel_name_en,
        speciesEn: species?.name_en,
        speciesScientific: species?.scientific_name,
        coreTempC: lot?.core_temp_c,
        inspectionGrade: lot?.inspection_grade,
      },
    };
    downloadTextFile(
      `HarbourOS-Export-Dossier-${alloc.allocation_id}.json`,
      JSON.stringify(dossier, null, 2),
      'application/json'
    );
  };

  const lotColumns: ReadonlyArray<DataTableColumn<LotRow>> = [
    {
      key: 'code',
      header: t('buyer.lotHeader'),
      mono: true,
      render: (r) => <span className="font-semibold whitespace-nowrap">{r.lot_code}</span>,
    },
    {
      key: 'species',
      header: t('buyer.speciesGradeHeader'),
      render: (r) => {
        const sp = data.species.find((s) => s.species_id === r.species_id);
        const manglish = extractManglishName(sp?.name_ml, sp?.code);
        return (
          <div className="flex items-center gap-2 flex-wrap">
            <SpeciesGlyph code={`${sp?.code ?? ''} ${sp?.name_en ?? ''}`} size={18} />
            <div>
              <div className="font-medium">{sp?.name_en}</div>
              {manglish && (
                <div className="text-xs text-[var(--text-muted)]">{manglish}</div>
              )}
            </div>
            <Badge
              tone={
                !r.inspection_grade
                  ? 'neutral'
                  : r.inspection_grade === 'REJECTED_UNFIT'
                  ? 'danger'
                  : 'ok'
              }
              label={r.inspection_grade ?? 'Pending'}
            />
          </div>
        );
      },
    },
    {
      key: 'avail',
      header: t('buyer.availableHeader'),
      align: 'right',
      mono: true,
      render: (r) => `${r.available_boxes} boxes (${formatKgFromGrams(r.available_grams)})`,
    },
    {
      key: 'floor',
      header: t('buyer.floorPriceHeader'),
      align: 'right',
      mono: true,
      render: (r) => {
        const sp = data.species.find((s) => s.species_id === r.species_id);
        return `${formatInrFromPaise(sp?.floor_price_paise_per_kg ?? '0')}/kg`;
      },
    },
    {
      key: 'action',
      header: t('buyer.remoteBidHeader'),
      align: 'right',
      render: (r) =>
        r.inspection_grade === 'REJECTED_UNFIT' ? (
          <Badge tone="danger" label="Unfit — Blocked" />
        ) : !r.inspection_grade ? (
          <Badge tone="warn" label="Awaiting QC" />
        ) : r.available_boxes > 0 ? (
          <Button
            variant="primary"
            size="sm"
            icon={<Gavel className="w-3.5 h-3.5" />}
            loading={submittingLotId === r.lot_id}
            disabled={availablePaise <= 0n}
            onClick={() => handleRemoteBid(r)}
          >
            Bid ₹{bidPriceRupees}/kg ({Math.min(r.available_boxes, Number(bidBoxes) || 1)} box)
          </Button>
        ) : (
          <Badge tone="neutral" label="Sold Out" />
        ),
    },
  ];

  const purchaseColumns: ReadonlyArray<DataTableColumn<AllocationRow>> = [
    {
      key: 'alloc',
      header: t('buyer.invoiceHeader'),
      mono: true,
      render: (r) => <span className="font-semibold">{r.allocation_id}</span>,
    },
    {
      key: 'boxes',
      header: t('buyer.volumeHeader'),
      align: 'right',
      mono: true,
      render: (r) => `${r.boxes_allocated} boxes (${formatKgFromGrams(r.grams_allocated)})`,
    },
    {
      key: 'hammer',
      header: t('buyer.saleValueHeader'),
      align: 'right',
      mono: true,
      render: (r) => formatInrFromPaise(r.hammer_paise),
    },
    {
      key: 'payable',
      header: t('buyer.totalPayableHeader'),
      align: 'right',
      mono: true,
      render: (r) => <span className="font-bold">{formatInrFromPaise(r.buyer_payable_paise)}</span>,
    },
    {
      key: 'dossier',
      header: t('buyer.documentsHeader'),
      align: 'right',
      render: (r) => (
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          <Button
            variant="primary"
            size="sm"
            data-testid={`open-gate-pass-${r.allocation_id}`}
            icon={<Truck className="w-3.5 h-3.5" />}
            onClick={() => setGatePassAlloc(r)}
          >
            Gate Pass
          </Button>
          <Button
            variant="outline"
            size="sm"
            icon={<Printer className="w-3.5 h-3.5" />}
            onClick={() => setSlipAlloc(r)}
          >
            {t('actions.printSaleSlip')}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            icon={<FileDown className="w-3.5 h-3.5" />}
            onClick={() => handleDownloadDossier(r)}
          >
            JSON
          </Button>
        </div>
      ),
    },
  ];

  if (loading) {
    return <WorkspaceSkeleton workspace="buyer" label={t('workspaces.loadingWorkspace')} />;
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div className="min-w-0">
          <h1 className="text-[20px] sm:text-[22px] leading-tight font-bold text-[var(--text-primary)] tracking-[-0.025em] truncate text-balance-heading">
            {t('workspaces.buyerTitle')}
          </h1>
          <p className="text-[12.5px] text-[var(--text-muted)] mt-1 truncate">
            {buyer?.buyer_name ?? 'No wholesale buyer registered yet'}
            {buyer ? ` · Paddle #${buyer.paddle_no}${buyer.gstin ? ` · GSTIN ${buyer.gstin}` : ''}` : ''}
          </p>
        </div>
        {buyer && (
          <span className="text-[12.5px] font-mono-code font-semibold text-[var(--brand)] shrink-0">
            Paddle #{buyer.paddle_no}
          </span>
        )}
      </div>

      {feedback && (
        <Toast
          tone={feedback.tone}
          title={feedback.title}
          message={feedback.msg}
          onDismiss={() => setFeedback(null)}
        />
      )}

      <BulkActionToolbar
        selectedCount={purchaseSelection.selectedVisibleIds.length}
        totalCount={purchaseSelection.visibleRowIds.length}
        itemNounSingular="purchase"
        itemNounPlural="purchases"
        datasetLabel="Buyer Purchases"
        busy={submittingLotId !== null}
        archiveLabel="Archive Selected"
        onSelectAll={purchaseSelection.selectAllVisible}
        onArchiveSelected={() => {
          const count = purchaseSelection.archiveSelected();
          if (count > 0) {
            setFeedback({
              tone: 'info',
              title: `Archived ${count} ${count === 1 ? 'purchase' : 'purchases'}`,
              msg: 'Removed from active purchase dossiers. Use "Restore archived" to view them again.',
            });
          }
        }}
        onClearSelection={purchaseSelection.clearSelection}
      />

      {!buyer && (
        <div className="p-4 rounded-[var(--radius-control)] border cue-surface-amber cue-stripe-amber flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
          <div className="min-w-0">
            <div className="font-bold">No wholesale buyer paddle registered yet</div>
            <p className="mt-0.5 opacity-90">
              Add a buyer with escrow or approved credit limit so they can bid remotely and settle purchases.
            </p>
          </div>
          {onNavigateWorkspace && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="shrink-0"
              onClick={() => onNavigateWorkspace('harbour')}
            >
              Add Buyer in Harbour Masterdata →
            </Button>
          )}
        </div>
      )}

      {/* Airy Executive Summary Card: Buyer Available Trading Limit */}
      <section
        aria-label={t('workspaces.buyerLimitHero')}
        className={`bg-[var(--bg-surface)] border border-[var(--border-hair)] rounded-[var(--radius-card)] shadow-[var(--shadow-card)] overflow-hidden ${
          !buyer
            ? 'cue-stripe-navy'
            : availablePaise <= 0n
              ? 'cue-stripe-danger'
              : payablesPaise > 0n
                ? 'cue-stripe-amber'
                : 'cue-stripe-aqua'
        }`}
      >
        <div className="p-5 sm:p-6 flex flex-col gap-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--text-muted)]">
              <ShieldCheck className="w-3.5 h-3.5 text-[var(--brand)] shrink-0" aria-hidden="true" />
              <span>{t('workspaces.buyerLimitHero')}</span>
            </div>
            <span
              className={`px-2 py-0.5 rounded-[var(--radius-chip)] border text-[11px] font-semibold ${
                !buyer
                  ? 'cue-surface-navy'
                  : availablePaise <= 0n
                    ? 'cue-surface-danger'
                    : payablesPaise > 0n
                      ? 'cue-surface-amber'
                      : 'cue-surface-aqua'
              }`}
            >
              {!buyer
                ? 'Setup Required'
                : availablePaise <= 0n
                  ? 'Credit Exhausted — Top Up'
                  : payablesPaise > 0n
                    ? 'Dues Pending Settlement'
                    : 'Clear to Bid'}
            </span>
          </div>
          <p
            data-testid="buyer-limit-amount"
            className="text-[28px] sm:text-[32px] leading-tight font-bold tracking-[-0.03em] tabular-nums text-[var(--text-primary)]"
          >
            {formatInrFromPaise(availablePaise)}
          </p>
          <p className="text-[12.5px] text-[var(--text-muted)]">
            {t('workspaces.buyerLimitSub')}
          </p>
        </div>

        <dl className="grid grid-cols-1 sm:grid-cols-3 border-t border-[var(--border-hair)] divide-y sm:divide-y-0 sm:divide-x divide-[var(--border-hair)] bg-[var(--bg-tint)]/35">
          <div className="px-5 py-3.5">
            <dt className="text-[11.5px] font-medium text-[var(--text-muted)]">{t('buyer.escrowBalance')}</dt>
            <dd className="mt-0.5 text-[17px] font-bold tabular-nums tracking-[-0.02em] text-[var(--text-primary)]">
              {formatInrFromPaise(escrowPaise)}
            </dd>
          </div>
          <div className="px-5 py-3.5">
            <dt className="text-[11.5px] font-medium text-[var(--text-muted)]">{t('buyer.approvedCredit')}</dt>
            <dd className="mt-0.5 text-[17px] font-bold tabular-nums tracking-[-0.02em] text-[var(--text-primary)]">
              {formatInrFromPaise(creditPaise)}
            </dd>
          </div>
          <div className="px-5 py-3.5">
            <dt className="text-[11.5px] font-medium text-[var(--text-muted)]">{t('buyer.dueToday')}</dt>
            <dd
              className={`mt-0.5 text-[17px] font-bold tabular-nums tracking-[-0.02em] ${
                payablesPaise > 0n ? 'text-[var(--warning)]' : 'text-[var(--decor-aqua)]'
              }`}
            >
              {formatInrFromPaise(payablesPaise)}
            </dd>
          </div>
        </dl>
      </section>

      {/* Live Lot Currently On The Auction Block */}
      {liveBlockLot && buyer && (
        <section
          aria-label="Live lot currently on the auction block"
          data-testid="buyer-live-block-card"
          className="animate-tab-panel-in rounded-[var(--radius-card)] bg-[var(--bg-surface)] border border-[var(--brand)]/40 cue-stripe-navy shadow-[var(--shadow-card)] p-5 flex flex-col gap-3.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Radio className="w-4 h-4 text-[var(--brand)] shrink-0" />
              <span className="text-[12px] font-semibold text-[var(--brand)]">
                Live On The Auction Block · {liveBlockLot.lot_code}
              </span>
            </div>
            <span className="text-[12px] font-mono-code tabular-nums text-[var(--text-muted)]">
              {liveBlockLot.available_boxes} boxes ({formatKgFromGrams(liveBlockLot.available_grams)}) left
            </span>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-center gap-3 min-w-0">
              <span className="w-11 h-11 rounded-[var(--radius-control)] bg-[var(--bg-sunken)] border border-[var(--border-hair)] inline-flex items-center justify-center shrink-0">
                <SpeciesGlyph
                  code={`${liveBlockSpecies?.code ?? ''} ${liveBlockSpecies?.name_en ?? ''}`}
                  size={26}
                />
              </span>
              <div className="min-w-0">
                <div className="text-base sm:text-lg font-bold text-[var(--text-primary)] truncate">
                  {liveBlockSpecies?.name_en ?? liveBlockLot.species_id}
                </div>
                <div className="text-xs text-[var(--text-secondary)] tabular-nums">
                  Floor {formatInrFromPaise(liveBlockSpecies?.floor_price_paise_per_kg ?? '0')}/kg
                  {liveBlockBids[0]
                    ? ` · Leading bid ${formatInrFromPaise(liveBlockBids[0].pricePerKgPaise)}/kg by #${liveBlockBids[0].paddleNo}`
                    : ' · No live floor bids yet'}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5 shrink-0">
              {floors.length > 1 && (
                <select
                  aria-label="Select auction floor"
                  value={selectedFloorId || floor?.floorId || ''}
                  onChange={(e) => setSelectedFloorId(e.target.value)}
                  className="h-8 px-2 rounded-[var(--radius-control)] bg-[var(--bg-surface)] border border-[var(--border-hair)] text-xs font-semibold text-[var(--text-primary)] transition-colors focus:outline-none focus:border-[var(--brand)] focus:ring-2 focus:ring-[var(--brand)]/15"
                >
                  {floors.map((f) => (
                    <option key={f.floorId ?? f.floorCode} value={f.floorId ?? ''}>
                      {f.floorCode ?? 'PIT'}
                    </option>
                  ))}
                </select>
              )}
              {liveDutchTick && (
                <div className="px-3 py-1.5 rounded-[var(--radius-control)] bg-[var(--warning-bg)] text-[var(--warning)] text-xs font-bold tabular-nums inline-flex items-center gap-1.5">
                  <Timer className="w-3.5 h-3.5" />
                  <span>
                    Dutch: {formatInrFromPaise(liveDutchTick.currentPricePaise)}/kg
                    {floor?.dutchStoppedAtIso ? ' (Stopped)' : ''}
                  </span>
                </div>
              )}
              <Button
                variant="primary"
                size="sm"
                data-testid="buyer-place-live-block-bid-btn"
                icon={<Gavel className="w-4 h-4" />}
                loading={submittingLotId === liveBlockLot.lot_id}
                disabled={
                  liveBlockLot.available_boxes <= 0 ||
                  !liveBlockLot.inspection_grade ||
                  liveBlockLot.inspection_grade === 'REJECTED_UNFIT' ||
                  availablePaise <= 0n ||
                  Boolean(liveDutchTick && floor?.dutchStoppedAtIso)
                }
                onClick={() => {
                  if (liveDutchTick) {
                    void handleStopDutchClock(liveBlockLot);
                  } else {
                    void handleRemoteBid(liveBlockLot);
                  }
                }}
              >
                {liveDutchTick
                  ? floor?.dutchStoppedAtIso
                    ? 'Clock Stopped'
                    : `Stop Clock · ${formatInrFromPaise(liveDutchTick.currentPricePaise)}/kg`
                  : `Place Live Bid · ₹${bidPriceRupees}/kg`}
              </Button>
            </div>
          </div>
          {(!liveBlockLot.inspection_grade ||
            liveBlockLot.inspection_grade === 'REJECTED_UNFIT' ||
            availablePaise <= 0n) && (
            <p className="text-[11.5px] font-medium text-[var(--warning)]">
              {!liveBlockLot.inspection_grade
                ? 'Bidding paused: lot is awaiting Quality Inspection clearance.'
                : liveBlockLot.inspection_grade === 'REJECTED_UNFIT'
                  ? 'Bidding blocked: lot failed cold-chain quality inspection.'
                  : 'Credit limit exhausted — top up escrow or settle pending dues above to bid.'}
            </p>
          )}
        </section>
      )}

      {/* Dynamic NPCI UPI Pay QR + Provider-Verified Escrow Top-Up Intents (auto-open when dues > 0) */}
      {buyer && (
        <Disclosure
          open={upiManualOpen ?? payablesPaise > 0n}
          onToggle={() => setUpiManualOpen((prev) => !(prev ?? payablesPaise > 0n))}
          title={payablesPaise > 0n ? 'Settle Pending Dues via UPI & Escrow' : 'UPI Pay QR & Escrow Top-Up'}
          summary={
            payablesPaise > 0n
              ? `Pending dues: ${formatInrFromPaise(payablesPaise)}`
              : 'Optional escrow wallet top-up & QR'
          }
          testId="buyer-upi-disclosure"
        >
          <div className="flex flex-col gap-4">
            <BuyerUpiPayCard
              harbourName={data.tenant?.name_en ?? 'Munambam Harbour'}
              tenantSlug={data.tenant?.slug}
              buyer={buyer}
              payablesPaise={payablesPaise}
            />
            <BuyerPaymentIntentsCard
              buyer={buyer}
              token={token}
              defaultAmountPaise={payablesPaise}
              onRefresh={onRefresh}
            />
          </div>
        </Disclosure>
      )}

      {/* Live Watchlist & Quick Remote Bid Controls */}
      <Card
        title={t('workspaces.buyerWatchlistTitle')}
        subtitle="1. Set bid price & box count → 2. Tap Bid on any QC-cleared lot"
      >
        <div className="mb-4 p-2.5 rounded-[var(--radius-panel)] bg-[var(--bg-sunken)]/75 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-[12px] font-medium text-[var(--text-secondary)] mr-0.5">{t('buyer.bidPriceLabel')}</span>
            <button
              type="button"
              aria-label="Decrease remote bid by 10 rupees"
              onClick={() =>
                setBidPriceRupees((prev) => String(Math.max(50, (Number(prev) || 500) - 10)))
              }
              className="harbour-press harbour-hit-target w-8 h-8 rounded-[var(--radius-control)] bg-white border border-[var(--border-hair)] text-[var(--brand)] hover:border-[var(--navy-300)] hover:bg-[var(--tint-hover)] shadow-[var(--shadow-btn)] inline-flex items-center justify-center cursor-pointer transition-colors"
            >
              <Minus className="w-3.5 h-3.5" />
            </button>
            <input
              type="number"
              aria-label="Remote bid rupees per kg"
              value={bidPriceRupees}
              onChange={(e) => setBidPriceRupees(e.target.value)}
              className="w-20 h-8 text-center font-mono-code text-[13px] font-bold tabular-nums rounded-[var(--radius-control)] bg-white border border-[var(--control-border)] text-[var(--text-primary)] transition-colors focus:outline-none focus:border-[var(--brand)] focus:ring-2 focus:ring-[var(--brand)]/15"
            />
            <button
              type="button"
              aria-label="Increase remote bid by 10 rupees"
              onClick={() =>
                setBidPriceRupees((prev) => String((Number(prev) || 500) + 10))
              }
              className="harbour-press harbour-hit-target w-8 h-8 rounded-[var(--radius-control)] bg-white border border-[var(--border-hair)] text-[var(--brand)] hover:border-[var(--navy-300)] hover:bg-[var(--tint-hover)] shadow-[var(--shadow-btn)] inline-flex items-center justify-center cursor-pointer transition-colors"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="flex items-center gap-1.5">
            <span className="text-[12px] font-medium text-[var(--text-secondary)] mr-0.5">{t('buyer.boxesLabel')}</span>
            <button
              type="button"
              aria-label="Decrease remote bid boxes"
              onClick={() =>
                setBidBoxes((prev) => String(Math.max(1, (Number(prev) || 1) - 1)))
              }
              className="harbour-press harbour-hit-target w-8 h-8 rounded-[var(--radius-control)] bg-white border border-[var(--border-hair)] text-[var(--brand)] hover:border-[var(--navy-300)] hover:bg-[var(--tint-hover)] shadow-[var(--shadow-btn)] inline-flex items-center justify-center cursor-pointer transition-colors"
            >
              <Minus className="w-3.5 h-3.5" />
            </button>
            <input
              type="number"
              aria-label="Remote bid boxes"
              min={1}
              value={bidBoxes}
              onChange={(e) => setBidBoxes(e.target.value)}
              className="w-14 h-8 text-center font-mono-code text-[13px] font-bold tabular-nums rounded-[var(--radius-control)] bg-white border border-[var(--control-border)] text-[var(--text-primary)] transition-colors focus:outline-none focus:border-[var(--brand)] focus:ring-2 focus:ring-[var(--brand)]/15"
            />
            <button
              type="button"
              aria-label="Increase remote bid boxes"
              onClick={() =>
                setBidBoxes((prev) => String((Number(prev) || 1) + 1))
              }
              className="harbour-press harbour-hit-target w-8 h-8 rounded-[var(--radius-control)] bg-white border border-[var(--border-hair)] text-[var(--brand)] hover:border-[var(--navy-300)] hover:bg-[var(--tint-hover)] shadow-[var(--shadow-btn)] inline-flex items-center justify-center cursor-pointer transition-colors"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        <DataTable
          caption="Live Harbour Lot Watchlist"
          columns={lotColumns}
          rows={data.lots}
          loading={refreshing || submittingLotId !== null}
          getRowKey={(r) => r.lot_id}
        />
      </Card>

      {/* Purchases & Export Dossiers */}
      <Card
        title={t('workspaces.buyerPurchasesTitle')}
        actions={
          purchaseSelection.archivedInDatasetCount > 0 ? (
            <Button
              variant="outline"
              size="sm"
              data-testid="restore-archived-buyer-purchases-btn"
              icon={<ArchiveRestore className="w-3.5 h-3.5" />}
              onClick={() => {
                const restored = purchaseSelection.restoreArchived();
                if (restored > 0) {
                  setFeedback({
                    tone: 'info',
                    title: `Restored ${restored} archived ${
                      restored === 1 ? 'purchase' : 'purchases'
                    }`,
                    msg: 'Archived purchase dossiers are visible again.',
                  });
                }
              }}
            >
              Restore {purchaseSelection.archivedInDatasetCount} archived
            </Button>
          ) : undefined
        }
      >
        <DataTable
          caption="Buyer Purchases and Export Dossiers"
          columns={purchaseColumns}
          rows={purchaseSelection.visibleRows}
          loading={refreshing || submittingLotId !== null}
          getRowKey={getPurchaseRowId}
          selectedRowKeys={purchaseSelection.selectedIds}
          onToggleRowSelection={purchaseSelection.toggleRow}
          onToggleSelectAll={purchaseSelection.toggleSelectAll}
          selectionAriaLabel="Select purchase"
        />
      </Card>

      <Modal
        open={Boolean(slipAlloc)}
        onClose={() => setSlipAlloc(null)}
        title={t('slips.saleSlip')}
        description="Commercial sale memorandum with QR verification hash"
        footer={
          <>
            <Button variant="outline" onClick={() => setSlipAlloc(null)}>
              Close
            </Button>
            <Button
              variant="primary"
              icon={<Printer className="w-4 h-4" />}
              onClick={() => window.print()}
            >
              {t('actions.printSlip')} ({slipFormat})
            </Button>
          </>
        }
      >
        {slipAlloc &&
          (() => {
            const lot = data.lots.find((l) => l.lot_id === slipAlloc.lot_id);
            const sp = data.species.find((s) => s.species_id === lot?.species_id);
            return (
              <div className="flex flex-col gap-3">
                <div className="flex items-center gap-1.5 print:hidden">
                  <Button
                    size="sm"
                    variant={slipFormat === '80mm' ? 'primary' : 'outline'}
                    onClick={() => setSlipFormat('80mm')}
                  >
                    80mm
                  </Button>
                  <Button
                    size="sm"
                    variant={slipFormat === 'A4' ? 'primary' : 'outline'}
                    onClick={() => setSlipFormat('A4')}
                  >
                    A4
                  </Button>
                </div>
                <DocksidePrintSlip
                  slipType="BUYER_SALE_SLIP"
                  printFormat={slipFormat}
                  harbourName={data.tenant?.name_en ?? 'Munambam Harbour'}
                  referenceNo={slipAlloc.allocation_id}
                  timestampIso={slipAlloc.created_at}
                  items={[
                    {
                      label: t('dockside.lotCode'),
                      value: lot?.lot_code ?? slipAlloc.lot_id,
                      highlight: true,
                    },
                    {
                      label: t('dockside.species'),
                      value: sp ? `${sp.name_en} (${extractManglishName(sp.name_ml, sp.code)})` : 'Catch',
                    },
                    {
                      label: t('dockside.buyerPaddle'),
                      value: `#${buyer?.paddle_no ?? '—'} ${buyer?.buyer_name ?? ''}`,
                    },
                    { label: 'GSTIN', value: buyer?.gstin ?? '—' },
                    {
                      label: t('dockside.boxes'),
                      value: `${slipAlloc.boxes_allocated} boxes (${formatKgFromGrams(
                        slipAlloc.grams_allocated
                      )})`,
                    },
                  ]}
                  summaryRows={[
                    {
                      label: t('dockside.hammerAmount'),
                      value: formatInrFromPaise(slipAlloc.hammer_paise),
                    },
                    {
                      label: 'Total Payable',
                      value: formatInrFromPaise(slipAlloc.buyer_payable_paise),
                      bold: true,
                    },
                  ]}
                  qrPayload={`HARBOUROS|BUYER|${slipAlloc.allocation_id}|${slipAlloc.journal_id}`}
                />
              </div>
            );
          })()}
      </Modal>

      <GateExitPassModal
        open={Boolean(gatePassAlloc)}
        onClose={() => setGatePassAlloc(null)}
        allocation={gatePassAlloc}
        lot={data.lots.find((l) => l.lot_id === gatePassAlloc?.lot_id)}
        species={data.species.find(
          (s) => s.species_id === data.lots.find((l) => l.lot_id === gatePassAlloc?.lot_id)?.species_id
        )}
        buyer={buyer}
        harbourName={data.tenant?.name_en ?? 'Munambam Harbour'}
        creditCleared={availablePaise >= 0n}
      />
    </div>
  );
};
