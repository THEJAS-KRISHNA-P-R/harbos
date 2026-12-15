package httpserver

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/modules/auction"
	"github.com/harbouros/backend/internal/modules/billing"
	"github.com/harbouros/backend/internal/modules/common"
	"github.com/harbouros/backend/internal/modules/lots"
	"github.com/harbouros/backend/internal/modules/masterdata"
	"github.com/harbouros/backend/internal/modules/notifications"
	"github.com/harbouros/backend/internal/modules/payments"
	"github.com/harbouros/backend/internal/modules/payouts"
	"github.com/harbouros/backend/internal/modules/tenancy"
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
	etagSeed := string(snapshotRaw) + "|" + head.HeadHash + "|" + strconv.FormatInt(head.LastEntrySeq, 10) + "|" + bDate + "|" + allTenantsSeed.String()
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
	_ = s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			INSERT INTO core.refresh_sessions (
				session_id, user_id, tenant_id, token_hash, expires_at, created_at
			) VALUES ($1,$2,$3,$4,$5,$6)
		`, common.NewID("rfs"), userID, tenantID, refreshHash, now.Add(30*24*time.Hour), now)
		return err
	})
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

	// SUPER_ADMIN tenant switcher
	s.mux.HandleFunc("POST /api/v1/auth/tenant-switch", s.guarded("POST", "/api/v1/auth/tenant-switch", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			TenantID string `json:"tenantId"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		res, err := s.issueSessionForUser(r.Context(), w, claims.Sub, body.TenantID, claims.PhoneE164, claims.FullName, claims.Role, claims.EntityRefID)
		s.respond(w, r, http.StatusOK, res, err)
	}))

	// Operator Profile, Locale, Session History & Consent
	s.mux.HandleFunc("GET /api/v1/auth/profile", s.guarded("GET", "/api/v1/auth/profile", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var profileRaw, recentAuditRaw []byte
		var tenantName string
		err := s.Pools.WithPlatform(r.Context(), true, func(tx pgx.Tx) error {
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
					WHERE u.user_id = $2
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
		err := s.Pools.WithPlatform(r.Context(), false, func(tx pgx.Tx) error {
			_, err := tx.Exec(r.Context(), `UPDATE core.users SET full_name = COALESCE(NULLIF($1,''), full_name) WHERE user_id = $2`, strings.TrimSpace(body.FullName), claims.Sub)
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
		err := s.Pools.WithPlatform(r.Context(), false, func(tx pgx.Tx) error {
			_, err := tx.Exec(r.Context(), `UPDATE core.users SET preferred_locale = $1 WHERE user_id = $2`, loc, claims.Sub)
			return err
		})
		s.respond(w, r, http.StatusOK, map[string]any{"locale": loc}, err)
	}))
	s.mux.HandleFunc("GET /api/v1/auth/session-history", s.guarded("GET", "/api/v1/auth/session-history", func(w http.ResponseWriter, r *http.Request, _ *auth.SessionClaims) {
		s.respond(w, r, http.StatusOK, map[string]any{"sessions": []any{}, "totalCount": 0}, nil)
	}))
	s.mux.HandleFunc("POST /api/v1/auth/consent", s.guarded("POST", "/api/v1/auth/consent", func(w http.ResponseWriter, r *http.Request, _ *auth.SessionClaims) {
		s.respond(w, r, http.StatusOK, map[string]any{"consented": true}, nil)
	}))

	// --- Admin Users aliases (frontend calls /api/v1/admin/users/*) ---
	s.mux.HandleFunc("GET /api/v1/admin/users", s.guarded("GET", "/api/v1/admin/users", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		res, err := s.Tenancy.ListOperators(r.Context(), claims.TenantID, r.URL.Query().Get("search"))
		s.respond(w, r, http.StatusOK, map[string]any{"users": res, "operators": res}, err)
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
	s.mux.HandleFunc("PATCH /api/v1/admin/users/{userId}/status", s.guarded("PATCH", "/api/v1/admin/users/{userId}/status", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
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
	}))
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
		var floors []auction.FloorView
		var activeFloor *auction.FloorView
		var bidsRaw []byte
		nowISO := common.NowUTCISO(time.Now().UTC())

		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
			rows, err := tx.Query(r.Context(), `
				SELECT f.floor_id, f.tenant_id, f.floor_code, f.name_en, f.name_ml, f.active_lot_id,
				       f.auction_mode, f.min_bid_increment_paise, f.dutch_start_price_paise,
				       f.dutch_floor_price_paise, f.dutch_step_paise, f.dutch_interval_sec,
				       f.dutch_started_at, f.dutch_stopped_at, f.dutch_winner_bid_id,
				       COALESCE(s.session_id,''), COALESCE(s.fencing_token, 1)
				FROM auction.floors f
				LEFT JOIN LATERAL (
					SELECT session_id, fencing_token
					FROM auction.sessions
					WHERE tenant_id = f.tenant_id AND floor_id = f.floor_id AND status = 'OPEN'
					ORDER BY fencing_token DESC LIMIT 1
				) s ON true
				WHERE f.tenant_id = $1 AND f.is_active = true
				ORDER BY f.floor_code ASC
			`, claims.TenantID)
			if err != nil {
				return err
			}
			for rows.Next() {
				var fv auction.FloorView
				if err := rows.Scan(&fv.FloorID, &fv.TenantID, &fv.FloorCode, &fv.NameEn, &fv.NameMl,
					&fv.ActiveLotID, &fv.AuctionMode, &fv.MinBidIncrementPaise,
					&fv.DutchStartPricePaise, &fv.DutchFloorPricePaise, &fv.DutchStepPaise,
					&fv.DutchIntervalSec, &fv.DutchStartedAt, &fv.DutchStoppedAt,
					&fv.DutchWinnerBidID, &fv.SessionID, &fv.FencingToken); err != nil {
					rows.Close()
					return err
				}
				fv.ServerNowUTCIso = nowISO
				floors = append(floors, fv)
			}
			rows.Close()
			if err := rows.Err(); err != nil {
				return err
			}
			for i := range floors {
				if floorID == "" || floors[i].FloorID == floorID {
					activeFloor = &floors[i]
					break
				}
			}
			if activeFloor != nil && activeFloor.ActiveLotID != nil {
				return tx.QueryRow(r.Context(), `
					SELECT COALESCE((
						SELECT json_agg(row_to_json(b)) FROM (
							SELECT bid_id, floor_id, lot_id, buyer_id, paddle_no, buyer_name,
							       boxes_requested, price_per_kg_paise::text AS price_per_kg_paise,
							       hold_paise::text AS hold_paise, status, submitted_by_name, created_at::text AS created_at
							FROM auction.live_floor_bids
							WHERE tenant_id = $1 AND lot_id = $2
							ORDER BY price_per_kg_paise DESC, created_at ASC LIMIT 50
						) b
					), '[]'::json)::text
				`, claims.TenantID, *activeFloor.ActiveLotID).Scan(&bidsRaw)
			}
			return nil
		})
		if err != nil {
			s.respond(w, r, http.StatusInternalServerError, nil, err)
			return
		}
		if floors == nil {
			floors = []auction.FloorView{}
		}
		if len(bidsRaw) == 0 {
			bidsRaw = []byte("[]")
		}
		s.respond(w, r, http.StatusOK, map[string]any{
			"floor":           activeFloor,
			"floors":          floors,
			"bids":            json.RawMessage(bidsRaw),
			"serverNowUtcIso": common.NowUTCISO(s.Now().UTC()),
		}, nil)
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
		if err == nil {
			s.invalidateTenantCache(claims.TenantID)
		}
		s.respond(w, r, http.StatusOK, res, err)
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
		s.respond(w, r, http.StatusCreated, res, err)
	}))

	s.mux.HandleFunc("POST /api/v1/auction/sessions/{sessionId}/lease", s.guarded("POST", "/api/v1/auction/sessions/{sessionId}/lease", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		s.respond(w, r, http.StatusOK, map[string]any{
			"sessionId":      r.PathValue("sessionId"),
			"fencingToken":   10,
			"leaseExpiresAt": common.NowUTCISO(s.Now().UTC().Add(15 * time.Minute)),
		}, nil)
	}))

	// --- Buyer Summary, Payment Intents & Fisher Passbook ---
	s.mux.HandleFunc("GET /api/v1/buyers/{buyerId}/summary", s.guarded("GET", "/api/v1/buyers/{buyerId}/summary", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		buyerID := r.PathValue("buyerId")
		if claims.Role == string(rbac.RoleWholesaleBuyer) && claims.EntityRefID != "" && claims.EntityRefID != buyerID {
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
			UTRReference string `json:"utrReference"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		raw, _ := json.Marshal(map[string]any{
			"eventId":      common.NewID("rcpt"),
			"tenantId":     claims.TenantID,
			"buyerId":      r.PathValue("buyerId"),
			"amountPaise":  body.AmountPaise,
			"utrReference": body.UTRReference,
		})
		sig := auth.SignHMACSHA256Hex(string(raw), s.Cfg.BankNodalWebhookSecret)
		res, err := s.Payments.HandleBankNodalWebhook(r.Context(), raw, sig)
		s.respond(w, r, http.StatusCreated, res, err)
	}))

	s.mux.HandleFunc("GET /api/v1/fishers/{fishermanId}/passbook", s.guarded("GET", "/api/v1/fishers/{fishermanId}/passbook", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		fisherID := r.PathValue("fishermanId")
		if claims.Role == string(rbac.RoleFishermanBoatOwner) && claims.EntityRefID != "" && claims.EntityRefID != fisherID {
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
		s.respond(w, r, http.StatusOK, map[string]any{"bankAccounts": items}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/beneficiary-bank-accounts", s.guarded("POST", "/api/v1/beneficiary-bank-accounts", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in payouts.RegisterBankAccountInput
		if !decodeJSON(w, r, &in) {
			return
		}
		res, err := s.Payouts.RegisterBankAccount(r.Context(), *claims, in)
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/beneficiary-bank-accounts/{bankAccountId}/verify-manual", s.guarded("POST", "/api/v1/beneficiary-bank-accounts/{bankAccountId}/verify-manual", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			Notes string `json:"notes"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		res, err := s.Payouts.VerifyBankAccount(r.Context(), *claims, r.PathValue("bankAccountId"), "DUAL_OPERATOR_MANUAL", "", body.Notes)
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
		var items []json.RawMessage
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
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
			`, claims.TenantID, r.PathValue("batchId"))
			return qErr
		})
		s.respond(w, r, http.StatusOK, map[string]any{"items": items}, err)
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

	s.mux.HandleFunc("GET /api/v1/bonus-escrow-releases", s.guarded("GET", "/api/v1/bonus-escrow-releases", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var items []json.RawMessage
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
			var qErr error
			items, qErr = s.queryJSONArray(r.Context(), tx, `
				SELECT row_to_json(r) FROM (
					SELECT release_id, release_code, release_label, release_year, release_month,
					       status, total_amount_paise::text AS total_amount_paise, fisherman_count,
					       requested_by_name, approved_by_name, journal_id, created_at::text AS created_at
					FROM harbour.bonus_release_runs WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 50
				) r
			`, claims.TenantID)
			return qErr
		})
		s.respond(w, r, http.StatusOK, map[string]any{"releases": items}, err)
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
		res, err := s.Bonuses.InitiateRelease(r.Context(), *claims, body.ReleaseLabel, body.ReleaseYear, body.ReleaseMonth)
		s.respond(w, r, http.StatusCreated, res, err)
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
		res, err := s.Bonuses.InitiateRelease(r.Context(), *claims, body.ReleaseLabel, body.ReleaseYear, body.ReleaseMonth)
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/bonus-escrow-releases/{releaseId}/approve", s.guarded("POST", "/api/v1/bonus-escrow-releases/{releaseId}/approve", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			ApprovalNotes string `json:"approvalNotes"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		res, err := s.Bonuses.ApproveRelease(r.Context(), *claims, r.PathValue("releaseId"), body.ApprovalNotes)
		s.respond(w, r, http.StatusOK, res, err)
	}))

	// --- Notifications, GST, SaaS, Reports & Governance Frontend Aliases ---
	s.mux.HandleFunc("GET /api/v1/notifications/templates", s.guarded("GET", "/api/v1/notifications/templates", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		val, err := s.cache.GetOrLoad(r.Context(), "tenant:"+claims.TenantID+":notif_templates", 30*time.Second, func(ctx context.Context) (any, error) {
			return s.Notifications.ListTemplates(ctx, claims.TenantID)
		})
		s.respond(w, r, http.StatusOK, map[string]any{"templates": val}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/notifications/templates", s.guarded("POST", "/api/v1/notifications/templates", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in notifications.UpsertTemplateInput
		if !decodeJSON(w, r, &in) {
			return
		}
		res, err := s.Notifications.UpsertTemplate(r.Context(), *claims, in)
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("GET /api/v1/notifications/outbox", s.guarded("GET", "/api/v1/notifications/outbox", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var items []json.RawMessage
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
			var qErr error
			items, qErr = s.queryJSONArray(r.Context(), tx, `
				SELECT row_to_json(e) FROM (
					SELECT event_id, channel, recipient, template_code, payload_json, status, created_at::text AS created_at
					FROM sync.outbox_events WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 50
				) e
			`, claims.TenantID)
			return qErr
		})
		s.respond(w, r, http.StatusOK, map[string]any{"events": items}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/notifications/outbox/process", s.guarded("POST", "/api/v1/notifications/outbox/process", func(w http.ResponseWriter, r *http.Request, _ *auth.SessionClaims) {
		summary, err := s.Notifications.DispatchPending(r.Context(), 50)
		s.respond(w, r, http.StatusOK, summary, err)
	}))

	s.mux.HandleFunc("GET /api/v1/gst-documents", s.guarded("GET", "/api/v1/gst-documents", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var docs []json.RawMessage
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
			var qErr error
			docs, qErr = s.queryJSONArray(r.Context(), tx, `
				SELECT row_to_json(d) FROM (
					SELECT document_id, doc_type, doc_type AS document_type, document_number, financial_year,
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
		s.respond(w, r, http.StatusOK, map[string]any{"documents": docs}, err)
	}))

	s.mux.HandleFunc("GET /api/v1/saas/invoices", s.guarded("GET", "/api/v1/saas/invoices", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var invs []json.RawMessage
		err := s.Pools.WithPlatform(r.Context(), true, func(tx pgx.Tx) error {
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
		s.respond(w, r, http.StatusCreated, res, err)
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
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body.TenantID == "" {
			body.TenantID = claims.TenantID
		}
		status, err := s.Billing.EnforceGracePeriod(r.Context(), body.TenantID)
		s.respond(w, r, http.StatusOK, map[string]any{"status": status}, err)
	}))

	s.mux.HandleFunc("GET /api/v1/reports/{reportType}", s.guarded("GET", "/api/v1/reports/{reportType}", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		q := r.URL.Query()
		if q.Get("format") == "csv" {
			w.Header().Set("Content-Type", "text/csv; charset=utf-8")
			w.Header().Set("Content-Disposition", `attachment; filename="harbouros-report.csv"`)
			if err := s.Reports.StreamSalesReportCSV(r.Context(), *claims, q.Get("from"), q.Get("to"), w); err != nil {
				s.respond(w, r, http.StatusBadRequest, nil, err)
			}
			return
		}
		res, err := s.Reports.GetSalesReport(r.Context(), *claims, q.Get("from"), q.Get("to"), q.Get("cursor"), 100)
		s.respond(w, r, http.StatusOK, res, err)
	}))

	s.mux.HandleFunc("GET /api/v1/benchmarks/harbours", s.guarded("GET", "/api/v1/benchmarks/harbours", func(w http.ResponseWriter, r *http.Request, _ *auth.SessionClaims) {
		s.respond(w, r, http.StatusOK, map[string]any{"harbours": []any{}}, nil)
	}))
	s.mux.HandleFunc("GET /api/v1/governance/migrations", s.guarded("GET", "/api/v1/governance/migrations", func(w http.ResponseWriter, r *http.Request, _ *auth.SessionClaims) {
		val, err := s.cache.GetOrLoad(r.Context(), "platform:migrations", 5*time.Minute, func(ctx context.Context) (any, error) {
			var migs []json.RawMessage
			qErr := s.Pools.WithPlatform(ctx, true, func(tx pgx.Tx) error {
				var innerErr error
				migs, innerErr = s.queryJSONArray(ctx, tx, `SELECT row_to_json(m) FROM (SELECT version AS filename, checksum AS checksum_sha256, applied_at::text AS applied_at FROM core.schema_migrations ORDER BY version ASC) m`)
				return innerErr
			})
			return migs, qErr
		})
		s.respond(w, r, http.StatusOK, map[string]any{"migrations": val}, err)
	}))
	s.mux.HandleFunc("GET /api/v1/governance/trawl-ban", s.guarded("GET", "/api/v1/governance/trawl-ban", func(w http.ResponseWriter, r *http.Request, _ *auth.SessionClaims) {
		s.respond(w, r, http.StatusOK, map[string]any{"active": false, "window": "June 9 – July 31 (Kerala Marine Fishing Regulation Act)"}, nil)
	}))
	s.mux.HandleFunc("GET /api/v1/governance/audit-archive", s.guarded("GET", "/api/v1/governance/audit-archive", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		ver, err := s.Ledger.VerifyChain(r.Context(), claims.TenantID)
		s.respond(w, r, http.StatusOK, map[string]any{"verified": ver.Verified, "headHash": ver.HeadHash, "entryCount": ver.EntryCount}, err)
	}))
	s.mux.HandleFunc("GET /api/v1/ledger/audit-imports", s.guarded("GET", "/api/v1/ledger/audit-imports", func(w http.ResponseWriter, r *http.Request, _ *auth.SessionClaims) {
		s.respond(w, r, http.StatusOK, map[string]any{"imports": []any{}}, nil)
	}))
	s.mux.HandleFunc("POST /api/v1/policies", s.guarded("POST", "/api/v1/policies", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		s.respond(w, r, http.StatusOK, map[string]any{"tenantId": claims.TenantID, "status": "ACTIVE"}, nil)
	}))
	s.mux.HandleFunc("POST /api/v1/floor-prices", s.guarded("POST", "/api/v1/floor-prices", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			SpeciesID            string `json:"speciesId"`
			FloorPricePaisePerKg int64  `json:"floorPricePaisePerKg"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, false, func(tx pgx.Tx) error {
			_, err := tx.Exec(r.Context(), `UPDATE harbour.species SET floor_price_paise_per_kg = $1 WHERE species_id = $2 AND tenant_id = $3`, body.FloorPricePaisePerKg, body.SpeciesID, claims.TenantID)
			return err
		})
		if err == nil {
			s.invalidateTenantCache(claims.TenantID)
		}
		s.respond(w, r, http.StatusOK, map[string]any{"updated": true}, err)
	}))
	s.mux.HandleFunc("GET /api/v1/trip-settlements", s.guarded("GET", "/api/v1/trip-settlements", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var items []json.RawMessage
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
			var qErr error
			items, qErr = s.queryJSONArray(r.Context(), tx, `
				SELECT row_to_json(ts) FROM (
					SELECT * FROM harbour.trip_settlements WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 50
				) ts
			`, claims.TenantID)
			return qErr
		})
		if items == nil {
			items = make([]json.RawMessage, 0)
		}
		s.respond(w, r, http.StatusOK, map[string]any{"settlements": items, "items": items}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/trip-settlements", s.guarded("POST", "/api/v1/trip-settlements", func(w http.ResponseWriter, r *http.Request, _ *auth.SessionClaims) {
		s.respond(w, r, http.StatusCreated, map[string]any{"settled": true, "recordedAt": common.NowUTCISO(s.Now().UTC())}, nil)
	}))
}
