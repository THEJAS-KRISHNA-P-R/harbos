package payouts_test

import (
	"context"
	"net/http"
	"strings"
	"testing"

	"github.com/harbouros/backend/internal/modules/auction"
	"github.com/harbouros/backend/internal/modules/lots"
	"github.com/harbouros/backend/internal/modules/payouts"
	"github.com/harbouros/backend/internal/testkit"
)

func TestPayoutsKYCVaultFileFormatsAndCompensatingReversal(t *testing.T) {
	env := testkit.NewEnv(t)
	h := env.SeedStandardHarbour("payout-harbour", "PYH")
	ctx := context.Background()

	// Sell 2 lots (one per fisherman) so both have positive payable balances
	for i, vesselID := range []string{h.Vessel1.VesselID, h.Vessel2.VesselID} {
		lot, err := env.Lots.WeighLot(ctx, h.WeigherClaims, lots.WeighLotInput{
			VesselID: vesselID, SpeciesID: h.Species.SpeciesID, TotalBoxes: 5, NetGrams: 50000, CoreTempC: 2.0,
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := env.Lots.InspectLot(ctx, h.InspectorClaims, lot.LotID, lots.InspectLotInput{Grade: "A_EXPORT"}); err != nil {
			t.Fatal(err)
		}
		if _, err := env.Auction.SetActiveLot(ctx, h.AuctioneerClaims, h.FloorA, lot.LotID, "PHYSICAL_SHOUT"); err != nil {
			t.Fatal(err)
		}
		if _, err := env.Auction.AllocateLot(ctx, h.AuctioneerClaims, lot.LotID, auction.AllocateLotInput{
			FloorID: h.FloorA, AuctioneerLicenceID: h.Licence.LicenceID, BuyerID: h.BuyerKL.BuyerID,
			BoxesAllocated: 5, PricePerKgPaise: 50000, IdempotencyKey: "py-sale-" + string(rune('a'+i)),
		}); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("blocks payout batch before beneficiary KYC is verified", func(t *testing.T) {
		_, err := env.Payouts.GeneratePayoutBatch(ctx, h.Accountant1, "FISHERMAN")
		testkit.AssertAppErr(t, err, http.StatusConflict, "NO_VERIFIED_PAYABLES")
	})

	t.Run("encrypts account number, blocks self-KYC, exports NEFT & NPCI NACH, and posts reversal on FAILED item", func(t *testing.T) {
		regAndVerify := func(fisherID, holder, acctNo string) {
			ba, err := env.Payouts.RegisterBankAccount(ctx, h.Accountant1, payouts.RegisterBankAccountInput{
				BeneficiaryType: "FISHERMAN", BeneficiaryEntityID: fisherID,
				HolderName: holder, BankName: "Federal Bank",
				AccountNumber: acctNo, IFSCCode: "FDRL0001234",
			})
			if err != nil || strings.Contains(ba.AccountMasked, acctNo[:6]) {
				t.Fatalf("RegisterBankAccount failed or leaked plaintext: err=%v ba=%+v", err, ba)
			}
			// Step 1: Primary verifier advances PENDING -> PENDING_SECOND_APPROVAL
			step1, err := env.Payouts.VerifyBankAccount(ctx, h.Accountant1, ba.BankAccountID, "DUAL_OPERATOR_MANUAL", "", "Primary passbook check")
			if err != nil || step1.VerificationStatus != "PENDING_SECOND_APPROVAL" {
				t.Fatalf("primary VerifyBankAccount failed: err=%v step1=%+v", err, step1)
			}
			// Self second-verification MUST fail with 403 TWO_PERSON_KYC_REQUIRED
			_, err = env.Payouts.VerifyBankAccount(ctx, h.Accountant1, ba.BankAccountID, "DUAL_OPERATOR_MANUAL", "", "self second check")
			testkit.AssertAppErr(t, err, http.StatusForbidden, "TWO_PERSON_KYC_REQUIRED")

			// Step 2: Second operator completes KYC -> VERIFIED
			ver, err := env.Payouts.VerifyBankAccount(ctx, h.Accountant2, ba.BankAccountID, "DUAL_OPERATOR_MANUAL", "", "Verified passbook")
			if err != nil || ver.VerificationStatus != "VERIFIED" {
				t.Fatalf("VerifyBankAccount failed: err=%v ver=%+v", err, ver)
			}
		}
		regAndVerify(h.Fisher1.FishermanID, "Rajan Fisher", "14500100112233")
		regAndVerify(h.Fisher2.FishermanID, "Suresh Fisher", "14500100445566")

		batch, err := env.Payouts.GeneratePayoutBatch(ctx, h.Accountant1, "FISHERMAN")
		if err != nil || len(batch.Items) != 2 {
			t.Fatalf("GeneratePayoutBatch failed: err=%v batch=%+v", err, batch)
		}

		// Verify NEFT CSV and NPCI NACH file exports decrypt beneficiary numbers server-side
		for _, format := range []string{"NEFT_CSV", "NPCI_NACH"} {
			fname, ct, body, err := env.Payouts.ExportPayoutFile(ctx, h.Accountant1, batch.BatchID, format)
			if err != nil || fname == "" || ct == "" || !strings.Contains(body, "14500100112233") || !strings.Contains(body, "FDRL0001234") {
				t.Fatalf("ExportPayoutFile(%s) failed: err=%v fname=%s body=%s", format, err, fname, body)
			}
		}

		// Reconcile: item 0 PAID, item 1 FAILED -> compensating PAYOUT_REVERSAL journal posted
		rec, err := env.Payouts.ReconcileItems(ctx, h.Accountant1, batch.BatchID, []payouts.ReconcileItemInput{
			{ItemID: batch.Items[0].ItemID, Status: "PAID", BankUTR: "FDRL202606150001"},
			{ItemID: batch.Items[1].ItemID, Status: "FAILED", FailureReason: "Dormant account"},
		})
		if err != nil || rec.LifecycleState != "RECONCILED" {
			t.Fatalf("ReconcileItems failed: err=%v rec=%+v", err, rec)
		}
		foundComp := false
		for _, it := range rec.Items {
			if it.ItemID == batch.Items[1].ItemID && it.CompensatingJrnID != nil && *it.CompensatingJrnID != "" {
				foundComp = true
			}
		}
		if !foundComp {
			t.Fatalf("expected CompensatingJrnID on failed item: %+v", rec.Items)
		}
		env.AssertLedgerInvariants(h.Tenant.TenantID)
	})
}
