import React, { useState } from 'react';
import {
  ShieldCheck,
  Sparkles,
  ThermometerSnowflake,
  Minus,
  Plus,
  OctagonAlert,
  CheckCircle2,
  ArchiveRestore,
  FileBadge2,
} from 'lucide-react';
import {
  Button,
  Card,
  Badge,
  Metric,
  Input,
  Disclosure,
  DataTable,
  Toast,
  SpeciesGlyph,
  Skeleton,
  SkeletonCardGrid,
  WorkspaceSkeleton,
  humanizeCode,
  type DataTableColumn,
} from '@web/ui/index.tsx';
import {
  apiRequest,
  formatKgFromGrams,
  type BootstrapData,
  type LotRow,
} from '@web/lib/api.ts';
import { extractManglishName, stepTemperatureC } from '@web/lib/ui-formatters.ts';
import {
  formatBulkApproveFeedback,
  runBulkOperation,
} from '@web/lib/bulk-selection.ts';
import { BulkActionToolbar } from '@web/app/components/BulkActionToolbar.tsx';
import { useBulkSelection } from '@web/app/components/useBulkSelection.ts';
import type { InspectionGrade } from '@shared/ids.ts';
import type { WorkspaceId } from '@shared/contracts/rbac.ts';
import { useI18n } from '@web/i18n/index.tsx';
import { ExportHealthCertModal, QimSensoryChecklist } from './QimChecklistAndCert.tsx';

const getLotRowId = (r: LotRow): string => r.lot_id;

const GRADE_CHOICES: ReadonlyArray<{
  value: InspectionGrade;
  titleKey: string;
  detailKey: string;
  danger?: boolean;
}> = [
  {
    value: 'A_EXPORT',
    titleKey: 'inspector.gradeExportTitle',
    detailKey: 'inspector.gradeExportDetail',
  },
  {
    value: 'A_DOMESTIC',
    titleKey: 'inspector.gradeDomesticTitle',
    detailKey: 'inspector.gradeDomesticDetail',
  },
  {
    value: 'B_PROCESS',
    titleKey: 'inspector.gradeProcessTitle',
    detailKey: 'inspector.gradeProcessDetail',
  },
  {
    value: 'REJECTED_UNFIT',
    titleKey: 'inspector.gradeUnfitTitle',
    detailKey: 'inspector.gradeUnfitDetail',
    danger: true,
  },
];

