package testdb

import (
	"context"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
)

func TestRealPG16MigrationsAndStrictRLS(t *testing.T) {
	h := New(t)
	ctx := context.Background()

	// 1. Verify all 20 SQL migrations were applied and idempotent re-run applies 0.
	applied, total, err := h.ReRunMigrations(ctx)
	if err != nil {
		t.Fatalf("idempotent re-run failed: %v", err)
	}
	if total < 20 || applied != 0 {
		t.Fatalf("expected >=20 total and 0 newly applied, got applied=%d total=%d", applied, total)
	}

	// 2. Seed two tenants via platform pool.
	err = h.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			INSERT INTO core.tenants (
				tenant_id, slug, name_en, name_ml, centre_type, floor_enforcement,
				active_policy_id, hms_account_id, coop_pool_account_id,
				harbouros_revenue_account_id, gst_payable_account_id, short_code
			) VALUES
				('t-alpha', 'alpha', 'Alpha Harbour', 'ആൽഫ', 'KERALA_HARBOUR', 'BLOCK', 'pol-a', 'acc-hms-a', 'acc-coop-a', 'acc-rev-a', 'acc-gst-a', 'ALP'),
				('t-beta',  'beta',  'Beta Harbour',  'ബീറ്റ', 'KERALA_HARBOUR', 'BLOCK', 'pol-b', 'acc-hms-b', 'acc-coop-b', 'acc-rev-b', 'acc-gst-b', 'BET')
		`)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `
			INSERT INTO harbour.species (
				species_id, tenant_id, code, name_en, name_ml, scientific_name,
				floor_price_paise_per_kg, export_eligible, is_active
			) VALUES
				('sp-a', 't-alpha', 'SEER', 'Seer Fish', 'നെയ്മീൻ', 'Scomberomorus commerson', 40000, true, true),
				('sp-b', 't-beta',  'TUNA', 'Yellowfin Tuna', 'ചൂര', 'Thunnus albacares', 25000, true, true)
		`)
		return err
	})
	if err != nil {
		t.Fatalf("seed tenants: %v", err)
	}

	// 3. Prove harbour_app enforces FORCE RLS: t-alpha only sees sp-a, never sp-b!
	var seenIDs []string
	var currentRole string
	err = h.Pools.WithTenant(ctx, "t-alpha", true, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx, `SELECT current_user`).Scan(&currentRole); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT species_id FROM harbour.species ORDER BY species_id`)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				return err
			}
			seenIDs = append(seenIDs, id)
		}
		return rows.Err()
	})
	if err != nil {
		t.Fatalf("tenant query failed: %v", err)
	}
	if currentRole != "harbour_app" {
		t.Fatalf("expected current_user=harbour_app, got %q", currentRole)
	}
	if len(seenIDs) != 1 || seenIDs[0] != "sp-a" {
		t.Fatalf("RLS leak! expected [sp-a], got %v", seenIDs)
	}

	// 4. Prove empty tenant context returns 0 rows under fail-closed RLS.
	var emptyCount int
	if err := h.Pools.App.QueryRow(ctx, `SELECT count(*) FROM harbour.species`).Scan(&emptyCount); err != nil {
		t.Fatalf("empty context query failed: %v", err)
	}
	if emptyCount != 0 {
		t.Fatalf("expected 0 rows without app.tenant_id, got %d", emptyCount)
	}

	// 5. Prove cross-tenant INSERT is blocked by RLS WITH CHECK.
	err = h.Pools.WithTenant(ctx, "t-alpha", false, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			INSERT INTO harbour.species (
				species_id, tenant_id, code, name_en, name_ml, scientific_name,
				floor_price_paise_per_kg, export_eligible, is_active
			) VALUES ('sp-evil', 't-beta', 'EVIL', 'Evil', 'x', 'x', 1000, false, true)
		`)
		return err
	})
	if err == nil || !strings.Contains(strings.ToLower(err.Error()), "row-level security") {
		t.Fatalf("expected RLS violation on cross-tenant insert, got: %v", err)
	}
}

func TestLedgerAppendOnlyPrivileges(t *testing.T) {
	h := New(t)
	ctx := context.Background()

	// Verify neither harbour_app nor harbour_platform has UPDATE, DELETE, or TRUNCATE
	// on ledger.journals or ledger.entries (bypassrls role mode).
	err := h.Pools.WithPlatform(ctx, true, func(tx pgx.Tx) error {
		for _, role := range []string{"harbour_app", "harbour_platform"} {
			for _, tbl := range []string{"ledger.journals", "ledger.entries"} {
				for _, priv := range []string{"UPDATE", "DELETE", "TRUNCATE"} {
					var allowed bool
					if err := tx.QueryRow(ctx, `SELECT has_table_privilege($1, $2, $3)`, role, tbl, priv).Scan(&allowed); err != nil {
						return err
					}
					if allowed {
						t.Fatalf("role %s must NOT have %s privilege on %s", role, priv, tbl)
					}
				}
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("privilege check query failed: %v", err)
	}

	// Verify append-only triggers exist on both ledger tables.
	err = h.Pools.WithPlatform(ctx, true, func(tx pgx.Tx) error {
		want := []string{
			"trg_journals_immutable",
			"trg_entries_immutable",
			"trg_journals_no_truncate",
			"trg_entries_no_truncate",
		}
		for _, trig := range want {
			var exists bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = $1)`, trig).Scan(&exists); err != nil {
				return err
			}
			if !exists {
				t.Fatalf("expected append-only trigger %s to exist", trig)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("trigger check query failed: %v", err)
	}
}

