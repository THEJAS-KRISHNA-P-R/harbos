import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCrewWhatsAppSlipText,
  buildFisherVoiceSummaryScript,
  computeTripCrewSettlement,
} from '../../src/web/lib/trip-settlement.ts';
import {
  buildGateExitPass,
  buildUpiPaymentUri,
  deriveHarbourEscrowVpa,
} from '../../src/web/lib/upi-and-gatepass.ts';
import {
  computeDailySpeciesMarketRates,
  computeDutchClockCurrentPricePaise,
} from '../../src/web/lib/market-intelligence.ts';
import {
  clearTenantFloorBidsForLot,
  getTenantAuctionFloorState,
  recordTenantFloorBid,
  resetTenantAuctionFloorState,
  setTenantActiveFloorLot,
} from '../../src/server/modules/auction/floor-state.ts';
import type { AllocationRow, LotRow, SpeciesRow } from '../../src/web/lib/api.ts';

test('computeTripCrewSettlement conserves exact paise with zero rounding loss', () => {
  // ₹95,000.00 net proceeds - (14,500 + 3,200 + 800 + 2,500 = ₹21,000) = ₹74,000 distributable
  // 50% boat = ₹37,000.00, 50% crew = ₹37,000.00 across 6 crew -> ₹6,166.66 each + 4 paise remainder
  const out = computeTripCrewSettlement({
    netAuctionProceedsPaise: 9500000n,
    dieselRupees: 14500,
    iceRupees: 3200,
    harbourFeesRupees: 800,
    provisionsRupees: 2500,
    boatSharePct: 50,
    crewCount: 6,
  });

  assert.equal(out.isLossTrip, false);
  assert.equal(out.totalExpensesPaise, 2100000n);
  assert.equal(out.distributablePaise, 7400000n);
  assert.equal(out.boatOwnerNetPaise + out.crewPoolPaise, out.distributablePaise);
  assert.equal(out.perCrewSharePaise, 616666n);
  assert.equal(out.roundingRemainderPaise, 4n);
  assert.equal(out.perCrewSharePaise * 6n + out.roundingRemainderPaise, out.crewPoolPaise);
});

test('computeTripCrewSettlement handles loss trips and invalid inputs safely', () => {
  const loss = computeTripCrewSettlement({
    netAuctionProceedsPaise: 500000n,
    dieselRupees: 8000,
    iceRupees: 0,
    harbourFeesRupees: -50,
    provisionsRupees: Number.NaN,
    boatSharePct: 60,
    crewCount: 0,
  });
  assert.equal(loss.isLossTrip, true);
  assert.equal(loss.distributablePaise, -300000n);
  assert.equal(loss.boatOwnerNetPaise, 0n);
  assert.equal(loss.crewPoolPaise, 0n);
  assert.equal(loss.perCrewSharePaise, 0n);
});

test('buildCrewWhatsAppSlipText & buildFisherVoiceSummaryScript support EN and ML', () => {
  const breakdown = computeTripCrewSettlement({
    netAuctionProceedsPaise: 9500000n,
    dieselRupees: 15000,
    iceRupees: 0,
    harbourFeesRupees: 0,
    provisionsRupees: 0,
    boatSharePct: 50,
    crewCount: 5,
  });

  const mlSlip = buildCrewWhatsAppSlipText({
    harbourName: 'Munambam HMS',
    vesselName: 'MFV St. Jude',
    fishermanName: 'Varghese Antony',
    crewCount: 5,
    breakdown,
    locale: 'ml',
  });
  assert.match(mlSlip, /ട്രിപ്പ് പങ്കുവീതം/);
  assert.match(mlSlip, /₹8,000\.00/);

  const mlVoice = buildFisherVoiceSummaryScript({
    locale: 'ml',
    grossPaise: 10000000n,
    netPayablePaise: 9500000n,
    bonusEscrowPaise: 200000n,
    perCrewSharePaise: breakdown.perCrewSharePaise,
  });
  assert.equal(mlVoice.speechLang, 'ml-IN');
  assert.match(mlVoice.text, /തൊഴിലാളി വിഹിതം/);

  const enVoice = buildFisherVoiceSummaryScript({
    locale: 'en',
    grossPaise: 10000000n,
    netPayablePaise: 9500000n,
    bonusEscrowPaise: 200000n,
  });
  assert.equal(enVoice.speechLang, 'en-IN');
  assert.match(enVoice.text, /5 percent statutory commission/);
});

