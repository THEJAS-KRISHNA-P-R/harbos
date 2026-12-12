import crypto from 'node:crypto';
import { auditInTx, withPlatform, type DbPort } from '@server/ports/db.ts';
import { config } from '@server/config.ts';
import { AppError } from '@server/platform/errors.ts';
import type { AuthSessionClaims } from '@server/platform/auth.ts';
import { logger } from '@server/platform/logger.ts';
import {
  getOutboxDeadLetterMetric,
  incrementOutboxDeadLetterMetric,
} from '@server/platform/observability.ts';
import {
  KNOWN_SMS_TEMPLATE_CODES,
  type KnownSmsTemplateCode,
  type SmsPort,
  type SmsTemplateCode,
} from '@server/ports/sms.ts';
import type { WhatsAppMessageKind, WhatsAppPort } from '@server/ports/whatsapp.ts';
import {
  claimPendingOutboxEventsInTx,
  countRecentDispatchedSmsInTx,
  countTenantOutboxStatuses,
  deleteNotificationTemplateInTx,
  fetchOutboxPrometheusMetrics,
  listNotificationTemplatesInTx,
  listTenantOutboxEvents,
  markOutboxEventDispatchedInTx,
  markOutboxEventRetryOrDeadLetterInTx,
  requeueTenantOutboxEventInTx,
  resolveActiveNotificationTemplateInTx,
  resolveRecipientPhoneAndLocaleInTx,
  upsertNotificationTemplateInTx,
  type NotificationTemplateRow,
} from './repo.ts';

export function getOutboxDeadLetterTotal(): number {
  return getOutboxDeadLetterMetric();
}

function isKnownBuiltInTemplateCode(code: string): code is KnownSmsTemplateCode {
  return (KNOWN_SMS_TEMPLATE_CODES as ReadonlyArray<string>).includes(code);
}

function resolveDefaultDltTemplateId(code: KnownSmsTemplateCode): string {
  if (code === 'OTP_LOGIN') return config.MSG91_OTP_TEMPLATE_ID;
  if (code === 'LOT_SOLD') return config.MSG91_LOT_SOLD_TEMPLATE_ID;
  return config.MSG91_PAYOUT_READY_TEMPLATE_ID;
}

