package anchoring

import (
	"context"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func genTestKeypair(t *testing.T) (ed25519.PublicKey, ed25519.PrivateKey) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	return pub, priv
}

func TestSignAndVerifyAnchor(t *testing.T) {
	pub, priv := genTestKeypair(t)
	otherPub, _ := genTestKeypair(t)

	// Verify seed (32-byte) and full key (64-byte) base64 decoding
	seedPriv, err := ParsePrivateKeyBase64(base64.StdEncoding.EncodeToString(priv.Seed()))
	if err != nil {
		t.Fatalf("ParsePrivateKeyBase64(seed): %v", err)
	}
	fullPriv, err := ParsePrivateKeyBase64(base64.StdEncoding.EncodeToString(priv))
	if err != nil {
		t.Fatalf("ParsePrivateKeyBase64(full): %v", err)
	}
	parsedPub, err := ParsePublicKeyBase64(base64.StdEncoding.EncodeToString(pub))
	if err != nil {
		t.Fatalf("ParsePublicKeyBase64: %v", err)
	}
	if !seedPriv.Equal(fullPriv) {
		t.Fatalf("seed-derived and full private key mismatch")
	}

	rec := AnchorRecord{
		AnchorID:     "anc_001",
		TenantID:     "ten_kerala_01",
		LastEntrySeq: 42,
		HeadHash:     strings.Repeat("ab", 32),
		AnchoredAt:   time.Date(2026, 8, 15, 6, 0, 0, 0, time.UTC),
	}
	signed, err := SignAnchor(fullPriv, "key-2026-q3", rec)
	if err != nil {
		t.Fatalf("SignAnchor: %v", err)
	}
	if signed.SignatureAlg != SignatureAlgEd25519 {
		t.Fatalf("expected ED25519, got %q", signed.SignatureAlg)
	}
	if err := VerifyAnchor(parsedPub, signed); err != nil {
		t.Fatalf("VerifyAnchor failed on valid anchor: %v", err)
	}

	// Wrong public key must fail
	if err := VerifyAnchor(otherPub, signed); err == nil {
		t.Fatalf("expected verification failure with wrong public key")
	}

	// Tampering any signed field must fail
	tamperedHash := signed
	tamperedHash.HeadHash = strings.Repeat("cd", 32)
	if err := VerifyAnchor(parsedPub, tamperedHash); err == nil {
		t.Fatalf("expected verification failure on tampered headHash")
	}
	tamperedSeq := signed
	tamperedSeq.LastEntrySeq = 43
	if err := VerifyAnchor(parsedPub, tamperedSeq); err == nil {
		t.Fatalf("expected verification failure on tampered lastEntrySeq")
	}
	tamperedTenant := signed
	tamperedTenant.TenantID = "ten_other"
	if err := VerifyAnchor(parsedPub, tamperedTenant); err == nil {
		t.Fatalf("expected verification failure on tampered tenantId")
	}
}

func TestBucketFileWriteOnceAndFetch(t *testing.T) {
	ctx := context.Background()
	pub, priv := genTestKeypair(t)
	dir := t.TempDir()
	bucketURL := "file://" + dir

	signed, err := SignAnchor(priv, "k1", AnchorRecord{
		AnchorID:     "anc_file_1",
		TenantID:     "ten_alpha",
		LastEntrySeq: 12,
		HeadHash:     strings.Repeat("12", 32),
		AnchoredAt:   time.Date(2026, 8, 15, 7, 0, 0, 0, time.UTC),
	})
	if err != nil {
		t.Fatalf("SignAnchor: %v", err)
	}

	uri, err := PushToBucket(ctx, nil, bucketURL, "", signed)
	if err != nil {
		t.Fatalf("PushToBucket first write: %v", err)
	}
	// Second write to same key MUST fail (O_EXCL write-once semantics)
	if _, err := PushToBucket(ctx, nil, bucketURL, "", signed); err == nil {
		t.Fatalf("expected second PushToBucket to same anchor key to fail write-once check")
	}

	got, err := FetchFromBucket(ctx, nil, bucketURL, "", uri, signed)
	if err != nil {
		t.Fatalf("FetchFromBucket: %v", err)
	}
	if err := VerifyAnchor(pub, got); err != nil {
		t.Fatalf("fetched anchor failed Ed25519 verify: %v", err)
	}
	if got.HeadHash != signed.HeadHash || got.LastEntrySeq != signed.LastEntrySeq {
		t.Fatalf("fetched anchor mismatch: got %+v want %+v", got, signed)
	}

	// Path traversal key must be rejected
	if _, err := resolveFilePath(bucketURL, "../../etc/passwd"); err == nil {
		t.Fatalf("expected path traversal rejection")
	}
}

func TestPushToWebhookHMAC(t *testing.T) {
	_, priv := genTestKeypair(t)
	const secret = "webhook-hmac-test-secret-32-bytes!"

	var gotBody []byte
	var gotSig string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotSig = r.Header.Get("X-HarbourOS-Signature")
		gotBody, _ = io.ReadAll(r.Body)
		w.WriteHeader(http.StatusAccepted)
	}))
	defer srv.Close()

	signed, err := SignAnchor(priv, "k1", AnchorRecord{
		AnchorID:     "anc_wh_1",
		TenantID:     "ten_beta",
		LastEntrySeq: 99,
		HeadHash:     strings.Repeat("ef", 32),
		AnchoredAt:   time.Date(2026, 8, 15, 8, 0, 0, 0, time.UTC),
	})
	if err != nil {
		t.Fatalf("SignAnchor: %v", err)
	}
	if err := PushToWebhook(context.Background(), srv.Client(), srv.URL, secret, signed); err != nil {
		t.Fatalf("PushToWebhook: %v", err)
	}

	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write(gotBody)
	wantSig := hex.EncodeToString(mac.Sum(nil))
	if gotSig != wantSig {
		t.Fatalf("webhook HMAC mismatch: got %q want %q", gotSig, wantSig)
	}
}
