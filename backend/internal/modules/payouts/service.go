package payouts

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/crypto/envelope"
	"github.com/harbouros/backend/internal/db"
	"github.com/harbouros/backend/internal/domain/gst"
	"github.com/harbouros/backend/internal/modules/common"
	"github.com/harbouros/backend/internal/modules/ledger"
)

type Service struct {
	Pools         *db.Pools
	EncryptionKey string
	Now           func() time.Time
}

func NewService(pools *db.Pools, encryptionKey string) *Service {
	return &Service{Pools: pools, EncryptionKey: encryptionKey, Now: time.Now}
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

func bankAAD(tenantID, beneficiaryType, beneficiaryEntityID string) string {
	return tenantID + "|" + beneficiaryType + "|" + beneficiaryEntityID
}

type BankAccountView struct {
	BankAccountID      string  `json:"bankAccountId"`
	TenantID           string  `json:"tenantId"`
	BeneficiaryType    string  `json:"beneficiaryType"`
	BeneficiaryEntity  string  `json:"beneficiaryEntityId"`
	HolderName         string  `json:"holderName"`
	IFSCCode           string  `json:"ifscCode"`
	AccountMasked      string  `json:"accountNumberMasked"`
	BankName           string  `json:"bankName,omitempty"`
	BranchName         string  `json:"branchName,omitempty"`
	VerificationStatus string  `json:"verificationStatus"`
	VerificationMethod *string `json:"verificationMethod,omitempty"`
	IsActive           bool    `json:"isActive"`
}

type RegisterBankAccountInput struct {
	BeneficiaryType     string `json:"beneficiaryType"`
	BeneficiaryEntityID string `json:"beneficiaryEntityId"`
	HolderName          string `json:"holderName"`
	IFSCCode            string `json:"ifscCode"`
	AccountNumber       string `json:"accountNumber"`
	BankName            string `json:"bankName"`
	BranchName          string `json:"branchName"`
}

func (s *Service) RegisterBankAccount(ctx context.Context, claims auth.SessionClaims, in RegisterBankAccountInput) (BankAccountView, error) {
	bType := strings.ToUpper(strings.TrimSpace(in.BeneficiaryType))
	switch bType {
	case "FISHERMAN", "AUCTIONEER", "HMS", "COOP":
	default:
		return BankAccountView{}, common.ErrBadRequest("INVALID_BENEFICIARY_TYPE", "beneficiaryType must be FISHERMAN, AUCTIONEER, HMS, or COOP")
	}
	entityID := strings.TrimSpace(in.BeneficiaryEntityID)
	holder := strings.TrimSpace(in.HolderName)
	if entityID == "" || len(holder) < 2 {
		return BankAccountView{}, common.ErrBadRequest("INVALID_INPUT", "beneficiaryEntityId and holderName are required")
	}
	ifsc, err := envelope.ValidateIFSC(in.IFSCCode)
	if err != nil {
		return BankAccountView{}, common.ErrBadRequest("INVALID_IFSC", err.Error())
	}
	acctNo, err := envelope.ValidateBankAccountNumber(in.AccountNumber)
	if err != nil {
		return BankAccountView{}, common.ErrBadRequest("INVALID_ACCOUNT_NUMBER", err.Error())
	}
	aad := bankAAD(claims.TenantID, bType, entityID)
	ct, err := envelope.Encrypt(acctNo, s.EncryptionKey, aad)
	if err != nil {
		return BankAccountView{}, err
	}
	blind, err := envelope.ComputeBlindIndex(ifsc+":"+acctNo, s.EncryptionKey)
	if err != nil {
		return BankAccountView{}, err
	}
	masked := envelope.MaskBankAccountNumber(acctNo)
	now := s.now().UTC()
	var out BankAccountView

	err = s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}
		id := common.NewID("bnk")
		if _, err := tx.Exec(ctx, `
			INSERT INTO harbour.beneficiary_bank_accounts (
				bank_account_id, tenant_id, beneficiary_type, beneficiary_entity_id,
				holder_name, ifsc_code, account_number_ciphertext, account_number_masked,
				account_number_hash, bank_name, branch_name, verification_status,
				is_active, created_by_user_id, created_at, updated_at
			) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'PENDING',true,$12,$13,$13)
		`, id, claims.TenantID, bType, entityID, holder, ifsc, ct, masked, blind,
			strings.TrimSpace(in.BankName), strings.TrimSpace(in.BranchName), claims.Sub, now); err != nil {
			return err
		}
		if err := common.WriteAudit(ctx, tx, claims.TenantID, claims.Sub, claims.Role, "BANK_ACCOUNT_REGISTERED", "BANK_ACCOUNT", id, map[string]any{
			"beneficiaryType": bType, "beneficiaryEntityId": entityID, "ifsc": ifsc, "masked": masked,
		}, now); err != nil {
			return err
		}
		out = BankAccountView{
			BankAccountID: id, TenantID: claims.TenantID, BeneficiaryType: bType,
			BeneficiaryEntity: entityID, HolderName: holder, IFSCCode: ifsc,
			AccountMasked: masked, BankName: in.BankName, BranchName: in.BranchName,
			VerificationStatus: "PENDING", IsActive: true,
		}
		return nil
	})
	return out, err
}

