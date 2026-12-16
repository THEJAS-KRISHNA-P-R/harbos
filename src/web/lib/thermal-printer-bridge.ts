import {
  buildEscPosReceiptBytes,
  type EscPosReceiptPayload,
} from './escpos-receipt.ts';

export interface ThermalPrinterCapabilities {
  readonly usbAvailable: boolean;
  readonly serialAvailable: boolean;
  readonly bluetoothAvailable: boolean;
}

export interface DirectPrintResult {
  readonly transport: 'WEB_USB' | 'WEB_SERIAL' | 'WEB_BLUETOOTH';
  readonly deviceName: string;
  readonly bytesWritten: number;
  readonly chunksSent: number;
}

interface SerialWriterLike {
  write: (chunk: Uint8Array) => Promise<void>;
  releaseLock: () => void;
}

interface SerialPortPrinterLike {
  open: (options: {
    baudRate: number;
    dataBits?: number;
    stopBits?: number;
    parity?: string;
  }) => Promise<void>;
  close: () => Promise<void>;
  writable?: WritableStream<Uint8Array> | { getWriter: () => SerialWriterLike } | null;
}

interface BlePrinterCharacteristicLike {
  writeValueWithoutResponse?: (data: BufferSource) => Promise<void>;
  writeValue?: (data: BufferSource) => Promise<void>;
}

interface BlePrinterServiceLike {
  getCharacteristic: (uuid: number | string) => Promise<BlePrinterCharacteristicLike>;
}

interface BlePrinterDeviceLike {
  name?: string;
  gatt?: {
    connected?: boolean;
    connect: () => Promise<{
      getPrimaryService: (uuid: number | string) => Promise<BlePrinterServiceLike>;
    }>;
    disconnect: () => void;
  };
}

/**
 * Splits ESC/POS byte payload into safe MTU-sized chunks for BLE GATT / USB thermal
 * receipt printers (Epson TM-T82, TVS RP-3200, Rugtek BP02, BluPrints).
 */
export function chunkEscPosBytes(
  bytes: Uint8Array,
  chunkSize = 180
): ReadonlyArray<Uint8Array> {
  const safeSize = Math.max(16, Math.min(4096, Math.floor(chunkSize)));
  const out: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += safeSize) {
    out.push(bytes.subarray(offset, Math.min(bytes.length, offset + safeSize)));
  }
  return out;
}

export function detectThermalPrinterCapabilities(): ThermalPrinterCapabilities {
  if (typeof navigator === 'undefined') {
    return { usbAvailable: false, serialAvailable: false, bluetoothAvailable: false };
  }
  const nav = navigator as unknown as { usb?: unknown; serial?: unknown; bluetooth?: unknown };
  return {
    usbAvailable: typeof nav.usb === 'object' && nav.usb !== null,
    serialAvailable: typeof nav.serial === 'object' && nav.serial !== null,
    bluetoothAvailable: typeof nav.bluetooth === 'object' && nav.bluetooth !== null,
  };
}

export interface UsbEndpointLike {
  readonly endpointNumber: number;
  readonly direction: 'in' | 'out';
  readonly type: 'bulk' | 'interrupt' | 'isochronous';
}

export interface UsbAlternateLike {
  readonly interfaceClass: number;
  readonly endpoints: ReadonlyArray<UsbEndpointLike>;
}

export interface UsbInterfaceLike {
  readonly interfaceNumber: number;
  readonly alternates: ReadonlyArray<UsbAlternateLike>;
}

export interface UsbDevicePrinterLike {
  readonly productName?: string;
  readonly manufacturerName?: string;
  readonly configuration?: {
    readonly configurationValue?: number;
    readonly interfaces: ReadonlyArray<UsbInterfaceLike>;
  } | null;
  open: () => Promise<void>;
  close: () => Promise<void>;
  selectConfiguration: (configurationValue: number) => Promise<void>;
  claimInterface: (interfaceNumber: number) => Promise<void>;
  releaseInterface?: (interfaceNumber: number) => Promise<void>;
  transferOut: (endpointNumber: number, data: BufferSource) => Promise<{ status: string }>;
}

