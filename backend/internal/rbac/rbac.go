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
	routes   map[string]RoutePolicy
	policies []RoutePolicy
}

func NewMatrix(policies []RoutePolicy) *Matrix {
	m := &Matrix{
		routes:   make(map[string]RoutePolicy, len(policies)),
		policies: slices.Clone(policies),
	}
	for _, p := range policies {
		m.routes[p.Method+" "+p.Pattern] = p
	}
	return m
}

// Policies returns a snapshot copy of every registered route policy for docs/AUTHZ.md generation and drift tests.
func (m *Matrix) Policies() []RoutePolicy {
	return slices.Clone(m.policies)
}

// EntityBoundRoles enumerates every role that must carry a non-empty EntityRefID matching the target entity.
var EntityBoundRoles = []Role{
	RoleWholesaleBuyer,
	RoleFishermanBoatOwner,
}

func IsEntityBoundRole(role Role) bool {
	return slices.Contains(EntityBoundRoles, role)
}

// RequireEntityRef enforces fail-closed ownership checks for entity-bound roles.
// Empty EntityRefID or mismatch ALWAYS returns false (caller must return 403 Forbidden).
func RequireEntityRef(role Role, claimEntityRefID, targetEntityID string) bool {
	if !IsEntityBoundRole(role) {
		return true
	}
	if claimEntityRefID == "" || targetEntityID == "" {
		return false
	}
	return claimEntityRefID == targetEntityID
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
		{Method: "GET", Pattern: "/api/v1/setup/status", Public: true},
		{Method: "POST", Pattern: "/api/v1/setup/bootstrap", Public: true},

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
		{Method: "GET", Pattern: "/api/v1/reports/{reportType}", Roles: AllRoles},

		// Frontend SPA compatibility & workspace routes (strictly RBAC-enforced)
		{Method: "POST", Pattern: "/api/v1/auth/tenant-switch", Roles: []Role{RoleSuperAdmin}},
		{Method: "GET", Pattern: "/api/v1/auth/profile", Roles: AllRoles},
		{Method: "PATCH", Pattern: "/api/v1/auth/profile", Roles: AllRoles},
		{Method: "POST", Pattern: "/api/v1/auth/profile", Roles: AllRoles},
		{Method: "PATCH", Pattern: "/api/v1/auth/locale", Roles: AllRoles},
		{Method: "POST", Pattern: "/api/v1/auth/locale", Roles: AllRoles},
		{Method: "GET", Pattern: "/api/v1/auth/session-history", Roles: AllRoles},
		{Method: "POST", Pattern: "/api/v1/auth/consent", Roles: AllRoles},
		{Method: "GET", Pattern: "/api/v1/privacy/export", Roles: AllRoles},
		{Method: "POST", Pattern: "/api/v1/privacy/erase", Roles: AllRoles},

		{Method: "GET", Pattern: "/api/v1/admin/users", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/admin/users", Roles: admins},
		{Method: "PATCH", Pattern: "/api/v1/admin/users/{userId}", Roles: admins},
		{Method: "PATCH", Pattern: "/api/v1/admin/users/{userId}/status", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/admin/users/{userId}/status", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/admin/users/{userId}/supervisor-pin", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/admin/users/{userId}/revoke-sessions", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/admin/users/{userId}/clear-otp-lockout", Roles: admins},

		{Method: "GET", Pattern: "/api/v1/lots/open", Roles: AllRoles},
		{Method: "POST", Pattern: "/api/v1/lots/verify-qr", Roles: AllRoles},
		{Method: "POST", Pattern: "/api/v1/lots/{lotId}/reprint", Roles: ops},
		{Method: "POST", Pattern: "/api/v1/lots/{lotId}/ai-assist", Roles: inspectors},
		{Method: "POST", Pattern: "/api/v1/sync/commands", Roles: AllRoles},

		{Method: "GET", Pattern: "/api/v1/auction/floor", Roles: AllRoles},
		{Method: "POST", Pattern: "/api/v1/auction/floor/active-lot", Roles: auctioneers},
		{Method: "POST", Pattern: "/api/v1/auction/floor/bid", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleLicensedAuctioneer, RoleWholesaleBuyer}},
		{Method: "DELETE", Pattern: "/api/v1/auction/floor/bids/{bidId}", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleLicensedAuctioneer, RoleWholesaleBuyer}},
		{Method: "POST", Pattern: "/api/v1/auction/sessions/{sessionId}/lease", Roles: auctioneers},

		{Method: "GET", Pattern: "/api/v1/buyers/{buyerId}/summary", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleAccountant, RoleWholesaleBuyer}},
		{Method: "GET", Pattern: "/api/v1/buyers/{buyerId}/payment-intents", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleAccountant, RoleWholesaleBuyer}},
		{Method: "POST", Pattern: "/api/v1/buyers/{buyerId}/payment-intents", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleAccountant, RoleWholesaleBuyer}},
		{Method: "POST", Pattern: "/api/v1/buyers/{buyerId}/receipts", Roles: finance},
		{Method: "GET", Pattern: "/api/v1/fishers/{fishermanId}/passbook", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleAccountant, RoleFishermanBoatOwner}},
		{Method: "GET", Pattern: "/api/v1/fishers/{fishermanId}/passbook.pdf", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleAccountant, RoleFishermanBoatOwner}},

		{Method: "POST", Pattern: "/api/v1/masterdata/species", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/masterdata/fishermen", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/masterdata/vessels", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/masterdata/buyers", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/masterdata/licences", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/masterdata/coop-societies", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/masterdata/sessions", Roles: auctioneers},
		{Method: "POST", Pattern: "/api/v1/masterdata/{entityType}/{entityId}/deactivate", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/masterdata/import/{entityType}", Roles: admins},

		{Method: "GET", Pattern: "/api/v1/beneficiary-bank-accounts", Roles: finance},
		{Method: "POST", Pattern: "/api/v1/beneficiary-bank-accounts", Roles: finance},
		{Method: "DELETE", Pattern: "/api/v1/beneficiary-bank-accounts/{bankAccountId}", Roles: finance},
		{Method: "POST", Pattern: "/api/v1/beneficiary-bank-accounts/{bankAccountId}/verify-manual", Roles: finance},
		{Method: "POST", Pattern: "/api/v1/beneficiary-bank-accounts/{bankAccountId}/verify-penny-drop", Roles: finance},

		{Method: "GET", Pattern: "/api/v1/payout-batches/{batchId}/items", Roles: finance},
		{Method: "POST", Pattern: "/api/v1/payout-batches/{batchId}/submit", Roles: finance},
		{Method: "POST", Pattern: "/api/v1/payout-batches/{batchId}/reconcile", Roles: finance},
		{Method: "POST", Pattern: "/api/v1/payout-batches/{batchId}/retry-failed", Roles: finance},
		{Method: "POST", Pattern: "/api/v1/payout-batches/bulk-reconcile", Roles: finance},

		{Method: "GET", Pattern: "/api/v1/bonus-escrow-releases", Roles: finance},
		{Method: "POST", Pattern: "/api/v1/bonus-escrow-releases", Roles: finance},
		{Method: "POST", Pattern: "/api/v1/bonus-escrow-releases/schedule", Roles: admins},
		{Method: "PATCH", Pattern: "/api/v1/bonus-escrow-releases/schedule", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/bonus-escrow-releases/{releaseId}/approve", Roles: finance},

		{Method: "GET", Pattern: "/api/v1/notifications/templates", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/notifications/templates", Roles: admins},
		{Method: "PUT", Pattern: "/api/v1/notifications/templates", Roles: admins},
		{Method: "DELETE", Pattern: "/api/v1/notifications/templates/{templateId}", Roles: admins},
		{Method: "GET", Pattern: "/api/v1/notifications/outbox", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/notifications/outbox/process", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/notifications/outbox/{eventId}/requeue", Roles: admins},

		{Method: "GET", Pattern: "/api/v1/gst-documents", Roles: AllRoles},
		{Method: "GET", Pattern: "/api/v1/saas/invoices", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleAccountant}},
		{Method: "POST", Pattern: "/api/v1/saas/invoices/generate", Roles: []Role{RoleSuperAdmin}},
		{Method: "PATCH", Pattern: "/api/v1/saas/subscriptions/{tenantId}", Roles: []Role{RoleSuperAdmin}},
		{Method: "POST", Pattern: "/api/v1/saas/billing/evaluate-grace", Roles: []Role{RoleSuperAdmin}},

		{Method: "GET", Pattern: "/api/v1/benchmarks/harbours", Roles: []Role{RoleSuperAdmin}},
		{Method: "GET", Pattern: "/api/v1/governance/migrations", Roles: []Role{RoleSuperAdmin}},
		{Method: "GET", Pattern: "/api/v1/governance/trawl-ban", Roles: AllRoles},
		{Method: "POST", Pattern: "/api/v1/governance/trawl-ban", Roles: admins},
		{Method: "GET", Pattern: "/api/v1/governance/audit-archive", Roles: admins},
		{Method: "POST", Pattern: "/api/v1/reports/shadow-diff", Roles: finance},
		{Method: "GET", Pattern: "/api/v1/ledger/audit-imports", Roles: finance},
		{Method: "POST", Pattern: "/api/v1/policies", Roles: []Role{RoleSuperAdmin}},
		{Method: "POST", Pattern: "/api/v1/floor-prices", Roles: admins},
		{Method: "GET", Pattern: "/api/v1/trip-settlements", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleAccountant, RoleFishermanBoatOwner}},
		{Method: "POST", Pattern: "/api/v1/trip-settlements", Roles: []Role{RoleHarbourAdmin, RoleAccountant}},
		{Method: "POST", Pattern: "/api/v1/webhooks/reprocess/{webhookEventId}", Roles: []Role{RoleAccountant, RoleSuperAdmin}},
		{Method: "GET", Pattern: "/api/v1/payments/reconciliation", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleAccountant}},
		{Method: "POST", Pattern: "/api/v1/admin/sms-quota/override", Roles: []Role{RoleSuperAdmin}},
	})
}
