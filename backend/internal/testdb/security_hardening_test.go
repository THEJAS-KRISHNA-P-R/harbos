package testdb_test

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/harbouros/backend/internal/db"
	"github.com/harbouros/backend/internal/modules/ledger"
	"github.com/harbouros/backend/internal/modules/lots"
	"github.com/harbouros/backend/internal/testkit"
)

// TestA5_RoleOwnershipAndPrivilegeDenials verifies migration 023 (Option 1):
// harbour_platform owns zero objects, has no BYPASSRLS/GRANT OPTION/harbour_owner membership,
// cannot perform DDL/TRIGGER/ledger mutation/schema_migrations writes, and still executes
// legitimate cross-tenant operations (webhook receipt, billing invoice, outbox, housekeeping).
func TestA5_RoleOwnershipAndPrivilegeDenials(t *testing.T) {
	ctx := context.Background()
	env := testkit.NewEnv(t)
	h := env.SeedStandardHarbour("a5-harbour", "A5H")

	// 1. Catalog invariants on harbour_platform
	if err := env.Pools.WithPlatform(ctx, true, func(tx pgx.Tx) error {
		var bypass bool
		if err := tx.QueryRow(ctx, `SELECT rolbypassrls FROM pg_roles WHERE rolname = 'harbour_platform'`).Scan(&bypass); err != nil {
			return err
		}
		if bypass {
			t.Fatalf("harbour_platform must NOT have BYPASSRLS")
		}

		var ownerMember bool
		if err := tx.QueryRow(ctx, `SELECT pg_has_role('harbour_platform', 'harbour_owner', 'MEMBER')`).Scan(&ownerMember); err != nil {
			return err
		}
		if ownerMember {
			t.Fatalf("harbour_platform must NOT be a member of harbour_owner")
		}

		var ownedTables, ownedFuncs, ownedSchemas int
		if err := tx.QueryRow(ctx, `
			SELECT COUNT(*) FROM pg_class c
			JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE n.nspname = ANY($1) AND pg_get_userbyid(c.relowner) = 'harbour_platform'
		`, db.AllDomainSchemas).Scan(&ownedTables); err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `
			SELECT COUNT(*) FROM pg_proc p
			JOIN pg_namespace n ON n.oid = p.pronamespace
			WHERE n.nspname = ANY($1) AND pg_get_userbyid(p.proowner) = 'harbour_platform'
		`, db.AllDomainSchemas).Scan(&ownedFuncs); err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `
			SELECT COUNT(*) FROM pg_namespace
			WHERE nspname = ANY($1) AND pg_get_userbyid(nspowner) = 'harbour_platform'
		`, db.AllDomainSchemas).Scan(&ownedSchemas); err != nil {
			return err
		}
		if ownedTables != 0 || ownedFuncs != 0 || ownedSchemas != 0 {
			t.Fatalf("harbour_platform must own 0 objects, got tables=%d funcs=%d schemas=%d", ownedTables, ownedFuncs, ownedSchemas)
		}

		var grantable int
		if err := tx.QueryRow(ctx, `
			SELECT COUNT(*) FROM information_schema.table_privileges
			WHERE grantee = 'harbour_platform' AND table_schema = ANY($1) AND is_grantable = 'YES'
		`, db.AllDomainSchemas).Scan(&grantable); err != nil {
			return err
		}
		if grantable != 0 {
			t.Fatalf("harbour_platform must have 0 GRANT OPTION table privileges, got %d", grantable)
		}
		return nil
	}); err != nil {
		t.Fatalf("catalog audit: %v", err)
	}

	// 2. Negative permission tests executed AS harbour_platform and AS harbour_app
	forbiddenForBoth := []struct {
		name string
		sql  string
	}{
		{"disable_trigger_entries", `ALTER TABLE ledger.entries DISABLE TRIGGER ALL`},
		{"drop_trigger_entries", `DROP TRIGGER trg_entries_immutable ON ledger.entries`},
		{"alter_table_journals", `ALTER TABLE ledger.journals ADD COLUMN evil_col text`},
		{"no_force_rls", `ALTER TABLE ledger.journals NO FORCE ROW LEVEL SECURITY`},
		{"grant_on_journals", `GRANT UPDATE ON ledger.journals TO PUBLIC`},
		{"update_journals", `UPDATE ledger.journals SET description = 'tampered'`},
		{"delete_journals", `DELETE FROM ledger.journals`},
		{"truncate_journals", `TRUNCATE TABLE ledger.journals`},
		{"update_entries", `UPDATE ledger.entries SET amount_paise = 1`},
		{"delete_entries", `DELETE FROM ledger.entries`},
		{"truncate_entries", `TRUNCATE TABLE ledger.entries`},
		{"write_schema_migrations", `INSERT INTO core.schema_migrations (version, checksum) VALUES ('999_evil.sql', 'deadbeef')`},
	}

	for _, role := range []string{"harbour_platform", "harbour_app"} {
		for _, tc := range forbiddenForBoth {
			t.Run(role+"/"+tc.name, func(t *testing.T) {
				tx, err := env.Pools.Platform.Begin(ctx)
				if err != nil {
					t.Fatalf("begin: %v", err)
				}
				defer func() { _ = tx.Rollback(ctx) }()
				if _, err := tx.Exec(ctx, "SET LOCAL ROLE "+role); err != nil {
					t.Fatalf("SET LOCAL ROLE %s: %v", role, err)
				}
				if _, err := tx.Exec(ctx, tc.sql); err == nil {
					t.Fatalf("expected role %s to be denied %q, but it succeeded", role, tc.sql)
				}
			})
		}
	}

	// 3. Legitimate harbour_platform flows succeed end-to-end
	tx, err := env.Pools.Platform.Begin(ctx)
	if err != nil {
		t.Fatalf("begin platform legit tx: %v", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `SET LOCAL ROLE harbour_platform`); err != nil {
		t.Fatalf("SET LOCAL ROLE harbour_platform: %v", err)
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO payments.webhook_events (webhook_event_id, tenant_id, provider, provider_event_id, event_type, payload_hash, processing_status)
		VALUES ('wh_a5_1', $1, 'razorpay', 'evt_a5_1', 'payment.captured', 'hash123', 'PROCESSED')
	`, h.Tenant.TenantID); err != nil {
		t.Fatalf("platform webhook insert failed: %v", err)
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO sync.outbox_events (event_id, tenant_id, channel, recipient, template_code, payload_json, status, created_at)
		VALUES ('out_a5_1', $1, 'SMS', '+919800000001', 'LOT_SOLD', '{}', 'PENDING', '2026-08-15T00:00:00Z')
	`, h.Tenant.TenantID); err != nil {
		t.Fatalf("platform outbox insert failed: %v", err)
	}
	if _, err := tx.Exec(ctx, `UPDATE sync.outbox_events SET status = 'DISPATCHED' WHERE event_id = 'out_a5_1'`); err != nil {
		t.Fatalf("platform outbox update failed: %v", err)
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO core.idempotency_keys (tenant_id, scope, key, request_hash, state, response_status, response_body, expires_at)
		VALUES ($1, 'test', 'hk_a5_1', 'h', 'DONE', 200, '{}'::jsonb, '2020-01-01T00:00:00Z')
	`, h.Tenant.TenantID); err != nil {
		t.Fatalf("platform idempotency insert failed: %v", err)
	}
	if _, err := tx.Exec(ctx, `DELETE FROM core.idempotency_keys WHERE key = 'hk_a5_1'`); err != nil {
		t.Fatalf("platform housekeeping delete failed: %v", err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatalf("commit platform legit tx: %v", err)
	}
}

// TestB1_BalanceAuditViewRespectsRLS verifies security_invoker = true on ledger.v_journal_balance_audit.
func TestB1_BalanceAuditViewRespectsRLS(t *testing.T) {
	ctx := context.Background()
	env := testkit.NewEnv(t)
	hA := env.SeedStandardHarbour("b1-tenant-a", "B1A")
	hB := env.SeedStandardHarbour("b1-tenant-b", "B1B")

	postOne := func(tenantID, desc string) {
		if err := env.Pools.WithTenant(ctx, tenantID, false, func(tx pgx.Tx) error {
			accts, err := twoAccounts(ctx, tx, tenantID)
			if err != nil {
				return err
			}
			_, err = ledger.PostBalancedJournalInTx(ctx, tx, ledger.PostJournalInput{
				TenantID: tenantID, ReferenceType: "TEST", ReferenceID: desc, Description: desc,
				Legs: []ledger.Leg{
					{AccountID: accts[0], Direction: "D", AmountPaise: 5000},
					{AccountID: accts[1], Direction: "C", AmountPaise: 5000},
				},
				Now: time.Date(2026, 8, 15, 1, 0, 0, 0, time.UTC),
			})
			return err
		}); err != nil {
			t.Fatalf("postOne(%s): %v", tenantID, err)
		}
	}
	postOne(hA.Tenant.TenantID, "j-a")
	postOne(hB.Tenant.TenantID, "j-b")

	if err := env.Pools.WithTenant(ctx, hA.Tenant.TenantID, true, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT tenant_id FROM ledger.v_journal_balance_audit`)
		if err != nil {
			return err
		}
		defer rows.Close()
		var count int
		for rows.Next() {
			var tid string
			if err := rows.Scan(&tid); err != nil {
				return err
			}
			if tid != hA.Tenant.TenantID {
				t.Fatalf("RLS leak in v_journal_balance_audit: tenant %s saw row from %s", hA.Tenant.TenantID, tid)
			}
			count++
		}
		if count == 0 {
			t.Fatalf("expected at least 1 audit row for tenant A")
		}
		return rows.Err()
	}); err != nil {
		t.Fatalf("query v_journal_balance_audit: %v", err)
	}
}

