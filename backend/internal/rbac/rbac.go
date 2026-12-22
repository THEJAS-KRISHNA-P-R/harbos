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

// GrantScope specifies the time-boxed, tenant-approved operator access grant scope required
// when a SUPER_ADMIN accesses a tenant-data route. Non-SUPER_ADMIN tenant members do not need a grant.
// GrantNone marks platform-level, public, webhook, self-service, or tenant-only routes.
type GrantScope string

const (
	GrantNone            GrantScope = ""
	GrantDataRead        GrantScope = "DATA_READ"
	GrantMasterdataWrite GrantScope = "MASTERDATA_WRITE"
	GrantLotWrite        GrantScope = "LOT_WRITE"
	GrantLedgerWrite     GrantScope = "LEDGER_WRITE"
)

type RoutePolicy struct {
	Method      string
	Pattern     string
	Public      bool
	DemoOnly    bool
	WebhookAuth bool
	Roles       []Role
	GrantScope  GrantScope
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

// PolicyFor returns the RoutePolicy for method+pattern if registered.
func (m *Matrix) PolicyFor(method, pattern string) (RoutePolicy, bool) {
	p, ok := m.routes[method+" "+pattern]
	return p, ok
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

// DefaultMatrix registers the HarbourOS RBAC rules including strict demoOnly and SUPER_ADMIN grant-scope gating.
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

		// Operator Access Grants (tenant-approved, time-boxed, no break-glass)
		{Method: "POST", Pattern: "/api/v1/access-grants", Roles: []Role{RoleSuperAdmin}},
		{Method: "GET", Pattern: "/api/v1/access-grants/mine", Roles: []Role{RoleSuperAdmin}},
		{Method: "GET", Pattern: "/api/v1/access-grants", Roles: []Role{RoleHarbourAdmin}},
		{Method: "GET", Pattern: "/api/v1/access-grants/active-banner", Roles: AllRoles},
		{Method: "POST", Pattern: "/api/v1/access-grants/{grantId}/step-up-otp", Roles: []Role{RoleHarbourAdmin}},
		{Method: "POST", Pattern: "/api/v1/access-grants/{grantId}/decision", Roles: []Role{RoleHarbourAdmin}},
		{Method: "POST", Pattern: "/api/v1/access-grants/{grantId}/revoke", Roles: []Role{RoleHarbourAdmin}},

		// Bootstrap, Realtime & Observability
		// Note: GET /api/v1/bootstrap returns shell metadata only for SUPER_ADMIN lacking DATA_READ.
		{Method: "GET", Pattern: "/api/v1/bootstrap", Roles: AllRoles},
		{Method: "GET", Pattern: "/api/v1/events/stream", Roles: AllRoles, GrantScope: GrantDataRead},
		{Method: "GET", Pattern: "/api/v1/metrics", Roles: admins, GrantScope: GrantDataRead},

		// Tenants & Operators
		{Method: "GET", Pattern: "/api/v1/tenants", Roles: []Role{RoleSuperAdmin}},
		{Method: "POST", Pattern: "/api/v1/tenants", Roles: []Role{RoleSuperAdmin}},
		{Method: "POST", Pattern: "/api/v1/tenants/{tenantId}/suspend", Roles: []Role{RoleSuperAdmin}},
		{Method: "POST", Pattern: "/api/v1/tenants/{tenantId}/reactivate", Roles: []Role{RoleSuperAdmin}},
		{Method: "POST", Pattern: "/api/v1/tenants/{tenantId}/offboard", Roles: []Role{RoleSuperAdmin}},
		{Method: "GET", Pattern: "/api/v1/tenants/{tenantId}/export", Roles: []Role{RoleSuperAdmin}, GrantScope: GrantDataRead},
		// Initial onboarding exception: allowed without grant ONLY when target tenant has 0 active HARBOUR_ADMINs (enforced in guarded()).
		{Method: "POST", Pattern: "/api/v1/tenants/{tenantId}/users", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "GET", Pattern: "/api/v1/operators", Roles: admins, GrantScope: GrantDataRead},
		{Method: "POST", Pattern: "/api/v1/operators", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "PATCH", Pattern: "/api/v1/operators/{userId}", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "POST", Pattern: "/api/v1/operators/{userId}/revoke-sessions", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "POST", Pattern: "/api/v1/operators/{userId}/clear-otp-lockout", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "POST", Pattern: "/api/v1/operators/{userId}/supervisor-pin", Roles: admins, GrantScope: GrantMasterdataWrite},

		// Masterdata
		{Method: "POST", Pattern: "/api/v1/societies", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "GET", Pattern: "/api/v1/species", Roles: AllRoles, GrantScope: GrantDataRead},
		{Method: "POST", Pattern: "/api/v1/species", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "POST", Pattern: "/api/v1/fishermen", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "POST", Pattern: "/api/v1/vessels", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "POST", Pattern: "/api/v1/buyers", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "POST", Pattern: "/api/v1/auctioneer-licences", Roles: admins, GrantScope: GrantMasterdataWrite},

		// Lots & Lifecycle
		{Method: "GET", Pattern: "/api/v1/lots", Roles: AllRoles, GrantScope: GrantDataRead},
		{Method: "POST", Pattern: "/api/v1/lots", Roles: ops, GrantScope: GrantLotWrite},
		{Method: "POST", Pattern: "/api/v1/lots/{lotId}/inspect", Roles: inspectors, GrantScope: GrantLotWrite},
		{Method: "POST", Pattern: "/api/v1/lots/{lotId}/void/request", Roles: ops, GrantScope: GrantLotWrite},
		{Method: "POST", Pattern: "/api/v1/lots/{lotId}/void/approve", Roles: admins, GrantScope: GrantLotWrite},
		{Method: "POST", Pattern: "/api/v1/lots/{lotId}/withdraw", Roles: ops, GrantScope: GrantLotWrite},
		{Method: "PATCH", Pattern: "/api/v1/lots/{lotId}/weight", Roles: ops, GrantScope: GrantLotWrite},

		// Multi-floor Auction & Hammer Allocation
		{Method: "GET", Pattern: "/api/v1/auction/floors", Roles: AllRoles, GrantScope: GrantDataRead},
		{Method: "POST", Pattern: "/api/v1/auction/floors", Roles: admins, GrantScope: GrantLedgerWrite},
		{Method: "POST", Pattern: "/api/v1/auction/floors/{floorId}/active-lot", Roles: auctioneers, GrantScope: GrantLedgerWrite},
		{Method: "POST", Pattern: "/api/v1/auction/floor/bids", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleLicensedAuctioneer, RoleWholesaleBuyer}, GrantScope: GrantLedgerWrite},
		{Method: "POST", Pattern: "/api/v1/auction/floor/dutch/start", Roles: auctioneers, GrantScope: GrantLedgerWrite},
		{Method: "POST", Pattern: "/api/v1/auction/floor/dutch/stop", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleLicensedAuctioneer, RoleWholesaleBuyer}, GrantScope: GrantLedgerWrite},
		{Method: "POST", Pattern: "/api/v1/lots/{lotId}/allocate", Roles: auctioneers, GrantScope: GrantLedgerWrite},
		{Method: "POST", Pattern: "/api/v1/auction/sessions/{sessionId}/close", Roles: auctioneers, GrantScope: GrantLedgerWrite},

		// Ledger
		{Method: "GET", Pattern: "/api/v1/ledger/verify", Roles: finance, GrantScope: GrantDataRead},
		{Method: "GET", Pattern: "/api/v1/ledger/journals", Roles: finance, GrantScope: GrantDataRead},
		{Method: "POST", Pattern: "/api/v1/ledger/reversals", Roles: finance, GrantScope: GrantLedgerWrite},

		// Beneficiary Bank Accounts & Payouts
		{Method: "POST", Pattern: "/api/v1/beneficiaries/bank-accounts", Roles: finance, GrantScope: GrantLedgerWrite},
		{Method: "POST", Pattern: "/api/v1/beneficiaries/bank-accounts/{bankAccountId}/verify", Roles: finance, GrantScope: GrantLedgerWrite},
		{Method: "POST", Pattern: "/api/v1/payout-batches", Roles: finance, GrantScope: GrantLedgerWrite},
		{Method: "GET", Pattern: "/api/v1/payout-batches/{batchId}/file", Roles: finance, GrantScope: GrantDataRead},
		{Method: "POST", Pattern: "/api/v1/payout-batches/{batchId}/reconcile-items", Roles: finance, GrantScope: GrantLedgerWrite},

		// Payment Intents
		{Method: "POST", Pattern: "/api/v1/payments/intents", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleAccountant, RoleWholesaleBuyer}, GrantScope: GrantLedgerWrite},

		// Fisher Bonus Escrow Annual Release
		{Method: "POST", Pattern: "/api/v1/bonus-releases", Roles: finance, GrantScope: GrantLedgerWrite},
		{Method: "POST", Pattern: "/api/v1/bonus-releases/{releaseId}/approve", Roles: finance, GrantScope: GrantLedgerWrite},
		{Method: "GET", Pattern: "/api/v1/bonus-releases/{releaseId}/report", Roles: finance, GrantScope: GrantDataRead},

		// Notification DLT Templates & Outbox
		{Method: "GET", Pattern: "/api/v1/notification-templates", Roles: admins, GrantScope: GrantDataRead},
		{Method: "POST", Pattern: "/api/v1/notification-templates", Roles: admins, GrantScope: GrantMasterdataWrite},

		// GST Tax Invoices, Bills of Supply, PDF & GSTR-1
		{Method: "POST", Pattern: "/api/v1/gst-documents/from-allocation/{allocationId}", Roles: finance, GrantScope: GrantLedgerWrite},
		{Method: "GET", Pattern: "/api/v1/gst-documents/{documentId}/pdf", Roles: AllRoles, GrantScope: GrantDataRead},
		{Method: "GET", Pattern: "/api/v1/gst-documents/gstr1", Roles: finance, GrantScope: GrantDataRead},

		// Mode A SaaS Billing (SUPER_ADMIN managed platform billing)
		{Method: "PATCH", Pattern: "/api/v1/saas/tenants/{tenantId}/subscription", Roles: []Role{RoleSuperAdmin}},
		{Method: "POST", Pattern: "/api/v1/saas/tenants/{tenantId}/invoices", Roles: []Role{RoleSuperAdmin}},
		{Method: "POST", Pattern: "/api/v1/saas/invoices/{saasInvoiceId}/mark-paid", Roles: []Role{RoleSuperAdmin}},
		{Method: "POST", Pattern: "/api/v1/saas/tenants/{tenantId}/enforce-grace", Roles: []Role{RoleSuperAdmin}},

		// Business-Day Reports (<=92 days, paginated JSON + streaming CSV)
		{Method: "GET", Pattern: "/api/v1/reports/sales", Roles: AllRoles, GrantScope: GrantDataRead},
		{Method: "GET", Pattern: "/api/v1/reports/sales.csv", Roles: AllRoles, GrantScope: GrantDataRead},
		{Method: "GET", Pattern: "/api/v1/reports/{reportType}", Roles: AllRoles, GrantScope: GrantDataRead},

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

		{Method: "GET", Pattern: "/api/v1/admin/users", Roles: admins, GrantScope: GrantDataRead},
		{Method: "POST", Pattern: "/api/v1/admin/users", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "PATCH", Pattern: "/api/v1/admin/users/{userId}", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "PATCH", Pattern: "/api/v1/admin/users/{userId}/status", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "POST", Pattern: "/api/v1/admin/users/{userId}/status", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "POST", Pattern: "/api/v1/admin/users/{userId}/supervisor-pin", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "POST", Pattern: "/api/v1/admin/users/{userId}/revoke-sessions", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "POST", Pattern: "/api/v1/admin/users/{userId}/clear-otp-lockout", Roles: admins, GrantScope: GrantMasterdataWrite},

		{Method: "GET", Pattern: "/api/v1/lots/open", Roles: AllRoles, GrantScope: GrantDataRead},
		{Method: "POST", Pattern: "/api/v1/lots/verify-qr", Roles: AllRoles, GrantScope: GrantDataRead},
		{Method: "POST", Pattern: "/api/v1/lots/{lotId}/reprint", Roles: ops, GrantScope: GrantLotWrite},
		{Method: "POST", Pattern: "/api/v1/lots/{lotId}/ai-assist", Roles: inspectors, GrantScope: GrantLotWrite},
		{Method: "POST", Pattern: "/api/v1/sync/commands", Roles: AllRoles, GrantScope: GrantLotWrite},

		{Method: "GET", Pattern: "/api/v1/auction/floor", Roles: AllRoles, GrantScope: GrantDataRead},
		{Method: "POST", Pattern: "/api/v1/auction/floor/active-lot", Roles: auctioneers, GrantScope: GrantLedgerWrite},
		{Method: "POST", Pattern: "/api/v1/auction/floor/bid", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleLicensedAuctioneer, RoleWholesaleBuyer}, GrantScope: GrantLedgerWrite},
		{Method: "DELETE", Pattern: "/api/v1/auction/floor/bids/{bidId}", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleLicensedAuctioneer, RoleWholesaleBuyer}, GrantScope: GrantLedgerWrite},
		{Method: "POST", Pattern: "/api/v1/auction/sessions/{sessionId}/lease", Roles: auctioneers, GrantScope: GrantLedgerWrite},

		{Method: "GET", Pattern: "/api/v1/buyers/{buyerId}/summary", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleAccountant, RoleWholesaleBuyer}, GrantScope: GrantDataRead},
		{Method: "GET", Pattern: "/api/v1/buyers/{buyerId}/payment-intents", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleAccountant, RoleWholesaleBuyer}, GrantScope: GrantDataRead},
		{Method: "POST", Pattern: "/api/v1/buyers/{buyerId}/payment-intents", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleAccountant, RoleWholesaleBuyer}, GrantScope: GrantLedgerWrite},
		{Method: "POST", Pattern: "/api/v1/buyers/{buyerId}/receipts", Roles: finance, GrantScope: GrantLedgerWrite},
		{Method: "GET", Pattern: "/api/v1/fishers/{fishermanId}/passbook", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleAccountant, RoleFishermanBoatOwner}, GrantScope: GrantDataRead},
		{Method: "GET", Pattern: "/api/v1/fishers/{fishermanId}/passbook.pdf", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleAccountant, RoleFishermanBoatOwner}, GrantScope: GrantDataRead},

		{Method: "POST", Pattern: "/api/v1/masterdata/species", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "POST", Pattern: "/api/v1/masterdata/fishermen", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "POST", Pattern: "/api/v1/masterdata/vessels", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "POST", Pattern: "/api/v1/masterdata/buyers", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "POST", Pattern: "/api/v1/masterdata/licences", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "POST", Pattern: "/api/v1/masterdata/coop-societies", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "POST", Pattern: "/api/v1/masterdata/sessions", Roles: auctioneers, GrantScope: GrantLedgerWrite},
		{Method: "POST", Pattern: "/api/v1/masterdata/{entityType}/{entityId}/deactivate", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "POST", Pattern: "/api/v1/masterdata/import/{entityType}", Roles: admins, GrantScope: GrantMasterdataWrite},

		{Method: "GET", Pattern: "/api/v1/beneficiary-bank-accounts", Roles: finance, GrantScope: GrantDataRead},
		{Method: "POST", Pattern: "/api/v1/beneficiary-bank-accounts", Roles: finance, GrantScope: GrantLedgerWrite},
		{Method: "DELETE", Pattern: "/api/v1/beneficiary-bank-accounts/{bankAccountId}", Roles: finance, GrantScope: GrantLedgerWrite},
		{Method: "POST", Pattern: "/api/v1/beneficiary-bank-accounts/{bankAccountId}/verify-manual", Roles: finance, GrantScope: GrantLedgerWrite},
		{Method: "POST", Pattern: "/api/v1/beneficiary-bank-accounts/{bankAccountId}/verify-penny-drop", Roles: finance, GrantScope: GrantLedgerWrite},

		{Method: "GET", Pattern: "/api/v1/payout-batches/{batchId}/items", Roles: finance, GrantScope: GrantDataRead},
		{Method: "POST", Pattern: "/api/v1/payout-batches/{batchId}/submit", Roles: finance, GrantScope: GrantLedgerWrite},
		{Method: "POST", Pattern: "/api/v1/payout-batches/{batchId}/reconcile", Roles: finance, GrantScope: GrantLedgerWrite},
		{Method: "POST", Pattern: "/api/v1/payout-batches/{batchId}/retry-failed", Roles: finance, GrantScope: GrantLedgerWrite},
		{Method: "POST", Pattern: "/api/v1/payout-batches/bulk-reconcile", Roles: finance, GrantScope: GrantLedgerWrite},

		{Method: "GET", Pattern: "/api/v1/bonus-escrow-releases", Roles: finance, GrantScope: GrantDataRead},
		{Method: "POST", Pattern: "/api/v1/bonus-escrow-releases", Roles: finance, GrantScope: GrantLedgerWrite},
		{Method: "POST", Pattern: "/api/v1/bonus-escrow-releases/schedule", Roles: admins, GrantScope: GrantLedgerWrite},
		{Method: "PATCH", Pattern: "/api/v1/bonus-escrow-releases/schedule", Roles: admins, GrantScope: GrantLedgerWrite},
		{Method: "POST", Pattern: "/api/v1/bonus-escrow-releases/{releaseId}/approve", Roles: finance, GrantScope: GrantLedgerWrite},

		{Method: "GET", Pattern: "/api/v1/notifications/templates", Roles: admins, GrantScope: GrantDataRead},
		{Method: "POST", Pattern: "/api/v1/notifications/templates", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "PUT", Pattern: "/api/v1/notifications/templates", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "DELETE", Pattern: "/api/v1/notifications/templates/{templateId}", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "GET", Pattern: "/api/v1/notifications/outbox", Roles: admins, GrantScope: GrantDataRead},
		{Method: "POST", Pattern: "/api/v1/notifications/outbox/process", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "POST", Pattern: "/api/v1/notifications/outbox/{eventId}/requeue", Roles: admins, GrantScope: GrantMasterdataWrite},

		{Method: "GET", Pattern: "/api/v1/gst-documents", Roles: AllRoles, GrantScope: GrantDataRead},
		{Method: "GET", Pattern: "/api/v1/saas/invoices", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleAccountant}},
		{Method: "POST", Pattern: "/api/v1/saas/invoices/generate", Roles: []Role{RoleSuperAdmin}},
		{Method: "PATCH", Pattern: "/api/v1/saas/subscriptions/{tenantId}", Roles: []Role{RoleSuperAdmin}},
		{Method: "POST", Pattern: "/api/v1/saas/billing/evaluate-grace", Roles: []Role{RoleSuperAdmin}},

		{Method: "GET", Pattern: "/api/v1/benchmarks/harbours", Roles: []Role{RoleSuperAdmin}},
		// Note: GET /api/v1/governance/migrations returns schema_migrations only unless SUPER_ADMIN holds DATA_READ.
		{Method: "GET", Pattern: "/api/v1/governance/migrations", Roles: []Role{RoleSuperAdmin}},
		{Method: "GET", Pattern: "/api/v1/governance/trawl-ban", Roles: AllRoles, GrantScope: GrantDataRead},
		{Method: "POST", Pattern: "/api/v1/governance/trawl-ban", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "GET", Pattern: "/api/v1/governance/audit-archive", Roles: admins, GrantScope: GrantDataRead},
		{Method: "POST", Pattern: "/api/v1/reports/shadow-diff", Roles: finance, GrantScope: GrantLedgerWrite},
		{Method: "GET", Pattern: "/api/v1/ledger/audit-imports", Roles: finance, GrantScope: GrantDataRead},
		{Method: "POST", Pattern: "/api/v1/policies", Roles: []Role{RoleSuperAdmin}},
		{Method: "POST", Pattern: "/api/v1/floor-prices", Roles: admins, GrantScope: GrantMasterdataWrite},
		{Method: "GET", Pattern: "/api/v1/trip-settlements", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleAccountant, RoleFishermanBoatOwner}, GrantScope: GrantDataRead},
		{Method: "POST", Pattern: "/api/v1/trip-settlements", Roles: []Role{RoleHarbourAdmin, RoleAccountant}},
		{Method: "POST", Pattern: "/api/v1/webhooks/reprocess/{webhookEventId}", Roles: []Role{RoleAccountant, RoleSuperAdmin}, GrantScope: GrantLedgerWrite},
		{Method: "GET", Pattern: "/api/v1/payments/reconciliation", Roles: []Role{RoleSuperAdmin, RoleHarbourAdmin, RoleAccountant}, GrantScope: GrantDataRead},
		{Method: "POST", Pattern: "/api/v1/admin/sms-quota/override", Roles: []Role{RoleSuperAdmin}},
	})
}