// VerifyBankAccount supports either PENNY_DROP (with provider ref) or two-person DUAL_OPERATOR_MANUAL KYC.
func (s *Service) VerifyBankAccount(ctx context.Context, claims auth.SessionClaims, bankAccountID, method, providerRef, notes string) (BankAccountView, error) {
	method = strings.ToUpper(strings.TrimSpace(method))
	if method != "PENNY_DROP" && method != "DUAL_OPERATOR_MANUAL" {
		return BankAccountView{}, common.ErrBadRequest("INVALID_METHOD", "method must be PENNY_DROP or DUAL_OPERATOR_MANUAL")
	}
	now := s.now().UTC()
	var out BankAccountView

	err := s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}
		var status string
		var primUser *string
		if err := tx.QueryRow(ctx, `
			SELECT verification_status, primary_verified_by_user_id
			FROM harbour.beneficiary_bank_accounts
			WHERE bank_account_id = $1 AND tenant_id = $2 AND is_active = true
			FOR UPDATE
		`, bankAccountID, claims.TenantID).Scan(&status, &primUser); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return common.ErrNotFound("BANK_ACCOUNT_NOT_FOUND", "Bank account not found")
			}
			return err
		}
		if status == "VERIFIED" {
			return common.ErrConflict("ALREADY_VERIFIED", "Bank account is already verified")
		}

		const returningCols = `
			RETURNING bank_account_id, tenant_id, beneficiary_type, beneficiary_entity_id,
			          holder_name, ifsc_code, account_number_masked, COALESCE(bank_name,''), COALESCE(branch_name,''),
			          verification_status, verification_method, is_active`
		scanOut := func(row pgx.Row) error {
			return row.Scan(
				&out.BankAccountID, &out.TenantID, &out.BeneficiaryType, &out.BeneficiaryEntity,
				&out.HolderName, &out.IFSCCode, &out.AccountMasked, &out.BankName, &out.BranchName,
				&out.VerificationStatus, &out.VerificationMethod, &out.IsActive,
			)
		}

		if method == "PENNY_DROP" {
			if strings.TrimSpace(providerRef) == "" {
				return common.ErrBadRequest("PROVIDER_REF_REQUIRED", "providerValidationRef is required for PENNY_DROP")
			}
			if err := scanOut(tx.QueryRow(ctx, `
				UPDATE harbour.beneficiary_bank_accounts
				SET verification_status = 'VERIFIED', verification_method = 'PENNY_DROP',
				    verified_at = $1, provider_validation_ref = $2, verification_notes = $3, updated_at = $1
				WHERE bank_account_id = $4 AND tenant_id = $5
			`+returningCols, now, strings.TrimSpace(providerRef), strings.TrimSpace(notes), bankAccountID, claims.TenantID)); err != nil {
				return err
			}
		} else {
			// Two-person manual KYC
			if status == "PENDING" {
				if err := scanOut(tx.QueryRow(ctx, `
					UPDATE harbour.beneficiary_bank_accounts
					SET verification_status = 'PENDING_SECOND_APPROVAL', verification_method = 'DUAL_OPERATOR_MANUAL',
					    primary_verified_by_user_id = $1, primary_verified_at = $2, verification_notes = $3, updated_at = $2
					WHERE bank_account_id = $4 AND tenant_id = $5
				`+returningCols, claims.Sub, now, strings.TrimSpace(notes), bankAccountID, claims.TenantID)); err != nil {
					return err
				}
			} else if status == "PENDING_SECOND_APPROVAL" {
				if primUser != nil && *primUser == claims.Sub {
					return common.ErrForbidden("TWO_PERSON_KYC_REQUIRED", "Second verifier must be a different operator from primary verifier")
				}
				if err := scanOut(tx.QueryRow(ctx, `
					UPDATE harbour.beneficiary_bank_accounts
					SET verification_status = 'VERIFIED', secondary_verified_by_user_id = $1,
					    secondary_verified_at = $2, verified_at = $2, updated_at = $2
					WHERE bank_account_id = $3 AND tenant_id = $4
				`+returningCols, claims.Sub, now, bankAccountID, claims.TenantID)); err != nil {
					return err
				}
			} else {
				return common.ErrConflict("INVALID_KYC_STATE", "Cannot verify account in status "+status)
			}
		}

		if err := common.WriteAudit(ctx, tx, claims.TenantID, claims.Sub, claims.Role, "BANK_ACCOUNT_KYC_UPDATED", "BANK_ACCOUNT", bankAccountID, map[string]any{
			"method": method, "notes": notes,
		}, now); err != nil {
			return err
		}
		return nil
	})
	return out, err
}