// TestB2_ExportTenantDataIsolationAndNoSecrets asserts tenant A export contains zero tenant B records,
// includes all newly added tables, and never leaks PIN hashes or encrypted bank secrets.
func TestB2_ExportTenantDataIsolationAndNoSecrets(t *testing.T) {
	ctx := context.Background()
	env := testkit.NewEnv(t)
	hA := env.SeedStandardHarbour("b2-tenant-a", "B2A")
	hB := env.SeedStandardHarbour("b2-tenant-b", "B2B")

	exp, err := env.Tenancy.ExportTenantData(ctx, hA.Tenant.TenantID)
	if err != nil {
		t.Fatalf("ExportTenantData: %v", err)
	}
	raw, err := json.Marshal(exp)
	if err != nil {
		t.Fatalf("marshal export: %v", err)
	}
	text := string(raw)
	if strings.Contains(text, hB.Tenant.TenantID) {
		t.Fatalf("tenant A export leaked tenant B ID %s", hB.Tenant.TenantID)
	}
	for _, forbidden := range []string{
		"pin_code",
		"supervisor_pin_hash",
		"account_number_ciphertext",
		"account_number_hash",
		"qr_token",
		"qr_signature",
	} {
		if strings.Contains(text, `"`+forbidden+`"`) {
			t.Fatalf("tenant export leaked forbidden field %q", forbidden)
		}
	}
	for _, requiredKey := range []string{
		"beneficiaryBankAccounts",
		"buyerReceipts",
		"payoutBatches",
		"payoutBatchItems",
		"gstDocuments",
		"gstDocumentLines",
		"paymentIntents",
		"webhookEvents",
		"anchorEvents",
	} {
		if _, ok := exp[requiredKey]; !ok {
			t.Fatalf("tenant export missing expected collection %q", requiredKey)
		}
	}
}

