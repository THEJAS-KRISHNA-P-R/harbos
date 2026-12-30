package worker

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/harbouros/backend/internal/db"
	"github.com/harbouros/backend/internal/modules/billing"
	"github.com/harbouros/backend/internal/modules/common"
	"github.com/harbouros/backend/internal/modules/payments"
	"github.com/harbouros/backend/internal/observability"
)

const (
	// Distinct 64-bit PostgreSQL advisory lock keys so multiple harbouros-worker
	// replicas never double-execute periodic cron tasks.
	lockKeyBillingGrace int64 = 0x4841524200010001
	lockKeyHousekeeping int64 = 0x4841524200010002
	lockKeyPaymentRecon int64 = 0x4841524200010003
)

type GraceSweepSummary struct {
	Acquired            bool
	TenantsChecked      int
	TransitionedToGrace int
	Suspended           int
}

type HousekeepingSummary struct {
	Acquired              bool
	ExpiredChallenges     int64
	ExpiredRefreshTokens  int64
	ExpiredIdempotency    int64
	ExpiredRateLimits     int64
	CarriedOverUnsoldLots int64
}

type Scheduler struct {
	Pools                  *db.Pools
	Billing                *billing.Service
	Payments               *payments.Service
	Metrics                *observability.MetricsRegistry
	Now                    func() time.Time
	GraceInterval          time.Duration
	HousekeepingInterval   time.Duration
	ReconciliationInterval time.Duration
	UnsoldSweepDryRun      bool
	Logger                 *slog.Logger

	mu                 sync.Mutex
	lastGraceRun       time.Time
	lastHousekeepingAt time.Time
	lastReconAt        time.Time
}

func NewScheduler(pools *db.Pools, billingSvc *billing.Service, logger *slog.Logger) *Scheduler {
	if logger == nil {
		logger = slog.Default()
	}
	return &Scheduler{
		Pools:                  pools,
		Billing:                billingSvc,
		Now:                    time.Now,
		GraceInterval:          1 * time.Hour,
		HousekeepingInterval:   15 * time.Minute,
		ReconciliationInterval: 1 * time.Hour,
		UnsoldSweepDryRun:      true,
		Logger:                 logger,
	}
}

func (s *Scheduler) now() time.Time {
	if s.Now != nil {
		return s.Now().UTC()
	}
	return time.Now().UTC()
}

// RunWithAdvisoryLock acquires a PostgreSQL session advisory lock on a single checked-out
// connection, executes fn while holding it, and guarantees unlock before returning the conn.
func RunWithAdvisoryLock(ctx context.Context, pool *pgxpool.Pool, lockKey int64, fn func(context.Context) error) (bool, error) {
	if pool == nil {
		return false, nil
	}
	conn, err := pool.Acquire(ctx)
	if err != nil {
		return false, err
	}
	defer conn.Release()

	var acquired bool
	if err := conn.QueryRow(ctx, `SELECT pg_try_advisory_lock($1)`, lockKey).Scan(&acquired); err != nil {
		return false, err
	}
	if !acquired {
		return false, nil
	}
	defer func() {
		unlockCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_, _ = conn.Exec(unlockCtx, `SELECT pg_advisory_unlock($1)`, lockKey)
	}()
	return true, fn(ctx)
}

