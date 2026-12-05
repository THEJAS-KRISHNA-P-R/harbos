import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeNetCatchFromGross,
  DOCK_CRATE_PRESETS,
} from '../../src/web/lib/weighing-tare.ts';
import { evaluateCatchQualityIndex } from '../../src/web/lib/qc-scorecard.ts';
import { verifyGateExitPassQr } from '../../src/web/lib/gate-pass-verifier.ts';
import { buildGateExitPass } from '../../src/web/lib/upi-and-gatepass.ts';
import { buildHarbourDailyBriefingText } from '../../src/web/lib/harbour-briefing.ts';
import { computeDailySpeciesMarketRates } from '../../src/web/lib/market-intelligence.ts';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildDocksideSlipPdfBytes } from '../../src/web/lib/slip-pdf.ts';
import {
  buildThermalPageCss,
  getThermalPrintSpec,
  THERMAL_PRINT_SPECS,
} from '../../src/web/lib/thermal-print.ts';
import type {
  AllocationRow,
  BootstrapData,
  BuyerRow,
  LotRow,
  SpeciesRow,
} from '../../src/web/lib/api.ts';

test('computeNetCatchFromGross deducts crate tare and crushed-ice meltage accurately', () => {
  const bluePreset = DOCK_CRATE_PRESETS.find((p) => p.id === 'BLUE_CRATE');
  assert.ok(bluePreset);

  // 150 kg gross across 5 boxes * 2.0 kg = 10 kg crate tare => 140 kg after crate
  // 5% ice allowance => 7.0 kg => 133.0 kg net => 133000n grams
  const res = computeNetCatchFromGross({
    grossKg: 150,
    boxes: 5,
    crateTareKgPerBox: bluePreset.tareKgPerBox,
    iceDeductionPct: bluePreset.defaultIcePct,
  });

  assert.equal(res.isValid, true);
  assert.equal(res.totalCrateTareKg, 10);
  assert.equal(res.netAfterCrateKg, 140);
  assert.equal(res.iceAllowanceKg, 7);
  assert.equal(res.netCatchKg, 133);
  assert.equal(res.netGrams, 133000n);
  assert.equal(res.avgNetKgPerBox, 26.6);

  // Insulated box: 180 kg gross, 6 boxes * 3.5 kg = 21 kg => 159 kg; 8% ice = 12.72 kg => 146.28 kg
  const insulated = DOCK_CRATE_PRESETS.find((p) => p.id === 'INSULATED_BOX');
  assert.ok(insulated);
  const resIns = computeNetCatchFromGross({
    grossKg: 180,
    boxes: 6,
    crateTareKgPerBox: insulated.tareKgPerBox,
    iceDeductionPct: insulated.defaultIcePct,
  });
  assert.equal(resIns.isValid, true);
  assert.equal(resIns.totalCrateTareKg, 21);
  assert.equal(resIns.netAfterCrateKg, 159);
  assert.equal(resIns.iceAllowanceKg, 12.72);
  assert.equal(resIns.netCatchKg, 146.28);
  assert.equal(resIns.netGrams, 146280n);
});

test('computeNetCatchFromGross safely clamps invalid or excessive tare to zero', () => {
  const invalid = computeNetCatchFromGross({
    grossKg: 8,
    boxes: 5,
    crateTareKgPerBox: 2.0, // 10 kg tare > 8 kg gross
    iceDeductionPct: 5,
  });
  assert.equal(invalid.isValid, false);
  assert.equal(invalid.netCatchKg, 0);
  assert.equal(invalid.netGrams, 0n);

  const nanInput = computeNetCatchFromGross({
    grossKg: Number.NaN,
    boxes: 0,
    crateTareKgPerBox: -3,
    iceDeductionPct: 99,
  });
  assert.equal(nanInput.isValid, false);
  assert.equal(nanInput.netGrams, 0n);
});

