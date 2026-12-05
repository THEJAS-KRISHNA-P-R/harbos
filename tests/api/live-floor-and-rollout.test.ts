import assert from 'node:assert/strict';
import { describe, it, before, after } from 'node:test';
import http from 'node:http';
import crypto from 'node:crypto';
import { createApiApp } from '@server/app.ts';
import { config } from '@server/config.ts';
import { signAccessJwt } from '@server/platform/auth.ts';
import { signUpiTopupWebhookPayload } from '@server/modules/payouts/index.ts';
import { bootstrapTestDatabase } from '../helpers/pg-bootstrap.ts';
import { createIsolatedTenant } from '../helpers/fixtures.ts';
import type { DbPort } from '@server/ports/db.ts';

async function readSseUntil(
  url: string,
  token: string,
  predicate: (accumulated: string) => boolean,
  onConnected?: () => Promise<void>,
  timeoutMs = 5_000
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let text = '';
  let triggeredConnected = false;

  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
    const reader = res.body?.getReader();
    assert.ok(reader, 'SSE response body stream must be readable');
    const decoder = new TextDecoder();

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (!triggeredConnected && text.includes('event: CONNECTED') && onConnected) {
        triggeredConnected = true;
        await onConnected();
      }
      if (predicate(text)) {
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

describe('Live Auction Floor, SSE Fanout, Signed UPI Escrow Webhook, Trip Ledger & Governance APIs', () => {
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
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeDb();
  });

  it('Live Auction Floor + SSE stream fanout, credit-limit enforcement, bid clearing, and cross-tenant SSE isolation', async () => {
    const tenantA = await createIsolatedTenant(platformDb, 'floora');
    const tenantB = await createIsolatedTenant(platformDb, 'floorb');

    const adminA = tenantA.users.find((u) => u.role === 'HARBOUR_ADMIN')!;
    const inspectorA = tenantA.users.find((u) => u.role === 'AUTHORIZED_INSPECTOR')!;
    const auctioneerA = tenantA.users.find((u) => u.role === 'LICENSED_AUCTIONEER')!;
    const buyerA = tenantA.users.find((u) => u.role === 'WHOLESALE_BUYER')!;
    const adminB = tenantB.users.find((u) => u.role === 'HARBOUR_ADMIN')!;

    const adminTokenA = await signAccessJwt({
      sub: adminA.userId,
      tenantId: tenantA.tenantId,
      role: 'HARBOUR_ADMIN',
      fullName: adminA.fullName,
      phoneE164: adminA.phoneE164,
    });
    const inspectorTokenA = await signAccessJwt({
      sub: inspectorA.userId,
      tenantId: tenantA.tenantId,
      role: 'AUTHORIZED_INSPECTOR',
      fullName: inspectorA.fullName,
      phoneE164: inspectorA.phoneE164,
    });
    const auctioneerTokenA = await signAccessJwt({
      sub: auctioneerA.userId,
      tenantId: tenantA.tenantId,
      role: 'LICENSED_AUCTIONEER',
      fullName: auctioneerA.fullName,
      phoneE164: auctioneerA.phoneE164,
    });
    const buyerTokenA = await signAccessJwt({
      sub: buyerA.userId,
      tenantId: tenantA.tenantId,
      role: 'WHOLESALE_BUYER',
      fullName: buyerA.fullName,
      phoneE164: buyerA.phoneE164,
      entityRefId: tenantA.buyerId,
    });
    const adminTokenB = await signAccessJwt({
      sub: adminB.userId,
      tenantId: tenantB.tenantId,
      role: 'HARBOUR_ADMIN',
      fullName: adminB.fullName,
      phoneE164: adminB.phoneE164,
    });

    // SSE rejects unauthenticated request
    const unauthSse = await fetch(`${baseUrl}/api/v1/events/stream`);
    assert.equal(unauthSse.status, 401);

    // Create and inspect a weighment lot in Tenant A
    const vesselId = `VES-${tenantA.tenantId}-01`;
    const lotRes = await fetch(`${baseUrl}/api/v1/lots`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminTokenA}`,
        'Idempotency-Key': `FLOOR-LOT-${crypto.randomUUID()}`,
      },
      body: JSON.stringify({
        vesselId,
        speciesId: tenantA.speciesId,
        totalBoxes: 6,
        netGrams: 120000,
        weightSource: 'SCALE_BLUETOOTH',
        supervisorPin: '1234',
      }),
    });
    assert.equal(lotRes.status, 201);
    const createdLot = (await lotRes.json()) as { lotId: string; lotCode: string };

    const inspectRes = await fetch(`${baseUrl}/api/v1/lots/${createdLot.lotId}/inspect`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${inspectorTokenA}`,
      },
      body: JSON.stringify({
        grade: 'A_EXPORT',
        coreTempC: 1.5,
        notes: 'Prime iced catch ready for floor auction',
      }),
    });
    assert.equal(inspectRes.status, 200);

    // Open Tenant B SSE stream concurrently to verify zero cross-tenant leakage
    let tenantBSseData = '';
    const tenantBController = new AbortController();
    const tenantBSseTask = (async () => {
      try {
        const resB = await fetch(`${baseUrl}/api/v1/events/stream`, {
          headers: { Authorization: `Bearer ${adminTokenB}` },
          signal: tenantBController.signal,
        });
        const reader = resB.body?.getReader();
        const decoder = new TextDecoder();
        if (reader) {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            tenantBSseData += decoder.decode(value, { stream: true });
          }
        }
      } catch (err) {
        if (!(err instanceof Error && err.name === 'AbortError')) throw err;
      }
    })();

    // Open Tenant A SSE stream and trigger active-lot + remote bid once CONNECTED arrives
    const sseTextA = await readSseUntil(
      `${baseUrl}/api/v1/events/stream`,
      adminTokenA,
      (acc) => acc.includes('event: AUCTION_BLOCK_UPDATED') && acc.includes('event: REMOTE_BID_RECEIVED'),
      async () => {
        const blockRes = await fetch(`${baseUrl}/api/v1/auction/floor/active-lot`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${auctioneerTokenA}`,
          },
          body: JSON.stringify({
            lotId: createdLot.lotId,
            auctionMode: 'PHYSICAL_SHOUT',
          }),
        });
        assert.equal(blockRes.status, 200);

        const bidRes = await fetch(`${baseUrl}/api/v1/auction/floor/bid`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${buyerTokenA}`,
          },
          body: JSON.stringify({
            lotId: createdLot.lotId,
            buyerId: tenantA.buyerId,
            boxesRequested: 3,
            pricePerKgPaise: 25000,
          }),
        });
        assert.equal(bidRes.status, 201);
      }
    );

    tenantBController.abort();
    await tenantBSseTask;

    assert.match(sseTextA, /event: CONNECTED/);
    assert.match(sseTextA, /event: AUCTION_BLOCK_UPDATED/);
    assert.match(sseTextA, /event: REMOTE_BID_RECEIVED/);
    assert.equal(tenantBSseData.includes(createdLot.lotCode), false);
    assert.equal(tenantBSseData.includes('REMOTE_BID_RECEIVED'), false);

    // Buyer cannot spoof another buyer's paddle
    const spoofRes = await fetch(`${baseUrl}/api/v1/auction/floor/bid`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${buyerTokenA}`,
      },
      body: JSON.stringify({
        lotId: createdLot.lotId,
        buyerId: 'BUY-OTHER-999',
        boxesRequested: 1,
        pricePerKgPaise: 25000,
      }),
    });
    assert.equal(spoofRes.status, 403);

    // Bid exceeding available trading limit is rejected with 409
    const overLimitRes = await fetch(`${baseUrl}/api/v1/auction/floor/bid`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${buyerTokenA}`,
      },
      body: JSON.stringify({
        lotId: createdLot.lotId,
        buyerId: tenantA.buyerId,
        boxesRequested: 6,
        pricePerKgPaise: 999999999,
      }),
    });
    assert.equal(overLimitRes.status, 409);

    // Verify floor state shows the active lot and pending bid
    const floorBeforeRes = await fetch(`${baseUrl}/api/v1/auction/floor`, {
      headers: { Authorization: `Bearer ${auctioneerTokenA}` },
    });
    assert.equal(floorBeforeRes.status, 200);
    const floorBefore = (await floorBeforeRes.json()) as {
      activeLotId: string;
      bids: Array<{ lotId: string }>;
    };
    assert.equal(floorBefore.activeLotId, createdLot.lotId);
    assert.equal(floorBefore.bids.length, 1);

    // Hammer allocation clears pending floor bids for that lot
    const allocRes = await fetch(`${baseUrl}/api/v1/lots/${createdLot.lotId}/allocate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auctioneerTokenA}`,
        'Idempotency-Key': `ALLOC-FLOOR-${crypto.randomUUID()}`,
      },
      body: JSON.stringify({
        sessionId: tenantA.sessionId,
        auctioneerLicenceId: `LIC-${tenantA.tenantId}-01`,
        buyerId: tenantA.buyerId,
        boxesAllocated: 3,
        pricePerKgPaise: 25000,
        auctionMode: 'PHYSICAL_SHOUT',
        fencingToken: 1,
      }),
    });
    assert.equal(allocRes.status, 201);

    const floorAfterRes = await fetch(`${baseUrl}/api/v1/auction/floor`, {
      headers: { Authorization: `Bearer ${auctioneerTokenA}` },
    });
    const floorAfter = (await floorAfterRes.json()) as { bids: Array<{ lotId: string }> };
    assert.equal(floorAfter.bids.length, 0);
  });

  it('Signed NPCI UPI escrow auto-topup webhook validates HMAC, credits escrow + unsettled payables, and replays idempotently', async () => {
    const iso = await createIsolatedTenant(platformDb, 'upi');
    const nowSec = Math.floor(Date.now() / 1000);

    // Seed some unsettled payable on the buyer to test waterfall: unsettled first, surplus to escrow
    await platformDb.query(
      `UPDATE harbour.buyers SET unsettled_payables_paise = 400000, escrow_balance_paise = 100000 WHERE buyer_id = $1`,
      [iso.buyerId]
    );

    const payload = {
      eventId: `UPI-EVT-${crypto.randomUUID().slice(0, 8)}`,
      tenantId: iso.tenantId,
      buyerId: iso.buyerId,
      amountPaise: '1000000', // ₹10,000 -> clears ₹4,000 unsettled + adds ₹6,000 to escrow (new escrow ₹7,000)
      npciUtr: `NPCI433910293847`,
      payerVpa: 'kochicold@okhdfcbank',
      timestampSec: nowSec,
    };

    // 1. Reject bad signature
    const badSigRes = await fetch(`${baseUrl}/api/v1/webhooks/upi-topup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-HarbourOS-Webhook-Signature': 'v1=deadbeef',
        'X-HarbourOS-Webhook-Timestamp': String(nowSec),
      },
      body: JSON.stringify(payload),
    });
    assert.equal(badSigRes.status, 401);

    // 2. Reject stale timestamp (> 300s skew)
    const stalePayload = { ...payload, timestampSec: nowSec - 900 };
    const staleSigned = signUpiTopupWebhookPayload(stalePayload, config.QR_HMAC_SECRET);
    const staleRes = await fetch(`${baseUrl}/api/v1/webhooks/upi-topup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-HarbourOS-Webhook-Signature': staleSigned.signatureHeader,
        'X-HarbourOS-Webhook-Timestamp': staleSigned.timestampHeader,
      },
      body: JSON.stringify(stalePayload),
    });
    assert.equal(staleRes.status, 401);

    // 3. Valid signed webhook credits unsettled first and overflows surplus to escrow
    const signed = signUpiTopupWebhookPayload(payload, config.QR_HMAC_SECRET);
    const okRes = await fetch(`${baseUrl}/api/v1/webhooks/upi-topup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-HarbourOS-Webhook-Signature': signed.signatureHeader,
        'X-HarbourOS-Webhook-Timestamp': signed.timestampHeader,
      },
      body: JSON.stringify(payload),
    });
    assert.equal(okRes.status, 201);
    const okJson = (await okRes.json()) as {
      webhookStatus: string;
      idempotentReplay: boolean;
      appliedToUnsettledPaise: string;
      creditedToEscrowPaise: string;
      newEscrowBalancePaise: string;
      newUnsettledPayablesPaise: string;
    };
    assert.equal(okJson.webhookStatus, 'VERIFIED_AND_CREDITED');
    assert.equal(okJson.idempotentReplay, false);
    assert.equal(okJson.appliedToUnsettledPaise, '400000');
    assert.equal(okJson.creditedToEscrowPaise, '600000');
    assert.equal(okJson.newEscrowBalancePaise, '700000');
    assert.equal(okJson.newUnsettledPayablesPaise, '0');

    // 4. Duplicate replay returns 200 idempotentReplay=true without double crediting
    const replayRes = await fetch(`${baseUrl}/api/v1/webhooks/upi-topup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-HarbourOS-Webhook-Signature': signed.signatureHeader,
        'X-HarbourOS-Webhook-Timestamp': signed.timestampHeader,
      },
      body: JSON.stringify(payload),
    });
    assert.equal(replayRes.status, 200);
    const replayJson = (await replayRes.json()) as {
      idempotentReplay: boolean;
      newEscrowBalancePaise: string;
    };
    assert.equal(replayJson.idempotentReplay, true);
    assert.equal(replayJson.newEscrowBalancePaise, '700000');
  });

  it('Persists boat trip Panku ledger, seasonal trawl-ban calendar, and signed audit archive with strict tenant isolation', async () => {
    const tenantA = await createIsolatedTenant(platformDb, 'gova');
    const tenantB = await createIsolatedTenant(platformDb, 'govb');

    const adminA = tenantA.users.find((u) => u.role === 'HARBOUR_ADMIN')!;
    const fisherA = tenantA.users.find((u) => u.role === 'FISHERMAN_BOAT_OWNER')!;
    const adminB = tenantB.users.find((u) => u.role === 'HARBOUR_ADMIN')!;

    const adminTokenA = await signAccessJwt({
      sub: adminA.userId,
      tenantId: tenantA.tenantId,
      role: 'HARBOUR_ADMIN',
      fullName: adminA.fullName,
      phoneE164: adminA.phoneE164,
    });
    const fisherTokenA = await signAccessJwt({
      sub: fisherA.userId,
      tenantId: tenantA.tenantId,
      role: 'FISHERMAN_BOAT_OWNER',
      fullName: fisherA.fullName,
      phoneE164: fisherA.phoneE164,
      entityRefId: tenantA.fishermanId,
    });
    const adminTokenB = await signAccessJwt({
      sub: adminB.userId,
      tenantId: tenantB.tenantId,
      role: 'HARBOUR_ADMIN',
      fullName: adminB.fullName,
      phoneE164: adminB.phoneE164,
    });

    // 1. Save Trip Settlement ("Panku") in PostgreSQL
    const tripPost = await fetch(`${baseUrl}/api/v1/trip-settlements`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${fisherTokenA}`,
      },
      body: JSON.stringify({
        vesselId: `VES-${tenantA.tenantId}-01`,
        tripDate: '2026-11-06',
        netProceedsPaise: '10000000', // ₹1,00,000
        dieselPaise: '1500000',       // ₹15,000
        icePaise: '300000',           // ₹3,000
        harbourFeesPaise: '100000',   // ₹1,000
        provisionsPaise: '100000',    // ₹1,000 -> total expenses ₹20,000 -> distributable ₹80,000
        boatSharePct: 50,             // ₹40,000 boat / ₹40,000 crew
        crewCount: 5,                 // ₹8,000 per crewman = 800000 paise
      }),
    });
    assert.equal(tripPost.status, 201);
    const savedTrip = (await tripPost.json()) as {
      trip_settlement_id: string;
      per_crew_share_paise: string;
      boat_owner_net_paise: string;
    };
    assert.equal(savedTrip.per_crew_share_paise, '800000');
    assert.equal(savedTrip.boat_owner_net_paise, '4000000');

    // Tenant A sees it; Tenant B sees zero trips (RLS verified)
    const tripsA = (await (
      await fetch(`${baseUrl}/api/v1/trip-settlements`, {
        headers: { Authorization: `Bearer ${fisherTokenA}` },
      })
    ).json()) as { items: Array<{ trip_settlement_id: string }> };
    assert.equal(tripsA.items.length, 1);

    const tripsB = (await (
      await fetch(`${baseUrl}/api/v1/trip-settlements`, {
        headers: { Authorization: `Bearer ${adminTokenB}` },
      })
    ).json()) as { items: Array<{ trip_settlement_id: string }> };
    assert.equal(tripsB.items.length, 0);

    // 2. Seasonal Monsoon Trawl-Ban Governance Window
    const banPost = await fetch(`${baseUrl}/api/v1/governance/trawl-ban`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminTokenA}`,
      },
      body: JSON.stringify({
        seasonLabel: 'Kerala Monsoon Trawl Ban 2026',
        startsOn: '2026-06-09',
        endsOn: '2026-07-31',
        advisoryNote: '52-day mechanized trawler ban under Kerala Marine Fishing Regulation Act.',
        isActive: true,
      }),
    });
    assert.equal(banPost.status, 201);

    const banDuring = (await (
      await fetch(`${baseUrl}/api/v1/governance/trawl-ban?asOfDate=2026-06-20`, {
        headers: { Authorization: `Bearer ${fisherTokenA}` },
      })
    ).json()) as { banActiveToday: boolean; activeWindow: { season_label: string } | null };
    assert.equal(banDuring.banActiveToday, true);
    assert.equal(banDuring.activeWindow?.season_label, 'Kerala Monsoon Trawl Ban 2026');

    const banOutside = (await (
      await fetch(`${baseUrl}/api/v1/governance/trawl-ban?asOfDate=2026-11-06`, {
        headers: { Authorization: `Bearer ${fisherTokenA}` },
      })
    ).json()) as { banActiveToday: boolean };
    assert.equal(banOutside.banActiveToday, false);

    // 3. Signed Off-Site Audit Archive Snapshot
    const archiveRes = await fetch(`${baseUrl}/api/v1/governance/audit-archive`, {
      headers: { Authorization: `Bearer ${adminTokenA}` },
    });
    assert.equal(archiveRes.status, 200);
    const archive = (await archiveRes.json()) as {
      schemaVersion: string;
      ledgerIntegrity: { balanced: boolean };
      integritySeal: { algorithm: string; sha256Digest: string; signature: string };
    };
    assert.equal(archive.schemaVersion, 'harbouros.audit-archive.v1');
    assert.equal(archive.ledgerIntegrity.balanced, true);
    assert.equal(archive.integritySeal.algorithm, 'HMAC-SHA256');
    assert.equal(archive.integritySeal.sha256Digest.length, 64);
    assert.equal(archive.integritySeal.signature.length, 64);
  });
});
