package httpserver_test

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/modules/tenancy"
	"github.com/harbouros/backend/internal/testdb"
)

// TestPhase2_SuspendedTenantDefaultDenyAndAllowlist verifies guarded() default-deny
// for SUSPENDED tenants (GET + narrow allowlist only) and full block for OFFBOARDED tenants.
func TestPhase2_SuspendedTenantDefaultDenyAndAllowlist(t *testing.T) {
	h := testdb.New(t)
	srv, _, _ := newTestServer(t, h)
	handler := srv.Handler()
	ctx := context.Background()

	if _, err := srv.Tenancy.BootstrapSuperAdmin(ctx, tenancy.BootstrapAdminInput{
		PhoneE164: "+919801000001", FullName: "Super Admin",
	}); err != nil {
		t.Fatalf("bootstrap: %v", err)
	}
	superTok, _ := loginViaOTP(t, handler, "+919801000001")

	_, ten := doJSON(t, handler, http.MethodPost, "/api/v1/tenants", superTok, map[string]any{
		"shortCode": "SUS", "slug": "suspend-test", "nameEn": "Suspend Harbour", "timezone": "Asia/Kolkata",
		"gstin": "32AABCS9911K1ZB", "stateCode": "32", "monthlyFeePaise": 2500000,
	})
	tenID := ten["tenantId"].(string)
	_, _ = doJSON(t, handler, http.MethodPost, "/api/v1/tenants/"+tenID+"/users", superTok, map[string]any{
		"phoneE164": "+919801000002", "fullName": "Suspend Admin", "role": "HARBOUR_ADMIN",
	})
	adminTok, _ := loginViaOTP(t, handler, "+919801000002")

	// Suspend tenant
	if code, body := doJSON(t, handler, http.MethodPost, "/api/v1/tenants/"+tenID+"/suspend", superTok, map[string]any{
		"reason": "Phase 2 suspension test",
	}); code != http.StatusOK {
		t.Fatalf("suspend tenant failed: %d %v", code, body)
	}
	// Bust session cache by logging in fresh or using direct request (suspend invalidates cache)
	// GET routes remain readable on SUSPENDED tenant
	if code, body := doJSON(t, handler, http.MethodGet, "/api/v1/operators", adminTok, nil); code != http.StatusOK {
		t.Fatalf("expected GET /operators 200 on SUSPENDED tenant, got %d %v", code, body)
	}
	// Allowlisted writes remain permitted on SUSPENDED tenant
	if code, body := doJSON(t, handler, http.MethodPatch, "/api/v1/auth/profile", adminTok, map[string]any{"fullName": "Updated While Suspended"}); code != http.StatusOK {
		t.Fatalf("expected allowlisted PATCH /auth/profile 200 on SUSPENDED tenant, got %d %v", code, body)
	}
	if code, body := doJSON(t, handler, http.MethodPatch, "/api/v1/auth/locale", adminTok, map[string]any{"locale": "ml"}); code != http.StatusOK {
		t.Fatalf("expected allowlisted PATCH /auth/locale 200 on SUSPENDED tenant, got %d %v", code, body)
	}
	if code, body := doJSON(t, handler, http.MethodGet, "/api/v1/privacy/export", adminTok, nil); code != http.StatusOK {
		t.Fatalf("expected allowlisted GET /privacy/export 200 on SUSPENDED tenant, got %d %v", code, body)
	}

	// Non-allowlisted writes MUST fail closed with 403 TENANT_SUSPENDED
	for _, tc := range []struct {
		method string
		path   string
		body   map[string]any
	}{
		{http.MethodPost, "/api/v1/societies", map[string]any{"nameEn": "Blocked Co-op", "regNo": "BLK-01"}},
		{http.MethodPost, "/api/v1/species", map[string]any{"code": "BLK", "nameEn": "Blocked", "floorPricePaisePerKg": 10000}},
		{http.MethodPost, "/api/v1/auth/consent", map[string]any{}},
		{http.MethodPost, "/api/v1/privacy/erase", map[string]any{}},
	} {
		code, resp := doJSON(t, handler, tc.method, tc.path, adminTok, tc.body)
		raw, _ := json.Marshal(resp)
		if code != http.StatusForbidden || !strings.Contains(string(raw), "TENANT_SUSPENDED") {
			t.Fatalf("expected 403 TENANT_SUSPENDED for %s %s, got %d %s", tc.method, tc.path, code, string(raw))
		}
	}

	// Allowlisted logout works on SUSPENDED tenant
	if code, body := doJSON(t, handler, http.MethodPost, "/api/v1/auth/logout", adminTok, map[string]any{}); code != http.StatusOK {
		t.Fatalf("expected allowlisted POST /auth/logout 200 on SUSPENDED tenant, got %d %v", code, body)
	}

	// Offboard tenant: even GET and allowlisted profile routes MUST fail closed with 403 TENANT_OFFBOARDED
	adminTok2, _ := loginViaOTP(t, handler, "+919801000002")
	if code, body := doJSON(t, handler, http.MethodPost, "/api/v1/tenants/"+tenID+"/offboard", superTok, map[string]any{
		"reason": "Phase 2 offboard test",
	}); code != http.StatusOK {
		t.Fatalf("offboard tenant failed: %d %v", code, body)
	}
	code, offResp := doJSON(t, handler, http.MethodGet, "/api/v1/operators", adminTok2, nil)
	rawOff, _ := json.Marshal(offResp)
	if code != http.StatusForbidden || !strings.Contains(string(rawOff), "TENANT_OFFBOARDED") {
		t.Fatalf("expected 403 TENANT_OFFBOARDED for GET on offboarded tenant, got %d %s", code, string(rawOff))
	}
}

