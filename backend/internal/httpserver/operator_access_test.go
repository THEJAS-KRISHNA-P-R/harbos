package httpserver_test

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/modules/tenancy"
	"github.com/harbouros/backend/internal/testdb"
)

func setupOperatorAccessFixture(t *testing.T) (http.Handler, *testdb.Harness, string, string, string, string, string, *time.Time, func(time.Duration)) {
	t.Helper()
	h := testdb.New(t)
	srv, nowPtr, mu := newTestServer(t, h)
	advance := func(d time.Duration) {
		mu.Lock()
		*nowPtr = nowPtr.Add(d)
		mu.Unlock()
	}
	handler := srv.Handler()
	ctx := context.Background()

	if _, err := srv.Tenancy.BootstrapSuperAdmin(ctx, tenancy.BootstrapAdminInput{
		PhoneE164: "+919822000001", FullName: "Platform Super Admin",
	}); err != nil {
		t.Fatalf("bootstrap super admin: %v", err)
	}
	superTok, _ := loginViaOTP(t, handler, "+919822000001")

	_, tenA := doJSON(t, handler, http.MethodPost, "/api/v1/tenants", superTok, map[string]any{
		"shortCode": "OAA", "slug": "oa-alpha", "nameEn": "Alpha Harbour", "timezone": "Asia/Kolkata",
		"gstin": "32AABCA1111K1ZB", "stateCode": "32", "monthlyFeePaise": 2500000,
	})
	tenAID := tenA["tenantId"].(string)

	// Narrow onboarding exception: creating the FIRST HARBOUR_ADMIN requires no grant.
	if code, body := doJSON(t, handler, http.MethodPost, "/api/v1/tenants/"+tenAID+"/users", superTok, map[string]any{
		"phoneE164": "+919822000002", "fullName": "Alpha Harbour Admin", "role": "HARBOUR_ADMIN",
	}); code != http.StatusCreated {
		t.Fatalf("expected onboarding exception to allow first HARBOUR_ADMIN, got %d %v", code, body)
	}
	adminATok, _ := loginViaOTP(t, handler, "+919822000002")

	// Once a HARBOUR_ADMIN exists, creating a second user without MASTERDATA_WRITE MUST be denied.
	if code, body := doJSON(t, handler, http.MethodPost, "/api/v1/tenants/"+tenAID+"/users", superTok, map[string]any{
		"phoneE164": "+919822000003", "fullName": "Blocked Second User", "role": "ACCOUNTANT",
	}); code != http.StatusForbidden {
		t.Fatalf("expected 403 once tenant has active HARBOUR_ADMIN, got %d %v", code, body)
	}

	_, tenB := doJSON(t, handler, http.MethodPost, "/api/v1/tenants", superTok, map[string]any{
		"shortCode": "OAB", "slug": "oa-beta", "nameEn": "Beta Harbour", "timezone": "Asia/Kolkata",
		"gstin": "32AABCB2222K1ZB", "stateCode": "32", "monthlyFeePaise": 2500000,
	})
	tenBID := tenB["tenantId"].(string)
	_, _ = doJSON(t, handler, http.MethodPost, "/api/v1/tenants/"+tenBID+"/users", superTok, map[string]any{
		"phoneE164": "+919822000004", "fullName": "Beta Harbour Admin", "role": "HARBOUR_ADMIN",
	})
	adminBTok, _ := loginViaOTP(t, handler, "+919822000004")

	// Switch SUPER_ADMIN context to Tenant A.
	if code, sw := doJSON(t, handler, http.MethodPost, "/api/v1/auth/tenant-switch", superTok, map[string]any{
		"tenantId": tenAID,
	}); code != http.StatusOK {
		t.Fatalf("tenant-switch failed: %d %v", code, sw)
	} else {
		superTok = sw["accessToken"].(string)
	}

	return handler, h, superTok, adminATok, adminBTok, tenAID, tenBID, nowPtr, advance
}

