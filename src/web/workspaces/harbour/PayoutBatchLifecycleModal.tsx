import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, RotateCcw, Send, AlertTriangle } from 'lucide-react';
import {
  Badge,
  Button,
  DataTable,
  Input,
  Modal,
  Select,
  Toast,
  type DataTableColumn,
} from '@web/ui/index.tsx';
import {
  apiRequest,
  formatInrFromPaise,
  type PayoutBatchItemViewRow,
  type PayoutBatchRow,
} from '@web/lib/api.ts';

interface ItemDraft {
  status: 'PAID' | 'FAILED' | 'RETURNED';
  bankUtr: string;
  reason: string;
}

export const PayoutBatchLifecycleModal: React.FC<{
  open: boolean;
  batch: PayoutBatchRow | null;
  token: string;
  onClose: () => void;
  onRefresh: () => Promise<void>;
}> = ({ open, batch, token, onClose, onRefresh }) => {
  const [items, setItems] = useState<ReadonlyArray<PayoutBatchItemViewRow>>([]);
  const [lifecycleState, setLifecycleState] = useState<string>('GENERATED');
  const [loading, setLoading] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, ItemDraft>>({});
  const [feedback, setFeedback] = useState<{
    tone: 'ok' | 'warn' | 'danger' | 'info';
    title: string;
    msg: string;
  } | null>(null);

  const loadItems = useCallback(async () => {
    if (!batch) return;
    setLoading(true);
    try {
      const res = await apiRequest<{
        batch: { lifecycle_state?: string; status?: string };
        items: ReadonlyArray<PayoutBatchItemViewRow>;
      }>(`/api/v1/payout-batches/${batch.batch_id}/items`, { token });
      setItems(res.items);
      setLifecycleState(
        res.batch.lifecycle_state ??
          (res.batch.status === 'RECONCILED_UTR' ? 'RECONCILED' : 'GENERATED')
      );
      const nextDrafts: Record<string, ItemDraft> = {};
      for (const item of res.items) {
        if (item.itemStatus === 'PENDING') {
          nextDrafts[item.itemId] = {
            status: 'PAID',
            bankUtr: `FDRL${Date.now().toString().slice(-10)}`,
            reason: '',
          };
        }
      }
      setDrafts(nextDrafts);
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Unable to load payout items',
        msg: err instanceof Error ? err.message : 'Request failed',
      });
    } finally {
      setLoading(false);
    }
  }, [batch, token]);

  useEffect(() => {
    if (open && batch) {
      setFeedback(null);
      void loadItems();
    }
  }, [open, batch, loadItems]);

  const handleSubmitBatch = async (): Promise<void> => {
    if (!batch) return;
    setMutating(true);
    setFeedback(null);
    try {
      await apiRequest(`/api/v1/payout-batches/${batch.batch_id}/submit`, {
        method: 'POST',
        token,
      });
      setFeedback({
        tone: 'ok',
        title: 'Batch marked SUBMITTED',
        msg: `${batch.batch_code} is now recorded as submitted to the nodal bank.`,
      });
      await loadItems();
      await onRefresh();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Submit failed',
        msg: err instanceof Error ? err.message : 'Unable to submit batch',
      });
    } finally {
      setMutating(false);
    }
  };

  const handleReconcileItem = async (itemId: string): Promise<void> => {
    if (!batch) return;
    const draft = drafts[itemId];
    if (!draft) return;
    setMutating(true);
    setFeedback(null);
    try {
      const res = await apiRequest<{
        lifecycleState: string;
        items: ReadonlyArray<{ itemId: string; compensatingJournalId: string | null }>;
      }>(`/api/v1/payout-batches/${batch.batch_id}/reconcile-items`, {
        method: 'POST',
        token,
        body: {
          items: [
            {
              itemId,
              status: draft.status,
              bankUtr: draft.bankUtr.trim() || undefined,
              reason: draft.reason.trim() || undefined,
            },
          ],
        },
      });
      const reversalId = res.items.find((i) => i.compensatingJournalId)?.compensatingJournalId;
      setFeedback({
        tone: draft.status === 'PAID' ? 'ok' : 'warn',
        title: `Item marked ${draft.status}`,
        msg: reversalId
          ? `Posted balanced compensating journal ${reversalId} restoring beneficiary payable.`
          : `Batch lifecycle state is now ${res.lifecycleState}.`,
      });
      await loadItems();
      await onRefresh();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Item reconciliation failed',
        msg: err instanceof Error ? err.message : 'Unable to reconcile payout item',
      });
    } finally {
      setMutating(false);
    }
  };

  const handleRetryFailed = async (): Promise<void> => {
    if (!batch) return;
    setMutating(true);
    setFeedback(null);
    try {
      const res = await apiRequest<{ batchCode: string; itemCount: number }>(
        `/api/v1/payout-batches/${batch.batch_id}/retry-failed`,
        { method: 'POST', token }
      );
      setFeedback({
        tone: 'ok',
        title: `Retry batch ${res.batchCode} generated`,
        msg: `Created new payout batch with ${res.itemCount} restored beneficiary ${res.itemCount === 1 ? 'item' : 'items'}.`,
      });
      await loadItems();
      await onRefresh();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Retry failed',
        msg: err instanceof Error ? err.message : 'Unable to create retry batch',
      });
    } finally {
      setMutating(false);
    }
  };

  const hasRetryable = items.some(
    (i) => (i.itemStatus === 'FAILED' || i.itemStatus === 'RETURNED') && !i.retriedInBatchId
  );

  const columns: ReadonlyArray<DataTableColumn<PayoutBatchItemViewRow>> = [
    {
      key: 'beneficiary',
      header: 'Beneficiary',
      render: (r) => (
        <div className="flex flex-col gap-0.5">
          <span className="font-semibold text-[var(--text-primary)]">
            {r.holderName ?? r.beneficiaryEntityId}
          </span>
          <span className="text-[11px] font-mono-code text-[var(--text-muted)]">
            {r.beneficiaryType} · {r.accountNumberMasked ?? 'Unlinked'} · {r.ifscCode ?? '—'}
          </span>
        </div>
      ),
    },
    {
      key: 'amount',
      header: 'Amount',
      align: 'right',
      mono: true,
      render: (r) => <span className="font-bold">{formatInrFromPaise(r.amountPaise)}</span>,
    },
    {
      key: 'status',
      header: 'Item State',
      render: (r) => (
        <div className="flex flex-col items-start gap-1">
          <Badge
            tone={
              r.itemStatus === 'PAID'
                ? 'ok'
                : r.itemStatus === 'FAILED' || r.itemStatus === 'RETURNED'
                ? 'danger'
                : 'warn'
            }
            label={r.itemStatus}
          />
          {r.itemUtr && (
            <span className="text-[10.5px] font-mono-code text-[var(--text-muted)]">
              UTR {r.itemUtr}
            </span>
          )}
          {r.compensatingJournalId && (
            <span className="text-[10.5px] font-mono-code text-[var(--warning)]">
              Reversal {r.compensatingJournalId}
            </span>
          )}
          {r.failureReason && (
            <span className="text-[11px] text-[var(--text-secondary)]">{r.failureReason}</span>
          )}
        </div>
      ),
    },
    {
      key: 'reconcile',
      header: 'Reconcile Item',
      render: (r) => {
        if (r.itemStatus !== 'PENDING') {
          return (
            <span className="text-xs text-[var(--text-muted)]">
              {r.retriedInBatchId ? `Retried in ${r.retriedInBatchId}` : 'Settled'}
            </span>
          );
        }
        const draft = drafts[r.itemId] ?? { status: 'PAID' as const, bankUtr: '', reason: '' };
        return (
          <div className="flex flex-wrap items-center gap-1.5">
            <Select
              label="Outcome"
              value={draft.status}
              onChange={(e) =>
                setDrafts((prev) => ({
                  ...prev,
                  [r.itemId]: {
                    ...draft,
                    status: e.target.value as 'PAID' | 'FAILED' | 'RETURNED',
                  },
                }))
              }
              options={[
                { value: 'PAID', label: 'PAID' },
                { value: 'FAILED', label: 'FAILED' },
                { value: 'RETURNED', label: 'RETURNED' },
              ]}
            />
            <Input
              label={draft.status === 'PAID' ? 'Bank UTR' : 'Reason'}
              mono={draft.status === 'PAID'}
              value={draft.status === 'PAID' ? draft.bankUtr : draft.reason}
              onChange={(e) =>
                setDrafts((prev) => ({
                  ...prev,
                  [r.itemId]:
                    draft.status === 'PAID'
                      ? { ...draft, bankUtr: e.target.value }
                      : { ...draft, reason: e.target.value },
                }))
              }
              placeholder={draft.status === 'PAID' ? 'Bank UTR' : 'Return / failure reason'}
            />
            <Button
              variant="primary"
              size="sm"
              loading={mutating}
              icon={<CheckCircle2 className="w-3.5 h-3.5" />}
              onClick={() => void handleReconcileItem(r.itemId)}
            >
              Apply
            </Button>
          </div>
        );
      },
    },
  ];

  return (
    <Modal
      open={open && Boolean(batch)}
      onClose={onClose}
      title={batch ? `Payout Batch Lifecycle · ${batch.batch_code}` : 'Payout Batch'}
      description="Track GENERATED → SUBMITTED → PARTIALLY_RECONCILED → RECONCILED, post compensating journals on returns, and retry failed items into a new batch."
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
          {lifecycleState === 'GENERATED' && (
            <Button
              variant="secondary"
              loading={mutating}
              icon={<Send className="w-4 h-4" />}
              onClick={() => void handleSubmitBatch()}
            >
              Mark Submitted to Bank
            </Button>
          )}
          {hasRetryable && (
            <Button
              variant="primary"
              loading={mutating}
              icon={<RotateCcw className="w-4 h-4" />}
              onClick={() => void handleRetryFailed()}
            >
              Retry Failed / Returned in New Batch
            </Button>
          )}
        </>
      }
    >
      {batch && (
        <div data-testid="payout-batch-lifecycle-modal" className="flex flex-col gap-4">
          {feedback && (
            <Toast
              tone={feedback.tone}
              title={feedback.title}
              message={feedback.msg}
              onDismiss={() => setFeedback(null)}
            />
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-[var(--radius-control)] bg-[var(--bg-sunken)] border border-[var(--border-hair)] text-xs">
            <div className="flex items-center gap-2">
              <Badge
                tone={lifecycleState === 'RECONCILED' ? 'ok' : 'warn'}
                label={lifecycleState}
              />
              <span className="font-mono-code font-bold text-[var(--text-primary)]">
                {formatInrFromPaise(batch.total_amount_paise)}
              </span>
              <span className="text-[var(--text-muted)]">· {items.length} items</span>
            </div>
            {hasRetryable && (
              <span className="inline-flex items-center gap-1 font-semibold text-[var(--warning)]">
                <AlertTriangle className="w-3.5 h-3.5" />
                Failed/returned payables restored — ready for retry batch
              </span>
            )}
          </div>

          <DataTable
            caption="Payout Batch Persisted Items"
            columns={columns}
            rows={items}
            loading={loading}
            getRowKey={(r) => r.itemId}
          />
        </div>
      )}
    </Modal>
  );
};
