import crypto from 'node:crypto';
import { config } from '@server/config.ts';
import { logger } from '@server/platform/logger.ts';
import type {
  SmsDispatchInput,
  SmsDispatchResult,
  SmsPort,
} from '@server/ports/sms.ts';

export interface Msg91AdapterOptions {
  authKey?: string;
  senderId?: string;
  otpTemplateId?: string;
  lotSoldTemplateId?: string;
  payoutReadyTemplateId?: string;
  baseUrl?: string;
  timeoutMs?: number;
}

export class Msg91SmsAdapter implements SmsPort {
  private readonly authKey: string;
  private readonly senderId: string;
  private readonly otpTemplateId: string;
  private readonly lotSoldTemplateId: string;
  private readonly payoutReadyTemplateId: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(options?: Msg91AdapterOptions) {
    this.authKey = (options?.authKey ?? config.MSG91_AUTH_KEY).trim();
    this.senderId = (options?.senderId ?? config.MSG91_SENDER_ID).trim() || 'HRBROS';
    this.otpTemplateId = (options?.otpTemplateId ?? config.MSG91_OTP_TEMPLATE_ID).trim();
    this.lotSoldTemplateId = (
      options?.lotSoldTemplateId ?? config.MSG91_LOT_SOLD_TEMPLATE_ID
    ).trim();
    this.payoutReadyTemplateId = (
      options?.payoutReadyTemplateId ?? config.MSG91_PAYOUT_READY_TEMPLATE_ID
    ).trim();
    this.baseUrl = (options?.baseUrl ?? config.MSG91_BASE_URL)
      .trim()
      .replace(/\/+$/, '');
    this.timeoutMs = options?.timeoutMs ?? 5_000;
  }

  private resolveFlowTemplateId(input: SmsDispatchInput): string {
    if (input.dltTemplateId && input.dltTemplateId.trim()) {
      return input.dltTemplateId.trim();
    }
    if (input.templateCode === 'LOT_SOLD' && this.lotSoldTemplateId) {
      return this.lotSoldTemplateId;
    }
    if (input.templateCode === 'PAYOUT_READY' && this.payoutReadyTemplateId) {
      return this.payoutReadyTemplateId;
    }
    // Never fall back to otpTemplateId for unknown or unregistered codes.
    throw new Error(
      `UNKNOWN_TEMPLATE_CODE: No DLT Flow template ID configured for template_code=${input.templateCode}`
    );
  }

  public async sendSms(input: SmsDispatchInput): Promise<SmsDispatchResult> {
    const cleanPhone = input.phoneE164.replace(/^\+/, '').replace(/\s+/g, '');
    const sender = (input.senderId ?? this.senderId).trim() || 'HRBROS';
    const isUnicode = Boolean(input.isUnicode || input.locale === 'ml');

    let endpoint: string;
    let bodyPayload: Record<string, unknown>;

    if (input.templateCode === 'OTP_LOGIN') {
      const otpTemplateId = (input.dltTemplateId ?? this.otpTemplateId).trim();
      if (!otpTemplateId) {
        throw new Error(
          'UNKNOWN_TEMPLATE_CODE: MSG91 OTP template ID is not configured for OTP_LOGIN'
        );
      }
      endpoint = `${this.baseUrl}/api/v5/otp`;
      bodyPayload = {
        template_id: otpTemplateId,
        mobile: cleanPhone,
        otp: input.variables.VAR1 ?? input.variables.otp ?? '',
        sender,
        ...(isUnicode ? { unicode: 1 } : {}),
      };
    } else {
      const flowTemplateId = this.resolveFlowTemplateId(input);
      endpoint = `${this.baseUrl}/api/v5/flow/`;
      bodyPayload = {
        template_id: flowTemplateId,
        sender,
        short_url: '0',
        unicode: isUnicode ? '1' : '0',
        recipients: [
          {
            mobiles: cleanPhone,
            ...input.variables,
            message: input.messageText,
            locale: input.locale,
            templateCode: input.templateCode,
            eventId: input.eventId,
          },
        ],
      };
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authkey: this.authKey,
      },
      body: JSON.stringify(bodyPayload),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    const rawText = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      parsed = { raw: rawText };
    }

    if (!res.ok || parsed.type === 'error') {
      const errMessage = String(
        parsed.message ?? `MSG91 HTTP ${res.status}: ${rawText.slice(0, 180)}`
      );
      throw new Error(`MSG91_DISPATCH_FAILED: ${errMessage}`);
    }

    const providerMessageId = String(
      parsed.request_id ?? parsed.message ?? `msg91-${crypto.randomUUID()}`
    );

    return {
      providerMessageId,
      provider: 'msg91',
    };
  }
}

export class ConsoleSmsAdapter implements SmsPort {
  public async sendSms(input: SmsDispatchInput): Promise<SmsDispatchResult> {
    const providerMessageId = `console-${input.eventId}`;
    logger.info('Console SMS dispatched', {
      eventId: input.eventId,
      templateCode: input.templateCode,
      dltTemplateId: input.dltTemplateId ?? null,
      locale: input.locale,
      isUnicode: Boolean(input.isUnicode || input.locale === 'ml'),
      phoneMasked: `${input.phoneE164.slice(0, 5)}****${input.phoneE164.slice(-2)}`,
      providerMessageId,
    });
    return {
      providerMessageId,
      provider: 'console',
    };
  }
}

export function createDefaultSmsAdapter(): SmsPort {
  if (config.SMS_PROVIDER === 'msg91') {
    return new Msg91SmsAdapter();
  }
  return new ConsoleSmsAdapter();
}
