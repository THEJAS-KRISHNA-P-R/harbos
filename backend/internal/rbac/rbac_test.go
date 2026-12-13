package rbac

import "testing"

func TestRBACDefaultDenyDemoGatingAndAntiEscalation(t *testing.T) {
	m := DefaultMatrix()

	// Production (demoMode=false): engineering proofs & persona-switch MUST return DenyNotFoundDemoDisabled (404)
	if dec := m.Authorize("POST", "/api/v1/engineering/proofs/{proofKind}", RoleSuperAdmin, true, false); dec != DenyNotFoundDemoDisabled {
		t.Fatalf("expected DenyNotFoundDemoDisabled for proofs in prod, got %v", dec)
	}
	if dec := m.Authorize("POST", "/api/v1/auth/persona-switch", "", false, false); dec != DenyNotFoundDemoDisabled {
		t.Fatalf("expected DenyNotFoundDemoDisabled for persona-switch in prod, got %v", dec)
	}

	// Unmapped route -> default deny
	if dec := m.Authorize("GET", "/api/v1/system/sql-console", RoleSuperAdmin, true, true); dec != DenyUnmappedRoute {
		t.Fatalf("expected DenyUnmappedRoute, got %v", dec)
	}

	// Unauthenticated protected route -> 401
	if dec := m.Authorize("GET", "/api/v1/metrics", "", false, false); dec != DenyUnauthenticated {
		t.Fatalf("expected DenyUnauthenticated, got %v", dec)
	}

	// Buyer cannot read /api/v1/metrics or create lots -> 403
	if dec := m.Authorize("GET", "/api/v1/metrics", RoleWholesaleBuyer, true, false); dec != DenyForbiddenRole {
		t.Fatalf("expected DenyForbiddenRole for buyer on metrics, got %v", dec)
	}

	// Anti-privilege escalation: HARBOUR_ADMIN can never assign SUPER_ADMIN
	if CanAssignRole(RoleHarbourAdmin, RoleSuperAdmin) {
		t.Fatalf("HARBOUR_ADMIN must never be able to assign SUPER_ADMIN")
	}
	if !CanAssignRole(RoleHarbourAdmin, RoleAccountant) {
		t.Fatalf("HARBOUR_ADMIN should be able to assign ACCOUNTANT")
	}
	if !CanAssignRole(RoleSuperAdmin, RoleSuperAdmin) {
		t.Fatalf("SUPER_ADMIN should be able to assign SUPER_ADMIN")
	}
}