// TestPhase2_TenantSwitchAuthzExistenceActiveAndAudit verifies POST /api/v1/auth/tenant-switch:
// SUPER_ADMIN only (403), nonexistent tenant (404), non-ACTIVE tenant (403 TENANT_NOT_ACTIVE),
// and successful switch writes TENANT_SWITCHED audit event.
func TestPhase2_TenantSwitchAuthzExistenceActiveAndAudit(t *testing.T) {
	h := testdb.New(t)
	srv, _, _ := newTestServer(t, h)
	handler := srv.Handler()
	ctx := context.Background()

	if _, err := srv.Tenancy.BootstrapSuperAdmin(ctx, tenancy.BootstrapAdminInput{
		PhoneE164: "+919802000001", FullName: "Super Switch",
	}); err != nil {
		t.Fatalf("bootstrap: %v", err)
	}
	superTok, _ := loginViaOTP(t, handler, "+919802000001")

	_, tActive := doJSON(t, handler, http.MethodPost, "/api/v1/tenants", superTok, map[string]any{
		"shortCode": "SWA", "slug": "switch-active", "nameEn": "Switch Active", "timezone": "Asia/Kolkata",
		"gstin": "32AABCS9921K1ZB", "stateCode": "32", "monthlyFeePaise": 2500000,
	})
	_, tSusp := doJSON(t, handler, http.MethodPost, "/api/v1/tenants", superTok, map[string]any{
		"shortCode": "SWS", "slug": "switch-suspended", "nameEn": "Switch Suspended", "timezone": "Asia/Kolkata",
		"gstin": "32AABCS9922K1ZA", "stateCode": "32", "monthlyFeePaise": 2500000,
	})
	activeID := tActive["tenantId"].(string)
	suspID := tSusp["tenantId"].(string)

	_, _ = doJSON(t, handler, http.MethodPost, "/api/v1/tenants/"+activeID+"/users", superTok, map[string]any{
		"phoneE164": "+919802000002", "fullName": "Regular Admin", "role": "HARBOUR_ADMIN",
	})
	adminTok, _ := loginViaOTP(t, handler, "+919802000002")

	// Suspend second tenant
	if code, body := doJSON(t, handler, http.MethodPost, "/api/v1/tenants/"+suspID+"/suspend", superTok, map[string]any{"reason": "Switch block test"}); code != http.StatusOK {
		t.Fatalf("suspend target failed: %d %v", code, body)
	}

	// Non-SUPER_ADMIN -> 403
	if code, _ := doJSON(t, handler, http.MethodPost, "/api/v1/auth/tenant-switch", adminTok, map[string]any{"tenantId": activeID}); code != http.StatusForbidden {
		t.Fatalf("expected 403 for non-SUPER_ADMIN tenant-switch, got %d", code)
	}
	// Nonexistent tenant -> 404
	if code, _ := doJSON(t, handler, http.MethodPost, "/api/v1/auth/tenant-switch", superTok, map[string]any{"tenantId": "ten_does_not_exist"}); code != http.StatusNotFound {
		t.Fatalf("expected 404 for nonexistent tenant-switch, got %d", code)
	}
	// Non-ACTIVE (SUSPENDED) tenant -> 403 TENANT_NOT_ACTIVE
	code, resp := doJSON(t, handler, http.MethodPost, "/api/v1/auth/tenant-switch", superTok, map[string]any{"tenantId": suspID})
	raw, _ := json.Marshal(resp)
	if code != http.StatusForbidden || !strings.Contains(string(raw), "TENANT_NOT_ACTIVE") {
		t.Fatalf("expected 403 TENANT_NOT_ACTIVE for suspended tenant-switch, got %d %s", code, string(raw))
	}
	// Valid ACTIVE tenant -> 200 + TENANT_SWITCHED audit event
	code, okResp := doJSON(t, handler, http.MethodPost, "/api/v1/auth/tenant-switch", superTok, map[string]any{"tenantId": activeID})
	if code != http.StatusOK || okResp["accessToken"] == "" {
		t.Fatalf("valid tenant-switch failed: %d %v", code, okResp)
	}
	var count int
	if err := h.Pools.WithPlatform(ctx, true, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `
			SELECT COUNT(*) FROM core.audit_logs
			WHERE tenant_id = $1 AND action_code = 'TENANT_SWITCHED' AND target_type = 'TENANT' AND target_id = $1
		`, activeID).Scan(&count)
	}); err != nil {
		t.Fatalf("query TENANT_SWITCHED audit: %v", err)
	}
	if count != 1 {
		t.Fatalf("expected 1 TENANT_SWITCHED audit event, got %d", count)
	}
}

