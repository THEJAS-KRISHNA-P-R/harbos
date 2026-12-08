import React, { useMemo, useState } from 'react';
import { QrCode, Copy, Check, Truck, ShieldCheck, AlertTriangle, Printer, ExternalLink } from 'lucide-react';
import { Badge, Button, Card, Input, Modal } from '@web/ui/index.tsx';
import { QrCodeSvg } from '@web/shared/QrCodeSvg.tsx';
import {
  formatInrFromPaise,
  formatKgFromGrams,
  type AllocationRow,
  type BuyerRow,
  type LotRow,
  type SpeciesRow,
} from '@web/lib/api.ts';
import {
  buildGateExitPass,
  buildUpiPaymentUri,
  deriveHarbourEscrowVpa,
} from '@web/lib/upi-and-gatepass.ts';

export const BuyerUpiPayCard: React.FC<{
  readonly harbourName: string;
  readonly tenantSlug?: string | undefined;
  readonly buyer: BuyerRow;
  readonly payablesPaise: bigint;
}> = ({ harbourName, tenantSlug, buyer, payablesPaise }) => {
  const [copied, setCopied] = useState(false);
  const vpa = useMemo(() => deriveHarbourEscrowVpa(tenantSlug), [tenantSlug]);
  const txRef = `HMS-P${buyer.paddle_no}-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`;
  const upiUri = useMemo(
    () =>
      buildUpiPaymentUri({
        payeeVpa: vpa,
        payeeName: `${harbourName} Escrow`,
        amountPaise: payablesPaise,
        transactionRef: txRef,
        transactionNote: `Harbour dues Paddle #${buyer.paddle_no} ${buyer.buyer_name}`,
      }),
    [vpa, harbourName, payablesPaise, txRef, buyer.paddle_no, buyer.buyer_name]
  );

  const handleCopy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(upiUri);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      setCopied(false);
    }
  };

  if (payablesPaise <= 0n) {
    return (
      <Card
        title="Instant UPI Escrow Settlement"
        subtitle="Scan & settle unsettled harbour dues directly to the nodal escrow VPA"
      >
        <div
          data-testid="buyer-upi-settled-banner"
          className="flex items-center justify-between gap-3 rounded-[var(--radius-control)] bg-[var(--bg-sunken)]/70 border border-[var(--border-hair)] px-4 py-3 text-sm"
        >
          <span className="inline-flex items-center gap-2 font-semibold text-[var(--text-primary)]">
            <ShieldCheck className="w-4 h-4 text-[var(--brand)] shrink-0" />
            All harbour dues are settled (₹0.00 due)
          </span>
          <span className="text-xs font-mono-code text-[var(--text-muted)]">{vpa}</span>
        </div>
      </Card>
    );
  }

  return (
    <Card
      title="Instant UPI Escrow Settlement"
      subtitle="Scan with GPay, PhonePe, Paytm, or BHIM to clear unsettled dues and unlock credit immediately"
    >
      <div
        data-testid="buyer-upi-qr-card"
        className="flex flex-col sm:flex-row items-center sm:items-start gap-5"
      >
        <div className="p-3 rounded-[var(--radius-panel)] bg-[var(--bg-surface)] border border-[var(--border-hair)] shrink-0 flex flex-col items-center gap-1.5">
          <QrCodeSvg value={upiUri} size={136} title={`UPI Pay QR for ${buyer.buyer_name}`} />
          <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            NPCI UPI QR
          </span>
        </div>

        <div className="flex-1 min-w-0 flex flex-col gap-3 w-full">
          <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--border-hair)] pb-2.5">
            <div>
              <div className="text-xs font-semibold text-[var(--text-secondary)]">
                Exact Amount Pre-filled
              </div>
              <div
                data-testid="buyer-upi-amount"
                className="text-lg font-bold tabular-nums text-[var(--text-primary)]"
              >
                {formatInrFromPaise(payablesPaise)}
              </div>
            </div>
            <div className="text-right text-xs text-[var(--text-muted)]">
              <div>Payee VPA</div>
              <div className="font-semibold font-mono-code text-[var(--text-primary)]">{vpa}</div>
            </div>
          </div>

          <div className="text-xs text-[var(--text-secondary)] flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>Paddle #{buyer.paddle_no}</span>
            <span>·</span>
            <span>Ref {txRef}</span>
            <span>·</span>
            <span>Nodal Bank Escrow</span>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <a
              href={upiUri}
              data-testid="buyer-upi-deeplink"
              className="h-8 px-3.5 rounded-[var(--radius-control)] bg-[var(--brand)] text-[var(--brand-fg)] border border-[var(--brand-hover)] shadow-[var(--shadow-btn-primary)] hover:bg-[var(--brand-hover)] inline-flex items-center gap-1.5 text-xs font-semibold transition-all active:translate-y-[0.5px]"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              Pay via UPI App
            </a>
            <Button
              variant="outline"
              size="sm"
              icon={copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              onClick={() => void handleCopy()}
            >
              {copied ? 'UPI Link Copied' : 'Copy UPI Link'}
            </Button>
          </div>
        </div>
      </div>
    </Card>
  );
};

