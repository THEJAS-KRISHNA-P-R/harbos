package rbac

import "slices"

type Role string

const (
	RoleSuperAdmin         Role = "SUPER_ADMIN"
	RoleHarbourAdmin       Role = "HARBOUR_ADMIN"
	RoleLicensedAuctioneer Role = "LICENSED_AUCTIONEER"
	RoleFishermanBoatOwner Role = "FISHERMAN_BOAT_OWNER"
	RoleWholesaleBuyer     Role = "WHOLESALE_BUYER"
	RoleWeighingOperator   Role = "WEIGHING_OPERATOR"
	RoleAccountant         Role = "ACCOUNTANT"
	RoleAuthorizedInspector Role = "AUTHORIZED_INSPECTOR"
)

var AllRoles = []Role{
	RoleSuperAdmin,
	RoleHarbourAdmin,
	RoleLicensedAuctioneer,
	RoleFishermanBoatOwner,
	RoleWholesaleBuyer,
	RoleWeighingOperator,
	RoleAccountant,
	RoleAuthorizedInspector,
}

type RoutePolicy struct {
	Method      string
	Pattern     string
	Public      bool
	DemoOnly    bool
	WebhookAuth bool
	Roles       []Role
}

type AccessDecision int

const (
	Allow AccessDecision = iota
	DenyNotFoundDemoDisabled
	DenyUnmappedRoute
	DenyUnauthenticated
	DenyForbiddenRole
)

// Matrix is default-deny: any route not explicitly registered is denied.
type Matrix struct {
	routes map[string]RoutePolicy
}

func NewMatrix(policies []RoutePolicy) *Matrix {
	m := &Matrix{routes: make(map[string]RoutePolicy, len(policies))}
	for _, p := range policies {
		m.routes[p.Method+" "+p.Pattern] = p
	}
	return m
}

func (m *Matrix) Authorize(method, pattern string, role Role, authenticated, demoMode bool) AccessDecision {
	p, ok := m.routes[method+" "+pattern]
	if !ok {
		return DenyUnmappedRoute
	}
	if p.DemoOnly && !demoMode {
		return DenyNotFoundDemoDisabled
	}
	if p.Public || p.WebhookAuth {
		return Allow
	}
	if !authenticated {
		return DenyUnauthenticated
	}
	if !slices.Contains(p.Roles, role) {
		return DenyForbiddenRole
	}
	return Allow
}

// CanAssignRole prevents privilege escalation: HARBOUR_ADMIN can never assign or modify SUPER_ADMIN.
func CanAssignRole(actorRole, targetRole Role) bool {
	if actorRole == RoleSuperAdmin {
		return slices.Contains(AllRoles, targetRole)
	}
	if actorRole == RoleHarbourAdmin {
		return targetRole != RoleSuperAdmin && slices.Contains(AllRoles, targetRole)
	}
	return false
}

// DefaultMatrix registers the core HarbourOS RBAC rules including strict demoOnly gating.
func DefaultMatrix() *Matrix {
	return NewMatrix([]RoutePolicy{
		{Method: "GET", Pattern: "/healthz", Public: true},
		{Method: "GET", Pattern: "/readyz", Public: true},
		{Method: "POST", Pattern: "/api/v1/auth/otp/request", Public: true},
		{Method: "POST", Pattern: "/api/v1/auth/otp/verify", Public: true},
		{Method: "POST", Pattern: "/api/v1/auth/persona-switch", Public: true, DemoOnly: true},
		{Method: "POST", Pattern: "/api/v1/engineering/proofs/{proofKind}", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin}, DemoOnly: true},
		{Method: "POST", Pattern: "/api/v1/webhooks/payments/razorpay", WebhookAuth: true},
		{Method: "POST", Pattern: "/api/v1/webhooks/bank-nodal", WebhookAuth: true},
		{Method: "GET", Pattern: "/api/v1/bootstrap", Roles: AllRoles},
		{Method: "GET", Pattern: "/api/v1/events/stream", Roles: AllRoles},
		{Method: "GET", Pattern: "/api/v1/metrics", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin}},
		{Method: "GET", Pattern: "/api/v1/ledger/verify", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleAccountant}},
		{Method: "POST", Pattern: "/api/v1/lots", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleWeighingOperator}},
		{Method: "POST", Pattern: "/api/v1/lots/{lotId}/inspect", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleAuthorizedInspector}},
		{Method: "POST", Pattern: "/api/v1/lots/{lotId}/allocate", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleLicensedAuctioneer}},
		{Method: "POST", Pattern: "/api/v1/auction/floors", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin}},
		{Method: "POST", Pattern: "/api/v1/auction/floor/dutch/start", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleLicensedAuctioneer}},
		{Method: "POST", Pattern: "/api/v1/auction/floor/dutch/stop", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleLicensedAuctioneer, RoleWholesaleBuyer}},
		{Method: "POST", Pattern: "/api/v1/payout-batches", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleAccountant}},
		{Method: "GET", Pattern: "/api/v1/payout-batches/{batchId}/file", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleAccountant}},
		{Method: "POST", Pattern: "/api/v1/gst-documents/from-allocation/{allocationId}", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleAccountant}},
		{Method: "GET", Pattern: "/api/v1/gst-documents/gstr1", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleAccountant}},
		{Method: "POST", Pattern: "/api/v1/tenants", Roles: []Role{RoleSuperAdmin}},
		{Method: "POST", Pattern: "/api/v1/tenants/{tenantId}/suspend", Roles: []Role{RoleSuperAdmin}},
		{Method: "POST", Pattern: "/api/v1/tenants/{tenantId}/offboard", Roles: []Role{RoleSuperAdmin}},
	})
}