test('buildUpiPaymentUri, deriveHarbourEscrowVpa, and buildGateExitPass produce compliant payloads', () => {
  const vpa = deriveHarbourEscrowVpa('Munambam-HMS');
  assert.equal(vpa, 'munambamhms.escrow@fdrl');

  const uri = buildUpiPaymentUri({
    payeeVpa: vpa,
    payeeName: 'Munambam Harbour Escrow',
    amountPaise: 1456750n,
    transactionRef: 'HMS-P101-20261202',
    transactionNote: 'Harbour dues Paddle #101',
  });
  assert.ok(uri.startsWith('upi://pay?'));
  assert.match(uri, /pa=munambamhms\.escrow%40fdrl/);
  assert.match(uri, /am=14567\.50/);
  assert.match(uri, /cu=INR/);

  const clearedPass = buildGateExitPass({
    allocationId: 'ALC-2026-0001',
    journalId: 'JRN-98765432',
    lotCode: 'LOT-2026-001',
    buyerPaddleNo: 101,
    buyerName: 'Cochin Marine Exports',
    boxesAllocated: 4,
    gramsAllocated: '100000',
    vehicleRegNo: 'kl-07-cq-4821',
    creditCleared: true,
  });
  assert.equal(clearedPass.dispatchStatus, 'CLEARED_FOR_GATE');
  assert.ok(clearedPass.qrString.startsWith('HARBOUROS|GATEPASS|'));
  assert.match(clearedPass.qrString, /KL-07-CQ-4821\|CLEARED_FOR_GATE$/);

  const heldPass = buildGateExitPass({
    allocationId: 'ALC-2026-0002',
    journalId: 'JRN-11223344',
    lotCode: 'LOT-2026-002',
    buyerPaddleNo: 102,
    buyerName: 'Kochi Fresh',
    boxesAllocated: 2,
    gramsAllocated: '40000',
    creditCleared: false,
  });
  assert.equal(heldPass.dispatchStatus, 'HOLD_FOR_PAYMENT');
  assert.match(heldPass.qrString, /WALK-IN\|HOLD_FOR_PAYMENT$/);
});

test('computeDailySpeciesMarketRates computes weighted avg, high/low, and floor delta', () => {
  const species: SpeciesRow[] = [
    {
      species_id: 'SPC-01',
      code: 'SEER',
      name_en: 'Seer Fish',
      name_ml: 'നെയ്മീൻ (Neymeen)',
      scientific_name: 'Scomberomorus commerson',
      floor_price_paise_per_kg: '70000',
      export_eligible: true,
    },
    {
      species_id: 'SPC-02',
      code: 'SARD',
      name_en: 'Indian Oil Sardine',
      name_ml: 'മത്തി (Mathi)',
      scientific_name: 'Sardinella longiceps',
      floor_price_paise_per_kg: '18000',
      export_eligible: false,
    },
  ];
  const lots: LotRow[] = [
    {
      lot_id: 'LOT-1',
      lot_code: 'LOT-2026-001',
      vessel_id: 'VSL-1',
      fisherman_id: 'FSH-1',
      species_id: 'SPC-01',
      sale_unit_type: 'WEIGHT_KG',
      total_boxes: 10,
      available_boxes: 4,
      net_grams: '200000',
      available_grams: '80000',
      core_temp_c: '2.4',
      inspection_grade: 'A_EXPORT',
      inspection_notes: 'Fresh chilled',
      weight_source: 'BLE_SCALE',
      qr_signature: 'SIG1',
      status: 'OPEN',
      created_at: '2026-12-02T04:30:00Z',
    },
    {
      lot_id: 'LOT-2',
      lot_code: 'LOT-2026-002',
      vessel_id: 'VSL-1',
      fisherman_id: 'FSH-1',
      species_id: 'SPC-02',
      sale_unit_type: 'WEIGHT_KG',
      total_boxes: 5,
      available_boxes: 5,
      net_grams: '100000',
      available_grams: '100000',
      core_temp_c: '3.1',
      inspection_grade: 'A_EXPORT',
      inspection_notes: 'Fresh chilled',
      weight_source: 'BLE_SCALE',
      qr_signature: 'SIG2',
      status: 'OPEN',
      created_at: '2026-12-02T04:35:00Z',
    },
  ];
  const allocations: AllocationRow[] = [
    // 100 kg @ ₹750/kg = ₹75,000
    {
      allocation_id: 'ALC-1',
      lot_id: 'LOT-1',
      allocation_seq: 1,
      session_id: 'SES-1',
      auction_mode: 'PHYSICAL_SHOUT',
      policy_id: 'POL-1',
      auctioneer_licence_id: 'LIC-1',
      buyer_id: 'BUY-1',
      boxes_allocated: 5,
      grams_allocated: '100000',
      price_per_kg_paise: '75000',
      hammer_paise: '7500000',
      buyer_payable_paise: '7500000',
      fisherman_net_paise: '7125000',
      bonus_escrow_paise: '150000',
      auctioneer_paise: '75000',
      hms_net_paise: '75000',
      coop_net_paise: '75000',
      harbouros_revenue_paise: '0',
      gst_paise: '0',
      floor_warning_triggered: false,
      idempotency_key: 'IDEM-1',
      fencing_token: 10,
      journal_id: 'JRN-1',
      server_latency_ms: 4,
      created_at: '2026-12-02T05:00:00Z',
    },
    // 20 kg @ ₹810/kg = ₹16,200 -> weighted avg = 91,200 / 120 = ₹760/kg
    {
      allocation_id: 'ALC-2',
      lot_id: 'LOT-1',
      allocation_seq: 2,
      session_id: 'SES-1',
      auction_mode: 'HYBRID_REMOTE',
      policy_id: 'POL-1',
      auctioneer_licence_id: 'LIC-1',
      buyer_id: 'BUY-2',
      boxes_allocated: 1,
      grams_allocated: '20000',
      price_per_kg_paise: '81000',
      hammer_paise: '1620000',
      buyer_payable_paise: '1620000',
      fisherman_net_paise: '1539000',
      bonus_escrow_paise: '32400',
      auctioneer_paise: '16200',
      hms_net_paise: '16200',
      coop_net_paise: '16200',
      harbouros_revenue_paise: '0',
      gst_paise: '0',
      floor_warning_triggered: false,
      idempotency_key: 'IDEM-2',
      fencing_token: 10,
      journal_id: 'JRN-2',
      server_latency_ms: 3,
      created_at: '2026-12-02T05:05:00Z',
    },
  ];

  const rates = computeDailySpeciesMarketRates({ species, lots, allocations });
  assert.equal(rates[0]!.speciesId, 'SPC-01');
  assert.equal(rates[0]!.avgPricePaisePerKg, 76000n);
  assert.equal(rates[0]!.lowPricePaisePerKg, 75000n);
  assert.equal(rates[0]!.highPricePaisePerKg, 81000n);
  assert.equal(rates[0]!.trend, 'ABOVE_FLOOR');
  assert.equal(rates[0]!.deltaVsFloorPct, 8.5);

  assert.equal(rates[1]!.speciesId, 'SPC-02');
  assert.equal(rates[1]!.trend, 'NO_SALES');
  assert.equal(rates[1]!.avgPricePaisePerKg, 18000n);
});