export const InspectorWorkspace: React.FC<{
  data: BootstrapData;
  token: string;
  loading?: boolean;
  refreshing?: boolean;
  onNavigateWorkspace?: ((ws: WorkspaceId) => void) | undefined;
  onRefresh: () => Promise<void>;
}> = ({ data, token, loading = false, refreshing = false, onNavigateWorkspace, onRefresh }) => {
  const { t } = useI18n();
  const [selectedLotId, setSelectedLotId] = useState(
    data.lots[0]?.lot_id ?? 'LOT-2026-001'
  );
  const [grade, setGrade] = useState<InspectionGrade>('A_EXPORT');
  const [coreTempC, setCoreTempC] = useState('1.8');
  const [notes, setNotes] = useState(
    'Clear cornea, bright red gills, firm elastic flesh, core temp <= 2.5°C'
  );
  const [submitting, setSubmitting] = useState(false);
  const [autoNextLot, setAutoNextLot] = useState(true);
  const [qimOpen, setQimOpen] = useState(false);
  const [lotFilter, setLotFilter] = useState<'ALL' | 'PENDING' | 'CLEARED' | 'BLOCKED'>('ALL');
  const [certModalLot, setCertModalLot] = useState<LotRow | null>(null);
  const [loadingAiAssist, setLoadingAiAssist] = useState(false);
  const [aiAdvisory, setAiAdvisory] = useState<{
    available: boolean;
    suggestedGrade?: string;
    confidenceNote?: string;
    advisoryDisclaimer: string;
  } | null>(null);
  const [feedback, setFeedback] = useState<{
    tone: 'ok' | 'warn' | 'danger' | 'info';
    title: string;
    msg: string;
  } | null>(null);

  const tenantScope = data.tenant?.tenant_id ?? 'TEN-MUN';
  const lotSelection = useBulkSelection({
    rows: data.lots,
    getRowId: getLotRowId,
    archiveScopeKey: `${tenantScope}.inspector.lots`,
  });

  const selectedLot = data.lots.find((l) => l.lot_id === selectedLotId) ?? data.lots[0];
  const selectedSpecies = data.species.find(
    (s) => s.species_id === selectedLot?.species_id
  );

  const tempNumber = Number(coreTempC);
  const isTempDanger = Number.isFinite(tempNumber) && tempNumber > 4.0;
  const isTempWarm = Number.isFinite(tempNumber) && tempNumber > 2.5;
  const pendingLotsList = data.lots.filter((l) => !l.inspection_grade);

  const handleSelectLot = (lot: LotRow): void => {
    setSelectedLotId(lot.lot_id);
    setGrade(lot.inspection_grade ?? 'A_DOMESTIC');
    setCoreTempC(String(lot.core_temp_c ?? 2.0));
    setNotes(lot.inspection_notes || 'Clear cornea, bright red gills, firm flesh');
  };

  const handleSaveInspection = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    if (!selectedLot) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await apiRequest<{
        lotId: string;
        grade: InspectionGrade;
        status: string;
      }>(`/api/v1/lots/${selectedLot.lot_id}/inspect`, {
        method: 'POST',
        token,
        body: {
          grade,
          coreTempC: Number(coreTempC) || 2.0,
          notes,
        },
      });
      const readableGrade = humanizeCode(res.grade);
      let nextNote = '';
      if (autoNextLot && data.lots.length > 1) {
        const idx = data.lots.findIndex((l) => l.lot_id === selectedLot.lot_id);
        const nextLot = data.lots[(idx + 1) % data.lots.length];
        if (nextLot && nextLot.lot_id !== selectedLot.lot_id) {
          handleSelectLot(nextLot);
          nextNote = ` Auto-advanced to ${nextLot.lot_code}.`;
        }
      }
      setFeedback({
        tone: res.grade === 'REJECTED_UNFIT' ? 'danger' : 'ok',
        title: `Lot ${selectedLot.lot_code} certified: ${readableGrade}`,
        msg:
          (res.grade === 'REJECTED_UNFIT'
            ? 'Lot quarantined and blocked from auction. Any sale attempt will be rejected.'
            : `Lot cleared for auction under ${readableGrade}.`) + nextNote,
      });
      await onRefresh();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Inspection update failed',
        msg: err instanceof Error ? err.message : 'Error saving inspection',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleBulkApproveLots = async (): Promise<void> => {
    const selectedIds = lotSelection.selectedVisibleIds;
    if (selectedIds.length === 0) return;
    const approvalGrade: InspectionGrade =
      grade === 'REJECTED_UNFIT' ? 'A_EXPORT' : grade;
    setSubmitting(true);
    setFeedback(null);
    try {
      const summary = await runBulkOperation(selectedIds, async (lotId) => {
        const lot = data.lots.find((l) => l.lot_id === lotId);
        if (!lot) return { id: lotId, status: 'skipped' };
        await apiRequest(`/api/v1/lots/${lotId}/inspect`, {
          method: 'POST',
          token,
          body: {
            grade: approvalGrade,
            coreTempC: Number(lot.core_temp_c ?? coreTempC) || 1.8,
            notes: lot.inspection_notes || notes,
          },
        });
        return { id: lotId, status: 'succeeded' };
      });
      lotSelection.clearSelection();
      setFeedback(
        formatBulkApproveFeedback({
          summary,
          itemNounSingular: 'lot',
          itemNounPlural: 'lots',
          actionPastTense: `Approved (${humanizeCode(approvalGrade)})`,
        })
      );
      if (summary.succeeded.length > 0) {
        await onRefresh();
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleBulkArchiveLots = (): void => {
    const count = lotSelection.archiveSelected();
    if (count > 0) {
      setFeedback({
        tone: 'info',
        title: `Archived ${count} inspection ${count === 1 ? 'lot' : 'lots'}`,
        msg: 'Removed from active inspection log. Use "Restore archived" to view them again.',
      });
    }
  };

  const handleRequestAiAssist = async (): Promise<void> => {
    if (!selectedLot) return;
    setLoadingAiAssist(true);
    try {
      const res = await apiRequest<{
        available: boolean;
        suggestedGrade?: string;
        confidenceNote?: string;
        advisoryDisclaimer: string;
      }>(`/api/v1/lots/${selectedLot.lot_id}/ai-assist`, {
        method: 'POST',
        token,
        body: {
          speciesNameEn: selectedSpecies?.name_en ?? 'Marine Catch',
          coreTempC: Number(coreTempC) || 2.0,
          inspectorNotes: notes,
        },
      });
      setAiAdvisory(res);
    } catch (err) {
      setFeedback({
        tone: 'warn',
        title: 'Advisory service unavailable',
        msg: err instanceof Error ? err.message : 'Unable to fetch advisory grading suggestion',
      });
    } finally {
      setLoadingAiAssist(false);
    }
  };

  const columns: ReadonlyArray<DataTableColumn<LotRow>> = [
    {
      key: 'code',
      header: t('inspector.lotCodeHeader'),
      mono: true,
      render: (r) => <span className="font-semibold whitespace-nowrap">{r.lot_code}</span>,
    },
    {
      key: 'species',
      header: t('inspector.speciesHeader'),
      render: (r) => {
        const sp = data.species.find((s) => s.species_id === r.species_id);
        const manglish = extractManglishName(sp?.name_ml, sp?.code);
        return (
          <div className="flex items-center gap-2">
            <SpeciesGlyph code={`${sp?.code ?? ''} ${sp?.name_en ?? ''}`} size={18} />
            <div>
              <div className="font-medium">{sp?.name_en}</div>
              {manglish && (
                <div className="text-xs text-[var(--text-muted)]">{manglish}</div>
              )}
            </div>
          </div>
        );
      },
    },
    {
      key: 'temp',
      header: t('inspector.coreTempHeader'),
      align: 'right',
      mono: true,
      render: (r) => `${r.core_temp_c}°C`,
    },
    {
      key: 'weight',
      header: t('inspector.netWeightHeader'),
      align: 'right',
      mono: true,
      render: (r) => formatKgFromGrams(r.net_grams),
    },
    {
      key: 'grade',
      header: t('inspector.gradeHeader'),
      render: (r) => (
        <Badge
          tone={
            !r.inspection_grade
              ? 'neutral'
              : r.inspection_grade === 'REJECTED_UNFIT'
              ? 'danger'
              : r.inspection_grade === 'A_EXPORT'
              ? 'ok'
              : 'info'
          }
          label={r.inspection_grade ?? 'Pending'}
        />
      ),
    },
    {
      key: 'notes',
      header: t('inspector.notesHeader'),
      render: (r) => (
        <span
          title={r.inspection_notes}
          className="block max-w-[240px] truncate text-xs text-[var(--text-secondary)]"
        >
          {r.inspection_notes}
        </span>
      ),
    },
    {
      key: 'cert',
      header: 'Certificate',
      align: 'right',
      render: (r) => (
        <Button
          variant="outline"
          size="sm"
          data-testid={`open-health-cert-${r.lot_id}`}
          icon={<FileBadge2 className="w-3.5 h-3.5" />}
          onClick={(e) => {
            e.stopPropagation();
            setCertModalLot(r);
          }}
        >
          Health Cert
        </Button>
      ),
    },
  ];

  if (loading) {
    return <WorkspaceSkeleton workspace="inspector" label={t('workspaces.loadingWorkspace')} />;
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
        <div className="min-w-0">
          <h1 className="text-[20px] sm:text-[22px] leading-tight font-bold text-[var(--text-primary)] tracking-[-0.025em] truncate text-balance-heading">
            {t('workspaces.inspectorTitle')}
          </h1>
          <p className="text-xs text-[var(--text-muted)] truncate mt-0.5">
            {t('workspaces.inspectorSubtitle')} · Cold-chain target ≤ 2.5°C
          </p>
        </div>
        <Button
          variant="secondary"
          size="sm"
          loading={loadingAiAssist}
          icon={<Sparkles className="w-3.5 h-3.5" />}
          onClick={handleRequestAiAssist}
        >
          {t('inspector.optionalAiAssist')}
        </Button>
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
        selectedCount={lotSelection.selectedVisibleIds.length}
        totalCount={lotSelection.visibleRowIds.length}
        itemNounSingular="lot"
        itemNounPlural="lots"
        datasetLabel="Quality Inspection Log"
        busy={submitting}
        approveLabel="Approve Selected"
        archiveLabel="Archive Selected"
        onSelectAll={lotSelection.selectAllVisible}
        onApproveSelected={() => void handleBulkApproveLots()}
        onArchiveSelected={handleBulkArchiveLots}
        onClearSelection={lotSelection.clearSelection}
      />

      <section
        aria-label="Quality inspection summary"
        className="bg-[var(--bg-surface)] border border-[var(--border-hair)] rounded-[var(--radius-card)] shadow-[var(--shadow-card)] grid grid-cols-1 sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x divide-[var(--border-hair)] overflow-hidden"
      >
        <Metric
          borderless
          featured
          label={t('inspector.exportGradeA')}
          value={String(data.lots.filter((l) => l.inspection_grade === 'A_EXPORT').length)}
          unit="lots"
          sublabel="Export certified"
        />
        <Metric
          borderless
          label={t('inspector.domesticProcessing')}
          value={String(
            data.lots.filter(
              (l) =>
                l.inspection_grade === 'A_DOMESTIC' || l.inspection_grade === 'B_PROCESS'
            ).length
          )}
          unit="lots"
          sublabel="Cleared for auction"
        />
        <Metric
          borderless
          label={t('inspector.rejectedUnfit')}
          value={String(
            data.lots.filter((l) => l.inspection_grade === 'REJECTED_UNFIT').length
          )}
          unit="blocked"
          sublabel="Quarantined unfit"
        />
      </section>

      {data.lots.length === 0 ? (
        <div className="p-3.5 rounded-[var(--radius-control)] border cue-surface-amber cue-stripe-amber flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
          <div className="min-w-0">
            <div className="font-bold">No landed lots waiting for inspection</div>
            <p className="mt-0.5 opacity-90">
              Weigh and tag catch first so lots appear here for cold-chain temperature and grade certification.
            </p>
          </div>
          {onNavigateWorkspace && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="shrink-0"
              onClick={() => onNavigateWorkspace('weighing')}
            >
              Go to Weigh Catch →
            </Button>
          )}
        </div>
      ) : pendingLotsList.length > 0 ? (
        <div className="p-3.5 rounded-[var(--radius-control)] border cue-surface-amber cue-stripe-amber flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
          <div className="min-w-0">
            <div className="font-bold">
              {pendingLotsList.length} landed {pendingLotsList.length === 1 ? 'lot needs' : 'lots need'} cold-chain check
            </div>
            <p className="mt-0.5 opacity-90">
              Verify core temperature (≤ 2.5°C safe) and confirm export or domestic grade before Auction Pit opens.
            </p>
          </div>
          {pendingLotsList[0] && pendingLotsList[0].lot_id !== selectedLot?.lot_id && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="shrink-0"
              onClick={() => {
                setLotFilter('ALL');
                handleSelectLot(pendingLotsList[0]!);
              }}
            >
              Select Next Pending →
            </Button>
          )}
        </div>
      ) : (
        <div className="p-3.5 rounded-[var(--radius-control)] border cue-surface-aqua cue-stripe-aqua flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
          <div className="min-w-0">
            <div className="font-bold">All {data.lots.length} landed lots inspected</div>
            <p className="mt-0.5 opacity-90">
              Cleared lots are ready on the Auction Pit floor; unfit lots stay quarantined from sale.
            </p>
          </div>
          {onNavigateWorkspace && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="shrink-0"
              onClick={() => onNavigateWorkspace('pit')}
            >
              Open Auction Pit →
            </Button>
          )}
        </div>
      )}

      <Card
        title={t('workspaces.inspectorCard')}
        actions={
          <label className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)] cursor-pointer select-none">
            <input
              type="checkbox"
              data-testid="inspector-auto-next-toggle"
              checked={autoNextLot}
              onChange={(e) => setAutoNextLot(e.target.checked)}
            />
            <span>Auto-Next Lot</span>
          </label>
        }
      >
        <form onSubmit={handleSaveInspection} className="flex flex-col gap-5">
          {loadingAiAssist ? (
            <div
              role="status"
              aria-busy="true"
              aria-label="Fetching advisory quality grade…"
              data-testid="ai-assist-skeleton"
              className="p-3.5 rounded-[var(--radius-card)] bg-[var(--info-bg)]/60 border border-[var(--info)]/30 flex flex-col gap-2"
            >
              <Skeleton className="h-3.5 w-48" />
              <Skeleton variant="text" lines={2} />
            </div>
          ) : (
            aiAdvisory && (
              <div className="animate-tab-panel-in p-3.5 rounded-[var(--radius-card)] bg-[var(--info-bg)] border border-[var(--info)]/40 text-[var(--info)] flex flex-col gap-1">
                <div className="text-xs font-bold tracking-wide">
                  {aiAdvisory.advisoryDisclaimer}
                </div>
                {aiAdvisory.available ? (
                  <p className="text-sm font-medium">
                    Suggested grade:{' '}
                    <strong>{humanizeCode(aiAdvisory.suggestedGrade ?? '')}</strong> —{' '}
                    {aiAdvisory.confidenceNote}
                  </p>
                ) : (
                  <p className="text-xs">
                    Advisory AI is disabled on this server. No fabricated suggestion is shown — grade the lot directly below.
                  </p>
                )}
              </div>
            )
          )}

          {/* 1. Tap a lot card with visual status filter & color cues */}
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
              <div className="flex items-center gap-2">
                <span className="px-2 py-0.5 rounded-[var(--radius-chip)] border text-[11px] font-bold cue-surface-navy">
                  Step 1
                </span>
                <span className="text-xs font-semibold text-[var(--text-primary)]">
                  {t('workspaces.inspectorSelectLot')}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {(() => {
                  const pendingLots = data.lots.filter((l) => !l.inspection_grade);
                  const clearedLots = data.lots.filter(
                    (l) => l.inspection_grade && l.inspection_grade !== 'REJECTED_UNFIT'
                  );
                  const blockedLots = data.lots.filter(
                    (l) => l.inspection_grade === 'REJECTED_UNFIT'
                  );
                  return (
                    <>
                      {[
                        { id: 'ALL' as const, label: `All (${data.lots.length})`, dot: 'cue-dot-navy' },
                        { id: 'PENDING' as const, label: `Pending (${pendingLots.length})`, dot: 'cue-dot-amber' },
                        { id: 'CLEARED' as const, label: `Cleared (${clearedLots.length})`, dot: 'cue-dot-aqua' },
                        { id: 'BLOCKED' as const, label: `Blocked (${blockedLots.length})`, dot: 'cue-dot-danger' },
                      ].map((f) => (
                        <button
                          key={f.id}
                          type="button"
                          onClick={() => setLotFilter(f.id)}
                          className={`harbour-press h-7 px-2.5 rounded-[var(--radius-chip)] border text-[11px] font-semibold inline-flex items-center gap-1.5 cursor-pointer ${
                            lotFilter === f.id
                              ? 'bg-[var(--brand-soft)] border-[var(--brand)] text-[var(--brand)]'
                              : 'bg-[var(--bg-surface)] border-[var(--border-hair)] text-[var(--text-secondary)] hover:border-[var(--navy-300)]'
                          }`}
                        >
                          <span className={`w-1.5 h-1.5 rounded-full ${f.dot}`} />
                          <span>{f.label}</span>
                        </button>
                      ))}
                      {pendingLots[0] && pendingLots[0].lot_id !== selectedLot?.lot_id && (
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          onClick={() => {
                            setLotFilter('ALL');
                            handleSelectLot(pendingLots[0]!);
                          }}
                        >
                          Next Pending →
                        </Button>
                      )}
                    </>
                  );
                })()}
              </div>
            </div>
            {refreshing || submitting ? (
              <SkeletonCardGrid
                count={Math.max(3, Math.min(6, data.lots.length))}
                columns={3}
                variant="alert"
                testId="inspector-lots-skeleton"
                label="Refreshing landed lots…"
              />
            ) : (
            <div
              role="radiogroup"
              aria-label="Lots to inspect"
              className="p-2 rounded-[var(--radius-panel)] bg-[var(--bg-sunken)]/75 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2"
            >
              {(() => {
                const visiblePickLots = data.lots.filter((l) => {
                  if (lotFilter === 'PENDING') return !l.inspection_grade;
                  if (lotFilter === 'BLOCKED') return l.inspection_grade === 'REJECTED_UNFIT';
                  if (lotFilter === 'CLEARED')
                    return Boolean(l.inspection_grade && l.inspection_grade !== 'REJECTED_UNFIT');
                  return true;
                });
                if (visiblePickLots.length === 0) {
                  return (
                    <p className="col-span-full py-3 px-2 text-center text-xs text-[var(--text-muted)]">
                      {data.lots.length === 0
                        ? 'No landed lots awaiting quality inspection yet — tag a catch in Weigh Catch first.'
                        : 'No lots match this filter — switch back to All above.'}
                    </p>
                  );
                }
                return visiblePickLots.map((lot) => {
                  const sp = data.species.find((s) => s.species_id === lot.species_id);
                  const active = lot.lot_id === selectedLot?.lot_id;
                  const stripe = !lot.inspection_grade
                    ? 'cue-stripe-amber'
                    : lot.inspection_grade === 'REJECTED_UNFIT'
                      ? 'cue-stripe-danger'
                      : 'cue-stripe-aqua';
                  return (
                    <button
                      key={lot.lot_id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => handleSelectLot(lot)}
                      className={`harbour-press harbour-hover-lift min-h-[48px] p-2 rounded-[var(--radius-control)] border text-left transition-colors cursor-pointer flex items-center justify-between gap-2 ${stripe} ${
                        active
                          ? 'bg-[var(--brand-soft)] border-[var(--brand)] ring-1 ring-[var(--brand)]'
                          : 'bg-[var(--bg-surface)] border-[var(--border-hair)] shadow-[var(--shadow-btn)] hover:border-[var(--navy-300)]'
                      }`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          aria-hidden="true"
                          className={`w-3.5 h-3.5 rounded-full border shrink-0 flex items-center justify-center ${
                            active
                              ? 'border-[var(--brand)] bg-[var(--brand)]'
                              : 'border-[var(--control-border)] bg-white'
                          }`}
                        >
                          {active && <span className="w-1.5 h-1.5 rounded-full bg-white" />}
                        </span>
                        <SpeciesGlyph code={`${sp?.code ?? ''} ${sp?.name_en ?? ''}`} size={18} />
                        <div className="min-w-0">
                          <div className="text-[13px] font-semibold text-[var(--text-primary)] truncate">
                            {lot.lot_code}
                          </div>
                          <div className="text-[11px] text-[var(--text-muted)] truncate">
                            {sp?.name_en ?? lot.species_id} · {formatKgFromGrams(lot.net_grams)}
                          </div>
                        </div>
                      </div>
                      <Badge
                        tone={
                          !lot.inspection_grade
                            ? 'warn'
                            : lot.inspection_grade === 'REJECTED_UNFIT'
                            ? 'danger'
                            : lot.inspection_grade === 'A_EXPORT'
                            ? 'ok'
                            : 'info'
                        }
                        label={lot.inspection_grade ?? 'Needs QC'}
                      />
                    </button>
                  );
                });
              })()}
            </div>
            )}
          </div>

          {/* 2. Big 4-Choice Grade Selector with Color Cues */}
          <div>
            <div className="flex items-center gap-2 mb-2">
              <span className="px-2 py-0.5 rounded-[var(--radius-chip)] border text-[11px] font-bold cue-surface-navy">
                Step 2
              </span>
              <span className="text-xs font-semibold text-[var(--text-primary)]">
                {t('workspaces.inspectorGradeChoice')}
              </span>
            </div>
            <div
              role="radiogroup"
              aria-label="Quality grade"
              data-testid="inspector-grade-picker"
              className="p-2 rounded-[var(--radius-panel)] bg-[var(--bg-sunken)]/75 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2"
            >
              {GRADE_CHOICES.map((choice) => {
                const selected = grade === choice.value;
                const isExport = choice.value === 'A_EXPORT';
                return (
                  <button
                    key={choice.value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => setGrade(choice.value)}
                    className={`harbour-press harbour-hover-lift min-h-[54px] p-2.5 rounded-[var(--radius-control)] border text-left transition-colors cursor-pointer flex flex-col justify-between gap-1 ${
                      selected
                        ? choice.danger
                          ? 'cue-surface-danger border-[var(--danger)] ring-1 ring-[var(--danger)]'
                          : isExport
                            ? 'cue-surface-aqua border-[var(--decor-aqua)] ring-1 ring-[var(--decor-aqua)]'
                            : 'bg-[var(--brand-soft)] border-[var(--brand)] ring-1 ring-[var(--brand)] text-[var(--brand-soft-fg)]'
                        : 'bg-[var(--bg-surface)] border-[var(--border-hair)] shadow-[var(--shadow-btn)] hover:border-[var(--navy-300)] text-[var(--text-primary)]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="text-[13px] font-semibold">{t(choice.titleKey)}</span>
                      {selected ? (
                        choice.danger ? (
                          <OctagonAlert className="w-3.5 h-3.5 shrink-0" />
                        ) : (
                          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                        )
                      ) : (
                        <span
                          aria-hidden="true"
                          className="w-3.5 h-3.5 rounded-full border border-[var(--control-border)] bg-white shrink-0"
                        />
                      )}
                    </div>
                    <span className="text-[11.5px] opacity-80">{t(choice.detailKey)}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 3. Core Temperature Stepper + Remarks */}
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-2">
              <span className="px-2 py-0.5 rounded-[var(--radius-chip)] border text-[11px] font-bold cue-surface-navy">
                Step 3
              </span>
              <span className="text-xs font-semibold text-[var(--text-primary)]">
                Record Core Temperature &amp; Inspection Notes
              </span>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-12 gap-4 items-end">
              <div className="md:col-span-4 flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="inspector-core-temp"
                    className="text-xs font-semibold text-[var(--text-secondary)]"
                  >
                  {t('inspector.coreTempLabel')}
                </label>
                <span
                  className={`px-1.5 py-0.5 rounded-[var(--radius-chip)] border text-[10.5px] font-semibold ${
                    isTempDanger
                      ? 'cue-surface-danger'
                      : isTempWarm
                        ? 'cue-surface-amber'
                        : 'cue-surface-aqua'
                  }`}
                >
                  {isTempDanger
                    ? 'Too Warm (>4°C) — Risk Hold'
                    : isTempWarm
                      ? t('inspector.tempWarm')
                      : t('inspector.coldChainOk')}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  aria-label="Decrease temperature by 0.5 degrees"
                  onClick={() => setCoreTempC((prev) => stepTemperatureC(prev, -0.5))}
                  className="harbour-press harbour-hit-target w-8 h-8 rounded-[var(--radius-control)] bg-[var(--bg-surface)] border border-[var(--control-border)] text-[var(--brand)] hover:bg-[var(--btn-surface-hover)] hover:border-[var(--navy-300)] shadow-[var(--shadow-btn)] inline-flex items-center justify-center cursor-pointer transition-colors shrink-0"
                >
                  <Minus className="w-3.5 h-3.5" />
                </button>
                <input
                  id="inspector-core-temp"
                  type="number"
                  step="0.1"
                  value={coreTempC}
                  onChange={(e) => setCoreTempC(e.target.value)}
                  className="flex-1 min-w-0 h-8 text-center font-mono-code text-[13px] font-bold tabular-nums rounded-[var(--radius-control)] bg-[var(--bg-surface)] border border-[var(--control-border)] text-[var(--text-primary)] transition-colors focus:outline-none focus:border-[var(--brand)] focus:ring-2 focus:ring-[var(--brand)]/15"
                />
                <button
                  type="button"
                  aria-label="Increase temperature by 0.5 degrees"
                  onClick={() => setCoreTempC((prev) => stepTemperatureC(prev, 0.5))}
                  className="harbour-press harbour-hit-target w-8 h-8 rounded-[var(--radius-control)] bg-[var(--bg-surface)] border border-[var(--control-border)] text-[var(--brand)] hover:bg-[var(--btn-surface-hover)] hover:border-[var(--navy-300)] shadow-[var(--shadow-btn)] inline-flex items-center justify-center cursor-pointer transition-colors shrink-0"
                >
                  <Plus className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

              <div className="md:col-span-8">
                <Input
                  label={t('inspector.remarksLabel')}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                />
              </div>
            </div>
          </div>

          {/* 4. Optional MPEDA / EU Sensory Freshness Quick Scorecard (collapsed by default) */}
          <Disclosure
            open={qimOpen}
            onToggle={() => setQimOpen((prev) => !prev)}
            title="Detailed Freshness Scorecard (MPEDA / EU QIM)"
            summary="Expand 16-point organoleptic check (Eyes · Gills · Firmness · Odour)"
            testId="inspector-qim-disclosure"
          >
            <QimSensoryChecklist
              coreTempC={Number(coreTempC) || 2.0}
              onApplyScorecard={(recommendedGrade, generatedNotes, score) => {
                setGrade(recommendedGrade);
                setNotes(generatedNotes);
                setFeedback({
                  tone: recommendedGrade === 'REJECTED_UNFIT' ? 'warn' : 'info',
                  title: `QIM Scorecard Applied (${score}/100)`,
                  msg: `Recommended ${humanizeCode(recommendedGrade)} and filled statutory inspection notes.`,
                });
              }}
            />
          </Disclosure>

          <div className="flex flex-col sm:flex-row sm:items-center justify-end gap-2">
            {!selectedLot && (
              <p className="text-[11.5px] font-medium text-[var(--warning)]">
                Select a landed lot in Step 1 before saving quality certification.
              </p>
            )}
            <Button
              type="submit"
              variant={grade === 'REJECTED_UNFIT' ? 'danger' : 'primary'}
              size="dock"
              loading={submitting}
              disabled={!selectedLot || submitting}
              className="w-full sm:w-auto"
              icon={
                grade === 'REJECTED_UNFIT' ? (
                  <ThermometerSnowflake className="w-5 h-5" />
                ) : (
                  <ShieldCheck className="w-5 h-5" />
                )
              }
            >
              {grade === 'REJECTED_UNFIT'
                ? t('inspector.quarantineBtn')
                : `${t('inspector.confirmPrefix')} ${humanizeCode(grade)}`}
            </Button>
          </div>
        </form>
      </Card>

      <Card
        title={t('inspector.logTitle')}
        subtitle={t('inspector.logSubtitle')}
        actions={
          lotSelection.archivedInDatasetCount > 0 ? (
            <Button
              variant="outline"
              size="sm"
              data-testid="restore-archived-inspector-lots-btn"
              icon={<ArchiveRestore className="w-3.5 h-3.5" />}
              onClick={() => {
                const restored = lotSelection.restoreArchived();
                if (restored > 0) {
                  setFeedback({
                    tone: 'info',
                    title: `Restored ${restored} archived ${restored === 1 ? 'lot' : 'lots'}`,
                    msg: 'Archived inspection records are visible in the log again.',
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
          caption="Quality Inspection Log"
          columns={columns}
          rows={lotSelection.visibleRows}
          loading={refreshing || submitting}
          getRowKey={getLotRowId}
          selectedRowKeys={lotSelection.selectedIds}
          onToggleRowSelection={lotSelection.toggleRow}
          onToggleSelectAll={lotSelection.toggleSelectAll}
          selectionAriaLabel="Select lot"
          onRowClick={handleSelectLot}
        />
      </Card>

      <ExportHealthCertModal
        open={Boolean(certModalLot)}
        onClose={() => setCertModalLot(null)}
        lot={certModalLot}
        species={data.species.find((s) => s.species_id === certModalLot?.species_id)}
        vessel={data.vessels.find((v) => v.vessel_id === certModalLot?.vessel_id)}
        harbourName={data.tenant?.name_en ?? 'Munambam Harbour'}
      />
    </div>
  );
};
