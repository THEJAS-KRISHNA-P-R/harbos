import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Calendar, CheckCircle2, FileDown, RefreshCw, ShieldCheck } from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  DataTable,
  Input,
  Select,
  Toast,
  type DataTableColumn,
} from '@web/ui/index.tsx';
import {
  apiDownloadText,
  apiRequest,
  downloadTextFile,
  formatInrFromPaise,
} from '@web/lib/api.ts';

interface BonusReleaseRunView {
  releaseId: string;
  releaseCode: string;
  releaseLabel: string;
  releaseYear: number;
  releaseMonth: number;
  businessDate: string;
  status: 'PENDING_SECOND_APPROVAL' | 'APPROVED_PAID' | 'CANCELLED';
  totalAmountPaise: string;
  fishermanCount: number;
  requestedByUserId: string;
  requestedByName: string;
  requestedAt: string;
  approvedByUserId: string | null;
  approvedByName: string | null;
  approvedAt: string | null;
  approvalNote: string | null;
  journalId: string | null;
  payoutBatchId: string | null;
  payoutBatchCode: string | null;
  payoutBatchStatus: string | null;
}

interface BonusEscrowOverviewResponse {
  schedule: {
    releaseMonth: number;
    timezone: string;
  };
  eligibleSummary: {
    fishermanCount: number;
    totalEscrowPaise: string;
  };
  runs: ReadonlyArray<BonusReleaseRunView>;
}

const MONTH_OPTIONS = [
  { value: '1', label: 'January' },
  { value: '2', label: 'February' },
  { value: '3', label: 'March' },
  { value: '4', label: 'April' },
  { value: '5', label: 'May' },
  { value: '6', label: 'June' },
  { value: '7', label: 'July' },
  { value: '8', label: 'August (Onam Default)' },
  { value: '9', label: 'September' },
  { value: '10', label: 'October' },
  { value: '11', label: 'November' },
  { value: '12', label: 'December' },
];

