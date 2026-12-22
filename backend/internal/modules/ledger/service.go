package ledger

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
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

	// Compute entire hash chain in memory and batch-insert all entries in 1 UNNEST query
	// + update all affected accounts in 1 sorted, deadlock-free UNNEST query.
	n := len(in.Legs)
	seqs := make([]int64, n)
	accIDs := make([]string, n)
	dirs := make([]string, n)
	amts := make([]int64, n)
	prevHashes := make([]string, n)
	rowHashes := make([]string, n)

	// Pre-aggregate debit & credit sums per distinct account_id so duplicate legs on the
	// same account collapse cleanly and row locks acquire in deterministic account_id order.
	type accAgg struct {
		debit  int64
		credit int64
	}
	aggMap := make(map[string]*accAgg, n)

	for i, leg := range in.Legs {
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
		seqs[i] = lastSeq
		accIDs[i] = leg.AccountID
		dirs[i] = leg.Direction
		amts[i] = leg.AmountPaise
		prevHashes[i] = prevHash
		rowHashes[i] = rowHash
		prevHash = rowHash

		a, ok := aggMap[leg.AccountID]
		if !ok {
			a = &accAgg{}
			aggMap[leg.AccountID] = a
		}
		if leg.Direction == "D" {
			a.debit += leg.AmountPaise
		} else {
			a.credit += leg.AmountPaise
		}
	}

	if _, err := tx.Exec(ctx, `
		INSERT INTO ledger.entries (
			entry_seq, tenant_id, journal_id, account_id, direction,
			amount_paise, prev_row_hash, row_hash, created_at_utc_iso_ms
		)
		SELECT u.entry_seq, $1, $2, u.account_id, u.direction,
		       u.amount_paise, u.prev_row_hash, u.row_hash, $3
		FROM unnest($4::bigint[], $5::text[], $6::text[], $7::bigint[], $8::text[], $9::text[])
		  AS u(entry_seq, account_id, direction, amount_paise, prev_row_hash, row_hash)
	`, in.TenantID, journalID, nowISO, seqs, accIDs, dirs, amts, prevHashes, rowHashes); err != nil {
		return "", fmt.Errorf("batch insert ledger entries: %w", err)
	}

	sortedAccs := make([]string, 0, len(aggMap))
	for k := range aggMap {
		sortedAccs = append(sortedAccs, k)
	}
	sort.Strings(sortedAccs)
	netDebits := make([]int64, len(sortedAccs))
	netCredits := make([]int64, len(sortedAccs))
	for i, accID := range sortedAccs {
		a := aggMap[accID]
		netDebits[i] = a.debit
		netCredits[i] = a.credit
	}

	tag, err := tx.Exec(ctx, `
		WITH deltas AS (
			SELECT u.account_id, u.debit_sum, u.credit_sum
			FROM unnest($2::text[], $3::bigint[], $4::bigint[]) AS u(account_id, debit_sum, credit_sum)
			ORDER BY u.account_id ASC
		)
		UPDATE ledger.accounts a
		SET balance_paise = a.balance_paise + CASE
			WHEN a.kind IN ('BUYER_RECEIVABLE', 'BANK_CLEARING') THEN d.debit_sum - d.credit_sum
			ELSE d.credit_sum - d.debit_sum
		END
		FROM deltas d
		WHERE a.tenant_id = $1 AND a.account_id = d.account_id
	`, in.TenantID, sortedAccs, netDebits, netCredits)
	if err != nil {
		return "", fmt.Errorf("batch update ledger accounts: %w", err)
	}
	if int(tag.RowsAffected()) != len(sortedAccs) {
		return "", fmt.Errorf("missing ledger account(s): updated %d of %d", tag.RowsAffected(), len(sortedAccs))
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

// GetHeadSummary returns O(1) ledger head state from ledger.heads without scanning ledger.entries.
// Ideal for fast bootstrap / dashboard reads; full cryptographic verification runs via VerifyChain.
func (s *Service) GetHeadSummary(ctx context.Context, tenantID string) (VerificationResult, error) {
	res := VerificationResult{
		TenantID: tenantID,
		Verified: true,
		HeadHash: ledgerhash.GenesisPrevHash,
	}
	err := s.Pools.WithTenant(ctx, tenantID, true, func(tx pgx.Tx) error {
		var seq int64
		var hash string
		if err := tx.QueryRow(ctx, `
			SELECT last_entry_seq, last_row_hash
			FROM ledger.heads
			WHERE tenant_id = $1
		`, tenantID).Scan(&seq, &hash); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return nil
			}
			return err
		}
		res.EntryCount = int(seq)
		res.LastEntrySeq = seq
		if hash != "" {
			res.HeadHash = hash
		}
		return nil
	})
	return res, err
}

