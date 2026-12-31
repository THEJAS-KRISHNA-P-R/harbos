package pqc

import (
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/mlkem"
	"crypto/rand"
	"crypto/sha3"
	"crypto/sha512"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
)

const (
	// SuiteHybridX25519MLKEM1024 identifies the hybrid post-quantum KEM combining
	// FIPS 203 ML-KEM-1024 (Category 5) with classical X25519 via HKDF-SHA512.
	SuiteHybridX25519MLKEM1024 = "pqc1-x25519-mlkem1024-hkdf-sha512"
	hybridKEMInfo              = "harbouros-pqc-hybrid-kem-v1"
	sharedSecretBytes          = 32
	x25519PublicKeyBytes       = 32
	x25519PrivateKeyBytes      = 32
)

// HybridPublicKey holds both the classical X25519 and post-quantum ML-KEM-1024 public keys.
type HybridPublicKey struct {
	X25519 *ecdh.PublicKey
	MLKEM  *mlkem.EncapsulationKey1024
}

// HybridKeyPair holds both the classical X25519 and post-quantum ML-KEM-1024 private keys.
type HybridKeyPair struct {
	X25519 *ecdh.PrivateKey
	MLKEM  *mlkem.DecapsulationKey1024
}

// HybridCiphertext holds both encapsulated components produced by Encapsulate.
type HybridCiphertext struct {
	Suite            string `json:"suite"`
	X25519Ephemeral  string `json:"x25519EphemeralB64"`
	MLKEMCiphertext  string `json:"mlkemCiphertextB64"`
	DomainSaltBase64 string `json:"saltB64"`
}

// GenerateHybridKeyPair creates a fresh X25519 + ML-KEM-1024 keypair using crypto/rand.
func GenerateHybridKeyPair() (*HybridKeyPair, error) {
	xPriv, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("generate X25519 key: %w", err)
	}
	mlPriv, err := mlkem.GenerateKey1024()
	if err != nil {
		return nil, fmt.Errorf("generate ML-KEM-1024 key: %w", err)
	}
	return &HybridKeyPair{
		X25519: xPriv,
		MLKEM:  mlPriv,
	}, nil
}

// PublicKey returns the hybrid public key corresponding to kp.
func (kp *HybridKeyPair) PublicKey() (*HybridPublicKey, error) {
	if kp == nil || kp.X25519 == nil || kp.MLKEM == nil {
		return nil, errors.New("hybrid keypair is not initialized")
	}
	return &HybridPublicKey{
		X25519: kp.X25519.PublicKey(),
		MLKEM:  kp.MLKEM.EncapsulationKey(),
	}, nil
}

// MarshalPublicKey encodes a HybridPublicKey into a versioned base64 string.
func (pk *HybridPublicKey) Marshal() (string, error) {
	if pk == nil || pk.X25519 == nil || pk.MLKEM == nil {
		return "", errors.New("hybrid public key is not initialized")
	}
	xBytes := pk.X25519.Bytes()
	mlBytes := pk.MLKEM.Bytes()
	buf := make([]byte, 0, len(xBytes)+len(mlBytes))
	buf = append(buf, xBytes...)
	buf = append(buf, mlBytes...)
	return SuiteHybridX25519MLKEM1024 + ":" + base64.StdEncoding.EncodeToString(buf), nil
}

// ParseHybridPublicKey decodes a versioned HybridPublicKey encoded by Marshal.
func ParseHybridPublicKey(encoded string) (*HybridPublicKey, error) {
	parts := strings.SplitN(strings.TrimSpace(encoded), ":", 2)
	if len(parts) != 2 || parts[0] != SuiteHybridX25519MLKEM1024 {
		return nil, errors.New("unsupported or malformed hybrid public key suite")
	}
	raw, err := base64.StdEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, fmt.Errorf("decode hybrid public key: %w", err)
	}
	wantLen := x25519PublicKeyBytes + mlkem.EncapsulationKeySize1024
	if len(raw) != wantLen {
		return nil, fmt.Errorf("invalid hybrid public key length %d (want %d)", len(raw), wantLen)
	}
	xPub, err := ecdh.X25519().NewPublicKey(raw[:x25519PublicKeyBytes])
	if err != nil {
		return nil, fmt.Errorf("parse X25519 public key: %w", err)
	}
	mlPub, err := mlkem.NewEncapsulationKey1024(raw[x25519PublicKeyBytes:])
	if err != nil {
		return nil, fmt.Errorf("parse ML-KEM-1024 encapsulation key: %w", err)
	}
	return &HybridPublicKey{
		X25519: xPub,
		MLKEM:  mlPub,
	}, nil
}

