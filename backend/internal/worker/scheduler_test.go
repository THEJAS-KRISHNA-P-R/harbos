package worker_test

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/testkit"
	"github.com/harbouros/backend/internal/worker"
)

func TestSchedulerGraceSweepAndHousekeeping(t *testing.T) {
	ctx := context.Background()
	env := testkit.NewEnv(t)
	h := env.SeedStandardHarbour("sched-harbour", "SCH")

	now := time.Date(2026, 8, 15, 10, 0, 0, 0, time.UTC)
	env.Clock.Set(now)

	// Seed an overdue SaaS invoice past its grace period so the grace sweep suspends the tenant
	inv, err := env.Billing.GenerateMonthlySaaSInvoice(ctx, h.SuperAdminClaims.Sub, h.Tenant.TenantID, "2026-07")
	if err != nil {
		t.Fatalf("GenerateMonthlySaaSInvoice: %v", err)
	}
	if err := env.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE ledger.saas_invoices SET due_date = '2026-07-10', grace_until_date = '2026-07-20' WHERE saas_invoice_id = $1`, inv.SaaSInvoiceID)
		if err != nil {
			return err
		}
		// Seed an expired idempotency key to verify housekeeping cleanup
		_, err = tx.Exec(ctx, `
			INSERT INTO core.idempotency_keys (tenant_id, scope, key, request_hash, state, response_status, response_body, expires_at)
			VALUES ($1, 'test', 'expired-k1', 'h1', 'DONE', 200, '{}'::jsonb, $2)
		`, h.Tenant.TenantID, now.Add(-48*time.Hour))
		return err
	}); err != nil {
		t.Fatalf("seed overdue invoice + expired idempotency key: %v", err)
	}

	sched := worker.NewScheduler(env.Pools, env.Billing, nil)
	sched.Now = env.Clock.Now

	// 1. Housekeeping cleans up expired idempotency key under advisory lock
	hk, err := sched.RunHousekeeping(ctx)
	if err != nil {
		t.Fatalf("RunHousekeeping: %v", err)
	}
	if !hk.Acquired || hk.ExpiredIdempotency != 1 {
		t.Fatalf("expected acquired=true and ExpiredIdempotency=1, got %+v", hk)
	}

	// 2. Grace sweep suspends the tenant with overdue SaaS invoice
	gs, err := sched.RunBillingGraceSweep(ctx)
	if err != nil {
		t.Fatalf("RunBillingGraceSweep: %v", err)
	}
	if !gs.Acquired || gs.TenantsChecked < 1 || gs.Suspended != 1 {
		t.Fatalf("expected acquired=true and Suspended=1, got %+v", gs)
	}

	// 3. RunDueJobs respects cadence and does not immediately re-run on the same timestamp
	sched.GraceInterval = time.Hour
	sched.HousekeepingInterval = 15 * time.Minute
	if _, err := sched.RunDueJobs(ctx); err != nil {
		t.Fatalf("RunDueJobs first tick: %v", err)
	}
	didWork, err := sched.RunDueJobs(ctx)
	if err != nil {
		t.Fatalf("RunDueJobs immediate second tick: %v", err)
	}
	if didWork {
		t.Fatalf("expected immediate second tick within cadence to skip work")
	}
}
