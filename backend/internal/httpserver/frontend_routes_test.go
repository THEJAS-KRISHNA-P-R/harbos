package httpserver_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/harbouros/backend/internal/config"
	"github.com/harbouros/backend/internal/httpserver"
	"github.com/harbouros/backend/internal/modules/tenancy"
	"github.com/harbouros/backend/internal/testdb"
)

func TestDemoSeedAndFrontendBootstrapContract(t *testing.T) {
	h := testdb.New(t)
	cfg := config.Config{
		AppEnv:                 "development",
		Port:                   8080,
		DemoMode:               true,
		OTPDevEcho:             true,
		JWTSecret:              strings.Repeat("j", 40),
		QRSigningSecret:        strings.Repeat("q", 40),
		PaymentsWebhookSecret:  strings.Repeat("p", 40),
		BankNodalWebhookSecret: strings.Repeat("n", 40),
		AppEncryptionKey:       strings.Repeat("a", 64),
		PaymentsProvider:       "local_test",
		SMSProvider:            "console",
		SSEHeartbeatSeconds:    1,
		DefaultTimezone:        "Asia/Kolkata",
	}

	seeded, err := tenancy.SeedDemoHarbour(context.Background(), h.Pools, cfg.QRSigningSecret, cfg.AppEncryptionKey, time.Date(2026, 6, 15, 0, 30, 0, 0, time.UTC))
	if err != nil || !seeded {
		t.Fatalf("SeedDemoHarbour failed: err=%v seeded=%v", err, seeded)
	}
	// Idempotent second call
	seededAgain, err := tenancy.SeedDemoHarbour(context.Background(), h.Pools, cfg.QRSigningSecret, cfg.AppEncryptionKey, time.Date(2026, 6, 15, 0, 30, 0, 0, time.UTC))
	if err != nil || seededAgain {
		t.Fatalf("expected idempotent second seed, got err=%v seededAgain=%v", err, seededAgain)
	}

	srv := httpserver.New(cfg, h.Pools, nil)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Demo operators endpoint works in DemoMode=true
	resp, err := http.Get(ts.URL + "/api/v1/demo/operators")
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/demo/operators failed: err=%v status=%v", err, resp)
	}
	_ = resp.Body.Close()

	// 2. Persona switch issues real Go JWT + HttpOnly refresh cookie
	swBody := bytes.NewBufferString(`{"role":"HARBOUR_ADMIN"}`)
	swResp, err := http.Post(ts.URL+"/api/v1/auth/persona-switch", "application/json", swBody)
	if err != nil || swResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /api/v1/auth/persona-switch failed: err=%v status=%v", err, swResp)
	}
	var sw struct {
		AccessToken string `json:"accessToken"`
		User        struct {
			UserID   string `json:"userId"`
			TenantID string `json:"tenantId"`
			Role     string `json:"role"`
		} `json:"user"`
	}
	_ = json.NewDecoder(swResp.Body).Decode(&sw)
	_ = swResp.Body.Close()
	if sw.AccessToken == "" || sw.User.TenantID != tenancy.DemoTenantID || sw.User.Role != "HARBOUR_ADMIN" {
		t.Fatalf("unexpected persona-switch payload: %+v", sw)
	}

	authGet := func(path string) (int, map[string]any) {
		t.Helper()
		req, _ := http.NewRequest(http.MethodGet, ts.URL+path, nil)
		req.Header.Set("Authorization", "Bearer "+sw.AccessToken)
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("GET %s error: %v", path, err)
		}
		defer r.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(r.Body).Decode(&out)
		return r.StatusCode, out
	}

	// 3. Full frontend BootstrapData contract
	code, boot := authGet("/api/v1/bootstrap")
	if code != http.StatusOK {
		t.Fatalf("GET /api/v1/bootstrap status=%d body=%v", code, boot)
	}
	if boot["tenant"] == nil || len(boot["species"].([]any)) < 6 || len(boot["lots"].([]any)) < 4 || len(boot["buyers"].([]any)) < 4 {
		t.Fatalf("bootstrap missing seeded harbour arrays: %+v", boot)
	}

	// 4. Key workspace endpoints
	for _, ep := range []string{
		"/api/v1/auth/profile",
		"/api/v1/lots/open?limit=100",
		"/api/v1/auction/floor",
		"/api/v1/buyers/BUY-01/summary?limit=100",
		"/api/v1/fishers/FSH-01/passbook?limit=100",
		"/api/v1/beneficiary-bank-accounts",
		"/api/v1/bonus-escrow-releases",
		"/api/v1/notifications/templates",
		"/api/v1/gst-documents",
	} {
		st, body := authGet(ep)
		if st != http.StatusOK {
			t.Fatalf("GET %s expected 200, got %d: %v", ep, st, body)
		}
	}

	// 5. Verify DemoMode=false strictly returns 404 on /api/v1/demo/operators and /api/v1/auth/persona-switch
	prodCfg := cfg
	prodCfg.DemoMode = false
	prodSrv := httpserver.New(prodCfg, h.Pools, nil)
	prodTS := httptest.NewServer(prodSrv.Handler())
	defer prodTS.Close()

	r1, _ := http.Get(prodTS.URL + "/api/v1/demo/operators")
	if r1.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 on /api/v1/demo/operators when DemoMode=false, got %d", r1.StatusCode)
	}
	_ = r1.Body.Close()
	r2, _ := http.Post(prodTS.URL+"/api/v1/auth/persona-switch", "application/json", bytes.NewBufferString(`{"role":"HARBOUR_ADMIN"}`))
	if r2.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 on /api/v1/auth/persona-switch when DemoMode=false, got %d", r2.StatusCode)
	}
	_ = r2.Body.Close()
}
