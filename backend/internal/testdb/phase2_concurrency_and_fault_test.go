package testdb_test

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/testkit"
)

// TestPhase2_RequestOTPGeneric200AndEqualizedTiming asserts unknown and registered phones both
// return the identical generic message and equalize execution duration >= 80ms.
func TestPhase2_RequestOTPGeneric200AndEqualizedTiming(t *testing.T) {
	ctx := context.Background()
	env := testkit.NewEnv(t)
	h := env.SeedStandardHarbour("p2-otp-eq", "OEQ")

	startUnknown := time.Now()
	resUnknown, err := env.Identity.RequestOTP(ctx, "+919999888777", "10.0.0.1")
	durUnknown := time.Since(startUnknown)
	if err != nil {
		t.Fatalf("unknown phone RequestOTP returned error: %v", err)
	}

	startKnown := time.Now()
	resKnown, err := env.Identity.RequestOTP(ctx, h.AdminClaims.PhoneE164, "10.0.0.2")
	durKnown := time.Since(startKnown)
	if err != nil {
		t.Fatalf("known phone RequestOTP returned error: %v", err)
	}

	if resUnknown.Message == "" || resUnknown.Message != resKnown.Message {
		t.Fatalf("generic message mismatch: unknown=%q known=%q", resUnknown.Message, resKnown.Message)
	}
	if resUnknown.DevOTP != "" {
		t.Fatalf("unknown phone must never generate DevOTP, got %q", resUnknown.DevOTP)
	}
	if durUnknown < 75*time.Millisecond || durKnown < 75*time.Millisecond {
		t.Fatalf("expected equalized OTP duration >= 80ms (allowing minor timer jitter): unknown=%v known=%v", durUnknown, durKnown)
	}
}

