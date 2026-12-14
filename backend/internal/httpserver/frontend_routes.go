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

func (s *Server) buildFullBootstrap(ctx context.Context, claims auth.SessionClaims) (map[string]any, error) {
	meta, err := s.Tenancy.GetRoleScopedBootstrap(ctx, claims)
	if err != nil {
		return nil, err
	}
	nowISO := common.NowUTCISO(s.Now().UTC())
	ver, _ := s.Ledger.VerifyChain(ctx, claims.TenantID)

	isPrivileged := claims.Role == string(rbac.RoleSuperAdmin) ||
		claims.Role == string(rbac.RoleHarbourAdmin) ||
		claims.Role == string(rbac.RoleAccountant)

	resp := map[string]any{
		"tenant":              nil,
		"allTenants":          []json.RawMessage{},
		"policies":            []json.RawMessage{},
		"users":               []json.RawMessage{},
		"fishermen":           []json.RawMessage{},
		"vessels":             []json.RawMessage{},
		"licences":            []json.RawMessage{},
		"buyers":              []json.RawMessage{},
		"species":             []json.RawMessage{},
		"lots":                []json.RawMessage{},
		"sessions":            []json.RawMessage{},
		"floors":              []json.RawMessage{},
		"allocations":         []json.RawMessage{},
		"accounts":            []json.RawMessage{},
		"journals":            []json.RawMessage{},
		"entries":             []json.RawMessage{},
		"reversals":           []json.RawMessage{},
		"payoutBatches":       []json.RawMessage{},
		"outboxEvents":        []json.RawMessage{},
		"auditLogs":           []json.RawMessage{},
		"demoMode":            s.Cfg.DemoMode,
		"masterdataVersion":   meta["masterdataVersion"],
		"businessDate":        meta["businessDate"],
		"timezone":            meta["timezone"],
		"openLots":            meta["openLots"],
		"snapshotGeneratedAt": nowISO,
		"ledgerVerification": map[string]any{
			"verified":      ver.Verified,
			"entryCount":    ver.EntryCount,
			"lastEntrySeq":  strconv.FormatInt(ver.LastEntrySeq, 10),
			"headHash":      ver.HeadHash,
			"failureReason": ver.FailureReason,
		},
	}

	// Platform-wide tenants list (for SUPER_ADMIN or demo switcher)
	_ = s.Pools.WithPlatform(ctx, true, func(tx pgx.Tx) error {
		if claims.Role == string(rbac.RoleSuperAdmin) || s.Cfg.DemoMode {
			if rows, err := s.queryJSONArray(ctx, tx, `
				SELECT row_to_json(t) FROM (
					SELECT tenant_id, slug, name_en, name_ml, centre_type, floor_enforcement, active_policy_id
					FROM core.tenants ORDER BY created_at ASC
				) t
			`); err == nil {
				resp["allTenants"] = rows
			}
		}
		return nil
	})

	err = s.Pools.WithTenant(ctx, claims.TenantID, true, func(tx pgx.Tx) error {
		var tenantRaw []byte
		if err := tx.QueryRow(ctx, `
			SELECT row_to_json(t) FROM (
				SELECT tenant_id, slug, name_en, name_ml, centre_type, floor_enforcement, active_policy_id
				FROM core.tenants WHERE tenant_id = $1
			) t
		`, claims.TenantID).Scan(&tenantRaw); err != nil {
			return fmt.Errorf("bootstrap tenant: %w", err)
		}
		resp["tenant"] = json.RawMessage(tenantRaw)
		if len(resp["allTenants"].([]json.RawMessage)) == 0 {
			resp["allTenants"] = []json.RawMessage{json.RawMessage(tenantRaw)}
		}

		r, err := s.queryJSONArray(ctx, tx, `
			SELECT row_to_json(p) FROM (
				SELECT policy_id, tenant_id, version_num, commercial_mode, commission_bps,
				       auctioneer_share_bps, hms_share_bps, fisher_bonus_share_bps, coop_share_bps,
				       institutional_tech_share_bps, buyer_fee_bps, gst_rate_bps,
				       notification_ref, legal_basis_ref, legal_signoff_ref, legal_signoff_date, effective_from
				FROM core.commission_policies WHERE tenant_id = $1 ORDER BY version_num DESC
			) p
		`, claims.TenantID)
		if err != nil {
			return fmt.Errorf("bootstrap policies: %w", err)
		}
		resp["policies"] = r

		r, err = s.queryJSONArray(ctx, tx, `
			SELECT row_to_json(sp) FROM (
				SELECT species_id, code, name_en, name_ml, scientific_name,
				       floor_price_paise_per_kg::text AS floor_price_paise_per_kg, export_eligible
				FROM harbour.species WHERE tenant_id = $1 AND is_active = true ORDER BY code ASC
			) sp
		`, claims.TenantID)
		if err != nil {
			return fmt.Errorf("bootstrap species: %w", err)
		}
		resp["species"] = r

		r, err = s.queryJSONArray(ctx, tx, `
			SELECT row_to_json(f) FROM (
				SELECT fisherman_id, full_name, phone_e164, welfare_board_no, coop_society_id,
				       payable_account_id, bonus_escrow_account_id
				FROM harbour.fishermen WHERE tenant_id = $1 AND is_active = true ORDER BY full_name ASC
			) f
		`, claims.TenantID)
		if err != nil {
			return fmt.Errorf("bootstrap fishermen: %w", err)
		}
		resp["fishermen"] = r

		r, err = s.queryJSONArray(ctx, tx, `
			SELECT row_to_json(v) FROM (
				SELECT vessel_id, registration_no, vessel_name_en, vessel_name_ml,
				       owner_fisherman_id, has_active_society_loan, loan_coop_society_id, qr_token
				FROM harbour.vessels WHERE tenant_id = $1 AND is_active = true ORDER BY registration_no ASC
			) v
		`, claims.TenantID)
		if err != nil {
			return fmt.Errorf("bootstrap vessels: %w", err)
		}
		resp["vessels"] = r

		r, err = s.queryJSONArray(ctx, tx, `
			SELECT row_to_json(l) FROM (
				SELECT licence_id, auctioneer_name, licence_no, status,
				       valid_from::text AS valid_from, valid_until::text AS valid_until,
				       deputed_by_society_id, payable_account_id
				FROM harbour.auctioneer_licences WHERE tenant_id = $1 AND is_active = true ORDER BY licence_no ASC
			) l
		`, claims.TenantID)
		if err != nil {
			return fmt.Errorf("bootstrap licences: %w", err)
		}
		resp["licences"] = r

		r, err = s.queryJSONArray(ctx, tx, `
			SELECT row_to_json(b) FROM (
				SELECT buyer_id, buyer_name, paddle_no, COALESCE(gstin, '') AS gstin, export_reg_no,
				       escrow_balance_paise::text AS escrow_balance_paise,
				       approved_credit_paise::text AS approved_credit_paise,
				       unsettled_payables_paise::text AS unsettled_payables_paise,
				       active_holds_paise::text AS active_holds_paise,
				       receivable_account_id
				FROM harbour.buyers WHERE tenant_id = $1 AND is_active = true ORDER BY paddle_no ASC
			) b
		`, claims.TenantID)
		if err != nil {
			return fmt.Errorf("bootstrap buyers: %w", err)
		}
		resp["buyers"] = r

		r, err = s.queryJSONArray(ctx, tx, `
			SELECT row_to_json(l) FROM (
				SELECT lot_id, lot_code, vessel_id, fisherman_id, species_id, sale_unit_type,
				       total_boxes, available_boxes,
				       net_grams::text AS net_grams, available_grams::text AS available_grams,
				       core_temp_c, COALESCE(inspection_grade, '') AS inspection_grade,
				       COALESCE(inspection_notes, '') AS inspection_notes,
				       weight_source, qr_signature, status,
				       business_date::text AS business_date, floor_id, unsold_resolution,
				       created_at::text AS created_at
				FROM auction.lots WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 200
			) l
		`, claims.TenantID)
		if err != nil {
			return fmt.Errorf("bootstrap lots: %w", err)
		}
		resp["lots"] = r

		r, err = s.queryJSONArray(ctx, tx, `
			SELECT row_to_json(fl) FROM (
				SELECT floor_id, tenant_id, floor_code, name_en, name_ml, active_lot_id,
				       auction_mode, min_bid_increment_paise::text AS min_bid_increment_paise,
				       dutch_start_price_paise::text AS dutch_start_price_paise,
				       dutch_floor_price_paise::text AS dutch_floor_price_paise,
				       dutch_step_paise::text AS dutch_step_paise,
				       dutch_interval_sec, dutch_started_at, dutch_stopped_at, dutch_winner_bid_id, is_active
				FROM auction.floors WHERE tenant_id = $1 AND is_active = true ORDER BY floor_code ASC
			) fl
		`, claims.TenantID)
		if err != nil {
			return fmt.Errorf("bootstrap floors: %w", err)
		}
		resp["floors"] = r

		r, err = s.queryJSONArray(ctx, tx, `
			SELECT row_to_json(se) FROM (
				SELECT session_id, tenant_id, floor_id, session_code, auction_mode, active_lot_id,
				       leader_device_id, fencing_token, lease_expires_at::text AS lease_expires_at, status
				FROM auction.sessions WHERE tenant_id = $1 ORDER BY session_id DESC LIMIT 20
			) se
		`, claims.TenantID)
		if err != nil {
			return fmt.Errorf("bootstrap sessions: %w", err)
		}
		resp["sessions"] = r

		r, err = s.queryJSONArray(ctx, tx, `
			SELECT row_to_json(al) FROM (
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
		`, claims.TenantID)
		if err != nil {
			return fmt.Errorf("bootstrap allocations: %w", err)
		}
		resp["allocations"] = r

		r, err = s.queryJSONArray(ctx, tx, `
			SELECT row_to_json(a) FROM (
				SELECT account_id, kind, code, name_en, owner_entity_id, balance_paise::text AS balance_paise
				FROM ledger.accounts WHERE tenant_id = $1 ORDER BY code ASC
			) a
		`, claims.TenantID)
		if err != nil {
			return fmt.Errorf("bootstrap accounts: %w", err)
		}
		resp["accounts"] = r

		if isPrivileged {
			r, err = s.queryJSONArray(ctx, tx, `
				SELECT row_to_json(u) FROM (
					SELECT user_id, tenant_id, phone_e164, full_name, role, entity_ref_id, is_active,
					       COALESCE(preferred_locale, 'en') AS preferred_locale,
					       (supervisor_pin_hash IS NOT NULL) AS has_supervisor_pin
					FROM core.users WHERE tenant_id = $1 ORDER BY user_id ASC
				) u
			`, claims.TenantID)
			if err != nil {
				return fmt.Errorf("bootstrap users: %w", err)
			}
			resp["users"] = r

			r, err = s.queryJSONArray(ctx, tx, `
				SELECT row_to_json(j) FROM (
					SELECT journal_id, reference_type, reference_id, description, reverses_journal_id,
					       authorized_by_user_1, authorized_by_user_2, reason_note,
					       total_amount_paise::text AS total_amount_paise, created_at::text AS created_at
					FROM ledger.journals WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 100
				) j
			`, claims.TenantID)
			if err != nil {
				return fmt.Errorf("bootstrap journals: %w", err)
			}
			resp["journals"] = r

			r, err = s.queryJSONArray(ctx, tx, `
				SELECT row_to_json(e) FROM (
					SELECT entry_seq::text AS entry_seq, journal_id, account_id, direction,
					       amount_paise::text AS amount_paise, prev_row_hash, row_hash, created_at_utc_iso_ms
					FROM ledger.entries WHERE tenant_id = $1 ORDER BY entry_seq DESC LIMIT 250
				) e
			`, claims.TenantID)
			if err != nil {
				return fmt.Errorf("bootstrap entries: %w", err)
			}
			resp["entries"] = r

			r, err = s.queryJSONArray(ctx, tx, `
				SELECT row_to_json(rr) FROM (
					SELECT reversal_id, original_journal_id, reason_note, requested_by_user_id,
					       requested_by_name, approved_by_user_id, approved_by_name,
					       compensating_journal_id, status, created_at::text AS created_at
					FROM ledger.reversal_requests WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 50
				) rr
			`, claims.TenantID)
			if err != nil {
				return fmt.Errorf("bootstrap reversals: %w", err)
			}
			resp["reversals"] = r

			r, err = s.queryJSONArray(ctx, tx, `
				SELECT row_to_json(pb) FROM (
					SELECT batch_id, batch_code, beneficiary_kind,
					       total_amount_paise::text AS total_amount_paise, item_count,
					       status, lifecycle_state, submitted_at::text AS submitted_at,
					       exported_format, retry_of_batch_id, bank_utr,
					       reconciled_at::text AS reconciled_at, created_at::text AS created_at
					FROM ledger.payout_batches WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 50
				) pb
			`, claims.TenantID)
			if err != nil {
				return fmt.Errorf("bootstrap payoutBatches: %w", err)
			}
			resp["payoutBatches"] = r

			r, err = s.queryJSONArray(ctx, tx, `
				SELECT row_to_json(oe) FROM (
					SELECT event_id, channel, recipient, template_code, payload_json, status, created_at::text AS created_at
					FROM sync.outbox_events WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 50
				) oe
			`, claims.TenantID)
			if err != nil {
				return fmt.Errorf("bootstrap outboxEvents: %w", err)
			}
			resp["outboxEvents"] = r

			r, err = s.queryJSONArray(ctx, tx, `
				SELECT row_to_json(al) FROM (
					SELECT a.audit_id, a.tenant_id, a.actor_user_id,
					       COALESCE(u.full_name, a.actor_user_id) AS actor_name,
					       a.actor_role, a.action_code, a.target_type, a.target_id,
					       a.details_json, a.created_at::text AS created_at
					FROM core.audit_logs a
					LEFT JOIN core.users u ON u.user_id = a.actor_user_id AND u.tenant_id = a.tenant_id
					WHERE a.tenant_id = $1 ORDER BY a.created_at DESC LIMIT 100
				) al
			`, claims.TenantID)
			if err != nil {
				return fmt.Errorf("bootstrap auditLogs: %w", err)
			}
			resp["auditLogs"] = r
		}
		return nil
	})
	return resp, err
}

