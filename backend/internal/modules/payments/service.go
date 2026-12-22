package payments

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/config"
	"github.com/harbouros/backend/internal/db"
	"github.com/harbouros/backend/internal/modules/common"
	"github.com/harbouros/backend/internal/modules/ledger"
	"github.com/harbouros/backend/internal/rbac"
)

const bankNodalMaxClockSkew = 5 * time.Minute

type Service struct {
	Pools            *db.Pools
	Cfg              config.Config
	Now              func() time.Time
	OnAmountMismatch func()
}

func NewService(pools *db.Pools, cfg config.Config) *Service {
	return &Service{Pools: pools, Cfg: cfg, Now: time.Now}
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

// formatPaiseUPI formats integer paise as exact decimal INR (e.g. 12345 -> "123.45") with zero float64.
func formatPaiseUPI(paise int64) string {
	return fmt.Sprintf("%d.%02d", paise/100, paise%100)
}

func (s *Service) isProdLike() bool {
	env := strings.ToLower(strings.TrimSpace(s.Cfg.AppEnv))
	return env == "production" || env == "staging"
}

type PaymentIntentView struct {
	IntentID          string `json:"intentId"`
	TenantID          string `json:"tenantId"`
	BuyerID           string `json:"buyerId"`
	Provider          string `json:"provider"`
	ProviderReference string `json:"providerReference"`
	Channel           string `json:"channel"`
	AmountPaise       int64  `json:"amountPaise"`
	Currency          string `json:"currency"`
	Status            string `json:"status"`
	PaymentURL        string `json:"paymentUrl,omitempty"`
	UPIIntentURI      string `json:"upiIntentUri,omitempty"`
	ReceiptID         string `json:"receiptId,omitempty"`
	JournalID         string `json:"journalId,omitempty"`
}

type CreateIntentInput struct {
	BuyerID     string `json:"buyerId"`
	Channel     string `json:"channel"` // UPI_QR | PAYMENT_LINK | VIRTUAL_ACCOUNT
	AmountPaise int64  `json:"amountPaise"`
}

func (s *Service) CreatePaymentIntent(ctx context.Context, claims auth.SessionClaims, in CreateIntentInput) (PaymentIntentView, error) {
	buyerID := strings.TrimSpace(in.BuyerID)
	if buyerID == "" || in.AmountPaise <= 0 {
		return PaymentIntentView{}, common.ErrBadRequest("INVALID_INPUT", "buyerId and positive amountPaise are required")
	}
	if !rbac.RequireEntityRef(rbac.Role(claims.Role), claims.EntityRefID, buyerID) {
		return PaymentIntentView{}, common.ErrForbidden("FORBIDDEN_ENTITY", "Entity-bound role cannot create payment intent for another buyer")
	}
	ch := strings.ToUpper(strings.TrimSpace(in.Channel))
	if ch == "" {
		ch = "UPI_QR"
	}
	switch ch {
	case "UPI_QR", "PAYMENT_LINK", "VIRTUAL_ACCOUNT":
	default:
		return PaymentIntentView{}, common.ErrBadRequest("INVALID_CHANNEL", "channel must be UPI_QR, PAYMENT_LINK, or VIRTUAL_ACCOUNT")
	}
	provider := s.Cfg.PaymentsProvider
	if provider == "" {
		provider = "local_test"
	}
	now := s.now().UTC()
	var out PaymentIntentView

	err := s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}
		var exists bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM harbour.buyers WHERE buyer_id = $1 AND tenant_id = $2 AND is_active = true)`, buyerID, claims.TenantID).Scan(&exists); err != nil {
			return err
		}
		if !exists {
			return common.ErrNotFound("BUYER_NOT_FOUND", "Active buyer not found")
		}
		intentID := common.NewID("pi")
		provRef := "rzp_" + intentID[3:]
		payURL := fmt.Sprintf("https://pay.harbouros.local/i/%s", intentID)
		upiURI := fmt.Sprintf("upi://pay?pa=harbour.%s@icici&pn=%s&am=%s&tr=%s&cu=INR", strings.ToLower(tr.ShortCode), tr.ShortCode, formatPaiseUPI(in.AmountPaise), provRef)

		if _, err := tx.Exec(ctx, `
			INSERT INTO payments.payment_intents (
				intent_id, tenant_id, buyer_id, provider, provider_reference, channel,
				amount_paise, currency, status, payment_url, upi_intent_uri,
				expires_at, created_by_user_id, created_at, updated_at
			) VALUES ($1,$2,$3,$4,$5,$6,$7,'INR','PENDING',$8,$9,$10,$11,$12,$12)
		`, intentID, claims.TenantID, buyerID, provider, provRef, ch, in.AmountPaise, payURL, upiURI, now.Add(30*time.Minute), claims.Sub, now); err != nil {
			return err
		}
		out = PaymentIntentView{
			IntentID: intentID, TenantID: claims.TenantID, BuyerID: buyerID, Provider: provider,
			ProviderReference: provRef, Channel: ch, AmountPaise: in.AmountPaise, Currency: "INR",
			Status: "PENDING", PaymentURL: payURL, UPIIntentURI: upiURI,
		}
		return nil
	})
	return out, err
}

type WebhookResult struct {
	EventID    string `json:"webhookEventId"`
	Status     string `json:"status"`
	IntentID   string `json:"intentId,omitempty"`
	ReceiptID  string `json:"receiptId,omitempty"`
	JournalID  string `json:"journalId,omitempty"`
	Idempotent bool   `json:"idempotent"`
}

// HandleRazorpayWebhook verifies HMAC-SHA256 signature in constant time, deduplicates replays
// via ON CONFLICT DO NOTHING (no expiry), quarantines amount mismatches without crediting or
// overwriting the intent amount, and posts the balanced BUYER_RECEIPT journal atomically.
func (s *Service) HandleRazorpayWebhook(ctx context.Context, rawBody []byte, signatureHeader string) (WebhookResult, error) {
	if !auth.VerifyHMACSHA256Hex(rawBody, s.Cfg.PaymentsWebhookSecret, signatureHeader) {
		return WebhookResult{}, common.ErrUnauthorized("INVALID_WEBHOOK_SIGNATURE", "Invalid Razorpay webhook signature")
	}
	var payload struct {
		EventID           string `json:"eventId"`
		Event             string `json:"event"`
		ProviderReference string `json:"providerReference"`
		ProviderPaymentID string `json:"providerPaymentId"`
		ProviderUTR       string `json:"providerUtr"`
		AmountPaise       int64  `json:"amountPaise"`
	}
	if err := json.Unmarshal(rawBody, &payload); err != nil {
		return WebhookResult{}, common.ErrBadRequest("INVALID_JSON", "Malformed webhook payload")
	}
	if strings.TrimSpace(payload.EventID) == "" || strings.TrimSpace(payload.ProviderReference) == "" {
		return WebhookResult{}, common.ErrBadRequest("INVALID_WEBHOOK", "eventId and providerReference are required")
	}
	now := s.now().UTC()
	payloadHash := common.SHA256Hex(string(rawBody))
	var out WebhookResult
	amountMismatched := false

	err := db.RetryTx(ctx, db.DefaultRetryMaxAttempts, func() error {
		amountMismatched = false
		return s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		var intentID, tenantID, buyerID, status string
		var intentAmt int64
		var existingReceipt, existingJrn *string
		err := tx.QueryRow(ctx, `
			SELECT intent_id, tenant_id, buyer_id, amount_paise, status, receipt_id, journal_id
			FROM payments.payment_intents
			WHERE provider_reference = $1
			FOR UPDATE
		`, payload.ProviderReference).Scan(&intentID, &tenantID, &buyerID, &intentAmt, &status, &existingReceipt, &existingJrn)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return common.ErrNotFound("INTENT_NOT_FOUND", "Payment intent not found")
			}
			return err
		}

		// Reserve webhook event ID atomically with ON CONFLICT DO NOTHING (prevents concurrent double-credit).
		whID := common.NewID("whe")
		tag, err := tx.Exec(ctx, `
			INSERT INTO payments.webhook_events (
				webhook_event_id, tenant_id, provider, provider_event_id, event_type,
				intent_id, payload_hash, processing_status, raw_payload, processed_at
			) VALUES ($1,$2,'razorpay',$3,$4,$5,$6,'IGNORED',$7::jsonb,$8)
			ON CONFLICT (tenant_id, provider, provider_event_id) DO NOTHING
		`, whID, tenantID, payload.EventID, payload.Event, intentID, payloadHash, string(rawBody), now)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			var prevEventID, prevStatus string
			if err := tx.QueryRow(ctx, `
				SELECT webhook_event_id, processing_status FROM payments.webhook_events
				WHERE tenant_id = $1 AND provider = 'razorpay' AND provider_event_id = $2
			`, tenantID, payload.EventID).Scan(&prevEventID, &prevStatus); err != nil {
				return err
			}
			out = WebhookResult{EventID: prevEventID, Status: prevStatus, IntentID: intentID, Idempotent: true}
			if existingReceipt != nil {
				out.ReceiptID = *existingReceipt
			}
			if existingJrn != nil {
				out.JournalID = *existingJrn
			}
			return nil
		}

		// Bind tenant GUC for ledger operations.
		if _, err := tx.Exec(ctx, `SELECT set_config('app.tenant_id', $1, true)`, tenantID); err != nil {
			return err
		}

		if status == "CAPTURED" {
			out = WebhookResult{EventID: whID, Status: "IGNORED", IntentID: intentID, Idempotent: true}
			if existingReceipt != nil {
				out.ReceiptID = *existingReceipt
			}
			if existingJrn != nil {
				out.JournalID = *existingJrn
			}
			return nil
		}

		// Never credit or overwrite intent amount on mismatch: quarantine for manual audited reprocessing.
		if payload.AmountPaise > 0 && payload.AmountPaise != intentAmt {
			reason := fmt.Sprintf("expected %d paise, received %d paise", intentAmt, payload.AmountPaise)
			if _, err := tx.Exec(ctx, `
				UPDATE payments.webhook_events
				SET processing_status = 'FAILED_AMOUNT_MISMATCH',
				    quarantine_reason = $1,
				    expected_amount_paise = $2,
				    received_amount_paise = $3,
				    processed_at = $4
				WHERE webhook_event_id = $5
			`, reason, intentAmt, payload.AmountPaise, now, whID); err != nil {
				return err
			}
			amountMismatched = true
			out = WebhookResult{EventID: whID, Status: "FAILED_AMOUNT_MISMATCH", IntentID: intentID}
			slog.Error("razorpay webhook quarantined: amount mismatch",
				"webhookEventId", whID,
				"tenantId", tenantID,
				"intentId", intentID,
				"expectedPaise", intentAmt,
				"receivedPaise", payload.AmountPaise,
				"payloadHash", payloadHash,
			)
			return nil
		}

		receiptID, journalID, err := recordBuyerReceiptInTx(ctx, tx, tenantID, buyerID, intentAmt, payload.ProviderUTR, payload.ProviderUTR, "wh:"+payload.EventID, "system-webhook", now)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			UPDATE payments.payment_intents
			SET status = 'CAPTURED', provider_payment_id = $1, provider_utr = $2,
			    receipt_id = $3, journal_id = $4, captured_at = $5, updated_at = $5
			WHERE intent_id = $6
		`, payload.ProviderPaymentID, payload.ProviderUTR, receiptID, journalID, now, intentID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			UPDATE payments.webhook_events
			SET processing_status = 'PROCESSED', processed_at = $1
			WHERE webhook_event_id = $2
		`, now, whID); err != nil {
			return err
		}
		out = WebhookResult{EventID: whID, Status: "PROCESSED", IntentID: intentID, ReceiptID: receiptID, JournalID: journalID}
		return nil
		})
	})
	if err == nil && amountMismatched && s.OnAmountMismatch != nil {
		s.OnAmountMismatch()
	}
	return out, err
}

func parseWebhookTimestamp(raw string) (time.Time, bool) {
	v := strings.TrimSpace(raw)
	if v == "" {
		return time.Time{}, false
	}
	if ts, err := time.Parse(time.RFC3339Nano, v); err == nil {
		return ts.UTC(), true
	}
	if epoch, err := strconv.ParseInt(v, 10, 64); err == nil {
		if epoch > 1e12 {
			return time.UnixMilli(epoch).UTC(), true
		}
		return time.Unix(epoch, 0).UTC(), true
	}
	return time.Time{}, false
}

// HandleBankNodalWebhook validates the nodal bank HMAC signature in constant time, enforces
// ±5 min timestamp replay window when a timestamp header/field is present (mandatory in prod/staging),
// deduplicates via ON CONFLICT DO NOTHING, and records settlement receipts.
func (s *Service) HandleBankNodalWebhook(ctx context.Context, rawBody []byte, signatureHeader string, timestampHeader ...string) (WebhookResult, error) {
	if !auth.VerifyHMACSHA256Hex(rawBody, s.Cfg.BankNodalWebhookSecret, signatureHeader) {
		return WebhookResult{}, common.ErrUnauthorized("INVALID_WEBHOOK_SIGNATURE", "Invalid bank nodal webhook signature")
	}
	var payload struct {
		EventID     string `json:"eventId"`
		TenantID    string `json:"tenantId"`
		BuyerID     string `json:"buyerId"`
		AmountPaise int64  `json:"amountPaise"`
		BankUTR     string `json:"bankUtr"`
		Timestamp   string `json:"timestamp"`
	}
	if err := json.Unmarshal(rawBody, &payload); err != nil {
		return WebhookResult{}, common.ErrBadRequest("INVALID_JSON", "Malformed nodal webhook JSON")
	}
	if payload.EventID == "" || payload.TenantID == "" || payload.BuyerID == "" || payload.AmountPaise <= 0 {
		return WebhookResult{}, common.ErrBadRequest("INVALID_WEBHOOK", "eventId, tenantId, buyerId and positive amountPaise required")
	}

	now := s.now().UTC()
	tsRaw := ""
	if len(timestampHeader) > 0 && strings.TrimSpace(timestampHeader[0]) != "" {
		tsRaw = timestampHeader[0]
	} else if strings.TrimSpace(payload.Timestamp) != "" {
		tsRaw = payload.Timestamp
	}
	if tsRaw != "" {
		ts, ok := parseWebhookTimestamp(tsRaw)
		if !ok {
			return WebhookResult{}, common.ErrBadRequest("INVALID_WEBHOOK_TIMESTAMP", "Invalid bank nodal webhook timestamp")
		}
		diff := now.Sub(ts)
		if diff < 0 {
			diff = -diff
		}
		if diff > bankNodalMaxClockSkew {
			return WebhookResult{}, common.ErrUnauthorized("WEBHOOK_TIMESTAMP_EXPIRED", "Bank nodal webhook timestamp outside ±5 minute replay window")
		}
	} else if s.isProdLike() {
		return WebhookResult{}, common.ErrUnauthorized("WEBHOOK_TIMESTAMP_REQUIRED", "Bank nodal webhook timestamp header is required in production/staging")
	}

	payloadHash := common.SHA256Hex(string(rawBody))
	var out WebhookResult

	err := db.RetryTx(ctx, db.DefaultRetryMaxAttempts, func() error {
		return s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		whID := common.NewID("whe")
		tag, err := tx.Exec(ctx, `
			INSERT INTO payments.webhook_events (
				webhook_event_id, tenant_id, provider, provider_event_id, event_type,
				payload_hash, processing_status, raw_payload, processed_at
			) VALUES ($1,$2,'bank_nodal',$3,'nodal.credit',$4,'PROCESSED',$5::jsonb,$6)
			ON CONFLICT (tenant_id, provider, provider_event_id) DO NOTHING
		`, whID, payload.TenantID, payload.EventID, payloadHash, string(rawBody), now)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			var prevID string
			if err := tx.QueryRow(ctx, `
				SELECT webhook_event_id FROM payments.webhook_events
				WHERE tenant_id = $1 AND provider = 'bank_nodal' AND provider_event_id = $2
			`, payload.TenantID, payload.EventID).Scan(&prevID); err != nil {
				return err
			}
			out = WebhookResult{EventID: prevID, Status: "PROCESSED", Idempotent: true}
			return nil
		}
		if _, err := tx.Exec(ctx, `SELECT set_config('app.tenant_id', $1, true)`, payload.TenantID); err != nil {
			return err
		}
		receiptID, journalID, err := recordBuyerReceiptInTx(ctx, tx, payload.TenantID, payload.BuyerID, payload.AmountPaise, payload.BankUTR, payload.BankUTR, "nodal:"+payload.EventID, "system-nodal", now)
		if err != nil {
			var pgErr *pgconn.PgError
			if errors.As(err, &pgErr) && pgErr.Code == "23505" {
				return common.ErrConflict("DUPLICATE_BANK_UTR", "A receipt with this bank UTR already exists for this tenant")
			}
			return err
		}
		out = WebhookResult{EventID: whID, Status: "PROCESSED", ReceiptID: receiptID, JournalID: journalID}
		return nil
		})
	})
	return out, err
}

type ManualReceiptResult struct {
	ReceiptID   string `json:"receiptId"`
	JournalID   string `json:"journalId"`
	BuyerID     string `json:"buyerId"`
	AmountPaise int64  `json:"amountPaise"`
	BankUTR     string `json:"bankUtr"`
	RecordedBy  string `json:"recordedBy"`
	Replay      bool   `json:"idempotent,omitempty"`
}

// RecordManualBuyerReceipt posts an authenticated operator receipt directly in a tenant-scoped
// transaction (no webhook detour, no self-signing), enforcing Idempotency-Key and UNIQUE (tenant_id, bank_utr).
func (s *Service) RecordManualBuyerReceipt(ctx context.Context, claims auth.SessionClaims, buyerID string, amountPaise int64, bankUTR, idempKey string) (ManualReceiptResult, error) {
	buyerID = strings.TrimSpace(buyerID)
	utr := strings.TrimSpace(bankUTR)
	if buyerID == "" || amountPaise <= 0 {
		return ManualReceiptResult{}, common.ErrBadRequest("INVALID_INPUT", "buyerId and positive amountPaise are required")
	}
	if _, err := common.RequireIdempotencyKey(idempKey); err != nil {
		return ManualReceiptResult{}, err
	}
	now := s.now().UTC()
	reqHash := common.SHA256Hex(fmt.Sprintf("%s|%d|%s", buyerID, amountPaise, utr))
	var out ManualReceiptResult

	err := db.RetryTx(ctx, db.DefaultRetryMaxAttempts, func() error {
		return s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}
		idOut, err := common.BeginIdempotent(ctx, tx, claims.TenantID, "buyer_receipt", idempKey, reqHash, now)
		if err != nil {
			return err
		}
		if idOut.Replay {
			if err := json.Unmarshal(idOut.ResponseBody, &out); err != nil {
				return err
			}
			out.Replay = true
			return nil
		}

		receiptID, journalID, err := recordBuyerReceiptInTx(ctx, tx, claims.TenantID, buyerID, amountPaise, utr, utr, idempKey, claims.Sub, now)
		if err != nil {
			var pgErr *pgconn.PgError
			if errors.As(err, &pgErr) && pgErr.Code == "23505" {
				return common.ErrConflict("DUPLICATE_BANK_UTR", "A buyer receipt with this bank UTR already exists for this tenant")
			}
			return err
		}
		if err := common.WriteAudit(ctx, tx, claims.TenantID, claims.Sub, claims.Role, "BUYER_RECEIPT_RECORDED", "BUYER_RECEIPT", receiptID, map[string]any{
			"buyerId": buyerID, "amountPaise": amountPaise, "bankUtr": utr, "journalId": journalID,
		}, now); err != nil {
			return err
		}
		out = ManualReceiptResult{
			ReceiptID: receiptID, JournalID: journalID, BuyerID: buyerID,
			AmountPaise: amountPaise, BankUTR: utr, RecordedBy: claims.Sub,
		}
		return common.CompleteIdempotent(ctx, tx, claims.TenantID, "buyer_receipt", idempKey, 200, out)
		})
	})
	return out, err
}

// ReprocessQuarantinedWebhook marks a FAILED_AMOUNT_MISMATCH webhook as manually REPROCESSED with audit trail.
func (s *Service) ReprocessQuarantinedWebhook(ctx context.Context, claims auth.SessionClaims, webhookEventID, note string) (WebhookResult, error) {
	evID := strings.TrimSpace(webhookEventID)
	note = strings.TrimSpace(note)
	if evID == "" || len(note) < 5 {
		return WebhookResult{}, common.ErrBadRequest("INVALID_INPUT", "webhookEventId and a resolution note (>= 5 chars) are required")
	}
	now := s.now().UTC()
	var out WebhookResult
	err := s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		var tenantID, status string
		var intentID *string
		if err := tx.QueryRow(ctx, `
			SELECT tenant_id, processing_status, intent_id
			FROM payments.webhook_events
			WHERE webhook_event_id = $1
			FOR UPDATE
		`, evID).Scan(&tenantID, &status, &intentID); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return common.ErrNotFound("WEBHOOK_EVENT_NOT_FOUND", "Webhook event not found")
			}
			return err
		}
		if claims.Role != string(rbac.RoleSuperAdmin) && tenantID != claims.TenantID {
			return common.ErrForbidden("CROSS_TENANT_FORBIDDEN", "Cannot reprocess webhook event from another tenant")
		}
		if status != "FAILED_AMOUNT_MISMATCH" {
			return common.ErrConflict("INVALID_WEBHOOK_STATE", "Only FAILED_AMOUNT_MISMATCH webhooks can be reprocessed")
		}
		if _, err := tx.Exec(ctx, `SELECT set_config('app.tenant_id', $1, true)`, tenantID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			UPDATE payments.webhook_events
			SET processing_status = 'REPROCESSED', reprocessed_by_user_id = $1, reprocessed_at = $2
			WHERE webhook_event_id = $3
		`, claims.Sub, now, evID); err != nil {
			return err
		}
		if err := common.WriteAudit(ctx, tx, tenantID, claims.Sub, claims.Role, "WEBHOOK_QUARANTINE_REPROCESSED", "WEBHOOK_EVENT", evID, map[string]any{
			"note": note, "previousStatus": status,
		}, now); err != nil {
			return err
		}
		out = WebhookResult{EventID: evID, Status: "REPROCESSED"}
		if intentID != nil {
			out.IntentID = *intentID
		}
		return nil
	})
	return out, err
}

