import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addDaysToBusinessDate,
  computeGstTaxSplit,
  extractStateCodeFromGstin,
  formatGstDocumentNumber,
  formatGstr1Csv,
  indianFinancialYear,
} from '../../src/shared/domain/gst-invoice.ts';
import { buildGstDocumentPdfBytes } from '../../src/shared/domain/gst-pdf.ts';
import { Msg91SmsAdapter } from '../../src/server/adapters/sms-msg91.ts';
import { parseEnvConfig } from '../../src/server/config.ts';
import { parseTenantExportArgs } from '../../scripts/tenant-export.ts';

test('Phase 4 Unit — Indian FY boundary, state code extraction & document numbering', () => {
  assert.equal(indianFinancialYear('2026-03-31'), '2025-26');
  assert.equal(indianFinancialYear('2026-04-01'), '2026-27');
  assert.equal(indianFinancialYear('2026-11-06'), '2026-27');
  assert.equal(indianFinancialYear('2027-01-15'), '2026-27');

  assert.equal(extractStateCodeFromGstin('32AAATM1204F1Z2', '29'), '32');
  assert.equal(extractStateCodeFromGstin('29ABCDE1234F1Z5', '32'), '29');
  assert.equal(extractStateCodeFromGstin(null, '33'), '33');

  assert.equal(
    formatGstDocumentNumber({
      shortCode: 'MUN',
      docType: 'TAX_INVOICE',
      financialYear: '2026-27',
      sequenceNo: 7,
    }),
    'TI/MUN/26-27/000007'
  );
  assert.equal(
    formatGstDocumentNumber({
      shortCode: 'MUN',
      docType: 'BILL_OF_SUPPLY',
      financialYear: '2026-27',
      sequenceNo: 12,
    }),
    'BS/MUN/26-27/000012'
  );
  assert.equal(addDaysToBusinessDate('2026-11-28', 15), '2026-12-13');
});

test('Phase 4 Unit — GST tax split enforces exact BigInt paise CGST+SGST vs IGST vs exempt', () => {
  // Intra-state 18% on odd paise (tax = round(10001 * 1800 / 10000) = 1800 -> 900 + 900)
  // And 10003 * 1800 / 10000 = 1800.54 -> 1801 -> cgst 900 + sgst 901 = 1801 exact penny conservation
  const intraOdd = computeGstTaxSplit({
    taxableValuePaise: 10003n,
    gstRateBps: 1800,
    supplierStateCode: '32',
    placeOfSupplyStateCode: '32',
  });
  assert.equal(intraOdd.supplyScope, 'INTRA_STATE');
  assert.equal(intraOdd.totalTaxPaise, 1801n);
  assert.equal(intraOdd.cgstPaise + intraOdd.sgstPaise, intraOdd.totalTaxPaise);
  assert.equal(intraOdd.igstPaise, 0n);
  assert.equal(intraOdd.totalInvoicePaise, 11804n);

  // Inter-state (Kerala 32 -> Karnataka 29): 18% goes 100% to IGST
  const inter = computeGstTaxSplit({
    taxableValuePaise: 2500000n,
    gstRateBps: 1800,
    supplierStateCode: '32',
    placeOfSupplyStateCode: '29',
  });
  assert.equal(inter.supplyScope, 'INTER_STATE');
  assert.equal(inter.cgstPaise, 0n);
  assert.equal(inter.sgstPaise, 0n);
  assert.equal(inter.igstPaise, 450000n);
  assert.equal(inter.totalInvoicePaise, 2950000n);

  // Fresh fish Bill of Supply (HSN 0302, 0% exempt)
  const exempt = computeGstTaxSplit({
    taxableValuePaise: 500000n,
    gstRateBps: 0,
    supplierStateCode: '32',
    placeOfSupplyStateCode: '29',
  });
  assert.equal(exempt.totalTaxPaise, 0n);
  assert.equal(exempt.cgstPaise, 0n);
  assert.equal(exempt.sgstPaise, 0n);
  assert.equal(exempt.igstPaise, 0n);
  assert.equal(exempt.totalInvoicePaise, 500000n);
});

