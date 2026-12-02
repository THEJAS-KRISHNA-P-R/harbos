import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseBleWeightMeasurement,
  parseDigitalScalePacket,
} from '../../src/web/lib/hardware-scale.ts';
import {
  buildEscPosReceiptBytes,
  buildWhatsAppShareUrl,
  formatWhatsAppReceiptText,
} from '../../src/web/lib/escpos-receipt.ts';
import { generateBankPayoutFile } from '../../src/web/lib/bank-payout-export.ts';
import { parseSseFrames } from '../../src/web/lib/useHarbourRealtime.ts';
import {
  formatSseFrame,
  getRealtimeHubStats,
  publishHarbourRealtimeEvent,
  subscribeTenantRealtimeEvents,
  type HarbourRealtimeEvent,
} from '../../src/server/modules/realtime/hub.ts';

test('parseDigitalScalePacket parses Essae, unstable, gram, and invalid frames', () => {
  const essae = parseDigitalScalePacket('ST,GS,+0124.50kg\r\n');
  assert.ok(essae);
  assert.equal(essae.weightKg, 124.5);
  assert.equal(essae.weightGrams, 124_500);
  assert.equal(essae.stable, true);

  const unstable = parseDigitalScalePacket('US,NT,+0048.20 kg');
  assert.ok(unstable);
  assert.equal(unstable.weightKg, 48.2);
  assert.equal(unstable.weightGrams, 48_200);
  assert.equal(unstable.stable, false);

  const grams = parseDigitalScalePacket('18500 g');
  assert.ok(grams);
  assert.equal(grams.weightKg, 18.5);
  assert.equal(grams.weightGrams, 18_500);

  assert.equal(parseDigitalScalePacket(''), null);
  assert.equal(parseDigitalScalePacket('ST,GS,0.00kg'), null);
  assert.equal(parseDigitalScalePacket('ERR_TARE'), null);
});

test('parseBleWeightMeasurement decodes SI (0.005kg) and Imperial (0.01lb) GATT payloads', () => {
  // SI: raw = 25000 -> 125.000 kg
  const siBuf = new ArrayBuffer(3);
  const siView = new DataView(siBuf);
  siView.setUint8(0, 0x00);
  siView.setUint16(1, 25_000, true);
  const si = parseBleWeightMeasurement(siView);
  assert.ok(si);
  assert.equal(si.weightKg, 125);
  assert.equal(si.weightGrams, 125_000);
  assert.equal(si.source, 'BLE_GATT');

  // Imperial: raw = 10000 -> 100.00 lb -> 45.359 kg
  const impBuf = new ArrayBuffer(3);
  const impView = new DataView(impBuf);
  impView.setUint8(0, 0x01);
  impView.setUint16(1, 10_000, true);
  const imp = parseBleWeightMeasurement(impView);
  assert.ok(imp);
  assert.equal(imp.weightKg, 45.359);
  assert.equal(imp.weightGrams, 45_359);

  // Invalid / truncated
  assert.equal(parseBleWeightMeasurement(new DataView(new ArrayBuffer(2))), null);
});

test('buildEscPosReceiptBytes emits ESC @ init, INR sanitization, reprint watermark, and GS V cut', () => {
  const bytes = buildEscPosReceiptBytes({
    harbourName: 'Munambam HMS',
    slipTitle: 'COMMERCIAL SALE MEMORANDUM',
    referenceNo: 'ALC-2026-01',
    timestampIso: '2026-11-06T06:15:00.000Z',
    widthCols: 32,
    isReprint: true,
    items: [
      { label: 'Species', value: 'Seer Fish (Neymeen)' },
      { label: 'Net Weight', value: '125.000 kg', highlight: true },
    ],
    summaryRows: [{ label: 'Total Payable', value: '₹1,00,000.00', bold: true }],
    qrPayload: 'HARBOUROS|ALC|ALC-2026-01|SHA256',
    statutoryFooter: 'Kerala Act 16 of 2021',
  });

  // Starts with ESC @
  assert.equal(bytes[0], 0x1b);
  assert.equal(bytes[1], 0x40);
  // Ends with GS V 66 0 partial cut
  assert.deepEqual(Array.from(bytes.slice(-4)), [0x1d, 0x56, 0x42, 0x00]);

  const text = new TextDecoder().decode(bytes);
  assert.match(text, /MUNAMBAM HMS/);
  assert.match(text, /REPRINT - AUDITED COPY/);
  assert.match(text, /INR 1,00,000\.00/);
  assert.doesNotMatch(text, /₹/);
});

