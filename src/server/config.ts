import crypto from 'node:crypto';
import { z } from 'zod';

const lowerPreprocess = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() : v), schema);

const boolEnvSchema = lowerPreprocess(
  z
    .enum(['true', 'false', '1', '0', ''])
    .optional()
    .default('false')
    .transform((v) => v === 'true' || v === '1')
);

const RawEnvSchema = z.object({
  NODE_ENV: lowerPreprocess(
    z.enum(['development', 'test', 'production']).default('development')
  ),
  PORT: z.coerce.number().int().positive().default(3000),
  AISTUDIO_PREVIEW: boolEnvSchema,
  DATABASE_URL: z.string().optional().default(''),
  DATABASE_PLATFORM_URL: z.string().optional().default(''),
  DATABASE_READ_URL: z.string().optional().default(''),
  PG_CONNECTION_STRING: z.string().optional().default(''),
  PG_POOL_MAX: z.coerce.number().int().positive().default(10),
  PGLITE_DATA_DIR: z.string().default('./.data/pglite'),
  JWT_ACCESS_SECRET: z.string().optional().default(''),
  JWT_REFRESH_SECRET: z.string().optional().default(''),
  JWT_HS256_SECRET: z.string().optional().default(''),
  QR_HMAC_SECRET: z.string().optional().default(''),
  PAYMENTS_WEBHOOK_SECRET: z.string().optional().default(''),
  BANK_NODAL_WEBHOOK_SECRET: z.string().optional().default(''),
  APP_ENCRYPTION_KEY: z.string().optional().default(''),
  PAYMENTS_PROVIDER: lowerPreprocess(z.enum(['razorpay', 'local_test']).default('local_test')),
  RAZORPAY_KEY_ID: z.string().optional().default(''),
  RAZORPAY_KEY_SECRET: z.string().optional().default(''),
  RAZORPAY_API_BASE_URL: z.string().optional().default('https://api.razorpay.com'),
  BANK_VERIFICATION_PROVIDER: lowerPreprocess(
    z.enum(['razorpayx', 'manual_only']).default('manual_only')
  ),
  RAZORPAYX_KEY_ID: z.string().optional().default(''),
  RAZORPAYX_KEY_SECRET: z.string().optional().default(''),
  RAZORPAYX_ACCOUNT_NUMBER: z.string().optional().default(''),
  RAZORPAYX_API_BASE_URL: z.string().optional().default('https://api.razorpay.com'),
  TRUST_PROXY: z.string().optional().default('false'),
  OTP_DEV_ECHO: boolEnvSchema,
  DEMO_MODE: boolEnvSchema,
  AUTH_CACHE_TTL_MS: z.coerce.number().int().nonnegative().default(15000),
  RLS_PLATFORM_MODE: lowerPreprocess(
    z.enum(['bypassrls', 'owner']).default('bypassrls')
  ),
  LLM_PROVIDER: lowerPreprocess(z.enum(['none', 'gemini']).default('none')),
  LLM_MODEL_VISION: z.string().default('gemini-2.5-flash'),
  GEMINI_API_KEY: z.string().optional().default(''),
  SMS_PROVIDER: lowerPreprocess(z.enum(['console', 'noop', 'msg91']).default('console')),
  MSG91_AUTH_KEY: z.string().optional().default(''),
  MSG91_SENDER_ID: z.string().optional().default(''),
  MSG91_OTP_TEMPLATE_ID: z.string().optional().default(''),
  MSG91_LOT_SOLD_TEMPLATE_ID: z.string().optional().default(''),
  MSG91_PAYOUT_READY_TEMPLATE_ID: z.string().optional().default(''),
  MSG91_BASE_URL: z.string().optional().default('https://control.msg91.com'),
  SMS_DAILY_CAP: z.coerce.number().int().positive().default(2000),
  WHATSAPP_PROVIDER: lowerPreprocess(z.enum(['console', 'noop', 'meta']).default('console')),
  WHATSAPP_ACCESS_TOKEN: z.string().optional().default(''),
  WHATSAPP_PHONE_NUMBER_ID: z.string().optional().default(''),
  WHATSAPP_API_BASE_URL: z.string().optional().default('https://graph.facebook.com'),
  ANCHOR_SINK_DIR: z.string().optional().default(''),
  ANCHOR_WEBHOOK_URL: z.string().optional().default(''),
  SENTRY_DSN: z.string().optional().default(''),
  SENTRY_ENVIRONMENT: z.string().optional().default(''),
  SENTRY_RELEASE: z.string().optional().default(''),
  DISABLE_HMR: boolEnvSchema,
  RUN_MIGRATIONS_ON_BOOT: boolEnvSchema,
});

