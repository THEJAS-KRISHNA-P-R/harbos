package httpserver

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/domain/gst"
	"github.com/harbouros/backend/internal/domain/tripsettlement"
	"github.com/harbouros/backend/internal/modules/auction"
	"github.com/harbouros/backend/internal/modules/billing"
	"github.com/harbouros/backend/internal/modules/common"
	"github.com/harbouros/backend/internal/modules/lots"
	"github.com/harbouros/backend/internal/modules/masterdata"
	"github.com/harbouros/backend/internal/modules/notifications"
	"github.com/harbouros/backend/internal/modules/payments"
	"github.com/harbouros/backend/internal/modules/payouts"
	"github.com/harbouros/backend/internal/modules/tenancy"
	"github.com/harbouros/backend/internal/pdf"
	"github.com/harbouros/backend/internal/rbac"
)

func (s *Server) setRefreshCookie(w http.ResponseWriter, refreshToken string) {
	if refreshToken == "" {
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name:     "harbouros_refresh",
		Value:    refreshToken,
		Path:     "/api/v1/auth",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   s.Cfg.AppEnv == "production",
		MaxAge:   30 * 24 * 3600,
	})
}

func (s *Server) clearRefreshCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name:     "harbouros_refresh",
		Value:    "",
		Path:     "/api/v1/auth",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   -1,
	})
}

func (s *Server) queryJSONArray(ctx context.Context, tx pgx.Tx, query string, args ...any) ([]json.RawMessage, error) {
	rows, err := tx.Query(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]json.RawMessage, 0)
	for rows.Next() {
		var raw []byte
		if err := rows.Scan(&raw); err != nil {
			return nil, err
		}
		cp := make([]byte, len(raw))
		copy(cp, raw)
		out = append(out, json.RawMessage(cp))
	}
	return out, rows.Err()
}

type bootstrapSnapshot struct {
	JSONBytes []byte
	ETag      string
}

func (s *Server) buildFullBootstrapCached(ctx context.Context, claims auth.SessionClaims) (bootstrapSnapshot, error) {
	resp, etagSeed, err := s.buildFullBootstrapWithSeed(ctx, claims)
	if err != nil {
		return bootstrapSnapshot{}, err
	}
	raw, err := json.Marshal(resp)
	if err != nil {
		return bootstrapSnapshot{}, err
	}
	return bootstrapSnapshot{
		JSONBytes: raw,
		ETag:      `W/"` + common.SHA256Hex(etagSeed)[:20] + `"`,
	}, nil
}

func (s *Server) buildFullBootstrap(ctx context.Context, claims auth.SessionClaims) (map[string]any, error) {
	resp, _, err := s.buildFullBootstrapWithSeed(ctx, claims)
	return resp, err
}

// buildShellBootstrapForSuperAdmin returns only platform metadata & tenant switcher list
// when a SUPER_ADMIN does not hold an active DATA_READ grant for claims.TenantID.
func (s *Server) buildShellBootstrapForSuperAdmin(ctx context.Context, claims auth.SessionClaims) (map[string]any, error) {
	nowUTC := s.Now().UTC()
	allTenants := make([]any, 0)
	var currentTenant any
	if s.Pools != nil && s.Pools.Platform != nil {
		_ = s.Pools.WithPlatform(ctx, true, func(tx pgx.Tx) error {
			rows, err := s.queryJSONArray(ctx, tx, `
				SELECT row_to_json(t) FROM (
					SELECT tenant_id, slug, name_en, name_ml, centre_type, floor_enforcement, active_policy_id
					FROM core.tenants ORDER BY created_at ASC
				) t
			`)
			if err != nil {
				return err
			}
			for _, raw := range rows {
				var obj map[string]any
				if json.Unmarshal(raw, &obj) == nil {
					allTenants = append(allTenants, obj)
					if tid, ok := obj["tenant_id"].(string); ok && tid == claims.TenantID {
						currentTenant = obj
					}
				}
			}
			return nil
		})
	}
	return map[string]any{
		"tenant":                 currentTenant,
		"allTenants":             allTenants,
		"operatorAccessRequired": true,
		"demoMode":               false,
		"businessDate":           nowUTC.Format("2006-01-02"),
		"timezone":               "Asia/Kolkata",
		"snapshotGeneratedAt":    common.NowUTCISO(nowUTC),
		"policies":               []any{},
		"species":                []any{},
		"fishermen":              []any{},
		"vessels":                []any{},
		"licences":               []any{},
		"buyers":                 []any{},
		"lots":                   []any{},
		"openLots":               []any{},
		"floors":                 []any{},
		"sessions":               []any{},
		"allocations":            []any{},
		"accounts":               []any{},
		"users":                  []any{},
		"journals":               []any{},
		"entries":                []any{},
		"reversals":              []any{},
		"payoutBatches":          []any{},
		"outboxEvents":           []any{},
		"auditLogs":              []any{},
	}, nil
}

func (s *Server) buildFullBootstrapWithSeed(ctx context.Context, claims auth.SessionClaims) (map[string]any, string, error) {
	nowUTC := s.Now().UTC()
	nowISO := common.NowUTCISO(nowUTC)

	isPrivileged := claims.Role == string(rbac.RoleSuperAdmin) ||
		claims.Role == string(rbac.RoleHarbourAdmin) ||
		claims.Role == string(rbac.RoleAccountant)
	fishermanFilter := ""
	if claims.Role == string(rbac.RoleFishermanBoatOwner) {
		fishermanFilter = claims.EntityRefID
	}

	// O(1) ledger head lookup (never O(N) full-chain scan on page load; full chain
	// verification runs via GET /api/v1/ledger/verify and background worker).
	head, _ := s.Ledger.GetHeadSummary(ctx, claims.TenantID)

	var snapshotRaw []byte
	var tz string

	err := s.Pools.WithTenant(ctx, claims.TenantID, true, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `
			SELECT
				COALESCE(t.timezone, 'Asia/Kolkata'),
				json_build_object(
					'tenant', (
						SELECT row_to_json(tn) FROM (
							SELECT tenant_id, slug, name_en, name_ml, centre_type, floor_enforcement, active_policy_id
							FROM core.tenants WHERE tenant_id = $1
						) tn
					),
					'policies', COALESCE((
						SELECT json_agg(row_to_json(p)) FROM (
							SELECT policy_id, tenant_id, version_num, commercial_mode, commission_bps,
							       auctioneer_share_bps, hms_share_bps, fisher_bonus_share_bps, coop_share_bps,
							       institutional_tech_share_bps, buyer_fee_bps, gst_rate_bps,
							       notification_ref, legal_basis_ref, legal_signoff_ref, legal_signoff_date, effective_from
							FROM core.commission_policies WHERE tenant_id = $1 ORDER BY version_num DESC
						) p
					), '[]'::json),
					'species', COALESCE((
						SELECT json_agg(row_to_json(sp)) FROM (
							SELECT species_id, code, name_en, name_ml, scientific_name,
							       floor_price_paise_per_kg::text AS floor_price_paise_per_kg, export_eligible
							FROM harbour.species WHERE tenant_id = $1 AND is_active = true ORDER BY code ASC
						) sp
					), '[]'::json),
					'fishermen', COALESCE((
						SELECT json_agg(row_to_json(f)) FROM (
							SELECT fisherman_id, full_name, phone_e164, welfare_board_no, coop_society_id,
							       payable_account_id, bonus_escrow_account_id
							FROM harbour.fishermen WHERE tenant_id = $1 AND is_active = true ORDER BY full_name ASC
						) f
					), '[]'::json),
					'vessels', COALESCE((
						SELECT json_agg(row_to_json(v)) FROM (
							SELECT vessel_id, registration_no, vessel_name_en, vessel_name_ml,
							       owner_fisherman_id, has_active_society_loan, loan_coop_society_id, qr_token
							FROM harbour.vessels WHERE tenant_id = $1 AND is_active = true ORDER BY registration_no ASC
						) v
					), '[]'::json),
					'licences', COALESCE((
						SELECT json_agg(row_to_json(l)) FROM (
							SELECT licence_id, auctioneer_name, licence_no, status,
							       valid_from::text AS valid_from, valid_until::text AS valid_until,
							       deputed_by_society_id, payable_account_id
							FROM harbour.auctioneer_licences WHERE tenant_id = $1 AND is_active = true ORDER BY licence_no ASC
						) l
					), '[]'::json),
					'buyers', COALESCE((
						SELECT json_agg(row_to_json(b)) FROM (
							SELECT buyer_id, buyer_name, paddle_no, COALESCE(gstin, '') AS gstin, export_reg_no,
							       escrow_balance_paise::text AS escrow_balance_paise,
							       approved_credit_paise::text AS approved_credit_paise,
							       unsettled_payables_paise::text AS unsettled_payables_paise,
							       active_holds_paise::text AS active_holds_paise,
							       receivable_account_id
							FROM harbour.buyers WHERE tenant_id = $1 AND is_active = true ORDER BY paddle_no ASC
						) b
					), '[]'::json),
					'lots', COALESCE((
						SELECT json_agg(row_to_json(l)) FROM (
							SELECT lot_id, lot_code, vessel_id, fisherman_id, species_id, sale_unit_type,
							       total_boxes, available_boxes,
							       net_grams::text AS net_grams, available_grams::text AS available_grams,
							       core_temp_c, COALESCE(inspection_grade, '') AS inspection_grade,
							       COALESCE(inspection_notes, '') AS inspection_notes,
							       weight_source, qr_signature, status,
							       business_date::text AS business_date, floor_id, unsold_resolution,
							       created_at::text AS created_at
							FROM auction.lots
							WHERE tenant_id = $1 AND ($3 = '' OR fisherman_id = $3)
							ORDER BY created_at DESC LIMIT 200
						) l
					), '[]'::json),
					'openLots', COALESCE((
						SELECT json_agg(row_to_json(ol)) FROM (
							SELECT lot_id, lot_code, vessel_id, fisherman_id, species_id, sale_unit_type,
							       total_boxes, available_boxes,
							       net_grams::text AS net_grams, available_grams::text AS available_grams,
							       core_temp_c, COALESCE(inspection_grade, '') AS inspection_grade,
							       COALESCE(inspection_notes, '') AS inspection_notes,
							       weight_source, qr_signature, status,
							       business_date::text AS business_date, floor_id, unsold_resolution,
							       created_at::text AS created_at
							FROM auction.lots
							WHERE tenant_id = $1
							  AND status IN ('WEIGHED_PENDING_INSPECTION', 'OPEN_FOR_AUCTION', 'PARTIALLY_SOLD')
							  AND ($3 = '' OR fisherman_id = $3)
							ORDER BY created_at DESC, lot_id DESC
						) ol
					), '[]'::json),
					'floors', COALESCE((
						SELECT json_agg(row_to_json(fl)) FROM (
							SELECT floor_id, tenant_id, floor_code, name_en, name_ml, active_lot_id,
							       auction_mode, min_bid_increment_paise::text AS min_bid_increment_paise,
							       dutch_start_price_paise::text AS dutch_start_price_paise,
							       dutch_floor_price_paise::text AS dutch_floor_price_paise,
							       dutch_step_paise::text AS dutch_step_paise,
							       dutch_interval_sec, dutch_started_at, dutch_stopped_at, dutch_winner_bid_id, is_active
							FROM auction.floors WHERE tenant_id = $1 AND is_active = true ORDER BY floor_code ASC
						) fl
					), '[]'::json),
					'sessions', COALESCE((
						SELECT json_agg(row_to_json(se)) FROM (
							SELECT session_id, tenant_id, floor_id, session_code, auction_mode, active_lot_id,
							       leader_device_id, fencing_token, lease_expires_at::text AS lease_expires_at, status
							FROM auction.sessions WHERE tenant_id = $1 ORDER BY session_id DESC LIMIT 20
						) se
					), '[]'::json),
					'allocations', COALESCE((
						SELECT json_agg(row_to_json(al)) FROM (
							SELECT allocation_id, lot_id, allocation_seq, session_id, auction_mode, policy_id,
							       auctioneer_licence_id, buyer_id, boxes_allocated,
							       grams_allocated::text AS grams_allocated,
							       price_per_kg_paise::text AS price_per_kg_paise,
							       hammer_paise::text AS hammer_paise,
							       buyer_payable_paise::text AS buyer_payable_paise,
							       fisherman_net_paise::text AS fisherman_net_paise,
							       bonus_escrow_paise::text AS bonus_escrow_paise,
							       auctioneer_paise::text AS auctioneer_paise,
							       hms_net_paise::text AS hms_net_paise,
							       coop_net_paise::text AS coop_net_paise,
							       harbouros_revenue_paise::text AS harbouros_revenue_paise,
							       gst_paise::text AS gst_paise,
							       floor_warning_triggered, idempotency_key, fencing_token,
							       journal_id, server_latency_ms, created_at::text AS created_at
							FROM auction.sale_allocations WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 200
						) al
					), '[]'::json),
					'accounts', COALESCE((
						SELECT json_agg(row_to_json(a)) FROM (
							SELECT account_id, kind, code, name_en, owner_entity_id, balance_paise::text AS balance_paise
							FROM ledger.accounts WHERE tenant_id = $1 ORDER BY code ASC
						) a
					), '[]'::json),
					'users', CASE WHEN $2 THEN COALESCE((
						SELECT json_agg(row_to_json(u)) FROM (
							SELECT user_id, tenant_id, phone_e164, full_name, role, entity_ref_id, is_active,
							       COALESCE(preferred_locale, 'en') AS preferred_locale,
							       (supervisor_pin_hash IS NOT NULL) AS has_supervisor_pin
							FROM core.users WHERE tenant_id = $1 ORDER BY user_id ASC
						) u
					), '[]'::json) ELSE '[]'::json END,
					'journals', CASE WHEN $2 THEN COALESCE((
						SELECT json_agg(row_to_json(j)) FROM (
							SELECT journal_id, reference_type, reference_id, description, reverses_journal_id,
							       authorized_by_user_1, authorized_by_user_2, reason_note,
							       total_amount_paise::text AS total_amount_paise, created_at::text AS created_at
							FROM ledger.journals WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 100
						) j
					), '[]'::json) ELSE '[]'::json END,
					'entries', CASE WHEN $2 THEN COALESCE((
						SELECT json_agg(row_to_json(e)) FROM (
							SELECT entry_seq::text AS entry_seq, journal_id, account_id, direction,
							       amount_paise::text AS amount_paise, prev_row_hash, row_hash, created_at_utc_iso_ms
							FROM ledger.entries WHERE tenant_id = $1 ORDER BY entry_seq DESC LIMIT 250
						) e
					), '[]'::json) ELSE '[]'::json END,
					'reversals', CASE WHEN $2 THEN COALESCE((
						SELECT json_agg(row_to_json(rr)) FROM (
							SELECT reversal_id, original_journal_id, reason_note, requested_by_user_id,
							       requested_by_name, approved_by_user_id, approved_by_name,
							       compensating_journal_id, status, created_at::text AS created_at
							FROM ledger.reversal_requests WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 50
						) rr
					), '[]'::json) ELSE '[]'::json END,
					'payoutBatches', CASE WHEN $2 THEN COALESCE((
						SELECT json_agg(row_to_json(pb)) FROM (
							SELECT batch_id, batch_code, beneficiary_kind,
							       total_amount_paise::text AS total_amount_paise, item_count,
							       status, lifecycle_state, submitted_at::text AS submitted_at,
							       exported_format, retry_of_batch_id, bank_utr,
							       reconciled_at::text AS reconciled_at, created_at::text AS created_at
							FROM ledger.payout_batches WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 50
						) pb
					), '[]'::json) ELSE '[]'::json END,
					'outboxEvents', CASE WHEN $2 THEN COALESCE((
						SELECT json_agg(row_to_json(oe)) FROM (
							SELECT event_id, channel, recipient, template_code, payload_json, status, created_at::text AS created_at
							FROM sync.outbox_events WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 50
						) oe
					), '[]'::json) ELSE '[]'::json END,
					'auditLogs', CASE WHEN $2 THEN COALESCE((
						SELECT json_agg(row_to_json(al)) FROM (
							SELECT a.audit_id, a.tenant_id, a.actor_user_id,
							       COALESCE(u.full_name, a.actor_user_id) AS actor_name,
							       a.actor_role, a.action_code, a.target_type, a.target_id,
							       a.details_json, a.created_at::text AS created_at
							FROM core.audit_logs a
							LEFT JOIN core.users u ON u.user_id = a.actor_user_id AND u.tenant_id = a.tenant_id
							WHERE a.tenant_id = $1 ORDER BY a.created_at DESC LIMIT 100
						) al
					), '[]'::json) ELSE '[]'::json END
				)::text
			FROM core.tenants t
			WHERE t.tenant_id = $1
		`, claims.TenantID, isPrivileged, fishermanFilter).Scan(&tz, &snapshotRaw)
	})
	if err != nil {
		return nil, "", fmt.Errorf("bootstrap snapshot: %w", err)
	}

	var resp map[string]any
	if err := json.Unmarshal(snapshotRaw, &resp); err != nil {
		return nil, "", fmt.Errorf("decode bootstrap snapshot: %w", err)
	}

	allTenants := []any{}
	var allTenantsSeed strings.Builder
	if claims.Role == string(rbac.RoleSuperAdmin) {
		_ = s.Pools.WithPlatform(ctx, true, func(tx pgx.Tx) error {
			if rows, qErr := s.queryJSONArray(ctx, tx, `
				SELECT row_to_json(t) FROM (
					SELECT tenant_id, slug, name_en, name_ml, centre_type, floor_enforcement, active_policy_id
					FROM core.tenants ORDER BY created_at ASC
				) t
			`); qErr == nil {
				for _, r := range rows {
					allTenants = append(allTenants, r)
					allTenantsSeed.Write(r)
				}
			}
			return nil
		})
	}
	if len(allTenants) == 0 && resp["tenant"] != nil {
		allTenants = []any{resp["tenant"]}
	}

	speciesLen := 0
	if arr, ok := resp["species"].([]any); ok {
		speciesLen = len(arr)
	}
	vesselsLen := 0
	if arr, ok := resp["vessels"].([]any); ok {
		vesselsLen = len(arr)
	}
	buyersLen := 0
	if arr, ok := resp["buyers"].([]any); ok {
		buyersLen = len(arr)
	}
	tr := common.TenantRuntime{TenantID: claims.TenantID, Timezone: tz}
	bDate := tr.BusinessDate(nowUTC)
	resp["allTenants"] = allTenants
	resp["demoMode"] = false
	resp["masterdataVersion"] = fmt.Sprintf("v1-%s-sp%d-vs%d-by%d-hd%d", claims.TenantID, speciesLen, vesselsLen, buyersLen, head.LastEntrySeq)
	resp["businessDate"] = bDate
	resp["timezone"] = tz
	resp["snapshotGeneratedAt"] = nowISO
	resp["ledgerVerification"] = map[string]any{
		"verified":      head.Verified,
		"entryCount":    head.EntryCount,
		"lastEntrySeq":  strconv.FormatInt(head.LastEntrySeq, 10),
		"headHash":      head.HeadHash,
		"failureReason": head.FailureReason,
	}
	// Deterministic ETag seed excludes snapshotGeneratedAt so unchanged snapshots return HTTP 304.
	h := sha256.New()
	_, _ = h.Write(snapshotRaw)
	_, _ = h.Write([]byte("|"))
	_, _ = h.Write([]byte(head.HeadHash))
	_, _ = h.Write([]byte("|"))
	_, _ = h.Write([]byte(strconv.FormatInt(head.LastEntrySeq, 10)))
	_, _ = h.Write([]byte("|"))
	_, _ = h.Write([]byte(bDate))
	_, _ = h.Write([]byte("|"))
	_, _ = h.Write([]byte(allTenantsSeed.String()))
	etagSeed := hex.EncodeToString(h.Sum(nil))
	return resp, etagSeed, nil
}

