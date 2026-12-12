import {
  normalizeAndValidateAccountNumber,
  normalizeAndValidateIfsc,
} from './bank-account.ts';
import { businessDate } from './business-date.ts';

export type BankPayoutFormat = 'FEDERAL_BANK' | 'SBI_CINB' | 'RAZORPAYX';

export interface VerifiedPayoutFileItem {
  readonly itemId?: string | undefined;
  readonly beneficiaryId: string;
  readonly beneficiaryType?: 'FISHERMAN' | 'AUCTIONEER' | 'HMS' | 'COOP' | undefined;
  readonly beneficiaryName: string;
  readonly phoneE164?: string | undefined;
  readonly bankAccountNo: string;
  readonly ifscCode: string;
  readonly amountPaise: string;
}

export interface VerifiedPayoutFileInput {
  readonly batchCode: string;
  readonly harbourName: string;
  readonly totalAmountPaise: string;
  readonly createdAtIso: string;
  readonly tenantTimezone?: string | undefined;
  readonly nodalAccountRef?: string | undefined;
  readonly items: ReadonlyArray<VerifiedPayoutFileItem>;
}

export interface VerifiedPayoutFileResult {
  readonly format: BankPayoutFormat;
  readonly filename: string;
  readonly content: string;
  readonly rowCount: number;
  readonly totalAmountPaise: string;
}

/**
 * Neutralizes Excel / LibreOffice formula injection (=, +, -, @, tab, CR)
 * and escapes RFC-4180 CSV cells.
 */
function safeCsvCell(raw: string): string {
  const trimmed = raw.replace(/[\r\n]+/g, ' ').trim();
  const neutralized = /^[=+\-@\t\r]/.test(trimmed) ? `'${trimmed}` : trimmed;
  if (/[",]/.test(neutralized)) {
    return `"${neutralized.replace(/"/g, '""')}"`;
  }
  return neutralized;
}

function paiseToRupeesDecimal(paiseStr: string): string {
  const paise = BigInt(paiseStr);
  const whole = paise / 100n;
  const frac = (paise < 0n ? -paise : paise) % 100n;
  return `${whole.toString()}.${frac.toString().padStart(2, '0')}`;
}

/**
 * Strictly validates and serializes a bank payout file from persisted batch items
 * joined to verified beneficiary bank accounts. Never invents fallback account numbers,
 * IFSC codes, or summary pool rows, and enforces exact BigInt paise sum equality.
 */
export function formatVerifiedPayoutFile(
  format: BankPayoutFormat,
  input: VerifiedPayoutFileInput
): VerifiedPayoutFileResult {
  if (!input.items || input.items.length === 0) {
    throw new Error('PAYOUT_FILE_EMPTY: Cannot generate bank payout file for a batch with zero items.');
  }

  const expectedBatchTotal = BigInt(input.totalAmountPaise);
  if (expectedBatchTotal <= 0n) {
    throw new Error('PAYOUT_FILE_INVALID_TOTAL: Batch totalAmountPaise must be > 0.');
  }

  let runningSumPaise = 0n;
  const validatedItems = input.items.map((item, idx) => {
    const amt = BigInt(item.amountPaise);
    if (amt <= 0n) {
      throw new Error(`PAYOUT_ITEM_INVALID_AMOUNT: Row ${idx + 1} (${item.beneficiaryId}) has non-positive amount.`);
    }
    const acctCheck = normalizeAndValidateAccountNumber(item.bankAccountNo || '');
    if (!acctCheck.valid) {
      throw new Error(
        `UNVERIFIED_OR_INVALID_ACCOUNT: Row ${idx + 1} (${item.beneficiaryId}): ${acctCheck.reason}`
      );
    }
    const ifscCheck = normalizeAndValidateIfsc(item.ifscCode || '');
    if (!ifscCheck.valid) {
      throw new Error(
        `UNVERIFIED_OR_INVALID_IFSC: Row ${idx + 1} (${item.beneficiaryId}): ${ifscCheck.reason}`
      );
    }
    if (!item.beneficiaryName.trim()) {
      throw new Error(`PAYOUT_ITEM_MISSING_HOLDER: Row ${idx + 1} (${item.beneficiaryId}) missing holder name.`);
    }
    runningSumPaise += amt;
    return {
      ...item,
      bankAccountNo: acctCheck.normalized,
      ifscCode: ifscCheck.normalized,
      amountPaise: amt.toString(),
    };
  });

  if (runningSumPaise !== expectedBatchTotal) {
    throw new Error(
      `PAYOUT_TOTAL_MISMATCH: Sum of item amounts (${runningSumPaise.toString()} paise) does not equal batch total (${expectedBatchTotal.toString()} paise).`
    );
  }

  const dateStamp = businessDate(input.createdAtIso, input.tenantTimezone);
  const safeBatch = input.batchCode.replace(/[^A-Za-z0-9_-]/g, '');
  const nodalAccountRef = (input.nodalAccountRef || '').trim() || safeBatch;

  let headers: string[];
  let rows: string[][];
  let suffix: string;

  if (format === 'FEDERAL_BANK') {
    suffix = 'federal-neft';
    headers = [
      'Payment Mode',
      'Beneficiary Code',
      'Beneficiary Name',
      'Beneficiary Account No',
      'Beneficiary IFSC',
      'Amount (INR)',
      'Batch Reference',
      'Narration',
    ];
    rows = validatedItems.map((item) => [
      'NEFT',
      item.beneficiaryId,
      item.beneficiaryName,
      item.bankAccountNo,
      item.ifscCode,
      paiseToRupeesDecimal(item.amountPaise),
      input.batchCode,
      `HarbourOS ${input.batchCode} Act16 Settlement`,
    ]);
  } else if (format === 'SBI_CINB') {
    suffix = 'sbi-cinb';
    headers = [
      'Transaction Type',
      'Beneficiary Name',
      'Account Number',
      'IFSC Code',
      'Amount',
      'Value Date',
      'Customer Reference',
    ];
    rows = validatedItems.map((item) => [
      'NEFT',
      item.beneficiaryName,
      item.bankAccountNo,
      item.ifscCode,
      paiseToRupeesDecimal(item.amountPaise),
      dateStamp,
      `${input.batchCode}-${item.beneficiaryId}`,
    ]);
  } else {
    suffix = 'razorpayx';
    headers = [
      'RazorpayX Account Number',
      'Payout Amount (INR)',
      'Payout Currency',
      'Payout Mode',
      'Payout Purpose',
      'Fund Account Type',
      'Fund Account Name',
      'Fund Account Number',
      'Fund Account Ifsc',
      'Contact Name',
      'Contact Mobile',
      'Reference ID',
    ];
    rows = validatedItems.map((item) => [
      nodalAccountRef,
      paiseToRupeesDecimal(item.amountPaise),
      'INR',
      'IMPS',
      'payout',
      'bank_account',
      item.beneficiaryName,
      item.bankAccountNo,
      item.ifscCode,
      item.beneficiaryName,
      item.phoneE164 || '',
      `${input.batchCode}-${item.itemId || item.beneficiaryId}`,
    ]);
  }

  const csvBody = [headers, ...rows]
    .map((line) => line.map((cell) => safeCsvCell(cell)).join(','))
    .join('\n');

  return {
    format,
    filename: `HarbourOS-${safeBatch}-${suffix}-${dateStamp}.csv`,
    content: `\uFEFF${csvBody}\n`,
    rowCount: rows.length,
    totalAmountPaise: runningSumPaise.toString(),
  };
}
