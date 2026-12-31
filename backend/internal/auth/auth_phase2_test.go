package auth

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"strings"
	"testing"
	"time"
)

func TestVerifyHMACSHA256HexRejectsNonHexAndBadLength(t *testing.T) {
	body := []byte(`{"event":"payment.captured","amountPaise":1000}`)
	secret := "super-secret-webhook-signing-key-32bytes"
	valid := SignHMACSHA256Hex(string(body), secret)

	if !VerifyHMACSHA256Hex(body, secret, valid) {
		t.Fatal("expected valid hex HMAC to verify")
	}
	if !VerifyHMACSHA256Hex(body, secret, strings.ToUpper(valid)) {
		t.Fatal("expected uppercase valid hex HMAC to verify")
	}
	if VerifyHMACSHA256Hex(body, "", valid) {
		t.Fatal("empty secret must fail")
	}
	if VerifyHMACSHA256Hex(body, secret, "") {
		t.Fatal("empty signature must fail")
	}
	if VerifyHMACSHA256Hex(body, secret, "zzzz") {
		t.Fatal("non-hex signature must fail")
	}
	if VerifyHMACSHA256Hex(body, secret, valid[:len(valid)-2]) {
		t.Fatal("truncated signature must fail")
	}
	raw, _ := hex.DecodeString(valid)
	raw[0] ^= 0xff
	if VerifyHMACSHA256Hex(body, secret, hex.EncodeToString(raw)) {
		t.Fatal("flipped-bit signature must fail")
	}
}

func TestJWTVerifyUsesDecodedBytesAndRejectsTampering(t *testing.T) {
	now := time.Date(2026, 6, 15, 6, 0, 0, 0, time.UTC)
	secret := "jwt-access-secret-minimum-thirty-two-bytes"
	tok, err := SignAccessJWT(SessionClaims{
		Sub: "usr_1", TenantID: "ten_1", Role: "ACCOUNTANT", FullName: "Test", PhoneE164: "+919800000001",
	}, secret, now)
	if err != nil {
		t.Fatalf("sign JWT: %v", err)
	}
	claims, err := VerifyAccessJWT(tok, secret, now.Add(time.Minute), nil)
	if err != nil || claims.Sub != "usr_1" || claims.Jti == "" {
		t.Fatalf("verify valid JWT failed: err=%v claims=%+v", err, claims)
	}

	// Signature with invalid base64url trailing char must fail cleanly
	parts := strings.Split(tok, ".")
	if _, err := VerifyAccessJWT(parts[0]+"."+parts[1]+".!!!bad!!!", secret, now, nil); err == nil {
		t.Fatal("expected invalid signature encoding error")
	}

	// Alg=none attack must fail even with matching HMAC
	noneHdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"none","typ":"JWT"}`))
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(noneHdr + "." + parts[1]))
	forged := noneHdr + "." + parts[1] + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	if _, err := VerifyAccessJWT(forged, secret, now, nil); err == nil {
		t.Fatal("expected alg=none JWT to be rejected")
	}

	// Revoked before timestamp
	revoked := now.Add(time.Second)
	if _, err := VerifyAccessJWT(tok, secret, now.Add(time.Minute), &revoked); err == nil {
		t.Fatal("expected revoked JWT to be rejected")
	}

	// New tokens must be signed with HS512
	hdrBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil || !strings.Contains(string(hdrBytes), `"alg":"HS512"`) {
		t.Fatalf("expected HS512 header, got %q err=%v", string(hdrBytes), err)
	}

	// Legacy HS256 tokens remain accepted during rolling deploy
	hs256Hdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"HS256","typ":"JWT"}`))
	mac256 := hmac.New(sha256.New, []byte(secret))
	mac256.Write([]byte(hs256Hdr + "." + parts[1]))
	legacyTok := hs256Hdr + "." + parts[1] + "." + base64.RawURLEncoding.EncodeToString(mac256.Sum(nil))
	if _, err := VerifyAccessJWT(legacyTok, secret, now.Add(time.Minute), nil); err != nil {
		t.Fatalf("expected legacy HS256 JWT to verify: %v", err)
	}

	// Out-of-bounds scrypt params must fail cleanly without DoS allocation
	if VerifySupervisorPIN("123456", "scrypt$1073741824$8$1$0011223344556677$00112233445566778899aabbccddeeff") {
		t.Fatal("expected oversized scrypt N parameter to be rejected")
	}
}