export function renderSmsTemplate(
  templateCode: SmsTemplateCode,
  locale: 'ml' | 'en',
  payload: Record<string, unknown>,
  registeredTemplate?: {
    bodyTemplate: string;
    variables: ReadonlyArray<string>;
  }
): { messageText: string; variables: Record<string, string> } {
  if (templateCode === 'OTP_LOGIN') {
    const otp = String(payload.otpCode ?? '******');
    const messageText = registeredTemplate
      ? registeredTemplate.bodyTemplate.replace(/\{\{\s*otpCode\s*\}\}/g, otp)
      : locale === 'ml'
        ? `HarbourOS ലോഗിൻ OTP: ${otp}. 5 മിനിറ്റിനുള്ളിൽ ഉപയോഗിക്കുക.` // NEEDS-NATIVE-REVIEW
        : `HarbourOS Login OTP: ${otp}. Valid for 5 minutes. Do not share.`;
    return {
      messageText,
      variables: { VAR1: otp },
    };
  }

  if (templateCode === 'LOT_SOLD') {
    const lotCode = String(payload.lotCode ?? 'LOT');
    const boxes = String(payload.boxes ?? '1');
    const netPaise = BigInt(String(payload.fishermanNetPaise ?? '0'));
    const netRupees = (Number(netPaise) / 100).toFixed(2);
    const messageText = registeredTemplate
      ? registeredTemplate.bodyTemplate
          .replace(/\{\{\s*lotCode\s*\}\}/g, lotCode)
          .replace(/\{\{\s*boxes\s*\}\}/g, boxes)
          .replace(/\{\{\s*netRupees\s*\}\}/g, netRupees)
      : locale === 'ml'
        ? `HarbourOS: ലോട്ട് ${lotCode} (${boxes} ബോക്സ്) ലേലം ചെയ്തു. തുക: ₹${netRupees} (95% വിഹിതം).` // NEEDS-NATIVE-REVIEW
        : `HarbourOS: Lot ${lotCode} (${boxes} boxes) sold. Fisherman net (95%): INR ${netRupees}.`;
    return {
      messageText,
      variables: { VAR1: lotCode, VAR2: boxes, VAR3: netRupees },
    };
  }

  if (templateCode === 'PAYOUT_READY') {
    const batchCode = String(payload.batchCode ?? 'BATCH');
    const bankUtr = String(payload.bankUtr ?? 'UTR');
    const amtPaise = BigInt(String(payload.amountPaise ?? '0'));
    const amtRupees = (Number(amtPaise) / 100).toFixed(2);
    const messageText = registeredTemplate
      ? registeredTemplate.bodyTemplate
          .replace(/\{\{\s*batchCode\s*\}\}/g, batchCode)
          .replace(/\{\{\s*amountRupees\s*\}\}/g, amtRupees)
          .replace(/\{\{\s*bankUtr\s*\}\}/g, bankUtr)
      : locale === 'ml'
        ? `HarbourOS: ബാച്ച് ${batchCode} തീർപ്പാക്കി. തുക ₹${amtRupees} ബാങ്ക് UTR: ${bankUtr}.` // NEEDS-NATIVE-REVIEW
        : `HarbourOS: Payout ${batchCode} settled. INR ${amtRupees} credited via UTR ${bankUtr}.`;
    return {
      messageText,
      variables: { VAR1: batchCode, VAR2: amtRupees, VAR3: bankUtr },
    };
  }

  // Custom DLT-registered template
  const bodyTemplate = registeredTemplate?.bodyTemplate ?? '';
  const variables: Record<string, string> = {};
  const varNames = registeredTemplate?.variables ?? Object.keys(payload);
  varNames.forEach((varName, idx) => {
    const val = String(payload[varName] ?? '');
    variables[`VAR${idx + 1}`] = val;
    variables[varName] = val;
  });
  const messageText = bodyTemplate.replace(
    /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g,
    (_m, key: string) => String(payload[key] ?? '')
  );
  return { messageText, variables };
}

function parseVariablesList(variablesJson: string): string[] {
  try {
    const parsed = JSON.parse(variablesJson) as unknown;
    return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
  } catch {
    return [];
  }
}

export async function listNotificationTemplates(db: DbPort, tenantId: string) {
  const rows = await listNotificationTemplatesInTx(db, tenantId);
  return {
    tenantId,
    requiredProdTemplateEnvKeys: [
      'MSG91_OTP_TEMPLATE_ID',
      'MSG91_LOT_SOLD_TEMPLATE_ID',
      'MSG91_PAYOUT_READY_TEMPLATE_ID',
    ],
    templates: rows.map((r) => ({
      ...r,
      variables: parseVariablesList(r.variables_json),
    })),
  };
}

export async function upsertNotificationTemplate(
  db: DbPort,
  claims: AuthSessionClaims,
  input: {
    templateCode: string;
    channel: 'SMS' | 'WHATSAPP';
    locale: 'en' | 'ml';
    dltTemplateId: string;
    senderId: string;
    bodyTemplate: string;
    variables: ReadonlyArray<string>;
    isUnicode?: boolean | undefined;
    isActive?: boolean | undefined;
  }
): Promise<NotificationTemplateRow & { variables: string[] }> {
  const nowIso = new Date().toISOString();
  const templateId = `NTPL-${crypto.randomUUID().slice(0, 12).toUpperCase()}`;
  const isUnicode = input.isUnicode ?? input.locale === 'ml';

  const row = await db.transaction(async (tx) => {
    const saved = await upsertNotificationTemplateInTx(tx, {
      templateId,
      tenantId: claims.tenantId,
      templateCode: input.templateCode,
      channel: input.channel,
      locale: input.locale,
      dltTemplateId: input.dltTemplateId,
      senderId: input.senderId,
      bodyTemplate: input.bodyTemplate,
      variablesJson: JSON.stringify(input.variables),
      isUnicode,
      isActive: input.isActive ?? true,
      nowIso,
    });
    await auditInTx(tx, {
      tenantId: claims.tenantId,
      actorUserId: claims.sub,
      actorRole: claims.role,
      actionCode: 'NOTIFICATION_TEMPLATE_UPSERTED',
      targetType: 'NOTIFICATION_TEMPLATE',
      targetId: saved.template_id,
      details: {
        templateCode: saved.template_code,
        channel: saved.channel,
        locale: saved.locale,
        dltTemplateId: saved.dlt_template_id,
        senderId: saved.sender_id,
        isUnicode: saved.is_unicode,
        isActive: saved.is_active,
      },
    });
    return saved;
  });

  return {
    ...row,
    variables: parseVariablesList(row.variables_json),
  };
}

