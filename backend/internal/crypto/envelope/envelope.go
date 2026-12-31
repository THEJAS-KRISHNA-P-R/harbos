package envelope

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/hex"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

const (
	versionPrefix    = "v1"
	versionPrefixV2  = "v2"
	ivBytes          = 12
	tagBytes         = 16
	saltBytesV2      = 32
	hkdfInfoEncV2    = "harbouros-envelope-aes256gcm-v2"
	hkdfInfoBlindV2  = "harbouros-blind-index-hmac-sha512-v2"
)

var (
	hex64Re = regexp.MustCompile(`^[0-9a-fA-F]{64}$`)
	ifscRe  = regexp.MustCompile(`^[A-Z]{4}0[A-Z0-9]{6}$`)
	acctRe  = regexp.MustCompile(`^[0-9]{9,18}$`)
	utrRe   = regexp.MustCompile(`^[A-Z0-9]{12,22}$`)
)

func deriveAES256Key(masterKey string) ([]byte, error) {
	trimmed := strings.TrimSpace(masterKey)
	if len(trimmed) < 32 {
		return nil, errors.New("APP_ENCRYPTION_KEY must be at least 32 bytes")
	}
	if hex64Re.MatchString(trimmed) {
		return hex.DecodeString(trimmed)
	}
	sum := sha256.Sum256([]byte(trimmed))
	return sum[:], nil
}

