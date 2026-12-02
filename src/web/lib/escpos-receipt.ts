export interface EscPosReceiptItem {
  readonly label: string;
  readonly value: string;
  readonly highlight?: boolean;
}

export interface EscPosSummaryRow {
  readonly label: string;
  readonly value: string;
  readonly bold?: boolean;
}

export interface EscPosReceiptPayload {
  readonly harbourName: string;
  readonly slipTitle: string;
  readonly referenceNo: string;
  readonly timestampIso: string;
  readonly widthCols?: 32 | 48;
  readonly isReprint?: boolean;
  readonly items: ReadonlyArray<EscPosReceiptItem>;
  readonly summaryRows?: ReadonlyArray<EscPosSummaryRow>;
  readonly qrPayload: string;
  readonly statutoryFooter?: string;
}

function sanitizeAsciiThermal(text: string): string {
  return text
    .replace(/₹/g, 'INR ')
    .replace(/[–—]/g, '-')
    .replace(/·/g, '|')
    .replace(/[^\x20-\x7e]/g, '')
    .trim();
}

function formatTwoColLine(left: string, right: string, width: number): string {
  const l = sanitizeAsciiThermal(left);
  const r = sanitizeAsciiThermal(right);
  const gap = width - l.length - r.length;
  if (gap >= 1) {
    return `${l}${' '.repeat(gap)}${r}`;
  }
  const maxLeft = Math.max(4, width - r.length - 1);
  return `${l.slice(0, maxLeft)} ${r}`.slice(0, width);
}

/**
 * Generates standard ESC/POS binary bytes compatible with 58mm (32-col) and 80mm (48-col)
 * dockside Bluetooth/USB thermal printers (Epson, Star, TVS, Rugtek, BluPrints).
 */
export function buildEscPosReceiptBytes(payload: EscPosReceiptPayload): Uint8Array {
  const width = payload.widthCols ?? 32;
  const encoder = new TextEncoder();
  const chunks: number[] = [];

  const pushBytes = (...bytes: number[]): void => {
    for (const b of bytes) chunks.push(b);
  };
  const pushLine = (line: string): void => {
    for (const b of encoder.encode(`${sanitizeAsciiThermal(line)}\n`)) {
      chunks.push(b);
    }
  };

  const rule = '-'.repeat(width);
  const doubleRule = '='.repeat(width);

  // ESC @ (Initialize printer)
  pushBytes(0x1b, 0x40);
  // ESC a 1 (Center align)
  pushBytes(0x1b, 0x61, 0x01);
  // ESC E 1 (Bold on)
  pushBytes(0x1b, 0x45, 0x01);
  pushLine(payload.harbourName.toUpperCase());
  pushLine(payload.slipTitle.toUpperCase());
  // ESC E 0 (Bold off)
  pushBytes(0x1b, 0x45, 0x00);

  if (payload.isReprint) {
    pushLine('*** REPRINT - AUDITED COPY ***');
  }
  pushLine(`REF: ${payload.referenceNo}`);
  pushLine(new Date(payload.timestampIso).toISOString().replace('T', ' ').slice(0, 19) + ' UTC');
  pushLine(doubleRule);

  // ESC a 0 (Left align)
  pushBytes(0x1b, 0x61, 0x00);
  for (const item of payload.items) {
    if (item.highlight) pushBytes(0x1b, 0x45, 0x01);
    pushLine(formatTwoColLine(`${item.label}:`, item.value, width));
    if (item.highlight) pushBytes(0x1b, 0x45, 0x00);
  }

  if (payload.summaryRows && payload.summaryRows.length > 0) {
    pushLine(rule);
    for (const row of payload.summaryRows) {
      if (row.bold) pushBytes(0x1b, 0x45, 0x01);
      pushLine(formatTwoColLine(row.label, row.value, width));
      if (row.bold) pushBytes(0x1b, 0x45, 0x00);
    }
  }

  pushLine(doubleRule);
  pushBytes(0x1b, 0x61, 0x01);
  pushLine(`AUDIT QR: ${payload.qrPayload.slice(0, width - 10)}`);
  if (payload.statutoryFooter) {
    pushLine(payload.statutoryFooter.slice(0, width * 2));
  }
  pushLine('');
  pushLine('');

  // GS V 66 0 (Feed and partial cut)
  pushBytes(0x1d, 0x56, 0x42, 0x00);

  return new Uint8Array(chunks);
}

/**
 * Formats a clean bilingual (English / Malayalam) WhatsApp receipt summary
 * for boat owners, fishermen, and wholesale buyers.
 */
export function formatWhatsAppReceiptText(
  payload: EscPosReceiptPayload,
  locale: 'en' | 'ml' = 'en'
): string {
  const headerPrefix =
    locale === 'ml' ? 'ഹാർബർഓഎസ് രസീത് (HarbourOS Receipt)' : 'HarbourOS Official Dock Receipt';
  const refLabel = locale === 'ml' ? 'റഫറൻസ്' : 'Ref';
  const lines: string[] = [
    `*${payload.harbourName}*`,
    `${headerPrefix} — ${payload.slipTitle}`,
    `${refLabel}: ${payload.referenceNo}`,
    payload.isReprint ? '_REPRINT — AUDITED COPY_' : '',
    '────────────────────',
    ...payload.items.map((it) => `${it.label}: *${it.value}*`),
  ].filter(Boolean);

  if (payload.summaryRows && payload.summaryRows.length > 0) {
    lines.push('────────────────────');
    for (const row of payload.summaryRows) {
      lines.push(row.bold ? `*${row.label}: ${row.value}*` : `${row.label}: ${row.value}`);
    }
  }

  lines.push('────────────────────');
  lines.push(`Audit Hash: ${payload.qrPayload}`);
  if (payload.statutoryFooter) {
    lines.push(payload.statutoryFooter);
  }
  return lines.join('\n');
}

export function buildWhatsAppShareUrl(text: string, recipientPhoneE164?: string): string {
  const digits = (recipientPhoneE164 ?? '').replace(/\D+/g, '');
  const encoded = encodeURIComponent(text);
  return digits ? `https://wa.me/${digits}?text=${encoded}` : `https://wa.me/?text=${encoded}`;
}