const USB_PRINTER_CLASS_CODE = 0x07;

/**
 * Locates the bulk-OUT USB interface and endpoint number for a paired ESC/POS thermal
 * printer (preferring USB Printer Class 0x07, falling back to any bulk-OUT endpoint).
 */
export function findUsbPrinterBulkOutEndpoint(
  interfaces: ReadonlyArray<UsbInterfaceLike>
): { interfaceNumber: number; endpointNumber: number } | null {
  let fallback: { interfaceNumber: number; endpointNumber: number } | null = null;
  for (const iface of interfaces) {
    for (const alt of iface.alternates) {
      const bulkOut = alt.endpoints.find((ep) => ep.direction === 'out' && ep.type === 'bulk');
      if (!bulkOut) continue;
      if (alt.interfaceClass === USB_PRINTER_CLASS_CODE) {
        return { interfaceNumber: iface.interfaceNumber, endpointNumber: bulkOut.endpointNumber };
      }
      if (!fallback) {
        fallback = { interfaceNumber: iface.interfaceNumber, endpointNumber: bulkOut.endpointNumber };
      }
    }
  }
  return fallback;
}

export async function printEscPosOverWebUsb(
  payload: EscPosReceiptPayload,
  usbOverride?: { requestDevice: (opts: unknown) => Promise<UsbDevicePrinterLike> }
): Promise<DirectPrintResult> {
  const nav =
    usbOverride ??
    (typeof navigator !== 'undefined'
      ? (navigator as unknown as {
          usb?: { requestDevice: (opts: unknown) => Promise<UsbDevicePrinterLike> };
        }).usb
      : undefined);

  if (!nav) {
    throw new Error(
      'WebUSB is not supported in this browser. Use desktop Chrome or Edge, or fall back to Web Serial / Print.'
    );
  }

  const bytes = buildEscPosReceiptBytes(payload);
  const chunks = chunkEscPosBytes(bytes, 512);

  // Request USB Printer Class (0x07) devices plus common ESC/POS thermal vendors (Epson, Star, TVS/Bixolon)
  const device = await nav.requestDevice({
    filters: [
      { classCode: USB_PRINTER_CLASS_CODE },
      { vendorId: 0x04b8 }, // Seiko Epson
      { vendorId: 0x0519 }, // Star Micronics
      { vendorId: 0x1504 }, // Bixolon / Samsung
      { vendorId: 0x0fe6 }, // ICS / Generic 80mm thermal
    ],
  });

  await device.open();
  let claimedInterface: number | null = null;
  try {
    if (!device.configuration) {
      await device.selectConfiguration(1);
    }
    const interfaces = device.configuration?.interfaces ?? [];
    const target = findUsbPrinterBulkOutEndpoint(interfaces);
    if (!target) {
      throw new Error('Selected USB printer does not expose a bulk-OUT ESC/POS endpoint.');
    }

    await device.claimInterface(target.interfaceNumber);
    claimedInterface = target.interfaceNumber;

    for (const chunk of chunks) {
      const copy = new Uint8Array(chunk);
      const res = await device.transferOut(target.endpointNumber, copy);
      if (res.status && res.status !== 'ok') {
        throw new Error(`USB printer transfer failed (${res.status})`);
      }
    }

    const label = [device.manufacturerName, device.productName].filter(Boolean).join(' ').trim();
    return {
      transport: 'WEB_USB',
      deviceName: label || 'WebUSB Thermal Printer',
      bytesWritten: bytes.length,
      chunksSent: chunks.length,
    };
  } finally {
    if (claimedInterface !== null && device.releaseInterface) {
      try {
        await device.releaseInterface(claimedInterface);
      } catch (err) {
        void err;
      }
    }
    try {
      await device.close();
    } catch (err) {
      void err;
    }
  }
}

