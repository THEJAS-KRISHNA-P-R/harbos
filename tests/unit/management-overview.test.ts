import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildHarbourExecutiveSummary,
  buildTenantFleetSummary,
  filterTenantsByQuery,
} from '../../src/web/lib/management-overview.ts';
import type { BootstrapData, TenantRow } from '../../src/web/lib/api.ts';

function makeSampleBootstrap(): Pick<
  BootstrapData,
  'lots' | 'allocations' | 'payoutBatches' | 'reversals' | 'ledgerVerification'
> {
  return {
    lots: [
      {
        lot_id: 'LOT-01',
        lot_code: 'MUN-2026-001',
        vessel_id: 'VSL-01',
        fisherman_id: 'FSH-01',
        species_id: 'SPC-01',
        sale_unit_type: 'BOX',
        total_boxes: 10,
        available_boxes: 0,
        net_grams: '250000',
        available_grams: '0',
        core_temp_c: 2.1,
        inspection_grade: 'A_EXPORT',
        inspection_notes: 'Clear eyes',
        weight_source: 'BLE_SCALE',
        qr_signature: 'sig-1',
        status: 'SOLD_OUT',
        created_at: '2026-11-28T05:10:00Z',
      },
      {
        lot_id: 'LOT-02',
        lot_code: 'MUN-2026-002',
        vessel_id: 'VSL-02',
        fisherman_id: 'FSH-02',
        species_id: 'SPC-02',
        sale_unit_type: 'BOX',
        total_boxes: 8,
        available_boxes: 4,
        net_grams: '180000',
        available_grams: '90000',
        core_temp_c: 2.4,
        inspection_grade: 'A_DOMESTIC',
        inspection_notes: 'Firm',
        weight_source: 'BLE_SCALE',
        qr_signature: 'sig-2',
        status: 'PARTIALLY_SOLD',
        created_at: '2026-11-28T05:30:00Z',
      },
      {
        lot_id: 'LOT-03',
        lot_code: 'MUN-2026-003',
        vessel_id: 'VSL-03',
        fisherman_id: 'FSH-03',
        species_id: 'SPC-03',
        sale_unit_type: 'BOX',
        total_boxes: 5,
        available_boxes: 5,
        net_grams: '95000',
        available_grams: '95000',
        core_temp_c: 9.2,
        inspection_grade: 'REJECTED_UNFIT',
        inspection_notes: 'Temp violation',
        weight_source: 'BLE_SCALE',
        qr_signature: 'sig-3',
        status: 'REJECTED_S21',
        created_at: '2026-11-28T05:45:00Z',
      },
    ],
    allocations: [
      {
        allocation_id: 'ALC-01',
        lot_id: 'LOT-01',
        allocation_seq: 1,
        session_id: 'SES-01',
        auction_mode: 'PHYSICAL_SHOUT',
        policy_id: 'POL-MUN-V1',
        auctioneer_licence_id: 'LIC-01',
        buyer_id: 'BUY-01',
        boxes_allocated: 10,
        grams_allocated: '250000',
        price_per_kg_paise: '80000',
        hammer_paise: '20000000',
        buyer_payable_paise: '20000000',
        fisherman_net_paise: '19000000',
        bonus_escrow_paise: '400000',
        auctioneer_paise: '200000',
        hms_net_paise: '200000',
        coop_net_paise: '200000',
        harbouros_revenue_paise: '0',
        gst_paise: '0',
        floor_warning_triggered: false,
        idempotency_key: 'idem-1',
        fencing_token: 1,
        journal_id: 'JRN-01',
        server_latency_ms: 4,
        created_at: '2026-11-28T06:00:00Z',
      },
    ],
    payoutBatches: [
      {
        batch_id: 'BAT-01',
        batch_code: 'PB-MUN-001',
        beneficiary_kind: 'FISHERMAN_NET',
        total_amount_paise: '12000000',
        item_count: 3,
        status: 'RECONCILED_UTR',
        bank_utr: 'UTR-FEDB-001',
        created_at: '2026-11-28T06:10:00Z',
        reconciled_at: '2026-11-28T06:15:00Z',
      },
      {
        batch_id: 'BAT-02',
        batch_code: 'PB-MUN-002',
        beneficiary_kind: 'FISHERMAN_NET',
        total_amount_paise: '7000000',
        item_count: 2,
        status: 'GENERATED_CSV',
        bank_utr: null,
        created_at: '2026-11-28T06:20:00Z',
        reconciled_at: null,
      },
    ],
    reversals: [
      {
        reversal_id: 'REV-01',
        original_journal_id: 'JRN-01',
        reason_note: 'Duplicate entry',
        requested_by_user_id: 'USR-ACC-01',
        requested_by_name: 'Accountant Priya',
        approved_by_user_id: null,
        approved_by_name: null,
        status: 'PENDING_SECOND_APPROVAL',
        compensating_journal_id: null,
        created_at: '2026-11-28T06:25:00Z',
      },
    ],
    ledgerVerification: {
      verified: true,
      entryCount: 42,
      lastEntrySeq: '42',
      headHash: 'abc1234567890def',
    },
  };
}

