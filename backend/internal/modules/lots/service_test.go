package lots_test

import (
	"context"
	"net/http"
	"testing"

	"github.com/harbouros/backend/internal/modules/auction"
	"github.com/harbouros/backend/internal/modules/lots"
	"github.com/harbouros/backend/internal/testkit"
)

func TestLotsLifecycleVoidWithdrawWeightCorrectionAndPagination(t *testing.T) {
	env := testkit.NewEnv(t)
	h := env.SeedStandardHarbour("lots-harbour", "LTH")
	ctx := context.Background()

	weigh := func(boxes int, grams int64) lots.LotView {
		t.Helper()
		l, err := env.Lots.WeighLot(ctx, h.WeigherClaims, lots.WeighLotInput{
			VesselID: h.Vessel1.VesselID, SpeciesID: h.Species.SpeciesID,
			TotalBoxes: boxes, NetGrams: grams, CoreTempC: 2.0,
		})
		if err != nil {
			t.Fatalf("WeighLot failed: %v", err)
		}
		return l
	}

	t.Run("two-person VOIDED blocks self-approval and produces void tag", func(t *testing.T) {
		lot := weigh(5, 50000)
		req, err := env.Lots.RequestVoidLot(ctx, h.WeigherClaims, lot.LotID, "Duplicate box scan at pier 2")
		if err != nil || req.VoidRequestedBy == nil || *req.VoidRequestedBy == "" {
			t.Fatalf("RequestVoidLot failed: err=%v lot=%+v", err, req)
		}
		// Self-approval MUST fail with 403
		_, err = env.Lots.ApproveVoidLot(ctx, h.WeigherClaims, lot.LotID)
		testkit.AssertAppErr(t, err, http.StatusForbidden, "")

		// Second operator approves -> VOIDED + void reprint QR
		voided, err := env.Lots.ApproveVoidLot(ctx, h.AdminClaims, lot.LotID)
		if err != nil || voided.Status != "VOIDED" || voided.QRSignature == "" {
			t.Fatalf("ApproveVoidLot failed: err=%v lot=%+v", err, voided)
		}
	})

	t.Run("WITHDRAWN transitions cleanly and REJECTED_UNFIT blocks auction", func(t *testing.T) {
		l1 := weigh(4, 40000)
		wd, err := env.Lots.WithdrawLot(ctx, h.AdminClaims, l1.LotID, "Fisher opted for direct cold-storage")
		if err != nil || wd.Status != "WITHDRAWN" {
			t.Fatalf("WithdrawLot failed: err=%v lot=%+v", err, wd)
		}

		l2 := weigh(4, 40000)
		rej, err := env.Lots.InspectLot(ctx, h.InspectorClaims, l2.LotID, lots.InspectLotInput{Grade: "REJECTED_UNFIT", Notes: "Temp > 8C"})
		if err != nil || rej.Status != "REJECTED_UNFIT" {
			t.Fatalf("InspectLot REJECTED_UNFIT failed: err=%v lot=%+v", err, rej)
		}
		_, err = env.Auction.SetActiveLot(ctx, h.AuctioneerClaims, h.FloorA, l2.LotID, "PHYSICAL_SHOUT")
		testkit.AssertAppErr(t, err, http.StatusConflict, "")
	})

	t.Run("weight correction succeeds before sale and is blocked after allocation", func(t *testing.T) {
		lot := weigh(6, 60000)
		corr, err := env.Lots.CorrectWeight(ctx, h.AdminClaims, lot.LotID, 62500, "Recalibrated crane scale")
		if err != nil || corr.NetGrams != 62500 {
			t.Fatalf("CorrectWeight pre-sale failed: err=%v lot=%+v", err, corr)
		}
		if _, err := env.Lots.InspectLot(ctx, h.InspectorClaims, lot.LotID, lots.InspectLotInput{Grade: "A_EXPORT"}); err != nil {
			t.Fatalf("InspectLot failed: %v", err)
		}
		if _, err := env.Auction.SetActiveLot(ctx, h.AuctioneerClaims, h.FloorA, lot.LotID, "PHYSICAL_SHOUT"); err != nil {
			t.Fatalf("SetActiveLot failed: %v", err)
		}
		if _, err := env.Auction.AllocateLot(ctx, h.AuctioneerClaims, lot.LotID, auction.AllocateLotInput{
			FloorID: h.FloorA, AuctioneerLicenceID: h.Licence.LicenceID, BuyerID: h.BuyerKL.BuyerID,
			BoxesAllocated: 2, PricePerKgPaise: 50000, IdempotencyKey: "lots-wc-1",
		}); err != nil {
			t.Fatalf("AllocateLot failed: %v", err)
		}
		// Post-allocation weight correction MUST be blocked (409)
		_, err = env.Lots.CorrectWeight(ctx, h.AdminClaims, lot.LotID, 61000, "Late adjustment")
		testkit.AssertAppErr(t, err, http.StatusConflict, "")
	})

	t.Run("keyset pagination traverses all lots with SQL role scoping", func(t *testing.T) {
		for i := 0; i < 12; i++ {
			weigh(2, 20000)
		}
		seen := map[string]bool{}
		cursor := ""
		for {
			page, err := env.Lots.ListLots(ctx, h.AdminClaims, "", "2026-06-15", cursor, 5)
			if err != nil {
				t.Fatalf("ListLots failed: %v", err)
			}
			for _, it := range page.Items {
				if seen[it.LotID] {
					t.Fatalf("duplicate lot across keyset pages: %s", it.LotID)
				}
				seen[it.LotID] = true
			}
			if !page.HasMore {
				break
			}
			cursor = page.NextCursor
		}
		if len(seen) < 12 {
			t.Fatalf("expected >=12 lots across pages, got %d", len(seen))
		}
	})
}
