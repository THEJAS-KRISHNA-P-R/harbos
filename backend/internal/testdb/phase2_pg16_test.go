package testdb_test

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/modules/auction"
	"github.com/harbouros/backend/internal/modules/common"
	"github.com/harbouros/backend/internal/modules/ledger"
	"github.com/harbouros/backend/internal/modules/lots"
	"github.com/harbouros/backend/internal/testkit"
)

func loadOrCreateBankAndBuyerAccounts(ctx context.Context, tx pgx.Tx, tenantID, buyerID string) (string, string, error) {
	var recAcc string
	if err := tx.QueryRow(ctx, `
		SELECT receivable_account_id FROM harbour.buyers WHERE buyer_id = $1 AND tenant_id = $2
	`, buyerID, tenantID).Scan(&recAcc); err != nil {
		return "", "", err
	}
	var bankAcc string
	if err := tx.QueryRow(ctx, `
		SELECT account_id FROM ledger.accounts WHERE tenant_id = $1 AND kind = 'BANK_CLEARING' LIMIT 1
	`, tenantID).Scan(&bankAcc); err != nil {
		bankAcc = common.NewID("acc-bank")
		if _, err := tx.Exec(ctx, `
			INSERT INTO ledger.accounts (account_id, tenant_id, kind, code, name_en, owner_entity_id, balance_paise)
			VALUES ($1,$2,'BANK_CLEARING','BANK-CLEARING','Nodal Bank Clearing',$2,0)
		`, bankAcc, tenantID); err != nil {
			return "", "", err
		}
	}
	return bankAcc, recAcc, nil
}

