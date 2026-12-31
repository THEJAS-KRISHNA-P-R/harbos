package anchoring

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/harbouros/backend/internal/crypto/pqc"
)

const SignatureAlgEd25519 = "ED25519"

// AnchorRecord contains strictly non-PII ledger head metadata for external anchoring.
type AnchorRecord struct {
	AnchorID     string    `json:"anchorId"`
	TenantID     string    `json:"tenantId"`
	LastEntrySeq int64     `json:"lastEntrySeq"`
	HeadHash     string    `json:"headHash"`
	AnchoredAt   time.Time `json:"anchoredAt"`
}

// SignedAnchor is the canonical Ed25519-signed envelope written to the append-only sink and DB.
type SignedAnchor struct {
	AnchorID     string `json:"anchorId"`
	TenantID     string `json:"tenantId"`
	LastEntrySeq int64  `json:"lastEntrySeq"`
	HeadHash     string `json:"headHash"`
	AnchoredAt   string `json:"anchoredAt"`
	KeyID        string `json:"keyId"`
	SignatureAlg string `json:"signatureAlg"`
	SignatureB64 string `json:"signatureB64"`
}

// CanonicalAnchorMessage builds an unambiguous newline-delimited signing payload.
func CanonicalAnchorMessage(s SignedAnchor) []byte {
	return []byte(strings.Join([]string{
		"harbouros-anchor-v1",
		s.TenantID,
		strconv.FormatInt(s.LastEntrySeq, 10),
		s.HeadHash,
		s.AnchoredAt,
		s.KeyID,
	}, "\n"))
}

// ParsePrivateKeyBase64 accepts either a 32-byte Ed25519 seed or a 64-byte private key encoded in base64.
func ParsePrivateKeyBase64(raw string) (ed25519.PrivateKey, error) {
	b, err := base64.StdEncoding.DecodeString(strings.TrimSpace(raw))
	if err != nil {
		return nil, fmt.Errorf("decode Ed25519 private key: %w", err)
	}
	switch len(b) {
	case ed25519.SeedSize:
		return ed25519.NewKeyFromSeed(b), nil
	case ed25519.PrivateKeySize:
		return ed25519.PrivateKey(b), nil
	default:
		return nil, fmt.Errorf("invalid Ed25519 private key length %d (expected %d or %d bytes)", len(b), ed25519.SeedSize, ed25519.PrivateKeySize)
	}
}

// ParsePublicKeyBase64 decodes a 32-byte Ed25519 public key encoded in base64.
func ParsePublicKeyBase64(raw string) (ed25519.PublicKey, error) {
	b, err := base64.StdEncoding.DecodeString(strings.TrimSpace(raw))
	if err != nil {
		return nil, fmt.Errorf("decode Ed25519 public key: %w", err)
	}
	if len(b) != ed25519.PublicKeySize {
		return nil, fmt.Errorf("invalid Ed25519 public key length %d (expected %d bytes)", len(b), ed25519.PublicKeySize)
	}
	return ed25519.PublicKey(b), nil
}

// SignAnchor produces an Ed25519-signed anchor envelope containing zero PII.
func SignAnchor(priv ed25519.PrivateKey, keyID string, rec AnchorRecord) (SignedAnchor, error) {
	if len(priv) != ed25519.PrivateKeySize {
		return SignedAnchor{}, errors.New("invalid Ed25519 private key")
	}
	if strings.TrimSpace(rec.TenantID) == "" || len(rec.HeadHash) != 64 || rec.LastEntrySeq < 0 {
		return SignedAnchor{}, errors.New("invalid anchor record fields")
	}
	if strings.TrimSpace(keyID) == "" {
		keyID = "ed25519-primary"
	}
	s := SignedAnchor{
		AnchorID:     rec.AnchorID,
		TenantID:     rec.TenantID,
		LastEntrySeq: rec.LastEntrySeq,
		HeadHash:     strings.ToLower(rec.HeadHash),
		AnchoredAt:   rec.AnchoredAt.UTC().Format(time.RFC3339Nano),
		KeyID:        keyID,
		SignatureAlg: SignatureAlgEd25519,
	}
	sig := ed25519.Sign(priv, CanonicalAnchorMessage(s))
	s.SignatureB64 = base64.StdEncoding.EncodeToString(sig)
	return s, nil
}

// VerifyAnchor checks algorithm, hash shape, and Ed25519 signature over the canonical payload.
func VerifyAnchor(pub ed25519.PublicKey, s SignedAnchor) error {
	if len(pub) != ed25519.PublicKeySize {
		return errors.New("invalid Ed25519 public key")
	}
	if s.SignatureAlg != SignatureAlgEd25519 {
		return fmt.Errorf("unsupported anchor signatureAlg %q", s.SignatureAlg)
	}
	if strings.TrimSpace(s.TenantID) == "" || len(s.HeadHash) != 64 || s.LastEntrySeq < 0 {
		return errors.New("invalid anchor payload")
	}
	sig, err := base64.StdEncoding.DecodeString(strings.TrimSpace(s.SignatureB64))
	if err != nil {
		return fmt.Errorf("decode anchor signature: %w", err)
	}
	if !ed25519.Verify(pub, CanonicalAnchorMessage(s), sig) {
		return errors.New("Ed25519 anchor signature verification failed")
	}
	return nil
}

