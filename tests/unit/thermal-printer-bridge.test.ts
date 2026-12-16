import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  findUsbPrinterBulkOutEndpoint,
  printEscPosOverWebUsb,
  type UsbDevicePrinterLike,
} from '../../src/web/lib/thermal-printer-bridge.ts';

describe('WebUSB ESC/POS thermal printer transport', () => {
  it('prefers USB Printer Class 0x07 bulk-OUT endpoint over generic interfaces', () => {
    const target = findUsbPrinterBulkOutEndpoint([
      {
        interfaceNumber: 0,
        alternates: [
          {
            interfaceClass: 0xff,
            endpoints: [{ endpointNumber: 1, direction: 'out', type: 'bulk' }],
          },
        ],
      },
      {
        interfaceNumber: 2,
        alternates: [
          {
            interfaceClass: 0x07,
            endpoints: [
              { endpointNumber: 3, direction: 'in', type: 'bulk' },
              { endpointNumber: 4, direction: 'out', type: 'bulk' },
            ],
          },
        ],
      },
    ]);
    assert.deepEqual(target, { interfaceNumber: 2, endpointNumber: 4 });
  });

  it('claims printer interface, transfers ESC/POS chunks, and cleanly releases/closes device', async () => {
    const sentBytes: number[] = [];
    let opened = false;
    let claimed = -1;
    let released = -1;
    let closed = false;

    const fakeDevice: UsbDevicePrinterLike = {
      manufacturerName: 'EPSON',
      productName: 'TM-T82III',
      configuration: {
        configurationValue: 1,
        interfaces: [
          {
            interfaceNumber: 0,
            alternates: [
              {
                interfaceClass: 0x07,
                endpoints: [{ endpointNumber: 2, direction: 'out', type: 'bulk' }],
              },
            ],
          },
        ],
      },
      open: async () => {
        opened = true;
      },
      selectConfiguration: async () => {
        opened = true;
      },
      claimInterface: async (n) => {
        claimed = n;
      },
      releaseInterface: async (n) => {
        released = n;
      },
      transferOut: async (ep, data) => {
        assert.equal(ep, 2);
        const view =
          data instanceof Uint8Array
            ? data
            : new Uint8Array(ArrayBuffer.isView(data) ? data.buffer : data);
        for (const b of view) sentBytes.push(b);
        return { status: 'ok' };
      },
      close: async () => {
        closed = true;
      },
    };

    const result = await printEscPosOverWebUsb(
      {
        harbourName: 'Munambam Fishing Harbour',
        slipTitle: 'DOCK LOT WEIGHMENT TAG',
        referenceNo: 'LOT-901',
        timestampIso: '2026-08-15T06:30:00Z',
        widthCols: 48,
        items: [{ label: 'Species', value: 'Sardine (Mathi)' }],
        summaryRows: [{ label: 'Net Weight', value: '42.50 kg', bold: true }],
        qrPayload: 'HARBOUROS:LOT-901',
      },
      { requestDevice: async () => fakeDevice }
    );

    assert.equal(result.transport, 'WEB_USB');
    assert.equal(result.deviceName, 'EPSON TM-T82III');
    assert.equal(result.bytesWritten, sentBytes.length);
    assert.ok(result.bytesWritten > 40);
    assert.equal(opened, true);
    assert.equal(claimed, 0);
    assert.equal(released, 0);
    assert.equal(closed, true);
  });
});