export const BonusEscrowReleasePanel: React.FC<{
  token: string;
  onRefresh: () => Promise<void>;
}> = ({ token, onRefresh }) => {
  const [overview, setOverview] = useState<BonusEscrowOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [mutating, setMutating] = useState(false);
  const [releaseMonth, setReleaseMonth] = useState('8');
  const [releaseLabel, setReleaseLabel] = useState('');
  const [approvalNote, setApprovalNote] = useState('Verified escrow balances against Act 16 ledger');
  const [feedback, setFeedback] = useState<{
    tone: 'ok' | 'warn' | 'danger' | 'info';
    title: string;
    msg: string;
  } | null>(null);
  const proposeIdempKeyRef = useRef<string>('');
  const scheduleIdempKeyRef = useRef<string>('');
  const makeIdempKey = (prefix: string): string =>
    `${prefix}-${typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`}`;

  const loadOverview = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest<BonusEscrowOverviewResponse>(
        '/api/v1/bonus-escrow-releases',
        { token }
      );
      setOverview(res);
      setReleaseMonth(String(res.schedule.releaseMonth));
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Failed to load Fisher Bonus Escrow overview',
        msg: err instanceof Error ? err.message : 'Unable to fetch bonus escrow releases',
      });
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const handleSaveSchedule = async (): Promise<void> => {
    setMutating(true);
    setFeedback(null);
    try {
      if (!scheduleIdempKeyRef.current) {
        scheduleIdempKeyRef.current = makeIdempKey('bon-sched');
      }
      await apiRequest('/api/v1/bonus-escrow-releases/schedule', {
        method: 'PATCH',
        token,
        idempotencyKey: scheduleIdempKeyRef.current,
        body: { releaseMonth: Number(releaseMonth) },
      });
      scheduleIdempKeyRef.current = '';
      setFeedback({
        tone: 'ok',
        title: 'Annual release schedule updated',
        msg: `Scheduled annual Fisher Bonus Escrow disbursement month set to ${
          MONTH_OPTIONS.find((m) => m.value === releaseMonth)?.label ?? releaseMonth
        }.`,
      });
      await loadOverview();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Schedule update failed',
        msg: err instanceof Error ? err.message : 'Only Harbour Admin or Super Admin can update the schedule',
      });
    } finally {
      setMutating(false);
    }
  };

  const handleProposeRelease = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setMutating(true);
    setFeedback(null);
    try {
      if (!proposeIdempKeyRef.current) {
        proposeIdempKeyRef.current = makeIdempKey('bon-rel');
      }
      const res = await apiRequest<{
        releaseCode: string;
        fishermanCount: number;
        totalAmountPaise: string;
        excludedUnverified?: ReadonlyArray<{ fishermanId: string }>;
      }>('/api/v1/bonus-escrow-releases', {
        method: 'POST',
        token,
        idempotencyKey: proposeIdempKeyRef.current,
        body: {
          releaseLabel: releaseLabel.trim() || undefined,
          releaseMonth: Number(releaseMonth),
        },
      });
      proposeIdempKeyRef.current = '';
      setReleaseLabel('');
      const excluded = res.excludedUnverified?.length ?? 0;
      setFeedback({
        tone: excluded > 0 ? 'warn' : 'ok',
        title: `Key 1 Proposal Created: ${res.releaseCode}`,
        msg: `Computed ${formatInrFromPaise(res.totalAmountPaise)} across ${res.fishermanCount} verified fisher(s)${
          excluded > 0 ? ` (${excluded} unverified fisher(s) excluded)` : ''
        }. A second distinct operator must approve Key 2 to post ledger journals and generate the payout batch.`,
      });
      await loadOverview();
      await onRefresh();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Bonus release proposal failed',
        msg: err instanceof Error ? err.message : 'Unable to propose bonus escrow release',
      });
    } finally {
      setMutating(false);
    }
  };

  const handleApproveRelease = async (releaseId: string): Promise<void> => {
    setMutating(true);
    setFeedback(null);
    try {
      const res = await apiRequest<{
        releaseCode: string;
        payoutBatchCode: string;
        journalId: string;
        totalAmountPaise: string;
      }>(`/api/v1/bonus-escrow-releases/${releaseId}/approve`, {
        method: 'POST',
        token,
        body: { approvalNote: approvalNote.trim() || undefined },
      });
      setFeedback({
        tone: 'ok',
        title: `Approved & Paid via Batch ${res.payoutBatchCode}`,
        msg: `Released ${formatInrFromPaise(res.totalAmountPaise)} (${res.releaseCode}), posted journal ${res.journalId}, and queued verified bank payout batch ${res.payoutBatchCode}.`,
      });
      await loadOverview();
      await onRefresh();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Key 2 approval blocked',
        msg: err instanceof Error ? err.message : 'Two-person approval requires a different operator',
      });
    } finally {
      setMutating(false);
    }
  };

  const handleDownloadStatutoryCsv = async (): Promise<void> => {
    setMutating(true);
    setFeedback(null);
    try {
      const exported = await apiDownloadText('/api/v1/reports/bonus-escrow-release?format=csv', {
        token,
        fallbackFilename: `HarbourOS-bonus-escrow-release-${new Date().toISOString().slice(0, 10)}.csv`,
      });
      downloadTextFile(exported.filename, exported.content);
      setFeedback({
        tone: 'ok',
        title: 'Statutory Bonus Escrow Report Downloaded',
        msg: `Saved ${exported.filename} for Act 16 s.16(3)(c) annual escrow audit.`,
      });
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Statutory report export failed',
        msg: err instanceof Error ? err.message : 'Unable to download bonus escrow release report',
      });
    } finally {
      setMutating(false);
    }
  };

  const columns: ReadonlyArray<DataTableColumn<BonusReleaseRunView>> = [
    {
      key: 'code',
      header: 'Release Run',
      render: (r) => (
        <div className="flex flex-col gap-0.5">
          <span className="font-mono-code text-xs font-semibold text-[var(--text-primary)]">
            {r.releaseCode}
          </span>
          <span className="text-xs text-[var(--text-secondary)]">{r.releaseLabel}</span>
        </div>
      ),
    },
    {
      key: 'amount',
      header: 'Total Escrow',
      align: 'right',
      mono: true,
      render: (r) => (
        <div className="flex flex-col items-end gap-0.5">
          <span className="font-bold">{formatInrFromPaise(r.totalAmountPaise)}</span>
          <span className="text-[11px] text-[var(--text-muted)]">
            {r.fishermanCount} {r.fishermanCount === 1 ? 'fisher' : 'fishers'}
          </span>
        </div>
      ),
    },
    {
      key: 'approvals',
      header: 'Two-Person Sign-Off',
      render: (r) => (
        <div className="flex flex-col gap-0.5 text-xs">
          <span>Key 1: {r.requestedByName}</span>
          <span className="text-[var(--text-muted)]">
            {r.approvedByName ? `Key 2: ${r.approvedByName}` : 'Awaiting Key 2 operator'}
          </span>
        </div>
      ),
    },
    {
      key: 'status',
      header: 'Status & Payout Batch',
      render: (r) => (
        <div className="flex flex-col items-start gap-1">
          <Badge
            tone={r.status === 'APPROVED_PAID' ? 'ok' : 'warn'}
            label={r.status}
          />
          {r.payoutBatchCode && (
            <span className="text-[11px] font-mono-code text-[var(--text-muted)]">
              {r.payoutBatchCode}
            </span>
          )}
        </div>
      ),
    },
    {
      key: 'action',
      header: 'Action',
      align: 'right',
      render: (r) =>
        r.status === 'PENDING_SECOND_APPROVAL' ? (
          <Button
            variant="primary"
            size="sm"
            loading={mutating}
            data-testid={`approve-bonus-release-${r.releaseId}`}
            icon={<ShieldCheck className="w-3.5 h-3.5" />}
            onClick={() => void handleApproveRelease(r.releaseId)}
          >
            Approve Key 2 & Pay
          </Button>
        ) : (
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-[var(--decor-aqua)]">
            <CheckCircle2 className="w-3.5 h-3.5" />
            Settled
          </span>
        ),
    },
  ];

  return (
    <Card
      title="Fisher Bonus Escrow Annual Release (Act 16 s.16(3)(c))"
      subtitle="Compute per-fisher annual bonus payouts directly from 2300-FSH escrow ledger accounts with two-person approval, verified payout batching, and statutory reporting."
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            loading={mutating}
            data-testid="download-bonus-escrow-report-btn"
            icon={<FileDown className="w-3.5 h-3.5" />}
            onClick={() => void handleDownloadStatutoryCsv()}
          >
            Statutory Report CSV
          </Button>
          <Button
            variant="ghost"
            size="sm"
            icon={<RefreshCw className="w-3.5 h-3.5" />}
            onClick={() => void loadOverview()}
          >
            Refresh
          </Button>
        </div>
      }
    >
      <div data-testid="bonus-escrow-release-panel" className="flex flex-col gap-4">
        {feedback && (
          <Toast
            tone={feedback.tone}
            title={feedback.title}
            message={feedback.msg}
            onDismiss={() => setFeedback(null)}
          />
        )}

        <div className="p-4 rounded-[var(--radius-panel)] bg-[var(--bg-sunken)]/70 border border-[var(--border-hair)] grid grid-cols-1 lg:grid-cols-12 gap-3 items-end">
          <div className="lg:col-span-4 flex flex-col gap-0.5">
            <span className="text-[11.5px] font-medium text-[var(--text-muted)]">
              Accrued Fisher Bonus Escrow Pool
            </span>
            <span className="text-[20px] font-bold tabular-nums text-[var(--text-primary)]">
              {formatInrFromPaise(overview?.eligibleSummary.totalEscrowPaise ?? '0')}
            </span>
            <span className="text-[11.5px] text-[var(--text-muted)]">
              {overview?.eligibleSummary.fishermanCount ?? 0} fisher(s) with positive escrow balance
            </span>
          </div>

          <div className="lg:col-span-5">
            <Select
              label="Configured Annual Release Month"
              value={releaseMonth}
              onChange={(e) => setReleaseMonth(e.target.value)}
              options={MONTH_OPTIONS}
            />
          </div>

          <div className="lg:col-span-3">
            <Button
              variant="secondary"
              size="sm"
              loading={mutating}
              data-testid="save-bonus-schedule-btn"
              icon={<Calendar className="w-3.5 h-3.5" />}
              onClick={() => void handleSaveSchedule()}
              className="w-full"
            >
              Save Schedule
            </Button>
          </div>
        </div>

        <form
          onSubmit={handleProposeRelease}
          data-testid="propose-bonus-release-form"
          className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end"
        >
          <div className="md:col-span-5">
            <Input
              label="Annual Release Label (Key 1 Proposal)"
              value={releaseLabel}
              onChange={(e) => setReleaseLabel(e.target.value)}
              placeholder="e.g. Onam 2026 Fisher Bonus Escrow Release"
            />
          </div>
          <div className="md:col-span-4">
            <Input
              label="Key 2 Approval Audit Note"
              value={approvalNote}
              onChange={(e) => setApprovalNote(e.target.value)}
              placeholder="Audit note recorded on approval"
            />
          </div>
          <div className="md:col-span-3">
            <Button
              type="submit"
              variant="primary"
              size="sm"
              loading={mutating}
              data-testid="propose-bonus-release-btn"
              className="w-full"
            >
              Propose Release (Key 1)
            </Button>
          </div>
        </form>

        <DataTable
          caption="Fisher Bonus Escrow Annual Release Runs"
          columns={columns}
          rows={overview?.runs ?? []}
          loading={loading}
          getRowKey={(r) => r.releaseId}
          emptyTitle="No bonus escrow release runs yet"
          emptyDescription="Propose an annual release (Key 1) to snapshot eligible verified fishermen bonus escrow balances for two-person approval."
        />
      </div>
    </Card>
  );
};
