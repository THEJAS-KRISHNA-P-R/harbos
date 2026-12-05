import test from 'node:test';
import assert from 'node:assert/strict';
import {
  connectBluetoothDockScale,
  connectSerialDockScale,
  parseBleWeightMeasurement,
  parseDigitalScalePacket,
  type ScaleReading,
} from '../../src/web/lib/hardware-scale.ts';
import {
  chunkEscPosBytes,
  printEscPosOverBluetooth,
  printEscPosOverWebSerial,
} from '../../src/web/lib/thermal-printer-bridge.ts';
import {
  ConsoleWhatsAppAdapter,
  MetaWhatsAppCloudAdapter,
} from '../../src/server/adapters/whatsapp-meta.ts';

test('parseDigitalScalePacket parses Essae, Mettler, Avery, grams, lbs, and unstable frames', () => {
  const essae = parseDigitalScalePacket('ST,GS,+0124.50kg');
  assert.ok(essae);
  assert.equal(essae.weightKg, 124.5);
  assert.equal(essae.weightGrams, 124500);
  assert.equal(essae.stable, true);

  const unstable = parseDigitalScalePacket('US,NT,+0048.20 kg');
  assert.ok(unstable);
  assert.equal(unstable.weightKg, 48.2);
  assert.equal(unstable.stable, false);

  const motion = parseDigitalScalePacket('MOTION 19.75 kg');
  assert.ok(motion);
  assert.equal(motion.stable, false);
  assert.equal(motion.weightGrams, 19750);

  const grams = parseDigitalScalePacket('18500 g');
  assert.ok(grams);
  assert.equal(grams.weightKg, 18.5);
  assert.equal(grams.weightGrams, 18500);

  const lbs = parseDigitalScalePacket('100 lbs');
  assert.ok(lbs);
  assert.equal(lbs.weightGrams, 45359);

  assert.equal(parseDigitalScalePacket(''), null);
  assert.equal(parseDigitalScalePacket('ST,GS,0.00kg'), null);
  assert.equal(parseDigitalScalePacket('ST,GS,-4.50kg'), null);
  assert.equal(parseDigitalScalePacket('ERR_OVERLOAD'), null);
});

test('parseBleWeightMeasurement decodes Bluetooth SIG GATT 0x2A9D SI and Imperial packets', () => {
  // SI mode: flags=0x00, resolution 0.005 kg -> 8000 units = 40.000 kg
  const siBuf = new ArrayBuffer(3);
  const siView = new DataView(siBuf);
  siView.setUint8(0, 0x00);
  siView.setUint16(1, 8000, true);
  const siReading = parseBleWeightMeasurement(siView);
  assert.ok(siReading);
  assert.equal(siReading.weightKg, 40);
  assert.equal(siReading.weightGrams, 40000);
  assert.equal(siReading.source, 'BLE_GATT');

  // Imperial mode: flags=0x01, resolution 0.01 lb -> 5000 units = 50 lb = 22.680 kg
  const impBuf = new ArrayBuffer(3);
  const impView = new DataView(impBuf);
  impView.setUint8(0, 0x01);
  impView.setUint16(1, 5000, true);
  const impReading = parseBleWeightMeasurement(impView);
  assert.ok(impReading);
  assert.equal(impReading.weightGrams, 22680);

  // Invalid / truncated / sentinel 0xFFFF packets
  assert.equal(parseBleWeightMeasurement(new DataView(new ArrayBuffer(2))), null);
  const sentinelView = new DataView(new ArrayBuffer(3));
  sentinelView.setUint8(0, 0x00);
  sentinelView.setUint16(1, 0xffff, true);
  assert.equal(parseBleWeightMeasurement(sentinelView), null);
});