func recordBuyerReceiptInTx(ctx context.Context, tx pgx.Tx, tenantID, buyerID string, amountPaise int64, payRef, bankUTR, idempKey, actorID string, now time.Time) (string, string, error) {
	var recAcc string
	var unsettled int64
	if err := tx.QueryRow(ctx, `
		SELECT receivable_account_id, unsettled_payables_paise
		FROM harbour.buyers WHERE buyer_id = $1 AND tenant_id = $2 FOR UPDATE
	`, buyerID, tenantID).Scan(&recAcc, &unsettled); err != nil {
		return "", "", common.ErrNotFound("BUYER_NOT_FOUND", "Buyer not found")
	}
	var bankAcc string
	if err := tx.QueryRow(ctx, `SELECT account_id FROM ledger.accounts WHERE tenant_id = $1 AND kind = 'BANK_CLEARING' LIMIT 1`, tenantID).Scan(&bankAcc); err != nil {
		bankAcc = common.NewID("acc-bank")
		if _, err := tx.Exec(ctx, `INSERT INTO ledger.accounts (account_id, tenant_id, kind, code, name_en, owner_entity_id, balance_paise) VALUES ($1,$2,'BANK_CLEARING','BANK-CLEARING','Nodal Bank Clearing',$2,0)`, bankAcc, tenantID); err != nil {
			return "", "", err
		}
	}
	receiptID := common.NewID("rcp")
	journalID, err := ledger.PostBalancedJournalInTx(ctx, tx, ledger.PostJournalInput{
		TenantID:      tenantID,
		ReferenceType: "BUYER_RECEIPT",
		ReferenceID:   receiptID,
		Description:   fmt.Sprintf("Buyer payment receipt %s (ref %s)", receiptID, payRef),
		Legs: []ledger.Leg{
			{AccountID: bankAcc, Direction: "D", AmountPaise: amountPaise},
			{AccountID: recAcc, Direction: "C", AmountPaise: amountPaise},
		},
		Now: now,
	})
	if err != nil {
		return "", "", err
	}
	if strings.TrimSpace(payRef) == "" {
		payRef = receiptID
	}
	var utrPtr *string
	if trimmedUTR := strings.TrimSpace(bankUTR); trimmedUTR != "" {
		utrPtr = &trimmedUTR
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO ledger.buyer_receipts (receipt_id, tenant_id, buyer_id, amount_paise, payment_reference, bank_utr, idempotency_key, journal_id, recorded_by_user_id, created_at)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
	`, receiptID, tenantID, buyerID, amountPaise, payRef, utrPtr, idempKey, journalID, actorID, now); err != nil {
		return "", "", err
	}

	// Reduce unsettled payables; credit any surplus to buyer escrow
	appliedToDue := amountPaise
	surplus := int64(0)
	if appliedToDue > unsettled {
		surplus = appliedToDue - unsettled
		appliedToDue = unsettled
	}
	if _, err := tx.Exec(ctx, `
		UPDATE harbour.buyers
		SET unsettled_payables_paise = unsettled_payables_paise - $1,
		    escrow_balance_paise = escrow_balance_paise + $2
		WHERE buyer_id = $3 AND tenant_id = $4
	`, appliedToDue, surplus, buyerID, tenantID); err != nil {
		return "", "", err
	}
	return receiptID, journalID, nil
}

// ReconcileExpiredIntents marks timed-out PENDING payment intents as EXPIRED (called by harbouros-worker).
func (s *Service) ReconcileExpiredIntents(ctx context.Context) (int64, error) {
	now := s.now().UTC()
	var count int64
	err := s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `
			UPDATE payments.payment_intents
			SET status = 'EXPIRED', failure_reason = 'Intent expired without capture', updated_at = $1
			WHERE status = 'PENDING' AND expires_at IS NOT NULL AND expires_at < $1
		`, now)
		if err != nil {
			return err
		}
		count = tag.RowsAffected()
		return nil
	})
	return count, err
}
