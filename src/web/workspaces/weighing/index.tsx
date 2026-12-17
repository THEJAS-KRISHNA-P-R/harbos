import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bluetooth,
  Cable,
  QrCode,
  Scale,
  Printer,
  RefreshCw,
  ShieldAlert,
  ScanLine,
  ArchiveRestore,
  Calculator,
  Ship,
} from 'lucide-react';
import {
  Button,
  Card,
  Badge,
  Metric,
  Input,
  Select,
  Disclosure,
  SpeciesTile,
  SpeciesGlyph,
  ConnectivityBadge,
  DataTable,
  Modal,
  Toast,
  WorkspaceSkeleton,
  type DataTableColumn,
} from '@web/ui/index.tsx';
import {
  apiRequest,
  formatInrFromPaise,
  formatKgFromGrams,
  type BootstrapData,
  type LotRow,
} from '@web/lib/api.ts';
import { extractManglishName } from '@web/lib/ui-formatters.ts';
import type { SubmitWeighingPayload } from '@web/lib/offline-queue.ts';
import type { WorkspaceId } from '@shared/contracts/rbac.ts';
import { BulkActionToolbar } from '@web/app/components/BulkActionToolbar.tsx';
import { useBulkSelection } from '@web/app/components/useBulkSelection.ts';
import { useI18n } from '@web/i18n/index.tsx';
import { DocksidePrintSlip } from '@web/shared/DocksidePrintSlip.tsx';
import { BarcodeScannerModal } from '@web/shared/BarcodeScannerModal.tsx';
import {
  connectBluetoothDockScale,
  connectSerialDockScale,
  detectScaleHardwareCapabilities,
  type ScaleReading,
} from '@web/lib/hardware-scale.ts';
import { CrateTareCalculatorPanel } from './CrateTareCalculatorPanel.tsx';
import { LiveScaleReadout } from './LiveScaleReadout.tsx';
import {
  beginWeightSettle,
  commitWeightLock,
  createInitialScaleState,
  ingestHardwareScalePacket,
  sanitizeGrams,
  type ScaleStabilizerState,
} from '@web/lib/scale-stabilizer.ts';

const getWeighingLotRowId = (r: LotRow): string => r.lot_id;

interface QueuedLotCommand {
  commandId: string;
  vesselId: string;
  speciesId: string;
  totalBoxes: number;
  netGrams: string;
  createdAt: string;
}