type PayoutBatchView struct {
	BatchID          string           `json:"batchId"`
	BatchCode        string           `json:"batchCode"`
	BeneficiaryKind  string           `json:"beneficiaryKind"`
	TotalAmountPaise int64            `json:"totalAmountPaise"`
	ItemCount        int              `json:"itemCount"`
	LifecycleState   string           `json:"lifecycleState"`
	Status           string           `json:"status"`
	Items            []PayoutItemView `json:"items,omitempty"`
}

type PayoutItemView struct {
	ItemID              string  `json:"itemId"`
	BeneficiaryType     string  `json:"beneficiaryType"`
	BeneficiaryEntityID string  `json:"beneficiaryEntityId"`
	AccountID           string  `json:"accountId"`
	BankAccountID       *string `json:"bankAccountId,omitempty"`
	AmountPaise         int64   `json:"amountPaise"`
	ItemStatus          string  `json:"itemStatus"`
	ItemUTR             *string `json:"itemUtr,omitempty"`
	FailureReason       *string `json:"failureReason,omitempty"`
	CompensatingJrnID   *string `json:"compensatingJournalId,omitempty"`
}

func resolveBankClearingAccountInTx(ctx context.Context, tx pgx.Tx, tenantID string) (string, error) {
	var id string
	err := tx.QueryRow(ctx, `SELECT account_id FROM ledger.accounts WHERE tenant_id = $1 AND kind = 'BANK_CLEARING' LIMIT 1`, tenantID).Scan(&id)
	if err == nil {
		return id, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return "", err
	}
	id = common.NewID("acc-bank")
	_, err = tx.Exec(ctx, `
		INSERT INTO ledger.accounts (account_id, tenant_id, kind, code, name_en, owner_entity_id, balance_paise)
		VALUES ($1,$2,'BANK_CLEARING','BANK-CLEARING','Nodal Bank Clearing',$2,0)
	`, id, tenantID)
	return id, err
}

