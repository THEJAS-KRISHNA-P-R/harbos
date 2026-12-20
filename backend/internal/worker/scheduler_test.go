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

func TestSchedulerUnsoldSweepDryRunAndLive(t *testing.T) {
	ctx := context.Background()
	env := testkit.NewEnv(t)
	h := env.SeedStandardHarbour("unsold-harbour", "UNS")

	// Set clock to next IST business day so lots weighed yesterday are eligible for carry-over.
	day1 := time.Date(2026, 8, 14, 1, 0, 0, 0, time.UTC)
	day2 := time.Date(2026, 8, 15, 1, 0, 0, 0, time.UTC)
	env.Clock.Set(day1)

	var lotOpenID, lotPartialID, lotSoldID string
	if err := env.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		var err error
		lotOpenID = "lot_unsold_open"
		lotPartialID = "lot_unsold_partial"
		lotSoldID = "lot_already_sold"
		_, err = tx.Exec(ctx, `
			INSERT INTO auction.lots (
				lot_id, tenant_id, lot_code, vessel_id, fisherman_id, species_id,
				total_boxes, available_boxes, net_grams, available_grams,
				qr_signature, status, business_date, created_at
			) VALUES
			($1, $4, 'LOT-O', $5, $6, $7, 10, 10, 100000, 100000, 'sig-o', 'OPEN_FOR_AUCTION', '2026-08-14', '2026-08-14T01:00:00Z'),
			($2, $4, 'LOT-P', $5, $6, $7, 10, 4,  100000, 40000,  'sig-p', 'PARTIALLY_SOLD',   '2026-08-14', '2026-08-14T01:00:00Z'),
			($3, $4, 'LOT-S', $5, $6, $7, 10, 0,  100000, 0,      'sig-s', 'FULLY_SOLD',       '2026-08-14', '2026-08-14T01:00:00Z')
		`, lotOpenID, lotPartialID, lotSoldID, h.Tenant.TenantID, h.Vessel1.VesselID, h.Fisher1.FishermanID, h.Species.SpeciesID)
		return err
	}); err != nil {
		t.Fatalf("seed lots: %v", err)
	}

	env.Clock.Set(day2)
	sched := worker.NewScheduler(env.Pools, env.Billing, nil)
	sched.Now = env.Clock.Now

	if !sched.UnsoldSweepDryRun {
		t.Fatalf("expected NewScheduler to default UnsoldSweepDryRun=true")
	}

	// 1. Dry-run mode counts BOTH OPEN_FOR_AUCTION and PARTIALLY_SOLD (2 lots), mutates ZERO rows!
	hkDry, err := sched.RunHousekeeping(ctx)
	if err != nil {
		t.Fatalf("RunHousekeeping dry-run: %v", err)
	}
	if !hkDry.Acquired || hkDry.CarriedOverUnsoldLots != 2 {
		t.Fatalf("expected dry-run count=2, got %+v", hkDry)
	}
	var mutated int
	if err := env.Pools.WithPlatform(ctx, true, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT COUNT(*) FROM auction.lots WHERE tenant_id = $1 AND unsold_resolution IS NOT NULL`, h.Tenant.TenantID).Scan(&mutated)
	}); err != nil {
		t.Fatalf("check dry-run mutations: %v", err)
	}
	if mutated != 0 {
		t.Fatalf("expected 0 mutated rows in dry-run mode, got %d", mutated)
	}

	// 2. Live mode updates ONLY OPEN_FOR_AUCTION and PARTIALLY_SOLD to CARRY_OVER.
	sched.UnsoldSweepDryRun = false
	hkLive, err := sched.RunHousekeeping(ctx)
	if err != nil {
		t.Fatalf("RunHousekeeping live: %v", err)
	}
	if !hkLive.Acquired || hkLive.CarriedOverUnsoldLots != 2 {
		t.Fatalf("expected live count=2, got %+v", hkLive)
	}
	if err := env.Pools.WithPlatform(ctx, true, func(tx pgx.Tx) error {
		var openRes, partialRes, soldRes *string
		if err := tx.QueryRow(ctx, `SELECT unsold_resolution FROM auction.lots WHERE lot_id = $1`, lotOpenID).Scan(&openRes); err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `SELECT unsold_resolution FROM auction.lots WHERE lot_id = $1`, lotPartialID).Scan(&partialRes); err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `SELECT unsold_resolution FROM auction.lots WHERE lot_id = $1`, lotSoldID).Scan(&soldRes); err != nil {
			return err
		}
		if openRes == nil || *openRes != "CARRY_OVER" {
			t.Fatalf("expected lotOpen CARRY_OVER, got %v", openRes)
		}
		if partialRes == nil || *partialRes != "CARRY_OVER" {
			t.Fatalf("expected lotPartial CARRY_OVER, got %v", partialRes)
		}
		if soldRes != nil {
			t.Fatalf("expected fully sold lot unsold_resolution to remain NULL, got %v", *soldRes)
		}
		return nil
	}); err != nil {
		t.Fatalf("verify live carry-over rows: %v", err)
	}
}