// VerifyChain streams every ledger entry in O(1) memory, recomputing every SHA-256 link in sequence.
func (s *Service) VerifyChain(ctx context.Context, tenantID string) (VerificationResult, error) {
	now := s.now().UTC()
	var res VerificationResult
	err := s.Pools.WithTenant(ctx, tenantID, true, func(tx pgx.Tx) error {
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

		expectedPrev := ledgerhash.GenesisPrevHash
		var expectedSeq int64 = 1
		var count int
		var lastSeq int64
		headHash := ledgerhash.GenesisPrevHash
		var failureReason string

		for rows.Next() {
			var e ledgerhash.ChainEntry
			var dir string
			if err := rows.Scan(&e.TenantID, &e.EntrySeq, &e.PrevRowHash, &e.JournalID, &e.AccountID,
				&dir, &e.AmountPaise, &e.CreatedAtUTCIsoMs, &e.RowHash); err != nil {
				return err
			}
			e.Direction = ledgerhash.Direction(dir)
			count++
			if failureReason == "" {
				if e.EntrySeq != expectedSeq {
					failureReason = fmt.Sprintf("sequence gap at seq=%d (expected %d)", e.EntrySeq, expectedSeq)
				} else if e.PrevRowHash != expectedPrev {
					failureReason = fmt.Sprintf("prev_row_hash mismatch at seq=%d", e.EntrySeq)
				} else {
					computed := ledgerhash.ComputeEntryHash(ledgerhash.EntryHashInput{
						TenantID:          e.TenantID,
						EntrySeq:          e.EntrySeq,
						PrevRowHash:       e.PrevRowHash,
						JournalID:         e.JournalID,
						AccountID:         e.AccountID,
						Direction:         e.Direction,
						AmountPaise:       e.AmountPaise,
						CreatedAtUTCIsoMs: e.CreatedAtUTCIsoMs,
					})
					if computed != e.RowHash {
						failureReason = fmt.Sprintf("row_hash tamper detected at seq=%d", e.EntrySeq)
					}
				}
			}
			expectedPrev = e.RowHash
			headHash = e.RowHash
			lastSeq = e.EntrySeq
			expectedSeq++
		}
		if err := rows.Err(); err != nil {
			return err
		}

		res = VerificationResult{
			TenantID:      tenantID,
			Verified:      failureReason == "",
			EntryCount:    count,
			LastEntrySeq:  lastSeq,
			HeadHash:      headHash,
			FailureReason: failureReason,
		}
		return nil
	})
	if err != nil {
		return res, err
	}
	// Persist audit record of verification checkpoint; propagate DB error rather than swallowing.
	if vErr := s.Pools.WithTenant(ctx, tenantID, false, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			INSERT INTO ledger.verifications (verification_id, tenant_id, verified, entry_count, last_entry_seq, head_hash, verified_at)
			VALUES ($1,$2,$3,$4,$5,$6,$7)
		`, common.NewID("ver"), tenantID, res.Verified, res.EntryCount, res.LastEntrySeq, res.HeadHash, now)
		return err
	}); vErr != nil {
		return res, fmt.Errorf("record ledger verification: %w", vErr)
	}
	return res, nil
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

// ExecuteDualKeyReversal posts an exact inverse compensating journal authorized by two distinct operators,
// guarded by a required Idempotency-Key with payload hash checking.
func (s *Service) ExecuteDualKeyReversal(ctx context.Context, claims auth.SessionClaims, originalJournalID, secondAuthorizerID, secondAuthorizerPIN, reasonNote string, idempKey ...string) (string, error) {
	if len(strings.TrimSpace(reasonNote)) < 5 {
		return "", common.ErrBadRequest("REASON_REQUIRED", "Reversal reason must be at least 5 characters")
	}
	if secondAuthorizerID == "" || secondAuthorizerID == claims.Sub {
		return "", common.ErrForbidden("DUAL_KEY_REQUIRED", "Reversal requires a second distinct supervisor")
	}
	rawKey := ""
	if len(idempKey) > 0 {
		rawKey = idempKey[0]
	}
	key, err := common.RequireIdempotencyKey(rawKey)
	if err != nil {
		return "", err
	}
	trimmedReason := strings.TrimSpace(reasonNote)
	reqHash := common.SHA256Hex(fmt.Sprintf("%s|%s|%s", originalJournalID, secondAuthorizerID, trimmedReason))
	now := s.now().UTC()
	var compJournalID string

	err = db.RetryTx(ctx, db.DefaultRetryMaxAttempts, func() error {
		return s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}
		idOut, err := common.BeginIdempotent(ctx, tx, claims.TenantID, "ledger_reversal", key, reqHash, now)
		if err != nil {
			return err
		}
		if idOut.Replay {
			var replayed struct {
				JournalID string `json:"journalId"`
			}
			if err := json.Unmarshal(idOut.ResponseBody, &replayed); err != nil {
				return err
			}
			compJournalID = replayed.JournalID
			return nil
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
			ReasonNote:        trimmedReason,
			Legs:              invLegs,
			Now:               now,
		})
		if err != nil {
			return err
		}
		if err := common.WriteAudit(ctx, tx, claims.TenantID, claims.Sub, claims.Role, "LEDGER_REVERSAL_EXECUTED", "JOURNAL", compJournalID, map[string]any{
			"reversesJournalId": originalJournalID, "secondAuthorizerId": secondAuthorizerID, "reason": trimmedReason,
		}, now); err != nil {
			return err
		}
		return common.CompleteIdempotent(ctx, tx, claims.TenantID, "ledger_reversal", key, 200, map[string]any{
			"journalId":         compJournalID,
			"reversesJournalId": originalJournalID,
		})
		})
	})
	return compJournalID, err
}
