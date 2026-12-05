export type WhatsAppMessageKind = 'RECEIPT' | 'PAYOUT_ALERT' | 'DAILY_BRIEFING';

export interface WhatsAppDispatchInput {
  readonly eventId: string;
  readonly tenantId: string;
  readonly recipientPhoneE164: string;
  readonly kind: WhatsAppMessageKind;
  readonly locale: 'en' | 'ml';
  readonly bodyText: string;
}

export interface WhatsAppDispatchResult {
  readonly provider: 'meta' | 'console' | 'noop';
  readonly providerMessageId: string;
}

export interface WhatsAppPort {
  sendMessage(input: WhatsAppDispatchInput): Promise<WhatsAppDispatchResult>;
}