test('connectSerialDockScale reassembles chunked RS-232 frames across USB stream packets', async () => {
  const encoder = new TextEncoder();
  const chunks = [
    encoder.encode('US,GS,+00'),
    encoder.encode('62.40kg\r\nST,GS,+'),
    encoder.encode('0062.50kg\n'),
  ];
  let idx = 0;
  let portClosed = false;

  const mockReadable = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(chunks[idx++]!);
      } else {
        controller.close();
      }
    },
  });

  const origNav = globalThis.navigator;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      serial: {
        requestPort: async () => ({
          open: async () => undefined,
          close: async () => {
            portClosed = true;
          },
          readable: mockReadable,
        }),
      },
    },
  });

  try {
    const readings: ScaleReading[] = [];
    const conn = await connectSerialDockScale((r) => readings.push(r), 9600);
    await new Promise((r) => setTimeout(r, 40));
    await conn.disconnect();

    assert.equal(readings.length, 2);
    assert.equal(readings[0]!.stable, false);
    assert.equal(readings[0]!.weightKg, 62.4);
    assert.equal(readings[1]!.stable, true);
    assert.equal(readings[1]!.weightKg, 62.5);
    assert.equal(portClosed, true);
  } finally {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
  }
});

test('connectBluetoothDockScale subscribes to GATT 0x2A9D notifications and disconnects cleanly', async () => {
  let listenerRef: ((ev: { target: { value: DataView } }) => void) | null = null;
  let disconnected = false;
  let notificationsStopped = false;

  const origNav = globalThis.navigator;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      bluetooth: {
        requestDevice: async () => ({
          name: 'Essae-BLE-Dock-02',
          gatt: {
            connected: true,
            connect: async () => ({
              getPrimaryService: async () => ({
                getCharacteristic: async () => ({
                  startNotifications: async () => undefined,
                  stopNotifications: async () => {
                    notificationsStopped = true;
                  },
                  addEventListener: (
                    _ev: string,
                    fn: (ev: { target: { value: DataView } }) => void
                  ) => {
                    listenerRef = fn;
                  },
                  removeEventListener: () => {
                    listenerRef = null;
                  },
                }),
              }),
            }),
            disconnect: () => {
              disconnected = true;
            },
          },
        }),
      },
    },
  });

  try {
    const readings: ScaleReading[] = [];
    const conn = await connectBluetoothDockScale((r) => readings.push(r));
    assert.equal(conn.deviceName, 'Essae-BLE-Dock-02');
    assert.ok(listenerRef);

    const view = new DataView(new ArrayBuffer(3));
    view.setUint8(0, 0x00);
    view.setUint16(1, 15000, true); // 75.000 kg
    (listenerRef as (ev: { target: { value: DataView } }) => void)({ target: { value: view } });

    await conn.disconnect();
    assert.equal(readings.length, 1);
    assert.equal(readings[0]!.weightKg, 75);
    assert.equal(notificationsStopped, true);
    assert.equal(disconnected, true);
  } finally {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
  }
});

test('thermal-printer-bridge chunks ESC/POS payloads and prints over Web Serial and Web Bluetooth', async () => {
  const samplePayload = {
    harbourName: 'Munambam Fishing Harbour (HMS)',
    slipTitle: 'DOCKSIDE LOT TAG',
    referenceNo: 'MUN-261106-009',
    timestampIso: '2026-11-06T05:30:00Z',
    widthCols: 48 as const,
    items: [
      { label: 'Lot Code', value: 'MUN-261106-009', highlight: true },
      { label: 'Net Weight', value: '142.500 kg', highlight: true },
    ],
    qrPayload: 'HARBOUROS|LOT|MUN-261106-009|HASH',
    statutoryFooter: 'Kerala Fish Auctioning Act 16 of 2021',
  };

  const rawChunks = chunkEscPosBytes(new Uint8Array(400), 180);
  assert.equal(rawChunks.length, 3);
  assert.equal(rawChunks[0]!.length, 180);
  assert.equal(rawChunks[2]!.length, 40);

  const serialWritten: number[] = [];
  let serialClosed = false;
  const bleWritten: number[] = [];
  let bleDisconnected = false;

  const origNav = globalThis.navigator;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      serial: {
        requestPort: async () => ({
          open: async () => undefined,
          close: async () => {
            serialClosed = true;
          },
          writable: {
            getWriter: () => ({
              write: async (chunk: Uint8Array) => {
                for (const b of chunk) serialWritten.push(b);
              },
              releaseLock: () => undefined,
            }),
          },
        }),
      },
      bluetooth: {
        requestDevice: async () => ({
          name: 'Rugtek-BP02-80mm',
          gatt: {
            connected: true,
            connect: async () => ({
              getPrimaryService: async () => ({
                getCharacteristic: async () => ({
                  writeValueWithoutResponse: async (buf: Uint8Array) => {
                    for (const b of buf) bleWritten.push(b);
                  },
                }),
              }),
            }),
            disconnect: () => {
              bleDisconnected = true;
            },
          },
        }),
      },
    },
  });

  try {
    const serialRes = await printEscPosOverWebSerial(samplePayload, 9600);
    assert.equal(serialRes.transport, 'WEB_SERIAL');
    assert.equal(serialClosed, true);
    assert.equal(serialRes.bytesWritten, serialWritten.length);
    assert.equal(serialWritten[0], 0x1b); // ESC @ init
    assert.equal(serialWritten[1], 0x40);
    assert.equal(serialWritten[serialWritten.length - 4], 0x1d); // GS V cut

    const bleRes = await printEscPosOverBluetooth(samplePayload);
    assert.equal(bleRes.transport, 'WEB_BLUETOOTH');
    assert.equal(bleRes.deviceName, 'Rugtek-BP02-80mm');
    assert.equal(bleDisconnected, true);
    assert.equal(bleRes.bytesWritten, bleWritten.length);
    assert.ok(bleRes.chunksSent >= 1);
  } finally {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
  }
});

