import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  FileDown,
  FileUp,
  ArrowRight,
  Sparkles,
  ShieldCheck,
} from 'lucide-react';
import {
  Button,
  Badge,
  Drawer,
  Tabs,
  Toast,
  SkeletonCard,
  SkeletonList,
} from '@web/ui/index.tsx';
import {
  apiRequest,
  downloadTextFile,
  formatInrFromPaise,
  formatLedgerInspectorCsv,
  generateSampleBankUtrCsv,
  generateInvalidSampleBankUtrCsv,
  parseAndMapBankUtrCsv,
  detectUtrStatusTransitions,
  buildUtrImportHistory,
  filterUtrImportHistory,
  buildStatutorySettlementVoucher,
  type BankUtrCsvMappedRow,
  type UtrStatusTransition,
  type LedgerCsvExportScope,
  type UtrImportBreakdownItem,
  type UtrImportHistoryEntry,
  type UtrImportHistoryFilter,
  type BootstrapData,
  type AuditLogRow,
  type PayoutBatchRow,
} from '@web/lib/api.ts';

import {
  UtrBulkHistoryTable,
  type SqlLruCacheBadgeInfo,
} from '@web/app/components/ledger-inspector/UtrBulkHistoryTable.tsx';
import { LedgerChartsAndJournals } from '@web/app/components/ledger-inspector/LedgerChartsAndJournals.tsx';

export interface GoldenVectorRow {
  mode: string;
  fisherman: string;
  bonus: string;
  auctioneer: string;
  hms: string;
  coop: string;
  hos: string;
  payable: string;
}

export interface LedgerInspectorDrawerProps {
  open: boolean;
  onClose: () => void;
  bootstrap: BootstrapData | null;
  token: string | null;
  goldenVectorRows: ReadonlyArray<GoldenVectorRow>;
  onRefresh: () => Promise<void>;
  autoOpenUtrMapperSignal?: number;
}

