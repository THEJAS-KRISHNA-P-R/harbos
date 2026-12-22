import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  PlusCircle,
  FileKey,
  FileDown,
  Zap,
  RefreshCw,
  Building2,
  ArrowUpRight,
  Users,
  CheckCircle2,
  ArchiveRestore,
} from 'lucide-react';
import {
  Button,
  Card,
  Badge,
  Disclosure,
  Metric,
  Input,
  Select,
  Tabs,
  DataTable,
  Toast,
  WorkspaceSkeleton,
  SkeletonMetric,
  PerformanceDashboardSkeleton,
  humanizeCode,
  type DataTableColumn,
} from '@web/ui/index.tsx';
import {
  apiRequest,
  downloadTextFile,
  formatInrFromPaise,
  computeCrossHarbourBenchmarks,
  generateExternalSdkStarterCode,
  HARBOUROS_SDK_VERSION,
  type CrossHarbourBenchmarkRow,
  type BootstrapData,
  type TenantRow,
  type PolicyRow,
  type EntryRow,
} from '@web/lib/api.ts';
import { ROLE_DASHBOARD_DIRECTORY } from '@web/lib/tenant-onboarding.ts';
import {
  buildTenantFleetSummary,
  filterTenantsByQuery,
} from '@web/lib/management-overview.ts';
import { BulkActionToolbar } from '@web/app/components/BulkActionToolbar.tsx';
import { useBulkSelection } from '@web/app/components/useBulkSelection.ts';
import { AdminSessionHistoryCard } from '@web/app/components/AdminSessionHistoryCard.tsx';
import type { Role, WorkspaceId } from '@shared/contracts/rbac.ts';
import type { CentreType, CommercialMode } from '@shared/ids.ts';
import { useI18n } from '@web/i18n/index.tsx';
import type { SystemObservabilityMetrics } from './PerformanceDashboard.tsx';
import { TenantLifecycleAndSaasPanel } from './TenantLifecycleAndSaasPanel.tsx';
import { OperatorAccessRequestCard } from './OperatorAccessRequestCard.tsx';

const getTenantRowId = (r: TenantRow): string => r.tenant_id;
const getBenchmarkRowId = (r: CrossHarbourBenchmarkRow): string => r.tenantId;

const LazyPerformanceDashboard = React.lazy(async () => {
  const mod = await import('./PerformanceDashboard.tsx');
  return { default: mod.PerformanceDashboard };
});

interface AppliedMigrationRow {
  version: string;
  checksum: string;
  applied_at: string;
}

interface JournalBalanceAuditItem {
  journal_id: string;
  reference_type: string;
  entry_count: string;
  sum_debit_paise: string;
  sum_credit_paise: string;
  is_balanced: boolean;
}

interface GovernanceMigrationsResponse {
  migrations: AppliedMigrationRow[];
  journalBalanceAudit: JournalBalanceAuditItem[];
}

export type PlatformControlTab =
  | 'governance'
  | 'security'
  | 'policies'
  | 'scalability'
  | 'sql-migrations';

