import React from 'react';
import { ArrowRight, CheckCircle2, AlertTriangle, Sparkles } from 'lucide-react';
import type { BootstrapData } from '@web/lib/api.ts';
import type { Role, WorkspaceId } from '@shared/contracts/rbac.ts';

type Cue = 'aqua' | 'amber' | 'danger' | 'navy';

export interface WorkflowGuideStripProps {
  bootstrap: BootstrapData;
  activeWorkspace: WorkspaceId;
  role: Role | undefined;
  allowedWorkspaceIds: ReadonlySet<WorkspaceId>;
  onSelectWorkspace: (ws: WorkspaceId) => void;
}

export const WorkflowGuideStrip: React.FC<WorkflowGuideStripProps> = ({
  bootstrap,
  activeWorkspace,
  role,
  allowedWorkspaceIds,
  onSelectWorkspace,
}) => {
  const lots = bootstrap.lots ?? [];
  const allocations = bootstrap.allocations ?? [];
  const setupReady =
    bootstrap.vessels.length > 0 && bootstrap.species.length > 0 && bootstrap.buyers.length > 0;
  const pendingQcCount = lots.filter((l) => !l.inspection_grade).length;
  const rejectedCount = lots.filter((l) => l.inspection_grade === 'REJECTED_UNFIT').length;
  const sellableOpenCount = lots.filter(
    (l) =>
      Boolean(l.inspection_grade) &&
      l.inspection_grade !== 'REJECTED_UNFIT' &&
      l.available_boxes > 0
  ).length;
  const pendingBatchesCount = (bootstrap.payoutBatches ?? []).filter(
    (b) => b.status === 'GENERATED_CSV'
  ).length;

  if (role === 'WHOLESALE_BUYER' && activeWorkspace === 'buyer') {
    const payables = BigInt(bootstrap.buyers[0]?.unsettled_payables_paise ?? '0');
    const cue: Cue = payables > 0n ? 'amber' : 'aqua';
    return (
      <div
        data-testid="workflow-guide-strip"
        className={`rounded-[var(--radius-card)] bg-[var(--bg-surface)] border border-[var(--border-hair)] px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs cue-stripe-${cue}`}
      >
        <div className="flex items-center gap-2 min-w-0">
          <span className={`w-2 h-2 rounded-full shrink-0 cue-dot-${cue}`} />
          <span className="font-semibold">Buyer Flow:</span>
          <span className="text-[var(--text-secondary)]">
            1. Check limit → 2. Bid on lots ({sellableOpenCount} active) → 3. Settle dues &amp; Gate Pass ({allocations.length})
          </span>
        </div>
        <span className={`px-2 py-0.5 rounded-[var(--radius-chip)] border text-[11px] font-semibold cue-surface-${cue}`}>
          {payables > 0n ? 'Payment due' : 'Clear to bid'}
        </span>
      </div>
    );
  }

  if (role === 'FISHERMAN_BOAT_OWNER' && activeWorkspace === 'fisher') {
    const cue: Cue = allocations.length > 0 ? 'aqua' : 'navy';
    return (
      <div
        data-testid="workflow-guide-strip"
        className={`rounded-[var(--radius-card)] bg-[var(--bg-surface)] border border-[var(--border-hair)] px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs cue-stripe-${cue}`}
      >
        <div className="flex items-center gap-2 min-w-0">
          <span className={`w-2 h-2 rounded-full shrink-0 cue-dot-${cue}`} />
          <span className="font-semibold">Fisher Passbook:</span>
          <span className="text-[var(--text-secondary)]">
            95% net + 2% annual bonus · Review crew shares &amp; print slips
          </span>
        </div>
        <span className={`px-2 py-0.5 rounded-[var(--radius-chip)] border text-[11px] font-semibold cue-surface-${cue}`}>
          {allocations.length} settled sale{allocations.length === 1 ? '' : 's'}
        </span>
      </div>
    );
  }

  const stages: ReadonlyArray<{ id: WorkspaceId; step: string; label: string; cue: Cue; status: string }> = [
    {
      id: 'harbour',
      step: 'Setup',
      label: 'Fleet & Buyers',
      cue: setupReady ? 'aqua' : 'amber',
      status: setupReady ? `${bootstrap.vessels.length} boats · ${bootstrap.buyers.length} buyers` : 'Needs setup',
    },
    {
      id: 'weighing',
      step: '1',
      label: 'Weigh Catch',
      cue: !setupReady ? 'navy' : lots.length > 0 ? 'aqua' : 'amber',
      status: lots.length > 0 ? `${lots.length} lot${lots.length === 1 ? '' : 's'} tagged` : 'Weigh first lot',
    },
    {
      id: 'inspector',
      step: '2',
      label: 'Quality Check',
      cue: pendingQcCount > 0 ? 'amber' : rejectedCount > 0 ? 'danger' : lots.length > 0 ? 'aqua' : 'navy',
      status:
        pendingQcCount > 0
          ? `${pendingQcCount} waiting QC`
          : rejectedCount > 0
          ? `${rejectedCount} blocked`
          : lots.length > 0
          ? 'All cleared'
          : 'Awaiting lots',
    },
    {
      id: 'pit',
      step: '3',
      label: 'Auction Pit',
      cue: sellableOpenCount > 0 ? 'amber' : allocations.length > 0 ? 'aqua' : 'navy',
      status:
        sellableOpenCount > 0
          ? `${sellableOpenCount} ready to sell`
          : allocations.length > 0
          ? `${allocations.length} sold`
          : 'Waiting on lots',
    },
    {
      id: 'harbour',
      step: '4',
      label: 'Settle & Clear',
      cue: pendingBatchesCount > 0 ? 'amber' : allocations.length > 0 ? 'aqua' : 'navy',
      status:
        pendingBatchesCount > 0
          ? `${pendingBatchesCount} UTR pending`
          : allocations.length > 0
          ? `${allocations.length} settled`
          : 'No sales yet',
    },
  ];

  const visible = stages.filter(
    (s, idx) => allowedWorkspaceIds.has(s.id) && !(idx === 0 && setupReady && activeWorkspace !== 'harbour')
  );
  if (visible.length <= 1) return null;

  return (
    <nav
      aria-label="Daily Harbour Catch Workflow"
      data-testid="workflow-guide-strip"
      className="bg-[var(--bg-surface)] border border-[var(--border-hair)] rounded-[var(--radius-card)] shadow-[var(--shadow-subtle)] p-2 grid grid-cols-2 sm:grid-cols-4 lg:flex items-stretch gap-1.5 no-print"
    >
      {visible.map((st, idx) => {
        const isCurrent =
          st.id === activeWorkspace &&
          !(st.step === 'Setup' && setupReady) &&
          !(st.step === '4' && !setupReady);
        return (
          <React.Fragment key={`${st.id}-${st.step}`}>
            <button
              type="button"
              onClick={() => onSelectWorkspace(st.id)}
              className={`harbour-press flex-1 min-w-0 px-2.5 py-2 rounded-[var(--radius-control)] border text-left flex flex-col gap-1 cursor-pointer transition-colors ${
                isCurrent
                  ? 'bg-[var(--brand-soft)] border-[var(--brand)] ring-1 ring-[var(--brand)]/40'
                  : 'bg-[var(--bg-tint)]/45 border-transparent hover:bg-[var(--bg-tint)]'
              }`}
            >
              <div className="flex items-center justify-between gap-1.5 w-full">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-[var(--text-primary)] truncate">
                  <span className={`w-2 h-2 rounded-full shrink-0 cue-dot-${st.cue}`} aria-hidden="true" />
                  <span className="truncate">{st.step === 'Setup' ? st.label : `${st.step}. ${st.label}`}</span>
                </span>
                {st.cue === 'aqua' ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-[var(--decor-aqua)] shrink-0" aria-hidden="true" />
                ) : st.cue === 'danger' ? (
                  <AlertTriangle className="w-3.5 h-3.5 text-[var(--danger)] shrink-0" aria-hidden="true" />
                ) : st.cue === 'amber' ? (
                  <Sparkles className="w-3 h-3 text-[var(--chart-amber)] shrink-0" aria-hidden="true" />
                ) : null}
              </div>
              <span className={`inline-block self-start px-1.5 py-0.5 rounded-[var(--radius-chip)] border text-[10.5px] font-semibold leading-none cue-surface-${st.cue}`}>
                {st.status}
              </span>
            </button>
            {idx < visible.length - 1 && (
              <div className="hidden lg:flex items-center text-[var(--text-muted)]/50 px-0.5" aria-hidden="true">
                <ArrowRight className="w-3.5 h-3.5" />
              </div>
            )}
          </React.Fragment>
        );
      })}
    </nav>
  );
};
