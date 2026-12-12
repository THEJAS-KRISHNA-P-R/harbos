import crypto from 'node:crypto';
import { withTenant, type DbPort } from '@server/ports/db.ts';
import { logger } from '@server/platform/logger.ts';
import {
  fetchRealtimeEventsAfterIdInTx,
  insertRealtimeEventInTx,
  REALTIME_PG_NOTIFY_CHANNEL,
} from './repo.ts';

export type HarbourRealtimeEventType =
  | 'CONNECTED'
  | 'LOT_WEIGHED'
  | 'LOT_INSPECTED'
  | 'LOT_ALLOCATED'
  | 'AUCTION_BLOCK_UPDATED'
  | 'REMOTE_BID_RECEIVED'
  | 'BUYER_RECEIPT'
  | 'PAYOUT_BATCH_CREATED'
  | 'PAYOUT_RECONCILED'
  | 'REVERSAL_UPDATED'
  | 'MASTERDATA_UPDATED';

export interface HarbourRealtimeEvent {
  readonly eventId: string;
  readonly type: HarbourRealtimeEventType;
  readonly tenantId: string;
  readonly floorId?: string | undefined;
  readonly summary: string;
  readonly targetId?: string | undefined;
  readonly actorName?: string | undefined;
  readonly emittedAt: string;
}

type TenantSubscriber = (event: HarbourRealtimeEvent) => void;

const tenantSubscribers = new Map<string, Set<TenantSubscriber>>();
const recentDispatchedEventIds = new Set<string>();
const MAX_RECENT_DEDUP_IDS = 500;
const bridgedDbs = new WeakSet<DbPort>();

function recordDispatchedId(eventId: string): boolean {
  if (recentDispatchedEventIds.has(eventId)) {
    return false;
  }
  recentDispatchedEventIds.add(eventId);
  if (recentDispatchedEventIds.size > MAX_RECENT_DEDUP_IDS) {
    const oldest = recentDispatchedEventIds.values().next().value;
    if (oldest) recentDispatchedEventIds.delete(oldest);
  }
  return true;
}

function fanOutLocalEvent(event: HarbourRealtimeEvent): void {
  const listeners = tenantSubscribers.get(event.tenantId);
  if (!listeners || listeners.size === 0) return;
  for (const listener of listeners) {
    try {
      listener(event);
    } catch (err) {
      void err;
    }
  }
}

export function dispatchExternalPgNotifyPayload(rawPayload: string): boolean {
  try {
    const parsed = JSON.parse(rawPayload) as Partial<HarbourRealtimeEvent>;
    if (!parsed.eventId || !parsed.tenantId || !parsed.type || !parsed.summary || !parsed.emittedAt) {
      return false;
    }
    if (!recordDispatchedId(parsed.eventId)) {
      return false;
    }
    fanOutLocalEvent(parsed as HarbourRealtimeEvent);
    return true;
  } catch (err) {
    void err;
    return false;
  }
}

export function ensurePgRealtimeBridge(db: DbPort): void {
  if (db.isPglite || !db.subscribeChannel || bridgedDbs.has(db)) {
    return;
  }
  bridgedDbs.add(db);
  void db
    .subscribeChannel(REALTIME_PG_NOTIFY_CHANNEL, (payload) => {
      dispatchExternalPgNotifyPayload(payload);
    })
    .catch((err: unknown) => {
      bridgedDbs.delete(db);
      logger.warn('Failed to attach PostgreSQL LISTEN realtime bridge; falling back to local fanout', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
}

export function subscribeTenantRealtimeEvents(
  tenantId: string,
  subscriber: TenantSubscriber
): () => void {
  let set = tenantSubscribers.get(tenantId);
  if (!set) {
    set = new Set<TenantSubscriber>();
    tenantSubscribers.set(tenantId, set);
  }
  set.add(subscriber);

  return () => {
    const current = tenantSubscribers.get(tenantId);
    if (!current) return;
    current.delete(subscriber);
    if (current.size === 0) {
      tenantSubscribers.delete(tenantId);
    }
  };
}

export function publishHarbourRealtimeEvent(input: {
  readonly db?: DbPort | undefined;
  readonly tenantId: string;
  readonly floorId?: string | undefined;
  readonly type: Exclude<HarbourRealtimeEventType, 'CONNECTED'>;
  readonly summary: string;
  readonly targetId?: string | undefined;
  readonly actorName?: string | undefined;
}): HarbourRealtimeEvent {
  const event: HarbourRealtimeEvent = {
    eventId: `EVT-${crypto.randomUUID().slice(0, 12)}`,
    type: input.type,
    tenantId: input.tenantId,
    floorId: input.floorId,
    summary: input.summary,
    targetId: input.targetId,
    actorName: input.actorName,
    emittedAt: new Date().toISOString(),
  };

  recordDispatchedId(event.eventId);
  fanOutLocalEvent(event);

  if (input.db) {
    const dbRef = input.db;
    void withTenant(dbRef, event.tenantId, (tx) => insertRealtimeEventInTx(tx, event)).catch(
      (err: unknown) => {
        logger.warn('Failed to persist realtime event for SSE replay/pg_notify', {
          eventId: event.eventId,
          tenantId: event.tenantId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    );
  }

  return event;
}

export async function publishDurableHarbourRealtimeEvent(input: {
  readonly db: DbPort;
  readonly tenantId: string;
  readonly floorId?: string | undefined;
  readonly type: Exclude<HarbourRealtimeEventType, 'CONNECTED'>;
  readonly summary: string;
  readonly targetId?: string | undefined;
  readonly actorName?: string | undefined;
}): Promise<HarbourRealtimeEvent> {
  const event: HarbourRealtimeEvent = {
    eventId: `EVT-${crypto.randomUUID().slice(0, 12)}`,
    type: input.type,
    tenantId: input.tenantId,
    floorId: input.floorId,
    summary: input.summary,
    targetId: input.targetId,
    actorName: input.actorName,
    emittedAt: new Date().toISOString(),
  };

  await withTenant(input.db, event.tenantId, (tx) => insertRealtimeEventInTx(tx, event));
  recordDispatchedId(event.eventId);
  fanOutLocalEvent(event);
  return event;
}

export async function replayTenantRealtimeEventsSince(
  db: DbPort,
  tenantId: string,
  lastEventId: string,
  limit = 100,
  floorId?: string | undefined
): Promise<ReadonlyArray<HarbourRealtimeEvent>> {
  const trimmed = lastEventId.trim();
  if (!trimmed) return [];
  return withTenant(
    db,
    tenantId,
    (tx) => fetchRealtimeEventsAfterIdInTx(tx, tenantId, trimmed, limit, floorId),
    { readOnly: true }
  );
}

export function formatSseFrame(event: HarbourRealtimeEvent): string {
  return `id: ${event.eventId}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function getRealtimeHubStats(): { tenants: number; subscribers: number } {
  let subscribers = 0;
  for (const set of tenantSubscribers.values()) {
    subscribers += set.size;
  }
  return { tenants: tenantSubscribers.size, subscribers };
}

export function getRealtimeTenantClientCounts(): ReadonlyArray<{
  tenantId: string;
  count: number;
}> {
  const counts: Array<{ tenantId: string; count: number }> = [];
  for (const [tenantId, set] of tenantSubscribers.entries()) {
    if (set.size > 0) {
      counts.push({ tenantId, count: set.size });
    }
  }
  return counts;
}