// TestB4_PoolMaxConns2ConcurrentIsolation runs 200 concurrent interleaved reads & writes
// for 2 tenants over a harbour_app pool strictly capped at pool_max_conns=2.
func TestB4_PoolMaxConns2ConcurrentIsolation(t *testing.T) {
	ctx := context.Background()
	env := testkit.NewEnv(t)
	hA := env.SeedStandardHarbour("b4-tenant-a", "B4A")
	hB := env.SeedStandardHarbour("b4-tenant-b", "B4B")

	smallURL := env.Harness.AppURL
	if !strings.Contains(smallURL, "pool_max_conns=") {
		sep := "?"
		if strings.Contains(smallURL, "?") {
			sep = "&"
		}
		smallURL += sep + "pool_max_conns=2"
	}
	cfg, err := pgxpool.ParseConfig(smallURL)
	if err != nil {
		t.Fatalf("parse small pool URL: %v", err)
	}
	cfg.MaxConns = 2
	smallPool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatalf("connect small pool: %v", err)
	}
	defer smallPool.Close()

	pools := &db.Pools{App: smallPool, Read: smallPool, Platform: env.Pools.Platform}

	var wg sync.WaitGroup
	errCh := make(chan error, 200)
	for i := 0; i < 200; i++ {
		wg.Add(1)
		tenant := hA.Tenant.TenantID
		vesselID := hA.Vessel1.VesselID
		fisherID := hA.Fisher1.FishermanID
		speciesID := hA.Species.SpeciesID
		if i%2 == 1 {
			tenant = hB.Tenant.TenantID
			vesselID = hB.Vessel1.VesselID
			fisherID = hB.Fisher1.FishermanID
			speciesID = hB.Species.SpeciesID
		}
		go func(idx int, tid, vid, fid, sid string) {
			defer wg.Done()
			if idx%3 == 0 {
				if err := pools.WithTenant(ctx, tid, false, func(tx pgx.Tx) error {
					lid := fmt.Sprintf("lot_b4_%s_%d", tid[:6], idx)
					_, err := tx.Exec(ctx, `
						INSERT INTO auction.lots (
							lot_id, tenant_id, lot_code, vessel_id, fisherman_id, species_id,
							total_boxes, available_boxes, net_grams, available_grams, qr_signature, status, created_at
						) VALUES ($1,$2,$3,$4,$5,$6,5,5,50000,50000,'sig','OPEN_FOR_AUCTION','2026-08-15T00:00:00Z')
					`, lid, tid, lid, vid, fid, sid)
					return err
				}); err != nil {
					errCh <- fmt.Errorf("write %d: %w", idx, err)
					return
				}
			}
			if err := pools.WithTenant(ctx, tid, true, func(tx pgx.Tx) error {
				rows, err := tx.Query(ctx, `SELECT tenant_id FROM auction.lots`)
				if err != nil {
					return err
				}
				defer rows.Close()
				for rows.Next() {
					var got string
					if err := rows.Scan(&got); err != nil {
						return err
					}
					if got != tid {
						return fmt.Errorf("CROSS-TENANT READ on conn pool=2: bound=%s got=%s", tid, got)
					}
				}
				return rows.Err()
			}); err != nil {
				errCh <- fmt.Errorf("read %d: %w", idx, err)
			}
		}(i, tenant, vesselID, fisherID, speciesID)
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}
}