test('evaluateCatchQualityIndex grades A_EXPORT, A_DOMESTIC, B_PROCESS, and REJECTED_UNFIT', () => {
  const prime = evaluateCatchQualityIndex({
    eyes: 3,
    gills: 3,
    firmness: 3,
    odour: 3,
    coreTempC: 1.4,
  });
  assert.equal(prime.score, 100);
  assert.equal(prime.coldChainStatus, 'OPTIMAL');
  assert.equal(prime.recommendedGrade, 'A_EXPORT');
  assert.match(prime.generatedNotes, /QIM 100\/100/);

  const domestic = evaluateCatchQualityIndex({
    eyes: 2,
    gills: 2,
    firmness: 3,
    odour: 2,
    coreTempC: 3.2,
  });
  assert.equal(domestic.coldChainStatus, 'ELEVATED');
  assert.equal(domestic.recommendedGrade, 'A_DOMESTIC');

  const process = evaluateCatchQualityIndex({
    eyes: 2,
    gills: 2,
    firmness: 2,
    odour: 2,
    coreTempC: 5.0,
  });
  assert.equal(process.coldChainStatus, 'BREACH');
  assert.equal(process.recommendedGrade, 'B_PROCESS');

  const unfitOdour = evaluateCatchQualityIndex({
    eyes: 3,
    gills: 3,
    firmness: 3,
    odour: 0,
    coreTempC: 1.5,
  });
  assert.equal(unfitOdour.recommendedGrade, 'REJECTED_UNFIT');

  const unfitTemp = evaluateCatchQualityIndex({
    eyes: 3,
    gills: 3,
    firmness: 3,
    odour: 3,
    coreTempC: 7.2,
  });
  assert.equal(unfitTemp.recommendedGrade, 'REJECTED_UNFIT');
});

const SAMPLE_SPECIES: SpeciesRow[] = [
  {
    species_id: 'SPC-01',
    code: 'KGM',
    name_en: 'Seer Fish (Neymeen)',
    name_ml: 'നെയ്മീൻ',
    scientific_name: 'Scomberomorus commerson',
    floor_price_paise_per_kg: '70000',
    export_eligible: true,
  },
];

const SAMPLE_LOTS: LotRow[] = [
  {
    lot_id: 'LOT-UUID-1',
    lot_code: 'LOT-20261106-001',
    vessel_id: 'VSL-1',
    fisherman_id: 'FSH-1',
    species_id: 'SPC-01',
    sale_unit_type: 'CRATE',
    total_boxes: 10,
    available_boxes: 4,
    net_grams: '150000',
    available_grams: '60000',
    inspection_grade: 'A_EXPORT',
    core_temp_c: 1.6,
    inspection_notes: 'Prime iced',
    weight_source: 'SCALE_BT',
    qr_signature: 'SIG1234567890ABCDEF',
    status: 'PARTIALLY_SOLD',
    created_at: '2026-11-06T05:30:00Z',
  },
];

const SAMPLE_BUYERS: BuyerRow[] = [
  {
    buyer_id: 'BUY-1',
    paddle_no: 14,
    buyer_name: 'Kochi Cold Exports',
    gstin: '32AABCK1234F1Z5',
    export_reg_no: 'MPEDA-KL-001',
    escrow_balance_paise: '50000000',
    approved_credit_paise: '10000000',
    unsettled_payables_paise: '5000000',
    active_holds_paise: '0',
    receivable_account_id: 'ACC-BUY-1',
  },
  {
    buyer_id: 'BUY-2',
    paddle_no: 22,
    buyer_name: 'Coastal Ice Traders',
    gstin: '32AABCC5678F1Z9',
    export_reg_no: null,
    escrow_balance_paise: '100000',
    approved_credit_paise: '0',
    unsettled_payables_paise: '950000',
    active_holds_paise: '0',
    receivable_account_id: 'ACC-BUY-2',
  },
];

