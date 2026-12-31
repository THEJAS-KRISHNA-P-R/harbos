package auth

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/sha512"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"math/big"
	"strconv"
	"strings"
	"time"

	"golang.org/x/crypto/scrypt"
)

const (
	JWTIssuer   = "harbouros"
	JWTAudience = "harbouros-api"
	AccessTTL   = 15 * time.Minute
)

type SessionClaims struct {
	Sub         string `json:"sub"`
	TenantID    string `json:"tenantId"`
	Role        string `json:"role"`
	FullName    string `json:"fullName"`
	PhoneE164   string `json:"phoneE164"`
	EntityRefID string `json:"entityRefId,omitempty"`
	Iss         string `json:"iss"`
	Aud         string `json:"aud"`
	Jti         string `json:"jti"`
	Iat         int64  `json:"iat"`
	IatMs       int64  `json:"iatMs"`
	Exp         int64  `json:"exp"`
}

func GenerateNumericOTP() (string, error) {
	n, err := rand.Int(rand.Reader, big.NewInt(900000))
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%06d", n.Int64()+100000), nil
}

func HashOTPChallenge(otp, salt string) string {
	mac := hmac.New(sha256.New, []byte(salt))
	mac.Write([]byte("otp:v1:" + strings.TrimSpace(otp)))
	return hex.EncodeToString(mac.Sum(nil))
}

func VerifyOTPChallenge(otp, salt, expectedHash string) bool {
	actual := HashOTPChallenge(otp, salt)
	return subtle.ConstantTimeCompare([]byte(actual), []byte(expectedHash)) == 1
}

// HashSupervisorPIN hashes a 6-digit supervisor PIN with per-user CSPRNG salt using scrypt.
func HashSupervisorPIN(pin string) (string, error) {
	if len(strings.TrimSpace(pin)) < 4 {
		return "", errors.New("supervisor PIN must be at least 4 characters")
	}
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	dk, err := scrypt.Key([]byte(pin), salt, 16384, 8, 1, 32)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("scrypt$16384$8$1$%s$%s", hex.EncodeToString(salt), hex.EncodeToString(dk)), nil
}

func VerifySupervisorPIN(pin, encoded string) bool {
	parts := strings.Split(encoded, "$")
	if len(parts) != 6 || parts[0] != "scrypt" {
		return false
	}
	nVal, err := strconv.Atoi(parts[1])
	if err != nil || nVal < 1024 || nVal > 1<<20 || (nVal&(nVal-1)) != 0 {
		return false
	}
	rVal, err := strconv.Atoi(parts[2])
	if err != nil || rVal < 1 || rVal > 32 {
		return false
	}
	pVal, err := strconv.Atoi(parts[3])
	if err != nil || pVal < 1 || pVal > 16 {
		return false
	}
	salt, err := hex.DecodeString(parts[4])
	if err != nil || len(salt) < 8 {
		return false
	}
	expected, err := hex.DecodeString(parts[5])
	if err != nil || len(expected) < 16 || len(expected) > 64 {
		return false
	}
	dk, err := scrypt.Key([]byte(pin), salt, nVal, rVal, pVal, len(expected))
	if err != nil {
		return false
	}
	return subtle.ConstantTimeCompare(dk, expected) == 1
}

func SignAccessJWT(claims SessionClaims, secret string, now time.Time) (string, error) {
	if len(secret) < 16 {
		return "", errors.New("JWT secret too short")
	}
	if claims.Jti == "" {
		b := make([]byte, 16)
		if _, err := rand.Read(b); err != nil {
			return "", fmt.Errorf("generate JWT jti: %w", err)
		}
		claims.Jti = hex.EncodeToString(b)
	}
	claims.Iss = JWTIssuer
	claims.Aud = JWTAudience
	claims.Iat = now.Unix()
	claims.IatMs = now.UnixMilli()
	claims.Exp = now.Add(AccessTTL).Unix()

	headerBytes, err := json.Marshal(map[string]string{"alg": "HS512", "typ": "JWT"})
	if err != nil {
		return "", fmt.Errorf("marshal JWT header: %w", err)
	}
	payloadBytes, err := json.Marshal(claims)
	if err != nil {
		return "", err
	}
	enc := base64.RawURLEncoding
	signingInput := enc.EncodeToString(headerBytes) + "." + enc.EncodeToString(payloadBytes)
	mac := hmac.New(sha512.New, []byte(secret))
	mac.Write([]byte(signingInput))
	sig := enc.EncodeToString(mac.Sum(nil))
	return signingInput + "." + sig, nil
}

