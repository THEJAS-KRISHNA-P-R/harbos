package testkit_test

import (
	"testing"
	"time"

	"github.com/harbouros/backend/internal/modules/common"
	"github.com/harbouros/backend/internal/testkit"
)

func TestClockAndHarbourEnvInvariants(t *testing.T) {
	t0 := time.Date(2026, 6, 15, 1, 0, 0, 0, time.UTC)
	clk := testkit.NewClock(t0)
	if !clk.Now().Equal(t0) {
		t.Fatalf("expected %v, got %v", t0, clk.Now())
	}
	clk.Advance(90 * time.Minute)
	if !clk.Now().Equal(t0.Add(90 * time.Minute)) {
		t.Fatalf("unexpected clock after advance: %v", clk.Now())
	}
	clk.Set(t0)
	if !clk.Now().Equal(t0) {
		t.Fatalf("unexpected clock after set: %v", clk.Now())
	}

	testkit.AssertAppErr(t, common.ErrConflict("DUP", "duplicate"), 409, "DUP")

	env := testkit.NewEnv(t)
	h := env.SeedStandardHarbour("kit-check", "KIT")
	env.AssertLedgerInvariants(h.Tenant.TenantID)
}
