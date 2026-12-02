export type BankPayoutFormat = 'FEDERAL_BANK' | 'SBI_CINB' | 'RAZORPAYX';

export interface BankPayoutLineItem {
  readonly beneficiaryId: string;
  readonly beneficiaryName: string;
  readonly phoneE164?: string | undefined;
  readonly bankAccountNo?: string | undefined;
  readonly ifscCode?: string | undefined;
  readonly amountPaise: string;
}

export interface BankPayoutExportInput {
  readonly batchCode: string;
  readonly harbourName: string;
  readonly totalAmountPaise: string;
  readonly createdAtIso: string;
  readonly items: ReadonlyArray<BankPayoutLineItem>;
}

export interface BankPayoutExportResult {
  readonly format: BankPayoutFormat;
  readonly filename: string;
  readonly content: string;
  readonly rowCount: number;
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

export function generateBankPayoutFile(
  format: BankPayoutFormat,
  input: BankPayoutExportInput
): BankPayoutExportResult {
  const dateStamp = input.createdAtIso.slice(0, 10);
  const safeBatch = input.batchCode.replace(/[^A-Za-z0-9_-]/g, '');

  const effectiveItems: ReadonlyArray<BankPayoutLineItem> =
    input.items.length > 0
      ? input.items
      : [
          {
            beneficiaryId: 'BATCH-SUMMARY',
            beneficiaryName: `${input.harbourName} Fisher Settlement Pool`,
            amountPaise: input.totalAmountPaise,
          },
        ];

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
    rows = effectiveItems.map((item) => [
      'NEFT',
      item.beneficiaryId,
      item.beneficiaryName,
      item.bankAccountNo || 'PENDING_KYC_ACCT',
      item.ifscCode || 'FDRL0001001',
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
    rows = effectiveItems.map((item) => [
      'NEFT',
      item.beneficiaryName,
      item.bankAccountNo || 'PENDING_KYC_ACCT',
      item.ifscCode || 'SBIN0001001',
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
    rows = effectiveItems.map((item) => [
      'HARBOUR_NODAL_ACCT',
      paiseToRupeesDecimal(item.amountPaise),
      'INR',
      'IMPS',
      'payout',
      'bank_account',
      item.beneficiaryName,
      item.bankAccountNo || 'PENDING_KYC_ACCT',
      item.ifscCode || 'FDRL0001001',
      item.beneficiaryName,
      item.phoneE164 || '',
      `${input.batchCode}-${item.beneficiaryId}`,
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
  };
}
