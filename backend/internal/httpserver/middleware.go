package httpserver

import (
	"compress/gzip"
	"context"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"runtime/debug"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	defaultMaxBodyBytes   int64 = 1 << 20 // 1 MiB
	defaultRequestTimeout       = 20 * time.Second
)

var (
	reqCounter atomic.Uint64
	gzipPool   = sync.Pool{
		New: func() any {
			w, _ := gzip.NewWriterLevel(io.Discard, gzip.BestSpeed)
			return w
		},
	}
)

type gzipResponseWriter struct {
	http.ResponseWriter
	gz          *gzip.Writer
	wroteHeader bool
	bypass      bool
}

func (g *gzipResponseWriter) initCompression() {
	if g.wroteHeader {
		return
	}
	g.wroteHeader = true
	ct := g.Header().Get("Content-Type")
	if strings.HasPrefix(ct, "text/event-stream") ||
		strings.HasPrefix(ct, "application/pdf") ||
		strings.HasPrefix(ct, "image/") ||
		g.Header().Get("Content-Encoding") != "" {
		g.bypass = true
		return
	}
	g.Header().Del("Content-Length")
	g.Header().Set("Content-Encoding", "gzip")
	g.Header().Add("Vary", "Accept-Encoding")
	w := gzipPool.Get().(*gzip.Writer)
	w.Reset(g.ResponseWriter)
	g.gz = w
}

func (g *gzipResponseWriter) WriteHeader(code int) {
	if !g.wroteHeader {
		if code == http.StatusNoContent || code == http.StatusNotModified {
			g.wroteHeader = true
			g.bypass = true
		} else {
			g.initCompression()
		}
	}
	g.ResponseWriter.WriteHeader(code)
}

func (g *gzipResponseWriter) Write(p []byte) (int, error) {
	if !g.wroteHeader {
		if g.Header().Get("Content-Type") == "" {
			g.Header().Set("Content-Type", http.DetectContentType(p))
		}
		g.initCompression()
	}
	if g.bypass || g.gz == nil {
		return g.ResponseWriter.Write(p)
	}
	return g.gz.Write(p)
}

func (g *gzipResponseWriter) Flush() {
	if g.gz != nil {
		_ = g.gz.Flush()
	}
	if f, ok := g.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (g *gzipResponseWriter) Unwrap() http.ResponseWriter {
	return g.ResponseWriter
}

func (g *gzipResponseWriter) Close() {
	if g.gz != nil {
		_ = g.gz.Close()
		g.gz.Reset(io.Discard)
		gzipPool.Put(g.gz)
		g.gz = nil
	}
}

func isStreamingPath(path string) bool {
	return path == "/api/v1/events/stream" || strings.HasSuffix(path, ".csv")
}

func gzipMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if isStreamingPath(r.URL.Path) || !strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
			next.ServeHTTP(w, r)
			return
		}
		grw := &gzipResponseWriter{ResponseWriter: w}
		defer grw.Close()
		next.ServeHTTP(grw, r)
	})
}

// tokenBucket implements a lightweight, allocation-free token bucket for per-IP rate limiting.
type tokenBucket struct {
	tokens     float64
	lastRefill time.Time
}

type ipRateLimiter struct {
	mu           sync.Mutex
	buckets      map[string]*tokenBucket
	ratePerSec   float64
	burst        float64
	maxEntries   int
	lastCleanup  time.Time
	now          func() time.Time
}

func newIPRateLimiter(ratePerMinute float64, burst int, now func() time.Time) *ipRateLimiter {
	if now == nil {
		now = time.Now
	}
	return &ipRateLimiter{
		buckets:     make(map[string]*tokenBucket),
		ratePerSec:  ratePerMinute / 60.0,
		burst:       float64(burst),
		maxEntries:  2048,
		lastCleanup: now(),
		now:         now,
	}
}

