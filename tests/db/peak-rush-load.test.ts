import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { PGliteAdapter } from '../../src/server/adapters/db-pglite.ts';
import { runMigrationsAndSeed } from '../../src/server/platform/seed.ts';
import {
  allocateLotSale,
  verifyTenantLedgerChain,
} from '../../src/server/modules/ledger/index.ts';
import {
  clearTenantFloorBidsForLot,
  getTenantAuctionFloorState,
  recordTenantFloorBid,
  setTenantActiveFloorLot,
} from '../../src/server/modules/auction/index.ts';
import { createIsolatedTenant } from '../helpers/fixtures.ts';
import type { DbPort } from '../../src/server/ports/db.ts';

describe('Peak Harbour Rush Concurrency & 25-Buyer Load Test', () => {
  let db: DbPort;

  before(async () => {
    const memDb = new PGliteAdapter('memory://');
    await runMigrationsAndSeed(memDb);
    db = memDb;
  });

  after(async () => {
    if (db.close) await db.close();
  });

  it('Handles 25 simultaneous wholesale floor bids + 12 racing hammer allocations on a 10-box lot with zero oversell and intact double-entry ledger', async () => {
    const iso = await createIsolatedTenant(db, 'rush');
    const auctioneer = iso.users.find((u) => u.role === 'LICENSED_AUCTIONEER')!;

    // Seed a 10-box lot (200 kg total)
    const lotId = `LOT-RUSH-${crypto.randomUUID().slice(0, 8)}`;
    const nowIso = new Date().toISOString();
    await db.query(
      `INSERT INTO auction.lots (
        lot_id, tenant_id, lot_code, vessel_id, fisherman_id, species_id,
        sale_unit_type, total_boxes, available_boxes, net_grams, available_grams,
        inspection_grade, weight_source, qr_signature, status, created_at
      ) VALUES (
        $1, $2, 'RUSH-261106-001', $3, $4, $5,
        'BOX', 10, 10, 200000, 200000,
        'A_EXPORT', 'BLE_SCALE', 'SIG-RUSH-01', 'OPEN_FOR_AUCTION', $6
      )`,
      [lotId, iso.tenantId, `VES-${iso.tenantId}-01`, iso.fishermanId, iso.speciesId, nowIso]
    );

    // Ensure buyer has sufficient escrow for 12 racing 1-box purchases
    await db.query(
      `UPDATE harbour.buyers SET escrow_balance_paise = 500000000 WHERE buyer_id = $1`,
      [iso.buyerId]
    );

    // Phase 1: 25 wholesale buyers flood the live auction floor simultaneously
    setTenantActiveFloorLot({
      tenantId: iso.tenantId,
      activeLotId: lotId,
      auctionMode: 'PHYSICAL_SHOUT',
      dutchStartPricePaise: null,
      dutchStepPaise: null,
      dutchIntervalSec: 3,
    });

    await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        Promise.resolve().then(() =>
          recordTenantFloorBid({
            tenantId: iso.tenantId,
            lotId,
            buyerId: `BUY-RUSH-${i + 1}`,
            paddleNo: 100 + i,
            buyerName: `Wholesale Buyer #${i + 1}`,
            boxesRequested: 1 + (i % 3),
            pricePerKgPaise: String(22000 + i * 500),
            submittedByName: `Bidder ${i + 1}`,
          })
        )
      )
    );

    const floorState = getTenantAuctionFloorState(iso.tenantId);
    assert.equal(floorState.activeLotId, lotId);
    assert.ok(floorState.bids.length > 0 && floorState.bids.length <= 25);
    assert.equal(floorState.bids[0]!.pricePerKgPaise, String(22000 + 24 * 500));

    // Phase 2: 12 concurrent hammer allocations race for 10 available boxes (1 box each)
    const licenceId = `LIC-${iso.tenantId}-01`;
    const raceResults = await Promise.allSettled(
      Array.from({ length: 12 }, (_, i) =>
        allocateLotSale(db, {
          tenantId: iso.tenantId,
          lotId,
          sessionId: iso.sessionId,
          auctioneerLicenceId: licenceId,
          buyerId: iso.buyerId,
          boxesRequested: 1,
          pricePerKgPaise: 30000n,
          auctionMode: 'PHYSICAL_SHOUT',
          fencingToken: 1,
          nowIso: new Date().toISOString(),
          idempotencyKey: `RUSH-HAMMER-${i}-${crypto.randomUUID()}`,
        })
      )
    );

    const fulfilled = raceResults.filter((r) => r.status === 'fulfilled');
    const rejected = raceResults.filter((r) => r.status === 'rejected');

    assert.equal(fulfilled.length, 10, 'Exactly 10 allocations must succeed on a 10-box lot');
    assert.equal(rejected.length, 2, 'Exactly 2 racing oversell attempts must be rejected');

    clearTenantFloorBidsForLot(iso.tenantId, lotId);
    assert.equal(getTenantAuctionFloorState(iso.tenantId).bids.length, 0);

    // Verify exact zero-oversell box conservation in PostgreSQL
    const lotRow = (
      await db.query<{ available_boxes: number; available_grams: string; status: string }>(
        `SELECT available_boxes, available_grams::text AS available_grams, status
         FROM auction.lots WHERE lot_id = $1`,
        [lotId]
      )
    ).rows[0]!;
    assert.equal(lotRow.available_boxes, 0);
    assert.equal(lotRow.available_grams, '0');
    assert.equal(lotRow.status, 'FULLY_SOLD');

    // Verify strict double-entry balance and SHA-256 chain integrity across all 10 concurrent sales
    const chain = await verifyTenantLedgerChain(db, iso.tenantId);
    assert.equal(chain.verified, true);
    assert.ok(chain.entryCount >= 10);
  });
});