// MarshalPrivateSeed encodes the 32-byte X25519 scalar and 64-byte ML-KEM-1024 seed.
func (kp *HybridKeyPair) MarshalPrivateSeed() (string, error) {
	if kp == nil || kp.X25519 == nil || kp.MLKEM == nil {
		return "", errors.New("hybrid keypair is not initialized")
	}
	xSeed := kp.X25519.Bytes()
	mlSeed := kp.MLKEM.Bytes()
	buf := make([]byte, 0, len(xSeed)+len(mlSeed))
	buf = append(buf, xSeed...)
	buf = append(buf, mlSeed...)
	return SuiteHybridX25519MLKEM1024 + ":" + base64.StdEncoding.EncodeToString(buf), nil
}

// ParseHybridPrivateSeed reconstructs a HybridKeyPair from MarshalPrivateSeed output.
func ParseHybridPrivateSeed(encoded string) (*HybridKeyPair, error) {
	parts := strings.SplitN(strings.TrimSpace(encoded), ":", 2)
	if len(parts) != 2 || parts[0] != SuiteHybridX25519MLKEM1024 {
		return nil, errors.New("unsupported or malformed hybrid private seed suite")
	}
	raw, err := base64.StdEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, fmt.Errorf("decode hybrid private seed: %w", err)
	}
	wantLen := x25519PrivateKeyBytes + mlkem.SeedSize
	if len(raw) != wantLen {
		return nil, fmt.Errorf("invalid hybrid private seed length %d (want %d)", len(raw), wantLen)
	}
	xPriv, err := ecdh.X25519().NewPrivateKey(raw[:x25519PrivateKeyBytes])
	if err != nil {
		return nil, fmt.Errorf("parse X25519 private key: %w", err)
	}
	mlPriv, err := mlkem.NewDecapsulationKey1024(raw[x25519PrivateKeyBytes:])
	if err != nil {
		return nil, fmt.Errorf("parse ML-KEM-1024 decapsulation seed: %w", err)
	}
	return &HybridKeyPair{
		X25519: xPriv,
		MLKEM:  mlPriv,
	}, nil
}

func combineHybridSecret(xShared, mlShared, ephPub, mlCT, salt []byte) ([]byte, error) {
	// Concatenate both shared secrets and bind the transcript (ephemeral public key + ML-KEM ciphertext)
	// via HKDF-SHA512 so neither primitive alone can be downgraded or swapped.
	ikm := make([]byte, 0, len(xShared)+len(mlShared)+len(ephPub)+len(mlCT))
	ikm = append(ikm, mlShared...)
	ikm = append(ikm, xShared...)
	ikm = append(ikm, ephPub...)
	ikm = append(ikm, mlCT...)
	return hkdf.Key(sha512.New, ikm, salt, hybridKEMInfo, sharedSecretBytes)
}

// Encapsulate derives a 256-bit hybrid post-quantum shared secret for recipient pk.
// The secret remains secure unless BOTH ML-KEM-1024 and X25519 are broken.
func Encapsulate(pk *HybridPublicKey) (sharedSecret []byte, ct HybridCiphertext, err error) {
	if pk == nil || pk.X25519 == nil || pk.MLKEM == nil {
		return nil, HybridCiphertext{}, errors.New("hybrid public key is not initialized")
	}
	ephPriv, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return nil, HybridCiphertext{}, fmt.Errorf("generate ephemeral X25519 key: %w", err)
	}
	xShared, err := ephPriv.ECDH(pk.X25519)
	if err != nil {
		return nil, HybridCiphertext{}, fmt.Errorf("X25519 agreement: %w", err)
	}
	mlShared, mlCT := pk.MLKEM.Encapsulate()
	salt := make([]byte, 32)
	if _, err := rand.Read(salt); err != nil {
		return nil, HybridCiphertext{}, fmt.Errorf("generate HKDF salt: %w", err)
	}
	ephPubBytes := ephPriv.PublicKey().Bytes()
	combined, err := combineHybridSecret(xShared, mlShared, ephPubBytes, mlCT, salt)
	if err != nil {
		return nil, HybridCiphertext{}, fmt.Errorf("HKDF-SHA512 combine: %w", err)
	}
	return combined, HybridCiphertext{
		Suite:            SuiteHybridX25519MLKEM1024,
		X25519Ephemeral:  base64.StdEncoding.EncodeToString(ephPubBytes),
		MLKEMCiphertext:  base64.StdEncoding.EncodeToString(mlCT),
		DomainSaltBase64: base64.StdEncoding.EncodeToString(salt),
	}, nil
}

