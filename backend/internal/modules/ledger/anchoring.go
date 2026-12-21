package ledger

import (
	"context"
	"crypto/ed25519"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/anchoring"
	"github.com/harbouros/backend/internal/domain/ledgerhash"
	"github.com/harbouros/backend/internal/modules/common"
)

type AnchorOptions struct {
	PrivateKey    ed25519.PrivateKey
	KeyID         string
	BucketURL     string
	SinkAuthToken string
	WebhookURL    string
	WebhookSecret string
	HTTPClient    *http.Client
}

type AnchorVerifyOptions struct {
	PublicKey     ed25519.PublicKey
	BucketURL     string
	SinkAuthToken string
	RequireAnchor bool
	HTTPClient    *http.Client
}

type AnchorVerifyResult struct {
	Chain        VerificationResult `json:"chain"`
	AnchorFound  bool               `json:"anchorFound"`
	AnchorID     string             `json:"anchorId,omitempty"`
	AnchorSeq    int64              `json:"anchorSeq,omitempty"`
	AnchorHash   string             `json:"anchorHash,omitempty"`
	ExternalOK   bool               `json:"externalOk"`
	SignatureOK  bool               `json:"signatureOk"`
	AnchorReason string             `json:"anchorReason,omitempty"`
}

// ListAllTenantIDs returns all tenant IDs via the platform pool (for nightly verify-ledger / hourly anchor-ledger).
func (s *Service) ListAllTenantIDs(ctx context.Context) ([]string, error) {
	var ids []string
	err := s.Pools.WithPlatform(ctx, true, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT tenant_id FROM core.tenants ORDER BY tenant_id ASC`)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				return err
			}
			ids = append(ids, id)
		}
		return rows.Err()
	})
	return ids, err
}

// AnchorAllTenants signs each tenant's current ledger head (hashes + seq only; zero PII) with Ed25519,
// pushes to the retention-locked bucket sink and optional webhook FIRST, then records an append-only row
// in ledger.anchor_events.
func (s *Service) AnchorAllTenants(ctx context.Context, opts AnchorOptions) ([]anchoring.SignedAnchor, error) {
	if len(opts.PrivateKey) != ed25519.PrivateKeySize {
		return nil, errors.New("valid Ed25519 private key is required for anchor-ledger")
	}
	now := s.now().UTC()

	type headRow struct {
		tenantID string
		lastSeq  int64
		headHash string
	}
	var heads []headRow
	err := s.Pools.WithPlatform(ctx, true, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			SELECT t.tenant_id, COALESCE(h.last_entry_seq, 0), COALESCE(h.last_row_hash, $1)
			FROM core.tenants t
			LEFT JOIN ledger.heads h ON h.tenant_id = t.tenant_id
			ORDER BY t.tenant_id ASC
		`, ledgerhash.GenesisPrevHash)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var r headRow
			if err := rows.Scan(&r.tenantID, &r.lastSeq, &r.headHash); err != nil {
				return err
			}
			heads = append(heads, r)
		}
		return rows.Err()
	})
	if err != nil {
		return nil, fmt.Errorf("read ledger heads: %w", err)
	}

	var results []anchoring.SignedAnchor
	for _, h := range heads {
		rec := anchoring.AnchorRecord{
			AnchorID:     common.NewID("anc"),
			TenantID:     h.tenantID,
			LastEntrySeq: h.lastSeq,
			HeadHash:     h.headHash,
			AnchoredAt:   now,
		}
		signed, err := anchoring.SignAnchor(opts.PrivateKey, opts.KeyID, rec)
		if err != nil {
			return results, err
		}

		sinkStatus := "LOCAL_ONLY"
		var sinkURI *string
		if strings.TrimSpace(opts.BucketURL) != "" {
			uri, err := anchoring.PushToBucket(ctx, opts.HTTPClient, opts.BucketURL, opts.SinkAuthToken, signed)
			if err != nil {
				sinkStatus = "FAILED"
				if recErr := s.insertAnchorEvent(ctx, signed, nil, sinkStatus); recErr != nil {
					return results, fmt.Errorf("anchor push failed for tenant %s: %w", h.tenantID, errors.Join(err, fmt.Errorf("record failed anchor event: %w", recErr)))
				}
				return results, fmt.Errorf("anchor push failed for tenant %s: %w", h.tenantID, err)
			}
			sinkStatus = "PUSHED"
			sinkURI = &uri
		}
		if strings.TrimSpace(opts.WebhookURL) != "" {
			if err := anchoring.PushToWebhook(ctx, opts.HTTPClient, opts.WebhookURL, opts.WebhookSecret, signed); err != nil {
				if recErr := s.insertAnchorEvent(ctx, signed, sinkURI, "FAILED"); recErr != nil {
					return results, fmt.Errorf("anchor webhook failed for tenant %s: %w", h.tenantID, errors.Join(err, fmt.Errorf("record failed anchor event: %w", recErr)))
				}
				return results, fmt.Errorf("anchor webhook failed for tenant %s: %w", h.tenantID, err)
			}
		}

		if err := s.insertAnchorEvent(ctx, signed, sinkURI, sinkStatus); err != nil {
			return results, fmt.Errorf("record anchor event for tenant %s: %w", h.tenantID, err)
		}
		results = append(results, signed)
	}
	return results, nil
}

