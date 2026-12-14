package auction_test

import (
	"context"
	"fmt"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/harbouros/backend/internal/modules/auction"
	"github.com/harbouros/backend/internal/modules/lots"
	"github.com/harbouros/backend/internal/testkit"
)

func TestAuctionMultiFloorBidsDutchRaceAndOversellGuard(t *testing.T) {
	env := testkit.NewEnv(t)
	h := env.SeedStandardHarbour("auction-harbour", "AUH")
	ctx := context.Background()

	// Create second floor B for parallel multi-floor testing
	floorB, err := env.Auction.CreateFloor(ctx, h.AdminClaims, auction.CreateFloorInput{
		FloorCode: "PIT-B", NameEn: "South Jetty Pit B",
	})
	if err != nil {
		t.Fatalf("CreateFloor B failed: %v", err)
	}

	weighAndInspect := func(vesselID string, boxes int) lots.LotView {
		t.Helper()
		l, err := env.Lots.WeighLot(ctx, h.WeigherClaims, lots.WeighLotInput{
			VesselID: vesselID, SpeciesID: h.Species.SpeciesID, TotalBoxes: boxes, NetGrams: int64(boxes) * 10000, CoreTempC: 2.0,
		})
		if err != nil {
			t.Fatal(err)
		}
		l, err = env.Lots.InspectLot(ctx, h.InspectorClaims, l.LotID, lots.InspectLotInput{Grade: "A_EXPORT"})
		if err != nil {
			t.Fatal(err)
		}
		return l
	}

	t.Run("enforces uninspected lot, non-active lot, floor-price BLOCK, and min-increment bid rules", func(t *testing.T) {
		uninspected, err := env.Lots.WeighLot(ctx, h.WeigherClaims, lots.WeighLotInput{
			VesselID: h.Vessel1.VesselID, SpeciesID: h.Species.SpeciesID, TotalBoxes: 4, NetGrams: 40000, CoreTempC: 2.0,
		})
		if err != nil {
			t.Fatal(err)
		}
		// Bid on uninspected/non-active lot rejected
		_, err = env.Auction.PlaceBid(ctx, h.BuyerKLClaims, auction.PlaceBidInput{
			FloorID: h.FloorA, LotID: uninspected.LotID, BuyerID: h.BuyerKL.BuyerID, BoxesRequested: 4, PricePerKgPaise: 50000,
		})
		if err == nil {
			t.Fatal("expected error bidding on uninspected non-active lot")
		}

		lot := weighAndInspect(h.Vessel1.VesselID, 5)
		if _, err := env.Auction.SetActiveLot(ctx, h.AuctioneerClaims, h.FloorA, lot.LotID, "HYBRID_REMOTE"); err != nil {
			t.Fatal(err)
		}
		// Below floor price (40000) under BLOCK -> rejected
		_, err = env.Auction.PlaceBid(ctx, h.BuyerKLClaims, auction.PlaceBidInput{
			FloorID: h.FloorA, LotID: lot.LotID, BuyerID: h.BuyerKL.BuyerID, BoxesRequested: 5, PricePerKgPaise: 35000,
		})
		testkit.AssertAppErr(t, err, http.StatusUnprocessableEntity, "")

		// Valid opening bid
		if _, err := env.Auction.PlaceBid(ctx, h.BuyerKLClaims, auction.PlaceBidInput{
			FloorID: h.FloorA, LotID: lot.LotID, BuyerID: h.BuyerKL.BuyerID, BoxesRequested: 5, PricePerKgPaise: 45000,
		}); err != nil {
			t.Fatalf("opening bid failed: %v", err)
		}
		// Below minimum increment (45100 < 45000+500) -> rejected
		_, err = env.Auction.PlaceBid(ctx, h.BuyerKLClaims, auction.PlaceBidInput{
			FloorID: h.FloorA, LotID: lot.LotID, BuyerID: h.BuyerTN.BuyerID, BoxesRequested: 5, PricePerKgPaise: 45100,
		})
		testkit.AssertAppErr(t, err, http.StatusUnprocessableEntity, "")

		// Hammer mismatch without override reason -> rejected; with reason -> succeeds
		_, err = env.Auction.AllocateLot(ctx, h.AuctioneerClaims, lot.LotID, auction.AllocateLotInput{
			FloorID: h.FloorA, AuctioneerLicenceID: h.Licence.LicenceID, BuyerID: h.BuyerKL.BuyerID,
			BoxesAllocated: 5, PricePerKgPaise: 46000, IdempotencyKey: "auc-mismatch-1",
		})
		testkit.AssertAppErr(t, err, http.StatusConflict, "")

		if _, err := env.Auction.AllocateLot(ctx, h.AuctioneerClaims, lot.LotID, auction.AllocateLotInput{
			FloorID: h.FloorA, AuctioneerLicenceID: h.Licence.LicenceID, BuyerID: h.BuyerKL.BuyerID,
			BoxesAllocated: 5, PricePerKgPaise: 46000, HammerOverrideReason: "Auctioneer confirmed voice bid at pier", IdempotencyKey: "auc-override-1",
		}); err != nil {
			t.Fatalf("audited hammer override failed: %v", err)
		}
	})

	t.Run("10-goroutine concurrent Dutch stop race awards exactly 1 winner at server-computed price", func(t *testing.T) {
		lot := weighAndInspect(h.Vessel2.VesselID, 6)
		if _, err := env.Auction.SetActiveLot(ctx, h.AuctioneerClaims, floorB.FloorID, lot.LotID, "DUTCH_CLOCK"); err != nil {
			t.Fatal(err)
		}
		if _, err := env.Auction.StartDutchClock(ctx, h.AuctioneerClaims, auction.StartDutchInput{
			FloorID: floorB.FloorID, LotID: lot.LotID, StartPricePaise: 80000, StepPaise: 5000, IntervalSec: 10,
		}); err != nil {
			t.Fatalf("StartDutchClock failed: %v", err)
		}
		// Advance server clock by 20s -> server price MUST be 80000 - 2*5000 = 70000 (ignoring tampered ClientPriceHint)
		env.Clock.Advance(20 * time.Second)

		var wins atomic.Int32
		var winningPrice atomic.Int64
		var wg sync.WaitGroup
		for i := 0; i < 10; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				buyerID := h.BuyerKL.BuyerID
				if idx%2 == 1 {
					buyerID = h.BuyerTN.BuyerID
				}
				res, err := env.Auction.StopDutchClock(ctx, h.BuyerKLClaims, auction.StopDutchInput{
					FloorID: floorB.FloorID, BuyerID: buyerID, BoxesRequested: 6, ClientPriceHint: 1,
				})
				if err == nil {
					wins.Add(1)
					winningPrice.Store(res.ServerComputedPricePaise)
				}
			}(i)
		}
		wg.Wait()
		if wins.Load() != 1 || winningPrice.Load() != 70000 {
			t.Fatalf("expected exactly 1 Dutch winner at 70000 paise, got wins=%d price=%d", wins.Load(), winningPrice.Load())
		}
	})

	t.Run("10-way concurrent allocation race on 5 boxes sells exactly 5 with zero oversell", func(t *testing.T) {
		lot := weighAndInspect(h.Vessel1.VesselID, 5)
		if _, err := env.Auction.SetActiveLot(ctx, h.AuctioneerClaims, h.FloorA, lot.LotID, "PHYSICAL_SHOUT"); err != nil {
			t.Fatal(err)
		}
		var okCount atomic.Int32
		var wg sync.WaitGroup
		for i := 0; i < 10; i++ {
			wg.Add(1)
			go func(n int) {
				defer wg.Done()
				_, err := env.Auction.AllocateLot(ctx, h.AuctioneerClaims, lot.LotID, auction.AllocateLotInput{
					FloorID: h.FloorA, AuctioneerLicenceID: h.Licence.LicenceID, BuyerID: h.BuyerKL.BuyerID,
					BoxesAllocated: 1, PricePerKgPaise: 50000, IdempotencyKey: fmt.Sprintf("race-box-%d", n),
				})
				if err == nil {
					okCount.Add(1)
				}
			}(i)
		}
		wg.Wait()
		if okCount.Load() != 5 {
			t.Fatalf("expected exactly 5 winning allocations (0 oversell), got %d", okCount.Load())
		}
		env.AssertLedgerInvariants(h.Tenant.TenantID)
	})

	t.Run("session close summarises unsold boxes per tenant policy", func(t *testing.T) {
		unsoldLot := weighAndInspect(h.Vessel2.VesselID, 3)
		flr, err := env.Auction.SetActiveLot(ctx, h.AuctioneerClaims, h.FloorA, unsoldLot.LotID, "PHYSICAL_SHOUT")
		if err != nil {
			t.Fatal(err)
		}
		sum, err := env.Auction.CloseSession(ctx, h.AdminClaims, flr.SessionID)
		if err != nil || sum.UnsoldBoxCount < 3 {
			t.Fatalf("CloseSession unsold summary unexpected: err=%v sum=%+v", err, sum)
		}
	})
}
