import type { AllocationRow, BuyerRow, LotRow, SpeciesRow } from '@web/lib/api.ts';

export interface GatePassVerificationResult {
  readonly verdict: 'ALLOW_EXIT' | 'HOLD_PAYMENT' | 'REJECT_INVALID';
  readonly headline: string;
  readonly reason: string;
  readonly parsed?: {
    readonly passCode: string;
    readonly allocationId: string;
    readonly lotCode: string;
    readonly paddleNo: number;
    readonly boxes: number;
    readonly grams: string;
    readonly vehicleRegNo: string;
    readonly qrStatus: string;
  };
  readonly matchedBuyerName?: string;
  readonly matchedSpeciesName?: string;
  readonly availableCreditPaise?: bigint;
  readonly unsettledPayablesPaise?: bigint;
}

/**
 * Verifies a scanned or pasted HarbourOS Gate Exit QR Pass string
 * (`HARBOUROS|GATEPASS|<passCode>|<allocationId>|<lotCode>|P<paddle>|<boxes>BOX|<grams>G|<vehicle>|<status>`)
 * against the live harbour allocations, lots, and buyer credit ledger.
 */
export function verifyGateExitPassQr(
  rawQr: string,
  context: {
    readonly allocations: ReadonlyArray<AllocationRow>;
    readonly lots: ReadonlyArray<LotRow>;
    readonly buyers: ReadonlyArray<BuyerRow>;
    readonly species: ReadonlyArray<SpeciesRow>;
  }
): GatePassVerificationResult {
  const trimmed = rawQr.trim();
  const parts = trimmed.split('|');

  if (parts.length < 10 || parts[0] !== 'HARBOUROS' || parts[1] !== 'GATEPASS') {
    return {
      verdict: 'REJECT_INVALID',
      headline: 'Invalid Gate Pass Format',
      reason: 'QR payload does not match signed HARBOUROS|GATEPASS structure.',
    };
  }

  const passCode = parts[2] ?? '';
  const allocationId = parts[3] ?? '';
  const lotCode = parts[4] ?? '';
  const paddleRaw = parts[5] ?? '';
  const boxesRaw = parts[6] ?? '';
  const gramsRaw = parts[7] ?? '';
  const vehicleRegNo = parts[8] ?? 'WALK-IN';
  const qrStatus = parts[9] ?? '';

  const paddleNo = Number(paddleRaw.replace(/^P/i, ''));
  const boxes = Number(boxesRaw.replace(/BOX$/i, ''));
  const grams = gramsRaw.replace(/G$/i, '');

  const parsed = {
    passCode,
    allocationId,
    lotCode,
    paddleNo,
    boxes,
    grams,
    vehicleRegNo,
    qrStatus,
  };

  const alloc = context.allocations.find((a) => a.allocation_id === allocationId);
  if (!alloc) {
    return {
      verdict: 'REJECT_INVALID',
      headline: 'Unknown Sale Allocation',
      reason: `No audited sale allocation "${allocationId}" exists in this harbour ledger.`,
      parsed,
    };
  }

  const lot = context.lots.find((l) => l.lot_id === alloc.lot_id);
  const buyer = context.buyers.find((b) => b.buyer_id === alloc.buyer_id);
  const sp = context.species.find((s) => s.species_id === lot?.species_id);

  if (lot && lot.lot_code !== lotCode) {
    return {
      verdict: 'REJECT_INVALID',
      headline: 'Tampered Lot Code Mismatch',
      reason: `Gate pass claims ${lotCode}, but audited ledger records ${lot.lot_code}.`,
      parsed,
      ...(buyer ? { matchedBuyerName: buyer.buyer_name } : {}),
    };
  }

  if (
    Number(alloc.boxes_allocated) !== boxes ||
    String(alloc.grams_allocated).trim() !== String(grams).trim()
  ) {
    return {
      verdict: 'REJECT_INVALID',
      headline: 'Tampered Dispatch Volume',
      reason: `Pass claims ${boxes} boxes (${grams} g), but ledger records ${alloc.boxes_allocated} boxes (${alloc.grams_allocated} g).`,
      parsed,
      ...(buyer ? { matchedBuyerName: buyer.buyer_name } : {}),
    };
  }

  if (buyer && Number(buyer.paddle_no) !== paddleNo) {
    return {
      verdict: 'REJECT_INVALID',
      headline: 'Buyer Paddle Mismatch',
      reason: `Pass claims Paddle #${paddleNo}, but allocation belongs to Paddle #${buyer.paddle_no} (${buyer.buyer_name}).`,
      parsed,
      matchedBuyerName: buyer.buyer_name,
    };
  }

  const availableCreditPaise = buyer
    ? BigInt(buyer.escrow_balance_paise) +
      BigInt(buyer.approved_credit_paise) -
      BigInt(buyer.unsettled_payables_paise) -
      BigInt(buyer.active_holds_paise)
    : 0n;
  const unsettledPayablesPaise = buyer ? BigInt(buyer.unsettled_payables_paise) : 0n;

  if (availableCreditPaise < 0n || qrStatus === 'HOLD_FOR_PAYMENT') {
    return {
      verdict: 'HOLD_PAYMENT',
      headline: 'Hold Truck at Gate — Payment Clearance Needed',
      reason: `Buyer #${buyer?.paddle_no ?? paddleNo} (${buyer?.buyer_name ?? 'Buyer'}) has insufficient available credit standing. Collect via UPI Escrow before exit.`,
      parsed,
      ...(buyer ? { matchedBuyerName: buyer.buyer_name } : {}),
      ...(sp ? { matchedSpeciesName: sp.name_en } : {}),
      availableCreditPaise,
      unsettledPayablesPaise,
    };
  }

  return {
    verdict: 'ALLOW_EXIT',
    headline: 'Verified — Cleared for Gate Exit',
    reason: `Audited ledger match confirmed for ${alloc.boxes_allocated} boxes on ${lot?.lot_code ?? lotCode}. Truck ${vehicleRegNo} cleared to exit.`,
    parsed,
    ...(buyer ? { matchedBuyerName: buyer.buyer_name } : {}),
    ...(sp ? { matchedSpeciesName: sp.name_en } : {}),
    availableCreditPaise,
    unsettledPayablesPaise,
  };
}
