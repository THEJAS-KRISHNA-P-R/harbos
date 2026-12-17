import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SHIFT_USE_CASES,
  planUseCaseMasterdata,
} from '../../src/web/lib/sample-shift-packs.ts';
import type { BootstrapData } from '../../src/web/lib/api.ts';

function makeEmptyBootstrap(): BootstrapData {
  return {
    tenant: null,
    allTenants: [],
    policies: [],
    fishermen: [],
    vessels: [],
    species: [],
    buyers: [],
    licences: [],
    sessions: [],
    lots: [],
    allocations: [],
    reversals: [],
    payoutBatches: [],
    accounts: [],
    journals: [],
    entries: [],
    outboxEvents: [],
    auditLogs: [],
    ledgerVerification: { verified: true, entryCount: 0, lastEntrySeq: '0', headHash: '0'.repeat(64) },
  };
}

test('SHIFT_USE_CASES covers landing, cold-chain, and settlement workflows', () => {
  const ids = SHIFT_USE_CASES.map((u) => u.id);
  assert.deepEqual(ids, ['landing', 'cold-chain', 'settlement']);
  for (const uc of SHIFT_USE_CASES) {
    assert.ok(uc.title.length > 4);
    assert.ok(uc.summary.length > 10);
    assert.ok(uc.ctaLabel.length > 4);
  }
});

test('planUseCaseMasterdata seeds full starter set when tenant is zero-seeded', () => {
  const plan = planUseCaseMasterdata(makeEmptyBootstrap());
  assert.equal(plan.fishermen.length, 2);
  assert.equal(plan.vessels.length, 2);
  assert.equal(plan.species.length, 4);
  assert.equal(plan.buyers.length, 2);
  assert.equal(plan.needLicence, true);
});

test('planUseCaseMasterdata is idempotent and skips existing fishermen, vessels, species, buyers, and active licences', () => {
  const empty = makeEmptyBootstrap();
  const fullPlan = planUseCaseMasterdata(empty);
  const populated: BootstrapData = {
    ...empty,
    fishermen: fullPlan.fishermen.map((f, i) => ({
      fisherman_id: `FSH-${i}`,
      full_name: f.fullName,
      phone_e164: f.phoneE164,
      welfare_board_no: f.welfareBoardNo,
      coop_society_id: 'SOC-MUN-01',
      payable_account_id: `ACC-P-${i}`,
      bonus_escrow_account_id: `ACC-B-${i}`,
    })),
    vessels: fullPlan.vessels.map((v, i) => ({
      vessel_id: `VSL-${i}`,
      registration_no: v.registrationNo,
      vessel_name_en: v.vesselNameEn,
      vessel_name_ml: v.vesselNameMl,
      owner_fisherman_id: `FSH-${i}`,
      has_active_society_loan: v.hasActiveSocietyLoan,
      loan_coop_society_id: null,
      qr_token: `QR-${i}`,
    })),
    species: fullPlan.species.map((s, i) => ({
      species_id: `SPC-${i}`,
      code: s.code,
      name_en: s.nameEn,
      name_ml: s.nameMl,
      scientific_name: s.scientificName,
      floor_price_paise_per_kg: s.floorPricePaisePerKg,
      export_eligible: s.exportEligible,
    })),
    buyers: fullPlan.buyers.map((b, i) => ({
      buyer_id: `BUY-${i}`,
      buyer_name: b.buyerName,
      paddle_no: b.paddleNo,
      gstin: '',
      export_reg_no: '',
      escrow_balance_paise: b.escrowBalancePaise,
      approved_credit_paise: b.approvedCreditPaise,
      unsettled_payables_paise: '0',
      active_holds_paise: '0',
      receivable_account_id: `ACC-R-${i}`,
    })),
    licences: [
      {
        licence_id: 'LIC-1',
        auctioneer_name: 'Rajan Nair',
        deputed_by_society_id: null,
        licence_no: 'KL-AUC-100',
        status: 'ACTIVE',
        valid_from: '2026-01-01',
        valid_until: '2026-12-31',
        payable_account_id: 'ACC-L-1',
      },
    ],
  };

  const secondPlan = planUseCaseMasterdata(populated);
  assert.equal(secondPlan.fishermen.length, 0);
  assert.equal(secondPlan.vessels.length, 0);
  assert.equal(secondPlan.species.length, 0);
  assert.equal(secondPlan.buyers.length, 0);
  assert.equal(secondPlan.needLicence, false);
});