export const GateExitPassModal: React.FC<{
  readonly open: boolean;
  readonly onClose: () => void;
  readonly allocation: AllocationRow | null;
  readonly lot?: LotRow | undefined;
  readonly species?: SpeciesRow | undefined;
  readonly buyer?: BuyerRow | undefined;
  readonly harbourName: string;
  readonly creditCleared: boolean;
}> = ({ open, onClose, allocation, lot, species, buyer, harbourName, creditCleared }) => {
  const [vehicleRegNo, setVehicleRegNo] = useState('KL-07-CQ-4821');

  const gatePass = useMemo(() => {
    if (!allocation || !buyer) return null;
    return buildGateExitPass({
      allocationId: allocation.allocation_id,
      journalId: allocation.journal_id,
      lotCode: lot?.lot_code ?? allocation.lot_id,
      buyerPaddleNo: buyer.paddle_no,
      buyerName: buyer.buyer_name,
      boxesAllocated: allocation.boxes_allocated,
      gramsAllocated: allocation.grams_allocated,
      vehicleRegNo,
      creditCleared,
    });
  }, [allocation, lot, buyer, vehicleRegNo, creditCleared]);

  return (
    <Modal
      open={open && Boolean(gatePass)}
      onClose={onClose}
      title="Harbour Gate Exit QR Pass"
      description="Security gate pass for insulated fish truck dispatch verification"
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
          <Button
            variant="primary"
            icon={<Printer className="w-4 h-4" />}
            onClick={() => window.print()}
          >
            Print Gate Pass
          </Button>
        </>
      }
    >
      {gatePass && allocation && buyer && (
        <div data-testid="gate-exit-pass-modal-body" className="flex flex-col gap-4">
          <div className="print:hidden">
            <Input
              label="Insulated Truck / Carrier Registration No."
              mono
              value={vehicleRegNo}
              onChange={(e) => setVehicleRegNo(e.target.value)}
              placeholder="e.g. KL-07-CQ-4821"
            />
          </div>

          <div className="rounded-[var(--radius-panel)] border border-[var(--border-hair)] bg-[var(--bg-surface)] p-4 flex flex-col gap-3">
            <div className="flex items-start justify-between gap-3 border-b border-[var(--border-hair)] pb-3">
              <div>
                <div className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  {harbourName} · Gate Dispatch Pass
                </div>
                <div
                  data-testid="gate-pass-code"
                  className="text-lg font-bold font-mono-code text-[var(--text-primary)] mt-0.5"
                >
                  {gatePass.passCode}
                </div>
              </div>
              <Badge
                tone={gatePass.dispatchStatus === 'CLEARED_FOR_GATE' ? 'ok' : 'warn'}
                label={
                  gatePass.dispatchStatus === 'CLEARED_FOR_GATE'
                    ? 'Cleared for Gate'
                    : 'Hold for Payment'
                }
              />
            </div>

            <div className="flex flex-col sm:flex-row items-center gap-4">
              <div className="p-2.5 rounded-[var(--radius-control)] border border-[var(--border-hair)] bg-[var(--bg-surface)] shrink-0">
                <QrCodeSvg value={gatePass.qrString} size={136} title={`Gate Pass ${gatePass.passCode}`} />
              </div>

              <dl className="flex-1 w-full grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
                <div>
                  <dt className="text-[var(--text-muted)]">Buyer Paddle</dt>
                  <dd className="font-semibold text-[var(--text-primary)]">
                    #{buyer.paddle_no} {buyer.buyer_name}
                  </dd>
                </div>
                <div>
                  <dt className="text-[var(--text-muted)]">Vehicle</dt>
                  <dd className="font-semibold font-mono-code text-[var(--text-primary)] inline-flex items-center gap-1">
                    <Truck className="w-3.5 h-3.5 text-[var(--brand)]" />
                    {vehicleRegNo.trim().toUpperCase() || 'WALK-IN'}
                  </dd>
                </div>
                <div>
                  <dt className="text-[var(--text-muted)]">Species &amp; Lot</dt>
                  <dd className="font-semibold text-[var(--text-primary)]">
                    {species?.name_en ?? 'Catch'} · {lot?.lot_code ?? allocation.lot_id}
                  </dd>
                </div>
                <div>
                  <dt className="text-[var(--text-muted)]">Dispatch Volume</dt>
                  <dd className="font-semibold tabular-nums text-[var(--text-primary)]">
                    {allocation.boxes_allocated} boxes ({formatKgFromGrams(allocation.grams_allocated)})
                  </dd>
                </div>
                <div>
                  <dt className="text-[var(--text-muted)]">Sale Reference</dt>
                  <dd className="font-mono-code text-[var(--text-secondary)]">
                    {allocation.allocation_id}
                  </dd>
                </div>
                <div>
                  <dt className="text-[var(--text-muted)]">Invoice Value</dt>
                  <dd className="font-bold tabular-nums text-[var(--text-primary)]">
                    {formatInrFromPaise(allocation.buyer_payable_paise)}
                  </dd>
                </div>
              </dl>
            </div>

            {gatePass.dispatchStatus === 'HOLD_FOR_PAYMENT' ? (
              <div className="flex items-center gap-2 text-xs font-semibold text-[var(--warning)] bg-[var(--warning-bg)] rounded-[var(--radius-control)] px-3 py-2">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>Clear remaining credit deficit via UPI Escrow before truck exit.</span>
              </div>
            ) : (
              <div className="flex items-center gap-2 text-xs font-medium text-[var(--text-secondary)] bg-[var(--bg-sunken)] rounded-[var(--radius-control)] px-3 py-2">
                <QrCode className="w-4 h-4 text-[var(--brand)] shrink-0" />
                <span className="truncate font-mono-code">{gatePass.qrString}</span>
              </div>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
};
