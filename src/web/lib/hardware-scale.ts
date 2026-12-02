export interface ScaleReading {
  readonly weightKg: number;
  readonly weightGrams: number;
  readonly stable: boolean;
  readonly source: 'BLE_GATT' | 'USB_SERIAL';
  readonly rawFrame: string;
}

export interface ScaleHardwareCapabilities {
  readonly bluetoothAvailable: boolean;
  readonly serialAvailable: boolean;
}

export interface ScaleConnection {
  readonly deviceName: string;
  readonly disconnect: () => Promise<void> | void;
}

interface BluetoothGattCharacteristicLike {
  startNotifications: () => Promise<unknown>;
  stopNotifications?: () => Promise<unknown>;
  addEventListener: (event: string, listener: (ev: { target: { value: DataView } }) => void) => void;
  removeEventListener: (event: string, listener: (ev: { target: { value: DataView } }) => void) => void;
}

interface BluetoothGattServiceLike {
  getCharacteristic: (uuid: number | string) => Promise<BluetoothGattCharacteristicLike>;
}

interface BluetoothDeviceLike {
  name?: string;
  gatt?: {
    connected?: boolean;
    connect: () => Promise<{
      getPrimaryService: (uuid: number | string) => Promise<BluetoothGattServiceLike>;
    }>;
    disconnect: () => void;
  };
}

interface SerialPortLike {
  open: (options: { baudRate: number; dataBits?: number; stopBits?: number; parity?: string }) => Promise<void>;
  close: () => Promise<void>;
  readable?: ReadableStream<Uint8Array> | null;
}

export function detectScaleHardwareCapabilities(): ScaleHardwareCapabilities {
  if (typeof navigator === 'undefined') {
    return { bluetoothAvailable: false, serialAvailable: false };
  }
  const nav = navigator as unknown as { bluetooth?: unknown; serial?: unknown };
  return {
    bluetoothAvailable: typeof nav.bluetooth === 'object' && nav.bluetooth !== null,
    serialAvailable: typeof nav.serial === 'object' && nav.serial !== null,
  };
}

/**
 * Parses common Indian harbour RS-232 / USB / BLE ASCII digital weighing indicator frames
 * (Essae, Mettler-Toledo, Avery, Sansui, Eagle, Sartorius):
 *   "ST,GS,+0124.50kg" -> 124.5 kg (stable)
 *   "US,NT,+0048.20 kg" -> 48.2 kg (unstable)
 *   "18500 g" -> 18.5 kg (stable)
 */
export function parseDigitalScalePacket(
  rawLine: string,
  source: 'BLE_GATT' | 'USB_SERIAL' = 'USB_SERIAL'
): ScaleReading | null {
  const cleaned = rawLine.replace(/[\r\n\0]+/g, ' ').trim();
  if (!cleaned) return null;

  const isUnstable =
    /\bUS\b/i.test(cleaned) ||
    /\bUNSTABLE\b/i.test(cleaned) ||
    /\bMOTION\b/i.test(cleaned);

  const match = cleaned.match(/([+-]?\s*\d+(?:\.\d+)?)\s*(kg|kgs|g|gm|gms|lb|lbs)?\b/i);
  if (!match) return null;

  const numStr = (match[1] ?? '').replace(/\s+/g, '');
  const numeric = Number(numStr);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;

  const unit = (match[2] ?? 'kg').toLowerCase();
  let weightKg = numeric;
  if (unit === 'g' || unit === 'gm' || unit === 'gms') {
    weightKg = numeric / 1000;
  } else if (unit === 'lb' || unit === 'lbs') {
    weightKg = numeric * 0.45359237;
  }

  const weightGrams = Math.round(weightKg * 1000);
  if (weightGrams <= 0) return null;

  return {
    weightKg: Number((weightGrams / 1000).toFixed(3)),
    weightGrams,
    stable: !isUnstable,
    source,
    rawFrame: cleaned,
  };
}

