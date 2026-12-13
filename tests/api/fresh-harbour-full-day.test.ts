import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { Server } from 'node:http';
import { PGliteAdapter } from '../../src/server/adapters/db-pglite.ts';
import { createApiApp } from '../../src/server/app.ts';
import { config } from '../../src/server/config.ts';
import { runSqlMigrations } from '../../src/server/modules/platform/index.ts';
import { bootstrapSuperAdmin } from '../../src/server/modules/tenancy/bootstrap-admin.ts';
import { signAccessJwt } from '../../src/server/platform/auth.ts';
import { businessDate } from '../../src/shared/domain/business-date.ts';

function hmacHex(secret: string, body: string): string {
  return crypto.createHmac('sha256', secret).update(body).digest('hex');
}

/**
 * Final Definition of Done Acceptance Test:
 * Starts from a completely BLANK database (zero demo seed), runs all 20 SQL migrations,
 * bootstraps the first SUPER_ADMIN, provisions a brand-new real harbour with demoMode=false,
 * asserts zero demo/proof/simulation routes are reachable, and executes a complete harbour day:
 *   weigh -> inspect -> auction on TWO floors at once (HYBRID_REMOTE + DUTCH_CLOCK) ->
 *   settle buyer escrow via signed webhook -> generate server-side bank payout file ->
 *   reconcile UTR -> issue GST Tax Invoice & Bill of Supply PDFs + GSTR-1 CSV ->
 *   close floor sessions -> verify SHA-256 ledger chain & Prometheus metrics.
 */
