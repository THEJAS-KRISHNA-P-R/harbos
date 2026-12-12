import crypto from 'node:crypto';
import { AppError } from '@server/platform/errors.ts';
import type {
  CreatePaymentIntentRequest,
  CreatePaymentIntentResponse,
  ParsedPaymentWebhookEvent,
  PaymentIntentProviderStatus,
  PaymentsPort,
} from '@server/platform/ports.ts';

interface RazorpayPaymentLinkApiResponse {
  id?: string;
  short_url?: string;
  upi_link?: boolean;
  status?: string;
  amount?: number;
  amount_paid?: number;
  reference_id?: string;
  payments?: Array<{
    payment_id?: string;
    status?: string;
    amount?: number;
    acquirer_data?: {
      rrn?: string;
      upi_transaction_id?: string;
    };
  }>;
  error?: {
    code?: string;
    description?: string;
  };
}

export function signRazorpayWebhookBody(rawBody: string, webhookSecret: string): string {
  return crypto
    .createHmac('sha256', webhookSecret)
    .update(rawBody, 'utf8')
    .digest('hex');
}

export function verifyRazorpayWebhookHmac(params: {
  rawBody: string;
  signatureHeader: string;
  webhookSecret: string;
}): { valid: boolean; reason: string } {
  const sig = params.signatureHeader.trim().toLowerCase();
  if (!sig || !/^[a-f0-9]{64}$/.test(sig)) {
    return { valid: false, reason: 'Missing or malformed X-Razorpay-Signature header' };
  }
  if (!params.webhookSecret || params.webhookSecret.length < 16) {
    return { valid: false, reason: 'Payments webhook secret is not configured' };
  }
  const expected = signRazorpayWebhookBody(params.rawBody, params.webhookSecret);
  const sigBuf = Buffer.from(sig, 'hex');
  const expBuf = Buffer.from(expected, 'hex');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false, reason: 'Invalid X-Razorpay-Signature HMAC-SHA256 digest' };
  }
  return { valid: true, reason: 'OK' };
}

/**
 * Parses standard Razorpay webhook payloads (`payment_link.paid`, `payment.captured`,
 * `payment_link.expired`, `payment.failed`). Note that Razorpay payloads contain ONLY
 * provider references (`payment_link.entity.id` / `reference_id`), never HarbourOS internal IDs.
 */
export function parseRazorpayWebhookPayload(
  rawPayload: Record<string, unknown>
): ParsedPaymentWebhookEvent {
  const eventType = String(rawPayload.event ?? '').trim();
  const payload = (rawPayload.payload ?? {}) as Record<string, unknown>;
  const paymentLinkObj = (payload.payment_link as { entity?: Record<string, unknown> } | undefined)
    ?.entity;
  const paymentObj = (payload.payment as { entity?: Record<string, unknown> } | undefined)?.entity;

  const providerReference = String(
    paymentLinkObj?.id ??
      paymentLinkObj?.reference_id ??
      paymentObj?.order_id ??
      paymentObj?.description ??
      ''
  ).trim();

  const providerPaymentId = paymentObj?.id ? String(paymentObj.id).trim() : null;
  const rawEventId =
    rawPayload.id ??
    rawPayload.event_id ??
    (providerPaymentId ? `${eventType}:${providerPaymentId}` : `${eventType}:${providerReference}`);
  const providerEventId = String(rawEventId ?? '').trim();

  const rawAmount =
    paymentObj?.amount ?? paymentLinkObj?.amount_paid ?? paymentLinkObj?.amount ?? 0;
  let amountPaise = 0n;
  try {
    amountPaise = BigInt(String(rawAmount));
  } catch {
    amountPaise = 0n;
  }

  const currency = String(paymentObj?.currency ?? paymentLinkObj?.currency ?? 'INR')
    .trim()
    .toUpperCase();

  const acquirerData = (paymentObj?.acquirer_data ?? {}) as Record<string, unknown>;
  const utrRaw =
    acquirerData.rrn ??
    acquirerData.upi_transaction_id ??
    acquirerData.bank_transaction_id ??
    null;
  const utr = utrRaw ? String(utrRaw).trim() : null;

  let status: ParsedPaymentWebhookEvent['status'] = 'IGNORED';
  if (eventType === 'payment_link.paid' || eventType === 'payment.captured') {
    status = 'CAPTURED';
  } else if (eventType === 'payment.failed' || eventType === 'payment_link.cancelled') {
    status = 'FAILED';
  } else if (eventType === 'payment_link.expired') {
    status = 'EXPIRED';
  }

  const failureReason =
    status === 'FAILED'
      ? String(paymentObj?.error_description ?? paymentObj?.error_reason ?? 'Payment failed at Razorpay')
      : null;

  return {
    provider: 'RAZORPAY',
    providerEventId,
    eventType,
    providerReference,
    providerPaymentId,
    amountPaise,
    currency,
    status,
    utr,
    failureReason,
  };
}

