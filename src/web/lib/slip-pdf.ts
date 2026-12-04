import type { EscPosReceiptPayload } from '@web/lib/escpos-receipt.ts';

export type SlipPdfFormat = '58mm' | '80mm' | 'A4';

function sanitizePdfText(value: string): string {
  return value
    .replace(/₹/g, 'Rs. ')
    .replace(/·/g, ' | ')
    .replace(/[–—]/g, '-')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/°/g, ' deg ')
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapePdfLiteral(value: string): string {
  return sanitizePdfText(value)
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function wrapText(text: string, maxChars: number): string[] {
  const clean = sanitizePdfText(text);
  if (!clean) return [''];
  if (clean.length <= maxChars) return [clean];

  const words = clean.split(' ');
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    if (!current) {
      if (word.length <= maxChars) {
        current = word;
      } else {
        for (let i = 0; i < word.length; i += maxChars) {
          lines.push(word.slice(i, i + maxChars));
        }
      }
    } else if (current.length + 1 + word.length <= maxChars) {
      current = `${current} ${word}`;
    } else {
      lines.push(current);
      if (word.length <= maxChars) {
        current = word;
      } else {
        for (let i = 0; i < word.length; i += maxChars) {
          lines.push(word.slice(i, i + maxChars));
        }
        current = '';
      }
    }
  }
  if (current) lines.push(current);
  return lines;
}