// TestPhase2_AuditEventsForManualReceiptsAndGetExports asserts BUYER_RECEIPT_RECORDED on manual
// receipt POST and DATA_EXPORTED audit events on all 7 GET data export endpoints.
func TestPhase2_AuditEventsForManualReceiptsAndGetExports(t *testing.T) {
	h := testdb.New(t)
	srv, _, _ := newTestServer(t, h)
	handler := srv.Handler()
	ctx := context.Background()

	if _, err := srv.Tenancy.BootstrapSuperAdmin(ctx, tenancy.BootstrapAdminInput{
		PhoneE164: "+919803000001", FullName: "Super Audit",
	}); err != nil {
		t.Fatalf("bootstrap: %v", err)
	}
	superTok, _ := loginViaOTP(t, handler, "+919803000001")

	_, ten := doJSON(t, handler, http.MethodPost, "/api/v1/tenants", superTok, map[string]any{
		"shortCode": "AUD", "slug": "audit-exports", "nameEn": "Audit Harbour", "timezone": "Asia/Kolkata",
		"gstin": "32AABCS9931K1ZB", "stateCode": "32", "monthlyFeePaise": 2500000,
	})
	tenID := ten["tenantId"].(string)
	floorID := ten["defaultFloorId"].(string)

	_, _ = doJSON(t, handler, http.MethodPost, "/api/v1/tenants/"+tenID+"/users", superTok, map[string]any{
		"phoneE164": "+919803000002", "fullName": "Admin Aud", "role": "HARBOUR_ADMIN",
	})
	adminTok, _ := loginViaOTP(t, handler, "+919803000002")
	_, _ = doJSON(t, handler, http.MethodPost, "/api/v1/operators", adminTok, map[string]any{
		"phoneE164": "+919803000003", "fullName": "Acct Aud 1", "role": "ACCOUNTANT",
	})
	_, _ = doJSON(t, handler, http.MethodPost, "/api/v1/operators", adminTok, map[string]any{
		"phoneE164": "+919803000004", "fullName": "Acct Aud 2", "role": "ACCOUNTANT",
	})
	_, auctOp := doJSON(t, handler, http.MethodPost, "/api/v1/operators", adminTok, map[string]any{
		"phoneE164": "+919803000005", "fullName": "Auct Aud", "role": "LICENSED_AUCTIONEER",
	})
	acct1Tok, _ := loginViaOTP(t, handler, "+919803000003")
	acct2Tok, _ := loginViaOTP(t, handler, "+919803000004")
	auctTok, _ := loginViaOTP(t, handler, "+919803000005")

	// Seed minimal lot sale -> payout batch -> bonus release so every export route returns 200.
	_, soc := doJSON(t, handler, http.MethodPost, "/api/v1/societies", adminTok, map[string]any{"nameEn": "Aud Co-op", "regNo": "AC-99"})
	_, sp := doJSON(t, handler, http.MethodPost, "/api/v1/species", adminTok, map[string]any{"code": "SEER", "nameEn": "Seer", "floorPricePaisePerKg": 30000})
	_, f1 := doJSON(t, handler, http.MethodPost, "/api/v1/fishermen", adminTok, map[string]any{"fullName": "Fisher Aud", "phoneE164": "+919803000010", "coopSocietyId": soc["societyId"]})
	_, v1 := doJSON(t, handler, http.MethodPost, "/api/v1/vessels", adminTok, map[string]any{"registrationNo": "KL-AUD-01", "vesselNameEn": "Aud Star", "ownerFishermanId": f1["fishermanId"]})
	_, b1 := doJSON(t, handler, http.MethodPost, "/api/v1/buyers", adminTok, map[string]any{
		"buyerName": "Buyer Aud", "paddleNo": 11, "gstin": "32AABCS9931K1ZB", "stateCode": "32",
		"escrowBalancePaise": 50000000, "approvedCreditPaise": 50000000,
	})
	_, lic := doJSON(t, handler, http.MethodPost, "/api/v1/auctioneer-licences", adminTok, map[string]any{
		"auctioneerUserId": auctOp["userId"], "licenceNo": "LIC-AUD-01", "validFrom": "2026-01-01", "validUntil": "2026-12-31",
	})
	b1ID := b1["buyerId"].(string)
	f1ID := f1["fishermanId"].(string)

	_, lot := doJSON(t, handler, http.MethodPost, "/api/v1/lots", adminTok, map[string]any{
		"vesselId": v1["vesselId"], "speciesId": sp["speciesId"], "totalBoxes": 10, "netGrams": 100000, "coreTempC": 2.0,
	})
	lid := lot["lotId"].(string)
	_, _ = doJSON(t, handler, http.MethodPost, "/api/v1/lots/"+lid+"/inspect", adminTok, map[string]any{"grade": "A_EXPORT"})
	_, active := doJSON(t, handler, http.MethodPost, "/api/v1/auction/floors/"+floorID+"/active-lot", auctTok, map[string]any{"lotId": lid, "auctionMode": "PHYSICAL_SHOUT"})
	if code, alc := doJSON(t, handler, http.MethodPost, "/api/v1/lots/"+lid+"/allocate", auctTok, map[string]any{
		"floorId": floorID, "auctioneerLicenceId": lic["licenceId"], "buyerId": b1ID,
		"boxesAllocated": 10, "pricePerKgPaise": 50000, "fencingToken": active["fencingToken"], "idempotencyKey": "aud-alloc-01",
	}); code != http.StatusCreated {
		t.Fatalf("allocate failed: %d %v", code, alc)
	}

	// Verify fisherman bank account & create payout batch
	_, bank := doJSON(t, handler, http.MethodPost, "/api/v1/beneficiaries/bank-accounts", acct1Tok, map[string]any{
		"beneficiaryType": "FISHERMAN", "beneficiaryEntityId": f1ID,
		"holderName": "Fisher Aud", "ifscCode": "SBIN0001234", "accountNumber": "123456789099", "bankName": "SBI",
	})
	bankID := bank["bankAccountId"].(string)
	_, _ = doJSON(t, handler, http.MethodPost, "/api/v1/beneficiaries/bank-accounts/"+bankID+"/verify", acct1Tok, map[string]any{"method": "DUAL_OPERATOR_MANUAL"})
	_, _ = doJSON(t, handler, http.MethodPost, "/api/v1/beneficiaries/bank-accounts/"+bankID+"/verify", acct2Tok, map[string]any{"method": "DUAL_OPERATOR_MANUAL"})
	code, batch := doJSONWithHeaders(t, handler, http.MethodPost, "/api/v1/payout-batches", acct1Tok, map[string]any{"beneficiaryKind": "FISHERMAN"}, map[string]string{"Idempotency-Key": "aud-payout-01"})
	if code != http.StatusCreated {
		t.Fatalf("create payout batch failed: %d %v", code, batch)
	}
	batchID := batch["batchId"].(string)

	// Initiate & approve bonus release
	code, bonRun := doJSONWithHeaders(t, handler, http.MethodPost, "/api/v1/bonus-releases", acct1Tok, map[string]any{
		"releaseLabel": "Audit Bonus 2026", "releaseYear": 2026, "releaseMonth": 8,
	}, map[string]string{"Idempotency-Key": "aud-bonus-01"})
	if code != http.StatusCreated {
		t.Fatalf("initiate bonus release failed: %d %v", code, bonRun)
	}
	relID := bonRun["releaseId"].(string)
	if code, body := doJSON(t, handler, http.MethodPost, "/api/v1/bonus-releases/"+relID+"/approve", acct2Tok, map[string]any{"approvalNote": "Approved"}); code != http.StatusOK {
		t.Fatalf("approve bonus release failed: %d %v", code, body)
	}

	// 1. Manual buyer receipt -> BUYER_RECEIPT_RECORDED
	if code, body := doJSONWithHeaders(t, handler, http.MethodPost, "/api/v1/buyers/"+b1ID+"/receipts", acct1Tok, map[string]any{
		"amountPaise": 50000, "bankUtr": "UTR-AUDIT-0001",
	}, map[string]string{"Idempotency-Key": "aud-rcpt-01"}); code != http.StatusCreated {
		t.Fatalf("manual receipt failed: %d %v", code, body)
	}

	// 2. Hit all 7 GET data export endpoints
	exportCalls := []struct {
		name   string
		path   string
		token  string
		target string
	}{
		{"privacy/export", "/api/v1/privacy/export", adminTok, "PRIVACY_EXPORT"},
		{"reports/sales.csv", "/api/v1/reports/sales.csv?from=2026-06-01&to=2026-06-30", adminTok, "REPORT"},
		{"tenants/export", "/api/v1/tenants/" + tenID + "/export", superTok, "TENANT_EXPORT"},
		{"audit-archive", "/api/v1/governance/audit-archive", adminTok, "AUDIT_ARCHIVE"},
		{"payout-file", "/api/v1/payout-batches/" + batchID + "/file?format=NEFT_CSV", acct1Tok, "PAYOUT_FILE"},
		{"bonus-report", "/api/v1/bonus-releases/" + relID + "/report", acct1Tok, "BONUS_RELEASE_REPORT"},
		{"gstr1", "/api/v1/gst-documents/gstr1?billingMonth=2026-06", acct1Tok, "GSTR1_CSV"},
	}
	for _, tc := range exportCalls {
		code, _, _ := doRaw(t, handler, http.MethodGet, tc.path, tc.token, nil, nil)
		if code != http.StatusOK {
			t.Fatalf("export %s failed with status %d", tc.name, code)
		}
	}

	// Assert BUYER_RECEIPT_RECORDED and every DATA_EXPORTED target_type row exist
	assertAudit := func(action, targetType string) {
		var cnt int
		if err := h.Pools.WithPlatform(ctx, true, func(tx pgx.Tx) error {
			return tx.QueryRow(ctx, `
				SELECT COUNT(*) FROM core.audit_logs
				WHERE tenant_id = $1 AND action_code = $2 AND target_type = $3
			`, tenID, action, targetType).Scan(&cnt)
		}); err != nil {
			t.Fatalf("query audit %s/%s: %v", action, targetType, err)
		}
		if cnt < 1 {
			t.Fatalf("missing required audit row: tenant=%s action_code=%s target_type=%s", tenID, action, targetType)
		}
	}
	assertAudit("BUYER_RECEIPT_RECORDED", "BUYER_RECEIPT")
	for _, tc := range exportCalls {
		assertAudit("DATA_EXPORTED", tc.target)
	}
}

