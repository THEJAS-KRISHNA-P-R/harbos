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

// TestAuthzDocsDrift fails CI whenever docs/AUTHZ.md diverges from rbac.DefaultMatrix().Policies().
func TestAuthzDocsDrift(t *testing.T) {
	docPath := filepath.Join("..", "..", "..", "docs", "AUTHZ.md")
	raw, err := os.ReadFile(docPath)
	if err != nil {
		t.Fatalf("read %s: %v", docPath, err)
	}

	documented := make(map[string]string)
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "| `") {
			continue
		}
		cols := strings.Split(line, "|")
		if len(cols) < 5 {
			continue
		}
		method := strings.Trim(strings.TrimSpace(cols[1]), "`")
		pattern := strings.Trim(strings.TrimSpace(cols[2]), "`")
		access := strings.Trim(strings.TrimSpace(cols[3]), "`")
		key := method + " " + pattern
		if _, dup := documented[key]; dup {
			t.Fatalf("duplicate route entry in docs/AUTHZ.md: %s", key)
		}
		documented[key] = access
	}

	policies := DefaultMatrix().Policies()
	expected := make(map[string]string, len(policies))
	for _, p := range policies {
		key := p.Method + " " + p.Pattern
		exp := formatExpectedAccess(p)
		expected[key] = exp
		got, ok := documented[key]
		if !ok {
			t.Errorf("route missing from docs/AUTHZ.md: %s (%s)", key, exp)
			continue
		}
		if got != exp {
			t.Errorf("docs/AUTHZ.md drift for %s: got %q, want %q", key, got, exp)
		}
	}
	for key, got := range documented {
		if _, ok := expected[key]; !ok {
			t.Errorf("stale route in docs/AUTHZ.md not in rbac.DefaultMatrix(): %s (%s)", key, got)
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
