import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { Server } from 'node:http';
import { createApiApp } from '../../src/server/app.ts';
import { signAccessJwt } from '../../src/server/platform/auth.ts';
import { withTenant } from '../../src/server/ports/db.ts';
import { allocateLotSale } from '../../src/server/modules/ledger/index.ts';
import { getTenantTrawlBanStatus } from '../../src/server/modules/reports/governance.ts';
import { businessDate } from '../../src/shared/domain/business-date.ts';
import { bootstrapTestDatabase } from '../helpers/pg-bootstrap.ts';
import { createIsolatedTenant } from '../helpers/fixtures.ts';

test('Phase 3 Correctness — IST Business Day, 600-Lot Scale, Lot Lifecycle, Multi-Floor & Atomic Dutch Clock', async (t) => {
  const { db, platformDb, close } = await bootstrapTestDatabase();
  const app = createApiApp(db, undefined, platformDb);
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await close();
  });

  async function req(
    method: string,
    routePath: string,
    opts?: { token?: string; body?: unknown; headers?: Record<string, string> }
  ) {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(opts?.token ? { authorization: `Bearer ${opts.token}` } : {}),
      ...(opts?.headers ?? {}),
    };
    const res = await fetch(`${baseUrl}${routePath}`, {
      method,
      headers,
      ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, text, json, headers: res.headers };
  }

  const fixture = await createIsolatedTenant(platformDb, 'p3');
  const adminUser = fixture.users.find((u) => u.role === 'HARBOUR_ADMIN')!;
  const auctioneerUser = fixture.users.find((u) => u.role === 'LICENSED_AUCTIONEER')!;
  const weigherUser = fixture.users.find((u) => u.role === 'WEIGHING_OPERATOR')!;
  const inspectorUser = fixture.users.find((u) => u.role === 'AUTHORIZED_INSPECTOR')!;
  const fisherUser = fixture.users.find((u) => u.role === 'FISHERMAN_BOAT_OWNER')!;
  const buyerUser = fixture.users.find((u) => u.role === 'WHOLESALE_BUYER')!;
  const accountantUser = fixture.users.find((u) => u.role === 'ACCOUNTANT')!;

  const signFor = (u: typeof adminUser) =>
    signAccessJwt({
      sub: u.userId,
      tenantId: fixture.tenantId,
      role: u.role,
      fullName: u.fullName,
      phoneE164: u.phoneE164,
      entityRefId: u.entityRefId,
    });

  const adminToken = await signFor(adminUser);
  const auctioneerToken = await signFor(auctioneerUser);
  const weigherToken = await signFor(weigherUser);
  const inspectorToken = await signFor(inspectorUser);
  const fisherToken = await signFor(fisherUser);
  const buyerToken = await signFor(buyerUser);
  const accountantToken = await signFor(accountantUser);

  const vesselId = `VES-${fixture.tenantId}-01`;
  const licenceId = `LIC-${fixture.tenantId}-01`;
  const primaryFloorId = `FLR-${fixture.tenantId}-01`;

  // Create a second buyer + second fisherman for cross-role isolation & Dutch concurrency tests
  const buyer2Id = `BUY-${fixture.tenantId}-02`;
  const buyer2AccId = `ACC-BUY-REC-${buyer2Id}`;
  await platformDb.query(
    `INSERT INTO ledger.accounts (account_id, tenant_id, kind, code, name_en, owner_entity_id, balance_paise)
     VALUES ($1, $2, 'BUYER_RECEIVABLE', '1202-BUY', 'Buyer 2 Receivable', $3, 0)`,
    [buyer2AccId, fixture.tenantId, buyer2Id]
  );
  await platformDb.query(
    `INSERT INTO harbour.buyers (
      buyer_id, tenant_id, buyer_name, paddle_no, gstin,
      export_reg_no, escrow_balance_paise, approved_credit_paise,
      unsettled_payables_paise, active_holds_paise, receivable_account_id
     ) VALUES ($1, $2, 'Second Isolated Buyer', 902, '32BBBBB0000B1Z5', 'MPEDA-ISO-02', 50000000, 10000000, 0, 0, $3)`,
    [buyer2Id, fixture.tenantId, buyer2AccId]
  );
  const buyer2Token = await signAccessJwt({
    sub: `usr-${fixture.tenantId}-buy2`,
    tenantId: fixture.tenantId,
    role: 'WHOLESALE_BUYER',
    fullName: 'Second Isolated Buyer',
    phoneE164: '+919900000902',
    entityRefId: buyer2Id,
  });

  const fisher2Id = `fsh-${fixture.tenantId}-02`;
  const fisher2Token = await signAccessJwt({
    sub: `usr-${fixture.tenantId}-fsh2`,
    tenantId: fixture.tenantId,
    role: 'FISHERMAN_BOAT_OWNER',
    fullName: 'Other Fisherman',
    phoneE164: '+919900000903',
    entityRefId: fisher2Id,
  });

  // Helper to create & inspect a lot quickly
  async function createAndInspectLot(boxes = 4, netGrams = '40000'): Promise<{ lotId: string; lotCode: string }> {
    const createRes = await req('POST', '/api/v1/lots', {
      token: weigherToken,
      body: {
        vesselId,
        speciesId: fixture.speciesId,
        totalBoxes: boxes,
        netGrams,
        weightSource: 'BLE_SCALE',
      },
    });
    assert.equal(createRes.status, 201, createRes.text);
    const created = createRes.json as { lotId: string; lotCode: string };
    const inspRes = await req('POST', `/api/v1/lots/${created.lotId}/inspect`, {
      token: inspectorToken,
      body: { grade: 'A_EXPORT', coreTempC: 2.1, notes: 'Clear eyes, firm flesh' },
    });
    assert.equal(inspRes.status, 200, inspRes.text);
    return created;
  }

  await t.test('P3.1: Harbour Business Day (00:15 IST, 04:59 IST, 23:45 IST) for licence validity & trawl-ban', async () => {
    // 1. Trawl-ban window: 2026-06-15 to 2026-07-31 (IST)
    const saveBan = await req('POST', '/api/v1/governance/trawl-ban', {
      token: adminToken,
      body: {
        seasonLabel: 'Monsoon Trawl Ban 2026',
        startsOn: '2026-06-15',
        endsOn: '2026-07-31',
        advisoryNote: 'Mechanized trawlers banned; artisanal boats exempt',
        isActive: true,
      },
    });
    assert.equal(saveBan.status, 201, saveBan.text);

    // At 2026-06-15 00:15 IST (= 2026-06-14T18:45:00Z, UTC is June 14!) -> MUST be ACTIVE (IST is June 15)
    const banAt0015 = await withTenant(db, fixture.tenantId, (tdb) =>
      getTenantTrawlBanStatus(tdb, fixture.tenantId, '2026-06-14T18:45:00.000Z')
    );
    assert.equal(banAt0015.asOfDate, '2026-06-15');
    assert.equal(banAt0015.banActiveToday, true);

    // At 2026-06-15 04:59 IST (= 2026-06-14T23:29:00Z, UTC is June 14!) -> MUST be ACTIVE
    const banAt0459 = await withTenant(db, fixture.tenantId, (tdb) =>
      getTenantTrawlBanStatus(tdb, fixture.tenantId, '2026-06-14T23:29:00.000Z')
    );
    assert.equal(banAt0459.asOfDate, '2026-06-15');
    assert.equal(banAt0459.banActiveToday, true);

    // At 2026-07-31 23:45 IST (= 2026-07-31T18:15:00Z) -> last day, MUST still be ACTIVE
    const banEnd2345 = await withTenant(db, fixture.tenantId, (tdb) =>
      getTenantTrawlBanStatus(tdb, fixture.tenantId, '2026-07-31T18:15:00.000Z')
    );
    assert.equal(banEnd2345.asOfDate, '2026-07-31');
    assert.equal(banEnd2345.banActiveToday, true);

    // At 2026-08-01 00:15 IST (= 2026-07-31T18:45:00Z, UTC is still July 31!) -> MUST be INACTIVE (IST is Aug 1)
    const banAfter0015 = await withTenant(db, fixture.tenantId, (tdb) =>
      getTenantTrawlBanStatus(tdb, fixture.tenantId, '2026-07-31T18:45:00.000Z')
    );
    assert.equal(banAfter0015.asOfDate, '2026-08-01');
    assert.equal(banAfter0015.banActiveToday, false);

    // 2. Licence validity around IST start/end boundaries: valid_from='2026-06-15', valid_until='2026-06-20'
    await platformDb.query(
      `UPDATE harbour.auctioneer_licences
       SET valid_from = '2026-06-15', valid_until = '2026-06-20'
       WHERE tenant_id = $1 AND licence_id = $2`,
      [fixture.tenantId, licenceId]
    );
    const lot = await createAndInspectLot(6);

    // At 2026-06-14 23:45 IST (= 2026-06-14T18:15:00Z) -> before start date, MUST reject!
    await assert.rejects(
      () =>
        withTenant(db, fixture.tenantId, (tdb) =>
          allocateLotSale(tdb, {
            tenantId: fixture.tenantId,
            lotId: lot.lotId,
            sessionId: fixture.sessionId,
            fencingToken: 10,
            auctionMode: 'PHYSICAL_SHOUT',
            auctioneerLicenceId: licenceId,
            buyerId: fixture.buyerId,
            boxesRequested: 1,
            pricePerKgPaise: 25000n,
            idempotencyKey: `ist-before-${crypto.randomUUID()}`,
            nowIso: '2026-06-14T18:15:00.000Z',
          })
        ),
      /2026-06-14/
    );

    // At 2026-06-15 00:15 IST (= 2026-06-14T18:45:00Z, UTC is June 14!) -> IST is June 15, MUST SUCCEED!
    const okAt0015 = await withTenant(db, fixture.tenantId, (tdb) =>
      allocateLotSale(tdb, {
        tenantId: fixture.tenantId,
        lotId: lot.lotId,
        sessionId: fixture.sessionId,
        fencingToken: 10,
        auctionMode: 'PHYSICAL_SHOUT',
        auctioneerLicenceId: licenceId,
        buyerId: fixture.buyerId,
        boxesRequested: 1,
        pricePerKgPaise: 25000n,
        idempotencyKey: `ist-0015-${crypto.randomUUID()}`,
        nowIso: '2026-06-14T18:45:00.000Z',
      })
    );
    assert.ok(okAt0015.allocationId);

    // At 2026-06-15 04:59 IST (= 2026-06-14T23:29:00Z, UTC is June 14!) -> MUST SUCCEED!
    const okAt0459 = await withTenant(db, fixture.tenantId, (tdb) =>
      allocateLotSale(tdb, {
        tenantId: fixture.tenantId,
        lotId: lot.lotId,
        sessionId: fixture.sessionId,
        fencingToken: 10,
        auctionMode: 'PHYSICAL_SHOUT',
        auctioneerLicenceId: licenceId,
        buyerId: fixture.buyerId,
        boxesRequested: 1,
        pricePerKgPaise: 25000n,
        idempotencyKey: `ist-0459-${crypto.randomUUID()}`,
        nowIso: '2026-06-14T23:29:00.000Z',
      })
    );
    assert.ok(okAt0459.allocationId);

    // At 2026-06-20 23:45 IST (= 2026-06-20T18:15:00Z) -> last valid day, MUST SUCCEED!
    const okAt2345 = await withTenant(db, fixture.tenantId, (tdb) =>
      allocateLotSale(tdb, {
        tenantId: fixture.tenantId,
        lotId: lot.lotId,
        sessionId: fixture.sessionId,
        fencingToken: 10,
        auctionMode: 'PHYSICAL_SHOUT',
        auctioneerLicenceId: licenceId,
        buyerId: fixture.buyerId,
        boxesRequested: 1,
        pricePerKgPaise: 25000n,
        idempotencyKey: `ist-2345-${crypto.randomUUID()}`,
        nowIso: '2026-06-20T18:15:00.000Z',
      })
    );
    assert.ok(okAt2345.allocationId);

    // At 2026-06-21 00:15 IST (= 2026-06-20T18:45:00Z, UTC is still June 20!) -> EXPIRED in IST, MUST REJECT!
    await assert.rejects(
      () =>
        withTenant(db, fixture.tenantId, (tdb) =>
          allocateLotSale(tdb, {
            tenantId: fixture.tenantId,
            lotId: lot.lotId,
            sessionId: fixture.sessionId,
            fencingToken: 10,
            auctionMode: 'PHYSICAL_SHOUT',
            auctioneerLicenceId: licenceId,
            buyerId: fixture.buyerId,
            boxesRequested: 1,
            pricePerKgPaise: 25000n,
            idempotencyKey: `ist-expired-${crypto.randomUUID()}`,
            nowIso: '2026-06-20T18:45:00.000Z',
          })
        ),
      /2026-06-21/
    );

    // Restore broad licence validity for remaining tests
    await platformDb.query(
      `UPDATE harbour.auctioneer_licences
       SET valid_from = '2025-01-01', valid_until = '2029-12-31'
       WHERE tenant_id = $1 AND licence_id = $2`,
      [fixture.tenantId, licenceId]
    );
  });

  await t.test('P3.2: Lot Lifecycle — Two-person VOID, WITHDRAW, Weight Correction, and UNSOLD Carry-Over', async () => {
    // A. Two-person VOID flow + VOID reprint watermark
    const voidLot = await createAndInspectLot(5);

    const step1 = await req('POST', `/api/v1/lots/${voidLot.lotId}/void`, {
      token: weigherToken,
      body: { reason: 'Scale calibration drift detected before auction' },
    });
    assert.equal(step1.status, 202, step1.text);
    const s1Body = step1.json as { status: string };
    assert.equal(s1Body.status, 'PENDING_SECOND_APPROVAL');

    // Same operator cannot self-approve second key
    const selfApprove = await req('POST', `/api/v1/lots/${voidLot.lotId}/void`, {
      token: weigherToken,
      body: { reason: 'Self approval attempt' },
    });
    assert.equal(selfApprove.status, 403, selfApprove.text);

    // Second distinct operator completes VOID
    const step2 = await req('POST', `/api/v1/lots/${voidLot.lotId}/void`, {
      token: adminToken,
      body: { reason: 'Confirmed tare error on scale B' },
    });
    assert.equal(step2.status, 200, step2.text);
    const s2Body = step2.json as { status: string };
    assert.equal(s2Body.status, 'VOIDED');

    // Reprint on voided lot returns VOID — REPRINT watermark
    const reprintRes = await req('POST', `/api/v1/lots/${voidLot.lotId}/reprint`, {
      token: weigherToken,
      body: { slipType: 'LOT_LABEL', reason: 'Tagging voided crate' },
    });
    assert.equal(reprintRes.status, 200, reprintRes.text);
    const repBody = reprintRes.json as { watermark: string };
    assert.match(repBody.watermark, /VOID/i);

    // B. Fisher WITHDRAW flow
    const withdrawLot = await createAndInspectLot(3);
    const wdRes = await req('POST', `/api/v1/lots/${withdrawLot.lotId}/withdraw`, {
      token: fisherToken,
      body: { reason: 'Boat owner decided to keep catch for private cold storage' },
    });
    assert.equal(wdRes.status, 200, wdRes.text);
    assert.equal((wdRes.json as { status: string }).status, 'WITHDRAWN');

    // C. Weight correction (allowed before allocation, blocked after allocation)
    const weightLot = await createAndInspectLot(4, '40000');
    const corrOk = await req('PATCH', `/api/v1/lots/${weightLot.lotId}/weight`, {
      token: weigherToken,
      body: {
        netGrams: '48000',
        totalBoxes: 5,
        reason: 'Recounted fifth ice crate on dock',
      },
    });
    assert.equal(corrOk.status, 200, corrOk.text);
    const corrBody = corrOk.json as { netGrams: string; totalBoxes: number };
    assert.equal(corrBody.netGrams, '48000');
    assert.equal(corrBody.totalBoxes, 5);

    // Allocate 1 box -> now weight correction, void, and withdraw MUST all be blocked!
    const allocRes = await req('POST', `/api/v1/lots/${weightLot.lotId}/allocate`, {
      token: auctioneerToken,
      headers: { 'idempotency-key': `alloc-lock-${crypto.randomUUID()}` },
      body: {
        sessionId: fixture.sessionId,
        fencingToken: 10,
        auctionMode: 'PHYSICAL_SHOUT',
        auctioneerLicenceId: licenceId,
        buyerId: fixture.buyerId,
        boxesRequested: 1,
        pricePerKgPaise: '22000',
      },
    });
    assert.equal(allocRes.status, 201, allocRes.text);

    const corrBlocked = await req('PATCH', `/api/v1/lots/${weightLot.lotId}/weight`, {
      token: adminToken,
      body: { netGrams: '46000', totalBoxes: 5, reason: 'Post-sale edit attempt' },
    });
    assert.equal(corrBlocked.status, 409, corrBlocked.text);

    const voidBlocked = await req('POST', `/api/v1/lots/${weightLot.lotId}/void`, {
      token: adminToken,
      body: { reason: 'Post-sale void attempt' },
    });
    assert.equal(voidBlocked.status, 409, voidBlocked.text);

    const withdrawBlocked = await req('POST', `/api/v1/lots/${weightLot.lotId}/withdraw`, {
      token: fisherToken,
      body: { reason: 'Post-sale withdraw attempt' },
    });
    assert.equal(withdrawBlocked.status, 409, withdrawBlocked.text);

    // D. Session close summarizes UNSOLD lots & opening next session carries over CARRY_OVER lots
    const carryLot = await createAndInspectLot(4);
    const closeRes = await req('POST', `/api/v1/auction/sessions/${fixture.sessionId}/close`, {
      token: adminToken,
      body: { unsoldPolicy: 'CARRY_OVER' },
    });
    assert.equal(closeRes.status, 200, closeRes.text);
    const closeJson = closeRes.json as {
      unsoldSummary: { unsoldLotsCount: number; unsoldBoxesTotal: number; policy: string };
    };
    assert.equal(closeJson.unsoldSummary.policy, 'CARRY_OVER');
    assert.ok(closeJson.unsoldSummary.unsoldLotsCount >= 1);
    assert.ok(closeJson.unsoldSummary.unsoldBoxesTotal >= 4);

    // Verify carryLot is now UNSOLD in DB
    const checkUnsold = await platformDb.query<{ status: string; unsold_resolution: string }>(
      `SELECT status, unsold_resolution FROM auction.lots WHERE lot_id = $1`,
      [carryLot.lotId]
    );
    assert.equal(checkUnsold.rows[0]?.status, 'UNSOLD');
    assert.equal(checkUnsold.rows[0]?.unsold_resolution, 'CARRY_OVER');

    // Open a new session on primary floor -> CARRY_OVER lots roll back to OPEN_FOR_AUCTION
    const reopenRes = await req('POST', '/api/v1/masterdata/sessions', {
      token: adminToken,
      body: {
        sessionCode: `SES-REOPEN-${crypto.randomUUID().slice(0, 4)}`,
        floorId: primaryFloorId,
        auctionMode: 'HYBRID_REMOTE',
        status: 'OPEN',
      },
    });
    assert.equal(reopenRes.status, 201, reopenRes.text);
    const reopened = reopenRes.json as { session_id: string; carriedOverLotsCount: number };
    assert.ok(reopened.carriedOverLotsCount >= 1);

    const checkCarried = await platformDb.query<{ status: string }>(
      `SELECT status FROM auction.lots WHERE lot_id = $1`,
      [carryLot.lotId]
    );
    assert.equal(checkCarried.rows[0]?.status, 'OPEN_FOR_AUCTION');
  });

  await t.test('P3.3: Multi-Floor Independence, Bid Validation & Atomic Server Dutch Clock', async () => {
    // Enable BLOCK floor enforcement on tenant to verify s.19 floor blocking at bid time & Dutch clamp
    await platformDb.query(
      `UPDATE core.tenants SET floor_enforcement = 'BLOCK' WHERE tenant_id = $1`,
      [fixture.tenantId]
    );

    // Create second floor PIT-02 with 1000 paise (₹10/kg) minimum increment
    const createFloor2 = await req('POST', '/api/v1/auction/floors', {
      token: adminToken,
      body: {
        floorCode: 'PIT-02',
        nameEn: 'Export Hall Pit 2',
        nameMl: 'Export Hall Pit 2',
        auctionMode: 'HYBRID_REMOTE',
        minBidIncrementPaise: '1000',
      },
    });
    assert.equal(createFloor2.status, 201, createFloor2.text);
    const floor2 = createFloor2.json as { floorId: string; floorCode: string };
    assert.equal(floor2.floorCode, 'PIT-02');

    // Open a session specifically on PIT-02
    const ses2Res = await req('POST', '/api/v1/masterdata/sessions', {
      token: adminToken,
      body: {
        sessionCode: `SES-PIT2-${crypto.randomUUID().slice(0, 4)}`,
        floorId: floor2.floorId,
        auctionMode: 'HYBRID_REMOTE',
        status: 'OPEN',
      },
    });
    assert.equal(ses2Res.status, 201, ses2Res.text);

    // Create two inspected lots and one UNINSPECTED lot
    const lotA = await createAndInspectLot(4);
    const lotB = await createAndInspectLot(4);
    const uninspectedRes = await req('POST', '/api/v1/lots', {
      token: weigherToken,
      body: {
        vesselId,
        speciesId: fixture.speciesId,
        totalBoxes: 3,
        netGrams: '30000',
        weightSource: 'BLE_SCALE',
      },
    });
    assert.equal(uninspectedRes.status, 201);
    const uninspectedLot = uninspectedRes.json as { lotId: string };

    // Attempting to broadcast uninspected lot or bid on it must fail!
    const bidUninspected = await req('POST', '/api/v1/auction/floor/bid', {
      token: buyerToken,
      body: {
        floorId: primaryFloorId,
        lotId: uninspectedLot.lotId,
        buyerId: fixture.buyerId,
        boxesRequested: 1,
        pricePerKgPaise: '25000',
      },
    });
    assert.equal(bidUninspected.status, 409, bidUninspected.text);

    // Put Lot A on PIT-01 and Lot B on PIT-02 simultaneously!
    const setA = await req('POST', '/api/v1/auction/floor/active-lot', {
      token: auctioneerToken,
      body: { floorId: primaryFloorId, lotId: lotA.lotId, auctionMode: 'HYBRID_REMOTE', minBidIncrementPaise: '1000' },
    });
    assert.equal(setA.status, 200, setA.text);

    const setB = await req('POST', '/api/v1/auction/floor/active-lot', {
      token: auctioneerToken,
      body: { floorId: floor2.floorId, lotId: lotB.lotId, auctionMode: 'HYBRID_REMOTE', minBidIncrementPaise: '1000' },
    });
    assert.equal(setB.status, 200, setB.text);

    // Verify independent active lots on each floor
    const f1State = await req('GET', `/api/v1/auction/floor?floorId=${encodeURIComponent(primaryFloorId)}`, {
      token: buyerToken,
    });
    const f2State = await req('GET', `/api/v1/auction/floor?floorId=${encodeURIComponent(floor2.floorId)}`, {
      token: buyerToken,
    });
    assert.equal((f1State.json as { activeLotId: string }).activeLotId, lotA.lotId);
    assert.equal((f2State.json as { activeLotId: string }).activeLotId, lotB.lotId);

    // Bidding on Lot B on PIT-01 (not active on PIT-01) must fail!
    const wrongFloorBid = await req('POST', '/api/v1/auction/floor/bid', {
      token: buyerToken,
      body: {
        floorId: primaryFloorId,
        lotId: lotB.lotId,
        buyerId: fixture.buyerId,
        boxesRequested: 1,
        pricePerKgPaise: '22000',
      },
    });
    assert.equal(wrongFloorBid.status, 409, wrongFloorBid.text);

    // Below s.19 floor price (species floor is 18000 paise/kg) under BLOCK -> rejected at bid time!
    const belowFloorBid = await req('POST', '/api/v1/auction/floor/bid', {
      token: buyerToken,
      body: {
        floorId: primaryFloorId,
        lotId: lotA.lotId,
        buyerId: fixture.buyerId,
        boxesRequested: 1,
        pricePerKgPaise: '15000',
      },
    });
    assert.equal(belowFloorBid.status, 422, belowFloorBid.text);

    // Valid opening bid on PIT-01: 20000 paise/kg
    const bid1 = await req('POST', '/api/v1/auction/floor/bid', {
      token: buyerToken,
      body: {
        floorId: primaryFloorId,
        lotId: lotA.lotId,
        buyerId: fixture.buyerId,
        boxesRequested: 2,
        pricePerKgPaise: '20000',
      },
    });
    assert.equal(bid1.status, 201, bid1.text);

    // English increment check: +500 paise (< minBidIncrement 1000 paise) MUST be rejected!
    const lowIncBid = await req('POST', '/api/v1/auction/floor/bid', {
      token: buyer2Token,
      body: {
        floorId: primaryFloorId,
        lotId: lotA.lotId,
        buyerId: buyer2Id,
        boxesRequested: 2,
        pricePerKgPaise: '20500',
      },
    });
    assert.equal(lowIncBid.status, 422, lowIncBid.text);

    // Valid raised bid: 21000 paise/kg succeeds!
    const bid2 = await req('POST', '/api/v1/auction/floor/bid', {
      token: buyer2Token,
      body: {
        floorId: primaryFloorId,
        lotId: lotA.lotId,
        buyerId: buyer2Id,
        boxesRequested: 2,
        pricePerKgPaise: '21000',
      },
    });
    assert.equal(bid2.status, 201, bid2.text);

    // Dutch Clock: Start server-authoritative clock on PIT-02 for Lot B
    const startDutch = await req('POST', '/api/v1/auction/floor/dutch/start', {
      token: auctioneerToken,
      body: {
        floorId: floor2.floorId,
        lotId: lotB.lotId,
        startPricePaise: '30000',
        stepPaise: '2000',
        intervalSec: 3,
        floorPricePaise: '18000',
      },
    });
    assert.equal(startDutch.status, 200, startDutch.text);

    // Concurrent race: Two buyers hit /dutch/stop at the same time (even sending a fake client price field!)
    const [stop1, stop2] = await Promise.all([
      req('POST', '/api/v1/auction/floor/dutch/stop', {
        token: buyerToken,
        body: {
          floorId: floor2.floorId,
          lotId: lotB.lotId,
          buyerId: fixture.buyerId,
          boxesRequested: 2,
          pricePerKgPaise: '100', // malicious client price MUST be ignored!
        },
      }),
      req('POST', '/api/v1/auction/floor/dutch/stop', {
        token: buyer2Token,
        body: {
          floorId: floor2.floorId,
          lotId: lotB.lotId,
          buyerId: buyer2Id,
          boxesRequested: 2,
          pricePerKgPaise: '100',
        },
      }),
    ]);

    const statuses = [stop1.status, stop2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [201, 409], `Expected 1 winner (201) + 1 rejected (409), got ${JSON.stringify(statuses)}`);

    const winnerRes = stop1.status === 201 ? stop1 : stop2;
    const winnerBody = winnerRes.json as { serverComputedPricePaise: string };
    assert.ok(
      BigInt(winnerBody.serverComputedPricePaise) >= 18000n &&
        BigInt(winnerBody.serverComputedPricePaise) <= 30000n,
      `Server price ${winnerBody.serverComputedPricePaise} must ignore fake client price 100`
    );

    // Verify floor clamping on Dutch clock when started 2 minutes in the past under BLOCK enforcement
    const lotC = await createAndInspectLot(3);
    const startDutch2 = await req('POST', '/api/v1/auction/floor/dutch/start', {
      token: auctioneerToken,
      body: {
        floorId: floor2.floorId,
        lotId: lotC.lotId,
        startPricePaise: '24000',
        stepPaise: '2000',
        intervalSec: 2,
      },
    });
    assert.equal(startDutch2.status, 200, startDutch2.text);
    // Rewind dutch_started_at by 120s so raw price would be negative -> MUST clamp at s.19 floor 18000!
    await platformDb.query(
      `UPDATE auction.floors
       SET dutch_started_at = NOW() - INTERVAL '120 seconds'
       WHERE tenant_id = $1 AND floor_id = $2`,
      [fixture.tenantId, floor2.floorId]
    );
    const clampedStop = await req('POST', '/api/v1/auction/floor/dutch/stop', {
      token: buyerToken,
      body: {
        floorId: floor2.floorId,
        lotId: lotC.lotId,
        buyerId: fixture.buyerId,
        boxesRequested: 1,
      },
    });
    assert.equal(clampedStop.status, 201, clampedStop.text);
    const clampedBody = clampedStop.json as { serverComputedPricePaise: string; reachedFloor: boolean };
    assert.equal(clampedBody.serverComputedPricePaise, '18000');
    assert.equal(clampedBody.reachedFloor, true);
  });

  await t.test('P3.4: Scale (600-Lot Morning Pagination), Role-Scoped Passbook/Summary & 92-Day Streaming CSV Reports', async () => {
    // Use a clean isolated tenant so totalOpenCount === 600 exactly
    const scaleFixture = await createIsolatedTenant(platformDb, 'scl');
    const scaleAdmin = scaleFixture.users.find((u) => u.role === 'HARBOUR_ADMIN')!;
    const scaleAdminToken = await signAccessJwt({
      sub: scaleAdmin.userId,
      tenantId: scaleFixture.tenantId,
      role: scaleAdmin.role,
      fullName: scaleAdmin.fullName,
      phoneE164: scaleAdmin.phoneE164,
      entityRefId: scaleAdmin.entityRefId,
    });

    // Bulk-insert 600 inspected open lots for today's IST harbour business day
    const nowIso = new Date().toISOString();
    const todayIst = businessDate(nowIso, 'Asia/Kolkata');
    const batchSize = 100;
    for (let offset = 0; offset < 600; offset += batchSize) {
      const values: string[] = [];
      const params: unknown[] = [];
      for (let i = 0; i < batchSize; i += 1) {
        const idx = offset + i + 1;
        const base = i * 9;
        values.push(
          `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, 10, 10, 100000, 100000, 'OPEN_FOR_AUCTION', 'A_EXPORT', 2.0, $${base + 7}, $${base + 8}, $${base + 9})`
        );
        params.push(
          `LOT-SCL-${String(idx).padStart(4, '0')}`,
          scaleFixture.tenantId,
          `SCL-M-${String(idx).padStart(4, '0')}`,
          `VES-${scaleFixture.tenantId}-01`,
          scaleFixture.fishermanId,
          scaleFixture.speciesId,
          `sig-scl-${idx}`,
          nowIso,
          todayIst
        );
      }
      await platformDb.query(
        `INSERT INTO auction.lots (
          lot_id, tenant_id, lot_code, vessel_id, fisherman_id, species_id,
          total_boxes, available_boxes, net_grams, available_grams,
          status, inspection_grade, core_temp_c, qr_signature, created_at, business_date
        ) VALUES ${values.join(', ')}`,
        params
      );
    }

    // Paginate through GET /api/v1/lots/open?limit=200 until hasMore === false
    const seenIds = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    let reportedTotal = 0;
    do {
      const qs = cursor ? `?limit=200&cursor=${encodeURIComponent(cursor)}` : '?limit=200';
      const pageRes = await req('GET', `/api/v1/lots/open${qs}`, { token: scaleAdminToken });
      assert.equal(pageRes.status, 200, pageRes.text);
      const body = pageRes.json as {
        items: Array<{ lot_id: string }>;
        nextCursor: string | null;
        totalCount: number;
      };
      reportedTotal = body.totalCount;
      for (const item of body.items) {
        assert.equal(seenIds.has(item.lot_id), false, `Duplicate lot ${item.lot_id} across keyset pages`);
        seenIds.add(item.lot_id);
      }
      cursor = body.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);

    assert.equal(reportedTotal, 600);
    assert.equal(seenIds.size, 600, 'Every single one of the 600 morning lots must be reachable via /lots/open');
    assert.equal(pages, 3);

    // Role-scoped fisherman passbook & buyer summary (including cross-user 403 check!)
    const fisherPassbookOk = await req('GET', `/api/v1/fishers/${fixture.fishermanId}/passbook`, {
      token: fisherToken,
    });
    assert.equal(fisherPassbookOk.status, 200, fisherPassbookOk.text);
    const pbBody = fisherPassbookOk.json as {
      totals: { allocationCount: number };
      allocations: { items: unknown[] };
    };
    assert.ok(pbBody.totals.allocationCount >= 1);
    assert.ok(pbBody.allocations.items.length >= 1);

    // Another fisherman MUST receive 403 on someone else's passbook
    const fisherPassbookForbidden = await req('GET', `/api/v1/fishers/${fixture.fishermanId}/passbook`, {
      token: fisher2Token,
    });
    assert.equal(fisherPassbookForbidden.status, 403);

    // Buyer summary OK for own buyerId, 403 for other buyer
    const buyerSummaryOk = await req('GET', `/api/v1/buyers/${fixture.buyerId}/summary`, {
      token: buyerToken,
    });
    assert.equal(buyerSummaryOk.status, 200, buyerSummaryOk.text);
    const bsBody = buyerSummaryOk.json as {
      totals: { purchaseCount: number };
      purchases: { items: unknown[] };
    };
    assert.ok(bsBody.totals.purchaseCount >= 1);
    assert.ok(bsBody.purchases.items.length >= 1);

    const buyerSummaryForbidden = await req('GET', `/api/v1/buyers/${fixture.buyerId}/summary`, {
      token: buyer2Token,
    });
    assert.equal(buyerSummaryForbidden.status, 403);

    // Reports: >92-day range rejected with 400; valid range paginated JSON; CSV streams RFC 4180
    const tooLongReport = await req(
      'GET',
      '/api/v1/reports/daily-auction?from=2026-01-01&to=2026-06-01',
      { token: accountantToken }
    );
    assert.equal(tooLongReport.status, 400, tooLongReport.text);

    const validJsonReport = await req(
      'GET',
      '/api/v1/reports/daily-auction?from=2026-06-01&to=2026-06-30&page=1&pageSize=25',
      { token: accountantToken }
    );
    assert.equal(validJsonReport.status, 200, validJsonReport.text);
    const rJson = validJsonReport.json as {
      dateRange: { fromDate: string; toDate: string; spanDays: number };
      pagination: { page: number; pageSize: number };
    };
    assert.equal(rJson.dateRange.fromDate, '2026-06-01');
    assert.equal(rJson.dateRange.toDate, '2026-06-30');
    assert.equal(rJson.pagination.pageSize, 25);

    const csvReport = await req(
      'GET',
      '/api/v1/reports/daily-auction?from=2026-06-01&to=2026-06-30&format=csv',
      { token: accountantToken }
    );
    assert.equal(csvReport.status, 200, csvReport.text);
    assert.match(csvReport.headers.get('content-type') ?? '', /text\/csv/i);
    assert.equal(csvReport.headers.get('x-report-business-range'), '2026-06-01..2026-06-30');
    assert.ok(csvReport.text.includes('allocationId'));
    assert.ok(csvReport.text.includes('hammerPaise'));
  });
});