export async function deleteNotificationTemplate(
  db: DbPort,
  claims: AuthSessionClaims,
  templateId: string
) {
  return db.transaction(async (tx) => {
    const deleted = await deleteNotificationTemplateInTx(
      tx,
      claims.tenantId,
      templateId
    );
    if (!deleted) {
      throw new AppError(
        'NOT_FOUND',
        `Notification template ${templateId} not found`,
        404
      );
    }
    await auditInTx(tx, {
      tenantId: claims.tenantId,
      actorUserId: claims.sub,
      actorRole: claims.role,
      actionCode: 'NOTIFICATION_TEMPLATE_DELETED',
      targetType: 'NOTIFICATION_TEMPLATE',
      targetId: templateId,
      details: {
        templateCode: deleted.template_code,
        channel: deleted.channel,
        locale: deleted.locale,
      },
    });
    return { deleted: true, templateId };
  });
}

/**
 * Runs a single outbox poll-and-dispatch batch (`FOR UPDATE SKIP LOCKED`).
 * Enforces:
 *  - DLT template registry lookup (`core.notification_templates`)
 *  - Unknown template codes go straight to `DEAD_LETTER` (NEVER sent via OTP template)
 *  - Per-phone cap (5/hour, 10/day) & global daily cap
 *  - Exponential backoff & max 5 attempts -> `DEAD_LETTER`
 */