func requestAndApproveGrant(t *testing.T, handler http.Handler, superTok, adminTok, tenantID, scope string, durMin int) string {
	t.Helper()
	code, reqBody := doJSON(t, handler, http.MethodPost, "/api/v1/access-grants", superTok, map[string]any{
		"tenantId":  tenantID,
		"scope":     scope,
		"reason":    "Investigating harbour reconciliation ticket for verification.",
		"ticketRef": "SUP-1042",
	})
	if code != http.StatusCreated {
		t.Fatalf("request grant %s failed: %d %v", scope, code, reqBody)
	}
	grantID := reqBody["id"].(string)

	sCode, stepBody := doJSON(t, handler, http.MethodPost, "/api/v1/access-grants/"+grantID+"/step-up-otp", adminTok, map[string]any{})
	if sCode != http.StatusOK {
		t.Fatalf("step-up otp failed: %d %v", sCode, stepBody)
	}
	challengeID, _ := stepBody["challengeId"].(string)
	otp, _ := stepBody["devOtp"].(string)

	dCode, dBody := doJSON(t, handler, http.MethodPost, "/api/v1/access-grants/"+grantID+"/decision", adminTok, map[string]any{
		"approve":         true,
		"durationMinutes": durMin,
		"challengeId":     challengeID,
		"otp":             otp,
	})
	if dCode != http.StatusOK {
		t.Fatalf("approve grant %s failed: %d %v", scope, dCode, dBody)
	}
	return grantID
}

