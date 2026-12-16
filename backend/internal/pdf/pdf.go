package pdf

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strings"
)

// Column defines one column in a statutory PDF table.
type Column struct {
	Header string
	Width  int // character width budget for clean tabular formatting
	Right  bool
}

// MetadataRow represents a label/value header entry on a statutory PDF.
type MetadataRow struct {
	Label string
	Value string
}

// DocumentSpec describes a structured A4 statutory PDF document.
type DocumentSpec struct {
	Title         string
	Subtitle      string
	DocumentRef   string
	IssuedAtUTC   string
	StatutoryNote string
	Metadata      []MetadataRow
	SummaryCards  []MetadataRow
	Columns       []Column
	Rows          [][]string
}

// SignedDocument contains the rendered PDF 1.4 bytes plus cryptographic digest & HMAC signature.
type SignedDocument struct {
	Bytes        []byte
	SHA256Hex    string
	SignatureHex string
}

// SignPayload computes the SHA-256 hex digest and HMAC-SHA256 verification seal of arbitrary bytes.
func SignPayload(data []byte, signingSecret string) (shaHex string, sigHex string) {
	sum := sha256.Sum256(data)
	shaHex = hex.EncodeToString(sum[:])
	mac := hmac.New(sha256.New, []byte(signingSecret))
	mac.Write(sum[:])
	sigHex = hex.EncodeToString(mac.Sum(nil))
	return shaHex, sigHex
}

