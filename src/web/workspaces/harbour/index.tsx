import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  FileDown,
  Printer,
  CheckCircle2,
  RotateCcw,
  Landmark,
  ShieldCheck,
  X,
  ArrowRight,
  Clock,
  ArchiveRestore,
  QrCode,
  MessageSquare,
  Zap,
} from 'lucide-react';
import {
  Button,
  Card,
  Badge,
  Tabs,
  DataTable,
  Input,
  Select,
  Toast,
  SpeciesGlyph,
  SkeletonList,
  WorkspaceSkeleton,
  humanizeCode,
  type DataTableColumn,
} from '@web/ui/index.tsx';
import {
  apiDownloadText,
  apiRequest,
  downloadTextFile,
  filterAuditLogs,
  formatInrFromPaise,
  formatKgFromGrams,
  type BootstrapData,
  type SpeciesRow,
  type LicenceRow,
  type PayoutBatchRow,
  type ReversalRow,
  type AccountRow,
  type AuditLogRow,
} from '@web/lib/api.ts';
import { extractManglishName } from '@web/lib/ui-formatters.ts';
import {
  formatBulkApproveFeedback,
  runBulkOperation,
} from '@web/lib/bulk-selection.ts';
import { BulkActionToolbar } from '@web/app/components/BulkActionToolbar.tsx';
import { useBulkSelection } from '@web/app/components/useBulkSelection.ts';
import { AdminSessionHistoryCard } from '@web/app/components/AdminSessionHistoryCard.tsx';
import { buildHarbourExecutiveSummary } from '@web/lib/management-overview.ts';
import type { FloorEnforcement } from '@shared/ids.ts';
import type { BeneficiaryType } from '@shared/domain/bank-account.ts';
import type { BankPayoutFormat } from '@shared/domain/payout-file.ts';
import { useI18n } from '@web/i18n/index.tsx';
import type { WorkspaceId } from '@shared/contracts/rbac.ts';
import {
  SHIFT_USE_CASES,
  runShiftUseCasePack,
  type ShiftUseCaseId,
} from '@web/lib/sample-shift-packs.ts';
import { Disclosure } from '@web/ui/index.tsx';
import { MasterdataCsvPanel } from './MasterdataCsvPanel.tsx';
import type { ClerkFormTab } from './ClerkMasterdataForms.tsx';
import { ReportsShadowPanel } from './ReportsShadowPanel.tsx';
import { HarbourCollectionsCard } from './HarbourCollectionsCard.tsx';
import { DailyMarketRateTicker } from './DailyMarketRateTicker.tsx';
import { GatePassVerifierModal } from './GatePassVerifierModal.tsx';
import { DailyBriefingModal } from './DailyBriefingModal.tsx';
import { HarbourClearingCharts } from './HarbourClearingCharts.tsx';
import { BeneficiaryBankAccountsPanel } from './BeneficiaryBankAccountsPanel.tsx';
import { BonusEscrowReleasePanel } from './BonusEscrowReleasePanel.tsx';
import { PayoutBatchLifecycleModal } from './PayoutBatchLifecycleModal.tsx';
import { OperatorManagementPanel } from './OperatorManagementPanel.tsx';
import { OperatorAccessPanel } from './OperatorAccessPanel.tsx';
import { NotificationTemplatesPanel } from './NotificationTemplatesPanel.tsx';
import { GstDocumentsPanel } from './GstDocumentsPanel.tsx';

const getBatchRowId = (r: PayoutBatchRow): string => r.batch_id;
const getReversalRowId = (r: ReversalRow): string => r.reversal_id;
const getAuditLogRowId = (r: AuditLogRow): string => r.audit_id;