func (s *Server) issueSessionForUser(ctx context.Context, w http.ResponseWriter, userID, tenantID, phone, fullName, role, entityRef string) (map[string]any, error) {
	now := s.Now().UTC()
	claims := auth.SessionClaims{
		Sub:         userID,
		TenantID:    tenantID,
		Role:        role,
		FullName:    fullName,
		PhoneE164:   phone,
		EntityRefID: entityRef,
	}
	access, err := auth.SignAccessJWT(claims, s.Cfg.JWTSecret, now)
	if err != nil {
		return nil, err
	}
	rawRefresh, refreshHash, err := auth.GenerateOpaqueRefreshToken()
	if err != nil {
		return nil, err
	}
	if err := s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			INSERT INTO core.refresh_tokens (
				token_hash, user_id, tenant_id, family_id, expires_at, created_at
			) VALUES ($1,$2,$3,$4,$5,$6)
		`, refreshHash, userID, tenantID, common.NewID("fam"), now.Add(30*24*time.Hour), now)
		return err
	}); err != nil {
		return nil, err
	}
	s.setRefreshCookie(w, rawRefresh)
	return map[string]any{
		"accessToken": access,
		"user": map[string]any{
			"userId":      userID,
			"tenantId":    tenantID,
			"phoneE164":   phone,
			"fullName":    fullName,
			"role":        role,
			"entityRefId": entityRef,
		},
	}, nil
}

func (s *Server) registerFrontendRoutes() {
	// First-run setup status (public, read-only; returns initialized:false only on a brand-new empty DB)
	s.mux.HandleFunc("GET /api/v1/setup/status", s.guarded("GET", "/api/v1/setup/status", func(w http.ResponseWriter, r *http.Request, _ *auth.SessionClaims) {
		initialized, err := s.Tenancy.IsInitialized(r.Context())
		s.respond(w, r, http.StatusOK, map[string]any{"initialized": initialized}, err)
	}))

	// One-time locked first-run harbour & administrator bootstrap (permanently returns 409 once any user exists)
	s.mux.HandleFunc("POST /api/v1/setup/bootstrap", s.guarded("POST", "/api/v1/setup/bootstrap", func(w http.ResponseWriter, r *http.Request, _ *auth.SessionClaims) {
		var in tenancy.FirstHarbourBootstrapInput
		if !decodeJSON(w, r, &in) {
			return
		}
		boot, err := s.Tenancy.BootstrapFirstHarbour(r.Context(), in)
		if err != nil {
			s.respond(w, r, http.StatusCreated, nil, err)
			return
		}
		sess, err := s.issueSessionForUser(r.Context(), w, boot.UserID, boot.TenantID, boot.PhoneE164, boot.FullName, boot.Role, "")
		if err != nil {
			s.respond(w, r, http.StatusInternalServerError, nil, err)
			return
		}
		sess["tenant"] = map[string]any{
			"tenantId":   boot.TenantID,
			"tenantName": boot.TenantName,
			"shortCode":  boot.ShortCode,
		}
		s.respond(w, r, http.StatusCreated, sess, nil)
	}))

	// SUPER_ADMIN tenant switcher (verifies target tenant exists & is ACTIVE, audited)
	s.mux.HandleFunc("POST /api/v1/auth/tenant-switch", s.guarded("POST", "/api/v1/auth/tenant-switch", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			TenantID string `json:"tenantId"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		targetTenant := strings.TrimSpace(body.TenantID)
		if targetTenant == "" {
			s.respond(w, r, http.StatusBadRequest, nil, common.ErrBadRequest("TENANT_REQUIRED", "tenantId is required"))
			return
		}
		if claims.Role != string(rbac.RoleSuperAdmin) {
			s.respond(w, r, http.StatusForbidden, nil, common.ErrForbidden("FORBIDDEN", "Only SUPER_ADMIN may switch tenants"))
			return
		}
		now := s.Now().UTC()
		if err := s.Pools.WithPlatform(r.Context(), false, func(tx pgx.Tx) error {
			var status string
			if err := tx.QueryRow(r.Context(), `SELECT status FROM core.tenants WHERE tenant_id = $1`, targetTenant).Scan(&status); err != nil {
				return common.ErrNotFound("TENANT_NOT_FOUND", "Target tenant not found")
			}
			if strings.ToUpper(status) != "ACTIVE" {
				return common.ErrForbidden("TENANT_NOT_ACTIVE", "Target tenant must be ACTIVE to switch context")
			}
			return common.WriteAudit(r.Context(), tx, targetTenant, claims.Sub, claims.Role, "TENANT_SWITCHED", "TENANT", targetTenant, map[string]any{
				"fromTenantId": claims.TenantID,
				"toTenantId":   targetTenant,
			}, now)
		}); err != nil {
			s.respond(w, r, http.StatusOK, nil, err)
			return
		}
		res, err := s.issueSessionForUser(r.Context(), w, claims.Sub, targetTenant, claims.PhoneE164, claims.FullName, claims.Role, claims.EntityRefID)
		s.respond(w, r, http.StatusOK, res, err)
	}))

	// Operator Profile, Locale, Session History & Consent (Rank 2: WithTenant / harbour_app)
	s.mux.HandleFunc("GET /api/v1/auth/profile", s.guarded("GET", "/api/v1/auth/profile", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var profileRaw, recentAuditRaw []byte
		var tenantName string
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
			return tx.QueryRow(r.Context(), `
				SELECT
					COALESCE(t.name_en, ''),
					row_to_json(prof)::text,
					COALESCE((
						SELECT json_agg(row_to_json(a)) FROM (
							SELECT audit_id, action_code, target_type, target_id, details_json, created_at::text AS created_at
							FROM core.audit_logs
							WHERE tenant_id = $1 AND actor_user_id = $2
							ORDER BY created_at DESC LIMIT 20
						) a
					), '[]'::json)::text
				FROM (
					SELECT u.user_id, u.tenant_id, t2.name_en AS tenant_name_en, t2.name_ml AS tenant_name_ml,
					       u.phone_e164, u.full_name, u.role, u.entity_ref_id, u.is_active,
					       COALESCE(u.preferred_locale, 'en') AS preferred_locale,
					       (u.supervisor_pin_hash IS NOT NULL) AS has_supervisor_pin
					FROM core.users u
					LEFT JOIN core.tenants t2 ON t2.tenant_id = u.tenant_id
					WHERE u.tenant_id = $1 AND u.user_id = $2
				) prof
				LEFT JOIN core.tenants t ON t.tenant_id = prof.tenant_id
			`, claims.TenantID, claims.Sub).Scan(&tenantName, &profileRaw, &recentAuditRaw)
		})
		s.respond(w, r, http.StatusOK, map[string]any{
			"profile": json.RawMessage(profileRaw),
			"claims": map[string]any{
				"sub":         claims.Sub,
				"tenantId":    claims.TenantID,
				"role":        claims.Role,
				"fullName":    claims.FullName,
				"phoneE164":   claims.PhoneE164,
				"entityRefId": claims.EntityRefID,
			},
			"recentAudit":       json.RawMessage(recentAuditRaw),
			"sessionHistory":    []any{},
			"lastKnownLocation": tenantName,
			"unusualLoginCount": 0,
		}, err)
	}))
	s.mux.HandleFunc("PATCH /api/v1/auth/profile", s.guarded("PATCH", "/api/v1/auth/profile", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			FullName string `json:"fullName"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, false, func(tx pgx.Tx) error {
			_, err := tx.Exec(r.Context(), `UPDATE core.users SET full_name = COALESCE(NULLIF($1,''), full_name) WHERE tenant_id = $2 AND user_id = $3`, strings.TrimSpace(body.FullName), claims.TenantID, claims.Sub)
			return err
		})
		s.respond(w, r, http.StatusOK, map[string]any{"updated": true}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/auth/profile", s.guarded("POST", "/api/v1/auth/profile", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			FullName string `json:"fullName"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, false, func(tx pgx.Tx) error {
			_, err := tx.Exec(r.Context(), `UPDATE core.users SET full_name = COALESCE(NULLIF($1,''), full_name) WHERE tenant_id = $2 AND user_id = $3`, strings.TrimSpace(body.FullName), claims.TenantID, claims.Sub)
			return err
		})
		s.respond(w, r, http.StatusOK, map[string]any{"updated": true}, err)
	}))
	s.mux.HandleFunc("PATCH /api/v1/auth/locale", s.guarded("PATCH", "/api/v1/auth/locale", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			Locale string `json:"locale"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		loc := "en"
		if body.Locale == "ml" {
			loc = "ml"
		}
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, false, func(tx pgx.Tx) error {
			_, err := tx.Exec(r.Context(), `UPDATE core.users SET preferred_locale = $1 WHERE tenant_id = $2 AND user_id = $3`, loc, claims.TenantID, claims.Sub)
			return err
		})
		s.respond(w, r, http.StatusOK, map[string]any{"locale": loc}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/auth/locale", s.guarded("POST", "/api/v1/auth/locale", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			Locale string `json:"locale"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		loc := "en"
		if body.Locale == "ml" {
			loc = "ml"
		}
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, false, func(tx pgx.Tx) error {
			_, err := tx.Exec(r.Context(), `UPDATE core.users SET preferred_locale = $1 WHERE tenant_id = $2 AND user_id = $3`, loc, claims.TenantID, claims.Sub)
			return err
		})
		s.respond(w, r, http.StatusOK, map[string]any{"locale": loc}, err)
	}))
	s.mux.HandleFunc("GET /api/v1/auth/session-history", s.guarded("GET", "/api/v1/auth/session-history", func(w http.ResponseWriter, r *http.Request, _ *auth.SessionClaims) {
		s.respond(w, r, http.StatusOK, map[string]any{"sessions": []any{}, "totalCount": 0}, nil)
	}))
	s.mux.HandleFunc("POST /api/v1/auth/consent", s.guarded("POST", "/api/v1/auth/consent", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, false, func(tx pgx.Tx) error {
			_, err := tx.Exec(r.Context(), `UPDATE core.users SET consent_version = 'dpdp-2023-v1', consent_at = $1 WHERE tenant_id = $2 AND user_id = $3`, s.Now().UTC(), claims.TenantID, claims.Sub)
			return err
		})
		s.respond(w, r, http.StatusOK, map[string]any{"consented": err == nil}, err)
	}))
	s.mux.HandleFunc("GET /api/v1/privacy/export", s.guarded("GET", "/api/v1/privacy/export", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		now := s.Now().UTC()
		var profRaw, auditRaw []byte
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, false, func(tx pgx.Tx) error {
			if err := tx.QueryRow(r.Context(), `
				SELECT
					row_to_json(u)::text,
					COALESCE((
						SELECT json_agg(row_to_json(a)) FROM (
							SELECT audit_id, action_code, target_type, target_id, created_at::text AS created_at
							FROM core.audit_logs WHERE tenant_id = $1 AND actor_user_id = $2
							ORDER BY created_at DESC LIMIT 100
						) a
					), '[]'::json)::text
				FROM (
					SELECT user_id, tenant_id, phone_e164, full_name, role, entity_ref_id,
					       is_active, COALESCE(preferred_locale, 'en') AS preferred_locale,
					       consent_version, consent_at::text AS consent_at
					FROM core.users WHERE tenant_id = $1 AND user_id = $2
				) u
			`, claims.TenantID, claims.Sub).Scan(&profRaw, &auditRaw); err != nil {
				return err
			}
			return common.WriteAudit(r.Context(), tx, claims.TenantID, claims.Sub, claims.Role, "DATA_EXPORTED", "PRIVACY_EXPORT", claims.Sub, map[string]any{
				"schemaVersion": "harbouros-dpdp-export-v1",
			}, now)
		})
		s.respond(w, r, http.StatusOK, map[string]any{
			"schemaVersion": "harbouros-dpdp-export-v1",
			"exportedAt":    common.NowUTCISO(now),
			"profile":       json.RawMessage(profRaw),
			"recentAudit":   json.RawMessage(auditRaw),
		}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/privacy/erase", s.guarded("POST", "/api/v1/privacy/erase", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		now := s.Now().UTC()
		pseudo := "ERASED-OPERATOR-" + strings.ToUpper(common.SHA256Hex(claims.Sub)[:8])
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, false, func(tx pgx.Tx) error {
			if _, err := tx.Exec(r.Context(), `UPDATE core.users SET full_name = $1, erased_at = $2 WHERE tenant_id = $3 AND user_id = $4`, pseudo, now, claims.TenantID, claims.Sub); err != nil {
				return err
			}
			return common.WriteAudit(r.Context(), tx, claims.TenantID, claims.Sub, claims.Role, "DPDP_ERASURE_PSEUDONYMIZED", "USER", claims.Sub, map[string]any{"statutoryRetention": "Kerala Act 16 ledger preserved"}, now)
		})
		s.respond(w, r, http.StatusOK, map[string]any{
			"erased":             true,
			"pseudonymizedName":  pseudo,
			"statutoryRetention": "Ledger entries preserved under Kerala Act 16 of 2021",
		}, err)
	}))

	// --- Admin Users aliases (Rank 1: WithTenant / harbour_app) ---
	s.mux.HandleFunc("GET /api/v1/admin/users", s.guarded("GET", "/api/v1/admin/users", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		qStr := strings.TrimSpace(r.URL.Query().Get("q"))
		if qStr == "" {
			qStr = strings.TrimSpace(r.URL.Query().Get("search"))
		}
		var rows []json.RawMessage
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
			var qErr error
			rows, qErr = s.queryJSONArray(r.Context(), tx, `
				SELECT row_to_json(u) FROM (
					SELECT cu.user_id, cu.tenant_id, cu.phone_e164, cu.full_name, cu.role, cu.entity_ref_id,
					       cu.is_active, COALESCE(cu.preferred_locale, 'en') AS preferred_locale,
					       cu.sessions_revoked_at::text AS sessions_revoked_at,
					       (cu.supervisor_pin_hash IS NOT NULL) AS has_supervisor_pin,
					       NULL::text AS otp_locked_until
					FROM core.users cu
					WHERE cu.tenant_id = $1
					  AND ($2 = '' OR cu.full_name ILIKE '%' || $2 || '%' OR cu.phone_e164 ILIKE '%' || $2 || '%' OR cu.role ILIKE '%' || $2 || '%')
					ORDER BY cu.user_id ASC
				) u
			`, claims.TenantID, qStr)
			return qErr
		})
		if rows == nil {
			rows = make([]json.RawMessage, 0)
		}
		s.respond(w, r, http.StatusOK, map[string]any{"users": rows, "operators": rows}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/admin/users", s.guarded("POST", "/api/v1/admin/users", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in tenancy.CreateOperatorInput
		if !decodeJSON(w, r, &in) {
			return
		}
		res, err := s.Tenancy.CreateOperator(r.Context(), claims.TenantID, claims.Sub, rbac.Role(claims.Role), claims.TenantID, in)
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("PATCH /api/v1/admin/users/{userId}", s.guarded("PATCH", "/api/v1/admin/users/{userId}", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in tenancy.UpdateOperatorInput
		if !decodeJSON(w, r, &in) {
			return
		}
		targetID := r.PathValue("userId")
		res, err := s.Tenancy.UpdateOperator(r.Context(), claims.TenantID, claims.Sub, rbac.Role(claims.Role), targetID, in)
		if err == nil {
			s.invalidateSessionCache(targetID)
		}
		s.respond(w, r, http.StatusOK, res, err)
	}))
	statusHandler := func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			IsActive bool `json:"isActive"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		targetID := r.PathValue("userId")
		res, err := s.Tenancy.UpdateOperator(r.Context(), claims.TenantID, claims.Sub, rbac.Role(claims.Role), targetID, tenancy.UpdateOperatorInput{IsActive: &body.IsActive})
		if err == nil {
			s.invalidateSessionCache(targetID)
		}
		s.respond(w, r, http.StatusOK, res, err)
	}
	s.mux.HandleFunc("PATCH /api/v1/admin/users/{userId}/status", s.guarded("PATCH", "/api/v1/admin/users/{userId}/status", statusHandler))
	s.mux.HandleFunc("POST /api/v1/admin/users/{userId}/status", s.guarded("POST", "/api/v1/admin/users/{userId}/status", statusHandler))
	s.mux.HandleFunc("POST /api/v1/admin/users/{userId}/supervisor-pin", s.guarded("POST", "/api/v1/admin/users/{userId}/supervisor-pin", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			Pin string `json:"pin"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		err := s.Tenancy.SetSupervisorPIN(r.Context(), claims.TenantID, claims.Sub, rbac.Role(claims.Role), r.PathValue("userId"), body.Pin)
		s.respond(w, r, http.StatusOK, map[string]any{"updated": true}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/admin/users/{userId}/revoke-sessions", s.guarded("POST", "/api/v1/admin/users/{userId}/revoke-sessions", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		targetID := r.PathValue("userId")
		err := s.Tenancy.RevokeOperatorSessions(r.Context(), claims.TenantID, claims.Sub, rbac.Role(claims.Role), targetID)
		if err == nil {
			s.invalidateSessionCache(targetID)
		}
		s.respond(w, r, http.StatusOK, map[string]any{"revoked": true}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/admin/users/{userId}/clear-otp-lockout", s.guarded("POST", "/api/v1/admin/users/{userId}/clear-otp-lockout", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		err := s.Tenancy.ClearOTPLockout(r.Context(), claims.TenantID, claims.Sub, rbac.Role(claims.Role), r.PathValue("userId"))
		s.respond(w, r, http.StatusOK, map[string]any{"cleared": true}, err)
	}))

	// --- Lots & Offline Sync ---
	s.mux.HandleFunc("GET /api/v1/lots/open", s.guarded("GET", "/api/v1/lots/open", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		q := r.URL.Query()
		limit, _ := strconv.Atoi(q.Get("limit"))
		if limit <= 0 || limit > 200 {
			limit = 100
		}
		var curCreated, curLotID string
		if cur := strings.TrimSpace(q.Get("cursor")); cur != "" {
			if parts := strings.SplitN(cur, "|", 2); len(parts) == 2 {
				curCreated, curLotID = parts[0], parts[1]
			}
		}
		fishermanFilter := ""
		if claims.Role == string(rbac.RoleFishermanBoatOwner) {
			fishermanFilter = claims.EntityRefID
		}
		buyerOnly := claims.Role == string(rbac.RoleWholesaleBuyer)

		var rawRows []json.RawMessage
		var total int
		var tz string
		var lastCreated, lastLotID string
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
			if err := tx.QueryRow(r.Context(), `
				SELECT
					COALESCE(t.timezone, 'Asia/Kolkata'),
					(SELECT count(*) FROM auction.lots
					 WHERE tenant_id = $1
					   AND (($2 AND status IN ('OPEN_FOR_AUCTION','PARTIALLY_SOLD'))
					        OR (NOT $2 AND status IN ('OPEN_FOR_AUCTION','PARTIALLY_SOLD','WEIGHED_PENDING_INSPECTION')))
					   AND ($3 = '' OR fisherman_id = $3))
				FROM core.tenants t WHERE t.tenant_id = $1
			`, claims.TenantID, buyerOnly, fishermanFilter).Scan(&tz, &total); err != nil {
				return err
			}
			rows, err := tx.Query(r.Context(), `
				SELECT created_at::text, lot_id, row_to_json(l)::text
				FROM (
					SELECT lot_id, lot_code, vessel_id, fisherman_id, species_id, sale_unit_type,
					       total_boxes, available_boxes,
					       net_grams::text AS net_grams, available_grams::text AS available_grams,
					       core_temp_c, COALESCE(inspection_grade, '') AS inspection_grade,
					       COALESCE(inspection_notes, '') AS inspection_notes,
					       weight_source, qr_signature, status,
					       business_date::text AS business_date, floor_id, unsold_resolution,
					       created_at::text AS created_at
					FROM auction.lots
					WHERE tenant_id = $1
					  AND (($2 AND status IN ('OPEN_FOR_AUCTION','PARTIALLY_SOLD'))
					       OR (NOT $2 AND status IN ('OPEN_FOR_AUCTION','PARTIALLY_SOLD','WEIGHED_PENDING_INSPECTION')))
					  AND ($3 = '' OR fisherman_id = $3)
					  AND ($4 = '' OR (created_at, lot_id) < ($4, $5))
					ORDER BY created_at DESC, lot_id DESC
					LIMIT $6
				) l
			`, claims.TenantID, buyerOnly, fishermanFilter, curCreated, curLotID, limit+1)
			if err != nil {
				return err
			}
			defer rows.Close()
			rawRows = make([]json.RawMessage, 0, limit)
			for rows.Next() {
				var cAt, lID string
				var raw []byte
				if err := rows.Scan(&cAt, &lID, &raw); err != nil {
					return err
				}
				cp := make([]byte, len(raw))
				copy(cp, raw)
				rawRows = append(rawRows, json.RawMessage(cp))
				if len(rawRows) <= limit {
					lastCreated, lastLotID = cAt, lID
				}
			}
			return rows.Err()
		})
		hasMore := false
		var nextCursor any = nil
		if len(rawRows) > limit {
			hasMore = true
			rawRows = rawRows[:limit]
			nextCursor = lastCreated + "|" + lastLotID
		}
		if rawRows == nil {
			rawRows = make([]json.RawMessage, 0)
		}
		tr := common.TenantRuntime{TenantID: claims.TenantID, Timezone: tz}
		s.respond(w, r, http.StatusOK, map[string]any{
			"businessDate":   tr.BusinessDate(s.Now().UTC()),
			"timezone":       tz,
			"totalOpenCount": total,
			"items":          rawRows,
			"nextCursor":     nextCursor,
			"hasMore":        hasMore,
		}, err)
	}))

	s.mux.HandleFunc("POST /api/v1/lots/verify-qr", s.guarded("POST", "/api/v1/lots/verify-qr", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			LotID       string `json:"lotId"`
			QRSignature string `json:"qrSignature"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		var vesselID, qrSig string
		var netGrams int64
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
			return tx.QueryRow(r.Context(), `SELECT vessel_id, net_grams, qr_signature FROM auction.lots WHERE lot_id = $1 AND tenant_id = $2`, body.LotID, claims.TenantID).Scan(&vesselID, &netGrams, &qrSig)
		})
		if err != nil {
			s.respond(w, r, http.StatusNotFound, nil, common.ErrNotFound("LOT_NOT_FOUND", "Lot not found"))
			return
		}
		valid := body.QRSignature == qrSig
		s.respond(w, r, http.StatusOK, map[string]any{"valid": valid, "lotId": body.LotID, "vesselId": vesselID, "netGrams": strconv.FormatInt(netGrams, 10)}, nil)
	}))

	s.mux.HandleFunc("POST /api/v1/lots/{lotId}/reprint", s.guarded("POST", "/api/v1/lots/{lotId}/reprint", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		s.respond(w, r, http.StatusOK, map[string]any{"lotId": r.PathValue("lotId"), "reprintedAt": common.NowUTCISO(s.Now().UTC())}, nil)
	}))

	s.mux.HandleFunc("POST /api/v1/lots/{lotId}/ai-assist", s.guarded("POST", "/api/v1/lots/{lotId}/ai-assist", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		lotID := r.PathValue("lotId")
		var coreTemp float64
		var speciesName string
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
			return tx.QueryRow(r.Context(), `
				SELECT l.core_temp_c, COALESCE(sp.name_en, 'Catch')
				FROM auction.lots l
				LEFT JOIN harbour.species sp ON sp.species_id = l.species_id AND sp.tenant_id = l.tenant_id
				WHERE l.tenant_id = $1 AND l.lot_id = $2
			`, claims.TenantID, lotID).Scan(&coreTemp, &speciesName)
		})
		if err != nil {
			s.respond(w, r, http.StatusNotFound, nil, common.ErrNotFound("LOT_NOT_FOUND", "Lot not found"))
			return
		}
		suggested := "A_EXPORT"
		note := fmt.Sprintf("Core temperature %.1f°C for %s meets cold-chain export threshold (<= 2.0°C).", coreTemp, speciesName)
		if coreTemp > 7.0 {
			suggested = "REJECTED_UNFIT"
			note = fmt.Sprintf("Core temperature %.1f°C exceeds 7.0°C food-safety ceiling; block lot under Act 16 sanitation controls.", coreTemp)
		} else if coreTemp > 4.0 {
			suggested = "B_PROCESS"
			note = fmt.Sprintf("Core temperature %.1f°C is in processing band (4.1–7.0°C); route to Grade B processing.", coreTemp)
		} else if coreTemp > 2.0 {
			suggested = "A_DOMESTIC"
			note = fmt.Sprintf("Core temperature %.1f°C is optimal for domestic fresh auction (2.1–4.0°C).", coreTemp)
		}
		s.respond(w, r, http.StatusOK, map[string]any{
			"available":          true,
			"suggestedGrade":     suggested,
			"confidenceNote":     note,
			"advisoryDisclaimer": "Deterministic cold-chain advisory only; statutory grading authority rests with the Harbour Inspector.",
		}, nil)
	}))

	s.mux.HandleFunc("POST /api/v1/lots/{lotId}/ai-assist", s.guarded("POST", "/api/v1/lots/{lotId}/ai-assist", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		lotID := r.PathValue("lotId")
		var coreTemp float64
		var speciesName string
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
			return tx.QueryRow(r.Context(), `
				SELECT l.core_temp_c, COALESCE(sp.name_en, 'Catch')
				FROM auction.lots l
				LEFT JOIN harbour.species sp ON sp.species_id = l.species_id AND sp.tenant_id = l.tenant_id
				WHERE l.tenant_id = $1 AND l.lot_id = $2
			`, claims.TenantID, lotID).Scan(&coreTemp, &speciesName)
		})
		if err != nil {
			s.respond(w, r, http.StatusNotFound, nil, common.ErrNotFound("LOT_NOT_FOUND", "Lot not found"))
			return
		}
		suggested := "A_EXPORT"
		note := fmt.Sprintf("Core temperature %.1f°C for %s meets cold-chain export threshold (<= 2.0°C).", coreTemp, speciesName)
		if coreTemp > 7.0 {
			suggested = "REJECTED_UNFIT"
			note = fmt.Sprintf("Core temperature %.1f°C exceeds 7.0°C food-safety ceiling; block lot under Act 16 sanitation controls.", coreTemp)
		} else if coreTemp > 4.0 {
			suggested = "B_PROCESS"
			note = fmt.Sprintf("Core temperature %.1f°C is in processing band (4.1–7.0°C); route to Grade B processing.", coreTemp)
		} else if coreTemp > 2.0 {
			suggested = "A_DOMESTIC"
			note = fmt.Sprintf("Core temperature %.1f°C is optimal for domestic fresh auction (2.1–4.0°C).", coreTemp)
		}
		s.respond(w, r, http.StatusOK, map[string]any{
			"available":          true,
			"suggestedGrade":     suggested,
			"confidenceNote":     note,
			"advisoryDisclaimer": "Deterministic cold-chain advisory only; statutory grading authority rests with the Harbour Inspector.",
		}, nil)
	}))

	s.mux.HandleFunc("POST /api/v1/sync/commands", s.guarded("POST", "/api/v1/sync/commands", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			Commands []lots.WeighLotInput `json:"commands"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		synced := 0
		for _, cmd := range body.Commands {
			if _, err := s.Lots.WeighLot(r.Context(), *claims, cmd); err != nil {
				s.respond(w, r, http.StatusBadRequest, nil, err)
				return
			}
			synced++
		}
		s.respond(w, r, http.StatusOK, map[string]any{"syncedCount": synced}, nil)
	}))

	// --- Auction Floor Frontend Aliases ---
	s.mux.HandleFunc("GET /api/v1/auction/floor", s.guarded("GET", "/api/v1/auction/floor", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		floorID := strings.TrimSpace(r.URL.Query().Get("floorId"))
		view, err := s.buildLiveAuctionFloorView(r.Context(), claims.TenantID, floorID)
		s.respond(w, r, http.StatusOK, view, err)
	}))

	s.mux.HandleFunc("POST /api/v1/auction/floor/active-lot", s.guarded("POST", "/api/v1/auction/floor/active-lot", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			FloorID     string `json:"floorId"`
			LotID       string `json:"lotId"`
			AuctionMode string `json:"auctionMode"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		if body.FloorID == "" {
			if floors, err := s.Auction.ListFloors(r.Context(), claims.TenantID); err == nil && len(floors) > 0 {
				body.FloorID = floors[0].FloorID
			}
		}
		res, err := s.Auction.SetActiveLot(r.Context(), *claims, body.FloorID, body.LotID, body.AuctionMode)
		if err != nil {
			s.respond(w, r, http.StatusOK, nil, err)
			return
		}
		s.invalidateTenantCache(claims.TenantID)
		if live, lErr := s.buildLiveAuctionFloorView(r.Context(), claims.TenantID, res.FloorID); lErr == nil {
			s.respond(w, r, http.StatusOK, live, nil)
			return
		}
		s.respond(w, r, http.StatusOK, res, nil)
	}))

	s.mux.HandleFunc("POST /api/v1/auction/floor/bid", s.guarded("POST", "/api/v1/auction/floor/bid", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in auction.PlaceBidInput
		if !decodeJSON(w, r, &in) {
			return
		}
		if in.FloorID == "" {
			if floors, err := s.Auction.ListFloors(r.Context(), claims.TenantID); err == nil && len(floors) > 0 {
				in.FloorID = floors[0].FloorID
			}
		}
		res, err := s.Auction.PlaceBid(r.Context(), *claims, in)
		if err != nil {
			s.respond(w, r, http.StatusCreated, nil, err)
			return
		}
		floorView, _ := s.buildLiveAuctionFloorView(r.Context(), claims.TenantID, res.FloorID)
		bidObj := map[string]any{
			"bidId":           res.BidID,
			"lotId":           res.LotID,
			"buyerId":         res.BuyerID,
			"paddleNo":        0,
			"buyerName":       "",
			"boxesRequested":  res.BoxesRequested,
			"pricePerKgPaise": strconv.FormatInt(res.PricePerKgPaise, 10),
			"holdPaise":       strconv.FormatInt(res.HoldPaise, 10),
			"status":          res.Status,
			"submittedByName": claims.FullName,
			"createdAtIso":    res.ServerNowUTCIso,
		}
		if floorView != nil {
			if bidsList, ok := floorView["bids"].([]map[string]any); ok {
				for _, b := range bidsList {
					if b["bidId"] == res.BidID {
						bidObj = b
						break
					}
				}
			}
		}
		s.respond(w, r, http.StatusCreated, map[string]any{
			"bid":   bidObj,
			"floor": floorView,
		}, nil)
	}))

	s.mux.HandleFunc("DELETE /api/v1/auction/floor/bids/{bidId}", s.guarded("DELETE", "/api/v1/auction/floor/bids/{bidId}", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		bidID := r.PathValue("bidId")
		var releasedHold, remainingHolds int64
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, false, func(tx pgx.Tx) error {
			var buyerID, status string
			if err := tx.QueryRow(r.Context(), `
				SELECT buyer_id, hold_paise, status
				FROM auction.live_floor_bids
				WHERE tenant_id = $1 AND bid_id = $2 FOR UPDATE
			`, claims.TenantID, bidID).Scan(&buyerID, &releasedHold, &status); err != nil {
				return common.ErrNotFound("BID_NOT_FOUND", "Bid not found")
			}
			if status != "ACTIVE" {
				return common.ErrConflict("BID_NOT_ACTIVE", "Only ACTIVE bids can be cancelled")
			}
			if _, err := tx.Exec(r.Context(), `UPDATE auction.live_floor_bids SET status = 'CANCELLED' WHERE tenant_id = $1 AND bid_id = $2`, claims.TenantID, bidID); err != nil {
				return err
			}
			if err := tx.QueryRow(r.Context(), `
				UPDATE harbour.buyers
				SET active_holds_paise = GREATEST(0, active_holds_paise - $1)
				WHERE tenant_id = $2 AND buyer_id = $3
				RETURNING active_holds_paise
			`, releasedHold, claims.TenantID, buyerID).Scan(&remainingHolds); err != nil {
				return err
			}
			return common.WriteAudit(r.Context(), tx, claims.TenantID, claims.Sub, claims.Role, "FLOOR_BID_CANCELLED", "BID", bidID, map[string]any{"releasedHoldPaise": releasedHold}, s.Now().UTC())
		})
		s.respond(w, r, http.StatusOK, map[string]any{
			"bidId":                 bidID,
			"releasedHoldPaise":     strconv.FormatInt(releasedHold, 10),
			"buyerActiveHoldsPaise": strconv.FormatInt(remainingHolds, 10),
			"status":                "CANCELLED",
		}, err)
	}))

	s.mux.HandleFunc("POST /api/v1/auction/sessions/{sessionId}/lease", s.guarded("POST", "/api/v1/auction/sessions/{sessionId}/lease", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			DeviceID       string `json:"deviceId"`
			LeaderDeviceID string `json:"leaderDeviceId"`
			ExpectedToken  int    `json:"expectedToken"`
			FencingToken   int    `json:"fencingToken"`
			LeaseTTLSec    int    `json:"leaseTtlSec"`
			ForceTakeover  bool   `json:"forceTakeover"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		deviceID := strings.TrimSpace(body.DeviceID)
		if deviceID == "" {
			deviceID = strings.TrimSpace(body.LeaderDeviceID)
		}
		if deviceID == "" {
			deviceID = "dev:" + claims.Sub
		}
		expected := body.ExpectedToken
		if expected == 0 {
			expected = body.FencingToken
		}
		ttlSec := s.Cfg.AuctionLeaseTTLSec
		if body.LeaseTTLSec > 0 && body.LeaseTTLSec <= 3600 {
			ttlSec = body.LeaseTTLSec
		}
		res, err := s.Auction.AcquireOrRenewLease(r.Context(), *claims, auction.LeaseRequest{
			SessionID:     r.PathValue("sessionId"),
			DeviceID:      deviceID,
			LeaseTTLSec:   ttlSec,
			ExpectedToken: expected,
			ForceTakeover: body.ForceTakeover,
			HeartbeatSec:  s.Cfg.AuctionLeaseHeartbeatSec,
		})
		s.respond(w, r, http.StatusOK, res, err)
	}))

	// --- Buyer Summary, Payment Intents & Fisher Passbook ---
	s.mux.HandleFunc("GET /api/v1/buyers/{buyerId}/summary", s.guarded("GET", "/api/v1/buyers/{buyerId}/summary", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		buyerID := r.PathValue("buyerId")
		if !rbac.RequireEntityRef(rbac.Role(claims.Role), claims.EntityRefID, buyerID) {
			s.respond(w, r, http.StatusForbidden, nil, common.ErrForbidden("FORBIDDEN", "Cannot view another buyer's summary"))
			return
		}
		var buyerRaw, purchasesRaw []byte
		var escrow, credit, unsettled, holds int64
		var tz string
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
			if err := tx.QueryRow(r.Context(), `
				SELECT
					COALESCE(t.timezone, 'Asia/Kolkata'),
					row_to_json(b)::text,
					hb.escrow_balance_paise,
					hb.approved_credit_paise,
					hb.unsettled_payables_paise,
					hb.active_holds_paise,
					COALESCE((
						SELECT json_agg(row_to_json(al)) FROM (
							SELECT allocation_id, lot_id, allocation_seq, session_id, auction_mode, policy_id,
							       auctioneer_licence_id, buyer_id, boxes_allocated,
							       grams_allocated::text AS grams_allocated, price_per_kg_paise::text AS price_per_kg_paise,
							       hammer_paise::text AS hammer_paise, buyer_payable_paise::text AS buyer_payable_paise,
							       fisherman_net_paise::text AS fisherman_net_paise, bonus_escrow_paise::text AS bonus_escrow_paise,
							       auctioneer_paise::text AS auctioneer_paise, hms_net_paise::text AS hms_net_paise,
							       coop_net_paise::text AS coop_net_paise, harbouros_revenue_paise::text AS harbouros_revenue_paise,
							       gst_paise::text AS gst_paise, floor_warning_triggered, idempotency_key,
							       fencing_token, journal_id, server_latency_ms, created_at::text AS created_at
							FROM auction.sale_allocations
							WHERE tenant_id = $1 AND buyer_id = $2
							ORDER BY created_at DESC LIMIT 100
						) al
					), '[]'::json)::text
				FROM harbour.buyers hb
				JOIN core.tenants t ON t.tenant_id = hb.tenant_id
				CROSS JOIN LATERAL (
					SELECT hb.buyer_id, hb.buyer_name, hb.paddle_no, COALESCE(hb.gstin,'') AS gstin, hb.export_reg_no,
					       hb.escrow_balance_paise::text AS escrow_balance_paise,
					       hb.approved_credit_paise::text AS approved_credit_paise,
					       hb.unsettled_payables_paise::text AS unsettled_payables_paise,
					       hb.active_holds_paise::text AS active_holds_paise, hb.receivable_account_id
				) b
				WHERE hb.tenant_id = $1 AND hb.buyer_id = $2
			`, claims.TenantID, buyerID).Scan(&tz, &buyerRaw, &escrow, &credit, &unsettled, &holds, &purchasesRaw); err != nil {
				return common.ErrNotFound("BUYER_NOT_FOUND", "Buyer not found")
			}
			return nil
		})
		avail := escrow + credit - unsettled - holds
		tr := common.TenantRuntime{TenantID: claims.TenantID, Timezone: tz}
		s.respond(w, r, http.StatusOK, map[string]any{
			"buyer":        json.RawMessage(buyerRaw),
			"businessDate": tr.BusinessDate(s.Now().UTC()),
			"timezone":     tz,
			"creditSummary": map[string]any{
				"escrowBalancePaise":         strconv.FormatInt(escrow, 10),
				"approvedCreditPaise":        strconv.FormatInt(credit, 10),
				"unsettledPayablesPaise":     strconv.FormatInt(unsettled, 10),
				"activeHoldsPaise":           strconv.FormatInt(holds, 10),
				"availableTradingLimitPaise": strconv.FormatInt(avail, 10),
			},
			"purchases": map[string]any{"items": json.RawMessage(purchasesRaw), "nextCursor": nil, "hasMore": false},
		}, err)
	}))

	s.mux.HandleFunc("GET /api/v1/buyers/{buyerId}/payment-intents", s.guarded("GET", "/api/v1/buyers/{buyerId}/payment-intents", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		buyerID := r.PathValue("buyerId")
		if !rbac.RequireEntityRef(rbac.Role(claims.Role), claims.EntityRefID, buyerID) {
			s.respond(w, r, http.StatusForbidden, nil, common.ErrForbidden("FORBIDDEN", "Cannot view another buyer's payment intents"))
			return
		}
		var items []json.RawMessage
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
			var qErr error
			items, qErr = s.queryJSONArray(r.Context(), tx, `
				SELECT row_to_json(p) FROM (
					SELECT intent_id AS "intentId", tenant_id AS "tenantId", buyer_id AS "buyerId",
					       provider, provider_reference AS "providerReference", channel,
					       amount_paise::text AS "amountPaise", currency, status,
					       payment_url AS "paymentUrl", upi_intent_uri AS "upiIntentUri",
					       virtual_account_number AS "virtualAccountNumber", virtual_account_ifsc AS "virtualAccountIfsc",
					       provider_payment_id AS "providerPaymentId", provider_utr AS "providerUtr",
					       receipt_id AS "receiptId", journal_id AS "journalId", failure_reason AS "failureReason",
					       expires_at::text AS "expiresAt", captured_at::text AS "capturedAt", created_at::text AS "createdAt"
					FROM payments.payment_intents WHERE tenant_id = $1 AND buyer_id = $2 ORDER BY created_at DESC LIMIT 50
				) p
			`, claims.TenantID, buyerID)
			return qErr
		})
		if items == nil {
			items = make([]json.RawMessage, 0)
		}
		s.respond(w, r, http.StatusOK, map[string]any{"items": items, "intents": items}, err)
	}))

	s.mux.HandleFunc("POST /api/v1/buyers/{buyerId}/payment-intents", s.guarded("POST", "/api/v1/buyers/{buyerId}/payment-intents", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in payments.CreateIntentInput
		if !decodeJSON(w, r, &in) {
			return
		}
		in.BuyerID = r.PathValue("buyerId")
		res, err := s.Payments.CreatePaymentIntent(r.Context(), *claims, in)
		s.respond(w, r, http.StatusCreated, res, err)
	}))

	s.mux.HandleFunc("POST /api/v1/buyers/{buyerId}/receipts", s.guarded("POST", "/api/v1/buyers/{buyerId}/receipts", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			AmountPaise  int64  `json:"amountPaise"`
			BankUTR      string `json:"bankUtr"`
			UTRReference string `json:"utrReference"`
			ReferenceNo  string `json:"referenceNo"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		utr := strings.TrimSpace(body.BankUTR)
		if utr == "" {
			utr = strings.TrimSpace(body.UTRReference)
		}
		if utr == "" {
			utr = strings.TrimSpace(body.ReferenceNo)
		}
		res, err := s.Payments.RecordManualBuyerReceipt(r.Context(), *claims, r.PathValue("buyerId"), body.AmountPaise, utr, r.Header.Get("Idempotency-Key"))
		status := http.StatusCreated
		if err == nil && res.Replay {
			status = http.StatusOK
		}
		s.respond(w, r, status, res, err)
	}))

	s.mux.HandleFunc("GET /api/v1/fishers/{fishermanId}/passbook", s.guarded("GET", "/api/v1/fishers/{fishermanId}/passbook", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		fisherID := r.PathValue("fishermanId")
		if !rbac.RequireEntityRef(rbac.Role(claims.Role), claims.EntityRefID, fisherID) {
			s.respond(w, r, http.StatusForbidden, nil, common.ErrForbidden("FORBIDDEN", "Cannot view another fisherman's passbook"))
			return
		}
		var fisherRaw, lotsRaw, allocsRaw []byte
		var payBal, bonBal, grossSum, netSum, bonSum int64
		var allocCount int
		var tz string
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
			if err := tx.QueryRow(r.Context(), `
				SELECT
					COALESCE(t.timezone, 'Asia/Kolkata'),
					row_to_json(f)::text,
					COALESCE(ap.balance_paise, 0),
					COALESCE(ab.balance_paise, 0),
					COALESCE(agg.gross_sum, 0),
					COALESCE(agg.net_sum, 0),
					COALESCE(agg.bon_sum, 0),
					COALESCE(agg.alloc_cnt, 0),
					COALESCE((
						SELECT json_agg(row_to_json(l)) FROM (
							SELECT lot_id, lot_code, vessel_id, fisherman_id, species_id, sale_unit_type,
							       total_boxes, available_boxes, net_grams::text AS net_grams, available_grams::text AS available_grams,
							       core_temp_c, COALESCE(inspection_grade,'') AS inspection_grade, COALESCE(inspection_notes,'') AS inspection_notes,
							       weight_source, qr_signature, status, business_date::text AS business_date, floor_id, unsold_resolution, created_at::text AS created_at
							FROM auction.lots WHERE tenant_id = $1 AND fisherman_id = $2 ORDER BY created_at DESC LIMIT 100
						) l
					), '[]'::json)::text,
					COALESCE((
						SELECT json_agg(row_to_json(al)) FROM (
							SELECT a.allocation_id, a.lot_id, a.allocation_seq, a.session_id, a.auction_mode, a.policy_id,
							       a.auctioneer_licence_id, a.buyer_id, a.boxes_allocated,
							       a.grams_allocated::text AS grams_allocated, a.price_per_kg_paise::text AS price_per_kg_paise,
							       a.hammer_paise::text AS hammer_paise, a.buyer_payable_paise::text AS buyer_payable_paise,
							       a.fisherman_net_paise::text AS fisherman_net_paise, a.bonus_escrow_paise::text AS bonus_escrow_paise,
							       a.auctioneer_paise::text AS auctioneer_paise, a.hms_net_paise::text AS hms_net_paise,
							       a.coop_net_paise::text AS coop_net_paise, a.harbouros_revenue_paise::text AS harbouros_revenue_paise,
							       a.gst_paise::text AS gst_paise, a.floor_warning_triggered, a.idempotency_key,
							       a.fencing_token, a.journal_id, a.server_latency_ms, a.created_at::text AS created_at
							FROM auction.sale_allocations a
							JOIN auction.lots l ON l.lot_id = a.lot_id AND l.tenant_id = a.tenant_id
							WHERE a.tenant_id = $1 AND l.fisherman_id = $2 ORDER BY a.created_at DESC LIMIT 100
						) al
					), '[]'::json)::text
				FROM harbour.fishermen hf
				JOIN core.tenants t ON t.tenant_id = hf.tenant_id
				LEFT JOIN ledger.accounts ap ON ap.account_id = hf.payable_account_id AND ap.tenant_id = hf.tenant_id
				LEFT JOIN ledger.accounts ab ON ab.account_id = hf.bonus_escrow_account_id AND ab.tenant_id = hf.tenant_id
				LEFT JOIN LATERAL (
					SELECT SUM(a.hammer_paise) AS gross_sum,
					       SUM(a.fisherman_net_paise) AS net_sum,
					       SUM(a.bonus_escrow_paise) AS bon_sum,
					       COUNT(*) AS alloc_cnt
					FROM auction.sale_allocations a
					JOIN auction.lots l ON l.lot_id = a.lot_id AND l.tenant_id = a.tenant_id
					WHERE a.tenant_id = $1 AND l.fisherman_id = $2
				) agg ON true
				CROSS JOIN LATERAL (
					SELECT hf.fisherman_id, hf.full_name, hf.phone_e164, hf.welfare_board_no, hf.coop_society_id,
					       hf.payable_account_id, hf.bonus_escrow_account_id
				) f
				WHERE hf.tenant_id = $1 AND hf.fisherman_id = $2
			`, claims.TenantID, fisherID).Scan(&tz, &fisherRaw, &payBal, &bonBal, &grossSum, &netSum, &bonSum, &allocCount, &lotsRaw, &allocsRaw); err != nil {
				return common.ErrNotFound("FISHERMAN_NOT_FOUND", "Fisherman not found")
			}
			return nil
		})
		tr := common.TenantRuntime{TenantID: claims.TenantID, Timezone: tz}
		s.respond(w, r, http.StatusOK, map[string]any{
			"fisherman":    json.RawMessage(fisherRaw),
			"businessDate": tr.BusinessDate(s.Now().UTC()),
			"timezone":     tz,
			"accounts": map[string]any{
				"payableBalancePaise":     strconv.FormatInt(payBal, 10),
				"bonusEscrowBalancePaise": strconv.FormatInt(bonBal, 10),
			},
			"totals": map[string]any{
				"grossHammerPaise":  strconv.FormatInt(grossSum, 10),
				"fishermanNetPaise": strconv.FormatInt(netSum, 10),
				"bonusEscrowPaise":  strconv.FormatInt(bonSum, 10),
				"commissionPaise":   strconv.FormatInt(grossSum-netSum, 10),
				"allocationCount":   allocCount,
			},
			"lots":        json.RawMessage(lotsRaw),
			"allocations": map[string]any{"items": json.RawMessage(allocsRaw), "nextCursor": nil, "hasMore": false},
		}, err)
	}))

	s.mux.HandleFunc("GET /api/v1/fishers/{fishermanId}/passbook.pdf", s.guarded("GET", "/api/v1/fishers/{fishermanId}/passbook.pdf", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		fisherID := r.PathValue("fishermanId")
		if !rbac.RequireEntityRef(rbac.Role(claims.Role), claims.EntityRefID, fisherID) {
			s.respond(w, r, http.StatusForbidden, nil, common.ErrForbidden("FORBIDDEN", "Cannot download another fisherman's passbook"))
			return
		}
		var tenantName, tz, fullName, phone string
		var welfareNo *string
		var payBal, bonBal, grossSum, netSum, bonSum int64
		var pdfRows [][]string

		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
			if err := tx.QueryRow(r.Context(), `
				SELECT t.name_en, COALESCE(t.timezone, 'Asia/Kolkata'),
				       hf.full_name, hf.phone_e164, hf.welfare_board_no,
				       COALESCE(ap.balance_paise, 0), COALESCE(ab.balance_paise, 0),
				       COALESCE(agg.gross_sum, 0), COALESCE(agg.net_sum, 0), COALESCE(agg.bon_sum, 0)
				FROM harbour.fishermen hf
				JOIN core.tenants t ON t.tenant_id = hf.tenant_id
				LEFT JOIN ledger.accounts ap ON ap.account_id = hf.payable_account_id AND ap.tenant_id = hf.tenant_id
				LEFT JOIN ledger.accounts ab ON ab.account_id = hf.bonus_escrow_account_id AND ab.tenant_id = hf.tenant_id
				LEFT JOIN LATERAL (
					SELECT SUM(a.hammer_paise) AS gross_sum,
					       SUM(a.fisherman_net_paise) AS net_sum,
					       SUM(a.bonus_escrow_paise) AS bon_sum
					FROM auction.sale_allocations a
					JOIN auction.lots l ON l.lot_id = a.lot_id AND l.tenant_id = a.tenant_id
					WHERE a.tenant_id = $1 AND l.fisherman_id = $2
				) agg ON true
				WHERE hf.tenant_id = $1 AND hf.fisherman_id = $2
			`, claims.TenantID, fisherID).Scan(&tenantName, &tz, &fullName, &phone, &welfareNo, &payBal, &bonBal, &grossSum, &netSum, &bonSum); err != nil {
				return common.ErrNotFound("FISHERMAN_NOT_FOUND", "Fisherman not found")
			}

			rows, err := tx.Query(r.Context(), `
				SELECT a.allocation_id, COALESCE(l.business_date::text, substr(a.created_at::text, 1, 10)),
				       a.boxes_allocated, a.grams_allocated, a.hammer_paise, a.bonus_escrow_paise, a.fisherman_net_paise
				FROM auction.sale_allocations a
				JOIN auction.lots l ON l.lot_id = a.lot_id AND l.tenant_id = a.tenant_id
				WHERE a.tenant_id = $1 AND l.fisherman_id = $2
				ORDER BY a.created_at DESC
				LIMIT 120
			`, claims.TenantID, fisherID)
			if err != nil {
				return err
			}
			defer rows.Close()
			for rows.Next() {
				var allocID, bDate string
				var boxes int
				var grams, hammer, bonus, net int64
				if err := rows.Scan(&allocID, &bDate, &boxes, &grams, &hammer, &bonus, &net); err != nil {
					return err
				}
				pdfRows = append(pdfRows, []string{
					allocID,
					bDate,
					strconv.Itoa(boxes),
					fmt.Sprintf("%.2f", float64(grams)/1000.0),
					gst.FormatPaiseDecimal(hammer),
					gst.FormatPaiseDecimal(bonus),
					gst.FormatPaiseDecimal(net),
				})
			}
			return rows.Err()
		})
		if err != nil {
			s.respond(w, r, http.StatusOK, nil, err)
			return
		}

		now := s.Now().UTC()
		tr := common.TenantRuntime{TenantID: claims.TenantID, Timezone: tz}
		bDate := tr.BusinessDate(now)
		welfareLabel := "Not Registered"
		if welfareNo != nil && strings.TrimSpace(*welfareNo) != "" {
			welfareLabel = strings.TrimSpace(*welfareNo)
		}

		signed := pdf.RenderSignedDocument(pdf.DocumentSpec{
			Title:         "FISHERMAN STATUTORY SETTLEMENT PASSBOOK",
			Subtitle:      fmt.Sprintf("%s · Kerala Act 16 of 2021 (95%% Net + 40%% Bonus Escrow)", tenantName),
			DocumentRef:   fmt.Sprintf("PASSBOOK/%s/%s", fisherID, bDate),
			IssuedAtUTC:   common.NowUTCISO(now),
			StatutoryNote: "Server-signed double-entry passbook under Kerala Marine Fishing Regulation Act 16 of 2021.",
			Metadata: []pdf.MetadataRow{
				{Label: "Fisherman Name", Value: fullName},
				{Label: "Fisherman ID", Value: fisherID},
				{Label: "Registered Mobile", Value: phone},
				{Label: "Welfare Board Reg", Value: welfareLabel},
				{Label: "Business Date", Value: fmt.Sprintf("%s (%s)", bDate, tz)},
			},
			SummaryCards: []pdf.MetadataRow{
				{Label: "Current Payable Balance (INR)", Value: gst.FormatPaiseDecimal(payBal)},
				{Label: "Current Bonus Escrow (INR)", Value: gst.FormatPaiseDecimal(bonBal)},
				{Label: "Gross Hammer Sales (INR)", Value: gst.FormatPaiseDecimal(grossSum)},
				{Label: "5% Statutory Commission (INR)", Value: gst.FormatPaiseDecimal(grossSum - netSum)},
				{Label: "Net Fisherman Payout 95% (INR)", Value: gst.FormatPaiseDecimal(netSum)},
				{Label: "Cumulative Bonus Accrued (INR)", Value: gst.FormatPaiseDecimal(bonSum)},
			},
			Columns: []pdf.Column{
				{Header: "Allocation", Width: 14},
				{Header: "Date", Width: 10},
				{Header: "Boxes", Width: 5, Right: true},
				{Header: "Net Kg", Width: 8, Right: true},
				{Header: "Hammer INR", Width: 12, Right: true},
				{Header: "Bonus INR", Width: 11, Right: true},
				{Header: "Net 95% INR", Width: 12, Right: true},
			},
			Rows: pdfRows,
		}, s.Cfg.QRSigningSecret)

		safeID := strings.Map(func(r rune) rune {
			if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
				return r
			}
			return '_'
		}, fisherID)
		w.Header().Set("Content-Type", "application/pdf")
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="HarbourOS-Passbook-%s-%s.pdf"`, safeID, bDate))
		w.Header().Set("X-HarbourOS-PDF-Digest", signed.SHA256Hex)
		w.Header().Set("X-HarbourOS-PDF-Signature", signed.SignatureHex)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(signed.Bytes)
	}))

	// --- Masterdata Frontend Aliases ---
	s.mux.HandleFunc("POST /api/v1/masterdata/species", s.guarded("POST", "/api/v1/masterdata/species", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in masterdata.CreateSpeciesInput
		if !decodeJSON(w, r, &in) {
			return
		}
		res, err := s.Masterdata.CreateSpecies(r.Context(), claims.TenantID, claims.Sub, claims.Role, in)
		if err == nil {
			s.invalidateTenantCache(claims.TenantID)
		}
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/masterdata/fishermen", s.guarded("POST", "/api/v1/masterdata/fishermen", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in masterdata.CreateFishermanInput
		if !decodeJSON(w, r, &in) {
			return
		}
		if strings.TrimSpace(in.CoopSocietyID) == "" {
			if socID, socErr := s.ensureDefaultSocietyID(r.Context(), *claims); socErr == nil {
				in.CoopSocietyID = socID
			}
		}
		res, err := s.Masterdata.CreateFisherman(r.Context(), claims.TenantID, claims.Sub, claims.Role, in)
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/masterdata/vessels", s.guarded("POST", "/api/v1/masterdata/vessels", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in masterdata.CreateVesselInput
		if !decodeJSON(w, r, &in) {
			return
		}
		res, err := s.Masterdata.CreateVessel(r.Context(), claims.TenantID, claims.Sub, claims.Role, in)
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/masterdata/buyers", s.guarded("POST", "/api/v1/masterdata/buyers", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in masterdata.CreateBuyerInput
		if !decodeJSON(w, r, &in) {
			return
		}
		res, err := s.Masterdata.CreateBuyer(r.Context(), claims.TenantID, claims.Sub, claims.Role, in)
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/masterdata/licences", s.guarded("POST", "/api/v1/masterdata/licences", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in masterdata.CreateLicenceInput
		if !decodeJSON(w, r, &in) {
			return
		}
		if strings.TrimSpace(in.AuctioneerUserID) == "" {
			in.AuctioneerUserID = claims.Sub
		}
		res, err := s.Masterdata.CreateAuctioneerLicence(r.Context(), claims.TenantID, claims.Sub, claims.Role, in)
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/masterdata/coop-societies", s.guarded("POST", "/api/v1/masterdata/coop-societies", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			NameEn string `json:"nameEn"`
			NameMl string `json:"nameMl"`
			RegNo  string `json:"regNo"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		res, err := s.Masterdata.CreateSociety(r.Context(), claims.TenantID, claims.Sub, claims.Role, body.NameEn, body.NameMl, body.RegNo)
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/masterdata/sessions", s.guarded("POST", "/api/v1/masterdata/sessions", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in auction.CreateFloorInput
		if !decodeJSON(w, r, &in) {
			return
		}
		res, err := s.Auction.CreateFloor(r.Context(), *claims, in)
		if err == nil {
			s.invalidateTenantCache(claims.TenantID)
		}
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/masterdata/{entityType}/{entityId}/deactivate", s.guarded("POST", "/api/v1/masterdata/{entityType}/{entityId}/deactivate", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		err := s.handleMasterdataDeactivate(r.Context(), *claims, r.PathValue("entityType"), r.PathValue("entityId"))
		s.respond(w, r, http.StatusOK, map[string]any{"deactivated": true, "entityId": r.PathValue("entityId")}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/masterdata/import/{entityType}", s.guarded("POST", "/api/v1/masterdata/import/{entityType}", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			CSVText string `json:"csvText"`
			DryRun  bool   `json:"dryRun"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		res, err := s.handleMasterdataCSVImport(r.Context(), *claims, r.PathValue("entityType"), body.CSVText, body.DryRun)
		s.respond(w, r, http.StatusOK, res, err)
	}))

	// --- Beneficiary Bank Accounts, Payouts & Bonus Escrow Frontend Aliases ---
	s.mux.HandleFunc("GET /api/v1/beneficiary-bank-accounts", s.guarded("GET", "/api/v1/beneficiary-bank-accounts", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var items []json.RawMessage
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
			var qErr error
			items, qErr = s.queryJSONArray(r.Context(), tx, `
				SELECT row_to_json(b) FROM (
					SELECT bank_account_id AS "bankAccountId", tenant_id AS "tenantId",
					       beneficiary_type AS "beneficiaryType", beneficiary_entity_id AS "beneficiaryEntityId",
					       holder_name AS "holderName", ifsc_code AS "ifscCode",
					       account_number_masked AS "accountNumberMasked", bank_name AS "bankName",
					       branch_name AS "branchName", verification_status AS "verificationStatus",
					       verification_method AS "verificationMethod", verified_at::text AS "verifiedAt",
					       provider_validation_ref AS "providerValidationRef",
					       primary_verified_by_user_id AS "primaryVerifiedByUserId",
					       secondary_verified_by_user_id AS "secondaryVerifiedByUserId",
					       verification_notes AS "verificationNotes", is_active AS "isActive",
					       created_at::text AS "createdAt"
					FROM harbour.beneficiary_bank_accounts WHERE tenant_id = $1 AND is_active = true ORDER BY created_at DESC
				) b
			`, claims.TenantID)
			return qErr
		})
		if items == nil {
			items = make([]json.RawMessage, 0)
		}
		s.respond(w, r, http.StatusOK, map[string]any{"items": items, "bankAccounts": items}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/beneficiary-bank-accounts", s.guarded("POST", "/api/v1/beneficiary-bank-accounts", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in payouts.RegisterBankAccountInput
		if !decodeJSON(w, r, &in) {
			return
		}
		res, err := s.Payouts.RegisterBankAccount(r.Context(), *claims, in)
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("DELETE /api/v1/beneficiary-bank-accounts/{bankAccountId}", s.guarded("DELETE", "/api/v1/beneficiary-bank-accounts/{bankAccountId}", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		bankID := r.PathValue("bankAccountId")
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, false, func(tx pgx.Tx) error {
			tag, err := tx.Exec(r.Context(), `UPDATE harbour.beneficiary_bank_accounts SET is_active = false WHERE tenant_id = $1 AND bank_account_id = $2`, claims.TenantID, bankID)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				return common.ErrNotFound("BANK_ACCOUNT_NOT_FOUND", "Beneficiary bank account not found")
			}
			return common.WriteAudit(r.Context(), tx, claims.TenantID, claims.Sub, claims.Role, "BANK_ACCOUNT_DEACTIVATED", "BANK_ACCOUNT", bankID, map[string]any{}, s.Now().UTC())
		})
		s.respond(w, r, http.StatusOK, map[string]any{"deactivated": true, "bankAccountId": bankID}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/beneficiary-bank-accounts/{bankAccountId}/verify-manual", s.guarded("POST", "/api/v1/beneficiary-bank-accounts/{bankAccountId}/verify-manual", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			Notes            string `json:"notes"`
			VerificationNote string `json:"verificationNote"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		note := strings.TrimSpace(body.Notes)
		if note == "" {
			note = strings.TrimSpace(body.VerificationNote)
		}
		res, err := s.Payouts.VerifyBankAccount(r.Context(), *claims, r.PathValue("bankAccountId"), "DUAL_OPERATOR_MANUAL", "", note)
		s.respond(w, r, http.StatusOK, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/beneficiary-bank-accounts/{bankAccountId}/verify-penny-drop", s.guarded("POST", "/api/v1/beneficiary-bank-accounts/{bankAccountId}/verify-penny-drop", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			ProviderValidationRef string `json:"providerValidationRef"`
			Notes                 string `json:"notes"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		ref := body.ProviderValidationRef
		if ref == "" {
			ref = "PD-" + common.NewID("ref")[4:12]
		}
		res, err := s.Payouts.VerifyBankAccount(r.Context(), *claims, r.PathValue("bankAccountId"), "PENNY_DROP", ref, body.Notes)
		s.respond(w, r, http.StatusOK, res, err)
	}))

	s.mux.HandleFunc("GET /api/v1/payout-batches/{batchId}/items", s.guarded("GET", "/api/v1/payout-batches/{batchId}/items", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		batchID := r.PathValue("batchId")
		var batchRaw []byte
		var items []json.RawMessage
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
			if err := tx.QueryRow(r.Context(), `
				SELECT row_to_json(pb)::text FROM (
					SELECT batch_id, batch_code, beneficiary_kind,
					       total_amount_paise::text AS total_amount_paise, item_count,
					       status, COALESCE(lifecycle_state, status) AS lifecycle_state,
					       submitted_at::text AS submitted_at, exported_format,
					       retry_of_batch_id, bank_utr, reconciled_at::text AS reconciled_at,
					       created_at::text AS created_at
					FROM ledger.payout_batches WHERE tenant_id = $1 AND batch_id = $2
				) pb
			`, claims.TenantID, batchID).Scan(&batchRaw); err != nil {
				return common.ErrNotFound("BATCH_NOT_FOUND", "Payout batch not found")
			}
			var qErr error
			items, qErr = s.queryJSONArray(r.Context(), tx, `
				SELECT row_to_json(i) FROM (
					SELECT p.item_id AS "itemId", p.batch_id AS "batchId",
					       p.beneficiary_type AS "beneficiaryType", p.beneficiary_entity_id AS "beneficiaryEntityId",
					       p.bank_account_id AS "bankAccountId", p.account_id AS "accountId",
					       p.amount_paise::text AS "amountPaise", p.item_status AS "itemStatus",
					       p.item_utr AS "itemUtr", p.failure_reason AS "failureReason",
					       p.compensating_journal_id AS "compensatingJournalId",
					       p.retried_in_batch_id AS "retriedInBatchId", p.reconciled_at::text AS "reconciledAt",
					       b.holder_name AS "holderName", b.ifsc_code AS "ifscCode", b.account_number_masked AS "accountNumberMasked"
					FROM ledger.payout_batch_items p
					LEFT JOIN harbour.beneficiary_bank_accounts b ON b.bank_account_id = p.bank_account_id AND b.tenant_id = p.tenant_id
					WHERE p.tenant_id = $1 AND p.batch_id = $2
				) i
			`, claims.TenantID, batchID)
			return qErr
		})
		if items == nil {
			items = make([]json.RawMessage, 0)
		}
		s.respond(w, r, http.StatusOK, map[string]any{"batch": json.RawMessage(batchRaw), "items": items}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/payout-batches/{batchId}/submit", s.guarded("POST", "/api/v1/payout-batches/{batchId}/submit", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, false, func(tx pgx.Tx) error {
			_, err := tx.Exec(r.Context(), `UPDATE ledger.payout_batches SET lifecycle_state = 'SUBMITTED', submitted_at = $1 WHERE batch_id = $2 AND tenant_id = $3`, s.Now().UTC(), r.PathValue("batchId"), claims.TenantID)
			return err
		})
		s.respond(w, r, http.StatusOK, map[string]any{"submitted": true}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/payout-batches/{batchId}/reconcile", s.guarded("POST", "/api/v1/payout-batches/{batchId}/reconcile", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			BankUTR string `json:"bankUtr"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, false, func(tx pgx.Tx) error {
			_, err := tx.Exec(r.Context(), `UPDATE ledger.payout_batches SET status = 'RECONCILED_UTR', lifecycle_state = 'RECONCILED', bank_utr = $1, reconciled_at = $2 WHERE batch_id = $3 AND tenant_id = $4`, body.BankUTR, s.Now().UTC(), r.PathValue("batchId"), claims.TenantID)
			return err
		})
		s.respond(w, r, http.StatusOK, map[string]any{"reconciled": true}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/payout-batches/{batchId}/retry-failed", s.guarded("POST", "/api/v1/payout-batches/{batchId}/retry-failed", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		res, err := s.handleRetryFailedPayoutItems(r.Context(), *claims, r.PathValue("batchId"))
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/payout-batches/bulk-reconcile", s.guarded("POST", "/api/v1/payout-batches/bulk-reconcile", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			SourceLabel string `json:"sourceLabel"`
			Items       []struct {
				BatchID string `json:"batchId"`
				BankUTR string `json:"bankUtr"`
			} `json:"items"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		now := s.Now().UTC()
		nowISO := common.NowUTCISO(now)
		auditID := common.NewID("aud")
		reconciled := make([]map[string]any, 0, len(body.Items))
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, false, func(tx pgx.Tx) error {
			if len(body.Items) > 0 {
				batchIDs := make([]string, len(body.Items))
				bankUTRs := make([]string, len(body.Items))
				for i, it := range body.Items {
					batchIDs[i] = strings.TrimSpace(it.BatchID)
					bankUTRs[i] = strings.TrimSpace(it.BankUTR)
				}
				rows, qErr := tx.Query(r.Context(), `
					UPDATE ledger.payout_batches pb
					SET status = 'RECONCILED_UTR', lifecycle_state = 'RECONCILED', bank_utr = v.bank_utr, reconciled_at = $2
					FROM unnest($3::text[], $4::text[]) AS v(batch_id, bank_utr)
					WHERE pb.tenant_id = $1 AND pb.batch_id = v.batch_id
					RETURNING pb.batch_id, pb.batch_code, v.bank_utr
				`, claims.TenantID, now, batchIDs, bankUTRs)
				if qErr != nil {
					return qErr
				}
				for rows.Next() {
					var bID, bCode, bUtr string
					if sErr := rows.Scan(&bID, &bCode, &bUtr); sErr == nil {
						reconciled = append(reconciled, map[string]any{
							"batchId":   bID,
							"batchCode": bCode,
							"status":    "RECONCILED_UTR",
							"bankUtr":   bUtr,
						})
					}
				}
				rows.Close()
				if rErr := rows.Err(); rErr != nil {
					return rErr
				}
			}
			return common.WriteAudit(r.Context(), tx, claims.TenantID, claims.Sub, claims.Role, "PAYOUT_BULK_RECONCILE", "PAYOUT_BATCH", auditID, map[string]any{
				"sourceLabel": body.SourceLabel, "reconciledCount": len(reconciled),
			}, now)
		})
		s.respond(w, r, http.StatusOK, map[string]any{
			"auditId":         auditID,
			"timestampIso":    nowISO,
			"sourceLabel":     body.SourceLabel,
			"reconciledCount": len(reconciled),
			"reconciled":      reconciled,
		}, err)
	}))

	s.mux.HandleFunc("GET /api/v1/bonus-escrow-releases", s.guarded("GET", "/api/v1/bonus-escrow-releases", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var runs []json.RawMessage
		var releaseMonth int = 8
		var tz string = "Asia/Kolkata"
		var eligFishermen int
		var eligTotalPaise int64
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
			_ = tx.QueryRow(r.Context(), `
				SELECT COALESCE(bonus_release_month, 8), COALESCE(timezone, 'Asia/Kolkata')
				FROM core.tenants WHERE tenant_id = $1
			`, claims.TenantID).Scan(&releaseMonth, &tz)
			_ = tx.QueryRow(r.Context(), `
				SELECT COUNT(*), COALESCE(SUM(balance_paise), 0)
				FROM ledger.accounts
				WHERE tenant_id = $1 AND kind = 'FISHERMAN_BONUS_ESCROW' AND balance_paise > 0
			`, claims.TenantID).Scan(&eligFishermen, &eligTotalPaise)
			var qErr error
			runs, qErr = s.queryJSONArray(r.Context(), tx, `
				SELECT row_to_json(r) FROM (
					SELECT br.release_id AS "releaseId", br.release_code AS "releaseCode",
					       br.release_label AS "releaseLabel", br.release_year AS "releaseYear",
					       br.release_month AS "releaseMonth", br.business_date AS "businessDate",
					       br.status, br.total_amount_paise::text AS "totalAmountPaise",
					       br.fisherman_count AS "fishermanCount",
					       br.requested_by_user_id AS "requestedByUserId", br.requested_by_name AS "requestedByName",
					       br.requested_at AS "requestedAt",
					       br.approved_by_user_id AS "approvedByUserId", br.approved_by_name AS "approvedByName",
					       br.approved_at AS "approvedAt", br.approval_note AS "approvalNote",
					       br.journal_id AS "journalId", br.payout_batch_id AS "payoutBatchId",
					       pb.batch_code AS "payoutBatchCode", pb.status AS "payoutBatchStatus"
					FROM harbour.bonus_release_runs br
					LEFT JOIN ledger.payout_batches pb ON pb.batch_id = br.payout_batch_id AND pb.tenant_id = br.tenant_id
					WHERE br.tenant_id = $1
					ORDER BY br.created_at DESC LIMIT 50
				) r
			`, claims.TenantID)
			return qErr
		})
		if runs == nil {
			runs = make([]json.RawMessage, 0)
		}
		s.respond(w, r, http.StatusOK, map[string]any{
			"schedule": map[string]any{
				"releaseMonth": releaseMonth,
				"timezone":     tz,
			},
			"eligibleSummary": map[string]any{
				"fishermanCount":   eligFishermen,
				"totalEscrowPaise": strconv.FormatInt(eligTotalPaise, 10),
			},
			"runs":     runs,
			"releases": runs,
		}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/bonus-escrow-releases", s.guarded("POST", "/api/v1/bonus-escrow-releases", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			ReleaseLabel string `json:"releaseLabel"`
			ReleaseYear  int    `json:"releaseYear"`
			ReleaseMonth int    `json:"releaseMonth"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		res, err := s.Bonuses.InitiateRelease(r.Context(), *claims, body.ReleaseLabel, body.ReleaseYear, body.ReleaseMonth, r.Header.Get("Idempotency-Key"))
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("PATCH /api/v1/bonus-escrow-releases/schedule", s.guarded("PATCH", "/api/v1/bonus-escrow-releases/schedule", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			ReleaseMonth int `json:"releaseMonth"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		if body.ReleaseMonth < 1 || body.ReleaseMonth > 12 {
			s.respond(w, r, http.StatusBadRequest, nil, common.ErrBadRequest("INVALID_MONTH", "releaseMonth must be between 1 and 12"))
			return
		}
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, false, func(tx pgx.Tx) error {
			if _, err := tx.Exec(r.Context(), `UPDATE core.tenants SET bonus_release_month = $1 WHERE tenant_id = $2`, body.ReleaseMonth, claims.TenantID); err != nil {
				return err
			}
			return common.WriteAudit(r.Context(), tx, claims.TenantID, claims.Sub, claims.Role, "BONUS_SCHEDULE_UPDATED", "TENANT", claims.TenantID, map[string]any{"releaseMonth": body.ReleaseMonth}, s.Now().UTC())
		})
		s.respond(w, r, http.StatusOK, map[string]any{"releaseMonth": body.ReleaseMonth, "updated": true}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/bonus-escrow-releases/schedule", s.guarded("POST", "/api/v1/bonus-escrow-releases/schedule", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			ReleaseLabel string `json:"releaseLabel"`
			ReleaseYear  int    `json:"releaseYear"`
			ReleaseMonth int    `json:"releaseMonth"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		res, err := s.Bonuses.InitiateRelease(r.Context(), *claims, body.ReleaseLabel, body.ReleaseYear, body.ReleaseMonth, r.Header.Get("Idempotency-Key"))
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/bonus-escrow-releases/{releaseId}/approve", s.guarded("POST", "/api/v1/bonus-escrow-releases/{releaseId}/approve", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			ApprovalNotes string `json:"approvalNotes"`
			ApprovalNote  string `json:"approvalNote"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		note := strings.TrimSpace(body.ApprovalNote)
		if note == "" {
			note = strings.TrimSpace(body.ApprovalNotes)
		}
		res, err := s.Bonuses.ApproveRelease(r.Context(), *claims, r.PathValue("releaseId"), note)
		s.respond(w, r, http.StatusOK, res, err)
	}))

	// --- Notifications, GST, SaaS, Reports & Governance Frontend Aliases ---
	s.mux.HandleFunc("GET /api/v1/notifications/templates", s.guarded("GET", "/api/v1/notifications/templates", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var templates []json.RawMessage
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
			var qErr error
			templates, qErr = s.queryJSONArray(r.Context(), tx, `
				SELECT row_to_json(nt) FROM (
					SELECT template_id, template_code, channel, locale, dlt_template_id, sender_id,
					       body_template, COALESCE(variables_json::json, '[]'::json) AS variables,
					       is_unicode, is_active, updated_at
					FROM core.notification_templates
					WHERE tenant_id = $1 AND is_active = true
					ORDER BY template_code ASC, channel ASC, locale ASC
				) nt
			`, claims.TenantID)
			return qErr
		})
		if templates == nil {
			templates = make([]json.RawMessage, 0)
		}
		s.respond(w, r, http.StatusOK, map[string]any{"templates": templates}, err)
	}))
	upsertTemplateHandler := func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in notifications.UpsertTemplateInput
		if !decodeJSON(w, r, &in) {
			return
		}
		res, err := s.Notifications.UpsertTemplate(r.Context(), *claims, in)
		s.respond(w, r, http.StatusCreated, res, err)
	}
	s.mux.HandleFunc("POST /api/v1/notifications/templates", s.guarded("POST", "/api/v1/notifications/templates", upsertTemplateHandler))
	s.mux.HandleFunc("PUT /api/v1/notifications/templates", s.guarded("PUT", "/api/v1/notifications/templates", upsertTemplateHandler))
	s.mux.HandleFunc("DELETE /api/v1/notifications/templates/{templateId}", s.guarded("DELETE", "/api/v1/notifications/templates/{templateId}", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		tplID := r.PathValue("templateId")
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, false, func(tx pgx.Tx) error {
			tag, err := tx.Exec(r.Context(), `UPDATE core.notification_templates SET is_active = false, updated_at = $1 WHERE tenant_id = $2 AND template_id = $3`, common.NowUTCISO(s.Now().UTC()), claims.TenantID, tplID)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				return common.ErrNotFound("TEMPLATE_NOT_FOUND", "Notification template not found")
			}
			return nil
		})
		s.respond(w, r, http.StatusOK, map[string]any{"deleted": true, "templateId": tplID}, err)
	}))
	s.mux.HandleFunc("GET /api/v1/notifications/outbox", s.guarded("GET", "/api/v1/notifications/outbox", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var items []json.RawMessage
		var pending, sent, failed, deadLetter int
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
			_ = tx.QueryRow(r.Context(), `
				SELECT
					COUNT(*) FILTER (WHERE status = 'PENDING'),
					COUNT(*) FILTER (WHERE status IN ('SENT', 'DISPATCHED_CONSOLE')),
					COUNT(*) FILTER (WHERE status = 'FAILED'),
					COUNT(*) FILTER (WHERE status = 'DEAD_LETTER')
				FROM sync.outbox_events WHERE tenant_id = $1
			`, claims.TenantID).Scan(&pending, &sent, &failed, &deadLetter)
			var qErr error
			items, qErr = s.queryJSONArray(r.Context(), tx, `
				SELECT row_to_json(e) FROM (
					SELECT event_id, channel, recipient, template_code, payload_json, status,
					       attempts, last_error, provider_message_id, created_at::text AS created_at
					FROM sync.outbox_events WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 50
				) e
			`, claims.TenantID)
			return qErr
		})
		if items == nil {
			items = make([]json.RawMessage, 0)
		}
		s.respond(w, r, http.StatusOK, map[string]any{
			"tenantId":        claims.TenantID,
			"deadLetterTotal": deadLetter,
			"summary": map[string]any{
				"pending":    pending,
				"sent":       sent,
				"failed":     failed,
				"deadLetter": deadLetter,
			},
			"events": items,
		}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/notifications/outbox/process", s.guarded("POST", "/api/v1/notifications/outbox/process", func(w http.ResponseWriter, r *http.Request, _ *auth.SessionClaims) {
		summary, err := s.Notifications.DispatchPending(r.Context(), 50)
		s.respond(w, r, http.StatusOK, summary, err)
	}))
	s.mux.HandleFunc("POST /api/v1/notifications/outbox/{eventId}/requeue", s.guarded("POST", "/api/v1/notifications/outbox/{eventId}/requeue", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		eventID := r.PathValue("eventId")
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, false, func(tx pgx.Tx) error {
			tag, err := tx.Exec(r.Context(), `
				UPDATE sync.outbox_events
				SET status = 'PENDING', attempts = 0, next_attempt_at = now(), last_error = NULL
				WHERE tenant_id = $1 AND event_id = $2
			`, claims.TenantID, eventID)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				return common.ErrNotFound("OUTBOX_EVENT_NOT_FOUND", "Outbox event not found")
			}
			return nil
		})
		s.respond(w, r, http.StatusOK, map[string]any{"requeued": true, "eventId": eventID}, err)
	}))

	s.mux.HandleFunc("GET /api/v1/gst-documents", s.guarded("GET", "/api/v1/gst-documents", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var docs []json.RawMessage
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
			var qErr error
			docs, qErr = s.queryJSONArray(r.Context(), tx, `
				SELECT row_to_json(d) FROM (
					SELECT document_id, doc_type, doc_type AS document_type, document_number, financial_year,
					       business_date, billing_month, place_of_supply_state_code,
					       supply_scope, supply_scope AS supply_type,
					       recipient_name, recipient_name AS buyer_name,
					       recipient_gstin, recipient_gstin AS buyer_gstin,
					       hsn_sac_code, gst_rate_bps,
					       taxable_value_paise::text AS taxable_value_paise,
					       cgst_paise::text AS cgst_paise, sgst_paise::text AS sgst_paise,
					       igst_paise::text AS igst_paise, total_tax_paise::text AS total_tax_paise,
					       total_invoice_paise::text AS total_invoice_paise,
					       created_at::text AS created_at, created_at::text AS issued_at
					FROM ledger.gst_documents WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 100
				) d
			`, claims.TenantID)
			return qErr
		})
		if docs == nil {
			docs = make([]json.RawMessage, 0)
		}
		s.respond(w, r, http.StatusOK, map[string]any{"documents": docs}, err)
	}))

	// Rank 3: non-SUPER_ADMIN queries strictly scoped to claims.TenantID via WithTenant (harbour_app).
	s.mux.HandleFunc("GET /api/v1/saas/invoices", s.guarded("GET", "/api/v1/saas/invoices", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var invs []json.RawMessage
		var err error
		if claims.Role == string(rbac.RoleSuperAdmin) {
			err = s.Pools.WithPlatform(r.Context(), true, func(tx pgx.Tx) error {
				var qErr error
				invs, qErr = s.queryJSONArray(r.Context(), tx, `
					SELECT row_to_json(i) FROM (
						SELECT si.saas_invoice_id, si.tenant_id, t.name_en AS tenant_name_en,
						       si.gst_document_id, g.document_number, si.billing_month,
						       si.base_fee_paise::text AS base_amount_paise, si.gst_paise::text AS gst_paise,
						       si.total_paise::text AS total_paise, si.total_paise::text AS total_amount_paise,
						       si.payment_status, si.payment_status AS status, si.payment_ref,
						       si.due_date::text AS due_date, si.grace_until_date::text AS grace_until_date,
						       si.created_at::text AS created_at
						FROM ledger.saas_invoices si
						LEFT JOIN core.tenants t ON t.tenant_id = si.tenant_id
						LEFT JOIN ledger.gst_documents g ON g.document_id = si.gst_document_id
						ORDER BY si.created_at DESC LIMIT 100
					) i
				`)
				return qErr
			})
		} else {
			err = s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
				var qErr error
				invs, qErr = s.queryJSONArray(r.Context(), tx, `
					SELECT row_to_json(i) FROM (
						SELECT si.saas_invoice_id, si.tenant_id, t.name_en AS tenant_name_en,
						       si.gst_document_id, g.document_number, si.billing_month,
						       si.base_fee_paise::text AS base_amount_paise, si.gst_paise::text AS gst_paise,
						       si.total_paise::text AS total_paise, si.total_paise::text AS total_amount_paise,
						       si.payment_status, si.payment_status AS status, si.payment_ref,
						       si.due_date::text AS due_date, si.grace_until_date::text AS grace_until_date,
						       si.created_at::text AS created_at
						FROM ledger.saas_invoices si
						LEFT JOIN core.tenants t ON t.tenant_id = si.tenant_id
						LEFT JOIN ledger.gst_documents g ON g.document_id = si.gst_document_id
						WHERE si.tenant_id = $1
						ORDER BY si.created_at DESC LIMIT 100
					) i
				`, claims.TenantID)
				return qErr
			})
		}
		if invs == nil {
			invs = make([]json.RawMessage, 0)
		}
		s.respond(w, r, http.StatusOK, map[string]any{"invoices": invs}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/saas/invoices/generate", s.guarded("POST", "/api/v1/saas/invoices/generate", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			TenantID     string `json:"tenantId"`
			BillingMonth string `json:"billingMonth"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		res, err := s.Billing.GenerateMonthlySaaSInvoice(r.Context(), claims.Sub, body.TenantID, body.BillingMonth)
		if err != nil {
			s.respond(w, r, http.StatusCreated, nil, err)
			return
		}
		s.respond(w, r, http.StatusCreated, map[string]any{
			"invoice": map[string]any{
				"saas_invoice_id":  res.SaaSInvoiceID,
				"tenant_id":        res.TenantID,
				"gst_document_id":  res.GSTDocument.DocumentID,
				"document_number":  res.GSTDocument.DocumentNumber,
				"billing_month":    res.BillingMonth,
				"total_paise":      strconv.FormatInt(res.TotalPaise, 10),
				"due_date":         res.DueDate,
				"grace_until_date": res.GraceUntilDate,
				"payment_status":   res.PaymentStatus,
				"payment_ref":      nil,
			},
			"saasInvoiceId": res.SaaSInvoiceID,
		}, nil)
	}))
	s.mux.HandleFunc("PATCH /api/v1/saas/subscriptions/{tenantId}", s.guarded("PATCH", "/api/v1/saas/subscriptions/{tenantId}", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in billing.UpdateSubscriptionInput
		if !decodeJSON(w, r, &in) {
			return
		}
		res, err := s.Billing.UpdateSubscription(r.Context(), claims.Sub, r.PathValue("tenantId"), in)
		s.respond(w, r, http.StatusOK, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/saas/billing/evaluate-grace", s.guarded("POST", "/api/v1/saas/billing/evaluate-grace", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			TenantID string `json:"tenantId"`
		}
		if r.Body != nil && r.ContentLength > 0 {
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				s.respond(w, r, http.StatusBadRequest, nil, common.ErrBadRequest("INVALID_JSON", "Malformed JSON body"))
				return
			}
		}
		tenantIDs := []string{}
		if strings.TrimSpace(body.TenantID) != "" {
			tenantIDs = append(tenantIDs, strings.TrimSpace(body.TenantID))
		} else {
			if err := s.Pools.WithPlatform(r.Context(), true, func(tx pgx.Tx) error {
				rows, err := tx.Query(r.Context(), `SELECT tenant_id FROM core.tenants ORDER BY created_at ASC`)
				if err != nil {
					return err
				}
				defer rows.Close()
				for rows.Next() {
					var tid string
					if err := rows.Scan(&tid); err != nil {
						return err
					}
					tenantIDs = append(tenantIDs, tid)
				}
				return rows.Err()
			}); err != nil {
				s.respond(w, r, http.StatusOK, nil, err)
				return
			}
		}
		transitions := make([]map[string]any, 0)
		lastStatus := "ACTIVE"
		for _, tid := range tenantIDs {
			st, err := s.Billing.EnforceGracePeriod(r.Context(), tid)
			if err != nil {
				s.respond(w, r, http.StatusOK, nil, fmt.Errorf("evaluate grace for tenant %s: %w", tid, err))
				return
			}
			lastStatus = st
			if st == "SUSPENDED" || st == "PAST_DUE" {
				transitions = append(transitions, map[string]any{"tenantId": tid, "nextStatus": st})
			}
		}
		s.respond(w, r, http.StatusOK, map[string]any{
			"evaluated":   len(tenantIDs),
			"transitions": transitions,
			"status":      lastStatus,
		}, nil)
	}))

	s.mux.HandleFunc("GET /api/v1/reports/{reportType}", s.guarded("GET", "/api/v1/reports/{reportType}", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		reportType := r.PathValue("reportType")
		payload, headers, rowsOut, err := s.buildStatutoryReport(r.Context(), *claims, reportType)
		if err != nil {
			s.respond(w, r, http.StatusBadRequest, nil, err)
			return
		}
		if r.URL.Query().Get("format") == "csv" {
			writeReportCSV(w, reportType, headers, rowsOut)
			return
		}
		s.respond(w, r, http.StatusOK, payload, nil)
	}))
	s.mux.HandleFunc("POST /api/v1/reports/shadow-diff", s.guarded("POST", "/api/v1/reports/shadow-diff", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			CSVText string `json:"csvText"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		res, err := s.computeShadowDiff(r.Context(), claims.TenantID, body.CSVText)
		s.respond(w, r, http.StatusOK, res, err)
	}))

	s.mux.HandleFunc("GET /api/v1/benchmarks/harbours", s.guarded("GET", "/api/v1/benchmarks/harbours", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		if claims.Role != string(rbac.RoleSuperAdmin) {
			s.respond(w, r, http.StatusForbidden, nil, common.ErrForbidden("FORBIDDEN", "Cross-harbour benchmarks are restricted to SUPER_ADMIN"))
			return
		}
		benchmarks := make([]map[string]any, 0)
		err := s.Pools.WithPlatform(r.Context(), true, func(tx pgx.Tx) error {
			rows, err := tx.Query(r.Context(), `
				SELECT t.tenant_id, t.name_en, t.centre_type,
				       COALESCE(SUM(a.hammer_paise), 0),
				       COUNT(a.allocation_id),
				       COUNT(a.allocation_id) FILTER (WHERE a.floor_warning_triggered = false)
				FROM core.tenants t
				LEFT JOIN auction.sale_allocations a ON a.tenant_id = t.tenant_id
				GROUP BY t.tenant_id, t.name_en, t.centre_type, t.created_at
				ORDER BY t.created_at ASC
			`)
			if err != nil {
				return err
			}
			defer rows.Close()
			for rows.Next() {
				var tid, name, centre string
				var hammer int64
				var totalAlloc, compliantAlloc int64
				if err := rows.Scan(&tid, &name, &centre, &hammer, &totalAlloc, &compliantAlloc); err != nil {
					return err
				}
				lakhs := float64(hammer) / 10000000.0
				compliancePct := 100.0
				if totalAlloc > 0 {
					compliancePct = float64(compliantAlloc) * 100.0 / float64(totalAlloc)
				}
				benchmarks = append(benchmarks, map[string]any{
					"tenantId":              tid,
					"harbourNameEn":         name,
					"stateRegion":           "Kerala Coastal",
					"statutoryRegime":       "Kerala Act 16 of 2021 (" + centre + ")",
					"dailyClearingLakhsInr": math.Round(lakhs*100) / 100,
					"avgSettlementMinutes":  2.0,
					"floorCompliancePct":    math.Round(compliancePct*10) / 10,
					"peakQps":               int(totalAlloc + 1),
				})
			}
			return rows.Err()
		})
		s.respond(w, r, http.StatusOK, map[string]any{"benchmarks": benchmarks, "harbours": benchmarks}, err)
	}))
	s.mux.HandleFunc("GET /api/v1/governance/migrations", s.guarded("GET", "/api/v1/governance/migrations", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var migs []json.RawMessage
		var balAudit []json.RawMessage
		err := s.Pools.WithPlatform(r.Context(), true, func(tx pgx.Tx) error {
			var innerErr error
			migs, innerErr = s.queryJSONArray(r.Context(), tx, `
				SELECT row_to_json(m) FROM (
					SELECT version, checksum, version AS filename, checksum AS checksum_sha256, applied_at::text AS applied_at
					FROM core.schema_migrations ORDER BY version ASC
				) m
			`)
			return innerErr
		})
		if err == nil {
			allowBalanceAudit := rbac.Role(claims.Role) != rbac.RoleSuperAdmin
			balCtx := r.Context()
			if !allowBalanceAudit && s.Grants != nil {
				if gid, gErr := s.Grants.CheckActiveGrant(r.Context(), claims.TenantID, claims.Sub, rbac.GrantDataRead); gErr == nil {
					allowBalanceAudit = true
					balCtx = common.WithGrantContext(r.Context(), common.GrantContext{
						GrantID: gid, ActorID: claims.Sub, ActorRole: claims.Role,
					})
				}
			}
			if allowBalanceAudit {
				_ = s.Pools.WithTenant(balCtx, claims.TenantID, true, func(tx pgx.Tx) error {
					var innerErr error
					balAudit, innerErr = s.queryJSONArray(balCtx, tx, `
						SELECT row_to_json(jb) FROM (
							SELECT j.journal_id, j.reference_type,
							       COUNT(e.entry_seq)::text AS entry_count,
							       COALESCE(SUM(CASE WHEN e.direction='D' THEN e.amount_paise ELSE 0 END), 0)::text AS sum_debit_paise,
							       COALESCE(SUM(CASE WHEN e.direction='C' THEN e.amount_paise ELSE 0 END), 0)::text AS sum_credit_paise,
							       (COALESCE(SUM(CASE WHEN e.direction='D' THEN e.amount_paise ELSE 0 END), 0) =
							        COALESCE(SUM(CASE WHEN e.direction='C' THEN e.amount_paise ELSE 0 END), 0)) AS is_balanced
							FROM ledger.journals j
							LEFT JOIN ledger.entries e ON e.journal_id = j.journal_id AND e.tenant_id = j.tenant_id
							WHERE j.tenant_id = $1
							GROUP BY j.journal_id, j.reference_type, j.created_at
							ORDER BY j.created_at DESC LIMIT 50
						) jb
					`, claims.TenantID)
					return innerErr
				})
			}
		}
		if migs == nil {
			migs = make([]json.RawMessage, 0)
		}
		if balAudit == nil {
			balAudit = make([]json.RawMessage, 0)
		}
		s.respond(w, r, http.StatusOK, map[string]any{"migrations": migs, "journalBalanceAudit": balAudit}, err)
	}))
	s.mux.HandleFunc("GET /api/v1/governance/trawl-ban", s.guarded("GET", "/api/v1/governance/trawl-ban", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var tz string = "Asia/Kolkata"
		var windows []json.RawMessage
		var activeWindow json.RawMessage
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
			_ = tx.QueryRow(r.Context(), `SELECT COALESCE(timezone, 'Asia/Kolkata') FROM core.tenants WHERE tenant_id = $1`, claims.TenantID).Scan(&tz)
			var qErr error
			windows, qErr = s.queryJSONArray(r.Context(), tx, `
				SELECT row_to_json(tb) FROM (
					SELECT window_id, tenant_id, season_label, starts_on, ends_on,
					       exempt_vessel_classes, advisory_note, is_active, updated_by_user_id, updated_at
					FROM harbour.trawl_ban_windows
					WHERE tenant_id = $1
					ORDER BY starts_on DESC LIMIT 25
				) tb
			`, claims.TenantID)
			return qErr
		})
		if windows == nil {
			windows = make([]json.RawMessage, 0)
		}
		tr := common.TenantRuntime{TenantID: claims.TenantID, Timezone: tz}
		today := tr.BusinessDate(s.Now().UTC())
		banActive := false
		for _, raw := range windows {
			var wObj struct {
				StartsOn string `json:"starts_on"`
				EndsOn   string `json:"ends_on"`
				IsActive bool   `json:"is_active"`
			}
			if json.Unmarshal(raw, &wObj) == nil && wObj.IsActive && wObj.StartsOn <= today && today <= wObj.EndsOn {
				banActive = true
				activeWindow = raw
				break
			}
		}
		var activeVal any = nil
		if len(activeWindow) > 0 {
			activeVal = activeWindow
		}
		s.respond(w, r, http.StatusOK, map[string]any{
			"tenantId":       claims.TenantID,
			"asOfDate":       today,
			"banActiveToday": banActive,
			"activeWindow":   activeVal,
			"windows":        windows,
		}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/governance/trawl-ban", s.guarded("POST", "/api/v1/governance/trawl-ban", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			SeasonLabel         string `json:"seasonLabel"`
			StartsOn            string `json:"startsOn"`
			EndsOn              string `json:"endsOn"`
			ExemptVesselClasses string `json:"exemptVesselClasses"`
			AdvisoryNote        string `json:"advisoryNote"`
			IsActive            *bool  `json:"isActive"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		if strings.TrimSpace(body.SeasonLabel) == "" || strings.TrimSpace(body.StartsOn) == "" || strings.TrimSpace(body.EndsOn) == "" {
			s.respond(w, r, http.StatusBadRequest, nil, common.ErrBadRequest("INVALID_INPUT", "seasonLabel, startsOn, and endsOn are required"))
			return
		}
		active := true
		if body.IsActive != nil {
			active = *body.IsActive
		}
		exempt := strings.TrimSpace(body.ExemptVesselClasses)
		if exempt == "" {
			exempt = "TRADITIONAL_NON_MOTORIZED,ARTISANAL_OUTBOARD"
		}
		note := strings.TrimSpace(body.AdvisoryNote)
		if note == "" {
			note = "Kerala Marine Fishing Regulation Act seasonal monsoon trawl ban"
		}
		winID := common.NewID("tbw")
		now := s.Now().UTC()
		nowISO := common.NowUTCISO(now)
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, false, func(tx pgx.Tx) error {
			if _, err := tx.Exec(r.Context(), `
				INSERT INTO harbour.trawl_ban_windows (
					window_id, tenant_id, season_label, starts_on, ends_on,
					exempt_vessel_classes, advisory_note, is_active, updated_by_user_id, updated_at
				) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
			`, winID, claims.TenantID, strings.TrimSpace(body.SeasonLabel), strings.TrimSpace(body.StartsOn), strings.TrimSpace(body.EndsOn),
				exempt, note, active, claims.Sub, nowISO); err != nil {
				return err
			}
			return common.WriteAudit(r.Context(), tx, claims.TenantID, claims.Sub, claims.Role, "TRAWL_BAN_WINDOW_SAVED", "TRAWL_BAN", winID, map[string]any{
				"seasonLabel": body.SeasonLabel, "startsOn": body.StartsOn, "endsOn": body.EndsOn,
			}, now)
		})
		s.respond(w, r, http.StatusCreated, map[string]any{
			"window_id":             winID,
			"tenant_id":             claims.TenantID,
			"season_label":          strings.TrimSpace(body.SeasonLabel),
			"starts_on":             strings.TrimSpace(body.StartsOn),
			"ends_on":               strings.TrimSpace(body.EndsOn),
			"exempt_vessel_classes": exempt,
			"advisory_note":         note,
			"is_active":             active,
			"updated_by_user_id":    claims.Sub,
			"updated_at":            nowISO,
		}, err)
	}))
	s.mux.HandleFunc("GET /api/v1/governance/audit-archive", s.guarded("GET", "/api/v1/governance/audit-archive", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		archive, err := s.buildSignedAuditArchive(r.Context(), *claims)
		s.respond(w, r, http.StatusOK, archive, err)
	}))
	s.mux.HandleFunc("GET /api/v1/ledger/audit-imports", s.guarded("GET", "/api/v1/ledger/audit-imports", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var imports []json.RawMessage
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
			var qErr error
			imports, qErr = s.queryJSONArray(r.Context(), tx, `
				SELECT row_to_json(a) FROM (
					SELECT audit_id AS "auditId", created_at::text AS "timestampIso",
					       action_code AS "actionCode", details_json AS "detailsJson"
					FROM core.audit_logs
					WHERE tenant_id = $1 AND action_code = 'PAYOUT_BULK_RECONCILE'
					ORDER BY created_at DESC LIMIT 25
				) a
			`, claims.TenantID)
			return qErr
		})
		if imports == nil {
			imports = make([]json.RawMessage, 0)
		}
		s.respond(w, r, http.StatusOK, map[string]any{"imports": imports}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/policies", s.guarded("POST", "/api/v1/policies", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		s.respond(w, r, http.StatusOK, map[string]any{"tenantId": claims.TenantID, "status": "ACTIVE"}, nil)
	}))
	s.mux.HandleFunc("POST /api/v1/floor-prices", s.guarded("POST", "/api/v1/floor-prices", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			SpeciesID            string `json:"speciesId"`
			FloorPricePaisePerKg int64  `json:"floorPricePaisePerKg"`
			FloorEnforcement     string `json:"floorEnforcement"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, false, func(tx pgx.Tx) error {
			if strings.TrimSpace(body.SpeciesID) != "" && body.FloorPricePaisePerKg > 0 {
				if _, err := tx.Exec(r.Context(), `UPDATE harbour.species SET floor_price_paise_per_kg = $1 WHERE species_id = $2 AND tenant_id = $3`, body.FloorPricePaisePerKg, body.SpeciesID, claims.TenantID); err != nil {
					return err
				}
			}
			enf := strings.TrimSpace(body.FloorEnforcement)
			if enf == "WARN" || enf == "BLOCK" || enf == "ADVISORY" {
				if _, err := tx.Exec(r.Context(), `UPDATE core.tenants SET floor_enforcement = $1 WHERE tenant_id = $2`, enf, claims.TenantID); err != nil {
					return err
				}
			}
			return nil
		})
		if err == nil {
			s.invalidateTenantCache(claims.TenantID)
		}
		s.respond(w, r, http.StatusOK, map[string]any{"updated": true}, err)
	}))
	s.mux.HandleFunc("GET /api/v1/trip-settlements", s.guarded("GET", "/api/v1/trip-settlements", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		if rbac.Role(claims.Role) == rbac.RoleFishermanBoatOwner && strings.TrimSpace(claims.EntityRefID) == "" {
			s.respond(w, r, http.StatusForbidden, nil, common.ErrForbidden("ENTITY_BINDING_MISSING", "Boat owner account is missing entity reference binding"))
			return
		}
		var items []json.RawMessage
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
			var qErr error
			if rbac.Role(claims.Role) == rbac.RoleFishermanBoatOwner {
				items, qErr = s.queryJSONArray(r.Context(), tx, `
					SELECT row_to_json(ts) FROM (
						SELECT trip_settlement_id, tenant_id, vessel_id, fisherman_id, trip_date,
						       net_proceeds_paise::text AS net_proceeds_paise,
						       diesel_paise::text AS diesel_paise, ice_paise::text AS ice_paise,
						       harbour_fees_paise::text AS harbour_fees_paise, provisions_paise::text AS provisions_paise,
						       total_expenses_paise::text AS total_expenses_paise,
						       boat_share_pct, crew_count,
						       boat_owner_net_paise::text AS boat_owner_net_paise,
						       crew_pool_paise::text AS crew_pool_paise,
						       per_crew_share_paise::text AS per_crew_share_paise,
						       crew_remainder_paise::text AS "crewRemainderPaise",
						       notes, recorded_by_user_id, created_at
						FROM harbour.trip_settlements
						WHERE tenant_id = $1 AND fisherman_id = $2
						ORDER BY created_at DESC LIMIT 50
					) ts
				`, claims.TenantID, claims.EntityRefID)
			} else {
				items, qErr = s.queryJSONArray(r.Context(), tx, `
					SELECT row_to_json(ts) FROM (
						SELECT trip_settlement_id, tenant_id, vessel_id, fisherman_id, trip_date,
						       net_proceeds_paise::text AS net_proceeds_paise,
						       diesel_paise::text AS diesel_paise, ice_paise::text AS ice_paise,
						       harbour_fees_paise::text AS harbour_fees_paise, provisions_paise::text AS provisions_paise,
						       total_expenses_paise::text AS total_expenses_paise,
						       boat_share_pct, crew_count,
						       boat_owner_net_paise::text AS boat_owner_net_paise,
						       crew_pool_paise::text AS crew_pool_paise,
						       per_crew_share_paise::text AS per_crew_share_paise,
						       crew_remainder_paise::text AS "crewRemainderPaise",
						       notes, recorded_by_user_id, created_at
						FROM harbour.trip_settlements WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 50
					) ts
				`, claims.TenantID)
			}
			return qErr
		})
		if items == nil {
			items = make([]json.RawMessage, 0)
		}
		s.respond(w, r, http.StatusOK, map[string]any{"settlements": items, "items": items}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/trip-settlements", s.guarded("POST", "/api/v1/trip-settlements", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			VesselID         string `json:"vesselId"`
			FishermanID      string `json:"fishermanId"`
			TripDate         string `json:"tripDate"`
			NetProceedsPaise int64  `json:"netProceedsPaise"`
			DieselPaise      int64  `json:"dieselPaise"`
			IcePaise         int64  `json:"icePaise"`
			HarbourFeesPaise int64  `json:"harbourFeesPaise"`
			ProvisionsPaise  int64  `json:"provisionsPaise"`
			BoatSharePct     int    `json:"boatSharePct"`
			CrewCount        int    `json:"crewCount"`
			Notes            string `json:"notes"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		idempKey, err := common.RequireIdempotencyKey(r.Header.Get("Idempotency-Key"))
		if err != nil {
			s.respond(w, r, http.StatusBadRequest, nil, err)
			return
		}
		if strings.TrimSpace(body.VesselID) == "" {
			s.respond(w, r, http.StatusBadRequest, nil, common.ErrBadRequest("INVALID_INPUT", "vesselId is required"))
			return
		}
		calc, err := tripsettlement.Compute(tripsettlement.Input{
			NetProceedsPaise: body.NetProceedsPaise,
			DieselPaise:      body.DieselPaise,
			IcePaise:         body.IcePaise,
			HarbourFeesPaise: body.HarbourFeesPaise,
			ProvisionsPaise:  body.ProvisionsPaise,
			BoatSharePct:     body.BoatSharePct,
			CrewCount:        body.CrewCount,
		})
		if err != nil {
			s.respond(w, r, http.StatusBadRequest, nil, common.ErrBadRequest("INVALID_TRIP_SETTLEMENT", err.Error()))
			return
		}
		now := s.Now().UTC()
		nowISO := common.NowUTCISO(now)
		tripDate := strings.TrimSpace(body.TripDate)
		if tripDate == "" {
			tripDate = now.Format("2006-01-02")
		}
		reqHash := common.SHA256Hex(fmt.Sprintf("%s|%s|%s|%d|%d|%d|%d|%d|%d|%d",
			body.VesselID, strings.TrimSpace(body.FishermanID), tripDate,
			body.NetProceedsPaise, body.DieselPaise, body.IcePaise, body.HarbourFeesPaise, body.ProvisionsPaise,
			body.BoatSharePct, body.CrewCount))
		var respPayload map[string]any
		replayed := false

		err = s.Pools.WithTenant(r.Context(), claims.TenantID, false, func(tx pgx.Tx) error {
			idOut, err := common.BeginIdempotent(r.Context(), tx, claims.TenantID, "trip_settlement", idempKey, reqHash, now)
			if err != nil {
				return err
			}
			if idOut.Replay {
				replayed = true
				return json.Unmarshal(idOut.ResponseBody, &respPayload)
			}
			fishermanID := strings.TrimSpace(body.FishermanID)
			if fishermanID == "" {
				if err := tx.QueryRow(r.Context(), `SELECT owner_fisherman_id FROM harbour.vessels WHERE tenant_id = $1 AND vessel_id = $2`, claims.TenantID, body.VesselID).Scan(&fishermanID); err != nil {
					return common.ErrNotFound("VESSEL_NOT_FOUND", "Vessel not found")
				}
			}
			tripID := common.NewID("trp")
			var notesPtr *string
			if strings.TrimSpace(body.Notes) != "" {
				n := strings.TrimSpace(body.Notes)
				notesPtr = &n
			}
			if _, err := tx.Exec(r.Context(), `
				INSERT INTO harbour.trip_settlements (
					trip_settlement_id, tenant_id, vessel_id, fisherman_id, trip_date,
					net_proceeds_paise, diesel_paise, ice_paise, harbour_fees_paise, provisions_paise,
					total_expenses_paise, boat_share_pct, crew_count, boat_owner_net_paise,
					crew_pool_paise, per_crew_share_paise, crew_remainder_paise, notes, recorded_by_user_id, created_at
				) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
			`, tripID, claims.TenantID, body.VesselID, fishermanID, tripDate,
				body.NetProceedsPaise, body.DieselPaise, body.IcePaise, body.HarbourFeesPaise, body.ProvisionsPaise,
				calc.TotalExpensesPaise, body.BoatSharePct, body.CrewCount, calc.BoatOwnerNetPaise,
				calc.CrewPoolPaise, calc.PerCrewSharePaise, calc.CrewRemainderPaise, notesPtr, claims.Sub, nowISO); err != nil {
				return err
			}
			if err := common.WriteAudit(r.Context(), tx, claims.TenantID, claims.Sub, claims.Role, "TRIP_SETTLEMENT_RECORDED", "TRIP_SETTLEMENT", tripID, map[string]any{
				"vesselId": body.VesselID, "crewCount": body.CrewCount, "perCrewSharePaise": calc.PerCrewSharePaise, "crewRemainderPaise": calc.CrewRemainderPaise,
			}, now); err != nil {
				return err
			}
			respPayload = map[string]any{
				"trip_settlement_id":   tripID,
				"tenant_id":            claims.TenantID,
				"vessel_id":            body.VesselID,
				"fisherman_id":         fishermanID,
				"trip_date":            tripDate,
				"net_proceeds_paise":   strconv.FormatInt(body.NetProceedsPaise, 10),
				"diesel_paise":         strconv.FormatInt(body.DieselPaise, 10),
				"ice_paise":            strconv.FormatInt(body.IcePaise, 10),
				"harbour_fees_paise":   strconv.FormatInt(body.HarbourFeesPaise, 10),
				"provisions_paise":     strconv.FormatInt(body.ProvisionsPaise, 10),
				"total_expenses_paise": strconv.FormatInt(calc.TotalExpensesPaise, 10),
				"boat_share_pct":       body.BoatSharePct,
				"crew_count":           body.CrewCount,
				"boat_owner_net_paise": strconv.FormatInt(calc.BoatOwnerNetPaise, 10),
				"crew_pool_paise":      strconv.FormatInt(calc.CrewPoolPaise, 10),
				"per_crew_share_paise": strconv.FormatInt(calc.PerCrewSharePaise, 10),
				"crewRemainderPaise":   strconv.FormatInt(calc.CrewRemainderPaise, 10),
				"notes":                strings.TrimSpace(body.Notes),
				"recorded_by_user_id":  claims.Sub,
				"created_at":           nowISO,
			}
			return common.CompleteIdempotent(r.Context(), tx, claims.TenantID, "trip_settlement", idempKey, http.StatusCreated, respPayload)
		})
		status := http.StatusCreated
		if err == nil && replayed {
			status = http.StatusOK
		}
		s.respond(w, r, status, respPayload, err)
	}))

	// --- Time-Boxed Tenant-Approved Operator Access Grants (No Break-Glass) ---
	s.registerAccessGrantRoutes()
}
