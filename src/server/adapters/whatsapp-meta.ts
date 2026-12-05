import crypto from 'node:crypto';
import { config } from '@server/config.ts';
import { logger } from '@server/platform/logger.ts';
import type {
  WhatsAppDispatchInput,
  WhatsAppDispatchResult,
  WhatsAppPort,
} from '@server/ports/whatsapp.ts';

export interface MetaWhatsAppAdapterOptions {
  accessToken?: string;
  phoneNumberId?: string;
  apiBaseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Production Meta WhatsApp Cloud API v21.0 adapter for transactional harbour
 * receipts, payout UTR alerts, and daily bilingual shift briefings.
 */
export class MetaWhatsAppCloudAdapter implements WhatsAppPort {
  private readonly accessToken: string;
  private readonly phoneNumberId: string;
  private readonly apiBaseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options?: MetaWhatsAppAdapterOptions) {
    this.accessToken = (options?.accessToken ?? config.WHATSAPP_ACCESS_TOKEN).trim();
    this.phoneNumberId = (options?.phoneNumberId ?? config.WHATSAPP_PHONE_NUMBER_ID).trim();
    this.apiBaseUrl = (options?.apiBaseUrl ?? config.WHATSAPP_API_BASE_URL)
      .trim()
      .replace(/\/+$/, '');
    this.timeoutMs = options?.timeoutMs ?? 5_000;
    this.fetchImpl = options?.fetchImpl ?? fetch;
  }

  public async sendMessage(input: WhatsAppDispatchInput): Promise<WhatsAppDispatchResult> {
    if (!this.accessToken || !this.phoneNumberId) {
      throw new Error(
        'WHATSAPP_META_CONFIG_MISSING: WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID are required'
      );
    }

    const parsedUrl = new URL(this.apiBaseUrl);
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      throw new Error('WHATSAPP_META_INVALID_BASE_URL');
    }

    const toDigits = input.recipientPhoneE164.replace(/^\+/, '').replace(/\D+/g, '');
    if (toDigits.length < 10 || toDigits.length > 15) {
      throw new Error('WHATSAPP_INVALID_RECIPIENT_PHONE');
    }

    const endpoint = `${this.apiBaseUrl}/v21.0/${encodeURIComponent(this.phoneNumberId)}/messages`;
    const res = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: toDigits,
        type: 'text',
        text: {
          preview_url: false,
          body: input.bodyText.slice(0, 4000),
        },
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    const rawText = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      parsed = { raw: rawText };
    }

    if (!res.ok) {
      const errObj = parsed.error as { message?: string } | undefined;
      const errMsg = errObj?.message ?? `Meta WhatsApp HTTP ${res.status}: ${rawText.slice(0, 180)}`;
      throw new Error(`WHATSAPP_META_DISPATCH_FAILED: ${errMsg}`);
    }

    const messages = Array.isArray(parsed.messages)
      ? (parsed.messages as Array<{ id?: string }>)
      : [];
    const providerMessageId =
      messages[0]?.id ?? `wamid.harbouros.${crypto.randomUUID()}`;

    return {
      provider: 'meta',
      providerMessageId,
    };
  }
}

export class ConsoleWhatsAppAdapter implements WhatsAppPort {
  public async sendMessage(input: WhatsAppDispatchInput): Promise<WhatsAppDispatchResult> {
    const providerMessageId = `wa-console-${input.eventId}`;
    logger.info('Console WhatsApp message dispatched', {
      eventId: input.eventId,
      kind: input.kind,
      locale: input.locale,
      phoneMasked: `${input.recipientPhoneE164.slice(0, 5)}****${input.recipientPhoneE164.slice(-2)}`,
      providerMessageId,
    });
    return {
      provider: 'console',
      providerMessageId,
    };
  }
}

export function createDefaultWhatsAppAdapter(): WhatsAppPort {
  if (config.WHATSAPP_PROVIDER === 'meta') {
    return new MetaWhatsAppCloudAdapter();
  }
  return new ConsoleWhatsAppAdapter();
}
