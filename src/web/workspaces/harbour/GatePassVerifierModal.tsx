import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  KeyRound,
  QrCode,
  ShieldAlert,
  ShieldCheck,
  Truck,
} from 'lucide-react';
import { Badge, Button, Modal } from '@web/ui/index.tsx';
import { BarcodeScannerModal } from '@web/shared/BarcodeScannerModal.tsx';
import {
  apiRequest,
  formatInrFromPaise,
  formatKgFromGrams,
  type BootstrapData,
} from '@web/lib/api.ts';
import { buildGateExitPass } from '@web/lib/upi-and-gatepass.ts';
import { verifyGateExitPassQr } from '@web/lib/gate-pass-verifier.ts';

interface ServerLotQrVerificationResponse {
  readonly verdict:
    | 'CLEARED_FOR_GATE_EXIT'
    | 'HOLD_PENDING_INSPECTION'
    | 'HOLD_UNSOLD'
    | 'REJECTED_QUALITY'
    | 'SIGNATURE_INVALID'
    | 'NOT_FOUND';
  readonly clearedForExit: boolean;
  readonly cryptographicSignatureValid: boolean;
  readonly reason: string;
  readonly lot?: {
    readonly lotId: string;
    readonly lotCode: string;
    readonly status: string;
    readonly inspectionGrade: string | null;
    readonly totalBoxes: number;
    readonly availableBoxes: number;
    readonly netGrams: string;
  };
  readonly allocations: ReadonlyArray<{
    readonly allocationId: string;
    readonly buyerName: string;
    readonly paddleNo: number;
    readonly boxesAllocated: number;
    readonly hammerPaise: string;
  }>;
}

