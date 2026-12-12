import type { DbPort } from '@server/ports/db.ts';

export interface OutboxPollRow {
  event_id: string;
  tenant_id: string;
  channel: string;
  recipient: string;
  template_code: string;
  payload_json: string;
  status: string;
  attempts: number;
  next_attempt_at: string;
  last_error: string | null;
  sent_at: string | null;
  provider_message_id: string | null;
  created_at: string;
}

export async function claimPendingOutboxEventsInTx(
  tx: DbPort,
  batchLimit: number,
  tenantId?: string | undefined
): Promise<ReadonlyArray<OutboxPollRow>> {
  if (tenantId) {
    const res = await tx.query<OutboxPollRow>(
      `SELECT event_id, tenant_id, channel, recipient, template_code, payload_json,
              status, attempts, next_attempt_at::text AS next_attempt_at,
              last_error, sent_at::text AS sent_at, provider_message_id, created_at::text AS created_at
       FROM sync.outbox_events
       WHERE tenant_id = $1 AND status = 'PENDING' AND next_attempt_at <= now()
       ORDER BY created_at ASC
       LIMIT $2
       FOR UPDATE SKIP LOCKED`,
      [tenantId, batchLimit]
    );
    return res.rows;
  }
  const res = await tx.query<OutboxPollRow>(
    `SELECT event_id, tenant_id, channel, recipient, template_code, payload_json,
            status, attempts, next_attempt_at::text AS next_attempt_at,
            last_error, sent_at::text AS sent_at, provider_message_id, created_at::text AS created_at
     FROM sync.outbox_events
     WHERE status = 'PENDING' AND next_attempt_at <= now()
     ORDER BY created_at ASC
     LIMIT $1
     FOR UPDATE SKIP LOCKED`,
    [batchLimit]
  );
  return res.rows;
}

export async function resolveRecipientPhoneAndLocaleInTx(
  tx: DbPort,
  tenantId: string,
  recipient: string
): Promise<{ phoneE164: string; locale: 'ml' | 'en' }> {
  if (recipient.startsWith('+')) {
    const uRes = await tx.query<{ preferred_locale: 'ml' | 'en' | null }>(
      `SELECT preferred_locale FROM core.users WHERE phone_e164 = $1 AND tenant_id = $2 LIMIT 1`,
      [recipient, tenantId]
    );
    return {
      phoneE164: recipient,
      locale: uRes.rows[0]?.preferred_locale ?? 'ml',
    };
  }

  // Recipient may be a fisherman_id or user_id
  const fRes = await tx.query<{ phone_e164: string }>(
    `SELECT phone_e164 FROM harbour.fishermen WHERE fisherman_id = $1 AND tenant_id = $2 LIMIT 1`,
    [recipient, tenantId]
  );
  const phoneE164 = fRes.rows[0]?.phone_e164 ?? '+919400000000';
  const uRes = await tx.query<{ preferred_locale: 'ml' | 'en' | null }>(
    `SELECT preferred_locale FROM core.users WHERE entity_ref_id = $1 AND tenant_id = $2 LIMIT 1`,
    [recipient, tenantId]
  );
  return {
    phoneE164,
    locale: uRes.rows[0]?.preferred_locale ?? 'ml',
  };
}

export async function countRecentDispatchedSmsInTx(
  tx: DbPort,
  phoneE164: string,
  recipientId: string
): Promise<{
  phonePastHour: number;
  phonePastDay: number;
  globalPastDay: number;
}> {
  const [hourRes, dayRes, globalRes] = await Promise.all([
    tx.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM sync.outbox_events
       WHERE (recipient = $1 OR recipient = $2)
         AND status IN ('DISPATCHED', 'DISPATCHED_CONSOLE')
         AND COALESCE(sent_at, created_at::timestamptz) >= now() - interval '1 hour'`,
      [phoneE164, recipientId]
    ),
    tx.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM sync.outbox_events
       WHERE (recipient = $1 OR recipient = $2)
         AND status IN ('DISPATCHED', 'DISPATCHED_CONSOLE')
         AND COALESCE(sent_at, created_at::timestamptz) >= now() - interval '24 hours'`,
      [phoneE164, recipientId]
    ),
    tx.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM sync.outbox_events
       WHERE status IN ('DISPATCHED', 'DISPATCHED_CONSOLE')
         AND COALESCE(sent_at, created_at::timestamptz) >= now() - interval '24 hours'`
    ),
  ]);

  return {
    phonePastHour: hourRes.rows[0]?.cnt ?? 0,
    phonePastDay: dayRes.rows[0]?.cnt ?? 0,
    globalPastDay: globalRes.rows[0]?.cnt ?? 0,
  };
}

export async function markOutboxEventDispatchedInTx(
  tx: DbPort,
  params: {
    eventId: string;
    providerMessageId: string;
    sentAtIso: string;
  }
): Promise<void> {
  await tx.query(
    `UPDATE sync.outbox_events
     SET status = 'DISPATCHED',
         sent_at = $1,
         provider_message_id = $2,
         last_error = NULL
     WHERE event_id = $3`,
    [params.sentAtIso, params.providerMessageId, params.eventId]
  );
}

export async function markOutboxEventRetryOrDeadLetterInTx(
  tx: DbPort,
  params: {
    eventId: string;
    attempts: number;
    nextAttemptAtIso: string;
    lastError: string;
    deadLetter: boolean;
  }
): Promise<void> {
  await tx.query(
    `UPDATE sync.outbox_events
     SET status = $1,
         attempts = $2,
         next_attempt_at = $3,
         last_error = $4
     WHERE event_id = $5`,
    [
      params.deadLetter ? 'DEAD_LETTER' : 'PENDING',
      params.attempts,
      params.nextAttemptAtIso,
      params.lastError,
      params.eventId,
    ]
  );
}

export async function listTenantOutboxEvents(
  db: DbPort,
  tenantId: string,
  limit: number
) {
  const res = await db.query<Record<string, unknown>>(
    `SELECT * FROM sync.outbox_events WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [tenantId, limit]
  );
  return res.rows;
}

