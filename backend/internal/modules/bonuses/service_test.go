package bonuses_test

import (
	"context"
	"net/http"
	"testing"

	"github.com/harbouros/backend/internal/modules/auction"
	"github.com/harbouros/backend/internal/modules/lots"
	"github.com/harbouros/backend/internal/testkit"
)

func TestBonusEscrowReleaseTwoPersonApprovalAndStatutoryReport(t *testing.T) {
	env := testkit.NewEnv(t)
	h := env.SeedStandardHarbour("bonus-harbour", "BNH")
	ctx := context.Background()

	// Before any sales, escrow balance is zero -> InitiateRelease MUST return 409
	_, err := env.Bonuses.InitiateRelease(ctx, h.Accountant1, "Onam 2026", 2026, 8)
	testkit.AssertAppErr(t, err, http.StatusConflict, "")

	// Complete a sale to accrue 2% Act 16 §16(3)(c) bonus escrow
	lot, err := env.Lots.WeighLot(ctx, h.WeigherClaims, lots.WeighLotInput{
		VesselID: h.Vessel1.VesselID, SpeciesID: h.Species.SpeciesID, TotalBoxes: 10, NetGrams: 100000, CoreTempC: 2.0,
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
		BoxesAllocated: 10, PricePerKgPaise: 50000, IdempotencyKey: "bn-sale-1",
	}); err != nil {
		t.Fatal(err)
	}

	// Gross = 100kg * 50000 = 5,000,000 paise -> Act 16 §17(4) 0.75% bonus escrow = 37,500 paise
	rel, err := env.Bonuses.InitiateRelease(ctx, h.Accountant1, "Annual Onam Bonus 2026", 2026, 8)
	if err != nil || rel.Status != "PENDING_SECOND_APPROVAL" || rel.TotalAmountPaise != 37500 {
		t.Fatalf("InitiateRelease unexpected: err=%v rel=%+v", err, rel)
	}

	// Self-approval blocked (403)
	_, err = env.Bonuses.ApproveRelease(ctx, h.Accountant1, rel.ReleaseID, "Self approve")
	testkit.AssertAppErr(t, err, http.StatusForbidden, "")

	// Second approver releases escrow to fisherman payable ledger
	approved, err := env.Bonuses.ApproveRelease(ctx, h.AdminClaims, rel.ReleaseID, "Board Resolution #12")
	if err != nil || approved.Status != "APPROVED_PAID" || approved.JournalID == nil || *approved.JournalID == "" {
		t.Fatalf("ApproveRelease failed: err=%v approved=%+v", err, approved)
	}

	rep, err := env.Bonuses.GetStatutoryReport(ctx, h.Tenant.TenantID, rel.ReleaseID)
	if err != nil || rep.TotalAmountPaise != 37500 || len(rep.Items) != 1 {
		t.Fatalf("GetStatutoryReport failed: err=%v rep=%+v", err, rep)
	}
	env.AssertLedgerInvariants(h.Tenant.TenantID)
}