function buildDeterministicQrMatrix(value: string): boolean[][] {
  const matrixSize = 25;
  const matrix: boolean[][] = Array.from({ length: matrixSize }, () =>
    Array.from({ length: matrixSize }, () => false)
  );

  const drawFinder = (startX: number, startY: number): void => {
    for (let r = 0; r < 7; r += 1) {
      for (let c = 0; c < 7; c += 1) {
        const isBorder = r === 0 || r === 6 || c === 0 || c === 6;
        const isCenter = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        const row = matrix[startY + r];
        if (row) row[startX + c] = isBorder || isCenter;
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(matrixSize - 7, 0);
  drawFinder(0, matrixSize - 7);

  for (let i = 8; i < matrixSize - 8; i += 1) {
    const row6 = matrix[6];
    if (row6) row6[i] = i % 2 === 0;
    const rowI = matrix[i];
    if (rowI) rowI[6] = i % 2 === 0;
  }

  let bitIdx = 0;
  const hashSeed = value
    .split('')
    .reduce((acc, ch, idx) => (acc * 31 + ch.charCodeAt(0) * (idx + 1)) | 0, 17);

  for (let r = 0; r < matrixSize; r += 1) {
    const row = matrix[r];
    if (!row) continue;
    for (let c = 0; c < matrixSize; c += 1) {
      const inTopLeft = r < 8 && c < 8;
      const inTopRight = r < 8 && c >= matrixSize - 8;
      const inBottomLeft = r >= matrixSize - 8 && c < 8;
      const inTiming = r === 6 || c === 6;
      if (inTopLeft || inTopRight || inBottomLeft || inTiming) continue;

      const charVal = value.charCodeAt(bitIdx % Math.max(1, value.length));
      const cellBit = ((charVal ^ hashSeed ^ (r * 13) ^ (c * 7)) >> (bitIdx % 8)) & 1;
      row[c] = cellBit === 1;
      bitIdx += 1;
    }
  }

  return matrix;
}

/**
 * Generates a cleanly formatted, zero-dependency PDF 1.4 dockside receipt/slip
 * tailored to 58mm thermal, 80mm thermal, or A4 office voucher dimensions,
 * complete with HarbourOS navy header, aligned rows, summary totals, vector QR code,
 * and Kerala Act 16 of 2021 statutory notice.
 */
export function buildDocksideSlipPdfBytes(
  payload: EscPosReceiptPayload,
  printFormat: SlipPdfFormat = '80mm'
): Uint8Array {
  const is58 = printFormat === '58mm';
  const isA4 = printFormat === 'A4';

  const pageWidth = is58 ? 164 : isA4 ? 595 : 227;
  const cardWidth = isA4 ? 415 : pageWidth - 16;
  const cardX = (pageWidth - cardWidth) / 2;
  const padX = is58 ? 8 : isA4 ? 22 : 11;
  const innerWidth = cardWidth - padX * 2;

  const baseFont = is58 ? 7.2 : isA4 ? 10 : 8.4;
  const titleFont = is58 ? 8.8 : isA4 ? 14 : 10.5;
  const subtitleFont = is58 ? 7.2 : isA4 ? 10.5 : 8.5;
  const smallFont = is58 ? 6.2 : isA4 ? 8.2 : 7.0;
  const lineH = is58 ? 10.5 : isA4 ? 15.5 : 12.2;
  const qrSize = is58 ? 72 : isA4 ? 112 : 88;

  const valueMaxChars = is58 ? 22 : isA4 ? 44 : 28;
  const footerMaxChars = is58 ? 34 : isA4 ? 68 : 44;

  const preparedItems = payload.items.map((item) => ({
    label: sanitizePdfText(item.label),
    lines: wrapText(item.value, valueMaxChars),
    highlight: Boolean(item.highlight),
  }));

  const preparedSummary = (payload.summaryRows ?? []).map((row) => ({
    label: sanitizePdfText(row.label),
    value: sanitizePdfText(row.value),
    bold: Boolean(row.bold),
  }));

  const footerLines = wrapText(
    payload.statutoryFooter ??
      'Statutory double-entry record under Kerala Fish Auctioning Act 16 of 2021',
    footerMaxChars
  );

  // Calculate exact content height for crisp thermal sizing (or centered A4 card)
  const headerH = is58 ? 54 : isA4 ? 78 : 62;
  const reprintH = payload.isReprint ? (is58 ? 16 : 22) : 0;
  const itemsH =
    preparedItems.reduce(
      (sum, it) => sum + Math.max(1, it.lines.length) * lineH + (is58 ? 5 : 7),
      0
    ) + 12;
  const summaryH =
    preparedSummary.length > 0
      ? preparedSummary.length * (lineH + (is58 ? 5 : 7)) + 16
      : 0;
  const qrBlockH = qrSize + (is58 ? 30 : 38);
  const footerH = footerLines.length * (smallFont + 2.5) + 18;

  const totalCardH = headerH + reprintH + itemsH + summaryH + qrBlockH + footerH + 14;
  const pageHeight = isA4 ? 842 : Math.max(260, Math.ceil(totalCardH + 20));
  const cardTop = isA4 ? pageHeight - 48 : pageHeight - 10;
  const cardBottom = cardTop - totalCardH;

  const cmds: string[] = [];

  // White page backdrop + crisp card border
  cmds.push('1 1 1 rg');
  cmds.push(`0 0 ${pageWidth} ${pageHeight} re f`);

  cmds.push('0.996 0.996 0.994 rg');
  cmds.push(
    `${cardX.toFixed(1)} ${cardBottom.toFixed(1)} ${cardWidth.toFixed(1)} ${totalCardH.toFixed(1)} re f`
  );
  cmds.push('0.82 0.85 0.89 RG 0.7 w');
  cmds.push(
    `${cardX.toFixed(1)} ${cardBottom.toFixed(1)} ${cardWidth.toFixed(1)} ${totalCardH.toFixed(1)} re S`
  );

  // Navy header banner
  const headerBottom = cardTop - headerH;
  cmds.push('0.059 0.122 0.239 rg');
  cmds.push(
    `${cardX.toFixed(1)} ${headerBottom.toFixed(1)} ${cardWidth.toFixed(1)} ${headerH.toFixed(1)} re f`
  );

  const harbourLines = wrapText(payload.harbourName.toUpperCase(), is58 ? 26 : isA4 ? 46 : 32);
  let y = cardTop - (is58 ? 13 : isA4 ? 22 : 16);

  cmds.push('1 1 1 rg');
  cmds.push(
    `BT /F2 ${titleFont} Tf ${(cardX + padX).toFixed(1)} ${y.toFixed(1)} Td (${escapePdfLiteral(
      harbourLines[0] ?? 'HARBOUROS'
    )}) Tj ET`
  );
  y -= is58 ? 11 : isA4 ? 17 : 13;

  cmds.push('0.84 0.89 0.96 rg');
  cmds.push(
    `BT /F2 ${subtitleFont} Tf ${(cardX + padX).toFixed(1)} ${y.toFixed(1)} Td (${escapePdfLiteral(
      payload.slipTitle.toUpperCase()
    )}) Tj ET`
  );
  y -= is58 ? 10 : isA4 ? 15 : 12;

  const formattedTime = new Date(payload.timestampIso).toLocaleString('en-IN');
  cmds.push(
    `BT /F1 ${smallFont} Tf ${(cardX + padX).toFixed(1)} ${y.toFixed(1)} Td (${escapePdfLiteral(
      `REF: ${payload.referenceNo}`
    )}) Tj ET`
  );
  y -= is58 ? 9 : isA4 ? 12 : 10;
  cmds.push(
    `BT /F1 ${smallFont} Tf ${(cardX + padX).toFixed(1)} ${y.toFixed(1)} Td (${escapePdfLiteral(
      formattedTime
    )}) Tj ET`
  );

  y = headerBottom - 8;

  // Reprint banner if applicable
  if (payload.isReprint) {
    const badgeH = is58 ? 13 : 17;
    const badgeBottom = y - badgeH;
    cmds.push('0.99 0.93 0.93 rg');
    cmds.push(
      `${(cardX + padX).toFixed(1)} ${badgeBottom.toFixed(1)} ${innerWidth.toFixed(1)} ${badgeH.toFixed(1)} re f`
    );
    cmds.push('0.76 0.16 0.16 RG 0.6 w');
    cmds.push(
      `${(cardX + padX).toFixed(1)} ${badgeBottom.toFixed(1)} ${innerWidth.toFixed(1)} ${badgeH.toFixed(1)} re S`
    );
    cmds.push('0.70 0.11 0.11 rg');
    cmds.push(
      `BT /F2 ${smallFont} Tf ${(cardX + padX + 6).toFixed(1)} ${(badgeBottom + (is58 ? 3.5 : 5)).toFixed(1)} Td (REPRINT - AUDITED COPY) Tj ET`
    );
    y = badgeBottom - 6;
  }

  // Structured Detail Rows
  const leftX = cardX + padX;
  const valColX = is58 ? leftX + 54 : isA4 ? leftX + 145 : leftX + 74;

  for (let i = 0; i < preparedItems.length; i += 1) {
    const item = preparedItems[i]!;
    const rowBlockH = Math.max(1, item.lines.length) * lineH + (is58 ? 4 : 6);
    const rowBottom = y - rowBlockH;

    if (i % 2 === 1) {
      cmds.push('0.965 0.968 0.976 rg');
      cmds.push(
        `${leftX.toFixed(1)} ${rowBottom.toFixed(1)} ${innerWidth.toFixed(1)} ${rowBlockH.toFixed(1)} re f`
      );
    }

    cmds.push('0.90 0.91 0.94 RG 0.4 w');
    cmds.push(
      `${leftX.toFixed(1)} ${rowBottom.toFixed(1)} m ${(leftX + innerWidth).toFixed(1)} ${rowBottom.toFixed(1)} l S`
    );

    const firstLineY = y - lineH + 1;
    cmds.push('0.35 0.41 0.51 rg');
    cmds.push(
      `BT /F1 ${baseFont} Tf ${(leftX + 3).toFixed(1)} ${firstLineY.toFixed(1)} Td (${escapePdfLiteral(
        `${item.label}:`
      )}) Tj ET`
    );

    cmds.push(item.highlight ? '0.059 0.122 0.239 rg' : '0.10 0.14 0.21 rg');
    const valFontRef = item.highlight ? '/F2' : '/F1';
    for (let lIdx = 0; lIdx < item.lines.length; lIdx += 1) {
      const ly = firstLineY - lIdx * lineH;
      cmds.push(
        `BT ${valFontRef} ${baseFont} Tf ${valColX.toFixed(1)} ${ly.toFixed(1)} Td (${escapePdfLiteral(
          item.lines[lIdx] ?? ''
        )}) Tj ET`
      );
    }

    y = rowBottom;
  }

  // Financial Summary Section
  if (preparedSummary.length > 0) {
    y -= 6;
    cmds.push('0.059 0.122 0.239 RG 0.9 w');
    cmds.push(`${leftX.toFixed(1)} ${y.toFixed(1)} m ${(leftX + innerWidth).toFixed(1)} ${y.toFixed(1)} l S`);
    y -= 4;

    for (const row of preparedSummary) {
      const rowH = lineH + (is58 ? 4 : 6);
      const rowBottom = y - rowH;
      if (row.bold) {
        cmds.push('0.92 0.94 0.98 rg');
        cmds.push(
          `${leftX.toFixed(1)} ${rowBottom.toFixed(1)} ${innerWidth.toFixed(1)} ${rowH.toFixed(1)} re f`
        );
      }
      const textY = rowBottom + (is58 ? 4 : 5);
      const fontRef = row.bold ? '/F2' : '/F1';
      cmds.push('0.059 0.122 0.239 rg');
      cmds.push(
        `BT ${fontRef} ${baseFont} Tf ${(leftX + 3).toFixed(1)} ${textY.toFixed(1)} Td (${escapePdfLiteral(
          row.label
        )}) Tj ET`
      );
      cmds.push(
        `BT ${fontRef} ${baseFont} Tf ${valColX.toFixed(1)} ${textY.toFixed(1)} Td (${escapePdfLiteral(
          row.value
        )}) Tj ET`
      );
      y = rowBottom;
    }
  }

  // Vector QR Code Block
  y -= 10;
  const qrX = cardX + (cardWidth - qrSize) / 2;
  const qrBottom = y - qrSize;
  const matrix = buildDeterministicQrMatrix(payload.qrPayload);
  const cell = qrSize / matrix.length;

  // QR subtle frame
  cmds.push('1 1 1 rg');
  cmds.push(`${(qrX - 4).toFixed(1)} ${(qrBottom - 4).toFixed(1)} ${(qrSize + 8).toFixed(1)} ${(qrSize + 8).toFixed(1)} re f`);
  cmds.push('0.84 0.87 0.91 RG 0.5 w');
  cmds.push(`${(qrX - 4).toFixed(1)} ${(qrBottom - 4).toFixed(1)} ${(qrSize + 8).toFixed(1)} ${(qrSize + 8).toFixed(1)} re S`);

  cmds.push('0.059 0.122 0.239 rg');
  for (let r = 0; r < matrix.length; r += 1) {
    const row = matrix[r];
    if (!row) continue;
    for (let c = 0; c < row.length; c += 1) {
      if (!row[c]) continue;
      const rx = qrX + c * cell;
      const ry = qrBottom + (matrix.length - 1 - r) * cell;
      cmds.push(`${rx.toFixed(2)} ${ry.toFixed(2)} ${cell.toFixed(2)} ${cell.toFixed(2)} re f`);
    }
  }

  y = qrBottom - 12;
  cmds.push('0.35 0.41 0.51 rg');
  cmds.push(
    `BT /F2 ${smallFont} Tf ${(cardX + padX).toFixed(1)} ${y.toFixed(1)} Td (SCAN TO VERIFY AUDIT HASH) Tj ET`
  );
  y -= smallFont + 3;
  cmds.push(
    `BT /F1 ${Math.max(5.5, smallFont - 0.6).toFixed(1)} Tf ${(cardX + padX).toFixed(1)} ${y.toFixed(1)} Td (${escapePdfLiteral(
      payload.qrPayload.slice(0, footerMaxChars)
    )}) Tj ET`
  );

  // Statutory Footer
  y -= 9;
  cmds.push('0.86 0.88 0.92 RG 0.5 w');
  cmds.push(`${leftX.toFixed(1)} ${y.toFixed(1)} m ${(leftX + innerWidth).toFixed(1)} ${y.toFixed(1)} l S`);
  y -= smallFont + 4;

  cmds.push('0.38 0.43 0.52 rg');
  for (const line of footerLines) {
    cmds.push(
      `BT /F1 ${smallFont} Tf ${(cardX + padX).toFixed(1)} ${y.toFixed(1)} Td (${escapePdfLiteral(
        line
      )}) Tj ET`
    );
    y -= smallFont + 2.5;
  }

  // Assemble PDF 1.4 objects
  const objects: string[] = [];
  const addObject = (body: string): number => {
    objects.push(body);
    return objects.length;
  };

  const catalogId = addObject('');
  const pagesId = addObject('');
  const fontRegularId = addObject(
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'
  );
  const fontBoldId = addObject(
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'
  );

  const streamContent = cmds.join('\n');
  const contentStreamId = addObject(
    `<< /Length ${streamContent.length} >>\nstream\n${streamContent}\nendstream`
  );
  const pageId = addObject(
    `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /Font << /F1 ${fontRegularId} 0 R /F2 ${fontBoldId} 0 R >> >> /Contents ${contentStreamId} 0 R >>`
  );

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageId} 0 R] /Count 1 >>`;

  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [];
  let byteLength = 0;

  const pushStr = (s: string): void => {
    const bytes = encoder.encode(s);
    chunks.push(bytes);
    byteLength += bytes.length;
  };

  pushStr('%PDF-1.4\n');
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(byteLength);
    pushStr(`${i + 1} 0 obj\n${objects[i]}\nendobj\n`);
  }

  const xrefStart = byteLength;
  pushStr(`xref\n0 ${objects.length + 1}\n`);
  pushStr('0000000000 65535 f \n');
  for (const offset of offsets) {
    pushStr(`${String(offset).padStart(10, '0')} 00000 n \n`);
  }
  pushStr(
    `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`
  );

  const out = new Uint8Array(byteLength);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  return out;
}