/**
 * Parses Bluetooth SIG GATT Weight Measurement characteristic (UUID 0x2A9D):
 * Bit 0 of flags: 0 = SI (resolution 0.005 kg), 1 = Imperial (resolution 0.01 lb).
 * Bytes 1..2: uint16 little-endian raw weight.
 */
export function parseBleWeightMeasurement(dataView: DataView): ScaleReading | null {
  if (dataView.byteLength < 3) return null;
  const flags = dataView.getUint8(0);
  const isImperial = (flags & 0x01) === 1;
  const rawUnits = dataView.getUint16(1, true);
  if (rawUnits <= 0 || rawUnits === 0xffff) return null;

  const weightKg = isImperial ? rawUnits * 0.01 * 0.45359237 : rawUnits * 0.005;
  const weightGrams = Math.round(weightKg * 1000);
  if (weightGrams <= 0) return null;

  return {
    weightKg: Number((weightGrams / 1000).toFixed(3)),
    weightGrams,
    stable: true,
    source: 'BLE_GATT',
    rawFrame: `GATT:0x2A9D flags=0x${flags.toString(16)} raw=${rawUnits}`,
  };
}

export async function connectBluetoothDockScale(
  onReading: (reading: ScaleReading) => void
): Promise<ScaleConnection> {
  const nav = navigator as unknown as {
    bluetooth?: {
      requestDevice: (opts: unknown) => Promise<BluetoothDeviceLike>;
    };
  };
  if (!nav.bluetooth) {
    throw new Error(
      'Web Bluetooth is not supported in this browser. Open HarbourOS in Chrome or Edge on Android/Desktop to pair a BLE weighing scale.'
    );
  }

  const device = await nav.bluetooth.requestDevice({
    filters: [{ services: [0x181d] }],
    optionalServices: [0x181d],
  });

  if (!device.gatt) {
    throw new Error('Selected Bluetooth device does not expose a GATT Weight Scale service.');
  }

  const server = await device.gatt.connect();
  const service = await server.getPrimaryService(0x181d);
  const characteristic = await service.getCharacteristic(0x2a9d);

  const listener = (ev: { target: { value: DataView } }): void => {
    const reading = parseBleWeightMeasurement(ev.target.value);
    if (reading) onReading(reading);
  };

  characteristic.addEventListener('characteristicvaluechanged', listener);
  await characteristic.startNotifications();

  return {
    deviceName: device.name || 'BLE Dock Scale',
    disconnect: async () => {
      characteristic.removeEventListener('characteristicvaluechanged', listener);
      try {
        await characteristic.stopNotifications?.();
      } catch (err) {
        void err;
      }
      if (device.gatt?.connected) {
        device.gatt.disconnect();
      }
    },
  };
}

export async function connectSerialDockScale(
  onReading: (reading: ScaleReading) => void,
  baudRate = 9600
): Promise<ScaleConnection> {
  const nav = navigator as unknown as {
    serial?: {
      requestPort: () => Promise<SerialPortLike>;
    };
  };
  if (!nav.serial) {
    throw new Error(
      'Web Serial is not supported in this browser. Use desktop Chrome or Edge to read RS-232/USB weighing indicators.'
    );
  }

  const port = await nav.serial.requestPort();
  await port.open({ baudRate, dataBits: 8, stopBits: 1, parity: 'none' });

  let cancelled = false;
  const reader = port.readable?.getReader() ?? null;
  const decoder = new TextDecoder();

  if (reader) {
    void (async () => {
      let buffer = '';
      try {
        while (!cancelled) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) {
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? '';
            for (const line of lines) {
              const reading = parseDigitalScalePacket(line, 'USB_SERIAL');
              if (reading) onReading(reading);
            }
          }
        }
      } catch (err) {
        void err;
      } finally {
        reader.releaseLock();
      }
    })();
  }

  return {
    deviceName: `RS-232 Scale (${baudRate} baud)`,
    disconnect: async () => {
      cancelled = true;
      try {
        await reader?.cancel();
      } catch (err) {
        void err;
      }
      try {
        await port.close();
      } catch (err) {
        void err;
      }
    },
  };
}
