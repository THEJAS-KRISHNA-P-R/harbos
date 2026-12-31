package httpserver

import (
	"context"
	"sort"
	"sync"
	"sync/atomic"
	"time"
)

const (
	maxCacheEntries    = 4096
	cacheEvictTarget   = (maxCacheEntries * 9) / 10 // evict down to 90% to avoid thrashing on every write
)

type cacheEntry struct {
	val       any
	expiresAt time.Time
	accessAt  atomic.Int64 // unix nanos; updated lock-free on RLock hits for deterministic LRU eviction
}

type flightCall struct {
	done        chan struct{}
	val         any
	err         error
	invalidated bool // flipped under c.mu if InvalidateKey/InvalidatePrefix runs mid-flight
}

// CacheStats exposes lock-free cache effectiveness counters.
type CacheStats struct {
	Hits          uint64
	Misses        uint64
	Coalesced     uint64
	Evictions     uint64
	Invalidations uint64
	Entries       int
}

// ttlSingleflightCache provides lock-light short-TTL caching with singleflight
// stampede protection, stale-after-invalidation prevention, bounded LRU eviction,
// and prefix/tenant invalidation. Zero external dependencies.
type ttlSingleflightCache struct {
	mu       sync.RWMutex
	entries  map[string]*cacheEntry
	inflight map[string]*flightCall
	now      func() time.Time

	hits          atomic.Uint64
	misses        atomic.Uint64
	coalesced     atomic.Uint64
	evictions     atomic.Uint64
	invalidations atomic.Uint64
}

func newTTLCache(now func() time.Time) *ttlSingleflightCache {
	if now == nil {
		now = time.Now
	}
	return &ttlSingleflightCache{
		entries:  make(map[string]*cacheEntry),
		inflight: make(map[string]*flightCall),
		now:      now,
	}
}

func (c *ttlSingleflightCache) Stats() CacheStats {
	c.mu.RLock()
	n := len(c.entries)
	c.mu.RUnlock()
	return CacheStats{
		Hits:          c.hits.Load(),
		Misses:        c.misses.Load(),
		Coalesced:     c.coalesced.Load(),
		Evictions:     c.evictions.Load(),
		Invalidations: c.invalidations.Load(),
		Entries:       n,
	}
}

func (c *ttlSingleflightCache) evictLocked(cutoff time.Time) {
	var evicted uint64
	for k, v := range c.entries {
		if !cutoff.Before(v.expiresAt) {
			delete(c.entries, k)
			evicted++
		}
	}
	if len(c.entries) >= maxCacheEntries {
		// Deterministic LRU fallback: evict least-recently-used live entries down to 90% capacity.
		type candidate struct {
			key string
			ts  int64
		}
		cands := make([]candidate, 0, len(c.entries))
		for k, v := range c.entries {
			cands = append(cands, candidate{key: k, ts: v.accessAt.Load()})
		}
		sort.Slice(cands, func(i, j int) bool {
			return cands[i].ts < cands[j].ts
		})
		for _, cand := range cands {
			if len(c.entries) <= cacheEvictTarget {
				break
			}
			delete(c.entries, cand.key)
			evicted++
		}
	}
	if evicted > 0 {
		c.evictions.Add(evicted)
	}
}

func (c *ttlSingleflightCache) GetOrLoad(ctx context.Context, key string, ttl time.Duration, load func(context.Context) (any, error)) (any, error) {
	now := c.now()
	c.mu.RLock()
	if ent, ok := c.entries[key]; ok && now.Before(ent.expiresAt) {
		ent.accessAt.Store(now.UnixNano())
		val := ent.val
		c.mu.RUnlock()
		c.hits.Add(1)
		return val, nil
	}
	c.mu.RUnlock()

	c.mu.Lock()
	now = c.now()
	if ent, ok := c.entries[key]; ok && now.Before(ent.expiresAt) {
		ent.accessAt.Store(now.UnixNano())
		val := ent.val
		c.mu.Unlock()
		c.hits.Add(1)
		return val, nil
	}
	if fc, ok := c.inflight[key]; ok {
		c.mu.Unlock()
		c.coalesced.Add(1)
		select {
		case <-fc.done:
			return fc.val, fc.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	fc := &flightCall{done: make(chan struct{})}
	c.inflight[key] = fc
	c.mu.Unlock()

	c.misses.Add(1)
	val, err := load(ctx)

	c.mu.Lock()
	fc.val = val
	fc.err = err
	if cur, ok := c.inflight[key]; ok && cur == fc {
		delete(c.inflight, key)
	}
	// Never populate cache if InvalidateKey/InvalidatePrefix fired while load was in flight.
	if err == nil && ttl > 0 && !fc.invalidated {
		doneAt := c.now()
		if len(c.entries) >= maxCacheEntries {
			c.evictLocked(doneAt)
		}
		ent := &cacheEntry{val: val, expiresAt: doneAt.Add(ttl)}
		ent.accessAt.Store(doneAt.UnixNano())
		c.entries[key] = ent
	}
	close(fc.done)
	c.mu.Unlock()

	return val, err
}

func (c *ttlSingleflightCache) InvalidatePrefix(prefix string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for k := range c.entries {
		if len(k) >= len(prefix) && k[:len(prefix)] == prefix {
			delete(c.entries, k)
		}
	}
	for k, fc := range c.inflight {
		if len(k) >= len(prefix) && k[:len(prefix)] == prefix {
			fc.invalidated = true
			delete(c.inflight, k)
		}
	}
	c.invalidations.Add(1)
}

func (c *ttlSingleflightCache) InvalidateKey(key string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.entries, key)
	if fc, ok := c.inflight[key]; ok {
		fc.invalidated = true
		delete(c.inflight, key)
	}
	c.invalidations.Add(1)
}
