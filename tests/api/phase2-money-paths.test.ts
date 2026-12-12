import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { Server } from 'node:http';
import { createApiApp } from '../../src/server/app.ts';
import { config, parseEnvConfig } from '../../src/server/config.ts';
import {
  computeSensitiveBlindIndex,
  decryptSensitiveValue,
  encryptSensitiveValue,
} from '../../src/server/platform/crypto-envelope.ts';
import { signAccessJwt } from '../../src/server/platform/auth.ts';
import {
  resetProviderOverridesForTests,
  setBankVerificationPortForTests,
  setPaymentsPortForTests,
} from '../../src/server/platform/providers.ts';
import { reconcileStuckPaymentIntents } from '../../src/server/modules/payments/index.ts';
import { signIso20022BankNodalRawBody } from '../../src/server/adapters/bank-nodal-iso20022.ts';
import { LocalTestPaymentsAdapter } from '../../src/server/adapters/payments-razorpay.ts';
import { formatVerifiedPayoutFile } from '../../src/shared/domain/payout-file.ts';
import { bootstrapTestDatabase } from '../helpers/pg-bootstrap.ts';
import { createIsolatedTenant } from '../helpers/fixtures.ts';

function hmacHex(secret: string, data: string): string {
  return crypto.createHmac('sha256', secret).update(data, 'utf8').digest('hex');
}