// GeneratePayoutBatch sweeps all positive payable balances for beneficiaries with VERIFIED bank accounts
// and posts a balanced PAYOUT_BATCH journal atomically, protected by a required Idempotency-Key.
func (s *Service) GeneratePayoutBatch(ctx context.Context, claims auth.SessionClaims, beneficiaryKind string, idempKey ...string) (PayoutBatchView, error) {
	kind := strings.ToUpper(strings.TrimSpace(beneficiaryKind))
	var accKind string
	switch kind {
	case "FISHERMAN":
		accKind = "FISHERMAN_PAYABLE"
	case "AUCTIONEER":
		accKind = "AUCTIONEER_PAYABLE"
	case "HMS":
		accKind = "HMS_FUND"
	case "COOP":
		accKind = "COOP_SOCIETY_FUND"
	default:
		return PayoutBatchView{}, common.ErrBadRequest("INVALID_BENEFICIARY_KIND", "beneficiaryKind must be FISHERMAN, AUCTIONEER, HMS, or COOP")
	}
	rawKey := ""
	if len(idempKey) > 0 {
		rawKey = idempKey[0]
	}
	key, err := common.RequireIdempotencyKey(rawKey)
	if err != nil {
		return PayoutBatchView{}, err
	}
	reqHash := common.SHA256Hex(kind)

	now := s.now().UTC()
	nowISO := common.NowUTCISO(now)
	var out PayoutBatchView

	err = db.RetryTx(ctx, db.DefaultRetryMaxAttempts, func() error {
		return s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}
		idOut, err := common.BeginIdempotent(ctx, tx, claims.TenantID, "payout_batch", key, reqHash, now)
		if err != nil {
			return err
		}
		if idOut.Replay {
			return json.Unmarshal(idOut.ResponseBody, &out)
		}
		bankClearingAcc, err := resolveBankClearingAccountInTx(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}

		// Find all accounts of this kind with balance_paise > 0 and an active VERIFIED bank account
		rows, err := tx.Query(ctx, `
			SELECT a.account_id, a.owner_entity_id, a.balance_paise, b.bank_account_id
			FROM ledger.accounts a
			JOIN harbour.beneficiary_bank_accounts b
			  ON b.tenant_id = a.tenant_id
			 AND b.beneficiary_type = $2
			 AND b.beneficiary_entity_id = a.owner_entity_id
			 AND b.is_active = true
			 AND b.verification_status = 'VERIFIED'
			WHERE a.tenant_id = $1 AND a.kind = $3 AND a.balance_paise > 0
			ORDER BY a.account_id ASC
			FOR UPDATE OF a
		`, claims.TenantID, kind, accKind)
		if err != nil {
			return err
		}
		defer rows.Close()

		type candidate struct {
			accountID     string
			entityID      string
			amountPaise   int64
			bankAccountID string
		}
		var cands []candidate
		var totalPaise int64
		for rows.Next() {
			var c candidate
			if err := rows.Scan(&c.accountID, &c.entityID, &c.amountPaise, &c.bankAccountID); err != nil {
				return err
			}
			cands = append(cands, c)
			totalPaise += c.amountPaise
		}
		if err := rows.Err(); err != nil {
			return err
		}
		if len(cands) == 0 {
			return common.ErrConflict("NO_VERIFIED_PAYABLES", "No positive payables with VERIFIED bank accounts found for "+kind)
		}

		bDate := tr.BusinessDate(now)
		dayCode := strings.ReplaceAll(bDate, "-", "")
		batchID := common.NewID("payb")
		batchCode := fmt.Sprintf("PAY-%s-%s-%s", tr.ShortCode, dayCode, strings.ToUpper(batchID[5:11]))

		// Debit each beneficiary payable account, Credit BANK_CLEARING
		legs := make([]ledger.Leg, 0, len(cands)+1)
		for _, c := range cands {
			legs = append(legs, ledger.Leg{AccountID: c.accountID, Direction: "D", AmountPaise: c.amountPaise})
		}
		legs = append(legs, ledger.Leg{AccountID: bankClearingAcc, Direction: "C", AmountPaise: totalPaise})

		if _, err := ledger.PostBalancedJournalInTx(ctx, tx, ledger.PostJournalInput{
			TenantID:      claims.TenantID,
			ReferenceType: "PAYOUT_BATCH",
			ReferenceID:   batchID,
			Description:   fmt.Sprintf("Payout batch %s (%s, %d items)", batchCode, kind, len(cands)),
			Legs:          legs,
			Now:           now,
		}); err != nil {
			return err
		}

		if _, err := tx.Exec(ctx, `
			INSERT INTO ledger.payout_batches (
				batch_id, tenant_id, batch_code, beneficiary_kind, total_amount_paise,
				item_count, status, created_at, lifecycle_state
			) VALUES ($1,$2,$3,$4,$5,$6,'GENERATED',$7,'GENERATED')
		`, batchID, claims.TenantID, batchCode, kind, totalPaise, len(cands), nowISO); err != nil {
			return err
		}

		n := len(cands)
		items := make([]PayoutItemView, 0, n)
		itemIDs := make([]string, n)
		fishIDs := make([]*string, n)
		accIDs := make([]string, n)
		amounts := make([]int64, n)
		entIDs := make([]string, n)
		bankIDs := make([]string, n)
		for i, c := range cands {
			itemID := common.NewID("payi")
			itemIDs[i] = itemID
			if kind == "FISHERMAN" {
				v := c.entityID
				fishIDs[i] = &v
			}
			accIDs[i] = c.accountID
			amounts[i] = c.amountPaise
			entIDs[i] = c.entityID
			bankID := c.bankAccountID
			bankIDs[i] = bankID
			items = append(items, PayoutItemView{
				ItemID: itemID, BeneficiaryType: kind, BeneficiaryEntityID: c.entityID,
				AccountID: c.accountID, BankAccountID: &bankID, AmountPaise: c.amountPaise,
				ItemStatus: "PENDING",
			})
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO ledger.payout_batch_items (
				item_id, batch_id, tenant_id, fisherman_id, account_id, amount_paise,
				created_at, beneficiary_type, beneficiary_entity_id, bank_account_id, item_status
			)
			SELECT u.item_id, $1, $2, u.fisherman_id, u.account_id, u.amount_paise,
			       $3, $4, u.entity_id, u.bank_account_id, 'PENDING'
			FROM unnest($5::text[], $6::text[], $7::text[], $8::bigint[], $9::text[], $10::text[])
			  AS u(item_id, fisherman_id, account_id, amount_paise, entity_id, bank_account_id)
		`, batchID, claims.TenantID, now, kind, itemIDs, fishIDs, accIDs, amounts, entIDs, bankIDs); err != nil {
			return err
		}

		if err := common.WriteAudit(ctx, tx, claims.TenantID, claims.Sub, claims.Role, "PAYOUT_BATCH_GENERATED", "PAYOUT_BATCH", batchID, map[string]any{
			"batchCode": batchCode, "kind": kind, "itemCount": len(cands), "totalAmountPaise": totalPaise,
		}, now); err != nil {
			return err
		}

		out = PayoutBatchView{
			BatchID: batchID, BatchCode: batchCode, BeneficiaryKind: kind,
			TotalAmountPaise: totalPaise, ItemCount: len(cands),
			LifecycleState: "GENERATED", Status: "GENERATED", Items: items,
		}
		return common.CompleteIdempotent(ctx, tx, claims.TenantID, "payout_batch", key, 200, out)
		})
	})
	return out, err
}

// ExportPayoutFile decrypts verified bank accounts server-side with AAD binding and formats NEFT_CSV or NPCI_NACH.
func (s *Service) ExportPayoutFile(ctx context.Context, claims auth.SessionClaims, batchID, format string) (filename, contentType, body string, err error) {
	format = strings.ToUpper(strings.TrimSpace(format))
	if format == "" {
		format = "NEFT_CSV"
	}
	if format != "NEFT_CSV" && format != "NPCI_NACH" {
		return "", "", "", common.ErrBadRequest("INVALID_FORMAT", "format must be NEFT_CSV or NPCI_NACH")
	}
	now := s.now().UTC()
	nowISO := common.NowUTCISO(now)

	err = s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		var batchCode string
		if err := tx.QueryRow(ctx, `SELECT batch_code FROM ledger.payout_batches WHERE batch_id = $1 AND tenant_id = $2`, batchID, claims.TenantID).Scan(&batchCode); err != nil {
			return common.ErrNotFound("BATCH_NOT_FOUND", "Payout batch not found")
		}
		rows, err := tx.Query(ctx, `
			SELECT i.item_id, i.beneficiary_type, i.beneficiary_entity_id, i.amount_paise,
			       b.holder_name, b.ifsc_code, b.account_number_ciphertext
			FROM ledger.payout_batch_items i
			JOIN harbour.beneficiary_bank_accounts b
			  ON b.bank_account_id = i.bank_account_id AND b.tenant_id = i.tenant_id
			WHERE i.batch_id = $1 AND i.tenant_id = $2
			ORDER BY i.item_id ASC
		`, batchID, claims.TenantID)
		if err != nil {
			return err
		}
		defer rows.Close()

		var sb strings.Builder
		sb.Grow(4096)
		if format == "NEFT_CSV" {
			sb.WriteString("Item_ID,Beneficiary_Name,IFSC,Account_Number,Amount_INR,Batch_Code\r\n")
			filename = batchCode + "_NEFT.csv"
			contentType = "text/csv; charset=utf-8"
		} else {
			sb.WriteString("HDR|NPCI_NACH|" + batchCode + "|" + now.Format("20060102") + "\r\n")
			filename = batchCode + "_NACH.txt"
			contentType = "text/plain; charset=utf-8"
		}

		safeBatchCode := csvSafe(batchCode)
		for rows.Next() {
			var itemID, bType, entityID, holder, ifsc, ct string
			var amtPaise int64
			if err := rows.Scan(&itemID, &bType, &entityID, &amtPaise, &holder, &ifsc, &ct); err != nil {
				return err
			}
			plainAcct, err := envelope.Decrypt(ct, s.EncryptionKey, bankAAD(claims.TenantID, bType, entityID))
			if err != nil {
				return fmt.Errorf("decrypt bank account for item %s: %w", itemID, err)
			}
			amtStr := gst.FormatPaiseDecimal(amtPaise)
			if format == "NEFT_CSV" {
				sb.WriteString(csvSafe(itemID))
				sb.WriteByte(',')
				sb.WriteString(csvSafe(holder))
				sb.WriteByte(',')
				sb.WriteString(csvSafe(ifsc))
				sb.WriteByte(',')
				sb.WriteString(csvSafe(plainAcct))
				sb.WriteByte(',')
				sb.WriteString(amtStr)
				sb.WriteByte(',')
				sb.WriteString(safeBatchCode)
				sb.WriteString("\r\n")
			} else {
				sb.WriteString("DTL|")
				sb.WriteString(itemID)
				sb.WriteByte('|')
				sb.WriteString(ifsc)
				sb.WriteByte('|')
				sb.WriteString(plainAcct)
				sb.WriteByte('|')
				sb.WriteString(amtStr)
				sb.WriteByte('|')
				sb.WriteString(strings.ReplaceAll(holder, "|", " "))
				sb.WriteString("\r\n")
			}
		}
		if err := rows.Err(); err != nil {
			return err
		}

		if _, err := tx.Exec(ctx, `
			UPDATE ledger.payout_batches SET exported_format = $1, exported_at = $2
			WHERE batch_id = $3 AND tenant_id = $4
		`, format, nowISO, batchID, claims.TenantID); err != nil {
			return err
		}
		if err := common.WriteAudit(ctx, tx, claims.TenantID, claims.Sub, claims.Role, "PAYOUT_FILE_EXPORTED", "PAYOUT_BATCH", batchID, map[string]any{
			"format": format, "filename": filename,
		}, now); err != nil {
			return err
		}
		body = sb.String()
		return nil
	})
	return filename, contentType, body, err
}

func csvSafe(raw string) string {
	v := strings.TrimSpace(raw)
	if len(v) > 0 && strings.ContainsRune("=+-@\t\r", rune(v[0])) {
		v = "'" + v
	}
	if strings.ContainsAny(v, "\",\r\n") {
		return `"` + strings.ReplaceAll(v, `"`, `""`) + `"`
	}
	return v
}

type ReconcileItemInput struct {
	ItemID        string `json:"itemId"`
	Status        string `json:"status"` // PAID | FAILED | RETURNED
	BankUTR       string `json:"bankUtr"`
	FailureReason string `json:"failureReason"`
}

// ReconcileItems reconciles individual items; FAILED/RETURNED items atomically post a compensating
// PAYOUT_REVERSAL journal restoring the beneficiary's payable balance!
func (s *Service) ReconcileItems(ctx context.Context, claims auth.SessionClaims, batchID string, items []ReconcileItemInput) (PayoutBatchView, error) {
	if len(items) == 0 {
		return PayoutBatchView{}, common.ErrBadRequest("EMPTY_ITEMS", "At least one reconciliation item is required")
	}
	now := s.now().UTC()
	nowISO := common.NowUTCISO(now)
	var out PayoutBatchView

	err := db.RetryTx(ctx, db.DefaultRetryMaxAttempts, func() error {
		return s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}
		bankClearingAcc, err := resolveBankClearingAccountInTx(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}

		// Pre-validate all statuses and lock all requested items in a single deterministic FOR UPDATE query.
		reqIDs := make([]string, len(items))
		for i, it := range items {
			st := strings.ToUpper(strings.TrimSpace(it.Status))
			if st != "PAID" && st != "FAILED" && st != "RETURNED" {
				return common.ErrBadRequest("INVALID_ITEM_STATUS", "status must be PAID, FAILED, or RETURNED")
			}
			reqIDs[i] = it.ItemID
		}
		type lockedItem struct {
			status   string
			accID    string
			amtPaise int64
		}
		locked := make(map[string]lockedItem, len(items))
		rows, err := tx.Query(ctx, `
			SELECT item_id, item_status, account_id, amount_paise
			FROM ledger.payout_batch_items
			WHERE item_id = ANY($1::text[]) AND batch_id = $2 AND tenant_id = $3
			ORDER BY item_id ASC
			FOR UPDATE
		`, reqIDs, batchID, claims.TenantID)
		if err != nil {
			return err
		}
		for rows.Next() {
			var id string
			var li lockedItem
			if err := rows.Scan(&id, &li.status, &li.accID, &li.amtPaise); err != nil {
				rows.Close()
				return err
			}
			locked[id] = li
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}

		var paidIDs, paidUTRs []string
		var failIDs, failStatuses, failReasons, failJrnIDs []string
		seen := make(map[string]struct{}, len(items))
		for _, it := range items {
			if _, dup := seen[it.ItemID]; dup {
				continue
			}
			seen[it.ItemID] = struct{}{}
			li, ok := locked[it.ItemID]
			if !ok {
				return common.ErrNotFound("PAYOUT_ITEM_NOT_FOUND", "Payout item not found: "+it.ItemID)
			}
			if li.status != "PENDING" {
				continue // idempotent skip
			}
			st := strings.ToUpper(strings.TrimSpace(it.Status))
			if st == "PAID" {
				utr, err := envelope.ValidateUTR(it.BankUTR)
				if err != nil {
					return common.ErrBadRequest("INVALID_UTR", err.Error())
				}
				paidIDs = append(paidIDs, it.ItemID)
				paidUTRs = append(paidUTRs, utr)
			} else {
				reason := strings.TrimSpace(it.FailureReason)
				if reason == "" {
					reason = "Bank settlement " + st
				}
				// Compensating journal restores beneficiary payable balance (D BANK_CLEARING, C beneficiary payable)
				compJrnID, err := ledger.PostBalancedJournalInTx(ctx, tx, ledger.PostJournalInput{
					TenantID:      claims.TenantID,
					ReferenceType: "PAYOUT_REVERSAL",
					ReferenceID:   it.ItemID,
					Description:   fmt.Sprintf("Payout reversal for %s (%s: %s)", it.ItemID, st, reason),
					Legs: []ledger.Leg{
						{AccountID: bankClearingAcc, Direction: "D", AmountPaise: li.amtPaise},
						{AccountID: li.accID, Direction: "C", AmountPaise: li.amtPaise},
					},
					Now: now,
				})
				if err != nil {
					return err
				}
				failIDs = append(failIDs, it.ItemID)
				failStatuses = append(failStatuses, st)
				failReasons = append(failReasons, reason)
				failJrnIDs = append(failJrnIDs, compJrnID)
			}
		}

		if len(paidIDs) > 0 {
			if _, err := tx.Exec(ctx, `
				UPDATE ledger.payout_batch_items AS p
				SET item_status = 'PAID', item_utr = u.utr, reconciled_at = $1
				FROM unnest($2::text[], $3::text[]) AS u(item_id, utr)
				WHERE p.item_id = u.item_id AND p.tenant_id = $4
			`, nowISO, paidIDs, paidUTRs, claims.TenantID); err != nil {
				return err
			}
		}
		if len(failIDs) > 0 {
			if _, err := tx.Exec(ctx, `
				UPDATE ledger.payout_batch_items AS p
				SET item_status = u.st, failure_reason = u.reason, compensating_journal_id = u.jrn_id, reconciled_at = $1
				FROM unnest($2::text[], $3::text[], $4::text[], $5::text[]) AS u(item_id, st, reason, jrn_id)
				WHERE p.item_id = u.item_id AND p.tenant_id = $6
			`, nowISO, failIDs, failStatuses, failReasons, failJrnIDs, claims.TenantID); err != nil {
				return err
			}
		}

		// Compute updated batch lifecycle_state
		var pendingCount int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM ledger.payout_batch_items WHERE batch_id = $1 AND tenant_id = $2 AND item_status = 'PENDING'`, batchID, claims.TenantID).Scan(&pendingCount); err != nil {
			return err
		}
		nextState := "RECONCILED"
		if pendingCount > 0 {
			nextState = "PARTIALLY_RECONCILED"
		}
		if _, err := tx.Exec(ctx, `
			UPDATE ledger.payout_batches
			SET lifecycle_state = $1, status = $1, reconciled_at = CASE WHEN $1 = 'RECONCILED' THEN $2 ELSE reconciled_at END
			WHERE batch_id = $3 AND tenant_id = $4
		`, nextState, nowISO, batchID, claims.TenantID); err != nil {
			return err
		}
		if err := common.WriteAudit(ctx, tx, claims.TenantID, claims.Sub, claims.Role, "PAYOUT_ITEMS_RECONCILED", "PAYOUT_BATCH", batchID, map[string]any{
			"reconciledCount": len(items), "lifecycleState": nextState,
		}, now); err != nil {
			return err
		}

		return loadBatchInTx(ctx, tx, claims.TenantID, batchID, &out)
		})
	})
	return out, err
}

func loadBatchInTx(ctx context.Context, tx pgx.Tx, tenantID, batchID string, out *PayoutBatchView) error {
	if err := tx.QueryRow(ctx, `
		SELECT batch_id, batch_code, beneficiary_kind, total_amount_paise, item_count, lifecycle_state, status
		FROM ledger.payout_batches WHERE batch_id = $1 AND tenant_id = $2
	`, batchID, tenantID).Scan(&out.BatchID, &out.BatchCode, &out.BeneficiaryKind, &out.TotalAmountPaise, &out.ItemCount, &out.LifecycleState, &out.Status); err != nil {
		return err
	}
	rows, err := tx.Query(ctx, `
		SELECT item_id, beneficiary_type, beneficiary_entity_id, account_id, bank_account_id,
		       amount_paise, item_status, item_utr, failure_reason, compensating_journal_id
		FROM ledger.payout_batch_items WHERE batch_id = $1 AND tenant_id = $2 ORDER BY item_id ASC
	`, batchID, tenantID)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var x PayoutItemView
		if err := rows.Scan(&x.ItemID, &x.BeneficiaryType, &x.BeneficiaryEntityID, &x.AccountID, &x.BankAccountID,
			&x.AmountPaise, &x.ItemStatus, &x.ItemUTR, &x.FailureReason, &x.CompensatingJrnID); err != nil {
			return err
		}
		out.Items = append(out.Items, x)
	}
	return rows.Err()
}
