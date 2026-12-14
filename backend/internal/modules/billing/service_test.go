package billing_test

import (
	"context"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/harbouros/backend/internal/modules/auction"
	"github.com/harbouros/backend/internal/modules/billing"
	"github.com/harbouros/backend/internal/modules/lots"
	"github.com/harbouros/backend/internal/testkit"
)

func TestBillingConcurrentGapFreeGSTInvoicesPDFGSTR1AndSaaSGrace(t *testing.T) {
	env := testkit.NewEnv(t)
	h := env.SeedStandardHarbour("billing-harbour", "BLH")
	env.EnableHybridGSTPolicy(h.Tenant.TenantID)
	ctx := context.Background()

	// Create 3 allocations (2 KL intra-state, 1 TN inter-state)
	allocIDs := make([]string, 0, 3)
	for i, buyerID := range []string{h.BuyerKL.BuyerID, h.BuyerTN.BuyerID, h.BuyerKL.BuyerID} {
		lot, err := env.Lots.WeighLot(ctx, h.WeigherClaims, lots.WeighLotInput{
			VesselID: h.Vessel1.VesselID, SpeciesID: h.Species.SpeciesID, TotalBoxes: 5, NetGrams: 50000, CoreTempC: 2.0,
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
		alc, err := env.Auction.AllocateLot(ctx, h.AuctioneerClaims, lot.LotID, auction.AllocateLotInput{
			FloorID: h.FloorA, AuctioneerLicenceID: h.Licence.LicenceID, BuyerID: buyerID,
			BoxesAllocated: 5, PricePerKgPaise: 50000, IdempotencyKey: fmt.Sprintf("bl-alloc-%d", i),
		})
		if err != nil {
			t.Fatal(err)
		}
		allocIDs = append(allocIDs, alc.AllocationID)
	}

	t.Run("concurrent invoice issuance produces strictly gap-free per-FY sequence numbers and proper CGST/SGST vs IGST", func(t *testing.T) {
		var mu sync.Mutex
		var seqs []int
		var results []billing.AllocationDocumentsResult
		var wg sync.WaitGroup
		for _, aid := range allocIDs {
			wg.Add(1)
			go func(allocID string) {
				defer wg.Done()
				res, err := env.Billing.IssueFromAllocation(ctx, h.Accountant1, allocID)
				if err != nil {
					t.Errorf("IssueFromAllocation(%s) failed: %v", allocID, err)
					return
				}
				mu.Lock()
				results = append(results, res)
				if res.TaxInvoice != nil {
					seqs = append(seqs, res.TaxInvoice.SequenceNo)
				}
				mu.Unlock()
			}(aid)
		}
		wg.Wait()

		sort.Ints(seqs)
		if len(seqs) != 3 || seqs[0] != 1 || seqs[1] != 2 || seqs[2] != 3 {
			t.Fatalf("expected gap-free sequence [1,2,3], got %v", seqs)
		}
		var sawIntra, sawInter bool
		for _, r := range results {
			if r.BillOfSupply == nil || r.TaxInvoice == nil {
				t.Fatalf("expected both BillOfSupply and TaxInvoice: %+v", r)
			}
			if r.TaxInvoice.SupplyScope == "INTRA_STATE" && r.TaxInvoice.CGSTPaise > 0 && r.TaxInvoice.SGSTPaise > 0 && r.TaxInvoice.IGSTPaise == 0 {
				sawIntra = true
			}
			if r.TaxInvoice.SupplyScope == "INTER_STATE" && r.TaxInvoice.IGSTPaise > 0 && r.TaxInvoice.CGSTPaise == 0 {
				sawInter = true
			}
		}
		if !sawIntra || !sawInter {
			t.Fatalf("expected both INTRA_STATE (CGST+SGST) and INTER_STATE (IGST), sawIntra=%v sawInter=%v", sawIntra, sawInter)
		}

		// PDF and GSTR-1 CSV
		fname, pdf, err := env.Billing.RenderDocumentPDF(ctx, h.Tenant.TenantID, results[0].TaxInvoice.DocumentID)
		if err != nil || !strings.HasSuffix(fname, ".pdf") || !strings.HasPrefix(string(pdf), "%PDF-1.4") {
			t.Fatalf("RenderDocumentPDF failed: err=%v fname=%s", err, fname)
		}
		csv, err := env.Billing.ExportGSTR1CSV(ctx, h.Tenant.TenantID, "2026-06")
		if err != nil || !strings.Contains(csv, "GSTR1_Section") || !strings.Contains(csv, "NIL_EXEMPT_BOS") {
			t.Fatalf("ExportGSTR1CSV failed: err=%v csv=%s", err, csv)
		}
	})

	t.Run("Mode A SaaS billing blocks revenue share without legal signoff and enforces grace-period suspension", func(t *testing.T) {
		_, err := env.Billing.UpdateSubscription(ctx, h.SuperAdminClaims.Sub, h.Tenant.TenantID, billing.UpdateSubscriptionInput{
			CommercialMode: "INSTITUTIONAL_TECH_SHARE", MonthlyFeePaise: 2500000, GracePeriodDays: 10,
		})
		testkit.AssertAppErr(t, err, http.StatusUnprocessableEntity, "")

		inv, err := env.Billing.GenerateMonthlySaaSInvoice(ctx, h.SuperAdminClaims.Sub, h.Tenant.TenantID, "2026-06")
		if err != nil || inv.PaymentStatus != "UNPAID" {
			t.Fatalf("GenerateMonthlySaaSInvoice failed: err=%v inv=%+v", err, inv)
		}
		env.Clock.Advance(35 * 24 * time.Hour)
		st, err := env.Billing.EnforceGracePeriod(ctx, h.Tenant.TenantID)
		if err != nil || st != "SUSPENDED" {
			t.Fatalf("expected SUSPENDED after grace expiry, got err=%v st=%s", err, st)
		}
		tid, err := env.Billing.MarkSaaSInvoicePaid(ctx, h.SuperAdminClaims.Sub, inv.SaaSInvoiceID, "NEFT-SAAS-999")
		if err != nil || tid != h.Tenant.TenantID {
			t.Fatalf("MarkSaaSInvoicePaid failed: err=%v tid=%s", err, tid)
		}
	})
}
