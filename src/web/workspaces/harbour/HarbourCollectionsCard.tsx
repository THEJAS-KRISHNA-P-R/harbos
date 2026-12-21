import React, { useMemo, useRef, useState } from 'react';
import { Wallet, CheckCircle2, ReceiptText, QrCode } from 'lucide-react';
import { Badge, Button, Card, Input, Select, Toast } from '@web/ui/index.tsx';
import { QrCodeSvg } from '@web/shared/QrCodeSvg.tsx';
import {
  apiRequest,
  formatInrFromPaise,
  type BootstrapData,
  type BuyerRow,
} from '@web/lib/api.ts';
import {
  buildUpiPaymentUri,
  deriveHarbourEscrowVpa,
} from '@web/lib/upi-and-gatepass.ts';

type PaymentChannel = 'UPI_ESCROW' | 'NEFT' | 'RTGS' | 'IMPS' | 'NODAL_TRANSFER';

export const HarbourCollectionsCard: React.FC<{
  data: BootstrapData;
  token: string;
  onRefresh: () => Promise<void>;
}> = ({ data, token, onRefresh }) => {
  const buyersWithBalances = useMemo(() => {
    return [...data.buyers].sort((a, b) => {
      const diff = BigInt(b.unsettled_payables_paise) - BigInt(a.unsettled_payables_paise);
      return diff > 0n ? 1 : diff < 0n ? -1 : a.paddle_no - b.paddle_no;
    });
  }, [data.buyers]);

  const totalUnsettledPaise = useMemo(
    () => buyersWithBalances.reduce((acc, b) => acc + BigInt(b.unsettled_payables_paise), 0n),
    [buyersWithBalances]
  );

  const [selectedBuyerId, setSelectedBuyerId] = useState<string>(
    () => buyersWithBalances.find((b) => BigInt(b.unsettled_payables_paise) > 0n)?.buyer_id ??
      buyersWithBalances[0]?.buyer_id ??
      ''
  );
  const [amountRupees, setAmountRupees] = useState<string>('');
  const [paymentChannel, setPaymentChannel] = useState<PaymentChannel>('UPI_ESCROW');
  const [referenceNo, setReferenceNo] = useState<string>('UPI-2026-CLG-001');
  const [showUpiQr, setShowUpiQr] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{
    tone: 'ok' | 'warn' | 'danger';
    title: string;
    msg: string;
  } | null>(null);

  const receiptIdempKeyRef = useRef<string>('');
  const nextIdempKey = (buyerId: string): string =>
    `rcpt-${buyerId}-${typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`}`;

  const activeBuyer: BuyerRow | undefined =
    buyersWithBalances.find((b) => b.buyer_id === selectedBuyerId) ?? buyersWithBalances[0];

  const handleSelectBuyer = (buyer: BuyerRow): void => {
    setSelectedBuyerId(buyer.buyer_id);
    receiptIdempKeyRef.current = nextIdempKey(buyer.buyer_id);
    const unsettledRupees = (Number(BigInt(buyer.unsettled_payables_paise)) / 100).toFixed(2);
    setAmountRupees(Number(unsettledRupees) > 0 ? unsettledRupees : '');
    setFeedback(null);
  };

  const handleRecordReceipt = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    if (!activeBuyer) return;
    const numericRupees = Number(amountRupees);
    if (!Number.isFinite(numericRupees) || numericRupees <= 0) {
      setFeedback({
        tone: 'warn',
        title: 'Enter receipt amount',
        msg: 'Receipt amount must be greater than ₹0.00.',
      });
      return;
    }

    setSubmitting(true);
    setFeedback(null);
    try {
      const amountPaise = BigInt(Math.round(numericRupees * 100));
      const trimmedUtr = referenceNo.trim();
      if (!trimmedUtr) {
        setFeedback({
          tone: 'warn',
          title: 'Enter Bank UTR / UPI Reference',
          msg: 'A unique bank UTR or UPI reference is required to post a buyer receipt.',
        });
        setSubmitting(false);
        return;
      }
      if (!receiptIdempKeyRef.current) {
        receiptIdempKeyRef.current = nextIdempKey(activeBuyer.buyer_id);
      }
      const res = await apiRequest<{
        receiptId: string;
        journalId: string;
        unsettledPayablesPaise: string;
      }>(`/api/v1/buyers/${activeBuyer.buyer_id}/receipts`, {
        method: 'POST',
        token,
        idempotencyKey: receiptIdempKeyRef.current,
        body: {
          amountPaise: amountPaise.toString(),
          paymentChannel,
          bankUtr: trimmedUtr,
        },
      });
      receiptIdempKeyRef.current = '';
      setAmountRupees('');
      setFeedback({
        tone: 'ok',
        title: `Receipt ${res.receiptId} Posted`,
        msg: `Credited ${formatInrFromPaise(amountPaise)} for #${activeBuyer.paddle_no} ${activeBuyer.buyer_name}. Remaining balance: ${formatInrFromPaise(res.unsettledPayablesPaise)}.`,
      });
      await onRefresh();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Receipt Posting Failed',
        msg: err instanceof Error ? err.message : 'Unable to record buyer receipt.',
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Card
      title="Buyer Collections & Credit Recovery"
      subtitle="Collect unsettled auction dues via UPI, NEFT, or RTGS — frees buyer pit credit limits in real time"
      actions={
        <Badge
          tone={totalUnsettledPaise > 0n ? 'warn' : 'ok'}
          label={
            totalUnsettledPaise > 0n
              ? `Due: ${formatInrFromPaise(totalUnsettledPaise)}`
              : 'All Buyers Clear'
          }
        />
      }
    >
      <div className="flex flex-col gap-4" data-testid="harbour-buyer-collections">
        {feedback && (
          <Toast
            tone={feedback.tone}
            title={feedback.title}
            message={feedback.msg}
            onDismiss={() => setFeedback(null)}
          />
        )}

        {buyersWithBalances.length === 0 ? (
          <div className="p-3.5 rounded-[var(--radius-control)] border cue-surface-amber cue-stripe-amber text-xs">
            No wholesale buyers registered yet — add buyers in <strong>Masterdata</strong> or load a shift scenario in Overview before recording collections.
          </div>
        ) : (
          <div className="rounded-[var(--radius-panel)] border border-[var(--border-hair)] divide-y divide-[var(--border-hair)] overflow-hidden">
            {buyersWithBalances.map((buyer) => {
              const unsettled = BigInt(buyer.unsettled_payables_paise);
              const availCredit =
                BigInt(buyer.escrow_balance_paise) +
                BigInt(buyer.approved_credit_paise) -
                unsettled -
                BigInt(buyer.active_holds_paise);
              const isSelected = activeBuyer?.buyer_id === buyer.buyer_id;

              return (
                <div
                  key={buyer.buyer_id}
                  className={`px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3 transition-colors ${
                    isSelected
                      ? 'bg-[var(--brand-soft)]/50'
                      : unsettled > 0n
                        ? 'cue-surface-amber/20'
                        : 'bg-[var(--bg-surface)]'
                  }`}
                >
                  <div className="min-w-0 flex items-center gap-2.5">
                    <span
                      className={`h-7 min-w-[40px] px-1.5 rounded-[var(--radius-control)] border text-xs font-semibold tabular-nums inline-flex items-center justify-center shrink-0 ${
                        unsettled > 0n ? 'cue-surface-amber' : 'bg-[var(--bg-sunken)] border-[var(--border-hair)]'
                      }`}
                    >
                      #{buyer.paddle_no}
                    </span>
                    <div className="min-w-0">
                      <div className="text-xs sm:text-sm font-semibold text-[var(--text-primary)] truncate">
                        {buyer.buyer_name}
                      </div>
                      <div className="text-[11px] text-[var(--text-muted)] tabular-nums">
                        Available credit: {formatInrFromPaise(availCredit)}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-3 shrink-0">
                    <div className="text-right">
                      <div className="text-xs font-bold tabular-nums text-[var(--text-primary)]">
                        {formatInrFromPaise(unsettled)}
                      </div>
                      <div className="text-[10px] text-[var(--text-muted)]">
                        {unsettled > 0n ? 'Unsettled' : 'Settled'}
                      </div>
                    </div>
                    {unsettled > 0n ? (
                      <Button
                        variant={isSelected ? 'primary' : 'outline'}
                        size="sm"
                        icon={<Wallet className="w-3.5 h-3.5" />}
                        onClick={() => handleSelectBuyer(buyer)}
                      >
                        Collect
                      </Button>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--decor-aqua)] px-2">
                        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                        Clear
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {activeBuyer && BigInt(activeBuyer.unsettled_payables_paise) > 0n && (
          <form
            onSubmit={handleRecordReceipt}
            data-testid="buyer-receipt-form"
            className="p-3.5 rounded-[var(--radius-panel)] bg-[var(--bg-sunken)]/70 border border-[var(--border-hair)] flex flex-col gap-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
                <ReceiptText className="w-3.5 h-3.5 text-[var(--brand)]" />
                <span>
                  Record Payment — #{activeBuyer.paddle_no} {activeBuyer.buyer_name}
                </span>
              </div>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  data-testid="toggle-clerk-upi-qr-btn"
                  onClick={() => setShowUpiQr((prev) => !prev)}
                  className="text-[11px] font-semibold text-[var(--brand)] hover:underline inline-flex items-center gap-1 cursor-pointer"
                >
                  <QrCode className="w-3.5 h-3.5" />
                  {showUpiQr ? 'Hide Counter UPI QR' : 'Show UPI QR'}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setAmountRupees(
                      (Number(BigInt(activeBuyer.unsettled_payables_paise)) / 100).toFixed(2)
                    )
                  }
                  className="text-[11px] font-semibold text-[var(--brand)] hover:underline cursor-pointer"
                >
                  Fill full due ({formatInrFromPaise(activeBuyer.unsettled_payables_paise)})
                </button>
              </div>
            </div>

            {showUpiQr && (() => {
              const numericRupees = Number(amountRupees);
              const qrAmountPaise =
                Number.isFinite(numericRupees) && numericRupees > 0
                  ? BigInt(Math.round(numericRupees * 100))
                  : BigInt(activeBuyer.unsettled_payables_paise);
              const vpa = deriveHarbourEscrowVpa(data.tenant?.slug);
              const upiUri = buildUpiPaymentUri({
                payeeVpa: vpa,
                payeeName: `${data.tenant?.name_en ?? 'Harbour'} Escrow`,
                amountPaise: qrAmountPaise,
                transactionRef: referenceNo.trim() || `HMS-P${activeBuyer.paddle_no}`,
                transactionNote: `Harbour settlement #${activeBuyer.paddle_no}`,
              });
              return (
                <div
                  data-testid="clerk-counter-upi-qr"
                  className="p-3 rounded-[var(--radius-control)] bg-[var(--bg-surface)] border border-[var(--border-hair)] flex flex-col sm:flex-row items-center gap-3.5"
                >
                  <QrCodeSvg value={upiUri} size={108} title={`Counter UPI QR #${activeBuyer.paddle_no}`} />
                  <div className="min-w-0 flex-1 text-xs flex flex-col gap-1">
                    <div className="font-bold text-[var(--text-primary)]">
                      Counter UPI QR · {formatInrFromPaise(qrAmountPaise)}
                    </div>
                    <div className="text-[var(--text-secondary)] font-mono-code truncate">
                      VPA: {vpa}
                    </div>
                    <div className="text-[var(--text-muted)]">
                      Let buyer scan from GPay / PhonePe, then paste the UTR reference below to post immediately.
                    </div>
                  </div>
                </div>
              );
            })()}

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
              <Input
                label="Amount Received (₹)"
                type="number"
                step="0.01"
                mono
                value={amountRupees}
                onChange={(e) => setAmountRupees(e.target.value)}
                placeholder="e.g. 25000.00"
              />
              <Select
                label="Channel"
                value={paymentChannel}
                onChange={(e) => setPaymentChannel(e.target.value as PaymentChannel)}
                options={[
                  { value: 'UPI_ESCROW', label: 'UPI Escrow' },
                  { value: 'NEFT', label: 'NEFT' },
                  { value: 'RTGS', label: 'RTGS' },
                  { value: 'IMPS', label: 'IMPS' },
                  { value: 'NODAL_TRANSFER', label: 'Nodal Bank Transfer' },
                ]}
              />
              <Input
                label="Bank / UPI Reference"
                mono
                value={referenceNo}
                onChange={(e) => setReferenceNo(e.target.value)}
                placeholder="UTR or UPI Ref"
              />
            </div>

            <div className="flex justify-end">
              <Button
                type="submit"
                variant="primary"
                size="sm"
                loading={submitting}
                data-testid="submit-buyer-receipt-btn"
                icon={<Wallet className="w-3.5 h-3.5" />}
              >
                Post Receipt to Ledger
              </Button>
            </div>
          </form>
        )}
      </div>
    </Card>
  );
};
