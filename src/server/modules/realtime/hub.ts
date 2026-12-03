import crypto from 'node:crypto';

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
  readonly summary: string;
  readonly targetId?: string | undefined;
  readonly actorName?: string | undefined;
  readonly emittedAt: string;
}

type TenantSubscriber = (event: HarbourRealtimeEvent) => void;

const tenantSubscribers = new Map<string, Set<TenantSubscriber>>();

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
  readonly tenantId: string;
  readonly type: Exclude<HarbourRealtimeEventType, 'CONNECTED'>;
  readonly summary: string;
  readonly targetId?: string | undefined;
  readonly actorName?: string | undefined;
}): HarbourRealtimeEvent {
  const event: HarbourRealtimeEvent = {
    eventId: `EVT-${crypto.randomUUID().slice(0, 12)}`,
    type: input.type,
    tenantId: input.tenantId,
    summary: input.summary,
    targetId: input.targetId,
    actorName: input.actorName,
    emittedAt: new Date().toISOString(),
  };

  const listeners = tenantSubscribers.get(input.tenantId);
  if (listeners && listeners.size > 0) {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch (err) {
        void err;
      }
    }
  }

  return event;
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
