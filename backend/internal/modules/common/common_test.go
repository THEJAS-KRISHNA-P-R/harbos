package common_test

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/harbouros/backend/internal/modules/common"
)

func TestAppErrorHelpersAndAsAppError(t *testing.T) {
	cases := []struct {
		name       string
		err        *common.AppError
		wantStatus int
		wantCode   string
	}{
		{"BadRequest", common.ErrBadRequest("BAD", "bad"), http.StatusBadRequest, "BAD"},
		{"Unauthorized", common.ErrUnauthorized("UNAUTH", "unauth"), http.StatusUnauthorized, "UNAUTH"},
		{"Forbidden", common.ErrForbidden("FORB", "forb"), http.StatusForbidden, "FORB"},
		{"NotFound", common.ErrNotFound("NF", "nf"), http.StatusNotFound, "NF"},
		{"Conflict", common.ErrConflict("CONF", "conf"), http.StatusConflict, "CONF"},
		{"TooMany", common.ErrTooMany("RL", "rl"), http.StatusTooManyRequests, "RL"},
		{"Unprocessable", common.ErrUnprocessable("UNP", "unp"), http.StatusUnprocessableEntity, "UNP"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ae, ok := common.AsAppError(tc.err)
			if !ok || ae.Status != tc.wantStatus || ae.Code != tc.wantCode {
				t.Fatalf("got ok=%v %+v, want status=%d code=%s", ok, ae, tc.wantStatus, tc.wantCode)
			}
			if !strings.Contains(ae.Error(), tc.wantCode) {
				t.Fatalf("Error() %q missing code %q", ae.Error(), tc.wantCode)
			}
		})
	}
}

func TestTenantRuntimeBusinessDateAndWritable(t *testing.T) {
	tr := common.TenantRuntime{
		TenantID: "ten-1",
		Timezone: "Asia/Kolkata",
		Status:   "ACTIVE",
	}
	if err := tr.AssertWritable(); err != nil {
		t.Fatalf("expected active tenant writable, got %v", err)
	}
	// 2026-06-14 19:00 UTC == 2026-06-15 00:30 IST
	utcTime := time.Date(2026, 6, 14, 19, 0, 0, 0, time.UTC)
	if got := tr.BusinessDate(utcTime); got != "2026-06-15" {
		t.Fatalf("expected 2026-06-15 IST, got %s", got)
	}

	for _, blocked := range []string{"SUSPENDED", "OFFBOARDED"} {
		t.Run("blocked_"+blocked, func(t *testing.T) {
			tr.Status = blocked
			err := tr.AssertWritable()
			ae, ok := common.AsAppError(err)
			if !ok || ae.Status != http.StatusForbidden {
				t.Fatalf("expected 403 for %s tenant, got %v", blocked, err)
			}
		})
	}
}

func TestNewIDAndSHA256Hex(t *testing.T) {
	seen := map[string]bool{}
	for i := 0; i < 100; i++ {
		id := common.NewID("lot")
		if !strings.HasPrefix(id, "lot_") || seen[id] {
			t.Fatalf("unexpected or duplicate ID: %s", id)
		}
		seen[id] = true
	}
	h := common.SHA256Hex("harbouros")
	if len(h) != 64 {
		t.Fatalf("expected 64-char sha256 hex, got %d", len(h))
	}
}