export const LedgerInspectorDrawer: React.FC<LedgerInspectorDrawerProps> = ({
  open,
  onClose,
  bootstrap,
  token,
  goldenVectorRows,
  onRefresh,
  autoOpenUtrMapperSignal = 0,
}) => {
  const isDemoMode = Boolean(bootstrap?.demoMode) && !import.meta.env.PROD;
  const [activeDrawerTab, setActiveDrawerTab] = useState<'utr' | 'journals' | 'history'>('utr');
  const [utrImportPanelOpen, setUtrImportPanelOpen] = useState(true);
  const [utrCsvText, setUtrCsvText] = useState('');
  const [utrSourceLabel, setUtrSourceLabel] = useState('Inline Bank UTR CSV');
  const [utrReconciling, setUtrReconciling] = useState(false);
  const [utrFeedback, setUtrFeedback] = useState<{
    tone: 'ok' | 'warn' | 'danger' | 'info';
    title: string;
    msg: string;
  } | null>(null);
  const [parseEpoch, setParseEpoch] = useState(0);
  const [transitions, setTransitions] = useState<Record<string, UtrStatusTransition>>({});
  const [expandedJournalId, setExpandedJournalId] = useState<string | null>(null);
  const [csvExportScope, setCsvExportScope] =
    useState<LedgerCsvExportScope>('LEDGER_ENTRIES');
  const [sessionImportHistory, setSessionImportHistory] = useState<
    ReadonlyArray<UtrImportHistoryEntry>
  >([]);
  const [historyFilter, setHistoryFilter] = useState<UtrImportHistoryFilter>('ALL');
  const [expandedHistoryId, setExpandedHistoryId] = useState<string | null>(null);
  const [cachedAllAuditLogs, setCachedAllAuditLogs] = useState<
    ReadonlyArray<AuditLogRow> | null
  >(null);
  const [cachedAllPayoutBatches, setCachedAllPayoutBatches] = useState<
    ReadonlyArray<PayoutBatchRow> | null
  >(null);
  const [lruCacheInfo, setLruCacheInfo] = useState<SqlLruCacheBadgeInfo | null>(null);
  const [loadingAuditImports, setLoadingAuditImports] = useState(false);
  const [verifyingChain, setVerifyingChain] = useState(false);
  const [liveVerifyResult, setLiveVerifyResult] = useState<{
    verified: boolean;
    entryCount: number;
    lastEntrySeq: string;
    headHash: string;
  } | null>(null);

  const handleVerifyLedgerChain = async (): Promise<void> => {
    if (!token) return;
    setVerifyingChain(true);
    setUtrFeedback(null);
    try {
      const res = await apiRequest<{
        verified: boolean;
        entryCount: number;
        lastEntrySeq: string;
        headHash: string;
      }>('/api/v1/ledger/verify', {
        method: 'GET',
        token,
      });
      setLiveVerifyResult(res);
      setUtrFeedback({
        tone: res.verified ? 'ok' : 'danger',
        title: res.verified
          ? `SHA-256 Chain Verified (${res.entryCount} entries)`
          : 'Ledger Chain Integrity Alert',
        msg: res.verified
          ? `Every append-only entry through Seq #${res.lastEntrySeq} re-hashed cleanly (head ${res.headHash.slice(0, 14)}…).`
          : 'One or more ledger entry hashes failed verification.',
      });
    } catch (err) {
      setUtrFeedback({
        tone: 'danger',
        title: 'Ledger Verification Failed',
        msg: err instanceof Error ? err.message : 'Unable to verify ledger chain.',
      });
    } finally {
      setVerifyingChain(false);
    }
  };

  const utrCsvInputRef = useRef<HTMLInputElement | null>(null);
  const prevRowsRef = useRef<ReadonlyArray<BankUtrCsvMappedRow>>([]);

  useEffect(() => {
    if (!open || !token || historyFilter !== 'ALL') {
      return;
    }
    let cancelled = false;
    setLoadingAuditImports(true);
    void apiRequest<{
      cacheStatus: 'HIT' | 'MISS' | 'BYPASS';
      cachedAtIso: string;
      stats: {
        hits: number;
        misses: number;
        hitRatioPct: number;
      };
      auditLogs: ReadonlyArray<AuditLogRow>;
      payoutBatches: ReadonlyArray<PayoutBatchRow>;
    }>('/api/v1/ledger/audit-imports?view=ALL', {
      method: 'GET',
      token,
    })
      .then((res) => {
        if (cancelled) return;
        setCachedAllAuditLogs(res.auditLogs);
        setCachedAllPayoutBatches(res.payoutBatches);
        setLruCacheInfo({
          cacheStatus: res.cacheStatus,
          hits: res.stats.hits,
          misses: res.stats.misses,
          hitRatioPct: res.stats.hitRatioPct,
          cachedAtIso: res.cachedAtIso,
        });
      })
      .catch(() => {
        if (!cancelled) {
          setLruCacheInfo(null);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingAuditImports(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, token, historyFilter, bootstrap?.auditLogs]);

  const parsedUtrCsv = parseAndMapBankUtrCsv(
    utrCsvText,
    bootstrap?.payoutBatches ?? []
  );

  const effectiveAuditLogs =
    historyFilter === 'ALL' && cachedAllAuditLogs
      ? cachedAllAuditLogs
      : bootstrap?.auditLogs ?? [];
  const effectivePayoutBatches =
    historyFilter === 'ALL' && cachedAllPayoutBatches
      ? cachedAllPayoutBatches
      : bootstrap?.payoutBatches ?? [];

  const importHistoryEntries = useMemo(
    () =>
      buildUtrImportHistory({
        auditLogs: effectiveAuditLogs,
        payoutBatches: effectivePayoutBatches,
        sessionImports: sessionImportHistory,
      }),
    [effectiveAuditLogs, effectivePayoutBatches, sessionImportHistory]
  );

  const filteredHistoryEntries = useMemo(
    () => filterUtrImportHistory(importHistoryEntries, historyFilter),
    [importHistoryEntries, historyFilter]
  );

  const totalHistoricalBatchesReconciled = useMemo(
    () =>
      importHistoryEntries.reduce(
        (sum, item) => sum + item.batchesReconciledCount,
        0
      ),
    [importHistoryEntries]
  );

  // Track status transitions (e.g., INVALID_UTR -> READY_TO_RECONCILE) whenever CSV rows update
  useEffect(() => {
    const detected = detectUtrStatusTransitions(prevRowsRef.current, parsedUtrCsv.rows);
    if (Object.keys(detected).length > 0) {
      setTransitions((prev) => ({ ...prev, ...detected }));
    }
    prevRowsRef.current = parsedUtrCsv.rows;
    setParseEpoch((n) => n + 1);
  }, [utrCsvText, bootstrap?.payoutBatches]);

  useEffect(() => {
    if ((open || autoOpenUtrMapperSignal > 0) && bootstrap) {
      setUtrImportPanelOpen(true);
      if (autoOpenUtrMapperSignal > 0) {
        setActiveDrawerTab('utr');
        setCsvExportScope('RECONCILIATION_STATUS');
      }
      if (!utrCsvText.trim() && bootstrap.payoutBatches.length > 0) {
        setUtrCsvText(generateSampleBankUtrCsv(bootstrap.payoutBatches));
      }
    }
  }, [open, autoOpenUtrMapperSignal, bootstrap]);

  useEffect(() => {
    const firstEntry = importHistoryEntries[0];
    if (expandedHistoryId === null && firstEntry) {
      setExpandedHistoryId(firstEntry.importId);
    }
  }, [expandedHistoryId, importHistoryEntries]);

  const handleOpenUtrCsvImport = (triggerFileDialog = true): void => {
    setUtrImportPanelOpen(true);
    setCsvExportScope('RECONCILIATION_STATUS');
    setUtrFeedback(null);
    if (!utrCsvText.trim() && bootstrap && bootstrap.payoutBatches.length > 0) {
      setUtrCsvText(generateSampleBankUtrCsv(bootstrap.payoutBatches));
    }
    if (triggerFileDialog && utrCsvInputRef.current) {
      utrCsvInputRef.current.value = '';
      utrCsvInputRef.current.click();
    }
  };

  const handleUtrCsvFileChange = async (
    e: React.ChangeEvent<HTMLInputElement>
  ): Promise<void> => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const content = await file.text();
      setUtrCsvText(content);
      setUtrSourceLabel(file.name);
      setUtrImportPanelOpen(true);
      setCsvExportScope('RECONCILIATION_STATUS');
      const preview = parseAndMapBankUtrCsv(
        content,
        bootstrap?.payoutBatches ?? []
      );
      const invalidOrUnmatched = preview.invalidUtrCount + preview.unmatchedCount;
      if (preview.readyCount === 0 && preview.rows.length > 0) {
        const newId = `IMP-FILE-${Date.now()}`;
        const invalidRows: UtrImportBreakdownItem[] = preview.rows
          .filter((r) => r.status !== 'READY_TO_RECONCILE')
          .map((r) => ({
            batchCode: r.matchedBatch?.batch_code ?? (r.rawBatchRef || 'UNMATCHED_REF'),
            batchId: r.matchedBatch?.batch_id ?? null,
            bankUtr: r.bankUtr || '—',
            status: r.status === 'UNMATCHED_BATCH' ? 'UNMATCHED_BATCH' : 'INVALID_UTR',
            reason: r.reason,
          }));
        setSessionImportHistory((prev) => [
          {
            importId: newId,
            timestampIso: new Date().toISOString(),
            actorName: 'Current Operator (CSV Upload)',
            sourceLabel: file.name,
            status: 'VALIDATION_WARN',
            batchesReconciledCount: 0,
            totalRowsParsed: preview.rows.length,
            invalidOrUnmatchedCount: invalidOrUnmatched,
            batchCodes: preview.rows
              .map((r) => r.matchedBatch?.batch_code ?? r.rawBatchRef)
              .filter(Boolean),
            bankUtrs: preview.rows.map((r) => r.bankUtr).filter(Boolean),
            mappedItems: [],
            invalidItems: invalidRows,
          },
          ...prev,
        ]);
        setExpandedHistoryId(newId);
      }
      setUtrFeedback({
        tone: preview.readyCount > 0 ? 'info' : 'warn',
        title: `Loaded ${file.name}`,
        msg: `Parsed ${preview.rows.length} CSV row(s): ${preview.readyCount} READY_TO_RECONCILE, ${preview.invalidUtrCount} INVALID_UTR, ${preview.unmatchedCount} UNMATCHED_BATCH.`,
      });
    } catch (err) {
      setUtrFeedback({
        tone: 'danger',
        title: 'CSV File Read Error',
        msg: err instanceof Error ? err.message : 'Could not read CSV file',
      });
    }
  };

  const handleBulkReconcileUtrCsv = async (): Promise<void> => {
    if (!token) return;
    const readyRows = parsedUtrCsv.rows.filter(
      (r) => r.status === 'READY_TO_RECONCILE' && r.matchedBatch
    );
    if (readyRows.length === 0) return;

    const invalidOrUnmatchedCount =
      parsedUtrCsv.invalidUtrCount + parsedUtrCsv.unmatchedCount;
    const invalidBreakdownItems: UtrImportBreakdownItem[] = parsedUtrCsv.rows
      .filter((r) => r.status !== 'READY_TO_RECONCILE')
      .map((r) => ({
        batchCode: r.matchedBatch?.batch_code ?? (r.rawBatchRef || 'UNMATCHED_REF'),
        batchId: r.matchedBatch?.batch_id ?? null,
        bankUtr: r.bankUtr || '—',
        status: r.status === 'UNMATCHED_BATCH' ? 'UNMATCHED_BATCH' : 'INVALID_UTR',
        reason: r.reason,
      }));

    setUtrReconciling(true);
    setUtrFeedback(null);
    try {
      const res = await apiRequest<{
        auditId?: string;
        timestampIso?: string;
        sourceLabel?: string;
        reconciledCount: number;
        reconciled: ReadonlyArray<{
          batchId: string;
          batchCode: string;
          status: string;
          bankUtr: string;
        }>;
      }>('/api/v1/payout-batches/bulk-reconcile', {
        method: 'POST',
        token,
        idempotencyKey: `IDEM-UTR-${Date.now()}`,
        body: {
          sourceLabel: utrSourceLabel,
          totalRowsParsed: parsedUtrCsv.rows.length,
          invalidOrUnmatchedCount,
          items: readyRows.map((r) => ({
            batchId: r.matchedBatch!.batch_id,
            bankUtr: r.bankUtr,
          })),
          invalidItems: invalidBreakdownItems,
        },
      });
      const recordedAuditId = res.auditId ?? `IMP-BULK-${Date.now()}`;
      const mappedBreakdownItems: UtrImportBreakdownItem[] = res.reconciled.map((b) => ({
        batchCode: b.batchCode,
        batchId: b.batchId,
        bankUtr: b.bankUtr,
        status: 'RECONCILED_UTR',
        reason: 'Successfully mapped and reconciled to nodal payout batch',
      }));
      setSessionImportHistory((prev) => [
        {
          importId: recordedAuditId,
          timestampIso: res.timestampIso ?? new Date().toISOString(),
          actorName: 'Deepa Krishnan (HMS Chief Accountant)',
          sourceLabel: res.sourceLabel ?? utrSourceLabel,
          status:
            invalidOrUnmatchedCount > 0 ? 'PARTIAL_RECONCILED' : 'RECONCILED',
          batchesReconciledCount: res.reconciledCount,
          totalRowsParsed: parsedUtrCsv.rows.length,
          invalidOrUnmatchedCount,
          batchCodes: res.reconciled.map((b) => b.batchCode),
          bankUtrs: res.reconciled.map((b) => b.bankUtr),
          mappedItems: mappedBreakdownItems,
          invalidItems: invalidBreakdownItems,
        },
        ...prev.filter((item) => item.importId !== recordedAuditId),
      ]);
      setExpandedHistoryId(recordedAuditId);
      await onRefresh();
      const codes = res.reconciled.map((b) => `${b.batchCode} → ${b.bankUtr}`).join(', ');
      setUtrFeedback({
        tone: 'ok',
        title: `Reconciled ${res.reconciledCount} Nodal Payout Batch(es)`,
        msg: `Marked payout batches as UTR reconciled: ${codes}`,
      });
    } catch (err) {
      setSessionImportHistory((prev) => [
        {
          importId: `IMP-ERR-${Date.now()}`,
          timestampIso: new Date().toISOString(),
          actorName: 'Current Operator',
          sourceLabel: utrSourceLabel,
          status: 'FAILED',
          batchesReconciledCount: 0,
          totalRowsParsed: parsedUtrCsv.rows.length,
          invalidOrUnmatchedCount: parsedUtrCsv.rows.length,
          batchCodes: readyRows.map((r) => r.matchedBatch!.batch_code),
          bankUtrs: readyRows.map((r) => r.bankUtr),
          mappedItems: [],
          invalidItems: parsedUtrCsv.rows.map((r) => ({
            batchCode: r.matchedBatch?.batch_code ?? (r.rawBatchRef || 'UNMATCHED_REF'),
            batchId: r.matchedBatch?.batch_id ?? null,
            bankUtr: r.bankUtr || '—',
            status: r.status === 'UNMATCHED_BATCH' ? 'UNMATCHED_BATCH' : 'INVALID_UTR',
            reason: r.reason,
          })),
        },
        ...prev,
      ]);
      setUtrFeedback({
        tone: 'danger',
        title: 'Bulk UTR Reconciliation Failed',
        msg: err instanceof Error ? err.message : 'Error reconciling payout batches',
      });
    } finally {
      setUtrReconciling(false);
    }
  };

  const handleDownloadCsv = (overrideScope?: LedgerCsvExportScope): void => {
    if (!bootstrap) return;
    const targetScope = overrideScope ?? csvExportScope;
    if (overrideScope) {
      setCsvExportScope(overrideScope);
    }
    const payload = formatLedgerInspectorCsv({
      scope: targetScope,
      entries: bootstrap.entries,
      journals: bootstrap.journals,
      payoutBatches: bootstrap.payoutBatches,
      mappedUtrRows: parsedUtrCsv.rows,
      transitions,
      expandedJournalId,
    });
    downloadTextFile(payload.filename, payload.content);
    setUtrFeedback({
      tone: 'ok',
      title: `Exported ${payload.label} CSV`,
      msg: `Downloaded ${payload.filename} (${payload.rowCount} formatted row${payload.rowCount === 1 ? '' : 's'}).`,
    });
  };

  const handleExportSettlementVoucher = (): void => {
    if (!bootstrap?.tenant) return;
    const voucher = buildStatutorySettlementVoucher({
      tenantId: bootstrap.tenant.tenant_id,
      tenantNameEn: bootstrap.tenant.name_en,
      chainHeadHash: bootstrap.ledgerVerification.headHash,
      chainVerified: bootstrap.ledgerVerification.verified,
      entryCount: bootstrap.ledgerVerification.entryCount,
      batches: bootstrap.payoutBatches,
    });
    downloadTextFile(
      `${voucher.voucherId}-Settlement-Statement.json`,
      JSON.stringify(voucher, null, 2),
      'application/json;charset=utf-8;'
    );
    setUtrFeedback({
      tone: 'ok',
      title: `Exported Statutory Settlement Voucher (${voucher.voucherId})`,
      msg: `Signed with SHA-256 proof ${voucher.voucherProofSha256.slice(0, 16)}… across ${voucher.batches.length} payout batches.`,
    });
  };

  const handleSimulateSignedBankWebhook = async (): Promise<void> => {
    if (!isDemoMode || !bootstrap?.tenant?.tenant_id || !token) return;
    setUtrReconciling(true);
    setUtrFeedback(null);
    try {
      const res = await apiRequest<{
        eventId: string;
        bankCode: string;
        signatureHex: string;
        reconciledCount: number;
        reconciled: ReadonlyArray<{
          batchId: string;
          batchCode: string;
          status: string;
          bankUtr: string;
        }>;
      }>('/api/v1/webhooks/bank-nodal', {
        method: 'POST',
        token,
        body: {
          simulateSigned: true,
          bankCode: 'FDRL-NODAL-ISO20022',
          tenantId: bootstrap.tenant.tenant_id,
        },
      });
      await onRefresh();
      setUtrFeedback({
        tone: 'ok',
        title: `Bank Nodal Webhook Verified (${res.bankCode})`,
        msg: `Signed callback (${res.signatureHex.slice(0, 16)}…) verified & auto-reconciled ${res.reconciledCount} batch(es).`,
      });
    } catch (err) {
      setUtrFeedback({
        tone: 'danger',
        title: 'Bank Nodal Webhook Rejected',
        msg: err instanceof Error ? err.message : 'Webhook callback failed',
      });
    } finally {
      setUtrReconciling(false);
    }
  };

  const headHashFull = bootstrap?.ledgerVerification.headHash ?? '—';
  const headHashCompact =
    headHashFull.length > 18
      ? `${headHashFull.slice(0, 10)}…${headHashFull.slice(-8)}`
      : headHashFull;
  const reconciledBatchCount = (bootstrap?.payoutBatches ?? []).filter(
    (b) => b.status === 'RECONCILED_UTR'
  ).length;
  const totalBatchCount = bootstrap?.payoutBatches.length ?? 0;

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="Statutory Ledger & UTR Inspector"
      subtitle="SHA-256 double-entry audit trail & T+0 nodal bank clearing"
      footer={
        <div className="w-full flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <select
              aria-label="CSV Export View Scope"
              value={csvExportScope}
              onChange={(e) => setCsvExportScope(e.target.value as LedgerCsvExportScope)}
              className="h-9 px-3 rounded-[var(--radius-control)] bg-[var(--bg-surface)] border border-[var(--control-border)] text-xs font-medium text-[var(--text-primary)] cursor-pointer focus:outline-none focus:border-[var(--brand)]"
            >
              <option value="LEDGER_ENTRIES">Entries CSV</option>
              <option value="PAYOUT_BATCHES">Batches CSV</option>
              <option value="RECONCILIATION_STATUS">UTR Status CSV</option>
            </select>
            <Button
              variant="outline"
              size="sm"
              icon={<FileDown className="w-3.5 h-3.5" />}
              disabled={!bootstrap}
              onClick={() => handleDownloadCsv()}
            >
              Export
            </Button>
            <Button
              variant="outline"
              size="sm"
              data-testid="export-settlement-voucher-btn"
              disabled={!bootstrap}
              onClick={handleExportSettlementVoucher}
            >
              Voucher
            </Button>
            {isDemoMode && (
              <Button
                variant="outline"
                size="sm"
                data-testid="simulate-bank-webhook-btn"
                disabled={!bootstrap || utrReconciling}
                onClick={() => void handleSimulateSignedBankWebhook()}
              >
                Webhook Sync
              </Button>
            )}
          </div>
          <Button variant="primary" size="sm" onClick={onClose}>
            Done
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-5">
        <input
          ref={utrCsvInputRef}
          type="file"
          accept=".csv,text/csv"
          aria-label="Upload Bank UTR CSV file"
          className="hidden"
          onChange={(e) => void handleUtrCsvFileChange(e)}
        />

        {/* Compact 3-column Chain & Clearing Summary */}
        <section className="rounded-[var(--radius-card)] bg-[var(--bg-sunken)] border border-[var(--border-hair)] overflow-hidden">
          <div className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hair)]">
            <span className="text-xs font-semibold text-[var(--text-primary)]">
              SHA-256 Chain Verification
            </span>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                data-testid="verify-ledger-chain-btn"
                loading={verifyingChain}
                disabled={!token}
                icon={<ShieldCheck className="w-3.5 h-3.5" />}
                onClick={() => void handleVerifyLedgerChain()}
              >
                Verify Live Chain
              </Button>
              <Badge
                tone={
                  (liveVerifyResult?.verified ?? bootstrap?.ledgerVerification.verified)
                    ? 'ok'
                    : 'danger'
                }
                label={
                  (liveVerifyResult?.verified ?? bootstrap?.ledgerVerification.verified)
                    ? 'VERIFIED'
                    : 'FAILED'
                }
              />
            </div>
          </div>
          <dl className="grid grid-cols-3 divide-x divide-[var(--border-hair)] bg-[var(--bg-surface)] text-xs">
            <div className="px-3.5 py-2.5 flex flex-col gap-0.5">
              <dt className="text-[11px] font-medium text-[var(--text-muted)]">Ledger Entries</dt>
              <dd className="text-sm font-bold text-[var(--text-primary)] tabular-nums">
                {liveVerifyResult?.entryCount ?? bootstrap?.ledgerVerification.entryCount ?? 0}
              </dd>
              <dd className="text-[11px] text-[var(--text-muted)] tabular-nums">
                Seq #{liveVerifyResult?.lastEntrySeq ?? bootstrap?.ledgerVerification.lastEntrySeq ?? '0'}
              </dd>
            </div>
            <div className="px-3.5 py-2.5 flex flex-col gap-0.5">
              <dt className="text-[11px] font-medium text-[var(--text-muted)]">Payout Batches</dt>
              <dd className="text-sm font-bold text-[var(--text-primary)] tabular-nums">
                {reconciledBatchCount} / {totalBatchCount}
              </dd>
              <dd className="text-[11px] text-[var(--text-muted)]">UTR cleared</dd>
            </div>
            <div className="px-3.5 py-2.5 flex flex-col gap-0.5 min-w-0">
              <dt className="text-[11px] font-medium text-[var(--text-muted)]">Head Hash</dt>
              <dd
                className="text-xs font-semibold text-[var(--text-primary)] tabular-nums truncate mt-0.5"
                title={liveVerifyResult?.headHash ?? headHashFull}
              >
                {liveVerifyResult?.headHash
                  ? `${liveVerifyResult.headHash.slice(0, 10)}…${liveVerifyResult.headHash.slice(-8)}`
                  : headHashCompact}
              </dd>
              <dd className="text-[11px] text-[var(--text-muted)]">Immutable proof</dd>
            </div>
          </dl>
        </section>

        {utrFeedback && (
          <Toast
            tone={utrFeedback.tone}
            title={utrFeedback.title}
            message={utrFeedback.msg}
            onDismiss={() => setUtrFeedback(null)}
          />
        )}

        {!bootstrap && (
          <div
            role="status"
            aria-busy="true"
            aria-label="Loading statutory ledger records…"
            data-testid="ledger-drawer-skeleton"
            className="flex flex-col gap-4"
          >
            <span className="sr-only">Loading statutory ledger records…</span>
            <SkeletonCard showHeader>
              <SkeletonList items={3} variant="compact" surface="sunken" />
            </SkeletonCard>
            <SkeletonCard showHeader>
              <SkeletonList items={3} variant="detailed" surface="card" />
            </SkeletonCard>
          </div>
        )}

        {bootstrap && (
          <>
            <Tabs
              items={[
                { id: 'utr', label: 'UTR Clearing', badge: bootstrap.payoutBatches.length },
                { id: 'journals', label: 'Journals & Volume', badge: bootstrap.journals.length },
                { id: 'history', label: 'History & Audit', badge: importHistoryEntries.length },
              ]}
              activeId={activeDrawerTab}
              onChange={(id) => {
                const next = id as 'utr' | 'journals' | 'history';
                setActiveDrawerTab(next);
                if (next === 'utr') setCsvExportScope('RECONCILIATION_STATUS');
                if (next === 'journals') setCsvExportScope('LEDGER_ENTRIES');
                if (next === 'history') setCsvExportScope('PAYOUT_BATCHES');
              }}
            />

            {activeDrawerTab === 'utr' && (
              <div className="flex flex-col gap-5">
                {/* Active Payout Batches List */}
                <section className="flex flex-col gap-2">
                  <div className="flex items-baseline justify-between gap-2">
                    <h4 className="text-sm font-semibold text-[var(--text-primary)]">
                      Active Payout Batches
                    </h4>
                    <span className="text-[11px] text-[var(--text-muted)] tabular-nums">
                      {bootstrap.payoutBatches.length}{' '}
                      {bootstrap.payoutBatches.length === 1 ? 'batch' : 'batches'}
                    </span>
                  </div>
                  <div className="rounded-[var(--radius-card)] bg-[var(--bg-surface)] border border-[var(--border-hair)] divide-y divide-[var(--border-hair)] overflow-hidden">
                    {bootstrap.payoutBatches.map((b) => (
                      <div
                        key={b.batch_id}
                        className="px-4 py-3 text-xs flex items-center justify-between gap-3 transition-utr-pill"
                      >
                        <div className="min-w-0">
                          <div className="font-semibold text-[var(--text-primary)] tabular-nums truncate">
                            {b.batch_code}
                          </div>
                          <div className="text-[11px] text-[var(--text-secondary)] tabular-nums truncate mt-0.5">
                            {b.bank_utr ? `UTR ${b.bank_utr}` : 'Awaiting nodal bank UTR'}
                          </div>
                        </div>
                        <div className="flex items-center gap-3 shrink-0">
                          <span className="text-[13px] font-bold text-[var(--text-primary)] tabular-nums whitespace-nowrap">
                            {formatInrFromPaise(b.total_amount_paise)}
                          </span>
                          <Badge
                            tone={b.status === 'RECONCILED_UTR' ? 'ok' : 'warn'}
                            label={b.status}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                </section>

                {/* Bank UTR CSV Mapper */}
                <section className="flex flex-col gap-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h4 className="text-sm font-semibold text-[var(--text-primary)]">
                        Bank UTR CSV Mapper
                      </h4>
                      <p className="text-xs text-[var(--text-muted)]">
                        Upload or paste nodal bank clearing CSV rows to reconcile batches
                      </p>
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        if (!utrCsvText.trim()) {
                          setUtrCsvText(generateSampleBankUtrCsv(bootstrap.payoutBatches));
                        }
                        setUtrImportPanelOpen((prev) => !prev);
                      }}
                    >
                      {utrImportPanelOpen ? 'Hide Mapper' : 'Open Mapper'}
                    </Button>
                  </div>

                  {utrImportPanelOpen && (
                    <div className="rounded-[var(--radius-card)] bg-[var(--bg-sunken)]/70 border border-[var(--border-hair)] p-4 flex flex-col gap-3 animate-utr-row-in">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Button
                            variant="outline"
                            size="sm"
                            icon={<FileUp className="w-3.5 h-3.5" />}
                            onClick={() => handleOpenUtrCsvImport(true)}
                          >
                            Upload .CSV
                          </Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            icon={<Sparkles className="w-3.5 h-3.5" />}
                            onClick={() => {
                              setCsvExportScope('RECONCILIATION_STATUS');
                              setUtrSourceLabel('Nodal-Bank-Verified-UTR.csv');
                              setUtrCsvText(generateSampleBankUtrCsv(bootstrap.payoutBatches));
                            }}
                          >
                            Fix to READY_TO_RECONCILE
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                              setTransitions({});
                              setCsvExportScope('RECONCILIATION_STATUS');
                              setUtrSourceLabel('Simulated-Invalid-UTR.csv');
                              const invalidContent = generateInvalidSampleBankUtrCsv(
                                bootstrap.payoutBatches
                              );
                              setUtrCsvText(invalidContent);
                              const invalidPreview = parseAndMapBankUtrCsv(
                                invalidContent,
                                bootstrap.payoutBatches
                              );
                              const valImportId = `IMP-VAL-${Date.now()}`;
                              setSessionImportHistory((prev) => [
                                {
                                  importId: valImportId,
                                  timestampIso: new Date().toISOString(),
                                  actorName: 'Current Operator (Validation Check)',
                                  sourceLabel: 'Simulated-Invalid-UTR.csv',
                                  status: 'VALIDATION_WARN',
                                  batchesReconciledCount: 0,
                                  totalRowsParsed: invalidPreview.rows.length,
                                  invalidOrUnmatchedCount:
                                    invalidPreview.invalidUtrCount +
                                    invalidPreview.unmatchedCount,
                                  batchCodes: invalidPreview.rows
                                    .map((r) => r.matchedBatch?.batch_code ?? r.rawBatchRef)
                                    .filter(Boolean),
                                  bankUtrs: invalidPreview.rows
                                    .map((r) => r.bankUtr)
                                    .filter(Boolean),
                                  mappedItems: [],
                                  invalidItems: invalidPreview.rows.map((r) => ({
                                    batchCode:
                                      r.matchedBatch?.batch_code ??
                                      (r.rawBatchRef || 'UNMATCHED_REF'),
                                    batchId: r.matchedBatch?.batch_id ?? null,
                                    bankUtr: r.bankUtr || '—',
                                    status:
                                      r.status === 'UNMATCHED_BATCH'
                                        ? 'UNMATCHED_BATCH'
                                        : 'INVALID_UTR',
                                    reason: r.reason,
                                  })),
                                },
                                ...prev,
                              ]);
                              setExpandedHistoryId(valImportId);
                            }}
                          >
                            Simulate INVALID_UTR
                          </Button>
                        </div>
                      </div>

                      <textarea
                        aria-label="Bank UTR CSV Input"
                        rows={3}
                        value={utrCsvText}
                        onChange={(e) => {
                          setCsvExportScope('RECONCILIATION_STATUS');
                          setUtrCsvText(e.target.value);
                        }}
                        placeholder={'batch_code,bank_utr\nMUN-PAY-20261106-01,HDFC000261106991'}
                        className="w-full p-3 rounded-[var(--radius-control)] bg-[var(--bg-surface)] border border-[var(--border-strong)] text-xs tabular-nums text-[var(--text-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--focus)]"
                      />

                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge
                            tone={parsedUtrCsv.readyCount > 0 ? 'ok' : 'neutral'}
                            label={`${parsedUtrCsv.readyCount} Ready`}
                          />
                          {parsedUtrCsv.invalidUtrCount > 0 && (
                            <Badge
                              tone="warn"
                              label={`${parsedUtrCsv.invalidUtrCount} Invalid UTR`}
                            />
                          )}
                          {parsedUtrCsv.unmatchedCount > 0 && (
                            <Badge
                              tone="danger"
                              label={`${parsedUtrCsv.unmatchedCount} Unmatched`}
                            />
                          )}
                        </div>
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={parsedUtrCsv.readyCount === 0 || utrReconciling}
                          onClick={() => void handleBulkReconcileUtrCsv()}
                        >
                          {utrReconciling
                            ? 'Reconciling…'
                            : `Reconcile ${parsedUtrCsv.readyCount} Matched ${parsedUtrCsv.readyCount === 1 ? 'Batch' : 'Batches'}`}
                        </Button>
                      </div>

                      {parsedUtrCsv.rows.length > 0 && (
                        <div
                          key={`utr-preview-${parseEpoch}`}
                          className="rounded-[var(--radius-control)] bg-[var(--bg-surface)] border border-[var(--border-hair)] divide-y divide-[var(--border-hair)] max-h-56 overflow-y-auto"
                          aria-live="polite"
                        >
                          {parsedUtrCsv.rows.map((row) => {
                            const rowTransition = transitions[row.rowKey];
                            const upgradedFromInvalid =
                              rowTransition?.from === 'INVALID_UTR' &&
                              row.status === 'READY_TO_RECONCILE';
                            return (
                              <div
                                key={`${row.rowKey}-${row.rowNumber}`}
                                className={`px-3.5 py-2.5 text-xs flex flex-col gap-1 animate-utr-row-in ${
                                  upgradedFromInvalid ? 'bg-[var(--brand-soft)]/50' : ''
                                }`}
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span className="font-semibold text-[var(--text-primary)] tabular-nums truncate">
                                    {row.matchedBatch
                                      ? row.matchedBatch.batch_code
                                      : row.rawBatchRef || `Row #${row.rowNumber}`}
                                  </span>
                                  <div className="flex items-center gap-2 shrink-0">
                                    {row.matchedBatch && (
                                      <span className="font-bold text-[var(--text-primary)] tabular-nums whitespace-nowrap">
                                        {formatInrFromPaise(row.matchedBatch.total_amount_paise)}
                                      </span>
                                    )}
                                    <span
                                      key={`${row.rowKey}-${row.status}`}
                                      className="inline-flex animate-utr-status-flip"
                                    >
                                      <Badge
                                        tone={
                                          row.status === 'READY_TO_RECONCILE'
                                            ? 'ok'
                                            : row.status === 'INVALID_UTR'
                                              ? 'warn'
                                              : 'danger'
                                        }
                                        label={row.status}
                                      />
                                    </span>
                                  </div>
                                </div>
                                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
                                  <span className="truncate">{row.reason}</span>
                                  <span className="font-semibold text-[var(--brand)] tabular-nums shrink-0">
                                    {row.bankUtr || '—'}
                                  </span>
                                </div>

                                {upgradedFromInvalid && (
                                  <div className="pt-1.5 mt-0.5 border-t border-[var(--navy-200)] flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--brand-soft-fg)]">
                                    <span className="inline-flex items-center gap-1.5 font-semibold whitespace-nowrap">
                                      <span>INVALID_UTR</span>
                                      <ArrowRight className="w-3 h-3 shrink-0" />
                                      <span>READY_TO_RECONCILE</span>
                                    </span>
                                    <span className="tabular-nums text-[var(--text-secondary)]">
                                      UTR verified ({row.bankUtr.length} chars)
                                    </span>
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </section>
              </div>
            )}

            {activeDrawerTab === 'journals' && (
              <div className="flex flex-col gap-5">
                <LedgerChartsAndJournals
                  bootstrap={bootstrap}
                  goldenVectorRows={goldenVectorRows}
                  expandedJournalId={expandedJournalId}
                  onToggleJournal={(journalId) => {
                    setCsvExportScope('LEDGER_ENTRIES');
                    setExpandedJournalId((prev) => (prev === journalId ? null : journalId));
                  }}
                  onOpenCsvImport={handleOpenUtrCsvImport}
                  onDownloadCsv={handleDownloadCsv}
                />
              </div>
            )}

            {activeDrawerTab === 'history' && (
              <UtrBulkHistoryTable
                auditLogs={effectiveAuditLogs}
                importHistoryEntries={importHistoryEntries}
                filteredHistoryEntries={filteredHistoryEntries}
                totalHistoricalBatchesReconciled={totalHistoricalBatchesReconciled}
                historyFilter={historyFilter}
                onFilterChange={setHistoryFilter}
                expandedHistoryId={expandedHistoryId}
                onToggleExpand={(importId) =>
                  setExpandedHistoryId((prev) => (prev === importId ? null : importId))
                }
                lruCacheInfo={lruCacheInfo}
                loading={loadingAuditImports && !cachedAllAuditLogs}
              />
            )}
          </>
        )}
      </div>
    </Drawer>
  );
};