func pdfEscape(s string) string {
	var out strings.Builder
	out.Grow(len(s))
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

func padCell(text string, width int, right bool) string {
	clean := strings.TrimSpace(text)
	if len(clean) > width {
		if width > 2 {
			clean = clean[:width-1] + "."
		} else {
			clean = clean[:width]
		}
	}
	if len(clean) >= width {
		return clean
	}
	pad := strings.Repeat(" ", width-len(clean))
	if right {
		return pad + clean
	}
	return clean + pad
}

func formatTableRow(cols []Column, cells []string) string {
	var b strings.Builder
	for i, col := range cols {
		if i > 0 {
			b.WriteString(" | ")
		}
		val := ""
		if i < len(cells) {
			val = cells[i]
		}
		b.WriteString(padCell(val, col.Width, col.Right))
	}
	return b.String()
}

// RenderSignedDocument builds a multi-page valid A4 PDF 1.4 document using standard
// Type1 Helvetica & Courier fonts, embeds a tamper-evident SHA-256 + HMAC-SHA256
// verification seal in the footer, and returns the PDF bytes alongside the final digest/seal.
func RenderSignedDocument(spec DocumentSpec, signingSecret string) SignedDocument {
	// Compute canonical content digest over the document specification first so the
	// seal printed on the PDF footer is deterministically tied to the statutory fields.
	var canonical bytes.Buffer
	fmt.Fprintf(&canonical, "TITLE=%s\nREF=%s\nISSUED=%s\n", spec.Title, spec.DocumentRef, spec.IssuedAtUTC)
	for _, m := range spec.Metadata {
		fmt.Fprintf(&canonical, "M:%s=%s\n", m.Label, m.Value)
	}
	for _, s := range spec.SummaryCards {
		fmt.Fprintf(&canonical, "S:%s=%s\n", s.Label, s.Value)
	}
	for _, row := range spec.Rows {
		fmt.Fprintf(&canonical, "R:%s\n", strings.Join(row, "|"))
	}
	contentHash, contentSeal := SignPayload(canonical.Bytes(), signingSecret)

	// Build logical lines split across pages (max ~46 lines per A4 page for crisp readability).
	type styledLine struct {
		font string // /F1 (Helvetica), /F2 (Helvetica-Bold), /F3 (Courier)
		size int
		text string
	}

	var allLines []styledLine
	allLines = append(allLines, styledLine{font: "/F2", size: 15, text: spec.Title})
	if spec.Subtitle != "" {
		allLines = append(allLines, styledLine{font: "/F1", size: 10, text: spec.Subtitle})
	}
	allLines = append(allLines, styledLine{
		font: "/F3",
		size: 8,
		text: fmt.Sprintf("REF: %s   |   ISSUED (UTC): %s", spec.DocumentRef, spec.IssuedAtUTC),
	})
	allLines = append(allLines, styledLine{font: "/F3", size: 8, text: strings.Repeat("-", 88)})

	for _, m := range spec.Metadata {
		allLines = append(allLines, styledLine{
			font: "/F1",
			size: 9,
			text: fmt.Sprintf("%s: %s", m.Label, m.Value),
		})
	}

	if len(spec.SummaryCards) > 0 {
		allLines = append(allLines, styledLine{font: "/F3", size: 8, text: ""})
		allLines = append(allLines, styledLine{font: "/F2", size: 10, text: "STATUTORY SETTLEMENT SUMMARY"})
		for _, s := range spec.SummaryCards {
			allLines = append(allLines, styledLine{
				font: "/F3",
				size: 9,
				text: fmt.Sprintf("%-34s : %s", s.Label, s.Value),
			})
		}
	}

	if len(spec.Columns) > 0 {
		allLines = append(allLines, styledLine{font: "/F3", size: 8, text: ""})
		headerCells := make([]string, len(spec.Columns))
		for i, col := range spec.Columns {
			headerCells[i] = col.Header
		}
		allLines = append(allLines, styledLine{font: "/F3", size: 8, text: formatTableRow(spec.Columns, headerCells)})
		allLines = append(allLines, styledLine{font: "/F3", size: 8, text: strings.Repeat("-", 88)})
		if len(spec.Rows) == 0 {
			allLines = append(allLines, styledLine{font: "/F1", size: 9, text: "(No transaction rows recorded in this period)"})
		} else {
			for _, row := range spec.Rows {
				allLines = append(allLines, styledLine{font: "/F3", size: 8, text: formatTableRow(spec.Columns, row)})
			}
		}
	}

	allLines = append(allLines, styledLine{font: "/F3", size: 8, text: ""})
	allLines = append(allLines, styledLine{font: "/F3", size: 8, text: strings.Repeat("=", 88)})
	if spec.StatutoryNote != "" {
		allLines = append(allLines, styledLine{font: "/F1", size: 8, text: spec.StatutoryNote})
	}
	allLines = append(allLines, styledLine{
		font: "/F3",
		size: 7,
		text: fmt.Sprintf("CONTENT SHA-256 : %s", contentHash),
	})
	allLines = append(allLines, styledLine{
		font: "/F3",
		size: 7,
		text: fmt.Sprintf("HMAC-SHA256 SEAL: %s", contentSeal),
	})

	const linesPerPage = 44
	pageCount := (len(allLines) + linesPerPage - 1) / linesPerPage
	if pageCount < 1 {
		pageCount = 1
	}

	// Object layout:
	// 1: Catalog
	// 2: Pages
	// 3: Font F1 (Helvetica)
	// 4: Font F2 (Helvetica-Bold)
	// 5: Font F3 (Courier)
	// For each page i in [0..pageCount-1]:
	//   pageObj = 6 + i*2
	//   contentObj = 7 + i*2
	var out bytes.Buffer
	out.WriteString("%PDF-1.4\n")
	offsets := make([]int, 0, 5+pageCount*2)
	writeObj := func(num int, body string) {
		offsets = append(offsets, out.Len())
		fmt.Fprintf(&out, "%d 0 obj\n%s\nendobj\n", num, body)
	}

	kids := make([]string, 0, pageCount)
	for i := 0; i < pageCount; i++ {
		kids = append(kids, fmt.Sprintf("%d 0 R", 6+i*2))
	}

	writeObj(1, "<< /Type /Catalog /Pages 2 0 R >>")
	writeObj(2, fmt.Sprintf("<< /Type /Pages /Kids [%s] /Count %d >>", strings.Join(kids, " "), pageCount))
	writeObj(3, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
	writeObj(4, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>")
	writeObj(5, "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>")

	for i := 0; i < pageCount; i++ {
		start := i * linesPerPage
		end := start + linesPerPage
		if end > len(allLines) {
			end = len(allLines)
		}
		var stream bytes.Buffer
		stream.WriteString("BT\n40 800 Td\n16 TL\n")
		for idx, ln := range allLines[start:end] {
			stream.WriteString(fmt.Sprintf("%s %d Tf\n", ln.font, ln.size))
			if idx == 0 {
				stream.WriteString(fmt.Sprintf("(%s) Tj\n", pdfEscape(ln.text)))
			} else {
				stream.WriteString(fmt.Sprintf("T* (%s) Tj\n", pdfEscape(ln.text)))
			}
		}
		stream.WriteString(fmt.Sprintf("/F3 7 Tf\nT* (Page %d of %d — Verified HarbourOS Server-Signed Statutory Record) Tj\nET\n", i+1, pageCount))

		pageObj := 6 + i*2
		contentObj := 7 + i*2
		writeObj(pageObj, fmt.Sprintf("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents %d 0 R >>", contentObj))
		writeObj(contentObj, fmt.Sprintf("<< /Length %d >>\nstream\n%sendstream", stream.Len(), stream.String()))
	}

	xrefPos := out.Len()
	fmt.Fprintf(&out, "xref\n0 %d\n0000000000 65535 f \n", len(offsets)+1)
	for _, off := range offsets {
		fmt.Fprintf(&out, "%010d 00000 n \n", off)
	}
	fmt.Fprintf(&out, "trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(offsets)+1, xrefPos)

	pdfBytes := out.Bytes()
	finalDigest, finalSig := SignPayload(pdfBytes, signingSecret)
	return SignedDocument{
		Bytes:        pdfBytes,
		SHA256Hex:    finalDigest,
		SignatureHex: finalSig,
	}
}
