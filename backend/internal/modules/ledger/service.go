package ledger

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/db"
	"github.com/harbouros/backend/internal/domain/ledgerhash"
	"github.com/harbouros/backend/internal/modules/common"
)

type Service struct {
	Pools *db.Pools
	Now   func() time.Time
}

func NewService(pools *db.Pools) *Service {
	return &Service{Pools: pools, Now: time.Now}
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

type Leg struct {
	AccountID   string
	Direction   string // "D" or "C"
	AmountPaise int64
}

type PostJournalInput struct {
	TenantID          string
	ReferenceType     string
	ReferenceID       string
	Description       string
	ReversesJournalID string
	AuthorizedBy1     string
	AuthorizedBy2     string
	ReasonNote        string
	Legs              []Leg
	Now               time.Time
}

// PostBalancedJournalInTx appends a balanced double-entry journal inside an existing tenant transaction,
// extending the per-tenant SHA-256 hash chain under a `ledger.heads FOR UPDATE` lock.
func PostBalancedJournalInTx(ctx context.Context, tx pgx.Tx, in PostJournalInput) (string, error) {
	if len(in.Legs) < 2 {
		return "", common.ErrBadRequest("UNBALANCED_JOURNAL", "Journal must have at least 2 legs")
	}
	var sumD, sumC int64
	for _, leg := range in.Legs {
		if leg.AmountPaise <= 0 {
			return "", common.ErrBadRequest("INVALID_LEG_AMOUNT", "Journal leg amount must be > 0")
		}
		switch leg.Direction {
		case "D":
			sumD += leg.AmountPaise
		case "C":
			sumC += leg.AmountPaise
		default:
			return "", common.ErrBadRequest("INVALID_DIRECTION", "Leg direction must be D or C")
		}
	}
	if sumD != sumC {
		return "", common.ErrUnprocessable("JOURNAL_UNBALANCED", fmt.Sprintf("Debit (%d) != Credit (%d)", sumD, sumC))
	}

	journalID := common.NewID("jrn")
	nowISO := common.NowUTCISO(in.Now)

	var revID, auth1, auth2, reason *string
	if in.ReversesJournalID != "" {
		v := in.ReversesJournalID
		revID = &v
	}
	if in.AuthorizedBy1 != "" {
		v := in.AuthorizedBy1
		auth1 = &v
	}
	if in.AuthorizedBy2 != "" {
		v := in.AuthorizedBy2
		auth2 = &v
	}
	if in.ReasonNote != "" {
		v := in.ReasonNote
		reason = &v
	}

	if _, err := tx.Exec(ctx, `
		INSERT INTO ledger.journals (
			journal_id, tenant_id, reference_type, reference_id, description,
			reverses_journal_id, authorized_by_user_1, authorized_by_user_2,
			reason_note, total_amount_paise, created_at
		) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
	`, journalID, in.TenantID, in.ReferenceType, in.ReferenceID, in.Description,
		revID, auth1, auth2, reason, sumD, nowISO); err != nil {
		return "", err
	}

	// Lock tenant hash-chain head for strict serial entry_seq & prev_row_hash ordering
	var lastSeq int64
	var prevHash string
	if err := tx.QueryRow(ctx, `
		SELECT last_entry_seq, last_row_hash
		FROM ledger.heads
		WHERE tenant_id = $1
		FOR UPDATE
	`, in.TenantID).Scan(&lastSeq, &prevHash); err != nil {
		return "", fmt.Errorf("lock ledger head: %w", err)
	}

	for _, leg := range in.Legs {
		lastSeq++
		rowHash := ledgerhash.ComputeEntryHash(ledgerhash.EntryHashInput{
			TenantID:          in.TenantID,
			EntrySeq:          lastSeq,
			PrevRowHash:       prevHash,
			JournalID:         journalID,
			AccountID:         leg.AccountID,
			Direction:         ledgerhash.Direction(leg.Direction),
			AmountPaise:       leg.AmountPaise,
			CreatedAtUTCIsoMs: nowISO,
		})
		if _, err := tx.Exec(ctx, `
			INSERT INTO ledger.entries (
				entry_seq, tenant_id, journal_id, account_id, direction,
				amount_paise, prev_row_hash, row_hash, created_at_utc_iso_ms
			) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
		`, lastSeq, in.TenantID, journalID, leg.AccountID, leg.Direction,
			leg.AmountPaise, prevHash, rowHash, nowISO); err != nil {
			return "", fmt.Errorf("insert ledger entry: %w", err)
		}

		// Asset/Receivable accounts increase on Debit; Payable/Liability/Revenue accounts increase on Credit.
		// Using signed convention: BUYER_RECEIVABLE & BANK_CLEARING = +D/-C; all others = +C/-D.
		var accKind string
		if err := tx.QueryRow(ctx, `SELECT kind FROM ledger.accounts WHERE account_id = $1 AND tenant_id = $2 FOR UPDATE`, leg.AccountID, in.TenantID).Scan(&accKind); err != nil {
			return "", fmt.Errorf("load account %s: %w", leg.AccountID, err)
		}
		delta := leg.AmountPaise
		isDebitNormal := accKind == "BUYER_RECEIVABLE" || accKind == "BANK_CLEARING"
		if (isDebitNormal && leg.Direction == "C") || (!isDebitNormal && leg.Direction == "D") {
			delta = -delta
		}
		if _, err := tx.Exec(ctx, `UPDATE ledger.accounts SET balance_paise = balance_paise + $1 WHERE account_id = $2 AND tenant_id = $3`, delta, leg.AccountID, in.TenantID); err != nil {
			return "", err
		}
		prevHash = rowHash
	}

	if _, err := tx.Exec(ctx, `
		UPDATE ledger.heads SET last_entry_seq = $1, last_row_hash = $2 WHERE tenant_id = $3
	`, lastSeq, prevHash, in.TenantID); err != nil {
		return "", err
	}

	return journalID, nil
}

type VerificationResult struct {
	TenantID      string `json:"tenantId"`
	Verified      bool   `json:"verified"`
	EntryCount    int    `json:"entryCount"`
	LastEntrySeq  int64  `json:"lastEntrySeq"`
	HeadHash      string `json:"headHash"`
	FailureReason string `json:"failureReason,omitempty"`
}

func (s *Service) VerifyChain(ctx context.Context, tenantID string) (VerificationResult, error) {
	now := s.now().UTC()
	var res VerificationResult
	err := s.Pools.WithTenant(ctx, tenantID, false, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			SELECT tenant_id, entry_seq, prev_row_hash, journal_id, account_id,
			       direction, amount_paise, created_at_utc_iso_ms, row_hash
			FROM ledger.entries
			WHERE tenant_id = $1
			ORDER BY entry_seq ASC
		`, tenantID)
		if err != nil {
			return err
		}
		defer rows.Close()

		var entries []ledgerhash.ChainEntry
		for rows.Next() {
			var e ledgerhash.ChainEntry
			var dir string
			if err := rows.Scan(&e.TenantID, &e.EntrySeq, &e.PrevRowHash, &e.JournalID, &e.AccountID,
				&dir, &e.AmountPaise, &e.CreatedAtUTCIsoMs, &e.RowHash); err != nil {
				return err
			}
			e.Direction = ledgerhash.Direction(dir)
			entries = append(entries, e)
		}
		if err := rows.Err(); err != nil {
			return err
		}

		verifyErr := ledgerhash.VerifyChain(entries)
		headHash := ledgerhash.GenesisPrevHash
		var lastSeq int64
		if len(entries) > 0 {
			last := entries[len(entries)-1]
			headHash = last.RowHash
			lastSeq = last.EntrySeq
		}
		res = VerificationResult{
			TenantID:     tenantID,
			Verified:     verifyErr == nil,
			EntryCount:   len(entries),
			LastEntrySeq: lastSeq,
			HeadHash:     headHash,
		}
		if verifyErr != nil {
			res.FailureReason = verifyErr.Error()
		}

		// Record verification audit trail
		_, _ = tx.Exec(ctx, `
			INSERT INTO ledger.verifications (verification_id, tenant_id, verified, entry_count, last_entry_seq, head_hash, verified_at)
			VALUES ($1,$2,$3,$4,$5,$6,$7)
		`, common.NewID("ver"), tenantID, res.Verified, res.EntryCount, res.LastEntrySeq, res.HeadHash, now)
		return nil
	})
	return res, err
}

type JournalSummary struct {
	JournalID         string  `json:"journalId"`
	ReferenceType     string  `json:"referenceType"`
	ReferenceID       string  `json:"referenceId"`
	Description       string  `json:"description"`
	ReversesJournalID *string `json:"reversesJournalId,omitempty"`
	TotalAmountPaise  int64   `json:"totalAmountPaise"`
	CreatedAt         string  `json:"createdAt"`
}

type JournalPage struct {
	Items      []JournalSummary `json:"items"`
	NextCursor string           `json:"nextCursor,omitempty"`
	HasMore    bool             `json:"hasMore"`
}

func (s *Service) ListJournals(ctx context.Context, tenantID, cursor string, limit int) (JournalPage, error) {
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	var curCreated, curID string
	if cursor != "" {
		if parts := strings.SplitN(cursor, "|", 2); len(parts) == 2 {
			curCreated, curID = parts[0], parts[1]
		}
	}
	var page JournalPage
	err := s.Pools.WithTenant(ctx, tenantID, true, func(tx pgx.Tx) error {
		var rows pgx.Rows
		var err error
		if curCreated != "" && curID != "" {
			rows, err = tx.Query(ctx, `
				SELECT journal_id, reference_type, reference_id, description, reverses_journal_id, total_amount_paise, created_at
				FROM ledger.journals
				WHERE tenant_id = $1 AND (created_at, journal_id) < ($2, $3)
				ORDER BY created_at DESC, journal_id DESC
				LIMIT $4
			`, tenantID, curCreated, curID, limit+1)
		} else {
			rows, err = tx.Query(ctx, `
				SELECT journal_id, reference_type, reference_id, description, reverses_journal_id, total_amount_paise, created_at
				FROM ledger.journals
				WHERE tenant_id = $1
				ORDER BY created_at DESC, journal_id DESC
				LIMIT $2
			`, tenantID, limit+1)
		}
		if err != nil {
			return err
		}
		defer rows.Close()
		var items []JournalSummary
		for rows.Next() {
			var j JournalSummary
			if err := rows.Scan(&j.JournalID, &j.ReferenceType, &j.ReferenceID, &j.Description, &j.ReversesJournalID, &j.TotalAmountPaise, &j.CreatedAt); err != nil {
				return err
			}
			items = append(items, j)
		}
		if err := rows.Err(); err != nil {
			return err
		}
		if len(items) > limit {
			page.HasMore = true
			items = items[:limit]
			last := items[len(items)-1]
			page.NextCursor = last.CreatedAt + "|" + last.JournalID
		}
		if items == nil {
			items = []JournalSummary{}
		}
		page.Items = items
		return nil
	})
	return page, err
}

// ExecuteDualKeyReversal posts an exact inverse compensating journal authorized by two distinct operators.
func (s *Service) ExecuteDualKeyReversal(ctx context.Context, claims auth.SessionClaims, originalJournalID, secondAuthorizerID, secondAuthorizerPIN, reasonNote string) (string, error) {
	if len(strings.TrimSpace(reasonNote)) < 5 {
		return "", common.ErrBadRequest("REASON_REQUIRED", "Reversal reason must be at least 5 characters")
	}
	if secondAuthorizerID == "" || secondAuthorizerID == claims.Sub {
		return "", common.ErrForbidden("DUAL_KEY_REQUIRED", "Reversal requires a second distinct supervisor")
	}
	now := s.now().UTC()
	var compJournalID string

	err := s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}
		var pinHash *string
		var secRole string
		if err := tx.QueryRow(ctx, `SELECT role, supervisor_pin_hash FROM core.users WHERE user_id = $1 AND tenant_id = $2 AND is_active = true`, secondAuthorizerID, claims.TenantID).Scan(&secRole, &pinHash); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return common.ErrNotFound("SUPERVISOR_NOT_FOUND", "Second authorizer not found")
			}
			return err
		}
		if pinHash == nil || !auth.VerifySupervisorPIN(secondAuthorizerPIN, *pinHash) {
			return common.ErrUnauthorized("INVALID_SUPERVISOR_PIN", "Second authorizer supervisor PIN is invalid")
		}

		// Prevent double-reversal of the same journal
		var alreadyReversed bool
		if err := tx.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM ledger.journals
				WHERE tenant_id = $1 AND reverses_journal_id = $2
			)
		`, claims.TenantID, originalJournalID).Scan(&alreadyReversed); err != nil {
			return err
		}
		if alreadyReversed {
			return common.ErrConflict("ALREADY_REVERSED", "Journal has already been reversed")
		}

		// Load original journal entries and invert every leg
		rows, err := tx.Query(ctx, `
			SELECT account_id, direction, amount_paise
			FROM ledger.entries
			WHERE tenant_id = $1 AND journal_id = $2
			ORDER BY entry_seq ASC
		`, claims.TenantID, originalJournalID)
		if err != nil {
			return err
		}
		defer rows.Close()
		var invLegs []Leg
		for rows.Next() {
			var acc, dir string
			var amt int64
			if err := rows.Scan(&acc, &dir, &amt); err != nil {
				return err
			}
			invDir := "C"
			if dir == "C" {
				invDir = "D"
			}
			invLegs = append(invLegs, Leg{AccountID: acc, Direction: invDir, AmountPaise: amt})
		}
		if err := rows.Err(); err != nil {
			return err
		}
		if len(invLegs) < 2 {
			return common.ErrNotFound("JOURNAL_NOT_FOUND", "Original journal not found")
		}

		compJournalID, err = PostBalancedJournalInTx(ctx, tx, PostJournalInput{
			TenantID:          claims.TenantID,
			ReferenceType:     "REVERSAL",
			ReferenceID:       originalJournalID,
			Description:       "Dual-key reversal of " + originalJournalID,
			ReversesJournalID: originalJournalID,
			AuthorizedBy1:     claims.Sub,
			AuthorizedBy2:     secondAuthorizerID,
			ReasonNote:        strings.TrimSpace(reasonNote),
			Legs:              invLegs,
			Now:               now,
		})
		if err != nil {
			return err
		}
		return common.WriteAudit(ctx, tx, claims.TenantID, claims.Sub, claims.Role, "LEDGER_REVERSAL_EXECUTED", "JOURNAL", compJournalID, map[string]any{
			"reversesJournalId": originalJournalID, "secondAuthorizerId": secondAuthorizerID, "reason": reasonNote,
		}, now)
	})
	return compJournalID, err
}