// Decapsulate recovers the 256-bit hybrid post-quantum shared secret using kp.
func Decapsulate(kp *HybridKeyPair, ct HybridCiphertext) ([]byte, error) {
	if kp == nil || kp.X25519 == nil || kp.MLKEM == nil {
		return nil, errors.New("hybrid keypair is not initialized")
	}
	if ct.Suite != SuiteHybridX25519MLKEM1024 {
		return nil, fmt.Errorf("unsupported hybrid KEM suite %q", ct.Suite)
	}
	ephPubBytes, err := base64.StdEncoding.DecodeString(strings.TrimSpace(ct.X25519Ephemeral))
	if err != nil || len(ephPubBytes) != x25519PublicKeyBytes {
		return nil, errors.New("invalid ephemeral X25519 public key")
	}
	mlCT, err := base64.StdEncoding.DecodeString(strings.TrimSpace(ct.MLKEMCiphertext))
	if err != nil || len(mlCT) != mlkem.CiphertextSize1024 {
		return nil, errors.New("invalid ML-KEM-1024 ciphertext")
	}
	salt, err := base64.StdEncoding.DecodeString(strings.TrimSpace(ct.DomainSaltBase64))
	if err != nil || len(salt) != 32 {
		return nil, errors.New("invalid hybrid KEM salt")
	}
	ephPub, err := ecdh.X25519().NewPublicKey(ephPubBytes)
	if err != nil {
		return nil, fmt.Errorf("parse ephemeral X25519 public key: %w", err)
	}
	xShared, err := kp.X25519.ECDH(ephPub)
	if err != nil {
		return nil, fmt.Errorf("X25519 agreement: %w", err)
	}
	mlShared, err := kp.MLKEM.Decapsulate(mlCT)
	if err != nil {
		return nil, fmt.Errorf("ML-KEM-1024 decapsulate: %w", err)
	}
	combined, err := combineHybridSecret(xShared, mlShared, ephPubBytes, mlCT, salt)
	if err != nil {
		return nil, fmt.Errorf("HKDF-SHA512 combine: %w", err)
	}
	return combined, nil
}

// SHA3_512Hex computes a lowercase hex SHA3-512 digest (FIPS 202) with full post-quantum collision margin.
func SHA3_512Hex(data []byte) string {
	sum := sha3.Sum512(data)
	return hex.EncodeToString(sum[:])
}

// SHA512Hex computes a lowercase hex SHA-512 digest.
func SHA512Hex(data []byte) string {
	sum := sha512.Sum512(data)
	return hex.EncodeToString(sum[:])
}

// NewHybridTLSConfig returns a TLS client/server configuration that prefers Go 1.24's
// native hybrid post-quantum key exchange (X25519MLKEM768) over TLS 1.3 while retaining
// TLS 1.2 fallback for external third-party webhook/SMS endpoints.
func NewHybridTLSConfig() *tls.Config {
	return &tls.Config{
		MinVersion: tls.VersionTLS12,
		CurvePreferences: []tls.CurveID{
			tls.X25519MLKEM768,
			tls.X25519,
			tls.CurveP256,
		},
	}
}

// NewStrictHybridTLSConfig enforces TLS 1.3 minimum and prefers X25519MLKEM768 hybrid PQ key exchange.
func NewStrictHybridTLSConfig() *tls.Config {
	return &tls.Config{
		MinVersion: tls.VersionTLS13,
		CurvePreferences: []tls.CurveID{
			tls.X25519MLKEM768,
			tls.X25519,
			tls.CurveP256,
		},
	}
}
