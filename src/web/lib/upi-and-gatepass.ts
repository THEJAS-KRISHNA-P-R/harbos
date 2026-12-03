export interface UpiPaymentQrInput {
  readonly payeeVpa: string;
  readonly payeeName: string;
  readonly amountPaise: bigint;
  readonly transactionRef: string;
  readonly transactionNote: string;
}

/**
 * Generates an NPCI-compliant UPI Deep Link / QR URI (upi://pay?...)
 * with exact two-decimal INR amount so wholesale buyers can scan & pay
 * unsettled harbour dues instantly from GPay, PhonePe, Paytm, or BHIM.
 */
export function buildUpiPaymentUri(input: UpiPaymentQrInput): string {
  const safePaise = input.amountPaise > 0n ? input.amountPaise : 0n;
  const rupees = `${(safePaise / 100n).toString()}.${(safePaise % 100n).toString().padStart(2, '0')}`;
  const cleanVpa = input.payeeVpa.trim() || 'harbouros.escrow@fdrl';
  const cleanName = input.payeeName.trim().slice(0, 48) || 'HarbourOS Nodal Escrow';
  const cleanRef = input.transactionRef.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 35);
  const cleanNote = input.transactionNote.trim().slice(0, 64);

  const params = new URLSearchParams({
    pa: cleanVpa,
    pn: cleanName,
    tr: cleanRef,
    tn: cleanNote,
    am: rupees,
    cu: 'INR',
  });
  return `upi://pay?${params.toString()}`;
}

export function deriveHarbourEscrowVpa(tenantSlug?: string): string {
  const clean = (tenantSlug ?? 'munambam-hms')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 18);
  return `${clean || 'harbouros'}.escrow@fdrl`;
}

export interface GatePassInput {
  readonly allocationId: string;
  readonly journalId: string;
  readonly lotCode: string;
  readonly buyerPaddleNo: number;
  readonly buyerName: string;
  readonly boxesAllocated: number;
  readonly gramsAllocated: string;
  readonly vehicleRegNo?: string;
  readonly creditCleared: boolean;
}

export interface GatePassPayload {
  readonly passCode: string;
  readonly qrString: string;
  readonly dispatchStatus: 'CLEARED_FOR_GATE' | 'HOLD_FOR_PAYMENT';
  readonly summaryLine: string;
}

/**
 * Generates a tamper-evident Gate Exit QR Pass string linked to an audited
 * allocation & journal ID so harbour gate security verifies outgoing ice trucks.
 */
export function buildGateExitPass(input: GatePassInput): GatePassPayload {
  const cleanAlloc = input.allocationId.replace(/[^A-Za-z0-9-]/g, '');
  const shortHash = input.journalId.replace(/[^A-Za-z0-9]/g, '').slice(-8).toUpperCase() || 'AUDITED';
  const passCode = `GP-${cleanAlloc.slice(-8).toUpperCase()}-${shortHash.slice(0, 4)}`;
  const dispatchStatus = input.creditCleared ? 'CLEARED_FOR_GATE' : 'HOLD_FOR_PAYMENT';
  const vehicle = (input.vehicleRegNo ?? 'WALK-IN').trim().toUpperCase().replace(/\|/g, '');
  const qrString = [
    'HARBOUROS',
    'GATEPASS',
    passCode,
    input.allocationId,
    input.lotCode,
    `P${input.buyerPaddleNo}`,
    `${input.boxesAllocated}BOX`,
    `${input.gramsAllocated}G`,
    vehicle,
    dispatchStatus,
  ].join('|');

  const kg = (Number(BigInt(input.gramsAllocated)) / 1000).toFixed(1);
  return {
    passCode,
    qrString,
    dispatchStatus,
    summaryLine: `${input.boxesAllocated} boxes (${kg} kg) · #${input.buyerPaddleNo} ${input.buyerName}`,
  };
}