// TestC_DBEnforcedDoubleEntryNegative tests raw-SQL unbalanced/orphan/mismatched journals
// fail at COMMIT under BOTH harbour_app and harbour_platform.
func TestC_DBEnforcedDoubleEntryNegative(t *testing.T) {
	ctx := context.Background()
	env := testkit.NewEnv(t)
	h := env.SeedStandardHarbour("c-double-entry", "CDE")

	var acctA, acctB string
	if err := env.Pools.WithTenant(ctx, h.Tenant.TenantID, true, func(tx pgx.Tx) error {
		accts, err := twoAccounts(ctx, tx, h.Tenant.TenantID)
		if err != nil {
			return err
		}
		acctA, acctB = accts[0], accts[1]
		return nil
	}); err != nil {
		t.Fatalf("get accounts: %v", err)
	}

	for _, role := range []string{"harbour_app", "harbour_platform"} {
		cases := []struct {
			name string
			fn   func(tx pgx.Tx, jid string) error
		}{
			{
				name: "orphan_zero_entries",
				fn: func(tx pgx.Tx, jid string) error {
					_, err := tx.Exec(ctx, `
						INSERT INTO ledger.journals (journal_id, tenant_id, reference_type, reference_id, description, total_amount_paise, created_at)
						VALUES ($1, $2, 'TEST', 'r1', 'orphan', 1000, '2026-08-15T00:00:00Z')
					`, jid, h.Tenant.TenantID)
					return err
				},
			},
			{
				name: "unbalanced_debit_ne_credit",
				fn: func(tx pgx.Tx, jid string) error {
					if _, err := tx.Exec(ctx, `
						INSERT INTO ledger.journals (journal_id, tenant_id, reference_type, reference_id, description, total_amount_paise, created_at)
						VALUES ($1, $2, 'TEST', 'r2', 'unbal', 1000, '2026-08-15T00:00:00Z')
					`, jid, h.Tenant.TenantID); err != nil {
						return err
					}
					if _, err := tx.Exec(ctx, `
						INSERT INTO ledger.entries (entry_id, tenant_id, journal_id, entry_seq, account_id, direction, amount_paise, prev_row_hash, row_hash, created_at)
						VALUES ($1, $2, $3, 9001, $4, 'D', 1000, $6, $7, '2026-08-15T00:00:00Z'),
						       ($5, $2, $3, 9002, $8, 'C', 900,  $7, $9, '2026-08-15T00:00:00Z')
					`, jid+"_1", h.Tenant.TenantID, jid, acctA, jid+"_2", strings.Repeat("a", 64), strings.Repeat("b", 64), acctB, strings.Repeat("c", 64)); err != nil {
						return err
					}
					return nil
				},
			},
			{
				name: "balanced_ne_header_total",
				fn: func(tx pgx.Tx, jid string) error {
					if _, err := tx.Exec(ctx, `
						INSERT INTO ledger.journals (journal_id, tenant_id, reference_type, reference_id, description, total_amount_paise, created_at)
						VALUES ($1, $2, 'TEST', 'r3', 'mismatch', 2000, '2026-08-15T00:00:00Z')
					`, jid, h.Tenant.TenantID); err != nil {
						return err
					}
					if _, err := tx.Exec(ctx, `
						INSERT INTO ledger.entries (entry_id, tenant_id, journal_id, entry_seq, account_id, direction, amount_paise, prev_row_hash, row_hash, created_at)
						VALUES ($1, $2, $3, 9101, $4, 'D', 1000, $6, $7, '2026-08-15T00:00:00Z'),
						       ($5, $2, $3, 9102, $8, 'C', 1000, $7, $9, '2026-08-15T00:00:00Z')
					`, jid+"_1", h.Tenant.TenantID, jid, acctA, jid+"_2", strings.Repeat("d", 64), strings.Repeat("e", 64), acctB, strings.Repeat("f", 64)); err != nil {
						return err
					}
					return nil
				},
			},
		}

		for _, tc := range cases {
			t.Run(role+"/"+tc.name, func(t *testing.T) {
				tx, err := env.Pools.Platform.Begin(ctx)
				if err != nil {
					t.Fatalf("begin: %v", err)
				}
				defer func() { _ = tx.Rollback(ctx) }()
				if _, err := tx.Exec(ctx, "SET LOCAL ROLE "+role); err != nil {
					t.Fatalf("set role: %v", err)
				}
				if _, err := tx.Exec(ctx, `SELECT set_config('app.tenant_id', $1, true)`, h.Tenant.TenantID); err != nil {
					t.Fatalf("set tenant_id: %v", err)
				}
				jid := "jrn_neg_" + role + "_" + tc.name
				execErr := tc.fn(tx, jid)
				commitErr := execErr
				if commitErr == nil {
					commitErr = tx.Commit(ctx)
				}
				if commitErr == nil {
					t.Fatalf("expected %s/%s to fail at COMMIT, but it succeeded", role, tc.name)
				}
			})
		}
	}
}

