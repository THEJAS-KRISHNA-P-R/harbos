package bonuses

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/db"
	"github.com/harbouros/backend/internal/modules/common"
	"github.com/harbouros/backend/internal/modules/ledger"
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

type BonusReleaseItemView struct {
	ItemID               string `json:"itemId"`
	FishermanID          string `json:"fishermanId"`
	FishermanName        string `json:"fishermanName,omitempty"`
	WelfareBoardNo       string `json:"welfareBoardNo,omitempty"`
	BonusEscrowAccountID string `json:"bonusEscrowAccountId"`
	PayableAccountID     string `json:"payableAccountId"`
	AmountPaise          int64  `json:"amountPaise"`
}

type BonusReleaseView struct {
	ReleaseID        string                 `json:"releaseId"`
	ReleaseCode      string                 `json:"releaseCode"`
	ReleaseLabel     string                 `json:"releaseLabel"`
	ReleaseYear      int                    `json:"releaseYear"`
	ReleaseMonth     int                    `json:"releaseMonth"`
	BusinessDate     string                 `json:"businessDate"`
	Status           string                 `json:"status"`
	TotalAmountPaise int64                  `json:"totalAmountPaise"`
	FishermanCount   int                    `json:"fishermanCount"`
	RequestedByName  string                 `json:"requestedByName"`
	ApprovedByName   *string                `json:"approvedByName,omitempty"`
	JournalID        *string                `json:"journalId,omitempty"`
	Items            []BonusReleaseItemView `json:"items"`
}