// ObjectKey returns the deterministic retention-locked path for an anchor JSON file.
func ObjectKey(s SignedAnchor) string {
	safeTenant := strings.ReplaceAll(strings.ReplaceAll(s.TenantID, "/", "_"), "..", "_")
	safeID := strings.ReplaceAll(strings.ReplaceAll(s.AnchorID, "/", "_"), "..", "_")
	return fmt.Sprintf("anchors/%s/%s.json", safeTenant, safeID)
}

func resolveFilePath(bucketURL, objKey string) (string, error) {
	u, err := url.Parse(bucketURL)
	if err != nil || u.Scheme != "file" {
		return "", fmt.Errorf("invalid file:// anchor URL %q", bucketURL)
	}
	baseDir := filepath.Clean(u.Path)
	if baseDir == "" || baseDir == "." {
		return "", errors.New("file:// anchor URL requires an absolute directory path")
	}
	full := filepath.Clean(filepath.Join(baseDir, filepath.FromSlash(objKey)))
	if !strings.HasPrefix(full, baseDir+string(os.PathSeparator)) {
		return "", fmt.Errorf("anchor path traversal blocked: %q", objKey)
	}
	return full, nil
}

var defaultAnchorHTTPClient = &http.Client{
	Timeout: 15 * time.Second,
	Transport: &http.Transport{
		TLSClientConfig:     pqc.NewHybridTLSConfig(),
		MaxIdleConns:        16,
		MaxIdleConnsPerHost: 8,
		IdleConnTimeout:     90 * time.Second,
	},
}

// PushToBucket writes the signed anchor once (write-once semantics) to a file:// directory
// or an HTTPS object-lock-enabled bucket URL (GCS/S3 compatible PUT endpoint).
func PushToBucket(ctx context.Context, client *http.Client, bucketURL, authToken string, s SignedAnchor) (string, error) {
	body, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return "", err
	}
	key := ObjectKey(s)
	if strings.HasPrefix(bucketURL, "file://") {
		target, err := resolveFilePath(bucketURL, key)
		if err != nil {
			return "", err
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o750); err != nil {
			return "", err
		}
		// O_EXCL enforces write-once semantics on the local append-only directory.
		f, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o440)
		if err != nil {
			return "", fmt.Errorf("write-once anchor file %s: %w", target, err)
		}
		_, wErr := f.Write(body)
		cErr := f.Close()
		if wErr != nil {
			return "", wErr
		}
		if cErr != nil {
			return "", cErr
		}
		return "file://" + target, nil
	}

	if client == nil {
		client = defaultAnchorHTTPClient
	}
	targetURL := strings.TrimRight(bucketURL, "/") + "/" + key
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, targetURL, bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	if strings.TrimSpace(authToken) != "" {
		req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(authToken))
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("push anchor to bucket: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return "", fmt.Errorf("bucket PUT returned %d: %s", resp.StatusCode, strings.TrimSpace(string(msg)))
	}
	return targetURL, nil
}

// FetchFromBucket retrieves a previously pushed signed anchor JSON by URI or derived object key.
func FetchFromBucket(ctx context.Context, client *http.Client, bucketURL, authToken, sinkURI string, s SignedAnchor) (SignedAnchor, error) {
	var raw []byte
	var err error
	if strings.HasPrefix(sinkURI, "file://") || (sinkURI == "" && strings.HasPrefix(bucketURL, "file://")) {
		target, err := resolveFilePath(bucketURL, ObjectKey(s))
		if err != nil {
			return SignedAnchor{}, err
		}
		raw, err = os.ReadFile(target)
		if err != nil {
			return SignedAnchor{}, fmt.Errorf("read external anchor %s: %w", target, err)
		}
	} else {
		if client == nil {
			client = defaultAnchorHTTPClient
		}
		targetURL := sinkURI
		if targetURL == "" {
			targetURL = strings.TrimRight(bucketURL, "/") + "/" + ObjectKey(s)
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
		if err != nil {
			return SignedAnchor{}, err
		}
		if strings.TrimSpace(authToken) != "" {
			req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(authToken))
		}
		resp, err := client.Do(req)
		if err != nil {
			return SignedAnchor{}, fmt.Errorf("fetch external anchor: %w", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return SignedAnchor{}, fmt.Errorf("external anchor GET returned %d", resp.StatusCode)
		}
		raw, err = io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		if err != nil {
			return SignedAnchor{}, err
		}
	}
	var out SignedAnchor
	if err := json.Unmarshal(raw, &out); err != nil {
		return SignedAnchor{}, fmt.Errorf("decode external anchor JSON: %w", err)
	}
	return out, nil
}

// PushToWebhook optionally sends the signed anchor to an external HTTPS webhook endpoint.
func PushToWebhook(ctx context.Context, client *http.Client, webhookURL, secret string, s SignedAnchor) error {
	if strings.TrimSpace(webhookURL) == "" {
		return nil
	}
	if client == nil {
		client = defaultAnchorHTTPClient
	}
	body, err := json.Marshal(s)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, webhookURL, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if strings.TrimSpace(secret) != "" {
		mac := hmac.New(sha256.New, []byte(secret))
		_, _ = mac.Write(body)
		req.Header.Set("X-HarbourOS-Signature", hex.EncodeToString(mac.Sum(nil)))
	}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("anchor webhook POST: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("anchor webhook returned %d", resp.StatusCode)
	}
	return nil
}
