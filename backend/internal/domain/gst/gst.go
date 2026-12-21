package gst

import (
	"bytes"
	"errors"
	"fmt"
	"math/big"
	"regexp"
	"strconv"
	"strings"
)

type DocType string

const (
	DocTaxInvoice     DocType = "TAX_INVOICE"
	DocBillOfSupply   DocType = "BILL_OF_SUPPLY"
	DocSaaSTaxInvoice DocType = "SAAS_TAX_INVOICE"
)

type SupplyScope string

const (
	ScopeIntraState SupplyScope = "INTRA_STATE"
	ScopeInterState SupplyScope = "INTER_STATE"
)

var (
	gstinFormatRe = regexp.MustCompile(`^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$`)
	ymdRe         = regexp.MustCompile(`^(\d{4})-(\d{2})-\d{2}$`)
	formulaPrefix = regexp.MustCompile(`^[=+\-@\t\r]`)
)

const gstinAlphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"

var IndianStateNames = map[string]string{
	"01": "Jammu & Kashmir", "02": "Himachal Pradesh", "03": "Punjab", "04": "Chandigarh",
	"05": "Uttarakhand", "06": "Haryana", "07": "Delhi", "08": "Rajasthan",
	"09": "Uttar Pradesh", "10": "Bihar", "11": "Sikkim", "12": "Arunachal Pradesh",
	"13": "Nagaland", "14": "Manipur", "15": "Mizoram", "16": "Tripura",
	"17": "Meghalaya", "18": "Assam", "19": "West Bengal", "20": "Jharkhand",
	"21": "Odisha", "22": "Chhattisgarh", "23": "Madhya Pradesh", "24": "Gujarat",
	"26": "Dadra & Nagar Haveli and Daman & Diu", "27": "Maharashtra", "29": "Karnataka",
	"30": "Goa", "31": "Lakshadweep", "32": "Kerala", "33": "Tamil Nadu",
	"34": "Puducherry", "35": "Andaman & Nicobar Islands", "36": "Telangana",
	"37": "Andhra Pradesh", "38": "Ladakh",
}

// ValidateGSTIN enforces the 15-character Indian GSTIN format and mod-36 check character.
func ValidateGSTIN(raw string) error {
	g := strings.ToUpper(strings.TrimSpace(raw))
	if !gstinFormatRe.MatchString(g) {
		return fmt.Errorf("invalid GSTIN format %q", raw)
	}
	if _, ok := IndianStateNames[g[:2]]; !ok {
		return fmt.Errorf("unknown GSTIN state code %q", g[:2])
	}
	expected := computeGSTINCheckChar(g[:14])
	if g[14] != expected {
		return fmt.Errorf("GSTIN mod-36 checksum mismatch: expected %q, got %q", expected, g[14])
	}
	return nil
}

func computeGSTINCheckChar(first14 string) byte {
	factor := 1
	total := 0
	for i := 0; i < 14; i++ {
		codePoint := strings.IndexByte(gstinAlphabet, first14[i])
		addend := factor * codePoint
		if factor == 2 {
			factor = 1
		} else {
			factor = 2
		}
		addend = (addend / 36) + (addend % 36)
		total += addend
	}
	rem := total % 36
	checkCodePoint := (36 - rem) % 36
	return gstinAlphabet[checkCodePoint]
}

// IndianFinancialYear returns YYYY-YY (April 1 -> March 31) for a YYYY-MM-DD business date.
func IndianFinancialYear(ymd string) (string, error) {
	m := ymdRe.FindStringSubmatch(strings.TrimSpace(ymd))
	if m == nil {
		return "", fmt.Errorf("invalid business date for Indian FY: %q", ymd)
	}
	year, _ := strconv.Atoi(m[1])
	month, _ := strconv.Atoi(m[2])
	startYear := year
	if month < 4 {
		startYear = year - 1
	}
	return fmt.Sprintf("%d-%02d", startYear, (startYear+1)%100), nil
}

func FormatDocumentNumber(shortCode string, docType DocType, financialYear string, seqNo int64) string {
	var clean strings.Builder
	for _, r := range strings.ToUpper(shortCode) {
		if (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') {
			clean.WriteRune(r)
			if clean.Len() == 6 {
				break
			}
		}
	}
	code := clean.String()
	if code == "" {
		code = "HRB"
	}
	tag := "SAAS"
	switch docType {
	case DocTaxInvoice:
		tag = "TI"
	case DocBillOfSupply:
		tag = "BS"
	}
	fyShort := financialYear
	if len(financialYear) >= 7 {
		fyShort = financialYear[2:]
	}
	return fmt.Sprintf("%s/%s/%s/%06d", tag, code, fyShort, seqNo)
}