// InitiateRelease snapshots all positive FISHERMAN_BONUS_ESCROW ledger balances into a
// two-person approval run (Act 16 §17(4) annual fisherman welfare/bonus escrow release),
// protected by a required Idempotency-Key.
func (s *Service) InitiateRelease(ctx context.Context, claims auth.SessionClaims, releaseLabel string, releaseYear, releaseMonth int, idempKey ...string) (BonusReleaseView, error) {
	rawKey := ""
	if len(idempKey) > 0 {
		rawKey = idempKey[0]
	}
	key, err := common.RequireIdempotencyKey(rawKey)
	if err != nil {
		return BonusReleaseView{}, err
	}
	now := s.now().UTC()
	nowISO := common.NowUTCISO(now)
	reqHash := common.SHA256Hex(fmt.Sprintf("%s|%d|%d", strings.TrimSpace(releaseLabel), releaseYear, releaseMonth))
	var out BonusReleaseView

	err = s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}
		idOut, err := common.BeginIdempotent(ctx, tx, claims.TenantID, "bonus_release", key, reqHash, now)
		if err != nil {
			return err
		}
		if idOut.Replay {
			return json.Unmarshal(idOut.ResponseBody, &out)
		}
		bDate := tr.BusinessDate(now)
		if releaseYear == 0 {
			releaseYear = now.Year()
		}
		if releaseMonth == 0 {
			releaseMonth = tr.BonusReleaseMonth
			if releaseMonth < 1 || releaseMonth > 12 {
				releaseMonth = 8
			}
		}
		if strings.TrimSpace(releaseLabel) == "" {
			releaseLabel = fmt.Sprintf("Annual Fisher Bonus Escrow Release %d-%02d", releaseYear, releaseMonth)
		}

		rows, err := tx.Query(ctx, `
			SELECT f.fisherman_id, f.full_name, f.welfare_board_no,
			       f.bonus_escrow_account_id, f.payable_account_id, a.balance_paise
			FROM harbour.fishermen f
			JOIN ledger.accounts a ON a.account_id = f.bonus_escrow_account_id AND a.tenant_id = f.tenant_id
			WHERE f.tenant_id = $1 AND f.is_active = true AND a.balance_paise > 0
			ORDER BY f.fisherman_id ASC
		`, claims.TenantID)
		if err != nil {
			return err
		}
		defer rows.Close()

		var items []BonusReleaseItemView
		var total int64
		for rows.Next() {
			var it BonusReleaseItemView
			if err := rows.Scan(&it.FishermanID, &it.FishermanName, &it.WelfareBoardNo,
				&it.BonusEscrowAccountID, &it.PayableAccountID, &it.AmountPaise); err != nil {
				return err
			}
			it.ItemID = common.NewID("boni")
			items = append(items, it)
			total += it.AmountPaise
		}
		if err := rows.Err(); err != nil {
			return err
		}
		if len(items) == 0 || total <= 0 {
			return common.ErrConflict("NO_BONUS_ESCROW_BALANCE", "No fishermen have positive bonus escrow balances to release")
		}

		releaseID := common.NewID("bonr")
		code := fmt.Sprintf("BON-%s-%d%02d-%s", tr.ShortCode, releaseYear, releaseMonth, strings.ToUpper(releaseID[5:10]))
		if _, err := tx.Exec(ctx, `
			INSERT INTO harbour.bonus_release_runs (
				release_id, tenant_id, release_code, release_label, release_year, release_month,
				business_date, status, total_amount_paise, fisherman_count,
				requested_by_user_id, requested_by_name, requested_at, created_at, updated_at
			) VALUES ($1,$2,$3,$4,$5,$6,$7,'PENDING_SECOND_APPROVAL',$8,$9,$10,$11,$12,$12,$12)
		`, releaseID, claims.TenantID, code, strings.TrimSpace(releaseLabel), releaseYear, releaseMonth,
			bDate, total, len(items), claims.Sub, claims.FullName, nowISO); err != nil {
			return err
		}
		n := len(items)
		itemIDs := make([]string, n)
		fisherIDs := make([]string, n)
		escrowAccs := make([]string, n)
		payAccs := make([]string, n)
		amounts := make([]int64, n)
		for i, it := range items {
			itemIDs[i] = it.ItemID
			fisherIDs[i] = it.FishermanID
			escrowAccs[i] = it.BonusEscrowAccountID
			payAccs[i] = it.PayableAccountID
			amounts[i] = it.AmountPaise
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO harbour.bonus_release_items (
				item_id, release_id, tenant_id, fisherman_id, bonus_escrow_account_id,
				payable_account_id, amount_paise, created_at
			)
			SELECT u.item_id, $1, $2, u.fisherman_id, u.escrow_acc, u.pay_acc, u.amt, $3
			FROM unnest($4::text[], $5::text[], $6::text[], $7::text[], $8::bigint[])
			  AS u(item_id, fisherman_id, escrow_acc, pay_acc, amt)
		`, releaseID, claims.TenantID, nowISO, itemIDs, fisherIDs, escrowAccs, payAccs, amounts); err != nil {
			return err
		}
		if err := common.WriteAudit(ctx, tx, claims.TenantID, claims.Sub, claims.Role, "BONUS_RELEASE_INITIATED", "BONUS_RELEASE", releaseID, map[string]any{
			"releaseCode": code, "totalAmountPaise": total, "fishermanCount": len(items),
		}, now); err != nil {
			return err
		}
		out = BonusReleaseView{
			ReleaseID: releaseID, ReleaseCode: code, ReleaseLabel: releaseLabel,
			ReleaseYear: releaseYear, ReleaseMonth: releaseMonth, BusinessDate: bDate,
			Status: "PENDING_SECOND_APPROVAL", TotalAmountPaise: total, FishermanCount: len(items),
			RequestedByName: claims.FullName, Items: items,
		}
		return common.CompleteIdempotent(ctx, tx, claims.TenantID, "bonus_release", key, 200, out)
	})
	return out, err
}

// ApproveRelease enforces second-person approval (approver != requester) and atomically posts
// the balanced BONUS_RELEASE journal transferring bonus escrow -> fisherman payable accounts.
func (s *Service) ApproveRelease(ctx context.Context, claims auth.SessionClaims, releaseID, approvalNote string) (BonusReleaseView, error) {
	now := s.now().UTC()
	nowISO := common.NowUTCISO(now)
	var out BonusReleaseView

	err := db.RetryTx(ctx, db.DefaultRetryMaxAttempts, func() error {
		return s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}
		var status, reqBy, code string
		if err := tx.QueryRow(ctx, `
			SELECT status, requested_by_user_id, release_code
			FROM harbour.bonus_release_runs
			WHERE release_id = $1 AND tenant_id = $2
			FOR UPDATE
		`, releaseID, claims.TenantID).Scan(&status, &reqBy, &code); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return common.ErrNotFound("RELEASE_NOT_FOUND", "Bonus release run not found")
			}
			return err
		}
		if status != "PENDING_SECOND_APPROVAL" {
			return common.ErrConflict("INVALID_RELEASE_STATE", "Release run is not pending second approval: "+status)
		}
		if reqBy == claims.Sub {
			return common.ErrForbidden("TWO_PERSON_APPROVAL_REQUIRED", "Second approver must be distinct from requester")
		}

		rows, err := tx.Query(ctx, `
			SELECT bonus_escrow_account_id, payable_account_id, amount_paise
			FROM harbour.bonus_release_items
			WHERE release_id = $1 AND tenant_id = $2
			ORDER BY item_id ASC
		`, releaseID, claims.TenantID)
		if err != nil {
			return err
		}
		defer rows.Close()

		var legs []ledger.Leg
		for rows.Next() {
			var bonAcc, payAcc string
			var amt int64
			if err := rows.Scan(&bonAcc, &payAcc, &amt); err != nil {
				return err
			}
			legs = append(legs,
				ledger.Leg{AccountID: bonAcc, Direction: "D", AmountPaise: amt},
				ledger.Leg{AccountID: payAcc, Direction: "C", AmountPaise: amt},
			)
		}
		if err := rows.Err(); err != nil {
			return err
		}

		journalID, err := ledger.PostBalancedJournalInTx(ctx, tx, ledger.PostJournalInput{
			TenantID:      claims.TenantID,
			ReferenceType: "BONUS_RELEASE",
			ReferenceID:   releaseID,
			Description:   fmt.Sprintf("Statutory fisher bonus escrow release %s", code),
			Legs:          legs,
			Now:           now,
		})
		if err != nil {
			return err
		}

		if _, err := tx.Exec(ctx, `
			UPDATE harbour.bonus_release_runs
			SET status = 'APPROVED_PAID', approved_by_user_id = $1, approved_by_name = $2,
			    approved_at = $3, approval_note = $4, journal_id = $5, updated_at = $3
			WHERE release_id = $6 AND tenant_id = $7
		`, claims.Sub, claims.FullName, nowISO, strings.TrimSpace(approvalNote), journalID, releaseID, claims.TenantID); err != nil {
			return err
		}

		if err := common.WriteAudit(ctx, tx, claims.TenantID, claims.Sub, claims.Role, "BONUS_RELEASE_APPROVED", "BONUS_RELEASE", releaseID, map[string]any{
			"journalId": journalID, "approvalNote": approvalNote,
		}, now); err != nil {
			return err
		}
		return loadReleaseInTx(ctx, tx, claims.TenantID, releaseID, &out)
		})
	})
	return out, err
}

func (s *Service) GetStatutoryReport(ctx context.Context, tenantID, releaseID string) (BonusReleaseView, error) {
	var out BonusReleaseView
	err := s.Pools.WithTenant(ctx, tenantID, true, func(tx pgx.Tx) error {
		return loadReleaseInTx(ctx, tx, tenantID, releaseID, &out)
	})
	return out, err
}

func loadReleaseInTx(ctx context.Context, tx pgx.Tx, tenantID, releaseID string, out *BonusReleaseView) error {
	if err := tx.QueryRow(ctx, `
		SELECT release_id, release_code, release_label, release_year, release_month,
		       business_date, status, total_amount_paise, fisherman_count,
		       requested_by_name, approved_by_name, journal_id
		FROM harbour.bonus_release_runs
		WHERE release_id = $1 AND tenant_id = $2
	`, releaseID, tenantID).Scan(
		&out.ReleaseID, &out.ReleaseCode, &out.ReleaseLabel, &out.ReleaseYear, &out.ReleaseMonth,
		&out.BusinessDate, &out.Status, &out.TotalAmountPaise, &out.FishermanCount,
		&out.RequestedByName, &out.ApprovedByName, &out.JournalID,
	); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return common.ErrNotFound("RELEASE_NOT_FOUND", "Bonus release not found")
		}
		return err
	}
	rows, err := tx.Query(ctx, `
		SELECT i.item_id, i.fisherman_id, f.full_name, f.welfare_board_no,
		       i.bonus_escrow_account_id, i.payable_account_id, i.amount_paise
		FROM harbour.bonus_release_items i
		JOIN harbour.fishermen f ON f.fisherman_id = i.fisherman_id AND f.tenant_id = i.tenant_id
		WHERE i.release_id = $1 AND i.tenant_id = $2
		ORDER BY f.full_name ASC
	`, releaseID, tenantID)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var x BonusReleaseItemView
		if err := rows.Scan(&x.ItemID, &x.FishermanID, &x.FishermanName, &x.WelfareBoardNo,
			&x.BonusEscrowAccountID, &x.PayableAccountID, &x.AmountPaise); err != nil {
			return err
		}
		out.Items = append(out.Items, x)
	}
	return rows.Err()
}