// TestOperatorAccess_GrantMatrixAndNoBreakGlass verifies:
// - Without grant: all TENANT-DATA-READ / MASTERDATA_WRITE / LOT_WRITE / LEDGER_WRITE routes return 403.
// - Bootstrap returns shell-only metadata without DATA_READ.
// - governance/migrations omits journalBalanceAudit without DATA_READ.
// - DATA_READ grants reads only; never permits writes.
// - Active grant on Tenant A never permits /api/v1/tenants/{tenB}/export.
// - Every action under a grant records core.audit_logs.grant_id.
// - Mid-session revoke takes effect on the very next request (zero cache/JWT).
// - Expiry blocks immediately on the next request.
func TestOperatorAccess_GrantMatrixAndNoBreakGlass(t *testing.T) {
	handler, h, superTok, adminATok, _, tenAID, tenBID, _, advance := setupOperatorAccessFixture(t)

	// 1. No grant: shell-only bootstrap, no journalBalanceAudit, 403 on tenant data routes.
	if code, boot := doJSON(t, handler, http.MethodGet, "/api/v1/bootstrap", superTok, nil); code != http.StatusOK {
		t.Fatalf("bootstrap failed: %d %v", code, boot)
	} else if boot["operatorAccessRequired"] != true {
		t.Fatalf("expected operatorAccessRequired=true without grant, got %v", boot["operatorAccessRequired"])
	}
	if code, migs := doJSON(t, handler, http.MethodGet, "/api/v1/governance/migrations", superTok, nil); code != http.StatusOK {
		t.Fatalf("governance/migrations failed: %d %v", code, migs)
	} else if arr, ok := migs["journalBalanceAudit"].([]any); ok && len(arr) != 0 {
		t.Fatalf("expected empty journalBalanceAudit without DATA_READ grant, got %d items", len(arr))
	}

	deniedCases := []struct {
		method string
		path   string
		body   map[string]any
	}{
		{http.MethodGet, "/api/v1/species", nil},
		{http.MethodGet, "/api/v1/lots", nil},
		{http.MethodGet, "/api/v1/operators", nil},
		{http.MethodGet, "/api/v1/ledger/journals", nil},
		{http.MethodGet, "/api/v1/tenants/" + tenAID + "/export", nil},
		{http.MethodPost, "/api/v1/species", map[string]any{"code": "NO1", "nameEn": "Blocked", "floorPricePaisePerKg": 10000}},
		{http.MethodPost, "/api/v1/lots", map[string]any{"vesselId": "v", "speciesId": "s", "totalBoxes": 1, "netGrams": 1000}},
		{http.MethodPost, "/api/v1/ledger/reversals", map[string]any{"originalJournalId": "j", "reasonNote": "blocked"}},
		{http.MethodPost, "/api/v1/beneficiaries/bank-accounts", map[string]any{"ownerKind": "FISHERMAN", "ownerId": "f", "accountNo": "1234567890", "ifsc": "SBIN0000001"}},
	}
	for _, tc := range deniedCases {
		code, body := doJSON(t, handler, tc.method, tc.path, superTok, tc.body)
		if code != http.StatusForbidden {
			t.Errorf("no-grant %s %s: got %d (%v), want 403", tc.method, tc.path, code, body)
		}
	}

	// 2. Grant DATA_READ on Tenant A -> reads succeed, writes still 403, Tenant B export still 403.
	readGrantID := requestAndApproveGrant(t, handler, superTok, adminATok, tenAID, "DATA_READ", 30)
	if code, body := doJSON(t, handler, http.MethodGet, "/api/v1/species", superTok, nil); code != http.StatusOK {
		t.Fatalf("DATA_READ GET /species expected 200, got %d %v", code, body)
	}
	if code, body := doJSON(t, handler, http.MethodGet, "/api/v1/tenants/"+tenAID+"/export", superTok, nil); code != http.StatusOK {
		t.Fatalf("DATA_READ GET /tenants/A/export expected 200, got %d %v", code, body)
	}
	if code, body := doJSON(t, handler, http.MethodGet, "/api/v1/tenants/"+tenBID+"/export", superTok, nil); code != http.StatusForbidden {
		t.Fatalf("Tenant A DATA_READ must NEVER allow Tenant B export, got %d %v", code, body)
	}
	if code, body := doJSON(t, handler, http.MethodPost, "/api/v1/species", superTok, map[string]any{
		"code": "NO2", "nameEn": "WriteBlocked", "floorPricePaisePerKg": 10000,
	}); code != http.StatusForbidden {
		t.Fatalf("DATA_READ must NEVER grant MASTERDATA_WRITE, got %d %v", code, body)
	}

	// Active banner visible to tenant user during active grant.
	if code, banner := doJSON(t, handler, http.MethodGet, "/api/v1/access-grants/active-banner", adminATok, nil); code != http.StatusOK {
		t.Fatalf("active-banner failed: %d %v", code, banner)
	} else if list, ok := banner["activeGrants"].([]any); !ok || len(list) != 1 {
		t.Fatalf("expected 1 active grant in banner, got %v", banner["activeGrants"])
	}

	// 3. Grant MASTERDATA_WRITE -> mutation succeeds and writes core.audit_logs.grant_id.
	writeGrantID := requestAndApproveGrant(t, handler, superTok, adminATok, tenAID, "MASTERDATA_WRITE", 15)
	if code, body := doJSON(t, handler, http.MethodPost, "/api/v1/species", superTok, map[string]any{
		"code": "SEER1", "nameEn": "Seer Fish", "floorPricePaisePerKg": 65000,
	}); code != http.StatusCreated {
		t.Fatalf("MASTERDATA_WRITE POST /species expected 201, got %d %v", code, body)
	}

	// Verify audit_logs.grant_id populated for both DATA_EXPORTED and SPECIES_CREATED.
	var exportCount, speciesCount int
	if err := h.Pools.WithPlatform(context.Background(), true, func(tx pgx.Tx) error {
		if err := tx.QueryRow(context.Background(), `
			SELECT COUNT(*) FROM core.audit_logs
			WHERE tenant_id = $1 AND grant_id = $2 AND action_code = 'DATA_EXPORTED'
		`, tenAID, readGrantID).Scan(&exportCount); err != nil {
			return err
		}
		return tx.QueryRow(context.Background(), `
			SELECT COUNT(*) FROM core.audit_logs
			WHERE tenant_id = $1 AND grant_id = $2 AND action_code = 'SPECIES_CREATED'
		`, tenAID, writeGrantID).Scan(&speciesCount)
	}); err != nil {
		t.Fatalf("query audit_logs.grant_id: %v", err)
	}
	if exportCount < 1 || speciesCount < 1 {
		t.Fatalf("expected grant_id in audit_logs (export=%d species=%d)", exportCount, speciesCount)
	}

	// 4. Mid-session revoke takes effect on the very next request.
	if code, body := doJSON(t, handler, http.MethodPost, "/api/v1/access-grants/"+writeGrantID+"/revoke", adminATok, map[string]any{}); code != http.StatusOK {
		t.Fatalf("revoke failed: %d %v", code, body)
	}
	if code, body := doJSON(t, handler, http.MethodPost, "/api/v1/species", superTok, map[string]any{
		"code": "AFTERREV", "nameEn": "After Revoke", "floorPricePaisePerKg": 12000,
	}); code != http.StatusForbidden {
		t.Fatalf("revoked grant MUST return 403 on next request, got %d %v", code, body)
	}

	// 5. Expiry blocks on the next request without waiting for JWT expiration.
	advance(31 * time.Minute)
	if code, body := doJSON(t, handler, http.MethodGet, "/api/v1/species", superTok, nil); code != http.StatusForbidden {
		t.Fatalf("expired DATA_READ grant MUST return 403, got %d %v", code, body)
	}
}