test('Phase 4 Unit — GST PDF 1.4 generator & GSTR-1 CSV formula neutralization', () => {
  const pdf = buildGstDocumentPdfBytes({
    docType: 'TAX_INVOICE',
    documentNumber: 'TI/MUN/26-27/000001',
    financialYear: '2026-27',
    businessDate: '2026-11-06',
    supplierName: 'Munambam HMS',
    supplierGstin: '32AAATM1204F1Z2',
    supplierStateCode: '32',
    supplierAddress: 'Munambam Harbour, Ernakulam, Kerala',
    recipientName: 'Malabar Marine Exports Pvt Ltd',
    recipientGstin: '32AABCM9911A1Z9',
    placeOfSupplyStateCode: '32',
    supplyScope: 'INTRA_STATE',
    taxableValuePaise: '10000',
    cgstPaise: '900',
    sgstPaise: '900',
    igstPaise: '0',
    totalTaxPaise: '1800',
    totalInvoicePaise: '11800',
    lines: [
      {
        lineNo: 1,
        description: 'Buyer facilitation fee - Lot MUN-001',
        hsnSacCode: '996211',
        quantityLabel: '10 boxes',
        taxableValuePaise: '10000',
        gstRateBps: 1800,
        cgstPaise: '900',
        sgstPaise: '900',
        igstPaise: '0',
        lineTotalPaise: '11800',
      },
    ],
  });
  const pdfText = Buffer.from(pdf).toString('latin1');
  assert.ok(pdfText.startsWith('%PDF-1.4'));
  assert.ok(pdfText.trimEnd().endsWith('%%EOF'));
  assert.ok(pdfText.includes('TI/MUN/26-27/000001'));
  assert.ok(pdfText.includes('32AAATM1204F1Z2'));
  assert.ok(pdfText.includes('996211'));

  const csv = formatGstr1Csv([
    {
      docType: 'TAX_INVOICE',
      documentNumber: 'TI/MUN/26-27/000001',
      businessDate: '2026-11-06',
      recipientGstin: '32AABCM9911A1Z9',
      recipientName: '=HYPERLINK("http://evil")',
      placeOfSupplyStateCode: '32',
      supplyScope: 'INTRA_STATE',
      hsnSacCode: '996211',
      gstRateBps: 1800,
      taxableValuePaise: '10000',
      cgstPaise: '900',
      sgstPaise: '900',
      igstPaise: '0',
      totalInvoicePaise: '11800',
    },
    {
      docType: 'BILL_OF_SUPPLY',
      documentNumber: 'BS/MUN/26-27/000001',
      businessDate: '2026-11-06',
      recipientGstin: null,
      recipientName: 'Cash Buyer',
      placeOfSupplyStateCode: '32',
      supplyScope: 'INTRA_STATE',
      hsnSacCode: '0302',
      gstRateBps: 0,
      taxableValuePaise: '250000',
      cgstPaise: '0',
      sgstPaise: '0',
      igstPaise: '0',
      totalInvoicePaise: '250000',
    },
  ]);

  assert.ok(csv.includes('B2B,TAX_INVOICE,TI/MUN/26-27/000001'));
  assert.ok(csv.includes('NIL_EXEMPT_BOS,BILL_OF_SUPPLY,BS/MUN/26-27/000001'));
  // Formula injection neutralized with leading apostrophe
  assert.ok(csv.includes(`"'=HYPERLINK(""http://evil"")"`));
});