type TaxSplit struct {
	SupplyScope       SupplyScope
	GSTRateBps        int64
	TaxableValuePaise int64
	CGSTPaise         int64
	SGSTPaise         int64
	IGSTPaise         int64
	TotalTaxPaise     int64
	TotalInvoicePaise int64
}

func ComputeTaxSplit(taxableValuePaise, gstRateBps int64, supplierStateCode, placeOfSupplyStateCode string) (TaxSplit, error) {
	if taxableValuePaise < 0 {
		return TaxSplit{}, errors.New("taxableValuePaise cannot be negative")
	}
	if gstRateBps < 0 {
		return TaxSplit{}, errors.New("gstRateBps cannot be negative")
	}
	scope := ScopeInterState
	if supplierStateCode == placeOfSupplyStateCode {
		scope = ScopeIntraState
	}
	var totalTax int64
	if gstRateBps > 0 {
		num := new(big.Int).Mul(big.NewInt(taxableValuePaise), big.NewInt(gstRateBps))
		num.Add(num, big.NewInt(5000))
		taxBig := new(big.Int).Quo(num, big.NewInt(10000))
		if !taxBig.IsInt64() {
			return TaxSplit{}, errors.New("totalTaxPaise overflows int64")
		}
		totalTax = taxBig.Int64()
	}
	if totalTax > 0 && taxableValuePaise > (1<<63-1)-totalTax {
		return TaxSplit{}, errors.New("totalInvoicePaise overflows int64")
	}
	var cgst, sgst, igst int64
	if scope == ScopeIntraState {
		cgst = totalTax / 2
		sgst = totalTax - cgst
	} else {
		igst = totalTax
	}
	return TaxSplit{
		SupplyScope:       scope,
		GSTRateBps:        gstRateBps,
		TaxableValuePaise: taxableValuePaise,
		CGSTPaise:         cgst,
		SGSTPaise:         sgst,
		IGSTPaise:         igst,
		TotalTaxPaise:     totalTax,
		TotalInvoicePaise: taxableValuePaise + totalTax,
	}, nil
}

func FormatPaiseDecimal(paise int64) string {
	neg := paise < 0
	abs := paise
	if neg {
		abs = -abs
	}
	sign := ""
	if neg {
		sign = "-"
	}
	return fmt.Sprintf("%s%d.%02d", sign, abs/100, abs%100)
}

func escapeCSVCell(raw string) string {
	val := raw
	if formulaPrefix.MatchString(val) {
		val = "'" + val
	}
	if strings.ContainsAny(val, "\",\r\n") {
		return `"` + strings.ReplaceAll(val, `"`, `""`) + `"`
	}
	return val
}

type GSTR1Record struct {
	DocType                DocType
	DocumentNumber         string
	BusinessDate           string
	RecipientGSTIN         string
	RecipientName          string
	PlaceOfSupplyStateCode string
	SupplyScope            SupplyScope
	HSNSACCode             string
	GSTRateBps             int64
	TaxableValuePaise      int64
	CGSTPaise              int64
	SGSTPaise              int64
	IGSTPaise              int64
	TotalInvoicePaise      int64
}

func FormatGSTR1CSV(rows []GSTR1Record) string {
	var b strings.Builder
	b.WriteString("GSTR1_Section,Document_Type,Document_Number,Invoice_Date,Recipient_GSTIN,Recipient_Name,Place_Of_Supply,Supply_Scope,HSN_SAC,GST_Rate_Pct,Taxable_Value_INR,CGST_INR,SGST_INR,IGST_INR,Invoice_Total_INR\r\n")
	for _, r := range rows {
		section := "B2CS"
		if r.DocType == DocBillOfSupply {
			section = "NIL_EXEMPT_BOS"
		} else if len(strings.TrimSpace(r.RecipientGSTIN)) == 15 {
			section = "B2B"
		}
		stateName := IndianStateNames[r.PlaceOfSupplyStateCode]
		if stateName == "" {
			stateName = "Other"
		}
		cols := []string{
			section,
			string(r.DocType),
			r.DocumentNumber,
			r.BusinessDate,
			r.RecipientGSTIN,
			r.RecipientName,
			fmt.Sprintf("%s-%s", r.PlaceOfSupplyStateCode, stateName),
			string(r.SupplyScope),
			r.HSNSACCode,
			fmt.Sprintf("%.2f", float64(r.GSTRateBps)/100.0),
			FormatPaiseDecimal(r.TaxableValuePaise),
			FormatPaiseDecimal(r.CGSTPaise),
			FormatPaiseDecimal(r.SGSTPaise),
			FormatPaiseDecimal(r.IGSTPaise),
			FormatPaiseDecimal(r.TotalInvoicePaise),
		}
		for i, c := range cols {
			if i > 0 {
				b.WriteByte(',')
			}
			b.WriteString(escapeCSVCell(c))
		}
		b.WriteString("\r\n")
	}
	return b.String()
}

