package payments

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/config"
	"github.com/harbouros/backend/internal/db"
	"github.com/harbouros/backend/internal/modules/common"
	"github.com/harbouros/backend/internal/modules/ledger"
)

type Service struct {
	Pools *db.Pools
	Cfg   config.Config
	Now   func() time.Time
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
	if strings.TrimSpace(in.BuyerID) == "" || in.AmountPaise <= 0 {
		return PaymentIntentView{}, common.ErrBadRequest("INVALID_INPUT", "buyerId and positive amountPaise are required")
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
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM harbour.buyers WHERE buyer_id = $1 AND tenant_id = $2 AND is_active = true)`, in.BuyerID, claims.TenantID).Scan(&exists); err != nil {
			return err
		}
		if !exists {
			return common.ErrNotFound("BUYER_NOT_FOUND", "Active buyer not found")
		}
		intentID := common.NewID("pi")
		provRef := "rzp_" + intentID[3:]
		payURL := fmt.Sprintf("https://pay.harbouros.local/i/%s", intentID)
		upiURI := fmt.Sprintf("upi://pay?pa=harbour.%s@icici&pn=%s&am=%.2f&tr=%s&cu=INR", strings.ToLower(tr.ShortCode), tr.ShortCode, float64(in.AmountPaise)/100.0, provRef)

		if _, err := tx.Exec(ctx, `
			INSERT INTO payments.payment_intents (
				intent_id, tenant_id, buyer_id, provider, provider_reference, channel,
				amount_paise, currency, status, payment_url, upi_intent_uri,
				expires_at, created_by_user_id, created_at, updated_at
			) VALUES ($1,$2,$3,$4,$5,$6,$7,'INR','PENDING',$8,$9,$10,$11,$12,$12)
		`, intentID, claims.TenantID, in.BuyerID, provider, provRef, ch, in.AmountPaise, payURL, upiURI, now.Add(30*time.Minute), claims.Sub, now); err != nil {
			return err
		}
		out = PaymentIntentView{
			IntentID: intentID, TenantID: claims.TenantID, BuyerID: in.BuyerID, Provider: provider,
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

// HandleRazorpayWebhook verifies HMAC-SHA256 signature in constant time, deduplicates replays,
// captures the payment intent, and posts the balanced BUYER_RECEIPT ledger journal atomically.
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

	err := s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		// Resolve intent via platform pool (webhooks arrive outside tenant JWT context)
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

		// Deduplicate webhook event replays idempotently
		var prevEventID string
		err = tx.QueryRow(ctx, `
			SELECT webhook_event_id FROM payments.webhook_events
			WHERE tenant_id = $1 AND provider = 'razorpay' AND provider_event_id = $2
		`, tenantID, payload.EventID).Scan(&prevEventID)
		if err == nil {
			out = WebhookResult{EventID: prevEventID, Status: "PROCESSED", IntentID: intentID, Idempotent: true}
			if existingReceipt != nil {
				out.ReceiptID = *existingReceipt
			}
			if existingJrn != nil {
				out.JournalID = *existingJrn
			}
			return nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}

		// Bind tenant GUC for ledger operations
		if _, err := tx.Exec(ctx, `SELECT set_config('app.tenant_id', $1, true)`, tenantID); err != nil {
			return err
		}

		whID := common.NewID("whe")
		if status == "CAPTURED" {
			_, _ = tx.Exec(ctx, `
				INSERT INTO payments.webhook_events (webhook_event_id, tenant_id, provider, provider_event_id, event_type, intent_id, payload_hash, processing_status, processed_at)
				VALUES ($1,$2,'razorpay',$3,$4,$5,$6,'IGNORED',$7)
			`, whID, tenantID, payload.EventID, payload.Event, intentID, payloadHash, now)
			out = WebhookResult{EventID: whID, Status: "IGNORED", IntentID: intentID, Idempotent: true}
			return nil
		}

		creditAmt := intentAmt
		if payload.AmountPaise > 0 {
			creditAmt = payload.AmountPaise
		}
		receiptID, journalID, err := recordBuyerReceiptInTx(ctx, tx, tenantID, buyerID, creditAmt, payload.ProviderUTR, "wh:"+payload.EventID, "system-webhook", now)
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
			INSERT INTO payments.webhook_events (webhook_event_id, tenant_id, provider, provider_event_id, event_type, intent_id, payload_hash, processing_status, processed_at)
			VALUES ($1,$2,'razorpay',$3,$4,$5,$6,'PROCESSED',$7)
		`, whID, tenantID, payload.EventID, payload.Event, intentID, payloadHash, now); err != nil {
			return err
		}
		out = WebhookResult{EventID: whID, Status: "PROCESSED", IntentID: intentID, ReceiptID: receiptID, JournalID: journalID}
		return nil
	})
	return out, err
}

