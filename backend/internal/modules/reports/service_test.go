package reports_test

import (
	"bytes"
	"context"
	"net/http"
	"strings"
	"testing"

	"github.com/harbouros/backend/internal/modules/auction"
	"github.com/harbouros/backend/internal/modules/lots"
	"github.com/harbouros/backend/internal/testkit"
)

func TestReportsDateRangeRoleFilteringPaginationAndStreamingCSV(t *testing.T) {
	env := testkit.NewEnv(t)
	h := env.SeedStandardHarbour("reports-harbour", "RPH")
	ctx := context.Background()

	// Sale 1: Fisher1 -> BuyerKL; Sale 2: Fisher2 -> BuyerTN
	pairs := []struct {
		vesselID string
		buyerID  string
		idem     string
	}{
		{h.Vessel1.VesselID, h.BuyerKL.BuyerID, "rep-s1"},
		{h.Vessel2.VesselID, h.BuyerTN.BuyerID, "rep-s2"},
	}
	for _, p := range pairs {
		lot, err := env.Lots.WeighLot(ctx, h.WeigherClaims, lots.WeighLotInput{
			VesselID: p.vesselID, SpeciesID: h.Species.SpeciesID, TotalBoxes: 5, NetGrams: 50000, CoreTempC: 2.0,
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
			FloorID: h.FloorA, AuctioneerLicenceID: h.Licence.LicenceID, BuyerID: p.buyerID,
			BoxesAllocated: 5, PricePerKgPaise: 50000, IdempotencyKey: p.idem,
		}); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("rejects date range exceeding 92 business days", func(t *testing.T) {
		_, err := env.Reports.GetSalesReport(ctx, h.Accountant1, "2026-01-01", "2026-06-30", "", 50)
		testkit.AssertAppErr(t, err, http.StatusBadRequest, "")
	})

	t.Run("enforces SQL role filtering for FISHERMAN and BUYER vs ACCOUNTANT", func(t *testing.T) {
		acctPage, err := env.Reports.GetSalesReport(ctx, h.Accountant1, "2026-06-01", "2026-06-30", "", 10)
		if err != nil || len(acctPage.Items) != 2 {
			t.Fatalf("ACCOUNTANT expected 2 rows, got err=%v len=%d", err, len(acctPage.Items))
		}
		fisherPage, err := env.Reports.GetSalesReport(ctx, h.Fisher1Claims, "2026-06-01", "2026-06-30", "", 10)
		if err != nil || len(fisherPage.Items) != 1 || fisherPage.Items[0].BuyerName != "Kerala Marine Exports" {
			t.Fatalf("FISHERMAN expected 1 own row sold to Kerala Marine Exports, got err=%v items=%+v", err, fisherPage.Items)
		}
		buyerPage, err := env.Reports.GetSalesReport(ctx, h.BuyerKLClaims, "2026-06-01", "2026-06-30", "", 10)
		if err != nil || len(buyerPage.Items) != 1 || buyerPage.Items[0].BuyerName != "Kerala Marine Exports" {
			t.Fatalf("BUYER expected 1 own purchase, got err=%v items=%+v", err, buyerPage.Items)
		}
	})

	t.Run("paginates with keyset cursor and streams RFC-4180 CSV", func(t *testing.T) {
		p1, err := env.Reports.GetSalesReport(ctx, h.Accountant1, "2026-06-01", "2026-06-30", "", 1)
		if err != nil || len(p1.Items) != 1 || !p1.HasMore {
			t.Fatalf("page 1 unexpected: err=%v p=%+v", err, p1)
		}
		p2, err := env.Reports.GetSalesReport(ctx, h.Accountant1, "2026-06-01", "2026-06-30", p1.NextCursor, 10)
		if err != nil || len(p2.Items) != 1 || p2.Items[0].AllocationID == p1.Items[0].AllocationID {
			t.Fatalf("page 2 unexpected: err=%v p=%+v", err, p2)
		}

		var buf bytes.Buffer
		if err := env.Reports.StreamSalesReportCSV(ctx, h.Accountant1, "2026-06-01", "2026-06-30", &buf); err != nil {
			t.Fatalf("StreamSalesReportCSV failed: %v", err)
		}
		out := buf.String()
		if !strings.Contains(out, "Allocation_ID") || !strings.Contains(out, "Kerala Marine Exports") || !strings.Contains(out, "Tamil Nadu Seafoods") {
			t.Fatalf("unexpected streaming CSV output:\n%s", out)
		}
	})
}
