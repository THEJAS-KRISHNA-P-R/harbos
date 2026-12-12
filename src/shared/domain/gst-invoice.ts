export type GstDocType = 'TAX_INVOICE' | 'BILL_OF_SUPPLY' | 'SAAS_TAX_INVOICE';
export type GstSupplyScope = 'INTRA_STATE' | 'INTER_STATE';

export const INDIAN_STATE_NAMES: Readonly<Record<string, string>> = {
  '01': 'Jammu & Kashmir',
  '02': 'Himachal Pradesh',
  '03': 'Punjab',
  '04': 'Chandigarh',
  '05': 'Uttarakhand',
  '06': 'Haryana',
  '07': 'Delhi',
  '08': 'Rajasthan',
  '09': 'Uttar Pradesh',
  '10': 'Bihar',
  '11': 'Sikkim',
  '12': 'Arunachal Pradesh',
  '13': 'Nagaland',
  '14': 'Manipur',
  '15': 'Mizoram',
  '16': 'Tripura',
  '17': 'Meghalaya',
  '18': 'Assam',
  '19': 'West Bengal',
  '20': 'Jharkhand',
  '21': 'Odisha',
  '22': 'Chhattisgarh',
  '23': 'Madhya Pradesh',
  '24': 'Gujarat',
  '26': 'Dadra & Nagar Haveli and Daman & Diu',
  '27': 'Maharashtra',
  '29': 'Karnataka',
  '30': 'Goa',
  '31': 'Lakshadweep',
  '32': 'Kerala',
  '33': 'Tamil Nadu',
  '34': 'Puducherry',
  '35': 'Andaman & Nicobar Islands',
  '36': 'Telangana',
  '37': 'Andhra Pradesh',
  '38': 'Ladakh',
};

/**
 * Computes Indian GST Financial Year (April 1 -> March 31) from YYYY-MM-DD business date.
 * Example: '2026-04-01' -> '2026-27', '2026-03-31' -> '2025-26'.
 */