// HandleBankNodalWebhook validates the nodal bank HMAC signature in constant time and records settlement receipts.
func (s *Service) HandleBankNodalWebhook(ctx context.Context, rawBody []byte, signatureHeader string) (WebhookResult, error) {
	if !auth.VerifyHMACSHA256Hex(rawBody, s.Cfg.BankNodalWebhookSecret, signatureHeader) {
		return WebhookResult{}, common.ErrUnauthorized("INVALID_WEBHOOK_SIGNATURE", "Invalid bank nodal webhook signature")
	}
	var payload struct {
		EventID     string `json:"eventId"`
		TenantID    string `json:"tenantId"`
		BuyerID     string `json:"buyerId"`
		AmountPaise int64  `json:"amountPaise"`
		BankUTR     string `json:"bankUtr"`
	}
	if err := json.Unmarshal(rawBody, &payload); err != nil {
		return WebhookResult{}, common.ErrBadRequest("INVALID_JSON", "Malformed nodal webhook JSON")
	}
	if payload.EventID == "" || payload.TenantID == "" || payload.BuyerID == "" || payload.AmountPaise <= 0 {
		return WebhookResult{}, common.ErrBadRequest("INVALID_WEBHOOK", "eventId, tenantId, buyerId and positive amountPaise required")
	}
	now := s.now().UTC()
	payloadHash := common.SHA256Hex(string(rawBody))
	var out WebhookResult

	err := s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		var prevID string
		err := tx.QueryRow(ctx, `
			SELECT webhook_event_id FROM payments.webhook_events
			WHERE tenant_id = $1 AND provider = 'bank_nodal' AND provider_event_id = $2
		`, payload.TenantID, payload.EventID).Scan(&prevID)
		if err == nil {
			out = WebhookResult{EventID: prevID, Status: "PROCESSED", Idempotent: true}
			return nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if _, err := tx.Exec(ctx, `SELECT set_config('app.tenant_id', $1, true)`, payload.TenantID); err != nil {
			return err
		}
		receiptID, journalID, err := recordBuyerReceiptInTx(ctx, tx, payload.TenantID, payload.BuyerID, payload.AmountPaise, payload.BankUTR, "nodal:"+payload.EventID, "system-nodal", now)
		if err != nil {
			return err
		}
		whID := common.NewID("whe")
		if _, err := tx.Exec(ctx, `
			INSERT INTO payments.webhook_events (webhook_event_id, tenant_id, provider, provider_event_id, event_type, payload_hash, processing_status, processed_at)
			VALUES ($1,$2,'bank_nodal',$3,'nodal.credit',$4,'PROCESSED',$5)
		`, whID, payload.TenantID, payload.EventID, payloadHash, now); err != nil {
			return err
		}
		out = WebhookResult{EventID: whID, Status: "PROCESSED", ReceiptID: receiptID, JournalID: journalID}
		return nil
	})
	return out, err
}

func recordBuyerReceiptInTx(ctx context.Context, tx pgx.Tx, tenantID, buyerID string, amountPaise int64, payRef, idempKey, actorID string, now time.Time) (string, string, error) {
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
	if _, err := tx.Exec(ctx, `
		INSERT INTO ledger.buyer_receipts (receipt_id, tenant_id, buyer_id, amount_paise, payment_reference, idempotency_key, journal_id, recorded_by_user_id, created_at)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
	`, receiptID, tenantID, buyerID, amountPaise, payRef, idempKey, journalID, actorID, now); err != nil {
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