test('computeDutchClockCurrentPricePaise drops deterministically and clamps at statutory floor', () => {
  const t0 = 1_700_000_000_000;
  const tick2 = computeDutchClockCurrentPricePaise({
    startPricePaise: 80000n,
    stepPaise: 1000n,
    floorPricePaise: 70000n,
    intervalSec: 3,
    startedAtMs: t0,
    nowMs: t0 + 6_500,
  });
  assert.equal(tick2.ticksElapsed, 2);
  assert.equal(tick2.currentPricePaise, 78000n);
  assert.equal(tick2.atFloor, false);

  const clamped = computeDutchClockCurrentPricePaise({
    startPricePaise: 80000n,
    stepPaise: 1000n,
    floorPricePaise: 70000n,
    intervalSec: 3,
    startedAtMs: t0,
    nowMs: t0 + 90_000,
  });
  assert.equal(clamped.currentPricePaise, 70000n);
  assert.equal(clamped.atFloor, true);
});

test('Live auction floor state sorts bids highest-first, enforces tenant isolation, and clears on hammer', () => {
  resetTenantAuctionFloorState();
  const stateA = setTenantActiveFloorLot({
    tenantId: 'TEN-A',
    activeLotId: 'LOT-A1',
    auctionMode: 'DUTCH_CLOCK',
    dutchStartPricePaise: '80000',
    dutchStepPaise: '1000',
    dutchIntervalSec: 3,
  });
  assert.equal(stateA.activeLotId, 'LOT-A1');
  assert.equal(stateA.dutchStartPricePaise, '80000');
  assert.ok(stateA.dutchStartedAtIso);

  // Tenant B remains isolated
  assert.equal(getTenantAuctionFloorState('TEN-B').activeLotId, null);

  recordTenantFloorBid({
    tenantId: 'TEN-A',
    lotId: 'LOT-A1',
    buyerId: 'BUY-1',
    paddleNo: 101,
    buyerName: 'Buyer One',
    boxesRequested: 2,
    pricePerKgPaise: '74000',
    submittedByName: 'Buyer One',
  });
  const higher = recordTenantFloorBid({
    tenantId: 'TEN-A',
    lotId: 'LOT-A1',
    buyerId: 'BUY-2',
    paddleNo: 102,
    buyerName: 'Buyer Two',
    boxesRequested: 3,
    pricePerKgPaise: '77500',
    submittedByName: 'Buyer Two',
  });

  assert.equal(higher.state.bids.length, 2);
  assert.equal(higher.state.bids[0]!.paddleNo, 102);
  assert.equal(higher.state.bids[0]!.pricePerKgPaise, '77500');

  clearTenantFloorBidsForLot('TEN-A', 'LOT-A1');
  assert.equal(getTenantAuctionFloorState('TEN-A').bids.length, 0);
  resetTenantAuctionFloorState();
});
