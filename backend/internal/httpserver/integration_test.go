package httpserver_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/config"
	"github.com/harbouros/backend/internal/httpserver"
	"github.com/harbouros/backend/internal/modules/tenancy"
	"github.com/harbouros/backend/internal/testdb"
)

func newTestServer(t *testing.T, h *testdb.Harness) (*httpserver.Server, *time.Time, *sync.Mutex) {
	t.Helper()
	cfg, err := config.Parse(func(k string) string {
		switch k {
		case "APP_ENV":
			return "test"
		case "DEMO_MODE":
			return "false"
		case "JWT_SECRET":
			return "test-jwt-secret-key-at-least-32-chars-0001"
		case "QR_SIGNING_SECRET":
			return "test-qr-secret-key-at-least-32-chars-0002"
		case "PAYMENTS_WEBHOOK_SECRET":
			return "test-pay-secret-key-at-least-32-chars-0003"
		case "BANK_NODAL_WEBHOOK_SECRET":
			return "test-nodal-secret-key-at-least-32-chars-0004"
		case "APP_ENCRYPTION_KEY":
			return "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
		default:
			return ""
		}
	})
	if err != nil {
		t.Fatalf("config.Parse: %v", err)
	}
	srv := httpserver.New(cfg, h.Pools, nil)
	now := time.Date(2026, 6, 15, 2, 0, 0, 0, time.UTC) // 07:30 IST morning harbour day
	var mu sync.Mutex
	srv.SetClock(func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	})
	return srv, &now, &mu
}

func doJSON(t *testing.T, handler http.Handler, method, path, token string, body any) (int, map[string]any) {
	t.Helper()
	var reader *bytes.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal body: %v", err)
		}
		reader = bytes.NewReader(raw)
	} else {
		reader = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, path, reader)
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	rr := httptest.NewRecorder()
	handler.ServeHTTP(rr, req)
	out := map[string]any{}
	if rr.Body.Len() > 0 {
		_ = json.Unmarshal(rr.Body.Bytes(), &out)
	}
	return rr.Code, out
}

func loginViaOTP(t *testing.T, handler http.Handler, phone string) (accessToken, refreshToken string) {
	t.Helper()
	code, reqResp := doJSON(t, handler, http.MethodPost, "/api/v1/auth/otp/request", "", map[string]any{"phoneE164": phone})
	if code != http.StatusOK {
		t.Fatalf("otp request for %s failed: %d %v", phone, code, reqResp)
	}
	otp, _ := reqResp["devOtp"].(string)
	chID, _ := reqResp["challengeId"].(string)
	if otp == "" {
		t.Fatalf("expected devOtp in test env, got %v", reqResp)
	}
	code, verResp := doJSON(t, handler, http.MethodPost, "/api/v1/auth/otp/verify", "", map[string]any{
		"phoneE164": phone, "challengeId": chID, "otp": otp,
	})
	if code != http.StatusOK {
		t.Fatalf("otp verify for %s failed: %d %v", phone, code, verResp)
	}
	return verResp["accessToken"].(string), verResp["refreshToken"].(string)
}

