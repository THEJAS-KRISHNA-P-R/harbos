package httpserver_test

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/modules/notifications"
	"github.com/harbouros/backend/internal/modules/tenancy"
	"github.com/harbouros/backend/internal/testdb"
)

type spyNotifProvider struct {
	mu   sync.Mutex
	sent []notifications.DispatchRequest
}

func (s *spyNotifProvider) Send(_ context.Context, req notifications.DispatchRequest) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sent = append(s.sent, req)
	return "spy-msg-001", nil
}

func signWebhookHex(raw []byte, secret string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(raw)
	return hex.EncodeToString(mac.Sum(nil))
}

func doRaw(t *testing.T, handler http.Handler, method, path, token string, body []byte, extraHeaders map[string]string) (int, []byte, http.Header) {
	t.Helper()
	req := httptest.NewRequest(method, path, bytes.NewReader(body))
	if len(body) > 0 {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	for k, v := range extraHeaders {
		req.Header.Set(k, v)
	}
	rr := httptest.NewRecorder()
	handler.ServeHTTP(rr, req)
	return rr.Code, rr.Body.Bytes(), rr.Header()
}

func doJSONWithHeaders(t *testing.T, handler http.Handler, method, path, token string, body any, extraHeaders map[string]string) (int, map[string]any) {
	t.Helper()
	var raw []byte
	if body != nil {
		var err error
		raw, err = json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal %s %s: %v", method, path, err)
		}
	}
	code, respBytes, _ := doRaw(t, handler, method, path, token, raw, extraHeaders)
	var out map[string]any
	if len(respBytes) > 0 {
		_ = json.Unmarshal(respBytes, &out)
	}
	return code, out
}