export const GatePassVerifierModal: React.FC<{
  readonly open: boolean;
  readonly onClose: () => void;
  readonly data: BootstrapData;
  readonly token?: string;
}> = ({ open, onClose, data, token }) => {
  const [qrInput, setQrInput] = useState('');
  const [scannerOpen, setScannerOpen] = useState(false);
  const [verifyingServer, setVerifyingServer] = useState(false);
  const [serverResult, setServerResult] = useState<ServerLotQrVerificationResponse | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);

  const recentQuickPasses = useMemo(() => {
    const lotById = new Map(data.lots.map((l) => [l.lot_id, l]));
    const buyerById = new Map(data.buyers.map((b) => [b.buyer_id, b]));
    return data.allocations.slice(0, 4).map((alloc) => {
      const lot = lotById.get(alloc.lot_id);
      const buyer = buyerById.get(alloc.buyer_id);
      const availableCredit = buyer
        ? BigInt(buyer.escrow_balance_paise) +
          BigInt(buyer.approved_credit_paise) -
          BigInt(buyer.unsettled_payables_paise) -
          BigInt(buyer.active_holds_paise)
        : 0n;
      const pass = buildGateExitPass({
        allocationId: alloc.allocation_id,
        journalId: alloc.journal_id,
        lotCode: lot?.lot_code ?? alloc.lot_id,
        buyerPaddleNo: buyer?.paddle_no ?? 0,
        buyerName: buyer?.buyer_name ?? 'Buyer',
        boxesAllocated: alloc.boxes_allocated,
        gramsAllocated: alloc.grams_allocated,
        vehicleRegNo: `KL-07-CD-${String(1040 + (buyer?.paddle_no ?? 1))}`,
        creditCleared: availableCredit >= 0n,
      });
      return {
        allocationId: alloc.allocation_id,
        lotCode: lot?.lot_code ?? alloc.lot_id,
        buyerName: buyer?.buyer_name ?? 'Buyer',
        paddleNo: buyer?.paddle_no ?? 0,
        boxes: alloc.boxes_allocated,
        pass,
      };
    });
  }, [data.allocations, data.buyers, data.lots]);

  const signedLotTags = useMemo(
    () =>
      data.lots.slice(0, 2).map((lot) => ({
        lotId: lot.lot_id,
        lotCode: lot.lot_code,
        status: lot.status,
        rawQrPayload: `${lot.lot_id}|${lot.vessel_id}|${lot.net_grams}|${lot.qr_signature}`,
      })),
    [data.lots]
  );

  const verification = useMemo(() => {
    if (!qrInput.trim() || !qrInput.trim().startsWith('HARBOUROS|GATEPASS|')) return null;
    return verifyGateExitPassQr(qrInput, {
      allocations: data.allocations,
      lots: data.lots,
      buyers: data.buyers,
      species: data.species,
    });
  }, [qrInput, data.allocations, data.lots, data.buyers, data.species]);

  const runServerCryptographicVerify = async (rawPayload: string): Promise<void> => {
    const trimmed = rawPayload.trim();
    if (!trimmed || !token) return;
    setVerifyingServer(true);
    setServerError(null);
    try {
      let body: Record<string, string>;
      if (trimmed.startsWith('HARBOUROS|GATEPASS|')) {
        const parts = trimmed.split('|');
        const lotCode = parts[4] ?? '';
        const matchedLot = data.lots.find((l) => l.lot_code === lotCode);
        if (!matchedLot) {
          setServerResult(null);
          setServerError(`No lot matching ${lotCode} found for server HMAC check.`);
          return;
        }
        body = { lotCode: matchedLot.lot_code, qrSignature: matchedLot.qr_signature };
      } else {
        body = { rawQrPayload: trimmed };
      }

      const res = await apiRequest<ServerLotQrVerificationResponse>('/api/v1/lots/verify-qr', {
        method: 'POST',
        token,
        body,
      });
      setServerResult(res);
    } catch (err: unknown) {
      setServerResult(null);
      setServerError(err instanceof Error ? err.message : 'Server cryptographic verification failed.');
    } finally {
      setVerifyingServer(false);
    }
  };

  const handleLoadTamperedSample = () => {
    setServerResult(null);
    setServerError(null);
    const first = recentQuickPasses[0];
    if (!first) {
      setQrInput('HARBOUROS|GATEPASS|GP-FAKE-0000|ALLOC-UNKNOWN|LOT-999|P99|99BOX|99000G|KL-07-XX-0000|CLEARED_FOR_GATE');
      return;
    }
    const parts = first.pass.qrString.split('|');
    parts[6] = `${first.boxes + 5}BOX`;
    setQrInput(parts.join('|'));
  };

  return (
    <>
      <Modal
        open={open}
        onClose={onClose}
        title="Harbour Gate Exit & Cryptographic QR Verifier"
        description="Verify outgoing truck gate passes and dockside HMAC-SHA256 signed lot tags against the live PostgreSQL ledger."
        footer={
          <>
            <Button
              variant="outline"
              onClick={() => {
                setQrInput('');
                setServerResult(null);
                setServerError(null);
              }}
              disabled={!qrInput && !serverResult}
            >
              Clear Input
            </Button>
            {token && (
              <Button
                variant="secondary"
                loading={verifyingServer}
                disabled={!qrInput.trim()}
                icon={<KeyRound className="w-3.5 h-3.5" />}
                onClick={() => void runServerCryptographicVerify(qrInput)}
                data-testid="gate-verifier-server-btn"
              >
                Verify Server HMAC
              </Button>
            )}
            <Button variant="primary" onClick={onClose}>
              Done
            </Button>
          </>
        }
      >
        <div data-testid="gate-verifier-modal" className="flex flex-col gap-4">
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="gate-verifier-qr-input"
                className="text-xs font-semibold text-[var(--text-secondary)]"
              >
                Gate Exit QR or Signed Lot Tag Payload
              </label>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                icon={<Camera className="w-3.5 h-3.5" />}
                onClick={() => setScannerOpen(true)}
              >
                Scan QR Camera
              </Button>
            </div>
            <textarea
              id="gate-verifier-qr-input"
              data-testid="gate-verifier-input"
              rows={3}
              value={qrInput}
              onChange={(e) => {
                setQrInput(e.target.value);
                setServerResult(null);
                setServerError(null);
              }}
              placeholder="Paste HARBOUROS|GATEPASS|... or signed lot tag LOT_ID|VESSEL_ID|NET_GRAMS|HMAC_HEX"
              className="w-full rounded-[var(--radius-control)] border border-[var(--border-hair)] bg-[var(--bg-surface)] px-3 py-2 text-xs font-mono-code text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--brand)]"
            />
          </div>

          {signedLotTags.length > 0 && token && (
            <div className="flex flex-col gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                Cryptographic Dockside Lot Tags (Server HMAC-SHA256 Check)
              </span>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {signedLotTags.map((tag, idx) => (
                  <button
                    key={tag.lotId}
                    type="button"
                    data-testid={`gate-signed-lot-${idx}`}
                    onClick={() => {
                      setQrInput(tag.rawQrPayload);
                      void runServerCryptographicVerify(tag.rawQrPayload);
                    }}
                    className="flex items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--border-hair)] bg-[var(--bg-sunken)]/60 px-3 py-2 text-left hover:border-[var(--brand)] transition-colors cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-bold font-mono-code text-[var(--text-primary)] truncate">
                        {tag.lotCode}
                      </div>
                      <div className="text-[11px] text-[var(--text-muted)] truncate">
                        HMAC Signed · {tag.status}
                      </div>
                    </div>
                    <KeyRound className="w-4 h-4 text-[var(--brand)] shrink-0" />
                  </button>
                ))}
              </div>
            </div>
          )}

          {recentQuickPasses.length > 0 && (
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Live Outgoing Dispatch Passes (1-Tap Test)
                </span>
                <button
                  type="button"
                  data-testid="gate-verifier-tampered-btn"
                  onClick={handleLoadTamperedSample}
                  className="text-[11px] font-semibold text-[var(--danger-fg)] hover:underline cursor-pointer"
                >
                  Test Tampered Pass
                </button>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {recentQuickPasses.map((item, idx) => (
                  <button
                    key={item.allocationId}
                    type="button"
                    data-testid={`gate-quick-pass-${idx}`}
                    onClick={() => {
                      setServerResult(null);
                      setServerError(null);
                      setQrInput(item.pass.qrString);
                    }}
                    className="flex items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--border-hair)] bg-[var(--bg-sunken)]/60 px-3 py-2 text-left hover:border-[var(--brand)] transition-colors cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-bold font-mono-code text-[var(--text-primary)] truncate">
                        {item.lotCode} · #{item.paddleNo}
                      </div>
                      <div className="text-[11px] text-[var(--text-muted)] truncate">
                        {item.buyerName} · {item.boxes} boxes
                      </div>
                    </div>
                    <QrCode className="w-4 h-4 text-[var(--brand)] shrink-0" />
                  </button>
                ))}
              </div>
            </div>
          )}

          {serverError && (
            <div className="rounded-[var(--radius-control)] border border-[var(--danger)] bg-[var(--danger-bg)] px-3 py-2 text-xs text-[var(--danger-fg)]">
              {serverError}
            </div>
          )}

          {serverResult && (
            <div
              data-testid="gate-verifier-server-verdict"
              data-verdict={serverResult.verdict}
              className={`rounded-[var(--radius-panel)] border p-4 flex flex-col gap-2.5 ${
                serverResult.clearedForExit
                  ? 'bg-[var(--brand-soft)]/50 border-[var(--brand)]'
                  : serverResult.cryptographicSignatureValid
                    ? 'bg-[var(--warn-bg)] border-[var(--warn)]'
                    : 'bg-[var(--danger-bg)] border-[var(--danger)]'
              }`}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-sm font-bold text-[var(--text-primary)]">
                    Server Cryptographic Verification ({serverResult.cryptographicSignatureValid ? 'HMAC VALID' : 'SIGNATURE INVALID'})
                  </div>
                  <p className="text-xs text-[var(--text-secondary)] mt-0.5 leading-relaxed">
                    {serverResult.reason}
                  </p>
                </div>
                <Badge
                  tone={
                    serverResult.clearedForExit
                      ? 'ok'
                      : serverResult.cryptographicSignatureValid
                        ? 'warn'
                        : 'danger'
                  }
                  label={serverResult.verdict}
                />
              </div>
              {serverResult.lot && (
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 pt-2 border-t border-[var(--border-hair)] text-xs">
                  <div>
                    <span className="text-[var(--text-muted)] block">Lot Code</span>
                    <span className="font-mono-code font-bold text-[var(--text-primary)]">
                      {serverResult.lot.lotCode}
                    </span>
                  </div>
                  <div>
                    <span className="text-[var(--text-muted)] block">§21 Grade</span>
                    <span className="font-semibold text-[var(--text-primary)]">
                      {serverResult.lot.inspectionGrade ?? 'PENDING'}
                    </span>
                  </div>
                  <div>
                    <span className="text-[var(--text-muted)] block">Settled Sales</span>
                    <span className="font-semibold text-[var(--text-primary)]">
                      {serverResult.allocations.length} allocation(s)
                    </span>
                  </div>
                </div>
              )}
            </div>
          )}

          {verification ? (
            <div
              data-testid="gate-verifier-verdict"
              data-verdict={verification.verdict}
              className={`rounded-[var(--radius-panel)] border p-4 flex flex-col gap-3 ${
                verification.verdict === 'ALLOW_EXIT'
                  ? 'bg-[var(--brand-soft)]/50 border-[var(--brand)]'
                  : verification.verdict === 'HOLD_PAYMENT'
                    ? 'bg-[var(--warn-bg)] border-[var(--warn)]'
                    : 'bg-[var(--danger-bg)] border-[var(--danger)]'
              }`}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-start gap-2.5 min-w-0">
                  {verification.verdict === 'ALLOW_EXIT' ? (
                    <CheckCircle2 className="w-5 h-5 text-[var(--brand)] shrink-0 mt-0.5" />
                  ) : verification.verdict === 'HOLD_PAYMENT' ? (
                    <AlertTriangle className="w-5 h-5 text-[var(--warn-fg)] shrink-0 mt-0.5" />
                  ) : (
                    <ShieldAlert className="w-5 h-5 text-[var(--danger-fg)] shrink-0 mt-0.5" />
                  )}
                  <div className="min-w-0">
                    <div className="text-sm font-bold text-[var(--text-primary)]">
                      {verification.headline}
                    </div>
                    <p className="text-xs text-[var(--text-secondary)] mt-0.5 leading-relaxed">
                      {verification.reason}
                    </p>
                  </div>
                </div>
                <Badge
                  tone={
                    verification.verdict === 'ALLOW_EXIT'
                      ? 'ok'
                      : verification.verdict === 'HOLD_PAYMENT'
                        ? 'warn'
                        : 'danger'
                  }
                  label={verification.verdict}
                />
              </div>

              {verification.parsed && (
                <dl className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-2 border-t border-[var(--border-hair)] pt-3 text-xs">
                  <div>
                    <dt className="text-[var(--text-muted)]">Pass Code</dt>
                    <dd className="font-mono-code font-bold text-[var(--text-primary)]">
                      {verification.parsed.passCode}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[var(--text-muted)]">Lot &amp; Species</dt>
                    <dd className="font-semibold text-[var(--text-primary)] truncate">
                      {verification.parsed.lotCode}
                      {verification.matchedSpeciesName ? ` · ${verification.matchedSpeciesName}` : ''}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[var(--text-muted)]">Truck Reg</dt>
                    <dd className="font-mono-code font-semibold text-[var(--text-primary)] inline-flex items-center gap-1">
                      <Truck className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                      {verification.parsed.vehicleRegNo}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[var(--text-muted)]">Buyer</dt>
                    <dd className="font-semibold text-[var(--text-primary)] truncate">
                      #{verification.parsed.paddleNo}{' '}
                      {verification.matchedBuyerName ?? 'Unmatched'}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[var(--text-muted)]">Cleared Volume</dt>
                    <dd className="font-bold tabular-nums text-[var(--text-primary)]">
                      {verification.parsed.boxes} boxes (
                      {/^\d+$/.test(verification.parsed.grams)
                        ? formatKgFromGrams(verification.parsed.grams)
                        : verification.parsed.grams}
                      )
                    </dd>
                  </div>
                  {verification.availableCreditPaise !== undefined && (
                    <div>
                      <dt className="text-[var(--text-muted)]">Available Credit</dt>
                      <dd className="font-bold tabular-nums text-[var(--text-primary)]">
                        {formatInrFromPaise(verification.availableCreditPaise)}
                      </dd>
                    </div>
                  )}
                </dl>
              )}
            </div>
          ) : !serverResult ? (
            <div className="rounded-[var(--radius-panel)] border border-dashed border-[var(--border-hair)] bg-[var(--bg-sunken)]/50 p-5 text-center flex flex-col items-center gap-1.5">
              <ShieldCheck className="w-6 h-6 text-[var(--text-muted)]" />
              <div className="text-xs font-semibold text-[var(--text-secondary)]">
                Ready for Gate Inspection
              </div>
              <p className="text-[11px] text-[var(--text-muted)] max-w-sm">
                Scan a buyer’s Gate Exit QR pass or pick a signed lot tag above to verify HMAC signatures, §21 inspection status, and payment clearance on the backend.
              </p>
            </div>
          ) : null}
        </div>
      </Modal>

      <BarcodeScannerModal
        isOpen={scannerOpen}
        onClose={() => setScannerOpen(false)}
        onScanSuccess={(scanned) => {
          setQrInput(scanned);
          setScannerOpen(false);
          if (!scanned.trim().startsWith('HARBOUROS|GATEPASS|') && token) {
            void runServerCryptographicVerify(scanned);
          }
        }}
        title="Scan Outgoing Truck Gate Pass or Lot Tag QR"
        placeholder="HARBOUROS|GATEPASS|... or LOT|VESSEL|GRAMS|HMAC"
      />
    </>
  );
};
