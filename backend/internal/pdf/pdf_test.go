package pdf

import (
	"bytes"
	"fmt"
	"strings"
	"testing"
)

func TestRenderSignedDocumentProducesValidMultiPagePDFWithSignature(t *testing.T) {
	rows := make([][]string, 0, 60)
	for i := 1; i <= 60; i++ {
		rows = append(rows, []string{
			fmt.Sprintf("ALLOC-%03d", i),
			"2026-08-15",
			"3",
			"45.50",
			"12500.00",
			"11875.00",
		})
	}

	doc := RenderSignedDocument(DocumentSpec{
		Title:         "FISHERMAN STATUTORY SETTLEMENT PASSBOOK",
		Subtitle:      "Munambam Fishing Harbour · Kerala Act 16 of 2021",
		DocumentRef:   "PASSBOOK/FSH-001/2026-08-15",
		IssuedAtUTC:   "2026-08-15T10:30:00Z",
		StatutoryNote: "Issued under Kerala Marine Fishing Regulation & Fish Landing Centre Act 16 of 2021.",
		Metadata: []MetadataRow{
			{Label: "Fisherman", Value: "Rajan K (Welfare #KL-ERN-1042)"},
			{Label: "Phone", Value: "+919876543210"},
		},
		SummaryCards: []MetadataRow{
			{Label: "Gross Hammer Sales (INR)", Value: "750000.00"},
			{Label: "Net Payable 95% (INR)", Value: "712500.00"},
			{Label: "40% Bonus Escrow (INR)", Value: "15000.00"},
		},
		Columns: []Column{
			{Header: "Sale Ref", Width: 12},
			{Header: "Date", Width: 10},
			{Header: "Boxes", Width: 6, Right: true},
			{Header: "Net Kg", Width: 8, Right: true},
			{Header: "Hammer INR", Width: 12, Right: true},
			{Header: "Net 95% INR", Width: 12, Right: true},
		},
		Rows: rows,
	}, "test-signing-secret-32-bytes-minimum")

	if !bytes.HasPrefix(doc.Bytes, []byte("%PDF-1.4\n")) {
		t.Fatalf("expected valid PDF 1.4 header")
	}
	if !bytes.HasSuffix(doc.Bytes, []byte("%%EOF\n")) {
		t.Fatalf("expected PDF EOF marker")
	}
	if len(doc.SHA256Hex) != 64 || len(doc.SignatureHex) != 64 {
		t.Fatalf("expected 64-char hex SHA-256 and HMAC signature, got %d / %d", len(doc.SHA256Hex), len(doc.SignatureHex))
	}
	if !strings.Contains(string(doc.Bytes), "/Count 2") {
		t.Fatalf("expected 60-row passbook to paginate cleanly to 2 pages")
	}
	if !strings.Contains(string(doc.Bytes), "HMAC-SHA256 SEAL:") {
		t.Fatalf("expected embedded HMAC seal in PDF footer")
	}

	// Verify signature matches SignPayload of exact output bytes
	reDigest, reSig := SignPayload(doc.Bytes, "test-signing-secret-32-bytes-minimum")
	if reDigest != doc.SHA256Hex || reSig != doc.SignatureHex {
		t.Fatalf("PDF byte signature verification failed")
	}
}
