export const KNOWN_SMS_TEMPLATE_CODES = [
  'OTP_LOGIN',
  'LOT_SOLD',
  'PAYOUT_READY',
] as const;

export type KnownSmsTemplateCode = (typeof KNOWN_SMS_TEMPLATE_CODES)[number];
export type SmsTemplateCode = KnownSmsTemplateCode | (string & {});

export interface SmsDispatchInput {
  readonly eventId: string;
  readonly tenantId: string;
  readonly phoneE164: string;
  readonly templateCode: SmsTemplateCode;
  readonly locale: 'ml' | 'en';
  readonly variables: Record<string, string>;
  readonly messageText: string;
  readonly dltTemplateId?: string | undefined;
  readonly senderId?: string | undefined;
  readonly isUnicode?: boolean | undefined;
}

export interface SmsDispatchResult {
  readonly providerMessageId: string;
  readonly provider: 'msg91' | 'console';
}

export interface SmsPort {
  sendSms(input: SmsDispatchInput): Promise<SmsDispatchResult>;
}
