package httpserver

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/config"
	"github.com/harbouros/backend/internal/observability"
)

func testProdConfig() config.Config {
	return config.Config{
		AppEnv:              "production",
		Port:                8080,
		DemoMode:            false,
		JWTSecret:           strings.Repeat("k", 40),
		SSEHeartbeatSeconds: 1,
	}
}

func TestProductionRoutesMetricsAndDemo404(t *testing.T) {
	cfg := testProdConfig()
	srv := New(cfg, nil, nil)
	h := srv.Handler()

	// 1. /healthz + security headers
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 on /healthz, got %d", rec.Code)
	}
	if rec.Header().Get("X-Frame-Options") != "DENY" || !strings.Contains(rec.Header().Get("Content-Security-Policy"), "frame-ancestors 'none'") {
		t.Fatalf("missing strict security headers: %+v", rec.Header())
	}

	// 2. Demo proofs & persona-switch MUST return 404 in production even with SUPER_ADMIN JWT
	adminTok, err := auth.SignAccessJWT(auth.SessionClaims{
		Sub: "USR-SADM", TenantID: "ten-vjz", Role: "SUPER_ADMIN",
		FullName: "Admin", PhoneE164: "+919847000001",
	}, cfg.JWTSecret, time.Now())
	if err != nil {
		t.Fatal(err)
	}

	proofReq := httptest.NewRequest(http.MethodPost, "/api/v1/engineering/proofs/concurrency-race", nil)
	proofReq.Header.Set("Authorization", "Bearer "+adminTok)
	proofRec := httptest.NewRecorder()
	h.ServeHTTP(proofRec, proofReq)
	if proofRec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 on proofs with DemoMode=false, got %d", proofRec.Code)
	}

	// 3. Unauthenticated /api/v1/metrics -> 401
	unauthRec := httptest.NewRecorder()
	h.ServeHTTP(unauthRec, httptest.NewRequest(http.MethodGet, "/api/v1/metrics", nil))
	if unauthRec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 on unauthenticated /api/v1/metrics, got %d", unauthRec.Code)
	}

	// 4. Authenticated HARBOUR_ADMIN /api/v1/metrics -> 200 Prometheus text with all 6 metric families
	srv.Metrics.SetOutboxStats(3, 14.5, 1)
	srv.Metrics.SetLedgerVerify(true, 2)
	srv.Metrics.SetDBPool(10, 8, 2, 20)

	metReq := httptest.NewRequest(http.MethodGet, "/api/v1/metrics", nil)
	metReq.Header.Set("Authorization", "Bearer "+adminTok)
	metRec := httptest.NewRecorder()
	h.ServeHTTP(metRec, metReq)
	if metRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on /api/v1/metrics, got %d", metRec.Code)
	}
	body := metRec.Body.String()
	for _, metric := range []string{
		"harbouros_outbox_pending_max_age_seconds 14.50",
		"harbouros_outbox_dead_letter_count 1",
		"harbouros_ledger_verify_ok 1",
		"harbouros_http_requests_total",
		"harbouros_http_5xx_total",
		"harbouros_db_pool_saturation_ratio 0.1000",
	} {
		if !strings.Contains(body, metric) {
			t.Fatalf("missing Prometheus metric %q in:\n%s", metric, body)
		}
	}
}