const SAMPLE_ALLOCATIONS: AllocationRow[] = [
  {
    allocation_id: 'ALLOC-1001',
    lot_id: 'LOT-UUID-1',
    allocation_seq: 1,
    session_id: 'SES-1',
    auction_mode: 'PHYSICAL_SHOUT',
    policy_id: 'POL-1',
    auctioneer_licence_id: 'LIC-1',
    buyer_id: 'BUY-1',
    boxes_allocated: 6,
    grams_allocated: '90000',
    price_per_kg_paise: '80000',
    hammer_paise: '7200000',
    buyer_payable_paise: '7200000',
    fisherman_net_paise: '6840000',
    bonus_escrow_paise: '144000',
    auctioneer_paise: '72000',
    hms_net_paise: '72000',
    coop_net_paise: '72000',
    harbouros_revenue_paise: '0',
    gst_paise: '0',
    floor_warning_triggered: false,
    idempotency_key: 'IDEM-1001',
    fencing_token: 1,
    journal_id: 'JRN-ABCD1234',
    server_latency_ms: 14,
    created_at: '2026-11-06T06:10:00Z',
  },
  {
    allocation_id: 'ALLOC-1002',
    lot_id: 'LOT-UUID-1',
    allocation_seq: 2,
    session_id: 'SES-1',
    auction_mode: 'PHYSICAL_SHOUT',
    policy_id: 'POL-1',
    auctioneer_licence_id: 'LIC-1',
    buyer_id: 'BUY-2',
    boxes_allocated: 4,
    grams_allocated: '60000',
    price_per_kg_paise: '75000',
    hammer_paise: '4500000',
    buyer_payable_paise: '4500000',
    fisherman_net_paise: '4275000',
    bonus_escrow_paise: '90000',
    auctioneer_paise: '45000',
    hms_net_paise: '45000',
    coop_net_paise: '45000',
    harbouros_revenue_paise: '0',
    gst_paise: '0',
    floor_warning_triggered: false,
    idempotency_key: 'IDEM-1002',
    fencing_token: 2,
    journal_id: 'JRN-WXYZ9876',
    server_latency_ms: 12,
    created_at: '2026-11-06T06:15:00Z',
  },
];

test('verifyGateExitPassQr allows valid pass, holds negative credit, and rejects tampering', () => {
  const ctx = {
    allocations: SAMPLE_ALLOCATIONS,
    lots: SAMPLE_LOTS,
    buyers: SAMPLE_BUYERS,
    species: SAMPLE_SPECIES,
  };

  const validPass = buildGateExitPass({
    allocationId: 'ALLOC-1001',
    journalId: 'JRN-ABCD1234',
    lotCode: 'LOT-20261106-001',
    buyerPaddleNo: 14,
    buyerName: 'Kochi Cold Exports',
    boxesAllocated: 6,
    gramsAllocated: '90000',
    vehicleRegNo: 'KL-07-CD-1054',
    creditCleared: true,
  });

  const allowRes = verifyGateExitPassQr(validPass.qrString, ctx);
  assert.equal(allowRes.verdict, 'ALLOW_EXIT');
  assert.equal(allowRes.matchedBuyerName, 'Kochi Cold Exports');
  assert.equal(allowRes.matchedSpeciesName, 'Seer Fish (Neymeen)');
  assert.equal(allowRes.availableCreditPaise, 55000000n);

  // Runtime JSON payloads may deliver grams_allocated as number or boxes_allocated as numeric string
  const runtimeCoercedCtx = {
    ...ctx,
    allocations: ctx.allocations.map((a) => ({
      ...a,
      grams_allocated: Number(a.grams_allocated) as unknown as string,
      boxes_allocated: String(a.boxes_allocated) as unknown as number,
    })),
  };
  assert.equal(verifyGateExitPassQr(validPass.qrString, runtimeCoercedCtx).verdict, 'ALLOW_EXIT');

  // Negative credit buyer must be held even if QR status says CLEARED_FOR_GATE
  const holdPass = buildGateExitPass({
    allocationId: 'ALLOC-1002',
    journalId: 'JRN-WXYZ9876',
    lotCode: 'LOT-20261106-001',
    buyerPaddleNo: 22,
    buyerName: 'Coastal Ice Traders',
    boxesAllocated: 4,
    gramsAllocated: '60000',
    vehicleRegNo: 'KL-07-CD-1062',
    creditCleared: true,
  });
  const holdRes = verifyGateExitPassQr(holdPass.qrString, ctx);
  assert.equal(holdRes.verdict, 'HOLD_PAYMENT');
  assert.equal(holdRes.availableCreditPaise, -850000n);

  // Tampered boxes count
  const tamperedBoxes = validPass.qrString.replace('6BOX', '9BOX');
  assert.equal(verifyGateExitPassQr(tamperedBoxes, ctx).verdict, 'REJECT_INVALID');

  // Tampered lot code
  const tamperedLot = validPass.qrString.replace('LOT-20261106-001', 'LOT-20261106-999');
  assert.equal(verifyGateExitPassQr(tamperedLot, ctx).verdict, 'REJECT_INVALID');

  // Wrong buyer paddle
  const tamperedPaddle = validPass.qrString.replace('|P14|', '|P99|');
  assert.equal(verifyGateExitPassQr(tamperedPaddle, ctx).verdict, 'REJECT_INVALID');

  // Unknown allocation & bad format
  const unknownAlloc = validPass.qrString.replace('ALLOC-1001', 'ALLOC-NOPE');
  assert.equal(verifyGateExitPassQr(unknownAlloc, ctx).verdict, 'REJECT_INVALID');
  assert.equal(verifyGateExitPassQr('NOT-A-VALID-QR', ctx).verdict, 'REJECT_INVALID');
});