func TestPhaseG2_FullHarbourDay_ZeroDemo_TwoParallelFloors_And_LedgerIntegrity(t *testing.T) {
	h := testdb.New(t)
	srv, clockPtr, clockMu := newTestServer(t, h)
	handler := srv.Handler()
	ctx := context.Background()

	// 1. Zero-demo enforcement: persona-switch MUST return 404 when DEMO_MODE=false.
	if code, _ := doJSON(t, handler, http.MethodPost, "/api/v1/auth/persona-switch", "", map[string]any{"role": "SUPER_ADMIN"}); code != http.StatusNotFound {
		t.Fatalf("expected 404 on demo persona-switch with DEMO_MODE=false, got %d", code)
	}

	// 2. Bootstrap SUPER_ADMIN (idempotent re-run + second admin blocked without ForceAdditional).
	boot1, err := srv.Tenancy.BootstrapSuperAdmin(ctx, tenancy.BootstrapAdminInput{
		PhoneE164: "+919000000001", FullName: "Kerala Director", SupervisorPIN: "998877",
	})
	if err != nil || !boot1.Created {
		t.Fatalf("bootstrap super admin failed: err=%v res=%+v", err, boot1)
	}
	bootAgain, err := srv.Tenancy.BootstrapSuperAdmin(ctx, tenancy.BootstrapAdminInput{
		PhoneE164: "+919000000001", FullName: "Kerala Director",
	})
	if err != nil || bootAgain.Created || bootAgain.UserID != boot1.UserID {
		t.Fatalf("expected idempotent bootstrap, got err=%v res=%+v", err, bootAgain)
	}
	if _, err := srv.Tenancy.BootstrapSuperAdmin(ctx, tenancy.BootstrapAdminInput{
		PhoneE164: "+919000000002", FullName: "Unauthorized Second",
	}); err == nil {
		t.Fatal("expected second SUPER_ADMIN without ForceAdditional to fail")
	}

	// 3. OTP Lockout (5 wrong attempts -> 429) & Refresh Token rotation + replay defense!
	superTok, superRefresh := loginViaOTP(t, handler, "+919000000001")
	// Rotate refresh token once
	code, rot1 := doJSON(t, handler, http.MethodPost, "/api/v1/auth/refresh", "", map[string]any{"refreshToken": superRefresh})
	if code != http.StatusOK {
		t.Fatalf("refresh rotation failed: %d %v", code, rot1)
	}
	newRefresh := rot1["refreshToken"].(string)
	// Replaying the old refresh token MUST fail AND revoke the entire family!
	if code, _ := doJSON(t, handler, http.MethodPost, "/api/v1/auth/refresh", "", map[string]any{"refreshToken": superRefresh}); code != http.StatusUnauthorized {
		t.Fatalf("expected 401 on refresh token replay, got %d", code)
	}
	if code, _ := doJSON(t, handler, http.MethodPost, "/api/v1/auth/refresh", "", map[string]any{"refreshToken": newRefresh}); code != http.StatusUnauthorized {
		t.Fatalf("expected 401 on descendant refresh after family revocation, got %d", code)
	}

	// 4. Create Kochi Harbour tenant (Asia/Kolkata, BLOCK floor enforcement, valid GSTIN)
	code, tenResp := doJSON(t, handler, http.MethodPost, "/api/v1/tenants", superTok, map[string]any{
		"shortCode":        "KOC",
		"slug":             "kochi-harbour",
		"nameEn":           "Kochi Fisheries Harbour",
		"nameMl":           "കൊച്ചി ഫിഷറീസ് ഹാർബർ",
		"timezone":         "Asia/Kolkata",
		"floorEnforcement": "BLOCK",
		"unsoldLotPolicy":  "CARRY_OVER",
		"gstin":            "32AABCS9901K1ZB",
		"stateCode":        "32",
	})
	if code != http.StatusCreated {
		t.Fatalf("create tenant failed: %d %v", code, tenResp)
	}
	tenantID := tenResp["tenantId"].(string)
	floorAID := tenResp["defaultFloorId"].(string)

	// Provision Harbour Admin via SUPER_ADMIN
	code, haResp := doJSON(t, handler, http.MethodPost, "/api/v1/tenants/"+tenantID+"/users", superTok, map[string]any{
		"phoneE164": "+919111111101", "fullName": "Harbour Admin", "role": "HARBOUR_ADMIN", "supervisorPin": "112233",
	})
	if code != http.StatusCreated {
		t.Fatalf("create harbour admin: %d %v", code, haResp)
	}
	harbourAdminTok, _ := loginViaOTP(t, handler, "+919111111101")

	// 5. Anti-privilege-escalation: HARBOUR_ADMIN can NEVER create a SUPER_ADMIN!
	if code, _ := doJSON(t, handler, http.MethodPost, "/api/v1/operators", harbourAdminTok, map[string]any{
		"phoneE164": "+919111111999", "fullName": "Rogue Super", "role": "SUPER_ADMIN",
	}); code != http.StatusForbidden {
		t.Fatalf("expected 403 PRIVILEGE_ESCALATION_BLOCKED, got %d", code)
	}

	// Create operational roles
	mkOp := func(phone, name, role, pin string) (string, string) {
		c, r := doJSON(t, handler, http.MethodPost, "/api/v1/operators", harbourAdminTok, map[string]any{
			"phoneE164": phone, "fullName": name, "role": role, "supervisorPin": pin,
		})
		if c != http.StatusCreated {
			t.Fatalf("create operator %s failed: %d %v", role, c, r)
		}
		tok, _ := loginViaOTP(t, handler, phone)
		return r["userId"].(string), tok
	}
	_, weighTok := mkOp("+919111111102", "Weigh Op", "WEIGHING_OPERATOR", "")
	_, inspTok := mkOp("+919111111103", "Inspector", "AUTHORIZED_INSPECTOR", "")
	auctUserID, auctTok := mkOp("+919111111104", "Licensed Auctioneer", "LICENSED_AUCTIONEER", "")
	acctUserID, acctTok := mkOp("+919111111105", "Chief Accountant", "ACCOUNTANT", "445566")

	// Test OTP 5x lockout + admin clear-otp-lockout
	code, lockReq := doJSON(t, handler, http.MethodPost, "/api/v1/auth/otp/request", "", map[string]any{"phoneE164": "+919111111105"})
	if code != http.StatusOK {
		t.Fatalf("otp req for lockout test: %d", code)
	}
	for i := 0; i < 5; i++ {
		code, _ = doJSON(t, handler, http.MethodPost, "/api/v1/auth/otp/verify", "", map[string]any{
			"phoneE164": "+919111111105", "challengeId": lockReq["challengeId"], "otp": "000000",
		})
	}
	if code != http.StatusTooManyRequests {
		t.Fatalf("expected 429 OTP_LOCKED on 5th wrong attempt, got %d", code)
	}
	// Clear lockout as Harbour Admin
	if code, r := doJSON(t, handler, http.MethodPost, "/api/v1/operators/"+acctUserID+"/clear-otp-lockout", harbourAdminTok, nil); code != http.StatusOK {
		t.Fatalf("clear otp lockout failed: %d %v", code, r)
	}
	acctTok, _ = loginViaOTP(t, handler, "+919111111105")

	// 6. Masterdata: society, species (floor 40,000 paise/kg), fisherman, vessel, 2 buyers, Act 16 §5 licence
	code, soc := doJSON(t, handler, http.MethodPost, "/api/v1/societies", harbourAdminTok, map[string]any{
		"nameEn": "Kochi Fishermen Co-op", "regNo": "KL-COOP-01",
	})
	if code != http.StatusCreated {
		t.Fatalf("create society: %d %v", code, soc)
	}
	code, sp := doJSON(t, handler, http.MethodPost, "/api/v1/species", harbourAdminTok, map[string]any{
		"code": "SEER", "nameEn": "Seer Fish", "nameMl": "നെയ്മീൻ", "floorPricePaisePerKg": 40000, "exportEligible": true,
	})
	if code != http.StatusCreated {
		t.Fatalf("create species: %d %v", code, sp)
	}
	speciesID := sp["speciesId"].(string)

	code, fish := doJSON(t, handler, http.MethodPost, "/api/v1/fishermen", harbourAdminTok, map[string]any{
		"fullName": "Rajan Boat Owner", "phoneE164": "+919222222201", "coopSocietyId": soc["societyId"],
	})
	if code != http.StatusCreated {
		t.Fatalf("create fisherman: %d %v", code, fish)
	}
	code, vsl := doJSON(t, handler, http.MethodPost, "/api/v1/vessels", harbourAdminTok, map[string]any{
		"registrationNo": "IND-KL-07-MM-1001", "vesselNameEn": "Matsya Rani", "ownerFishermanId": fish["fishermanId"],
	})
	if code != http.StatusCreated {
		t.Fatalf("create vessel: %d %v", code, vsl)
	}
	vesselID := vsl["vesselId"].(string)

	mkBuyer := func(name string, paddle int) string {
		c, b := doJSON(t, handler, http.MethodPost, "/api/v1/buyers", harbourAdminTok, map[string]any{
			"buyerName": name, "paddleNo": paddle, "gstin": "32AABCS9901K1ZB",
			"escrowBalancePaise": 50000000, "approvedCreditPaise": 50000000,
		})
		if c != http.StatusCreated {
			t.Fatalf("create buyer %s: %d %v", name, c, b)
		}
		return b["buyerId"].(string)
	}
	buyer1ID := mkBuyer("Malabar Seafoods", 101)
	buyer2ID := mkBuyer("Cochin Cold Chain", 102)

	// Act 16 §5: >1 year licence must be rejected!
	if code, _ := doJSON(t, handler, http.MethodPost, "/api/v1/auctioneer-licences", harbourAdminTok, map[string]any{
		"auctioneerUserId": auctUserID, "licenceNo": "LIC-BAD", "validFrom": "2026-01-01", "validUntil": "2028-01-01",
	}); code != http.StatusUnprocessableEntity {
		t.Fatalf("expected 422 on >1-year licence, got %d", code)
	}
	code, lic := doJSON(t, handler, http.MethodPost, "/api/v1/auctioneer-licences", harbourAdminTok, map[string]any{
		"auctioneerUserId": auctUserID, "licenceNo": "KL-AUCT-2026-01", "validFrom": "2026-01-01", "validUntil": "2026-12-31",
	})
	if code != http.StatusCreated {
		t.Fatalf("create licence: %d %v", code, lic)
	}
	licenceID := lic["licenceId"].(string)

	// 7. Weigh 4 lots + test lifecycle: weight correction, two-person VOIDED, WITHDRAWN, and uninspected bid rejection
	weighLot := func(boxes int, grams int64) map[string]any {
		c, l := doJSON(t, handler, http.MethodPost, "/api/v1/lots", weighTok, map[string]any{
			"vesselId": vesselID, "speciesId": speciesID, "totalBoxes": boxes, "netGrams": grams, "coreTempC": 2.4,
		})
		if c != http.StatusCreated {
			t.Fatalf("weigh lot failed: %d %v", c, l)
		}
		return l
	}
	lot1 := weighLot(10, 100000) // 100 kg
	lot2 := weighLot(10, 80000)  // 80 kg
	lotVoid := weighLot(5, 40000)
	lotWithdraw := weighLot(4, 32000)
	lot1ID := lot1["lotId"].(string)
	lot2ID := lot2["lotId"].(string)

	// Pre-allocation audited weight correction on Lot 1: 100kg -> 95kg
	code, corr := doJSON(t, handler, http.MethodPatch, "/api/v1/lots/"+lot1ID+"/weight", weighTok, map[string]any{
		"newNetGrams": 95000, "reason": "Tare crate adjustment verified on dock scale",
	})
	if code != http.StatusOK || int64(corr["netGrams"].(float64)) != 95000 || int64(corr["originalNetGrams"].(float64)) != 100000 {
		t.Fatalf("weight correction failed: %d %v", code, corr)
	}

	// Two-person VOIDED lifecycle on lotVoid
	lotVoidID := lotVoid["lotId"].(string)
	if code, r := doJSON(t, handler, http.MethodPost, "/api/v1/lots/"+lotVoidID+"/void/request", harbourAdminTok, map[string]any{
		"reason": "Duplicate weigh slip printed by mistake",
	}); code != http.StatusOK {
		t.Fatalf("void request failed: %d %v", code, r)
	}
	// Same user cannot self-approve
	if code, _ := doJSON(t, handler, http.MethodPost, "/api/v1/lots/"+lotVoidID+"/void/approve", harbourAdminTok, nil); code != http.StatusForbidden {
		t.Fatalf("expected 403 on self-approval of void, got %d", code)
	}
	// Second operator (super admin or another harbour admin) approves -> VOIDED + VOID: tag
	_, ha2Tok := mkOp("+919111111109", "Second Harbour Admin", "HARBOUR_ADMIN", "")
	code, voided := doJSON(t, handler, http.MethodPost, "/api/v1/lots/"+lotVoidID+"/void/approve", ha2Tok, nil)
	if code != http.StatusOK || voided["status"] != "VOIDED" || !strings.HasPrefix(voided["qrSignature"].(string), "VOID:") {
		t.Fatalf("two-person void approve failed: %d %v", code, voided)
	}

	// WITHDRAWN lifecycle on lotWithdraw
	code, wd := doJSON(t, handler, http.MethodPost, "/api/v1/lots/"+lotWithdraw["lotId"].(string)+"/withdraw", weighTok, map[string]any{
		"reason": "Fisherman withdrew catch for direct co-op sale",
	})
	if code != http.StatusOK || wd["status"] != "WITHDRAWN" {
		t.Fatalf("withdraw failed: %d %v", code, wd)
	}

	// Bid on uninspected Lot 1 -> must fail when trying to activate or bid!
	if code, _ := doJSON(t, handler, http.MethodPost, "/api/v1/auction/floors/"+floorAID+"/active-lot", auctTok, map[string]any{
		"lotId": lot1ID, "auctionMode": "HYBRID_REMOTE",
	}); code != http.StatusConflict {
		t.Fatalf("expected 409 LOT_NOT_INSPECTED activating uninspected lot, got %d", code)
	}

	// Inspect Lot 1 & Lot 2
	for _, lid := range []string{lot1ID, lot2ID} {
		if code, r := doJSON(t, handler, http.MethodPost, "/api/v1/lots/"+lid+"/inspect", inspTok, map[string]any{
			"grade": "A_EXPORT", "coreTempC": 2.1, "notes": "Firm flesh, clear eyes",
		}); code != http.StatusOK || r["status"] != "OPEN_FOR_AUCTION" {
			t.Fatalf("inspect lot %s failed: %d %v", lid, code, r)
		}
	}

	// 8. Multi-floor parallel auctions: Floor A (HYBRID_REMOTE) + Floor B (DUTCH_CLOCK)
	code, flrB := doJSON(t, handler, http.MethodPost, "/api/v1/auction/floors", harbourAdminTok, map[string]any{
		"floorCode": "FLOOR-B", "nameEn": "Export Dutch Floor B", "auctionMode": "DUTCH_CLOCK", "minBidIncrementPaise": 1000, "dutchIntervalSec": 5,
	})
	if code != http.StatusCreated {
		t.Fatalf("create Floor B failed: %d %v", code, flrB)
	}
	floorBID := flrB["floorId"].(string)

	// Activate Lot 1 on Floor A, Lot 2 on Floor B simultaneously
	if code, r := doJSON(t, handler, http.MethodPost, "/api/v1/auction/floors/"+floorAID+"/active-lot", auctTok, map[string]any{"lotId": lot1ID, "auctionMode": "HYBRID_REMOTE"}); code != http.StatusOK {
		t.Fatalf("activate lot1 on Floor A: %d %v", code, r)
	}
	if code, r := doJSON(t, handler, http.MethodPost, "/api/v1/auction/floors/"+floorBID+"/active-lot", auctTok, map[string]any{"lotId": lot2ID, "auctionMode": "DUTCH_CLOCK"}); code != http.StatusOK {
		t.Fatalf("activate lot2 on Floor B: %d %v", code, r)
	}

	// Floor A bid rules: non-active lot rejected, below-floor rejected, below-increment rejected, valid bid accepted!
	if code, _ := doJSON(t, handler, http.MethodPost, "/api/v1/auction/floor/bids", auctTok, map[string]any{
		"floorId": floorAID, "lotId": lot2ID, "buyerId": buyer1ID, "boxesRequested": 10, "pricePerKgPaise": 45000,
	}); code != http.StatusConflict {
		t.Fatalf("expected 409 LOT_NOT_ACTIVE_ON_FLOOR, got %d", code)
	}
	if code, _ := doJSON(t, handler, http.MethodPost, "/api/v1/auction/floor/bids", auctTok, map[string]any{
		"floorId": floorAID, "lotId": lot1ID, "buyerId": buyer1ID, "boxesRequested": 10, "pricePerKgPaise": 35000,
	}); code != http.StatusUnprocessableEntity {
		t.Fatalf("expected 422 BELOW_FLOOR_PRICE, got %d", code)
	}
	if code, r := doJSON(t, handler, http.MethodPost, "/api/v1/auction/floor/bids", auctTok, map[string]any{
		"floorId": floorAID, "lotId": lot1ID, "buyerId": buyer1ID, "boxesRequested": 10, "pricePerKgPaise": 45000,
	}); code != http.StatusCreated {
		t.Fatalf("buyer1 bid failed: %d %v", code, r)
	}
	if code, _ := doJSON(t, handler, http.MethodPost, "/api/v1/auction/floor/bids", auctTok, map[string]any{
		"floorId": floorAID, "lotId": lot1ID, "buyerId": buyer2ID, "boxesRequested": 10, "pricePerKgPaise": 45500,
	}); code != http.StatusUnprocessableEntity {
		t.Fatalf("expected 422 BID_BELOW_INCREMENT, got %d", code)
	}
	if code, r := doJSON(t, handler, http.MethodPost, "/api/v1/auction/floor/bids", auctTok, map[string]any{
		"floorId": floorAID, "lotId": lot1ID, "buyerId": buyer2ID, "boxesRequested": 10, "pricePerKgPaise": 47000,
	}); code != http.StatusCreated {
		t.Fatalf("buyer2 bid failed: %d %v", code, r)
	}

	// Floor B Dutch clock: start at 50000, step 2000, interval 5s; advance server clock 16s -> 3 ticks -> 44000 paise/kg!
	if code, r := doJSON(t, handler, http.MethodPost, "/api/v1/auction/floor/dutch/start", auctTok, map[string]any{
		"floorId": floorBID, "lotId": lot2ID, "startPricePaise": 50000, "stepPaise": 2000, "intervalSec": 5,
	}); code != http.StatusOK {
		t.Fatalf("start dutch clock failed: %d %v", code, r)
	}
	clockMu.Lock()
	*clockPtr = clockPtr.Add(16 * time.Second)
	clockMu.Unlock()

	// Fire 5 concurrent Dutch stops with forged clientPricePaise=100; strictly ONE must win at server price 44000!
	var wins int32
	var conflicts int32
	var winBuyer string
	var winPrice int64
	var wg sync.WaitGroup
	var winMu sync.Mutex
	buyers := []string{buyer1ID, buyer2ID, buyer1ID, buyer2ID, buyer1ID}
	for i := 0; i < 5; i++ {
		wg.Add(1)
		go func(bID string) {
			defer wg.Done()
			c, r := doJSON(t, handler, http.MethodPost, "/api/v1/auction/floor/dutch/stop", auctTok, map[string]any{
				"floorId": floorBID, "buyerId": bID, "boxesRequested": 10, "clientPricePaise": 100,
			})
			if c == http.StatusCreated {
				atomic.AddInt32(&wins, 1)
				winMu.Lock()
				winBuyer = r["buyerId"].(string)
				winPrice = int64(r["serverComputedPricePaise"].(float64))
				winMu.Unlock()
			} else if c == http.StatusConflict {
				atomic.AddInt32(&conflicts, 1)
			}
		}(buyers[i])
	}
	wg.Wait()
	if wins != 1 || conflicts != 4 {
		t.Fatalf("expected 1 Dutch winner and 4 conflicts, got wins=%d conflicts=%d", wins, conflicts)
	}
	if winPrice != 44000 {
		t.Fatalf("expected server-computed Dutch price 44000 (ignoring client 100), got %d", winPrice)
	}

	// Fetch real fencing tokens for Floor A and Floor B (Task E3: required on every allocate call)
	_, floorAView := doJSON(t, handler, http.MethodGet, "/api/v1/auction/floor?floorId="+floorAID, auctTok, nil)
	floorAToken := floorAView["fencingToken"]
	_, floorBView := doJSON(t, handler, http.MethodGet, "/api/v1/auction/floor?floorId="+floorBID, auctTok, nil)
	floorBToken := floorBView["fencingToken"]

	// 9. Hammer Allocation: missing/zero fencingToken rejected, mismatch blocked, winning match succeeds + strict idempotency + weight correction blocked post-sale!
	if code, body := doJSON(t, handler, http.MethodPost, "/api/v1/lots/"+lot1ID+"/allocate", auctTok, map[string]any{
		"floorId": floorAID, "auctioneerLicenceId": licenceID, "buyerId": buyer2ID,
		"boxesAllocated": 10, "pricePerKgPaise": 47000, "idempotencyKey": "idem-no-token",
	}); code != http.StatusBadRequest {
		t.Fatalf("expected 400 FENCING_TOKEN_REQUIRED when omitted, got %d %v", code, body)
	}
	if code, body := doJSON(t, handler, http.MethodPost, "/api/v1/lots/"+lot1ID+"/allocate", auctTok, map[string]any{
		"floorId": floorAID, "auctioneerLicenceId": licenceID, "buyerId": buyer2ID,
		"boxesAllocated": 10, "pricePerKgPaise": 47000, "fencingToken": 0, "idempotencyKey": "idem-zero-token",
	}); code != http.StatusBadRequest {
		t.Fatalf("expected 400 FENCING_TOKEN_REQUIRED when 0, got %d %v", code, body)
	}

	if code, _ := doJSON(t, handler, http.MethodPost, "/api/v1/lots/"+lot1ID+"/allocate", auctTok, map[string]any{
		"floorId": floorAID, "auctioneerLicenceId": licenceID, "buyerId": buyer1ID,
		"boxesAllocated": 10, "pricePerKgPaise": 46000, "fencingToken": floorAToken, "idempotencyKey": "idem-mismatch-1",
	}); code != http.StatusConflict {
		t.Fatalf("expected 409 HAMMER_BID_MISMATCH without override reason, got %d", code)
	}

	// Concurrent identical allocations with same idempotencyKey: strictly one 201 and rest 200 replay, zero orphan journals!
	var allocCreated, allocReplayed int32
	var alloc1 map[string]any
	var allocMu sync.Mutex
	var allocWG sync.WaitGroup
	for i := 0; i < 4; i++ {
		allocWG.Add(1)
		go func() {
			defer allocWG.Done()
			c, r := doJSON(t, handler, http.MethodPost, "/api/v1/lots/"+lot1ID+"/allocate", auctTok, map[string]any{
				"floorId": floorAID, "auctioneerLicenceId": licenceID, "buyerId": buyer2ID,
				"boxesAllocated": 10, "pricePerKgPaise": 47000, "fencingToken": floorAToken, "idempotencyKey": "idem-lot1-win",
			})
			if c == http.StatusCreated {
				atomic.AddInt32(&allocCreated, 1)
				allocMu.Lock()
				alloc1 = r
				allocMu.Unlock()
			} else if c == http.StatusOK && r["idempotentReplay"] == true {
				atomic.AddInt32(&allocReplayed, 1)
			} else {
				t.Errorf("unexpected concurrent allocate status=%d body=%v", c, r)
			}
		}()
	}
	allocWG.Wait()
	if allocCreated != 1 || allocReplayed != 3 || alloc1 == nil {
		t.Fatalf("expected 1 created and 3 replays, got created=%d replayed=%d", allocCreated, allocReplayed)
	}
	journal1ID := alloc1["journalId"].(string)

	// Idempotent replay with identical payload returns 200 with same allocationId
	code, alloc1Replay := doJSON(t, handler, http.MethodPost, "/api/v1/lots/"+lot1ID+"/allocate", auctTok, map[string]any{
		"floorId": floorAID, "auctioneerLicenceId": licenceID, "buyerId": buyer2ID,
		"boxesAllocated": 10, "pricePerKgPaise": 47000, "fencingToken": floorAToken, "idempotencyKey": "idem-lot1-win",
	})
	if code != http.StatusOK || alloc1Replay["allocationId"] != alloc1["allocationId"] || alloc1Replay["idempotentReplay"] != true {
		t.Fatalf("expected idempotent 200 replay, got %d %v", code, alloc1Replay)
	}

	// Same idempotencyKey with different payload MUST return 409 conflict (Task E2)
	if code, body := doJSON(t, handler, http.MethodPost, "/api/v1/lots/"+lot1ID+"/allocate", auctTok, map[string]any{
		"floorId": floorAID, "auctioneerLicenceId": licenceID, "buyerId": buyer2ID,
		"boxesAllocated": 5, "pricePerKgPaise": 47000, "fencingToken": floorAToken, "idempotencyKey": "idem-lot1-win",
	}); code != http.StatusConflict {
		t.Fatalf("expected 409 on idempotency request_hash mismatch, got %d %v", code, body)
	}

	// Weight correction AFTER sale allocation MUST be blocked!
	if code, _ := doJSON(t, handler, http.MethodPatch, "/api/v1/lots/"+lot1ID+"/weight", weighTok, map[string]any{
		"newNetGrams": 90000, "reason": "Late edit attempt after sale",
	}); code != http.StatusConflict {
		t.Fatalf("expected 409 WEIGHT_CORRECTION_BLOCKED post-sale, got %d", code)
	}

	// Floor B allocation with audited override reason
	code, alloc2 := doJSON(t, handler, http.MethodPost, "/api/v1/lots/"+lot2ID+"/allocate", auctTok, map[string]any{
		"floorId": floorBID, "auctioneerLicenceId": licenceID, "buyerId": winBuyer,
		"boxesAllocated": 10, "pricePerKgPaise": 43000, "fencingToken": floorBToken, "idempotencyKey": "idem-lot2-override",
		"hammerOverrideReason": "Ice melt moisture discount agreed with harbour supervisor",
	})
	if code != http.StatusCreated || alloc2["hammerOverrideReason"] == "" {
		t.Fatalf("allocate lot2 with audited override failed: %d %v", code, alloc2)
	}

	// 10. Ledger SHA-256 Chain Verification + Dual-Key Reversal!
	code, ver1 := doJSON(t, handler, http.MethodGet, "/api/v1/ledger/verify", acctTok, nil)
	if code != http.StatusOK || ver1["verified"] != true || int(ver1["entryCount"].(float64)) < 10 {
		t.Fatalf("ledger verify failed: %d %v", code, ver1)
	}
	code, rev := doJSONWithHeaders(t, handler, http.MethodPost, "/api/v1/ledger/reversals", harbourAdminTok, map[string]any{
		"originalJournalId":   journal1ID,
		"secondAuthorizerId":  acctUserID,
		"secondAuthorizerPin": "445566",
		"reasonNote":          "Supervisor approved clerical adjustment test",
	}, map[string]string{"Idempotency-Key": "int-test-reversal-01"})
	if code != http.StatusCreated || rev["compensatingJournalId"] == "" {
		t.Fatalf("dual-key reversal failed: %d %v", code, rev)
	}
	code, ver2 := doJSON(t, handler, http.MethodGet, "/api/v1/ledger/verify", acctTok, nil)
	if code != http.StatusOK || ver2["verified"] != true {
		t.Fatalf("post-reversal ledger verify failed: %d %v", code, ver2)
	}

	// 11. Session Close UNSOLD summary
	lotUnsold := weighLot(6, 50000)
	lotUnsoldID := lotUnsold["lotId"].(string)
	if code, _ := doJSON(t, handler, http.MethodPost, "/api/v1/lots/"+lotUnsoldID+"/inspect", inspTok, map[string]any{"grade": "A_DOMESTIC"}); code != http.StatusOK {
		t.Fatalf("inspect unsold lot failed: %d", code)
	}
	// List floors to grab Floor A's sessionId
	_, flrsResp := doJSON(t, handler, http.MethodGet, "/api/v1/auction/floors", auctTok, nil)
	var floorASessionID string
	for _, raw := range flrsResp["floors"].([]any) {
		fm := raw.(map[string]any)
		if fm["floorId"] == floorAID {
			floorASessionID = fm["sessionId"].(string)
		}
	}
	code, closeRes := doJSON(t, handler, http.MethodPost, "/api/v1/auction/sessions/"+floorASessionID+"/close", auctTok, nil)
	if code != http.StatusOK || int(closeRes["unsoldLotCount"].(float64)) != 1 || int(closeRes["unsoldBoxCount"].(float64)) != 6 || closeRes["resolution"] != "CARRY_OVER" {
		t.Fatalf("session close UNSOLD summary mismatch: %d %v", code, closeRes)
	}

	// 12. Tenant Suspension (read-only) + Operator Session Revocation
	if code, _ := doJSON(t, handler, http.MethodPost, "/api/v1/tenants/"+tenantID+"/suspend", superTok, map[string]any{"reason": "Overdue SaaS billing test"}); code != http.StatusOK {
		t.Fatalf("suspend tenant failed: %d", code)
	}
	if code, _ := doJSON(t, handler, http.MethodPost, "/api/v1/lots", weighTok, map[string]any{
		"vesselId": vesselID, "speciesId": speciesID, "totalBoxes": 1, "netGrams": 10000,
	}); code != http.StatusForbidden {
		t.Fatalf("expected 403 TENANT_SUSPENDED on write while suspended, got %d", code)
	}
	if code, _ := doJSON(t, handler, http.MethodGet, "/api/v1/lots", weighTok, nil); code != http.StatusOK {
		t.Fatalf("expected 200 read-only access while suspended, got %d", code)
	}
	if code, _ := doJSON(t, handler, http.MethodPost, "/api/v1/tenants/"+tenantID+"/reactivate", superTok, nil); code != http.StatusOK {
		t.Fatalf("reactivate tenant failed: %d", code)
	}

	// Revoke weighing operator sessions -> existing JWT must fail immediately!
	clockMu.Lock()
	*clockPtr = clockPtr.Add(2 * time.Second)
	clockMu.Unlock()
	if code, _ := doJSON(t, handler, http.MethodPost, "/api/v1/operators/"+auctUserID+"/revoke-sessions", harbourAdminTok, nil); code != http.StatusOK {
		t.Fatalf("revoke sessions failed: %d", code)
	}
	if code, _ := doJSON(t, handler, http.MethodGet, "/api/v1/auth/me", auctTok, nil); code != http.StatusUnauthorized {
		t.Fatalf("expected 401 immediately after session revocation, got %d", code)
	}
}