export async function printEscPosOverWebSerial(
  payload: EscPosReceiptPayload,
  baudRate = 9600
): Promise<DirectPrintResult> {
  const nav = navigator as unknown as {
    serial?: { requestPort: () => Promise<SerialPortPrinterLike> };
  };
  if (!nav.serial) {
    throw new Error(
      'Web Serial is not supported in this browser. Use desktop Chrome or Edge, or use standard Print / Download PDF.'
    );
  }

  const bytes = buildEscPosReceiptBytes(payload);
  const chunks = chunkEscPosBytes(bytes, 512);
  const port = await nav.serial.requestPort();
  await port.open({ baudRate, dataBits: 8, stopBits: 1, parity: 'none' });

  const writer = port.writable?.getWriter() ?? null;
  if (!writer) {
    await port.close();
    throw new Error('Selected serial printer port is not writable.');
  }

  try {
    for (const chunk of chunks) {
      await writer.write(chunk);
    }
  } finally {
    writer.releaseLock();
    try {
      await port.close();
    } catch (err) {
      void err;
    }
  }

  return {
    transport: 'WEB_SERIAL',
    deviceName: `USB/Serial Thermal Printer (${baudRate} baud)`,
    bytesWritten: bytes.length,
    chunksSent: chunks.length,
  };
}

const BLE_PRINTER_PROFILES: ReadonlyArray<{
  readonly service: number | string;
  readonly characteristic: number | string;
}> = [
  // Standard ESC/POS BLE 16-bit printer profile (TVS / Rugtek / BluPrints / Generic 58mm)
  { service: 0x18f0, characteristic: 0x2af1 },
  // Nordic UART Service (NUS) used by portable belt printers
  {
    service: '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
    characteristic: '6e400002-b5a3-f393-e0a9-e50e24dcca9e',
  },
];

export async function printEscPosOverBluetooth(
  payload: EscPosReceiptPayload
): Promise<DirectPrintResult> {
  const nav = navigator as unknown as {
    bluetooth?: { requestDevice: (opts: unknown) => Promise<BlePrinterDeviceLike> };
  };
  if (!nav.bluetooth) {
    throw new Error(
      'Web Bluetooth is not supported in this browser. Open HarbourOS in Chrome or Edge to print directly to a BLE thermal printer.'
    );
  }

  const bytes = buildEscPosReceiptBytes(payload);
  const chunks = chunkEscPosBytes(bytes, 180);

  const device = await nav.bluetooth.requestDevice({
    filters: BLE_PRINTER_PROFILES.map((p) => ({ services: [p.service] })),
    optionalServices: BLE_PRINTER_PROFILES.map((p) => p.service),
  });

  if (!device.gatt) {
    throw new Error('Selected Bluetooth printer does not expose a GATT write service.');
  }

  const server = await device.gatt.connect();
  try {
    let writeChar: BlePrinterCharacteristicLike | null = null;
    for (const profile of BLE_PRINTER_PROFILES) {
      try {
        const svc = await server.getPrimaryService(profile.service);
        writeChar = await svc.getCharacteristic(profile.characteristic);
        break;
      } catch (err) {
        void err;
      }
    }

    if (!writeChar) {
      throw new Error('Connected Bluetooth device does not support ESC/POS GATT printing.');
    }

    for (const chunk of chunks) {
      const copy = new Uint8Array(chunk);
      if (writeChar.writeValueWithoutResponse) {
        await writeChar.writeValueWithoutResponse(copy);
      } else if (writeChar.writeValue) {
        await writeChar.writeValue(copy);
      } else {
        throw new Error('Printer GATT characteristic is not writable.');
      }
    }

    return {
      transport: 'WEB_BLUETOOTH',
      deviceName: device.name || 'BLE Thermal Printer',
      bytesWritten: bytes.length,
      chunksSent: chunks.length,
    };
  } finally {
    if (device.gatt.connected) {
      device.gatt.disconnect();
    }
  }
}
