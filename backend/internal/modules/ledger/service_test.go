package ledger_test

import (
	"context"
	"net/http"
	"testing"

	"github.com/harbouros/backend/internal/modules/auction"
	"github.com/harbouros/backend/internal/modules/lots"
	"github.com/harbouros/backend/internal/testkit"
)

func TestLedgerChainReversalsAndKeysetListing(t *testing.T) {
	env := testkit.NewEnv(t)
	h := env.SeedStandardHarbour("ledger-harbour", "LDH")
	ctx := context.Background()

	// Create and sell a lot to produce a real Act 16 95/5 journal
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
	alloc, err := env.Auction.AllocateLot(ctx, h.AuctioneerClaims, lot.LotID, auction.AllocateLotInput{
		FloorID: h.FloorA, AuctioneerLicenceID: h.Licence.LicenceID, BuyerID: h.BuyerKL.BuyerID,
		BoxesAllocated: 10, PricePerKgPaise: 50000, IdempotencyKey: "ldg-alloc-1",
	})
	if err != nil {
		t.Fatal(err)
	}

	env.AssertLedgerInvariants(h.Tenant.TenantID)

	t.Run("dual-key reversal blocks self-approval and bad PIN, succeeds with valid supervisor PIN", func(t *testing.T) {
		// Same user cannot be both initiator and authorizer
		_, err := env.Ledger.ExecuteDualKeyReversal(ctx, h.Accountant1, alloc.JournalID, h.Accountant1.Sub, "445566", "Self reversal attempt")
		testkit.AssertAppErr(t, err, http.StatusForbidden, "")

		// Wrong PIN rejected
		_, err = env.Ledger.ExecuteDualKeyReversal(ctx, h.Accountant1, alloc.JournalID, h.AdminClaims.Sub, "000000", "Bad PIN reversal")
		testkit.AssertAppErr(t, err, http.StatusUnauthorized, "")

		// Valid second authorizer + PIN succeeds and keeps chain balanced & verified
		revID, err := env.Ledger.ExecuteDualKeyReversal(ctx, h.Accountant1, alloc.JournalID, h.AdminClaims.Sub, "998877", "Disputed weight ticket")
		if err != nil || revID == "" {
			t.Fatalf("ExecuteDualKeyReversal failed: err=%v revID=%s", err, revID)
		}
		env.AssertLedgerInvariants(h.Tenant.TenantID)

		// Double reversal of same journal rejected
		_, err = env.Ledger.ExecuteDualKeyReversal(ctx, h.Accountant1, alloc.JournalID, h.AdminClaims.Sub, "998877", "Duplicate reversal")
		testkit.AssertAppErr(t, err, http.StatusConflict, "")
	})

	t.Run("keyset pagination lists journals cleanly", func(t *testing.T) {
		p1, err := env.Ledger.ListJournals(ctx, h.Tenant.TenantID, "", 1)
		if err != nil || len(p1.Items) != 1 || !p1.HasMore {
			t.Fatalf("ListJournals page 1 unexpected: err=%v p=%+v", err, p1)
		}
		p2, err := env.Ledger.ListJournals(ctx, h.Tenant.TenantID, p1.NextCursor, 10)
		if err != nil || len(p2.Items) < 1 {
			t.Fatalf("ListJournals page 2 unexpected: err=%v p=%+v", err, p2)
		}
	})
}