// RunBillingGraceSweep evaluates overdue SaaS invoices for every active tenant under an
// advisory lock so multi-replica workers stay idempotent and conflict-free.
func (s *Scheduler) RunBillingGraceSweep(ctx context.Context) (GraceSweepSummary, error) {
	var out GraceSweepSummary
	if s.Pools == nil || s.Pools.Platform == nil || s.Billing == nil {
		return out, nil
	}
	acquired, err := RunWithAdvisoryLock(ctx, s.Pools.Platform, lockKeyBillingGrace, func(lockCtx context.Context) error {
		var tenantIDs []string
		err := s.Pools.WithPlatform(lockCtx, true, func(tx pgx.Tx) error {
			rows, err := tx.Query(lockCtx, `SELECT tenant_id FROM core.tenants WHERE status = 'ACTIVE' ORDER BY tenant_id ASC`)
			if err != nil {
				return err
			}
			defer rows.Close()
			for rows.Next() {
				var tid string
				if err := rows.Scan(&tid); err != nil {
					return err
				}
				tenantIDs = append(tenantIDs, tid)
			}
			return rows.Err()
		})
		if err != nil {
			return err
		}
		for _, tid := range tenantIDs {
			st, err := s.Billing.EnforceGracePeriod(lockCtx, tid)
			if err != nil {
				s.Logger.Warn("scheduled_grace_enforcement_failed", "tenantId", tid, "error", err)
				continue
			}
			out.TenantsChecked++
			switch st {
			case "GRACE_PERIOD":
				out.TransitionedToGrace++
			case "SUSPENDED":
				out.Suspended++
			}
		}
		return nil
	})
	out.Acquired = acquired
	return out, err
}