export const WeighingWorkspace: React.FC<{
  data: BootstrapData;
  token: string;
  loading?: boolean;
  refreshing?: boolean;
  browserOnline?: boolean;
  queuedWeighingCount?: number | undefined;
  onQueueWeighingAction?: ((payload: SubmitWeighingPayload, label: string) => void) | undefined;
  onReplayQueue?: (() => Promise<void>) | undefined;
  onNavigateWorkspace?: ((ws: WorkspaceId) => void) | undefined;
  onRefresh: () => Promise<void>;
}> = ({
  data,
  token,
  loading = false,
  refreshing = false,
  browserOnline = true,
  queuedWeighingCount,
  onQueueWeighingAction,
  onReplayQueue,
  onNavigateWorkspace,
  onRefresh,
}) => {
  const { t } = useI18n();
  const tenantScope = data.tenant?.tenant_id ?? 'TEN-MUN';
  const lotSelection = useBulkSelection({
    rows: data.lots,
    getRowId: getWeighingLotRowId,
    archiveScopeKey: `${tenantScope}.weighing.lots`,
  });
  const [selectedVesselId, setSelectedVesselId] = useState(data.vessels[0]?.vessel_id ?? 'VSL-01');
  const [selectedSpeciesId, setSelectedSpeciesId] = useState(data.species[0]?.species_id ?? 'SPC-01');
  const [weightSource, setWeightSource] = useState<'BLE_SCALE' | 'MANUAL'>('BLE_SCALE');
  const [totalBoxes, setTotalBoxes] = useState('6');
  const [netKgInput, setNetKgInput] = useState('150');
  const [coreTempC, setCoreTempC] = useState('1.8');
  const canSimulateOffline = !import.meta.env.PROD && Boolean(data.demoMode);
  const [supervisorPin, setSupervisorPin] = useState(canSimulateOffline ? '1234' : '');
  const [simulateOffline, setSimulateOffline] = useState(false);
  const isOfflineMode = !browserOnline || (canSimulateOffline && simulateOffline);
  const [offlineQueue, setOfflineQueue] = useState<QueuedLotCommand[]>([]);
  const effectiveQueuedCount = onQueueWeighingAction
    ? (queuedWeighingCount ?? 0)
    : offlineQueue.length;
  const [submitting, setSubmitting] = useState(false);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [printFormat, setPrintFormat] = useState<'58mm' | '80mm'>('80mm');
  const [isReprint, setIsReprint] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'warn' | 'danger' | 'info'; title: string; msg: string } | null>(null);
  const [stickerModalLot, setStickerModalLot] = useState<{
    lotId: string;
    lotCode: string;
    vesselName: string;
    speciesName: string;
    boxes: number;
    netGrams: string;
    qrSignature: string;
    createdAt: string;
  } | null>(null);
  const [scaleDeviceName, setScaleDeviceName] = useState<string | null>(null);
  const [lastScaleReading, setLastScaleReading] = useState<ScaleReading | null>(null);
  const [scaleState, setScaleState] = useState<ScaleStabilizerState>(() =>
    createInitialScaleState(150)
  );
  const [settleTriggerSeq, setSettleTriggerSeq] = useState(0);
  const [tarePanelOpen, setTarePanelOpen] = useState(false);
  const [hardwareOpen, setHardwareOpen] = useState(false);
  const [activeTrawlBan, setActiveTrawlBan] = useState<{
    season_label: string;
    starts_on: string;
    ends_on: string;
    exempt_vessel_classes: string;
    advisory_note: string;
  } | null>(null);
  const scaleDisconnectRef = useRef<(() => void | Promise<void>) | null>(null);
  const hardwareCaps = useMemo(() => detectScaleHardwareCapabilities(), []);

  useEffect(() => {
    let cancelled = false;
    apiRequest<{
      banActiveToday: boolean;
      activeWindow: {
        season_label: string;
        starts_on: string;
        ends_on: string;
        exempt_vessel_classes: string;
        advisory_note: string;
      } | null;
    }>('/api/v1/governance/trawl-ban', { method: 'GET', token })
      .then((res) => {
        if (!cancelled) {
          setActiveTrawlBan(res.banActiveToday ? res.activeWindow : null);
        }
      })
      .catch(() => {
        if (!cancelled) setActiveTrawlBan(null);
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  const vesselById = useMemo(
    () => new Map(data.vessels.map((v) => [v.vessel_id, v])),
    [data.vessels]
  );

  const speciesById = useMemo(
    () => new Map(data.species.map((s) => [s.species_id, s])),
    [data.species]
  );

  const totalLandedGrams = useMemo(
    () => data.lots.reduce((acc, l) => acc + BigInt(l.net_grams), 0n),
    [data.lots]
  );

  const vesselTally = useMemo(() => {
    const vesselLots = data.lots.filter((l) => l.vessel_id === selectedVesselId);
    const boxes = vesselLots.reduce((acc, l) => acc + l.total_boxes, 0);
    const netGrams = vesselLots.reduce((acc, l) => acc + BigInt(l.net_grams), 0n);
    const vessel = vesselById.get(selectedVesselId);
    return {
      vesselName: vessel?.vessel_name_en ?? 'Selected Vessel',
      regNo: vessel?.registration_no ?? '',
      lotCount: vesselLots.length,
      boxes,
      netGrams,
    };
  }, [data.lots, vesselById, selectedVesselId]);

  useEffect(() => {
    return () => {
      void scaleDisconnectRef.current?.();
      scaleDisconnectRef.current = null;
    };
  }, []);

  const handleScaleReading = useCallback((reading: ScaleReading): void => {
    setLastScaleReading(reading);
    setNetKgInput(String(reading.weightKg));
    setWeightSource('BLE_SCALE');
    setScaleState((prev) => ingestHardwareScalePacket(prev, reading));
  }, []);

  const handleSettleComplete = useCallback((): void => {
    setScaleState((prev) => (prev.phase === 'SETTLING' ? commitWeightLock(prev) : prev));
  }, []);

  const handleZeroScale = useCallback((): void => {
    setNetKgInput('0');
    setScaleState((prev) => beginWeightSettle(prev, 0, prev.origin, 'ST,GS,+0000.000kg'));
  }, []);

  const handleNetKgInputChange = useCallback((rawValue: string): void => {
    setNetKgInput(rawValue);
    const parsedGrams = sanitizeGrams(Math.round((Number(rawValue) || 0) * 1000));
    setScaleState((prev) => ({
      ...prev,
      phase: 'IDLE',
      targetGrams: parsedGrams,
      stabilityRatio: parsedGrams > 0 ? 1 : 0,
      origin: 'MANUAL',
      rawFrame: null,
      stableStreak: 0,
    }));
  }, []);

  const handleConnectHardwareScale = async (mode: 'bluetooth' | 'serial'): Promise<void> => {
    try {
      await scaleDisconnectRef.current?.();
      scaleDisconnectRef.current = null;
      const conn =
        mode === 'bluetooth'
          ? await connectBluetoothDockScale(handleScaleReading)
          : await connectSerialDockScale(handleScaleReading);
      scaleDisconnectRef.current = conn.disconnect;
      setScaleDeviceName(conn.deviceName);
      setWeightSource('BLE_SCALE');
      setFeedback({
        tone: 'ok',
        title: `Scale connected: ${conn.deviceName}`,
        msg: 'Live digital weight packets will populate Net Weight automatically.',
      });
    } catch (err) {
      setFeedback({
        tone: 'warn',
        title: mode === 'bluetooth' ? 'Bluetooth Scale Unavailable' : 'Serial Scale Unavailable',
        msg: err instanceof Error ? err.message : 'Unable to connect to scale hardware.',
      });
    }
  };

  const handleDisconnectScale = async (): Promise<void> => {
    try {
      await scaleDisconnectRef.current?.();
    } catch (err) {
      void err;
    }
    scaleDisconnectRef.current = null;
    setScaleDeviceName(null);
    setLastScaleReading(null);
  };

  useEffect(() => {
    if (
      data.vessels.length > 0 &&
      !data.vessels.some((v) => v.vessel_id === selectedVesselId)
    ) {
      setSelectedVesselId(data.vessels[0]!.vessel_id);
    }
  }, [data.vessels, selectedVesselId]);

  useEffect(() => {
    if (
      data.species.length > 0 &&
      !data.species.some((s) => s.species_id === selectedSpeciesId)
    ) {
      setSelectedSpeciesId(data.species[0]!.species_id);
    }
  }, [data.species, selectedSpeciesId]);

  const handleVesselQrScan = (rawCode: string): void => {
    const q = rawCode.trim().toUpperCase();
    const matched = data.vessels.find(
      (v) =>
        v.qr_token.toUpperCase() === q ||
        v.registration_no.toUpperCase() === q ||
        v.vessel_id.toUpperCase() === q ||
        v.registration_no.toUpperCase().includes(q)
    );
    if (matched) {
      setSelectedVesselId(matched.vessel_id);
      setFeedback({
        tone: 'ok',
        title: `Vessel Scanned: ${matched.vessel_name_en}`,
        msg: `Matched registration ${matched.registration_no} (${matched.qr_token}).`,
      });
    } else {
      setFeedback({
        tone: 'warn',
        title: 'Vessel QR Not Found',
        msg: `No registered vessel matched "${rawCode}". Select manually from the vessel list.`,
      });
    }
  };

  const handleSimulateScaleRead = useCallback((): void => {
    const boxes = Math.max(1, Number(totalBoxes) || 6);
    const gramsPerBox = 25_000;
    const targetGrams = boxes * gramsPerBox;
    const formattedKg = (targetGrams / 1000).toFixed(3);
    setNetKgInput(String(targetGrams / 1000));
    setWeightSource('BLE_SCALE');
    setSettleTriggerSeq((seq) => seq + 1);
    setScaleState((prev) =>
      beginWeightSettle(prev, targetGrams, 'SCALE_CAPTURE', `ST,NT,+${formattedKg}kg`)
    );
  }, [totalBoxes]);

  const handleApplyTareNetKg = useCallback((netKg: string, note: string): void => {
    setNetKgInput(netKg);
    const targetGrams = sanitizeGrams(Math.round((Number(netKg) || 0) * 1000));
    setSettleTriggerSeq((seq) => seq + 1);
    setScaleState((prev) =>
      beginWeightSettle(prev, targetGrams, 'TARE_CALC', `TARE,NT,+${Number(netKg).toFixed(3)}kg`)
    );
    setFeedback({
      tone: 'info',
      title: 'Net catch weight updated',
      msg: note,
    });
  }, []);

  const handleTagLot = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setSubmitting(true);
    setFeedback(null);

    const netGrams = BigInt(Math.round((Number(netKgInput) || 0) * 1000));
    const boxes = Math.max(1, Number(totalBoxes) || 1);

    if (isOfflineMode) {
      const commandId = `CMD-OFFLINE-${Date.now()}-${effectiveQueuedCount + 1}`;
      const vessel = data.vessels.find((x) => x.vessel_id === selectedVesselId);
      const species = data.species.find((x) => x.species_id === selectedSpeciesId);
      const label = `${species?.name_en ?? selectedSpeciesId} (${boxes} boxes · ${formatKgFromGrams(netGrams)}) — ${vessel?.vessel_name_en ?? selectedVesselId}`;

      if (onQueueWeighingAction) {
        onQueueWeighingAction(
          {
            commandId,
            vesselId: selectedVesselId,
            speciesId: selectedSpeciesId,
            totalBoxes: boxes,
            netGrams: netGrams.toString(),
            weightSource,
            coreTempC: Number(coreTempC) || 2.0,
          },
          label
        );
      } else {
        const cmd: QueuedLotCommand = {
          commandId,
          vesselId: selectedVesselId,
          speciesId: selectedSpeciesId,
          totalBoxes: boxes,
          netGrams: netGrams.toString(),
          createdAt: new Date().toISOString(),
        };
        setOfflineQueue((prev) => [...prev, cmd]);
      }

      setFeedback({
        tone: 'warn',
        title: 'Saved offline in persistent queue',
        msg: `Entry ${commandId} stored locally (${effectiveQueuedCount + 1} pending). It will replay automatically once connection returns.`,
      });
      setSubmitting(false);
      return;
    }

    try {
      const res = await apiRequest<{
        lotId: string;
        lotCode: string;
        qrSignature: string;
        netGrams: string;
        totalBoxes: number;
      }>('/api/v1/lots', {
        method: 'POST',
        token,
        body: {
          vesselId: selectedVesselId,
          speciesId: selectedSpeciesId,
          totalBoxes: boxes,
          netGrams: netGrams.toString(),
          coreTempC: Number(coreTempC) || 2.0,
          weightSource,
          supervisorPin,
        },
      });

      const v = data.vessels.find((x) => x.vessel_id === selectedVesselId);
      const s = data.species.find((x) => x.species_id === selectedSpeciesId);

      setIsReprint(false);
      setStickerModalLot({
        lotId: res.lotId,
        lotCode: res.lotCode,
        vesselName: v ? `${v.vessel_name_en} (${v.registration_no})` : selectedVesselId,
        speciesName: s
          ? `${s.name_en} (${extractManglishName(s.name_ml, s.code)})`
          : selectedSpeciesId,
        boxes: res.totalBoxes,
        netGrams: res.netGrams,
        qrSignature: res.qrSignature,
        createdAt: new Date().toISOString(),
      });

      setFeedback({
        tone: 'ok',
        title: `Lot ${res.lotCode} Locked & Signed`,
        msg: `Tamper-proof QR code ${res.qrSignature.slice(0, 12)}… generated. Ready for sticker print and Pit auction.`,
      });
      await onRefresh();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Weighing & Tagging Blocked',
        msg: err instanceof Error ? err.message : 'Failed to lock lot',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSyncOfflineQueue = async (): Promise<void> => {
    if (effectiveQueuedCount === 0) return;
    if (onReplayQueue) {
      setSubmitting(true);
      try {
        setSimulateOffline(false);
        await onReplayQueue();
      } finally {
        setSubmitting(false);
      }
      return;
    }
    if (offlineQueue.length === 0) return;
    setSubmitting(true);
    try {
      const res = await apiRequest<{ syncedCount: number }>('/api/v1/sync/commands', {
        method: 'POST',
        token,
        body: { commands: offlineQueue },
      });
      setOfflineQueue([]);
      setSimulateOffline(false);
      setFeedback({
        tone: 'ok',
        title: 'Offline Queue Synced with Zero Duplicates',
        msg: `Synced ${res.syncedCount} offline weighing entries safely to the harbour ledger.`,
      });
      await onRefresh();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Offline Sync Failed',
        msg: err instanceof Error ? err.message : 'Sync error',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const columns: ReadonlyArray<DataTableColumn<LotRow>> = [
    {
      key: 'lot_code',
      header: t('weighing.lotCode'),
      mono: true,
      render: (r) => <span className="font-semibold whitespace-nowrap">{r.lot_code}</span>,
    },
    {
      key: 'vessel',
      header: t('weighing.vesselAndLoan'),
      render: (r) => {
        const v = vesselById.get(r.vessel_id);
        return (
          <div className="flex flex-col">
            <span className="font-medium">{v?.vessel_name_en ?? r.vessel_id}</span>
            {v?.has_active_society_loan && (
              <span className="text-xs text-[var(--warning)] font-semibold">
                Society Loan Tied ({v.loan_coop_society_id})
              </span>
            )}
          </div>
        );
      },
    },
    {
      key: 'species',
      header: t('weighing.species'),
      render: (r) => {
        const s = speciesById.get(r.species_id);
        const manglish = extractManglishName(s?.name_ml, s?.code);
        return (
          <div className="flex items-center gap-2 min-w-0">
            <SpeciesGlyph code={`${s?.code ?? ''} ${s?.name_en ?? ''}`} size={18} className="shrink-0" />
            <div className="min-w-0">
              <div className="font-medium">{s?.name_en ?? r.species_id}</div>
              {manglish && (
                <div className="text-xs text-[var(--text-muted)]">{manglish}</div>
              )}
            </div>
          </div>
        );
      },
    },
    {
      key: 'boxes',
      header: t('weighing.boxesAvail'),
      align: 'right',
      mono: true,
      render: (r) => `${r.available_boxes} / ${r.total_boxes}`,
    },
    {
      key: 'weight',
      header: t('weighing.netWeightHeader'),
      align: 'right',
      mono: true,
      render: (r) => formatKgFromGrams(r.net_grams),
    },
    {
      key: 'qr',
      header: t('weighing.qrVerification'),
      mono: true,
      render: (r) => <span className="text-xs">{r.qr_signature.slice(0, 12)}…</span>,
    },
    {
      key: 'status',
      header: t('weighing.status'),
      render: (r) => (
        <Badge
          tone={
            r.status === 'BLOCKED_UNFIT'
              ? 'danger'
              : r.status === 'FULLY_SOLD'
              ? 'ok'
              : 'info'
          }
          label={r.status}
        />
      ),
    },
  ];

  if (loading) {
    return <WorkspaceSkeleton workspace="weighing" label={t('workspaces.loadingWorkspace')} />;
  }

  return (
    <div className="flex flex-col gap-5">
      {/* Lightweight Action Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
        <div className="min-w-0">
          <h1 className="text-[20px] sm:text-[22px] leading-tight font-bold text-[var(--text-primary)] tracking-[-0.025em] truncate text-balance-heading">
            {t('workspaces.weighingTitle')}
          </h1>
          <p className="text-xs text-[var(--text-muted)] truncate mt-0.5">
            {data.vessels.length} registered vessel{data.vessels.length === 1 ? '' : 's'} · {data.species.length} catch species
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <Button
            variant="ghost"
            size="sm"
            aria-label="Refresh landed lots"
            icon={<RefreshCw className="w-3.5 h-3.5" />}
            loading={refreshing}
            onClick={() => void onRefresh()}
          >
            Refresh
          </Button>
          <Button
            variant="secondary"
            size="sm"
            icon={<ScanLine className="w-3.5 h-3.5" />}
            onClick={() => setScannerOpen(true)}
          >
            {t('actions.scanVesselQr')}
          </Button>
          <ConnectivityBadge
            online={!isOfflineMode}
            queuedCount={effectiveQueuedCount}
            onToggleSimulateOffline={
              canSimulateOffline ? () => setSimulateOffline((prev) => !prev) : undefined
            }
          />
          {effectiveQueuedCount > 0 && browserOnline && (
            <Button
              variant="primary"
              size="sm"
              icon={<RefreshCw className="w-3.5 h-3.5" />}
              onClick={handleSyncOfflineQueue}
              loading={submitting}
            >
              Sync {effectiveQueuedCount} Queued
            </Button>
          )}
        </div>
      </div>

      {activeTrawlBan && (
        <div
          data-testid="weighing-trawl-ban-banner"
          role="alert"
          className="flex items-start gap-2.5 rounded-[var(--radius-panel)] border border-[var(--warning)]/40 bg-[var(--warning-bg)] px-4 py-3 text-xs text-[var(--warning)]"
        >
          <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
          <div className="min-w-0">
            <div className="font-bold">
              Active Monsoon Trawl Ban: {activeTrawlBan.season_label} ({activeTrawlBan.starts_on} –{' '}
              {activeTrawlBan.ends_on})
            </div>
            <div className="mt-0.5">
              Only exempt traditional craft ({activeTrawlBan.exempt_vessel_classes}) may land catch.{' '}
              {activeTrawlBan.advisory_note}
            </div>
          </div>
        </div>
      )}

      {feedback && (
        <Toast
          tone={feedback.tone}
          title={feedback.title}
          message={feedback.msg}
          onDismiss={() => setFeedback(null)}
        />
      )}

      <BulkActionToolbar
        selectedCount={lotSelection.selectedVisibleIds.length}
        totalCount={lotSelection.visibleRowIds.length}
        itemNounSingular="lot"
        itemNounPlural="lots"
        datasetLabel="Landed Lots Registry"
        busy={submitting}
        archiveLabel="Archive Selected"
        onSelectAll={lotSelection.selectAllVisible}
        onArchiveSelected={() => {
          const count = lotSelection.archiveSelected();
          if (count > 0) {
            setFeedback({
              tone: 'info',
              title: `Archived ${count} landed ${count === 1 ? 'lot' : 'lots'}`,
              msg: 'Removed from active registry view. Use "Restore archived" on the table header to unarchive.',
            });
          }
        }}
        onClearSelection={lotSelection.clearSelection}
      />

      {/* Unified 3-Metric Hairline Strip */}
      <section
        aria-label="Weighing session summary"
        className="bg-[var(--bg-surface)] border border-[var(--border-hair)] rounded-[var(--radius-card)] shadow-[var(--shadow-card)] grid grid-cols-1 sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x divide-[var(--border-hair)] overflow-hidden"
      >
        <Metric
          borderless
          featured
          label={t('weighing.totalLandedWeight')}
          value={formatKgFromGrams(totalLandedGrams)}
          sublabel="Exact gram precision"
        />
        <Metric
          borderless
          label={t('weighing.taggedLotsToday')}
          value={String(data.lots.length)}
          unit="lots"
          sublabel="Signed dockside QR tags"
        />
        <Metric
          borderless
          label={t('weighing.offlineQueue')}
          value={String(effectiveQueuedCount)}
          unit="pending"
          sublabel={
            isOfflineMode
              ? 'Offline capture active'
              : effectiveQueuedCount > 0
                ? 'Ready to sync'
                : 'Live sync active'
          }
        />
      </section>

      {/* Main Weighing Terminal Card */}
      <Card
        title={t('workspaces.weighingCard')}
        subtitle="1. Pick vessel & catch species → 2. Capture exact net kg & cold-chain temp → 3. Lock & print QR tag"
      >
        <form onSubmit={handleTagLot} className="flex flex-col gap-4 sm:gap-5">
          {(data.vessels.length === 0 || data.species.length === 0) && (
            <div className="p-3.5 rounded-[var(--radius-control)] border cue-surface-amber cue-stripe-amber flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
              <div className="flex items-start gap-2.5 min-w-0">
                <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                <div>
                  <div className="font-bold">Setup required before weighing</div>
                  <p className="mt-0.5 opacity-90">
                    Register at least one vessel and catch species in <strong>Harbour Overview → Masterdata</strong> before tagging lots.
                  </p>
                </div>
              </div>
              {onNavigateWorkspace && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="shrink-0"
                  onClick={() => onNavigateWorkspace('harbour')}
                >
                  Go to Fleet &amp; Buyers Setup →
                </Button>
              )}
            </div>
          )}

          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-2">
              <span className="px-2 py-0.5 rounded-[var(--radius-chip)] border text-[11px] font-bold cue-surface-navy">
                Step 1
              </span>
              <span className="text-xs font-semibold text-[var(--text-primary)]">
                Select Vessel &amp; Catch Species
              </span>
            </div>
            <Select
              label={t('weighing.selectVessel')}
              value={selectedVesselId}
              onChange={(e) => setSelectedVesselId(e.target.value)}
              options={
                data.vessels.length > 0
                  ? data.vessels.map((v) => ({
                      value: v.vessel_id,
                      label: `${v.vessel_name_en} (${v.registration_no})${
                        v.has_active_society_loan ? ` — [Loan: ${v.loan_coop_society_id}]` : ''
                      }`,
                    }))
                  : [{ value: '', label: 'No vessels registered yet' }]
              }
            />
          </div>

          {(() => {
            const activeVessel = data.vessels.find((v) => v.vessel_id === selectedVesselId);
            const tallyCue = activeVessel?.has_active_society_loan
              ? 'cue-stripe-amber'
              : vesselTally.lotCount > 0
                ? 'cue-stripe-aqua'
                : 'cue-stripe-navy';
            return (
              <div
                data-testid="weighing-vessel-tally"
                className={`px-3.5 py-2.5 rounded-[var(--radius-control)] border ${tallyCue} flex flex-wrap items-center justify-between gap-2 text-xs`}
              >
                <div className="inline-flex items-center gap-2 font-semibold text-[var(--text-primary)] min-w-0">
                  <Ship className="w-3.5 h-3.5 text-[var(--brand)] shrink-0" />
                  <span className="truncate">
                    Boat Tally · {vesselTally.vesselName}
                    {vesselTally.regNo ? ` (${vesselTally.regNo})` : ''}
                    {activeVessel?.has_active_society_loan ? ' · Loan Tied' : ''}
                  </span>
                </div>
                <div className="font-mono-code tabular-nums text-[var(--text-primary)] font-semibold min-w-0 break-words leading-snug">
                  {vesselTally.lotCount} {vesselTally.lotCount === 1 ? 'lot' : 'lots'} · {vesselTally.boxes}{' '}
                  boxes · {formatKgFromGrams(vesselTally.netGrams)} weighed today
                </div>
              </div>
            );
          })()}

          <div>
            <div className="text-xs font-semibold text-[var(--text-secondary)] mb-2">
              {t('weighing.selectSpeciesPrompt')}
            </div>
            <div className="p-2 rounded-[var(--radius-panel)] bg-[var(--bg-sunken)]/75 grid grid-cols-2 lg:grid-cols-4 gap-2">
              {data.species.length === 0 ? (
                <p className="col-span-full py-3 px-2 text-center text-xs text-[var(--text-muted)]">
                  No catch species registered yet — add species in Harbour &amp; Ledger → Masterdata.
                </p>
              ) : (
                data.species.map((sp) => (
                  <SpeciesTile
                    key={sp.species_id}
                    code={sp.code}
                    nameEn={sp.name_en}
                    nameMl={sp.name_ml}
                    floorPriceFormatted={formatInrFromPaise(sp.floor_price_paise_per_kg)}
                    selected={selectedSpeciesId === sp.species_id}
                    onSelect={() => setSelectedSpeciesId(sp.species_id)}
                  />
                ))
              )}
            </div>
          </div>

          <div className="flex flex-col gap-3 pt-2 border-t border-[var(--border-hair)]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="px-2 py-0.5 rounded-[var(--radius-chip)] border text-[11px] font-bold cue-surface-navy">
                  Step 2
                </span>
                <span className="text-xs font-semibold text-[var(--text-primary)]">
                  Capture Weight &amp; Cold-Chain Temp
                </span>
              </div>
              <button
                type="button"
                data-testid="toggle-tare-panel-btn"
                aria-expanded={tarePanelOpen}
                onClick={() => setTarePanelOpen((prev) => !prev)}
                className="harbour-press harbour-hit-target text-xs font-semibold text-[var(--brand)] hover:underline inline-flex items-center gap-1 cursor-pointer"
              >
                <Calculator className="w-3.5 h-3.5" />
                {tarePanelOpen ? 'Hide Gross/Ice Tare Calculator' : 'Gross / Ice Tare Calculator'}
              </button>
            </div>

            <LiveScaleReadout
              targetGrams={scaleState.targetGrams}
              boxes={Math.max(1, Number(totalBoxes) || 1)}
              phase={scaleState.phase}
              lockSeq={scaleState.lockSeq}
              stabilityRatio={scaleState.stabilityRatio}
              origin={scaleState.origin}
              deviceName={scaleDeviceName}
              rawFrame={scaleState.rawFrame}
              settleTriggerSeq={settleTriggerSeq}
              onSettleComplete={handleSettleComplete}
              onCaptureWeight={handleSimulateScaleRead}
              onZeroScale={handleZeroScale}
            />

            <div className="harbour-accordion" data-open={tarePanelOpen ? 'true' : 'false'}>
              <div className="harbour-accordion-inner">
                <CrateTareCalculatorPanel
                  boxes={Math.max(1, Number(totalBoxes) || 1)}
                  onApplyNetKg={handleApplyTareNetKg}
                />
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 sm:gap-4 items-start">
              <Input
                label={t('weighing.boxCount')}
                type="number"
                mono
                value={totalBoxes}
                onChange={(e) => setTotalBoxes(e.target.value)}
              />
              <Input
                label={t('weighing.netWeight')}
                type="number"
                step="0.001"
                mono
                data-testid="weighing-net-kg-input"
                value={netKgInput}
                onChange={(e) => handleNetKgInputChange(e.target.value)}
                hint={`Recorded to exact gram: ${Math.round((Number(netKgInput) || 0) * 1000).toLocaleString('en-IN')} g`}
              />
              <div className="col-span-2 sm:col-span-1 flex flex-col gap-1">
                <Input
                  label={t('weighing.coreTemp')}
                  type="number"
                  step="0.1"
                  mono
                  value={coreTempC}
                  onChange={(e) => setCoreTempC(e.target.value)}
                />
                {(() => {
                  const tempVal = Number(coreTempC);
                  const cue =
                    Number.isFinite(tempVal) && tempVal > 4.0
                      ? { cls: 'cue-surface-danger', text: 'Too Warm (>4°C) — Risk Hold' }
                      : Number.isFinite(tempVal) && tempVal > 2.5
                        ? { cls: 'cue-surface-amber', text: 'Warm (>2.5°C) — Re-ice' }
                        : { cls: 'cue-surface-aqua', text: 'Cold-Chain Safe (≤2.5°C)' };
                  return (
                    <span className={`inline-block self-start px-2 py-0.5 rounded-[var(--radius-chip)] border text-[10.5px] font-semibold ${cue.cls}`}>
                      {cue.text}
                    </span>
                  );
                })()}
              </div>
            </div>
          </div>

          {weightSource === 'MANUAL' && (
            <div className="animate-tab-panel-in p-4 rounded-[var(--radius-card)] bg-[var(--warning-bg)] border border-[var(--warning)]/40 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
              <div className="flex items-center gap-2.5 text-[var(--warning)]">
                <ShieldAlert className="w-5 h-5 shrink-0" />
                <span className="text-sm font-semibold">
                  Manual weight override requires Supervisor PIN (recorded in audit log).
                  {canSimulateOffline ? ' Demo PIN: 1234' : ''}
                </span>
              </div>
              <Input
                label={t('weighing.supervisorPin')}
                type="password"
                mono
                value={supervisorPin}
                onChange={(e) => setSupervisorPin(e.target.value)}
              />
            </div>
          )}

          <Disclosure
            open={hardwareOpen || Boolean(scaleDeviceName) || weightSource === 'MANUAL'}
            onToggle={() => setHardwareOpen((prev) => !prev)}
            title="Scale Hardware & Manual Override"
            summary={scaleDeviceName ? `Connected: ${scaleDeviceName}` : weightSource === 'MANUAL' ? 'Manual PIN override' : 'Digital scale bridge / BLE / USB'}
          >
            <div className="flex flex-col gap-3">
              <Select
                label={t('weighing.scaleAdapter')}
                value={weightSource}
                onChange={(e) =>
                  setWeightSource(e.target.value as 'BLE_SCALE' | 'MANUAL')
                }
                options={[
                  { value: 'BLE_SCALE', label: 'Digital scale indicator (25 kg / box)' },
                  { value: 'MANUAL', label: 'Manual override (requires Supervisor PIN)' },
                ]}
              />
              <div className="p-3 rounded-[var(--radius-control)] bg-[var(--bg-sunken)]/70 border border-[var(--border-hair)] flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
                    <Scale className="w-3.5 h-3.5 text-[var(--brand)] shrink-0" />
                    <span>
                      {scaleDeviceName
                        ? `Live Scale: ${scaleDeviceName}`
                        : 'Direct Digital Scale Bridge (Bluetooth GATT / USB RS-232)'}
                    </span>
                  </div>
                  <p className="text-[11px] text-[var(--text-muted)] mt-0.5">
                    {lastScaleReading
                      ? `Last packet: ${lastScaleReading.weightKg} kg (${lastScaleReading.stable ? 'Stable' : 'Settling…'}) · ${lastScaleReading.rawFrame}`
                      : hardwareCaps.bluetoothAvailable || hardwareCaps.serialAvailable
                        ? 'Pair a dockside Bluetooth or USB serial weighing indicator for 0-typing capture.'
                        : 'Use Chrome/Edge on Android or Desktop for direct scale pairing, or capture weight above.'}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                  {scaleDeviceName ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void handleDisconnectScale()}
                    >
                      Disconnect Scale
                    </Button>
                  ) : (
                    <>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        data-testid="connect-ble-scale-btn"
                        icon={<Bluetooth className="w-3.5 h-3.5" />}
                        onClick={() => void handleConnectHardwareScale('bluetooth')}
                      >
                        Pair BLE Scale
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        data-testid="connect-serial-scale-btn"
                        icon={<Cable className="w-3.5 h-3.5" />}
                        onClick={() => void handleConnectHardwareScale('serial')}
                      >
                        USB / RS-232
                      </Button>
                    </>
                  )}
                </div>
              </div>
            </div>
          </Disclosure>

          {(() => {
            const hasSetup = data.vessels.length > 0 && data.species.length > 0;
            const hasValidWeight = Number(netKgInput) > 0;
            const canSubmit = hasSetup && hasValidWeight;
            const disabledReason =
              data.vessels.length === 0
                ? 'Register at least 1 vessel in Harbour Setup before locking a lot.'
                : data.species.length === 0
                  ? 'Add at least 1 catch species in Harbour Setup before locking a lot.'
                  : !hasValidWeight
                    ? 'Capture or enter a net catch weight greater than 0 kg.'
                    : null;
            return (
              <div className="flex flex-col gap-2.5 pt-3 border-t border-[var(--border-hair)]">
                <div className="flex items-center gap-2">
                  <span className="px-2 py-0.5 rounded-[var(--radius-chip)] border text-[11px] font-bold cue-surface-navy">
                    Step 3
                  </span>
                  <span className="text-xs font-semibold text-[var(--text-primary)]">
                    Lock Lot &amp; Generate Signed Dockside QR Tag
                  </span>
                </div>
                <div className="flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center justify-between gap-3">
                  <Button
                    type="button"
                    variant="secondary"
                    size="dock"
                    icon={<Scale className="w-4 h-4 sm:w-5 sm:h-5" />}
                    onClick={handleSimulateScaleRead}
                    className="w-full sm:w-auto min-h-[46px]"
                  >
                    {t('workspaces.weighingScaleBtn')}
                  </Button>
                  <Button
                    type="submit"
                    variant="primary"
                    size="dock"
                    loading={submitting}
                    disabled={!submitting && !canSubmit}
                    icon={<QrCode className="w-4 h-4 sm:w-5 sm:h-5" />}
                    className="w-full sm:w-auto min-h-[46px]"
                  >
                    {isOfflineMode
                      ? t('workspaces.weighingOfflineSubmit')
                      : t('workspaces.weighingSubmit')}
                  </Button>
                </div>
                {disabledReason && (
                  <p className="text-[11.5px] font-medium text-[var(--warning)] sm:text-right">
                    {disabledReason}
                  </p>
                )}
              </div>
            );
          })()}
        </form>
      </Card>

      {/* Tagged Lots Table */}
      <Card
        title={t('weighing.landedLotsTitle')}
        subtitle={t('weighing.landedLotsSubtitle')}
        actions={
          lotSelection.archivedInDatasetCount > 0 ? (
            <Button
              variant="outline"
              size="sm"
              data-testid="restore-archived-weighing-lots-btn"
              icon={<ArchiveRestore className="w-3.5 h-3.5" />}
              onClick={() => {
                const restored = lotSelection.restoreArchived();
                if (restored > 0) {
                  setFeedback({
                    tone: 'info',
                    title: `Restored ${restored} archived ${restored === 1 ? 'lot' : 'lots'}`,
                    msg: 'All archived landed lots are visible again.',
                  });
                }
              }}
            >
              Restore {lotSelection.archivedInDatasetCount} archived
            </Button>
          ) : undefined
        }
      >
        <DataTable
          caption="Landed Lots Registry"
          columns={columns}
          rows={lotSelection.visibleRows}
          loading={refreshing || submitting}
          getRowKey={getWeighingLotRowId}
          selectedRowKeys={lotSelection.selectedIds}
          onToggleRowSelection={lotSelection.toggleRow}
          onToggleSelectAll={lotSelection.toggleSelectAll}
          selectionAriaLabel="Select lot"
          onRowClick={(r) => {
            const v = data.vessels.find((x) => x.vessel_id === r.vessel_id);
            const s = data.species.find((x) => x.species_id === r.species_id);
            setIsReprint(true);
            setStickerModalLot({
              lotId: r.lot_id,
              lotCode: r.lot_code,
              vesselName: v ? `${v.vessel_name_en} (${v.registration_no})` : r.vessel_id,
              speciesName: s
                ? `${s.name_en} (${extractManglishName(s.name_ml, s.code)})`
                : r.species_id,
              boxes: r.total_boxes,
              netGrams: r.net_grams,
              qrSignature: r.qr_signature,
              createdAt: r.created_at,
            });
          }}
        />
      </Card>

      {/* Printable QR Sticker Modal using DocksidePrintSlip */}
      <Modal
        open={Boolean(stickerModalLot)}
        onClose={() => setStickerModalLot(null)}
        title={t('slips.lotLabel')}
        description="Signed lot tag for Auction Pit verification"
        footer={
          <>
            <Button variant="outline" onClick={() => setStickerModalLot(null)}>
              Close
            </Button>
            <Button
              variant="primary"
              data-testid="print-dockside-slip-btn"
              icon={<Printer className="w-4 h-4" />}
              onClick={async () => {
                if (isReprint && stickerModalLot?.lotId) {
                  try {
                    await apiRequest(`/api/v1/lots/${encodeURIComponent(stickerModalLot.lotId)}/reprint`, {
                      method: 'POST',
                      token,
                      body: { reason: `Dockside ${printFormat} thermal tag reprint` },
                    });
                    setFeedback({
                      tone: 'info',
                      title: 'Audited Reprint Logged',
                      msg: `Lot ${stickerModalLot.lotCode} reprint recorded in the immutable harbour audit log.`,
                    });
                  } catch (err) {
                    setFeedback({
                      tone: 'warn',
                      title: 'Reprint Audit Sync Deferred',
                      msg: err instanceof Error ? err.message : 'Unable to log reprint audit right now.',
                    });
                  }
                }
                window.print();
              }}
            >
              {t('actions.printSlip')} ({printFormat})
            </Button>
          </>
        }
      >
        {stickerModalLot && (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2 print:hidden">
              <div className="flex items-center gap-1.5">
                <Button
                  size="sm"
                  variant={printFormat === '58mm' ? 'primary' : 'outline'}
                  onClick={() => setPrintFormat('58mm')}
                >
                  58mm
                </Button>
                <Button
                  size="sm"
                  variant={printFormat === '80mm' ? 'primary' : 'outline'}
                  onClick={() => setPrintFormat('80mm')}
                >
                  80mm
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
              slipType="LOT_TAG"
              printFormat={printFormat}
              isReprint={isReprint}
              harbourName={data.tenant?.name_en ?? 'Harbour Operations'}
              referenceNo={stickerModalLot.lotCode}
              timestampIso={stickerModalLot.createdAt}
              items={[
                { label: t('dockside.lotCode'), value: stickerModalLot.lotCode, highlight: true },
                { label: t('dockside.vessel'), value: stickerModalLot.vesselName },
                { label: t('dockside.species'), value: stickerModalLot.speciesName },
                { label: t('dockside.boxes'), value: `${stickerModalLot.boxes} BOXES` },
                {
                  label: t('dockside.netWeightKg'),
                  value: formatKgFromGrams(stickerModalLot.netGrams),
                  highlight: true,
                },
              ]}
              qrPayload={`HARBOUROS|LOT|${stickerModalLot.lotCode}|${stickerModalLot.qrSignature}`}
            />
          </div>
        )}
      </Modal>

      <BarcodeScannerModal
        isOpen={scannerOpen}
        onClose={() => setScannerOpen(false)}
        onScanSuccess={handleVesselQrScan}
        title={t('actions.scanVesselQr')}
        placeholder="e.g. IND-KL-01 or QR-VSL-..."
      />
    </div>
  );
};