export async function countTenantOutboxStatuses(
  db: DbPort,
  tenantId: string
): Promise<{ pending: number; dispatched: number; deadLetter: number }> {
  const res = await db.query<{ status: string; cnt: number }>(
    `SELECT status, COUNT(*)::int AS cnt
     FROM sync.outbox_events
     WHERE tenant_id = $1
     GROUP BY status`,
    [tenantId]
  );
  let pending = 0;
  let dispatched = 0;
  let deadLetter = 0;
  for (const r of res.rows) {
    if (r.status === 'PENDING') pending += r.cnt;
    else if (r.status === 'DEAD_LETTER') deadLetter += r.cnt;
    else dispatched += r.cnt;
  }
  return { pending, dispatched, deadLetter };
}

export async function requeueTenantOutboxEventInTx(
  tx: DbPort,
  tenantId: string,
  eventId: string
): Promise<{ event_id: string; previous_status: string; status: string } | null> {
  const existingRes = await tx.query<{ event_id: string; status: string }>(
    `SELECT event_id, status
     FROM sync.outbox_events
     WHERE tenant_id = $1 AND event_id = $2
     FOR UPDATE`,
    [tenantId, eventId]
  );
  const existing = existingRes.rows[0];
  if (!existing) return null;
  if (existing.status === 'DISPATCHED' || existing.status === 'DISPATCHED_CONSOLE') {
    return {
      event_id: existing.event_id,
      previous_status: existing.status,
      status: existing.status,
    };
  }

  await tx.query(
    `UPDATE sync.outbox_events
     SET status = 'PENDING',
         attempts = 0,
         next_attempt_at = now(),
         last_error = NULL
     WHERE tenant_id = $1 AND event_id = $2`,
    [tenantId, eventId]
  );

  return {
    event_id: existing.event_id,
    previous_status: existing.status,
    status: 'PENDING',
  };
}