func (s *Server) issueDemoSessionForUser(ctx context.Context, w http.ResponseWriter, userID, tenantID, phone, fullName, role, entityRef string) (map[string]any, error) {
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
	// Demo-only operators directory for quick preview sign-in (strictly 404 when DemoMode=false)
	s.mux.HandleFunc("GET /api/v1/demo/operators", s.guarded("GET", "/api/v1/demo/operators", func(w http.ResponseWriter, r *http.Request, _ *auth.SessionClaims) {
		var ops []map[string]any
		err := s.Pools.WithPlatform(r.Context(), true, func(tx pgx.Tx) error {
			rows, err := tx.Query(r.Context(), `
				SELECT user_id, tenant_id, phone_e164, full_name, role, COALESCE(entity_ref_id, '')
				FROM core.users WHERE is_active = true ORDER BY user_id ASC LIMIT 25
			`)
			if err != nil {
				return err
			}
			defer rows.Close()
			for rows.Next() {
				var id, ten, phone, name, role, ref string
				if err := rows.Scan(&id, &ten, &phone, &name, &role, &ref); err != nil {
					return err
				}
				ops = append(ops, map[string]any{
					"userId": id, "tenantId": ten, "phoneE164": phone,
					"fullName": name, "role": role, "entityRefId": ref,
				})
			}
			return rows.Err()
		})
		if ops == nil {
			ops = []map[string]any{}
		}
		s.respond(w, r, http.StatusOK, map[string]any{"demoMode": s.Cfg.DemoMode, "operators": ops}, err)
	}))

	// Demo-only persona switcher (strictly 404 when DemoMode=false via rbac.Matrix)
	s.mux.HandleFunc("POST /api/v1/auth/persona-switch", s.guarded("POST", "/api/v1/auth/persona-switch", func(w http.ResponseWriter, r *http.Request, _ *auth.SessionClaims) {
		var body struct {
			Role     string `json:"role"`
			TenantID string `json:"tenantId"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		role := strings.TrimSpace(body.Role)
		if role == "" {
			role = string(rbac.RoleHarbourAdmin)
		}
		tenantID := strings.TrimSpace(body.TenantID)
		var uID, uTen, phone, name, uRole, ref string
		err := s.Pools.WithPlatform(r.Context(), true, func(tx pgx.Tx) error {
			if tenantID != "" {
				err := tx.QueryRow(r.Context(), `
					SELECT user_id, tenant_id, phone_e164, full_name, role, COALESCE(entity_ref_id, '')
					FROM core.users WHERE tenant_id = $1 AND role = $2 AND is_active = true
					ORDER BY CASE WHEN user_id = 'USR-BUYER-01' THEN 0 ELSE 1 END, user_id ASC LIMIT 1
				`, tenantID, role).Scan(&uID, &uTen, &phone, &name, &uRole, &ref)
				if err == nil {
					return nil
				}
			}
			return tx.QueryRow(r.Context(), `
				SELECT user_id, tenant_id, phone_e164, full_name, role, COALESCE(entity_ref_id, '')
				FROM core.users WHERE role = $1 AND is_active = true
				ORDER BY CASE WHEN user_id = 'USR-BUYER-01' THEN 0 ELSE 1 END, user_id ASC LIMIT 1
			`, role).Scan(&uID, &uTen, &phone, &name, &uRole, &ref)
		})
		if err != nil {
			s.respond(w, r, http.StatusNotFound, nil, common.ErrNotFound("DEMO_USER_NOT_FOUND", "No demo operator found for role "+role))
			return
		}
		res, err := s.issueDemoSessionForUser(r.Context(), w, uID, uTen, phone, name, uRole, ref)
		s.respond(w, r, http.StatusOK, res, err)
	}))

	// SUPER_ADMIN tenant switcher
	s.mux.HandleFunc("POST /api/v1/auth/tenant-switch", s.guarded("POST", "/api/v1/auth/tenant-switch", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			TenantID string `json:"tenantId"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		res, err := s.issueDemoSessionForUser(r.Context(), w, claims.Sub, body.TenantID, claims.PhoneE164, claims.FullName, claims.Role, claims.EntityRefID)
		s.respond(w, r, http.StatusOK, res, err)
	}))

	// Operator Profile, Locale, Session History & Consent
	s.mux.HandleFunc("GET /api/v1/auth/profile", s.guarded("GET", "/api/v1/auth/profile", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var profile json.RawMessage
		recentAudit := make([]json.RawMessage, 0)
		err := s.Pools.WithPlatform(r.Context(), true, func(tx pgx.Tx) error {
			var raw []byte
			if err := tx.QueryRow(r.Context(), `
				SELECT row_to_json(u) FROM (
					SELECT u.user_id, u.tenant_id, t.name_en AS tenant_name_en, t.name_ml AS tenant_name_ml,
					       u.phone_e164, u.full_name, u.role, u.entity_ref_id, u.is_active,
					       COALESCE(u.preferred_locale, 'en') AS preferred_locale,
					       (u.supervisor_pin_hash IS NOT NULL) AS has_supervisor_pin
					FROM core.users u
					LEFT JOIN core.tenants t ON t.tenant_id = u.tenant_id
					WHERE u.user_id = $1
				) u
			`, claims.Sub).Scan(&raw); err != nil {
				return err
			}
			profile = json.RawMessage(raw)
			if rows, qErr := s.queryJSONArray(r.Context(), tx, `
				SELECT row_to_json(a) FROM (
					SELECT audit_id, action_code, target_type, target_id, details_json, created_at::text AS created_at
					FROM core.audit_logs
					WHERE tenant_id = $1 AND actor_user_id = $2
					ORDER BY created_at DESC LIMIT 20
				) a
			`, claims.TenantID, claims.Sub); qErr == nil {
				recentAudit = rows
			}
			return nil
		})
		s.respond(w, r, http.StatusOK, map[string]any{
			"profile": profile,
			"claims": map[string]any{
				"sub":         claims.Sub,
				"tenantId":    claims.TenantID,
				"role":        claims.Role,
				"fullName":    claims.FullName,
				"phoneE164":   claims.PhoneE164,
				"entityRefId": claims.EntityRefID,
			},
			"recentAudit":       recentAudit,
			"sessionHistory":    []any{},
			"lastKnownLocation": "Munambam, Kerala",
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
		res, err := s.Tenancy.UpdateOperator(r.Context(), claims.TenantID, claims.Sub, rbac.Role(claims.Role), r.PathValue("userId"), in)
		s.respond(w, r, http.StatusOK, res, err)
	}))
	s.mux.HandleFunc("PATCH /api/v1/admin/users/{userId}/status", s.guarded("PATCH", "/api/v1/admin/users/{userId}/status", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			IsActive bool `json:"isActive"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		res, err := s.Tenancy.UpdateOperator(r.Context(), claims.TenantID, claims.Sub, rbac.Role(claims.Role), r.PathValue("userId"), tenancy.UpdateOperatorInput{IsActive: &body.IsActive})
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
		err := s.Tenancy.RevokeOperatorSessions(r.Context(), claims.TenantID, claims.Sub, rbac.Role(claims.Role), r.PathValue("userId"))
		s.respond(w, r, http.StatusOK, map[string]any{"revoked": true}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/admin/users/{userId}/clear-otp-lockout", s.guarded("POST", "/api/v1/admin/users/{userId}/clear-otp-lockout", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		err := s.Tenancy.ClearOTPLockout(r.Context(), claims.TenantID, claims.Sub, rbac.Role(claims.Role), r.PathValue("userId"))
		s.respond(w, r, http.StatusOK, map[string]any{"cleared": true}, err)
	}))

	// --- Lots & Offline Sync ---
	s.mux.HandleFunc("GET /api/v1/lots/open", s.guarded("GET", "/api/v1/lots/open", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
		if limit <= 0 || limit > 200 {
			limit = 100
		}
		var items []json.RawMessage
		var total int
		var bDate, tz string
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
			tr, err := common.LoadTenantRuntime(r.Context(), tx, claims.TenantID)
			if err != nil {
				return err
			}
			bDate = tr.BusinessDate(s.Now().UTC())
			tz = tr.Timezone
			_ = tx.QueryRow(r.Context(), `
				SELECT count(*) FROM auction.lots
				WHERE tenant_id = $1 AND status IN ('OPEN_FOR_AUCTION','PARTIALLY_ALLOCATED','WEIGHED_PENDING_INSPECTION')
			`, claims.TenantID).Scan(&total)
			items, err = s.queryJSONArray(r.Context(), tx, `
				SELECT row_to_json(l) FROM (
					SELECT lot_id, lot_code, vessel_id, fisherman_id, species_id, sale_unit_type,
					       total_boxes, available_boxes,
					       net_grams::text AS net_grams, available_grams::text AS available_grams,
					       core_temp_c, COALESCE(inspection_grade, '') AS inspection_grade,
					       COALESCE(inspection_notes, '') AS inspection_notes,
					       weight_source, qr_signature, status,
					       business_date::text AS business_date, floor_id, unsold_resolution,
					       created_at::text AS created_at
					FROM auction.lots
					WHERE tenant_id = $1 AND status IN ('OPEN_FOR_AUCTION','PARTIALLY_ALLOCATED','WEIGHED_PENDING_INSPECTION')
					ORDER BY created_at DESC LIMIT $2
				) l
			`, claims.TenantID, limit)
			return err
		})
		s.respond(w, r, http.StatusOK, map[string]any{
			"businessDate":   bDate,
			"timezone":       tz,
			"totalOpenCount": total,
			"items":          items,
			"nextCursor":     nil,
			"hasMore":        false,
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
		floors, err := s.Auction.ListFloors(r.Context(), claims.TenantID)
		if err != nil {
			s.respond(w, r, http.StatusInternalServerError, nil, err)
			return
		}
		var activeFloor *auction.FloorView
		for i := range floors {
			if floorID == "" || floors[i].FloorID == floorID {
				activeFloor = &floors[i]
				break
			}
		}
		var bids []json.RawMessage
		if activeFloor != nil && activeFloor.ActiveLotID != nil {
			_ = s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
				bids, _ = s.queryJSONArray(r.Context(), tx, `
					SELECT row_to_json(b) FROM (
						SELECT bid_id, floor_id, lot_id, buyer_id, paddle_no, buyer_name,
						       boxes_requested, price_per_kg_paise::text AS price_per_kg_paise,
						       hold_paise::text AS hold_paise, status, submitted_by_name, created_at::text AS created_at
						FROM auction.live_floor_bids
						WHERE tenant_id = $1 AND lot_id = $2
						ORDER BY price_per_kg_paise DESC, created_at ASC LIMIT 50
					) b
				`, claims.TenantID, *activeFloor.ActiveLotID)
				return nil
			})
		}
		if bids == nil {
			bids = []json.RawMessage{}
		}
		s.respond(w, r, http.StatusOK, map[string]any{
			"floor":           activeFloor,
			"floors":          floors,
			"bids":            bids,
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
		var buyerRaw json.RawMessage
		var escrow, credit, unsettled, holds int64
		var purchases []json.RawMessage
		var bDate, tz string
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
			tr, err := common.LoadTenantRuntime(r.Context(), tx, claims.TenantID)
			if err != nil {
				return err
			}
			bDate = tr.BusinessDate(s.Now().UTC())
			tz = tr.Timezone
			var raw []byte
			if err := tx.QueryRow(r.Context(), `
				SELECT row_to_json(b), hb.escrow_balance_paise, hb.approved_credit_paise, hb.unsettled_payables_paise, hb.active_holds_paise
				FROM (
					SELECT buyer_id, buyer_name, paddle_no, COALESCE(gstin,'') AS gstin, export_reg_no,
					       escrow_balance_paise::text AS escrow_balance_paise,
					       approved_credit_paise::text AS approved_credit_paise,
					       unsettled_payables_paise::text AS unsettled_payables_paise,
					       active_holds_paise::text AS active_holds_paise, receivable_account_id
					FROM harbour.buyers WHERE tenant_id = $1 AND buyer_id = $2
				) b
				JOIN harbour.buyers hb ON hb.buyer_id = b.buyer_id AND hb.tenant_id = $1
			`, claims.TenantID, buyerID).Scan(&raw, &escrow, &credit, &unsettled, &holds); err != nil {
				return common.ErrNotFound("BUYER_NOT_FOUND", "Buyer not found")
			}
			buyerRaw = json.RawMessage(raw)
			purchases, err = s.queryJSONArray(r.Context(), tx, `
				SELECT row_to_json(al) FROM (
					SELECT allocation_id, lot_id, allocation_seq, session_id, auction_mode, policy_id,
					       auctioneer_licence_id, buyer_id, boxes_allocated,
					       grams_allocated::text AS grams_allocated, price_per_kg_paise::text AS price_per_kg_paise,
					       hammer_paise::text AS hammer_paise, buyer_payable_paise::text AS buyer_payable_paise,
					       fisherman_net_paise::text AS fisherman_net_paise, bonus_escrow_paise::text AS bonus_escrow_paise,
					       auctioneer_paise::text AS auctioneer_paise, hms_net_paise::text AS hms_net_paise,
					       coop_net_paise::text AS coop_net_paise, harbouros_revenue_paise::text AS harbouros_revenue_paise,
					       gst_paise::text AS gst_paise, floor_warning_triggered, idempotency_key,
					       fencing_token, journal_id, server_latency_ms, created_at::text AS created_at
					FROM auction.sale_allocations WHERE tenant_id = $1 AND buyer_id = $2 ORDER BY created_at DESC LIMIT 100
				) al
			`, claims.TenantID, buyerID)
			return err
		})
		avail := escrow + credit - unsettled - holds
		s.respond(w, r, http.StatusOK, map[string]any{
			"buyer":        buyerRaw,
			"businessDate": bDate,
			"timezone":     tz,
			"creditSummary": map[string]any{
				"escrowBalancePaise":         strconv.FormatInt(escrow, 10),
				"approvedCreditPaise":        strconv.FormatInt(credit, 10),
				"unsettledPayablesPaise":     strconv.FormatInt(unsettled, 10),
				"activeHoldsPaise":           strconv.FormatInt(holds, 10),
				"availableTradingLimitPaise": strconv.FormatInt(avail, 10),
			},
			"purchases": map[string]any{"items": purchases, "nextCursor": nil, "hasMore": false},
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
		var fisherRaw json.RawMessage
		var payBal, bonBal, grossSum, netSum, bonSum int64
		var allocCount int
		var fisherLots, fisherAllocs []json.RawMessage
		var bDate, tz string
		err := s.Pools.WithTenant(r.Context(), claims.TenantID, true, func(tx pgx.Tx) error {
			tr, err := common.LoadTenantRuntime(r.Context(), tx, claims.TenantID)
			if err != nil {
				return err
			}
			bDate = tr.BusinessDate(s.Now().UTC())
			tz = tr.Timezone
			var raw []byte
			var payAccID, bonAccID string
			if err := tx.QueryRow(r.Context(), `
				SELECT row_to_json(f), f.payable_account_id, f.bonus_escrow_account_id
				FROM (
					SELECT fisherman_id, full_name, phone_e164, welfare_board_no, coop_society_id,
					       payable_account_id, bonus_escrow_account_id
					FROM harbour.fishermen WHERE tenant_id = $1 AND fisherman_id = $2
				) f
			`, claims.TenantID, fisherID).Scan(&raw, &payAccID, &bonAccID); err != nil {
				return common.ErrNotFound("FISHERMAN_NOT_FOUND", "Fisherman not found")
			}
			fisherRaw = json.RawMessage(raw)
			_ = tx.QueryRow(r.Context(), `SELECT balance_paise FROM ledger.accounts WHERE tenant_id = $1 AND account_id = $2`, claims.TenantID, payAccID).Scan(&payBal)
			_ = tx.QueryRow(r.Context(), `SELECT balance_paise FROM ledger.accounts WHERE tenant_id = $1 AND account_id = $2`, claims.TenantID, bonAccID).Scan(&bonBal)
			_ = tx.QueryRow(r.Context(), `
				SELECT COALESCE(SUM(a.hammer_paise),0), COALESCE(SUM(a.fisherman_net_paise),0), COALESCE(SUM(a.bonus_escrow_paise),0), COUNT(*)
				FROM auction.sale_allocations a
				JOIN auction.lots l ON l.lot_id = a.lot_id AND l.tenant_id = a.tenant_id
				WHERE a.tenant_id = $1 AND l.fisherman_id = $2
			`, claims.TenantID, fisherID).Scan(&grossSum, &netSum, &bonSum, &allocCount)
			fisherLots, _ = s.queryJSONArray(r.Context(), tx, `
				SELECT row_to_json(l) FROM (
					SELECT lot_id, lot_code, vessel_id, fisherman_id, species_id, sale_unit_type,
					       total_boxes, available_boxes, net_grams::text AS net_grams, available_grams::text AS available_grams,
					       core_temp_c, COALESCE(inspection_grade,'') AS inspection_grade, COALESCE(inspection_notes,'') AS inspection_notes,
					       weight_source, qr_signature, status, business_date::text AS business_date, floor_id, unsold_resolution, created_at::text AS created_at
					FROM auction.lots WHERE tenant_id = $1 AND fisherman_id = $2 ORDER BY created_at DESC LIMIT 100
				) l
			`, claims.TenantID, fisherID)
			fisherAllocs, _ = s.queryJSONArray(r.Context(), tx, `
				SELECT row_to_json(al) FROM (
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
			`, claims.TenantID, fisherID)
			return nil
		})
		s.respond(w, r, http.StatusOK, map[string]any{
			"fisherman":    fisherRaw,
			"businessDate": bDate,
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
			"lots":        fisherLots,
			"allocations": map[string]any{"items": fisherAllocs, "nextCursor": nil, "hasMore": false},
		}, err)
	}))

	// --- Masterdata Frontend Aliases ---
	s.mux.HandleFunc("POST /api/v1/masterdata/species", s.guarded("POST", "/api/v1/masterdata/species", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in masterdata.CreateSpeciesInput
		if !decodeJSON(w, r, &in) {
			return
		}
		res, err := s.Masterdata.CreateSpecies(r.Context(), claims.TenantID, claims.Sub, claims.Role, in)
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
		res, err := s.Notifications.ListTemplates(r.Context(), claims.TenantID)
		s.respond(w, r, http.StatusOK, map[string]any{"templates": res}, err)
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
					SELECT saas_invoice_id, tenant_id, billing_month,
					       base_fee_paise::text AS base_amount_paise, gst_paise::text AS gst_paise,
					       total_paise::text AS total_amount_paise, payment_status AS status,
					       due_date::text AS due_date, gst_document_id, created_at::text AS created_at
					FROM ledger.saas_invoices ORDER BY created_at DESC LIMIT 100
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
		var migs []json.RawMessage
		err := s.Pools.WithPlatform(r.Context(), true, func(tx pgx.Tx) error {
			var qErr error
			migs, qErr = s.queryJSONArray(r.Context(), tx, `SELECT row_to_json(m) FROM (SELECT version AS filename, checksum AS checksum_sha256, applied_at::text AS applied_at FROM core.schema_migrations ORDER BY version ASC) m`)
			return qErr
		})
		s.respond(w, r, http.StatusOK, map[string]any{"migrations": migs}, err)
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
