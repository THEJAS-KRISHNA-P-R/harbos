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

  await t.test('P3.5: Hammer Winning-Bid Matching, Audited Override, Clock Skew & 5x Concurrent Dutch Stops', async () => {
    const f5 = await createIsolatedTenant(platformDb, 'p35');
    const uAdmin = f5.users.find((u) => u.role === 'HARBOUR_ADMIN')!;
    const uAuct = f5.users.find((u) => u.role === 'LICENSED_AUCTIONEER')!;
    const uWeigh = f5.users.find((u) => u.role === 'WEIGHING_OPERATOR')!;
    const uInsp = f5.users.find((u) => u.role === 'AUTHORIZED_INSPECTOR')!;
    const uBuyer = f5.users.find((u) => u.role === 'WHOLESALE_BUYER')!;

    const sign5 = (u: typeof uAdmin) =>
      signAccessJwt({
        sub: u.userId,
        tenantId: f5.tenantId,
        role: u.role,
        fullName: u.fullName,
        phoneE164: u.phoneE164,
        entityRefId: u.entityRefId,
      });

    const tAdmin = await sign5(uAdmin);
    const tAuct = await sign5(uAuct);
    const tWeigh = await sign5(uWeigh);
    const tInsp = await sign5(uInsp);
    const tBuyer1 = await sign5(uBuyer);
    const floor1 = `FLR-${f5.tenantId}-01`;
    const vessel1 = `VES-${f5.tenantId}-01`;
    const licence1 = `LIC-${f5.tenantId}-01`;

    // Add 4 more buyers for a 5-buyer concurrent Dutch stop storm
    const extraBuyers: Array<{ buyerId: string; token: string }> = [];
    for (let i = 2; i <= 5; i += 1) {
      const bId = `BUY-${f5.tenantId}-0${i}`;
      const accId = `ACC-BUY-REC-${bId}`;
      await platformDb.query(
        `INSERT INTO ledger.accounts (account_id, tenant_id, kind, code, name_en, owner_entity_id, balance_paise)
         VALUES ($1, $2, 'BUYER_RECEIVABLE', $3, $4, $5, 0)`,
        [accId, f5.tenantId, `120${i}-BUY`, `Buyer ${i} Rec`, bId]
      );
      await platformDb.query(
        `INSERT INTO harbour.buyers (
          buyer_id, tenant_id, buyer_name, paddle_no, gstin,
          export_reg_no, escrow_balance_paise, approved_credit_paise,
          unsettled_payables_paise, active_holds_paise, receivable_account_id
         ) VALUES ($1, $2, $3, $4, '32CCCCC0000C1Z5', $5, 50000000, 10000000, 0, 0, $6)`,
        [bId, f5.tenantId, `Concurrent Buyer ${i}`, 910 + i, `MPEDA-C${i}`, accId]
      );
      const tok = await signAccessJwt({
        sub: `usr-${f5.tenantId}-b${i}`,
        tenantId: f5.tenantId,
        role: 'WHOLESALE_BUYER',
        fullName: `Concurrent Buyer ${i}`,
        phoneE164: `+91990000190${i}`,
        entityRefId: bId,
      });
      extraBuyers.push({ buyerId: bId, token: tok });
    }

    async function makeLot5(boxes = 4): Promise<string> {
      const c = await req('POST', '/api/v1/lots', {
        token: tWeigh,
        body: {
          vesselId: vessel1,
          speciesId: f5.speciesId,
          totalBoxes: boxes,
          netGrams: String(boxes * 10000),
          weightSource: 'BLE_SCALE',
        },
      });
      assert.equal(c.status, 201, c.text);
      const { lotId } = c.json as { lotId: string };
      const ins = await req('POST', `/api/v1/lots/${lotId}/inspect`, {
        token: tInsp,
        body: { grade: 'A_EXPORT', coreTempC: 1.8, notes: 'Fresh' },
      });
      assert.equal(ins.status, 200, ins.text);
      return lotId;
    }

    // 1. HYBRID_REMOTE: hammer MUST match winning bid unless overrideReason is supplied & audited
    const hybridLotId = await makeLot5(4);
    const setHybrid = await req('POST', '/api/v1/auction/floor/active-lot', {
      token: tAuct,
      body: { floorId: floor1, lotId: hybridLotId, auctionMode: 'HYBRID_REMOTE', minBidIncrementPaise: '1000' },
    });
    assert.equal(setHybrid.status, 200, setHybrid.text);

    // Hammer with NO winning bid and NO overrideReason -> 409 HAMMER_BID_MISMATCH
    const noBidHammer = await req('POST', `/api/v1/lots/${hybridLotId}/allocate`, {
      token: tAuct,
      headers: { 'idempotency-key': `nobid-${crypto.randomUUID()}` },
      body: {
        sessionId: f5.sessionId,
        fencingToken: 10,
        auctionMode: 'HYBRID_REMOTE',
        auctioneerLicenceId: licence1,
        buyerId: f5.buyerId,
        boxesRequested: 1,
        pricePerKgPaise: '24000',
      },
    });
    assert.equal(noBidHammer.status, 409, noBidHammer.text);
    assert.equal((noBidHammer.json as { error: { code: string } }).error.code, 'HAMMER_BID_MISMATCH');

    // Place winning bid by Buyer 2 @ 25000 paise/kg
    const winBid = await req('POST', '/api/v1/auction/floor/bid', {
      token: extraBuyers[0]!.token,
      body: {
        floorId: floor1,
        lotId: hybridLotId,
        buyerId: extraBuyers[0]!.buyerId,
        boxesRequested: 2,
        pricePerKgPaise: '25000',
      },
    });
    assert.equal(winBid.status, 201, winBid.text);

    // Hammer mismatched buyer/price without overrideReason -> 409 HAMMER_BID_MISMATCH
    const mismatchHammer = await req('POST', `/api/v1/lots/${hybridLotId}/allocate`, {
      token: tAuct,
      headers: { 'idempotency-key': `mismatch-${crypto.randomUUID()}` },
      body: {
        sessionId: f5.sessionId,
        fencingToken: 10,
        auctionMode: 'HYBRID_REMOTE',
        auctioneerLicenceId: licence1,
        buyerId: f5.buyerId,
        boxesRequested: 1,
        pricePerKgPaise: '24000',
      },
    });
    assert.equal(mismatchHammer.status, 409, mismatchHammer.text);
    assert.equal((mismatchHammer.json as { error: { code: string } }).error.code, 'HAMMER_BID_MISMATCH');

    // Hammer matching winning buyer + price -> 201 OK
    const exactHammer = await req('POST', `/api/v1/lots/${hybridLotId}/allocate`, {
      token: tAuct,
      headers: { 'idempotency-key': `exact-${crypto.randomUUID()}` },
      body: {
        sessionId: f5.sessionId,
        fencingToken: 10,
        auctionMode: 'HYBRID_REMOTE',
        auctioneerLicenceId: licence1,
        buyerId: extraBuyers[0]!.buyerId,
        boxesRequested: 2,
        pricePerKgPaise: '25000',
      },
    });
    assert.equal(exactHammer.status, 201, exactHammer.text);

    // Hammer with explicit auctioneer overrideReason -> 201 OK + HAMMER_BID_OVERRIDE audit log persisted
    const overrideHammer = await req('POST', `/api/v1/lots/${hybridLotId}/allocate`, {
      token: tAuct,
      headers: { 'idempotency-key': `override-${crypto.randomUUID()}` },
      body: {
        sessionId: f5.sessionId,
        fencingToken: 10,
        auctionMode: 'HYBRID_REMOTE',
        auctioneerLicenceId: licence1,
        buyerId: f5.buyerId,
        boxesRequested: 1,
        pricePerKgPaise: '26000',
        overrideReason: 'Floor buyer raised hand before remote bid settled on pit',
      },
    });
    assert.equal(overrideHammer.status, 201, overrideHammer.text);
    const ovAllocId = (overrideHammer.json as { allocationId: string }).allocationId;

    const auditRow = await platformDb.query<{ action_code: string; target_id: string }>(
      `SELECT action_code, target_id FROM core.audit_logs
       WHERE tenant_id = $1 AND action_code = 'HAMMER_BID_OVERRIDE' AND target_id = $2`,
      [f5.tenantId, ovAllocId]
    );
    assert.equal(auditRow.rows.length, 1, 'Expected HAMMER_BID_OVERRIDE audit log row');

    const allocMeta = await platformDb.query<{ hammer_override_reason: string | null }>(
      `SELECT hammer_override_reason FROM auction.sale_allocations WHERE allocation_id = $1`,
      [ovAllocId]
    );
    assert.match(allocMeta.rows[0]?.hammer_override_reason ?? '', /Floor buyer raised hand/);

    // 2. Clock Skew & 5-Way Concurrent Dutch Clock Race
    const dutchLotId = await makeLot5(4);
    const startDutch = await req('POST', '/api/v1/auction/floor/dutch/start', {
      token: tAuct,
      body: {
        floorId: floor1,
        lotId: dutchLotId,
        startPricePaise: '40000',
        stepPaise: '2000',
        intervalSec: 5,
        floorPricePaise: '18000',
      },
    });
    assert.equal(startDutch.status, 200, startDutch.text);

    // Simulate client clock skew: server authoritative dutch_started_at is 15s ago (= 3 ticks -> 40000 - 6000 = 34000 paise/kg)
    await platformDb.query(
      `UPDATE auction.floors
       SET dutch_started_at = NOW() - INTERVAL '15 seconds'
       WHERE tenant_id = $1 AND floor_id = $2`,
      [f5.tenantId, floor1]
    );

    const floorSnap = await req('GET', `/api/v1/auction/floor?floorId=${encodeURIComponent(floor1)}`, {
      token: tBuyer1,
    });
    assert.equal(floorSnap.status, 200, floorSnap.text);
    const snapJson = floorSnap.json as {
      serverTimeIso: string;
      dutchStartedAtIso: string | null;
      currentDutchPricePaise: string | null;
    };
    assert.ok(snapJson.serverTimeIso, 'Floor snapshot must include serverTimeIso for client offset rendering');
    assert.ok(snapJson.dutchStartedAtIso, 'Floor snapshot must include authoritative dutchStartedAtIso');
    assert.ok(snapJson.currentDutchPricePaise, 'Floor snapshot must include server-computed currentDutchPricePaise');
    assert.ok(BigInt(snapJson.currentDutchPricePaise) <= 34000n);
    assert.ok(BigInt(snapJson.currentDutchPricePaise) >= 18000n);

    // Fire 5 simultaneous Dutch stop requests with bogus client prices
    const allBuyers = [
      { buyerId: f5.buyerId, token: tBuyer1 },
      ...extraBuyers,
    ];
    const stopResults = await Promise.all(
      allBuyers.map((b, idx) =>
        req('POST', '/api/v1/auction/floor/dutch/stop', {
          token: b.token,
          body: {
            floorId: floor1,
            lotId: dutchLotId,
            buyerId: b.buyerId,
            boxesRequested: 2,
            pricePerKgPaise: String(100 + idx), // client-supplied price MUST be ignored
          },
        })
      )
    );

    const winners = stopResults.filter((r) => r.status === 201);
    const losers = stopResults.filter((r) => r.status === 409);
    assert.equal(winners.length, 1, `Exactly 1 buyer must win Dutch stop, got ${winners.length}`);
    assert.equal(losers.length, 4, `Exactly 4 buyers must receive 409, got ${losers.length}`);

    const dutchWinner = winners[0]!.json as {
      winningBid: { buyerId: string };
      serverComputedPricePaise: string;
      elapsedTicks: number;
    };
    assert.ok(dutchWinner.elapsedTicks >= 3);
    assert.ok(
      BigInt(dutchWinner.serverComputedPricePaise) >= 18000n &&
        BigInt(dutchWinner.serverComputedPricePaise) <= 34000n
    );

    // Hammering DUTCH_CLOCK with wrong price without override MUST fail (409)
    const badDutchHammer = await req('POST', `/api/v1/lots/${dutchLotId}/allocate`, {
      token: tAuct,
      headers: { 'idempotency-key': `baddutch-${crypto.randomUUID()}` },
      body: {
        sessionId: f5.sessionId,
        fencingToken: 10,
        auctionMode: 'DUTCH_CLOCK',
        auctioneerLicenceId: licence1,
        buyerId: dutchWinner.winningBid.buyerId,
        boxesRequested: 2,
        pricePerKgPaise: '19000',
      },
    });
    assert.equal(badDutchHammer.status, 409, badDutchHammer.text);

    // Hammering DUTCH_CLOCK matching atomic winner & server price succeeds (201)
    const okDutchHammer = await req('POST', `/api/v1/lots/${dutchLotId}/allocate`, {
      token: tAuct,
      headers: { 'idempotency-key': `okdutch-${crypto.randomUUID()}` },
      body: {
        sessionId: f5.sessionId,
        fencingToken: 10,
        auctionMode: 'DUTCH_CLOCK',
        auctioneerLicenceId: licence1,
        buyerId: dutchWinner.winningBid.buyerId,
        boxesRequested: 2,
        pricePerKgPaise: dutchWinner.serverComputedPricePaise,
      },
    });
    assert.equal(okDutchHammer.status, 201, okDutchHammer.text);

    // Keep unused token variable referenced
    assert.ok(tAdmin.length > 0);
  });

  await t.test('P3.6: Fisher Bonus Escrow Annual Release — Configurable Schedule, Two-Person Approval, Payout Batch & Statutory Report', async () => {
    const f6 = await createIsolatedTenant(platformDb, 'p36');
    const uAdmin = f6.users.find((u) => u.role === 'HARBOUR_ADMIN')!;
    const uAcct = f6.users.find((u) => u.role === 'ACCOUNTANT')!;
    const uAuct = f6.users.find((u) => u.role === 'LICENSED_AUCTIONEER')!;
    const uWeigh = f6.users.find((u) => u.role === 'WEIGHING_OPERATOR')!;
    const uInsp = f6.users.find((u) => u.role === 'AUTHORIZED_INSPECTOR')!;

    const sign6 = (u: typeof uAdmin) =>
      signAccessJwt({
        sub: u.userId,
        tenantId: f6.tenantId,
        role: u.role,
        fullName: u.fullName,
        phoneE164: u.phoneE164,
        entityRefId: u.entityRefId,
      });

    const tAdmin = await sign6(uAdmin);
    const tAcct = await sign6(uAcct);
    const tAuct = await sign6(uAuct);
    const tWeigh = await sign6(uWeigh);
    const tInsp = await sign6(uInsp);

    // 1. Create, inspect, and sell a lot so FISHERMAN_BONUS_ESCROW accrues real ledger funds
    const lotRes = await req('POST', '/api/v1/lots', {
      token: tWeigh,
      body: {
        vesselId: `VES-${f6.tenantId}-01`,
        speciesId: f6.speciesId,
        totalBoxes: 5,
        netGrams: '50000',
        weightSource: 'BLE_SCALE',
      },
    });
    assert.equal(lotRes.status, 201, lotRes.text);
    const { lotId } = lotRes.json as { lotId: string };
    const inspRes = await req('POST', `/api/v1/lots/${lotId}/inspect`, {
      token: tInsp,
      body: { grade: 'A_EXPORT', coreTempC: 1.5, notes: 'Prime catch' },
    });
    assert.equal(inspRes.status, 200, inspRes.text);

    // 50 kg @ 100000 paise/kg = 5,000,000 paise hammer -> 5% commission = 250,000 -> 40% bonus escrow = 100,000 paise!
    const saleRes = await req('POST', `/api/v1/lots/${lotId}/allocate`, {
      token: tAuct,
      headers: { 'idempotency-key': `bon-sale-${crypto.randomUUID()}` },
      body: {
        sessionId: f6.sessionId,
        fencingToken: 10,
        auctionMode: 'PHYSICAL_SHOUT',
        auctioneerLicenceId: `LIC-${f6.tenantId}-01`,
        buyerId: f6.buyerId,
        boxesRequested: 5,
        pricePerKgPaise: '100000',
      },
    });
    assert.equal(saleRes.status, 201, saleRes.text);
    assert.equal((saleRes.json as { bonusEscrowPaise: string }).bonusEscrowPaise, '100000');

    // 2. Configure tenant annual bonus release month (default 8 -> update to 9)
    const schedRes = await req('PATCH', '/api/v1/bonus-escrow-releases/schedule', {
      token: tAdmin,
      body: { releaseMonth: 9 },
    });
    assert.equal(schedRes.status, 200, schedRes.text);
    assert.equal((schedRes.json as { releaseMonth: number }).releaseMonth, 9);

    // 3. List overview confirms 100,000 paise accrued in escrow & schedule month 9
    const listBefore = await req('GET', '/api/v1/bonus-escrow-releases', { token: tAcct });
    assert.equal(listBefore.status, 200, listBefore.text);
    const beforeJson = listBefore.json as {
      schedule: { releaseMonth: number };
      eligibleSummary: { fishermanCount: number; totalEscrowPaise: string };
    };
    assert.equal(beforeJson.schedule.releaseMonth, 9);
    assert.equal(beforeJson.eligibleSummary.fishermanCount, 1);
    assert.equal(beforeJson.eligibleSummary.totalEscrowPaise, '100000');

    // 4. Key 1 proposal by Accountant
    const proposeRes = await req('POST', '/api/v1/bonus-escrow-releases', {
      token: tAcct,
      body: { releaseLabel: 'Onam 2026 Fisher Bonus Release', releaseYear: 2026, releaseMonth: 9 },
    });
    assert.equal(proposeRes.status, 201, proposeRes.text);
    const propJson = proposeRes.json as {
      releaseId: string;
      releaseCode: string;
      status: string;
      totalAmountPaise: string;
      fishermanCount: number;
    };
    assert.equal(propJson.status, 'PENDING_SECOND_APPROVAL');
    assert.equal(propJson.totalAmountPaise, '100000');
    assert.equal(propJson.fishermanCount, 1);

    // 5. Same operator (Accountant) self-approving Key 2 MUST be blocked (403 DUAL_OPERATOR_REQUIRED)
    const selfApprove = await req('POST', `/api/v1/bonus-escrow-releases/${propJson.releaseId}/approve`, {
      token: tAcct,
      body: { approvalNote: 'Self approval attempt' },
    });
    assert.equal(selfApprove.status, 403, selfApprove.text);
    assert.equal((selfApprove.json as { error: { code: string } }).error.code, 'DUAL_OPERATOR_REQUIRED');

    // 6. Distinct second operator (Harbour Admin) approves -> posts balanced BONUS_RELEASE + PAYOUT_BATCH journals
    const approveRes = await req('POST', `/api/v1/bonus-escrow-releases/${propJson.releaseId}/approve`, {
      token: tAdmin,
      body: { approvalNote: 'Verified against annual welfare board muster' },
    });
    assert.equal(approveRes.status, 200, approveRes.text);
    const appJson = approveRes.json as {
      releaseId: string;
      status: string;
      totalAmountPaise: string;
      journalId: string;
      payoutBatchId: string;
      payoutBatchCode: string;
    };
    assert.equal(appJson.status, 'APPROVED_PAID');
    assert.equal(appJson.totalAmountPaise, '100000');
    assert.ok(appJson.journalId.startsWith('JRN-BON-'));
    assert.ok(appJson.payoutBatchId.startsWith('BATCH-'));

    // 7. Verify fisher's bonus escrow balance is now 0, and unrelated morning payable (4,750,000 paise) is STILL untouched!
    const acctBals = await platformDb.query<{ kind: string; balance_paise: string }>(
      `SELECT kind, balance_paise::text AS balance_paise
       FROM ledger.accounts
       WHERE tenant_id = $1 AND owner_entity_id = $2`,
      [f6.tenantId, f6.fishermanId]
    );
    const bonusBal = acctBals.rows.find((r) => r.kind === 'FISHERMAN_BONUS_ESCROW')?.balance_paise;
    const payableBal = acctBals.rows.find((r) => r.kind === 'FISHERMAN_PAYABLE')?.balance_paise;
    assert.equal(bonusBal, '0', 'Bonus escrow balance must drop to 0 after release');
    assert.equal(payableBal, '4750000', 'Unrelated morning fish-sale payable must remain intact');

    // 8. Verify SHA-256 ledger chain integrity
    const verifyRes = await req('GET', '/api/v1/ledger/verify', { token: tAcct });
    assert.equal(verifyRes.status, 200, verifyRes.text);
    assert.equal((verifyRes.json as { verified: boolean }).verified, true);

    // 9. Download server-side corporate payout CSV file for the bonus payout batch
    const bankFileRes = await req(
      'GET',
      `/api/v1/payout-batches/${appJson.payoutBatchId}/file?format=FEDERAL_BANK`,
      { token: tAcct }
    );
    assert.equal(bankFileRes.status, 200, bankFileRes.text);
    assert.equal(bankFileRes.headers.get('x-payout-batch-total-paise'), '100000');
    assert.ok(bankFileRes.text.includes('1000.00'), 'Bank CSV should contain ₹1000.00 bonus payout');

    // 10. Statutory Bonus Escrow Release Report (JSON & CSV)
    const todayIst = businessDate(new Date().toISOString(), 'Asia/Kolkata');
    const repJson = await req(
      'GET',
      `/api/v1/reports/bonus-escrow-release?from=${todayIst}&to=${todayIst}`,
      { token: tAcct }
    );
    assert.equal(repJson.status, 200, repJson.text);
    const rj = repJson.json as {
      reportType: string;
      summary: { approvedRunsCount: number; totalApprovedPaidPaise: string };
      rows: Array<{ releaseCode: string; amountPaise: string; payoutBatchCode: string }>;
    };
    assert.equal(rj.reportType, 'bonus-escrow-release');
    assert.equal(rj.summary.approvedRunsCount, 1);
    assert.equal(rj.summary.totalApprovedPaidPaise, '100000');
    assert.equal(rj.rows.length, 1);
    assert.equal(rj.rows[0]!.payoutBatchCode, appJson.payoutBatchCode);

    const repCsv = await req(
      'GET',
      `/api/v1/reports/bonus-escrow-release?from=${todayIst}&to=${todayIst}&format=csv`,
      { token: tAcct }
    );
    assert.equal(repCsv.status, 200, repCsv.text);
    assert.match(repCsv.headers.get('content-type') ?? '', /text\/csv/i);
    assert.ok(repCsv.text.includes(propJson.releaseCode));
    assert.ok(repCsv.text.includes(appJson.payoutBatchCode));
  });
});