describe('management-overview pure domain abstractions', () => {
  it('computes 5-stage operational clearing pipeline and action queue accurately', () => {
    const summary = buildHarbourExecutiveSummary(makeSampleBootstrap());

    assert.equal(summary.totalGtvPaise, 20000000n);
    assert.equal(summary.totalFishermanNetPaise, 19000000n);
    assert.equal(summary.totalBonusEscrowPaise, 400000n);
    assert.equal(summary.reconciledBatchesCount, 1);
    assert.equal(summary.pendingBatchesCount, 1);
    assert.equal(summary.pendingReversalsCount, 1);
    assert.equal(summary.reconciliationRatePct, 50);

    assert.equal(summary.pipeline.length, 5);
    assert.equal(summary.pipeline[0]?.count, 3);
    assert.equal(summary.pipeline[1]?.count, 2); // 1 rejected S21 excluded
    assert.equal(summary.pipeline[1]?.secondaryValue, '1 S21 hold');
    assert.equal(summary.pipeline[2]?.count, 1);
    assert.equal(summary.pipeline[4]?.count, 1);

    const actionIds = summary.actionQueue.map((item) => item.id);
    assert.deepEqual(actionIds, [
      'pending-utr-batches',
      'pending-dual-key-reversals',
      'open-auction-lots',
    ]);
  });

  it('prioritizes critical ledger alert at top of action queue when unverified', () => {
    const sample = makeSampleBootstrap();
    sample.ledgerVerification.verified = false;
    const summary = buildHarbourExecutiveSummary(sample);

    assert.equal(summary.actionQueue[0]?.id, 'ledger-integrity-alert');
    assert.equal(summary.actionQueue[0]?.severity, 'danger');
    assert.equal(summary.actionQueue[0]?.targetTab, 'audit');
  });

  it('summarizes and filters multi-tenant fleet accurately', () => {
    const tenants: TenantRow[] = [
      {
        tenant_id: 'TEN-MUN',
        slug: 'munambam-hms',
        name_en: 'Munambam Fishing Harbour',
        name_ml: 'Munambam',
        centre_type: 'KERALA_HARBOUR',
        floor_enforcement: 'WARN',
        active_policy_id: 'POL-MUN-V1',
      },
      {
        tenant_id: 'TEN-BEY',
        slug: 'beypore-hms',
        name_en: 'Beypore Fishing Harbour',
        name_ml: 'Beypore',
        centre_type: 'KERALA_LANDING_CENTRE',
        floor_enforcement: 'BLOCK',
        active_policy_id: 'POL-BEY-V2',
      },
      {
        tenant_id: 'TEN-GOA',
        slug: 'malim-coop',
        name_en: 'Malim Fisheries Co-op',
        name_ml: 'Malim',
        centre_type: 'INDIA_COOP',
        floor_enforcement: 'OFF',
        active_policy_id: 'POL-GOA-V1',
      },
    ];

    const fleet = buildTenantFleetSummary(tenants, 'TEN-BEY');
    assert.equal(fleet.totalTenants, 3);
    assert.equal(fleet.keralaHarboursCount, 2);
    assert.equal(fleet.strictFloorCount, 1);
    assert.equal(fleet.warnFloorCount, 1);
    assert.equal(fleet.activeTenantId, 'TEN-BEY');

    assert.equal(filterTenantsByQuery(tenants, 'beypore').length, 1);
    assert.equal(filterTenantsByQuery(tenants, 'POL-GOA').length, 1);
    assert.equal(filterTenantsByQuery(tenants, '   ').length, 3);
  });
});