/**
 * Real Razorpay Payment Links / UPI QR adapter.
 */
export class RazorpayPaymentsAdapter implements PaymentsPort {
  readonly providerName = 'RAZORPAY';
  private readonly keyId: string;
  private readonly keySecret: string;
  private readonly apiBaseUrl: string;

  constructor(params: { keyId: string; keySecret: string; apiBaseUrl: string }) {
    this.keyId = params.keyId;
    this.keySecret = params.keySecret;
    this.apiBaseUrl = params.apiBaseUrl.replace(/\/+$/, '');
  }

  private getAuthHeader(): string {
    if (!this.keyId || !this.keySecret) {
      throw new AppError(
        'PAYMENTS_NOT_CONFIGURED',
        'RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET must be configured.',
        503
      );
    }
    return `Basic ${Buffer.from(`${this.keyId}:${this.keySecret}`, 'utf8').toString('base64')}`;
  }

  async createPaymentIntent(
    params: CreatePaymentIntentRequest
  ): Promise<CreatePaymentIntentResponse> {
    const amountNum = Number(params.amountPaise);
    if (!Number.isSafeInteger(amountNum) || amountNum <= 0) {
      throw new AppError('VALIDATION_ERROR', 'Payment amount exceeds supported gateway range.', 400);
    }

    const res = await fetch(`${this.apiBaseUrl}/v1/payment_links`, {
      method: 'POST',
      headers: {
        Authorization: this.getAuthHeader(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: amountNum,
        currency: 'INR',
        accept_partial: false,
        reference_id: params.intentId,
        description: params.description.slice(0, 200),
        upi_link: params.channel === 'UPI_QR',
        expire_by: params.expireByEpochSec,
        customer: {
          name: params.buyerName.slice(0, 100),
        },
        notify: { sms: false, email: false },
      }),
    });

    const data = (await res.json().catch(() => ({}))) as RazorpayPaymentLinkApiResponse;
    if (!res.ok || !data.id) {
      throw new AppError(
        'PAYMENT_PROVIDER_ERROR',
        data.error?.description ?? `Razorpay payment link creation failed (HTTP ${res.status})`,
        502
      );
    }

    return {
      provider: this.providerName,
      providerReference: data.id,
      paymentUrl: data.short_url ?? null,
      upiIntentUri: params.channel === 'UPI_QR' ? data.short_url ?? null : null,
      virtualAccountNumber: null,
      virtualAccountIfsc: null,
    };
  }

