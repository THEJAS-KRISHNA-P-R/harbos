export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'OTP_LOCKED'
  | 'RATE_LIMIT_EXCEEDED'
  | 'INVALID_SUPERVISOR_PIN'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'LOT_REJECTED_UNFIT_S21'
  | 'SELF_INSPECTION_FORBIDDEN'
  | 'NOTHING_PAYABLE'
  | 'OVERPAYMENT_REJECTED'
  | 'AMOUNT_MISMATCH'
  | 'DUPLICATE_BANK_UTR'
  | 'WEBHOOK_SIGNATURE_INVALID'
  | 'STATUTORY_CAP_BREACH'
  | 'BASIC_PRICE_BREACH'
  | 'LEASE_HELD_BY_ANOTHER_DEVICE'
  | 'UNBALANCED_LEDGER_ENTRY'
  | 'INVALID_IFSC'
  | 'INVALID_ACCOUNT_NUMBER'
  | 'DUAL_OPERATOR_REQUIRED'
  | 'CURRENCY_MISMATCH'
  | 'EMPTY_PAYOUT_BATCH'
  | 'UNVERIFIED_BENEFICIARY_BANK_ACCOUNT'
  | 'UNVERIFIED_BENEFICIARIES_ONLY'
  | 'PAYOUT_FILE_INTEGRITY_ERROR'
  | 'NO_RETRYABLE_ITEMS'
  | 'INSUFFICIENT_PAYABLE_BALANCE'
  | 'BANK_VERIFICATION_NOT_CONFIGURED'
  | 'PENNY_DROP_NOT_CONFIGURED'
  | 'PAYMENTS_NOT_CONFIGURED'
  | 'PAYMENT_PROVIDER_ERROR'
  | 'LOT_NOT_ACTIVE_ON_FLOOR'
  | 'LOT_NOT_CLEARED_FOR_AUCTION'
  | 'SESSION_NOT_OPEN'
  | 'BID_INCREMENT_TOO_LOW'
  | 'DUTCH_CLOCK_NOT_RUNNING'
  | 'DUTCH_ALREADY_STOPPED'
  | 'LOT_ALREADY_ALLOCATED'
  | 'INVALID_DATE_RANGE'
  | 'UPSTREAM_UNAVAILABLE'
  | 'INTERNAL_ERROR';

export class AppError extends Error {
  public readonly code: ErrorCode;
  public readonly statusCode: number;
  public readonly details?: Record<string, unknown> | undefined;

  constructor(
    code: ErrorCode,
    message: string,
    statusCode = 400,
    details?: Record<string, unknown> | undefined
  ) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.statusCode = statusCode;
    if (details !== undefined) {
      this.details = details;
    }
  }
}
