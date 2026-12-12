export interface ClockPort {
  now(): Date;
  nowIso(): string;
}

export interface IdGeneratorPort {
  nextUuid(): string;
}

export interface SmsPort {
  sendOtp(params: { phoneE164: string; otpCode: string; tenantSlug?: string }): Promise<void>;
}

export interface LlmPort {
  generateStructuredAdvisory(params: {
    prompt: string;
    contextJson: string;
  }): Promise<{ text: string; model: string }>;
}

export interface PennyDropVerificationRequest {
  readonly tenantId: string;
  readonly bankAccountId: string;
  readonly holderName: string;
  readonly ifscCode: string;
  readonly accountNumber: string;
}

export interface PennyDropVerificationResult {
  readonly status: 'VERIFIED' | 'FAILED' | 'PENDING';
  readonly providerRef: string;
  readonly registeredName: string | null;
  readonly failureReason: string | null;
}

export interface BankVerificationPort {
  readonly providerName: string;
  verifyBankAccountPennyDrop(
    params: PennyDropVerificationRequest
  ): Promise<PennyDropVerificationResult>;
}

export interface CreatePaymentIntentRequest {
  readonly intentId: string;
  readonly tenantId: string;
  readonly buyerId: string;
  readonly buyerName: string;
  readonly amountPaise: bigint;
  readonly channel: 'UPI_QR' | 'PAYMENT_LINK' | 'VIRTUAL_ACCOUNT';
  readonly description: string;
  readonly expireByEpochSec: number;
}

export interface CreatePaymentIntentResponse {
  readonly provider: string;
  readonly providerReference: string;
  readonly paymentUrl: string | null;
  readonly upiIntentUri: string | null;
  readonly virtualAccountNumber: string | null;
  readonly virtualAccountIfsc: string | null;
}

export interface PaymentIntentProviderStatus {
  readonly providerReference: string;
  readonly status: 'PENDING' | 'CAPTURED' | 'FAILED' | 'EXPIRED';
  readonly amountPaise: bigint | null;
  readonly providerPaymentId: string | null;
  readonly providerUtr: string | null;
  readonly failureReason: string | null;
}

export interface ParsedPaymentWebhookEvent {
  readonly provider: string;
  readonly providerEventId: string;
  readonly eventType: string;
  readonly providerReference: string;
  readonly providerPaymentId: string | null;
  readonly amountPaise: bigint;
  readonly currency: string;
  readonly status: 'CAPTURED' | 'FAILED' | 'EXPIRED' | 'IGNORED';
  readonly utr: string | null;
  readonly failureReason: string | null;
}

export interface PaymentsPort {
  readonly providerName: string;
  createPaymentIntent(
    params: CreatePaymentIntentRequest
  ): Promise<CreatePaymentIntentResponse>;
  fetchPaymentIntentStatus(
    providerReference: string
  ): Promise<PaymentIntentProviderStatus>;
  verifyWebhookSignature(params: {
    rawBody: string;
    signatureHeader: string;
    webhookSecret: string;
  }): { valid: boolean; reason: string };
  parseWebhookEvent(
    rawPayload: Record<string, unknown>
  ): ParsedPaymentWebhookEvent;
}

export interface ParsedBankNodalSettlementEntry {
  readonly batchCodeOrId: string;
  readonly itemId: string | null;
  readonly outcome: 'PAID' | 'FAILED' | 'RETURNED';
  readonly bankUtr: string | null;
  readonly amountPaise: bigint | null;
  readonly reason: string | null;
}

export interface ParsedBankNodalWebhookEvent {
  readonly eventId: string;
  readonly bankCode: string;
  readonly tenantId: string | null;
  readonly timestampSec: number;
  readonly entries: ReadonlyArray<ParsedBankNodalSettlementEntry>;
}

export interface BankNodalWebhookPort {
  verifyWebhookSignature(params: {
    rawBody: string;
    signatureHeader: string;
    timestampHeader: string;
    webhookSecret: string;
    nowSec?: number;
    maxSkewSec?: number;
  }): { valid: boolean; reason: string };
  parseSettlementEvent(
    rawPayload: Record<string, unknown>
  ): ParsedBankNodalWebhookEvent;
}
