package rbac

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func formatExpectedAccess(p RoutePolicy) string {
	if p.Public {
		return "PUBLIC"
	}
	if p.WebhookAuth {
		return "WEBHOOK_AUTH"
	}
	roles := make([]string, 0, len(p.Roles))
	for _, r := range p.Roles {
		roles = append(roles, string(r))
	}
	slices.Sort(roles)
	return strings.Join(roles, ", ")
}

func formatExpectedGrantScope(p RoutePolicy) string {
	if p.GrantScope == GrantNone {
		return "NONE"
	}
	return string(p.GrantScope)
}

// TestAuthzDocsDrift fails CI whenever docs/AUTHZ.md diverges from rbac.DefaultMatrix().Policies(),
// including the Grant Scope column required for SUPER_ADMIN operator-access enforcement.
func TestAuthzDocsDrift(t *testing.T) {
	docPath := filepath.Join("..", "..", "..", "docs", "AUTHZ.md")
	raw, err := os.ReadFile(docPath)
	if err != nil {
		t.Fatalf("read %s: %v", docPath, err)
	}

	type docRow struct {
		access     string
		grantScope string
	}
	documented := make(map[string]docRow)
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "| `") {
			continue
		}
		cols := strings.Split(line, "|")
		if len(cols) < 6 {
			continue
		}
		method := strings.Trim(strings.TrimSpace(cols[1]), "`")
		pattern := strings.Trim(strings.TrimSpace(cols[2]), "`")
		access := strings.Trim(strings.TrimSpace(cols[3]), "`")
		grantScope := strings.Trim(strings.TrimSpace(cols[4]), "`")
		key := method + " " + pattern
		if _, dup := documented[key]; dup {
			t.Fatalf("duplicate route entry in docs/AUTHZ.md: %s", key)
		}
		documented[key] = docRow{access: access, grantScope: grantScope}
	}

	policies := DefaultMatrix().Policies()
	expected := make(map[string]docRow, len(policies))
	for _, p := range policies {
		key := p.Method + " " + p.Pattern
		exp := docRow{access: formatExpectedAccess(p), grantScope: formatExpectedGrantScope(p)}
		expected[key] = exp
		got, ok := documented[key]
		if !ok {
			t.Errorf("route missing from docs/AUTHZ.md: %s (%s, scope=%s)", key, exp.access, exp.grantScope)
			continue
		}
		if got.access != exp.access {
			t.Errorf("docs/AUTHZ.md access drift for %s: got %q, want %q", key, got.access, exp.access)
		}
		if got.grantScope != exp.grantScope {
			t.Errorf("docs/AUTHZ.md grant scope drift for %s: got %q, want %q", key, got.grantScope, exp.grantScope)
		}
	}
	for key, got := range documented {
		if _, ok := expected[key]; !ok {
			t.Errorf("stale route in docs/AUTHZ.md not in rbac.DefaultMatrix(): %s (%s, scope=%s)", key, got.access, got.grantScope)
		}
	}
}

// TestSuperAdminTenantRoutesRequireGrantScope is a completeness check: every route reachable by
// SUPER_ADMIN must either be explicitly allowlisted as PLATFORM/self-service OR carry a valid GrantScope.
// Adding a new tenant-data route without classifying it fails CI immediately.
func TestSuperAdminTenantRoutesRequireGrantScope(t *testing.T) {
	platformAllowlist := map[string]bool{
		"POST /api/v1/auth/logout":                           true,
		"GET /api/v1/auth/me":                                true,
		"GET /api/v1/auth/profile":                           true,
		"PATCH /api/v1/auth/profile":                         true,
		"POST /api/v1/auth/profile":                          true,
		"PATCH /api/v1/auth/locale":                          true,
		"POST /api/v1/auth/locale":                           true,
		"GET /api/v1/auth/session-history":                   true,
		"POST /api/v1/auth/consent":                          true,
		"GET /api/v1/privacy/export":                         true,
		"POST /api/v1/privacy/erase":                         true,
		"POST /api/v1/auth/tenant-switch":                    true,
		"GET /api/v1/bootstrap":                              true, // returns shell metadata only without DATA_READ
		"POST /api/v1/access-grants":                         true,
		"GET /api/v1/access-grants/mine":                     true,
		"GET /api/v1/access-grants/active-banner":            true,
		"GET /api/v1/tenants":                                true,
		"POST /api/v1/tenants":                               true,
		"POST /api/v1/tenants/{tenantId}/suspend":            true,
		"POST /api/v1/tenants/{tenantId}/reactivate":         true,
		"POST /api/v1/tenants/{tenantId}/offboard":           true,
		"GET /api/v1/saas/invoices":                          true,
		"POST /api/v1/saas/invoices/generate":                true,
		"PATCH /api/v1/saas/tenants/{tenantId}/subscription": true,
		"PATCH /api/v1/saas/subscriptions/{tenantId}":        true,
		"POST /api/v1/saas/tenants/{tenantId}/invoices":      true,
		"POST /api/v1/saas/invoices/{saasInvoiceId}/mark-paid": true,
		"POST /api/v1/saas/tenants/{tenantId}/enforce-grace": true,
		"POST /api/v1/saas/billing/evaluate-grace":           true,
		"GET /api/v1/benchmarks/harbours":                    true,
		"GET /api/v1/governance/migrations":                  true, // balanceAudit gated inside handler
		"POST /api/v1/policies":                              true,
		"POST /api/v1/admin/sms-quota/override":              true,
	}

	validScopes := map[GrantScope]bool{
		GrantDataRead:        true,
		GrantMasterdataWrite: true,
		GrantLotWrite:        true,
		GrantLedgerWrite:     true,
	}

	for _, p := range DefaultMatrix().Policies() {
		if p.Public || p.WebhookAuth || !slices.Contains(p.Roles, RoleSuperAdmin) {
			continue
		}
		key := p.Method + " " + p.Pattern
		if platformAllowlist[key] {
			if p.GrantScope != GrantNone {
				t.Errorf("allowlisted platform route %s must have GrantNone, got %q", key, p.GrantScope)
			}
			continue
		}
		if !validScopes[p.GrantScope] {
			t.Errorf("SUPER_ADMIN-reachable route %s is neither in platformAllowlist nor gated by a valid GrantScope (got %q)", key, p.GrantScope)
		}
	}
}

func TestRequireEntityRefFailClosed(t *testing.T) {
	if RequireEntityRef(RoleWholesaleBuyer, "", "buyer-1") {
		t.Fatal("empty EntityRefID must fail closed for WHOLESALE_BUYER")
	}
	if RequireEntityRef(RoleWholesaleBuyer, "buyer-1", "buyer-2") {
		t.Fatal("mismatched EntityRefID must fail closed for WHOLESALE_BUYER")
	}
	if !RequireEntityRef(RoleWholesaleBuyer, "buyer-1", "buyer-1") {
		t.Fatal("matching EntityRefID must be allowed for WHOLESALE_BUYER")
	}
	if RequireEntityRef(RoleFishermanBoatOwner, "", "fisher-1") {
		t.Fatal("empty EntityRefID must fail closed for FISHERMAN_BOAT_OWNER")
	}
	if !RequireEntityRef(RoleAccountant, "", "buyer-1") {
		t.Fatal("non-entity-bound role must not be blocked by RequireEntityRef")
	}
}
