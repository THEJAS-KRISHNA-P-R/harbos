export const BENEFICIARY_TYPES = [
  'FISHERMAN',
  'AUCTIONEER',
  'HMS',
  'COOP',
] as const;

export type BeneficiaryType = (typeof BENEFICIARY_TYPES)[number];

export const BANK_VERIFICATION_STATUSES = [
  'PENDING',
  'PENDING_SECOND_APPROVAL',
  'VERIFIED',
  'FAILED',
  'REJECTED',
  'ERASED',
] as const;

export type BankVerificationStatus = (typeof BANK_VERIFICATION_STATUSES)[number];

export const BANK_VERIFICATION_METHODS = [
  'PENNY_DROP',
  'DUAL_OPERATOR_MANUAL',
] as const;

export type BankVerificationMethod = (typeof BANK_VERIFICATION_METHODS)[number];

/** Standard Indian Financial System Code (RBI): 4 alpha bank code + '0' + 6 alphanumeric branch code */
export const IFSC_CODE_REGEX = /^[A-Z]{4}0[A-Z0-9]{6}$/;

/** Standard Indian bank account number: 9 to 18 digits */
export const BANK_ACCOUNT_NUMBER_REGEX = /^\d{9,18}$/;

export function normalizeAndValidateIfsc(
  rawIfsc: string
): { valid: true; normalized: string } | { valid: false; reason: string } {
  const normalized = rawIfsc.trim().toUpperCase().replace(/\s+/g, '');
  if (!IFSC_CODE_REGEX.test(normalized)) {
    return {
      valid: false,
      reason:
        'Invalid IFSC format. Expected 11-character RBI IFSC (e.g. FDRL0001024: 4 letters + 0 + 6 alphanumeric).',
    };
  }
  return { valid: true, normalized };
}

export function normalizeAndValidateAccountNumber(
  rawAccountNumber: string
): { valid: true; normalized: string } | { valid: false; reason: string } {
  const normalized = rawAccountNumber.trim().replace(/[\s-]+/g, '');
  if (!BANK_ACCOUNT_NUMBER_REGEX.test(normalized)) {
    return {
      valid: false,
      reason:
        'Invalid bank account number. Expected 9 to 18 numeric digits.',
    };
  }
  return { valid: true, normalized };
}

/** Masks every digit except the last 4 (e.g. 123456789012 -> ••••••••9012) */
export function maskBankAccountNumber(accountNumber: string): string {
  const cleaned = accountNumber.trim().replace(/[\s-]+/g, '');
  if (cleaned.length <= 4) {
    return '••••';
  }
  const maskedPrefix = '•'.repeat(Math.max(4, cleaned.length - 4));
  return `${maskedPrefix}${cleaned.slice(-4)}`;
}