// TestD_ConcurrentHashChainAndForkRejected posts 50 concurrent balanced journals on one tenant
// chain, verifies zero gaps/duplicates via VerifyChain, and asserts a raw-SQL fork fails UNIQUE.
func TestD_ConcurrentHashChainAndForkRejected(t *testing.T) {
	ctx := context.Background()
	env := testkit.NewEnv(t)
	h := env.SeedStandardHarbour("d-chain-50", "DC5")

	var acctA, acctB string
	if err := env.Pools.WithTenant(ctx, h.Tenant.TenantID, true, func(tx pgx.Tx) error {
		accts, err := twoAccounts(ctx, tx, h.Tenant.TenantID)
		if err != nil {
			return err
		}
		acctA, acctB = accts[0], accts[1]
		return nil
	}); err != nil {
		t.Fatalf("get accounts: %v", err)
	}

	const n = 50
	var wg sync.WaitGroup
	errCh := make(chan error, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			err := env.Pools.WithTenant(ctx, h.Tenant.TenantID, false, func(tx pgx.Tx) error {
				_, err := ledger.PostBalancedJournalInTx(ctx, tx, ledger.PostJournalInput{
					TenantID:      h.Tenant.TenantID,
					ReferenceType: "CONC_TEST",
					ReferenceID:   fmt.Sprintf("ref-%d", idx),
					Description:   fmt.Sprintf("concurrent journal %d", idx),
					Legs: []ledger.Leg{
						{AccountID: acctA, Direction: "D", AmountPaise: int64(1000 + idx)},
						{AccountID: acctB, Direction: "C", AmountPaise: int64(1000 + idx)},
					},
					Now: time.Date(2026, 8, 15, 2, 0, 0, 0, time.UTC).Add(time.Duration(idx) * time.Second),
				})
				return err
			})
			if err != nil {
				errCh <- err
			}
		}(i)
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatalf("concurrent journal post failed: %v", err)
	}

	env.AssertLedgerInvariants(h.Tenant.TenantID)

	// Attempt raw-SQL hash-chain fork reusing an existing (tenant_id, prev_row_hash)
	err = env.Pools.WithTenant(ctx, h.Tenant.TenantID, false, func(tx pgx.Tx) error {
		var existingPrev string
		if err := tx.QueryRow(ctx, `SELECT prev_row_hash FROM ledger.entries WHERE tenant_id = $1 AND entry_seq = 2`, h.Tenant.TenantID).Scan(&existingPrev); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO ledger.journals (journal_id, tenant_id, reference_type, reference_id, description, total_amount_paise, created_at)
			VALUES ('jrn_fork', $1, 'FORK', 'f1', 'fork attempt', 1000, '2026-08-15T05:00:00Z')
		`, h.Tenant.TenantID); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `
			INSERT INTO ledger.entries (entry_id, tenant_id, journal_id, entry_seq, account_id, direction, amount_paise, prev_row_hash, row_hash, created_at)
			VALUES ('ent_fork_1', $1, 'jrn_fork', 9991, $2, 'D', 1000, $4, $5, '2026-08-15T05:00:00Z'),
			       ('ent_fork_2', $1, 'jrn_fork', 9992, $3, 'C', 1000, $5, $6, '2026-08-15T05:00:00Z')
		`, h.Tenant.TenantID, acctA, acctB, existingPrev, strings.Repeat("1", 64), strings.Repeat("2", 64))
		return err
	})
	if err == nil {
		t.Fatalf("expected raw-SQL fork reusing prev_row_hash to fail UNIQUE constraint")
	}
}

// TestE_FencingAndRequestHashConstraints verifies DB-level composite FK, fail-closed fencing trigger,
// and request_hash NOT NULL on auction.sale_allocations.
func TestE_FencingAndRequestHashConstraints(t *testing.T) {
	ctx := context.Background()
	env := testkit.NewEnv(t)
	h := env.SeedStandardHarbour("e-fencing", "EFT")

	lot, err := env.Lots.WeighLot(ctx, h.WeigherClaims, lots.WeighLotInput{
		VesselID: h.Vessel1.VesselID, SpeciesID: h.Species.SpeciesID, TotalBoxes: 5, NetGrams: 50000, CoreTempC: 1.5,
	})
	if err != nil {
		t.Fatalf("WeighLot: %v", err)
	}

	var sessionID string
	var fencingToken int
	if err := env.Pools.WithTenant(ctx, h.Tenant.TenantID, true, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT session_id, fencing_token FROM auction.sessions WHERE tenant_id = $1 LIMIT 1`, h.Tenant.TenantID).Scan(&sessionID, &fencingToken)
	}); err != nil {
		t.Fatalf("fetch session: %v", err)
	}

	badCases := []struct {
		name      string
		sessionID string
		token     int
		reqHash   *string
	}{
		{"zero_fencing_token", sessionID, 0, ptrStr("h1")},
		{"stale_fencing_token", sessionID, fencingToken - 1, ptrStr("h2")},
		{"missing_session_id", "nonexistent_session", fencingToken, ptrStr("h3")},
		{"null_request_hash", sessionID, fencingToken, nil},
	}
	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			err := env.Pools.WithTenant(ctx, h.Tenant.TenantID, false, func(tx pgx.Tx) error {
				_, err := tx.Exec(ctx, `
					INSERT INTO auction.sale_allocations (
						allocation_id, tenant_id, lot_id, allocation_seq, session_id, auction_mode,
						policy_id, auctioneer_licence_id, buyer_id, boxes_allocated, grams_allocated,
						price_per_kg_paise, hammer_paise, buyer_payable_paise, fisherman_net_paise,
						bonus_escrow_paise, auctioneer_paise, hms_net_paise, coop_net_paise,
						harbouros_revenue_paise, gst_paise, idempotency_key, request_hash,
						fencing_token, journal_id, created_at
					) VALUES (
						$1, $2, $3, 1, $4, 'PHYSICAL_SHOUT',
						'pol_1', $5, $6, 1, 10000,
						50000, 500000, 500000, 475000,
						10000, 5000, 5000, 5000,
						0, 0, $7, $8,
						$9, 'jrn_dummy', '2026-08-15T00:00:00Z'
					)
				`, "alc_"+tc.name, h.Tenant.TenantID, lot.LotID, tc.sessionID, h.Licence.LicenceID, h.BuyerKL.BuyerID, "idem_"+tc.name, tc.reqHash, tc.token)
				return err
			})
			if err == nil {
				t.Fatalf("expected %s to fail DB constraint/trigger, but INSERT succeeded", tc.name)
			}
		})
	}
}

func twoAccounts(ctx context.Context, tx pgx.Tx, tenantID string) ([2]string, error) {
	var out [2]string
	rows, err := tx.Query(ctx, `SELECT account_id FROM ledger.accounts WHERE tenant_id = $1 ORDER BY account_id LIMIT 2`, tenantID)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	i := 0
	for rows.Next() && i < 2 {
		if err := rows.Scan(&out[i]); err != nil {
			return out, err
		}
		i++
	}
	if i < 2 {
		return out, fmt.Errorf("expected at least 2 accounts for tenant %s, got %d", tenantID, i)
	}
	return out, rows.Err()
}

func ptrStr(s string) *string { return &s }
