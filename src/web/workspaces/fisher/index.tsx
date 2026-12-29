import React, { useEffect, useMemo, useState } from 'react';
import { Volume2, FileDown, CheckCircle2, Anchor, Printer, ArchiveRestore, ShieldCheck, ArrowRight } from 'lucide-react';
import {
  Button,
  Card,
  Disclosure,
  DataTable,
  Modal,
  Toast,
  SkeletonList,
  WorkspaceSkeleton,
  type DataTableColumn,
} from '@web/ui/index.tsx';
import {
  apiDownloadBinary,
  apiRequest,
  downloadBlobFile,
  downloadTextFile,
  escapeCsvCell,
  formatInrFromPaise,
  formatKgFromGrams,
  type BootstrapData,
  type FisherPassbookResponse,
  type AllocationRow,
} from '@web/lib/api.ts';
import { ACT_16_2021_CITATIONS } from '@shared/contracts/statute.ts';
import { useI18n } from '@web/i18n/index.tsx';
import { BulkActionToolbar } from '@web/app/components/BulkActionToolbar.tsx';
import { useBulkSelection } from '@web/app/components/useBulkSelection.ts';
import { DocksidePrintSlip } from '@web/shared/DocksidePrintSlip.tsx';
import { buildFisherVoiceSummaryScript } from '@web/lib/trip-settlement.ts';
import type { Role, WorkspaceId } from '@shared/contracts/rbac.ts';
import { TripCrewShareCard } from './TripCrewShareCard.tsx';

const getSaleRowId = (r: AllocationRow): string => r.allocation_id;

