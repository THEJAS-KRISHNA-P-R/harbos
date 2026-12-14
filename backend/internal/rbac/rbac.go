package rbac

import "slices"

type Role string

const (
	RoleSuperAdmin          Role = "SUPER_ADMIN"
	RoleHarbourAdmin        Role = "HARBOUR_ADMIN"
	RoleLicensedAuctioneer  Role = "LICENSED_AUCTIONEER"
	RoleFishermanBoatOwner  Role = "FISHERMAN_BOAT_OWNER"
	RoleWholesaleBuyer      Role = "WHOLESALE_BUYER"
	RoleWeighingOperator    Role = "WEIGHING_OPERATOR"
	RoleAccountant          Role = "ACCOUNTANT"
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

// DefaultMatrix registers the HarbourOS RBAC rules including strict demoOnly gating.
func DefaultMatrix() *Matrix {
	admins := []Role{RoleSuperAdmin, RoleHarbourAdmin}
	ops := []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleWeighingOperator}
	inspectors := []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleAuthorizedInspector}
	auctioneers := []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleLicensedAuctioneer}
	finance := []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleAccountant}

	return NewMatrix([]RoutePolicy{
		// Health & Auth
		{Method: "GET", Pattern: "/healthz", Public: true},
		{Method: "GET", Pattern: "/readyz", Public: true},
		{Method: "POST", Pattern: "/api/v1/auth/otp/request", Public: true},
		{Method: "POST", Pattern: "/api/v1/auth/otp/verify", Public: true},
		{Method: "POST", Pattern: "/api/v1/auth/refresh", Public: true},
		{Method: "POST", Pattern: "/api/v1/auth/logout", Roles: AllRoles},
		{Method: "GET", Pattern: "/api/v1/auth/me", Roles: AllRoles},
		{Method: "POST", Pattern: "/api/v1/auth/persona-switch", Public: true, DemoOnly: true},
		{Method: "POST", Pattern: "/api/v1/engineering/proofs/{proofKind}", Roles: admins, DemoOnly: true},

		// Webhooks
		{Method: "POST", Pattern: "/api/v1/webhooks/payments/razorpay", WebhookAuth: true},
		{Method: "POST", Pattern: "/api/v1/webhooks/bank-nodal", WebhookAuth: true},

		// Bootstrap, Realtime & Observability
		{Method: "GET", Pattern: "/api/v1/bootstrap", Roles: AllRoles},
		{Method: "GET", Pattern: "/api/v1/events/stream", Roles: AllRoles},
		{Method: "GET", Pattern: "/api/v1/metrics", Roles: admins},

		// Tenants & Operators
		{Method: "GET", Pattern: "/api/v1/tenants", Roles: []Role{RoleSuperAdmin}},
		{Method: "POST", Pattern: "/api/v1/tenants", Roles: []Role{RoleSuperAdmin}},
		{Method: "POST", Pattern: "/api/v1/tenants/{tenantId}/suspend", Roles: []Role{RoleSuperAdmin}},
		{Method: "POST", Pattern: "/api/v1/tenants/{tenantId}/reactivate", Roles: []Role{RoleSuperAdmin}},
		{Method: "POST", Pattern: "/api/v1/tenants/{tenantId}/offboard", Roles: []Role{RoleSuperAdmin}},
		{Method: "GET", Pattern: "/api/v1/tenants/{tenantId}/export", Roles: []Role{RoleSuperAdmin}},
		{Method: "POST", Pattern: "/api/v1/tenants/{tenantId}/users", Roles: admins},
		{Method: "GET", Pattern: "/api/v1/operators", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/operators", Roles: admins},
		{Method: "PATCH", Pattern: "/api/v1/operators/{userId}", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/operators/{userId}/revoke-sessions", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/operators/{userId}/clear-otp-lockout", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/operators/{userId}/supervisor-pin", Roles: admins},

		// Masterdata
		{Method: "POST", Pattern: "/api/v1/societies", Roles: admins},
		{Method: "GET", Pattern: "/api/v1/species", Roles: AllRoles},
		{Method: "POST", Pattern: "/api/v1/species", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/fishermen", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/vessels", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/buyers", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/auctioneer-licences", Roles: admins},

		// Lots & Lifecycle
		{Method: "GET", Pattern: "/api/v1/lots", Roles: AllRoles},
		{Method: "POST", Pattern: "/api/v1/lots", Roles: ops},
		{Method: "POST", Pattern: "/api/v1/lots/{lotId}/inspect", Roles: inspectors},
		{Method: "POST", Pattern: "/api/v1/lots/{lotId}/void/request", Roles: ops},
		{Method: "POST", Pattern: "/api/v1/lots/{lotId}/void/approve", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/lots/{lotId}/withdraw", Roles: ops},
		{Method: "PATCH", Pattern: "/api/v1/lots/{lotId}/weight", Roles: ops},

		// Multi-floor Auction & Hammer Allocation
		{Method: "GET", Pattern: "/api/v1/auction/floors", Roles: AllRoles},
		{Method: "POST", Pattern: "/api/v1/auction/floors", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/auction/floors/{floorId}/active-lot", Roles: auctioneers},
		{Method: "POST", Pattern: "/api/v1/auction/floor/bids", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleLicensedAuctioneer, RoleWholesaleBuyer}},
		{Method: "POST", Pattern: "/api/v1/auction/floor/dutch/start", Roles: auctioneers},
		{Method: "POST", Pattern: "/api/v1/auction/floor/dutch/stop", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleLicensedAuctioneer, RoleWholesaleBuyer}},
		{Method: "POST", Pattern: "/api/v1/lots/{lotId}/allocate", Roles: auctioneers},
		{Method: "POST", Pattern: "/api/v1/auction/sessions/{sessionId}/close", Roles: auctioneers},

		// Ledger
		{Method: "GET", Pattern: "/api/v1/ledger/verify", Roles: finance},
		{Method: "GET", Pattern: "/api/v1/ledger/journals", Roles: finance},
		{Method: "POST", Pattern: "/api/v1/ledger/reversals", Roles: finance},

		// Beneficiary Bank Accounts & Payouts
		{Method: "POST", Pattern: "/api/v1/beneficiaries/bank-accounts", Roles: finance},
		{Method: "POST", Pattern: "/api/v1/beneficiaries/bank-accounts/{bankAccountId}/verify", Roles: finance},
		{Method: "POST", Pattern: "/api/v1/payout-batches", Roles: finance},
		{Method: "GET", Pattern: "/api/v1/payout-batches/{batchId}/file", Roles: finance},
		{Method: "POST", Pattern: "/api/v1/payout-batches/{batchId}/reconcile-items", Roles: finance},

		// Payment Intents
		{Method: "POST", Pattern: "/api/v1/payments/intents", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleAccountant, RoleWholesaleBuyer}},

		// Fisher Bonus Escrow Annual Release
		{Method: "POST", Pattern: "/api/v1/bonus-releases", Roles: finance},
		{Method: "POST", Pattern: "/api/v1/bonus-releases/{releaseId}/approve", Roles: finance},
		{Method: "GET", Pattern: "/api/v1/bonus-releases/{releaseId}/report", Roles: finance},

		// Notification DLT Templates & Outbox
		{Method: "GET", Pattern: "/api/v1/notification-templates", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/notification-templates", Roles: admins},

		// GST Tax Invoices, Bills of Supply, PDF & GSTR-1
		{Method: "POST", Pattern: "/api/v1/gst-documents/from-allocation/{allocationId}", Roles: finance},
		{Method: "GET", Pattern: "/api/v1/gst-documents/{documentId}/pdf", Roles: AllRoles},
		{Method: "GET", Pattern: "/api/v1/gst-documents/gstr1", Roles: finance},

		// Mode A SaaS Billing (SUPER_ADMIN managed)
		{Method: "PATCH", Pattern: "/api/v1/saas/tenants/{tenantId}/subscription", Roles: []Role{RoleSuperAdmin}},
		{Method: "POST", Pattern: "/api/v1/saas/tenants/{tenantId}/invoices", Roles: []Role{RoleSuperAdmin}},
		{Method: "POST", Pattern: "/api/v1/saas/invoices/{saasInvoiceId}/mark-paid", Roles: []Role{RoleSuperAdmin}},
		{Method: "POST", Pattern: "/api/v1/saas/tenants/{tenantId}/enforce-grace", Roles: []Role{RoleSuperAdmin}},

		// Business-Day Reports (<=92 days, paginated JSON + streaming CSV)
		{Method: "GET", Pattern: "/api/v1/reports/sales", Roles: AllRoles},
		{Method: "GET", Pattern: "/api/v1/reports/sales.csv", Roles: AllRoles},
	})
}
