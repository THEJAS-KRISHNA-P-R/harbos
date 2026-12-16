package httpserver_test

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/httpserver"
	"github.com/harbouros/backend/internal/pdf"
	"github.com/harbouros/backend/internal/testkit"
)

func TestFisherPassbookSignedPDFAndOwnershipGuard(t *testing.T) {
	env := testkit.NewEnv(t)
	h := env.SeedStandardHarbour("pdf-harbour", "PDF")
	srv := httpserver.New(env.Cfg, env.Pools, nil)
	srv.SetClock(env.Clock.Now)

	now := env.Clock.Now()
	adminTok, err := auth.SignAccessJWT(h.AdminClaims, env.Cfg.JWTSecret, now)
	if err != nil {
		t.Fatalf("sign admin jwt: %v", err)
	}
	fisher1Tok, err := auth.SignAccessJWT(h.Fisher1Claims, env.Cfg.JWTSecret, now)
	if err != nil {
		t.Fatalf("sign fisher1 jwt: %v", err)
	}

	// 1. Admin downloads Fisherman 1's server-signed passbook PDF
	req := httptest.NewRequest(http.MethodGet, "/api/v1/fishers/"+h.Fisher1.FishermanID+"/passbook.pdf", nil)
	req.Header.Set("Authorization", "Bearer "+adminTok)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 OK for signed passbook PDF, got %d (%s)", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/pdf" {
		t.Fatalf("expected application/pdf, got %q", ct)
	}
	body := rec.Body.Bytes()
	if !bytes.HasPrefix(body, []byte("%PDF-1.4\n")) {
		t.Fatalf("expected valid PDF 1.4 bytes")
	}
	digestHdr := rec.Header().Get("X-HarbourOS-PDF-Digest")
	sigHdr := rec.Header().Get("X-HarbourOS-PDF-Signature")
	wantDigest, wantSig := pdf.SignPayload(body, env.Cfg.QRSigningSecret)
	if digestHdr != wantDigest || sigHdr != wantSig {
		t.Fatalf("cryptographic PDF headers mismatch: got (%s,%s), want (%s,%s)", digestHdr, sigHdr, wantDigest, wantSig)
	}

	// 2. Fisherman 1 CANNOT download Fisherman 2's passbook PDF (fail-closed ownership guard)
	reqOther := httptest.NewRequest(http.MethodGet, "/api/v1/fishers/"+h.Fisher2.FishermanID+"/passbook.pdf", nil)
	reqOther.Header.Set("Authorization", "Bearer "+fisher1Tok)
	recOther := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recOther, reqOther)
	if recOther.Code != http.StatusForbidden {
		t.Fatalf("expected 403 Forbidden for cross-fisherman passbook PDF, got %d", recOther.Code)
	}
}