export const FisherWorkspace: React.FC<{
  data: BootstrapData;
  currentUserEntityRefId?: string | null;
  userRole?: Role | null;
  loading?: boolean;
  refreshing?: boolean;
  onNavigateWorkspace?: ((ws: WorkspaceId) => void) | undefined;
}> = ({
  data,
  currentUserEntityRefId = null,
  userRole = null,
  loading = false,
  refreshing = false,
  onNavigateWorkspace,
}) => {
  const { locale, t } = useI18n();
  const fisherman = useMemo(() => {
    if (currentUserEntityRefId) {
      return (
        data.fishermen.find((f) => f.fisherman_id === currentUserEntityRefId) ??
        data.fishermen[0]
      );
    }
    const lotById = new Map(data.lots.map((l) => [l.lot_id, l]));
    const activeFisherIds = new Set(
      data.allocations
        .map((a) => lotById.get(a.lot_id)?.fisherman_id)
        .filter((id): id is string => Boolean(id))
    );
    const activeAccountBalances = new Map(
      data.accounts.map((a) => [a.account_id, BigInt(a.balance_paise || '0')])
    );
    return (
      data.fishermen.find((f) => activeFisherIds.has(f.fisherman_id)) ??
      data.fishermen.find(
        (f) => (activeAccountBalances.get(f.payable_account_id) ?? 0n) > 0n
      ) ??
      data.fishermen[0]
    );
  }, [data.fishermen, data.lots, data.allocations, data.accounts, currentUserEntityRefId]);
  const ownedVessels = useMemo(
    () => data.vessels.filter((v) => v.owner_fisherman_id === fisherman?.fisherman_id),
    [data.vessels, fisherman?.fisherman_id]
  );
  const vessel = ownedVessels[0] ?? data.vessels[0];
  const payableAccount = data.accounts.find(
    (a) => a.account_id === fisherman?.payable_account_id
  );
  const bonusEscrowAccount = data.accounts.find(
    (a) => a.account_id === fisherman?.bonus_escrow_account_id
  );

  const [passbook, setPassbook] = useState<FisherPassbookResponse | null>(null);

  useEffect(() => {
    if (!fisherman?.fisherman_id) return;
    let cancelled = false;
    void apiRequest<FisherPassbookResponse>(
      `/api/v1/fishers/${encodeURIComponent(fisherman.fisherman_id)}/passbook?limit=100`,
      { method: 'GET' }
    )
      .then((res) => {
        if (!cancelled) setPassbook(res);
      })
      .catch((err: unknown) => {
        void err;
      });
    return () => {
      cancelled = true;
    };
  }, [fisherman?.fisherman_id, data.allocations.length]);

  const scopedAllocations = useMemo(() => {
    if (passbook && passbook.fisherman.fisherman_id === fisherman?.fisherman_id) {
      return passbook.allocations.items;
    }
    if (!currentUserEntityRefId || ownedVessels.length === 0) {
      return data.allocations;
    }
    const ownedVesselIds = new Set(ownedVessels.map((v) => v.vessel_id));
    const ownedLotIds = new Set(
      data.lots.filter((l) => ownedVesselIds.has(l.vessel_id)).map((l) => l.lot_id)
    );
    const matching = data.allocations.filter((a) => ownedLotIds.has(a.lot_id));
    return matching.length > 0 ? matching : data.allocations;
  }, [passbook, fisherman?.fisherman_id, currentUserEntityRefId, ownedVessels, data.lots, data.allocations]);

  const [speechNotice, setSpeechNotice] = useState<{ lang: 'en-IN' | 'ml-IN'; text: string } | null>(
    null
  );
  const [perCrewSharePaise, setPerCrewSharePaise] = useState<bigint>(0n);
  const [archiveNotice, setArchiveNotice] = useState<string | null>(null);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [voucherModalOpen, setVoucherModalOpen] = useState(false);
  const [voucherFormat, setVoucherFormat] = useState<'80mm' | 'A4'>('80mm');
  const [isReprint, setIsReprint] = useState(false);
  const [crewManualOpen, setCrewManualOpen] = useState<boolean | null>(null);

  const tenantScope = data.tenant?.tenant_id ?? 'TEN-MUN';
  const saleSelection = useBulkSelection({
    rows: scopedAllocations,
    getRowId: getSaleRowId,
    archiveScopeKey: `${tenantScope}.fisher.sales`,
  });

  const hasPassbookTotals = Boolean(
    passbook && passbook.fisherman.fisherman_id === fisherman?.fisherman_id
  );
  const totalHammerPaise = hasPassbookTotals
    ? BigInt(passbook!.totals.grossHammerPaise ?? '0')
    : scopedAllocations.reduce((acc, a) => acc + BigInt(a.hammer_paise), 0n);
  const totalNetPaise = hasPassbookTotals
    ? BigInt(passbook!.totals.fishermanNetPaise ?? '0')
    : scopedAllocations.reduce((acc, a) => acc + BigInt(a.fisherman_net_paise), 0n);
  const totalBonusPaise = hasPassbookTotals
    ? BigInt(passbook!.totals.bonusEscrowPaise ?? '0')
    : scopedAllocations.reduce((acc, a) => acc + BigInt(a.bonus_escrow_paise), 0n);
  const totalCommissionPaise =
    hasPassbookTotals && passbook!.totals.commissionPaise != null
      ? BigInt(passbook!.totals.commissionPaise)
      : totalHammerPaise - totalNetPaise;

  const handleListenSummary = (targetLocale: 'en' | 'ml' = locale): void => {
    const script = buildFisherVoiceSummaryScript({
      locale: targetLocale,
      grossPaise: totalHammerPaise,
      netPayablePaise: totalNetPaise,
      bonusEscrowPaise: totalBonusPaise,
      perCrewSharePaise: perCrewSharePaise > 0n ? perCrewSharePaise : undefined,
    });

    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
        const utterance = new SpeechSynthesisUtterance(script.text);
        utterance.lang = script.speechLang;
        window.speechSynthesis.speak(utterance);
        setSpeechNotice({ lang: script.speechLang, text: script.text });
        return;
      } catch (err: unknown) {
        if (err instanceof Error) {
          setSpeechNotice({ lang: script.speechLang, text: script.text });
        }
      }
    }
    setSpeechNotice({ lang: script.speechLang, text: script.text });
  };

  const handleExportPassbookCsv = (): void => {
    const headers = [
      'Allocation ID',
      'Journal ID',
      'Boxes Sold',
      'Weight (Grams)',
      'Hammer Price (INR)',
      '5% Statutory Commission (INR)',
      '40% Fisher Bonus Escrow (INR)',
      'Net Fisherman Payout 95% (INR)',
      'Timestamp',
    ];
    const rows = data.allocations.map((a) => {
      const comm = BigInt(a.hammer_paise) - BigInt(a.fisherman_net_paise);
      return [
        a.allocation_id,
        a.journal_id,
        String(a.boxes_allocated),
        a.grams_allocated,
        formatInrFromPaise(a.hammer_paise),
        formatInrFromPaise(comm),
        formatInrFromPaise(a.bonus_escrow_paise),
        formatInrFromPaise(a.fisherman_net_paise),
        a.created_at,
      ]
        .map((cell) => escapeCsvCell(cell))
        .join(',');
    });
    downloadTextFile(
      `HarbourOS-Fisherman-Passbook-${fisherman?.fisherman_id ?? 'FSH-01'}.csv`,
      [headers.map((h) => escapeCsvCell(h)).join(','), ...rows].join('\r\n')
    );
  };

  const handleDownloadSignedPassbookPdf = async (): Promise<void> => {
    if (!fisherman?.fisherman_id) return;
    setPdfBusy(true);
    try {
      const res = await apiDownloadBinary(
        `/api/v1/fishers/${encodeURIComponent(fisherman.fisherman_id)}/passbook.pdf`,
        {
          fallbackFilename: `HarbourOS-Passbook-${fisherman.fisherman_id}.pdf`,
        }
      );
      downloadBlobFile(res.filename, res.blob);
      const sealPreview = res.signature ? ` · Seal ${res.signature.slice(0, 12)}…` : '';
      setArchiveNotice(`Downloaded server-signed PDF ${res.filename}${sealPreview}`);
    } catch (err) {
      setArchiveNotice(
        err instanceof Error ? err.message : 'Unable to generate signed passbook PDF'
      );
    } finally {
      setPdfBusy(false);
    }
  };

  const columns: ReadonlyArray<DataTableColumn<AllocationRow>> = [
    {
      key: 'alloc',
      header: t('fisher.saleRefHeader'),
      mono: true,
      render: (r) => <span className="font-semibold">{r.allocation_id}</span>,
    },
    {
      key: 'weight',
      header: t('fisher.boxesWeightHeader'),
      align: 'right',
      mono: true,
      render: (r) => `${r.boxes_allocated} boxes (${formatKgFromGrams(r.grams_allocated)})`,
    },
    {
      key: 'hammer',
      header: t('fisher.grossHammerHeader'),
      align: 'right',
      mono: true,
      render: (r) => formatInrFromPaise(r.hammer_paise),
    },
    {
      key: 'bonus',
      header: t('fisher.bonusEscrowHeader'),
      align: 'right',
      mono: true,
      render: (r) => (
        <span className="font-semibold text-[var(--brand)]">
          +{formatInrFromPaise(r.bonus_escrow_paise)}
        </span>
      ),
    },
    {
      key: 'net',
      header: t('fisher.netPayableHeader'),
      align: 'right',
      mono: true,
      render: (r) => (
        <span className="font-bold text-[var(--text-primary)]">
          {formatInrFromPaise(r.fisherman_net_paise)}
        </span>
      ),
    },
  ];

  if (loading) {
    return <WorkspaceSkeleton workspace="fisher" label={t('workspaces.loadingWorkspace')} />;
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-[20px] sm:text-[22px] leading-tight font-bold text-[var(--text-primary)] tracking-[-0.025em] truncate text-balance-heading">
            {t('workspaces.fisherTitle')}
          </h1>
          <p className="text-[12.5px] text-[var(--text-muted)] mt-1 truncate">
            {fisherman?.full_name ?? 'Vessel Owner'}
            {vessel ? ` · ${vessel.vessel_name_en} (${vessel.registration_no})` : ''}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <Button
            variant="primary"
            size="sm"
            data-testid="fisher-listen-btn"
            icon={<Volume2 className="w-3.5 h-3.5" />}
            onClick={() => handleListenSummary(locale)}
          >
            {t('fisher.listenBtn')} ({locale === 'ml' ? 'മലയാളം' : 'EN'})
          </Button>
          <Button
            variant="ghost"
            size="sm"
            data-testid="fisher-listen-ml-btn"
            icon={<Volume2 className="w-3.5 h-3.5" />}
            onClick={() => handleListenSummary(locale === 'ml' ? 'en' : 'ml')}
          >
            {locale === 'ml' ? 'Listen (EN)' : 'കേൾക്കുക (മലയാളം)'}
          </Button>
          <Button
            variant="outline"
            size="sm"
            icon={<Printer className="w-3.5 h-3.5" />}
            onClick={() => {
              setIsReprint(false);
              setVoucherModalOpen(true);
            }}
          >
            {t('actions.printSettlement')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            data-testid="fisher-signed-pdf-btn"
            disabled={pdfBusy || !fisherman?.fisherman_id}
            icon={<FileDown className="w-3.5 h-3.5" />}
            onClick={() => void handleDownloadSignedPassbookPdf()}
          >
            {pdfBusy ? 'Signing PDF…' : 'Signed PDF'}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            icon={<FileDown className="w-3.5 h-3.5" />}
            onClick={handleExportPassbookCsv}
          >
            {t('fisher.passbookCsvBtn')}
          </Button>
        </div>
      </div>

      {speechNotice && (
        <div data-testid="fisher-voice-toast">
          <Toast
            tone="info"
            title={`Passbook Audio Readout (${speechNotice.lang})`}
            message={speechNotice.text}
            onDismiss={() => setSpeechNotice(null)}
          />
        </div>
      )}

      {archiveNotice && (
        <Toast
          tone="info"
          title="Passbook View Updated"
          message={archiveNotice}
          onDismiss={() => setArchiveNotice(null)}
        />
      )}

      <BulkActionToolbar
        selectedCount={saleSelection.selectedVisibleIds.length}
        totalCount={saleSelection.visibleRowIds.length}
        itemNounSingular="sale"
        itemNounPlural="sales"
        datasetLabel="Passbook Sales"
        archiveLabel="Archive Selected"
        onSelectAll={saleSelection.selectAllVisible}
        onArchiveSelected={() => {
          const count = saleSelection.archiveSelected();
          if (count > 0) {
            setArchiveNotice(
              `Archived ${count} passbook ${
                count === 1 ? 'sale' : 'sales'
              } from active view. Use "Restore archived" to view again.`
            );
          }
        }}
        onClearSelection={saleSelection.clearSelection}
      />

      {data.fishermen.length === 0 && (
        <div
          data-testid="fisher-empty-setup-banner"
          className="rounded-[var(--radius-card)] border p-4 cue-surface-amber cue-stripe-amber flex flex-wrap items-center justify-between gap-3"
        >
          <div>
            <div className="text-sm font-bold text-[var(--text-primary)]">
              No fisherman or vessel registered yet
            </div>
            <p className="text-xs text-[var(--text-secondary)] mt-0.5">
              Register boats and fishermen in Harbour Masterdata, or run a sample shift use case to see live 95/5 settlements.
            </p>
          </div>
          {onNavigateWorkspace && (
            <Button
              variant="primary"
              size="sm"
              data-testid="fisher-goto-harbour-btn"
              icon={<ArrowRight className="w-3.5 h-3.5" />}
              onClick={() => onNavigateWorkspace('harbour')}
            >
              Add Fisherman &amp; Boat
            </Button>
          )}
        </div>
      )}

      {/* Airy Executive Summary Card: the one number a fisher cares about */}
      <section
        aria-label={t('workspaces.fisherHeroLabel')}
        className={`bg-[var(--bg-surface)] border border-[var(--border-hair)] rounded-[var(--radius-card)] shadow-[var(--shadow-card)] overflow-hidden ${
          totalNetPaise > 0n ? 'cue-stripe-aqua' : 'cue-stripe-navy'
        }`}
      >
        <div className="p-5 sm:p-6 flex flex-col gap-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--text-muted)]">
              <ShieldCheck className="w-3.5 h-3.5 text-[var(--brand)] shrink-0" aria-hidden="true" />
              <span>{t('workspaces.fisherHeroLabel')}</span>
            </div>
            <span
              className={`px-2 py-0.5 rounded-[var(--radius-chip)] border text-[11px] font-semibold ${
                totalNetPaise > 0n ? 'cue-surface-aqua' : 'cue-surface-navy'
              }`}
            >
              {totalNetPaise > 0n ? '95% Net Credited' : 'Awaiting Catch Sale'}
            </span>
          </div>
          <p
            data-testid="fisher-hero-amount"
            className="text-[28px] sm:text-[32px] leading-tight font-bold tracking-[-0.03em] tabular-nums text-[var(--text-primary)]"
          >
            {formatInrFromPaise(payableAccount?.balance_paise ?? totalNetPaise)}
          </p>
          <p className="text-[12.5px] text-[var(--text-muted)]">
            {t('workspaces.fisherHeroSub')}
          </p>
        </div>

        <dl className="grid grid-cols-1 sm:grid-cols-2 border-t border-[var(--border-hair)] divide-y sm:divide-y-0 sm:divide-x divide-[var(--border-hair)] bg-[var(--bg-tint)]/35">
          <div className="px-5 py-3.5">
            <dt className="text-[11.5px] font-medium text-[var(--text-muted)]">{t('workspaces.fisherGross')}</dt>
            <dd className="mt-0.5 text-[17px] font-bold tabular-nums tracking-[-0.02em] text-[var(--text-primary)]">
              {formatInrFromPaise(totalHammerPaise)}
            </dd>
          </div>
          <div className="px-5 py-3.5">
            <dt className="text-[11.5px] font-medium text-[var(--text-muted)]">{t('workspaces.splitBonus')}</dt>
            <dd className="mt-0.5 text-[17px] font-bold tabular-nums tracking-[-0.02em] text-[var(--decor-aqua)]">
              {formatInrFromPaise(bonusEscrowAccount?.balance_paise ?? totalBonusPaise)}
            </dd>
          </div>
        </dl>
      </section>

      {/* Where each sale goes: plain-language split, no statute references */}
      <Card title={t('workspaces.splitTitle')}>
        <p className="text-sm text-[var(--text-secondary)] mb-3">
          {t('workspaces.splitSubtitle')}
        </p>
        <div
          role="img"
          aria-label="95 rupees to you, 2 rupees bonus saved for you, 1 rupee each to auctioneer, harbour office and co-operative society"
          className="flex h-3.5 w-full overflow-hidden rounded-[var(--radius-pill)] bg-[var(--bg-sunken)] border border-[var(--border-hair)]"
        >
          {[
            { w: 95, c: 'var(--brand)' },
            { w: 2, c: 'var(--status-ok)' },
            { w: 1, c: 'var(--chart-amber)' },
            { w: 1, c: 'var(--navy-700)' },
            { w: 1, c: 'var(--chart-slate)' },
          ].map((seg, i) => (
            <span
              key={i}
              style={{ flexBasis: `${seg.w}%`, background: seg.c }}
              className="min-w-[6px] h-full"
            />
          ))}
        </div>
        {refreshing ? (
          <div className="mt-4">
            <SkeletonList
              items={5}
              variant="key-value"
              surface="plain"
              label="Refreshing settlement split…"
            />
          </div>
        ) : (
        <ul className="mt-4 flex flex-col divide-y divide-[var(--border-hair)]">
          {[
            {
              label: t('workspaces.splitYou'),
              rupees: '₹95',
              c: 'var(--brand)',
              amt: totalNetPaise,
              strong: true,
            },
            {
              label: t('workspaces.splitBonus'),
              rupees: '₹2',
              c: 'var(--status-ok)',
              amt: totalBonusPaise,
            },
            {
              label: t('workspaces.splitAuctioneer'),
              rupees: '₹1',
              c: 'var(--chart-amber)',
              amt: totalCommissionPaise / 5n,
            },
            {
              label: t('workspaces.splitHarbour'),
              rupees: '₹1',
              c: 'var(--navy-700)',
              amt: totalCommissionPaise / 5n,
            },
            {
              label: t('workspaces.splitCoop'),
              rupees: '₹1',
              c: 'var(--chart-slate)',
              amt: totalCommissionPaise / 5n,
            },
          ].map((row) => (
            <li key={row.label} className="flex items-center gap-3 py-3 min-h-[52px]">
              <span
                aria-hidden="true"
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ background: row.c }}
              />
              <span className="flex-1 min-w-0 text-sm text-[var(--text-primary)]">
                {row.label}
              </span>
              <span className="text-xs text-[var(--text-muted)] tabular-nums">{row.rupees}</span>
              <span
                className={`w-28 text-right font-mono-code tabular-nums ${
                  row.strong ? 'font-bold text-base text-[var(--text-primary)]' : 'text-sm text-[var(--text-primary)]'
                }`}
              >
                {formatInrFromPaise(row.amt)}
              </span>
            </li>
          ))}
        </ul>
        )}
      </Card>

      {/* Boat Owner Trip Economics & Crew Share ("Panku") — collapsed until catch is sold */}
      <Disclosure
        open={crewManualOpen ?? totalNetPaise > 0n}
        onToggle={() => setCrewManualOpen((prev) => !(prev ?? totalNetPaise > 0n))}
        title="Trip & Crew Share Split (Panku Estimator)"
        summary={
          totalNetPaise > 0n
            ? 'Calculate diesel, ice, supplies & per-crew panku share'
            : 'Optional trip expense & crew share planner'
        }
        testId="fisher-crew-panku-disclosure"
      >
        <TripCrewShareCard
          harbourName={data.tenant?.name_en ?? 'Munambam Harbour'}
          vesselId={vessel?.vessel_id}
          vesselName={vessel?.vessel_name_en ?? 'Vessel'}
          fishermanName={fisherman?.full_name ?? 'Boat Owner'}
          netAuctionProceedsPaise={totalNetPaise > 0n ? totalNetPaise : BigInt(payableAccount?.balance_paise ?? '0')}
          userRole={userRole}
          onPerCrewShareChange={setPerCrewSharePaise}
        />
      </Disclosure>

      {/* Today's Catch Sales Table */}
      <Card
        title={t('workspaces.fisherSalesTitle')}
        subtitle={t('fisher.salesSubtitle')}
        actions={
          saleSelection.archivedInDatasetCount > 0 ? (
            <Button
              variant="outline"
              size="sm"
              data-testid="restore-archived-fisher-sales-btn"
              icon={<ArchiveRestore className="w-3.5 h-3.5" />}
              onClick={() => {
                const restored = saleSelection.restoreArchived();
                if (restored > 0) {
                  setArchiveNotice(
                    `Restored ${restored} archived passbook ${
                      restored === 1 ? 'sale' : 'sales'
                    }.`
                  );
                }
              }}
            >
              Restore {saleSelection.archivedInDatasetCount} archived
            </Button>
          ) : undefined
        }
        sunkenFooter={
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 min-w-0">
              <CheckCircle2 className="w-4 h-4 text-[var(--brand)] shrink-0" />
              <span>Protected under {ACT_16_2021_CITATIONS.UNAUTHORIZED_DEDUCTION_PROHIBITION}: Zero unauthorized deductions</span>
            </span>
            <span className="flex items-center gap-1 font-mono-code shrink-0">
              <Anchor className="w-3.5 h-3.5" />
              <span>{vessel?.registration_no}</span>
            </span>
          </div>
        }
      >
        <DataTable
          caption="Fisherman Passbook Sales"
          columns={columns}
          rows={saleSelection.visibleRows}
          loading={refreshing}
          getRowKey={getSaleRowId}
          selectedRowKeys={saleSelection.selectedIds}
          onToggleRowSelection={saleSelection.toggleRow}
          onToggleSelectAll={saleSelection.toggleSelectAll}
          selectionAriaLabel="Select sale"
        />
      </Card>

      <Modal
        open={voucherModalOpen}
        onClose={() => setVoucherModalOpen(false)}
        title={t('slips.settlementSlip')}
        description="Statutory 95% net proceeds & 40% annual bonus escrow settlement voucher"
        footer={
          <>
            <Button variant="outline" onClick={() => setVoucherModalOpen(false)}>
              Close
            </Button>
            <Button
              variant="primary"
              icon={<Printer className="w-4 h-4" />}
              onClick={() => window.print()}
            >
              {t('actions.printSlip')} ({voucherFormat})
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2 print:hidden">
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant={voucherFormat === '80mm' ? 'primary' : 'outline'}
                onClick={() => setVoucherFormat('80mm')}
              >
                80mm
              </Button>
              <Button
                size="sm"
                variant={voucherFormat === 'A4' ? 'primary' : 'outline'}
                onClick={() => setVoucherFormat('A4')}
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
            slipType="FISHERMAN_SETTLEMENT_SLIP"
            printFormat={voucherFormat}
            isReprint={isReprint}
            harbourName={data.tenant?.name_en ?? 'Munambam Harbour (HMS)'}
            referenceNo={`SET-${fisherman?.fisherman_id ?? 'FSH-01'}-${data.allocations.length}`}
            timestampIso={new Date().toISOString()}
            items={[
              { label: t('dockside.fisherman'), value: fisherman?.full_name ?? 'Vessel Owner', highlight: true },
              { label: t('dockside.vessel'), value: `${vessel?.vessel_name_en ?? ''} (${vessel?.registration_no ?? ''})` },
              { label: 'Welfare ID', value: fisherman?.welfare_board_no ?? '—' },
              { label: 'Sales Count', value: `${data.allocations.length} allocations` },
            ]}
            summaryRows={[
              { label: 'Gross Hammer (100%)', value: formatInrFromPaise(totalHammerPaise) },
              { label: '5% Statutory Commission', value: `-${formatInrFromPaise(totalCommissionPaise)}` },
              { label: '40% Bonus Escrow (2% GTV)', value: `+${formatInrFromPaise(totalBonusPaise)}` },
              { label: 'Net Payable (95%)', value: formatInrFromPaise(totalNetPaise), bold: true },
            ]}
            qrPayload={`HARBOUROS|SETTLEMENT|${fisherman?.fisherman_id ?? 'FSH-01'}|${totalNetPaise.toString()}|${data.ledgerVerification.headHash.slice(0, 16)}`}
          />
        </div>
      </Modal>
    </div>
  );
};
