import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Gavel,
  ShieldCheck,
  Timer,
  CheckCircle2,
  ScanLine,
  Printer,
  Minus,
  Plus,
  AlertTriangle,
  RefreshCw,
  ArchiveRestore,
  Radio,
  Monitor,
  Zap,
} from 'lucide-react';
import {
  Button,
  Card,
  Badge,
  Select,
  Input,
  Keypad,
  DataTable,
  Modal,
  Toast,
  Disclosure,
  SpeciesGlyph,
  SkeletonCardGrid,
  WorkspaceSkeleton,
  humanizeCode,
  type DataTableColumn,
} from '@web/ui/index.tsx';
import {
  apiRequest,
  formatInrFromPaise,
  formatKgFromGrams,
  type BootstrapData,
  type AllocationRow,
  type LotRow,
  type OpenLotsPageResponse,
} from '@web/lib/api.ts';
import {
  clampBoxCount,
  computePitSalePreview,
  extractManglishName,
} from '@web/lib/ui-formatters.ts';
import type { AuctionMode } from '@shared/ids.ts';
import type { WorkspaceId } from '@shared/contracts/rbac.ts';
import { computeDutchClockPrice } from '@shared/domain/dutch-clock.ts';
import { useI18n } from '@web/i18n/index.tsx';
import { BulkActionToolbar } from '@web/app/components/BulkActionToolbar.tsx';
import { useBulkSelection } from '@web/app/components/useBulkSelection.ts';
import { DocksidePrintSlip } from '@web/shared/DocksidePrintSlip.tsx';
import { BarcodeScannerModal } from '@web/shared/BarcodeScannerModal.tsx';
import { useAuctionFloor } from '@web/lib/useAuctionFloor.ts';
import { HarbourTvBoardModal } from './HarbourTvBoardModal.tsx';

const getAllocationRowId = (r: AllocationRow): string => r.allocation_id;

const AUCTION_MODE_OPTIONS: ReadonlyArray<{ value: AuctionMode; label: string }> = [
  { value: 'PHYSICAL_SHOUT', label: 'Pit shout (voice auction)' },
  { value: 'HYBRID_REMOTE', label: 'Hybrid (floor + remote bidders)' },
  { value: 'DUTCH_CLOCK', label: 'Dutch clock (price falls until taken)' },
  { value: 'COOP_PROCUREMENT', label: 'Co-op procurement (at floor price)' },
  { value: 'HMS_DIRECT_TAKEOVER', label: 'Harbour office direct takeover' },
];