test('Phase 4 Unit — MSG91 routes OTP to /api/v5/otp, Flow to /api/v5/flow/ with Unicode, and never falls back to OTP for unknown codes', async (t) => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ url, body });
    return new Response(JSON.stringify({ type: 'success', request_id: 'req-123' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  t.after(() => {
    globalThis.fetch = origFetch;
  });

  const adapter = new Msg91SmsAdapter({
    authKey: 'test-msg91-key',
    senderId: 'HRBROS',
    otpTemplateId: 'DLT_OTP_001',
    lotSoldTemplateId: 'DLT_LOT_002',
    payoutReadyTemplateId: 'DLT_PAY_003',
    baseUrl: 'https://control.msg91.com',
  });

  // 1. OTP_LOGIN uses /api/v5/otp
  await adapter.sendSms({
    eventId: 'evt-otp',
    tenantId: 'ten-unit-test',
    phoneE164: '+919847000001',
    templateCode: 'OTP_LOGIN',
    locale: 'en',
    messageText: 'OTP 123456',
    variables: { VAR1: '123456' },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'https://control.msg91.com/api/v5/otp');
  assert.equal(calls[0]!.body.template_id, 'DLT_OTP_001');

  // 2. LOT_SOLD in Malayalam uses /api/v5/flow/ with unicode: '1' and exact Flow template ID
  await adapter.sendSms({
    eventId: 'evt-lot-ml',
    tenantId: 'ten-unit-test',
    phoneE164: '+919847000002',
    templateCode: 'LOT_SOLD',
    dltTemplateId: 'DLT_LOT_ML_999',
    senderId: 'MNMHMS',
    locale: 'ml',
    isUnicode: true,
    messageText: 'ലോട്ട് വിറ്റു',
    variables: { lotCode: 'MUN-01' },
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.url, 'https://control.msg91.com/api/v5/flow/');
  assert.equal(calls[1]!.body.template_id, 'DLT_LOT_ML_999');
  assert.equal(calls[1]!.body.sender, 'MNMHMS');
  assert.equal(calls[1]!.body.unicode, '1');

  // 3. Unknown template code throws UNKNOWN_TEMPLATE_CODE and NEVER invokes fetch or otpTemplateId
  await assert.rejects(
    async () => {
      await adapter.sendSms({
        eventId: 'evt-unknown',
        tenantId: 'ten-unit-test',
        phoneE164: '+919847000003',
        templateCode: 'UNREGISTERED_ALERT',
        locale: 'en',
        messageText: 'Test',
        variables: {},
      });
    },
    /UNKNOWN_TEMPLATE_CODE/
  );
  assert.equal(calls.length, 2, 'fetch must never be called for an unknown template code');
});

test('Phase 4 Unit — Production config requires MSG91_LOT_SOLD_TEMPLATE_ID & MSG91_PAYOUT_READY_TEMPLATE_ID and CLI parses args', () => {
  const baseProdEnv: Record<string, string> = {
    NODE_ENV: 'production',
    DEMO_MODE: 'false',
    DB_DRIVER: 'pg',
    DATABASE_URL: 'postgres://app:pass@db.internal:5432/harbouros',
    DATABASE_PLATFORM_URL: 'postgres://platform:pass@db.internal:5432/harbouros',
    JWT_ACCESS_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    JWT_REFRESH_SECRET: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
    WEBHOOK_HMAC_SECRET: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
    QR_HMAC_SECRET: '223344556677889900aabbccddeeff11223344556677889900aabbccddeeff11',
    APP_ENCRYPTION_KEY: '11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff',
    CORS_ALLOWED_ORIGINS: 'https://harbouros.kerala.gov.in',
    SMS_PROVIDER: 'msg91',
    MSG91_AUTH_KEY: 'prod-msg91-auth-key',
    MSG91_SENDER_ID: 'HRBROS',
    MSG91_OTP_TEMPLATE_ID: '673a91c1d6fc05411c010001',
    MSG91_LOT_SOLD_TEMPLATE_ID: '673a91c1d6fc05411c010002',
    MSG91_PAYOUT_READY_TEMPLATE_ID: '673a91c1d6fc05411c010003',
    PAYMENTS_PROVIDER: 'razorpay',
    PAYMENTS_WEBHOOK_SECRET: '3344556677889900aabbccddeeff11223344556677889900aabbccddeeff1122',
    BANK_NODAL_WEBHOOK_SECRET: '44556677889900aabbccddeeff11223344556677889900aabbccddeeff112233',
    RAZORPAY_KEY_ID: 'rzp_live_123456',
    RAZORPAY_KEY_SECRET: 'rzp_live_secret_123456',
    RAZORPAY_WEBHOOK_SECRET: 'rzp_whsec_1234567890abcdef',
    BANK_VERIFICATION_PROVIDER: 'manual_only',
  };

  // Valid production env passes
  const parsed = parseEnvConfig(baseProdEnv);
  assert.equal(parsed.MSG91_LOT_SOLD_TEMPLATE_ID, '673a91c1d6fc05411c010002');
  assert.equal(parsed.MSG91_PAYOUT_READY_TEMPLATE_ID, '673a91c1d6fc05411c010003');

  // Missing MSG91_LOT_SOLD_TEMPLATE_ID fails closed in production
  const missingLotSold = { ...baseProdEnv, MSG91_LOT_SOLD_TEMPLATE_ID: '' };
  assert.throws(
    () => parseEnvConfig(missingLotSold),
    /MSG91_LOT_SOLD_TEMPLATE_ID/
  );

  // Missing MSG91_PAYOUT_READY_TEMPLATE_ID fails closed in production
  const missingPayoutReady = { ...baseProdEnv, MSG91_PAYOUT_READY_TEMPLATE_ID: '' };
  assert.throws(
    () => parseEnvConfig(missingPayoutReady),
    /MSG91_PAYOUT_READY_TEMPLATE_ID/
  );

  // CLI arg parser
  const parsedArgs = parseTenantExportArgs(['--tenant', 'ten-test-1', '--out=/tmp/export.json']);
  assert.deepEqual(parsedArgs, { tenantId: 'ten-test-1', outPath: '/tmp/export.json' });
  assert.throws(() => parseTenantExportArgs([]), /Usage:/);
});