// TestPhase2_FencingTriggerRejectsExpiredLease proves via raw SQL that trg_allocations_fencing
// rejects expired leases (now() > lease_expires_at) even if fencing_token matches.
func TestPhase2_FencingTriggerRejectsExpiredLease(t *testing.T) {
	ctx := context.Background()
	env := testkit.NewEnv(t)
	h := env.SeedStandardHarbour("p2-fence", "P2F")

	lot, err := env.Lots.WeighLot(ctx, h.WeigherClaims, lots.WeighLotInput{
		VesselID: h.Vessel1.VesselID, SpeciesID: h.Species.SpeciesID, TotalBoxes: 5, NetGrams: 50000, CoreTempC: 2.0,
	})
	if err != nil {
		t.Fatalf("weigh lot: %v", err)
	}
	if _, err := env.Lots.InspectLot(ctx, h.InspectorClaims, lot.LotID, lots.InspectLotInput{Grade: "A_EXPORT"}); err != nil {
		t.Fatalf("inspect lot: %v", err)
	}

	var sessionID string
	if err := env.Pools.WithTenant(ctx, h.Tenant.TenantID, true, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT session_id FROM auction.sessions WHERE floor_id = $1`, h.FloorA).Scan(&sessionID)
	}); err != nil {
		t.Fatalf("load session: %v", err)
	}

	// Leader A acquires real DB-backed lease, then DB expiry is forced into the past
	lA, err := env.Auction.AcquireOrRenewLease(ctx, h.AuctioneerClaims, auction.LeaseRequest{
		SessionID: sessionID, DeviceID: "leader-A", LeaseTTLSec: 90,
	})
	if err != nil {
		t.Fatalf("acquire leader A: %v", err)
	}
	past := time.Now().UTC().Add(-5 * time.Minute).Format(time.RFC3339Nano)
	if err := env.Pools.WithTenant(ctx, h.Tenant.TenantID, false, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE auction.sessions SET lease_expires_at = $1 WHERE session_id = $2`, past, sessionID)
		return err
	}); err != nil {
		t.Fatalf("expire lease: %v", err)
	}

	// Raw SQL insert into auction.sale_allocations with matching token MUST fail trigger check!
	err = env.Pools.WithTenant(ctx, h.Tenant.TenantID, false, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			INSERT INTO auction.sale_allocations (
				allocation_id, tenant_id, lot_id, session_id, floor_id, buyer_id,
				auctioneer_user_id, auctioneer_licence_id, policy_id, idempotency_key, request_hash,
				fencing_token, boxes_allocated, grams_allocated, price_per_kg_paise,
				hammer_paise, total_commission_paise, fisherman_net_paise, bonus_escrow_paise,
				auctioneer_paise, hms_paise, coop_paise, harbouros_revenue_paise, gst_paise,
				buyer_payable_paise, auction_mode, created_at
			) VALUES (
				'alc_raw_exp', $1, $2, $3, $4, $5,
				$6, $7, 'pol_none', 'idem_raw_exp', 'hash_raw_exp',
				$8, 1, 10000, 40000,
				400000, 20000, 380000, 8000,
				4000, 4000, 4000, 0, 0,
				400000, 'PHYSICAL_SHOUT', $9
			)
		`, h.Tenant.TenantID, lot.LotID, sessionID, h.FloorA, h.BuyerKL.BuyerID,
			h.AuctioneerClaims.Sub, h.Licence.LicenceID, lA.FencingToken, time.Now().UTC().Format(time.RFC3339Nano))
		return err
	})
	if err == nil {
		t.Fatal("expected trg_allocations_fencing to reject expired lease on raw SQL INSERT")
	}

	// Leader B can acquire expired lease and receives strictly higher token
	lB, err := env.Auction.AcquireOrRenewLease(ctx, h.AuctioneerClaims, auction.LeaseRequest{
		SessionID: sessionID, DeviceID: "leader-B", LeaseTTLSec: 90,
	})
	if err != nil {
		t.Fatalf("acquire leader B: %v", err)
	}
	if lB.FencingToken != lA.FencingToken+1 {
		t.Fatalf("expected token increment %d -> %d, got %d", lA.FencingToken, lA.FencingToken+1, lB.FencingToken)
	}
}

// TestPhase2_WebhookQuarantineAndBankUTRUniqueness asserts migration 027 table privileges and unique index.
func TestPhase2_WebhookQuarantineAndBankUTRUniqueness(t *testing.T) {
	ctx := context.Background()
	env := testkit.NewEnv(t)
	h := env.SeedStandardHarbour("p2-utr", "P2U")

	// 1. harbour_platform may UPDATE payments.webhook_events but must NOT DELETE/TRUNCATE it
	tx, err := env.Pools.Platform.Begin(ctx)
	if err != nil {
		t.Fatalf("begin: %v", err)
	}
	if _, err := tx.Exec(ctx, `DELETE FROM payments.webhook_events`); err == nil {
		_ = tx.Rollback(ctx)
		t.Fatal("harbour_platform must NOT have DELETE on payments.webhook_events")
	}
	_ = tx.Rollback(ctx)

	// 2. Partial unique index on ledger.buyer_receipts(tenant_id, bank_utr) rejects duplicate UTR
	var dupErr error
	_ = env.Pools.WithTenant(ctx, h.Tenant.TenantID, false, func(tx pgx.Tx) error {
		bankAcc, recAcc, err := loadOrCreateBankAndBuyerAccounts(ctx, tx, h.Tenant.TenantID, h.BuyerKL.BuyerID)
		if err != nil {
			t.Fatalf("accounts: %v", err)
		}
		post := func(idemp, utr string) error {
			jid, err := ledger.PostBalancedJournalInTx(ctx, tx, ledger.PostJournalInput{
				TenantID: h.Tenant.TenantID, ReferenceType: "BUYER_RECEIPT", ReferenceID: idemp,
				Description: "test receipt", Now: time.Now().UTC(),
				Legs: []ledger.Leg{
					{AccountID: bankAcc, Direction: "D", AmountPaise: 10000},
					{AccountID: recAcc, Direction: "C", AmountPaise: 10000},
				},
			})
			if err != nil {
				return err
			}
			_, err = tx.Exec(ctx, `
				INSERT INTO ledger.buyer_receipts (
					receipt_id, tenant_id, buyer_id, amount_paise, payment_reference,
					bank_utr, idempotency_key, journal_id, recorded_by_user_id, created_at
				) VALUES ($1,$2,$3,10000,$4,$5,$6,$7,$8,$9)
			`, "rcp_"+idemp, h.Tenant.TenantID, h.BuyerKL.BuyerID, utr, utr, idemp, jid, h.Accountant1.Sub, time.Now().UTC())
			return err
		}
		if err := post("dup-utr-1", "HDFC2026DUP01"); err != nil {
			t.Fatalf("first receipt insert failed: %v", err)
		}
		dupErr = post("dup-utr-2", "HDFC2026DUP01")
		return dupErr
	})
	if dupErr == nil {
		t.Fatal("expected duplicate (tenant_id, bank_utr) insert to fail with unique violation")
	}
}

// TestPhase2_ReconciliationDetectsForgedReceipt injects an unbacked BUYER_RECEIPT journal and verifies
// payments.RunPaymentReconciliation flags DISCREPANCY with JournalsWithoutSource == 1.
func TestPhase2_ReconciliationDetectsForgedReceipt(t *testing.T) {
	ctx := context.Background()
	env := testkit.NewEnv(t)
	h := env.SeedStandardHarbour("p2-recon", "P2R")

	// Clean tenant reconciles OK
	okRes, err := env.Payments.RunPaymentReconciliation(ctx, h.Tenant.TenantID)
	if err != nil {
		t.Fatalf("clean reconciliation: %v", err)
	}
	if okRes.Status != "OK" || okRes.TotalDiscrepancies != 0 {
		t.Fatalf("expected clean OK reconciliation, got %+v", okRes)
	}

	// Inject a forged BUYER_RECEIPT journal with NO backing ledger.buyer_receipts row
	if err := env.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT set_config('app.tenant_id', $1, true)`, h.Tenant.TenantID); err != nil {
			return err
		}
		bankAcc, recAcc, err := loadOrCreateBankAndBuyerAccounts(ctx, tx, h.Tenant.TenantID, h.BuyerKL.BuyerID)
		if err != nil {
			return err
		}
		_, err = ledger.PostBalancedJournalInTx(ctx, tx, ledger.PostJournalInput{
			TenantID: h.Tenant.TenantID, ReferenceType: "BUYER_RECEIPT", ReferenceID: "forged-ref-1",
			Description: "Forged receipt journal", Now: time.Now().UTC(),
			Legs: []ledger.Leg{
				{AccountID: bankAcc, Direction: "D", AmountPaise: 500000},
				{AccountID: recAcc, Direction: "C", AmountPaise: 500000},
			},
		})
		return err
	}); err != nil {
		t.Fatalf("inject forged journal: %v", err)
	}

	badRes, err := env.Payments.RunPaymentReconciliation(ctx, h.Tenant.TenantID)
	if err != nil {
		t.Fatalf("discrepancy reconciliation: %v", err)
	}
	if badRes.Status != "DISCREPANCY" || badRes.JournalsWithoutSource != 1 {
		t.Fatalf("expected DISCREPANCY with JournalsWithoutSource=1, got %+v", badRes)
	}
}
