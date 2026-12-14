package payments_test

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/harbouros/backend/internal/modules/payments"
	"github.com/harbouros/backend/internal/testkit"
)

func signHex(raw []byte, secret string) string {
	m := hmac.New(sha256.New, []byte(secret))
	m.Write(raw)
	return hex.EncodeToString(m.Sum(nil))
}

func TestPaymentsIntentWebhooksConcurrentReplayAndExpiry(t *testing.T) {
	env := testkit.NewEnv(t)
	h := env.SeedStandardHarbour("pay-harbour", "PMH")
	ctx := context.Background()

	t.Run("rejects invalid webhook HMAC signature", func(t *testing.T) {
		raw := []byte(`{"event":"payment.captured"}`)
		_, err := env.Payments.HandleRazorpayWebhook(ctx, raw, "bad-sig")
		testkit.AssertAppErr(t, err, http.StatusUnauthorized, "")
		_, err = env.Payments.HandleBankNodalWebhook(ctx, raw, "bad-sig")
		testkit.AssertAppErr(t, err, http.StatusUnauthorized, "")
	})

	t.Run("5-goroutine concurrent Razorpay webhook replay credits buyer escrow exactly once", func(t *testing.T) {
		pi, err := env.Payments.CreatePaymentIntent(ctx, h.Accountant1, payments.CreateIntentInput{
			BuyerID: h.BuyerKL.BuyerID, Channel: "UPI_QR", AmountPaise: 2500000,
		})
		if err != nil || pi.Status != "PENDING" {
			t.Fatalf("CreatePaymentIntent failed: err=%v pi=%+v", err, pi)
		}

		payload, _ := json.Marshal(map[string]any{
			"eventId":           "evt_race_001",
			"event":             "payment.captured",
			"providerReference": pi.ProviderReference,
			"providerPaymentId": "pay_race_001",
			"providerUtr":       "UTR-RACE-001",
			"amountPaise":       2500000,
		})
		sig := signHex(payload, env.Cfg.PaymentsWebhookSecret)

		var processedCount atomic.Int32
		var duplicateCount atomic.Int32
		var wg sync.WaitGroup
		for i := 0; i < 5; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				res, err := env.Payments.HandleRazorpayWebhook(ctx, payload, sig)
				if err == nil {
					if res.Idempotent {
						duplicateCount.Add(1)
					} else if res.Status == "CAPTURED" || res.Status == "PROCESSED" {
						processedCount.Add(1)
					}
				}
			}()
		}
		wg.Wait()
		if processedCount.Load() != 1 {
			t.Fatalf("expected exactly 1 processed capture across 5 concurrent webhook deliveries, got processed=%d dup=%d", processedCount.Load(), duplicateCount.Load())
		}
		env.AssertLedgerInvariants(h.Tenant.TenantID)
	})

	t.Run("Bank Nodal webhook credits escrow and worker expires stale intents", func(t *testing.T) {
		// Bank Nodal webhook
		nodalPayload, _ := json.Marshal(map[string]any{
			"eventId":      "nodal-evt-01",
			"tenantId":     h.Tenant.TenantID,
			"buyerId":      h.BuyerTN.BuyerID,
			"amountPaise":  1200000,
			"utrReference": "FDRLNODAL001",
		})
		nodalSig := signHex(nodalPayload, env.Cfg.BankNodalWebhookSecret)
		res, err := env.Payments.HandleBankNodalWebhook(ctx, nodalPayload, nodalSig)
		if err != nil || res.Status != "PROCESSED" || res.JournalID == "" {
			t.Fatalf("HandleBankNodalWebhook failed: err=%v res=%+v", err, res)
		}

		// Create pending intent, advance clock 48h, and verify worker ReconcileExpiredIntents expires it
		exp, err := env.Payments.CreatePaymentIntent(ctx, h.Accountant1, payments.CreateIntentInput{
			BuyerID: h.BuyerKL.BuyerID, Channel: "PAYMENT_LINK", AmountPaise: 50000,
		})
		if err != nil || exp.Status != "PENDING" {
			t.Fatalf("CreatePaymentIntent for expiry failed: err=%v", err)
		}
		env.Clock.Advance(48 * time.Hour)
		n, err := env.Payments.ReconcileExpiredIntents(ctx)
		if err != nil || n != 1 {
			t.Fatalf("expected 1 expired intent, got err=%v n=%d", err, n)
		}
		env.AssertLedgerInvariants(h.Tenant.TenantID)
	})
}