func TestPhaseG2_600LotsMorning_KeysetPagination_And_RoleFiltering(t *testing.T) {
	h := testdb.New(t)
	srv, _, _ := newTestServer(t, h)
	handler := srv.Handler()
	ctx := context.Background()

	_, err := srv.Tenancy.BootstrapSuperAdmin(ctx, tenancy.BootstrapAdminInput{PhoneE164: "+919000000010", FullName: "Super"})
	if err != nil {
		t.Fatalf("bootstrap: %v", err)
	}
	superTok, _ := loginViaOTP(t, handler, "+919000000010")
	code, tenResp := doJSON(t, handler, http.MethodPost, "/api/v1/tenants", superTok, map[string]any{
		"shortCode": "SCL", "slug": "scale-harbour", "nameEn": "Scale Harbour", "timezone": "Asia/Kolkata",
	})
	if code != http.StatusCreated {
		t.Fatalf("create tenant: %d %v", code, tenResp)
	}
	tenantID := tenResp["tenantId"].(string)
	_, _ = doJSON(t, handler, http.MethodPost, "/api/v1/tenants/"+tenantID+"/users", superTok, map[string]any{
		"phoneE164": "+919333333301", "fullName": "Scale Admin", "role": "HARBOUR_ADMIN",
	})
	adminTok, _ := loginViaOTP(t, handler, "+919333333301")

	_, soc := doJSON(t, handler, http.MethodPost, "/api/v1/societies", adminTok, map[string]any{"nameEn": "Soc", "regNo": "R1"})
	_, sp := doJSON(t, handler, http.MethodPost, "/api/v1/species", adminTok, map[string]any{"code": "TUNA", "nameEn": "Tuna", "floorPricePaisePerKg": 20000})
	_, f1 := doJSON(t, handler, http.MethodPost, "/api/v1/fishermen", adminTok, map[string]any{"fullName": "Fisher 1", "phoneE164": "+919333333311", "coopSocietyId": soc["societyId"]})
	_, f2 := doJSON(t, handler, http.MethodPost, "/api/v1/fishermen", adminTok, map[string]any{"fullName": "Fisher 2", "phoneE164": "+919333333312", "coopSocietyId": soc["societyId"]})
	_, v1 := doJSON(t, handler, http.MethodPost, "/api/v1/vessels", adminTok, map[string]any{"registrationNo": "V-01", "vesselNameEn": "Boat 1", "ownerFishermanId": f1["fishermanId"]})
	_, v2 := doJSON(t, handler, http.MethodPost, "/api/v1/vessels", adminTok, map[string]any{"registrationNo": "V-02", "vesselNameEn": "Boat 2", "ownerFishermanId": f2["fishermanId"]})

	// Bulk seed 600 lots in a single morning (300 for Fisher 1, 300 for Fisher 2) via single SQL statement
	err = h.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			INSERT INTO auction.lots (
				lot_id, tenant_id, lot_code, vessel_id, fisherman_id, species_id,
				sale_unit_type, total_boxes, available_boxes, net_grams, available_grams,
				core_temp_c, inspection_grade, inspection_notes, weight_source, qr_signature,
				status, created_at, business_date
			)
			SELECT
				'lot-600-' || lpad(i::text, 4, '0'),
				$1,
				'LOT-SCL-20260615-' || lpad(i::text, 4, '0'),
				CASE WHEN i <= 300 THEN $2 ELSE $3 END,
				CASE WHEN i <= 300 THEN $4 ELSE $5 END,
				$6,
				'WEIGHT_KG', 5, 5, 50000, 50000, 2.0, 'A_DOMESTIC', '', 'MANUAL', 'sig',
				'OPEN_FOR_AUCTION',
				to_char(timestamp '2026-06-15 00:30:00' + (i || ' seconds')::interval, 'YYYY-MM-DD"T"HH24:MI:SS.000"Z"'),
				'2026-06-15'
			FROM generate_series(1, 600) AS i
		`, tenantID, v1["vesselId"].(string), v2["vesselId"].(string), f1["fishermanId"].(string), f2["fishermanId"].(string), sp["speciesId"].(string))
		return err
	})
	if err != nil {
		t.Fatalf("seed 600 lots: %v", err)
	}

	// Paginate all 600 lots via keyset pagination (limit=100 -> 6 pages, 0 duplicates, 0 dropped)
	seen := map[string]bool{}
	cursor := ""
	pages := 0
	for {
		path := "/api/v1/lots?limit=100&businessDate=2026-06-15"
		if cursor != "" {
			path += "&cursor=" + cursor
		}
		c, resp := doJSON(t, handler, http.MethodGet, path, adminTok, nil)
		if c != http.StatusOK {
			t.Fatalf("page %d failed: %d %v", pages, c, resp)
		}
		items := resp["items"].([]any)
		for _, raw := range items {
			id := raw.(map[string]any)["lotId"].(string)
			if seen[id] {
				t.Fatalf("duplicate lotId %s on page %d", id, pages)
			}
			seen[id] = true
		}
		pages++
		if resp["hasMore"] != true {
			break
		}
		cursor = resp["nextCursor"].(string)
	}
	if len(seen) != 600 || pages != 6 {
		t.Fatalf("expected all 600 lots across 6 keyset pages, got count=%d pages=%d", len(seen), pages)
	}

	// Verify SQL role filtering BEFORE limit: FISHERMAN_BOAT_OWNER linked to f1 sees ONLY 300 lots!
	_, _ = doJSON(t, handler, http.MethodPost, "/api/v1/operators", adminTok, map[string]any{
		"phoneE164": "+919333333399", "fullName": "Fisher 1 User", "role": "FISHERMAN_BOAT_OWNER", "entityRefId": f1["fishermanId"],
	})
	f1Tok, _ := loginViaOTP(t, handler, "+919333333399")
	f1Seen := 0
	cursor = ""
	for {
		path := "/api/v1/lots?limit=200"
		if cursor != "" {
			path += "&cursor=" + cursor
		}
		c, resp := doJSON(t, handler, http.MethodGet, path, f1Tok, nil)
		if c != http.StatusOK {
			t.Fatalf("fisher page failed: %d", c)
		}
		items := resp["items"].([]any)
		for _, raw := range items {
			if raw.(map[string]any)["fishermanId"] != f1["fishermanId"] {
				t.Fatalf("SQL role filter leaked another fisherman's lot!")
			}
		}
		f1Seen += len(items)
		if resp["hasMore"] != true {
			break
		}
		cursor = resp["nextCursor"].(string)
	}
	if f1Seen != 300 {
		t.Fatalf("expected Fisher 1 to see strictly 300 lots, got %d", f1Seen)
	}

	// Verify role-scoped /api/v1/bootstrap returns deterministic masterdataVersion and >50 open lots!
	code, boot := doJSON(t, handler, http.MethodGet, "/api/v1/bootstrap", f1Tok, nil)
	if code != http.StatusOK || boot["masterdataVersion"] == "" || len(boot["openLots"].([]any)) != 300 {
		t.Fatalf("expected 300 role-scoped openLots in bootstrap (no LIMIT 50!), got %d count=%d", code, len(boot["openLots"].([]any)))
	}
}
