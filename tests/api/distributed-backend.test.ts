import assert from 'node:assert/strict';
import { describe, it, before, after } from 'node:test';
import http from 'node:http';
import crypto from 'node:crypto';
import { createApiApp } from '@server/app.ts';
import { signAccessJwt } from '@server/platform/auth.ts';
import {
  dispatchExternalPgNotifyPayload,
  publishDurableHarbourRealtimeEvent,
  subscribeTenantRealtimeEvents,
  type HarbourRealtimeEvent,
} from '@server/modules/realtime/index.ts';
import { withPlatform, type DbPort } from '@server/ports/db.ts';
import { bootstrapTestDatabase } from '../helpers/pg-bootstrap.ts';
import { createIsolatedTenant } from '../helpers/fixtures.ts';

async function readSseReplay(
  url: string,
  token: string,
  lastEventId: string,
  expectedCount: number,
  timeoutMs = 5_000
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let text = '';
  try {
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        'Last-Event-ID': lastEventId,
      },
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    const reader = res.body?.getReader();
    assert.ok(reader);
    const decoder = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      const frameCount = (text.match(/^event:/gm) ?? []).length;
      if (frameCount >= expectedCount) {
        controller.abort();
        break;
      }
    }
  } catch (err) {
    if (!(err instanceof Error && err.name === 'AbortError')) {
      throw err;
    }
  } finally {
    clearTimeout(timer);
  }
  return text;
}

