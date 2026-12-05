import {
  buildEscPosReceiptBytes,
  type EscPosReceiptPayload,
} from './escpos-receipt.ts';

export interface ThermalPrinterCapabilities {
  readonly serialAvailable: boolean;
  readonly bluetoothAvailable: boolean;
}

export interface DirectPrintResult {
  readonly transport: 'WEB_SERIAL' | 'WEB_BLUETOOTH';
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
    return { serialAvailable: false, bluetoothAvailable: false };
  }
  const nav = navigator as unknown as { serial?: unknown; bluetooth?: unknown };
  return {
    serialAvailable: typeof nav.serial === 'object' && nav.serial !== null,
    bluetoothAvailable: typeof nav.bluetooth === 'object' && nav.bluetooth !== null,
  };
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