// TestOperatorAccess_StepUpOTPFreshnessRejectsStaleOTP verifies that a step-up OTP older than 5m is rejected.
func TestOperatorAccess_StepUpOTPFreshnessRejectsStaleOTP(t *testing.T) {
	handler, _, superTok, adminATok, _, tenAID, _, _, advance := setupOperatorAccessFixture(t)

	code, reqBody := doJSON(t, handler, http.MethodPost, "/api/v1/access-grants", superTok, map[string]any{
		"tenantId":  tenAID,
		"scope":     "DATA_READ",
		"reason":    "Testing step-up OTP freshness window enforcement.",
		"ticketRef": "SUP-1099",
	})
	if code != http.StatusCreated {
		t.Fatalf("request grant failed: %d %v", code, reqBody)
	}
	grantID := reqBody["id"].(string)

	sCode, stepBody := doJSON(t, handler, http.MethodPost, "/api/v1/access-grants/"+grantID+"/step-up-otp", adminATok, map[string]any{})
	if sCode != http.StatusOK {
		t.Fatalf("step-up otp failed: %d %v", sCode, stepBody)
	}
	challengeID := stepBody["challengeId"].(string)
	otp := stepBody["devOtp"].(string)

	advance(6 * time.Minute)
	dCode, dBody := doJSON(t, handler, http.MethodPost, "/api/v1/access-grants/"+grantID+"/decision", adminATok, map[string]any{
		"approve":         true,
		"durationMinutes": 30,
		"challengeId":     challengeID,
		"otp":             otp,
	})
	if dCode != http.StatusUnauthorized && dCode != http.StatusForbidden {
		t.Fatalf("stale step-up OTP (>5m) MUST be rejected, got %d %v", dCode, dBody)
	}
}

// TestOnboarding_MasterdataCSVDryRunIncludesLicences verifies validate-only CSV dryRun for licences
// including Act 16 s.5 > 1 year rejection and zero writes during dryRun.
func TestOnboarding_MasterdataCSVDryRunIncludesLicences(t *testing.T) {
	handler, _, _, adminATok, _, _, _, _, _ := setupOperatorAccessFixture(t)

	csvText := "auctioneerUserId,auctioneerName,licenceNo,validFrom,validUntil\n" +
		"usr-auc-1,Valid Auctioneer,LIC-KL-001,2026-04-01,2027-03-31\n" +
		"usr-auc-2,Too Long Term,LIC-KL-002,2026-04-01,2027-06-01\n" +
		",Missing User,LIC-KL-003,2026-04-01,2027-03-31\n"

	code, res := doJSON(t, handler, http.MethodPost, "/api/v1/masterdata/import/licences", adminATok, map[string]any{
		"csvText": csvText,
		"dryRun":  true,
	})
	if code != http.StatusOK {
		t.Fatalf("licences CSV dryRun failed: %d %v", code, res)
	}
	if int(res["totalRows"].(float64)) != 3 || int(res["validRows"].(float64)) != 1 || int(res["committed"].(float64)) != 0 {
		t.Fatalf("unexpected dryRun counts: %v", res)
	}
	errs := res["errors"].([]any)
	if len(errs) != 2 {
		t.Fatalf("expected 2 row-level errors in dryRun, got %d (%v)", len(errs), errs)
	}
}
