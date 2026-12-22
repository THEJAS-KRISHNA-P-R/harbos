package testdb_test

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/modules/common"
	"github.com/harbouros/backend/internal/testkit"
)

// TestOperatorAccess_DBConstraintsAndTriggers verifies migration 028 enforces every security
// invariant inside PostgreSQL itself, independent of Go application code.
func TestOperatorAccess_DBConstraintsAndTriggers(t *testing.T) {
	ctx := context.Background()
	env := testkit.NewEnv(t)
	hA := env.SeedStandardHarbour("oa-pg-a", "OPA")
	hB := env.SeedStandardHarbour("oa-pg-b", "OPB")
	now := time.Now().UTC()

	var superID string
	err := env.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		superID = common.NewID("usr")
		_, err := tx.Exec(ctx, `
			INSERT INTO core.users (user_id, tenant_id, phone_e164, full_name, role, pin_code, is_active, preferred_locale)
			VALUES ($1, $2, '+919899000001', 'Super Operator', 'SUPER_ADMIN', '0000', true, 'en')
		`, superID, hA.TenantID)
		return err
	})
	if err != nil {
		t.Fatalf("seed super admin: %v", err)
	}

	insertPending := func(id, requester, scope string) {
		t.Helper()
		err := env.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
			_, err := tx.Exec(ctx, `
				INSERT INTO core.access_grants (id, tenant_id, requested_by, scope, reason, status, requested_at)
				VALUES ($1, $2, $3, $4, 'Legitimate support investigation for DB test.', 'PENDING', $5)
			`, id, hA.TenantID, requester, scope, now)
			return err
		})
		if err != nil {
			t.Fatalf("insert pending grant %s: %v", id, err)
		}
	}

	// 1. Self-approval rejected by CHECK constraint.
	gSelf := common.NewID("grt")
	insertPending(gSelf, hA.AdminClaims.Sub, "DATA_READ")
	err = env.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			UPDATE core.access_grants
			SET status = 'ACTIVE', approved_by = $2, approved_at = $3, expires_at = $4
			WHERE id = $1
		`, gSelf, hA.AdminClaims.Sub, now, now.Add(30*time.Minute))
		return err
	})
	if err == nil {
		t.Fatal("DB must reject self-approval")
	}

	// 2. Non-HARBOUR_ADMIN approver rejected by trigger.
	gNonAdmin := common.NewID("grt")
	insertPending(gNonAdmin, superID, "DATA_READ")
	err = env.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			UPDATE core.access_grants
			SET status = 'ACTIVE', approved_by = $2, approved_at = $3, expires_at = $4
			WHERE id = $1
		`, gNonAdmin, hA.AccountantClaims.Sub, now, now.Add(30*time.Minute))
		return err
	})
	if err == nil {
		t.Fatal("DB must reject non-HARBOUR_ADMIN approver")
	}

	// 3. Cross-tenant HARBOUR_ADMIN approver rejected by trigger.
	err = env.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			UPDATE core.access_grants
			SET status = 'ACTIVE', approved_by = $2, approved_at = $3, expires_at = $4
			WHERE id = $1
		`, gNonAdmin, hB.AdminClaims.Sub, now, now.Add(30*time.Minute))
		return err
	})
	if err == nil {
		t.Fatal("DB must reject cross-tenant HARBOUR_ADMIN approver")
	}

	// 4. Expiry > 60 minutes from approved_at rejected by CHECK constraint.
	err = env.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			UPDATE core.access_grants
			SET status = 'ACTIVE', approved_by = $2, approved_at = $3, expires_at = $4
			WHERE id = $1
		`, gNonAdmin, hA.AdminClaims.Sub, now, now.Add(61*time.Minute))
		return err
	})
	if err == nil {
		t.Fatal("DB must reject expires_at > approved_at + 60 minutes")
	}

	// 5. Valid approval succeeds; extending ACTIVE grant is rejected by trigger.
	exp := now.Add(30 * time.Minute)
	err = env.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			UPDATE core.access_grants
			SET status = 'ACTIVE', approved_by = $2, approved_at = $3, expires_at = $4
			WHERE id = $1
		`, gNonAdmin, hA.AdminClaims.Sub, now, exp)
		return err
	})
	if err != nil {
		t.Fatalf("valid approval failed: %v", err)
	}
	err = env.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			UPDATE core.access_grants SET expires_at = $2 WHERE id = $1
		`, gNonAdmin, now.Add(55*time.Minute))
		return err
	})
	if err == nil {
		t.Fatal("DB must reject extending an ACTIVE grant")
	}

	// 6. Second concurrent ACTIVE grant for same (tenant_id, requested_by, scope) rejected by unique index.
	gDup := common.NewID("grt")
	insertPending(gDup, superID, "DATA_READ")
	err = env.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			UPDATE core.access_grants
			SET status = 'ACTIVE', approved_by = $2, approved_at = $3, expires_at = $4
			WHERE id = $1
		`, gDup, hA.AdminClaims.Sub, now, now.Add(20*time.Minute))
		return err
	})
	if err == nil {
		t.Fatal("DB must reject second concurrent ACTIVE grant for same (tenant_id, requested_by, scope)")
	}

	// 7. RESTRICTIVE RLS backstop on harbour_app blocks SUPER_ADMIN without active grant and allows with active grant.
	noGrantCtx := common.WithGrantContext(ctx, common.GrantContext{ActorID: superID, ActorRole: "SUPER_ADMIN"})
	var countNoGrant int
	err = env.Pools.WithTenant(noGrantCtx, hA.TenantID, true, func(tx pgx.Tx) error {
		// Use a fresh SUPER_ADMIN actor with no active grant on LOT_WRITE / species write.
		return tx.QueryRow(ctx, `SELECT COUNT(*) FROM harbour.species WHERE tenant_id = $1`, hA.TenantID).Scan(&countNoGrant)
	})
	if err != nil {
		t.Fatalf("species query under active DATA_READ grant failed: %v", err)
	}
	if countNoGrant == 0 {
		t.Fatalf("expected RESTRICTIVE RLS to allow DATA_READ species read with active grant")
	}

	// Revoke gNonAdmin and confirm species returns 0 rows for SUPER_ADMIN on harbour_app pool.
	if err := env.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE core.access_grants SET status = 'REVOKED', revoked_at = $2, revoked_by = $3 WHERE id = $1`, gNonAdmin, now, hA.AdminClaims.Sub)
		return err
	}); err != nil {
		t.Fatalf("revoke grant: %v", err)
	}
	var countRevoked int
	if err := env.Pools.WithTenant(noGrantCtx, hA.TenantID, true, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT COUNT(*) FROM harbour.species WHERE tenant_id = $1`, hA.TenantID).Scan(&countRevoked)
	}); err != nil {
		t.Fatalf("query after revoke: %v", err)
	}
	if countRevoked != 0 {
		t.Fatalf("expected RESTRICTIVE RLS backstop to return 0 species rows for revoked SUPER_ADMIN, got %d", countRevoked)
	}
}