export const HarbourWorkspace: React.FC<{
  data: BootstrapData;
  token: string;
  loading?: boolean;
  refreshing?: boolean;
  browserOnline?: boolean;
  queuedLedgerApprovalIds?: ReadonlySet<string> | undefined;
  onQueueApproveLedger?: ((reversalId: string, label: string) => void) | undefined;
  onNavigateWorkspace?: ((ws: WorkspaceId) => void) | undefined;
  onRefresh: () => Promise<void>;
}> = ({
  data,
  token,
  loading = false,
  refreshing = false,
  browserOnline = true,
  queuedLedgerApprovalIds,
  onQueueApproveLedger,
  onNavigateWorkspace,
  onRefresh,
}) => {
  const { t } = useI18n();
  const [activeTab, setActiveTab] = useState<'today' | 'masterdata' | 'accounting' | 'reports' | 'audit'>('today');
  const [masterdataFormTab, setMasterdataFormTab] = useState<ClerkFormTab>('fisherman');
  const [mutating, setMutating] = useState(false);
  const [runningUseCaseId, setRunningUseCaseId] = useState<ShiftUseCaseId | null>(null);
  const [useCasesOpen, setUseCasesOpen] = useState(false);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [bankKycOpen, setBankKycOpen] = useState(false);
  const [bonusOpen, setBonusOpen] = useState(false);
  const [gstOpen, setGstOpen] = useState(false);
  const [reversalsOpen, setReversalsOpen] = useState<boolean | null>(null);
  const [ledgerAccountsOpen, setLedgerAccountsOpen] = useState(false);
  const [sessionHistoryOpen, setSessionHistoryOpen] = useState(false);
  const [utrInput, setUtrInput] = useState('UTR-FEDB-20261106-994182');
  const [floorEditSpeciesId, setFloorEditSpeciesId] = useState(
    data.species[0]?.species_id ?? 'SPC-01'
  );
  const [floorEditRupees, setFloorEditRupees] = useState('700');
  const [floorEnforcement, setFloorEnforcement] = useState<FloorEnforcement>(
    data.tenant?.floor_enforcement ?? 'WARN'
  );
  const [auditSearchQuery, setAuditSearchQuery] = useState('');
  const [auditRoleFilter, setAuditRoleFilter] = useState('ALL');
  const [bankExportFormat, setBankExportFormat] = useState<BankPayoutFormat>('FEDERAL_BANK');
  const [selectedBeneficiaryTypes, setSelectedBeneficiaryTypes] = useState<BeneficiaryType[]>([
    'FISHERMAN',
    'AUCTIONEER',
    'HMS',
    'COOP',
  ]);
  const [lifecycleBatch, setLifecycleBatch] = useState<PayoutBatchRow | null>(null);
  const [gateVerifierOpen, setGateVerifierOpen] = useState(false);
  const [briefingOpen, setBriefingOpen] = useState(false);
  const [reversalJournalId, setReversalJournalId] = useState('');
  const [reversalReason, setReversalReason] = useState('');
  const [showRequestReversal, setShowRequestReversal] = useState(false);
  const [feedback, setFeedback] = useState<{
    tone: 'ok' | 'warn' | 'danger' | 'info';
    title: string;
    msg: string;
  } | null>(null);
  const batchIdempKeyRef = useRef<string>('');
  const reversalReqIdempKeyRef = useRef<string>('');
  const reversalApproveKeysRef = useRef<Map<string, string>>(new Map());
  const makeIdempKey = (prefix: string): string =>
    `${prefix}-${typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`}`;

  useEffect(() => {
    if (
      data.species.length > 0 &&
      !data.species.some((s) => s.species_id === floorEditSpeciesId)
    ) {
      setFloorEditSpeciesId(data.species[0]!.species_id);
    }
  }, [data.species, floorEditSpeciesId]);

  useEffect(() => {
    if (data.tenant?.floor_enforcement) {
      setFloorEnforcement(data.tenant.floor_enforcement);
    }
  }, [data.tenant?.floor_enforcement]);

  const allAuditLogs = data.auditLogs ?? [];
  const filteredAuditLogs = useMemo(
    () => filterAuditLogs(allAuditLogs, auditSearchQuery, auditRoleFilter),
    [allAuditLogs, auditSearchQuery, auditRoleFilter]
  );
  const tenantScope = data.tenant?.tenant_id ?? 'TEN-MUN';
  const batchSelection = useBulkSelection({
    rows: data.payoutBatches,
    getRowId: getBatchRowId,
    archiveScopeKey: `${tenantScope}.harbour.payoutBatches`,
  });
  const reversalSelection = useBulkSelection({
    rows: data.reversals,
    getRowId: getReversalRowId,
    archiveScopeKey: `${tenantScope}.harbour.reversals`,
  });
  const auditSelection = useBulkSelection({
    rows: filteredAuditLogs,
    getRowId: getAuditLogRowId,
    archiveScopeKey: `${tenantScope}.harbour.auditLogs`,
  });

  useEffect(() => {
    batchSelection.clearSelection();
    reversalSelection.clearSelection();
    auditSelection.clearSelection();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab]);

  const executiveSummary = useMemo(
    () => buildHarbourExecutiveSummary(data),
    [data]
  );

  const pendingBatchesCount = batchSelection.visibleRows.filter(
    (b) => b.status === 'GENERATED_CSV'
  ).length;

  const totalGtvPaise = executiveSummary.totalGtvPaise;
  const totalBonusEscrowPaise = executiveSummary.totalBonusEscrowPaise;

  const isFetchingRows = refreshing || mutating;

  const runHarbourAction = async (
    failTitle: string,
    fn: () => Promise<void>
  ): Promise<void> => {
    setMutating(true);
    try {
      await fn();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: failTitle,
        msg: err instanceof Error ? err.message : 'Request failed',
      });
    } finally {
      setMutating(false);
    }
  };

  const handleLoadUseCase = async (packId: ShiftUseCaseId): Promise<void> => {
    setRunningUseCaseId(packId);
    setFeedback(null);
    try {
      const res = await runShiftUseCasePack({ packId, data, token });
      await onRefresh();
      setFeedback({
        tone: 'ok',
        title: res.title,
        msg: res.summary,
      });
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Could not load shift scenario',
        msg: err instanceof Error ? err.message : 'Scenario setup failed.',
      });
    } finally {
      setRunningUseCaseId(null);
    }
  };

  const handleUpdateFloorSchedule = (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    return runHarbourAction('Update Failed', async () => {
      const floorPaise = BigInt(Math.round((Number(floorEditRupees) || 0) * 100));
      await apiRequest('/api/v1/floor-prices', {
        method: 'POST',
        token,
        body: {
          floorEnforcement,
          speciesId: floorEditSpeciesId,
          floorPricePaisePerKg: floorPaise.toString(),
        },
      });
      setFeedback({
        tone: 'ok',
        title: 'Floor price schedule updated',
        msg: `Mode: ${humanizeCode(floorEnforcement)} · ₹${floorEditRupees}/kg.`,
      });
      await onRefresh();
    });
  };

  const handleGenerateBatch = (): Promise<void> =>
    runHarbourAction('Batch Generation Failed', async () => {
      if (!batchIdempKeyRef.current) {
        batchIdempKeyRef.current = makeIdempKey('pbat');
      }
      const res = await apiRequest<{
        batchCode: string;
        itemCount: number;
        excludedUnverified?: ReadonlyArray<{ beneficiaryType: string; beneficiaryEntityId: string }>;
      }>('/api/v1/payout-batches', {
        method: 'POST',
        token,
        idempotencyKey: batchIdempKeyRef.current,
        body: {
          beneficiaryTypes:
            selectedBeneficiaryTypes.length > 0 ? selectedBeneficiaryTypes : ['FISHERMAN'],
        },
      });
      batchIdempKeyRef.current = '';
      const excludedCount = res.excludedUnverified?.length ?? 0;
      setFeedback({
        tone: excludedCount > 0 ? 'warn' : 'ok',
        title: `Payout Batch ${res.batchCode} Generated (${res.itemCount} verified items)`,
        msg:
          excludedCount > 0
            ? `${excludedCount} unverified beneficiary account(s) excluded.`
            : 'Ready for verified corporate bank file export.',
      });
      await onRefresh();
    });

  const handleReconcileBatch = (batchId: string): Promise<void> =>
    runHarbourAction('UTR Reconciliation Failed', async () => {
      await apiRequest(`/api/v1/payout-batches/${batchId}/reconcile`, {
        method: 'POST',
        token,
        body: { bankUtr: utrInput },
      });
      setFeedback({
        tone: 'ok',
        title: 'Bank UTR Reconciled',
        msg: `Batch ${batchId} reconciled with UTR ${utrInput}.`,
      });
      await onRefresh();
    });

  const handleApproveDualKeyReversal = async (reversalId: string): Promise<void> => {
    if (!browserOnline && onQueueApproveLedger) {
      onQueueApproveLedger(reversalId, `Approve dual-key reversal ${reversalId}`);
      setFeedback({
        tone: 'warn',
        title: `Approval queued offline: ${reversalId}`,
        msg: 'Saved offline in IndexedDB and will replay when back online.',
      });
      return;
    }

    await runHarbourAction('Dual-Key Guardrail Blocked Approval', async () => {
      let key = reversalApproveKeysRef.current.get(reversalId);
      if (!key) {
        key = makeIdempKey(`rev-app-${reversalId}`);
        reversalApproveKeysRef.current.set(reversalId, key);
      }
      const res = await apiRequest<{ compensatingJournalId: string }>(
        '/api/v1/ledger/reversals',
        {
          method: 'POST',
          token,
          idempotencyKey: key,
          body: { action: 'APPROVE', reversalId },
        }
      );
      reversalApproveKeysRef.current.delete(reversalId);
      setFeedback({
        tone: 'ok',
        title: `Dual-Key Reversal Executed: ${res.compensatingJournalId}`,
        msg: 'Compensating journal posted with two distinct authorizing users.',
      });
      await onRefresh();
    });
  };

  const handleRequestReversal = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    const targetJournal =
      reversalJournalId.trim() || data.allocations[0]?.journal_id || '';
    if (!targetJournal) {
      setFeedback({
        tone: 'warn',
        title: 'Select a journal to reverse',
        msg: 'Choose an existing sale or settlement journal ID.',
      });
      return;
    }
    if (reversalReason.trim().length < 6) {
      setFeedback({
        tone: 'warn',
        title: 'Audit reason required',
        msg: 'Enter a clear statutory reason (at least 6 characters).',
      });
      return;
    }
    await runHarbourAction('Reversal Request Failed', async () => {
      if (!reversalReqIdempKeyRef.current) {
        reversalReqIdempKeyRef.current = makeIdempKey('rev-req');
      }
      const res = await apiRequest<{ reversalId: string }>('/api/v1/ledger/reversals', {
        method: 'POST',
        token,
        idempotencyKey: reversalReqIdempKeyRef.current,
        body: {
          action: 'REQUEST',
          originalJournalId: targetJournal,
          reasonNote: reversalReason.trim(),
        },
      });
      reversalReqIdempKeyRef.current = '';
      setReversalReason('');
      setShowRequestReversal(false);
      setFeedback({
        tone: 'ok',
        title: `Reversal Requested (${res.reversalId})`,
        msg: `Pending 2nd-key supervisor approval for journal ${targetJournal}.`,
      });
      await onRefresh();
    });
  };

  const handleDownloadBankPayoutCsv = (batch: PayoutBatchRow): Promise<void> =>
    runHarbourAction('Bank File Export Failed', async () => {
      const exported = await apiDownloadText(
        `/api/v1/payout-batches/${batch.batch_id}/file?format=${encodeURIComponent(bankExportFormat)}`,
        {
          token,
          fallbackFilename: `HarbourOS-${batch.batch_code}-${bankExportFormat.toLowerCase()}.csv`,
        }
      );
      downloadTextFile(exported.filename, exported.content);
      setFeedback({
        tone: 'ok',
        title: 'Server-Verified Bank Upload File Downloaded',
        msg: `Saved ${exported.filename}${
          exported.rowCount !== null
            ? ` (${exported.rowCount} verified ${exported.rowCount === 1 ? 'row' : 'rows'})`
            : ''
        }.`,
      });
      await onRefresh();
    });

  const handleBulkApproveBatches = async (): Promise<void> => {
    const selectedIds = batchSelection.selectedVisibleIds;
    if (selectedIds.length === 0) return;
    setMutating(true);
    setFeedback(null);
    try {
      const summary = await runBulkOperation(selectedIds, async (batchId) => {
        const row = data.payoutBatches.find((b) => b.batch_id === batchId);
        if (!row || row.status !== 'GENERATED_CSV') {
          return { id: batchId, status: 'skipped' };
        }
        await apiRequest(`/api/v1/payout-batches/${batchId}/reconcile`, {
          method: 'POST',
          token,
          body: { bankUtr: utrInput },
        });
        return { id: batchId, status: 'succeeded' };
      });
      batchSelection.clearSelection();
      setFeedback(
        formatBulkApproveFeedback({
          summary,
          itemNounSingular: 'payout batch',
          itemNounPlural: 'payout batches',
          actionPastTense: 'Reconciled',
        })
      );
      if (summary.succeeded.length > 0) {
        await onRefresh();
      }
    } finally {
      setMutating(false);
    }
  };

  const handleBulkApproveReversals = async (): Promise<void> => {
    const selectedIds = reversalSelection.selectedVisibleIds;
    if (selectedIds.length === 0) return;
    setMutating(true);
    setFeedback(null);
    try {
      const summary = await runBulkOperation(selectedIds, async (reversalId) => {
        const row = data.reversals.find((r) => r.reversal_id === reversalId);
        if (!row || row.status !== 'PENDING_SECOND_APPROVAL') {
          return { id: reversalId, status: 'skipped' };
        }
        if (!browserOnline && onQueueApproveLedger) {
          if (queuedLedgerApprovalIds?.has(reversalId)) {
            return { id: reversalId, status: 'skipped' };
          }
          onQueueApproveLedger(reversalId, `Approve dual-key reversal ${reversalId}`);
          return { id: reversalId, status: 'queued' };
        }
        let key = reversalApproveKeysRef.current.get(reversalId);
        if (!key) {
          key = makeIdempKey(`rev-app-${reversalId}`);
          reversalApproveKeysRef.current.set(reversalId, key);
        }
        await apiRequest<{ compensatingJournalId: string }>('/api/v1/ledger/reversals', {
          method: 'POST',
          token,
          idempotencyKey: key,
          body: { action: 'APPROVE', reversalId },
        });
        reversalApproveKeysRef.current.delete(reversalId);
        return { id: reversalId, status: 'succeeded' };
      });
      reversalSelection.clearSelection();
      setFeedback(
        formatBulkApproveFeedback({
          summary,
          itemNounSingular: 'reversal',
          itemNounPlural: 'reversals',
          actionPastTense: 'Approved',
        })
      );
      if (summary.succeeded.length > 0) {
        await onRefresh();
      }
    } finally {
      setMutating(false);
    }
  };

  const archiveSelectedWithNotice = (archiveFn: () => number, singular: string, plural: string): void => {
    const count = archiveFn();
    if (count > 0) {
      setFeedback({
        tone: 'info',
        title: `Archived ${count} ${count === 1 ? singular : plural}`,
        msg: 'Hidden from active view. Use "Restore archived" to bring items back.',
      });
    }
  };

  const handleBulkArchiveBatches = (): void =>
    archiveSelectedWithNotice(batchSelection.archiveSelected, 'payout batch', 'payout batches');

  const handleBulkArchiveReversals = (): void =>
    archiveSelectedWithNotice(reversalSelection.archiveSelected, 'dual-key reversal', 'dual-key reversals');

  const handleBulkArchiveAuditLogs = (): void =>
    archiveSelectedWithNotice(auditSelection.archiveSelected, 'audit entry', 'audit entries');

  const restoreArchivedWithNotice = (restoreFn: () => number, singular: string, plural: string): void => {
    const restored = restoreFn();
    if (restored > 0) {
      setFeedback({
        tone: 'info',
        title: `Restored ${restored} archived ${restored === 1 ? singular : plural}`,
        msg: `Archived ${plural} are visible again.`,
      });
    }
  };

  const handleExportSection22ReturnCsv = (): void => {
    const headers = [
      'Tenant Harbour',
      'Statutory Basis',
      'Allocation ID',
      'Auctioneer Licence ID',
      'Lot Code',
      'Boxes Sold',
      'Weight Grams',
      'Hammer Price (INR)',
      'Fisherman Net 95% (INR)',
      'Auctioneer 20% Share (INR)',
      'HMS 20% Share (INR)',
      'Fisher Bonus 40% Escrow (INR)',
      'Co-op 20% Share (INR)',
      'Journal ID',
      'Timestamp',
    ];
    const rows = data.allocations.map((a) => {
      const lot = data.lots.find((l) => l.lot_id === a.lot_id);
      return [
        `"${data.tenant?.name_en ?? 'Munambam HMS'}"`,
        '"Kerala Act 16 of 2021 Section 22 Return"',
        a.allocation_id,
        a.auctioneer_licence_id,
        lot?.lot_code ?? a.lot_id,
        String(a.boxes_allocated),
        a.grams_allocated,
        formatInrFromPaise(a.hammer_paise),
        formatInrFromPaise(a.fisherman_net_paise),
        formatInrFromPaise(a.auctioneer_paise),
        formatInrFromPaise(a.hms_net_paise),
        formatInrFromPaise(a.bonus_escrow_paise),
        formatInrFromPaise(a.coop_net_paise),
        a.journal_id,
        a.created_at,
      ].join(',');
    });
    downloadTextFile(
      `HarbourOS-Section22-Statutory-Return-${new Date().toISOString().slice(0, 10)}.csv`,
      [headers.join(','), ...rows].join('\n')
    );
  };

  const speciesColumns: ReadonlyArray<DataTableColumn<SpeciesRow>> = [
    { key: 'code', header: t('harbour.code'), mono: true, render: (r) => r.code },
    {
      key: 'name',
      header: t('harbour.species'),
      render: (r) => (
        <div className="flex items-center gap-2 min-w-0">
          <SpeciesGlyph code={`${r.code} ${r.name_en}`} size={20} className="shrink-0" />
          <div className="min-w-0">
            <span className="font-semibold">{r.name_en}</span>{' '}
            <span className="text-[var(--text-secondary)]">
              ({extractManglishName(r.name_ml, r.code)})
            </span>
          </div>
        </div>
      ),
    },
    {
      key: 'sci',
      header: t('harbour.scientificName'),
      render: (r) => <span className="italic text-[var(--text-muted)]">{r.scientific_name}</span>,
    },
    {
      key: 'floor',
      header: t('harbour.floorPrice'),
      align: 'right',
      mono: true,
      render: (r) => (
        <span className="font-bold">{formatInrFromPaise(r.floor_price_paise_per_kg)} / kg</span>
      ),
    },
  ];

  const licenceColumns: ReadonlyArray<DataTableColumn<LicenceRow>> = [
    { key: 'no', header: t('harbour.licenceNo'), mono: true, render: (r) => r.licence_no },
    { key: 'name', header: t('harbour.auctioneerName'), render: (r) => <span className="font-semibold">{r.auctioneer_name}</span> },
    {
      key: 'soc',
      header: t('harbour.coopSociety'),
      mono: true,
      render: (r) => r.deputed_by_society_id ?? 'Independent (Non-Loan Vessels Only)',
    },
    {
      key: 'validity',
      header: t('harbour.validityWindow'),
      mono: true,
      render: (r) => `${r.valid_from} → ${r.valid_until}`,
    },
    {
      key: 'status',
      header: t('harbour.status'),
      render: (r) => (
        <Badge
          tone={r.status === 'ACTIVE' ? 'ok' : 'danger'}
          label={r.status}
        />
      ),
    },
  ];

  const batchColumns: ReadonlyArray<DataTableColumn<PayoutBatchRow>> = [
    {
      key: 'code',
      header: t('harbour.batchCode'),
      render: (r) => (
        <div className="flex flex-col gap-0.5 min-w-0">
          <span className="font-semibold font-mono-code text-xs sm:text-sm whitespace-nowrap">{r.batch_code}</span>
          <span className="text-xs text-[var(--text-secondary)]">{humanizeCode(r.beneficiary_kind)}</span>
        </div>
      ),
    },
    {
      key: 'amt',
      header: t('harbour.totalAmount'),
      align: 'right',
      mono: true,
      render: (r) => <span className="font-bold whitespace-nowrap">{formatInrFromPaise(r.total_amount_paise)}</span>,
    },
    {
      key: 'status',
      header: t('harbour.reconciliationStatus'),
      render: (r) => {
        const stage =
          r.lifecycle_state ??
          (r.status === 'RECONCILED_UTR' ? 'RECONCILED' : 'GENERATED');
        return (
          <div className="flex flex-col items-start gap-1">
            <Badge
              tone={stage === 'RECONCILED' ? 'ok' : 'warn'}
              label={stage}
            />
            {r.bank_utr && (
              <span className="text-[11px] font-mono-code text-[var(--text-muted)]">
                {r.bank_utr}
              </span>
            )}
          </div>
        );
      },
    },
    {
      key: 'action',
      header: 'Actions',
      align: 'right',
      render: (r) => (
        <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
          <Button
            variant="outline"
            size="sm"
            data-testid={`bank-file-export-${r.batch_id}`}
            icon={<FileDown className="w-3.5 h-3.5" />}
            onClick={() => void handleDownloadBankPayoutCsv(r)}
          >
            CSV
          </Button>
          <Button
            variant="secondary"
            size="sm"
            data-testid={`inspect-batch-lifecycle-${r.batch_id}`}
            onClick={() => setLifecycleBatch(r)}
          >
            Items
          </Button>
          {r.status === 'GENERATED_CSV' && (
            <Button
              variant="primary"
              size="sm"
              onClick={() => handleReconcileBatch(r.batch_id)}
            >
              {t('harbour.reconcileUtr')}
            </Button>
          )}
        </div>
      ),
    },
  ];

  const reversalColumns: ReadonlyArray<DataTableColumn<ReversalRow>> = [
    { key: 'id', header: 'Reversal ID', mono: true, render: (r) => r.reversal_id },
    { key: 'orig', header: 'Original Journal', mono: true, render: (r) => r.original_journal_id },
    { key: 'reason', header: 'Mandatory Reason', render: (r) => r.reason_note },
    { key: 'req', header: 'Key 1 (Requested By)', render: (r) => r.requested_by_name },
    {
      key: 'status',
      header: t('harbour.status'),
      render: (r) => (
        <Badge
          tone={r.status === 'EXECUTED' ? 'ok' : 'warn'}
          label={r.status}
          code={r.compensating_journal_id ?? undefined}
        />
      ),
    },
    {
      key: 'act',
      header: 'Key 2 Approval',
      align: 'right',
      render: (r) =>
        r.status === 'PENDING_SECOND_APPROVAL' ? (
          queuedLedgerApprovalIds?.has(r.reversal_id) ? (
            <Badge tone="warn" label="Queued for Sync" code={r.reversal_id} />
          ) : (
            <Button
              variant="primary"
              size="sm"
              data-testid={`approve-reversal-${r.reversal_id}`}
              icon={<RotateCcw className="w-3.5 h-3.5" />}
              onClick={() => handleApproveDualKeyReversal(r.reversal_id)}
            >
              {!browserOnline
                ? 'Queue 2nd Key Approval (Offline)'
                : 'Approve 2nd Key & Post Reversal'}
            </Button>
          )
        ) : (
          <span className="text-xs text-[var(--text-secondary)]">
            Approved by {r.approved_by_name}
          </span>
        ),
    },
  ];

  const accountColumns: ReadonlyArray<DataTableColumn<AccountRow>> = [
    { key: 'code', header: t('harbour.ledgerCode'), mono: true, render: (r) => r.code },
    { key: 'name', header: t('harbour.accountName'), render: (r) => <span className="font-semibold">{r.name_en}</span> },
    { key: 'kind', header: t('harbour.accountKind'), render: (r) => <Badge tone="info" label={r.kind} /> },
    {
      key: 'bal',
      header: t('harbour.currentBalance'),
      align: 'right',
      mono: true,
      render: (r) => <span className="font-bold">{formatInrFromPaise(r.balance_paise)}</span>,
    },
  ];

  const auditColumns: ReadonlyArray<DataTableColumn<AuditLogRow>> = [
    {
      key: 'time',
      header: t('harbour.timestamp'),
      mono: true,
      render: (r) => r.created_at.replace('T', ' ').slice(0, 19),
    },
    {
      key: 'actor',
      header: t('harbour.actor'),
      render: (r) => (
        <div className="flex flex-col gap-0.5">
          <span className="font-semibold text-[var(--text-primary)]">
            {r.actor_name ?? r.actor_user_id}
          </span>
          <span className="text-xs font-mono-code text-[var(--text-muted)]">
            {r.actor_user_id} · {humanizeCode(r.actor_role)}
          </span>
        </div>
      ),
    },
    {
      key: 'action',
      header: t('harbour.actionCode'),
      render: (r) => (
        <Badge
          tone={
            r.action_code.includes('REJECTED')
              ? 'danger'
              : r.action_code.includes('REVERSAL')
              ? 'warn'
              : 'ok'
          }
          label={r.action_code}
        />
      ),
    },
    {
      key: 'target',
      header: t('harbour.targetId'),
      mono: true,
      render: (r) => (
        <div>
          <span className="font-semibold text-[var(--text-primary)]">{r.target_id}</span>
          <span className="text-xs text-[var(--text-muted)] ml-1.5">({r.target_type})</span>
        </div>
      ),
    },
    {
      key: 'details',
      header: t('harbour.details'),
      mono: true,
      render: (r) => (
        <span className="text-xs text-[var(--text-secondary)] break-all">{r.details_json}</span>
      ),
    },
  ];

  const auditLogsSection = (
    <Card
      title={t('harbour.auditLogsTitle')}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-mono-code text-[var(--text-muted)] tabular-nums">
            {auditSelection.visibleRows.length} / {allAuditLogs.length} entries
          </span>
          {auditSelection.archivedInDatasetCount > 0 && (
            <Button
              variant="outline"
              size="sm"
              data-testid="restore-archived-audit-btn"
              icon={<ArchiveRestore className="w-3.5 h-3.5" />}
              onClick={() => restoreArchivedWithNotice(auditSelection.restoreArchived, 'audit entry', 'audit entries')}
            >
              Restore {auditSelection.archivedInDatasetCount} archived
            </Button>
          )}
          {(auditSearchQuery.trim() !== '' || auditRoleFilter !== 'ALL') && (
            <Button
              variant="outline"
              size="sm"
              icon={<X className="w-3.5 h-3.5" />}
              onClick={() => {
                setAuditSearchQuery('');
                setAuditRoleFilter('ALL');
              }}
            >
              {t('harbour.reset')}
            </Button>
          )}
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 items-end">
          <div className="md:col-span-2">
            <Input
              label={t('harbour.searchAuditLogs')}
              type="search"
              placeholder="Actor, action code, or target ID…"
              value={auditSearchQuery}
              onChange={(e) => setAuditSearchQuery(e.target.value)}
            />
          </div>
          <Select
            label={t('harbour.roleFilter')}
            value={auditRoleFilter}
            onChange={(e) => setAuditRoleFilter(e.target.value)}
            options={[
              { value: 'ALL', label: 'All roles' },
              { value: 'HARBOUR_ADMIN', label: 'Harbour admin' },
              { value: 'ACCOUNTANT', label: 'Accountant' },
              { value: 'LICENSED_AUCTIONEER', label: 'Licensed auctioneer' },
              { value: 'WEIGHING_OPERATOR', label: 'Weighing operator' },
              { value: 'AUTHORIZED_INSPECTOR', label: 'Quality inspector' },
              { value: 'SUPER_ADMIN', label: 'Platform admin' },
            ]}
          />
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {[
            { label: 'All', query: '' },
            { label: 'Allocations', query: 'LOT_ALLOCATED' },
            { label: 'Rejections', query: 'REJECTED_S21' },
            { label: 'Reversals', query: 'REVERSAL' },
            { label: 'Batches', query: 'PAYOUT_BATCH' },
          ].map((preset) => (
            <Button
              key={preset.label}
              variant={auditSearchQuery === preset.query ? 'primary' : 'secondary'}
              size="sm"
              onClick={() => setAuditSearchQuery(preset.query)}
            >
              {preset.label}
            </Button>
          ))}
        </div>

        <DataTable
          caption="Statutory Harbour Audit Logs"
          columns={auditColumns}
          rows={auditSelection.visibleRows}
          loading={isFetchingRows}
          getRowKey={getAuditLogRowId}
          selectedRowKeys={auditSelection.selectedIds}
          onToggleRowSelection={auditSelection.toggleRow}
          onToggleSelectAll={auditSelection.toggleSelectAll}
          selectionAriaLabel="Select audit log"
          emptyTitle="No matching audit log entries"
          emptyDescription="No audit records matched your actor, action code, or target ID query. Try clearing the search filter."
        />
      </div>
    </Card>
  );

  if (loading) {
    return <WorkspaceSkeleton workspace="harbour" label={t('workspaces.loadingWorkspace')} />;
  }

  return (
    <div className="flex flex-col gap-5">
      {/* Executive Page Header + Underline Workspace Tabs */}
      <div className="flex flex-col gap-3">
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-[20px] sm:text-[22px] leading-tight font-bold text-[var(--text-primary)] tracking-[-0.025em] text-balance-heading truncate">
              {data.tenant?.name_en ?? 'Harbour Operations'}
            </h1>
            <p className="text-[12.5px] text-[var(--text-muted)] mt-1 leading-snug">
              {humanizeCode(data.tenant?.centre_type ?? 'KERALA_HARBOUR')} · Policy{' '}
              <span className="font-mono-code text-[var(--text-secondary)]">
                {data.tenant?.active_policy_id}
              </span>{' '}
              · Floor enforcement:{' '}
              <span className="font-medium text-[var(--text-secondary)]">
                {humanizeCode(data.tenant?.floor_enforcement ?? 'WARN')}
              </span>
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 shrink-0">
            <Button
              variant="ghost"
              size="sm"
              data-testid="open-gate-verifier-btn"
              icon={<QrCode className="w-3.5 h-3.5" />}
              onClick={() => setGateVerifierOpen(true)}
            >
              Verify Gate Pass
            </Button>
            <Button
              variant="ghost"
              size="sm"
              data-testid="open-shift-briefing-btn"
              icon={<MessageSquare className="w-3.5 h-3.5" />}
              onClick={() => setBriefingOpen(true)}
            >
              Shift Briefing
            </Button>
            <Button
              variant="outline"
              size="sm"
              icon={<FileDown className="w-3.5 h-3.5" />}
              onClick={handleExportSection22ReturnCsv}
            >
              {t('harbour.exportReturnCsv')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              loading={mutating}
              icon={<Landmark className="w-3.5 h-3.5" />}
              onClick={handleGenerateBatch}
            >
              {t('harbour.newBatch')}
            </Button>
          </div>
        </div>

        <Tabs
          items={[
            { id: 'today', label: t('workspaces.harbourTabOverview'), badge: data.lots.length },
            { id: 'masterdata', label: t('workspaces.harbourTabMasterdata'), badge: data.vessels.length },
            {
              id: 'accounting',
              label: t('workspaces.harbourTabAccounting'),
              badge: executiveSummary.pendingBatchesCount + executiveSummary.pendingReversalsCount || data.reversals.length,
            },
            { id: 'reports', label: t('workspaces.harbourTabReports') },
            { id: 'audit', label: t('workspaces.harbourTabAudit'), badge: allAuditLogs.length },
          ]}
          activeId={activeTab}
          onChange={(id) =>
            setActiveTab(id as 'today' | 'masterdata' | 'accounting' | 'reports' | 'audit')
          }
        />
      </div>

      {feedback && (
        <Toast
          tone={feedback.tone}
          title={feedback.title}
          message={feedback.msg}
          onDismiss={() => setFeedback(null)}
        />
      )}

      {(activeTab === 'today' || activeTab === 'accounting') &&
        batchSelection.selectedVisibleIds.length > 0 && (
          <BulkActionToolbar
            selectedCount={batchSelection.selectedVisibleIds.length}
            totalCount={batchSelection.visibleRowIds.length}
            itemNounSingular="payout batch"
            itemNounPlural="payout batches"
            datasetLabel="Payout Batches"
            busy={mutating}
            approveLabel="Approve Selected"
            archiveLabel="Archive Selected"
            onSelectAll={batchSelection.selectAllVisible}
            onApproveSelected={() => void handleBulkApproveBatches()}
            onArchiveSelected={handleBulkArchiveBatches}
            onClearSelection={batchSelection.clearSelection}
          />
        )}

      {activeTab === 'accounting' &&
        batchSelection.selectedVisibleIds.length === 0 &&
        reversalSelection.selectedVisibleIds.length > 0 && (
          <BulkActionToolbar
            selectedCount={reversalSelection.selectedVisibleIds.length}
            totalCount={reversalSelection.visibleRowIds.length}
            itemNounSingular="reversal"
            itemNounPlural="reversals"
            datasetLabel="Dual-Key Reversals"
            busy={mutating}
            approveLabel={!browserOnline ? 'Queue Approve Selected' : 'Approve Selected'}
            archiveLabel="Archive Selected"
            onSelectAll={reversalSelection.selectAllVisible}
            onApproveSelected={() => void handleBulkApproveReversals()}
            onArchiveSelected={handleBulkArchiveReversals}
            onClearSelection={reversalSelection.clearSelection}
          />
        )}

      {activeTab === 'audit' && auditSelection.selectedVisibleIds.length > 0 && (
        <BulkActionToolbar
          selectedCount={auditSelection.selectedVisibleIds.length}
          totalCount={auditSelection.visibleRowIds.length}
          itemNounSingular="audit entry"
          itemNounPlural="audit entries"
          datasetLabel="Audit Log"
          busy={mutating}
          archiveLabel="Archive Selected"
          onSelectAll={auditSelection.selectAllVisible}
          onArchiveSelected={handleBulkArchiveAuditLogs}
          onClearSelection={auditSelection.clearSelection}
        />
      )}

      {/* Airy Executive Summary Card (Stripe / Mercury Balance Surface) */}
      <section
        aria-label="Harbour Clearing Command Summary"
        data-testid="harbour-command-hero"
        className="bg-[var(--bg-surface)] border border-[var(--border-hair)] rounded-[var(--radius-card)] shadow-[var(--shadow-card)] overflow-hidden"
      >
        <div className="p-5 sm:p-6 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="text-[12px] font-medium text-[var(--text-muted)] flex flex-wrap items-center gap-2">
              <span>Act 16 Double-Entry Clearing House</span>
              <span aria-hidden="true" className="hidden sm:inline opacity-45">·</span>
              <span
                className={`inline-flex items-center gap-1 font-semibold ${
                  data.ledgerVerification.verified
                    ? 'text-[var(--decor-aqua)]'
                    : 'text-[var(--danger-fg)]'
                }`}
              >
                <ShieldCheck className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                {data.ledgerVerification.verified ? 'SHA-256 Chain Verified' : 'Integrity Alert'}
              </span>
            </div>
            <div className="mt-1.5 flex flex-wrap items-baseline gap-x-3.5 gap-y-1">
              <span
                data-testid="hero-gtv-value"
                className="text-[28px] sm:text-[32px] leading-tight font-bold tracking-[-0.03em] tabular-nums text-[var(--text-primary)]"
              >
                {formatInrFromPaise(totalGtvPaise)}
              </span>
              <span className="text-[12.5px] font-medium text-[var(--text-muted)]">
                {data.allocations.length} {t('harbour.allocationsSettled')} ·{' '}
                {formatKgFromGrams(
                  data.allocations.reduce((acc, a) => acc + BigInt(a.grams_allocated), 0n)
                )}{' '}
                cleared
              </span>
            </div>
          </div>
        </div>

        {/* Hairline-Divided Secondary Clearing Metrics Strip */}
        <div className="grid grid-cols-1 sm:grid-cols-3 border-t border-[var(--border-hair)] divide-y sm:divide-y-0 sm:divide-x divide-[var(--border-hair)] bg-[var(--bg-tint)]/35">
          <div className="px-5 py-3.5 flex flex-col gap-0.5">
            <span className="text-[11.5px] font-medium text-[var(--text-muted)]">
              {t('harbour.fisherBonus')}
            </span>
            <span className="text-[17px] font-bold tabular-nums text-[var(--text-primary)] tracking-[-0.02em]">
              {formatInrFromPaise(totalBonusEscrowPaise)}
            </span>
            <span className="text-[11.5px] text-[var(--text-muted)]">
              {t('harbour.bonusSub')}
            </span>
          </div>

          <div className="px-5 py-3.5 flex flex-col gap-0.5">
            <span className="text-[11.5px] font-medium text-[var(--text-muted)]">
              Nodal Bank UTR Clearing
            </span>
            <div className="flex items-baseline gap-2">
              <span className="text-[17px] font-bold tabular-nums text-[var(--text-primary)] tracking-[-0.02em]">
                {executiveSummary.reconciliationRatePct}%
              </span>
              <span className="text-[12px] font-medium text-[var(--text-muted)]">
                {executiveSummary.reconciledBatchesCount} of {data.payoutBatches.length} batches
              </span>
            </div>
            <span
              className={`text-[11.5px] font-medium ${
                executiveSummary.pendingBatchesCount > 0
                  ? 'text-[var(--warning)]'
                  : 'text-[var(--decor-aqua)]'
              }`}
            >
              {executiveSummary.pendingBatchesCount > 0
                ? `${executiveSummary.pendingBatchesCount} batch awaiting bank UTR`
                : 'All generated batches reconciled'}
            </span>
          </div>

          <div className="px-5 py-3.5 flex flex-col gap-0.5">
            <span className="text-[11.5px] font-medium text-[var(--text-muted)]">
              Cryptographic Hash Chain
            </span>
            <div className="flex items-baseline gap-2">
              <span className="text-[17px] font-bold tabular-nums text-[var(--text-primary)] tracking-[-0.02em]">
                {data.ledgerVerification.entryCount}
              </span>
              <span
                className={`text-[11.5px] font-semibold ${
                  data.ledgerVerification.verified
                    ? 'text-[var(--decor-aqua)]'
                    : 'text-[var(--danger-fg)]'
                }`}
              >
                {data.ledgerVerification.verified ? 'Verified' : 'Alert'}
              </span>
            </div>
            <span className="text-[11.5px] font-mono-code text-[var(--text-muted)] truncate">
              SHA-256 {data.ledgerVerification.headHash.slice(0, 18)}…
            </span>
          </div>
        </div>
      </section>

      {activeTab === 'today' && (
        <div key="tab-today" className="flex flex-col gap-5 animate-tab-panel-in">
          {(() => {
            const isFreshHarbour =
              data.lots.length === 0 ||
              data.vessels.length === 0 ||
              data.species.length === 0 ||
              data.buyers.length === 0;
            const useCaseCards = (
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3" data-testid="harbour-use-case-grid">
                {SHIFT_USE_CASES.map((uc) => (
                  <div
                    key={uc.id}
                    className={`p-3.5 rounded-[var(--radius-control)] border flex flex-col justify-between gap-3 cue-stripe-${uc.cue}`}
                  >
                    <div className="flex flex-col gap-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[13px] font-bold text-[var(--text-primary)]">
                          {uc.title}
                        </span>
                        <span
                          className={`px-1.5 py-0.5 rounded-[var(--radius-chip)] border text-[10.5px] font-semibold shrink-0 cue-surface-${uc.cue}`}
                        >
                          {uc.roleBadge}
                        </span>
                      </div>
                      <p className="text-xs text-[var(--text-secondary)] leading-snug">{uc.summary}</p>
                      <p className="text-[11px] text-[var(--text-muted)]">{uc.outcome}</p>
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        size="sm"
                        variant={uc.cue === 'navy' ? 'primary' : 'secondary'}
                        loading={runningUseCaseId === uc.id}
                        disabled={runningUseCaseId !== null}
                        data-testid={`load-use-case-${uc.id}`}
                        icon={<Zap className="w-3.5 h-3.5" />}
                        onClick={() => void handleLoadUseCase(uc.id)}
                      >
                        {uc.ctaLabel}
                      </Button>
                      {onNavigateWorkspace && (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => onNavigateWorkspace(uc.recommendedWorkspace)}
                        >
                          Open →
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            );

            if (isFreshHarbour) {
              return (
                <Card
                  title="Start a Harbour Shift — Pick a Use Case or Setup Manually"
                  subtitle="Load a real coastal harbour scenario in 1 click, or register fishermen, boats, species, and buyers step by step"
                  actions={
                    <span className="px-2 py-0.5 rounded-[var(--radius-chip)] border text-xs font-semibold cue-surface-amber">
                      Ready to start
                    </span>
                  }
                >
                  <div className="flex flex-col gap-4">
                    {useCaseCards}
                    <div className="pt-3 border-t border-[var(--border-hair)]">
                      <div className="text-xs font-semibold text-[var(--text-secondary)] mb-2">
                        Or configure harbour masterdata manually (4 quick steps):
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                        {[
                          { step: '1', title: 'Fisherman', count: data.fishermen.length, target: 'fisherman' as ClerkFormTab },
                          { step: '2', title: 'Vessel', count: data.vessels.length, target: 'vessel' as ClerkFormTab },
                          { step: '3', title: 'Species & Floor', count: data.species.length, target: 'species' as ClerkFormTab },
                          { step: '4', title: 'Wholesale Buyer', count: data.buyers.length, target: 'buyer' as ClerkFormTab },
                        ].map((s) => {
                          const done = s.count > 0;
                          return (
                            <button
                              key={s.target}
                              type="button"
                              onClick={() => {
                                setMasterdataFormTab(s.target);
                                setActiveTab('masterdata');
                              }}
                              className={`harbour-press p-2.5 rounded-[var(--radius-control)] border text-left flex items-center justify-between gap-2 cursor-pointer ${
                                done ? 'cue-stripe-aqua' : 'cue-stripe-amber'
                              }`}
                            >
                              <span className="text-xs font-bold text-[var(--text-primary)] truncate">
                                {s.step}. {s.title}
                              </span>
                              <span
                                className={`px-1.5 py-0.5 rounded-[var(--radius-chip)] border text-[10.5px] font-semibold shrink-0 ${
                                  done ? 'cue-surface-aqua' : 'cue-surface-amber'
                                }`}
                              >
                                {done ? `${s.count} ready` : 'Add →'}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                </Card>
              );
            }

            return (
              <Disclosure
                open={useCasesOpen}
                onToggle={() => setUseCasesOpen((prev) => !prev)}
                title="Try Another Harbour Use Case"
                summary="Load Morning Landing, Cold-Chain QC Hold, or Full 95/5 Settlement demo data"
                testId="harbour-use-cases-disclosure"
              >
                {useCaseCards}
              </Disclosure>
            );
          })()}

          {/* Operational Clearing Pipeline Strip */}
          <section
            aria-label="Daily Harbour Clearing Pipeline"
            data-testid="harbour-clearing-pipeline"
            className="bg-[var(--bg-surface)] border border-[var(--border-hair)] rounded-[var(--radius-card)] shadow-[var(--shadow-card)] overflow-hidden"
          >
            <div className="px-5 py-3.5 border-b border-[var(--border-hair)] flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-[14px] font-semibold text-[var(--text-primary)] tracking-[-0.015em]">
                  End-to-End Clearing Pipeline
                </span>
                <span className="text-[12px] text-[var(--text-muted)] hidden sm:inline">
                  · Tap any stage to inspect or act
                </span>
              </div>
              <span className="text-[12px] font-semibold tabular-nums text-[var(--brand)]">
                {formatKgFromGrams(executiveSummary.totalGramsLanded)} landed
              </span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 divide-y sm:divide-y-0 sm:divide-x divide-[var(--border-hair)]">
              {executiveSummary.pipeline.map((stage, idx) => {
                const targetTab: 'today' | 'masterdata' | 'accounting' | 'reports' | 'audit' =
                  idx >= 3 ? 'accounting' : idx === 2 ? 'reports' : 'today';
                const dotClass =
                  stage.statusTone === 'ok'
                    ? 'cue-dot-aqua'
                    : stage.statusTone === 'warn'
                      ? 'cue-dot-amber'
                      : 'cue-dot-navy';
                return (
                  <button
                    key={stage.id}
                    type="button"
                    onClick={() => {
                      if (idx === 0 && onNavigateWorkspace) onNavigateWorkspace('weighing');
                      else if (idx === 1 && onNavigateWorkspace) onNavigateWorkspace('inspector');
                      else setActiveTab(targetTab);
                    }}
                    className="harbour-press px-5 py-4 flex flex-col gap-1 min-w-0 text-left hover:bg-[var(--bg-tint)]/70 cursor-pointer"
                  >
                    <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--text-muted)] truncate">
                      <span className={`w-2 h-2 rounded-full shrink-0 ${dotClass}`} aria-hidden="true" />
                      <span className="font-mono-code text-[11px] text-[var(--brand)] font-semibold shrink-0">
                        0{idx + 1}
                      </span>
                      <span className="truncate">{stage.label}</span>
                    </div>
                    <div className="flex items-baseline gap-1.5 min-w-0">
                      <span className="text-[18px] font-bold tabular-nums tracking-[-0.02em] text-[var(--text-primary)]">
                        {stage.count}
                      </span>
                      <span className="text-[12px] font-medium text-[var(--text-secondary)] truncate">
                        {stage.secondaryValue}
                      </span>
                    </div>
                    <p className="text-[11.5px] text-[var(--text-muted)] truncate">{stage.detail}</p>
                  </button>
                );
              })}
            </div>
          </section>

          <HarbourClearingCharts
            data={data}
            reconciliationRatePct={executiveSummary.reconciliationRatePct}
            reconciledBatchesCount={executiveSummary.reconciledBatchesCount}
          />

          <div
            data-testid="harbour-office-grid"
            className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start"
          >
            <div className="xl:col-span-8 flex flex-col gap-5 min-w-0">
              <DailyMarketRateTicker data={data} />

              <Card
                title="Active Shift Summary & Quick Navigation"
                subtitle="Jump straight to Fleet Registration, Accounting Clearing, or Statutory Returns"
              >
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <button
                    type="button"
                    onClick={() => setActiveTab('masterdata')}
                    className="harbour-press p-3 rounded-[var(--radius-control)] border border-[var(--border-hair)] bg-[var(--bg-tint)]/55 hover:border-[var(--brand)] text-left flex flex-col gap-1 cursor-pointer"
                  >
                    <span className="text-xs font-semibold text-[var(--text-primary)]">
                      Fleet &amp; Floor Schedule
                    </span>
                    <span className="text-[11.5px] text-[var(--text-muted)]">
                      {data.vessels.length} vessels · {data.species.length} species · {data.licences.length} licences
                    </span>
                    <span className="text-[11px] font-semibold text-[var(--brand)] mt-1">
                      Open Masterdata →
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('accounting')}
                    className="harbour-press p-3 rounded-[var(--radius-control)] border border-[var(--border-hair)] bg-[var(--bg-tint)]/55 hover:border-[var(--brand)] text-left flex flex-col gap-1 cursor-pointer"
                  >
                    <span className="text-xs font-semibold text-[var(--text-primary)]">
                      Payouts &amp; UTR Clearing
                    </span>
                    <span className="text-[11.5px] text-[var(--text-muted)]">
                      {data.payoutBatches.length} batches · {pendingBatchesCount} pending UTR
                    </span>
                    <span className="text-[11px] font-semibold text-[var(--brand)] mt-1">
                      Open Accounting →
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('reports')}
                    className="harbour-press p-3 rounded-[var(--radius-control)] border border-[var(--border-hair)] bg-[var(--bg-tint)]/55 hover:border-[var(--brand)] text-left flex flex-col gap-1 cursor-pointer"
                  >
                    <span className="text-xs font-semibold text-[var(--text-primary)]">
                      Statutory Returns &amp; Audit
                    </span>
                    <span className="text-[11.5px] text-[var(--text-muted)]">
                      {data.allocations.length} sales · {allAuditLogs.length} audit events
                    </span>
                    <span className="text-[11px] font-semibold text-[var(--brand)] mt-1">
                      Open Reports →
                    </span>
                  </button>
                </div>
              </Card>
            </div>

            <aside className="xl:col-span-4 flex flex-col gap-4 xl:sticky xl:top-20 min-w-0">
              {executiveSummary.actionQueue.length > 0 && (
                <Card
                  title="Attention Required"
                  subtitle="Items waiting for operator or supervisor action"
                >
                  <div data-testid="harbour-action-queue" className="flex flex-col gap-2.5">
                    {executiveSummary.actionQueue.map((item) => {
                      const stripeClass =
                        item.severity === 'danger'
                          ? 'cue-stripe-danger'
                          : item.severity === 'warn'
                            ? 'cue-stripe-amber'
                            : 'cue-stripe-aqua';
                      return (
                        <div
                          key={item.id}
                          className={`p-3 rounded-[var(--radius-control)] border flex flex-col gap-2 ${stripeClass}`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-[var(--text-primary)] leading-snug">
                              {item.title}
                            </span>
                            <Badge
                              tone={item.severity === 'danger' ? 'danger' : item.severity === 'warn' ? 'warn' : 'info'}
                              label={item.countLabel}
                              className="shrink-0"
                            />
                          </div>
                          <div className="flex items-end justify-between gap-3">
                            <p className="text-[11px] text-[var(--text-muted)] leading-relaxed flex-1 min-w-0">
                              {item.detail}
                            </p>
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => setActiveTab(item.targetTab)}
                              className="shrink-0"
                            >
                              {item.ctaLabel}
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </Card>
              )}

              <Card
                title={t('harbour.recentActivityTitle')}
                actions={
                  <span className="text-xs font-mono-code text-[var(--text-muted)]">
                    {allAuditLogs.length} events
                  </span>
                }
              >
                {isFetchingRows ? (
                  <SkeletonList
                    items={4}
                    variant="activity"
                    surface="sunken"
                    testId="harbour-recent-activity-skeleton"
                    label="Refreshing recent harbour activity…"
                  />
                ) : (
                  <div className="flex flex-col divide-y divide-[var(--border-hair)] -my-1.5">
                    {allAuditLogs.slice(0, 4).map((log) => (
                      <div key={log.audit_id} className="py-2.5 flex flex-col gap-0.5 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-[var(--text-primary)] truncate">
                            {humanizeCode(log.action_code)}
                          </span>
                          <span className="inline-flex items-center gap-1 font-mono-code text-[11px] text-[var(--text-muted)] shrink-0">
                            <Clock className="w-3 h-3" />
                            {log.created_at.slice(11, 16)}
                          </span>
                        </div>
                        <div className="text-[11px] text-[var(--text-muted)] truncate">
                          {log.actor_name ?? log.actor_user_id} · <span className="font-mono-code">{log.target_id}</span>
                        </div>
                      </div>
                    ))}
                    <div className="pt-3">
                      <Button
                        variant="outline"
                        size="sm"
                        icon={<ArrowRight className="w-3.5 h-3.5" />}
                        onClick={() => setActiveTab('audit')}
                        className="w-full"
                      >
                        {t('harbour.openFullAudit')}
                      </Button>
                    </div>
                  </div>
                )}
              </Card>
            </aside>
          </div>
        </div>
      )}

      {activeTab === 'masterdata' && (
        <div key="tab-masterdata" className="flex flex-col gap-5 animate-tab-panel-in">
          <MasterdataCsvPanel
            data={data}
            token={token}
            initialFormTab={masterdataFormTab}
            onRefresh={onRefresh}
          />
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
            <div className="xl:col-span-8 flex flex-col gap-5 min-w-0">
              <Card
                title={t('harbour.floorScheduleTitle')}
                subtitle="Statutory minimum reserve prices per species active on the auction floor"
                actions={
                  <Badge
                    tone={floorEnforcement === 'BLOCK' ? 'warn' : 'info'}
                    label={`Mode: ${floorEnforcement}`}
                  />
                }
              >
                <DataTable
                  caption="Species Floor Schedule"
                  columns={speciesColumns}
                  rows={data.species}
                  loading={isFetchingRows}
                  getRowKey={(r) => r.species_id}
                />
              </Card>
              <Card
                title={t('harbour.licensedAuctioneersTitle')}
                subtitle="Authorised auctioneers and co-operative society deputations"
              >
                <DataTable
                  caption="Licensed Auctioneers Registry"
                  columns={licenceColumns}
                  rows={data.licences}
                  loading={isFetchingRows}
                  getRowKey={(r) => r.licence_id}
                />
              </Card>
            </div>
            <div className="xl:col-span-4">
              <Card
                title={t('harbour.quickFloorTitle')}
                subtitle={t('harbour.quickFloorSubtitle')}
              >
                <form onSubmit={handleUpdateFloorSchedule} className="flex flex-col gap-3">
                  <Select
                    label={t('harbour.enforcementLabel')}
                    value={floorEnforcement}
                    onChange={(e) => setFloorEnforcement(e.target.value as FloorEnforcement)}
                    options={[
                      { value: 'WARN', label: 'Warn — flag sales below floor' },
                      { value: 'BLOCK', label: 'Block — reject sales below floor' },
                      { value: 'OFF', label: 'Off — advisory only' },
                    ]}
                  />
                  <Select
                    label={t('harbour.speciesToUpdate')}
                    value={floorEditSpeciesId}
                    onChange={(e) => setFloorEditSpeciesId(e.target.value)}
                    options={
                      data.species.length > 0
                        ? data.species.map((s) => ({
                            value: s.species_id,
                            label: `${s.name_en} (${s.code})`,
                          }))
                        : [{ value: '', label: 'Add a catch species first' }]
                    }
                  />
                  <Input
                    label={t('harbour.newFloorPrice')}
                    type="number"
                    mono
                    value={floorEditRupees}
                    onChange={(e) => setFloorEditRupees(e.target.value)}
                  />
                  <Button type="submit" variant="primary" disabled={data.species.length === 0} className="w-full">
                    {t('harbour.saveFloorSchedule')}
                  </Button>
                </form>
              </Card>
            </div>
          </div>
          <Disclosure
            open={templatesOpen}
            onToggle={() => setTemplatesOpen((prev) => !prev)}
            title="SMS & WhatsApp Notification Templates"
            summary="Customize automated buyer invoice and fisher credit confirmation copy"
            testId="harbour-templates-disclosure"
          >
            <NotificationTemplatesPanel token={token} />
          </Disclosure>
        </div>
      )}

      {activeTab === 'accounting' && (
        <div key="tab-accounting" className="flex flex-col gap-5 animate-tab-panel-in">
          {(() => {
            const totalBuyerDuePaise = data.buyers.reduce(
              (acc, b) => acc + BigInt(b.unsettled_payables_paise || '0'),
              0n
            );
            const buyerDueCue = totalBuyerDuePaise > 0n ? 'amber' : 'aqua';
            const batchCue = executiveSummary.pendingBatchesCount > 0 ? 'amber' : 'aqua';
            return (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3" data-testid="accounting-priority-strip">
                <div className={`p-3.5 rounded-[var(--radius-control)] border flex items-center justify-between gap-3 cue-stripe-${buyerDueCue}`}>
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-[var(--text-secondary)]">
                      1. Buyer Collections Due
                    </div>
                    <div className="text-lg font-bold font-mono-code tabular-nums text-[var(--text-primary)] mt-0.5">
                      {formatInrFromPaise(totalBuyerDuePaise)}
                    </div>
                  </div>
                  <span className={`px-2 py-0.5 rounded-[var(--radius-chip)] border text-[11px] font-semibold shrink-0 cue-surface-${buyerDueCue}`}>
                    {totalBuyerDuePaise > 0n ? 'Collect below' : 'All clear'}
                  </span>
                </div>
                <div className={`p-3.5 rounded-[var(--radius-control)] border flex items-center justify-between gap-3 cue-stripe-${batchCue}`}>
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-[var(--text-secondary)]">
                      2. Payout Batches &amp; UTR Clearing
                    </div>
                    <div className="text-lg font-bold font-mono-code tabular-nums text-[var(--text-primary)] mt-0.5">
                      {executiveSummary.pendingBatchesCount} pending UTR · {data.payoutBatches.length} total
                    </div>
                  </div>
                  <span className={`px-2 py-0.5 rounded-[var(--radius-chip)] border text-[11px] font-semibold shrink-0 cue-surface-${batchCue}`}>
                    {executiveSummary.pendingBatchesCount > 0 ? 'Action needed' : 'Reconciled'}
                  </span>
                </div>
              </div>
            );
          })()}

          <HarbourCollectionsCard data={data} token={token} onRefresh={onRefresh} />

          <Card
              title={t('harbour.payoutBatchesTitle')}
              subtitle="Close the harbour day: generate multi-beneficiary batch, export verified server-side bank file, track lifecycle & item returns"
              actions={
                batchSelection.archivedInDatasetCount > 0 ? (
                  <Button
                    variant="outline"
                    size="sm"
                    data-testid="restore-archived-batches-accounting-btn"
                    icon={<ArchiveRestore className="w-3.5 h-3.5" />}
                    onClick={() => restoreArchivedWithNotice(batchSelection.restoreArchived, 'payout batch', 'payout batches')}
                  >
                    Restore {batchSelection.archivedInDatasetCount} archived
                  </Button>
                ) : undefined
              }
            >
              <div className="flex flex-col gap-4">
                <div className="p-3 rounded-[var(--radius-control)] bg-[var(--bg-sunken)]/70 border border-[var(--border-hair)] flex flex-col gap-3">
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3 items-end">
                    <Input
                      label={t('harbour.bankUtrReference')}
                      mono
                      value={utrInput}
                      onChange={(e) => setUtrInput(e.target.value)}
                    />
                    <Select
                      label="Server Bank Upload CSV Format"
                      value={bankExportFormat}
                      onChange={(e) => setBankExportFormat(e.target.value as BankPayoutFormat)}
                      options={[
                        { value: 'FEDERAL_BANK', label: 'Federal Bank Corporate NEFT (.csv)' },
                        { value: 'SBI_CINB', label: 'SBI Corporate CINB IMPS (.csv)' },
                        { value: 'RAZORPAYX', label: 'RazorpayX Bulk Payouts (.csv)' },
                      ]}
                    />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--border-hair)]">
                    <div className="flex flex-wrap items-center gap-3 text-xs text-[var(--text-secondary)]">
                      <span className="font-semibold text-[var(--text-primary)]">
                        Include verified beneficiaries:
                      </span>
                      {(['FISHERMAN', 'AUCTIONEER', 'HMS', 'COOP'] as const).map((kind) => {
                        const checked = selectedBeneficiaryTypes.includes(kind);
                        return (
                          <label key={kind} className="inline-flex items-center gap-1.5 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                setSelectedBeneficiaryTypes((prev) =>
                                  prev.includes(kind)
                                    ? prev.filter((k) => k !== kind)
                                    : [...prev, kind]
                                )
                              }
                            />
                            <span>{humanizeCode(kind)}</span>
                          </label>
                        );
                      })}
                    </div>
                    <Button
                      variant="primary"
                      size="sm"
                      loading={mutating}
                      icon={<Landmark className="w-3.5 h-3.5" />}
                      onClick={() => void handleGenerateBatch()}
                    >
                      Generate Verified Batch
                    </Button>
                  </div>
                </div>
                <DataTable
                  caption="Payout Batches and UTR Reconciliation"
                  columns={batchColumns}
                  rows={batchSelection.visibleRows}
                  loading={isFetchingRows}
                  getRowKey={getBatchRowId}
                  selectedRowKeys={batchSelection.selectedIds}
                  onToggleRowSelection={(id) => {
                    reversalSelection.clearSelection();
                    batchSelection.toggleRow(id);
                  }}
                  onToggleSelectAll={(ids) => {
                    reversalSelection.clearSelection();
                    batchSelection.toggleSelectAll(ids);
                  }}
                  selectionAriaLabel="Select payout batch"
                />
              </div>
            </Card>

            <Disclosure
              open={reversalsOpen ?? executiveSummary.pendingReversalsCount > 0}
              onToggle={() => setReversalsOpen((prev) => !(prev ?? executiveSummary.pendingReversalsCount > 0))}
              title={t('harbour.dualKeyReversalsTitle')}
              summary={
                executiveSummary.pendingReversalsCount > 0
                  ? `${executiveSummary.pendingReversalsCount} reversal awaiting second-operator sign-off`
                  : t('harbour.dualKeyReversalsSub')
              }
              testId="accounting-reversals-disclosure"
            >
              <Card
                title={t('harbour.dualKeyReversalsTitle')}
                subtitle={t('harbour.dualKeyReversalsSub')}
                actions={
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant={showRequestReversal ? 'secondary' : 'outline'}
                      size="sm"
                      data-testid="toggle-request-reversal-btn"
                      icon={<RotateCcw className="w-3.5 h-3.5" />}
                      onClick={() => setShowRequestReversal((prev) => !prev)}
                    >
                      {showRequestReversal ? 'Cancel Request' : 'Request Reversal'}
                    </Button>
                    {reversalSelection.archivedInDatasetCount > 0 && (
                      <Button
                        variant="outline"
                        size="sm"
                        data-testid="restore-archived-reversals-btn"
                        icon={<ArchiveRestore className="w-3.5 h-3.5" />}
                        onClick={() => restoreArchivedWithNotice(reversalSelection.restoreArchived, 'reversal', 'reversals')}
                      >
                        Restore {reversalSelection.archivedInDatasetCount} archived
                      </Button>
                    )}
                  </div>
                }
              >
                <div className="flex flex-col gap-4">
                  {showRequestReversal && (
                    <form
                      onSubmit={handleRequestReversal}
                      data-testid="request-reversal-form"
                      className="p-3.5 rounded-[var(--radius-panel)] bg-[var(--bg-sunken)]/70 border border-[var(--border-hair)] grid grid-cols-1 md:grid-cols-12 gap-3 items-end animate-tab-panel-in"
                    >
                      <div className="md:col-span-4">
                        <Select
                          label="Original Journal to Reverse"
                          value={reversalJournalId || data.allocations[0]?.journal_id || ''}
                          onChange={(e) => setReversalJournalId(e.target.value)}
                          options={
                            data.allocations.length > 0
                              ? data.allocations.map((a) => ({
                                  value: a.journal_id,
                                  label: `${a.journal_id} · ${formatInrFromPaise(a.hammer_paise)}`,
                                }))
                              : [{ value: '', label: 'No posted sale journals available' }]
                          }
                        />
                      </div>
                      <div className="md:col-span-5">
                        <Input
                          label="Mandatory Audit Reason (Dispute / Correction)"
                          value={reversalReason}
                          onChange={(e) => setReversalReason(e.target.value)}
                          placeholder="e.g. Weight dispute confirmed after ice drain"
                        />
                      </div>
                      <div className="md:col-span-3">
                        <Button
                          type="submit"
                          variant="primary"
                          size="sm"
                          loading={mutating}
                          data-testid="submit-request-reversal-btn"
                          className="w-full"
                        >
                          Submit Key 1 Request
                        </Button>
                      </div>
                    </form>
                  )}

                  <DataTable
                    caption="Dual-Key Reversal Queue"
                    columns={reversalColumns}
                    rows={reversalSelection.visibleRows}
                    loading={isFetchingRows}
                    getRowKey={getReversalRowId}
                    selectedRowKeys={reversalSelection.selectedIds}
                    onToggleRowSelection={(id) => {
                      batchSelection.clearSelection();
                      reversalSelection.toggleRow(id);
                    }}
                    onToggleSelectAll={(ids) => {
                      batchSelection.clearSelection();
                      reversalSelection.toggleSelectAll(ids);
                    }}
                    selectionAriaLabel="Select reversal"
                  />
                </div>
              </Card>
            </Disclosure>

            <Disclosure
              open={bankKycOpen}
              onToggle={() => setBankKycOpen((prev) => !prev)}
              title="Beneficiary Bank Accounts & Two-Person KYC"
              summary="Register IFSC/account numbers & complete dual-operator approval for bank payouts"
              testId="accounting-bank-kyc-disclosure"
            >
              <BeneficiaryBankAccountsPanel data={data} token={token} onRefresh={onRefresh} />
            </Disclosure>

            <Disclosure
              open={bonusOpen}
              onToggle={() => setBonusOpen((prev) => !prev)}
              title="Annual Fisher Bonus Escrow Release (2% GTV Pool)"
              summary="Configure annual disbursement month & release accumulated fisher bonus funds"
              testId="accounting-bonus-disclosure"
            >
              <BonusEscrowReleasePanel token={token} onRefresh={onRefresh} />
            </Disclosure>

            <Disclosure
              open={gstOpen}
              onToggle={() => setGstOpen((prev) => !prev)}
              title="GST Tax Invoices & HSN / SAC Documents"
              summary={`${data.allocations.length} allocation record${data.allocations.length === 1 ? '' : 's'} available for GST compliance`}
              testId="accounting-gst-disclosure"
            >
              <GstDocumentsPanel token={token} allocations={data.allocations} />
            </Disclosure>

            <Disclosure
              open={ledgerAccountsOpen}
              onToggle={() => setLedgerAccountsOpen((prev) => !prev)}
              title={t('harbour.ledgerAccountsTitle')}
              summary={`${data.accounts.length} statutory asset, payable & escrow accounts`}
              testId="accounting-ledger-disclosure"
            >
              <Card
                title={t('harbour.ledgerAccountsTitle')}
                subtitle={t('harbour.ledgerAccountsSub')}
              >
                <DataTable
                  caption="Statutory Ledger Accounts"
                  columns={accountColumns}
                  rows={data.accounts}
                  loading={isFetchingRows}
                  getRowKey={(r) => r.account_id}
                />
              </Card>
            </Disclosure>
        </div>
      )}

      {activeTab === 'reports' && (
        <div key="tab-reports" className="flex flex-col gap-5 animate-tab-panel-in">
          <Card
            title="Statutory Compliance Exports & Auctioneer Return"
            subtitle="Download CSV ledgers or print-ready statutory audit statements"
            actions={
              <div className="flex flex-wrap items-center gap-2.5">
                <Button
                  variant="primary"
                  icon={<FileDown className="w-4 h-4" />}
                  onClick={handleExportSection22ReturnCsv}
                >
                  Download Auctioneer Return (CSV)
                </Button>
                <Button
                  variant="secondary"
                  icon={<Printer className="w-4 h-4" />}
                  onClick={() => window.print()}
                >
                  Print Statutory PDF Report
                </Button>
              </div>
            }
            sunkenFooter={
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1.5">
                  <ShieldCheck className="w-4 h-4 text-[var(--brand)]" />
                  <span>
                    Report totals verified equal to ledger balances for {data.tenant?.name_en}
                  </span>
                </span>
                <span className="font-mono-code">Generated at {new Date().toISOString()}</span>
              </div>
            }
          >
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div
                className={`p-4 rounded-[var(--radius-card)] bg-[var(--bg-sunken)] border border-[var(--border-hair)] flex flex-col gap-2 ${
                  data.allocations.length > 0 ? 'cue-stripe-aqua' : 'cue-stripe-amber'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-[var(--text-primary)]">Licensed Auctioneer Return</span>
                  <Badge
                    tone={data.allocations.length > 0 ? 'ok' : 'warn'}
                    label={data.allocations.length > 0 ? 'READY' : 'NO ALLOCATIONS YET'}
                  />
                </div>
                <p className="text-xs text-[var(--text-secondary)]">
                  Lots auctioned, vessels, buyers, hammer value, and 5% statutory split for the Authorised Officer.
                </p>
                <div className="text-xs font-mono-code text-[var(--text-muted)]">
                  {formatKgFromGrams(data.allocations.reduce((acc, a) => acc + BigInt(a.grams_allocated), 0n))} · {data.allocations.length} allocations
                </div>
              </div>
              <div
                className={`p-4 rounded-[var(--radius-card)] bg-[var(--bg-sunken)] border border-[var(--border-hair)] flex flex-col gap-2 ${
                  data.ledgerVerification.verified ? 'cue-stripe-aqua' : 'cue-stripe-danger'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-[var(--text-primary)]">HMS Apportionment &amp; Escrow Certificate</span>
                  <Badge
                    tone={data.ledgerVerification.verified ? 'ok' : 'danger'}
                    label={data.ledgerVerification.verified ? 'SHA-256 ANCHORED' : 'CHAIN CHECK'}
                  />
                </div>
                <p className="text-xs text-[var(--text-secondary)]">
                  Reconciles 95% fisherman net, 20% auctioneer, 20% HMS, 40% bonus escrow, and 20% co-op shares.
                </p>
                <div className="text-xs font-mono-code text-[var(--text-muted)] flex items-center gap-1.5">
                  <CheckCircle2 className="w-3.5 h-3.5 text-[var(--brand)]" />
                  <span>Head: {data.ledgerVerification.headHash.slice(0, 24)}…</span>
                </div>
              </div>
            </div>
          </Card>
          <ReportsShadowPanel data={data} token={token} />
        </div>
      )}

      {activeTab === 'audit' && (
        <div key="tab-audit" className="flex flex-col gap-5 animate-tab-panel-in">
          <OperatorAccessPanel token={token} onRefresh={onRefresh} />
          <OperatorManagementPanel token={token} onRefresh={onRefresh} />
          <Disclosure
            open={sessionHistoryOpen}
            onToggle={() => setSessionHistoryOpen((prev) => !prev)}
            title="Harbour Operator Session History & Regional Alerts"
            summary="Inspect login origins vs operator lastKnownLocation"
            testId="audit-session-history-disclosure"
          >
            <AdminSessionHistoryCard
              token={token}
              scopeLabel={data.tenant?.name_en ?? 'Active Harbour'}
              title="Harbour Operator Session History & Regional Alerts"
              subtitle="Highlights login attempts originating outside each operator’s usual region compared against lastKnownLocation"
              maxVisible={10}
            />
          </Disclosure>
          {auditLogsSection}
        </div>
      )}

      <GatePassVerifierModal
        open={gateVerifierOpen}
        onClose={() => setGateVerifierOpen(false)}
        data={data}
        token={token}
      />

      <DailyBriefingModal
        open={briefingOpen}
        onClose={() => setBriefingOpen(false)}
        data={data}
      />

      <PayoutBatchLifecycleModal
        open={Boolean(lifecycleBatch)}
        batch={lifecycleBatch}
        token={token}
        onClose={() => setLifecycleBatch(null)}
        onRefresh={onRefresh}
      />
    </div>
  );
};
