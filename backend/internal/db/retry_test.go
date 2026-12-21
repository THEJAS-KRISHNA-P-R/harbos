package db

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
)

func TestIsRetryableTxError(t *testing.T) {
	if IsRetryableTxError(nil) {
		t.Fatal("nil must not be retryable")
	}
	if !IsRetryableTxError(&pgconn.PgError{Code: SQLStateSerializationFailure}) {
		t.Fatal("40001 must be retryable")
	}
	if !IsRetryableTxError(&pgconn.PgError{Code: SQLStateDeadlockDetected}) {
		t.Fatal("40P01 must be retryable")
	}
	if IsRetryableTxError(&pgconn.PgError{Code: "23505"}) {
		t.Fatal("23505 unique violation must NOT be retryable")
	}
	if IsRetryableTxError(errors.New("generic")) {
		t.Fatal("generic error must NOT be retryable")
	}
}

func TestRetryTxWithSleepBoundsAndBackoff(t *testing.T) {
	var slept []time.Duration
	sleep := func(d time.Duration) error {
		slept = append(slept, d)
		return nil
	}

	// Succeeds on attempt 3 after 40001 and 40P01
	attempts := 0
	err := RetryTxWithSleep(context.Background(), 3, sleep, func() error {
		attempts++
		if attempts == 1 {
			return &pgconn.PgError{Code: SQLStateSerializationFailure}
		}
		if attempts == 2 {
			return &pgconn.PgError{Code: SQLStateDeadlockDetected}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("expected nil after retry, got %v", err)
	}
	if attempts != 3 || len(slept) != 2 {
		t.Fatalf("expected 3 attempts and 2 sleeps, got attempts=%d sleeps=%d", attempts, len(slept))
	}
	if slept[0] < 20*time.Millisecond || slept[0] >= 50*time.Millisecond {
		t.Fatalf("unexpected first backoff duration: %v", slept[0])
	}
	if slept[1] < 40*time.Millisecond || slept[1] >= 70*time.Millisecond {
		t.Fatalf("unexpected second backoff duration: %v", slept[1])
	}

	// Non-retryable error stops immediately on attempt 1
	slept = nil
	attempts = 0
	err = RetryTxWithSleep(context.Background(), 3, sleep, func() error {
		attempts++
		return &pgconn.PgError{Code: "23505"}
	})
	if err == nil || attempts != 1 || len(slept) != 0 {
		t.Fatalf("non-retryable error must stop immediately: err=%v attempts=%d sleeps=%d", err, attempts, len(slept))
	}

	// Context cancellation stops retries
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	attempts = 0
	err = RetryTxWithSleep(ctx, 3, sleep, func() error {
		attempts++
		return nil
	})
	if !errors.Is(err, context.Canceled) || attempts != 0 {
		t.Fatalf("expected canceled ctx without executing fn, got err=%v attempts=%d", err, attempts)
	}
}
