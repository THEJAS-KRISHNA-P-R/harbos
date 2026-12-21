package gst

import (
	"math"
	"testing"
)

func TestComputeTaxSplitOverflowAndNegativeGuards(t *testing.T) {
	if _, err := ComputeTaxSplit(-1, 1800, "32", "32"); err == nil {
		t.Fatal("expected error for negative taxableValuePaise")
	}
	if _, err := ComputeTaxSplit(1000, -1, "32", "32"); err == nil {
		t.Fatal("expected error for negative gstRateBps")
	}
	if _, err := ComputeTaxSplit(math.MaxInt64, 1800, "32", "32"); err == nil {
		t.Fatal("expected overflow error when taxable + tax > MaxInt64")
	}
	if _, err := ComputeTaxSplit(math.MaxInt64, 20000, "32", "33"); err == nil {
		t.Fatal("expected overflow error when tax itself > MaxInt64")
	}
}

func FuzzComputeTaxSplitConservation(f *testing.F) {
	f.Add(int64(105), int64(1800), "32", "32")
	f.Add(int64(105), int64(1800), "32", "33")
	f.Add(int64(0), int64(500), "32", "32")
	f.Add(int64(99999999999), int64(2800), "27", "27")

	f.Fuzz(func(t *testing.T, taxable, rateBps int64, sup, pos string) {
		res, err := ComputeTaxSplit(taxable, rateBps, sup, pos)
		if err != nil {
			return
		}
		if res.CGSTPaise < 0 || res.SGSTPaise < 0 || res.IGSTPaise < 0 || res.TotalTaxPaise < 0 {
			t.Fatalf("negative tax component: %+v", res)
		}
		if res.CGSTPaise+res.SGSTPaise+res.IGSTPaise != res.TotalTaxPaise {
			t.Fatalf("tax components do not sum to totalTax: %+v", res)
		}
		if res.TaxableValuePaise+res.TotalTaxPaise != res.TotalInvoicePaise {
			t.Fatalf("invoice conservation failed: %+v", res)
		}
		if sup == pos {
			if res.SupplyScope != ScopeIntraState || res.IGSTPaise != 0 {
				t.Fatalf("intra-state invariant failed: %+v", res)
			}
			// Odd paisa remainder always goes to SGST
			if res.SGSTPaise < res.CGSTPaise || res.SGSTPaise-res.CGSTPaise > 1 {
				t.Fatalf("intra-state CGST/SGST split invariant failed: %+v", res)
			}
		} else {
			if res.SupplyScope != ScopeInterState || res.CGSTPaise != 0 || res.SGSTPaise != 0 {
				t.Fatalf("inter-state invariant failed: %+v", res)
			}
		}
	})
}