export interface AppConfig {
  readonly NODE_ENV: 'development' | 'test' | 'production';
  readonly PORT: number;
  readonly AISTUDIO_PREVIEW: boolean;
  readonly DATABASE_URL: string;
  readonly DATABASE_PLATFORM_URL: string;
  readonly DATABASE_READ_URL: string;
  readonly PG_POOL_MAX: number;
  readonly PGLITE_DATA_DIR: string;
  readonly JWT_ACCESS_SECRET: string;
  readonly JWT_REFRESH_SECRET: string;
  readonly QR_HMAC_SECRET: string;
  readonly PAYMENTS_WEBHOOK_SECRET: string;
  readonly BANK_NODAL_WEBHOOK_SECRET: string;
  readonly APP_ENCRYPTION_KEY: string;
  readonly PAYMENTS_PROVIDER: 'razorpay' | 'local_test';
  readonly RAZORPAY_KEY_ID: string;
  readonly RAZORPAY_KEY_SECRET: string;
  readonly RAZORPAY_API_BASE_URL: string;
  readonly BANK_VERIFICATION_PROVIDER: 'razorpayx' | 'manual_only';
  readonly RAZORPAYX_KEY_ID: string;
  readonly RAZORPAYX_KEY_SECRET: string;
  readonly RAZORPAYX_ACCOUNT_NUMBER: string;
  readonly RAZORPAYX_API_BASE_URL: string;
  readonly TRUST_PROXY: string;
  readonly OTP_DEV_ECHO: boolean;
  readonly DEMO_MODE: boolean;
  readonly AUTH_CACHE_TTL_MS: number;
  readonly RLS_PLATFORM_MODE: 'bypassrls' | 'owner';
  readonly LLM_PROVIDER: 'none' | 'gemini';
  readonly LLM_MODEL_VISION: string;
  readonly GEMINI_API_KEY: string;
  readonly SMS_PROVIDER: 'console' | 'noop' | 'msg91';
  readonly MSG91_AUTH_KEY: string;
  readonly MSG91_SENDER_ID: string;
  readonly MSG91_OTP_TEMPLATE_ID: string;
  readonly MSG91_LOT_SOLD_TEMPLATE_ID: string;
  readonly MSG91_PAYOUT_READY_TEMPLATE_ID: string;
  readonly MSG91_BASE_URL: string;
  readonly SMS_DAILY_CAP: number;
  readonly WHATSAPP_PROVIDER: 'console' | 'noop' | 'meta';
  readonly WHATSAPP_ACCESS_TOKEN: string;
  readonly WHATSAPP_PHONE_NUMBER_ID: string;
  readonly WHATSAPP_API_BASE_URL: string;
  readonly ANCHOR_SINK_DIR: string;
  readonly ANCHOR_WEBHOOK_URL: string;
  readonly SENTRY_DSN: string;
  readonly SENTRY_ENVIRONMENT: string;
  readonly SENTRY_RELEASE: string;
  readonly DISABLE_HMR: boolean;
  readonly RUN_MIGRATIONS_ON_BOOT: boolean;
}

const WEAK_SECRET_RE = /replace|dev-|secret-0|placeholder|changeme/i;

function assertDistinctNonEmptySecrets(
  entries: ReadonlyArray<{ name: string; value: string }>
): void {
  for (let i = 0; i < entries.length; i += 1) {
    const a = entries[i]!;
    if (!a.value) continue;
    for (let j = i + 1; j < entries.length; j += 1) {
      const b = entries[j]!;
      if (!b.value) continue;
      if (a.value === b.value) {
        throw new Error(
          `FATAL [config]: ${a.name} and ${b.name} must be distinct secrets (secret reuse across purposes is forbidden).`
        );
      }
    }
  }
}