export const PitWorkspace: React.FC<{
  data: BootstrapData;
  token: string;
  realtimeTick?: number;
  loading?: boolean;
  refreshing?: boolean;
  onNavigateWorkspace?: ((ws: WorkspaceId) => void) | undefined;
  onRefresh: () => Promise<void>;
}> = ({
  data,
  token,
  realtimeTick = 0,
  loading = false,
  refreshing = false,
  onNavigateWorkspace,
  onRefresh,
}) => {
  const { t } = useI18n();
  const [selectedFloorId, setSelectedFloorId] = useState<string>('');
  const {
    floors,
    floor,
    serverTimeOffsetMs,
    broadcastActiveLot,
    startDutchClock,
    refreshFloor,
    cancelLiveBid,
    electSessionLease,
    closeAuctionSession,
  } = useAuctionFloor({
    token,
    floorId: selectedFloorId || null,
    realtimeTick,
  });
  const [pagedOpenLots, setPagedOpenLots] = useState<ReadonlyArray<LotRow>>([]);
  const [openLotsCursor, setOpenLotsCursor] = useState<string | null>(null);
  const [openLotsHasMore, setOpenLotsHasMore] = useState(false);
  const [totalOpenLotsCount, setTotalOpenLotsCount] = useState<number | null>(null);
  const [loadingMoreLots, setLoadingMoreLots] = useState(false);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    void apiRequest<OpenLotsPageResponse>('/api/v1/lots/open?limit=100', {
      method: 'GET',
      token,
    })
      .then((page) => {
        if (cancelled) return;
        setPagedOpenLots(page.items);
        setOpenLotsCursor(page.nextCursor);
        setOpenLotsHasMore(page.hasMore);
        setTotalOpenLotsCount(page.totalOpenCount);
      })
      .catch((err: unknown) => {
        void err;
      });
    return () => {
      cancelled = true;
    };
  }, [token, realtimeTick, data.lots.length]);

  const handleLoadMoreOpenLots = async (): Promise<void> => {
    if (!token || !openLotsCursor || loadingMoreLots) return;
    setLoadingMoreLots(true);
    try {
      const page = await apiRequest<OpenLotsPageResponse>(
        `/api/v1/lots/open?limit=100&cursor=${encodeURIComponent(openLotsCursor)}`,
        { method: 'GET', token }
      );
      setPagedOpenLots((prev) => {
        const seen = new Set(prev.map((l) => l.lot_id));
        return [...prev, ...page.items.filter((l) => !seen.has(l.lot_id))];
      });
      setOpenLotsCursor(page.nextCursor);
      setOpenLotsHasMore(page.hasMore);
      setTotalOpenLotsCount(page.totalOpenCount);
    } catch (err: unknown) {
      void err;
    } finally {
      setLoadingMoreLots(false);
    }
  };

  const mergedLots = useMemo(() => {
    const map = new Map<string, LotRow>();
    for (const l of pagedOpenLots) map.set(l.lot_id, l);
    for (const l of data.lots) {
      if (!map.has(l.lot_id)) map.set(l.lot_id, l);
    }
    return [...map.values()];
  }, [pagedOpenLots, data.lots]);

  const [advancedOptionsOpen, setAdvancedOptionsOpen] = useState(false);
  const tenantScope = data.tenant?.tenant_id ?? 'TEN-MUN';
  const effectiveFloorId = selectedFloorId || floor?.floorId || floors[0]?.floorId || '';
  const activeSession = useMemo(() => {
    const sessions = data.sessions ?? [];
    if (effectiveFloorId) {
      const floorOpen = sessions.find(
        (s) => s.status === 'OPEN' && s.floor_id === effectiveFloorId
      );
      if (floorOpen) return floorOpen;
    }
    return sessions.find((s) => s.status === 'OPEN') ?? sessions[0] ?? null;
  }, [data.sessions, effectiveFloorId]);
  const activeSessionId = activeSession?.session_id ?? 'SES-MUN-MORNING-01';
  const liveSessionToken =
    activeSession?.fencing_token && activeSession.fencing_token > 0
      ? String(activeSession.fencing_token)
      : '';
  const deviceIdRef = useRef<string>(activeSession?.leader_device_id || 'PIT-TAB-01');
  const allocationSelection = useBulkSelection({
    rows: data.allocations,
    getRowId: getAllocationRowId,
    archiveScopeKey: `${tenantScope}.pit.allocations`,
  });
  const openLots = useMemo(
    () =>
      mergedLots.filter(
        (l) =>
          l.available_boxes > 0 &&
          Boolean(l.inspection_grade) &&
          l.inspection_grade !== 'REJECTED_UNFIT' &&
          (l.status === 'OPEN_FOR_AUCTION' || l.status === 'PARTIALLY_SOLD')
      ),
    [mergedLots]
  );

  const [selectedLotId, setSelectedLotId] = useState(
    openLots[0]?.lot_id ?? mergedLots[0]?.lot_id ?? 'LOT-2026-001'
  );
  const [auctionMode, setAuctionMode] = useState<AuctionMode>('PHYSICAL_SHOUT');
  const [selectedLicenceId, setSelectedLicenceId] = useState(
    data.licences[0]?.licence_id ?? 'LIC-MUN-001'
  );
  const [selectedBuyerId, setSelectedBuyerId] = useState(
    data.buyers[0]?.buyer_id ?? 'BUY-01'
  );
  const [boxesRequested, setBoxesRequested] = useState('2');
  const [bidPriceRupeesPerKg, setBidPriceRupeesPerKg] = useState('740');
  const [fencingToken, setFencingToken] = useState(liveSessionToken);
  const [leaseExpiresAt, setLeaseExpiresAt] = useState<string>(activeSession?.lease_expires_at ?? '');
  const [leaseHeartbeatSec, setLeaseHeartbeatSec] = useState<number>(30);
  const [leaseLost, setLeaseLost] = useState<boolean>(false);
  const [leaseLostReason, setLeaseLostReason] = useState<string>('');
  const [leaseBusy, setLeaseBusy] = useState(false);
  const [cancellingBidId, setCancellingBidId] = useState<string | null>(null);
  const [govPermissionRef, setGovPermissionRef] = useState('GO(Rt) No. 412/2026/F&PD');
  const [submitting, setSubmitting] = useState(false);
  const [lastLatencyMs, setLastLatencyMs] = useState<number>(2);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [saleSlipAlloc, setSaleSlipAlloc] = useState<AllocationRow | null>(null);
  const [slipFormat, setSlipFormat] = useState<'80mm' | 'A4'>('80mm');
  const [isReprint, setIsReprint] = useState(false);
  const [tvBoardOpen, setTvBoardOpen] = useState(false);
  const [broadcasting, setBroadcasting] = useState(false);
  const [autoNextLot, setAutoNextLot] = useState(true);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [feedback, setFeedback] = useState<{
    tone: 'ok' | 'warn' | 'danger' | 'info';
    title: string;
    msg: string;
  } | null>(null);

  useEffect(() => {
    setFencingToken(liveSessionToken);
  }, [liveSessionToken]);

  useEffect(() => {
    if (activeSession?.leader_device_id) {
      deviceIdRef.current = activeSession.leader_device_id;
    }
    if (activeSession?.lease_expires_at) {
      setLeaseExpiresAt(activeSession.lease_expires_at);
      const parsed = Date.parse(activeSession.lease_expires_at);
      if (!Number.isNaN(parsed) && parsed <= Date.now()) {
        setLeaseLost(true);
        setLeaseLostReason('Session lease expired. Re-acquire the lease before allocating lots.');
      }
    }
  }, [activeSession?.leader_device_id, activeSession?.lease_expires_at]);

  const handleAcquireOrRenewLease = useCallback(
    async (opts?: { forceTakeover?: boolean; deviceId?: string; isHeartbeat?: boolean }): Promise<void> => {
      if (!activeSessionId || activeSession?.status === 'CLOSED') return;
      const targetDevice = opts?.deviceId ?? deviceIdRef.current ?? 'PIT-TAB-01';
      const expected = !opts?.forceTakeover && Number(fencingToken) > 0 ? Number(fencingToken) : undefined;
      if (!opts?.isHeartbeat) setLeaseBusy(true);
      try {
        const res = await electSessionLease(activeSessionId, {
          deviceId: targetDevice,
          leaseTtlSec: 90,
          ...(expected !== undefined ? { expectedToken: expected } : {}),
          forceTakeover: opts?.forceTakeover ?? false,
        });
        deviceIdRef.current = res.leaderDeviceId;
        setFencingToken(String(res.fencingToken));
        setLeaseExpiresAt(res.leaseExpiresAt);
        if (res.heartbeatSec && res.heartbeatSec > 0) {
          setLeaseHeartbeatSec(res.heartbeatSec);
        }
        setLeaseLost(false);
        setLeaseLostReason('');
        if (!opts?.isHeartbeat) {
          await onRefresh();
          setFeedback({
            tone: opts?.forceTakeover ? 'info' : 'ok',
            title:
              res.action === 'TAKEOVER'
                ? `Failover takeover complete (#${res.fencingToken})`
                : `Session lease ${res.action.toLowerCase()}`,
            msg: `${res.leaderDeviceId} holds fencing token #${res.fencingToken} until ${new Date(res.leaseExpiresAt).toLocaleTimeString('en-IN')}.`,
          });
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Unable to renew session lease.';
        if (opts?.isHeartbeat && (msg.includes('409') || msg.includes('403') || msg.toLowerCase().includes('lease') || msg.toLowerCase().includes('stale'))) {
          setLeaseLost(true);
          setLeaseLostReason(msg);
        } else if (!opts?.isHeartbeat) {
          setFeedback({
            tone: 'danger',
            title: opts?.forceTakeover ? 'Takeover failed' : 'Lease renewal rejected',
            msg,
          });
        }
      } finally {
        if (!opts?.isHeartbeat) setLeaseBusy(false);
      }
    },
    [activeSessionId, activeSession?.status, electSessionLease, fencingToken, onRefresh]
  );

  // Heartbeat every 30s (or server-configured heartbeatSec) to extend active lease.
  useEffect(() => {
    if (!token || !activeSessionId || activeSession?.status === 'CLOSED' || leaseLost || !fencingToken) {
      return;
    }
    const intervalMs = Math.max(10, leaseHeartbeatSec) * 1000;
    const id = setInterval(() => {
      if (leaseExpiresAt) {
        const expMs = Date.parse(leaseExpiresAt);
        if (!Number.isNaN(expMs) && expMs <= Date.now()) {
          setLeaseLost(true);
          setLeaseLostReason('Session lease expired before heartbeat completed.');
          return;
        }
      }
      void handleAcquireOrRenewLease({ isHeartbeat: true });
    }, intervalMs);
    return () => clearInterval(id);
  }, [token, activeSessionId, activeSession?.status, leaseLost, fencingToken, leaseHeartbeatSec, leaseExpiresAt, handleAcquireOrRenewLease]);

  useEffect(() => {
    if (floor?.auctionMode !== 'DUTCH_CLOCK' || !floor.dutchStartedAtIso) return;
    const timer = setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(timer);
  }, [floor?.auctionMode, floor?.dutchStartedAtIso]);

  const currentLot = mergedLots.find((l) => l.lot_id === selectedLotId) ?? mergedLots[0];
  const currentVessel = data.vessels.find((v) => v.vessel_id === currentLot?.vessel_id);
  const currentSpecies = data.species.find((s) => s.species_id === currentLot?.species_id);
  const currentLicence = data.licences.find((l) => l.licence_id === selectedLicenceId);
  const currentBuyer = data.buyers.find((b) => b.buyer_id === selectedBuyerId);

  const maxBoxes = Math.max(1, currentLot?.available_boxes ?? 1);
  const numericBoxes = clampBoxCount(Number(boxesRequested) || 1, maxBoxes);

  const salePreview = useMemo(() => {
    if (!currentLot) return null;
    return computePitSalePreview({
      priceRupeesPerKg: Number(bidPriceRupeesPerKg) || 0,
      boxesRequested: numericBoxes,
      lotTotalBoxes: currentLot.total_boxes,
      lotAvailableBoxes: currentLot.available_boxes,
      lotNetGrams: BigInt(currentLot.net_grams),
      floorPricePaisePerKg: BigInt(currentSpecies?.floor_price_paise_per_kg ?? '0'),
    });
  }, [currentLot, currentSpecies, bidPriceRupeesPerKg, numericBoxes]);

  const handleSelectLot = (lotId: string): void => {
    setSelectedLotId(lotId);
    const lot = mergedLots.find((l) => l.lot_id === lotId);
    if (!lot) return;
    if (lot.available_boxes > 0 && Number(boxesRequested) > lot.available_boxes) {
      setBoxesRequested(String(lot.available_boxes));
    }
    const sp = data.species.find((s) => s.species_id === lot.species_id);
    if (sp) {
      const floorRupees = Math.ceil(Number(BigInt(sp.floor_price_paise_per_kg) / 100n));
      if (floorRupees > 0) {
        setBidPriceRupeesPerKg(String(floorRupees + 20));
      }
    }
  };

  const handleLotQrScan = (rawCode: string): void => {
    const q = rawCode.trim().toUpperCase();
    const matched = data.lots.find(
      (l) =>
        l.lot_code.toUpperCase() === q ||
        l.lot_id.toUpperCase() === q ||
        q.includes(l.lot_code.toUpperCase())
    );
    if (matched) {
      handleSelectLot(matched.lot_id);
      setFeedback({
        tone: 'ok',
        title: `Lot scanned: ${matched.lot_code}`,
        msg: `Loaded ${matched.lot_code} (${matched.available_boxes}/${matched.total_boxes} boxes available).`,
      });
    } else {
      setFeedback({
        tone: 'warn',
        title: 'Lot QR not found',
        msg: `No landed lot matched "${rawCode}". Tap a lot card below.`,
      });
    }
  };

  const activeLotBids = useMemo(
    () => (floor?.bids ?? []).filter((b) => b.lotId === currentLot?.lot_id),
    [floor?.bids, currentLot?.lot_id]
  );

  const isCurrentLotOnBlock = Boolean(
    currentLot && floor?.activeLotId && floor.activeLotId === currentLot.lot_id
  );

  const activeDutchTick = useMemo(() => {
    if (
      !currentLot ||
      !isCurrentLotOnBlock ||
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
      speciesFloorPricePaise: BigInt(currentSpecies?.floor_price_paise_per_kg ?? '0'),
      explicitDutchFloorPaise: floor.dutchFloorPricePaise
        ? BigInt(floor.dutchFloorPricePaise)
        : null,
      floorEnforcement: data.tenant?.floor_enforcement ?? 'WARN',
    });
  }, [currentLot, currentSpecies, floor, isCurrentLotOnBlock, nowMs, serverTimeOffsetMs, data.tenant?.floor_enforcement]);

  const handleBroadcastCurrentLot = async (overrideMode?: AuctionMode): Promise<void> => {
    if (!currentLot) return;
    const modeToUse = overrideMode ?? auctionMode;
    setBroadcasting(true);
    try {
      const floorPaise = BigInt(currentSpecies?.floor_price_paise_per_kg ?? '50000');
      const dutchStartPaise =
        modeToUse === 'DUTCH_CLOCK' ? (floorPaise + 10000n).toString() : null;
      if (modeToUse === 'DUTCH_CLOCK' && dutchStartPaise) {
        await startDutchClock({
          floorId: effectiveFloorId || null,
          lotId: currentLot.lot_id,
          startPricePaise: dutchStartPaise,
          stepPaise: '1000',
          intervalSec: 3,
          floorPricePaise: floorPaise.toString(),
        });
      } else {
        await broadcastActiveLot({
          floorId: effectiveFloorId || null,
          lotId: currentLot.lot_id,
          auctionMode: modeToUse,
          dutchStartPricePaise: null,
          dutchStepPaise: null,
          dutchIntervalSec: 3,
        });
      }
      if (overrideMode) {
        setAuctionMode(overrideMode);
      }
      setFeedback({
        tone: 'ok',
        title: `Broadcast live · ${currentLot.lot_code}`,
        msg:
          modeToUse === 'DUTCH_CLOCK'
            ? `Server Dutch Clock started at ${formatInrFromPaise(dutchStartPaise ?? '0')}/kg (drops ₹10 every 3s, stops at floor) across Harbour TV & Buyer screens.`
            : `${currentSpecies?.name_en ?? currentLot.lot_code} is now live on the Harbour TV Board & Buyer live bidding terminals.`,
      });
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Broadcast failed',
        msg: err instanceof Error ? err.message : 'Unable to broadcast active lot',
      });
    } finally {
      setBroadcasting(false);
    }
  };

  const handleConfirmAllocation = async (): Promise<void> => {
    if (!currentLot) return;
    if (leaseLost) {
      setFeedback({
        tone: 'danger',
        title: 'Lease lost — re-acquire to allocate',
        msg: leaseLostReason || 'This terminal no longer holds the auction session lease.',
      });
      return;
    }
    const resolvedFencingToken = Number(fencingToken) || Number(liveSessionToken) || 0;
    if (!Number.isInteger(resolvedFencingToken) || resolvedFencingToken <= 0) {
      setLeaseLost(true);
      setLeaseLostReason('No active fencing token held for this session.');
      setFeedback({
        tone: 'danger',
        title: 'Active session lease required',
        msg: 'Acquire or renew the auction session lease before allocating.',
      });
      return;
    }
    setSubmitting(true);
    setFeedback(null);

    try {
      const pricePerKgPaise = BigInt(Math.round((Number(bidPriceRupeesPerKg) || 0) * 100));
      const res = await apiRequest<{
        allocationId: string;
        journalId: string;
        hammerPaise: string;
        buyerPayablePaise: string;
        fishermanNetPaise: string;
        bonusEscrowPaise: string;
        floorWarningTriggered: boolean;
        remainingBoxes: number;
        serverLatencyMs: number;
      }>(`/api/v1/lots/${currentLot.lot_id}/allocate`, {
        method: 'POST',
        token,
        idempotencyKey: `pit-${currentLot.lot_id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        body: {
          sessionId: activeSessionId,
          auctionMode,
          auctioneerLicenceId: selectedLicenceId,
          buyerId: selectedBuyerId,
          boxesRequested: Math.max(1, Number(boxesRequested) || 1),
          pricePerKgPaise: pricePerKgPaise.toString(),
          fencingToken: resolvedFencingToken,
          governmentPermissionRef:
            auctionMode === 'HMS_DIRECT_TAKEOVER' ? govPermissionRef : undefined,
        },
      });

      setLastLatencyMs(res.serverLatencyMs);
      let autoNextNote = '';
      if (autoNextLot && res.remainingBoxes === 0) {
        const nextOpen = openLots.find((l) => l.lot_id !== currentLot.lot_id);
        if (nextOpen) {
          handleSelectLot(nextOpen.lot_id);
          autoNextNote = ` Auto-advanced to ${nextOpen.lot_code}.`;
          if (isCurrentLotOnBlock) {
            void broadcastActiveLot({
              lotId: nextOpen.lot_id,
              auctionMode,
            }).catch(() => {
              void refreshFloor();
            });
          }
        }
      }

      setFeedback({
        tone: res.floorWarningTriggered ? 'warn' : 'ok',
        title: `Sale confirmed · ${res.allocationId}`,
        msg: `Hammer ${formatInrFromPaise(res.hammerPaise)} · Fisher receives ${formatInrFromPaise(
          res.fishermanNetPaise
        )} · Bonus ${formatInrFromPaise(res.bonusEscrowPaise)} · ${res.remainingBoxes} boxes left.${
          res.floorWarningTriggered ? ' Below floor price: flagged.' : ''
        }${autoNextNote}`,
      });
      await Promise.all([onRefresh(), refreshFloor()]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Allocation failed';
      const lower = msg.toLowerCase();
      if (
        lower.includes('lease_expired') ||
        lower.includes('stale_fencing_token') ||
        lower.includes('lease expired') ||
        lower.includes('fencing token')
      ) {
        setLeaseLost(true);
        setLeaseLostReason(msg);
      }
      setFeedback({
        tone: 'danger',
        title: 'Sale could not be recorded',
        msg,
      });
    } finally {
      setSubmitting(false);
    }
  };

  const allocColumns: ReadonlyArray<DataTableColumn<AllocationRow>> = [
    {
      key: 'id',
      header: t('pit.saleLotHeader'),
      render: (r) => {
        const lot = data.lots.find((l) => l.lot_id === r.lot_id);
        const sp = data.species.find((s) => s.species_id === lot?.species_id);
        return (
          <div className="flex items-center gap-2 min-w-0">
            <SpeciesGlyph code={`${sp?.code ?? ''} ${sp?.name_en ?? ''}`} size={20} />
            <div className="min-w-0">
              <div className="font-semibold font-mono-code truncate">{r.allocation_id}</div>
              <div className="text-xs text-[var(--text-muted)] truncate">
                {lot?.lot_code ?? r.lot_id} · {sp?.name_en ?? 'Catch'}
              </div>
            </div>
          </div>
        );
      },
    },
    {
      key: 'mode',
      header: t('pit.modeHeader'),
      render: (r) => <Badge tone="info" label={r.auction_mode} />,
    },
    {
      key: 'boxes',
      header: t('pit.boxesWeightHeader'),
      align: 'right',
      mono: true,
      render: (r) => `${r.boxes_allocated} boxes (${formatKgFromGrams(r.grams_allocated)})`,
    },
    {
      key: 'hammer',
      header: t('pit.saleValueHeader'),
      align: 'right',
      mono: true,
      render: (r) => <span className="font-bold">{formatInrFromPaise(r.hammer_paise)}</span>,
    },
    {
      key: 'fisherman',
      header: t('pit.fisherReceivesHeader'),
      align: 'right',
      mono: true,
      render: (r) => formatInrFromPaise(r.fisherman_net_paise),
    },
    {
      key: 'slip',
      header: t('pit.saleSlipHeader'),
      align: 'right',
      render: (r) => (
        <Button
          variant="outline"
          size="sm"
          icon={<Printer className="w-3.5 h-3.5" />}
          onClick={() => {
            setIsReprint(false);
            setSaleSlipAlloc(r);
          }}
        >
          {t('actions.printSaleSlip')}
        </Button>
      ),
    },
  ];

  const isLotBlocked = currentLot?.inspection_grade === 'REJECTED_UNFIT';
  const isLotSoldOut = (currentLot?.available_boxes ?? 0) <= 0;
  const activeModeLabel =
    AUCTION_MODE_OPTIONS.find((m) => m.value === auctionMode)?.label ?? humanizeCode(auctionMode);

  if (loading) {
    return <WorkspaceSkeleton workspace="pit" label={t('workspaces.loadingWorkspace')} />;
  }

  return (
    <div className="flex flex-col gap-5">
      {/* Frameless Pit Header matching all workspaces */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
        <div className="min-w-0">
          <h1 className="text-[20px] sm:text-[22px] leading-tight font-bold text-[var(--text-primary)] tracking-[-0.025em] truncate text-balance-heading">
            {t('workspaces.pitTitle')}
          </h1>
          <p className="text-xs text-[var(--text-muted)] truncate mt-0.5">
            {totalOpenLotsCount !== null ? totalOpenLotsCount : openLots.length} {t('pit.openLotsLabel')}
            {floor?.floorCode ? ` · ${floor.floorCode}` : ''} · {activeModeLabel} · {lastLatencyMs} ms
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 shrink-0">
          {floors.length > 1 && (
            <select
              aria-label="Select auction floor"
              data-testid="pit-floor-selector"
              value={effectiveFloorId}
              onChange={(e) => setSelectedFloorId(e.target.value)}
              className="h-8 px-2.5 rounded-[var(--radius-control)] bg-[var(--bg-surface)] border border-[var(--border-hair)] text-xs font-semibold text-[var(--text-primary)] transition-colors"
            >
              {floors.map((f) => (
                <option key={f.floorId ?? f.floorCode} value={f.floorId ?? ''}>
                  {f.floorCode ?? 'PIT'} · {f.floorNameEn ?? 'Auction Pit'}
                </option>
              ))}
            </select>
          )}
          <Button
            variant={isCurrentLotOnBlock ? 'primary' : 'outline'}
            size="sm"
            data-testid="broadcast-active-lot-btn"
            icon={<Radio className="w-3.5 h-3.5" />}
            loading={broadcasting}
            disabled={!currentLot || isLotBlocked || isLotSoldOut}
            onClick={() => void handleBroadcastCurrentLot()}
          >
            {isCurrentLotOnBlock ? 'On TV Block' : 'Broadcast to TV'}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            data-testid="open-tv-board-btn"
            icon={<Monitor className="w-3.5 h-3.5" />}
            onClick={() => setTvBoardOpen(true)}
          >
            Harbour TV Board
          </Button>
          <Button
            variant="ghost"
            size="sm"
            icon={<ScanLine className="w-3.5 h-3.5" />}
            onClick={() => setScannerOpen(true)}
          >
            {t('actions.scanLotQr')}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            aria-label="Refresh auction lots"
            icon={<RefreshCw className="w-3.5 h-3.5" />}
            loading={refreshing}
            onClick={() => {
              void onRefresh();
              void refreshFloor();
            }}
          >
            Refresh
          </Button>
        </div>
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
        selectedCount={allocationSelection.selectedVisibleIds.length}
        totalCount={allocationSelection.visibleRowIds.length}
        itemNounSingular="allocation"
        itemNounPlural="allocations"
        datasetLabel="Confirmed Pit Allocations"
        busy={submitting}
        archiveLabel="Archive Selected"
        onSelectAll={allocationSelection.selectAllVisible}
        onArchiveSelected={() => {
          const count = allocationSelection.archiveSelected();
          if (count > 0) {
            setFeedback({
              tone: 'info',
              title: `Archived ${count} pit ${count === 1 ? 'allocation' : 'allocations'}`,
              msg: 'Hidden from active pit table. Use "Restore archived" on the card header anytime.',
            });
          }
        }}
        onClearSelection={allocationSelection.clearSelection}
      />

      {/* Main Pit Pad: Left = Visual Lot Cards + Buyer Paddle + Box Stepper, Right = Live Spotlight + Keypad + Hammer Confirm */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 sm:gap-5 items-start">
        <div className="lg:col-span-7 flex flex-col gap-4">
          {/* Step 1: Visual Landed Lot Selector Cards */}
          <Card
            title={t('workspaces.pitSelectLot')}
            subtitle="Ocean Cobalt = cleared for sale · Amber = needs QC or loan-tied · Crimson = unfit/blocked"
          >
            {refreshing || submitting ? (
              <SkeletonCardGrid
                count={Math.max(2, Math.min(4, data.lots.length))}
                columns={2}
                variant="selectable"
                testId="pit-lot-picker-skeleton"
                label="Refreshing open auction lots…"
              />
            ) : (
            <div
              role="radiogroup"
              aria-label="Landed lots for auction"
              data-testid="pit-lot-picker"
              className="p-2 rounded-[var(--radius-panel)] bg-[var(--bg-sunken)]/75 grid grid-cols-1 sm:grid-cols-2 gap-2"
            >
              {mergedLots.length === 0 ? (
                <div className="col-span-full py-4 px-3 flex flex-col items-center gap-2 text-center">
                  <p className="text-xs text-[var(--text-muted)]">
                    No landed lots awaiting auction yet — weigh and tag a catch in Weighing &amp; Lots first.
                  </p>
                  {onNavigateWorkspace && (
                    <Button type="button" size="sm" variant="secondary" onClick={() => onNavigateWorkspace('weighing')}>
                      Go to Weigh Catch →
                    </Button>
                  )}
                </div>
              ) : mergedLots.map((lot) => {
                const sp = data.species.find((s) => s.species_id === lot.species_id);
                const vessel = data.vessels.find((v) => v.vessel_id === lot.vessel_id);
                const selected = lot.lot_id === currentLot?.lot_id;
                const unfit = lot.inspection_grade === 'REJECTED_UNFIT';
                const soldOut = lot.available_boxes <= 0;
                const stripeClass = unfit
                  ? 'cue-stripe-danger'
                  : soldOut
                    ? ''
                    : !lot.inspection_grade || vessel?.has_active_society_loan
                      ? 'cue-stripe-amber'
                      : 'cue-stripe-aqua';
                return (
                  <button
                    key={lot.lot_id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => handleSelectLot(lot.lot_id)}
                    className={`harbour-press harbour-hover-lift min-h-[58px] p-2.5 rounded-[var(--radius-control)] border text-left transition-colors cursor-pointer flex flex-col gap-1 ${stripeClass} ${
                      selected
                        ? 'bg-[var(--brand-soft)] border-[var(--brand)] ring-1 ring-[var(--brand)]'
                        : unfit
                        ? 'bg-[var(--danger-bg)]/55 border-[var(--danger)]/40 hover:border-[var(--danger)]'
                        : soldOut
                        ? 'bg-[var(--bg-surface)]/65 border-[var(--border-hair)] opacity-65'
                        : 'bg-[var(--bg-surface)] border-[var(--border-hair)] shadow-[var(--shadow-btn)] hover:border-[var(--navy-300)]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          aria-hidden="true"
                          className={`w-3.5 h-3.5 rounded-full border shrink-0 flex items-center justify-center ${
                            selected
                              ? 'border-[var(--brand)] bg-[var(--brand)]'
                              : 'border-[var(--control-border)] bg-white'
                          }`}
                        >
                          {selected && <span className="w-1.5 h-1.5 rounded-full bg-white" />}
                        </span>
                        <span className="w-7 h-7 rounded-[6px] bg-white border border-[var(--border-hair)] inline-flex items-center justify-center shrink-0">
                          <SpeciesGlyph code={`${sp?.code ?? ''} ${sp?.name_en ?? ''}`} size={18} />
                        </span>
                        <div className="min-w-0">
                          <div className="text-[13px] font-semibold text-[var(--text-primary)] truncate">
                            {sp?.name_en ?? lot.species_id}
                          </div>
                          <div className="text-[11px] font-mono-code text-[var(--text-muted)] truncate">
                            {lot.lot_code}
                            {sp ? ` · ${extractManglishName(sp.name_ml, sp.code)}` : ''}
                          </div>
                        </div>
                      </div>
                      <span className="text-right shrink-0">
                        <span className="block text-xs font-bold font-mono-code tabular-nums text-[var(--text-primary)]">
                          {lot.available_boxes}/{lot.total_boxes}
                        </span>
                        <span className="block text-[10px] font-medium text-[var(--text-muted)]">
                          {t('dockside.boxes')}
                        </span>
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px] text-[var(--text-secondary)]">
                      <span className="font-mono-code tabular-nums">
                        {formatKgFromGrams(lot.available_grams)} · {t('pit.floorLabel')}{' '}
                        {formatInrFromPaise(sp?.floor_price_paise_per_kg ?? '0')}/kg
                      </span>
                      <span className="flex items-center gap-1.5">
                        {vessel?.has_active_society_loan && (
                          <span className="font-semibold text-[var(--warning)]">{t('pit.loanTied')}</span>
                        )}
                        {unfit ? (
                          <span className="font-semibold text-[var(--danger-fg)]">
                            {t('pit.rejectedUnfit')}
                          </span>
                        ) : soldOut ? (
                          <span className="font-semibold text-[var(--text-muted)]">{t('pit.soldOut')}</span>
                        ) : !lot.inspection_grade ? (
                          <span className="font-semibold text-[var(--warning)]">{t('pit.awaitingQc')}</span>
                        ) : null}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
            )}
            {openLotsHasMore && (
              <div className="mt-2.5 flex items-center justify-between gap-2 pt-2 border-t border-[var(--border-hair)]">
                <span className="text-[11px] font-mono-code text-[var(--text-muted)]">
                  Showing {mergedLots.length}
                  {totalOpenLotsCount != null ? ` of ${totalOpenLotsCount}` : ''} open lots
                </span>
                <Button
                  size="sm"
                  variant="secondary"
                  loading={loadingMoreLots}
                  data-testid="pit-load-more-lots-btn"
                  onClick={() => void handleLoadMoreOpenLots()}
                >
                  Load more open lots
                </Button>
              </div>
            )}
          </Card>

          {/* Step 2: Buyer Paddle Cards + Big Box Stepper */}
          <Card title={t('workspaces.pitBuyerPaddle')}>
            <div className="flex flex-col gap-4">
              <div
                role="radiogroup"
                aria-label="Winning buyer paddle"
                data-testid="pit-buyer-picker"
                className="p-2 rounded-[var(--radius-panel)] bg-[var(--bg-sunken)]/75 grid grid-cols-1 sm:grid-cols-2 gap-2"
              >
                {data.buyers.length === 0 ? (
                  <div className="col-span-full py-4 px-3 flex flex-col items-center gap-2 text-center">
                    <p className="text-xs text-[var(--text-muted)]">
                      No wholesale buyers registered yet — add buyer paddles in Harbour &amp; Ledger → Masterdata.
                    </p>
                    {onNavigateWorkspace && (
                      <Button type="button" size="sm" variant="secondary" onClick={() => onNavigateWorkspace('harbour')}>
                        Add Buyers in Masterdata →
                      </Button>
                    )}
                  </div>
                ) : data.buyers.map((b) => {
                  const avail =
                    BigInt(b.escrow_balance_paise) +
                    BigInt(b.approved_credit_paise) -
                    BigInt(b.unsettled_payables_paise) -
                    BigInt(b.active_holds_paise);
                  const dues = BigInt(b.unsettled_payables_paise || '0');
                  const selected = b.buyer_id === selectedBuyerId;
                  const buyerCue =
                    avail <= 0n
                      ? 'cue-stripe-danger'
                      : dues > 0n
                        ? 'cue-stripe-amber'
                        : 'cue-stripe-aqua';
                  return (
                    <button
                      key={b.buyer_id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => setSelectedBuyerId(b.buyer_id)}
                      className={`harbour-press harbour-hover-lift min-h-[48px] p-2 rounded-[var(--radius-control)] border text-left transition-colors cursor-pointer flex items-center justify-between gap-2 ${buyerCue} ${
                        selected
                          ? 'bg-[var(--brand-soft)] border-[var(--brand)] ring-1 ring-[var(--brand)]'
                          : 'bg-[var(--bg-surface)] border-[var(--border-hair)] shadow-[var(--shadow-btn)] hover:border-[var(--navy-300)]'
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span
                          className={`h-8 min-w-[40px] px-2 rounded-[6px] font-mono-code font-bold text-xs inline-flex items-center justify-center shrink-0 ${
                            selected
                              ? 'bg-[var(--brand)] text-white shadow-[var(--shadow-btn-primary)]'
                              : 'bg-white border border-[var(--border-hair)] text-[var(--text-primary)]'
                          }`}
                        >
                          #{b.paddle_no}
                        </span>
                        <div className="min-w-0">
                          <div className="text-[13px] font-semibold text-[var(--text-primary)] truncate">
                            {b.buyer_name}
                          </div>
                          <div className="text-[11px] font-mono-code tabular-nums text-[var(--text-muted)] truncate">
                            Limit {formatInrFromPaise(avail)}
                          </div>
                        </div>
                      </div>
                      <span
                        aria-hidden="true"
                        className={`w-3.5 h-3.5 rounded-full border shrink-0 flex items-center justify-center ${
                          selected
                            ? 'border-[var(--brand)] bg-[var(--brand)]'
                            : 'border-[var(--control-border)] bg-white'
                        }`}
                      >
                        {selected && <span className="w-1.5 h-1.5 rounded-full bg-white" />}
                      </span>
                    </button>
                  );
                })}
              </div>

              {/* Box Count Stepper */}
              <div className="pt-3 border-t border-[var(--border-hair)] flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                <div>
                  <div className="text-xs font-semibold text-[var(--text-secondary)]">
                    {t('pit.boxesToAllocate')}
                  </div>
                  <div className="text-[11.5px] text-[var(--text-muted)] font-mono-code tabular-nums">
                    {currentLot
                      ? `${currentLot.available_boxes} ${t('pit.availableLabel')} · ${formatKgFromGrams(
                          salePreview?.gramsAllocated ?? 0n
                        )} ${t('pit.selectedLabel')}`
                      : ''}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    aria-label="Decrease boxes"
                    onClick={() =>
                      setBoxesRequested(String(clampBoxCount(numericBoxes - 1, maxBoxes)))
                    }
                    className="harbour-press harbour-hit-target w-8 h-8 rounded-[var(--radius-control)] bg-[var(--bg-surface)] border border-[var(--control-border)] text-[var(--brand)] hover:bg-[var(--btn-surface-hover)] hover:border-[var(--navy-300)] shadow-[var(--shadow-btn)] inline-flex items-center justify-center cursor-pointer transition-colors"
                  >
                    <Minus className="w-3.5 h-3.5" />
                  </button>
                  <input
                    type="number"
                    aria-label="Boxes to allocate"
                    min={1}
                    max={maxBoxes}
                    value={boxesRequested}
                    onChange={(e) => setBoxesRequested(e.target.value)}
                    className="w-14 h-8 text-center font-mono-code text-[13px] font-bold tabular-nums rounded-[var(--radius-control)] bg-white border border-[var(--control-border)] text-[var(--text-primary)] transition-colors"
                  />
                  <button
                    type="button"
                    aria-label="Increase boxes"
                    onClick={() =>
                      setBoxesRequested(String(clampBoxCount(numericBoxes + 1, maxBoxes)))
                    }
                    className="harbour-press harbour-hit-target w-8 h-8 rounded-[var(--radius-control)] bg-[var(--bg-surface)] border border-[var(--control-border)] text-[var(--brand)] hover:bg-[var(--btn-surface-hover)] hover:border-[var(--navy-300)] shadow-[var(--shadow-btn)] inline-flex items-center justify-center cursor-pointer transition-colors"
                  >
                    <Plus className="w-3.5 h-3.5" />
                  </button>
                  <div className="flex items-center gap-1.5 ml-1">
                    {[1, 2, maxBoxes]
                      .filter((v, idx, arr) => v >= 1 && arr.indexOf(v) === idx)
                      .map((preset) => (
                        <Button
                          key={preset}
                          size="sm"
                          variant={numericBoxes === preset ? 'primary' : 'outline'}
                          onClick={() => setBoxesRequested(String(preset))}
                        >
                          {preset === maxBoxes && maxBoxes > 2
                            ? `${t('pit.allLabel')} (${maxBoxes})`
                            : `${preset}`}
                        </Button>
                      ))}
                  </div>
                </div>
              </div>
            </div>
          </Card>

          {/* Secondary / Advanced Pit Options Collapsed by Default */}
          <Disclosure
            open={
              advancedOptionsOpen ||
              auctionMode === 'HMS_DIRECT_TAKEOVER' ||
              fencingToken !== liveSessionToken
            }
            onToggle={() => setAdvancedOptionsOpen((prev) => !prev)}
            title={t('workspaces.pitMoreOptions')}
            summary={`${currentLicence?.auctioneer_name ?? 'Auctioneer'} · Lease #${fencingToken}`}
            testId="pit-advanced-options-disclosure"
          >
            <div className="flex flex-col gap-3.5">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <Select
                  label="Auction mode"
                  dockSize
                  value={auctionMode}
                  onChange={(e) => setAuctionMode(e.target.value as AuctionMode)}
                  options={AUCTION_MODE_OPTIONS}
                />

                <Select
                  label="Licensed auctioneer"
                  dockSize
                  value={selectedLicenceId}
                  onChange={(e) => setSelectedLicenceId(e.target.value)}
                  options={data.licences.map((lic) => ({
                    value: lic.licence_id,
                    label: `${lic.auctioneer_name} (${humanizeCode(lic.status)})`,
                  }))}
                />
              </div>

              {auctionMode === 'HMS_DIRECT_TAKEOVER' && (
                <Input
                  label="Government permission reference"
                  value={govPermissionRef}
                  onChange={(e) => setGovPermissionRef(e.target.value)}
                  mono
                />
              )}

              <div
                data-testid="pit-session-lease-panel"
                className="p-3.5 rounded-[var(--radius-control)] bg-[var(--bg-sunken)] border border-[var(--border-hair)] flex flex-col gap-2.5 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="font-bold text-[var(--text-secondary)] flex items-center gap-1.5">
                    <ShieldCheck className="w-4 h-4 text-[var(--brand)]" />
                    <span>Pre-flight checks &amp; Pit Leader Lease</span>
                  </div>
                  <Badge
                    tone={activeSession?.status === 'CLOSED' ? 'warn' : 'ok'}
                    label={activeSession?.status ?? 'OPEN'}
                  />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[var(--text-secondary)]">
                  <div className="flex items-center gap-1.5">
                    <CheckCircle2 className="w-3.5 h-3.5 text-[var(--brand)] shrink-0" />
                    <span>
                      Licence: <strong>{humanizeCode(currentLicence?.status ?? 'ACTIVE')}</strong>{' '}
                      (until {currentLicence?.valid_until})
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <CheckCircle2 className="w-3.5 h-3.5 text-[var(--brand)] shrink-0" />
                    <span>
                      Vessel:{' '}
                      <strong>
                        {currentVessel?.has_active_society_loan
                          ? 'Society loan tied'
                          : 'Free vessel'}
                      </strong>
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Timer className="w-3.5 h-3.5 text-[var(--brand)] shrink-0" />
                    <span>
                      Leader: <strong className="font-mono-code">{activeSession?.leader_device_id ?? 'PIT-TAB-01'}</strong> · Token <strong>#{fencingToken}</strong>
                    </span>
                  </div>
                  <div>
                    <button
                      type="button"
                      data-testid="pit-toggle-stale-token-btn"
                      onClick={() => {
                        const staleVal = String(Math.max(1, Number(liveSessionToken) - 1));
                        setFencingToken((prev) =>
                          prev === liveSessionToken ? staleVal : liveSessionToken
                        );
                      }}
                      className="underline font-semibold text-[var(--brand)] cursor-pointer"
                    >
                      {fencingToken === liveSessionToken
                        ? `Test stale tablet token (#${Math.max(1, Number(liveSessionToken) - 1)})`
                        : `Restore live leader token (#${liveSessionToken})`}
                    </button>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-[var(--border-hair)]">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={leaseBusy || activeSession?.status === 'CLOSED'}
                    data-testid="pit-renew-lease-btn"
                    onClick={() => void handleAcquireOrRenewLease({ forceTakeover: false })}
                  >
                    Renew Lease
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={leaseBusy || activeSession?.status === 'CLOSED'}
                    data-testid="pit-takeover-lease-btn"
                    onClick={() => {
                      const failoverDevice = `PIT-FAILOVER-${Math.floor(10 + Math.random() * 89)}`;
                      void handleAcquireOrRenewLease({
                        deviceId: failoverDevice,
                        forceTakeover: true,
                      });
                    }}
                  >
                    Failover Takeover (+1 Token)
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={leaseBusy || activeSession?.status === 'CLOSED'}
                    data-testid="pit-close-session-btn"
                    onClick={() => {
                      setLeaseBusy(true);
                      void closeAuctionSession(activeSessionId, {
                        reason: 'Pit clearing completed by operator',
                        releaseOpenFloorHolds: true,
                      })
                        .then(async (res) => {
                          await onRefresh();
                          setFeedback({
                            tone: 'ok',
                            title: `Session ${res.sessionId} closed`,
                            msg: `${res.summary.allocationCount} allocations cleared (${formatInrFromPaise(res.summary.grossHammerPaise)} gross). Released ${res.releasedHolds.releasedBids} open floor bid holds.${
                              res.unsoldSummary && res.unsoldSummary.unsoldLotsCount > 0
                                ? ` Unsold: ${res.unsoldSummary.unsoldLotsCount} lots (${res.unsoldSummary.unsoldBoxesTotal} boxes, ${res.unsoldSummary.policy}).`
                                : ''
                            }`,
                          });
                        })
                        .catch((err: unknown) => {
                          setFeedback({
                            tone: 'danger',
                            title: 'Session close failed',
                            msg: err instanceof Error ? err.message : 'Unable to close session.',
                          });
                        })
                        .finally(() => setLeaseBusy(false));
                    }}
                  >
                    Close Session &amp; Release Holds
                  </Button>
                </div>
              </div>
            </div>
          </Disclosure>
        </div>

        {/* Right Column: Active Lot Live Summary + Numeric Keypad + One-Tap Confirm */}
        <div className="lg:col-span-5 flex flex-col gap-3 lg:sticky lg:top-20">
          {currentLot && salePreview && (
            <section
              aria-label="Active lot sale summary"
              data-testid="pit-active-lot-card"
              className={`rounded-[var(--radius-card)] bg-[var(--bg-surface)] border border-[var(--border-hair)] shadow-[var(--shadow-card)] p-5 flex flex-col gap-3 ${
                isLotBlocked
                  ? 'cue-stripe-danger'
                  : salePreview.floorStatus === 'BELOW'
                    ? 'cue-stripe-amber'
                    : 'cue-stripe-aqua'
              }`}
            >
              <div className="flex items-start justify-between gap-2.5">
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="w-9 h-9 rounded-[var(--radius-control)] bg-[var(--brand-soft)] border border-[var(--tint-soft-border)] inline-flex items-center justify-center shrink-0">
                    <SpeciesGlyph
                      code={`${currentSpecies?.code ?? ''} ${currentSpecies?.name_en ?? ''}`}
                      size={20}
                    />
                  </span>
                  <div className="min-w-0">
                    <div className="text-[14px] font-bold text-[var(--text-primary)] tracking-[-0.01em] truncate">
                      {currentSpecies?.name_en ?? currentLot.species_id}
                    </div>
                    <div className="text-[11.5px] font-mono-code text-[var(--text-muted)] truncate">
                      {currentLot.lot_code} · {currentVessel?.vessel_name_en ?? ''}
                    </div>
                  </div>
                </div>
                <Badge
                  tone={
                    isLotBlocked
                      ? 'danger'
                      : salePreview.floorStatus === 'BELOW'
                      ? 'warn'
                      : 'ok'
                  }
                  label={
                    isLotBlocked
                      ? t('pit.rejectedUnfit')
                      : salePreview.floorStatus === 'BELOW'
                      ? t('workspaces.pitBelowFloor')
                      : salePreview.floorStatus === 'AT'
                      ? t('workspaces.pitAtFloor')
                      : t('workspaces.pitAboveFloor')
                  }
                />
              </div>

              <div className="pt-2.5 border-t border-[var(--border-hair)] flex items-baseline justify-between gap-3">
                <div>
                  <div className="text-[11.5px] font-medium text-[var(--text-muted)]">
                    {t('workspaces.pitLiveTotal')}
                  </div>
                  <div
                    data-testid="pit-live-hammer-total"
                    className="text-xl sm:text-2xl font-bold tabular-nums tracking-[-0.02em] text-[var(--text-primary)] leading-tight"
                  >
                    {formatInrFromPaise(salePreview.hammerPaise)}
                  </div>
                </div>
                <div className="text-right text-[11.5px] font-medium tabular-nums text-[var(--text-secondary)] shrink-0">
                  <div>
                    {numericBoxes} {numericBoxes === 1 ? 'box' : 'boxes'} · {formatKgFromGrams(salePreview.gramsAllocated)}
                  </div>
                  <div className="text-[var(--text-muted)]">
                    {t('pit.floorLabel')} {formatInrFromPaise(currentSpecies?.floor_price_paise_per_kg ?? '0')}/kg
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 text-xs text-[var(--text-secondary)] bg-[var(--bg-tint)] border border-[var(--tint-soft-border)] rounded-[var(--radius-control)] px-3 py-2.5">
                <span className="min-w-0 truncate">
                  {t('pit.buyerLabel')}: <strong className="text-[var(--text-primary)]">#{currentBuyer?.paddle_no}</strong> {currentBuyer?.buyer_name}
                </span>
                <span className="font-bold tabular-nums text-[var(--decor-aqua)] shrink-0">
                  {t('pit.fisherShareLabel')}: {formatInrFromPaise(salePreview.fishermanNetPaise)}
                </span>
              </div>

              {isCurrentLotOnBlock && (
                <div
                  data-testid="pit-on-block-banner"
                  className="animate-tab-panel-in flex items-center justify-between gap-2 text-xs font-semibold text-[var(--brand-fg)] bg-[var(--brand)] rounded-[var(--radius-control)] px-3 py-1.5"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <Radio className="w-3.5 h-3.5 shrink-0" />
                    <span>LIVE ON HARBOUR TV &amp; BUYER TERMINALS</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => setTvBoardOpen(true)}
                    className="underline cursor-pointer shrink-0"
                  >
                    Open TV
                  </button>
                </div>
              )}

              {auctionMode === 'DUTCH_CLOCK' && (
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs bg-[var(--bg-surface)] border border-[var(--border-hair)] rounded-[var(--radius-control)] px-3 py-2">
                  <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                    <Timer className="w-3.5 h-3.5 text-[var(--brand)] shrink-0" />
                    {activeDutchTick ? (
                      <span className="tabular-nums">
                        Dutch Clock: <strong>{formatInrFromPaise(activeDutchTick.currentPricePaise)}/kg</strong>
                        {activeDutchTick.reachedFloor ? ' (at floor)' : ''}
                      </span>
                    ) : (
                      <span>Dutch Clock ready to broadcast</span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    {activeDutchTick ? (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          setBidPriceRupeesPerKg(
                            String(Math.round(Number(activeDutchTick.currentPricePaise) / 100))
                          )
                        }
                      >
                        Lock Rate
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={broadcasting}
                      onClick={() => void handleBroadcastCurrentLot('DUTCH_CLOCK')}
                    >
                      {activeDutchTick ? 'Restart Clock' : 'Start Clock'}
                    </Button>
                  </div>
                </div>
              )}

              {activeLotBids.length > 0 && (
                <div
                  data-testid="pit-incoming-bids-strip"
                  className="animate-tab-panel-in rounded-[var(--radius-control)] bg-[var(--bg-surface)] border border-[var(--border-hair)] p-2.5 flex flex-col gap-2"
                >
                  <div className="flex items-center justify-between text-[11px] font-semibold text-[var(--text-secondary)]">
                    <span className="inline-flex items-center gap-1">
                      <Zap className="w-3.5 h-3.5 text-[var(--brand)]" />
                      Incoming Live Buyer Bids ({activeLotBids.length})
                    </span>
                    <span className="text-[var(--text-muted)]">1-tap to load</span>
                  </div>
                  <div className="flex flex-col gap-1.5">
                    {activeLotBids.slice(0, 3).map((bid) => (
                      <div
                        key={bid.bidId}
                        className="flex items-center justify-between gap-2 text-xs bg-[var(--bg-sunken)]/70 rounded-[var(--radius-control)] px-2.5 py-1.5"
                      >
                        <div className="min-w-0 truncate">
                          <span className="font-bold text-[var(--text-primary)]">
                            #{bid.paddleNo} {bid.buyerName}
                          </span>
                          <span className="text-[var(--text-secondary)] tabular-nums">
                            {' '}· {formatInrFromPaise(bid.pricePerKgPaise)}/kg · {bid.boxesRequested} box
                            {bid.holdPaise ? ` · Hold ${formatInrFromPaise(bid.holdPaise)}` : ''}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={cancellingBidId === bid.bidId}
                            data-testid={`cancel-floor-bid-${bid.bidId}`}
                            onClick={() => {
                              setCancellingBidId(bid.bidId);
                              void cancelLiveBid(bid.bidId)
                                .then(async (res) => {
                                  await onRefresh();
                                  setFeedback({
                                    tone: 'info',
                                    title: `Released hold for #${bid.paddleNo}`,
                                    msg: `Cancelled bid and released ${formatInrFromPaise(res.releasedHoldPaise)} buyer credit hold.`,
                                  });
                                })
                                .catch((err: unknown) => {
                                  setFeedback({
                                    tone: 'danger',
                                    title: 'Could not cancel bid',
                                    msg: err instanceof Error ? err.message : 'Bid cancellation failed.',
                                  });
                                })
                                .finally(() => setCancellingBidId(null));
                            }}
                          >
                            Cancel
                          </Button>
                          <Button
                            size="sm"
                            variant="primary"
                            data-testid={`accept-floor-bid-${bid.bidId}`}
                            onClick={() => {
                              setSelectedBuyerId(bid.buyerId);
                              setBoxesRequested(String(clampBoxCount(bid.boxesRequested, maxBoxes)));
                              setBidPriceRupeesPerKg(
                                String(Math.round(Number(BigInt(bid.pricePerKgPaise)) / 100))
                              );
                              setFeedback({
                                tone: 'info',
                                title: `Loaded bid from #${bid.paddleNo}`,
                                msg: `${formatInrFromPaise(bid.pricePerKgPaise)}/kg for ${bid.boxesRequested} boxes ready — tap Hammer to confirm.`,
                              });
                            }}
                          >
                            Accept Bid
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {isLotBlocked && (
                <div className="flex items-center gap-2 text-xs font-semibold text-[var(--danger-fg)] bg-[var(--danger-bg)] rounded-[var(--radius-control)] px-3 py-2">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>This lot failed quality inspection and cannot be sold.</span>
                </div>
              )}
            </section>
          )}

          {(() => {
            const blocker: {
              surfaceClass: string;
              title: string;
              msg: string;
              ctaLabel?: string;
              ctaTarget?: WorkspaceId;
            } | null =
              mergedLots.length === 0
                ? {
                    surfaceClass: 'cue-surface-amber cue-stripe-amber',
                    title: 'No landed lots available yet',
                    msg: 'Weigh and tag catch first so lots appear on the auction floor.',
                    ctaLabel: 'Go to Weigh Catch →',
                    ctaTarget: 'weighing',
                  }
                : data.buyers.length === 0
                  ? {
                      surfaceClass: 'cue-surface-amber cue-stripe-amber',
                      title: 'Add at least 1 buyer paddle',
                      msg: 'Register a wholesale buyer in Harbour Masterdata before recording sales.',
                      ctaLabel: 'Add Buyer →',
                      ctaTarget: 'harbour',
                    }
                  : data.licences.length === 0
                    ? {
                        surfaceClass: 'cue-surface-amber cue-stripe-amber',
                        title: 'Add active auctioneer licence',
                        msg: 'Issue an active auctioneer licence in Harbour Masterdata to authorize sales.',
                        ctaLabel: 'Add Licence →',
                        ctaTarget: 'harbour',
                      }
                    : isLotBlocked
                      ? {
                          surfaceClass: 'cue-surface-danger cue-stripe-danger',
                          title: 'Lot quarantined — sale blocked',
                          msg: 'This lot failed Quality Check and cannot be hammered. Pick a Cobalt-cleared lot on the left.',
                          ctaLabel: 'Open Quality Check →',
                          ctaTarget: 'inspector',
                        }
                      : isLotSoldOut
                        ? {
                            surfaceClass: 'cue-surface-amber cue-stripe-amber',
                            title: 'Lot completely allocated',
                            msg: '0 boxes left on this lot. Pick another available lot on the left.',
                          }
                        : currentLot && !currentLot.inspection_grade
                          ? {
                              surfaceClass: 'cue-surface-amber cue-stripe-amber',
                              title: 'Cold-chain QC still pending',
                              msg: 'Recommended: verify temperature & freshness in Quality Check before hammering.',
                              ctaLabel: 'Open Quality Check →',
                              ctaTarget: 'inspector',
                            }
                          : null;

            const hammerDisabled =
              leaseLost ||
              !fencingToken ||
              Number(fencingToken) <= 0 ||
              !currentLot ||
              isLotBlocked ||
              isLotSoldOut ||
              data.buyers.length === 0 ||
              data.licences.length === 0;

            return (
              <>
                {leaseLost && (
                  <div
                    data-testid="pit-lease-lost-banner"
                    className="p-3.5 rounded-[var(--radius-control)] border cue-surface-danger cue-stripe-danger flex flex-col gap-2 text-xs"
                  >
                    <div className="font-bold">Lease lost — re-acquire to allocate</div>
                    <p className="opacity-90 leading-snug">
                      {leaseLostReason || 'This terminal no longer holds an active session lease. Lot allocation is blocked until you re-acquire.'}
                    </p>
                    <div className="pt-0.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        loading={leaseBusy}
                        data-testid="pit-reacquire-lease-btn"
                        onClick={() => void handleAcquireOrRenewLease({ forceTakeover: false })}
                      >
                        Re-acquire lease
                      </Button>
                    </div>
                  </div>
                )}

                {blocker && (
                  <div
                    data-testid="pit-readiness-banner"
                    className={`p-3.5 rounded-[var(--radius-control)] border flex flex-col gap-2 text-xs ${blocker.surfaceClass}`}
                  >
                    <div className="font-bold">{blocker.title}</div>
                    <p className="opacity-90 leading-snug">{blocker.msg}</p>
                    {blocker.ctaLabel && blocker.ctaTarget && onNavigateWorkspace && (
                      <div className="pt-0.5">
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          onClick={() => onNavigateWorkspace(blocker.ctaTarget!)}
                        >
                          {blocker.ctaLabel}
                        </Button>
                      </div>
                    )}
                  </div>
                )}

                <Card
                  title={t('pit.bidAndConfirmTitle')}
                  actions={
                    <label className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)] cursor-pointer select-none">
                      <input
                        type="checkbox"
                        data-testid="pit-auto-next-toggle"
                        checked={autoNextLot}
                        onChange={(e) => setAutoNextLot(e.target.checked)}
                      />
                      <span>Auto-Next Lot</span>
                    </label>
                  }
                >
                  <div className="flex flex-col gap-3">
                    <Keypad
                      value={bidPriceRupeesPerKg}
                      onChange={setBidPriceRupeesPerKg}
                      onQuickIncrement={(delta) =>
                        setBidPriceRupeesPerKg((prev) => String(Math.max(0, (Number(prev) || 0) + delta)))
                      }
                    />

                    <Button
                      variant="primary"
                      size="dock"
                      data-testid="pit-confirm-hammer-btn"
                      loading={submitting}
                      disabled={hammerDisabled}
                      icon={<Gavel className="w-4 h-4" />}
                      onClick={handleConfirmAllocation}
                      className="w-full"
                    >
                      {t('workspaces.pitConfirmBtn')}
                    </Button>
                  </div>
                </Card>
              </>
            );
          })()}
        </div>
      </div>

      {/* Confirmed Allocations Table */}
      <Card
        title={t('workspaces.pitAllocationsTitle')}
        subtitle={t('pit.allocationsSubtitle')}
        actions={
          allocationSelection.archivedInDatasetCount > 0 ? (
            <Button
              variant="outline"
              size="sm"
              data-testid="restore-archived-pit-allocations-btn"
              icon={<ArchiveRestore className="w-3.5 h-3.5" />}
              onClick={() => {
                const restored = allocationSelection.restoreArchived();
                if (restored > 0) {
                  setFeedback({
                    tone: 'info',
                    title: `Restored ${restored} archived ${
                      restored === 1 ? 'allocation' : 'allocations'
                    }`,
                    msg: 'All archived pit allocations are visible again.',
                  });
                }
              }}
            >
              Restore {allocationSelection.archivedInDatasetCount} archived
            </Button>
          ) : undefined
        }
      >
        <DataTable
          caption="Confirmed Pit Sale Allocations"
          columns={allocColumns}
          rows={allocationSelection.visibleRows}
          loading={refreshing || submitting}
          getRowKey={getAllocationRowId}
          selectedRowKeys={allocationSelection.selectedIds}
          onToggleRowSelection={allocationSelection.toggleRow}
          onToggleSelectAll={allocationSelection.toggleSelectAll}
          selectionAriaLabel="Select allocation"
        />
      </Card>

      <Modal
        open={Boolean(saleSlipAlloc)}
        onClose={() => setSaleSlipAlloc(null)}
        title={t('slips.saleSlip')}
        description="Audited dockside commercial sale memorandum with QR verification"
        footer={
          <>
            <Button variant="outline" onClick={() => setSaleSlipAlloc(null)}>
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
        {saleSlipAlloc &&
          (() => {
            const lot = data.lots.find((l) => l.lot_id === saleSlipAlloc.lot_id);
            const buyer = data.buyers.find((b) => b.buyer_id === saleSlipAlloc.buyer_id);
            const sp = data.species.find((s) => s.species_id === lot?.species_id);
            return (
              <div className="flex flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2 print:hidden">
                  <div className="flex items-center gap-1.5">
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
                  <label className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={isReprint}
                      onChange={(e) => setIsReprint(e.target.checked)}
                    />
                    <span>{t('actions.reprint')}</span>
                  </label>
                </div>
                <DocksidePrintSlip
                  slipType="BUYER_SALE_SLIP"
                  printFormat={slipFormat}
                  isReprint={isReprint}
                  harbourName={data.tenant?.name_en ?? 'Munambam Harbour'}
                  referenceNo={saleSlipAlloc.allocation_id}
                  timestampIso={saleSlipAlloc.created_at}
                  items={[
                    {
                      label: t('dockside.lotCode'),
                      value: lot?.lot_code ?? saleSlipAlloc.lot_id,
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
                    {
                      label: t('dockside.boxes'),
                      value: `${saleSlipAlloc.boxes_allocated} boxes (${formatKgFromGrams(
                        saleSlipAlloc.grams_allocated
                      )})`,
                    },
                    { label: 'Journal', value: saleSlipAlloc.journal_id },
                  ]}
                  summaryRows={[
                    {
                      label: t('dockside.hammerAmount'),
                      value: formatInrFromPaise(saleSlipAlloc.hammer_paise),
                    },
                    {
                      label: 'Buyer Total Payable',
                      value: formatInrFromPaise(saleSlipAlloc.buyer_payable_paise),
                      bold: true,
                    },
                  ]}
                  qrPayload={`HARBOUROS|SALE|${saleSlipAlloc.allocation_id}|${saleSlipAlloc.journal_id}`}
                />
              </div>
            );
          })()}
      </Modal>

      <BarcodeScannerModal
        isOpen={scannerOpen}
        onClose={() => setScannerOpen(false)}
        onScanSuccess={handleLotQrScan}
        title={t('actions.scanLotQr')}
        placeholder="e.g. LOT-2026-001"
      />

      <HarbourTvBoardModal
        open={tvBoardOpen}
        onClose={() => setTvBoardOpen(false)}
        data={data}
        floor={floor}
        fallbackLotId={currentLot?.lot_id ?? null}
      />
    </div>
  );
};