test('buildHarbourDailyBriefingText formats both English and Malayalam shift briefings', () => {
  const rates = computeDailySpeciesMarketRates({
    species: SAMPLE_SPECIES,
    lots: SAMPLE_LOTS,
    allocations: SAMPLE_ALLOCATIONS,
  });

  const bootstrap = {
    tenant: {
      tenant_id: 'TEN-1',
      slug: 'munambam-hms',
      name_en: 'Munambam Fishing Harbour',
      name_ml: 'മുനമ്പം ഫിഷിംഗ് ഹാർബർ',
      centre_type: 'KERALA_HARBOUR',
      active_policy_id: 'KL-ACT16-2021',
      floor_enforcement: 'WARN',
    },
    lots: SAMPLE_LOTS,
    allocations: SAMPLE_ALLOCATIONS,
    buyers: SAMPLE_BUYERS,
    species: SAMPLE_SPECIES,
    payoutBatches: [
      {
        batch_id: 'BAT-1',
        status: 'RECONCILED_UTR',
        total_paise: '6840000',
        utr_ref: 'UTR-1234',
        created_at: '2026-11-06T07:00:00Z',
      },
    ],
    ledgerVerification: {
      valid: true,
      headHash: 'abcdef1234567890fedcba',
      journalCount: 12,
    },
  } as unknown as BootstrapData;

  const enText = buildHarbourDailyBriefingText({
    data: bootstrap,
    marketRates: rates,
    locale: 'en',
    generatedAtIso: '2026-11-06T08:00:00Z',
  });
  assert.match(enText, /Munambam Fishing Harbour/);
  assert.match(enText, /150\.000 kg/);
  assert.match(enText, /Seer Fish/);
  assert.match(enText, /abcdef123456/);

  const mlText = buildHarbourDailyBriefingText({
    data: bootstrap,
    marketRates: rates,
    locale: 'ml',
    generatedAtIso: '2026-11-06T08:00:00Z',
  });
  assert.match(mlText, /ദൈനംദിന ഹാർബർ റിപ്പോർട്ട്/);
  assert.match(mlText, /150\.000 kg/);
  assert.match(mlText, /abcdef123456/);
});