// Encrypt produces byte-for-byte compatible v1:<ivHex>:<tagHex>:<ciphertextHex> AES-256-GCM
// ciphertexts matching src/server/platform/crypto-envelope.ts.
func Encrypt(plaintext, masterKey, aad string) (string, error) {
	key, err := deriveAES256Key(masterKey)
	if err != nil {
		return "", err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	iv := make([]byte, ivBytes)
	if _, err := rand.Read(iv); err != nil {
		return "", err
	}
	// Go's gcm.Seal appends the 16-byte auth tag to the end of ciphertext.
	sealed := gcm.Seal(nil, iv, []byte(plaintext), []byte(aad))
	if len(sealed) < tagBytes {
		return "", errors.New("unexpected short GCM output")
	}
	ct := sealed[:len(sealed)-tagBytes]
	tag := sealed[len(sealed)-tagBytes:]
	return fmt.Sprintf("%s:%s:%s:%s",
		versionPrefix,
		hex.EncodeToString(iv),
		hex.EncodeToString(tag),
		hex.EncodeToString(ct),
	), nil
}

func deriveV2Subkey(masterKey string, salt []byte, info string, keyLen int) ([]byte, error) {
	ikm, err := deriveAES256Key(masterKey)
	if err != nil {
		return nil, err
	}
	return hkdf.Key(sha512.New, ikm, salt, info, keyLen)
}

// EncryptV2 produces a domain-separated v2:<saltHex>:<ivHex>:<tagHex>:<ciphertextHex>
// AES-256-GCM envelope using a unique per-message HKDF-SHA512 subkey (256-bit key,
// CNSA 2.0 / post-quantum symmetric security margin).
func EncryptV2(plaintext, masterKey, aad string) (string, error) {
	salt := make([]byte, saltBytesV2)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	key, err := deriveV2Subkey(masterKey, salt, hkdfInfoEncV2, 32)
	if err != nil {
		return "", err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	iv := make([]byte, ivBytes)
	if _, err := rand.Read(iv); err != nil {
		return "", err
	}
	sealed := gcm.Seal(nil, iv, []byte(plaintext), []byte(aad))
	if len(sealed) < tagBytes {
		return "", errors.New("unexpected short GCM output")
	}
	ct := sealed[:len(sealed)-tagBytes]
	tag := sealed[len(sealed)-tagBytes:]
	return fmt.Sprintf("%s:%s:%s:%s:%s",
		versionPrefixV2,
		hex.EncodeToString(salt),
		hex.EncodeToString(iv),
		hex.EncodeToString(tag),
		hex.EncodeToString(ct),
	), nil
}

// Decrypt verifies the AES-256-GCM authentication tag and tenant/row AAD binding
// for both v1 (legacy cross-language) and v2 (HKDF-SHA512 per-message key) envelopes.
func Decrypt(ciphertext, masterKey, aad string) (string, error) {
	parts := strings.Split(ciphertext, ":")
	var (
		key   []byte
		ivHex string
		tagHex string
		ctHex string
		err   error
	)
	switch {
	case len(parts) == 4 && parts[0] == versionPrefix:
		key, err = deriveAES256Key(masterKey)
		ivHex, tagHex, ctHex = parts[1], parts[2], parts[3]
	case len(parts) == 5 && parts[0] == versionPrefixV2:
		salt, sErr := hex.DecodeString(parts[1])
		if sErr != nil || len(salt) != saltBytesV2 {
			return "", errors.New("invalid v2 HKDF salt")
		}
		key, err = deriveV2Subkey(masterKey, salt, hkdfInfoEncV2, 32)
		ivHex, tagHex, ctHex = parts[2], parts[3], parts[4]
	default:
		return "", errors.New("malformed encrypted envelope format")
	}
	if err != nil {
		return "", err
	}
	iv, err := hex.DecodeString(ivHex)
	if err != nil || len(iv) != ivBytes {
		return "", errors.New("invalid AES-256-GCM IV")
	}
	tag, err := hex.DecodeString(tagHex)
	if err != nil || len(tag) != tagBytes {
		return "", errors.New("invalid AES-256-GCM auth tag")
	}
	ct, err := hex.DecodeString(ctHex)
	if err != nil {
		return "", errors.New("invalid AES-256-GCM ciphertext hex")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	combined := make([]byte, 0, len(ct)+len(tag))
	combined = append(combined, ct...)
	combined = append(combined, tag...)
	plain, err := gcm.Open(nil, iv, combined, []byte(aad))
	if err != nil {
		return "", errors.New("envelope decryption failed: authentication tag or AAD mismatch")
	}
	return string(plain), nil
}

// ComputeBlindIndex matches src/server/platform/crypto-envelope.ts HMAC-SHA256 blind index.
func ComputeBlindIndex(normalizedValue, masterKey string) (string, error) {
	key, err := deriveAES256Key(masterKey)
	if err != nil {
		return "", err
	}
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte("blind-index:v1:" + normalizedValue))
	return hex.EncodeToString(mac.Sum(nil)), nil
}

// ComputeBlindIndexV2 derives an isolated HMAC-SHA512 subkey via HKDF-SHA512 so blind
// indexing never reuses the AES-256-GCM encryption key and provides full 512-bit MAC margin.
func ComputeBlindIndexV2(normalizedValue, masterKey string) (string, error) {
	subkey, err := deriveV2Subkey(masterKey, nil, hkdfInfoBlindV2, 64)
	if err != nil {
		return "", err
	}
	mac := hmac.New(sha512.New, subkey)
	mac.Write([]byte("blind-index:v2:" + normalizedValue))
	return hex.EncodeToString(mac.Sum(nil)), nil
}

func ValidateIFSC(raw string) (string, error) {
	clean := strings.ToUpper(strings.TrimSpace(raw))
	if !ifscRe.MatchString(clean) {
		return "", fmt.Errorf("invalid IFSC code %q: expected 4 letters + 0 + 6 alphanumeric chars", raw)
	}
	return clean, nil
}

func ValidateBankAccountNumber(raw string) (string, error) {
	clean := strings.TrimSpace(raw)
	if !acctRe.MatchString(clean) {
		return "", errors.New("invalid bank account number: expected 9 to 18 digits")
	}
	return clean, nil
}

func MaskBankAccountNumber(acct string) string {
	clean := strings.TrimSpace(acct)
	if len(clean) <= 4 {
		return "XXXX"
	}
	return strings.Repeat("X", len(clean)-4) + clean[len(clean)-4:]
}

func ValidateUTR(raw string) (string, error) {
	clean := strings.ToUpper(strings.TrimSpace(raw))
	if !utrRe.MatchString(clean) {
		return "", fmt.Errorf("invalid NEFT/RTGS/IMPS UTR %q", raw)
	}
	return clean, nil
}
