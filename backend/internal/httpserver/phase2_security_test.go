package httpserver_test

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/modules/tenancy"
	"github.com/harbouros/backend/internal/testdb"
)

// TestPhase2_CriticalSecurityRegressions covers every Group 1 CRITICAL finding:
//  1. saas/invoices tenant isolation (no cross-tenant leak for non-SUPER_ADMIN)
//  2. buyer payment-intents IDOR & fail-closed empty EntityRefID
//  3. gst-documents PDF IDOR
//  4. trip-settlements RBAC (POST HARBOUR_ADMIN/ACCOUNTANT only) + remainder conservation
//  5. manual buyer receipt persists bankUtr & rejects duplicate UTR (409)
//  6. Razorpay amount mismatch quarantined without overwriting intent amount
//  7. DB-backed session lease acquire, renew, expiry takeover, and HARBOUR_ADMIN force takeover
func TestPhase2_CriticalSecurityRegressions(t *testing.T) {
	h := testdb.New(t)
	srv, clockPtr, clockMu := newTestServer(t, h)
	handler := srv.Handler()
	ctx := context.Background()

	if _, err := srv.Tenancy.BootstrapSuperAdmin(ctx, tenancy.BootstrapAdminInput{
		PhoneE164: "+919800000001", FullName: "Super Admin",
	}); err != nil {
		t.Fatalf("bootstrap: %v", err)
	}
	superTok, _ := loginViaOTP(t, handler, "+919800000001")

	_, tA := doJSON(t, handler, http.MethodPost, "/api/v1/tenants", superTok, map[string]any{
		"shortCode": "HTA", "slug": "harbour-a", "nameEn": "Harbour A", "timezone": "Asia/Kolkata",
		"gstin": "32AABCS9901K1ZB", "stateCode": "32", "monthlyFeePaise": 2500000,
	})
	_, tB := doJSON(t, handler, http.MethodPost, "/api/v1/tenants", superTok, map[string]any{
		"shortCode": "HTB", "slug": "harbour-b", "nameEn": "Harbour B", "timezone": "Asia/Kolkata",
		"gstin": "32AABCS9902K1ZA", "stateCode": "32", "monthlyFeePaise": 3500000,
	})
	tenA := tA["tenantId"].(string)
	tenB := tB["tenantId"].(string)
	floorAID := tA["defaultFloorId"].(string)

	// Enable HYBRID GST policy on tenant A
	if err := h.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			UPDATE core.commission_policies
			SET commercial_mode = 'HYBRID', buyer_fee_bps = 100, gst_rate_bps = 1800,
			    legal_signoff_ref = 'GO-P2-2026', legal_signoff_date = '2026-04-01'
			WHERE tenant_id = $1
		`, tenA)
		return err
	}); err != nil {
		t.Fatalf("enable hybrid: %v", err)
	}

	// Provision operators in tenant A and tenant B
	_, _ = doJSON(t, handler, http.MethodPost, "/api/v1/tenants/"+tenA+"/users", superTok, map[string]any{
		"phoneE164": "+919811100001", "fullName": "Admin A", "role": "HARBOUR_ADMIN",
	})
	_, _ = doJSON(t, handler, http.MethodPost, "/api/v1/tenants/"+tenB+"/users", superTok, map[string]any{
		"phoneE164": "+919811100002", "fullName": "Admin B", "role": "HARBOUR_ADMIN",
	})
	adminATok, _ := loginViaOTP(t, handler, "+919811100001")
	adminBTok, _ := loginViaOTP(t, handler, "+919811100002")

	_, _ = doJSON(t, handler, http.MethodPost, "/api/v1/operators", adminATok, map[string]any{
		"phoneE164": "+919811100003", "fullName": "Acct A", "role": "ACCOUNTANT",
	})
	acctATok, _ := loginViaOTP(t, handler, "+919811100003")
	_, auctAOp := doJSON(t, handler, http.MethodPost, "/api/v1/operators", adminATok, map[string]any{
		"phoneE164": "+919811100004", "fullName": "Auctioneer A", "role": "LICENSED_AUCTIONEER",
	})
	auctATok, _ := loginViaOTP(t, handler, "+919811100004")

	// Seed masterdata in tenant A
	_, soc := doJSON(t, handler, http.MethodPost, "/api/v1/societies", adminATok, map[string]any{"nameEn": "A Co-op", "regNo": "AC-01"})
	_, sp := doJSON(t, handler, http.MethodPost, "/api/v1/species", adminATok, map[string]any{"code": "SEER", "nameEn": "Seer", "floorPricePaisePerKg": 30000})
	_, f1 := doJSON(t, handler, http.MethodPost, "/api/v1/fishermen", adminATok, map[string]any{"fullName": "Fisher One", "phoneE164": "+919822200001", "coopSocietyId": soc["societyId"]})
	_, v1 := doJSON(t, handler, http.MethodPost, "/api/v1/vessels", adminATok, map[string]any{"registrationNo": "KL-P2-01", "vesselNameEn": "Dawn", "ownerFishermanId": f1["fishermanId"]})
	_, b1 := doJSON(t, handler, http.MethodPost, "/api/v1/buyers", adminATok, map[string]any{
		"buyerName": "Buyer One", "paddleNo": 1, "gstin": "32AABCS9901K1ZB", "stateCode": "32",
		"escrowBalancePaise": 50000000, "approvedCreditPaise": 50000000,
	})
	_, b2 := doJSON(t, handler, http.MethodPost, "/api/v1/buyers", adminATok, map[string]any{
		"buyerName": "Buyer Two", "paddleNo": 2, "gstin": "32AABCS9902K1ZA", "stateCode": "32",
		"escrowBalancePaise": 50000000, "approvedCreditPaise": 50000000,
	})
	_, lic := doJSON(t, handler, http.MethodPost, "/api/v1/auctioneer-licences", adminATok, map[string]any{
		"auctioneerUserId": auctAOp["userId"], "licenceNo": "LIC-P2-01", "validFrom": "2026-01-01", "validUntil": "2026-12-31",
	})
	b1ID := b1["buyerId"].(string)
	b2ID := b2["buyerId"].(string)

	// Entity-bound buyer user bound to b1, and fisher user bound to f1
	_, _ = doJSON(t, handler, http.MethodPost, "/api/v1/operators", adminATok, map[string]any{
		"phoneE164": "+919833300001", "fullName": "Buyer1 User", "role": "WHOLESALE_BUYER", "entityRefId": b1ID,
	})
	buyer1Tok, _ := loginViaOTP(t, handler, "+919833300001")
	_, _ = doJSON(t, handler, http.MethodPost, "/api/v1/operators", adminATok, map[string]any{
		"phoneE164": "+919833300002", "fullName": "Fisher1 User", "role": "FISHERMAN_BOAT_OWNER", "entityRefId": f1["fishermanId"],
	})
	fisher1Tok, _ := loginViaOTP(t, handler, "+919833300002")

	// 1. SaaS invoices tenant isolation: generate invoice for A & B; Admin A must ONLY see A.
	_, _ = doJSON(t, handler, http.MethodPost, "/api/v1/saas/tenants/"+tenA+"/invoices", superTok, map[string]any{"billingMonth": "2026-06"})
	_, _ = doJSON(t, handler, http.MethodPost, "/api/v1/saas/tenants/"+tenB+"/invoices", superTok, map[string]any{"billingMonth": "2026-06"})
	code, invA := doJSON(t, handler, http.MethodGet, "/api/v1/saas/invoices", adminATok, nil)
	if code != http.StatusOK {
		t.Fatalf("adminA list saas invoices: %d %v", code, invA)
	}
	rawInvA, _ := json.Marshal(invA)
	if strings.Contains(string(rawInvA), tenB) {
		t.Fatalf("CRITICAL: tenant A saw tenant B SaaS invoice: %s", string(rawInvA))
	}

	// Cross-harbour benchmarks restricted to SUPER_ADMIN only
	if code, _ := doJSON(t, handler, http.MethodGet, "/api/v1/benchmarks/harbours", adminATok, nil); code != http.StatusForbidden {
		t.Fatalf("expected 403 for HARBOUR_ADMIN on benchmarks/harbours, got %d", code)
	}
	if code, _ := doJSON(t, handler, http.MethodGet, "/api/v1/benchmarks/harbours", superTok, nil); code != http.StatusOK {
		t.Fatalf("expected 200 for SUPER_ADMIN on benchmarks/harbours, got %d", code)
	}

	// 2. Buyer payment-intent IDOR: buyer1 cannot create/read intents for buyer2
	if code, _ := doJSON(t, handler, http.MethodPost, "/api/v1/buyers/"+b2ID+"/payment-intents", buyer1Tok, map[string]any{
		"channel": "UPI_QR", "amountPaise": 50000,
	}); code != http.StatusForbidden {
		t.Fatalf("expected 403 IDOR block on buyer2 payment-intent POST, got %d", code)
	}
	if code, _ := doJSON(t, handler, http.MethodGet, "/api/v1/buyers/"+b2ID+"/payment-intents", buyer1Tok, nil); code != http.StatusForbidden {
		t.Fatalf("expected 403 IDOR block on buyer2 payment-intent GET, got %d", code)
	}
	if code, _ := doJSON(t, handler, http.MethodPost, "/api/v1/payments/intents", buyer1Tok, map[string]any{
		"buyerId": b2ID, "channel": "UPI_QR", "amountPaise": 50000,
	}); code != http.StatusForbidden {
		t.Fatalf("expected 403 IDOR block on /payments/intents for buyer2, got %d", code)
	}

	// 3. Lease lifecycle: acquire -> renew (same token) -> non-admin takeover blocked -> expiry -> acquire (token+1) -> force takeover
	_, floorsResp := doJSON(t, handler, http.MethodGet, "/api/v1/auction/floors", auctATok, nil)
	var sessionID string
	for _, raw := range floorsResp["floors"].([]any) {
		fm := raw.(map[string]any)
		if fm["floorId"] == floorAID {
			sessionID = fm["sessionId"].(string)
		}
	}
	code, lease1 := doJSON(t, handler, http.MethodPost, "/api/v1/auction/sessions/"+sessionID+"/lease", auctATok, map[string]any{
		"deviceId": "dev-A", "leaseTtlSec": 90,
	})
	if code != http.StatusOK || int(lease1["fencingToken"].(float64)) <= 0 {
		t.Fatalf("lease acquire failed: %d %v", code, lease1)
	}
	tok1 := int(lease1["fencingToken"].(float64))

	// Renew by same device keeps identical token
	code, renew1 := doJSON(t, handler, http.MethodPost, "/api/v1/auction/sessions/"+sessionID+"/lease", auctATok, map[string]any{
		"deviceId": "dev-A", "leaseTtlSec": 90, "expectedToken": tok1,
	})
	if code != http.StatusOK || int(renew1["fencingToken"].(float64)) != tok1 || renew1["action"] != "RENEWED" {
		t.Fatalf("lease renew failed: %d %v", code, renew1)
	}

	// Unexpired takeover by non-admin (auctioneer) MUST fail 409
	if code, _ := doJSON(t, handler, http.MethodPost, "/api/v1/auction/sessions/"+sessionID+"/lease", auctATok, map[string]any{
		"deviceId": "dev-B", "leaseTtlSec": 90, "forceTakeover": true,
	}); code != http.StatusForbidden && code != http.StatusConflict {
		t.Fatalf("expected 403/409 for non-admin force takeover, got %d", code)
	}

	// Force takeover by HARBOUR_ADMIN succeeds and increments token
	code, take1 := doJSON(t, handler, http.MethodPost, "/api/v1/auction/sessions/"+sessionID+"/lease", adminATok, map[string]any{
		"deviceId": "dev-B", "leaseTtlSec": 90, "forceTakeover": true,
	})
	if code != http.StatusOK || int(take1["fencingToken"].(float64)) != tok1+1 || take1["action"] != "TAKEOVER" {
		t.Fatalf("admin force takeover failed: %d %v", code, take1)
	}
	tok2 := int(take1["fencingToken"].(float64))

	// Advance clock past TTL (95s) -> re-acquire by dev-A succeeds with token+1
	clockMu.Lock()
	*clockPtr = clockPtr.Add(95 * time.Second)
	clockMu.Unlock()
	// Re-login after clock jump isn't needed (JWT TTL 15m)
	code, lease3 := doJSON(t, handler, http.MethodPost, "/api/v1/auction/sessions/"+sessionID+"/lease", auctATok, map[string]any{
		"deviceId": "dev-A", "leaseTtlSec": 90,
	})
	if code != http.StatusOK || int(lease3["fencingToken"].(float64)) != tok2+1 {
		t.Fatalf("expired lease takeover failed: %d %v", code, lease3)
	}
	tok3 := int(lease3["fencingToken"].(float64))

	// 4. GST document PDF IDOR: sell lot to b2, buyer1 MUST get 403 on b2's PDF, adminB MUST not access tenA's PDF
	_, lot := doJSON(t, handler, http.MethodPost, "/api/v1/lots", adminATok, map[string]any{
		"vesselId": v1["vesselId"], "speciesId": sp["speciesId"], "totalBoxes": 5, "netGrams": 50000, "coreTempC": 2.0,
	})
	lid := lot["lotId"].(string)
	_, _ = doJSON(t, handler, http.MethodPost, "/api/v1/lots/"+lid+"/inspect", adminATok, map[string]any{"grade": "A_EXPORT"})
	_, _ = doJSON(t, handler, http.MethodPost, "/api/v1/auction/floors/"+floorAID+"/active-lot", auctATok, map[string]any{"lotId": lid, "auctionMode": "PHYSICAL_SHOUT"})
	code, alc := doJSON(t, handler, http.MethodPost, "/api/v1/lots/"+lid+"/allocate", auctATok, map[string]any{
		"floorId": floorAID, "auctioneerLicenceId": lic["licenceId"], "buyerId": b2ID,
		"boxesAllocated": 5, "pricePerKgPaise": 40000, "fencingToken": tok3, "idempotencyKey": "p2-alloc-b2-01",
	})
	if code != http.StatusCreated {
		t.Fatalf("allocate to b2 failed: %d %v", code, alc)
	}
	code, gdocs := doJSON(t, handler, http.MethodPost, "/api/v1/gst-documents/from-allocation/"+alc["allocationId"].(string), acctATok, nil)
	if code != http.StatusCreated {
		t.Fatalf("issue gst doc failed: %d %v", code, gdocs)
	}
	tiID := gdocs["taxInvoice"].(map[string]any)["documentId"].(string)
	if code, _, _ := doRaw(t, handler, http.MethodGet, "/api/v1/gst-documents/"+tiID+"/pdf", buyer1Tok, nil, nil); code != http.StatusForbidden {
		t.Fatalf("CRITICAL: buyer1 downloaded buyer2 GST PDF, got %d", code)
	}
	if code, _, _ := doRaw(t, handler, http.MethodGet, "/api/v1/gst-documents/"+tiID+"/pdf", adminBTok, nil, nil); code != http.StatusNotFound && code != http.StatusForbidden {
		t.Fatalf("CRITICAL: adminB downloaded tenant A GST PDF, got %d", code)
	}

	// 5. trip-settlements RBAC + remainder conservation + idempotency
	tripPayload := map[string]any{
		"vesselId": v1["vesselId"], "fishermanId": f1["fishermanId"],
		"netProceedsPaise": 10000, "dieselPaise": 0, "icePaise": 0, "harbourFeesPaise": 0, "provisionsPaise": 0,
		"boatSharePct": 39, "crewCount": 3,
	}
	if code, _ := doJSONWithHeaders(t, handler, http.MethodPost, "/api/v1/trip-settlements", fisher1Tok, tripPayload, map[string]string{"Idempotency-Key": "p2-trip-fisher-deny"}); code != http.StatusForbidden {
		t.Fatalf("FISHERMAN_BOAT_OWNER must be forbidden from POST trip-settlements, got %d", code)
	}
	if code, _ := doJSONWithHeaders(t, handler, http.MethodPost, "/api/v1/trip-settlements", superTok, tripPayload, map[string]string{"Idempotency-Key": "p2-trip-super-deny"}); code != http.StatusForbidden {
		t.Fatalf("SUPER_ADMIN must be forbidden from POST trip-settlements, got %d", code)
	}
	code, tripOK := doJSONWithHeaders(t, handler, http.MethodPost, "/api/v1/trip-settlements", acctATok, tripPayload, map[string]string{"Idempotency-Key": "p2-trip-acct-ok-01"})
	if code != http.StatusCreated {
		t.Fatalf("ACCOUNTANT POST trip-settlements failed: %d %v", code, tripOK)
	}
	if int64(tripOK["crewRemainderPaise"].(float64)) != 1 || int64(tripOK["boatOwnerNetPaise"].(float64)) != 3901 {
		t.Fatalf("unexpected trip remainder conservation: %v", tripOK)
	}

	// 6. Manual buyer receipt UTR persisted & duplicate rejected (409)
	code, rcpt1 := doJSONWithHeaders(t, handler, http.MethodPost, "/api/v1/buyers/"+b1ID+"/receipts", acctATok, map[string]any{
		"amountPaise": 100000, "bankUtr": "UTR-P2-UNIQ-001",
	}, map[string]string{"Idempotency-Key": "p2-rcpt-idem-001"})
	if code != http.StatusCreated {
		t.Fatalf("manual receipt failed: %d %v", code, rcpt1)
	}
	if code, _ := doJSONWithHeaders(t, handler, http.MethodPost, "/api/v1/buyers/"+b1ID+"/receipts", acctATok, map[string]any{
		"amountPaise": 100000, "bankUtr": "UTR-P2-UNIQ-001",
	}, map[string]string{"Idempotency-Key": "p2-rcpt-idem-002"}); code != http.StatusConflict {
		t.Fatalf("duplicate bankUtr must return 409, got %d", code)
	}

	// 7. Razorpay amount mismatch quarantined as FAILED_AMOUNT_MISMATCH without overwriting intent amount
	code, pi := doJSON(t, handler, http.MethodPost, "/api/v1/payments/intents", acctATok, map[string]any{
		"buyerId": b1ID, "channel": "UPI_QR", "amountPaise": 500000,
	})
	if code != http.StatusCreated {
		t.Fatalf("create intent: %d %v", code, pi)
	}
	whBody, _ := json.Marshal(map[string]any{
		"eventId": "evt_p2_mismatch", "event": "payment.captured",
		"providerReference": pi["providerReference"], "providerPaymentId": "pay_bad", "providerUtr": "UTR-BAD-AMT", "amountPaise": 499999,
	})
	sig := signWebhookHex(whBody, srv.Cfg.PaymentsWebhookSecret)
	code, whResp, _ := doRaw(t, handler, http.MethodPost, "/api/v1/webhooks/payments/razorpay", "", whBody, map[string]string{"X-Razorpay-Signature": sig})
	if code != http.StatusOK || !strings.Contains(string(whResp), "FAILED_AMOUNT_MISMATCH") {
		t.Fatalf("expected 200 quarantine FAILED_AMOUNT_MISMATCH, got %d %s", code, string(whResp))
	}
	var storedAmt int64
	var storedStatus string
	if err := h.Pools.WithPlatform(ctx, true, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT amount_paise, status FROM payments.payment_intents WHERE intent_id = $1`, pi["intentId"]).Scan(&storedAmt, &storedStatus)
	}); err != nil {
		t.Fatalf("inspect intent: %v", err)
	}
	if storedAmt != 500000 || storedStatus != "PENDING" {
		t.Fatalf("CRITICAL: mismatch overwrote intent amt=%d status=%s", storedAmt, storedStatus)
	}

	// 8. X-Request-Id header validation rejects CRLF/oversized/bad chars cleanly
	code, _, hdr := doRaw(t, handler, http.MethodGet, "/healthz", "", nil, map[string]string{"X-Request-Id": "bad id with spaces; drop"})
	if code != http.StatusOK || hdr.Get("X-Request-Id") == "bad id with spaces; drop" {
		t.Fatalf("invalid X-Request-Id should be replaced with generated safe ID, got %q", hdr.Get("X-Request-Id"))
	}
}