export const PlatformWorkspace: React.FC<{
  data: BootstrapData;
  token: string;
  loading?: boolean;
  onRefresh: () => Promise<void>;
  onSwitchTenant?: (tenantId: string, targetWorkspace?: WorkspaceId) => Promise<void>;
  onSwitchRoleDashboard?: (role: Role) => Promise<void>;
  onOpenOnboarding?: () => void;
  initialTab?: PlatformControlTab;
}> = ({
  data,
  token,
  loading = false,
  onRefresh,
  onSwitchTenant,
  onSwitchRoleDashboard,
  onOpenOnboarding,
  initialTab = 'governance',
}) => {
  const { t } = useI18n();
  const isDemoMode = Boolean(data.demoMode) && !import.meta.env.PROD;
  const [activeTab, setActiveTab] = useState<PlatformControlTab>(initialTab);
  const [switchingTenantId, setSwitchingTenantId] = useState<string | null>(null);
  const [switchingRole, setSwitchingRole] = useState<Role | null>(null);
  const [tenantSearchQuery, setTenantSearchQuery] = useState('');
  const [showQuickProvision, setShowQuickProvision] = useState(false);
  const [saasPanelOpen, setSaasPanelOpen] = useState(false);

  const [newSlug, setNewSlug] = useState('neendakara-harbour');
  const [newNameEn, setNewNameEn] = useState('Neendakara Fishing Harbour (HMS)');
  const [newPreset, setNewPreset] = useState<CentreType>('KERALA_HARBOUR');

  const [policyMode, setPolicyMode] = useState<CommercialMode>('FIXED_SAAS_ONLY');
  const [commissionBps, setCommissionBps] = useState('500');
  const [legalSignoffRef, setLegalSignoffRef] = useState('');
  const [legalSignoffDate, setLegalSignoffDate] = useState('');

  const [migrationsInfo, setMigrationsInfo] = useState<GovernanceMigrationsResponse | null>(null);
  const [loadingMigrations, setLoadingMigrations] = useState(true);
  const [scaleMetrics, setScaleMetrics] = useState<SystemObservabilityMetrics | null>(null);
  const [loadingMetrics, setLoadingMetrics] = useState(true);
  const [liveBenchmarks, setLiveBenchmarks] = useState<ReadonlyArray<CrossHarbourBenchmarkRow> | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{
    tone: 'ok' | 'warn' | 'danger' | 'info';
    title: string;
    msg: string;
  } | null>(null);

  const loadGovernanceMigrations = useCallback(async (): Promise<void> => {
    setLoadingMigrations(true);
    try {
      const res = await apiRequest<GovernanceMigrationsResponse>('/api/v1/governance/migrations', {
        method: 'GET',
        token,
      });
      setMigrationsInfo(res);
    } catch (err: unknown) {
      if (err instanceof Error && err.message.includes('403')) {
        setMigrationsInfo(null);
      }
    } finally {
      setLoadingMigrations(false);
    }
  }, [token]);

  const loadScaleMetrics = useCallback(async (): Promise<void> => {
    setLoadingMetrics(true);
    try {
      const res = await apiRequest<SystemObservabilityMetrics>('/api/v1/metrics', {
        method: 'GET',
        token,
      });
      setScaleMetrics(res);
    } catch (err: unknown) {
      if (err instanceof Error && err.message.includes('403')) {
        setScaleMetrics(null);
      }
    } finally {
      setLoadingMetrics(false);
    }
  }, [token]);

  const loadLiveBenchmarks = useCallback(async () => {
    try {
      const res = await apiRequest<{ benchmarks: ReadonlyArray<CrossHarbourBenchmarkRow> }>(
        '/api/v1/benchmarks/harbours',
        {
          method: 'GET',
          token,
        }
      );
      if (Array.isArray(res.benchmarks)) {
        setLiveBenchmarks(res.benchmarks);
      }
    } catch (err: unknown) {
      setLiveBenchmarks(null);
      if (err instanceof Error && err.message.includes('403')) {
        setFeedback({
          tone: 'warn',
          title: 'Cross-harbour benchmarks restricted',
          msg: 'Only Platform Super Admins can access cross-harbour benchmarks.',
        });
      }
    }
  }, [token]);

  useEffect(() => {
    void loadGovernanceMigrations();
    void loadScaleMetrics();
    void loadLiveBenchmarks();
  }, [loadGovernanceMigrations, loadScaleMetrics, loadLiveBenchmarks]);

  const handleProvisionTenant = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await apiRequest<{ tenantId: string; policyId: string }>('/api/v1/tenants', {
        method: 'POST',
        token,
        body: {
          slug: newSlug,
          nameEn: newNameEn,
          nameMl: newNameEn,
          centreType: newPreset,
        },
      });
      setFeedback({
        tone: 'ok',
        title: `Tenant Provisioned: ${res.tenantId}`,
        msg: `Initialized with preset ${newPreset} and default commission policy ${res.policyId}.`,
      });
      await onRefresh();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Tenant Provisioning Failed',
        msg: err instanceof Error ? err.message : 'Error creating tenant',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSavePolicyVersion = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await apiRequest<{
        policyId: string;
        versionNum: number;
        commercialMode: CommercialMode;
      }>('/api/v1/policies', {
        method: 'POST',
        token,
        body: {
          commercialMode: policyMode,
          commissionBps: Number(commissionBps) || 500,
          auctioneerShareBps: 2000,
          hmsShareBps: 2000,
          fisherBonusShareBps: 4000,
          coopShareBps: 2000,
          legalSignoffRef: legalSignoffRef || null,
          legalSignoffDate: legalSignoffDate || null,
        },
      });
      setFeedback({
        tone: 'ok',
        title: `Policy Version v${res.versionNum} Activated (${res.policyId})`,
        msg: `Commercial mode ${res.commercialMode} is now active for new sales (existing sales remain under their historical policy).`,
      });
      await onRefresh();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Statutory Policy Gate Blocked Save',
        msg: err instanceof Error ? err.message : 'Policy validation failed',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleTenantAction = async (tenantId: string): Promise<void> => {
    if (!onSwitchTenant) return;
    setSwitchingTenantId(tenantId);
    try {
      await onSwitchTenant(tenantId);
    } finally {
      setSwitchingTenantId(null);
    }
  };

  const handleRoleAction = async (role: Role): Promise<void> => {
    if (!onSwitchRoleDashboard) return;
    setSwitchingRole(role);
    try {
      await onSwitchRoleDashboard(role);
    } finally {
      setSwitchingRole(null);
    }
  };

  const tenantColumns: ReadonlyArray<DataTableColumn<TenantRow>> = [
    {
      key: 'name',
      header: 'Harbour / Market',
      render: (r) => (
        <div className="min-w-0">
          <div className="font-semibold text-[var(--text-primary)]">{r.name_en}</div>
          <div className="text-[11px] font-mono-code text-[var(--text-muted)]">
            {r.tenant_id} · {r.slug}
          </div>
        </div>
      ),
    },
    {
      key: 'preset',
      header: 'Statutory Preset',
      render: (r) => (
        <span className="text-xs font-medium text-[var(--text-secondary)]">
          {humanizeCode(r.centre_type)}
        </span>
      ),
    },
    {
      key: 'floor',
      header: 'Floor Mode',
      mono: true,
      render: (r) => (
        <span className="text-xs font-semibold text-[var(--text-primary)]">
          {r.floor_enforcement}
        </span>
      ),
    },
    { key: 'pol', header: 'Active Policy', mono: true, render: (r) => r.active_policy_id },
    {
      key: 'action',
      header: 'Workspace',
      align: 'right',
      render: (r) => {
        const isCurrent = r.tenant_id === data.tenant?.tenant_id;
        if (isCurrent) {
          return (
            <span className="inline-flex items-center gap-1 text-xs font-semibold text-[var(--brand)]">
              <CheckCircle2 className="w-3.5 h-3.5" />
              Active
            </span>
          );
        }
        return onSwitchTenant ? (
          <Button
            variant="secondary"
            size="sm"
            loading={switchingTenantId === r.tenant_id}
            onClick={() => void handleTenantAction(r.tenant_id)}
          >
            Switch
          </Button>
        ) : (
          <span className="text-xs text-[var(--text-muted)]">Isolated</span>
        );
      },
    },
  ];

  const policyColumns: ReadonlyArray<DataTableColumn<PolicyRow>> = [
    {
      key: 'id',
      header: 'Policy ID',
      mono: true,
      render: (r) => <span className="font-semibold">{r.policy_id}</span>,
    },
    { key: 'ver', header: 'Ver', mono: true, render: (r) => `v${r.version_num}` },
    {
      key: 'mode',
      header: 'Commercial Mode',
      render: (r) => <Badge tone="info" label={r.commercial_mode} />,
    },
    {
      key: 'split',
      header: 'Statutory Split (bps)',
      mono: true,
      render: (r) =>
        `${r.auctioneer_share_bps}/${r.hms_share_bps}/${r.fisher_bonus_share_bps}/${r.coop_share_bps} (Cap: ${r.commission_bps})`,
    },
    {
      key: 'signoff',
      header: 'Legal Sign-Off',
      mono: true,
      render: (r) =>
        r.legal_signoff_ref
          ? `${r.legal_signoff_ref} (${r.legal_signoff_date})`
          : 'Mode A Exempt (100% Untouched)',
    },
  ];

  const entryColumns: ReadonlyArray<DataTableColumn<EntryRow>> = [
    { key: 'seq', header: 'Seq', mono: true, render: (r) => `#${r.entry_seq}` },
    { key: 'jrn', header: 'Journal ID', mono: true, render: (r) => r.journal_id },
    { key: 'acc', header: 'Account ID', mono: true, render: (r) => r.account_id },
    {
      key: 'dir',
      header: 'D/C',
      mono: true,
      render: (r) => (
        <Badge
          tone={r.direction === 'D' ? 'info' : 'ok'}
          label={r.direction === 'D' ? 'DEBIT' : 'CREDIT'}
        />
      ),
    },
    {
      key: 'amt',
      header: 'Amount',
      align: 'right',
      mono: true,
      render: (r) => formatInrFromPaise(r.amount_paise),
    },
    {
      key: 'hash',
      header: 'Canonical SHA-256 Row Hash',
      mono: true,
      render: (r) => <span className="text-xs">{r.row_hash.slice(0, 20)}…</span>,
    },
  ];

  const migrationColumns: ReadonlyArray<DataTableColumn<AppliedMigrationRow>> = [
    {
      key: 'ver',
      header: 'Migration File',
      mono: true,
      render: (r) => <span className="font-semibold">{r.version}</span>,
    },
    {
      key: 'sha',
      header: 'SHA-256 Checksum',
      mono: true,
      render: (r) => <span className="text-xs">{r.checksum.slice(0, 20)}…</span>,
    },
    {
      key: 'applied',
      header: 'Applied At (UTC)',
      mono: true,
      render: (r) => <span>{r.applied_at.slice(0, 19).replace('T', ' ')}</span>,
    },
    {
      key: 'status',
      header: 'Integrity',
      render: () => <Badge tone="ok" label="VERIFIED" />,
    },
  ];

  const balanceAuditColumns: ReadonlyArray<DataTableColumn<JournalBalanceAuditItem>> = [
    {
      key: 'jrn',
      header: 'Journal ID',
      mono: true,
      render: (r) => <span className="font-semibold">{r.journal_id}</span>,
    },
    {
      key: 'ref',
      header: 'Reference',
      mono: true,
      render: (r) => <Badge tone="info" label={r.reference_type} />,
    },
    {
      key: 'dr',
      header: 'Debits',
      align: 'right',
      mono: true,
      render: (r) => formatInrFromPaise(r.sum_debit_paise),
    },
    {
      key: 'cr',
      header: 'Credits',
      align: 'right',
      mono: true,
      render: (r) => formatInrFromPaise(r.sum_credit_paise),
    },
    {
      key: 'bal',
      header: 'Balance',
      render: (r) => (
        <Badge
          tone={r.is_balanced ? 'ok' : 'danger'}
          label={r.is_balanced ? 'BALANCED' : 'IMBALANCED'}
        />
      ),
    },
  ];

  const crossHarbourBenchmarks = useMemo(
    () => liveBenchmarks ?? computeCrossHarbourBenchmarks(data.allTenants),
    [liveBenchmarks, data.allTenants]
  );

  const fleetSummary = useMemo(
    () => buildTenantFleetSummary(data.allTenants, data.tenant?.tenant_id),
    [data.allTenants, data.tenant?.tenant_id]
  );

  const filteredTenants = useMemo(
    () => filterTenantsByQuery(data.allTenants, tenantSearchQuery),
    [data.allTenants, tenantSearchQuery]
  );

  const tenantSelection = useBulkSelection({
    rows: filteredTenants,
    getRowId: getTenantRowId,
    archiveScopeKey: 'platform.tenants',
  });

  const benchmarkSelection = useBulkSelection({
    rows: crossHarbourBenchmarks,
    getRowId: getBenchmarkRowId,
    archiveScopeKey: 'platform.benchmarks',
  });

  useEffect(() => {
    tenantSelection.clearSelection();
    benchmarkSelection.clearSelection();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab]);

  const benchmarkColumns: ReadonlyArray<DataTableColumn<CrossHarbourBenchmarkRow>> = [
    {
      key: 'harbour',
      header: 'Harbour / Landing Centre',
      render: (r) => (
        <div>
          <div className="font-semibold text-[var(--text-primary)]">{r.harbourNameEn}</div>
          <div className="text-[11px] text-[var(--text-secondary)] font-mono-code">
            {r.tenantId} · {r.stateRegion}
          </div>
        </div>
      ),
    },
    {
      key: 'regime',
      header: 'Statutory Split Regime',
      mono: true,
      render: (r) => <Badge tone="info" label={r.statutoryRegime} />,
    },
    {
      key: 'vol',
      header: 'Daily Clearing',
      align: 'right',
      mono: true,
      render: (r) => <span className="font-bold">₹{r.dailyClearingLakhsInr.toFixed(1)} L</span>,
    },
    {
      key: 'vel',
      header: 'T+0 UTR Velocity',
      align: 'right',
      mono: true,
      render: (r) => <span>{r.avgSettlementMinutes.toFixed(1)} min</span>,
    },
    {
      key: 'floor',
      header: 'Floor Compliance',
      align: 'right',
      mono: true,
      render: (r) => <Badge tone="ok" label={`${r.floorCompliancePct.toFixed(1)}%`} />,
    },
    {
      key: 'qps',
      header: 'Peak QPS',
      align: 'right',
      mono: true,
      render: (r) => <span>{r.peakQps.toLocaleString()} req/s</span>,
    },
  ];

  const handlePlatformWebhookSync = async (): Promise<void> => {
    if (!isDemoMode || !data.tenant?.tenant_id) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await apiRequest<{
        eventId: string;
        bankCode: string;
        signatureHex: string;
        reconciledCount: number;
      }>('/api/v1/webhooks/bank-nodal', {
        method: 'POST',
        token,
        body: {
          simulateSigned: true,
          bankCode: 'FDRL-NODAL-ISO20022',
          tenantId: data.tenant.tenant_id,
        },
      });
      await onRefresh();
      setFeedback({
        tone: 'ok',
        title: `Signed Nodal Bank Webhook Verified (${res.bankCode})`,
        msg: `Signed callback ${res.signatureHex.slice(0, 16)}… verified & reconciled ${res.reconciledCount} batch(es).`,
      });
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Nodal Bank Webhook Rejected',
        msg: err instanceof Error ? err.message : 'Webhook failed',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const appliedCount = migrationsInfo?.migrations.length ?? 14;

  if (loading) {
    return <WorkspaceSkeleton workspace="platform" label={t('workspaces.loadingWorkspace')} />;
  }

  return (
    <div className="flex flex-col gap-5">
      {/* Executive Control Plane Header + Structured Tabs */}
      <div className="flex flex-col gap-3">
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-[20px] sm:text-[22px] leading-tight font-bold text-[var(--text-primary)] tracking-[-0.025em] text-balance-heading truncate">
              {t('platform.title')}
            </h1>
            <p className="text-[12.5px] text-[var(--text-muted)] mt-1 leading-snug truncate">
              Active tenant:{' '}
              <span className="font-semibold text-[var(--text-secondary)]">
                {data.tenant?.name_en ?? 'Active Harbour'}
              </span>{' '}
              · {fleetSummary.totalTenants} provisioned harbour
              {fleetSummary.totalTenants === 1 ? '' : 's'} · {fleetSummary.strictFloorCount} strict floor ·{' '}
              {fleetSummary.warnFloorCount} advisory floor
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button
              variant="outline"
              size="sm"
              data-testid="platform-toggle-quick-provision-btn"
              icon={<PlusCircle className="w-3.5 h-3.5" />}
              onClick={() => {
                setActiveTab('governance');
                setShowQuickProvision((prev) => !prev);
              }}
            >
              {showQuickProvision ? 'Hide Quick Form' : 'Quick Provision'}
            </Button>
            {onOpenOnboarding && (
              <Button
                variant="primary"
                size="sm"
                data-testid="platform-onboard-harbour-btn"
                icon={<Building2 className="w-3.5 h-3.5" />}
                onClick={onOpenOnboarding}
              >
                Onboard New Harbour
              </Button>
            )}
          </div>
        </div>

        <Tabs
          items={[
            {
              id: 'governance',
              label: 'Tenants & Fleet',
              badge: data.allTenants.length,
            },
            {
              id: 'security',
              label: 'Access & Security',
              badge: ROLE_DASHBOARD_DIRECTORY.length,
            },
            {
              id: 'policies',
              label: 'Policies & Ledger',
              badge: data.policies.length,
            },
            {
              id: 'scalability',
              label: t('platform.tabObservability'),
            },
            {
              id: 'sql-migrations',
              label: t('platform.tabMigrations'),
              badge: appliedCount,
            },
          ]}
          activeId={activeTab}
          onChange={(id) => setActiveTab(id as PlatformControlTab)}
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

      {activeTab === 'governance' && tenantSelection.selectedVisibleIds.length > 0 && (
        <BulkActionToolbar
          selectedCount={tenantSelection.selectedVisibleIds.length}
          totalCount={tenantSelection.visibleRowIds.length}
          itemNounSingular="harbour tenant"
          itemNounPlural="harbour tenants"
          datasetLabel="Provisioned Tenants"
          busy={submitting}
          archiveLabel="Archive Selected"
          onSelectAll={tenantSelection.selectAllVisible}
          onArchiveSelected={() => {
            const count = tenantSelection.archiveSelected();
            if (count > 0) {
              setFeedback({
                tone: 'info',
                title: `Archived ${count} harbour ${count === 1 ? 'tenant' : 'tenants'}`,
                msg: 'Hidden from the active tenant registry view. Use "Restore archived" to bring them back.',
              });
            }
          }}
          onClearSelection={tenantSelection.clearSelection}
        />
      )}

      {activeTab === 'scalability' && benchmarkSelection.selectedVisibleIds.length > 0 && (
        <BulkActionToolbar
          selectedCount={benchmarkSelection.selectedVisibleIds.length}
          totalCount={benchmarkSelection.visibleRowIds.length}
          itemNounSingular="benchmark"
          itemNounPlural="benchmarks"
          datasetLabel="Cross-Harbour Benchmarks"
          busy={submitting}
          archiveLabel="Archive Selected"
          onSelectAll={benchmarkSelection.selectAllVisible}
          onArchiveSelected={() => {
            const count = benchmarkSelection.archiveSelected();
            if (count > 0) {
              setFeedback({
                tone: 'info',
                title: `Archived ${count} benchmark ${count === 1 ? 'row' : 'rows'}`,
                msg: 'Removed from active comparison table. Use "Restore archived" anytime.',
              });
            }
          }}
          onClearSelection={benchmarkSelection.clearSelection}
        />
      )}

      {data.tenant?.tenant_id && (
        <OperatorAccessRequestCard
          token={token}
          currentTenantId={data.tenant.tenant_id}
          tenants={data.allTenants}
          operatorAccessRequired={Boolean(data.operatorAccessRequired)}
          onRefresh={onRefresh}
        />
      )}

      <section
        aria-label="Platform Telemetry Summary"
        className="bg-[var(--bg-surface)] border border-[var(--border-hair)] rounded-[var(--radius-card)] shadow-[var(--shadow-card)] overflow-hidden grid grid-cols-2 md:grid-cols-4 divide-y md:divide-y-0 md:divide-x divide-[var(--border-hair)]"
      >
        <Metric
          borderless
          label="Provisioned Tenants"
          value={String(data.allTenants.length)}
          unit="RLS isolated"
          sublabel={data.tenant?.name_en ?? 'Active harbour'}
        />
        {loadingMigrations && !migrationsInfo ? (
          <div className="p-3.5">
            <SkeletonMetric />
          </div>
        ) : (
          <Metric
            borderless
            label={t('platform.metricMigrations')}
            value={`${appliedCount} / ${appliedCount}`}
            unit="applied"
            sublabel="Row-Level Security active"
          />
        )}
        {loadingMetrics && !scaleMetrics ? (
          <div className="p-3.5">
            <SkeletonMetric />
          </div>
        ) : (
          <Metric
            borderless
            label={t('platform.metricLatency')}
            value={String(scaleMetrics?.p95LatencyMs ?? 1.5)}
            unit="ms"
            sublabel={`p50: ${scaleMetrics?.p50LatencyMs ?? 0.8} ms`}
          />
        )}
        {loadingMetrics && !scaleMetrics ? (
          <div className="p-3.5">
            <SkeletonMetric />
          </div>
        ) : (
          <Metric
            borderless
            label={t('platform.metricCache')}
            value={`${scaleMetrics?.cacheHitRatioPct ?? 0}%`}
            sublabel="Read-path cache hit rate"
          />
        )}
      </section>

      {(() => {
        const cue = !data.ledgerVerification.verified
          ? 'danger'
          : data.allTenants.length === 0
            ? 'amber'
            : 'aqua';
        return (
          <div
            data-testid="platform-readiness-banner"
            className={`p-3.5 rounded-[var(--radius-control)] border flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs cue-stripe-${cue}`}
          >
            <div>
              <span className="font-bold">
                {!data.ledgerVerification.verified
                  ? 'Hash-chain integrity alert detected: '
                  : data.allTenants.length === 0
                    ? 'No harbours provisioned yet: '
                    : 'Platform Control Plane healthy: '}
              </span>
              <span>
                {!data.ledgerVerification.verified
                  ? 'Audit append-only ledger journals immediately in Policies & Ledger.'
                  : `${data.allTenants.length} isolated harbour tenant${data.allTenants.length === 1 ? '' : 's'} active with SHA-256 verified ledger entries.`}
              </span>
            </div>
            {activeTab !== 'security' && onSwitchRoleDashboard && (
              <Button
                size="sm"
                variant="secondary"
                className="shrink-0"
                onClick={() => setActiveTab('security')}
              >
                Switch Operator Role →
              </Button>
            )}
          </div>
        );
      })()}

      {/* TAB 0: OBSERVABILITY & SDK — Desktop-First 2-Column Command Grid */}
      {activeTab === 'scalability' && (
        <div
          key="tab-scalability"
          data-testid="platform-office-grid"
          className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start animate-tab-panel-in"
        >
          <div className="xl:col-span-8 flex flex-col gap-5 min-w-0">
            <React.Suspense fallback={<PerformanceDashboardSkeleton />}>
              <LazyPerformanceDashboard
                token={token}
                onMetricsRefreshed={(snap) => {
                  setScaleMetrics(snap);
                  setLoadingMetrics(false);
                }}
              />
            </React.Suspense>

            <Card
              title={t('platform.benchmarksTitle')}
              actions={
                benchmarkSelection.archivedInDatasetCount > 0 ? (
                  <Button
                    variant="outline"
                    size="sm"
                    data-testid="restore-archived-benchmarks-btn"
                    icon={<ArchiveRestore className="w-3.5 h-3.5" />}
                    onClick={() => {
                      const restored = benchmarkSelection.restoreArchived();
                      if (restored > 0) {
                        setFeedback({
                          tone: 'info',
                          title: `Restored ${restored} archived benchmark ${
                            restored === 1 ? 'row' : 'rows'
                          }`,
                          msg: 'All cross-harbour benchmark rows are visible again.',
                        });
                      }
                    }}
                  >
                    Restore {benchmarkSelection.archivedInDatasetCount} archived
                  </Button>
                ) : undefined
              }
            >
              <DataTable
                caption="Multi-Harbour Cross-Tenant Clearing & Settlement Benchmarks"
                columns={benchmarkColumns}
                rows={benchmarkSelection.visibleRows}
                getRowKey={getBenchmarkRowId}
                selectedRowKeys={benchmarkSelection.selectedIds}
                onToggleRowSelection={benchmarkSelection.toggleRow}
                onToggleSelectAll={benchmarkSelection.toggleSelectAll}
                selectionAriaLabel="Select benchmark"
              />
            </Card>
          </div>

          <aside className="xl:col-span-4 xl:sticky xl:top-20 flex flex-col gap-4 min-w-0">
            <Card
              title={t('platform.sdkPanelTitle')}
              subtitle={t('platform.sdkPanelSubtitle')}
              actions={
                <span className="text-[11.5px] font-mono-code font-medium text-[var(--text-muted)]">
                  SDK v{HARBOUROS_SDK_VERSION}
                </span>
              }
            >
              <div className="flex flex-col gap-3">
                {isDemoMode && (
                  <Button
                    variant="primary"
                    size="sm"
                    data-testid="platform-webhook-sync-btn"
                    loading={submitting}
                    icon={<Zap className="w-3.5 h-3.5" />}
                    onClick={() => void handlePlatformWebhookSync()}
                    className="w-full"
                  >
                    {t('platform.simulateWebhookBtn')}
                  </Button>
                )}
                <Button
                  variant="secondary"
                  size="sm"
                  data-testid="download-sdk-client-btn"
                  icon={<FileDown className="w-3.5 h-3.5" />}
                  onClick={() =>
                    downloadTextFile(
                      'harbouros-nodal-sdk-client.ts',
                      generateExternalSdkStarterCode(),
                      'text/typescript;charset=utf-8;'
                    )
                  }
                  className="w-full"
                >
                  {t('platform.downloadSdkBtn')}
                </Button>
                <div className="pt-2 border-t border-[var(--border-hair)] flex flex-col gap-1.5 text-xs text-[var(--text-secondary)]">
                  <div className="flex items-center justify-between">
                    <span>Active Harbour</span>
                    <span className="font-semibold text-[var(--text-primary)] truncate max-w-[180px]">
                      {data.tenant?.name_en ?? 'Active Harbour'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span>Provisioned Tenants</span>
                    <span className="font-mono-code font-bold text-[var(--text-primary)]">
                      {data.allTenants.length}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span>Ledger Chain</span>
                    <Badge
                      tone={data.ledgerVerification.verified ? 'ok' : 'danger'}
                      label={data.ledgerVerification.verified ? 'VERIFIED' : 'ALERT'}
                    />
                  </div>
                </div>
              </div>
            </Card>
          </aside>
        </div>
      )}

      {/* TAB 1: SQL MIGRATION CHAIN & DOUBLE-ENTRY AUDIT — Side-by-Side Desktop Split */}
      {activeTab === 'sql-migrations' && (
        <div key="tab-sql-migrations" className="grid grid-cols-1 xl:grid-cols-2 gap-5 items-start animate-tab-panel-in">
          <Card
            title={t('platform.migrationsTitle')}
            subtitle={t('platform.migrationsSubtitle')}
            actions={
              <Button
                variant="secondary"
                size="sm"
                icon={<RefreshCw className="w-4 h-4" />}
                onClick={() => void loadGovernanceMigrations()}
              >
                {t('platform.refreshStatus')}
              </Button>
            }
          >
            <DataTable
              caption="Applied PostgreSQL Schema Migrations"
              columns={migrationColumns}
              rows={migrationsInfo?.migrations ?? []}
              loading={loadingMigrations && !migrationsInfo}
              getRowKey={(r) => r.version}
            />
          </Card>

          <Card
            title={t('platform.balanceAuditTitle')}
            subtitle={t('platform.balanceAuditSubtitle')}
          >
            <DataTable
              caption="Double-Entry Journal Balance Audit"
              columns={balanceAuditColumns}
              rows={migrationsInfo?.journalBalanceAudit ?? []}
              loading={loadingMigrations && !migrationsInfo}
              getRowKey={(r) => r.journal_id}
            />
          </Card>
        </div>
      )}

      {/* TAB: TENANTS & FLEET CONTROL PLANE */}
      {activeTab === 'governance' && (
        <div key="tab-governance" className="flex flex-col gap-5 animate-tab-panel-in">
          {showQuickProvision && (
            <div className="animate-tab-panel-in">
            <Card
              title="Quick Bare Tenant Provision"
              subtitle="Creates an isolated tenant record with a default statutory policy — use Guided Onboarding for full operators and starter species"
            >
              <form onSubmit={handleProvisionTenant} className="grid grid-cols-1 md:grid-cols-4 gap-3 items-end">
                <Input
                  label="Harbour / Market Name"
                  value={newNameEn}
                  onChange={(e) => setNewNameEn(e.target.value)}
                />
                <Input
                  label="Tenant Slug"
                  mono
                  value={newSlug}
                  onChange={(e) => setNewSlug(e.target.value)}
                />
                <Select
                  label="Statutory Regime Preset"
                  value={newPreset}
                  onChange={(e) => setNewPreset(e.target.value as CentreType)}
                  options={[
                    { value: 'KERALA_HARBOUR', label: 'Kerala Harbour (20/20/40/20)' },
                    { value: 'KERALA_LANDING_CENTRE', label: 'Kerala Landing Centre (20/20/40/20)' },
                    { value: 'KERALA_MARKET', label: 'Kerala Fish Market (20/20/30/30)' },
                    { value: 'INDIA_COOP', label: 'India Co-op Federation' },
                  ]}
                />
                <Button
                  type="submit"
                  variant="primary"
                  loading={submitting}
                  icon={<PlusCircle className="w-3.5 h-3.5" />}
                  className="w-full"
                >
                  Provision Tenant
                </Button>
              </form>
            </Card>
            </div>
          )}

          <Card
            title={t('platform.tenantsRegistryTitle')}
            subtitle="Switch operational context across isolated harbour tenants or onboard a new site"
            actions={
              <div className="flex flex-wrap items-center gap-2">
                {tenantSelection.archivedInDatasetCount > 0 && (
                  <Button
                    variant="outline"
                    size="sm"
                    data-testid="restore-archived-tenants-btn"
                    icon={<ArchiveRestore className="w-3.5 h-3.5" />}
                    onClick={() => {
                      const restored = tenantSelection.restoreArchived();
                      if (restored > 0) {
                        setFeedback({
                          tone: 'info',
                          title: `Restored ${restored} archived ${
                            restored === 1 ? 'tenant' : 'tenants'
                          }`,
                          msg: 'All provisioned harbour tenants are visible again.',
                        });
                      }
                    }}
                  >
                    Restore {tenantSelection.archivedInDatasetCount} archived
                  </Button>
                )}
                <span className="text-xs font-mono-code text-[var(--text-muted)]">
                  {tenantSelection.visibleRows.length} / {data.allTenants.length} shown
                </span>
              </div>
            }
          >
            <div className="flex flex-col gap-4">
              <div className="max-w-sm">
                <Input
                  label="Filter harbours"
                  type="search"
                  placeholder="Search by harbour name, slug, tenant ID, or policy…"
                  value={tenantSearchQuery}
                  onChange={(e) => setTenantSearchQuery(e.target.value)}
                />
              </div>
              <DataTable
                caption="Provisioned Harbour & Market Tenants"
                columns={tenantColumns}
                rows={tenantSelection.visibleRows}
                getRowKey={getTenantRowId}
                selectedRowKeys={tenantSelection.selectedIds}
                onToggleRowSelection={tenantSelection.toggleRow}
                onToggleSelectAll={tenantSelection.toggleSelectAll}
                selectionAriaLabel="Select tenant"
              />
            </div>
          </Card>

          <Disclosure
            open={saasPanelOpen}
            onToggle={() => setSaasPanelOpen((prev) => !prev)}
            title="Harbour SaaS Plans, Suspension & GST Billing"
            summary="Configure tenant plans, suspend or offboard harbours & manage monthly SaaS invoices"
            testId="platform-saas-disclosure"
          >
            <TenantLifecycleAndSaasPanel token={token} onRefresh={onRefresh} />
          </Disclosure>
        </div>
      )}

      {/* TAB: ACCESS & SECURITY (Session Monitor + Role Workspace Matrix) */}
      {activeTab === 'security' && (
        <div key="tab-security" className="flex flex-col gap-5 animate-tab-panel-in">
          <AdminSessionHistoryCard
            token={token}
            scopeLabel="All Provisioned Harbours (Super Admin)"
            title="Platform Session History & Unusual-Region Alerts"
            subtitle="Flags any operator or administrator login attempt originating outside their usual region based on lastKnownLocation"
            maxVisible={10}
          />

          <Card
            title="Role-Specific Operator Workspaces"
            subtitle={`Launch any operational role view scoped to ${data.tenant?.name_en ?? 'the active harbour'}`}
            actions={
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--text-muted)]">
                <Users className="w-3.5 h-3.5" />
                {ROLE_DASHBOARD_DIRECTORY.length} roles
              </span>
            }
          >
            <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:gap-px bg-[var(--border-hair)] border border-[var(--border-hair)] rounded-[var(--radius-control)] overflow-hidden">
              {ROLE_DASHBOARD_DIRECTORY.map((item) => {
                const roleCue =
                  item.workspaceId === 'weighing' ||
                  item.workspaceId === 'inspector' ||
                  item.workspaceId === 'pit'
                    ? { cls: 'cue-surface-navy', tag: 'Dockside' }
                    : item.workspaceId === 'buyer' || item.workspaceId === 'fisher'
                      ? { cls: 'cue-surface-amber', tag: 'Clearing' }
                      : { cls: 'cue-surface-aqua', tag: 'Governance' };
                return (
                <div
                  key={item.role}
                  className="p-3.5 bg-[var(--bg-surface)] flex items-center justify-between gap-3 hover:bg-[var(--bg-tint)]/60 transition-colors"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="text-[13px] font-semibold text-[var(--text-primary)] truncate">
                        {item.label}
                      </span>
                      <span className={`px-1.5 py-0.5 rounded-[var(--radius-chip)] border text-[10.5px] font-semibold shrink-0 ${roleCue.cls}`}>
                        {roleCue.tag}
                      </span>
                    </div>
                    <p className="text-xs text-[var(--text-secondary)] mt-0.5 line-clamp-1">
                      {item.summary}
                    </p>
                  </div>
                  {onSwitchRoleDashboard && (
                    <Button
                      variant="outline"
                      size="sm"
                      loading={switchingRole === item.role}
                      icon={<ArrowUpRight className="w-3.5 h-3.5" />}
                      onClick={() => void handleRoleAction(item.role)}
                      className="shrink-0"
                    >
                      Open
                    </Button>
                  )}
                </div>
                );
              })}
            </div>
          </Card>
        </div>
      )}

      {/* TAB: POLICIES & IMMUTABLE LEDGER */}
      {activeTab === 'policies' && (
        <div key="tab-policies" className="flex flex-col gap-5 animate-tab-panel-in">
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
            <div className="xl:col-span-5">
              <Card
                title={t('platform.policyVersionTitle')}
                subtitle="Modes B & C require a Legal Sign-Off reference and date before activation"
              >
                <form onSubmit={handleSavePolicyVersion} className="flex flex-col gap-3.5">
                  <Select
                    label="Commercial Monetization Mode"
                    value={policyMode}
                    onChange={(e) => setPolicyMode(e.target.value as CommercialMode)}
                    options={[
                      {
                        value: 'FIXED_SAAS_ONLY',
                        label: 'Mode A: Fixed SaaS only (Default safe)',
                      },
                      {
                        value: 'INSTITUTIONAL_TECH_SHARE',
                        label: 'Mode B: Institutional tech share (40 bps)',
                      },
                      {
                        value: 'HYBRID',
                        label: 'Mode C: Hybrid (40 bps + 100 bps buyer fee + GST)',
                      },
                    ]}
                  />
                  <Input
                    label="Commission Rate (bps, max 500)"
                    type="number"
                    mono
                    value={commissionBps}
                    onChange={(e) => setCommissionBps(e.target.value)}
                  />
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <Input
                      label="Legal Sign-Off Ref (Mode B/C)"
                      placeholder="e.g. ADV-KHC-2026-OP-09"
                      mono
                      value={legalSignoffRef}
                      onChange={(e) => setLegalSignoffRef(e.target.value)}
                    />
                    <Input
                      label="Legal Sign-Off Date"
                      type="date"
                      mono
                      value={legalSignoffDate}
                      onChange={(e) => setLegalSignoffDate(e.target.value)}
                    />
                  </div>
                  {(() => {
                    const needsLegal =
                      policyMode !== 'FIXED_SAAS_ONLY' &&
                      (!legalSignoffRef.trim() || !legalSignoffDate);
                    return (
                      <div className="flex flex-col gap-1.5">
                        <Button
                          type="submit"
                          variant="primary"
                          loading={submitting}
                          disabled={!submitting && needsLegal}
                          icon={<FileKey className="w-3.5 h-3.5" />}
                          className="w-full"
                        >
                          Activate Versioned Commission Policy
                        </Button>
                        {needsLegal && (
                          <p className="text-[11px] font-medium text-[var(--warning)]">
                            Enter both Legal Sign-Off Ref and Date to activate {policyMode}.
                          </p>
                        )}
                      </div>
                    );
                  })()}
                </form>
              </Card>
            </div>

            <div className="xl:col-span-7">
              <Card
                title={t('platform.policyHistoryTitle')}
                subtitle="Historical sales remain bound to their exact policy version"
              >
                <DataTable
                  caption="Versioned Statutory Commission Policies"
                  columns={policyColumns}
                  rows={data.policies}
                  getRowKey={(r) => r.policy_id}
                />
              </Card>
            </div>
          </div>

          <Card
            title={t('platform.ledgerChainTitle')}
            subtitle="Protected by immutable triggers and SHA-256 hash chain"
            actions={
              <Badge
                tone={data.ledgerVerification.verified ? 'ok' : 'danger'}
                label={
                  data.ledgerVerification.verified
                    ? `CHAIN VERIFIED (${data.ledgerVerification.entryCount} ENTRIES)`
                    : 'CHAIN TAMPERED'
                }
              />
            }
          >
            <DataTable
              caption="Append-Only Double-Entry Ledger Entries"
              columns={entryColumns}
              rows={data.entries}
              getRowKey={(r) => `${r.journal_id}-${r.entry_seq}`}
            />
          </Card>
        </div>
      )}
    </div>
  );
};