func TestSSEReplayAndHeartbeatAndSentryRedaction(t *testing.T) {
	cfg := testProdConfig()
	srv := New(cfg, nil, nil)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Publish 2 events on floor A and 1 on floor B
	ev1 := srv.Hub.Publish("ten-vjz", "FLR-A", "BID", `{"price":72000}`)
	_ = srv.Hub.Publish("ten-vjz", "FLR-B", "BID", `{"price":65000}`)
	ev3 := srv.Hub.Publish("ten-vjz", "FLR-A", "HAMMER", `{"price":72000}`)

	tok, err := auth.SignAccessJWT(auth.SessionClaims{
		Sub: "USR-AUC", TenantID: "ten-vjz", Role: "LICENSED_AUCTIONEER",
	}, cfg.JWTSecret, time.Now())
	if err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+"/api/v1/events/stream?floorId=FLR-A", nil)
	req.Header.Set("Authorization", "Bearer "+tok)
	req.Header.Set("Last-Event-ID", "1")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	text := string(raw)

	if ev1.ID != 1 || ev3.ID != 3 {
		t.Fatalf("unexpected event sequence IDs: %d, %d", ev1.ID, ev3.ID)
	}
	if !strings.Contains(text, "event: HAMMER") || strings.Contains(text, "65000") {
		t.Fatalf("SSE floor isolation or Last-Event-ID replay failed:\n%s", text)
	}
	if !strings.Contains(text, ": heartbeat ") {
		t.Fatalf("expected SSE heartbeat comment in stream:\n%s", text)
	}

	// Sentry envelope reporter secret redaction test
	var mu sync.Mutex
	var capturedBody string
	sentrySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		capturedBody = string(b)
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer sentrySrv.Close()

	dsn := strings.Replace(sentrySrv.URL, "http://", "http://pub123@", 1) + "/42"
	rep := observability.NewErrorReporter(dsn, "production", "1.0.0", sentrySrv.Client())
	if !rep.Enabled() {
		t.Fatalf("expected SentryErrorReporter enabled")
	}
	rep.CaptureException(context.Background(), errors.New("test boom"), map[string]string{
		"tenant":         "ten-vjz",
		"supervisor_pin": "998877",
		"account_number": "14500100998877",
	})
	mu.Lock()
	defer mu.Unlock()
	if strings.Contains(capturedBody, "998877") || strings.Contains(capturedBody, "14500100998877") || !strings.Contains(capturedBody, "[REDACTED]") {
		t.Fatalf("Sentry secret redaction failed:\n%s", capturedBody)
	}
}

func TestStaticSPAServingAndAPI404(t *testing.T) {
	tmp := t.TempDir()
	if err := os.MkdirAll(filepath.Join(tmp, "assets"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tmp, "index.html"), []byte("<!doctype html><title>HarbourOS</title>"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tmp, "assets", "app.js"), []byte("console.log('ok');"), 0o644); err != nil {
		t.Fatal(err)
	}

	cfg := testProdConfig()
	cfg.StaticDir = tmp
	srv := New(cfg, nil, nil)
	h := srv.Handler()

	// Root & SPA fallback route serve index.html with no-cache and strict CSP
	for _, route := range []string{"/", "/w/weighing", "/w/pit"} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, route, nil))
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "HarbourOS") || rec.Header().Get("Cache-Control") != "no-cache" {
			t.Fatalf("SPA fallback failed on %s: code=%d cc=%s body=%s", route, rec.Code, rec.Header().Get("Cache-Control"), rec.Body.String())
		}
	}

	// Hashed asset receives immutable cache header
	assetRec := httptest.NewRecorder()
	h.ServeHTTP(assetRec, httptest.NewRequest(http.MethodGet, "/assets/app.js", nil))
	if assetRec.Code != http.StatusOK || !strings.Contains(assetRec.Header().Get("Cache-Control"), "immutable") {
		t.Fatalf("asset cache failed: code=%d cc=%s", assetRec.Code, assetRec.Header().Get("Cache-Control"))
	}

	// Unmapped /api/ route MUST return JSON 404, never HTML
	apiRec := httptest.NewRecorder()
	h.ServeHTTP(apiRec, httptest.NewRequest(http.MethodGet, "/api/v1/does-not-exist", nil))
	if apiRec.Code != http.StatusNotFound || !strings.Contains(apiRec.Header().Get("Content-Type"), "application/json") || strings.Contains(apiRec.Body.String(), "<title>") {
		t.Fatalf("expected JSON 404 for unknown API route, got code=%d ct=%s body=%s", apiRec.Code, apiRec.Header().Get("Content-Type"), apiRec.Body.String())
	}
}