// RunHousekeeping prunes expired auth/idempotency/rate-limit records past retention and
// marks prior-day open unsold lots with CARRY_OVER resolution per tenant timezone.
func (s *Scheduler) RunHousekeeping(ctx context.Context) (HousekeepingSummary, error) {
	var out HousekeepingSummary
	if s.Pools == nil || s.Pools.Platform == nil {
		return out, nil
	}
	now := s.now()
	authCutoff := now.Add(-7 * 24 * time.Hour)

	acquired, err := RunWithAdvisoryLock(ctx, s.Pools.Platform, lockKeyHousekeeping, func(lockCtx context.Context) error {
		// Execute each bounded cleanup DELETE as its own autocommit statement outside the
		// carry-over transaction so a transient failure/lock timeout on one table cannot
		// abort the transaction (PostgreSQL 25P02) or accumulate locks across tables.
		if tag, err := s.Pools.Platform.Exec(lockCtx, `DELETE FROM core.otp_challenges WHERE ctid IN (SELECT ctid FROM core.otp_challenges WHERE expires_at < $1 LIMIT 5000)`, authCutoff); err == nil {
			out.ExpiredChallenges = tag.RowsAffected()
		} else if s.Logger != nil {
			s.Logger.Warn("worker_housekeeping_otp_challenges_failed", "error", err)
		}
		if tag, err := s.Pools.Platform.Exec(lockCtx, `DELETE FROM core.refresh_tokens WHERE ctid IN (SELECT ctid FROM core.refresh_tokens WHERE expires_at < $1 OR (revoked_at IS NOT NULL AND revoked_at < $1) LIMIT 5000)`, authCutoff); err == nil {
			out.ExpiredRefreshTokens = tag.RowsAffected()
		} else if s.Logger != nil {
			s.Logger.Warn("worker_housekeeping_refresh_tokens_failed", "error", err)
		}
		if tag, err := s.Pools.Platform.Exec(lockCtx, `DELETE FROM core.idempotency_keys WHERE ctid IN (SELECT ctid FROM core.idempotency_keys WHERE expires_at < $1 LIMIT 5000)`, now); err == nil {
			out.ExpiredIdempotency = tag.RowsAffected()
		} else if s.Logger != nil {
			s.Logger.Warn("worker_housekeeping_idempotency_keys_failed", "error", err)
		}
		if tag, err := s.Pools.Platform.Exec(lockCtx, `DELETE FROM core.auth_rate_limits WHERE ctid IN (SELECT ctid FROM core.auth_rate_limits WHERE expires_at < $1 LIMIT 5000)`, now); err == nil {
			out.ExpiredRateLimits = tag.RowsAffected()
		} else if s.Logger != nil {
			s.Logger.Warn("worker_housekeeping_auth_rate_limits_failed", "error", err)
		}
		// Note: core.sessions is intentionally NOT deleted here because harbour_platform
		// holds INSERT/UPDATE only (no DELETE grant or RLS policy in migration 023).
		otpAuditCutoff := now.Add(-30 * 24 * time.Hour)
		if tag, err := s.Pools.Platform.Exec(lockCtx, `DELETE FROM core.otp_send_events WHERE ctid IN (SELECT ctid FROM core.otp_send_events WHERE sent_at < $1 LIMIT 5000)`, otpAuditCutoff); err == nil {
			if tag.RowsAffected() > 0 && s.Logger != nil {
				s.Logger.Info("worker_housekeeping_otp_events_pruned", "count", tag.RowsAffected())
			}
		} else if s.Logger != nil {
			s.Logger.Warn("worker_housekeeping_otp_events_failed", "error", err)
		}
		if tag, err := s.Pools.Platform.Exec(lockCtx, `DELETE FROM core.otp_verify_failures WHERE ctid IN (SELECT ctid FROM core.otp_verify_failures WHERE failed_at < $1 LIMIT 5000)`, otpAuditCutoff); err == nil {
			if tag.RowsAffected() > 0 && s.Logger != nil {
				s.Logger.Info("worker_housekeeping_otp_failures_pruned", "count", tag.RowsAffected())
			}
		} else if s.Logger != nil {
			s.Logger.Warn("worker_housekeeping_otp_failures_failed", "error", err)
		}

		return s.Pools.WithPlatform(lockCtx, false, func(tx pgx.Tx) error {

			// Carry forward prior-business-day open unsold lots per active tenant timezone.
			rows, err := tx.Query(lockCtx, `SELECT tenant_id, COALESCE(timezone, 'Asia/Kolkata') FROM core.tenants WHERE status = 'ACTIVE'`)
			if err != nil {
				return err
			}
			type tenantTZ struct {
				id string
				tz string
			}
			var tenants []tenantTZ
			for rows.Next() {
				var item tenantTZ
				if err := rows.Scan(&item.id, &item.tz); err != nil {
					rows.Close()
					return err
				}
				tenants = append(tenants, item)
			}
			rows.Close()
			if err := rows.Err(); err != nil {
				return err
			}

			for _, item := range tenants {
				tr := common.TenantRuntime{TenantID: item.id, Timezone: item.tz}
				today := tr.BusinessDate(now)
				if s.UnsoldSweepDryRun {
					var wouldCarry int64
					if err := tx.QueryRow(lockCtx, `
						SELECT COUNT(*)
						FROM auction.lots
						WHERE tenant_id = $1
						  AND status IN ('OPEN_FOR_AUCTION', 'PARTIALLY_SOLD')
						  AND available_boxes > 0
						  AND business_date IS NOT NULL
						  AND business_date < $2
						  AND unsold_resolution IS NULL
					`, item.id, today).Scan(&wouldCarry); err == nil && wouldCarry > 0 {
						s.Logger.Info("unsold_sweep_dry_run",
							"tenantId", item.id,
							"businessDateCutoff", today,
							"wouldCarryOverLots", wouldCarry,
						)
						out.CarriedOverUnsoldLots += wouldCarry
					}
					continue
				}
				tag, err := tx.Exec(lockCtx, `
					UPDATE auction.lots
					SET unsold_resolution = 'CARRY_OVER'
					WHERE tenant_id = $1
					  AND status IN ('OPEN_FOR_AUCTION', 'PARTIALLY_SOLD')
					  AND available_boxes > 0
					  AND business_date IS NOT NULL
					  AND business_date < $2
					  AND unsold_resolution IS NULL
				`, item.id, today)
				if err == nil {
					out.CarriedOverUnsoldLots += tag.RowsAffected()
				}
			}
			return nil
		})
	})
	out.Acquired = acquired
	return out, err
}

