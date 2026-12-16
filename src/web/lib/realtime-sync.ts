import type { BootstrapData } from './api.ts';
import type { RealtimeHarbourEvent } from './useHarbourRealtime.ts';

export interface BoundedEtagCacheEntry<T = unknown> {
  etag: string;
  data: T;
  storedAtMs: number;
}

/**
 * Bounded LRU in-memory ETag cache for conditional GET (If-None-Match / 304 Not Modified)
 * responses. Scoped by a non-secret token fingerprint so tenant or operator switches never
 * leak cached state across sessions.
 */
export class BoundedEtagCache {
  private readonly maxEntries: number;
  private readonly store = new Map<string, BoundedEtagCacheEntry>();
  private hits = 0;
  private misses = 0;

  constructor(maxEntries = 64) {
    this.maxEntries = Math.max(4, Math.floor(maxEntries));
  }

  get<T>(key: string): BoundedEtagCacheEntry<T> | undefined {
    const entry = this.store.get(key);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }
    // Refresh LRU recency
    this.store.delete(key);
    this.store.set(key, entry);
    this.hits += 1;
    return entry as BoundedEtagCacheEntry<T>;
  }

  set<T>(key: string, etag: string, data: T, nowMs = Date.now()): void {
    const normalized = etag.trim();
    if (!normalized) return;
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }
    this.store.set(key, { etag: normalized, data, storedAtMs: nowMs });
  }

  invalidatePrefix(prefix: string): void {
    for (const key of this.store.keys()) {
      if (key.startsWith(prefix)) {
        this.store.delete(key);
      }
    }
  }

  clear(): void {
    this.store.clear();
  }

  stats(): { size: number; hits: number; misses: number } {
    return { size: this.store.size, hits: this.hits, misses: this.misses };
  }
}

/**
 * Computes a short, non-reversible FNV-1a 32-bit fingerprint of the auth scope so the
 * ETag cache key never stores raw bearer tokens while still isolating tenants/sessions.
 */
export function buildEtagCacheKey(path: string, authToken: string | null | undefined): string {
  const scope = authToken ? fnv1aHex(authToken) : 'anon';
  return `${scope}:${path}`;
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export interface RealtimeRefreshSchedule {
  shouldRefresh: boolean;
  debounceMs: number;
  maxWaitMs: number;
}

/**
 * Classifies incoming HarbourOS SSE events for optimal client sync pacing:
 * - High-frequency bid/clock ticks coalesce tightly (180ms debounce, 550ms maxWait)
 * - Structural lot/allocation/payout events refresh quickly (120ms debounce, 400ms maxWait)
 * - Heartbeat/connection status pings skip redundant bootstrap fetches
 */
export function classifyRealtimeEventRefresh(ev: RealtimeHarbourEvent): RealtimeRefreshSchedule {
  const type = String(ev.type || '').toUpperCase();
  if (!type || type === 'CONNECTED' || type === 'HEARTBEAT' || type === 'PING') {
    return { shouldRefresh: false, debounceMs: 0, maxWaitMs: 0 };
  }
  if (type === 'BID_PLACED' || type === 'DUTCH_TICK' || type === 'DUTCH_STARTED') {
    return { shouldRefresh: true, debounceMs: 180, maxWaitMs: 550 };
  }
  return { shouldRefresh: true, debounceMs: 120, maxWaitMs: 400 };
}

/**
 * Applies lightweight, non-destructive incremental patches to the active BootstrapData
 * immediately when an SSE event arrives (before the ETag-revalidated bootstrap completes).
 * Returns the original reference if no safe incremental patch applies.
 */
export function applyOptimisticRealtimePatch(
  prev: BootstrapData | null,
  ev: RealtimeHarbourEvent
): BootstrapData | null {
  if (!prev) {
    return prev;
  }
  const type = String(ev.type || '').toUpperCase();
  const payload = ev.payload && typeof ev.payload === 'object' ? ev.payload : undefined;
  const targetLotId =
    (typeof payload?.lotId === 'string' && payload.lotId) ||
    (typeof ev.targetId === 'string' && ev.targetId) ||
    null;

  // Patch lot availability/status in-place when LOT_ALLOCATED / LOT_INSPECTED / LOT_VOIDED arrives
  if (
    targetLotId &&
    (type === 'LOT_ALLOCATED' ||
      type === 'LOT_INSPECTED' ||
      type === 'LOT_VOIDED' ||
      type === 'LOT_WITHDRAWN') &&
    Array.isArray(prev.lots)
  ) {
    let changed = false;
    const nextLots = prev.lots.map((lot) => {
      if (lot.lot_id !== targetLotId) return lot;
      const inferredStatus =
        type === 'LOT_VOIDED'
          ? 'VOIDED'
          : type === 'LOT_WITHDRAWN'
            ? 'WITHDRAWN'
            : lot.status;
      const nextStatus =
        typeof payload?.status === 'string' ? payload.status : inferredStatus;
      const nextBoxes =
        typeof payload?.availableBoxes === 'number'
          ? payload.availableBoxes
          : typeof payload?.remainingBoxes === 'number'
            ? payload.remainingBoxes
            : lot.available_boxes;
      const nextGrade =
        typeof payload?.inspectionGrade === 'string'
          ? payload.inspectionGrade
          : lot.inspection_grade;
      if (
        nextStatus === lot.status &&
        nextBoxes === lot.available_boxes &&
        nextGrade === lot.inspection_grade
      ) {
        return lot;
      }
      changed = true;
      return {
        ...lot,
        status: nextStatus,
        available_boxes: nextBoxes,
        inspection_grade: nextGrade,
      };
    });
    if (changed) {
      const nextGeneratedAt = ev.emittedAt || prev.snapshotGeneratedAt;
      return {
        ...prev,
        lots: nextLots,
        ...(nextGeneratedAt ? { snapshotGeneratedAt: nextGeneratedAt } : {}),
      };
    }
  }

  return prev;
}
