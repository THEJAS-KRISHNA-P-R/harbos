import { AppError } from '@server/platform/errors.ts';
import type {
  BankVerificationPort,
  PennyDropVerificationRequest,
  PennyDropVerificationResult,
} from '@server/platform/ports.ts';

interface RazorpayXValidationResponse {
  id?: string;
  status?: string;
  results?: {
    account_status?: string;
    registered_name?: string | null;
    details?: string | null;
  };
  error?: {
    code?: string;
    description?: string;
  };
}

/**
 * Real RazorpayX Fund Account Validation (Penny-Drop) adapter.
 * Uses Node's built-in fetch and Basic Auth against RazorpayX REST API.
 */
export class RazorpayXBankVerificationAdapter implements BankVerificationPort {
  readonly providerName = 'RAZORPAYX';
  private readonly keyId: string;
  private readonly keySecret: string;
  private readonly sourceAccountNumber: string;
  private readonly apiBaseUrl: string;

  constructor(params: {
    keyId: string;
    keySecret: string;
    sourceAccountNumber: string;
    apiBaseUrl: string;
  }) {
    this.keyId = params.keyId;
    this.keySecret = params.keySecret;
    this.sourceAccountNumber = params.sourceAccountNumber;
    this.apiBaseUrl = params.apiBaseUrl.replace(/\/+$/, '');
  }

  async verifyBankAccountPennyDrop(
    params: PennyDropVerificationRequest
  ): Promise<PennyDropVerificationResult> {
    if (!this.keyId || !this.keySecret || !this.sourceAccountNumber) {
      throw new AppError(
        'BANK_VERIFICATION_NOT_CONFIGURED',
        'RazorpayX credentials (RAZORPAYX_KEY_ID, RAZORPAYX_KEY_SECRET, RAZORPAYX_ACCOUNT_NUMBER) are not configured.',
        503
      );
    }

    const authHeader = `Basic ${Buffer.from(`${this.keyId}:${this.keySecret}`, 'utf8').toString('base64')}`;
    const response = await fetch(`${this.apiBaseUrl}/v1/fund_accounts/validations`, {
      method: 'POST',
      headers: {
        Authorization: authHeader,
        'Content-Type': 'application/json',
        'X-Payout-Idempotency': `FAV-${params.bankAccountId}`,
      },
      body: JSON.stringify({
        account_number: this.sourceAccountNumber,
        amount: 100, // ₹1.00 penny-drop validation
        currency: 'INR',
        notes: {
          tenant_id: params.tenantId,
          bank_account_id: params.bankAccountId,
        },
        fund_account: {
          account_type: 'bank_account',
          bank_account: {
            name: params.holderName,
            ifsc: params.ifscCode,
            account_number: params.accountNumber,
          },
        },
      }),
    });

    const body = (await response.json().catch(() => ({}))) as RazorpayXValidationResponse;
    if (!response.ok) {
      const reason =
        body.error?.description ??
        `RazorpayX penny-drop request failed with HTTP ${response.status}`;
      return {
        status: 'FAILED',
        providerRef: body.id ?? `FAV-ERR-${Date.now()}`,
        registeredName: null,
        failureReason: reason,
      };
    }

    const providerRef = body.id ?? `FAV-${Date.now()}`;
    const rawStatus = String(body.status ?? '').toLowerCase();
    const acctStatus = String(body.results?.account_status ?? '').toLowerCase();
    const registeredName = body.results?.registered_name ?? null;

    if (rawStatus === 'completed' && acctStatus === 'active') {
      return {
        status: 'VERIFIED',
        providerRef,
        registeredName,
        failureReason: null,
      };
    }
    if (rawStatus === 'created' || rawStatus === 'processing') {
      return {
        status: 'PENDING',
        providerRef,
        registeredName,
        failureReason: null,
      };
    }
    return {
      status: 'FAILED',
      providerRef,
      registeredName,
      failureReason:
        body.results?.details ??
        `Bank account validation returned status=${rawStatus || 'unknown'} account_status=${acctStatus || 'unknown'}`,
    };
  }
}

/**
 * Fallback adapter when BANK_VERIFICATION_PROVIDER=manual_only.
 * Rejects automated penny-drop calls explicitly so operators use the dual-operator manual audit flow.
 */
export class ManualOnlyBankVerificationAdapter implements BankVerificationPort {
  readonly providerName = 'MANUAL_ONLY';

  async verifyBankAccountPennyDrop(): Promise<PennyDropVerificationResult> {
    throw new AppError(
      'PENNY_DROP_NOT_CONFIGURED',
      'Automated penny-drop verification is not enabled (BANK_VERIFICATION_PROVIDER=manual_only). Configure RazorpayX or complete dual-operator manual verification.',
      503
    );
  }
}
