package gst

import (
	"bytes"
	"strings"
	"testing"
)

func TestGSTINValidationAndTaxSplitAndPDF(t *testing.T) {
	// Valid Kerala GSTINs (mod-36 check verified against TS engine)
	if err := ValidateGSTIN("32AABCS9901K1ZB"); err != nil {
		t.Fatalf("expected valid GSTIN, got %v", err)
	}
	// Wrong check digit must fail
	if err := ValidateGSTIN("32AABCS9901K1Z8"); err == nil {
		t.Fatalf("expected GSTIN checksum mismatch")
	}

	// Financial year boundary: March 31 vs April 1
	fyMar, err := IndianFinancialYear("2026-03-31")
	if err != nil || fyMar != "2025-26" {
		t.Fatalf("expected 2025-26 for 2026-03-31, got %q (%v)", fyMar, err)
	}
	fyApr, err := IndianFinancialYear("2026-04-01")
	if err != nil || fyApr != "2026-27" {
		t.Fatalf("expected 2026-27 for 2026-04-01, got %q (%v)", fyApr, err)
	}

	// Intra-state Kerala -> CGST + SGST (exact penny conservation on odd tax)
	intra, err := ComputeTaxSplit(10005, 1800, "32", "32")
	if err != nil {
		t.Fatal(err)
	}
	if intra.SupplyScope != ScopeIntraState || intra.IGSTPaise != 0 || intra.CGSTPaise+intra.SGSTPaise != intra.TotalTaxPaise {
		t.Fatalf("unexpected intra-state split: %+v", intra)
	}

	// Inter-state Kerala -> Karnataka -> IGST only
	inter, err := ComputeTaxSplit(72000, 1800, "32", "29")
	if err != nil {
		t.Fatal(err)
	}
	if inter.SupplyScope != ScopeInterState || inter.CGSTPaise != 0 || inter.SGSTPaise != 0 || inter.IGSTPaise != 12960 {
		t.Fatalf("unexpected inter-state split: %+v", inter)
	}

	// PDF rendering starts with %PDF-1.4 and includes document number
	docNo := FormatDocumentNumber("VZJ", DocTaxInvoice, "2026-27", 1)
	if docNo != "TI/VZJ/26-27/000001" {
		t.Fatalf("unexpected doc number %q", docNo)
	}
	pdf := RenderPDF(PDFDocumentInput{
		DocType: DocTaxInvoice, DocumentNumber: docNo, BusinessDate: "2026-06-15",
		SupplierName: "Vizhinjam HMS", SupplierGSTIN: "32AAATV9901F1Z5",
		RecipientName: "Southern Pelagic", RecipientGSTIN: "32AABCS9901K1ZB",
		PlaceOfSupplyCode: "32", HSNSACCode: "996211", LineDescription: "Buyer auction fee",
		Split: intra,
	})
	if !bytes.HasPrefix(pdf, []byte("%PDF-1.4")) || !bytes.Contains(pdf, []byte(docNo)) {
		t.Fatalf("invalid PDF output")
	}

	// GSTR-1 CSV neutralizes formula injection
	csv := FormatGSTR1CSV([]GSTR1Record{{
		DocType: DocTaxInvoice, DocumentNumber: docNo, BusinessDate: "2026-06-15",
		RecipientGSTIN: "32AABCS9901K1ZB", RecipientName: "=CMD('calc')",
		PlaceOfSupplyStateCode: "32", SupplyScope: ScopeIntraState,
		HSNSACCode: "996211", GSTRateBps: 1800,
		TaxableValuePaise: 72000, CGSTPaise: 6480, SGSTPaise: 6480, TotalInvoicePaise: 84960,
	}})
	if !strings.Contains(csv, "'=CMD('calc')") {
		t.Fatalf("expected formula-injection neutralization in GSTR-1 CSV:\n%s", csv)
	}
}
