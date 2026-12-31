package pqc

import (
	"bytes"
	"crypto/tls"
	"testing"
)

func TestHybridKEMRoundTripAndSerialization(t *testing.T) {
	kp, err := GenerateHybridKeyPair()
	if err != nil {
		t.Fatalf("GenerateHybridKeyPair: %v", err)
	}
	pub, err := kp.PublicKey()
	if err != nil {
		t.Fatalf("PublicKey: %v", err)
	}

	pubEnc, err := pub.Marshal()
	if err != nil {
		t.Fatalf("Marshal public: %v", err)
	}
	privEnc, err := kp.MarshalPrivateSeed()
	if err != nil {
		t.Fatalf("Marshal private: %v", err)
	}

	pub2, err := ParseHybridPublicKey(pubEnc)
	if err != nil {
		t.Fatalf("ParseHybridPublicKey: %v", err)
	}
	kp2, err := ParseHybridPrivateSeed(privEnc)
	if err != nil {
		t.Fatalf("ParseHybridPrivateSeed: %v", err)
	}

	s1, ct, err := Encapsulate(pub2)
	if err != nil {
		t.Fatalf("Encapsulate: %v", err)
	}
	s2, err := Decapsulate(kp2, ct)
	if err != nil {
		t.Fatalf("Decapsulate: %v", err)
	}
	if len(s1) != 32 || !bytes.Equal(s1, s2) {
		t.Fatalf("shared secret mismatch: len=%d equal=%v", len(s1), bytes.Equal(s1, s2))
	}

	// Wrong keypair must derive a different secret (implicit rejection + X25519 mismatch).
	otherKP, err := GenerateHybridKeyPair()
	if err != nil {
		t.Fatalf("GenerateHybridKeyPair(other): %v", err)
	}
	sOther, err := Decapsulate(otherKP, ct)
	if err == nil && bytes.Equal(s1, sOther) {
		t.Fatal("decapsulating with wrong keypair unexpectedly produced the same secret")
	}

	// Unsupported suite must be rejected.
	bad := ct
	bad.Suite = "rsa-2048"
	if _, err := Decapsulate(kp2, bad); err == nil {
		t.Fatal("expected unsupported suite rejection")
	}
}

func TestHybridTLSConfigsAndDigests(t *testing.T) {
	cfg := NewHybridTLSConfig()
	if cfg.MinVersion != tls.VersionTLS12 || len(cfg.CurvePreferences) == 0 || cfg.CurvePreferences[0] != tls.X25519MLKEM768 {
		t.Fatalf("unexpected hybrid TLS config: min=%x curves=%v", cfg.MinVersion, cfg.CurvePreferences)
	}
	strict := NewStrictHybridTLSConfig()
	if strict.MinVersion != tls.VersionTLS13 || strict.CurvePreferences[0] != tls.X25519MLKEM768 {
		t.Fatalf("unexpected strict hybrid TLS config: min=%x curves=%v", strict.MinVersion, strict.CurvePreferences)
	}
	if len(SHA3_512Hex([]byte("harbouros"))) != 128 {
		t.Fatal("expected 128 hex chars from SHA3-512")
	}
	if len(SHA512Hex([]byte("harbouros"))) != 128 {
		t.Fatal("expected 128 hex chars from SHA-512")
	}
}
