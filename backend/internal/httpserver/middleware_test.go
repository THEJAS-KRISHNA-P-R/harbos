package httpserver

import (
	"compress/gzip"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/harbouros/backend/internal/config"
)

func TestGzipMiddlewareCompressesJSONAndBypassesSSE(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/v1/sample", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"message": strings.Repeat("harbouros-", 40)})
	})
	mux.HandleFunc("GET /api/v1/events/stream", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte(": connected\n\n"))
	})

	h := gzipMiddleware(mux)

	t.Run("compresses JSON when client accepts gzip", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/sample", nil)
		req.Header.Set("Accept-Encoding", "gzip")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)

		if rec.Header().Get("Content-Encoding") != "gzip" {
			t.Fatalf("expected gzip Content-Encoding, got %q", rec.Header().Get("Content-Encoding"))
		}
		if !strings.Contains(rec.Header().Get("Vary"), "Accept-Encoding") {
			t.Fatalf("expected Vary: Accept-Encoding, got %q", rec.Header().Get("Vary"))
		}
		gr, err := gzip.NewReader(rec.Body)
		if err != nil {
			t.Fatalf("gzip reader: %v", err)
		}
		defer gr.Close()
		plain, err := io.ReadAll(gr)
		if err != nil {
			t.Fatalf("read gunzipped body: %v", err)
		}
		if !strings.Contains(string(plain), "harbouros-") {
			t.Fatalf("unexpected decoded payload: %s", string(plain))
		}
	})

	t.Run("bypasses SSE event stream even with Accept-Encoding gzip", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/events/stream", nil)
		req.Header.Set("Accept-Encoding", "gzip")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)

		if rec.Header().Get("Content-Encoding") != "" {
			t.Fatalf("SSE stream must never be gzip-buffered, got %q", rec.Header().Get("Content-Encoding"))
		}
		if !strings.Contains(rec.Body.String(), ": connected") {
			t.Fatalf("unexpected SSE body: %q", rec.Body.String())
		}
	})
}

func TestIPRateLimiterStrictBurstAndRefill(t *testing.T) {
	now := time.Date(2026, 12, 13, 10, 0, 0, 0, time.UTC)
	lim := newIPRateLimiter(60, 3, func() time.Time { return now })

	for i := 0; i < 3; i++ {
		if !lim.Allow("203.0.113.10") {
			t.Fatalf("expected burst request %d to succeed", i+1)
		}
	}
	if lim.Allow("203.0.113.10") {
		t.Fatal("expected 4th immediate request to be rate-limited")
	}
	// Separate IP has its own bucket
	if !lim.Allow("203.0.113.11") {
		t.Fatal("expected independent IP to succeed")
	}
	// Advance 2 seconds -> refills 2 tokens
	now = now.Add(2 * time.Second)
	if !lim.Allow("203.0.113.10") {
		t.Fatal("expected refilled request to succeed")
	}
}

func TestTTLSingleflightCacheCoalescesAndInvalidates(t *testing.T) {
	now := time.Date(2026, 12, 13, 10, 0, 0, 0, time.UTC)
	cache := newTTLCache(func() time.Time { return now })

	var loadCalls atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			val, err := cache.GetOrLoad(context.Background(), "tenant:t1:species", 5*time.Second, func(context.Context) (any, error) {
				loadCalls.Add(1)
				time.Sleep(15 * time.Millisecond)
				return []string{"KGM", "PRN"}, nil
			})
			if err != nil {
				t.Errorf("unexpected error: %v", err)
			}
			if len(val.([]string)) != 2 {
				t.Errorf("unexpected cached value: %v", val)
			}
		}()
	}
	wg.Wait()
	if loadCalls.Load() != 1 {
		t.Fatalf("singleflight must coalesce 10 concurrent loads into 1 DB call, got %d", loadCalls.Load())
	}

	// Prefix invalidation forces next call to reload
	cache.InvalidatePrefix("tenant:t1:")
	_, err := cache.GetOrLoad(context.Background(), "tenant:t1:species", 5*time.Second, func(context.Context) (any, error) {
		loadCalls.Add(1)
		return []string{"KGM"}, nil
	})
	if err != nil {
		t.Fatalf("reload after invalidation: %v", err)
	}
	if loadCalls.Load() != 2 {
		t.Fatalf("expected 2nd load after invalidation, got %d", loadCalls.Load())
	}
}