// RunPaymentReconciliationSweep runs hourly payment-to-ledger reconciliation under an advisory lock.
func (s *Scheduler) RunPaymentReconciliationSweep(ctx context.Context) (bool, int, int, error) {
	if s.Pools == nil || s.Pools.Platform == nil || s.Payments == nil {
		return false, 0, 0, nil
	}
	var checked, discrepancies int
	acquired, err := RunWithAdvisoryLock(ctx, s.Pools.Platform, lockKeyPaymentRecon, func(lockCtx context.Context) error {
		summaries, totalDisc, err := s.Payments.ReconcileAllTenants(lockCtx)
		if err != nil {
			return err
		}
		checked = len(summaries)
		discrepancies = totalDisc
		if s.Metrics != nil {
			s.Metrics.SetReconciliationDiscrepancies(int64(totalDisc))
		}
		if totalDisc > 0 {
			for _, sum := range summaries {
				if sum.TotalDiscrepancies > 0 {
					s.Logger.Error("ALERT_PAYMENT_RECONCILIATION_DISCREPANCY",
						"tenantId", sum.TenantID,
						"runId", sum.RunID,
						"amountMismatches", sum.AmountMismatches,
						"receiptsWithoutIntent", sum.ReceiptsWithoutIntent,
						"capturedWithoutJournal", sum.CapturedWithoutJournal,
						"journalsWithoutSource", sum.JournalsWithoutSource,
					)
				}
			}
		}
		return nil
	})
	return acquired, checked, discrepancies, err
}

// RunDueJobs checks schedule cadences and executes any periodic jobs that are due.
// Returns true if any scheduled job ran and mutated/processed state.
func (s *Scheduler) RunDueJobs(ctx context.Context) (bool, error) {
	now := s.now()
	s.mu.Lock()
	runGrace := s.GraceInterval > 0 && (s.lastGraceRun.IsZero() || now.Sub(s.lastGraceRun) >= s.GraceInterval)
	runHousekeep := s.HousekeepingInterval > 0 && (s.lastHousekeepingAt.IsZero() || now.Sub(s.lastHousekeepingAt) >= s.HousekeepingInterval)
	runRecon := s.ReconciliationInterval > 0 && s.Payments != nil && (s.lastReconAt.IsZero() || now.Sub(s.lastReconAt) >= s.ReconciliationInterval)
	if runGrace {
		s.lastGraceRun = now
	}
	if runHousekeep {
		s.lastHousekeepingAt = now
	}
	if runRecon {
		s.lastReconAt = now
	}
	s.mu.Unlock()

	didWork := false
	var firstErr error

	if runGrace {
		sum, err := s.RunBillingGraceSweep(ctx)
		if err != nil {
			firstErr = err
		} else if sum.Acquired && (sum.TransitionedToGrace > 0 || sum.Suspended > 0) {
			didWork = true
			s.Logger.Info("worker_billing_grace_sweep",
				"tenantsChecked", sum.TenantsChecked,
				"grace", sum.TransitionedToGrace,
				"suspended", sum.Suspended,
			)
		}
	}

	if runHousekeep {
		sum, err := s.RunHousekeeping(ctx)
		if err != nil && firstErr == nil {
			firstErr = err
		} else if err == nil && sum.Acquired && (sum.ExpiredChallenges+sum.ExpiredRefreshTokens+sum.ExpiredIdempotency+sum.ExpiredRateLimits+sum.CarriedOverUnsoldLots > 0) {
			didWork = true
			s.Logger.Info("worker_housekeeping_complete",
				"expiredChallenges", sum.ExpiredChallenges,
				"expiredRefreshTokens", sum.ExpiredRefreshTokens,
				"expiredIdempotency", sum.ExpiredIdempotency,
				"expiredRateLimits", sum.ExpiredRateLimits,
				"carriedOverUnsoldLots", sum.CarriedOverUnsoldLots,
			)
		}
	}

	if runRecon {
		acq, checked, disc, err := s.RunPaymentReconciliationSweep(ctx)
		if err != nil && firstErr == nil {
			firstErr = err
		} else if err == nil && acq {
			didWork = true
			s.Logger.Info("worker_payment_reconciliation_complete",
				"tenantsChecked", checked,
				"totalDiscrepancies", disc,
			)
		}
	}

	return didWork, firstErr
}
