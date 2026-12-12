import {
  formatPaiseDecimal,
  INDIAN_STATE_NAMES,
  type GstDocType,
  type GstSupplyScope,
} from './gst-invoice.ts';

export interface GstPdfLineItem {
  readonly lineNo: number;
  readonly description: string;
  readonly hsnSacCode: string;
  readonly quantityLabel: string;
  readonly taxableValuePaise: string | bigint;
  readonly gstRateBps: number;
  readonly cgstPaise: string | bigint;
  readonly sgstPaise: string | bigint;
  readonly igstPaise: string | bigint;
  readonly lineTotalPaise: string | bigint;
}

export interface GstPdfInput {
  readonly docType: GstDocType;
  readonly documentNumber: string;
  readonly financialYear: string;
  readonly businessDate: string;
  readonly supplierName: string;
  readonly supplierGstin: string | null;
  readonly supplierStateCode: string;
  readonly supplierAddress?: string | null;
  readonly recipientName: string;
  readonly recipientGstin: string | null;
  readonly placeOfSupplyStateCode: string;
  readonly supplyScope: GstSupplyScope;
  readonly taxableValuePaise: string | bigint;
  readonly cgstPaise: string | bigint;
  readonly sgstPaise: string | bigint;
  readonly igstPaise: string | bigint;
  readonly totalTaxPaise: string | bigint;
  readonly totalInvoicePaise: string | bigint;
  readonly notes?: string | null;
  readonly lines: ReadonlyArray<GstPdfLineItem>;
}