func TestHardeningMiddlewareRecoversPanicAndSetsRequestID(t *testing.T) {
	cfg, err := config.Parse(func(k string) string {
		if k == "APP_ENV" {
			return "test"
		}
		return ""
	})
	if err != nil {
		t.Fatalf("config: %v", err)
	}
	srv := New(cfg, nil, nil)
	srv.mux.HandleFunc("GET /api/v1/test-panic", func(http.ResponseWriter, *http.Request) {
		panic("boom")
	})

	req := httptest.NewRequest(http.MethodGet, "/api/v1/test-panic", nil)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 on recovered panic, got %d", rec.Code)
	}
	if rec.Header().Get("X-Request-Id") == "" {
		t.Fatal("expected X-Request-Id header")
	}
	if strings.Contains(rec.Body.String(), "boom") {
		t.Fatalf("panic detail leaked to response body: %s", rec.Body.String())
	}
}

func TestIfNoneMatchMatchesWeakAndStrongETags(t *testing.T) {
	target := `W/"abc123def4567890abcd"`
	if !ifNoneMatchMatches(`W/"abc123def4567890abcd"`, target) {
		t.Fatal("expected exact weak ETag match")
	}
	if !ifNoneMatchMatches(`"abc123def4567890abcd"`, target) {
		t.Fatal("expected weak comparison match against strong ETag")
	}
	if !ifNoneMatchMatches(`"other", W/"abc123def4567890abcd"`, target) {
		t.Fatal("expected match inside comma-separated ETag list")
	}
	if !ifNoneMatchMatches(`*`, target) {
		t.Fatal("expected wildcard ETag match")
	}
	if ifNoneMatchMatches(`W/"different"`, target) {
		t.Fatal("unexpected match for non-matching ETag")
	}
}

func TestWriteJSONSetsContentLengthAndValidBody(t *testing.T) {
	rec := httptest.NewRecorder()
	writeJSON(rec, http.StatusOK, map[string]any{"ok": true, "count": 42})
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	if rec.Header().Get("Content-Length") == "" {
		t.Fatal("expected Content-Length header from pooled writeJSON")
	}
	if !strings.Contains(rec.Body.String(), `"count":42`) {
		t.Fatalf("unexpected body: %s", rec.Body.String())
	}
}

func BenchmarkWriteJSONPooled(b *testing.B) {
	payload := map[string]any{
		"tenantId":          "ten-bench",
		"masterdataVersion": "v1-ten-bench-sp12-vs30-by45-hd1200",
		"businessDate":      "2026-12-14",
		"verified":          true,
		"counts":            map[string]int{"species": 12, "vessels": 30, "buyers": 45},
	}
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		rec := httptest.NewRecorder()
		writeJSON(rec, http.StatusOK, payload)
	}
}

func BenchmarkTTLCacheHit(b *testing.B) {
	cache := newTTLCache(time.Now)
	_, _ = cache.GetOrLoad(context.Background(), "tenant:t1:boot:SUPER_ADMIN:", 5*time.Second, func(context.Context) (any, error) {
		return bootstrapSnapshot{JSONBytes: []byte(`{"ok":true}`), ETag: `W/"bench"`}, nil
	})
	ctx := context.Background()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_, _ = cache.GetOrLoad(ctx, "tenant:t1:boot:SUPER_ADMIN:", 5*time.Second, func(context.Context) (any, error) {
			return nil, nil
		})
	}
}