export function indianFinancialYear(businessDateStr: string): string {
  const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(businessDateStr.trim());
  if (!m) {
    throw new Error(`Invalid business date for Indian FY: ${businessDateStr}`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const startYear = month >= 4 ? year : year - 1;
  const endTwo = String((startYear + 1) % 100).padStart(2, '0');
  return `${startYear}-${endTwo}`;
}

export function extractStateCodeFromGstin(
  gstin: string | null | undefined,
  fallbackStateCode = '32'
): string {
  const clean = (gstin ?? '').trim().toUpperCase();
  if (/^[0-9]{2}[A-Z0-9]{13}$/.test(clean)) {
    return clean.slice(0, 2);
  }
  const fb = fallbackStateCode.trim().padStart(2, '0').slice(0, 2);
  return /^[0-9]{2}$/.test(fb) ? fb : '32';
}

export function formatGstDocumentPrefix(
  shortCode: string,
  docType: GstDocType,
  financialYear: string
): string {
  const code = shortCode.replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(0, 6) || 'HRB';
  const typeTag =
    docType === 'TAX_INVOICE'
      ? 'TI'
      : docType === 'BILL_OF_SUPPLY'
        ? 'BS'
        : 'SAAS';
  const fyShort = financialYear.length >= 7 ? financialYear.slice(2) : financialYear;
  return `${typeTag}/${code}/${fyShort}`;
}

export function formatGstDocumentNumber(params: {
  shortCode: string;
  docType: GstDocType;
  financialYear: string;
  sequenceNo: number;
}): string {
  const prefix = formatGstDocumentPrefix(
    params.shortCode,
    params.docType,
    params.financialYear
  );
  return `${prefix}/${String(params.sequenceNo).padStart(6, '0')}`;
}

export interface GstTaxSplitResult {
  readonly supplyScope: GstSupplyScope;
  readonly gstRateBps: number;
  readonly taxableValuePaise: bigint;
  readonly cgstPaise: bigint;
  readonly sgstPaise: bigint;
  readonly igstPaise: bigint;
  readonly totalTaxPaise: bigint;
  readonly totalInvoicePaise: bigint;
}

/**
 * Pure BigInt integer-paise GST split.
 * - Intra-state (`supplierStateCode === placeOfSupplyStateCode`): CGST + SGST (exact penny conservation).
 * - Inter-state (`supplierStateCode !== placeOfSupplyStateCode`): IGST.
 * - Exempt (`gstRateBps === 0`): zero tax (e.g. fresh fish HSN 0302 Bill of Supply).
 */
export function computeGstTaxSplit(params: {
  taxableValuePaise: bigint;
  gstRateBps: number;
  supplierStateCode: string;
  placeOfSupplyStateCode: string;
}): GstTaxSplitResult {
  if (params.taxableValuePaise < 0n) {
    throw new Error('taxableValuePaise cannot be negative');
  }
  if (!Number.isInteger(params.gstRateBps) || params.gstRateBps < 0) {
    throw new Error('gstRateBps must be a non-negative integer');
  }

  const supplyScope: GstSupplyScope =
    params.supplierStateCode === params.placeOfSupplyStateCode
      ? 'INTRA_STATE'
      : 'INTER_STATE';

  const totalTaxPaise =
    params.gstRateBps === 0
      ? 0n
      : (params.taxableValuePaise * BigInt(params.gstRateBps) + 5000n) / 10000n;

  let cgstPaise = 0n;
  let sgstPaise = 0n;
  let igstPaise = 0n;

  if (supplyScope === 'INTRA_STATE') {
    cgstPaise = totalTaxPaise / 2n;
    sgstPaise = totalTaxPaise - cgstPaise;
  } else {
    igstPaise = totalTaxPaise;
  }

  return {
    supplyScope,
    gstRateBps: params.gstRateBps,
    taxableValuePaise: params.taxableValuePaise,
    cgstPaise,
    sgstPaise,
    igstPaise,
    totalTaxPaise,
    totalInvoicePaise: params.taxableValuePaise + totalTaxPaise,
  };
}

export function formatPaiseDecimal(paise: bigint | string | number): string {
  const n = typeof paise === 'bigint' ? paise : BigInt(String(paise));
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const whole = abs / 100n;
  const frac = abs % 100n;
  return `${neg ? '-' : ''}${whole.toString()}.${frac.toString().padStart(2, '0')}`;
}

export function addDaysToBusinessDate(dateStr: string, days: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!m) throw new Error(`Invalid YYYY-MM-DD date: ${dateStr}`);
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  dt.setUTCDate(dt.getUTCDate() + days);
  const y = dt.getUTCFullYear();
  const mo = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${mo}-${d}`;
}

export interface Gstr1CsvRecord {
  readonly docType: GstDocType;
  readonly documentNumber: string;
  readonly businessDate: string;
  readonly recipientGstin: string | null;
  readonly recipientName: string;
  readonly placeOfSupplyStateCode: string;
  readonly supplyScope: GstSupplyScope;
  readonly hsnSacCode: string;
  readonly gstRateBps: number;
  readonly taxableValuePaise: bigint | string;
  readonly cgstPaise: bigint | string;
  readonly sgstPaise: bigint | string;
  readonly igstPaise: bigint | string;
  readonly totalInvoicePaise: bigint | string;
}

function escapeCsvCell(raw: string): string {
  const neutralized = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(neutralized)) {
    return `"${neutralized.replace(/"/g, '""')}"`;
  }
  return neutralized;
}

export function formatGstr1Csv(rows: ReadonlyArray<Gstr1CsvRecord>): string {
  const header = [
    'GSTR1_Section',
    'Document_Type',
    'Document_Number',
    'Invoice_Date',
    'Recipient_GSTIN',
    'Recipient_Name',
    'Place_Of_Supply',
    'Supply_Scope',
    'HSN_SAC',
    'GST_Rate_Pct',
    'Taxable_Value_INR',
    'CGST_INR',
    'SGST_INR',
    'IGST_INR',
    'Invoice_Total_INR',
  ];

  const lines: string[] = [header.join(',')];

  for (const r of rows) {
    const section =
      r.docType === 'BILL_OF_SUPPLY'
        ? 'NIL_EXEMPT_BOS'
        : r.recipientGstin && r.recipientGstin.trim().length === 15
          ? 'B2B'
          : 'B2CS';
    const stateName = INDIAN_STATE_NAMES[r.placeOfSupplyStateCode] ?? 'Other';
    const pos = `${r.placeOfSupplyStateCode}-${stateName}`;
    const ratePct = (r.gstRateBps / 100).toFixed(2);

    const cols = [
      section,
      r.docType,
      r.documentNumber,
      r.businessDate,
      r.recipientGstin ?? '',
      r.recipientName,
      pos,
      r.supplyScope,
      r.hsnSacCode,
      ratePct,
      formatPaiseDecimal(r.taxableValuePaise),
      formatPaiseDecimal(r.cgstPaise),
      formatPaiseDecimal(r.sgstPaise),
      formatPaiseDecimal(r.igstPaise),
      formatPaiseDecimal(r.totalInvoicePaise),
    ];

    lines.push(cols.map((c) => escapeCsvCell(String(c))).join(','));
  }

  return `${lines.join('\r\n')}\r\n`;
}