export async function processOutboxBatchOnce(
  platformDb: DbPort,
  smsPort: SmsPort,
  options?: {
    whatsappPort?: WhatsAppPort | undefined;
    tenantId?: string | undefined;
    batchLimit?: number;
    maxPhonePerHour?: number;
    maxPhonePerDay?: number;
    maxGlobalPerDay?: number;
  }
): Promise<{
  claimed: number;
  dispatched: number;
  retried: number;
  deadLettered: number;
}> {
  const batchLimit = options?.batchLimit ?? 50;
  const maxPhonePerHour = options?.maxPhonePerHour ?? 5;
  const maxPhonePerDay = options?.maxPhonePerDay ?? 10;
  const maxGlobalPerDay = options?.maxGlobalPerDay ?? config.SMS_DAILY_CAP;

  let claimed = 0;
  let dispatched = 0;
  let retried = 0;
  let deadLettered = 0;

  await withPlatform(platformDb, async (tx) => {
    const events = await claimPendingOutboxEventsInTx(tx, batchLimit, options?.tenantId);
    claimed = events.length;

    for (const ev of events) {
      let parsedPayload: Record<string, unknown> = {};
      try {
        parsedPayload = JSON.parse(ev.payload_json) as Record<string, unknown>;
      } catch {
        parsedPayload = {};
      }

      const { phoneE164, locale } = await resolveRecipientPhoneAndLocaleInTx(
        tx,
        ev.tenant_id,
        ev.recipient
      );

      const isWhatsAppChannel =
        ev.channel.toUpperCase() === 'WHATSAPP' ||
        ev.channel.toUpperCase() === 'WHATSAPP_RECEIPT';
      const channelKey: 'SMS' | 'WHATSAPP' = isWhatsAppChannel ? 'WHATSAPP' : 'SMS';

      const dbTemplate = await resolveActiveNotificationTemplateInTx(tx, {
        tenantId: ev.tenant_id,
        templateCode: ev.template_code,
        channel: channelKey,
        locale,
      });

      const knownBuiltIn = isKnownBuiltInTemplateCode(ev.template_code);

      if (!dbTemplate && !knownBuiltIn) {
        // Phase 4: Unknown template codes go immediately to DEAD_LETTER and are never sent via OTP template.
        const errMsg = `UNKNOWN_TEMPLATE_CODE: Template "${ev.template_code}" (${channelKey}/${locale}) is not registered in notification_templates`;
        await markOutboxEventRetryOrDeadLetterInTx(tx, {
          eventId: ev.event_id,
          attempts: 5,
          nextAttemptAtIso: new Date().toISOString(),
          lastError: errMsg,
          deadLetter: true,
        });
        deadLettered += 1;
        incrementOutboxDeadLetterMetric(1);
        logger.error('Outbox event rejected due to unknown notification template code', {
          eventId: ev.event_id,
          tenantId: ev.tenant_id,
          templateCode: ev.template_code,
          channel: channelKey,
        });
        continue;
      }

      const counts = await countRecentDispatchedSmsInTx(
        tx,
        phoneE164,
        ev.recipient
      );

      if (
        counts.phonePastHour >= maxPhonePerHour ||
        counts.phonePastDay >= maxPhonePerDay ||
        counts.globalPastDay >= maxGlobalPerDay
      ) {
        const capReason =
          counts.globalPastDay >= maxGlobalPerDay
            ? `SMS_DAILY_CAP exceeded (${maxGlobalPerDay}/day)`
            : counts.phonePastDay >= maxPhonePerDay
              ? `Per-phone daily cap exceeded (${maxPhonePerDay}/day)`
              : `Per-phone hourly cap exceeded (${maxPhonePerHour}/hour)`;
        const nextAttempts = ev.attempts + 1;
        const isDead = nextAttempts >= 5;
        const backoffMs =
          10_000 * Math.pow(2, nextAttempts) + crypto.randomInt(100, 1_000);
        const nextAttemptAtIso = new Date(Date.now() + backoffMs).toISOString();

        await markOutboxEventRetryOrDeadLetterInTx(tx, {
          eventId: ev.event_id,
          attempts: nextAttempts,
          nextAttemptAtIso,
          lastError: capReason,
          deadLetter: isDead,
        });
        if (isDead) {
          deadLettered += 1;
          incrementOutboxDeadLetterMetric(1);
        } else {
          retried += 1;
        }
        continue;
      }

      const dltTemplateId = dbTemplate
        ? dbTemplate.dlt_template_id
        : resolveDefaultDltTemplateId(ev.template_code as KnownSmsTemplateCode);
      const senderId = dbTemplate?.sender_id ?? config.MSG91_SENDER_ID;
      const isUnicode = dbTemplate
        ? Boolean(dbTemplate.is_unicode || dbTemplate.locale === 'ml')
        : locale === 'ml';

      const rendered = renderSmsTemplate(
        ev.template_code,
        dbTemplate?.locale ?? locale,
        parsedPayload,
        dbTemplate
          ? {
              bodyTemplate: dbTemplate.body_template,
              variables: parseVariablesList(dbTemplate.variables_json),
            }
          : undefined
      );

      try {
        let providerMessageId: string;
        if (isWhatsAppChannel && options?.whatsappPort) {
          const kind: WhatsAppMessageKind =
            ev.template_code === 'PAYOUT_READY'
              ? 'PAYOUT_ALERT'
              : ev.template_code === 'LOT_SOLD'
                ? 'RECEIPT'
                : 'DAILY_BRIEFING';
          const waRes = await options.whatsappPort.sendMessage({
            eventId: ev.event_id,
            tenantId: ev.tenant_id,
            recipientPhoneE164: phoneE164,
            kind,
            locale,
            bodyText: rendered.messageText,
          });
          providerMessageId = waRes.providerMessageId;
        } else {
          const sendRes = await smsPort.sendSms({
            eventId: ev.event_id,
            tenantId: ev.tenant_id,
            phoneE164,
            templateCode: ev.template_code,
            locale: dbTemplate?.locale ?? locale,
            variables: rendered.variables,
            messageText: rendered.messageText,
            dltTemplateId,
            senderId,
            isUnicode,
          });
          providerMessageId = sendRes.providerMessageId;
        }

        await markOutboxEventDispatchedInTx(tx, {
          eventId: ev.event_id,
          providerMessageId,
          sentAtIso: new Date().toISOString(),
        });
        dispatched += 1;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const nextAttempts = ev.attempts + 1;
        const isDead = nextAttempts >= 5;
        const backoffMs =
          10_000 * Math.pow(2, nextAttempts) + crypto.randomInt(100, 1_000);
        const nextAttemptAtIso = new Date(Date.now() + backoffMs).toISOString();

        await markOutboxEventRetryOrDeadLetterInTx(tx, {
          eventId: ev.event_id,
          attempts: nextAttempts,
          nextAttemptAtIso,
          lastError: errMsg.slice(0, 500),
          deadLetter: isDead,
        });

        if (isDead) {
          deadLettered += 1;
          incrementOutboxDeadLetterMetric(1);
          logger.error('Outbox SMS event moved to DEAD_LETTER after 5 attempts', {
            eventId: ev.event_id,
            tenantId: ev.tenant_id,
            templateCode: ev.template_code,
            lastError: errMsg,
          });
        } else {
          retried += 1;
        }
      }
    }
  });

  return {
    claimed,
    dispatched,
    retried,
    deadLettered,
  };
}

