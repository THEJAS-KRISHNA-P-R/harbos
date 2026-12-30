package grants

import (
	"context"
	"errors"
	"math"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/db"
	"github.com/harbouros/backend/internal/modules/common"
	"github.com/harbouros/backend/internal/modules/identity"
	"github.com/harbouros/backend/internal/modules/notifications"
	"github.com/harbouros/backend/internal/rbac"
)

const (
	MaxGrantDuration  = 60 * time.Minute
	StepUpOTPMaxAge   = 5 * time.Minute
	MinReasonLength   = 20
	TemplateAccessReq = "OPERATOR_ACCESS_REQUESTED"
)

var validScopes = map[string]bool{
	string(rbac.GrantDataRead):        true,
	string(rbac.GrantMasterdataWrite): true,
	string(rbac.GrantLotWrite):        true,
	string(rbac.GrantLedgerWrite):     true,
}

type Service struct {
	Pools         *db.Pools
	Identity      *identity.Service
	Notifications *notifications.Service
	Now           func() time.Time
}

func NewService(pools *db.Pools, idSvc *identity.Service, notifSvc *notifications.Service) *Service {
	return &Service{Pools: pools, Identity: idSvc, Notifications: notifSvc, Now: time.Now}
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now().UTC()
	}
	return time.Now().UTC()
}

type AccessGrantView struct {
	ID               string           `json:"id"`
	TenantID         string           `json:"tenantId"`
	RequestedBy      string           `json:"requestedBy"`
	RequestedByName  string           `json:"requestedByName,omitempty"`
	ApprovedBy       string           `json:"approvedBy,omitempty"`
	ApprovedByName   string           `json:"approvedByName,omitempty"`
	Scope            string           `json:"scope"`
	Reason           string           `json:"reason"`
	TicketRef        string           `json:"ticketRef,omitempty"`
	Status           string           `json:"status"`
	RequestedAt      string           `json:"requestedAt"`
	ApprovedAt       string           `json:"approvedAt,omitempty"`
	ExpiresAt        string           `json:"expiresAt,omitempty"`
	RevokedAt        string           `json:"revokedAt,omitempty"`
	RevokedBy        string           `json:"revokedBy,omitempty"`
	RemainingSeconds int64            `json:"remainingSeconds"`
	Actions          []GrantAuditItem `json:"actions,omitempty"`
}

type GrantAuditItem struct {
	AuditID     string `json:"auditId"`
	ActionCode  string `json:"actionCode"`
	TargetType  string `json:"targetType"`
	TargetID    string `json:"targetId"`
	ActorUserID string `json:"actorUserId"`
	DetailsJSON string `json:"detailsJson"`
	CreatedAt   string `json:"createdAt"`
}

type RequestGrantInput struct {
	TenantID  string `json:"tenantId"`
	Scope     string `json:"scope"`
	Reason    string `json:"reason"`
	TicketRef string `json:"ticketRef"`
}

type DecisionInput struct {
	Approve       bool   `json:"approve"`
	DurationMin   int    `json:"durationMinutes"`
	ChallengeID   string `json:"challengeId"`
	OTP           string `json:"otp"`
	DenialReason  string `json:"denialReason,omitempty"`
}