export function parseEnvConfig(rawEnv: Record<string, string | undefined>): AppConfig {
  const parsed = RawEnvSchema.parse(rawEnv);
  const dbUrl = (parsed.DATABASE_URL || parsed.PG_CONNECTION_STRING).trim();
  const rawPlatformUrl = parsed.DATABASE_PLATFORM_URL.trim();
  const dbPlatformUrl = (rawPlatformUrl || dbUrl).trim();
  const dbReadUrl = parsed.DATABASE_READ_URL.trim();
  const rawAccess = (parsed.JWT_ACCESS_SECRET || parsed.JWT_HS256_SECRET).trim();
  const rawRefresh = parsed.JWT_REFRESH_SECRET.trim();
  const rawQr = parsed.QR_HMAC_SECRET.trim();
  const rawPaymentsWebhook = parsed.PAYMENTS_WEBHOOK_SECRET.trim();
  const rawBankNodalWebhook = parsed.BANK_NODAL_WEBHOOK_SECRET.trim();
  const rawEncryptionKey = parsed.APP_ENCRYPTION_KEY.trim();
  const msg91AuthKey = parsed.MSG91_AUTH_KEY.trim();
  const msg91SenderId = parsed.MSG91_SENDER_ID.trim();
  const msg91TemplateId = parsed.MSG91_OTP_TEMPLATE_ID.trim();
  const msg91LotSoldTemplateId = parsed.MSG91_LOT_SOLD_TEMPLATE_ID.trim();
  const msg91PayoutReadyTemplateId = parsed.MSG91_PAYOUT_READY_TEMPLATE_ID.trim();
  const razorpayKeyId = parsed.RAZORPAY_KEY_ID.trim();
  const razorpayKeySecret = parsed.RAZORPAY_KEY_SECRET.trim();
  const razorpayxKeyId = parsed.RAZORPAYX_KEY_ID.trim();
  const razorpayxKeySecret = parsed.RAZORPAYX_KEY_SECRET.trim();
  const razorpayxAccountNumber = parsed.RAZORPAYX_ACCOUNT_NUMBER.trim();

  // Fail closed in any environment if explicitly configured purpose secrets collide.
  assertDistinctNonEmptySecrets([
    { name: 'JWT_ACCESS_SECRET', value: rawAccess },
    { name: 'QR_HMAC_SECRET', value: rawQr },
    { name: 'PAYMENTS_WEBHOOK_SECRET', value: rawPaymentsWebhook },
    { name: 'BANK_NODAL_WEBHOOK_SECRET', value: rawBankNodalWebhook },
    { name: 'APP_ENCRYPTION_KEY', value: rawEncryptionKey },
  ]);

  if (parsed.NODE_ENV === 'production') {
    if (parsed.AISTUDIO_PREVIEW) {
      throw new Error(
        'FATAL [config]: AISTUDIO_PREVIEW=true is strictly forbidden when NODE_ENV=production.'
      );
    }
    if (parsed.OTP_DEV_ECHO) {
      throw new Error(
        'FATAL [config]: OTP_DEV_ECHO=true is strictly forbidden when NODE_ENV=production.'
      );
    }
    if (Buffer.byteLength(rawAccess, 'utf8') < 32) {
      throw new Error(
        'FATAL [config]: JWT_ACCESS_SECRET must be at least 32 bytes when NODE_ENV=production.'
      );
    }
    if (!dbUrl) {
      throw new Error(
        'FATAL [config]: DATABASE_URL is required when NODE_ENV=production (PGlite in-memory is forbidden in production).'
      );
    }
    if (!rawPlatformUrl) {
      throw new Error(
        'FATAL [config]: DATABASE_PLATFORM_URL is required when NODE_ENV=production.'
      );
    }
    if (parsed.DEMO_MODE) {
      throw new Error(
        'FATAL [config]: DEMO_MODE=true is strictly forbidden when NODE_ENV=production.'
      );
    }
    if (parsed.SMS_PROVIDER === 'console' || parsed.SMS_PROVIDER === 'noop') {
      throw new Error(
        `FATAL [config]: SMS_PROVIDER=${parsed.SMS_PROVIDER} is forbidden when NODE_ENV=production.`
      );
    }
    if (
      parsed.SMS_PROVIDER === 'msg91' &&
      (!msg91AuthKey || !msg91SenderId || !msg91TemplateId)
    ) {
      throw new Error(
        'FATAL [config]: MSG91_AUTH_KEY, MSG91_SENDER_ID, and MSG91_OTP_TEMPLATE_ID are required when NODE_ENV=production and SMS_PROVIDER=msg91.'
      );
    }
    if (
      parsed.SMS_PROVIDER === 'msg91' &&
      (!msg91LotSoldTemplateId || !msg91PayoutReadyTemplateId)
    ) {
      throw new Error(
        'FATAL [config]: MSG91_LOT_SOLD_TEMPLATE_ID and MSG91_PAYOUT_READY_TEMPLATE_ID are required when NODE_ENV=production and SMS_PROVIDER=msg91.'
      );
    }
    if (
      parsed.WHATSAPP_PROVIDER === 'meta' &&
      (!parsed.WHATSAPP_ACCESS_TOKEN.trim() || !parsed.WHATSAPP_PHONE_NUMBER_ID.trim())
    ) {
      throw new Error(
        'FATAL [config]: WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID are required when NODE_ENV=production and WHATSAPP_PROVIDER=meta.'
      );
    }
    if (Buffer.byteLength(rawQr, 'utf8') < 32) {
      throw new Error(
        'FATAL [config]: QR_HMAC_SECRET must be at least 32 bytes when NODE_ENV=production.'
      );
    }
    if (Buffer.byteLength(rawPaymentsWebhook, 'utf8') < 32) {
      throw new Error(
        'FATAL [config]: PAYMENTS_WEBHOOK_SECRET must be at least 32 bytes when NODE_ENV=production.'
      );
    }
    if (Buffer.byteLength(rawBankNodalWebhook, 'utf8') < 32) {
      throw new Error(
        'FATAL [config]: BANK_NODAL_WEBHOOK_SECRET must be at least 32 bytes when NODE_ENV=production.'
      );
    }
    if (Buffer.byteLength(rawEncryptionKey, 'utf8') < 32) {
      throw new Error(
        'FATAL [config]: APP_ENCRYPTION_KEY must be at least 32 bytes when NODE_ENV=production.'
      );
    }
    if (parsed.PAYMENTS_PROVIDER === 'local_test') {
      throw new Error(
        'FATAL [config]: PAYMENTS_PROVIDER=local_test is strictly forbidden when NODE_ENV=production (configure razorpay).'
      );
    }
    if (parsed.PAYMENTS_PROVIDER === 'razorpay' && (!razorpayKeyId || !razorpayKeySecret)) {
      throw new Error(
        'FATAL [config]: RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET are required when NODE_ENV=production and PAYMENTS_PROVIDER=razorpay.'
      );
    }
    if (
      parsed.BANK_VERIFICATION_PROVIDER === 'razorpayx' &&
      (!razorpayxKeyId || !razorpayxKeySecret || !razorpayxAccountNumber)
    ) {
      throw new Error(
        'FATAL [config]: RAZORPAYX_KEY_ID, RAZORPAYX_KEY_SECRET, and RAZORPAYX_ACCOUNT_NUMBER are required when NODE_ENV=production and BANK_VERIFICATION_PROVIDER=razorpayx.'
      );
    }
    if (
      WEAK_SECRET_RE.test(rawAccess) ||
      WEAK_SECRET_RE.test(rawQr) ||
      WEAK_SECRET_RE.test(rawPaymentsWebhook) ||
      WEAK_SECRET_RE.test(rawBankNodalWebhook) ||
      WEAK_SECRET_RE.test(rawEncryptionKey) ||
      (rawRefresh && WEAK_SECRET_RE.test(rawRefresh))
    ) {
      throw new Error(
        'FATAL [config]: Placeholder or development secrets are forbidden when NODE_ENV=production.'
      );
    }
  }

  const ensureSecret = (val: string): string =>
    Buffer.byteLength(val.trim(), 'utf8') >= 32
      ? val.trim()
      : crypto.randomBytes(32).toString('hex');

  let port = parsed.PORT;
  if (parsed.AISTUDIO_PREVIEW && parsed.NODE_ENV !== 'production' && parsed.PORT === 8080) {
    port = 3000;
  }

  return {
    NODE_ENV: parsed.NODE_ENV,
    PORT: port,
    AISTUDIO_PREVIEW: parsed.NODE_ENV === 'production' ? false : parsed.AISTUDIO_PREVIEW,
    DATABASE_URL: dbUrl,
    DATABASE_PLATFORM_URL: dbPlatformUrl,
    DATABASE_READ_URL: dbReadUrl,
    PG_POOL_MAX: parsed.PG_POOL_MAX,
    PGLITE_DATA_DIR: parsed.PGLITE_DATA_DIR,
    JWT_ACCESS_SECRET: parsed.NODE_ENV === 'production' ? rawAccess : ensureSecret(rawAccess),
    JWT_REFRESH_SECRET:
      parsed.NODE_ENV === 'production'
        ? rawRefresh || rawAccess
        : ensureSecret(rawRefresh),
    QR_HMAC_SECRET: parsed.NODE_ENV === 'production' ? rawQr : ensureSecret(rawQr),
    PAYMENTS_WEBHOOK_SECRET:
      parsed.NODE_ENV === 'production'
        ? rawPaymentsWebhook
        : ensureSecret(rawPaymentsWebhook),
    BANK_NODAL_WEBHOOK_SECRET:
      parsed.NODE_ENV === 'production'
        ? rawBankNodalWebhook
        : ensureSecret(rawBankNodalWebhook),
    APP_ENCRYPTION_KEY:
      parsed.NODE_ENV === 'production'
        ? rawEncryptionKey
        : ensureSecret(rawEncryptionKey),
    PAYMENTS_PROVIDER: parsed.PAYMENTS_PROVIDER,
    RAZORPAY_KEY_ID: razorpayKeyId,
    RAZORPAY_KEY_SECRET: razorpayKeySecret,
    RAZORPAY_API_BASE_URL: parsed.RAZORPAY_API_BASE_URL.trim() || 'https://api.razorpay.com',
    BANK_VERIFICATION_PROVIDER: parsed.BANK_VERIFICATION_PROVIDER,
    RAZORPAYX_KEY_ID: razorpayxKeyId,
    RAZORPAYX_KEY_SECRET: razorpayxKeySecret,
    RAZORPAYX_ACCOUNT_NUMBER: razorpayxAccountNumber,
    RAZORPAYX_API_BASE_URL: parsed.RAZORPAYX_API_BASE_URL.trim() || 'https://api.razorpay.com',
    TRUST_PROXY: parsed.TRUST_PROXY,
    OTP_DEV_ECHO: parsed.NODE_ENV === 'production' ? false : parsed.OTP_DEV_ECHO,
    DEMO_MODE: parsed.NODE_ENV === 'production' ? false : parsed.DEMO_MODE,
    AUTH_CACHE_TTL_MS: parsed.AUTH_CACHE_TTL_MS,
    RLS_PLATFORM_MODE: parsed.RLS_PLATFORM_MODE,
    LLM_PROVIDER: parsed.LLM_PROVIDER,
    LLM_MODEL_VISION: parsed.LLM_MODEL_VISION,
    GEMINI_API_KEY: parsed.GEMINI_API_KEY,
    SMS_PROVIDER: parsed.SMS_PROVIDER,
    MSG91_AUTH_KEY: msg91AuthKey,
    MSG91_SENDER_ID: msg91SenderId || 'HRBROS',
    MSG91_OTP_TEMPLATE_ID: msg91TemplateId || '1207168000000000001',
    MSG91_LOT_SOLD_TEMPLATE_ID: msg91LotSoldTemplateId || '1207168000000000002',
    MSG91_PAYOUT_READY_TEMPLATE_ID: msg91PayoutReadyTemplateId || '1207168000000000003',
    MSG91_BASE_URL: parsed.MSG91_BASE_URL.trim() || 'https://control.msg91.com',
    SMS_DAILY_CAP: parsed.SMS_DAILY_CAP,
    WHATSAPP_PROVIDER: parsed.WHATSAPP_PROVIDER,
    WHATSAPP_ACCESS_TOKEN: parsed.WHATSAPP_ACCESS_TOKEN.trim(),
    WHATSAPP_PHONE_NUMBER_ID: parsed.WHATSAPP_PHONE_NUMBER_ID.trim(),
    WHATSAPP_API_BASE_URL:
      parsed.WHATSAPP_API_BASE_URL.trim() || 'https://graph.facebook.com',
    ANCHOR_SINK_DIR: parsed.ANCHOR_SINK_DIR.trim(),
    ANCHOR_WEBHOOK_URL: parsed.ANCHOR_WEBHOOK_URL.trim(),
    SENTRY_DSN: parsed.SENTRY_DSN.trim(),
    SENTRY_ENVIRONMENT: parsed.SENTRY_ENVIRONMENT.trim(),
    SENTRY_RELEASE: parsed.SENTRY_RELEASE.trim(),
    DISABLE_HMR: parsed.DISABLE_HMR,
    RUN_MIGRATIONS_ON_BOOT: parsed.RUN_MIGRATIONS_ON_BOOT,
  };
}

export const config: AppConfig = parseEnvConfig(process.env);
