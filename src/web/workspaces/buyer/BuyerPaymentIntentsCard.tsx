import React, { useCallback, useEffect, useState } from 'react';
import { CreditCard, ExternalLink, RefreshCw } from 'lucide-react';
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
  apiRequest,
  formatInrFromPaise,
  type BuyerPaymentIntentRow,
  type BuyerRow,
} from '@web/lib/api.ts';

export const BuyerPaymentIntentsCard: React.FC<{
  buyer: BuyerRow;
  token: string;
  defaultAmountPaise: bigint;
  onRefresh: () => Promise<void>;
}> = ({ buyer, token, defaultAmountPaise, onRefresh }) => {
  const [intents, setIntents] = useState<ReadonlyArray<BuyerPaymentIntentRow>>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [amountRupees, setAmountRupees] = useState(() =>
    defaultAmountPaise > 0n
      ? String(Math.ceil(Number(defaultAmountPaise) / 100))
      : '50000'
  );
  const [channel, setChannel] = useState<'UPI_QR' | 'PAYMENT_LINK' | 'VIRTUAL_ACCOUNT'>('UPI_QR');
  const [feedback, setFeedback] = useState<{
    tone: 'ok' | 'warn' | 'danger' | 'info';
    title: string;
    msg: string;
  } | null>(null);

  const loadIntents = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest<{ items: ReadonlyArray<BuyerPaymentIntentRow> }>(
        `/api/v1/buyers/${buyer.buyer_id}/payment-intents`,
        { token }
      );
      setIntents(res.items);
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Unable to load payment intents',
        msg: err instanceof Error ? err.message : 'Request failed',
      });
    } finally {
      setLoading(false);
    }
  }, [buyer.buyer_id, token]);

  useEffect(() => {
    void loadIntents();
  }, [loadIntents]);

  const handleCreateIntent = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    const rupeesNum = Number(amountRupees);
    if (!Number.isFinite(rupeesNum) || rupeesNum < 1) {
      setFeedback({
        tone: 'warn',
        title: 'Invalid top-up amount',
        msg: 'Enter a positive INR amount of at least ₹1.',
      });
      return;
    }
    const amountPaise = BigInt(Math.round(rupeesNum * 100)).toString();
    setCreating(true);
    setFeedback(null);
    try {
      const created = await apiRequest<BuyerPaymentIntentRow>(
        `/api/v1/buyers/${buyer.buyer_id}/payment-intents`,
        {
          method: 'POST',
          token,
          body: {
            amountPaise,
            channel,
            description: `Escrow top-up Paddle #${buyer.paddle_no}`,
          },
        }
      );
      setFeedback({
        tone: 'ok',
        title: `Payment intent ${created.providerReference} created`,
        msg: `Server mapped ${created.providerReference} to your buyer escrow account. Escrow credits automatically upon verified provider webhook.`,
      });
      await loadIntents();
      await onRefresh();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Could not create payment intent',
        msg: err instanceof Error ? err.message : 'Provider request failed',
      });
    } finally {
      setCreating(false);
    }
  };

  const columns: ReadonlyArray<DataTableColumn<BuyerPaymentIntentRow>> = [
    {
      key: 'ref',
      header: 'Provider Reference',
      mono: true,
      render: (r) => (
        <div className="flex flex-col gap-0.5">
          <span className="font-semibold text-[var(--text-primary)]">{r.providerReference}</span>
          <span className="text-[11px] text-[var(--text-muted)]">
            {r.provider} · {r.channel}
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
      header: 'Status',
      render: (r) => (
        <div className="flex flex-col items-start gap-1">
          <Badge
            tone={
              r.status === 'CAPTURED'
                ? 'ok'
                : r.status === 'FAILED' || r.status === 'EXPIRED'
                ? 'danger'
                : 'warn'
            }
            label={r.status}
          />
          {r.providerUtr && (
            <span className="text-[10.5px] font-mono-code text-[var(--text-muted)]">
              UTR {r.providerUtr}
            </span>
          )}
        </div>
      ),
    },
    {
      key: 'action',
      header: 'Payment Channel',
      align: 'right',
      render: (r) => {
        if (r.paymentUrl && /^https?:\/\//i.test(r.paymentUrl)) {
          return (
            <a
              href={r.paymentUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-xs font-semibold text-[var(--brand)] hover:underline"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              Open Link
            </a>
          );
        }
        if (r.virtualAccountNumber) {
          return (
            <span className="text-xs font-mono-code text-[var(--text-secondary)]">
              A/C {r.virtualAccountNumber} ({r.virtualAccountIfsc})
            </span>
          );
        }
        if (r.upiIntentUri) {
          return (
            <span className="text-xs font-mono-code text-[var(--text-secondary)]">
              UPI QR Ready
            </span>
          );
        }
        return <span className="text-xs text-[var(--text-muted)]">—</span>;
      },
    },
  ];

  return (
    <Card
      title="Escrow Top-Up Payment Intents (Provider-Verified)"
      subtitle="Generate a server-tracked UPI QR, payment link, or virtual account reference. Webhooks match strictly by provider reference and credit escrow through the double-entry ledger."
      actions={
        <Button
          variant="outline"
          size="sm"
          icon={<RefreshCw className="w-3.5 h-3.5" />}
          onClick={() => void loadIntents()}
        >
          Refresh
        </Button>
      }
    >
      <div data-testid="buyer-payment-intents-card" className="flex flex-col gap-4">
        {feedback && (
          <Toast
            tone={feedback.tone}
            title={feedback.title}
            message={feedback.msg}
            onDismiss={() => setFeedback(null)}
          />
        )}

        <form
          onSubmit={handleCreateIntent}
          data-testid="create-payment-intent-form"
          className="p-3.5 rounded-[var(--radius-panel)] bg-[var(--bg-sunken)]/70 border border-[var(--border-hair)] grid grid-cols-1 md:grid-cols-12 gap-3 items-end"
        >
          <div className="md:col-span-4">
            <Input
              label="Top-Up Amount (INR)"
              type="number"
              mono
              min={1}
              value={amountRupees}
              onChange={(e) => setAmountRupees(e.target.value)}
              required
            />
          </div>
          <div className="md:col-span-5">
            <Select
              label="Collection Channel"
              value={channel}
              onChange={(e) =>
                setChannel(e.target.value as 'UPI_QR' | 'PAYMENT_LINK' | 'VIRTUAL_ACCOUNT')
              }
              options={[
                { value: 'UPI_QR', label: 'Dynamic UPI QR Intent' },
                { value: 'PAYMENT_LINK', label: 'Hosted Payment Link (Razorpay)' },
                { value: 'VIRTUAL_ACCOUNT', label: 'Dedicated Virtual Account (NEFT/RTGS)' },
              ]}
            />
          </div>
          <div className="md:col-span-3">
            <Button
              type="submit"
              variant="primary"
              size="sm"
              loading={creating}
              data-testid="submit-create-payment-intent-btn"
              icon={<CreditCard className="w-3.5 h-3.5" />}
              className="w-full"
            >
              Create Intent
            </Button>
          </div>
        </form>

        <DataTable
          caption="Buyer Escrow Payment Intents"
          columns={columns}
          rows={intents}
          loading={loading}
          getRowKey={(r) => r.intentId}
          emptyTitle="No payment intents created yet"
          emptyDescription="Create an escrow top-up intent above to receive a provider-tracked UPI QR, payment link, or virtual account."
        />
      </div>
    </Card>
  );
};