func VerifyAccessJWT(token, secret string, now time.Time, revokedBefore *time.Time) (SessionClaims, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return SessionClaims{}, errors.New("malformed JWT")
	}
	enc := base64.RawURLEncoding
	headerJSON, err := enc.DecodeString(parts[0])
	if err != nil {
		return SessionClaims{}, errors.New("invalid JWT header encoding")
	}
	var hdr struct {
		Alg string `json:"alg"`
	}
	if err := json.Unmarshal(headerJSON, &hdr); err != nil {
		return SessionClaims{}, errors.New("unsupported JWT algorithm")
	}
	var hashFn func() hash.Hash
	switch hdr.Alg {
	case "HS512":
		hashFn = sha512.New
	case "HS256":
		// Keep verifying HS256 during rolling upgrades from older replicas.
		hashFn = sha256.New
	default:
		return SessionClaims{}, errors.New("unsupported JWT algorithm")
	}

	signingInput := parts[0] + "." + parts[1]
	mac := hmac.New(hashFn, []byte(secret))
	mac.Write([]byte(signingInput))
	expectedSig := mac.Sum(nil)
	providedSig, err := enc.DecodeString(parts[2])
	if err != nil || !hmac.Equal(providedSig, expectedSig) {
		return SessionClaims{}, errors.New("invalid JWT signature")
	}

	payloadJSON, err := enc.DecodeString(parts[1])
	if err != nil {
		return SessionClaims{}, errors.New("invalid JWT payload encoding")
	}
	var claims SessionClaims
	if err := json.Unmarshal(payloadJSON, &claims); err != nil {
		return SessionClaims{}, errors.New("invalid JWT payload JSON")
	}
	if claims.Iss != JWTIssuer || claims.Aud != JWTAudience {
		return SessionClaims{}, errors.New("invalid JWT issuer or audience")
	}
	if now.Unix() >= claims.Exp {
		return SessionClaims{}, errors.New("JWT expired")
	}
	if revokedBefore != nil && claims.IatMs < revokedBefore.UnixMilli() {
		return SessionClaims{}, errors.New("session revoked")
	}
	return claims, nil
}

// VerifyHMACSHA256Hex decodes the hex signature and validates it with hmac.Equal.
func VerifyHMACSHA256Hex(rawBody []byte, secret, providedHex string) bool {
	if secret == "" {
		return false
	}
	cleaned := strings.TrimSpace(providedHex)
	if cleaned == "" {
		return false
	}
	provided, err := hex.DecodeString(cleaned)
	if err != nil {
		return false
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(rawBody)
	expected := mac.Sum(nil)
	return hmac.Equal(provided, expected)
}

// SignHMACSHA256Hex computes a lowercase hex HMAC-SHA256 signature.
func SignHMACSHA256Hex(payload, secret string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(payload))
	return hex.EncodeToString(mac.Sum(nil))
}

// GenerateOpaqueRefreshToken returns a cryptographically random 32-byte hex token and its SHA-256 digest.
func GenerateOpaqueRefreshToken() (raw string, hashHex string, err error) {
	buf := make([]byte, 32)
	if _, err = rand.Read(buf); err != nil {
		return "", "", err
	}
	raw = hex.EncodeToString(buf)
	sum := sha256.Sum256([]byte(raw))
	return raw, hex.EncodeToString(sum[:]), nil
}