type PDFDocumentInput struct {
	DocType           DocType
	DocumentNumber    string
	BusinessDate      string
	SupplierName      string
	SupplierGSTIN     string
	RecipientName     string
	RecipientGSTIN    string
	PlaceOfSupplyCode string
	HSNSACCode        string
	LineDescription   string
	Split             TaxSplit
}

func pdfEscape(s string) string {
	var out strings.Builder
	for _, r := range s {
		if r < 32 || r > 126 {
			out.WriteByte(' ')
			continue
		}
		switch r {
		case '\\', '(', ')':
			out.WriteByte('\\')
			out.WriteRune(r)
		default:
			out.WriteRune(r)
		}
	}
	return out.String()
}

// RenderPDF produces a valid, self-contained A4 PDF 1.4 Tax Invoice or Bill of Supply.
func RenderPDF(doc PDFDocumentInput) []byte {
	title := "TAX INVOICE (GST)"
	if doc.DocType == DocBillOfSupply {
		title = "BILL OF SUPPLY (EXEMPT FRESH FISH - HSN 0302)"
	} else if doc.DocType == DocSaaSTaxInvoice {
		title = "SAAS PLATFORM TAX INVOICE (MODE A)"
	}

	lines := []string{
		title,
		fmt.Sprintf("Document No: %s   |   Date: %s", doc.DocumentNumber, doc.BusinessDate),
		fmt.Sprintf("Supplier: %s (GSTIN: %s)", doc.SupplierName, doc.SupplierGSTIN),
		fmt.Sprintf("Recipient: %s (GSTIN: %s)", doc.RecipientName, doc.RecipientGSTIN),
		fmt.Sprintf("Place of Supply: %s-%s (%s)", doc.PlaceOfSupplyCode, IndianStateNames[doc.PlaceOfSupplyCode], doc.Split.SupplyScope),
		fmt.Sprintf("Item: %s | HSN/SAC: %s", doc.LineDescription, doc.HSNSACCode),
		fmt.Sprintf("Taxable Value: INR %s", FormatPaiseDecimal(doc.Split.TaxableValuePaise)),
		fmt.Sprintf("CGST: INR %s | SGST: INR %s | IGST: INR %s", FormatPaiseDecimal(doc.Split.CGSTPaise), FormatPaiseDecimal(doc.Split.SGSTPaise), FormatPaiseDecimal(doc.Split.IGSTPaise)),
		fmt.Sprintf("Invoice Total: INR %s", FormatPaiseDecimal(doc.Split.TotalInvoicePaise)),
	}

	var stream bytes.Buffer
	stream.WriteString("BT\n/F1 11 Tf\n48 790 Td\n18 TL\n")
	for i, ln := range lines {
		if i == 0 {
			stream.WriteString(fmt.Sprintf("(%s) Tj\n", pdfEscape(ln)))
		} else {
			stream.WriteString(fmt.Sprintf("T* (%s) Tj\n", pdfEscape(ln)))
		}
	}
	stream.WriteString("ET\n")

	var pdf bytes.Buffer
	pdf.WriteString("%PDF-1.4\n")
	offsets := make([]int, 0, 6)
	writeObj := func(num int, body string) {
		offsets = append(offsets, pdf.Len())
		fmt.Fprintf(&pdf, "%d 0 obj\n%s\nendobj\n", num, body)
	}
	writeObj(1, "<< /Type /Catalog /Pages 2 0 R >>")
	writeObj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>")
	writeObj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>")
	writeObj(4, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
	writeObj(5, fmt.Sprintf("<< /Length %d >>\nstream\n%sendstream", stream.Len(), stream.String()))

	xrefPos := pdf.Len()
	fmt.Fprintf(&pdf, "xref\n0 %d\n0000000000 65535 f \n", len(offsets)+1)
	for _, off := range offsets {
		fmt.Fprintf(&pdf, "%010d 00000 n \n", off)
	}
	fmt.Fprintf(&pdf, "trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(offsets)+1, xrefPos)
	return pdf.Bytes()
}