// TestPhase2_VerifyOTP20ParallelWrongGuesses proves single-tx FOR UPDATE + per-phone advisory lock
// serializes 20 concurrent wrong OTP guesses with strictly zero lost updates (attempts == 20 and
// failure rows == 20), and separately verifies lockout at default max_attempts=5 rejects the real OTP.
func TestPhase2_VerifyOTP20ParallelWrongGuesses(t *testing.T) {
	ctx := context.Background()
	env := testkit.NewEnv(t)
	h := env.SeedStandardHarbour("p2-otp-20", "O20")

	// Part A: 20 concurrent wrong guesses against a single challenge (raised max_attempts=25 so all 20 run)
	req, err := env.Identity.RequestOTP(ctx, h.AdminClaims.PhoneE164, "10.0.1.1")
	if err != nil || req.ChallengeID == "" || req.DevOTP == "" {
		t.Fatalf("RequestOTP failed: err=%v req=%+v", err, req)
	}
	if err := env.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE core.otp_challenges SET max_attempts = 25 WHERE challenge_id = $1`, req.ChallengeID)
		return err
	}); err != nil {
		t.Fatalf("raise max_attempts for concurrency count test: %v", err)
	}

	const workers = 20
	start := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(workers)
	for i := 0; i < workers; i++ {
		go func(idx int) {
			defer wg.Done()
			<-start
			badCode := "000000"
			if badCode == req.DevOTP {
				badCode = "999999"
			}
			_, _ = env.Identity.VerifyOTP(ctx, h.AdminClaims.PhoneE164, req.ChallengeID, badCode, "10.0.1.2")
		}(i)
	}
	close(start)
	wg.Wait()

	var attempts int
	var failRows int
	if err := env.Pools.WithPlatform(ctx, true, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx, `SELECT attempts FROM core.otp_challenges WHERE challenge_id = $1`, req.ChallengeID).Scan(&attempts); err != nil {
			return err
		}
		return tx.QueryRow(ctx, `SELECT COUNT(*) FROM core.otp_verify_failures WHERE phone_e164 = $1`, h.AdminClaims.PhoneE164).Scan(&failRows)
	}); err != nil {
		t.Fatalf("inspect otp counts: %v", err)
	}
	if attempts != workers {
		t.Fatalf("LOST UPDATE on otp_challenges.attempts: expected %d, got %d", workers, attempts)
	}
	if failRows != workers {
		t.Fatalf("expected exactly %d rows in core.otp_verify_failures, got %d", workers, failRows)
	}

	// Part B: default max_attempts=5 locks out cleanly and rejects even the valid OTP afterward.
	env.Clock.Advance(2 * time.Hour)
	req2, err := env.Identity.RequestOTP(ctx, h.Accountant1.PhoneE164, "10.0.2.1")
	if err != nil || req2.DevOTP == "" {
		t.Fatalf("RequestOTP part B failed: err=%v req=%+v", err, req2)
	}
	bad2 := "000000"
	if bad2 == req2.DevOTP {
		bad2 = "999999"
	}
	for i := 0; i < 5; i++ {
		if _, err := env.Identity.VerifyOTP(ctx, h.Accountant1.PhoneE164, req2.ChallengeID, bad2, "10.0.2.2"); err == nil {
			t.Fatalf("expected error on wrong guess %d", i+1)
		}
	}
	if _, err := env.Identity.VerifyOTP(ctx, h.Accountant1.PhoneE164, req2.ChallengeID, req2.DevOTP, "10.0.2.2"); err == nil {
		t.Fatal("expected valid OTP to be rejected after 5 failed attempts (locked out)")
	}
}

// TestPhase2_SwallowedErrorFailureInjection_Billing injects DB trigger failures into
// core.saas_subscriptions and core.tenants to verify MarkSaaSInvoicePaid and EnforceGracePeriod
// propagate errors instead of silently ignoring them.
func TestPhase2_SwallowedErrorFailureInjection_Billing(t *testing.T) {
	ctx := context.Background()
	env := testkit.NewEnv(t)
	h := env.SeedStandardHarbour("p2-bill-fault", "PBF")

	// Connect with owner URL so temporary failure-injection triggers can be created & dropped cleanly.
	ownerConn, err := pgx.Connect(ctx, env.Harness.PlatformURL)
	if err != nil {
		t.Fatalf("connect owner URL for trigger injection: %v", err)
	}
	defer ownerConn.Close(ctx)

	inv, err := env.Billing.GenerateMonthlySaaSInvoice(ctx, h.SuperAdminClaims.Sub, h.Tenant.TenantID, "2026-06")
	if err != nil {
		t.Fatalf("generate saas invoice: %v", err)
	}

	// Move subscription into GRACE_PERIOD so MarkSaaSInvoicePaid executes a real row UPDATE on core.saas_subscriptions.
	env.Clock.Advance(20 * 24 * time.Hour)
	if st, err := env.Billing.EnforceGracePeriod(ctx, h.Tenant.TenantID); err != nil || st != "GRACE_PERIOD" {
		t.Fatalf("expected GRACE_PERIOD before fault injection, got status=%s err=%v", st, err)
	}

	// 1. Inject failure on core.saas_subscriptions UPDATE during MarkSaaSInvoicePaid
	if _, err := ownerConn.Exec(ctx, `
		CREATE OR REPLACE FUNCTION core._test_fail_saas_sub() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			RAISE EXCEPTION 'injected_saas_sub_failure';
		END;
		$$;
		DROP TRIGGER IF EXISTS _trg_test_fail_saas_sub ON core.saas_subscriptions;
		CREATE TRIGGER _trg_test_fail_saas_sub BEFORE UPDATE ON core.saas_subscriptions
		FOR EACH ROW EXECUTE FUNCTION core._test_fail_saas_sub();
	`); err != nil {
		t.Fatalf("install saas_subscriptions fault trigger (ensure DATABASE_PLATFORM_URL_TEST is owner): %v", err)
	}
	defer func() {
		_, _ = ownerConn.Exec(ctx, `
			DROP TRIGGER IF EXISTS _trg_test_fail_saas_sub ON core.saas_subscriptions;
			DROP FUNCTION IF EXISTS core._test_fail_saas_sub();
			DROP TRIGGER IF EXISTS _trg_test_fail_tenant_suspend ON core.tenants;
			DROP FUNCTION IF EXISTS core._test_fail_tenant_suspend();
		`)
	}()

	if _, err := env.Billing.MarkSaaSInvoicePaid(ctx, h.SuperAdminClaims.Sub, inv.SaaSInvoiceID, "UTR-FAIL-SUB-01"); err == nil || !strings.Contains(err.Error(), "reactivate saas subscription") {
		t.Fatalf("expected MarkSaaSInvoicePaid to propagate saas_subscriptions error, got: %v", err)
	}

	// Confirm invoice payment_status rolled back cleanly (still OVERDUE, not PAID)
	var invStatus string
	if err := env.Pools.WithPlatform(ctx, true, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT payment_status FROM ledger.saas_invoices WHERE saas_invoice_id = $1`, inv.SaaSInvoiceID).Scan(&invStatus)
	}); err != nil {
		t.Fatalf("read invoice status: %v", err)
	}
	if invStatus != "OVERDUE" {
		t.Fatalf("expected invoice rollback to OVERDUE on subscription failure, got %s", invStatus)
	}

	// 2. Advance clock past grace period -> EnforceGracePeriod must propagate saas_subscriptions failure
	env.Clock.Advance(40 * 24 * time.Hour)
	if _, err := env.Billing.EnforceGracePeriod(ctx, h.Tenant.TenantID); err == nil || !strings.Contains(err.Error(), "suspend saas subscription") {
		t.Fatalf("expected EnforceGracePeriod to propagate saas_subscriptions error, got: %v", err)
	}

	// 3. Remove subscription trigger, inject failure on core.tenants suspend UPDATE
	if _, err := ownerConn.Exec(ctx, `
		DROP TRIGGER IF EXISTS _trg_test_fail_saas_sub ON core.saas_subscriptions;
		CREATE OR REPLACE FUNCTION core._test_fail_tenant_suspend() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			IF NEW.status = 'SUSPENDED' THEN
				RAISE EXCEPTION 'injected_tenant_suspend_failure';
			END IF;
			RETURN NEW;
		END;
		$$;
		DROP TRIGGER IF EXISTS _trg_test_fail_tenant_suspend ON core.tenants;
		CREATE TRIGGER _trg_test_fail_tenant_suspend BEFORE UPDATE ON core.tenants
		FOR EACH ROW EXECUTE FUNCTION core._test_fail_tenant_suspend();
	`); err != nil {
		t.Fatalf("install tenant suspend fault trigger: %v", err)
	}

	if _, err := env.Billing.EnforceGracePeriod(ctx, h.Tenant.TenantID); err == nil || !strings.Contains(err.Error(), "suspend overdue tenant") {
		t.Fatalf("expected EnforceGracePeriod to propagate tenant suspend error, got: %v", err)
	}
}