  async fetchPaymentIntentStatus(
    providerReference: string
  ): Promise<PaymentIntentProviderStatus> {
    const res = await fetch(
      `${this.apiBaseUrl}/v1/payment_links/${encodeURIComponent(providerReference)}`,
      {
        method: 'GET',
        headers: {
          Authorization: this.getAuthHeader(),
        },
      }
    );
    const data = (await res.json().catch(() => ({}))) as RazorpayPaymentLinkApiResponse;
    if (!res.ok) {
      throw new AppError(
        'PAYMENT_PROVIDER_ERROR',
        data.error?.description ?? `Razorpay status poll failed (HTTP ${res.status})`,
        502
      );
    }

    const rawStatus = String(data.status ?? '').toLowerCase();
    const capturedPayment = data.payments?.find((p) => p.status === 'captured') ?? data.payments?.[0];
    const utr =
      capturedPayment?.acquirer_data?.rrn ??
      capturedPayment?.acquirer_data?.upi_transaction_id ??
      null;

    if (rawStatus === 'paid') {
      return {
        providerReference,
        status: 'CAPTURED',
        amountPaise:
          data.amount_paid !== undefined
            ? BigInt(data.amount_paid)
            : data.amount !== undefined
              ? BigInt(data.amount)
              : null,
        providerPaymentId: capturedPayment?.payment_id ?? null,
        providerUtr: utr,
        failureReason: null,
      };
    }
    if (rawStatus === 'expired') {
      return {
        providerReference,
        status: 'EXPIRED',
        amountPaise: data.amount !== undefined ? BigInt(data.amount) : null,
        providerPaymentId: null,
        providerUtr: null,
        failureReason: 'Payment link expired',
      };
    }
    if (rawStatus === 'cancelled') {
      return {
        providerReference,
        status: 'FAILED',
        amountPaise: data.amount !== undefined ? BigInt(data.amount) : null,
        providerPaymentId: null,
        providerUtr: null,
        failureReason: 'Payment link cancelled',
      };
    }
    return {
      providerReference,
      status: 'PENDING',
      amountPaise: data.amount !== undefined ? BigInt(data.amount) : null,
      providerPaymentId: null,
      providerUtr: null,
      failureReason: null,
    };
  }

  verifyWebhookSignature(params: {
    rawBody: string;
    signatureHeader: string;
    webhookSecret: string;
  }): { valid: boolean; reason: string } {
    return verifyRazorpayWebhookHmac(params);
  }

  parseWebhookEvent(rawPayload: Record<string, unknown>): ParsedPaymentWebhookEvent {
    return parseRazorpayWebhookPayload(rawPayload);
  }
}

/**
 * Local development / test-only PaymentsPort adapter.
 * Strictly forbidden in production (config.ts fails closed if PAYMENTS_PROVIDER=local_test in production).
 * Still uses real Razorpay webhook HMAC-SHA256 verification and real Razorpay payload parsing.
 */
export class LocalTestPaymentsAdapter implements PaymentsPort {
  readonly providerName = 'RAZORPAY';
  private readonly polledStatuses = new Map<string, PaymentIntentProviderStatus>();

  setPolledStatusForTest(status: PaymentIntentProviderStatus): void {
    this.polledStatuses.set(status.providerReference, status);
  }

  async createPaymentIntent(
    params: CreatePaymentIntentRequest
  ): Promise<CreatePaymentIntentResponse> {
    const suffix = crypto
      .createHash('sha256')
      .update(params.intentId)
      .digest('hex')
      .slice(0, 14);
    const providerReference = `plink_${suffix}`;
    const rupees = (Number(params.amountPaise) / 100).toFixed(2);
    return {
      provider: this.providerName,
      providerReference,
      paymentUrl: `https://rzp.io/i/${suffix}`,
      upiIntentUri:
        params.channel === 'UPI_QR'
          ? `upi://pay?pa=harbouros.escrow@razorpay&pn=HarbourOS&tr=${providerReference}&am=${rupees}&cu=INR`
          : null,
      virtualAccountNumber:
        params.channel === 'VIRTUAL_ACCOUNT' ? `789012${suffix.slice(0, 10).replace(/[a-f]/g, '4')}` : null,
      virtualAccountIfsc: params.channel === 'VIRTUAL_ACCOUNT' ? 'RAZR0000001' : null,
    };
  }

  async fetchPaymentIntentStatus(
    providerReference: string
  ): Promise<PaymentIntentProviderStatus> {
    const override = this.polledStatuses.get(providerReference);
    if (override) return override;
    return {
      providerReference,
      status: 'PENDING',
      amountPaise: null,
      providerPaymentId: null,
      providerUtr: null,
      failureReason: null,
    };
  }

  verifyWebhookSignature(params: {
    rawBody: string;
    signatureHeader: string;
    webhookSecret: string;
  }): { valid: boolean; reason: string } {
    return verifyRazorpayWebhookHmac(params);
  }

  parseWebhookEvent(rawPayload: Record<string, unknown>): ParsedPaymentWebhookEvent {
    return parseRazorpayWebhookPayload(rawPayload);
  }
}