test('Phase 2 Money Paths — Split Secrets, Encrypted Bank KYC, Server Payout Files, Lifecycle & Razorpay Escrow', async (t) => {
  const { db, platformDb, close } = await bootstrapTestDatabase();
  const app = createApiApp(db, undefined, platformDb);
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  async function req(
    method: string,
    routePath: string,
    opts?: { token?: string; body?: unknown; rawBody?: string; headers?: Record<string, string> }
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
    const text = await res.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, text, json, headers: res.headers };
  }

  await t.test('P2.1: Split secrets fail closed when shared or weak in production + AES-256-GCM AAD integrity', () => {
    const baseProdEnv: Record<string, string> = {
      NODE_ENV: 'production',
      DEMO_MODE: 'false',
      DATABASE_URL: 'postgres://harbour_app:pass@10.0.0.2:5432/harbouros',
      DATABASE_PLATFORM_URL: 'postgres://harbour_platform:pass@10.0.0.2:5432/harbouros',
      JWT_ACCESS_SECRET: 'A'.repeat(48),
      QR_HMAC_SECRET: 'B'.repeat(48),
      PAYMENTS_WEBHOOK_SECRET: 'C'.repeat(48),
      BANK_NODAL_WEBHOOK_SECRET: 'D'.repeat(48),
      APP_ENCRYPTION_KEY: 'E'.repeat(48),
      PAYMENTS_PROVIDER: 'razorpay',
      RAZORPAY_KEY_ID: 'rzp_live_123456',
      RAZORPAY_KEY_SECRET: 'secret_live_123456',
      SMS_PROVIDER: 'msg91',
      MSG91_AUTH_KEY: 'msg91_live_key_123456',
      MSG91_SENDER_ID: 'HRBROS',
      MSG91_OTP_TEMPLATE_ID: '1207168000000000001',
      MSG91_LOT_SOLD_TEMPLATE_ID: '1207168000000000002',
      MSG91_PAYOUT_READY_TEMPLATE_ID: '1207168000000000003',
      CORS_ALLOWED_ORIGINS: 'https://harbouros.kerala.gov.in',
    };
    const okCfg = parseEnvConfig(baseProdEnv);
    assert.equal(okCfg.PAYMENTS_PROVIDER, 'razorpay');

    // Reusing QR_HMAC_SECRET as PAYMENTS_WEBHOOK_SECRET must throw!
    assert.throws(
      () =>
        parseEnvConfig({
          ...baseProdEnv,
          PAYMENTS_WEBHOOK_SECRET: baseProdEnv.QR_HMAC_SECRET!,
        }),
      /distinct|shared|reused/i
    );

    // Reusing JWT_ACCESS_SECRET as APP_ENCRYPTION_KEY must throw!
    assert.throws(
      () =>
        parseEnvConfig({
          ...baseProdEnv,
          APP_ENCRYPTION_KEY: baseProdEnv.JWT_ACCESS_SECRET!,
        }),
      /distinct|shared|reused/i
    );

    // local_test payment provider must fail closed in production!
    assert.throws(
      () =>
        parseEnvConfig({
          ...baseProdEnv,
          PAYMENTS_PROVIDER: 'local_test',
        }),
      /local_test|production/i
    );

    // AES-256-GCM envelope encryption + AAD tamper rejection + blind index
    const ct = encryptSensitiveValue('14520100088123', okCfg.APP_ENCRYPTION_KEY, 'ten-1:BNK-1');
    assert.ok(!ct.includes('14520100088123'));
    assert.equal(
      decryptSensitiveValue(ct, okCfg.APP_ENCRYPTION_KEY, 'ten-1:BNK-1'),
      '14520100088123'
    );
    assert.throws(() => decryptSensitiveValue(ct, okCfg.APP_ENCRYPTION_KEY, 'ten-1:BNK-2'));
    const idx1 = computeSensitiveBlindIndex('ten-1:14520100088123', okCfg.APP_ENCRYPTION_KEY);
    const idx2 = computeSensitiveBlindIndex('ten-2:14520100088123', okCfg.APP_ENCRYPTION_KEY);
    assert.notEqual(idx1, idx2);

    // Strict payout file formatter rejects fake/empty rows and mismatched totals
    assert.throws(
      () =>
        formatVerifiedPayoutFile('FEDERAL_BANK', {
          batchCode: 'MUN-PAY-1',
          harbourName: 'MUN',
          totalAmountPaise: '50000',
          createdAtIso: new Date().toISOString(),
          items: [
            {
              beneficiaryId: 'FSH-1',
              beneficiaryName: 'Fisher',
              bankAccountNo: '14520100088123',
              ifscCode: 'FDRL0001001',
              amountPaise: '40000',
            },
          ],
        }),
      /PAYOUT_TOTAL_MISMATCH/
    );
  });

  await t.test('P2.2: Beneficiary bank accounts CRUD, masking, penny-drop, dual-operator verify, and DPDP erasure', async () => {
    const iso = await createIsolatedTenant(platformDb, 'p2-kyc');
    const acctUser = iso.users.find((u) => u.role === 'ACCOUNTANT')!;
    const adminUser = iso.users.find((u) => u.role === 'HARBOUR_ADMIN')!;
    const fisherUser = iso.users.find((u) => u.role === 'FISHERMAN_BOAT_OWNER')!;

    const acctToken = await signAccessJwt({
      sub: acctUser.userId,
      tenantId: iso.tenantId,
      role: 'ACCOUNTANT',
      fullName: acctUser.fullName,
      phoneE164: acctUser.phoneE164,
      entityRefId: null,
    });
    const adminToken = await signAccessJwt({
      sub: adminUser.userId,
      tenantId: iso.tenantId,
      role: 'HARBOUR_ADMIN',
      fullName: adminUser.fullName,
      phoneE164: adminUser.phoneE164,
      entityRefId: null,
    });
    const fisherToken = await signAccessJwt({
      sub: fisherUser.userId,
      tenantId: iso.tenantId,
      role: 'FISHERMAN_BOAT_OWNER',
      fullName: fisherUser.fullName,
      phoneE164: fisherUser.phoneE164,
      entityRefId: fisherUser.entityRefId,
    });

    // Reject invalid IFSC
    const badIfsc = await req('POST', '/api/v1/beneficiary-bank-accounts', {
      token: acctToken,
      body: {
        beneficiaryType: 'FISHERMAN',
        beneficiaryEntityId: iso.fishermanId,
        holderName: 'Joseph K',
        ifscCode: 'INVALID123',
        accountNumber: '98765432101234',
      },
    });
    assert.equal(badIfsc.status, 400);

    // Register new fisherman bank account (replaces fixture's active account as PENDING)
    const rawAcct = '98765432101234';
    const createdRes = await req('POST', '/api/v1/beneficiary-bank-accounts', {
      token: acctToken,
      body: {
        beneficiaryType: 'FISHERMAN',
        beneficiaryEntityId: iso.fishermanId,
        holderName: 'Joseph K',
        ifscCode: 'sbin0004321',
        accountNumber: rawAcct,
        bankName: 'State Bank of India',
      },
    });
    assert.equal(createdRes.status, 201, `Create failed: ${createdRes.text}`);
    assert.ok(!createdRes.text.includes(rawAcct), 'Plaintext account number must never leak in API response');
    const created = createdRes.json as {
      bankAccountId: string;
      ifscCode: string;
      accountNumberMasked: string;
      verificationStatus: string;
    };
    assert.equal(created.ifscCode, 'SBIN0004321');
    assert.equal(created.accountNumberMasked, '••••••••••1234');
    assert.equal(created.verificationStatus, 'PENDING');

    // Dual-operator manual verify: Step 1 by Accountant -> PENDING_SECOND_APPROVAL
    const step1 = await req(
      'POST',
      `/api/v1/beneficiary-bank-accounts/${created.bankAccountId}/verify-manual`,
      { token: acctToken, body: { verificationNote: 'Passbook checked by Accountant' } }
    );
    assert.equal(step1.status, 200, step1.text);
    assert.equal(
      (step1.json as { verificationStatus: string }).verificationStatus,
      'PENDING_SECOND_APPROVAL'
    );

    // Same operator attempting Step 2 must be rejected 403
    const sameOp = await req(
      'POST',
      `/api/v1/beneficiary-bank-accounts/${created.bankAccountId}/verify-manual`,
      { token: acctToken, body: { verificationNote: 'Self-confirm attempt' } }
    );
    assert.equal(sameOp.status, 403);

    // Different operator (Harbour Admin) confirms Step 2 -> VERIFIED
    const step2 = await req(
      'POST',
      `/api/v1/beneficiary-bank-accounts/${created.bankAccountId}/verify-manual`,
      { token: adminToken, body: { verificationNote: 'Counter-verified by Harbour Secretary' } }
    );
    assert.equal(step2.status, 200, step2.text);
    const verified = step2.json as { verificationStatus: string; verificationMethod: string };
    assert.equal(verified.verificationStatus, 'VERIFIED');
    assert.equal(verified.verificationMethod, 'DUAL_OPERATOR_MANUAL');

    // Penny-drop verification via BankVerificationPort override
    const pennyAcctRes = await req('POST', '/api/v1/beneficiary-bank-accounts', {
      token: acctToken,
      body: {
        beneficiaryType: 'AUCTIONEER',
        beneficiaryEntityId: `LIC-${iso.tenantId}-01`,
        holderName: 'Licensed Auctioneer',
        ifscCode: 'FDRL0001001',
        accountNumber: '11223344556677',
      },
    });
    assert.equal(pennyAcctRes.status, 201, pennyAcctRes.text);
    const pennyAcctId = (pennyAcctRes.json as { bankAccountId: string }).bankAccountId;

    setBankVerificationPortForTests({
      providerName: 'razorpayx_test_stub',
      verifyBankAccountPennyDrop: async (input) => {
        assert.equal(input.accountNumber, '11223344556677');
        assert.equal(input.ifscCode, 'FDRL0001001');
        return {
          status: 'VERIFIED',
          providerRef: 'fav_test_991122',
          registeredName: 'Licensed Auctioneer',
          failureReason: null,
        };
      },
    });
    try {
      const pdRes = await req(
        'POST',
        `/api/v1/beneficiary-bank-accounts/${pennyAcctId}/verify-penny-drop`,
        { token: acctToken, body: {} }
      );
      assert.equal(pdRes.status, 200, pdRes.text);
      const pdBody = pdRes.json as {
        verificationStatus: string;
        verificationMethod: string;
        providerValidationRef: string;
      };
      assert.equal(pdBody.verificationStatus, 'VERIFIED');
      assert.equal(pdBody.verificationMethod, 'PENNY_DROP');
      assert.equal(pdBody.providerValidationRef, 'fav_test_991122');
    } finally {
      resetProviderOverridesForTests();
    }

    // DPDP erasure wipes fisherman bank account ciphertext, IFSC, holder name, and deactivates it
    const eraseRes = await req('POST', '/api/v1/privacy/erase', {
      token: fisherToken,
      body: { reason: 'DPDP Section 12 test erasure' },
    });
    assert.equal(eraseRes.status, 200, eraseRes.text);
    const dbRow = await platformDb.query<{
      verification_status: string;
      holder_name: string;
      ifsc_code: string;
      account_number_ciphertext: string;
      is_active: boolean;
    }>(
      `SELECT verification_status, holder_name, ifsc_code, account_number_ciphertext, is_active
       FROM harbour.beneficiary_bank_accounts WHERE bank_account_id = $1`,
      [created.bankAccountId]
    );
    assert.equal(dbRow.rows[0]?.verification_status, 'ERASED');
    assert.ok(dbRow.rows[0]?.holder_name.startsWith('ERASED'));
    assert.ok(dbRow.rows[0]?.ifsc_code.startsWith('ERASED'));
    assert.equal(dbRow.rows[0]?.account_number_ciphertext, 'ERASED');
    assert.equal(dbRow.rows[0]?.is_active, false);
  });

  await t.test('P2.3: Multi-beneficiary payout batches, unverified exclusion, server payout CSV, lifecycle, compensating reversal & retry', async () => {
    const iso = await createIsolatedTenant(platformDb, 'p2-pay');
    const tokens = Object.fromEntries(
      await Promise.all(
        iso.users.map(async (u) => [
          u.role,
          await signAccessJwt({
            sub: u.userId,
            tenantId: iso.tenantId,
            role: u.role,
            fullName: u.fullName,
            phoneE164: u.phoneE164,
            entityRefId: u.entityRefId,
          }),
        ])
      )
    );

    // Weigh, inspect, and allocate a lot so FISHERMAN, AUCTIONEER, HMS, and COOP all earn payables!
    const weigh = await req('POST', '/api/v1/lots', {
      token: tokens.WEIGHING_OPERATOR,
      body: {
        vesselId: `VES-${iso.tenantId}-01`,
        speciesId: iso.speciesId,
        totalBoxes: 4,
        netGrams: '200000',
        coreTempC: 1.8,
        weightSource: 'BLE_SCALE',
      },
    });
    assert.equal(weigh.status, 201, weigh.text);
    const lotId = (weigh.json as { lotId: string }).lotId;

    const insp = await req('POST', `/api/v1/lots/${lotId}/inspect`, {
      token: tokens.AUTHORIZED_INSPECTOR,
      body: { grade: 'A_EXPORT', coreTempC: 1.8, notes: 'Fresh' },
    });
    assert.equal(insp.status, 200, insp.text);

    const alloc = await req('POST', `/api/v1/lots/${lotId}/allocate`, {
      token: tokens.LICENSED_AUCTIONEER,
      headers: { 'Idempotency-Key': `P2-ALLOC-${lotId}` },
      body: {
        sessionId: iso.sessionId,
        auctionMode: 'PHYSICAL_SHOUT',
        auctioneerLicenceId: `LIC-${iso.tenantId}-01`,
        buyerId: iso.buyerId,
        boxesAllocated: 4,
        pricePerKgPaise: '50000',
        fencingToken: 1,
      },
    });
    assert.equal(alloc.status, 201, alloc.text);

    // Deactivate fisherman's verified bank account temporarily -> FISHERMAN-only batch must fail 422 UNVERIFIED_BENEFICIARIES_ONLY
    const listAccts = await req(
      'GET',
      '/api/v1/beneficiary-bank-accounts?beneficiaryType=FISHERMAN',
      { token: tokens.ACCOUNTANT }
    );
    assert.equal(listAccts.status, 200);
    const fisherBankId = (listAccts.json as { items: Array<{ bankAccountId: string }> }).items[0]!
      .bankAccountId;
    await req('DELETE', `/api/v1/beneficiary-bank-accounts/${fisherBankId}`, {
      token: tokens.ACCOUNTANT,
    });

    const blockedBatch = await req('POST', '/api/v1/payout-batches', {
      token: tokens.ACCOUNTANT,
      body: { beneficiaryTypes: ['FISHERMAN'] },
    });
    assert.equal(blockedBatch.status, 422, blockedBatch.text);

    // Re-register & dual-operator verify fisherman account
    const newBankRes = await req('POST', '/api/v1/beneficiary-bank-accounts', {
      token: tokens.ACCOUNTANT,
      body: {
        beneficiaryType: 'FISHERMAN',
        beneficiaryEntityId: iso.fishermanId,
        holderName: 'Antony Verified',
        ifscCode: 'FDRL0001001',
        accountNumber: '14520100099887',
      },
    });
    const newBankId = (newBankRes.json as { bankAccountId: string }).bankAccountId;
    await req('POST', `/api/v1/beneficiary-bank-accounts/${newBankId}/verify-manual`, {
      token: tokens.ACCOUNTANT,
      body: { verificationNote: 'Key 1 verified' },
    });
    await req('POST', `/api/v1/beneficiary-bank-accounts/${newBankId}/verify-manual`, {
      token: tokens.HARBOUR_ADMIN,
      body: { verificationNote: 'Key 2 verified' },
    });

    // Generate multi-beneficiary batch covering FISHERMAN, AUCTIONEER, HMS, COOP!
    const batchRes = await req('POST', '/api/v1/payout-batches', {
      token: tokens.ACCOUNTANT,
      body: { beneficiaryTypes: ['FISHERMAN', 'AUCTIONEER', 'HMS', 'COOP'] },
    });
    assert.equal(batchRes.status, 201, batchRes.text);
    const batch = batchRes.json as {
      batchId: string;
      batchCode: string;
      lifecycleState: string;
      totalAmountPaise: string;
      itemCount: number;
      items: Array<{
        itemId: string;
        beneficiaryType: string;
        accountId: string;
        amountPaise: string;
      }>;
    };
    assert.equal(batch.lifecycleState, 'GENERATED');
    assert.equal(batch.itemCount, 4, `Expected 4 beneficiary items (FISHERMAN, AUCTIONEER, HMS, COOP), got ${batch.itemCount}`);
    const types = new Set(batch.items.map((i) => i.beneficiaryType));
    assert.deepEqual(types, new Set(['FISHERMAN', 'AUCTIONEER', 'HMS', 'COOP']));

    // Download server-side CSV in all 3 formats & verify real decrypted account number + exact batch total
    for (const fmt of ['FEDERAL_BANK', 'SBI_CINB', 'RAZORPAYX'] as const) {
      const fileRes = await req('GET', `/api/v1/payout-batches/${batch.batchId}/file?format=${fmt}`, {
        token: tokens.ACCOUNTANT,
      });
      assert.equal(fileRes.status, 200, `${fmt} file failed: ${fileRes.text}`);
      assert.equal(fileRes.headers.get('x-payout-batch-total-paise'), batch.totalAmountPaise);
      assert.equal(fileRes.headers.get('x-payout-row-count'), '4');
      assert.ok(fileRes.text.includes('14520100099887'), `${fmt} CSV must contain real decrypted verified account`);
      assert.ok(!fileRes.text.includes('PENDING_KYC_ACCT'), `${fmt} CSV must never contain fake placeholder`);
    }

    // Submit batch: GENERATED -> SUBMITTED
    const submitRes = await req('POST', `/api/v1/payout-batches/${batch.batchId}/submit`, {
      token: tokens.ACCOUNTANT,
      body: {},
    });
    assert.equal(submitRes.status, 200, submitRes.text);
    assert.equal((submitRes.json as { lifecycleState: string }).lifecycleState, 'SUBMITTED');

    // Reconcile 2 items as PAID and 1 item (FISHERMAN) as RETURNED via item reconciliation -> PARTIALLY_RECONCILED + compensating journal
    const fisherItem = batch.items.find((i) => i.beneficiaryType === 'FISHERMAN')!;
    const auctItem = batch.items.find((i) => i.beneficiaryType === 'AUCTIONEER')!;
    const hmsItem = batch.items.find((i) => i.beneficiaryType === 'HMS')!;
    const coopItem = batch.items.find((i) => i.beneficiaryType === 'COOP')!;

    const partialRec = await req(
      'POST',
      `/api/v1/payout-batches/${batch.batchId}/reconcile-items`,
      {
        token: tokens.ACCOUNTANT,
        body: {
          items: [
            { itemId: auctItem.itemId, status: 'PAID', bankUtr: 'FDRL261112100001' },
            { itemId: hmsItem.itemId, status: 'PAID', bankUtr: 'FDRL261112100002' },
            {
              itemId: fisherItem.itemId,
              status: 'RETURNED',
              bankUtr: 'FDRL261112100003',
              reason: 'Beneficiary account frozen at destination branch',
            },
          ],
        },
      }
    );
    assert.equal(partialRec.status, 200, partialRec.text);
    const partialBody = partialRec.json as {
      lifecycleState: string;
      items: Array<{ itemId: string; status: string; compensatingJournalId: string | null }>;
    };
    assert.equal(partialBody.lifecycleState, 'PARTIALLY_RECONCILED');
    const returnedResult = partialBody.items.find((i) => i.itemId === fisherItem.itemId);
    assert.ok(returnedResult?.compensatingJournalId, 'Expected compensatingJournalId for returned item');

    // Verify fisherman payable account balance was restored by compensating journal!
    const restoredBalRes = await platformDb.query<{ balance_paise: string }>(
      `SELECT balance_paise::text AS balance_paise FROM ledger.accounts WHERE account_id = $1`,
      [fisherItem.accountId]
    );
    assert.equal(restoredBalRes.rows[0]?.balance_paise, fisherItem.amountPaise);

    // Reconcile final COOP item via ISO 20022 camt.054 bank-nodal webhook signed with BANK_NODAL_WEBHOOK_SECRET!
    const camtPayload = {
      tenantId: iso.tenantId,
      timestampSec: Math.floor(Date.now() / 1000),
      BkToCstmrDbtCdtNtfctn: {
        GrpHdr: { MsgId: `CAMT-${crypto.randomUUID()}`, MsgRcpt: { Nm: 'FEDERAL_BANK' } },
        Ntfctn: [
          {
            Ntry: [
              {
                AcctSvcrRef: batch.batchCode,
                EndToEndId: coopItem.itemId,
                Utr: 'FDRL261112100004',
                Sts: 'BOOK',
              },
            ],
          },
        ],
      },
    };
    const camtRaw = JSON.stringify(camtPayload);

    // Signing bank-nodal webhook with QR_HMAC_SECRET must be rejected 401!
    const badSig = signIso20022BankNodalRawBody({
      rawBody: camtRaw,
      timestampSec: camtPayload.timestampSec,
      webhookSecret: config.QR_HMAC_SECRET,
    });
    const badWebhook = await req('POST', '/api/v1/webhooks/bank-nodal', {
      rawBody: camtRaw,
      headers: {
        'X-Bank-Nodal-Signature': badSig.signatureHeader,
        'X-Bank-Nodal-Timestamp': badSig.timestampHeader,
      },
    });
    assert.equal(badWebhook.status, 401);

    // Signing with BANK_NODAL_WEBHOOK_SECRET succeeds and transitions batch to RECONCILED!
    const goodSig = signIso20022BankNodalRawBody({
      rawBody: camtRaw,
      timestampSec: camtPayload.timestampSec,
      webhookSecret: config.BANK_NODAL_WEBHOOK_SECRET,
    });
    const goodWebhook = await req('POST', '/api/v1/webhooks/bank-nodal', {
      rawBody: camtRaw,
      headers: {
        'X-Bank-Nodal-Signature': goodSig.signatureHeader,
        'X-Bank-Nodal-Timestamp': goodSig.timestampHeader,
      },
    });
    assert.equal(goodWebhook.status, 200, goodWebhook.text);

    // Retry the RETURNED fisherman item into a brand-new payout batch
    const retryRes = await req('POST', `/api/v1/payout-batches/${batch.batchId}/retry-failed`, {
      token: tokens.ACCOUNTANT,
      body: {},
    });
    assert.equal(retryRes.status, 201, retryRes.text);
    const retryBatch = retryRes.json as {
      batchId: string;
      retryOfBatchId: string;
      totalAmountPaise: string;
      itemCount: number;
    };
    assert.equal(retryBatch.retryOfBatchId, batch.batchId);
    assert.equal(retryBatch.itemCount, 1);
    assert.equal(retryBatch.totalAmountPaise, fisherItem.amountPaise);

    // Ledger SHA-256 hash chain must remain 100% verified after batch, compensating journal, and retry batch!
    const verifyRes = await req('GET', '/api/v1/ledger/verify', { token: tokens.ACCOUNTANT });
    assert.equal(verifyRes.status, 200);
    assert.equal((verifyRes.json as { verified: boolean }).verified, true);
  });

  await t.test('P2.4: Buyer payment intents, Razorpay webhook without internal IDs, idempotency, amount check, and stuck-intent reconciliation', async () => {
    const iso = await createIsolatedTenant(platformDb, 'p2-rzp');
    const buyerUser = iso.users.find((u) => u.role === 'WHOLESALE_BUYER')!;
    const acctUser = iso.users.find((u) => u.role === 'ACCOUNTANT')!;
    const buyerToken = await signAccessJwt({
      sub: buyerUser.userId,
      tenantId: iso.tenantId,
      role: 'WHOLESALE_BUYER',
      fullName: buyerUser.fullName,
      phoneE164: buyerUser.phoneE164,
      entityRefId: buyerUser.entityRefId,
    });
    const acctToken = await signAccessJwt({
      sub: acctUser.userId,
      tenantId: iso.tenantId,
      role: 'ACCOUNTANT',
      fullName: acctUser.fullName,
      phoneE164: acctUser.phoneE164,
      entityRefId: null,
    });

    // 1. Buyer creates a payment intent (server maps providerReference -> tenantId + buyerId)
    const intentRes = await req('POST', `/api/v1/buyers/${iso.buyerId}/payment-intents`, {
      token: buyerToken,
      body: { amountPaise: '2500000', channel: 'UPI_QR', description: 'Morning escrow top-up' },
    });
    assert.equal(intentRes.status, 201, intentRes.text);
    const intent = intentRes.json as {
      intentId: string;
      providerReference: string;
      status: string;
      upiIntentUri: string | null;
    };
    assert.equal(intent.status, 'PENDING');
    assert.ok(intent.providerReference.length > 5);

    const beforeBuyer = await platformDb.query<{ escrow_balance_paise: string }>(
      `SELECT escrow_balance_paise::text AS escrow_balance_paise FROM harbour.buyers WHERE buyer_id = $1`,
      [iso.buyerId]
    );
    const escrowBefore = BigInt(beforeBuyer.rows[0]!.escrow_balance_paise);

    // 2. Razorpay webhook carries ONLY providerReference — NO tenantId or buyerId!
    const rzpPayload = {
      id: `evt_rzp_${crypto.randomUUID().slice(0, 10)}`,
      event: 'payment_link.paid',
      payload: {
        payment_link: { entity: { id: intent.providerReference } },
        payment: {
          entity: {
            id: `pay_${crypto.randomUUID().slice(0, 10)}`,
            amount: 2500000,
            currency: 'INR',
            status: 'captured',
            acquirer_data: { rrn: '431209887766' },
          },
        },
      },
    };
    const rzpRaw = JSON.stringify(rzpPayload);

    // Wrong secret (QR_HMAC_SECRET) MUST fail 401
    const badRzp = await req('POST', '/api/v1/webhooks/payments/razorpay', {
      rawBody: rzpRaw,
      headers: { 'X-Razorpay-Signature': hmacHex(config.QR_HMAC_SECRET, rzpRaw) },
    });
    assert.equal(badRzp.status, 401);

    // Tampered amount MUST fail 422 AMOUNT_MISMATCH
    const tamperedPayload = {
      ...rzpPayload,
      id: `evt_tamper_${crypto.randomUUID().slice(0, 8)}`,
      payload: {
        ...rzpPayload.payload,
        payment: { ...rzpPayload.payload.payment, entity: { ...rzpPayload.payload.payment.entity, amount: 100 } },
      },
    };
    const tamperedRaw = JSON.stringify(tamperedPayload);
    const tamperedRes = await req('POST', '/api/v1/webhooks/payments/razorpay', {
      rawBody: tamperedRaw,
      headers: { 'X-Razorpay-Signature': hmacHex(config.PAYMENTS_WEBHOOK_SECRET, tamperedRaw) },
    });
    assert.equal(tamperedRes.status, 422, tamperedRes.text);

    // Valid Razorpay webhook signed with PAYMENTS_WEBHOOK_SECRET credits escrow!
    const okRzp = await req('POST', '/api/v1/webhooks/payments/razorpay', {
      rawBody: rzpRaw,
      headers: { 'X-Razorpay-Signature': hmacHex(config.PAYMENTS_WEBHOOK_SECRET, rzpRaw) },
    });
    assert.equal(okRzp.status, 201, okRzp.text);
    const okBody = okRzp.json as { webhookStatus: string; idempotentReplay: boolean; journalId: string };
    assert.equal(okBody.webhookStatus, 'VERIFIED_AND_CREDITED');
    assert.equal(okBody.idempotentReplay, false);

    // Exact replay on same provider event ID must be idempotent and NOT double-credit!
    const replayRzp = await req('POST', '/api/v1/webhooks/payments/razorpay', {
      rawBody: rzpRaw,
      headers: { 'X-Razorpay-Signature': hmacHex(config.PAYMENTS_WEBHOOK_SECRET, rzpRaw) },
    });
    assert.equal(replayRzp.status, 200, replayRzp.text);
    assert.equal((replayRzp.json as { idempotentReplay: boolean }).idempotentReplay, true);

    const afterBuyer = await platformDb.query<{ escrow_balance_paise: string }>(
      `SELECT escrow_balance_paise::text AS escrow_balance_paise FROM harbour.buyers WHERE buyer_id = $1`,
      [iso.buyerId]
    );
    assert.equal(BigInt(afterBuyer.rows[0]!.escrow_balance_paise), escrowBefore + 2_500_000n);

    // 3. Stuck-intent reconciliation job polls provider and credits missed webhook!
    const stuckRes = await req('POST', `/api/v1/buyers/${iso.buyerId}/payment-intents`, {
      token: buyerToken,
      body: { amountPaise: '1000000', channel: 'PAYMENT_LINK' },
    });
    assert.equal(stuckRes.status, 201, stuckRes.text);
    const stuckIntent = stuckRes.json as { intentId: string; providerReference: string };

    // Backdate created_at so reconciliation job considers it stuck (>5 min old)
    await platformDb.query(
      `UPDATE payments.payment_intents SET created_at = NOW() - INTERVAL '10 minutes' WHERE intent_id = $1`,
      [stuckIntent.intentId]
    );

    const baseAdapter = new LocalTestPaymentsAdapter();
    setPaymentsPortForTests({
      providerName: baseAdapter.providerName,
      createPaymentIntent: baseAdapter.createPaymentIntent.bind(baseAdapter),
      verifyWebhookSignature: baseAdapter.verifyWebhookSignature.bind(baseAdapter),
      parseWebhookEvent: baseAdapter.parseWebhookEvent.bind(baseAdapter),
      fetchPaymentIntentStatus: async (ref) => ({
        providerReference: ref,
        status: 'CAPTURED',
        amountPaise: 1_000_000n,
        providerPaymentId: 'pay_poll_reconciled_01',
        providerUtr: 'UTRPOLL998877',
        failureReason: null,
      }),
    });
    try {
      const reconSummary = await reconcileStuckPaymentIntents(platformDb, db, {
        olderThanSeconds: 300,
        limit: 20,
      });
      assert.ok(reconSummary.captured >= 1, `Expected >=1 captured intent, got ${JSON.stringify(reconSummary)}`);
    } finally {
      resetProviderOverridesForTests();
    }

    const finalBuyer = await platformDb.query<{ escrow_balance_paise: string }>(
      `SELECT escrow_balance_paise::text AS escrow_balance_paise FROM harbour.buyers WHERE buyer_id = $1`,
      [iso.buyerId]
    );
    assert.equal(BigInt(finalBuyer.rows[0]!.escrow_balance_paise), escrowBefore + 3_500_000n);

    // Ledger chain 100% verified after webhook + polled reconciliation!
    const verifyRes = await req('GET', '/api/v1/ledger/verify', { token: acctToken });
    assert.equal((verifyRes.json as { verified: boolean }).verified, true);
  });

  await new Promise<void>((resolve) => server.close(() => resolve()));
  await close();
});