// RequestGrant lets a SUPER_ADMIN request a time-boxed access grant for one tenant & one scope.
// It notifies all active HARBOUR_ADMINs of that tenant via SMS & WhatsApp outbox plus audit log.
func (s *Service) RequestGrant(ctx context.Context, claims auth.SessionClaims, in RequestGrantInput) (AccessGrantView, error) {
	if claims.Role != string(rbac.RoleSuperAdmin) {
		return AccessGrantView{}, common.ErrForbidden("FORBIDDEN", "Only SUPER_ADMIN may request operator access grants")
	}
	tenantID := strings.TrimSpace(in.TenantID)
	scope := strings.ToUpper(strings.TrimSpace(in.Scope))
	reason := strings.TrimSpace(in.Reason)
	ticket := strings.TrimSpace(in.TicketRef)

	if tenantID == "" {
		return AccessGrantView{}, common.ErrBadRequest("TENANT_REQUIRED", "tenantId is required")
	}
	if !validScopes[scope] {
		return AccessGrantView{}, common.ErrBadRequest("INVALID_SCOPE", "scope must be DATA_READ, MASTERDATA_WRITE, LOT_WRITE, or LEDGER_WRITE")
	}
	if len([]rune(reason)) < MinReasonLength {
		return AccessGrantView{}, common.ErrBadRequest("REASON_TOO_SHORT", "Reason must be at least 20 characters")
	}

	now := s.now()
	grantID := common.NewID("grt")
	var adminPhones []string
	var view AccessGrantView

	err := s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		var status string
		if err := tx.QueryRow(ctx, `SELECT status FROM core.tenants WHERE tenant_id = $1`, tenantID).Scan(&status); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return common.ErrNotFound("TENANT_NOT_FOUND", "Tenant not found")
			}
			return err
		}
		var ticketPtr *string
		if ticket != "" {
			ticketPtr = &ticket
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO core.access_grants (
				id, tenant_id, requested_by, scope, reason, ticket_ref, status, requested_at
			) VALUES ($1, $2, $3, $4, $5, $6, 'PENDING', $7)
		`, grantID, tenantID, claims.Sub, scope, reason, ticketPtr, now); err != nil {
			return err
		}

		// Collect active HARBOUR_ADMIN recipients for outbox notifications.
		rows, err := tx.Query(ctx, `
			SELECT phone_e164 FROM core.users
			WHERE tenant_id = $1 AND role = 'HARBOUR_ADMIN' AND is_active = true AND erased_at IS NULL
		`, tenantID)
		if err != nil {
			return err
		}
		for rows.Next() {
			var ph string
			if err := rows.Scan(&ph); err == nil && strings.TrimSpace(ph) != "" {
				adminPhones = append(adminPhones, ph)
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}

		if err := common.WriteAudit(ctx, tx, tenantID, claims.Sub, claims.Role, "ACCESS_GRANT_REQUESTED", "ACCESS_GRANT", grantID, map[string]any{
			"scope": scope, "reason": reason, "ticketRef": ticket,
		}, now); err != nil {
			return err
		}
		view = AccessGrantView{
			ID:              grantID,
			TenantID:        tenantID,
			RequestedBy:     claims.Sub,
			RequestedByName: claims.FullName,
			Scope:           scope,
			Reason:          reason,
			TicketRef:       ticket,
			Status:          "PENDING",
			RequestedAt:     common.NowUTCISO(now),
		}
		return nil
	})
	if err != nil {
		return AccessGrantView{}, err
	}

	// Best-effort outbox notification dispatch (SMS & WhatsApp) to every tenant HARBOUR_ADMIN.
	if s.Notifications != nil {
		payload := map[string]any{
			"grantId":     grantID,
			"scope":       scope,
			"requestedBy": claims.FullName,
			"ticketRef":   ticket,
			"reason":      reason,
		}
		for _, phone := range adminPhones {
			_, _ = s.Notifications.Enqueue(ctx, tenantID, "SMS", phone, TemplateAccessReq, payload)
			_, _ = s.Notifications.Enqueue(ctx, tenantID, "WHATSAPP", phone, TemplateAccessReq, payload)
		}
	}
	return view, nil
}

// ApproveOrDenyGrant lets a same-tenant HARBOUR_ADMIN approve or deny a PENDING grant after a fresh (<5m) step-up OTP.
func (s *Service) ApproveOrDenyGrant(ctx context.Context, claims auth.SessionClaims, grantID string, in DecisionInput) (AccessGrantView, error) {
	if claims.Role != string(rbac.RoleHarbourAdmin) {
		return AccessGrantView{}, common.ErrForbidden("FORBIDDEN", "Only a tenant HARBOUR_ADMIN may approve or deny operator access grants")
	}
	grantID = strings.TrimSpace(grantID)
	if grantID == "" {
		return AccessGrantView{}, common.ErrBadRequest("GRANT_ID_REQUIRED", "grantId is required")
	}
	if s.Identity == nil {
		return AccessGrantView{}, common.ErrForbidden("STEP_UP_UNAVAILABLE", "Step-up OTP verifier unavailable")
	}
	// Fresh step-up OTP (< 5 min old), consumed atomically (single-use).
	if err := s.Identity.VerifyStepUpOTP(ctx, claims.PhoneE164, in.ChallengeID, in.OTP, StepUpOTPMaxAge); err != nil {
		return AccessGrantView{}, err
	}

	durMin := in.DurationMin
	if durMin <= 0 {
		durMin = 60
	}
	if durMin > 60 {
		return AccessGrantView{}, common.ErrBadRequest("DURATION_EXCEEDS_MAX", "Grant duration cannot exceed 60 minutes")
	}

	now := s.now()
	var view AccessGrantView

	err := s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		var requestedBy, scope, reason, curStatus string
		var ticketPtr *string
		var reqAt time.Time
		if err := tx.QueryRow(ctx, `
			SELECT requested_by, scope, reason, ticket_ref, status, requested_at
			FROM core.access_grants
			WHERE id = $1 AND tenant_id = $2
			FOR UPDATE
		`, grantID, claims.TenantID).Scan(&requestedBy, &scope, &reason, &ticketPtr, &curStatus, &reqAt); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return common.ErrNotFound("GRANT_NOT_FOUND", "Access grant not found in this tenant")
			}
			return err
		}
		if curStatus != "PENDING" {
			return common.ErrConflict("GRANT_NOT_PENDING", "Only PENDING grants can be approved or denied")
		}
		if requestedBy == claims.Sub {
			return common.ErrForbidden("SELF_APPROVAL_BLOCKED", "Requester cannot approve their own access grant")
		}

		if in.Approve {
			exp := now.Add(time.Duration(durMin) * time.Minute)
			if _, err := tx.Exec(ctx, `
				UPDATE core.access_grants
				SET status = 'ACTIVE', approved_by = $1, approved_at = $2, expires_at = $3
				WHERE id = $4 AND tenant_id = $5
			`, claims.Sub, now, exp, grantID, claims.TenantID); err != nil {
				return err
			}
			if err := common.WriteAudit(ctx, tx, claims.TenantID, claims.Sub, claims.Role, "ACCESS_GRANT_APPROVED", "ACCESS_GRANT", grantID, map[string]any{
				"scope": scope, "requestedBy": requestedBy, "durationMinutes": durMin, "expiresAt": common.NowUTCISO(exp),
			}, now); err != nil {
				return err
			}
			view = AccessGrantView{
				ID: grantID, TenantID: claims.TenantID, RequestedBy: requestedBy, ApprovedBy: claims.Sub,
				ApprovedByName: claims.FullName, Scope: scope, Reason: reason, Status: "ACTIVE",
				RequestedAt: common.NowUTCISO(reqAt), ApprovedAt: common.NowUTCISO(now), ExpiresAt: common.NowUTCISO(exp),
				RemainingSeconds: int64(durMin * 60),
			}
		} else {
			if _, err := tx.Exec(ctx, `
				UPDATE core.access_grants
				SET status = 'DENIED', approved_by = $1, approved_at = $2
				WHERE id = $3 AND tenant_id = $4
			`, claims.Sub, now, grantID, claims.TenantID); err != nil {
				return err
			}
			if err := common.WriteAudit(ctx, tx, claims.TenantID, claims.Sub, claims.Role, "ACCESS_GRANT_DENIED", "ACCESS_GRANT", grantID, map[string]any{
				"scope": scope, "requestedBy": requestedBy, "denialReason": strings.TrimSpace(in.DenialReason),
			}, now); err != nil {
				return err
			}
			view = AccessGrantView{
				ID: grantID, TenantID: claims.TenantID, RequestedBy: requestedBy, ApprovedBy: claims.Sub,
				ApprovedByName: claims.FullName, Scope: scope, Reason: reason, Status: "DENIED",
				RequestedAt: common.NowUTCISO(reqAt), ApprovedAt: common.NowUTCISO(now),
			}
		}
		if ticketPtr != nil {
			view.TicketRef = *ticketPtr
		}
		return nil
	})
	return view, err
}

// RevokeGrant immediately revokes an ACTIVE or PENDING grant. Takes effect on the very next request (zero caching).
func (s *Service) RevokeGrant(ctx context.Context, claims auth.SessionClaims, grantID string) (AccessGrantView, error) {
	if claims.Role != string(rbac.RoleHarbourAdmin) {
		return AccessGrantView{}, common.ErrForbidden("FORBIDDEN", "Only a tenant HARBOUR_ADMIN may revoke operator access grants")
	}
	now := s.now()
	var view AccessGrantView
	err := s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		var requestedBy, scope, reason, curStatus string
		var ticketPtr *string
		var reqAt time.Time
		if err := tx.QueryRow(ctx, `
			SELECT requested_by, scope, reason, ticket_ref, status, requested_at
			FROM core.access_grants
			WHERE id = $1 AND tenant_id = $2
			FOR UPDATE
		`, strings.TrimSpace(grantID), claims.TenantID).Scan(&requestedBy, &scope, &reason, &ticketPtr, &curStatus, &reqAt); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return common.ErrNotFound("GRANT_NOT_FOUND", "Access grant not found in this tenant")
			}
			return err
		}
		if curStatus != "ACTIVE" && curStatus != "PENDING" {
			return common.ErrConflict("GRANT_ALREADY_TERMINAL", "Grant is already "+curStatus)
		}
		if _, err := tx.Exec(ctx, `
			UPDATE core.access_grants
			SET status = 'REVOKED', revoked_at = $1, revoked_by = $2
			WHERE id = $3 AND tenant_id = $4
		`, now, claims.Sub, grantID, claims.TenantID); err != nil {
			return err
		}
		if err := common.WriteAudit(ctx, tx, claims.TenantID, claims.Sub, claims.Role, "ACCESS_GRANT_REVOKED", "ACCESS_GRANT", grantID, map[string]any{
			"scope": scope, "requestedBy": requestedBy, "previousStatus": curStatus,
		}, now); err != nil {
			return err
		}
		view = AccessGrantView{
			ID: grantID, TenantID: claims.TenantID, RequestedBy: requestedBy, Scope: scope, Reason: reason,
			Status: "REVOKED", RequestedAt: common.NowUTCISO(reqAt), RevokedAt: common.NowUTCISO(now), RevokedBy: claims.Sub,
		}
		if ticketPtr != nil {
			view.TicketRef = *ticketPtr
		}
		return nil
	})
	return view, err
}

// CheckActiveGrant performs a live, uncached PostgreSQL lookup for an ACTIVE, unexpired grant matching
// (tenantID, actorUserID, requiredScope). Scopes are strictly separated: DATA_READ never grants write.
func (s *Service) CheckActiveGrant(ctx context.Context, tenantID, actorUserID string, requiredScope rbac.GrantScope) (string, error) {
	if requiredScope == rbac.GrantNone {
		return "", nil
	}
	now := s.now()
	var grantID string
	err := s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		// Opportunistically mark overdue ACTIVE grants EXPIRED so audit/UI state stays accurate.
		if _, err := tx.Exec(ctx, `
			UPDATE core.access_grants
			SET status = 'EXPIRED'
			WHERE tenant_id = $1 AND requested_by = $2 AND status = 'ACTIVE' AND expires_at <= $3
		`, tenantID, actorUserID, now); err != nil {
			return err
		}

		// DATA_READ is satisfied by DATA_READ or any write grant; write scopes match strictly.
		if requiredScope == rbac.GrantDataRead {
			return tx.QueryRow(ctx, `
				SELECT id FROM core.access_grants
				WHERE tenant_id = $1 AND requested_by = $2 AND status = 'ACTIVE' AND expires_at > $3
				  AND scope IN ('DATA_READ', 'MASTERDATA_WRITE', 'LOT_WRITE', 'LEDGER_WRITE')
				ORDER BY CASE scope WHEN 'DATA_READ' THEN 0 ELSE 1 END, expires_at DESC
				LIMIT 1
			`, tenantID, actorUserID, now).Scan(&grantID)
		}
		return tx.QueryRow(ctx, `
			SELECT id FROM core.access_grants
			WHERE tenant_id = $1 AND requested_by = $2 AND status = 'ACTIVE' AND expires_at > $3
			  AND scope = $4
			LIMIT 1
		`, tenantID, actorUserID, now, string(requiredScope)).Scan(&grantID)
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return "", common.ErrForbidden("OPERATOR_ACCESS_GRANT_REQUIRED", "An active tenant-approved "+string(requiredScope)+" access grant is required")
		}
		return "", err
	}
	return grantID, nil
}

// ListGrantsForTenant returns pending, active (with remainingSeconds), history, and actions executed under each grant.
func (s *Service) ListGrantsForTenant(ctx context.Context, tenantID string) ([]AccessGrantView, error) {
	now := s.now()
	var list []AccessGrantView
	err := s.Pools.WithTenant(ctx, tenantID, false, func(tx pgx.Tx) error {
		_, _ = tx.Exec(ctx, `
			UPDATE core.access_grants SET status = 'EXPIRED'
			WHERE tenant_id = $1 AND status = 'ACTIVE' AND expires_at <= $2
		`, tenantID, now)

		rows, err := tx.Query(ctx, `
			SELECT g.id, g.tenant_id, g.requested_by, COALESCE(ur.full_name, g.requested_by),
			       COALESCE(g.approved_by, ''), COALESCE(ua.full_name, ''),
			       g.scope, g.reason, COALESCE(g.ticket_ref, ''), g.status,
			       g.requested_at, g.approved_at, g.expires_at, g.revoked_at, COALESCE(g.revoked_by, '')
			FROM core.access_grants g
			LEFT JOIN core.users ur ON ur.user_id = g.requested_by
			LEFT JOIN core.users ua ON ua.user_id = g.approved_by
			WHERE g.tenant_id = $1
			ORDER BY g.requested_at DESC
			LIMIT 100
		`, tenantID)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var v AccessGrantView
			var reqAt time.Time
			var appAt, expAt, revAt *time.Time
			if err := rows.Scan(
				&v.ID, &v.TenantID, &v.RequestedBy, &v.RequestedByName,
				&v.ApprovedBy, &v.ApprovedByName,
				&v.Scope, &v.Reason, &v.TicketRef, &v.Status,
				&reqAt, &appAt, &expAt, &revAt, &v.RevokedBy,
			); err != nil {
				return err
			}
			v.RequestedAt = common.NowUTCISO(reqAt)
			if appAt != nil {
				v.ApprovedAt = common.NowUTCISO(*appAt)
			}
			if expAt != nil {
				v.ExpiresAt = common.NowUTCISO(*expAt)
				if v.Status == "ACTIVE" && expAt.After(now) {
					v.RemainingSeconds = int64(math.Ceil(expAt.Sub(now).Seconds()))
				}
			}
			if revAt != nil {
				v.RevokedAt = common.NowUTCISO(*revAt)
			}
			list = append(list, v)
		}
		if err := rows.Err(); err != nil {
			return err
		}
		rows.Close()

		// Attach up to 50 recent audit_logs actions per grant in a single batched query (eliminates N+1).
		if len(list) > 0 {
			grantIDs := make([]string, len(list))
			grantIndex := make(map[string]int, len(list))
			for i := range list {
				grantIDs[i] = list[i].ID
				grantIndex[list[i].ID] = i
			}
			aRows, aErr := tx.Query(ctx, `
				SELECT grant_id, audit_id, action_code, target_type, target_id, actor_user_id, details_json, created_at
				FROM (
					SELECT grant_id, audit_id, action_code, target_type, target_id, actor_user_id, details_json, created_at,
					       ROW_NUMBER() OVER (PARTITION BY grant_id ORDER BY created_at DESC) AS rn
					FROM core.audit_logs
					WHERE tenant_id = $1 AND grant_id = ANY($2::text[])
				) ranked
				WHERE rn <= 50
				ORDER BY grant_id, created_at DESC
			`, tenantID, grantIDs)
			if aErr != nil {
				return aErr
			}
			for aRows.Next() {
				var gid string
				var it GrantAuditItem
				if err := aRows.Scan(&gid, &it.AuditID, &it.ActionCode, &it.TargetType, &it.TargetID, &it.ActorUserID, &it.DetailsJSON, &it.CreatedAt); err != nil {
					aRows.Close()
					return err
				}
				if idx, ok := grantIndex[gid]; ok {
					list[idx].Actions = append(list[idx].Actions, it)
				}
			}
			aRows.Close()
			if err := aRows.Err(); err != nil {
				return err
			}
		}
		return nil
	})
	if list == nil {
		list = []AccessGrantView{}
	}
	return list, err
}

// ListActiveGrantsForBanner returns active unexpired grants for the persistent banner shown to all tenant users.
func (s *Service) ListActiveGrantsForBanner(ctx context.Context, tenantID string) ([]AccessGrantView, error) {
	now := s.now()
	var list []AccessGrantView
	err := s.Pools.WithTenant(ctx, tenantID, true, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			SELECT g.id, g.tenant_id, g.requested_by, COALESCE(ur.full_name, g.requested_by),
			       g.scope, g.reason, COALESCE(g.ticket_ref, ''), g.status, g.requested_at, g.expires_at
			FROM core.access_grants g
			LEFT JOIN core.users ur ON ur.user_id = g.requested_by
			WHERE g.tenant_id = $1 AND g.status = 'ACTIVE' AND g.expires_at > $2
			ORDER BY g.expires_at ASC
		`, tenantID, now)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var v AccessGrantView
			var reqAt, expAt time.Time
			if err := rows.Scan(&v.ID, &v.TenantID, &v.RequestedBy, &v.RequestedByName, &v.Scope, &v.Reason, &v.TicketRef, &v.Status, &reqAt, &expAt); err != nil {
				return err
			}
			v.RequestedAt = common.NowUTCISO(reqAt)
			v.ExpiresAt = common.NowUTCISO(expAt)
			v.RemainingSeconds = int64(math.Ceil(expAt.Sub(now).Seconds()))
			list = append(list, v)
		}
		return rows.Err()
	})
	if list == nil {
		list = []AccessGrantView{}
	}
	return list, err
}