func (s *Service) insertAnchorEvent(ctx context.Context, signed anchoring.SignedAnchor, sinkURI *string, sinkStatus string) error {
	t, err := time.Parse(time.RFC3339Nano, signed.AnchoredAt)
	if err != nil {
		return err
	}
	return s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			INSERT INTO ledger.anchor_events (
				anchor_id, tenant_id, last_entry_seq, head_hash, anchored_at,
				key_id, signature_alg, signature_b64, sink_uri, sink_status
			) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
		`, signed.AnchorID, signed.TenantID, signed.LastEntrySeq, signed.HeadHash, t,
			signed.KeyID, signed.SignatureAlg, signed.SignatureB64, sinkURI, sinkStatus)
		return err
	})
}

// VerifyWithAnchors verifies the full SHA-256 chain AND checks the latest anchor_events row's
// Ed25519 signature, DB chain history match at anchor.last_entry_seq, and external sink copy.
func (s *Service) VerifyWithAnchors(ctx context.Context, tenantID string, opts AnchorVerifyOptions) (AnchorVerifyResult, error) {
	chainRes, err := s.VerifyChain(ctx, tenantID)
	if err != nil {
		return AnchorVerifyResult{Chain: chainRes}, err
	}
	out := AnchorVerifyResult{Chain: chainRes}
	if !chainRes.Verified {
		out.AnchorReason = "chain verification failed: " + chainRes.FailureReason
		return out, nil
	}

	var stored anchoring.SignedAnchor
	var anchoredAt time.Time
	var sinkURI *string
	err = s.Pools.WithPlatform(ctx, true, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `
			SELECT anchor_id, tenant_id, last_entry_seq, head_hash, anchored_at,
			       key_id, signature_alg, signature_b64, sink_uri
			FROM ledger.anchor_events
			WHERE tenant_id = $1
			ORDER BY anchored_at DESC
			LIMIT 1
		`, tenantID).Scan(
			&stored.AnchorID, &stored.TenantID, &stored.LastEntrySeq, &stored.HeadHash,
			&anchoredAt, &stored.KeyID, &stored.SignatureAlg, &stored.SignatureB64, &sinkURI,
		)
	})
	if errors.Is(err, pgx.ErrNoRows) {
		if opts.RequireAnchor {
			out.AnchorReason = "missing anchor_events row for tenant " + tenantID
		}
		return out, nil
	}
	if err != nil {
		return out, err
	}
	stored.AnchoredAt = anchoredAt.UTC().Format(time.RFC3339Nano)
	out.AnchorFound = true
	out.AnchorID = stored.AnchorID
	out.AnchorSeq = stored.LastEntrySeq
	out.AnchorHash = stored.HeadHash

	if len(opts.PublicKey) > 0 {
		if err := anchoring.VerifyAnchor(opts.PublicKey, stored); err != nil {
			out.AnchorReason = "anchor signature invalid: " + err.Error()
			return out, nil
		}
		out.SignatureOK = true
	}

	// Confirm the anchored entry_seq still matches the exact hash in ledger.entries (or genesis if seq=0).
	if stored.LastEntrySeq == 0 {
		if stored.HeadHash != ledgerhash.GenesisPrevHash {
			out.AnchorReason = "genesis anchor hash mismatch"
			return out, nil
		}
	} else {
		var dbHash string
		err = s.Pools.WithTenant(ctx, tenantID, true, func(tx pgx.Tx) error {
			return tx.QueryRow(ctx, `SELECT row_hash FROM ledger.entries WHERE tenant_id = $1 AND entry_seq = $2`, tenantID, stored.LastEntrySeq).Scan(&dbHash)
		})
		if err != nil || dbHash != stored.HeadHash {
			out.AnchorReason = fmt.Sprintf("anchor hash mismatch at seq=%d (anchor=%s db=%s err=%v)", stored.LastEntrySeq, stored.HeadHash, dbHash, err)
			return out, nil
		}
	}

	if strings.TrimSpace(opts.BucketURL) != "" {
		uri := ""
		if sinkURI != nil {
			uri = *sinkURI
		}
		ext, err := anchoring.FetchFromBucket(ctx, opts.HTTPClient, opts.BucketURL, opts.SinkAuthToken, uri, stored)
		if err != nil {
			out.AnchorReason = "external anchor fetch failed: " + err.Error()
			return out, nil
		}
		if ext.AnchorID != stored.AnchorID || ext.TenantID != stored.TenantID || ext.LastEntrySeq != stored.LastEntrySeq || ext.HeadHash != stored.HeadHash || ext.SignatureB64 != stored.SignatureB64 {
			out.AnchorReason = "external anchor copy diverges from DB anchor_events row"
			return out, nil
		}
		if len(opts.PublicKey) > 0 {
			if err := anchoring.VerifyAnchor(opts.PublicKey, ext); err != nil {
				out.AnchorReason = "external anchor signature invalid: " + err.Error()
				return out, nil
			}
		}
		out.ExternalOK = true
	}
	return out, nil
}