test('MetaWhatsAppCloudAdapter dispatches Graph API v21.0 payloads and handles errors', async () => {
  const captured: Array<{ url: string; auth: string; body: Record<string, unknown> }> = [];
  const mockFetch = (async (url: string | URL, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    captured.push({
      url: String(url),
      auth: headers.Authorization ?? '',
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
    });
    return new Response(
      JSON.stringify({ messages: [{ id: 'wamid.HBgMOTE5NDAwMDAwMDAx' }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as unknown as typeof fetch;

  const adapter = new MetaWhatsAppCloudAdapter({
    accessToken: 'test-meta-token-123',
    phoneNumberId: '104920194821',
    apiBaseUrl: 'https://graph.facebook.com',
    fetchImpl: mockFetch,
  });

  const res = await adapter.sendMessage({
    eventId: 'WA-EVT-1',
    tenantId: 'ten-test',
    recipientPhoneE164: '+91 94000-00902',
    kind: 'RECEIPT',
    locale: 'en',
    bodyText: 'HarbourOS Receipt: Lot MUN-001 settled.',
  });

  assert.equal(res.provider, 'meta');
  assert.equal(res.providerMessageId, 'wamid.HBgMOTE5NDAwMDAwMDAx');
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.url, 'https://graph.facebook.com/v21.0/104920194821/messages');
  assert.equal(captured[0]!.auth, 'Bearer test-meta-token-123');
  assert.equal(captured[0]!.body.to, '919400000902');

  const failingAdapter = new MetaWhatsAppCloudAdapter({
    accessToken: 'test-meta-token-123',
    phoneNumberId: '104920194821',
    fetchImpl: (async () =>
      new Response(JSON.stringify({ error: { message: 'Invalid OAuth token' } }), {
        status: 401,
      })) as unknown as typeof fetch,
  });
  await assert.rejects(
    () =>
      failingAdapter.sendMessage({
        eventId: 'WA-EVT-2',
        tenantId: 'ten-test',
        recipientPhoneE164: '+919400000902',
        kind: 'PAYOUT_ALERT',
        locale: 'ml',
        bodyText: 'Test',
      }),
    /WHATSAPP_META_DISPATCH_FAILED: Invalid OAuth token/
  );

  const consoleAdapter = new ConsoleWhatsAppAdapter();
  const cRes = await consoleAdapter.sendMessage({
    eventId: 'WA-EVT-3',
    tenantId: 'ten-test',
    recipientPhoneE164: '+919400000902',
    kind: 'DAILY_BRIEFING',
    locale: 'en',
    bodyText: 'Briefing',
  });
  assert.equal(cRes.provider, 'console');
  assert.equal(cRes.providerMessageId, 'wa-console-WA-EVT-3');
});
