package httpserver_test

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/harbouros/backend/internal/config"
	"github.com/harbouros/backend/internal/httpserver"
	"github.com/harbouros/backend/internal/testdb"
)

func TestFrontendContractsAndNumericStringCoercion(t *testing.T) {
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

	// Bootstrap first harbour with numeric-looking supervisor PIN (leading zero must stay string!)
	bootPayload := `{
		"harbourNameEn": "Munambam Harbour",
		"harbourNameMl": "മുനമ്പം ഹാർബർ",
		"shortCode": "MNB",
		"adminFullName": "Suresh Menon",
		"adminPhoneE164": "+919847200001",
		"supervisorPin": "012345"
	}`
	resp, err := http.Post(ts.URL+"/api/v1/setup/bootstrap", "application/json", bytes.NewBufferString(bootPayload))
	if err != nil || resp.StatusCode != http.StatusCreated {
		t.Fatalf("bootstrap failed: err=%v status=%v", err, resp)
	}
	var boot struct {
		AccessToken string `json:"accessToken"`
		User        struct {
			UserID   string `json:"userId"`
			TenantID string `json:"tenantId"`
		} `json:"user"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&boot)
	_ = resp.Body.Close()
	if boot.AccessToken == "" {
		t.Fatal("missing access token after bootstrap")
	}

	reqJSON := func(method, path string, body any) (int, map[string]any) {
		t.Helper()
		var buf bytes.Buffer
		if body != nil {
			_ = json.NewEncoder(&buf).Encode(body)
		}
		req, _ := http.NewRequest(method, ts.URL+path, &buf)
		req.Header.Set("Authorization", "Bearer "+boot.AccessToken)
		req.Header.Set("Accept", "application/json")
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

	// 1. GET /api/v1/metrics negotiates JSON vs Prometheus text
	stMet, metJSON := reqJSON(http.MethodGet, "/api/v1/metrics", nil)
	if stMet != http.StatusOK || metJSON["scaleProfile"] == nil || metJSON["dbProtection"] == nil || metJSON["queryExecutionSeries"] == nil {
		t.Fatalf("GET /api/v1/metrics JSON contract broken: status=%d body=%v", stMet, metJSON)
	}
	promReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/metrics", nil)
	promReq.Header.Set("Authorization", "Bearer "+boot.AccessToken)
	promResp, err := http.DefaultClient.Do(promReq)
	if err != nil || promResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/metrics Prometheus failed: err=%v resp=%v", err, promResp)
	}
	promBody, _ := io.ReadAll(promResp.Body)
	_ = promResp.Body.Close()
	if !strings.Contains(string(promBody), "harbouros_http_requests_total") {
		t.Fatalf("expected Prometheus text metrics, got: %s", string(promBody))
	}

	// 2. Fisherman creation WITHOUT coopSocietyId auto-creates/resolves primary society
	stFish, fish := reqJSON(http.MethodPost, "/api/v1/masterdata/fishermen", map[string]any{
		"fullName":       "Antony Xavier",
		"phoneE164":      "+919847200011",
		"welfareBoardNo": "KFWB-MNB-11",
	})
	if stFish != http.StatusCreated {
		t.Fatalf("fisherman without coopSocietyId failed: status=%d body=%v", stFish, fish)
	}
	fishID := fish["fishermanId"].(string)

	// 3. Species & Buyer creation with BigInt string values (matching frontend apiRequest payloads)
	stSp, sp := reqJSON(http.MethodPost, "/api/v1/masterdata/species", map[string]any{
		"code":                 "SRF",
		"nameEn":               "Seer Fish",
		"nameMl":               "നെയ്മീൻ",
		"floorPricePaisePerKg": "60000",
		"exportEligible":       true,
	})
	if stSp != http.StatusCreated {
		t.Fatalf("species with string floorPricePaisePerKg failed: status=%d body=%v", stSp, sp)
	}
	spID := sp["speciesId"].(string)

	stBy, by := reqJSON(http.MethodPost, "/api/v1/masterdata/buyers", map[string]any{
		"buyerName":           "Cochin Marine Traders",
		"paddleNo":            "202",
		"approvedCreditPaise": "9000000",
	})
	if stBy != http.StatusCreated {
		t.Fatalf("buyer with string approvedCreditPaise failed: status=%d body=%v", stBy, by)
	}
	buyerID := by["buyerId"].(string)

	stV, ves := reqJSON(http.MethodPost, "/api/v1/masterdata/vessels", map[string]any{
		"registrationNo":   "KL-07-MNB-22",
		"vesselNameEn":     "Ocean Pride",
		"ownerFishermanId": fishID,
	})
	if stV != http.StatusCreated {
		t.Fatalf("vessel create failed: status=%d body=%v", stV, ves)
	}
	vesselID := ves["vesselId"].(string)

	stLic, lic := reqJSON(http.MethodPost, "/api/v1/masterdata/licences", map[string]any{
		"auctioneerName": "Rajan Nair",
		"licenceNo":      "MNB-AUC-01",
		"validFrom":      "2026-01-01",
		"validUntil":     "2026-12-31",
	})
	if stLic != http.StatusCreated {
		t.Fatalf("licence create failed: status=%d body=%v", stLic, lic)
	}
	licID := lic["licenceId"].(string)

	stFl, fl := reqJSON(http.MethodPost, "/api/v1/auction/floors", map[string]any{
		"floorCode": "WHARF-1",
		"nameEn":    "Main Auction Hall",
	})
	if stFl != http.StatusCreated {
		t.Fatalf("floor create failed: status=%d body=%v", stFl, fl)
	}
	floorID := fl["floorId"].(string)

	// 4. Weigh lot with string netGrams (frontend sends BigInt.toString())
	stLot, lot := reqJSON(http.MethodPost, "/api/v1/lots", map[string]any{
		"vesselId":   vesselID,
		"speciesId":  spID,
		"totalBoxes": 5,
		"netGrams":   "125000",
		"coreTempC":  1.8,
	})
	if stLot != http.StatusCreated {
		t.Fatalf("weigh lot with string netGrams failed: status=%d body=%v", stLot, lot)
	}
	lotID := lot["lotId"].(string)

	// 5. AI Advisory + Inspect returns grade field
	stAI, aiRes := reqJSON(http.MethodPost, "/api/v1/lots/"+lotID+"/ai-assist", map[string]any{})
	if stAI != http.StatusOK || aiRes["suggestedGrade"] != "A_EXPORT" {
		t.Fatalf("ai-assist failed: status=%d body=%v", stAI, aiRes)
	}
	stInsp, inspRes := reqJSON(http.MethodPost, "/api/v1/lots/"+lotID+"/inspect", map[string]any{"grade": "A_EXPORT"})
	if stInsp != http.StatusOK || inspRes["grade"] != "A_EXPORT" {
		t.Fatalf("inspect lot missing grade alias: status=%d body=%v", stInsp, inspRes)
	}

	// 6. Broadcast lot returns flat LiveAuctionFloorView, allocate accepts boxesRequested + string pricePerKgPaise
	stAct, actFloor := reqJSON(http.MethodPost, "/api/v1/auction/floor/active-lot", map[string]any{
		"floorId": floorID, "lotId": lotID, "auctionMode": "PHYSICAL_SHOUT",
	})
	if stAct != http.StatusOK || actFloor["activeLotId"] != lotID || actFloor["bids"] == nil {
		t.Fatalf("active-lot flat view broken: status=%d body=%v", stAct, actFloor)
	}
	stAlloc, alloc := reqJSON(http.MethodPost, "/api/v1/lots/"+lotID+"/allocate", map[string]any{
		"floorId":             floorID,
		"auctioneerLicenceId": licID,
		"buyerId":             buyerID,
		"boxesRequested":      2,
		"pricePerKgPaise":     "62000",
		"fencingToken":        actFloor["fencingToken"],
		"idempotencyKey":      "alloc-frontend-contract-1",
	})
	if stAlloc != http.StatusCreated {
		t.Fatalf("allocate with boxesRequested/string price failed: status=%d body=%v", stAlloc, alloc)
	}
	if int(alloc["remainingBoxes"].(float64)) != 3 {
		t.Fatalf("expected remainingBoxes=3, got %v", alloc["remainingBoxes"])
	}

	// 7. Verify previously crashing panels return exact required contracts
	stBank, bankBody := reqJSON(http.MethodGet, "/api/v1/beneficiary-bank-accounts", nil)
	if stBank != http.StatusOK || bankBody["items"] == nil {
		t.Fatalf("bank-accounts missing items: status=%d body=%v", stBank, bankBody)
	}
	stMig, migBody := reqJSON(http.MethodGet, "/api/v1/governance/migrations", nil)
	if stMig != http.StatusOK || migBody["migrations"] == nil || migBody["journalBalanceAudit"] == nil {
		t.Fatalf("governance/migrations missing fields: status=%d body=%v", stMig, migBody)
	}
	stBon, bonBody := reqJSON(http.MethodGet, "/api/v1/bonus-escrow-releases", nil)
	if stBon != http.StatusOK || bonBody["schedule"] == nil || bonBody["eligibleSummary"] == nil || bonBody["runs"] == nil {
		t.Fatalf("bonus-escrow-releases missing contract keys: status=%d body=%v", stBon, bonBody)
	}
	stRep, repBody := reqJSON(http.MethodGet, "/api/v1/reports/statutory-apportionment", nil)
	if stRep != http.StatusOK || repBody["headers"] == nil || repBody["rows"] == nil {
		t.Fatalf("reports/statutory-apportionment broken: status=%d body=%v", stRep, repBody)
	}
	stArc, arcBody := reqJSON(http.MethodGet, "/api/v1/governance/audit-archive", nil)
	if stArc != http.StatusOK || arcBody["ledgerIntegrity"] == nil || arcBody["integritySeal"] == nil {
		t.Fatalf("audit-archive missing integrity fields: status=%d body=%v", stArc, arcBody)
	}
	stTbPost, tbSaved := reqJSON(http.MethodPost, "/api/v1/governance/trawl-ban", map[string]any{
		"seasonLabel": "Monsoon 2026", "startsOn": "2026-06-09", "endsOn": "2026-07-31",
	})
	if stTbPost != http.StatusCreated || tbSaved["window_id"] == nil {
		t.Fatalf("POST trawl-ban failed: status=%d body=%v", stTbPost, tbSaved)
	}
	stTrip, tripSaved := reqJSON(http.MethodPost, "/api/v1/trip-settlements", map[string]any{
		"vesselId": vesselID, "netProceedsPaise": "200000", "dieselPaise": "40000",
		"icePaise": "10000", "boatSharePct": 40, "crewCount": 6,
	})
	if stTrip != http.StatusCreated || tripSaved["trip_settlement_id"] == nil || tripSaved["per_crew_share_paise"] != "15000" {
		t.Fatalf("POST trip-settlements failed: status=%d body=%v", stTrip, tripSaved)
	}
	stUsers, usersBody := reqJSON(http.MethodGet, "/api/v1/admin/users", nil)
	if stUsers != http.StatusOK || usersBody["users"] == nil {
		t.Fatalf("GET admin/users failed: status=%d body=%v", stUsers, usersBody)
	}
	stBench, benchBody := reqJSON(http.MethodGet, "/api/v1/benchmarks/harbours", nil)
	if stBench != http.StatusOK || benchBody["benchmarks"] == nil {
		t.Fatalf("GET benchmarks/harbours failed: status=%d body=%v", stBench, benchBody)
	}
	if bList, ok := benchBody["benchmarks"].([]any); ok && len(bList) > 0 {
		first := bList[0].(map[string]any)
		if _, isNum := first["dailyClearingLakhsInr"].(float64); !isNum {
			t.Fatalf("dailyClearingLakhsInr must be numeric float64, got %T (%v)", first["dailyClearingLakhsInr"], first["dailyClearingLakhsInr"])
		}
		if _, isNum := first["floorCompliancePct"].(float64); !isNum {
			t.Fatalf("floorCompliancePct must be numeric float64, got %T (%v)", first["floorCompliancePct"], first["floorCompliancePct"])
		}
	}
}