export async function requeueTenantOutboxEvent(
  db: DbPort,
  claims: AuthSessionClaims,
  eventId: string
): Promise<{ eventId: string; previousStatus: string; status: string }> {
  return db.transaction(async (tx) => {
    const updated = await requeueTenantOutboxEventInTx(tx, claims.tenantId, eventId);
    if (!updated) {
      throw new AppError(
        'NOT_FOUND',
        `Outbox event ${eventId} not found for this harbour`,
        404
      );
    }
    if (
      updated.previous_status === 'DISPATCHED' ||
      updated.previous_status === 'DISPATCHED_CONSOLE'
    ) {
      throw new AppError(
        'CONFLICT',
        `Outbox event ${eventId} was already dispatched and cannot be requeued`,
        409
      );
    }
    await auditInTx(tx, {
      tenantId: claims.tenantId,
      actorUserId: claims.sub,
      actorRole: claims.role,
      actionCode: 'OUTBOX_EVENT_REQUEUED',
      targetType: 'OUTBOX_EVENT',
      targetId: eventId,
      details: {
        previousStatus: updated.previous_status,
        newStatus: updated.status,
      },
    });
    return {
      eventId: updated.event_id,
      previousStatus: updated.previous_status,
      status: updated.status,
    };
  });
}

const auditConsoleSmsPort: SmsPort = {
  async sendSms(params) {
    logger.info('Outbox SMS dispatched via tenant admin drain', {
      eventId: params.eventId,
      tenantId: params.tenantId,
      templateCode: params.templateCode,
      dltTemplateId: params.dltTemplateId ?? null,
      locale: params.locale,
      isUnicode: Boolean(params.isUnicode),
    });
    return {
      provider: 'console',
      providerMessageId: `CONSOLE-${params.eventId.slice(0, 12)}`,
    };
  },
};

export async function processTenantOutboxNow(
  platformDb: DbPort,
  tenantId: string,
  batchLimit: number
) {
  return processOutboxBatchOnce(platformDb, auditConsoleSmsPort, {
    tenantId,
    batchLimit,
  });
}

export async function getOutboxPrometheusMetrics(
  platformDb: DbPort,
  tenantId?: string | undefined
) {
  return withPlatform(platformDb, (tx) => fetchOutboxPrometheusMetrics(tx, tenantId), {
    readOnly: true,
  });
}

export { countTenantOutboxStatuses, listTenantOutboxEvents };