test('Fresh Harbour Full-Day Zero-Demo E2E: migrate -> admin:bootstrap -> 2-floor auction -> settle -> payout file -> reconcile -> GST invoices', async (t) => {
  const freshDb = new PGliteAdapter('memory://');
  await runSqlMigrations(freshDb);

  // 1. Confirm brand-new DB has ZERO demo tenants and ZERO users
  const preTenants = await freshDb.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM core.tenants`);
  const preUsers = await freshDb.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM core.users`);
  assert.equal(preTenants.rows[0]?.cnt, 0, 'Fresh DB must start with zero tenants');
  assert.equal(preUsers.rows[0]?.cnt, 0, 'Fresh DB must start with zero users');

  // 2. Bootstrap the first SUPER_ADMIN (platform CLI path)
  const adminBoot = await bootstrapSuperAdmin(freshDb, {
    phoneE164: '+919847100001',
    fullName: 'Kerala Fisheries Commissioner',
  });
  assert.equal(adminBoot.created, true);
  assert.equal(adminBoot.createdPlatformTenant, true);
  assert.ok(adminBoot.auditId);

  // Boot Express app with demoMode: false (production gating)
  const app = createApiApp(freshDb, undefined, freshDb, freshDb, { demoMode: false });
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await freshDb.close();
  });

  async function req(
    method: string,
    routePath: string,
    opts?: {
      token?: string;
      body?: unknown;
      rawBody?: string;
      headers?: Record<string, string>;
    }
  ) {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(opts?.token ? { authorization: `Bearer ${opts.token}` } : {}),
      ...(opts?.headers ?? {}),
    };
    const payload =
      opts?.rawBody !== undefined
        ? opts.rawBody
        : opts?.body !== undefined
          ? JSON.stringify(opts.body)
          : undefined;
    const res = await fetch(`${baseUrl}${routePath}`, {
      method,
      headers,
      ...(payload !== undefined ? { body: payload } : {}),
    });
    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf.toString('utf8');
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, text, buf, json, headers: res.headers };
  }

  const superToken = await signAccessJwt({
    sub: adminBoot.userId,
    tenantId: adminBoot.tenantId,
    role: 'SUPER_ADMIN',
    fullName: adminBoot.fullName,
    phoneE164: adminBoot.phoneE164,
    entityRefId: null,
  });

  // 3. Verify ZERO demo/proof/simulation code is reachable when demoMode=false
  const demoCheckBoot = await req('GET', '/api/v1/bootstrap', { token: superToken });
  assert.equal(demoCheckBoot.status, 200);
  assert.equal((demoCheckBoot.json as { demoMode: boolean }).demoMode, false);

  const personaDenied = await req('POST', '/api/v1/auth/persona-switch', {
    body: { role: 'HARBOUR_ADMIN' },
  });
  assert.equal(personaDenied.status, 403, 'Persona switch must be 403 with demoMode=false');

  const proof404 = await req('POST', '/api/v1/engineering/proofs/concurrency-race', {
    token: superToken,
    body: {},
  });
  assert.equal(proof404.status, 404, 'Engineering proofs must be 404 with demoMode=false');

  const rush404 = await req('POST', '/api/v1/engineering/proofs/auction-rush', {
    token: superToken,
    body: {},
  });
  assert.equal(rush404.status, 404, 'Auction rush must be 404 with demoMode=false');

  const simWebhookDenied = await req('POST', '/api/v1/webhooks/bank-nodal', {
    body: { simulateSigned: true, bankUtr: 'SIM-BLOCKED-1' },
  });
  assert.ok(
    simWebhookDenied.status === 401 || simWebhookDenied.status === 403 || simWebhookDenied.status === 404,
    `simulateSigned bank-nodal webhook must be rejected, got ${simWebhookDenied.status}`
  );

  // 4. Provision the first real harbour tenant (Vizhinjam Harbour)
  const tenantRes = await req('POST', '/api/v1/tenants', {
    token: superToken,
    body: {
      slug: 'vizhinjam-live',
      shortCode: 'VZJ',
      nameEn: 'Vizhinjam Fishing Harbour (HMS)',
      nameMl: 'വിഴിഞ്ഞം ഫിഷിംഗ് ഹാർബർ',
      centreType: 'KERALA_HARBOUR',
      floorEnforcement: 'BLOCK',
    },
  });
  assert.equal(tenantRes.status, 201, tenantRes.text);
  const harbour = tenantRes.json as { tenantId: string };
  assert.equal(harbour.tenantId, 'ten-vizhinjam-live');

  // Set harbour GSTIN + legal details + buyer service fee policy (with legal sign-off)
  // so both Bill of Supply (fish HSN 0302) and Tax Invoice (buyer fee SAC 996211 + 18% GST) are exercised
  await freshDb.query(
    `UPDATE core.tenants
     SET gstin = '32AAATV9901F1Z5',
         state_code = '32',
         legal_name = 'Vizhinjam Harbour Management Society',
         registered_address = 'Vizhinjam Harbour Road, Thiruvananthapuram, Kerala 695521'
     WHERE tenant_id = $1`,
    [harbour.tenantId]
  );
  await freshDb.query(
    `UPDATE core.commission_policies
     SET commercial_mode = 'HYBRID',
         buyer_fee_bps = 100,
         gst_rate_bps = 1800,
         buyer_fee_sac_code = '996211',
         fish_hsn_code = '0302',
         legal_signoff_ref = 'VZJ-LEGAL-2026-01',
         legal_signoff_date = '2026-01-01'
     WHERE tenant_id = $1`,
    [harbour.tenantId]
  );

  // Provision real operators on Vizhinjam Harbour
  async function createOp(role: string, name: string, phone: string, entityRefId?: string) {
    const res = await req('POST', `/api/v1/tenants/${harbour.tenantId}/users`, {
      token: superToken,
      body: { phoneE164: phone, fullName: name, role, entityRefId: entityRefId ?? null },
    });
    assert.equal(res.status, 201, `Failed creating ${role}: ${res.text}`);
    const u = res.json as { userId: string; phoneE164: string; fullName: string; role: string };
    const token = await signAccessJwt({
      sub: u.userId,
      tenantId: harbour.tenantId,
      role: u.role as never,
      fullName: u.fullName,
      phoneE164: u.phoneE164,
      entityRefId: entityRefId ?? null,
    });
    return { ...u, token };
  }

  const hAdmin = await createOp('HARBOUR_ADMIN', 'Capt. Suresh Nair', '+919847100101');
  const acct = await createOp('ACCOUNTANT', 'Meera Pillai', '+919847100102');
  const weigher = await createOp('WEIGHING_OPERATOR', 'Biju Sebastian', '+919847100103');
  const inspector = await createOp('AUTHORIZED_INSPECTOR', 'Dr. Anitha Raj', '+919847100104');
  const auctioneer = await createOp('LICENSED_AUCTIONEER', 'Gopakumar K', '+919847100105');

  // 5. Onboard real masterdata: society, species, fisherman, vessel, buyer, licence
  const socRes = await req('POST', '/api/v1/masterdata/coop-societies', {
    token: hAdmin.token,
    body: { regNo: 'KL-TVM-COOP-01', nameEn: 'Vizhinjam Coastal Fishermen Co-op' },
  });
  assert.equal(socRes.status, 201, socRes.text);
  const societyId = (socRes.json as { societyId: string }).societyId;

  const spcRes = await req('POST', '/api/v1/masterdata/species', {
    token: hAdmin.token,
    body: {
      code: 'KNG',
      nameEn: 'King Seer Fish',
      nameMl: 'നെയ്മീൻ',
      scientificName: 'Scomberomorus commerson',
      floorPricePaisePerKg: '60000',
      exportEligible: true,
    },
  });
  assert.equal(spcRes.status, 201, spcRes.text);
  const speciesId = (spcRes.json as { speciesId: string }).speciesId;

  const fisherRes = await req('POST', '/api/v1/masterdata/fishermen', {
    token: hAdmin.token,
    body: {
      fullName: 'Xavier Fernandez',
      phoneE164: '+919847100106',
      welfareBoardNo: 'KFWB-TVM-9001',
      coopSocietyId: societyId,
    },
  });
  assert.equal(fisherRes.status, 201, fisherRes.text);
  const fishermanId = (fisherRes.json as { fishermanId: string }).fishermanId;

  const vesselRes = await req('POST', '/api/v1/masterdata/vessels', {
    token: hAdmin.token,
    body: {
      registrationNo: 'KL-01-MM-4501',
      vesselNameEn: 'Star of Vizhinjam',
      ownerFishermanId: fishermanId,
    },
  });
  assert.equal(vesselRes.status, 201, vesselRes.text);
  const vesselId = (vesselRes.json as { vesselId: string }).vesselId;

  const buyerRes = await req('POST', '/api/v1/masterdata/buyers', {
    token: hAdmin.token,
    body: {
      buyerName: 'Southern Pelagic Exports Pvt Ltd',
      paddleNo: 201,
      gstin: '32AABCS9901K1ZB',
      exportRegNo: 'MPEDA-TVM-88',
      escrowBalancePaise: '0',
      approvedCreditPaise: '5000000',
    },
  });
  assert.equal(buyerRes.status, 201, buyerRes.text);
  const buyerId = (buyerRes.json as { buyerId: string }).buyerId;
  const buyerOp = await createOp('WHOLESALE_BUYER', 'Southern Pelagic Rep', '+919847100107', buyerId);

  const todayIst = businessDate(new Date(), 'Asia/Kolkata');
  const validUntilDate = businessDate(new Date(Date.now() + 364 * 86_400_000), 'Asia/Kolkata');
  const licRes = await req('POST', '/api/v1/masterdata/licences', {
    token: hAdmin.token,
    body: {
      auctioneerUserId: auctioneer.userId,
      auctioneerName: 'Gopakumar K',
      licenceNo: 'KL-VZJ-AUC-2026-01',
      status: 'ACTIVE',
      validFrom: todayIst,
      validUntil: validUntilDate,
      deputedBySocietyId: societyId,
    },
  });
  assert.equal(licRes.status, 201, licRes.text);
  const licenceId = (licRes.json as { licenceId: string }).licenceId;

  // Register & verify Fisherman + Auctioneer beneficiary bank accounts via two-operator manual KYC
  const rawFisherAcct = '14500100998877';
  const fBankRes = await req('POST', '/api/v1/beneficiary-bank-accounts', {
    token: acct.token,
    body: {
      beneficiaryType: 'FISHERMAN',
      beneficiaryEntityId: fishermanId,
      holderName: 'Xavier Fernandez',
      ifscCode: 'FDRL0001450',
      accountNumber: rawFisherAcct,
      bankName: 'Federal Bank',
    },
  });
  assert.equal(fBankRes.status, 201, fBankRes.text);
  const fBankId = (fBankRes.json as { bankAccountId: string }).bankAccountId;
  assert.equal(
    (await req('POST', `/api/v1/beneficiary-bank-accounts/${fBankId}/verify-manual`, {
      token: acct.token,
      body: { verificationNote: 'Verified passbook copy - Key 1' },
    })).status,
    200
  );
  assert.equal(
    (await req('POST', `/api/v1/beneficiary-bank-accounts/${fBankId}/verify-manual`, {
      token: hAdmin.token,
      body: { verificationNote: 'Verified passbook copy - Key 2' },
    })).status,
    200
  );

  // 6. Settle buyer escrow via Razorpay Payment Intent + HMAC-signed Webhook
  const intentRes = await req('POST', `/api/v1/buyers/${buyerId}/payment-intents`, {
    token: buyerOp.token,
    body: { amountPaise: '25000000', channel: 'UPI_QR', description: 'Opening day escrow deposit' },
  });
  assert.equal(intentRes.status, 201, intentRes.text);
  const intent = intentRes.json as { providerReference: string };

  const rzpRaw = JSON.stringify({
    id: `evt_vjz_${crypto.randomUUID().slice(0, 8)}`,
    event: 'payment_link.paid',
    payload: {
      payment_link: { entity: { id: intent.providerReference } },
      payment: {
        entity: {
          id: `pay_vjz_${crypto.randomUUID().slice(0, 8)}`,
          amount: 25000000,
          currency: 'INR',
          status: 'captured',
          acquirer_data: { rrn: '634601992211' },
        },
      },
    },
  });
  const rzpWebhookRes = await req('POST', '/api/v1/webhooks/payments/razorpay', {
    rawBody: rzpRaw,
    headers: { 'X-Razorpay-Signature': hmacHex(config.PAYMENTS_WEBHOOK_SECRET, rzpRaw) },
  });
  assert.equal(rzpWebhookRes.status, 201, rzpWebhookRes.text);

  // 7. Create TWO concurrent auction floors + open sessions on both floors
  const fl1Res = await req('POST', '/api/v1/auction/floors', {
    token: hAdmin.token,
    body: {
      floorCode: 'HALL-A',
      nameEn: 'Main Jetty Auction Hall A',
      nameMl: 'Main Jetty Auction Hall A',
      auctionMode: 'HYBRID_REMOTE',
      minBidIncrementPaise: '2000',
    },
  });
  assert.equal(fl1Res.status, 201, fl1Res.text);
  const floorAId = (fl1Res.json as { floorId: string }).floorId;

  const fl2Res = await req('POST', '/api/v1/auction/floors', {
    token: hAdmin.token,
    body: {
      floorCode: 'HALL-B',
      nameEn: 'Export Shed Dutch Clock B',
      nameMl: 'Export Shed Dutch Clock B',
      auctionMode: 'DUTCH_CLOCK',
      minBidIncrementPaise: '1000',
    },
  });
  assert.equal(fl2Res.status, 201, fl2Res.text);
  const floorBId = (fl2Res.json as { floorId: string }).floorId;

  const sesARes = await req('POST', '/api/v1/masterdata/sessions', {
    token: hAdmin.token,
    body: {
      sessionCode: 'VZJ-HALL-A-01',
      floorId: floorAId,
      auctionMode: 'HYBRID_REMOTE',
      fencingToken: 1,
      status: 'OPEN',
    },
  });
  assert.equal(sesARes.status, 201, sesARes.text);
  const sessionAId = (sesARes.json as { session_id?: string; sessionId?: string }).session_id ??
    (sesARes.json as { sessionId: string }).sessionId;

  const sesBRes = await req('POST', '/api/v1/masterdata/sessions', {
    token: hAdmin.token,
    body: {
      sessionCode: 'VZJ-HALL-B-01',
      floorId: floorBId,
      auctionMode: 'DUTCH_CLOCK',
      fencingToken: 1,
      status: 'OPEN',
    },
  });
  assert.equal(sesBRes.status, 201, sesBRes.text);
  const sessionBId = (sesBRes.json as { session_id?: string; sessionId?: string }).session_id ??
    (sesBRes.json as { sessionId: string }).sessionId;

  // 8. Weigh 2 lots + Inspect both lots (§21 clearance)
  const weighLot = async (boxes: number, grams: string) => {
    const w = await req('POST', '/api/v1/lots', {
      token: weigher.token,
      body: {
        vesselId,
        speciesId,
        totalBoxes: boxes,
        netGrams: grams,
        coreTempC: 1.4,
        weightSource: 'BLE_SCALE',
      },
    });
    assert.equal(w.status, 201, w.text);
    const { lotId } = w.json as { lotId: string };
    const insp = await req('POST', `/api/v1/lots/${lotId}/inspect`, {
      token: inspector.token,
      body: { grade: 'A_EXPORT', coreTempC: 1.4, notes: 'Clear eyes, firm flesh' },
    });
    assert.equal(insp.status, 200, insp.text);
    return lotId;
  };

  const lotAId = await weighLot(4, '100000'); // 100 kg on Floor A
  const lotBId = await weighLot(4, '100000'); // 100 kg on Floor B

  // 9. Auction concurrently on TWO FLOORS AT ONCE!
  // Floor A: HYBRID_REMOTE English bidding
  assert.equal(
    (await req('POST', '/api/v1/auction/floor/active-lot', {
      token: auctioneer.token,
      body: { floorId: floorAId, lotId: lotAId, auctionMode: 'HYBRID_REMOTE', minBidIncrementPaise: '2000' },
    })).status,
    200
  );
  // Floor B: DUTCH_CLOCK descending clock simultaneously
  assert.equal(
    (await req('POST', '/api/v1/auction/floor/active-lot', {
      token: auctioneer.token,
      body: { floorId: floorBId, lotId: lotBId, auctionMode: 'DUTCH_CLOCK' },
    })).status,
    200
  );
  const dutchStart = await req('POST', '/api/v1/auction/floor/dutch/start', {
    token: auctioneer.token,
    body: {
      floorId: floorBId,
      lotId: lotBId,
      startPricePaise: '90000',
      floorPricePaise: '60000',
      stepPaise: '1000',
      intervalMs: 2000,
    },
  });
  assert.equal(dutchStart.status, 200, dutchStart.text);

  // Buyer bids on Floor A AND stops the Dutch clock on Floor B concurrently
  const [bidARes, stopBRes] = await Promise.all([
    req('POST', '/api/v1/auction/floor/bid', {
      token: buyerOp.token,
      body: {
        floorId: floorAId,
        lotId: lotAId,
        buyerId,
        boxesRequested: 4,
        pricePerKgPaise: '72000',
      },
    }),
    req('POST', '/api/v1/auction/floor/dutch/stop', {
      token: buyerOp.token,
      body: {
        floorId: floorBId,
        lotId: lotBId,
        buyerId,
        boxesRequested: 4,
        clientPricePaise: '100', // Server must ignore client price!
      },
    }),
  ]);
  assert.equal(bidARes.status, 201, bidARes.text);
  assert.equal(stopBRes.status, 201, stopBRes.text);
  const dutchWinningPrice = (stopBRes.json as { serverComputedPricePaise: string }).serverComputedPricePaise;
  assert.ok(BigInt(dutchWinningPrice) >= 60000n, `Dutch price must respect floor, got ${dutchWinningPrice}`);

  // Hammer both floors matching winning bids
  const allocARes = await req('POST', `/api/v1/lots/${lotAId}/allocate`, {
    token: auctioneer.token,
    body: {
      sessionId: sessionAId,
      floorId: floorAId,
      auctionMode: 'HYBRID_REMOTE',
      auctioneerLicenceId: licenceId,
      buyerId,
      boxesRequested: 4,
      pricePerKgPaise: '72000',
      fencingToken: 1,
      idempotencyKey: `IDEM-VZJ-A-${crypto.randomUUID().slice(0, 8)}`,
    },
  });
  assert.equal(allocARes.status, 201, allocARes.text);
  const allocAId = (allocARes.json as { allocationId: string }).allocationId;

  const allocBRes = await req('POST', `/api/v1/lots/${lotBId}/allocate`, {
    token: auctioneer.token,
    body: {
      sessionId: sessionBId,
      floorId: floorBId,
      auctionMode: 'DUTCH_CLOCK',
      auctioneerLicenceId: licenceId,
      buyerId,
      boxesRequested: 4,
      pricePerKgPaise: dutchWinningPrice,
      fencingToken: 1,
      idempotencyKey: `IDEM-VZJ-B-${crypto.randomUUID().slice(0, 8)}`,
    },
  });
  assert.equal(allocBRes.status, 201, allocBRes.text);
  const allocBId = (allocBRes.json as { allocationId: string }).allocationId;

  // 10. Generate Fisherman Payout Batch -> Server-Side FEDERAL_BANK File -> Reconcile UTR
  const batchRes = await req('POST', '/api/v1/payout-batches', {
    token: acct.token,
    body: { beneficiaryTypes: ['FISHERMAN'] },
  });
  assert.equal(batchRes.status, 201, batchRes.text);
  const batch = batchRes.json as { batchId: string; totalAmountPaise: string };
  assert.ok(BigInt(batch.totalAmountPaise) > 0n);

  const fileRes = await req(
    'GET',
    `/api/v1/payout-batches/${batch.batchId}/file?format=FEDERAL_BANK`,
    { token: acct.token }
  );
  assert.equal(fileRes.status, 200, fileRes.text);
  assert.ok(
    fileRes.text.includes(rawFisherAcct),
    'Server payout file must contain decrypted verified beneficiary account number'
  );
  assert.ok(fileRes.text.includes('FDRL0001450'), 'Server payout file must contain IFSC');
  assert.ok(!fileRes.text.includes('PENDING_KYC'), 'Server payout file must never include fake placeholders');

  const submitRes = await req('POST', `/api/v1/payout-batches/${batch.batchId}/submit`, {
    token: acct.token,
    body: {},
  });
  assert.equal(submitRes.status, 200, submitRes.text);

  const itemsRes = await req('GET', `/api/v1/payout-batches/${batch.batchId}/items`, {
    token: acct.token,
  });
  assert.equal(itemsRes.status, 200, itemsRes.text);
  const items = (itemsRes.json as { items: Array<{ itemId: string }> }).items;
  assert.equal(items.length, 1);

  const reconRes = await req('POST', `/api/v1/payout-batches/${batch.batchId}/reconcile-items`, {
    token: acct.token,
    body: {
      items: [
        {
          itemId: items[0]!.itemId,
          status: 'PAID',
          bankUtr: 'FDRLR2026121200012345',
        },
      ],
    },
  });
  assert.equal(reconRes.status, 200, reconRes.text);
  assert.equal((reconRes.json as { lifecycleState: string }).lifecycleState, 'RECONCILED');

  // 11. Issue GST Tax Invoices & Bills of Supply + Download PDFs + Monthly GSTR-1 CSV
  const gstARes = await req('POST', `/api/v1/gst-documents/from-allocation/${allocAId}`, {
    token: acct.token,
    body: {},
  });
  assert.equal(gstARes.status, 200, gstARes.text);
  const gstA = gstARes.json as {
    billOfSupply: { document_id: string; document_number: string };
    taxInvoice: { document_id: string; document_number: string };
  };
  assert.ok(gstA.billOfSupply.document_id);
  assert.ok(gstA.taxInvoice.document_id);

  const gstBRes = await req('POST', `/api/v1/gst-documents/from-allocation/${allocBId}`, {
    token: acct.token,
    body: {},
  });
  assert.equal(gstBRes.status, 200, gstBRes.text);

  const taxPdf = await req('GET', `/api/v1/gst-documents/${gstA.taxInvoice.document_id}/pdf`, {
    token: buyerOp.token,
  });
  assert.equal(taxPdf.status, 200);
  assert.equal(taxPdf.buf.subarray(0, 5).toString('ascii'), '%PDF-');

  const bosPdf = await req('GET', `/api/v1/gst-documents/${gstA.billOfSupply.document_id}/pdf`, {
    token: buyerOp.token,
  });
  assert.equal(bosPdf.status, 200);
  assert.equal(bosPdf.buf.subarray(0, 5).toString('ascii'), '%PDF-');

  const currentMonth = todayIst.slice(0, 7);
  const gstr1Res = await req('GET', `/api/v1/gst-documents/gstr1?month=${currentMonth}`, {
    token: acct.token,
  });
  assert.equal(gstr1Res.status, 200, gstr1Res.text);
  assert.ok(gstr1Res.text.includes(gstA.taxInvoice.document_number));

  // 12. Close both floor sessions, verify SHA-256 ledger chain & Prometheus metrics
  assert.equal(
    (await req('POST', `/api/v1/auction/sessions/${sessionAId}/close`, {
      token: hAdmin.token,
      body: { unsoldPolicy: 'RETURN_TO_FISHER' },
    })).status,
    200
  );
  assert.equal(
    (await req('POST', `/api/v1/auction/sessions/${sessionBId}/close`, {
      token: hAdmin.token,
      body: { unsoldPolicy: 'RETURN_TO_FISHER' },
    })).status,
    200
  );

  const verifyRes = await req('GET', '/api/v1/ledger/verify', { token: acct.token });
  assert.equal(verifyRes.status, 200, verifyRes.text);
  const verified = verifyRes.json as { verified: boolean; entryCount: number };
  assert.equal(verified.verified, true, 'Full-day ledger SHA-256 hash chain must verify cleanly');
  assert.ok(verified.entryCount >= 14, `Expected >= 14 ledger entries, got ${verified.entryCount}`);

  const promRes = await req('GET', '/api/v1/metrics', {
    token: hAdmin.token,
    headers: { accept: 'text/plain' },
  });
  assert.equal(promRes.status, 200);
  assert.match(promRes.text, /harbouros_ledger_verify_ok 1/);
});
