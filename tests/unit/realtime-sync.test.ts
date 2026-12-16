import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BoundedEtagCache,
  applyOptimisticRealtimePatch,
  buildEtagCacheKey,
  classifyRealtimeEventRefresh,
} from '../../src/web/lib/realtime-sync.ts';
import type { BootstrapData } from '../../src/web/lib/api.ts';

describe('BoundedEtagCache & client ETag scoping', () => {
  it('isolates cache keys across distinct bearer tokens without leaking raw JWT text', () => {
    const tokenA = 'eyJhbGciOiJIUzI1NiJ9.tenantA.sigA';
    const tokenB = 'eyJhbGciOiJIUzI1NiJ9.tenantB.sigB';
    const keyA = buildEtagCacheKey('/api/v1/bootstrap', tokenA);
    const keyB = buildEtagCacheKey('/api/v1/bootstrap', tokenB);

    assert.notEqual(keyA, keyB);
    assert.ok(!keyA.includes('tenantA'), 'must not embed raw token payload in cache key');
    assert.ok(keyA.endsWith(':/api/v1/bootstrap'));
  });

  it('evicts least-recently-used entries when max capacity is exceeded', () => {
    const cache = new BoundedEtagCache(4);
    cache.set('k1', '"e1"', { v: 1 }, 1);
    cache.set('k2', '"e2"', { v: 2 }, 2);
    cache.set('k3', '"e3"', { v: 3 }, 3);
    cache.set('k4', '"e4"', { v: 4 }, 4);

    // Touch k1 so k2 becomes least-recently-used
    assert.deepEqual(cache.get('k1')?.data, { v: 1 });

    cache.set('k5', '"e5"', { v: 5 }, 5);
    assert.equal(cache.get('k2'), undefined);
    assert.deepEqual(cache.get('k1')?.data, { v: 1 });
    assert.deepEqual(cache.get('k5')?.data, { v: 5 });
    assert.equal(cache.stats().size, 4);
  });

  it('invalidates entries by prefix cleanly', () => {
    const cache = new BoundedEtagCache(8);
    cache.set('aaa:/api/v1/bootstrap', '"e1"', { ok: true });
    cache.set('aaa:/api/v1/species', '"e2"', { ok: true });
    cache.set('bbb:/api/v1/bootstrap', '"e3"', { ok: true });

    cache.invalidatePrefix('aaa:');
    assert.equal(cache.get('aaa:/api/v1/bootstrap'), undefined);
    assert.equal(cache.get('aaa:/api/v1/species'), undefined);
    assert.equal(cache.get('bbb:/api/v1/bootstrap')?.etag, '"e3"');
  });
});

describe('Realtime SSE sync coalescing & optimistic patching', () => {
  it('skips bootstrap refresh for heartbeat/connected events and tunes debounce for bid bursts', () => {
    assert.equal(
      classifyRealtimeEventRefresh({
        eventId: 'evt-0',
        type: 'HEARTBEAT',
        tenantId: 't1',
        summary: 'heartbeat',
        emittedAt: '',
      }).shouldRefresh,
      false
    );
    const bidPlan = classifyRealtimeEventRefresh({
      eventId: 'evt-1',
      type: 'BID_PLACED',
      tenantId: 't1',
      summary: 'Bid ₹250/kg',
      emittedAt: '2026-01-01T00:00:00Z',
    });
    assert.equal(bidPlan.shouldRefresh, true);
    assert.ok(bidPlan.debounceMs > 0 && bidPlan.maxWaitMs >= bidPlan.debounceMs);

    const allocPlan = classifyRealtimeEventRefresh({
      eventId: 'evt-2',
      type: 'LOT_ALLOCATED',
      tenantId: 't1',
      summary: 'Allocated 7 boxes',
      emittedAt: '2026-01-01T00:00:00Z',
    });
    assert.equal(allocPlan.shouldRefresh, true);
    assert.ok(allocPlan.debounceMs <= bidPlan.debounceMs);
  });

  it('patches lot status and remaining boxes optimistically without mutating prior snapshot', () => {
    const prev = {
      lots: [
        {
          lot_id: 'lot-1',
          status: 'OPEN',
          available_boxes: 12,
          inspection_grade: 'A',
        },
      ],
      snapshotGeneratedAt: '2026-01-01T00:00:00Z',
    } as unknown as BootstrapData;

    const next = applyOptimisticRealtimePatch(prev, {
      eventId: 'evt-3',
      type: 'LOT_ALLOCATED',
      tenantId: 't1',
      targetId: 'lot-1',
      summary: 'Lot partially allocated',
      emittedAt: '2026-01-01T00:01:00Z',
      payload: { lotId: 'lot-1', status: 'PARTIALLY_SOLD', remainingBoxes: 5 },
    });

    assert.notEqual(next, prev);
    assert.equal(next?.lots[0]?.status, 'PARTIALLY_SOLD');
    assert.equal(next?.lots[0]?.available_boxes, 5);
    assert.equal(prev.lots[0]?.available_boxes, 12, 'original state remains immutable');
  });
});
