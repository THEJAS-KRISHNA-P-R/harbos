package httpserver

import (
	"compress/gzip"
	"context"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"regexp"
	"runtime/debug"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

var validRequestIDRe = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)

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

const minGzipBytes = 256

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
	if clRaw := g.Header().Get("Content-Length"); clRaw != "" {
		if cl, err := strconv.Atoi(clRaw); err == nil && cl > 0 && cl < minGzipBytes {
			g.bypass = true
			return
		}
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

func isSSEPath(path string) bool {
	return path == "/api/v1/events/stream"
}

func isStreamingPath(path string) bool {
	return isSSEPath(path) || strings.HasSuffix(path, ".csv")
}

func gzipMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if isSSEPath(r.URL.Path) || !strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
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
		// Hard cap: bound memory even when > maxEntries unique IPs remain active.
		hardCap := l.maxEntries * 2
		if len(l.buckets) > hardCap {
			for k := range l.buckets {
				if len(l.buckets) <= hardCap {
					break
				}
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

func remoteHostIP(remoteAddr string) string {
	host, _, err := net.SplitHostPort(strings.TrimSpace(remoteAddr))
	if err == nil && host != "" {
		return host
	}
	return strings.TrimSpace(remoteAddr)
}

// clientIP resolves the caller IP under a strict TRUST_PROXY hop-count model.
//   - trustProxy <= 0: ignore X-Forwarded-For completely and return RemoteAddr.
//   - trustProxy > 0: take the Nth valid IP from the right of X-Forwarded-For,
//     preventing clients from spoofing leftmost entries. Falls back to RemoteAddr
//     if fewer than N hops exist or if the selected entry is not a valid IP.
func clientIP(r *http.Request, trustProxy int) string {
	fallback := remoteHostIP(r.RemoteAddr)
	if trustProxy <= 0 {
		return fallback
	}
	xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For"))
	if xff == "" {
		return fallback
	}
	parts := strings.Split(xff, ",")
	cleaned := make([]string, 0, len(parts))
	for _, p := range parts {
		if trimmed := strings.TrimSpace(p); trimmed != "" {
			cleaned = append(cleaned, trimmed)
		}
	}
	if len(cleaned) < trustProxy {
		return fallback
	}
	candidate := cleaned[len(cleaned)-trustProxy]
	if net.ParseIP(candidate) == nil {
		return fallback
	}
	return candidate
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
		ip := clientIP(r, s.Cfg.TrustProxy)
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
		if !validRequestIDRe.MatchString(reqID) {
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
						"requestId": reqID,
						"error": map[string]string{
							"code":      "INTERNAL_ERROR",
							"message":   "Internal server error",
							"requestId": reqID,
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
						"client_ip", clientIP(r, s.Cfg.TrustProxy),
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
