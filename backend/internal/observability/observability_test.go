package observability_test

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/harbouros/backend/internal/observability"
)

func TestMetricsRegistryConcurrentUpdatesAndPrometheusOutput(t *testing.T) {
	reg := observability.NewMetricsRegistry()

	var wg sync.WaitGroup
	for i := 0; i < 50; i++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			if n%10 == 0 {
				reg.RecordHTTPStatus(http.StatusInternalServerError)
			} else {
				reg.RecordHTTPStatus(http.StatusOK)
			}
			reg.SetOutboxStats(int64(n), float64(n)*1.5, 2)
			reg.SetLedgerVerify(n%2 == 0, 3)
			reg.SetSSEClients(map[string]int64{"ten-a": 4, "ten-b": 1})
			reg.SetDBPool(20, 12, 8, 25)
		}(i)
	}
	wg.Wait()

	reg.SetOutboxStats(7, 42.25, 3)
	reg.SetLedgerVerify(false, 4)
	reg.SetSSEClients(map[string]int64{"ten-kochi": 5})
	reg.SetDBPool(20, 5, 15, 20)

	out := reg.RenderPrometheus()
	wantSubstrings := []string{
		"harbouros_outbox_pending_count 7",
		"harbouros_outbox_pending_max_age_seconds 42.25",
		"harbouros_outbox_dead_letter_count 3",
		"harbouros_ledger_verify_ok 0",
		"harbouros_ledger_verify_checked_tenants 4",
		"harbouros_http_requests_total 50",
		"harbouros_http_5xx_total 5",
		"harbouros_http_5xx_ratio 0.100000",
		`harbouros_sse_clients_connected{tenant_id="ten-kochi"} 5`,
		"harbouros_db_pool_saturation_ratio 0.7500",
	}
	for _, want := range wantSubstrings {
		if !strings.Contains(out, want) {
			t.Fatalf("Prometheus output missing %q:\n%s", want, out)
		}
	}
}

func TestErrorReporterOptInAndSecretRedaction(t *testing.T) {
	t.Run("disabled by default when DSN empty or malformed", func(t *testing.T) {
		for _, badDSN := range []string{"", "not-a-dsn", "https://no-user.example.com/1", "https://pub@example.com/"} {
			rep := observability.NewErrorReporter(badDSN, "production", "1.0.0", nil)
			if rep.Enabled() {
				t.Fatalf("expected disabled reporter for DSN %q", badDSN)
			}
			// Must be safe no-op
			rep.CaptureException(context.Background(), errors.New("ignored"), map[string]string{"k": "v"})
		}
	})

	t.Run("scrubs sensitive tag values before sending envelope", func(t *testing.T) {
		var body string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			raw, _ := io.ReadAll(r.Body)
			body = string(raw)
			w.WriteHeader(http.StatusOK)
		}))
		defer srv.Close()

		dsn := strings.Replace(srv.URL, "http://", "http://publickey@", 1) + "/99"
		rep := observability.NewErrorReporter(dsn, "production", "1.0.0", srv.Client())
		if !rep.Enabled() {
			t.Fatal("expected enabled Sentry reporter")
		}
		rep.CaptureException(context.Background(), errors.New("db timeout"), map[string]string{
			"tenant_id":      "ten-viz",
			"JWT_TOKEN":      "eyJ-secret-jwt",
			"account_number": "112233445566",
			"supervisor_pin": "654321",
			"api_key":        "rzp_live_secret",
		})
		for _, leaked := range []string{"eyJ-secret-jwt", "112233445566", "654321", "rzp_live_secret"} {
			if strings.Contains(body, leaked) {
				t.Fatalf("Sentry payload leaked secret %q: %s", leaked, body)
			}
		}
		if !strings.Contains(body, "ten-viz") || !strings.Contains(body, "[REDACTED]") {
			t.Fatalf("unexpected Sentry payload: %s", body)
		}
	})
}