test('formatWhatsAppReceiptText and buildWhatsAppShareUrl support English and Malayalam', () => {
  const payload = {
    harbourName: 'Munambam HMS',
    slipTitle: 'DOCK LOT WEIGHMENT TAG',
    referenceNo: 'LOT-MUN-01',
    timestampIso: '2026-11-06T06:00:00.000Z',
    items: [{ label: 'Weight', value: '150.000 kg' }],
    qrPayload: 'HARBOUROS|LOT|LOT-MUN-01',
  };

  const enText = formatWhatsAppReceiptText(payload, 'en');
  assert.match(enText, /HarbourOS Official Dock Receipt/);
  assert.match(enText, /Ref: LOT-MUN-01/);

  const mlText = formatWhatsAppReceiptText(payload, 'ml');
  assert.match(mlText, /ഹാർബർഓഎസ് രസീത്/);
  assert.match(mlText, /റഫറൻസ്: LOT-MUN-01/);

  const targetedUrl = buildWhatsAppShareUrl(enText, '+91 98470-12345');
  assert.ok(targetedUrl.startsWith('https://wa.me/919847012345?text='));

  const genericUrl = buildWhatsAppShareUrl(enText);
  assert.ok(genericUrl.startsWith('https://wa.me/?text='));
});

test('generateBankPayoutFile generates Federal Bank, SBI CINB, and RazorpayX CSVs with formula neutralization', () => {
  const input = {
    batchCode: 'BATCH-2026-009',
    harbourName: 'Munambam HMS',
    totalAmountPaise: '9500000',
    createdAtIso: '2026-11-06T08:00:00.000Z',
    items: [
      {
        beneficiaryId: 'FSH-01',
        beneficiaryName: '=SUM(A1:A5) Babu Joseph',
        phoneE164: '+919847001122',
        bankAccountNo: '10010100998877',
        ifscCode: 'FDRL0001001',
        amountPaise: '9500000',
      },
    ],
  };

  const federal = generateBankPayoutFile('FEDERAL_BANK', input);
  assert.ok(federal.content.startsWith('\uFEFF'));
  assert.equal(federal.rowCount, 1);
  assert.match(federal.filename, /federal-neft/);
  assert.match(federal.content, /Payment Mode,Beneficiary Code/);
  assert.match(federal.content, /'=SUM\(A1:A5\) Babu Joseph/);
  assert.match(federal.content, /95000\.00/);

  const sbi = generateBankPayoutFile('SBI_CINB', input);
  assert.match(sbi.filename, /sbi-cinb/);
  assert.match(sbi.content, /Transaction Type,Beneficiary Name/);

  const rzp = generateBankPayoutFile('RAZORPAYX', input);
  assert.match(rzp.filename, /razorpayx/);
  assert.match(rzp.content, /RazorpayX Account Number,Payout Amount \(INR\)/);
  assert.match(rzp.content, /'\+919847001122/);
});

test('parseSseFrames handles multi-frame chunks, heartbeats, and partial remainders', () => {
  const ev1 = {
    eventId: 'EVT-1',
    type: 'LOT_WEIGHED',
    tenantId: 'TEN-MUN',
    summary: 'Lot weighed',
    emittedAt: '2026-11-06T06:00:00.000Z',
  };
  const ev2 = {
    eventId: 'EVT-2',
    type: 'LOT_ALLOCATED',
    tenantId: 'TEN-MUN',
    summary: 'Lot sold',
    emittedAt: '2026-11-06T06:01:00.000Z',
  };

  const rawChunk =
    `: keepalive 12345\n\n` +
    `id: EVT-1\nevent: LOT_WEIGHED\ndata: ${JSON.stringify(ev1)}\n\n` +
    `id: EVT-2\nevent: LOT_ALLOCATED\ndata: ${JSON.stringify(ev2)}\n\n` +
    `id: EVT-3\ndata: {"eventId":"EVT-3"`;

  const parsed = parseSseFrames(rawChunk);
  assert.equal(parsed.events.length, 2);
  assert.equal(parsed.events[0]?.eventId, 'EVT-1');
  assert.equal(parsed.events[1]?.type, 'LOT_ALLOCATED');
  assert.equal(parsed.remainder, 'id: EVT-3\ndata: {"eventId":"EVT-3"');
});

test('realtime SSE hub isolates events strictly per tenant and formats valid SSE frames', () => {
  const munEvents: HarbourRealtimeEvent[] = [];
  const beyEvents: HarbourRealtimeEvent[] = [];

  const unsubMun = subscribeTenantRealtimeEvents('TEN-TEST-MUN', (e) => munEvents.push(e));
  const unsubBey = subscribeTenantRealtimeEvents('TEN-TEST-BEY', (e) => beyEvents.push(e));

  const published = publishHarbourRealtimeEvent({
    tenantId: 'TEN-TEST-MUN',
    type: 'BUYER_RECEIPT',
    targetId: 'RCPT-01',
    actorName: 'Accountant',
    summary: 'Buyer receipt posted',
  });

  assert.equal(munEvents.length, 1);
  assert.equal(beyEvents.length, 0);
  assert.equal(munEvents[0]?.eventId, published.eventId);

  const frame = formatSseFrame(published);
  assert.ok(frame.startsWith(`id: ${published.eventId}\nevent: BUYER_RECEIPT\ndata: `));
  assert.ok(frame.endsWith('\n\n'));

  unsubMun();
  unsubBey();

  const stats = getRealtimeHubStats();
  assert.equal(stats.subscribers, 0);
});
