package payments

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/modules/common"
)

type ReconciliationSummary struct {
	RunID                  string         `json:"runId"`
	TenantID               string         `json:"tenantId"`
	Status                 string         `json:"status"` // OK | DISCREPANCY
	AmountMismatches       int            `json:"amountMismatches"`
	ReceiptsWithoutIntent  int            `json:"receiptsWithoutIntent"`
	CapturedWithoutJournal int            `json:"capturedWithoutJournal"`
	JournalsWithoutSource  int            `json:"journalsWithoutSource"`
	TotalDiscrepancies     int            `json:"totalDiscrepancies"`
	Details                map[string]any `json:"details"`
	CheckedAt              string         `json:"checkedAt"`
}

// RunPaymentReconciliation compares payments.payment_intents, payments.webhook_events,
// ledger.buyer_receipts, and ledger.journals (BUYER_RECEIPT) for a single tenant.
// Runs under platform pool inside the hourly worker sweep or on-demand for admins.
func (s *Service) RunPaymentReconciliation(ctx context.Context, tenantID string) (ReconciliationSummary, error) {
	now := s.now().UTC()
	runID := common.NewID("rec")
	res := ReconciliationSummary{
		RunID:     runID,
		TenantID:  tenantID,
		Status:    "OK",
		Details:   map[string]any{},
		CheckedAt: common.NowUTCISO(now),
	}

	err := s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT set_config('app.tenant_id', $1, true)`, tenantID); err != nil {
			return err
		}

		// 1. Amount mismatches: quarantined webhooks OR captured intents != linked receipt amount.
		var whMismatches int
		if err := tx.QueryRow(ctx, `
			SELECT COUNT(*) FROM payments.webhook_events
			WHERE tenant_id = $1 AND processing_status = 'FAILED_AMOUNT_MISMATCH'
		`, tenantID).Scan(&whMismatches); err != nil {
			return fmt.Errorf("count webhook mismatches: %w", err)
		}
		var intentAmtMismatches int
		if err := tx.QueryRow(ctx, `
			SELECT COUNT(*)
			FROM payments.payment_intents pi
			JOIN ledger.buyer_receipts br ON br.receipt_id = pi.receipt_id AND br.tenant_id = pi.tenant_id
			WHERE pi.tenant_id = $1 AND pi.status = 'CAPTURED' AND pi.amount_paise <> br.amount_paise
		`, tenantID).Scan(&intentAmtMismatches); err != nil {
			return fmt.Errorf("count intent amount mismatches: %w", err)
		}
		res.AmountMismatches = whMismatches + intentAmtMismatches

		// 2. Automated (system-webhook / system-nodal) receipts with no matching captured intent
		//    (manual operator receipts are tracked separately in details.manualReceiptsCount).
		if err := tx.QueryRow(ctx, `
			SELECT COUNT(*)
			FROM ledger.buyer_receipts br
			LEFT JOIN payments.payment_intents pi ON pi.receipt_id = br.receipt_id AND pi.tenant_id = br.tenant_id
			WHERE br.tenant_id = $1
			  AND br.recorded_by_user_id IN ('system-webhook', 'system-nodal')
			  AND pi.intent_id IS NULL
			  AND NOT EXISTS (
			    SELECT 1 FROM payments.webhook_events we
			    WHERE we.tenant_id = br.tenant_id
			      AND we.provider = 'bank_nodal'
			      AND ('nodal:' || we.provider_event_id) = br.idempotency_key
			  )
		`, tenantID).Scan(&res.ReceiptsWithoutIntent); err != nil {
			return fmt.Errorf("count receipts without intent/webhook: %w", err)
		}

		// 3. Captured payment intents missing a ledger journal link or actual journal row.
		if err := tx.QueryRow(ctx, `
			SELECT COUNT(*)
			FROM payments.payment_intents pi
			LEFT JOIN ledger.journals j ON j.journal_id = pi.journal_id AND j.tenant_id = pi.tenant_id
			WHERE pi.tenant_id = $1 AND pi.status = 'CAPTURED' AND (pi.journal_id IS NULL OR j.journal_id IS NULL)
		`, tenantID).Scan(&res.CapturedWithoutJournal); err != nil {
			return fmt.Errorf("count captured intents without journal: %w", err)
		}

		// 4. BUYER_RECEIPT journals with no backing ledger.buyer_receipts row (detects forged journals).
		if err := tx.QueryRow(ctx, `
			SELECT COUNT(*)
			FROM ledger.journals j
			LEFT JOIN ledger.buyer_receipts br ON br.journal_id = j.journal_id AND br.tenant_id = j.tenant_id
			WHERE j.tenant_id = $1 AND j.reference_type = 'BUYER_RECEIPT' AND br.receipt_id IS NULL
		`, tenantID).Scan(&res.JournalsWithoutSource); err != nil {
			return fmt.Errorf("count buyer receipt journals without source: %w", err)
		}

		var manualCount int
		if err := tx.QueryRow(ctx, `
			SELECT COUNT(*) FROM ledger.buyer_receipts
			WHERE tenant_id = $1 AND recorded_by_user_id NOT IN ('system-webhook', 'system-nodal')
		`, tenantID).Scan(&manualCount); err != nil {
			return fmt.Errorf("count manual receipts: %w", err)
		}

		res.TotalDiscrepancies = res.AmountMismatches + res.ReceiptsWithoutIntent + res.CapturedWithoutJournal + res.JournalsWithoutSource
		if res.TotalDiscrepancies > 0 {
			res.Status = "DISCREPANCY"
		}
		res.Details = map[string]any{
			"quarantinedWebhooks":   whMismatches,
			"intentAmountMismatch":  intentAmtMismatches,
			"manualReceiptsTracked": manualCount,
		}
		rawDetails, err := json.Marshal(res.Details)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `
			INSERT INTO payments.reconciliation_runs (
				run_id, tenant_id, status, amount_mismatches, receipts_without_intent,
				captured_without_journal, journals_without_source, details_json, checked_at
			) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)
		`, runID, tenantID, res.Status, res.AmountMismatches, res.ReceiptsWithoutIntent,
			res.CapturedWithoutJournal, res.JournalsWithoutSource, string(rawDetails), now)
		return err
	})
	return res, err
}

// ReconcileAllTenants runs payment-to-ledger reconciliation for every tenant and returns all summaries.
func (s *Service) ReconcileAllTenants(ctx context.Context) ([]ReconciliationSummary, int, error) {
	var tenantIDs []string
	if err := s.Pools.WithPlatform(ctx, true, func(tx pgx.Tx) error {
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
			tenantIDs = append(tenantIDs, id)
		}
		return rows.Err()
	}); err != nil {
		return nil, 0, err
	}

	summaries := make([]ReconciliationSummary, 0, len(tenantIDs))
	totalDiscrepancies := 0
	for _, tid := range tenantIDs {
		sum, err := s.RunPaymentReconciliation(ctx, tid)
		if err != nil {
			return summaries, totalDiscrepancies, fmt.Errorf("reconcile tenant %s: %w", tid, err)
		}
		totalDiscrepancies += sum.TotalDiscrepancies
		summaries = append(summaries, sum)
	}
	return summaries, totalDiscrepancies, nil
}

// ListReconciliationRuns returns recent reconciliation runs scoped to a tenant (or all for SUPER_ADMIN).
func (s *Service) ListReconciliationRuns(ctx context.Context, tenantID string, isSuperAdmin bool, limit int) ([]ReconciliationSummary, error) {
	if limit <= 0 || limit > 100 {
		limit = 25
	}
	out := make([]ReconciliationSummary, 0, limit)
	run := func(tx pgx.Tx) error {
		var rows pgx.Rows
		var err error
		if isSuperAdmin && tenantID == "" {
			rows, err = tx.Query(ctx, `
				SELECT run_id, tenant_id, status, amount_mismatches, receipts_without_intent,
				       captured_without_journal, journals_without_source, details_json, checked_at
				FROM payments.reconciliation_runs
				ORDER BY checked_at DESC LIMIT $1
			`, limit)
		} else {
			rows, err = tx.Query(ctx, `
				SELECT run_id, tenant_id, status, amount_mismatches, receipts_without_intent,
				       captured_without_journal, journals_without_source, details_json, checked_at
				FROM payments.reconciliation_runs
				WHERE tenant_id = $1
				ORDER BY checked_at DESC LIMIT $2
			`, tenantID, limit)
		}
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var r ReconciliationSummary
			var detailsRaw []byte
			var checkedAt time.Time
			if err := rows.Scan(&r.RunID, &r.TenantID, &r.Status, &r.AmountMismatches, &r.ReceiptsWithoutIntent,
				&r.CapturedWithoutJournal, &r.JournalsWithoutSource, &detailsRaw, &checkedAt); err != nil {
				return err
			}
			r.TotalDiscrepancies = r.AmountMismatches + r.ReceiptsWithoutIntent + r.CapturedWithoutJournal + r.JournalsWithoutSource
			r.CheckedAt = common.NowUTCISO(checkedAt)
			if len(detailsRaw) > 0 {
				if err := json.Unmarshal(detailsRaw, &r.Details); err != nil {
					r.Details = map[string]any{}
				}
			}
			out = append(out, r)
		}
		return rows.Err()
	}
	var err error
	if isSuperAdmin && tenantID == "" {
		err = s.Pools.WithPlatform(ctx, true, run)
	} else {
		err = s.Pools.WithTenant(ctx, tenantID, true, run)
	}
	return out, err
}
