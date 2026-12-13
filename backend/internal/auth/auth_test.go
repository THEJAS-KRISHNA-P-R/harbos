package auth

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"testing"
	"time"
)

func TestOTPScryptJWTAndWebhookHMAC(t *testing.T) {
	otp, err := GenerateNumericOTP()
	if err != nil || len(otp) != 6 {
		t.Fatalf("invalid OTP %q err=%v", otp, err)
	}
	h := HashOTPChallenge(otp, "random-salt-1")
	if !VerifyOTPChallenge(otp, "random-salt-1", h) {
		t.Fatalf("OTP verify failed")
	}
	if VerifyOTPChallenge("202100", "random-salt-1", h) && otp != "202100" {
		t.Fatalf("wrong OTP accepted")
	}

	pinHash, err := HashSupervisorPIN("739154")
	if err != nil {
		t.Fatal(err)
	}
	if !VerifySupervisorPIN("739154", pinHash) || VerifySupervisorPIN("000000", pinHash) {
		t.Fatalf("supervisor PIN verification failed")
	}

	secret := strings.Repeat("s", 40)
	t0 := time.Date(2026, 6, 15, 5, 0, 0, 0, time.UTC)
	tok, err := SignAccessJWT(SessionClaims{
		Sub: "USR-1", TenantID: "ten-vjz", Role: "HARBOUR_ADMIN",
		FullName: "Capt. Suresh", PhoneE164: "+919847100101",
	}, secret, t0)
	if err != nil {
		t.Fatal(err)
	}

	// Valid before expiry
	claims, err := VerifyAccessJWT(tok, secret, t0.Add(5*time.Minute), nil)
	if err != nil || claims.Sub != "USR-1" || claims.TenantID != "ten-vjz" {
		t.Fatalf("valid JWT failed: %+v err=%v", claims, err)
	}

	// Rejected after session revocation timestamp
	revoked := t0.Add(time.Second)
	if _, err := VerifyAccessJWT(tok, secret, t0.Add(5*time.Minute), &revoked); err == nil {
		t.Fatalf("expected revoked JWT to be rejected")
	}

	// Rejected after expiry
	if _, err := VerifyAccessJWT(tok, secret, t0.Add(20*time.Minute), nil); err == nil {
		t.Fatalf("expected expired JWT to be rejected")
	}

	// Webhook HMAC verification
	body := []byte(`{"event":"payment_link.paid"}`)
	mac := hmac.New(sha256.New, []byte("whsec_test"))
	mac.Write(body)
	sig := hex.EncodeToString(mac.Sum(nil))
	if !VerifyHMACSHA256Hex(body, "whsec_test", sig) {
		t.Fatalf("valid HMAC rejected")
	}
	if VerifyHMACSHA256Hex(body, "whsec_test", strings.Repeat("0", 64)) {
		t.Fatalf("forged HMAC accepted")
	}
}
