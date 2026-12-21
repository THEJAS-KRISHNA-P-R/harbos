package common

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// IdempotencyOutcome describes whether the caller should execute the mutation or replay a saved response.
type IdempotencyOutcome struct {
	Replay       bool
	Status       int
	ResponseBody json.RawMessage
}

// RequireIdempotencyKey enforces presence and reasonable length of the Idempotency-Key header.
func RequireIdempotencyKey(raw string) (string, error) {
	key := strings.TrimSpace(raw)
	if key == "" {
		return "", ErrBadRequest("IDEMPOTENCY_KEY_REQUIRED", "Idempotency-Key header is required")
	}
	if len(key) < 8 || len(key) > 128 {
		return "", ErrBadRequest("INVALID_IDEMPOTENCY_KEY", "Idempotency-Key must be between 8 and 128 characters")
	}
	return key, nil
}

// BeginIdempotent reserves (tenantID, scope, key) in core.idempotency_keys using ON CONFLICT DO NOTHING.
//   - If already DONE with matching requestHash: returns Replay=true with stored status & JSON body.
//   - If already exists with different requestHash: returns 409 IDEMPOTENCY_KEY_REUSED_MISMATCH.
//   - If currently IN_PROGRESS by a concurrent request: returns 409 IDEMPOTENCY_IN_PROGRESS.
//   - Otherwise inserts IN_PROGRESS and returns Replay=false; caller MUST call CompleteIdempotent in the SAME tx.
func BeginIdempotent(ctx context.Context, tx pgx.Tx, tenantID, scope, key, requestHash string, now time.Time) (IdempotencyOutcome, error) {
	if _, err := RequireIdempotencyKey(key); err != nil {
		return IdempotencyOutcome{}, err
	}
	tag, err := tx.Exec(ctx, `
		INSERT INTO core.idempotency_keys (
			tenant_id, scope, key, request_hash, state, created_at, expires_at
		) VALUES ($1, $2, $3, $4, 'IN_PROGRESS', $5, $6)
		ON CONFLICT (tenant_id, scope, key) DO NOTHING
	`, tenantID, scope, key, requestHash, now, now.Add(24*time.Hour))
	if err != nil {
		return IdempotencyOutcome{}, err
	}
	if tag.RowsAffected() == 1 {
		return IdempotencyOutcome{Replay: false}, nil
	}

	var storedHash, state string
	var status *int
	var body []byte
	if err := tx.QueryRow(ctx, `
		SELECT request_hash, state, response_status, response_body
		FROM core.idempotency_keys
		WHERE tenant_id = $1 AND scope = $2 AND key = $3
		FOR UPDATE
	`, tenantID, scope, key).Scan(&storedHash, &state, &status, &body); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return IdempotencyOutcome{}, ErrConflict("IDEMPOTENCY_CONFLICT", "Concurrent idempotency conflict; retry request")
		}
		return IdempotencyOutcome{}, err
	}
	if storedHash != requestHash {
		return IdempotencyOutcome{}, ErrConflict("IDEMPOTENCY_KEY_REUSED_MISMATCH", "Idempotency-Key was already used with a different request payload")
	}
	if state != "DONE" || status == nil {
		return IdempotencyOutcome{}, ErrConflict("IDEMPOTENCY_IN_PROGRESS", "A request with this Idempotency-Key is currently in progress")
	}
	return IdempotencyOutcome{
		Replay:       true,
		Status:       *status,
		ResponseBody: json.RawMessage(body),
	}, nil
}

// CompleteIdempotent marks a previously reserved core.idempotency_keys row as DONE inside the same transaction.
func CompleteIdempotent(ctx context.Context, tx pgx.Tx, tenantID, scope, key string, status int, payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	tag, err := tx.Exec(ctx, `
		UPDATE core.idempotency_keys
		SET state = 'DONE', response_status = $1, response_body = $2::jsonb
		WHERE tenant_id = $3 AND scope = $4 AND key = $5
	`, status, string(raw), tenantID, scope, key)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return ErrConflict("IDEMPOTENCY_MISSING_RESERVATION", "Unable to finalize idempotency record")
	}
	return nil
}
