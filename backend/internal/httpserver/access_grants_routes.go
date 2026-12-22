package httpserver

import (
	"context"
	"net/http"
	"strings"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/modules/common"
	"github.com/harbouros/backend/internal/modules/grants"
	"github.com/harbouros/backend/internal/rbac"
)

// requireGrantForSuperAdmin is the single enforcement helper for SUPER_ADMIN access to
// tenant-data routes. There is deliberately NO break-glass / emergency override path.
//
// Narrow onboarding exception: POST /api/v1/tenants/{tenantId}/users is permitted without
// a grant ONLY when targetTenantID currently has zero active HARBOUR_ADMIN users, so the
// first tenant administrator can be onboarded to approve future grants.
func (s *Server) requireGrantForSuperAdmin(ctx context.Context, pattern, targetTenantID, actorUserID string, requiredScope rbac.GrantScope) (string, error) {
	if requiredScope == rbac.GrantNone {
		return "", nil
	}
	if strings.TrimSpace(targetTenantID) == "" {
		return "", common.ErrForbidden("OPERATOR_ACCESS_GRANT_REQUIRED", "Target tenant required for access grant verification")
	}
	if s.Grants == nil || s.Pools == nil || s.Pools.Platform == nil {
		return "", common.ErrForbidden("OPERATOR_ACCESS_GRANT_REQUIRED", "Operator access grant verifier unavailable")
	}
	if pattern == "/api/v1/tenants/{tenantId}/users" {
		hasAdmin, err := s.Grants.HasActiveHarbourAdmin(ctx, targetTenantID)
		if err != nil {
			return "", err
		}
		if !hasAdmin {
			return "", nil
		}
	}
	return s.Grants.CheckActiveGrant(ctx, targetTenantID, actorUserID, requiredScope)
}

func (s *Server) registerAccessGrantRoutes() {
	// SUPER_ADMIN requests a time-boxed, single-scope grant for a specific tenant.
	s.mux.HandleFunc("POST /api/v1/access-grants", s.guarded("POST", "/api/v1/access-grants", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in grants.RequestGrantInput
		if !decodeJSON(w, r, &in) {
			return
		}
		if strings.TrimSpace(in.TenantID) == "" {
			in.TenantID = claims.TenantID
		}
		res, err := s.Grants.RequestGrant(r.Context(), *claims, in)
		s.respond(w, r, http.StatusCreated, res, err)
	}))

	// SUPER_ADMIN lists their own requested/active/historical grants.
	s.mux.HandleFunc("GET /api/v1/access-grants/mine", s.guarded("GET", "/api/v1/access-grants/mine", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		tenantFilter := strings.TrimSpace(r.URL.Query().Get("tenantId"))
		list, err := s.Grants.ListMyGrants(r.Context(), claims.Sub, tenantFilter)
		s.respond(w, r, http.StatusOK, map[string]any{"grants": list}, err)
	}))

	// HARBOUR_ADMIN views all pending, active, and historical grants (plus audit actions taken under each).
	s.mux.HandleFunc("GET /api/v1/access-grants", s.guarded("GET", "/api/v1/access-grants", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		list, err := s.Grants.ListGrantsForTenant(r.Context(), claims.TenantID)
		s.respond(w, r, http.StatusOK, map[string]any{"grants": list}, err)
	}))

	// All tenant users poll this lightweight endpoint for the persistent active-grant warning banner.
	s.mux.HandleFunc("GET /api/v1/access-grants/active-banner", s.guarded("GET", "/api/v1/access-grants/active-banner", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		list, err := s.Grants.ListActiveGrantsForBanner(r.Context(), claims.TenantID)
		w.Header().Set("Cache-Control", "no-store")
		s.respond(w, r, http.StatusOK, map[string]any{"activeGrants": list}, err)
	}))

	// HARBOUR_ADMIN requests a fresh step-up OTP to approve or deny a PENDING access grant.
	s.mux.HandleFunc("POST /api/v1/access-grants/{grantId}/step-up-otp", s.guarded("POST", "/api/v1/access-grants/{grantId}/step-up-otp", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		res, err := s.Identity.RequestOTP(r.Context(), claims.PhoneE164, clientIP(r, s.Cfg.TrustProxy))
		s.respond(w, r, http.StatusOK, res, err)
	}))

	// HARBOUR_ADMIN approves or denies a PENDING grant with a fresh (<5m) single-use step-up OTP.
	s.mux.HandleFunc("POST /api/v1/access-grants/{grantId}/decision", s.guarded("POST", "/api/v1/access-grants/{grantId}/decision", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in grants.DecisionInput
		if !decodeJSON(w, r, &in) {
			return
		}
		res, err := s.Grants.ApproveOrDenyGrant(r.Context(), *claims, r.PathValue("grantId"), in)
		s.respond(w, r, http.StatusOK, res, err)
	}))

	// HARBOUR_ADMIN immediately revokes an ACTIVE or PENDING grant (effective on the very next request).
	s.mux.HandleFunc("POST /api/v1/access-grants/{grantId}/revoke", s.guarded("POST", "/api/v1/access-grants/{grantId}/revoke", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		res, err := s.Grants.RevokeGrant(r.Context(), *claims, r.PathValue("grantId"))
		s.respond(w, r, http.StatusOK, res, err)
	}))
}