test('buildDocksideSlipPdfBytes generates valid formatted PDF 1.4 slips for 58mm, 80mm, and A4', () => {
  const payload = {
    harbourName: 'Munambam Fishing Harbour (HMS)',
    slipTitle: 'DOCKSIDE LOT TAG',
    referenceNo: 'MUN-261106-002',
    timestampIso: '2026-11-06T05:25:00Z',
    isReprint: true,
    items: [
      { label: 'Lot Code', value: 'MUN-261106-002', highlight: true },
      { label: 'Vessel', value: 'Kadalamma (IND-KL-07-MM-2048)' },
      { label: 'Species', value: 'Indian White Prawn (Naran Chemmeen)' },
      { label: 'Net Weight (kg)', value: '200.000 kg', highlight: true },
    ],
    summaryRows: [
      { label: 'Hammer Value', value: '₹1,40,000.00', bold: true },
    ],
    qrPayload: 'HARBOUROS|LOT|MUN-261106-002|SIG998877',
    statutoryFooter: 'Statutory double-entry record under Kerala Fish Auctioning Act 16 of 2021',
  };

  const pdf80 = new TextDecoder().decode(buildDocksideSlipPdfBytes(payload, '80mm'));
  assert.ok(pdf80.startsWith('%PDF-1.4\n'));
  assert.ok(pdf80.trimEnd().endsWith('%%EOF'));
  assert.match(pdf80, /\/MediaBox \[0 0 227 /);
  assert.match(pdf80, /MUN-261106-002/);
  assert.match(pdf80, /Rs\. 1,40,000\.00/);
  assert.match(pdf80, /REPRINT - AUDITED COPY/);
  assert.match(pdf80, /SCAN TO VERIFY AUDIT HASH/);

  const pdf58 = new TextDecoder().decode(buildDocksideSlipPdfBytes(payload, '58mm'));
  assert.match(pdf58, /\/MediaBox \[0 0 164 /);

  const pdfA4 = new TextDecoder().decode(buildDocksideSlipPdfBytes(payload, 'A4'));
  assert.match(pdfA4, /\/MediaBox \[0 0 595 842\]/);
});

test('thermal-print specs and dynamic @page CSS match 58mm, 80mm, and A4 printer geometry', () => {
  const spec58 = getThermalPrintSpec('58mm');
  assert.equal(spec58.pageWidthMm, 58);
  assert.equal(spec58.marginMm, 0);
  assert.equal(spec58.pageSizeCss, '58mm auto');
  assert.equal(spec58.qrSizePx, 100);

  const spec80 = getThermalPrintSpec('80mm');
  assert.equal(spec80.pageWidthMm, 80);
  assert.equal(spec80.marginMm, 0);
  assert.equal(spec80.pageSizeCss, '80mm auto');
  assert.equal(spec80.qrSizePx, 120);

  const specA4 = getThermalPrintSpec('A4');
  assert.equal(specA4.pageWidthMm, 210);
  assert.equal(specA4.marginMm, 10);
  assert.equal(specA4.pageSizeCss, 'A4 portrait');
  assert.equal(Object.keys(THERMAL_PRINT_SPECS).length, 3);

  assert.equal(
    buildThermalPageCss('58mm'),
    '@media print { @page { size: 58mm auto; margin: 0mm; } }'
  );
  assert.equal(
    buildThermalPageCss('80mm'),
    '@media print { @page { size: 80mm auto; margin: 0mm; } }'
  );
  assert.equal(
    buildThermalPageCss('A4'),
    '@media print { @page { size: A4 portrait; margin: 10mm; } }'
  );

  const css = readFileSync(resolve(process.cwd(), 'src/web/ui/thermal-print.css'), 'utf8');
  assert.match(css, /@page harbouros-thermal-58mm/);
  assert.match(css, /@page harbouros-thermal-80mm/);
  assert.match(css, /@page harbouros-voucher-a4/);
  assert.match(css, /@media print/);
  assert.match(css, /html\[data-dock-print-format\] #root/);
  assert.match(css, /width:\s*58mm/);
  assert.match(css, /width:\s*80mm/);
  assert.match(css, /shape-rendering:\s*crispEdges/);
});

