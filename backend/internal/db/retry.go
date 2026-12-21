package db

import (
	"context"
	"crypto/rand"
	"errors"
	"math/big"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
)

const (
	// SQLStateSerializationFailure is PostgreSQL 40001.
	SQLStateSerializationFailure = "40001"
	// SQLStateDeadlockDetected is PostgreSQL 40P01.
	SQLStateDeadlockDetected = "40P01"
	// DefaultRetryMaxAttempts bounds transient transaction retries strictly to 3 attempts.
	DefaultRetryMaxAttempts = 3
)

// IsRetryableTxError returns true strictly for PostgreSQL 40001 (serialization_failure)
// and 40P01 (deadlock_detected).
func IsRetryableTxError(err error) bool {
	if err == nil {
		return false
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		return pgErr.Code == SQLStateSerializationFailure || pgErr.Code == SQLStateDeadlockDetected
	}
	return false
}

// RetryTx executes fn up to maxAttempts (default 3) ONLY when fn returns PostgreSQL
// SQLSTATE 40001 or 40P01, waiting with bounded jittered exponential backoff between retries.
// Callers MUST ensure fn has no non-idempotent external side effects (SMS, HTTP, emails).
func RetryTx(ctx context.Context, maxAttempts int, fn func() error) error {
	return RetryTxWithSleep(ctx, maxAttempts, func(d time.Duration) error {
		t := time.NewTimer(d)
		defer t.Stop()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-t.C:
			return nil
		}
	}, fn)
}

// RetryTxWithSleep is identical to RetryTx with an injectable sleep function for deterministic tests.
func RetryTxWithSleep(ctx context.Context, maxAttempts int, sleep func(time.Duration) error, fn func() error) error {
	if maxAttempts < 1 {
		maxAttempts = DefaultRetryMaxAttempts
	}
	var err error
	for attempt := 1; attempt <= maxAttempts; attempt++ {
		if err = ctx.Err(); err != nil {
			return err
		}
		err = fn()
		if err == nil || !IsRetryableTxError(err) || attempt == maxAttempts {
			return err
		}
		// Exponential base: 20ms, 40ms, 80ms + [0, 30ms) cryptographic jitter.
		base := time.Duration(20<<(attempt-1)) * time.Millisecond
		var jitter time.Duration
		if n, rErr := rand.Int(rand.Reader, big.NewInt(30)); rErr == nil {
			jitter = time.Duration(n.Int64()) * time.Millisecond
		}
		if sErr := sleep(base + jitter); sErr != nil {
			return sErr
		}
	}
	return err
}