func (l *ipRateLimiter) Allow(key string) bool {
	now := l.now()
	l.mu.Lock()
	defer l.mu.Unlock()

	if len(l.buckets) > l.maxEntries && now.Sub(l.lastCleanup) > 30*time.Second {
		cutoff := now.Add(-5 * time.Minute)
		for k, b := range l.buckets {
			if b.lastRefill.Before(cutoff) {
				delete(l.buckets, k)
			}
		}
		l.lastCleanup = now
	}

	b, ok := l.buckets[key]
	if !ok {
		l.buckets[key] = &tokenBucket{
			tokens:     l.burst - 1,
			lastRefill: now,
		}
		return true
	}

	elapsed := now.Sub(b.lastRefill).Seconds()
	if elapsed > 0 {
		b.tokens += elapsed * l.ratePerSec
		if b.tokens > l.burst {
			b.tokens = l.burst
		}
		b.lastRefill = now
	}
	if b.tokens < 1.0 {
		return false
	}
	b.tokens -= 1.0
	return true
}

func clientIP(r *http.Request) string {
	if xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xff != "" {
		if idx := strings.IndexByte(xff, ','); idx > 0 {
			xff = strings.TrimSpace(xff[:idx])
		}
		if xff != "" {
			return xff
		}
	}
	host, _, err := net.SplitHostPort(strings.TrimSpace(r.RemoteAddr))
	if err == nil && host != "" {
		return host
	}
	return strings.TrimSpace(r.RemoteAddr)
}

func isStrictRateLimitPath(path string) bool {
	return strings.HasPrefix(path, "/api/v1/auth/otp/") ||
		path == "/api/v1/auth/refresh" ||
		path == "/api/v1/setup/bootstrap" ||
		strings.HasPrefix(path, "/api/v1/webhooks/")
}

func (s *Server) rateLimitMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/api/") || s.apiLimiter == nil {
			next.ServeHTTP(w, r)
			return
		}
		ip := clientIP(r)
		allowed := true
		if isStrictRateLimitPath(r.URL.Path) && s.authLimiter != nil {
			allowed = s.authLimiter.Allow(ip)
		} else {
			allowed = s.apiLimiter.Allow(ip)
		}
		if !allowed {
			w.Header().Set("Retry-After", "1")
			writeJSON(w, http.StatusTooManyRequests, map[string]any{
				"error": map[string]string{
					"code":    "RATE_LIMITED",
					"message": "Too many requests; please retry shortly",
				},
			})
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) hardeningAndObservabilityMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		reqID := strings.TrimSpace(r.Header.Get("X-Request-Id"))
		if reqID == "" {
			reqID = fmt.Sprintf("req-%d-%d", start.UnixMilli(), reqCounter.Add(1))
		}
		w.Header().Set("X-Request-Id", reqID)
		s.applySecurityHeaders(w, r)

		// Bound request bodies globally (1 MiB) and enforce per-request deadlines for non-streaming routes.
		if r.Body != nil && r.Body != http.NoBody {
			r.Body = http.MaxBytesReader(w, r.Body, defaultMaxBodyBytes)
		}
		if strings.HasPrefix(r.URL.Path, "/api/") && !isStreamingPath(r.URL.Path) {
			ctx, cancel := context.WithTimeout(r.Context(), defaultRequestTimeout)
			defer cancel()
			r = r.WithContext(ctx)
		}

		rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
		defer func() {
			if pv := recover(); pv != nil {
				err := fmt.Errorf("panic recovered: %v", pv)
				slog.Error("http_panic",
					"request_id", reqID,
					"method", r.Method,
					"path", r.URL.Path,
					"panic", fmt.Sprintf("%v", pv),
					"stack", string(debug.Stack()),
				)
				s.Reporter.CaptureException(r.Context(), err, map[string]string{
					"request_id": reqID,
					"method":     r.Method,
					"path":       r.URL.Path,
				})
				if !rec.wroteHeader {
					writeJSON(rec, http.StatusInternalServerError, map[string]any{
						"error": map[string]string{
							"code":    "INTERNAL_ERROR",
							"message": "Internal server error",
						},
					})
				}
			}
			if strings.HasPrefix(r.URL.Path, "/api/") {
				dur := time.Since(start)
				s.Metrics.RecordHTTPRequest(rec.status, dur)
				if rec.status >= 500 || dur > 500*time.Millisecond {
					slog.Warn("http_request",
						"request_id", reqID,
						"method", r.Method,
						"path", r.URL.Path,
						"status", rec.status,
						"duration_ms", dur.Milliseconds(),
					)
				}
			}
		}()

		next.ServeHTTP(rec, r)
	})
}