// ListMyGrants returns grants requested by actorUserID (optionally filtered to tenantID).
func (s *Service) ListMyGrants(ctx context.Context, actorUserID, tenantID string) ([]AccessGrantView, error) {
	now := s.now()
	var list []AccessGrantView
	err := s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		_, _ = tx.Exec(ctx, `
			UPDATE core.access_grants SET status = 'EXPIRED'
			WHERE requested_by = $1 AND status = 'ACTIVE' AND expires_at <= $2
		`, actorUserID, now)
		rows, err := tx.Query(ctx, `
			SELECT id, tenant_id, requested_by, COALESCE(approved_by, ''), scope, reason,
			       COALESCE(ticket_ref, ''), status, requested_at, approved_at, expires_at, revoked_at
			FROM core.access_grants
			WHERE requested_by = $1 AND ($2 = '' OR tenant_id = $2)
			ORDER BY requested_at DESC
			LIMIT 50
		`, actorUserID, strings.TrimSpace(tenantID))
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var v AccessGrantView
			var reqAt time.Time
			var appAt, expAt, revAt *time.Time
			if err := rows.Scan(&v.ID, &v.TenantID, &v.RequestedBy, &v.ApprovedBy, &v.Scope, &v.Reason, &v.TicketRef, &v.Status, &reqAt, &appAt, &expAt, &revAt); err != nil {
				return err
			}
			v.RequestedAt = common.NowUTCISO(reqAt)
			if appAt != nil {
				v.ApprovedAt = common.NowUTCISO(*appAt)
			}
			if expAt != nil {
				v.ExpiresAt = common.NowUTCISO(*expAt)
				if v.Status == "ACTIVE" && expAt.After(now) {
					v.RemainingSeconds = int64(math.Ceil(expAt.Sub(now).Seconds()))
				}
			}
			if revAt != nil {
				v.RevokedAt = common.NowUTCISO(*revAt)
			}
			list = append(list, v)
		}
		return rows.Err()
	})
	if list == nil {
		list = []AccessGrantView{}
	}
	return list, err
}

// HasActiveHarbourAdmin reports whether tenantID already has at least one active HARBOUR_ADMIN.
// Used ONLY during initial tenant onboarding to allow SUPER_ADMIN to create the first admin without a grant.
func (s *Service) HasActiveHarbourAdmin(ctx context.Context, tenantID string) (bool, error) {
	var exists bool
	err := s.Pools.WithPlatform(ctx, true, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `
			SELECT EXISTS (
				SELECT 1 FROM core.users
				WHERE tenant_id = $1 AND role = 'HARBOUR_ADMIN' AND is_active = true AND erased_at IS NULL
			)
		`, tenantID).Scan(&exists)
	})
	return exists, err
}