describe('Distributed Production Backend: Persistent Floor Holds, Leader Leases, PG Replay, QR Crypto, Savepoint Sync & Outbox DLQ', () => {
  let db: DbPort;
  let platformDb: DbPort;
  let closeDb: () => Promise<void>;
  let server: http.Server;
  let baseUrl = '';

  before(async () => {
    const bootstrapped = await bootstrapTestDatabase();
    db = bootstrapped.db;
    platformDb = bootstrapped.platformDb;
    closeDb = bootstrapped.close;

    const app = createApiApp(db, undefined, platformDb, db);
    server = app.listen(0);
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeDb();
  });

  async function resolveTenantRefs(prefix: string) {
    const iso = await createIsolatedTenant(platformDb, prefix);
    const admin = iso.users.find((u) => u.role === 'HARBOUR_ADMIN') ?? iso.users[0]!;
    const refs = await withPlatform(platformDb, async (tx) => {
      const [vRes, lRes] = await Promise.all([
        tx.query<{ vessel_id: string }>(
          `SELECT vessel_id FROM harbour.vessels WHERE tenant_id = $1 ORDER BY has_active_society_loan ASC, vessel_id ASC LIMIT 1`,
          [iso.tenantId]
        ),
        tx.query<{ licence_id: string }>(
          `SELECT licence_id FROM harbour.auctioneer_licences WHERE tenant_id = $1 AND status = 'ACTIVE' ORDER BY licence_id ASC LIMIT 1`,
          [iso.tenantId]
        ),
      ]);
      return {
        vesselId: vRes.rows[0]!.vessel_id,
        licenceId: lRes.rows[0]!.licence_id,
      };
    });
    return {
      ...iso,
      adminUserId: admin.userId,
      vesselId: refs.vesselId,
      licenceId: refs.licenceId,
    };
  }

  it('1. Persists auction floor state in PostgreSQL and enforces atomic buyer escrow holds across bid, over-limit block, cancel, and hammer settlement', async () => {
    const iso = await resolveTenantRefs('floorholds');
    const adminToken = await signAccessJwt({
      sub: iso.adminUserId,
      tenantId: iso.tenantId,
      role: 'HARBOUR_ADMIN',
      fullName: 'Harbour Admin',
      phoneE164: '+919447110001',
    });

    // Constrain buyer credit to exactly ₹1,00,000 (10_000_000 paise) so holds are tested tightly
    await withPlatform(platformDb, async (tx) => {
      await tx.query(
        `UPDATE harbour.buyers
         SET escrow_balance_paise = 10000000, approved_credit_paise = 0,
             unsettled_payables_paise = 0, active_holds_paise = 0
         WHERE tenant_id = $1 AND buyer_id = $2`,
        [iso.tenantId, iso.buyerId]
      );
    });

    // Create & inspect two 100kg (4-box) lots
    const makeReadyLot = async (suffix: string) => {
      const lotRes = await fetch(`${baseUrl}/api/v1/lots`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({
          vesselId: iso.vesselId,
          speciesId: iso.speciesId,
          totalBoxes: 4,
          netGrams: 100000,
          coreTempC: 1.5,
          weightSource: 'BLE_SCALE',
        }),
      });
      assert.equal(lotRes.status, 201, `create lot ${suffix} failed`);
      const lot = (await lotRes.json()) as { lotId: string; lotCode: string; qrSignature: string };

      const inspRes = await fetch(`${baseUrl}/api/v1/lots/${lot.lotId}/inspect`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({
          grade: 'A_EXPORT',
          coreTempC: 1.5,
          notes: 'Export grade verified',
          overrideReason: 'Admin test release',
        }),
      });
      assert.equal(inspRes.status, 200);
      return lot;
    };

    const lotA = await makeReadyLot('A');
    const lotB = await makeReadyLot('B');

    // Set Lot A active on the persistent floor
    const activeRes = await fetch(`${baseUrl}/api/v1/auction/floor/active-lot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ lotId: lotA.lotId, auctionMode: 'HYBRID_REMOTE' }),
    });
    assert.equal(activeRes.status, 200);

    // Place a ₹70,000 bid on Lot A (100kg * ₹700/kg = 7,000,000 paise) -> reserves active_holds_paise
    const bidARes = await fetch(`${baseUrl}/api/v1/auction/floor/bid`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        lotId: lotA.lotId,
        buyerId: iso.buyerId,
        boxesRequested: 4,
        pricePerKgPaise: '70000',
      }),
    });
    assert.equal(bidARes.status, 201);
    const bidABody = (await bidARes.json()) as {
      bid: { bidId: string; holdPaise: string };
      buyerActiveHoldsPaise: string;
    };
    assert.equal(bidABody.bid.holdPaise, '7000000');
    assert.equal(bidABody.buyerActiveHoldsPaise, '7000000');

    // Attempting a ₹50,000 bid on Lot B simultaneously MUST fail (only ₹30,000 unencumbered left!)
    const overLimitRes = await fetch(`${baseUrl}/api/v1/auction/floor/bid`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        lotId: lotB.lotId,
        buyerId: iso.buyerId,
        boxesRequested: 4,
        pricePerKgPaise: '50000',
      }),
    });
    assert.equal(overLimitRes.status, 409, 'Active escrow hold must block double-leveraging credit across lots');

    // Re-bidding higher (₹80,000) on Lot A replaces prior ₹70,000 hold instead of stacking to ₹1,50,000!
    const raiseRes = await fetch(`${baseUrl}/api/v1/auction/floor/bid`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        lotId: lotA.lotId,
        buyerId: iso.buyerId,
        boxesRequested: 4,
        pricePerKgPaise: '80000',
      }),
    });
    assert.equal(raiseRes.status, 201);
    const raiseBody = (await raiseRes.json()) as {
      bid: { bidId: string; holdPaise: string };
      buyerActiveHoldsPaise: string;
    };
    assert.equal(raiseBody.buyerActiveHoldsPaise, '8000000');

    // Verify GET /api/v1/auction/floor reads persisted PostgreSQL bids cleanly
    const floorGetRes = await fetch(`${baseUrl}/api/v1/auction/floor`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(floorGetRes.status, 200);
    const floorState = (await floorGetRes.json()) as {
      activeLotId: string;
      bids: Array<{ bidId: string; pricePerKgPaise: string }>;
    };
    assert.equal(floorState.activeLotId, lotA.lotId);
    assert.equal(floorState.bids.length, 1);
    assert.equal(floorState.bids[0]!.bidId, raiseBody.bid.bidId);

    // Cancel bid on Lot A -> releases active_holds_paise back to 0!
    const cancelRes = await fetch(`${baseUrl}/api/v1/auction/floor/bids/${raiseBody.bid.bidId}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(cancelRes.status, 200);
    const cancelBody = (await cancelRes.json()) as { releasedHoldPaise: string; buyerActiveHoldsPaise: string };
    assert.equal(cancelBody.releasedHoldPaise, '8000000');
    assert.equal(cancelBody.buyerActiveHoldsPaise, '0');

    // Place a ₹95,000 bid on Lot A (95% of entire credit) and drop the hammer -> hold releases inside allocateLotSale!
    const fullBidRes = await fetch(`${baseUrl}/api/v1/auction/floor/bid`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        lotId: lotA.lotId,
        buyerId: iso.buyerId,
        boxesRequested: 4,
        pricePerKgPaise: '95000',
      }),
    });
    assert.equal(fullBidRes.status, 201);

    const allocRes = await fetch(`${baseUrl}/api/v1/lots/${lotA.lotId}/allocate`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${adminToken}`,
        'idempotency-key': `IDEM-HOLD-SETTLE-${crypto.randomUUID()}`,
      },
      body: JSON.stringify({
        sessionId: iso.sessionId,
        auctionMode: 'HYBRID_REMOTE',
        auctioneerLicenceId: iso.licenceId,
        buyerId: iso.buyerId,
        boxesRequested: 4,
        pricePerKgPaise: '95000',
        fencingToken: 1,
      }),
    });
    assert.equal(allocRes.status, 201, 'Winning buyer hold must auto-release inside allocateLotSale');

    const holdsAfterHammer = await withPlatform(platformDb, async (tx) => {
      const r = await tx.query<{ active_holds_paise: string }>(
        `SELECT active_holds_paise::text AS active_holds_paise FROM harbour.buyers WHERE tenant_id = $1 AND buyer_id = $2`,
        [iso.tenantId, iso.buyerId]
      );
      return r.rows[0]?.active_holds_paise;
    });
    assert.equal(holdsAfterHammer, '0');
  });

  it('2. Enforces distributed session leader lease renewal, contention 409, failover fencing rotation, stale tablet rejection, and session close summary', async () => {
    const iso = await resolveTenantRefs('leasefence');
    const adminToken = await signAccessJwt({
      sub: iso.adminUserId,
      tenantId: iso.tenantId,
      role: 'HARBOUR_ADMIN',
      fullName: 'Harbour Admin',
      phoneE164: '+919447110002',
    });

    // Acquire lease on TAB-A (forceTakeover=true to take over from seeded initial leader)
    const electARes = await fetch(`${baseUrl}/api/v1/auction/sessions/${iso.sessionId}/lease`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ deviceId: 'TAB-PIT-A', leaseTtlSec: 120, forceTakeover: true }),
    });
    assert.equal(electARes.status, 200);
    const leaseA = (await electARes.json()) as { action: string; fencingToken: number; leaderDeviceId: string };
    assert.equal(leaseA.leaderDeviceId, 'TAB-PIT-A');
    assert.ok(leaseA.fencingToken >= 2);

    // Same device renews -> keeps same fencingToken
    const renewARes = await fetch(`${baseUrl}/api/v1/auction/sessions/${iso.sessionId}/lease`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ deviceId: 'TAB-PIT-A', leaseTtlSec: 120, forceTakeover: false }),
    });
    assert.equal(renewARes.status, 200);
    const renewed = (await renewARes.json()) as { action: string; fencingToken: number };
    assert.equal(renewed.action, 'RENEWED');
    assert.equal(renewed.fencingToken, leaseA.fencingToken);

    // Competing device TAB-B without forceTakeover -> 409 LEASE_HELD_BY_ANOTHER_DEVICE
    const conflictBRes = await fetch(`${baseUrl}/api/v1/auction/sessions/${iso.sessionId}/lease`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ deviceId: 'TAB-PIT-B', leaseTtlSec: 120, forceTakeover: false }),
    });
    assert.equal(conflictBRes.status, 409);
    const conflictBody = (await conflictBRes.json()) as { error: { code: string } };
    assert.equal(conflictBody.error.code, 'LEASE_HELD_BY_ANOTHER_DEVICE');

    // TAB-B failover takeover -> bumps fencing_token monotonically
    const takeoverBRes = await fetch(`${baseUrl}/api/v1/auction/sessions/${iso.sessionId}/lease`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ deviceId: 'TAB-PIT-B', leaseTtlSec: 120, forceTakeover: true }),
    });
    assert.equal(takeoverBRes.status, 200);
    const leaseB = (await takeoverBRes.json()) as { action: string; fencingToken: number };
    assert.equal(leaseB.action, 'TAKEOVER');
    assert.equal(leaseB.fencingToken, leaseA.fencingToken + 1);

    // Create & inspect a lot, verify stale TAB-A token fails (409), fresh TAB-B token commits (201)
    const lotRes = await fetch(`${baseUrl}/api/v1/lots`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        vesselId: iso.vesselId,
        speciesId: iso.speciesId,
        totalBoxes: 2,
        netGrams: 50000,
        coreTempC: 1.4,
        weightSource: 'BLE_SCALE',
      }),
    });
    const lot = (await lotRes.json()) as { lotId: string };
    await fetch(`${baseUrl}/api/v1/lots/${lot.lotId}/inspect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ grade: 'A_EXPORT', coreTempC: 1.4, overrideReason: 'Admin verify' }),
    });

    const staleAlloc = await fetch(`${baseUrl}/api/v1/lots/${lot.lotId}/allocate`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${adminToken}`,
        'idempotency-key': `IDEM-STALE-${crypto.randomUUID()}`,
      },
      body: JSON.stringify({
        sessionId: iso.sessionId,
        auctionMode: 'PHYSICAL_SHOUT',
        auctioneerLicenceId: iso.licenceId,
        buyerId: iso.buyerId,
        boxesRequested: 2,
        pricePerKgPaise: '68000',
        fencingToken: leaseA.fencingToken,
      }),
    });
    assert.equal(staleAlloc.status, 409);

    const freshAlloc = await fetch(`${baseUrl}/api/v1/lots/${lot.lotId}/allocate`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${adminToken}`,
        'idempotency-key': `IDEM-FRESH-${crypto.randomUUID()}`,
      },
      body: JSON.stringify({
        sessionId: iso.sessionId,
        auctionMode: 'PHYSICAL_SHOUT',
        auctioneerLicenceId: iso.licenceId,
        buyerId: iso.buyerId,
        boxesRequested: 2,
        pricePerKgPaise: '68000',
        fencingToken: leaseB.fencingToken,
      }),
    });
    assert.equal(freshAlloc.status, 201);

    // Close session and inspect clearing summary
    const closeRes = await fetch(`${baseUrl}/api/v1/auction/sessions/${iso.sessionId}/close`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ reason: 'Morning clearing complete', releaseOpenFloorHolds: true }),
    });
    assert.equal(closeRes.status, 200);
    const closed = (await closeRes.json()) as {
      status: string;
      summary: { allocationCount: number; grossHammerPaise: string };
    };
    assert.equal(closed.status, 'CLOSED');
    assert.equal(closed.summary.allocationCount, 1);
    assert.equal(closed.summary.grossHammerPaise, '3400000');
  });

  it('3. Replays missed tenant SSE events via Last-Event-ID with strict tenant isolation and deduplicates PG NOTIFY fanout', async () => {
    const tenantA = await resolveTenantRefs('ssereplaya');
    const tenantB = await resolveTenantRefs('ssereplayb');
    const tokenA = await signAccessJwt({
      sub: tenantA.adminUserId,
      tenantId: tenantA.tenantId,
      role: 'HARBOUR_ADMIN',
      fullName: 'Admin A',
      phoneE164: '+919447110003',
    });

    const ev1 = await publishDurableHarbourRealtimeEvent({
      db,
      tenantId: tenantA.tenantId,
      type: 'LOT_WEIGHED',
      summary: 'Replay anchor event #1',
    });
    await publishDurableHarbourRealtimeEvent({
      db,
      tenantId: tenantB.tenantId,
      type: 'LOT_WEIGHED',
      summary: 'SECRET_TENANT_B_EVENT_MUST_NEVER_LEAK',
    });
    const ev2 = await publishDurableHarbourRealtimeEvent({
      db,
      tenantId: tenantA.tenantId,
      type: 'LOT_INSPECTED',
      summary: 'Missed event #2 for Tenant A',
    });
    const ev3 = await publishDurableHarbourRealtimeEvent({
      db,
      tenantId: tenantA.tenantId,
      type: 'LOT_ALLOCATED',
      summary: 'Missed event #3 for Tenant A',
    });

    // Reconnect passing Last-Event-ID = ev1.eventId -> must receive CONNECTED + ev2 + ev3 (never ev1 or Tenant B)
    const streamText = await readSseReplay(
      `${baseUrl}/api/v1/events/stream`,
      tokenA,
      ev1.eventId,
      3
    );
    assert.ok(streamText.includes(ev2.eventId), 'Missed event #2 must be replayed');
    assert.ok(streamText.includes(ev3.eventId), 'Missed event #3 must be replayed');
    assert.ok(!streamText.includes('SECRET_TENANT_B_EVENT_MUST_NEVER_LEAK'), 'Cross-tenant event must never leak');

    // Verify cross-replica PG NOTIFY bridge delivers external replica events once and deduplicates echoes
    const received: HarbourRealtimeEvent[] = [];
    const unsub = subscribeTenantRealtimeEvents(tenantA.tenantId, (e) => received.push(e));
    try {
      const remotePayload = JSON.stringify({
        eventId: `EVT-REMOTE-${crypto.randomUUID().slice(0, 8)}`,
        type: 'PAYOUT_RECONCILED',
        tenantId: tenantA.tenantId,
        summary: 'Delivered from Cloud Run replica #2 via PG LISTEN/NOTIFY',
        emittedAt: new Date().toISOString(),
      });
      assert.equal(dispatchExternalPgNotifyPayload(remotePayload), true);
      assert.equal(dispatchExternalPgNotifyPayload(remotePayload), false, 'Duplicate PG NOTIFY echo must be deduplicated');
      assert.equal(received.length, 1);
    } finally {
      unsub();
    }
  });

  it('4. Cryptographically verifies dockside QR gate passes, isolates conflicting offline sync commands via SAVEPOINT, and supports outbox DLQ requeue + dispatch', async () => {
    const iso = await resolveTenantRefs('qrsyncdlq');
    const adminToken = await signAccessJwt({
      sub: iso.adminUserId,
      tenantId: iso.tenantId,
      role: 'HARBOUR_ADMIN',
      fullName: 'Harbour Admin',
      phoneE164: '+919447110004',
    });

    // A. Create lot -> verify QR before inspection -> tamper QR -> inspect + allocate -> CLEARED_FOR_GATE_EXIT
    const lotRes = await fetch(`${baseUrl}/api/v1/lots`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        vesselId: iso.vesselId,
        speciesId: iso.speciesId,
        totalBoxes: 3,
        netGrams: 75000,
        coreTempC: 1.2,
        weightSource: 'BLE_SCALE',
      }),
    });
    const lot = (await lotRes.json()) as { lotId: string; lotCode: string; qrSignature: string };

    const preInspectQr = await fetch(`${baseUrl}/api/v1/lots/verify-qr`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ lotCode: lot.lotCode, qrSignature: lot.qrSignature }),
    });
    assert.equal(preInspectQr.status, 200);
    const preBody = (await preInspectQr.json()) as { verdict: string; clearedForExit: boolean };
    assert.equal(preBody.verdict, 'HOLD_PENDING_INSPECTION');
    assert.equal(preBody.clearedForExit, false);

    const tamperedQr = await fetch(`${baseUrl}/api/v1/lots/verify-qr`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ lotId: lot.lotId, qrSignature: 'deadbeef000000000000000000000000' }),
    });
    assert.equal(tamperedQr.status, 200);
    const tamperedBody = (await tamperedQr.json()) as { verdict: string; cryptographicSignatureValid: boolean };
    assert.equal(tamperedBody.verdict, 'SIGNATURE_INVALID');
    assert.equal(tamperedBody.cryptographicSignatureValid, false);

    // B. Multi-command offline sync batch with SAVEPOINT isolation:
    // cmd-1: INSPECT_LOT (valid)
    // cmd-2: ALLOCATE_SALE with stale fencingToken=0 (must QUARANTINE without rolling back cmd-1 or cmd-3!)
    // cmd-3: CREATE_LOT (valid)
    const cmd1Id = `CMD-INSP-${crypto.randomUUID().slice(0, 8)}`;
    const cmd2Id = `CMD-CONFLICT-${crypto.randomUUID().slice(0, 8)}`;
    const cmd3Id = `CMD-CREATE-${crypto.randomUUID().slice(0, 8)}`;
    const syncRes = await fetch(`${baseUrl}/api/v1/sync/commands`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        commands: [
          {
            commandId: cmd1Id,
            kind: 'INSPECT_LOT',
            lotId: lot.lotId,
            grade: 'A_EXPORT',
            coreTempC: 1.2,
            overrideReason: 'Offline inspector batch sync',
          },
          {
            commandId: cmd2Id,
            kind: 'ALLOCATE_SALE',
            lotId: lot.lotId,
            sessionId: iso.sessionId,
            auctionMode: 'PHYSICAL_SHOUT',
            auctioneerLicenceId: iso.licenceId,
            buyerId: iso.buyerId,
            boxesRequested: 3,
            pricePerKgPaise: '68000',
            fencingToken: 0, // stale -> must quarantine via SAVEPOINT
          },
          {
            commandId: cmd3Id,
            kind: 'CREATE_LOT',
            vesselId: iso.vesselId,
            speciesId: iso.speciesId,
            totalBoxes: 2,
            netGrams: 40000,
            weightSource: 'BLE_SCALE',
          },
        ],
      }),
    });
    assert.equal(syncRes.status, 200);
    const syncBody = (await syncRes.json()) as {
      appliedCount: number;
      quarantinedCount: number;
      results: Array<{ commandId: string; status: string }>;
    };
    assert.equal(syncBody.appliedCount, 2);
    assert.equal(syncBody.quarantinedCount, 1);
    assert.equal(syncBody.results.find((r) => r.commandId === cmd1Id)?.status, 'APPLIED');
    assert.equal(syncBody.results.find((r) => r.commandId === cmd2Id)?.status, 'QUARANTINED');
    assert.equal(syncBody.results.find((r) => r.commandId === cmd3Id)?.status, 'APPLIED');

    // Now settle lot validly and verify QR gate pass -> CLEARED_FOR_GATE_EXIT!
    const validAllocRes = await fetch(`${baseUrl}/api/v1/lots/${lot.lotId}/allocate`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${adminToken}`,
        'idempotency-key': `IDEM-GATE-${crypto.randomUUID()}`,
      },
      body: JSON.stringify({
        sessionId: iso.sessionId,
        auctionMode: 'PHYSICAL_SHOUT',
        auctioneerLicenceId: iso.licenceId,
        buyerId: iso.buyerId,
        boxesRequested: 3,
        pricePerKgPaise: '68000',
        fencingToken: 1,
      }),
    });
    assert.equal(validAllocRes.status, 201);

    const clearedQr = await fetch(`${baseUrl}/api/v1/lots/verify-qr`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        rawQrPayload: `${lot.lotId}|${iso.vesselId}|75000|${lot.qrSignature}`,
      }),
    });
    assert.equal(clearedQr.status, 200);
    const clearedBody = (await clearedQr.json()) as {
      verdict: string;
      clearedForExit: boolean;
      cryptographicSignatureValid: boolean;
      allocations: Array<{ allocationId: string }>;
    };
    assert.equal(clearedBody.verdict, 'CLEARED_FOR_GATE_EXIT');
    assert.equal(clearedBody.clearedForExit, true);
    assert.equal(clearedBody.cryptographicSignatureValid, true);
    assert.equal(clearedBody.allocations.length, 1);

    // C. Outbox Dead-Letter Requeue & Tenant-Scoped Dispatch
    const dlqEventId = await withPlatform(platformDb, async (tx) => {
      const r = await tx.query<{ event_id: string }>(
        `SELECT event_id FROM sync.outbox_events WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [iso.tenantId]
      );
      const id = r.rows[0]!.event_id;
      await tx.query(
        `UPDATE sync.outbox_events
         SET status = 'DEAD_LETTER', attempts = 5, last_error = 'Simulated gateway timeout'
         WHERE tenant_id = $1 AND event_id = $2`,
        [iso.tenantId, id]
      );
      return id;
    });

    const requeueRes = await fetch(
      `${baseUrl}/api/v1/notifications/outbox/${dlqEventId}/requeue`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${adminToken}` },
      }
    );
    assert.equal(requeueRes.status, 200);
    const requeueBody = (await requeueRes.json()) as { previousStatus: string; status: string };
    assert.equal(requeueBody.previousStatus, 'DEAD_LETTER');
    assert.equal(requeueBody.status, 'PENDING');

    const processRes = await fetch(`${baseUrl}/api/v1/notifications/outbox/process`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ batchLimit: 20 }),
    });
    assert.equal(processRes.status, 200);
    const procBody = (await processRes.json()) as { claimed: number; dispatched: number };
    assert.ok(procBody.claimed >= 1);
    assert.ok(procBody.dispatched >= 1);
  });
});