export interface NotificationTemplateRow {
  template_id: string;
  tenant_id: string;
  template_code: string;
  channel: 'SMS' | 'WHATSAPP';
  locale: 'en' | 'ml';
  dlt_template_id: string;
  sender_id: string;
  body_template: string;
  variables_json: string;
  is_unicode: boolean;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export async function listNotificationTemplatesInTx(
  db: DbPort,
  tenantId: string
): Promise<ReadonlyArray<NotificationTemplateRow>> {
  const res = await db.query<NotificationTemplateRow>(
    `SELECT template_id, tenant_id, template_code, channel, locale,
            dlt_template_id, sender_id, body_template, variables_json,
            is_unicode, is_active, created_at::text AS created_at,
            updated_at::text AS updated_at
     FROM core.notification_templates
     WHERE tenant_id = $1
     ORDER BY template_code ASC, channel ASC, locale ASC`,
    [tenantId]
  );
  return res.rows;
}

export async function resolveActiveNotificationTemplateInTx(
  tx: DbPort,
  params: {
    tenantId: string;
    templateCode: string;
    channel: 'SMS' | 'WHATSAPP';
    locale: 'en' | 'ml';
  }
): Promise<NotificationTemplateRow | null> {
  const res = await tx.query<NotificationTemplateRow>(
    `SELECT template_id, tenant_id, template_code, channel, locale,
            dlt_template_id, sender_id, body_template, variables_json,
            is_unicode, is_active, created_at::text AS created_at,
            updated_at::text AS updated_at
     FROM core.notification_templates
     WHERE tenant_id = $1
       AND template_code = $2
       AND channel = $3
       AND is_active = true
       AND locale IN ($4, 'en')
     ORDER BY (locale = $4) DESC
     LIMIT 1`,
    [params.tenantId, params.templateCode, params.channel, params.locale]
  );
  return res.rows[0] ?? null;
}

export async function upsertNotificationTemplateInTx(
  tx: DbPort,
  params: {
    templateId: string;
    tenantId: string;
    templateCode: string;
    channel: 'SMS' | 'WHATSAPP';
    locale: 'en' | 'ml';
    dltTemplateId: string;
    senderId: string;
    bodyTemplate: string;
    variablesJson: string;
    isUnicode: boolean;
    isActive: boolean;
    nowIso: string;
  }
): Promise<NotificationTemplateRow> {
  const res = await tx.query<NotificationTemplateRow>(
    `INSERT INTO core.notification_templates (
       template_id, tenant_id, template_code, channel, locale,
       dlt_template_id, sender_id, body_template, variables_json,
       is_unicode, is_active, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12)
     ON CONFLICT (tenant_id, template_code, channel, locale) DO UPDATE
       SET dlt_template_id = EXCLUDED.dlt_template_id,
           sender_id = EXCLUDED.sender_id,
           body_template = EXCLUDED.body_template,
           variables_json = EXCLUDED.variables_json,
           is_unicode = EXCLUDED.is_unicode,
           is_active = EXCLUDED.is_active,
           updated_at = EXCLUDED.updated_at
     RETURNING template_id, tenant_id, template_code, channel, locale,
               dlt_template_id, sender_id, body_template, variables_json,
               is_unicode, is_active, created_at::text AS created_at,
               updated_at::text AS updated_at`,
    [
      params.templateId,
      params.tenantId,
      params.templateCode,
      params.channel,
      params.locale,
      params.dltTemplateId,
      params.senderId,
      params.bodyTemplate,
      params.variablesJson,
      params.isUnicode,
      params.isActive,
      params.nowIso,
    ]
  );
  return res.rows[0]!;
}

export async function deleteNotificationTemplateInTx(
  tx: DbPort,
  tenantId: string,
  templateId: string
): Promise<NotificationTemplateRow | null> {
  const res = await tx.query<NotificationTemplateRow>(
    `DELETE FROM core.notification_templates
     WHERE tenant_id = $1 AND template_id = $2
     RETURNING template_id, tenant_id, template_code, channel, locale,
               dlt_template_id, sender_id, body_template, variables_json,
               is_unicode, is_active, created_at::text AS created_at,
               updated_at::text AS updated_at`,
    [tenantId, templateId]
  );
  return res.rows[0] ?? null;
}

export async function fetchOutboxPrometheusMetrics(
  db: DbPort,
  tenantId?: string | undefined
): Promise<{
  pendingCount: number;
  pendingMaxAgeSeconds: number;
  deadLetterCount: number;
}> {
  const res = tenantId
    ? await db.query<{
        pending_count: number;
        pending_max_age_seconds: number | string | null;
        dead_letter_count: number;
      }>(
        `SELECT
           COUNT(*) FILTER (WHERE status IN ('PENDING', 'RETRY_SCHEDULED'))::int AS pending_count,
           COALESCE(
             MAX(EXTRACT(EPOCH FROM (now() - created_at::timestamptz))) FILTER (WHERE status IN ('PENDING', 'RETRY_SCHEDULED')),
             0
           ) AS pending_max_age_seconds,
           COUNT(*) FILTER (WHERE status = 'DEAD_LETTER')::int AS dead_letter_count
         FROM sync.outbox_events
         WHERE tenant_id = $1`,
        [tenantId]
      )
    : await db.query<{
        pending_count: number;
        pending_max_age_seconds: number | string | null;
        dead_letter_count: number;
      }>(
        `SELECT
           COUNT(*) FILTER (WHERE status IN ('PENDING', 'RETRY_SCHEDULED'))::int AS pending_count,
           COALESCE(
             MAX(EXTRACT(EPOCH FROM (now() - created_at::timestamptz))) FILTER (WHERE status IN ('PENDING', 'RETRY_SCHEDULED')),
             0
           ) AS pending_max_age_seconds,
           COUNT(*) FILTER (WHERE status = 'DEAD_LETTER')::int AS dead_letter_count
         FROM sync.outbox_events`
      );
  const row = res.rows[0];
  return {
    pendingCount: Number(row?.pending_count ?? 0),
    pendingMaxAgeSeconds: Math.max(0, Number(Number(row?.pending_max_age_seconds ?? 0).toFixed(2))),
    deadLetterCount: Number(row?.dead_letter_count ?? 0),
  };
}


