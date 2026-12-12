import type { DbPort } from '@server/ports/db.ts';
import type { HarbourRealtimeEvent, HarbourRealtimeEventType } from './hub.ts';

export const REALTIME_PG_NOTIFY_CHANNEL = 'harbouros_events';

export async function insertRealtimeEventInTx(
  tx: DbPort,
  event: HarbourRealtimeEvent
): Promise<number> {
  const res = await tx.query<{ event_seq: string }>(
    `INSERT INTO core.realtime_events (
       event_id, tenant_id, floor_id, event_type, target_id, actor_name, summary, emitted_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (event_id) DO NOTHING
     RETURNING event_seq::text AS event_seq`,
    [
      event.eventId,
      event.tenantId,
      event.floorId ?? null,
      event.type,
      event.targetId ?? null,
      event.actorName ?? null,
      event.summary,
      event.emittedAt,
    ]
  );

  if (!tx.isPglite) {
    const payload = JSON.stringify(event);
    if (Buffer.byteLength(payload, 'utf8') <= 7500) {
      await tx.query(`SELECT pg_notify($1, $2)`, [REALTIME_PG_NOTIFY_CHANNEL, payload]);
    }
  }

  return Number(res.rows[0]?.event_seq ?? 0);
}

export async function fetchRealtimeEventsAfterIdInTx(
  tx: DbPort,
  tenantId: string,
  lastEventId: string,
  limit = 100,
  floorId?: string | undefined
): Promise<ReadonlyArray<HarbourRealtimeEvent>> {
  const anchorRes = await tx.query<{ event_seq: string }>(
    `SELECT event_seq::text AS event_seq
     FROM core.realtime_events
     WHERE tenant_id = $1 AND event_id = $2
     LIMIT 1`,
    [tenantId, lastEventId]
  );
  const afterSeq = anchorRes.rows[0]?.event_seq;
  if (!afterSeq) {
    return [];
  }

  const trimmedFloorId = floorId?.trim() || null;
  const res = await tx.query<{
    event_id: string;
    tenant_id: string;
    floor_id: string | null;
    event_type: HarbourRealtimeEventType;
    target_id: string | null;
    actor_name: string | null;
    summary: string;
    emitted_at: string;
  }>(
    `SELECT event_id, tenant_id, floor_id, event_type, target_id, actor_name, summary, emitted_at
     FROM core.realtime_events
     WHERE tenant_id = $1
       AND event_seq > $2::bigint
       AND ($4::text IS NULL OR floor_id IS NULL OR floor_id = $4)
     ORDER BY event_seq ASC
     LIMIT $3`,
    [tenantId, afterSeq, Math.max(1, Math.min(200, limit)), trimmedFloorId]
  );

  return res.rows.map((r) => ({
    eventId: r.event_id,
    type: r.event_type,
    tenantId: r.tenant_id,
    floorId: r.floor_id ?? undefined,
    summary: r.summary,
    targetId: r.target_id ?? undefined,
    actorName: r.actor_name ?? undefined,
    emittedAt: r.emitted_at,
  }));
}
