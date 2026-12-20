package httpserver_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/harbouros/backend/internal/config"
	"github.com/harbouros/backend/internal/httpserver"
	"github.com/harbouros/backend/internal/testdb"
)

func TestZeroSeedFirstRunSetupAndWorkspaceContract(t *testing.T) {
	h := testdb.New(t)
	cfg := config.Config{
		AppEnv:                 "development",
		Port:                   8080,
		DemoMode:               false,
		OTPDevEcho:             true,
		JWTSecret:              strings.Repeat("j", 40),
		QRSigningSecret:        strings.Repeat("q", 40),
		PaymentsWebhookSecret:  strings.Repeat("p", 40),
		BankNodalWebhookSecret: strings.Repeat("n", 40),
		AppEncryptionKey:       strings.Repeat("a", 64),
		PaymentsProvider:       "local_test",
		SMSProvider:            "console",
		SSEHeartbeatSeconds:    1,
		DefaultTimezone:        "Asia/Kolkata",
	}

	srv := httpserver.New(cfg, h.Pools, nil)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. All legacy demo/proof endpoints permanently return 404
	for _, ep := range []struct{ method, path string }{
		{http.MethodGet, "/api/v1/demo/operators"},
		{http.MethodPost, "/api/v1/auth/persona-switch"},
		{http.MethodPost, "/api/v1/engineering/proofs/concurrency-race"},
	} {
		req, _ := http.NewRequest(ep.method, ts.URL+ep.path, bytes.NewBufferString(`{}`))
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s error: %v", ep.method, ep.path, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("expected permanent 404 on removed endpoint %s %s, got %d", ep.method, ep.path, resp.StatusCode)
		}
	}

	// 2. Empty database reports initialized=false
	stResp, err := http.Get(ts.URL + "/api/v1/setup/status")
	if err != nil || stResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/setup/status failed: err=%v resp=%v", err, stResp)
	}
	var stBody struct {
		Initialized bool `json:"initialized"`
	}
	_ = json.NewDecoder(stResp.Body).Decode(&stBody)
	_ = stResp.Body.Close()
	if stBody.Initialized {
		t.Fatal("expected initialized=false on empty zero-seed database")
	}

	// 3. One-time first-run harbour bootstrap creates real tenant + SUPER_ADMIN + JWT
	setupPayload := `{
		"harbourNameEn": "Beypore Fishing Harbour",
		"harbourNameMl": "ബേപ്പൂർ ഫിഷിംഗ് ഹാർബർ",
		"shortCode": "BYP",
		"adminFullName": "Meera Nair",
		"adminPhoneE164": "+919847100001",
		"supervisorPin": "482910"
	}`
	bResp, err := http.Post(ts.URL+"/api/v1/setup/bootstrap", "application/json", bytes.NewBufferString(setupPayload))
	if err != nil || bResp.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/v1/setup/bootstrap failed: err=%v status=%v", err, bResp)
	}
	var bootAuth struct {
		AccessToken string `json:"accessToken"`
		User        struct {
			UserID   string `json:"userId"`
			TenantID string `json:"tenantId"`
			Role     string `json:"role"`
		} `json:"user"`
	}
	_ = json.NewDecoder(bResp.Body).Decode(&bootAuth)
	_ = bResp.Body.Close()
	if bootAuth.AccessToken == "" || bootAuth.User.Role != "SUPER_ADMIN" || !strings.HasPrefix(bootAuth.User.TenantID, "ten-byp-") {
		t.Fatalf("unexpected setup bootstrap payload: %+v", bootAuth)
	}

	// 4. Subsequent bootstrap attempt is permanently locked with 409 ALREADY_INITIALIZED
	bResp2, err := http.Post(ts.URL+"/api/v1/setup/bootstrap", "application/json", bytes.NewBufferString(setupPayload))
	if err != nil {
		t.Fatalf("second setup bootstrap request error: %v", err)
	}
	_ = bResp2.Body.Close()
	if bResp2.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 ALREADY_INITIALIZED on second bootstrap, got %d", bResp2.StatusCode)
	}

	// Status now reports initialized=true
	stResp2, _ := http.Get(ts.URL + "/api/v1/setup/status")
	_ = json.NewDecoder(stResp2.Body).Decode(&stBody)
	_ = stResp2.Body.Close()
	if !stBody.Initialized {
		t.Fatal("expected initialized=true after bootstrap")
	}

	authReq := func(method, path string, body any) (int, map[string]any) {
		t.Helper()
		var buf bytes.Buffer
		if body != nil {
			_ = json.NewEncoder(&buf).Encode(body)
		}
		req, _ := http.NewRequest(method, ts.URL+path, &buf)
		req.Header.Set("Authorization", "Bearer "+bootAuth.AccessToken)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s error: %v", method, path, err)
		}
		defer r.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(r.Body).Decode(&out)
		return r.StatusCode, out
	}

	// 5. Single-query GET /api/v1/bootstrap returns clean zero-seed harbour (demoMode=false, 0 fake records) + weak ETag
	bootReq1, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/bootstrap", nil)
	bootReq1.Header.Set("Authorization", "Bearer "+bootAuth.AccessToken)
	bootResp1, err := http.DefaultClient.Do(bootReq1)
	if err != nil {
		t.Fatalf("GET /api/v1/bootstrap error: %v", err)
	}
	etag1 := bootResp1.Header.Get("ETag")
	var boot map[string]any
	_ = json.NewDecoder(bootResp1.Body).Decode(&boot)
	_ = bootResp1.Body.Close()
	if bootResp1.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/bootstrap status=%d body=%v", bootResp1.StatusCode, boot)
	}
	if !strings.HasPrefix(etag1, `W/"`) {
		t.Fatalf("expected weak ETag on GET /api/v1/bootstrap, got %q", etag1)
	}
	if boot["demoMode"] != false {
		t.Fatalf("expected demoMode=false, got %v", boot["demoMode"])
	}
	if len(boot["species"].([]any)) != 0 || len(boot["lots"].([]any)) != 0 || len(boot["buyers"].([]any)) != 0 {
		t.Fatalf("expected zero seeded records in fresh harbour, got species=%d lots=%d buyers=%d",
			len(boot["species"].([]any)), len(boot["lots"].([]any)), len(boot["buyers"].([]any)))
	}

	// Repeat GET /api/v1/bootstrap with matching If-None-Match returns 304 Not Modified
	bootReq304, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/bootstrap", nil)
	bootReq304.Header.Set("Authorization", "Bearer "+bootAuth.AccessToken)
	bootReq304.Header.Set("If-None-Match", etag1)
	bootResp304, err := http.DefaultClient.Do(bootReq304)
	if err != nil {
		t.Fatalf("GET /api/v1/bootstrap (304) error: %v", err)
	}
	_ = bootResp304.Body.Close()
	if bootResp304.StatusCode != http.StatusNotModified {
		t.Fatalf("expected 304 Not Modified for matching ETag %s, got %d", etag1, bootResp304.StatusCode)
	}

	// 5b. Enriched GET /api/v1/tenants returns activeUsersCount >= 1 and SaaS plan fee in one query
	stTen, tenBody := authReq(http.MethodGet, "/api/v1/tenants", nil)
	if stTen != http.StatusOK {
		t.Fatalf("GET /api/v1/tenants status=%d body=%v", stTen, tenBody)
	}
	tenList, _ := tenBody["tenants"].([]any)
	if len(tenList) != 1 {
		t.Fatalf("expected 1 tenant, got %d", len(tenList))
	}
	ten0 := tenList[0].(map[string]any)
	if cnt, _ := ten0["activeUsersCount"].(float64); cnt < 1 {
		t.Fatalf("expected activeUsersCount >= 1, got %v", ten0["activeUsersCount"])
	}
	if fee, _ := ten0["saasMonthlyFeePaise"].(string); fee == "" {
		t.Fatalf("expected non-empty saasMonthlyFeePaise, got %v", ten0)
	}

	// 6. Create real masterdata & verify bootstrap ETag invalidation + single-query buyer summary & fisher passbook
	stSp, sp := authReq(http.MethodPost, "/api/v1/masterdata/species", map[string]any{
		"code": "KGM", "nameEn": "King Mackerel", "nameMl": "നെയ്മീൻ", "floorPricePaisePerKg": 55000, "exportEligible": true,
	})
	if stSp != http.StatusCreated {
		t.Fatalf("create species status=%d", stSp)
	}

	// Mutating write must invalidate the cached bootstrap response and yield a new ETag (200 OK, not 304)
	bootReqAfterWrite, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/bootstrap", nil)
	bootReqAfterWrite.Header.Set("Authorization", "Bearer "+bootAuth.AccessToken)
	bootReqAfterWrite.Header.Set("If-None-Match", etag1)
	bootRespAfterWrite, err := http.DefaultClient.Do(bootReqAfterWrite)
	if err != nil {
		t.Fatalf("GET /api/v1/bootstrap after write error: %v", err)
	}
	etag2 := bootRespAfterWrite.Header.Get("ETag")
	_ = bootRespAfterWrite.Body.Close()
	if bootRespAfterWrite.StatusCode != http.StatusOK || etag2 == "" || etag2 == etag1 {
		t.Fatalf("expected 200 OK with new ETag after write, got status=%d etag1=%q etag2=%q",
			bootRespAfterWrite.StatusCode, etag1, etag2)
	}

	stSoc, soc := authReq(http.MethodPost, "/api/v1/societies", map[string]any{
		"nameEn": "Beypore Fishermen Cooperative", "regNo": "REG-BYP-01",
	})
	if stSoc != http.StatusCreated {
		t.Fatalf("create society status=%d body=%v", stSoc, soc)
	}
	stFi, fisher := authReq(http.MethodPost, "/api/v1/masterdata/fishermen", map[string]any{
		"fullName": "Kunjumon Thomas", "phoneE164": "+919847100010", "welfareBoardNo": "KFWB-BYP-01", "coopSocietyId": soc["societyId"],
	})
	if stFi != http.StatusCreated {
		t.Fatalf("create fisherman status=%d body=%v", stFi, fisher)
	}
	stBy, buyer := authReq(http.MethodPost, "/api/v1/masterdata/buyers", map[string]any{
		"buyerName": "Malabar Sea Exports", "paddleNo": 101, "approvedCreditPaise": 5000000,
	})
	if stBy != http.StatusCreated {
		t.Fatalf("create buyer status=%d body=%v", stBy, buyer)
	}

	buyerID, _ := buyer["buyerId"].(string)
	fisherID, _ := fisher["fishermanId"].(string)
	speciesID, _ := sp["speciesId"].(string)

	// 7. Verify GET /api/v1/lots/open includes PARTIALLY_SOLD lots and supports keyset cursor pagination
	stV, vessel := authReq(http.MethodPost, "/api/v1/vessels", map[string]any{
		"registrationNo": "KL-11-BYP-01", "vesselNameEn": "Sea Star", "ownerFishermanId": fisherID,
	})
	if stV != http.StatusCreated {
		t.Fatalf("create vessel status=%d body=%v", stV, vessel)
	}
	stFl, floor := authReq(http.MethodPost, "/api/v1/auction/floors", map[string]any{
		"floorCode": "FL-A", "nameEn": "Main Wharf Floor",
	})
	if stFl != http.StatusCreated {
		t.Fatalf("create floor status=%d body=%v", stFl, floor)
	}
	stLic, lic := authReq(http.MethodPost, "/api/v1/auctioneer-licences", map[string]any{
		"auctioneerUserId": bootAuth.User.UserID, "licenceNo": "BYP-LIC-01", "validFrom": "2026-01-01", "validUntil": "2026-12-31",
	})
	if stLic != http.StatusCreated {
		t.Fatalf("create licence status=%d body=%v", stLic, lic)
	}

	stL1, lot1 := authReq(http.MethodPost, "/api/v1/lots", map[string]any{
		"vesselId": vessel["vesselId"], "speciesId": speciesID, "totalBoxes": 10, "netGrams": 100000, "coreTempC": 2.0,
	})
	if stL1 != http.StatusCreated {
		t.Fatalf("weigh lot1 status=%d body=%v", stL1, lot1)
	}
	lot1ID := lot1["lotId"].(string)
	if st, body := authReq(http.MethodPost, "/api/v1/lots/"+lot1ID+"/inspect", map[string]any{"grade": "A_EXPORT"}); st != http.StatusOK {
		t.Fatalf("inspect lot1 status=%d body=%v", st, body)
	}
	if st, body := authReq(http.MethodPost, "/api/v1/auction/floors/"+floor["floorId"].(string)+"/active-lot", map[string]any{
		"lotId": lot1ID, "auctionMode": "PHYSICAL_SHOUT",
	}); st != http.StatusOK {
		t.Fatalf("set active lot status=%d body=%v", st, body)
	}
	stFlView, flView := authReq(http.MethodGet, "/api/v1/auction/floor?floorId="+floor["floorId"].(string), nil)
	if stFlView != http.StatusOK {
		t.Fatalf("get floor view status=%d body=%v", stFlView, flView)
	}
	// Partially sell 4 of 10 boxes -> PARTIALLY_SOLD
	if st, body := authReq(http.MethodPost, "/api/v1/lots/"+lot1ID+"/allocate", map[string]any{
		"floorId": floor["floorId"], "auctioneerLicenceId": lic["licenceId"], "buyerId": buyerID,
		"boxesAllocated": 4, "pricePerKgPaise": 55000, "fencingToken": flView["fencingToken"], "idempotencyKey": "partial-open-lot-test",
	}); st != http.StatusCreated {
		t.Fatalf("partial allocate lot1 status=%d body=%v", st, body)
	}

	// Second open lot for cursor pagination check
	stL2, lot2 := authReq(http.MethodPost, "/api/v1/lots", map[string]any{
		"vesselId": vessel["vesselId"], "speciesId": speciesID, "totalBoxes": 6, "netGrams": 60000, "coreTempC": 2.1,
	})
	if stL2 != http.StatusCreated {
		t.Fatalf("weigh lot2 status=%d body=%v", stL2, lot2)
	}
	lot2ID := lot2["lotId"].(string)

	stOpenAll, openAll := authReq(http.MethodGet, "/api/v1/lots/open?limit=100", nil)
	if stOpenAll != http.StatusOK {
		t.Fatalf("GET /api/v1/lots/open status=%d body=%v", stOpenAll, openAll)
	}
	openLots := openAll["items"].([]any)
	if len(openLots) != 2 {
		t.Fatalf("expected 2 open lots (including PARTIALLY_SOLD), got %d: %v", len(openLots), openLots)
	}
	sawPartial := false
	for _, item := range openLots {
		m := item.(map[string]any)
		if m["lot_id"] == lot1ID && m["status"] == "PARTIALLY_SOLD" {
			sawPartial = true
		}
	}
	if !sawPartial {
		t.Fatalf("expected lot1 (%s) with PARTIALLY_SOLD in /api/v1/lots/open, got %v", lot1ID, openLots)
	}

	// Keyset cursor pagination: page 1 (limit=1) -> nextCursor -> page 2 (limit=1)
	stP1, p1 := authReq(http.MethodGet, "/api/v1/lots/open?limit=1", nil)
	if stP1 != http.StatusOK || p1["hasMore"] != true {
		t.Fatalf("expected page 1 hasMore=true, got status=%d body=%v", stP1, p1)
	}
	nextCursor, _ := p1["nextCursor"].(string)
	if nextCursor == "" {
		t.Fatalf("expected non-empty nextCursor on page 1, got %v", p1)
	}
	p1ID := p1["items"].([]any)[0].(map[string]any)["lot_id"].(string)

	stP2, p2 := authReq(http.MethodGet, "/api/v1/lots/open?limit=1&cursor="+nextCursor, nil)
	if stP2 != http.StatusOK || p2["hasMore"] != false {
		t.Fatalf("expected page 2 hasMore=false, got status=%d body=%v", stP2, p2)
	}
	p2Lots := p2["items"].([]any)
	if len(p2Lots) != 1 {
		t.Fatalf("expected 1 lot on page 2, got %d", len(p2Lots))
	}
	p2ID := p2Lots[0].(map[string]any)["lot_id"].(string)
	if p1ID == p2ID || (p1ID != lot1ID && p1ID != lot2ID) || (p2ID != lot1ID && p2ID != lot2ID) {
		t.Fatalf("unexpected keyset pagination results: p1=%s p2=%s (expected %s and %s)", p1ID, p2ID, lot1ID, lot2ID)
	}

	for _, ep := range []string{
		"/api/v1/auth/profile",
		"/api/v1/lots/open?limit=100",
		"/api/v1/auction/floor",
		"/api/v1/buyers/" + buyerID + "/summary?limit=100",
		"/api/v1/fishers/" + fisherID + "/passbook?limit=100",
		"/api/v1/beneficiary-bank-accounts",
		"/api/v1/bonus-escrow-releases",
		"/api/v1/notifications/templates",
		"/api/v1/gst-documents",
	} {
		st, body := authReq(http.MethodGet, ep, nil)
		if st != http.StatusOK {
			t.Fatalf("GET %s expected 200, got %d: %v", ep, st, body)
		}
	}
}