function pdfEscape(raw: string): string {
  const ascii = raw.replace(/[^\x20-\x7E]/g, ' ');
  return ascii
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function truncate(text: string, maxLen: number): string {
  return text.length <= maxLen ? text : `${text.slice(0, maxLen - 3)}...`;
}

/**
 * Generates a standards-compliant A4 PDF 1.4 document for Indian GST Tax Invoices,
 * Bills of Supply (fresh fish HSN 0302 exempt), and Mode A SaaS Tax Invoices.
 * Pure TypeScript with zero external dependencies.
 */
export function buildGstDocumentPdfBytes(input: GstPdfInput): Uint8Array {
  const title =
    input.docType === 'BILL_OF_SUPPLY'
      ? 'BILL OF SUPPLY (EXEMPT FRESH FISH - HSN 0302)'
      : input.docType === 'SAAS_TAX_INVOICE'
        ? 'TAX INVOICE - HARBOUROS PLATFORM SAAS (MODE A)'
        : 'TAX INVOICE - HARBOUR BUYER SERVICE FEE';

  const supplierState = `${input.supplierStateCode}-${INDIAN_STATE_NAMES[input.supplierStateCode] ?? 'India'}`;
  const posState = `${input.placeOfSupplyStateCode}-${INDIAN_STATE_NAMES[input.placeOfSupplyStateCode] ?? 'India'}`;

  const ops: string[] = [];
  const textLine = (
    x: number,
    y: number,
    font: 'F1' | 'F2',
    size: number,
    text: string
  ) => {
    ops.push(
      `BT /${font} ${size} Tf 1 0 0 1 ${x} ${y} Tm (${pdfEscape(text)}) Tj ET`
    );
  };
  const hLine = (x1: number, y: number, x2: number) => {
    ops.push(`0.6 w ${x1} ${y} m ${x2} ${y} l S`);
  };

  // Title banner
  textLine(42, 795, 'F2', 14, title);
  textLine(
    42,
    777,
    'F1',
    9.5,
    `Document No: ${input.documentNumber}    |    Date: ${input.businessDate}    |    FY: ${input.financialYear}`
  );
  hLine(42, 767, 553);

  // Supplier & Recipient two-column block
  textLine(42, 748, 'F2', 10, 'SUPPLIER');
  textLine(42, 734, 'F1', 9.5, truncate(input.supplierName, 44));
  textLine(42, 720, 'F1', 9, `GSTIN: ${input.supplierGstin || 'UNREGISTERED / EXEMPT'}`);
  textLine(42, 706, 'F1', 9, `State: ${supplierState}`);
  if (input.supplierAddress) {
    textLine(42, 692, 'F1', 8.5, truncate(input.supplierAddress, 48));
  }

  textLine(310, 748, 'F2', 10, 'RECIPIENT / BUYER');
  textLine(310, 734, 'F1', 9.5, truncate(input.recipientName, 42));
  textLine(310, 720, 'F1', 9, `GSTIN: ${input.recipientGstin || 'UNREGISTERED (B2CS)'}`);
  textLine(310, 706, 'F1', 9, `Place of Supply: ${posState}`);
  textLine(310, 692, 'F1', 9, `Supply Scope: ${input.supplyScope}`);

  hLine(42, 678, 553);

  // Table header
  let y = 660;
  textLine(42, y, 'F2', 8.5, '#');
  textLine(60, y, 'F2', 8.5, 'Description');
  textLine(255, y, 'F2', 8.5, 'HSN/SAC');
  textLine(308, y, 'F2', 8.5, 'Qty');
  textLine(368, y, 'F2', 8.5, 'Taxable');
  textLine(428, y, 'F2', 8.5, 'GST%');
  textLine(466, y, 'F2', 8.5, 'Tax');
  textLine(510, y, 'F2', 8.5, 'Total');
  hLine(42, y - 5, 553);
  y -= 20;

  for (const line of input.lines) {
    const lineTax =
      BigInt(String(line.cgstPaise)) +
      BigInt(String(line.sgstPaise)) +
      BigInt(String(line.igstPaise));
    textLine(42, y, 'F1', 8.5, String(line.lineNo));
    textLine(60, y, 'F1', 8.5, truncate(line.description, 34));
    textLine(255, y, 'F1', 8.5, line.hsnSacCode);
    textLine(308, y, 'F1', 8.5, truncate(line.quantityLabel, 10));
    textLine(368, y, 'F1', 8.5, formatPaiseDecimal(line.taxableValuePaise));
    textLine(428, y, 'F1', 8.5, `${(line.gstRateBps / 100).toFixed(1)}%`);
    textLine(466, y, 'F1', 8.5, formatPaiseDecimal(lineTax));
    textLine(510, y, 'F1', 8.5, formatPaiseDecimal(line.lineTotalPaise));
    y -= 16;
    if (y < 220) break;
  }

  hLine(42, y + 4, 553);
  y -= 16;

  // Tax totals summary
  textLine(330, y, 'F1', 9.5, `Taxable Value (INR):`);
  textLine(480, y, 'F1', 9.5, formatPaiseDecimal(input.taxableValuePaise));
  y -= 15;
  textLine(330, y, 'F1', 9.5, `CGST (INR):`);
  textLine(480, y, 'F1', 9.5, formatPaiseDecimal(input.cgstPaise));
  y -= 15;
  textLine(330, y, 'F1', 9.5, `SGST (INR):`);
  textLine(480, y, 'F1', 9.5, formatPaiseDecimal(input.sgstPaise));
  y -= 15;
  textLine(330, y, 'F1', 9.5, `IGST (INR):`);
  textLine(480, y, 'F1', 9.5, formatPaiseDecimal(input.igstPaise));
  y -= 15;
  textLine(330, y, 'F1', 9.5, `Total Tax (INR):`);
  textLine(480, y, 'F1', 9.5, formatPaiseDecimal(input.totalTaxPaise));
  y -= 6;
  hLine(330, y, 553);
  y -= 16;
  textLine(330, y, 'F2', 11, `Grand Total (INR):`);
  textLine(472, y, 'F2', 11, formatPaiseDecimal(input.totalInvoicePaise));

  // Statutory footer
  if (input.notes) {
    textLine(42, 120, 'F1', 8.5, `Notes: ${truncate(input.notes, 92)}`);
  }
  textLine(
    42,
    98,
    'F1',
    8,
    input.docType === 'BILL_OF_SUPPLY'
      ? 'Exempt supply of fresh/chilled fish (HSN 0302) under CGST Notification No. 2/2017-Central Tax (Rate). Kerala Act 16 of 2021 compliant.'
      : 'Tax Invoice issued under Section 31 of the CGST Act, 2017. Gap-free FY numbering series generated by HarbourOS.'
  );
  textLine(42, 82, 'F1', 8, 'This is a computer-generated statutory document and does not require a physical signature.');

  const streamContent = `${ops.join('\n')}\n`;
  const encoder = new TextEncoder();
  const streamBytes = encoder.encode(streamContent);

  const objects: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n',
    `6 0 obj\n<< /Length ${streamBytes.length} >>\nstream\n${streamContent}endstream\nendobj\n`,
  ];

  const header = '%PDF-1.4\n';
  let body = header;
  const offsets: number[] = [0];

  for (const obj of objects) {
    offsets.push(encoder.encode(body).length);
    body += obj;
  }

  const xrefOffset = encoder.encode(body).length;
  body += `xref\n0 ${objects.length + 1}\n`;
  body += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i += 1) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return encoder.encode(body);
}