func TestPhaseG3_Payouts_Webhooks_BonusEscrow_DLT_GST_SaaS_And_Reports(t *testing.T) {
	h := testdb.New(t)
	srv, clockPtr, clockMu := newTestServer(t, h)
	spyProv := &spyNotifProvider{}
	srv.Notifications.Provider = spyProv
	handler := srv.Handler()
	ctx := context.Background()

	// 1. Bootstrap SUPER_ADMIN + Kochi Harbour + operators
	_, err := srv.Tenancy.BootstrapSuperAdmin(ctx, tenancy.BootstrapAdminInput{PhoneE164: "+919800000001", FullName: "Super Admin"})
	if err != nil {
		t.Fatalf("bootstrap: %v", err)
	}
	superTok, _ := loginViaOTP(t, handler, "+919800000001")

	code, tenResp := doJSON(t, handler, http.MethodPost, "/api/v1/tenants", superTok, map[string]any{
		"shortCode": "VIZ", "slug": "vizhinjam", "nameEn": "Vizhinjam Harbour", "timezone": "Asia/Kolkata",
		"gstin": "32AABCS9901K1ZB", "stateCode": "32", "monthlyFeePaise": 2500000,
	})
	if code != http.StatusCreated {
		t.Fatalf("create tenant: %d %v", code, tenResp)
	}
	tenantID := tenResp["tenantId"].(string)
	floorAID := tenResp["defaultFloorId"].(string)

	// Switch tenant's active commission policy to HYBRID (with legal signoff!) so Buyer Fee + GST Tax Invoice is tested alongside Bill of Supply
	err = h.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			UPDATE core.commission_policies
			SET commercial_mode = 'HYBRID', buyer_fee_bps = 100, gst_rate_bps = 1800,
			    legal_signoff_ref = 'GO-KL-2026-88', legal_signoff_date = '2026-04-01'
			WHERE tenant_id = $1
		`, tenantID)
		return err
	})
	if err != nil {
		t.Fatalf("update hybrid policy: %v", err)
	}

	_, _ = doJSON(t, handler, http.MethodPost, "/api/v1/tenants/"+tenantID+"/users", superTok, map[string]any{
		"phoneE164": "+919811111101", "fullName": "Harbour Admin", "role": "HARBOUR_ADMIN",
	})
	adminTok, _ := loginViaOTP(t, handler, "+919811111101")
	_, _ = doJSON(t, handler, http.MethodPost, "/api/v1/operators", adminTok, map[string]any{
		"phoneE164": "+919811111102", "fullName": "Accountant 1", "role": "ACCOUNTANT",
	})
	acct1Tok, _ := loginViaOTP(t, handler, "+919811111102")
	_, _ = doJSON(t, handler, http.MethodPost, "/api/v1/operators", adminTok, map[string]any{
		"phoneE164": "+919811111103", "fullName": "Accountant 2", "role": "ACCOUNTANT",
	})
	acct2Tok, _ := loginViaOTP(t, handler, "+919811111103")
	_, auctOp := doJSON(t, handler, http.MethodPost, "/api/v1/operators", adminTok, map[string]any{
		"phoneE164": "+919811111104", "fullName": "Auctioneer", "role": "LICENSED_AUCTIONEER",
	})
	auctTok, _ := loginViaOTP(t, handler, "+919811111104")

	// Seed masterdata: 2 fishermen (one Kerala intra-state buyer, one Tamil Nadu inter-state buyer)
	_, soc := doJSON(t, handler, http.MethodPost, "/api/v1/societies", adminTok, map[string]any{"nameEn": "Vizhinjam Co-op", "regNo": "VZ-01"})
	_, sp := doJSON(t, handler, http.MethodPost, "/api/v1/species", adminTok, map[string]any{"code": "KING", "nameEn": "King Fish", "floorPricePaisePerKg": 30000})
	_, f1 := doJSON(t, handler, http.MethodPost, "/api/v1/fishermen", adminTok, map[string]any{"fullName": "Joseph", "phoneE164": "+919822222201", "coopSocietyId": soc["societyId"]})
	_, f2 := doJSON(t, handler, http.MethodPost, "/api/v1/fishermen", adminTok, map[string]any{"fullName": "Antony", "phoneE164": "+919822222202", "coopSocietyId": soc["societyId"]})
	_, v1 := doJSON(t, handler, http.MethodPost, "/api/v1/vessels", adminTok, map[string]any{"registrationNo": "KL-01-V1", "vesselNameEn": "Sea Star", "ownerFishermanId": f1["fishermanId"]})
	_, v2 := doJSON(t, handler, http.MethodPost, "/api/v1/vessels", adminTok, map[string]any{"registrationNo": "KL-01-V2", "vesselNameEn": "Ocean Dawn", "ownerFishermanId": f2["fishermanId"]})
	_, buyerKL := doJSON(t, handler, http.MethodPost, "/api/v1/buyers", adminTok, map[string]any{
		"buyerName": "Kerala Marine Exports", "paddleNo": 11, "gstin": "32AABCS9901K1ZB", "stateCode": "32",
		"escrowBalancePaise": 50000000, "approvedCreditPaise": 50000000,
	})
	_, buyerTN := doJSON(t, handler, http.MethodPost, "/api/v1/buyers", adminTok, map[string]any{
		"buyerName": "Chennai Seafood Hub", "paddleNo": 12, "stateCode": "33",
		"escrowBalancePaise": 50000000, "approvedCreditPaise": 50000000,
	})
	_, lic := doJSON(t, handler, http.MethodPost, "/api/v1/auctioneer-licences", adminTok, map[string]any{
		"auctioneerUserId": auctOp["userId"], "licenceNo": "VZ-LIC-01", "validFrom": "2026-01-01", "validUntil": "2026-12-31",
	})

	// Weigh, inspect, and sell 2 lots (f1 -> buyerKL intra-state, f2 -> buyerTN inter-state)
	sellLot := func(vesselID, buyerID, idem string) string {
		_, l := doJSON(t, handler, http.MethodPost, "/api/v1/lots", adminTok, map[string]any{
			"vesselId": vesselID, "speciesId": sp["speciesId"], "totalBoxes": 10, "netGrams": 100000, "coreTempC": 2.0,
		})
		lid := l["lotId"].(string)
		_, _ = doJSON(t, handler, http.MethodPost, "/api/v1/lots/"+lid+"/inspect", adminTok, map[string]any{"grade": "A_EXPORT"})
		_, _ = doJSON(t, handler, http.MethodPost, "/api/v1/auction/floors/"+floorAID+"/active-lot", auctTok, map[string]any{"lotId": lid, "auctionMode": "PHYSICAL_SHOUT"})
		_, floorView := doJSON(t, handler, http.MethodGet, "/api/v1/auction/floor?floorId="+floorAID, auctTok, nil)
		c, alc := doJSON(t, handler, http.MethodPost, "/api/v1/lots/"+lid+"/allocate", auctTok, map[string]any{
			"floorId": floorAID, "auctioneerLicenceId": lic["licenceId"], "buyerId": buyerID,
			"boxesAllocated": 10, "pricePerKgPaise": 50000, "fencingToken": floorView["fencingToken"], "idempotencyKey": idem,
		})
		if c != http.StatusCreated {
			t.Fatalf("sell lot failed: %d %v", c, alc)
		}
		return alc["allocationId"].(string)
	}
	allocKL := sellLot(v1["vesselId"].(string), buyerKL["buyerId"].(string), "g3-alloc-kl")
	allocTN := sellLot(v2["vesselId"].(string), buyerTN["buyerId"].(string), "g3-alloc-tn")

	// 2. Beneficiary Bank Account (AES-256-GCM) + Two-Person KYC + Server-Side Payout File + Failed-Item Compensating Journal!
	// Before any verified bank account, payout batch MUST fail with 409 NO_VERIFIED_PAYABLES
	if code, _ := doJSONWithHeaders(t, handler, http.MethodPost, "/api/v1/payout-batches", acct1Tok, map[string]any{"beneficiaryKind": "FISHERMAN"}, map[string]string{"Idempotency-Key": "g3-payout-before-kyc"}); code != http.StatusConflict {
		t.Fatalf("expected 409 NO_VERIFIED_PAYABLES before KYC, got %d", code)
	}

	regAndVerifyBank := func(fishermanID, holder, acctNo string) {
		c, b := doJSON(t, handler, http.MethodPost, "/api/v1/beneficiaries/bank-accounts", acct1Tok, map[string]any{
			"beneficiaryType": "FISHERMAN", "beneficiaryEntityId": fishermanID,
			"holderName": holder, "ifscCode": "SBIN0001234", "accountNumber": acctNo, "bankName": "SBI",
		})
		if c != http.StatusCreated || strings.Contains(b["accountNumberMasked"].(string), acctNo[:4]) {
			t.Fatalf("register bank account failed or leaked raw acct: %d %v", c, b)
		}
		bid := b["bankAccountId"].(string)
		// Step 1 of two-person KYC by acct1 -> PENDING_SECOND_APPROVAL
		c, v := doJSON(t, handler, http.MethodPost, "/api/v1/beneficiaries/bank-accounts/"+bid+"/verify", acct1Tok, map[string]any{"method": "DUAL_OPERATOR_MANUAL", "notes": "Passbook checked"})
		if c != http.StatusOK || v["verificationStatus"] != "PENDING_SECOND_APPROVAL" {
			t.Fatalf("primary KYC failed: %d %v", c, v)
		}
		// Self-approval by acct1 MUST be blocked (403)
		if c, _ := doJSON(t, handler, http.MethodPost, "/api/v1/beneficiaries/bank-accounts/"+bid+"/verify", acct1Tok, map[string]any{"method": "DUAL_OPERATOR_MANUAL"}); c != http.StatusForbidden {
			t.Fatalf("expected 403 on self-approval of bank KYC, got %d", c)
		}
		// Step 2 by acct2 -> VERIFIED
		c, v2 := doJSON(t, handler, http.MethodPost, "/api/v1/beneficiaries/bank-accounts/"+bid+"/verify", acct2Tok, map[string]any{"method": "DUAL_OPERATOR_MANUAL"})
		if c != http.StatusOK || v2["verificationStatus"] != "VERIFIED" {
			t.Fatalf("secondary KYC failed: %d %v", c, v2)
		}
	}
	regAndVerifyBank(f1["fishermanId"].(string), "Joseph", "123456789012")
	regAndVerifyBank(f2["fishermanId"].(string), "Antony", "987654321098")

	// Generate FISHERMAN payout batch
	code, batch := doJSONWithHeaders(t, handler, http.MethodPost, "/api/v1/payout-batches", acct1Tok, map[string]any{"beneficiaryKind": "FISHERMAN"}, map[string]string{"Idempotency-Key": "g3-payout-fisherman-01"})
	if code != http.StatusCreated || int(batch["itemCount"].(float64)) != 2 {
		t.Fatalf("generate payout batch failed: %d %v", code, batch)
	}
	batchID := batch["batchId"].(string)
	items := batch["items"].([]any)
	item1ID := items[0].(map[string]any)["itemId"].(string)
	item2ID := items[1].(map[string]any)["itemId"].(string)

	// Export server-side NEFT CSV and prove decrypted account numbers appear ONLY server-side in file
	code, neftBytes, _ := doRaw(t, handler, http.MethodGet, "/api/v1/payout-batches/"+batchID+"/file?format=NEFT_CSV", acct1Tok, nil, nil)
	if code != http.StatusOK || !strings.Contains(string(neftBytes), "123456789012") || !strings.Contains(string(neftBytes), "987654321098") {
		t.Fatalf("NEFT CSV export missing decrypted accounts: %d %s", code, string(neftBytes))
	}

	// Reconcile: item1 PAID with UTR, item2 FAILED -> MUST post compensating PAYOUT_REVERSAL journal!
	code, rec := doJSON(t, handler, http.MethodPost, "/api/v1/payout-batches/"+batchID+"/reconcile-items", acct1Tok, map[string]any{
		"items": []any{
			map[string]any{"itemId": item1ID, "status": "PAID", "bankUtr": "SBIN202606150001"},
			map[string]any{"itemId": item2ID, "status": "FAILED", "failureReason": "Beneficiary account dormant"},
		},
	})
	if code != http.StatusOK || rec["lifecycleState"] != "RECONCILED" {
		t.Fatalf("reconcile failed: %d %v", code, rec)
	}
	recItems := rec["items"].([]any)
	foundComp := false
	for _, raw := range recItems {
		m := raw.(map[string]any)
		if m["itemId"] == item2ID && m["compensatingJournalId"] != nil && m["compensatingJournalId"] != "" {
			foundComp = true
		}
	}
	if !foundComp {
		t.Fatalf("expected compensatingJournalId on FAILED payout item, got %v", recItems)
	}

	// 3. Payment Intent + Constant-Time HMAC Razorpay & Bank Nodal Webhooks + Replay Deduplication!
	code, pi := doJSON(t, handler, http.MethodPost, "/api/v1/payments/intents", acct1Tok, map[string]any{
		"buyerId": buyerKL["buyerId"], "channel": "UPI_QR", "amountPaise": 5000000,
	})
	if code != http.StatusCreated {
		t.Fatalf("create payment intent: %d %v", code, pi)
	}
	whBody, _ := json.Marshal(map[string]any{
		"eventId": "evt_rzp_001", "event": "payment.captured",
		"providerReference": pi["providerReference"], "providerPaymentId": "pay_001", "providerUtr": "UTR202606150099", "amountPaise": 5000000,
	})
	// Invalid HMAC signature MUST fail closed (401)
	if code, _, _ := doRaw(t, handler, http.MethodPost, "/api/v1/webhooks/payments/razorpay", "", whBody, map[string]string{"X-Razorpay-Signature": "deadbeef"}); code != http.StatusUnauthorized {
		t.Fatalf("expected 401 on invalid Razorpay HMAC, got %d", code)
	}
	validSig := signWebhookHex(whBody, srv.Cfg.PaymentsWebhookSecret)
	code, whRespBytes, _ := doRaw(t, handler, http.MethodPost, "/api/v1/webhooks/payments/razorpay", "", whBody, map[string]string{"X-Razorpay-Signature": validSig})
	if code != http.StatusCreated {
		t.Fatalf("valid Razorpay webhook failed: %d %s", code, string(whRespBytes))
	}
	// Replay MUST be deduplicated (200 idempotent=true)
	code, whReplayBytes, _ := doRaw(t, handler, http.MethodPost, "/api/v1/webhooks/payments/razorpay", "", whBody, map[string]string{"X-Razorpay-Signature": validSig})
	if code != http.StatusOK || !strings.Contains(string(whReplayBytes), `"idempotent":true`) {
		t.Fatalf("expected idempotent 200 on webhook replay, got %d %s", code, string(whReplayBytes))
	}

	// Bank Nodal webhook
	nodalBody, _ := json.Marshal(map[string]any{
		"eventId": "nodal_001", "tenantId": tenantID, "buyerId": buyerTN["buyerId"], "amountPaise": 1000000, "bankUtr": "HDFC202606150077",
	})
	nodalSig := signWebhookHex(nodalBody, srv.Cfg.BankNodalWebhookSecret)
	if code, b, _ := doRaw(t, handler, http.MethodPost, "/api/v1/webhooks/bank-nodal", "", nodalBody, map[string]string{"X-HarbourOS-Signature": nodalSig}); code != http.StatusCreated {
		t.Fatalf("bank nodal webhook failed: %d %s", code, string(b))
	}

	// 4. Fisher Bonus Escrow Annual Release (Two-Person Approval + Ledger Transfer + Statutory Report)!
	code, bonRun := doJSONWithHeaders(t, handler, http.MethodPost, "/api/v1/bonus-releases", acct1Tok, map[string]any{
		"releaseLabel": "Onam 2026 Fisher Bonus Release", "releaseYear": 2026, "releaseMonth": 8,
	}, map[string]string{"Idempotency-Key": "g3-bonus-onam-2026"})
	if code != http.StatusCreated || int(bonRun["fishermanCount"].(float64)) != 2 || bonRun["status"] != "PENDING_SECOND_APPROVAL" {
		t.Fatalf("bonus release initiate failed: %d %v", code, bonRun)
	}
	relID := bonRun["releaseId"].(string)
	// Self-approval blocked
	if code, _ := doJSON(t, handler, http.MethodPost, "/api/v1/bonus-releases/"+relID+"/approve", acct1Tok, map[string]any{"approvalNote": "Self"}); code != http.StatusForbidden {
		t.Fatalf("expected 403 on self-approval of bonus release, got %d", code)
	}
	// Second operator approves -> APPROVED_PAID + journal_id
	code, bonApp := doJSON(t, handler, http.MethodPost, "/api/v1/bonus-releases/"+relID+"/approve", acct2Tok, map[string]any{"approvalNote": "Verified against escrow ledger"})
	if code != http.StatusOK || bonApp["status"] != "APPROVED_PAID" || bonApp["journalId"] == nil {
		t.Fatalf("bonus release approve failed: %d %v", code, bonApp)
	}
	code, bonRep := doJSON(t, handler, http.MethodGet, "/api/v1/bonus-releases/"+relID+"/report", acct1Tok, nil)
	if code != http.StatusOK || len(bonRep["items"].([]any)) != 2 {
		t.Fatalf("bonus statutory report failed: %d %v", code, bonRep)
	}

	// 5. DLT Notification Templates & Outbox Dispatcher (OTP vs Flow + Unknown Code -> DEAD_LETTER, NEVER OTP fallback)!
	code, tpl := doJSON(t, handler, http.MethodPost, "/api/v1/notification-templates", adminTok, map[string]any{
		"templateCode": "LOT_SOLD", "channel": "SMS", "dltTemplateId": "1707169000000001",
		"senderId": "HRBROS", "locale": "ml", "bodyTemplate": "ലോട്ട് {#var#} വിറ്റു", "variables": []string{"lotCode"},
	})
	if code != http.StatusCreated || tpl["isUnicode"] != true {
		t.Fatalf("upsert ml template failed: %d %v", code, tpl)
	}
	_, _ = srv.Notifications.Enqueue(ctx, tenantID, "SMS", "+919822222201", "OTP_LOGIN", map[string]any{"otp": "123456"})
	_, _ = srv.Notifications.Enqueue(ctx, tenantID, "SMS", "+919822222201", "LOT_SOLD", map[string]any{"lotCode": "LOT-001", "locale": "ml"})
	_, _ = srv.Notifications.Enqueue(ctx, tenantID, "SMS", "+919822222201", "UNKNOWN_PROMO_CODE", map[string]any{"foo": "bar"})

	dispSum, err := srv.Notifications.DispatchPending(ctx, 20)
	if err != nil || dispSum.Sent != 2 || dispSum.DeadLetter != 1 {
		t.Fatalf("expected Sent=2 DeadLetter=1, got err=%v sum=%+v", err, dispSum)
	}
	if len(spyProv.sent) != 2 || spyProv.sent[0].Mode != "OTP_API" || spyProv.sent[1].Mode != "FLOW_API" || spyProv.sent[1].DLTTemplateID != "1707169000000001" || !spyProv.sent[1].IsUnicode {
		t.Fatalf("unexpected provider dispatch calls: %+v", spyProv.sent)
	}
	om, err := srv.Notifications.GetOutboxMetrics(ctx)
	if err != nil || om.DeadLetterCount != 1 {
		t.Fatalf("expected DeadLetterCount=1, got err=%v m=%+v", err, om)
	}

	// 6. GST Documents (Intra-State CGST+SGST vs Inter-State IGST + Bill of Supply + PDF + GSTR-1 CSV)!
	code, docsKL := doJSON(t, handler, http.MethodPost, "/api/v1/gst-documents/from-allocation/"+allocKL, acct1Tok, nil)
	if code != http.StatusCreated || docsKL["billOfSupply"] == nil || docsKL["taxInvoice"] == nil {
		t.Fatalf("issue KL GST docs failed: %d %v", code, docsKL)
	}
	tiKL := docsKL["taxInvoice"].(map[string]any)
	if tiKL["supplyScope"] != "INTRA_STATE" || int64(tiKL["cgstPaise"].(float64)) <= 0 || int64(tiKL["igstPaise"].(float64)) != 0 {
		t.Fatalf("expected INTRA_STATE CGST+SGST on KL invoice, got %v", tiKL)
	}

	code, docsTN := doJSON(t, handler, http.MethodPost, "/api/v1/gst-documents/from-allocation/"+allocTN, acct1Tok, nil)
	if code != http.StatusCreated || docsTN["taxInvoice"] == nil {
		t.Fatalf("issue TN GST docs failed: %d %v", code, docsTN)
	}
	tiTN := docsTN["taxInvoice"].(map[string]any)
	if tiTN["supplyScope"] != "INTER_STATE" || int64(tiTN["igstPaise"].(float64)) <= 0 || int64(tiTN["cgstPaise"].(float64)) != 0 || int(tiTN["sequenceNo"].(float64)) != 2 {
		t.Fatalf("expected INTER_STATE IGST and gap-free seq=2 on TN invoice, got %v", tiTN)
	}

	// PDF rendering check
	code, pdfBytes, hdr := doRaw(t, handler, http.MethodGet, "/api/v1/gst-documents/"+tiKL["documentId"].(string)+"/pdf", acct1Tok, nil, nil)
	if code != http.StatusOK || !strings.HasPrefix(string(pdfBytes), "%PDF-1.4") || !strings.Contains(hdr.Get("Content-Type"), "application/pdf") {
		t.Fatalf("PDF render failed: %d ct=%s", code, hdr.Get("Content-Type"))
	}

	// GSTR-1 CSV export check
	code, gstr1Bytes, _ := doRaw(t, handler, http.MethodGet, "/api/v1/gst-documents/gstr1?billingMonth=2026-06", acct1Tok, nil, nil)
	if code != http.StatusOK || !strings.Contains(string(gstr1Bytes), "GSTR1_Section") || !strings.Contains(string(gstr1Bytes), "NIL_EXEMPT_BOS") || !strings.Contains(string(gstr1Bytes), "B2B") {
		t.Fatalf("GSTR-1 export failed: %d %s", code, string(gstr1Bytes))
	}

	// 7. Mode A SaaS Billing: blocks revenue-share without legal sign-off, generates monthly invoice, enforces grace -> suspension!
	if code, _ := doJSON(t, handler, http.MethodPatch, "/api/v1/saas/tenants/"+tenantID+"/subscription", superTok, map[string]any{
		"commercialMode": "INSTITUTIONAL_TECH_SHARE", "monthlyFeePaise": 2500000, "gracePeriodDays": 10,
	}); code != http.StatusUnprocessableEntity {
		t.Fatalf("expected 422 LEGAL_SIGNOFF_REQUIRED without signoff, got %d", code)
	}
	code, saasInv := doJSON(t, handler, http.MethodPost, "/api/v1/saas/tenants/"+tenantID+"/invoices", superTok, map[string]any{"billingMonth": "2026-06"})
	if code != http.StatusCreated || saasInv["paymentStatus"] != "UNPAID" {
		t.Fatalf("generate SaaS invoice failed: %d %v", code, saasInv)
	}
	// Advance clock past dueDate (15d) + gracePeriodDays (15d) = 35 days -> old JWTs MUST expire (401), worker expires pending payment intents, and enforce-grace MUST suspend tenant!
	// Create a second pending payment intent before advancing clock so worker expiry is also verified.
	code, expIntent := doJSON(t, handler, http.MethodPost, "/api/v1/payments/intents", acct1Tok, map[string]any{
		"buyerId": buyerKL["buyerId"].(string), "amountPaise": 50000, "channel": "PAYMENT_LINK",
	})
	if code != http.StatusCreated || expIntent["status"] != "PENDING" {
		t.Fatalf("create expiring payment intent failed: %d %v", code, expIntent)
	}

	clockMu.Lock()
	*clockPtr = clockPtr.AddDate(0, 0, 35)
	clockMu.Unlock()

	if code, _ := doJSON(t, handler, http.MethodPost, "/api/v1/saas/tenants/"+tenantID+"/enforce-grace", superTok, nil); code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for expired JWT after 35d clock jump, got %d", code)
	}
	expiredCount, err := srv.Payments.ReconcileExpiredIntents(ctx)
	if err != nil || expiredCount != 1 {
		t.Fatalf("expected 1 expired payment intent from worker reconciliation, got err=%v count=%d", err, expiredCount)
	}

	superTok, _ = loginViaOTP(t, handler, "+919800000001")
	acct1Tok, _ = loginViaOTP(t, handler, "+919811111102")

	code, enf := doJSON(t, handler, http.MethodPost, "/api/v1/saas/tenants/"+tenantID+"/enforce-grace", superTok, nil)
	if code != http.StatusOK || enf["status"] != "SUSPENDED" {
		t.Fatalf("expected SUSPENDED after grace period expiry, got %d %v", code, enf)
	}
	// Mark paid + reactivate
	if code, _ := doJSON(t, handler, http.MethodPost, "/api/v1/saas/invoices/"+saasInv["saasInvoiceId"].(string)+"/mark-paid", superTok, map[string]any{"paymentRef": "NEFT-SAAS-001"}); code != http.StatusOK {
		t.Fatalf("mark SaaS invoice paid failed: %d", code)
	}

	// 8. Reports: <=92-day enforcement, paginated JSON, and streaming CSV!
	if code, _ := doJSON(t, handler, http.MethodGet, "/api/v1/reports/sales?from=2026-01-01&to=2026-06-30", acct1Tok, nil); code != http.StatusBadRequest {
		t.Fatalf("expected 400 for >92-day report range, got %d", code)
	}
	code, repJSON := doJSON(t, handler, http.MethodGet, "/api/v1/reports/sales?from=2026-06-01&to=2026-06-30&limit=10", acct1Tok, nil)
	if code != http.StatusOK || len(repJSON["items"].([]any)) != 2 {
		t.Fatalf("sales report JSON failed: %d %v", code, repJSON)
	}
	code, repCSV, _ := doRaw(t, handler, http.MethodGet, "/api/v1/reports/sales.csv?from=2026-06-01&to=2026-06-30", acct1Tok, nil, nil)
	if code != http.StatusOK || !strings.Contains(string(repCSV), "Allocation_ID") || !strings.Contains(string(repCSV), "Kerala Marine Exports") {
		t.Fatalf("streaming sales CSV failed: %d %s", code, string(repCSV))
	}

	// 9. Final SHA-256 Ledger Chain Integrity Verification across ALL Phase G3 financial journals!
	code, ver := doJSON(t, handler, http.MethodGet, "/api/v1/ledger/verify", acct1Tok, nil)
	if code != http.StatusOK || ver["verified"] != true {
		t.Fatalf("final ledger chain verify failed: %d %v", code, ver)
	}
}
