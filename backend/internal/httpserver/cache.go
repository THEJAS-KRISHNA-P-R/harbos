package httpserver

import (
	"context"
	"sync"
	"time"
)

type cacheEntry struct {
	val       any
	expiresAt time.Time
}

type flightCall struct {
	done chan struct{}
	val  any
	err  error
}

// ttlSingleflightCache provides lock-light short-TTL caching with singleflight
// stampede protection and prefix/tenant invalidation. Zero external dependencies.
type ttlSingleflightCache struct {
	mu      sync.RWMutex
	entries map[string]cacheEntry
	inflight map[string]*flightCall
	now     func() time.Time
}

func newTTLCache(now func() time.Time) *ttlSingleflightCache {
	if now == nil {
		now = time.Now
	}
	return &ttlSingleflightCache{
		entries:  make(map[string]cacheEntry),
		inflight: make(map[string]*flightCall),
		now:      now,
	}
}

const maxCacheEntries = 4096

func (c *ttlSingleflightCache) GetOrLoad(ctx context.Context, key string, ttl time.Duration, load func(context.Context) (any, error)) (any, error) {
	now := c.now()
	c.mu.RLock()
	if ent, ok := c.entries[key]; ok && now.Before(ent.expiresAt) {
		c.mu.RUnlock()
		return ent.val, nil
	}
	c.mu.RUnlock()

	c.mu.Lock()
	if ent, ok := c.entries[key]; ok && c.now().Before(ent.expiresAt) {
		c.mu.Unlock()
		return ent.val, nil
	}
	if fc, ok := c.inflight[key]; ok {
		c.mu.Unlock()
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

	val, err := load(ctx)

	c.mu.Lock()
	fc.val = val
	fc.err = err
	delete(c.inflight, key)
	if err == nil && ttl > 0 {
		if len(c.entries) >= maxCacheEntries {
			cutoff := c.now()
			for k, v := range c.entries {
				if !cutoff.Before(v.expiresAt) {
					delete(c.entries, k)
				}
			}
			// Hard cap: if all entries are still unexpired, trim back under capacity
			// so sustained unique-key bursts cannot grow memory without bound.
			for k := range c.entries {
				if len(c.entries) < maxCacheEntries {
					break
				}
				delete(c.entries, k)
			}
		}
		c.entries[key] = cacheEntry{val: val, expiresAt: c.now().Add(ttl)}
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
}

func (c *ttlSingleflightCache) InvalidateKey(key string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.entries, key)
}