// TestPhase2_AdminUsersAndProfileRoutesUseWithTenantRLS proves GET /admin/users and the
// profile/locale/consent/export/erase handlers execute under harbour_app (WithTenant) and
// strictly isolate tenant A from tenant B under PostgreSQL FORCE RLS.
func TestPhase2_AdminUsersAndProfileRoutesUseWithTenantRLS(t *testing.T) {
	h := testdb.New(t)
	srv, _, _ := newTestServer(t, h)
	handler := srv.Handler()
	ctx := context.Background()

	if _, err := srv.Tenancy.BootstrapSuperAdmin(ctx, tenancy.BootstrapAdminInput{
		PhoneE164: "+919804000001", FullName: "Super RLS",
	}); err != nil {
		t.Fatalf("bootstrap: %v", err)
	}
	superTok, _ := loginViaOTP(t, handler, "+919804000001")

	_, tA := doJSON(t, handler, http.MethodPost, "/api/v1/tenants", superTok, map[string]any{
		"shortCode": "RLA", "slug": "rls-a", "nameEn": "RLS Harbour A", "timezone": "Asia/Kolkata",
		"gstin": "32AABCS9941K1ZB", "stateCode": "32", "monthlyFeePaise": 2500000,
	})
	_, tB := doJSON(t, handler, http.MethodPost, "/api/v1/tenants", superTok, map[string]any{
		"shortCode": "RLB", "slug": "rls-b", "nameEn": "RLS Harbour B", "timezone": "Asia/Kolkata",
		"gstin": "32AABCS9942K1ZA", "stateCode": "32", "monthlyFeePaise": 2500000,
	})
	tenA := tA["tenantId"].(string)
	tenB := tB["tenantId"].(string)

	_, uA := doJSON(t, handler, http.MethodPost, "/api/v1/tenants/"+tenA+"/users", superTok, map[string]any{
		"phoneE164": "+919804000011", "fullName": "TenantA Secret User", "role": "HARBOUR_ADMIN",
	})
	_, uB := doJSON(t, handler, http.MethodPost, "/api/v1/tenants/"+tenB+"/users", superTok, map[string]any{
		"phoneE164": "+919804000022", "fullName": "TenantB Secret User", "role": "HARBOUR_ADMIN",
	})
	userBID := uB["userId"].(string)
	_ = uA

	adminATok, _ := loginViaOTP(t, handler, "+919804000011")

	// Verify harbour_app role itself is NOBYPASSRLS and isolates core.users under WithTenant
	if err := h.Pools.WithTenant(ctx, tenA, true, func(tx pgx.Tx) error {
		var curUser string
		var bypass bool
		if err := tx.QueryRow(ctx, `SELECT current_user, rolbypassrls FROM pg_roles WHERE rolname = current_user`).Scan(&curUser, &bypass); err != nil {
			return err
		}
		if curUser != "harbour_app" || bypass {
			t.Fatalf("expected harbour_app with rolbypassrls=false, got user=%s bypass=%v", curUser, bypass)
		}
		var bCount int
		if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM core.users WHERE tenant_id = $1`, tenB).Scan(&bCount); err != nil {
			return err
		}
		if bCount != 0 {
			t.Fatalf("RLS leak: harbour_app scoped to tenant A saw %d rows from tenant B", bCount)
		}
		return nil
	}); err != nil {
		t.Fatalf("WithTenant RLS probe: %v", err)
	}

	// GET /api/v1/admin/users must not expose tenant B users
	code, usersResp := doJSON(t, handler, http.MethodGet, "/api/v1/admin/users", adminATok, nil)
	rawUsers, _ := json.Marshal(usersResp)
	if code != http.StatusOK || strings.Contains(string(rawUsers), userBID) || strings.Contains(string(rawUsers), "TenantB Secret User") {
		t.Fatalf("GET /admin/users leaked tenant B user or failed: %d %s", code, string(rawUsers))
	}

	// Profile GET/PATCH/POST, locale PATCH/POST, consent POST, privacy export GET, privacy erase POST
	if code, prof := doJSON(t, handler, http.MethodGet, "/api/v1/auth/profile", adminATok, nil); code != http.StatusOK {
		t.Fatalf("GET /auth/profile failed: %d %v", code, prof)
	} else {
		rawProf, _ := json.Marshal(prof)
		if strings.Contains(string(rawProf), tenB) || strings.Contains(string(rawProf), userBID) {
			t.Fatalf("GET /auth/profile leaked tenant B data: %s", string(rawProf))
		}
	}
	if code, _ := doJSON(t, handler, http.MethodPatch, "/api/v1/auth/profile", adminATok, map[string]any{"fullName": "TenantA Patched"}); code != http.StatusOK {
		t.Fatalf("PATCH /auth/profile failed: %d", code)
	}
	if code, _ := doJSON(t, handler, http.MethodPost, "/api/v1/auth/profile", adminATok, map[string]any{"fullName": "TenantA Posted"}); code != http.StatusOK {
		t.Fatalf("POST /auth/profile failed: %d", code)
	}
	if code, _ := doJSON(t, handler, http.MethodPatch, "/api/v1/auth/locale", adminATok, map[string]any{"locale": "ml"}); code != http.StatusOK {
		t.Fatalf("PATCH /auth/locale failed: %d", code)
	}
	if code, _ := doJSON(t, handler, http.MethodPost, "/api/v1/auth/locale", adminATok, map[string]any{"locale": "en"}); code != http.StatusOK {
		t.Fatalf("POST /auth/locale failed: %d", code)
	}
	if code, _ := doJSON(t, handler, http.MethodPost, "/api/v1/auth/consent", adminATok, map[string]any{}); code != http.StatusOK {
		t.Fatalf("POST /auth/consent failed: %d", code)
	}
	if code, exp := doJSON(t, handler, http.MethodGet, "/api/v1/privacy/export", adminATok, nil); code != http.StatusOK {
		t.Fatalf("GET /privacy/export failed: %d %v", code, exp)
	} else {
		rawExp, _ := json.Marshal(exp)
		if strings.Contains(string(rawExp), tenB) || strings.Contains(string(rawExp), userBID) {
			t.Fatalf("GET /privacy/export leaked tenant B data: %s", string(rawExp))
		}
	}
	if code, er := doJSON(t, handler, http.MethodPost, "/api/v1/privacy/erase", adminATok, map[string]any{}); code != http.StatusOK {
		t.Fatalf("POST /privacy/erase failed: %d %v", code, er)
	}

	// Verify tenant B's user was untouched by tenant A's profile/locale/erase writes
	var bName, bLocale string
	var bErased bool
	if err := h.Pools.WithTenant(ctx, tenB, true, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT full_name, COALESCE(preferred_locale, 'en'), (erased_at IS NOT NULL) FROM core.users WHERE user_id = $1`, userBID).Scan(&bName, &bLocale, &bErased)
	}); err != nil {
		t.Fatalf("read tenant B user: %v", err)
	}
	if bName != "TenantB Secret User" || bErased {
		t.Fatalf("tenant B user corrupted by tenant A operations: name=%q locale=%q erased=%v", bName, bLocale, bErased)
	}
}
