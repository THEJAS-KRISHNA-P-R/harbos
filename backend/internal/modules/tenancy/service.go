package tenancy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/db"
	"github.com/harbouros/backend/internal/domain/businessday"
	"github.com/harbouros/backend/internal/domain/gst"
	"github.com/harbouros/backend/internal/domain/ledgerhash"
	"github.com/harbouros/backend/internal/modules/common"
	"github.com/harbouros/backend/internal/rbac"
)

var shortCodeRe = regexp.MustCompile(`^[A-Z0-9]{2,6}$`)

type Service struct {
	Pools *db.Pools
	Now   func() time.Time
}

func NewService(pools *db.Pools) *Service {
	return &Service{Pools: pools, Now: time.Now}
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

type BootstrapAdminInput struct {
	PhoneE164       string
	FullName        string
	SupervisorPIN   string
	ForceAdditional bool
}

type BootstrapAdminResult struct {
	UserID   string `json:"userId"`
	TenantID string `json:"tenantId"`
	Phone    string `json:"phoneE164"`
	FullName string `json:"fullName"`
	Role     string `json:"role"`
	Created  bool   `json:"created"`
}

// BootstrapSuperAdmin idempotently provisions platform-root and the first SUPER_ADMIN.
// Refuses to add a second SUPER_ADMIN unless ForceAdditional is explicitly true.
func (s *Service) BootstrapSuperAdmin(ctx context.Context, in BootstrapAdminInput) (BootstrapAdminResult, error) {
	phone := strings.TrimSpace(in.PhoneE164)
	name := strings.TrimSpace(in.FullName)
	if len(phone) < 8 || len(name) < 2 {
		return BootstrapAdminResult{}, common.ErrBadRequest("INVALID_INPUT", "phoneE164 and fullName are required")
	}
	var pinHash *string
	if strings.TrimSpace(in.SupervisorPIN) != "" {
		h, err := auth.HashSupervisorPIN(in.SupervisorPIN)
		if err != nil {
			return BootstrapAdminResult{}, common.ErrBadRequest("INVALID_PIN", err.Error())
		}
		pinHash = &h
	}
	now := s.now().UTC()
	var res BootstrapAdminResult

	err := s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		// Check if this phone is already a SUPER_ADMIN (idempotent re-run).
		var existingID, existingTenant, existingName string
		err := tx.QueryRow(ctx, `
			SELECT user_id, tenant_id, full_name FROM core.users
			WHERE phone_e164 = $1 AND role = 'SUPER_ADMIN'
			LIMIT 1
		`, phone).Scan(&existingID, &existingTenant, &existingName)
		if err == nil {
			res = BootstrapAdminResult{
				UserID: existingID, TenantID: existingTenant, Phone: phone,
				FullName: existingName, Role: string(rbac.RoleSuperAdmin), Created: false,
			}
			return nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}

		// Guard against creating an unexpected second SUPER_ADMIN.
		var superCount int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM core.users WHERE role = 'SUPER_ADMIN' AND is_active = true`).Scan(&superCount); err != nil {
			return err
		}
		if superCount > 0 && !in.ForceAdditional {
			return common.ErrConflict("SUPER_ADMIN_EXISTS", "A SUPER_ADMIN already exists; pass --force-additional to add another")
		}

		// Ensure platform-root tenant exists.
		const rootTenantID = "platform-root"
		var exists bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM core.tenants WHERE tenant_id = $1)`, rootTenantID).Scan(&exists); err != nil {
			return err
		}
		if !exists {
			if err := provisionTenantGraphInTx(ctx, tx, CreateTenantInput{
				TenantID:        rootTenantID,
				Slug:            "platform-root",
				ShortCode:       "ROOT",
				NameEn:          "HarbourOS Platform Root",
				NameMl:          "ഹാർബർഒഎസ് പ്ലാറ്റ്‌ഫോം",
				CentreType:      "KERALA_HARBOUR",
				Timezone:        businessday.DefaultTimezone,
				StateCode:       "32",
				FloorEnforcement: "BLOCK",
			}, now); err != nil {
				return err
			}
		}

		userID := common.NewID("usr")
		if _, err := tx.Exec(ctx, `
			INSERT INTO core.users (
				user_id, tenant_id, phone_e164, full_name, role, pin_code,
				is_active, supervisor_pin_hash, preferred_locale
			) VALUES ($1, $2, $3, $4, 'SUPER_ADMIN', '0000', true, $5, 'en')
		`, userID, rootTenantID, phone, name, pinHash); err != nil {
			return err
		}

		if err := common.WriteAudit(ctx, tx, rootTenantID, userID, string(rbac.RoleSuperAdmin), "SUPER_ADMIN_BOOTSTRAPPED", "USER", userID, map[string]any{
			"phoneE164":       phone,
			"forceAdditional": in.ForceAdditional,
		}, now); err != nil {
			return err
		}

		res = BootstrapAdminResult{
			UserID: userID, TenantID: rootTenantID, Phone: phone,
			FullName: name, Role: string(rbac.RoleSuperAdmin), Created: true,
		}
		return nil
	})
	return res, err
}

type CreateTenantInput struct {
	TenantID          string `json:"tenantId,omitempty"`
	Slug              string `json:"slug"`
	ShortCode         string `json:"shortCode"`
	NameEn            string `json:"nameEn"`
	NameMl            string `json:"nameMl"`
	CentreType        string `json:"centreType"`
	FloorEnforcement  string `json:"floorEnforcement"`
	Timezone          string `json:"timezone"`
	UnsoldLotPolicy   string `json:"unsoldLotPolicy"`
	BonusReleaseMonth int    `json:"bonusReleaseMonth"`
	GSTIN             string `json:"gstin"`
	StateCode         string `json:"stateCode"`
	LegalName         string `json:"legalName"`
	RegisteredAddress string `json:"registeredAddress"`
	MonthlyFeePaise   int64  `json:"monthlyFeePaise"`
}

type TenantView struct {
	TenantID           string  `json:"tenantId"`
	Slug               string  `json:"slug"`
	ShortCode          string  `json:"shortCode"`
	NameEn             string  `json:"nameEn"`
	NameMl             string  `json:"nameMl"`
	CentreType         string  `json:"centreType"`
	FloorEnforcement   string  `json:"floorEnforcement"`
	Timezone           string  `json:"timezone"`
	UnsoldLotPolicy    string  `json:"unsoldLotPolicy"`
	BonusReleaseMonth  int     `json:"bonusReleaseMonth"`
	Status             string  `json:"status"`
	StateCode          string  `json:"stateCode"`
	GSTIN              string  `json:"gstin,omitempty"`
	ActivePolicyID     string  `json:"activePolicyId"`
	DefaultFloorID     string  `json:"defaultFloorId,omitempty"`
	SuspensionReason   *string `json:"suspensionReason,omitempty"`
	ActiveUsersCount   int     `json:"activeUsersCount"`
	TotalLotsCount     int     `json:"totalLotsCount"`
	SaasPlanCode       *string `json:"saasPlanCode,omitempty"`
	SaasBillingStatus  *string `json:"saasBillingStatus,omitempty"`
	SaasMonthlyFeeText *string `json:"saasMonthlyFeePaise,omitempty"`
}

func provisionTenantGraphInTx(ctx context.Context, tx pgx.Tx, in CreateTenantInput, now time.Time) error {
	tenantID := strings.TrimSpace(in.TenantID)
	if tenantID == "" {
		tenantID = common.NewID("ten")
	}
	shortCode := strings.ToUpper(strings.TrimSpace(in.ShortCode))
	if !shortCodeRe.MatchString(shortCode) {
		return common.ErrBadRequest("INVALID_SHORT_CODE", "shortCode must be 2-6 uppercase alphanumeric chars")
	}
	slug := strings.ToLower(strings.TrimSpace(in.Slug))
	if slug == "" {
		slug = strings.ToLower(shortCode)
	}
	centreType := strings.TrimSpace(in.CentreType)
	if centreType == "" {
		centreType = "KERALA_HARBOUR"
	}
	floorEnf := strings.TrimSpace(in.FloorEnforcement)
	if floorEnf == "" {
		floorEnf = "BLOCK"
	}
	tz := strings.TrimSpace(in.Timezone)
	if tz == "" {
		tz = businessday.DefaultTimezone
	}
	if _, err := businessday.LoadLocation(tz); err != nil {
		return common.ErrBadRequest("INVALID_TIMEZONE", "Invalid IANA timezone")
	}
	unsoldPol := strings.TrimSpace(in.UnsoldLotPolicy)
	if unsoldPol == "" {
		unsoldPol = "CARRY_OVER"
	}
	bonusMonth := in.BonusReleaseMonth
	if bonusMonth == 0 {
		bonusMonth = 8
	}
	stateCode := strings.TrimSpace(in.StateCode)
	if stateCode == "" {
		stateCode = "32"
	}
	var gstinPtr *string
	if strings.TrimSpace(in.GSTIN) != "" {
		if err := gst.ValidateGSTIN(in.GSTIN); err != nil {
			return common.ErrBadRequest("INVALID_GSTIN", err.Error())
		}
		g := strings.ToUpper(strings.TrimSpace(in.GSTIN))
		gstinPtr = &g
	}
	nameMl := strings.TrimSpace(in.NameMl)
	if nameMl == "" {
		nameMl = in.NameEn
	}
	legalName := strings.TrimSpace(in.LegalName)
	if legalName == "" {
		legalName = in.NameEn
	}

	policyID := common.NewID("pol")
	hmsAcc := common.NewID("acc-hms")
	coopAcc := common.NewID("acc-coop")
	revAcc := common.NewID("acc-rev")
	gstAcc := common.NewID("acc-gst")

	if _, err := tx.Exec(ctx, `
		INSERT INTO core.tenants (
			tenant_id, slug, name_en, name_ml, centre_type, floor_enforcement,
			active_policy_id, hms_account_id, coop_pool_account_id,
			harbouros_revenue_account_id, gst_payable_account_id,
			short_code, timezone, unsold_lot_policy, bonus_release_month,
			status, gstin, state_code, legal_name, registered_address
		) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'ACTIVE',$16,$17,$18,$19)
	`, tenantID, slug, in.NameEn, nameMl, centreType, floorEnf,
		policyID, hmsAcc, coopAcc, revAcc, gstAcc,
		shortCode, tz, unsoldPol, bonusMonth,
		gstinPtr, stateCode, legalName, in.RegisteredAddress); err != nil {
		return err
	}

	// Provision statutory accounts in a single multi-row INSERT
	bankAcc := common.NewID("acc-bank")
	if _, err := tx.Exec(ctx, `
		INSERT INTO ledger.accounts (account_id, tenant_id, kind, code, name_en, owner_entity_id, balance_paise)
		VALUES
			($1, $6, 'HMS_FUND', 'HMS-MAIN', 'Harbour Management Society Fund', $6, 0),
			($2, $6, 'COOP_SOCIETY_FUND', 'COOP-POOL', 'Fishermen Co-op Society Pool', $6, 0),
			($3, $6, 'HARBOUROS_REVENUE', 'PLATFORM-REV', 'Platform Service Revenue', $6, 0),
			($4, $6, 'GST_PAYABLE', 'GST-PAYABLE', 'Output GST Payable', $6, 0),
			($5, $6, 'BANK_CLEARING', 'BANK-CLEARING', 'Nodal Bank Clearing Account', $6, 0)
	`, hmsAcc, coopAcc, revAcc, gstAcc, bankAcc, tenantID); err != nil {
		return err
	}

	// Genesis hash chain head
	if _, err := tx.Exec(ctx, `
		INSERT INTO ledger.heads (tenant_id, last_entry_seq, last_row_hash)
		VALUES ($1, 0, $2)
	`, tenantID, ledgerhash.GenesisPrevHash); err != nil {
		return err
	}

	// Default Act 16 §17(4) Mode A (FIXED_SAAS_ONLY) policy
	loc, _ := businessday.LoadLocation(tz)
	today := businessday.For(now, loc)
	if _, err := tx.Exec(ctx, `
		INSERT INTO core.commission_policies (
			policy_id, tenant_id, version_num, commercial_mode, commission_bps,
			auctioneer_share_bps, hms_share_bps, fisher_bonus_share_bps, coop_share_bps,
			institutional_tech_share_bps, buyer_fee_bps, gst_rate_bps,
			notification_ref, legal_basis_ref, effective_from
		) VALUES ($1,$2,1,'FIXED_SAAS_ONLY',500,6000,2000,1500,500,0,0,1800,'Act 16 of 2021 §17(4)','Kerala Fish Auctioning Act 2021',$3)
	`, policyID, tenantID, today); err != nil {
		return err
	}

	// Default Floor A + Open Session + Live Floor State
	floorID := common.NewID("flr")
	nowISO := common.NowUTCISO(now)
	if _, err := tx.Exec(ctx, `
		INSERT INTO auction.floors (
			floor_id, tenant_id, floor_code, name_en, name_ml, auction_mode,
			min_bid_increment_paise, dutch_interval_sec, is_active, created_at, updated_at
		) VALUES ($1,$2,'FLOOR-A','Main Auction Floor A','പ്രധാന ലേലത്തറ എ','HYBRID_REMOTE',1000,5,true,$3,$3)
	`, floorID, tenantID, nowISO); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO auction.live_floor_state (
			tenant_id, auction_mode, dutch_interval_sec, updated_at
		) VALUES ($1, 'HYBRID_REMOTE', 5, $2)
	`, tenantID, nowISO); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO auction.sessions (
			session_id, tenant_id, session_code, auction_mode, leader_device_id,
			fencing_token, lease_expires_at, dutch_start_price_paise, dutch_floor_price_paise, status, floor_id
		) VALUES ($1,$2,$3,'HYBRID_REMOTE','system',1,$4,50000,20000,'OPEN',$5)
	`, common.NewID("sess"), tenantID, "SESS-"+shortCode+"-01", common.NowUTCISO(now.Add(12*time.Hour)), floorID); err != nil {
		return err
	}

	// Mode A SaaS Subscription
	monthlyFee := in.MonthlyFeePaise
	if monthlyFee <= 0 {
		monthlyFee = 2500000 // ₹25,000/month default Mode A
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO core.saas_subscriptions (
			subscription_id, tenant_id, plan_code, plan_name, commercial_mode,
			monthly_fee_paise, grace_period_days, status, created_at, updated_at
		) VALUES ($1,$2,'MODE_A_STANDARD','HarbourOS Mode A Fixed Monthly Plan','FIXED_SAAS_ONLY',$3,15,'ACTIVE',$4,$4)
	`, common.NewID("sub"), tenantID, monthlyFee, nowISO); err != nil {
		return err
	}
	return nil
}

func (s *Service) CreateTenant(ctx context.Context, actorUserID string, in CreateTenantInput) (TenantView, error) {
	if strings.TrimSpace(in.NameEn) == "" || strings.TrimSpace(in.ShortCode) == "" {
		return TenantView{}, common.ErrBadRequest("INVALID_INPUT", "nameEn and shortCode are required")
	}
	if in.TenantID == "" {
		in.TenantID = common.NewID("ten")
	}
	now := s.now().UTC()
	var view TenantView

	err := s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		if err := provisionTenantGraphInTx(ctx, tx, in, now); err != nil {
			return err
		}
		if err := common.WriteAudit(ctx, tx, in.TenantID, actorUserID, string(rbac.RoleSuperAdmin), "TENANT_CREATED", "TENANT", in.TenantID, map[string]any{
			"shortCode": strings.ToUpper(in.ShortCode),
			"timezone":  in.Timezone,
		}, now); err != nil {
			return err
		}
		return loadTenantViewInTx(ctx, tx, in.TenantID, &view)
	})
	return view, err
}

func loadTenantViewInTx(ctx context.Context, tx pgx.Tx, tenantID string, out *TenantView) error {
	var gstin, defFloor *string
	err := tx.QueryRow(ctx, `
		SELECT t.tenant_id, t.slug, t.short_code, t.name_en, t.name_ml, t.centre_type, t.floor_enforcement,
		       t.timezone, t.unsold_lot_policy, t.bonus_release_month, t.status, t.state_code, t.gstin,
		       t.active_policy_id, t.suspension_reason, fl.floor_id,
		       (SELECT count(*) FROM core.users u WHERE u.tenant_id = t.tenant_id AND u.is_active = true),
		       (SELECT count(*) FROM auction.lots l WHERE l.tenant_id = t.tenant_id),
		       sub.plan_code, sub.status, sub.monthly_fee_paise::text
		FROM core.tenants t
		LEFT JOIN LATERAL (
			SELECT floor_id FROM auction.floors WHERE tenant_id = t.tenant_id ORDER BY floor_code ASC LIMIT 1
		) fl ON true
		LEFT JOIN LATERAL (
			SELECT plan_code, status, monthly_fee_paise
			FROM core.saas_subscriptions WHERE tenant_id = t.tenant_id ORDER BY created_at DESC LIMIT 1
		) sub ON true
		WHERE t.tenant_id = $1
	`, tenantID).Scan(
		&out.TenantID, &out.Slug, &out.ShortCode, &out.NameEn, &out.NameMl, &out.CentreType,
		&out.FloorEnforcement, &out.Timezone, &out.UnsoldLotPolicy, &out.BonusReleaseMonth,
		&out.Status, &out.StateCode, &gstin, &out.ActivePolicyID, &out.SuspensionReason, &defFloor,
		&out.ActiveUsersCount, &out.TotalLotsCount, &out.SaasPlanCode, &out.SaasBillingStatus, &out.SaasMonthlyFeeText,
	)
	if err != nil {
		return err
	}
	if gstin != nil {
		out.GSTIN = *gstin
	}
	if defFloor != nil {
		out.DefaultFloorID = *defFloor
	}
	return nil
}

func (s *Service) ListTenants(ctx context.Context) ([]TenantView, error) {
	var list []TenantView
	err := s.Pools.WithPlatform(ctx, true, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			SELECT t.tenant_id, t.slug, t.short_code, t.name_en, t.name_ml, t.centre_type, t.floor_enforcement,
			       t.timezone, t.unsold_lot_policy, t.bonus_release_month, t.status, t.state_code, t.gstin,
			       t.active_policy_id, t.suspension_reason,
			       COALESCE(u_agg.cnt, 0),
			       COALESCE(l_agg.cnt, 0),
			       sub.plan_code, sub.status, sub.monthly_fee_paise::text
			FROM core.tenants t
			LEFT JOIN (SELECT tenant_id, count(*) AS cnt FROM core.users WHERE is_active = true GROUP BY tenant_id) u_agg
			  ON u_agg.tenant_id = t.tenant_id
			LEFT JOIN (SELECT tenant_id, count(*) AS cnt FROM auction.lots GROUP BY tenant_id) l_agg
			  ON l_agg.tenant_id = t.tenant_id
			LEFT JOIN LATERAL (
				SELECT plan_code, status, monthly_fee_paise
				FROM core.saas_subscriptions WHERE tenant_id = t.tenant_id ORDER BY created_at DESC LIMIT 1
			) sub ON true
			ORDER BY t.created_at DESC
		`)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var v TenantView
			var gstin *string
			if err := rows.Scan(
				&v.TenantID, &v.Slug, &v.ShortCode, &v.NameEn, &v.NameMl, &v.CentreType,
				&v.FloorEnforcement, &v.Timezone, &v.UnsoldLotPolicy, &v.BonusReleaseMonth,
				&v.Status, &v.StateCode, &gstin, &v.ActivePolicyID, &v.SuspensionReason,
				&v.ActiveUsersCount, &v.TotalLotsCount, &v.SaasPlanCode, &v.SaasBillingStatus, &v.SaasMonthlyFeeText,
			); err != nil {
				return err
			}
			if gstin != nil {
				v.GSTIN = *gstin
			}
			list = append(list, v)
		}
		return rows.Err()
	})
	if list == nil {
		list = []TenantView{}
	}
	return list, err
}

func (s *Service) SuspendTenant(ctx context.Context, actorUserID, tenantID, reason string) (TenantView, error) {
	if len(strings.TrimSpace(reason)) < 5 {
		return TenantView{}, common.ErrBadRequest("REASON_REQUIRED", "Suspension reason must be at least 5 characters")
	}
	now := s.now().UTC()
	var view TenantView
	err := s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `
			UPDATE core.tenants
			SET status = 'SUSPENDED', suspended_at = $1, suspension_reason = $2
			WHERE tenant_id = $3 AND status <> 'OFFBOARDED'
		`, common.NowUTCISO(now), strings.TrimSpace(reason), tenantID)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return common.ErrNotFound("TENANT_NOT_FOUND", "Active tenant not found")
		}
		if err := common.WriteAudit(ctx, tx, tenantID, actorUserID, string(rbac.RoleSuperAdmin), "TENANT_SUSPENDED", "TENANT", tenantID, map[string]any{"reason": reason}, now); err != nil {
			return err
		}
		return loadTenantViewInTx(ctx, tx, tenantID, &view)
	})
	return view, err
}

func (s *Service) ReactivateTenant(ctx context.Context, actorUserID, tenantID string) (TenantView, error) {
	now := s.now().UTC()
	var view TenantView
	err := s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `
			UPDATE core.tenants SET status = 'ACTIVE', suspended_at = NULL, suspension_reason = NULL
			WHERE tenant_id = $1 AND status = 'SUSPENDED'
		`, tenantID)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return common.ErrNotFound("TENANT_NOT_FOUND", "Suspended tenant not found")
		}
		if err := common.WriteAudit(ctx, tx, tenantID, actorUserID, string(rbac.RoleSuperAdmin), "TENANT_REACTIVATED", "TENANT", tenantID, nil, now); err != nil {
			return err
		}
		return loadTenantViewInTx(ctx, tx, tenantID, &view)
	})
	return view, err
}

// ExportTenantData produces a full tenant JSON archive in a single SQL round trip (used by offboard & harbourctl export-data).
// Uses explicit column lists on every table (no SELECT *), excludes secrets/PIN hashes/encrypted bank account numbers,
// and includes beneficiary bank metadata, payments, payout batches/items, buyer receipts, GST documents, and anchors.
func (s *Service) ExportTenantData(ctx context.Context, tenantID string) (map[string]any, error) {
	var raw []byte
	err := s.Pools.WithPlatform(ctx, true, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `
			SELECT json_build_object(
				'tenant', COALESCE((SELECT json_agg(row_to_json(t)) FROM (
					SELECT tenant_id, slug, short_code, name_en, name_ml, centre_type, floor_enforcement,
					       timezone, unsold_lot_policy, bonus_release_month, status, state_code, gstin,
					       legal_name, registered_address, active_policy_id, hms_account_id,
					       coop_pool_account_id, harbouros_revenue_account_id, gst_payable_account_id,
					       suspended_at, suspension_reason, offboarded_at, created_at
					FROM core.tenants WHERE tenant_id = $1
				) t), '[]'::json),
				'users', COALESCE((SELECT json_agg(row_to_json(u)) FROM (
					SELECT user_id, tenant_id, phone_e164, full_name, role, entity_ref_id,
					       is_active, preferred_locale, consent_version, consent_at, erased_at, sessions_revoked_at
					FROM core.users WHERE tenant_id = $1 ORDER BY user_id
				) u), '[]'::json),
				'species', COALESCE((SELECT json_agg(row_to_json(x)) FROM (
					SELECT species_id, tenant_id, code, name_en, name_ml, scientific_name,
					       floor_price_paise_per_kg, export_eligible, is_active
					FROM harbour.species WHERE tenant_id = $1 ORDER BY species_id
				) x), '[]'::json),
				'fishermen', COALESCE((SELECT json_agg(row_to_json(x)) FROM (
					SELECT fisherman_id, tenant_id, full_name, phone_e164, welfare_board_no,
					       coop_society_id, payable_account_id, bonus_escrow_account_id
					FROM harbour.fishermen WHERE tenant_id = $1 ORDER BY fisherman_id
				) x), '[]'::json),
				'vessels', COALESCE((SELECT json_agg(row_to_json(x)) FROM (
					SELECT vessel_id, tenant_id, registration_no, vessel_name_en, vessel_name_ml,
					       owner_fisherman_id, has_active_society_loan, loan_coop_society_id
					FROM harbour.vessels WHERE tenant_id = $1 ORDER BY vessel_id
				) x), '[]'::json),
				'buyers', COALESCE((SELECT json_agg(row_to_json(x)) FROM (
					SELECT buyer_id, tenant_id, buyer_name, paddle_no, gstin, export_reg_no,
					       escrow_balance_paise, approved_credit_paise, unsettled_payables_paise,
					       active_holds_paise, receivable_account_id, is_active, erased_at
					FROM harbour.buyers WHERE tenant_id = $1 ORDER BY buyer_id
				) x), '[]'::json),
				'beneficiaryBankAccounts', COALESCE((SELECT json_agg(row_to_json(x)) FROM (
					SELECT bank_account_id, tenant_id, beneficiary_type, beneficiary_entity_id,
					       holder_name, ifsc_code, account_number_masked, bank_name, branch_name,
					       verification_status, verification_method, verified_at, provider_validation_ref,
					       primary_verified_by_user_id, primary_verified_at, secondary_verified_by_user_id,
					       secondary_verified_at, verification_notes, is_active, erased_at,
					       created_by_user_id, created_at, updated_at
					FROM harbour.beneficiary_bank_accounts WHERE tenant_id = $1 ORDER BY bank_account_id
				) x), '[]'::json),
				'lots', COALESCE((SELECT json_agg(row_to_json(x)) FROM (
					SELECT lot_id, tenant_id, lot_code, vessel_id, fisherman_id, species_id,
					       sale_unit_type, total_boxes, available_boxes, net_grams, available_grams,
					       core_temp_c, inspection_grade, inspection_notes, inspected_by_user_id,
					       weight_source, status, business_date, unsold_resolution, created_at
					FROM auction.lots WHERE tenant_id = $1 ORDER BY created_at, lot_id
				) x), '[]'::json),
				'allocations', COALESCE((SELECT json_agg(row_to_json(x)) FROM (
					SELECT allocation_id, tenant_id, lot_id, allocation_seq, session_id, auction_mode,
					       policy_id, auctioneer_licence_id, buyer_id, boxes_allocated, grams_allocated,
					       price_per_kg_paise, hammer_paise, buyer_payable_paise, fisherman_net_paise,
					       bonus_escrow_paise, auctioneer_paise, hms_net_paise, coop_net_paise,
					       harbouros_revenue_paise, gst_paise, floor_warning_triggered,
					       government_permission_ref, idempotency_key, fencing_token, journal_id,
					       server_latency_ms, created_at
					FROM auction.sale_allocations WHERE tenant_id = $1 ORDER BY created_at, allocation_id
				) x), '[]'::json),
				'journals', COALESCE((SELECT json_agg(row_to_json(x)) FROM (
					SELECT journal_id, tenant_id, reference_type, reference_id, description,
					       reverses_journal_id, authorized_by_user_1, authorized_by_user_2,
					       reason_note, total_amount_paise, created_at
					FROM ledger.journals WHERE tenant_id = $1 ORDER BY created_at, journal_id
				) x), '[]'::json),
				'entries', COALESCE((SELECT json_agg(row_to_json(x)) FROM (
					SELECT entry_seq, tenant_id, journal_id, account_id, direction, amount_paise,
					       prev_row_hash, row_hash, created_at_utc_iso_ms
					FROM ledger.entries WHERE tenant_id = $1 ORDER BY entry_seq
				) x), '[]'::json),
				'buyerReceipts', COALESCE((SELECT json_agg(row_to_json(x)) FROM (
					SELECT receipt_id, tenant_id, buyer_id, amount_paise, payment_reference,
					       idempotency_key, journal_id, recorded_by_user_id, created_at
					FROM ledger.buyer_receipts WHERE tenant_id = $1 ORDER BY created_at, receipt_id
				) x), '[]'::json),
				'payoutBatches', COALESCE((SELECT json_agg(row_to_json(x)) FROM (
					SELECT batch_id, tenant_id, batch_code, beneficiary_kind, total_amount_paise,
					       item_count, status, lifecycle_state, bank_utr, submitted_at,
					       submitted_by_user_id, exported_format, exported_at, retry_of_batch_id,
					       reconciled_at, created_at
					FROM ledger.payout_batches WHERE tenant_id = $1 ORDER BY created_at, batch_id
				) x), '[]'::json),
				'payoutBatchItems', COALESCE((SELECT json_agg(row_to_json(x)) FROM (
					SELECT item_id, batch_id, tenant_id, fisherman_id, beneficiary_type,
					       beneficiary_entity_id, account_id, bank_account_id, amount_paise,
					       item_status, item_utr, failure_reason, compensating_journal_id,
					       retried_in_batch_id, reconciled_at, created_at
					FROM ledger.payout_batch_items WHERE tenant_id = $1 ORDER BY created_at, item_id
				) x), '[]'::json),
				'gstDocuments', COALESCE((SELECT json_agg(row_to_json(x)) FROM (
					SELECT document_id, tenant_id, doc_type, financial_year, sequence_no, document_number,
					       business_date, billing_month, reference_type, reference_id, policy_id,
					       supplier_name, supplier_gstin, supplier_state_code, recipient_entity_id,
					       recipient_name, recipient_gstin, place_of_supply_state_code, supply_scope,
					       hsn_sac_code, gst_rate_bps, taxable_value_paise, cgst_paise, sgst_paise,
					       igst_paise, total_tax_paise, total_invoice_paise, notes, created_by_user_id, created_at
					FROM ledger.gst_documents WHERE tenant_id = $1 ORDER BY created_at, document_id
				) x), '[]'::json),
				'gstDocumentLines', COALESCE((SELECT json_agg(row_to_json(x)) FROM (
					SELECT line_id, document_id, tenant_id, line_no, description, hsn_sac_code,
					       quantity_label, taxable_value_paise, gst_rate_bps, cgst_paise, sgst_paise,
					       igst_paise, line_total_paise
					FROM ledger.gst_document_lines WHERE tenant_id = $1 ORDER BY document_id, line_no
				) x), '[]'::json),
				'paymentIntents', COALESCE((SELECT json_agg(row_to_json(x)) FROM (
					SELECT intent_id, tenant_id, buyer_id, provider, provider_reference, channel,
					       amount_paise, currency, status, provider_payment_id, provider_utr,
					       receipt_id, journal_id, failure_reason, expires_at, captured_at,
					       created_by_user_id, created_at, updated_at
					FROM payments.payment_intents WHERE tenant_id = $1 ORDER BY created_at, intent_id
				) x), '[]'::json),
				'webhookEvents', COALESCE((SELECT json_agg(row_to_json(x)) FROM (
					SELECT webhook_event_id, tenant_id, provider, provider_event_id, event_type,
					       intent_id, payload_hash, processing_status, processed_at
					FROM payments.webhook_events WHERE tenant_id = $1 ORDER BY processed_at, webhook_event_id
				) x), '[]'::json),
				'anchorEvents', COALESCE((SELECT json_agg(row_to_json(x)) FROM (
					SELECT anchor_id, tenant_id, last_entry_seq, head_hash, anchored_at,
					       key_id, signature_alg, signature_b64, sink_uri, sink_status
					FROM ledger.anchor_events WHERE tenant_id = $1 ORDER BY anchored_at, anchor_id
				) x), '[]'::json),
				'auditLogs', COALESCE((SELECT json_agg(row_to_json(x)) FROM (
					SELECT audit_id, tenant_id, actor_user_id, actor_role, action_code,
					       target_type, target_id, details_json, created_at
					FROM core.audit_logs WHERE tenant_id = $1 ORDER BY created_at, audit_id
				) x), '[]'::json)
			)::text
		`, tenantID).Scan(&raw)
	})
	if err != nil {
		return nil, fmt.Errorf("export tenant %s: %w", tenantID, err)
	}
	archive := map[string]any{}
	if err := json.Unmarshal(raw, &archive); err != nil {
		return nil, err
	}
	archive["tenantId"] = tenantID
	archive["exportedAt"] = common.NowUTCISO(s.now())
	return archive, nil
}

func (s *Service) OffboardTenant(ctx context.Context, actorUserID, tenantID, reason string) (map[string]any, error) {
	if len(strings.TrimSpace(reason)) < 5 {
		return nil, common.ErrBadRequest("REASON_REQUIRED", "Offboard reason must be at least 5 characters")
	}
	archive, err := s.ExportTenantData(ctx, tenantID)
	if err != nil {
		return nil, err
	}
	now := s.now().UTC()
	err = s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `
			UPDATE core.tenants SET status = 'OFFBOARDED', offboarded_at = $1, suspension_reason = $2
			WHERE tenant_id = $3
		`, common.NowUTCISO(now), strings.TrimSpace(reason), tenantID)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return common.ErrNotFound("TENANT_NOT_FOUND", "Tenant not found")
		}
		return common.WriteAudit(ctx, tx, tenantID, actorUserID, string(rbac.RoleSuperAdmin), "TENANT_OFFBOARDED", "TENANT", tenantID, map[string]any{"reason": reason}, now)
	})
	if err != nil {
		return nil, err
	}
	return archive, nil
}

// --- Operator Management (strict anti-privilege-escalation + full audit) ---

type OperatorView struct {
	UserID            string `json:"userId"`
	TenantID          string `json:"tenantId"`
	PhoneE164         string `json:"phoneE164"`
	FullName          string `json:"fullName"`
	Role              string `json:"role"`
	EntityRefID       string `json:"entityRefId,omitempty"`
	IsActive          bool   `json:"isActive"`
	PreferredLocale   string `json:"preferredLocale"`
	HasSupervisorPIN  bool   `json:"hasSupervisorPin"`
	SessionsRevokedAt string `json:"sessionsRevokedAt,omitempty"`
}

type CreateOperatorInput struct {
	PhoneE164       string `json:"phoneE164"`
	FullName        string `json:"fullName"`
	Role            string `json:"role"`
	EntityRefID     string `json:"entityRefId"`
	PreferredLocale string `json:"preferredLocale"`
	SupervisorPIN   string `json:"supervisorPin"`
}

func (s *Service) CreateOperator(ctx context.Context, actorTenantID, actorUserID string, actorRole rbac.Role, targetTenantID string, in CreateOperatorInput) (OperatorView, error) {
	targetRole := rbac.Role(strings.TrimSpace(in.Role))
	if !rbac.CanAssignRole(actorRole, targetRole) {
		return OperatorView{}, common.ErrForbidden("PRIVILEGE_ESCALATION_BLOCKED", "Actor cannot assign requested role")
	}
	if actorRole != rbac.RoleSuperAdmin && targetTenantID != actorTenantID {
		return OperatorView{}, common.ErrForbidden("CROSS_TENANT_FORBIDDEN", "Cannot manage operators in another tenant")
	}
	phone := strings.TrimSpace(in.PhoneE164)
	name := strings.TrimSpace(in.FullName)
	if len(phone) < 8 || len(name) < 2 {
		return OperatorView{}, common.ErrBadRequest("INVALID_INPUT", "phoneE164 and fullName are required")
	}
	locale := strings.TrimSpace(in.PreferredLocale)
	if locale != "ml" {
		locale = "en"
	}
	var pinHash *string
	if strings.TrimSpace(in.SupervisorPIN) != "" {
		h, err := auth.HashSupervisorPIN(in.SupervisorPIN)
		if err != nil {
			return OperatorView{}, common.ErrBadRequest("INVALID_PIN", err.Error())
		}
		pinHash = &h
	}
	var entityRef *string
	if strings.TrimSpace(in.EntityRefID) != "" {
		e := strings.TrimSpace(in.EntityRefID)
		entityRef = &e
	}
	now := s.now().UTC()
	var view OperatorView

	run := func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, targetTenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}
		userID := common.NewID("usr")
		if _, err := tx.Exec(ctx, `
			INSERT INTO core.users (
				user_id, tenant_id, phone_e164, full_name, role, pin_code,
				entity_ref_id, is_active, supervisor_pin_hash, preferred_locale
			) VALUES ($1,$2,$3,$4,$5,'0000',$6,true,$7,$8)
		`, userID, targetTenantID, phone, name, string(targetRole), entityRef, pinHash, locale); err != nil {
			return err
		}
		if err := common.WriteAudit(ctx, tx, targetTenantID, actorUserID, string(actorRole), "OPERATOR_CREATED", "USER", userID, map[string]any{
			"role":        string(targetRole),
			"phoneE164":   phone,
			"entityRefId": in.EntityRefID,
		}, now); err != nil {
			return err
		}
		view = OperatorView{
			UserID: userID, TenantID: targetTenantID, PhoneE164: phone, FullName: name,
			Role: string(targetRole), EntityRefID: in.EntityRefID, IsActive: true,
			PreferredLocale: locale, HasSupervisorPIN: pinHash != nil,
		}
		return nil
	}
	if actorRole == rbac.RoleSuperAdmin {
		if gc, ok := common.GrantContextFrom(ctx); ok && gc.GrantID != "" {
			return view, s.Pools.WithTenant(ctx, targetTenantID, false, run)
		}
		return view, s.Pools.WithPlatform(ctx, false, run)
	}
	return view, s.Pools.WithTenant(ctx, targetTenantID, false, run)
}

func (s *Service) ListOperators(ctx context.Context, tenantID, search string) ([]OperatorView, error) {
	var list []OperatorView
	q := "%" + strings.ToLower(strings.TrimSpace(search)) + "%"
	err := s.Pools.WithTenant(ctx, tenantID, true, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			SELECT user_id, tenant_id, phone_e164, full_name, role, entity_ref_id,
			       is_active, preferred_locale, (supervisor_pin_hash IS NOT NULL), sessions_revoked_at
			FROM core.users
			WHERE tenant_id = $1
			  AND ($2 = '%%' OR lower(full_name) LIKE $2 OR lower(phone_e164) LIKE $2 OR lower(role) LIKE $2)
			ORDER BY full_name ASC
		`, tenantID, q)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var v OperatorView
			var ent, rev *string
			if err := rows.Scan(&v.UserID, &v.TenantID, &v.PhoneE164, &v.FullName, &v.Role, &ent, &v.IsActive, &v.PreferredLocale, &v.HasSupervisorPIN, &rev); err != nil {
				return err
			}
			if ent != nil {
				v.EntityRefID = *ent
			}
			if rev != nil {
				v.SessionsRevokedAt = *rev
			}
			list = append(list, v)
		}
		return rows.Err()
	})
	return list, err
}

type UpdateOperatorInput struct {
	FullName    *string `json:"fullName"`
	Role        *string `json:"role"`
	EntityRefID *string `json:"entityRefId"`
	IsActive    *bool   `json:"isActive"`
}

func (s *Service) UpdateOperator(ctx context.Context, tenantID, actorUserID string, actorRole rbac.Role, targetUserID string, in UpdateOperatorInput) (OperatorView, error) {
	now := s.now().UTC()
	var view OperatorView
	err := s.Pools.WithTenant(ctx, tenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, tenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}
		var curRole, curName, curPhone, curLocale string
		var curActive bool
		var curEnt, curRev *string
		var hasPIN bool
		if err := tx.QueryRow(ctx, `
			SELECT role, full_name, phone_e164, preferred_locale, is_active, entity_ref_id,
			       (supervisor_pin_hash IS NOT NULL), sessions_revoked_at
			FROM core.users WHERE user_id = $1 AND tenant_id = $2 FOR UPDATE
		`, targetUserID, tenantID).Scan(&curRole, &curName, &curPhone, &curLocale, &curActive, &curEnt, &hasPIN, &curRev); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return common.ErrNotFound("USER_NOT_FOUND", "Operator not found")
			}
			return err
		}
		// Prevent HARBOUR_ADMIN from modifying an existing SUPER_ADMIN or promoting anyone to SUPER_ADMIN.
		if !rbac.CanAssignRole(actorRole, rbac.Role(curRole)) {
			return common.ErrForbidden("PRIVILEGE_ESCALATION_BLOCKED", "Cannot modify higher-privilege user")
		}
		nextRole := curRole
		if in.Role != nil && strings.TrimSpace(*in.Role) != "" {
			if !rbac.CanAssignRole(actorRole, rbac.Role(*in.Role)) {
				return common.ErrForbidden("PRIVILEGE_ESCALATION_BLOCKED", "Actor cannot assign requested role")
			}
			nextRole = strings.TrimSpace(*in.Role)
		}
		nextName := curName
		if in.FullName != nil && strings.TrimSpace(*in.FullName) != "" {
			nextName = strings.TrimSpace(*in.FullName)
		}
		nextActive := curActive
		if in.IsActive != nil {
			nextActive = *in.IsActive
		}
		nextEnt := curEnt
		if in.EntityRefID != nil {
			e := strings.TrimSpace(*in.EntityRefID)
			if e == "" {
				nextEnt = nil
			} else {
				nextEnt = &e
			}
		}

		if _, err := tx.Exec(ctx, `
			UPDATE core.users SET full_name = $1, role = $2, entity_ref_id = $3, is_active = $4
			WHERE user_id = $5 AND tenant_id = $6
		`, nextName, nextRole, nextEnt, nextActive, targetUserID, tenantID); err != nil {
			return err
		}
		if err := common.WriteAudit(ctx, tx, tenantID, actorUserID, string(actorRole), "OPERATOR_UPDATED", "USER", targetUserID, map[string]any{
			"role": nextRole, "isActive": nextActive, "fullName": nextName,
		}, now); err != nil {
			return err
		}
		view = OperatorView{
			UserID: targetUserID, TenantID: tenantID, PhoneE164: curPhone, FullName: nextName,
			Role: nextRole, IsActive: nextActive, PreferredLocale: curLocale, HasSupervisorPIN: hasPIN,
		}
		if nextEnt != nil {
			view.EntityRefID = *nextEnt
		}
		if curRev != nil {
			view.SessionsRevokedAt = *curRev
		}
		return nil
	})
	return view, err
}

func (s *Service) RevokeOperatorSessions(ctx context.Context, tenantID, actorUserID string, actorRole rbac.Role, targetUserID string) error {
	now := s.now().UTC()
	run := func(tx pgx.Tx) error {
		var targetRole string
		if err := tx.QueryRow(ctx, `SELECT role FROM core.users WHERE user_id = $1 AND tenant_id = $2`, targetUserID, tenantID).Scan(&targetRole); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return common.ErrNotFound("USER_NOT_FOUND", "Operator not found")
			}
			return err
		}
		if !rbac.CanAssignRole(actorRole, rbac.Role(targetRole)) {
			return common.ErrForbidden("PRIVILEGE_ESCALATION_BLOCKED", "Cannot revoke higher-privilege user sessions")
		}
		if _, err := tx.Exec(ctx, `UPDATE core.refresh_tokens SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL`, now, targetUserID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE core.sessions SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL`, now, targetUserID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE core.users SET sessions_revoked_at = $1 WHERE user_id = $2`, common.NowUTCISO(now), targetUserID); err != nil {
			return err
		}
		return common.WriteAudit(ctx, tx, tenantID, actorUserID, string(actorRole), "OPERATOR_SESSIONS_REVOKED", "USER", targetUserID, nil, now)
	}
	if gc, ok := common.GrantContextFrom(ctx); ok && gc.GrantID != "" {
		return s.Pools.WithTenant(ctx, tenantID, false, run)
	}
	return s.Pools.WithPlatform(ctx, false, run)
}

func (s *Service) ClearOTPLockout(ctx context.Context, tenantID, actorUserID string, actorRole rbac.Role, targetUserID string) error {
	now := s.now().UTC()
	run := func(tx pgx.Tx) error {
		var phone, targetRole string
		if err := tx.QueryRow(ctx, `SELECT phone_e164, role FROM core.users WHERE user_id = $1 AND tenant_id = $2`, targetUserID, tenantID).Scan(&phone, &targetRole); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return common.ErrNotFound("USER_NOT_FOUND", "Operator not found")
			}
			return err
		}
		if !rbac.CanAssignRole(actorRole, rbac.Role(targetRole)) {
			return common.ErrForbidden("PRIVILEGE_ESCALATION_BLOCKED", "Cannot modify higher-privilege user")
		}
		if _, err := tx.Exec(ctx, `UPDATE core.otp_challenges SET locked_until = NULL, attempts = 0 WHERE phone_e164 = $1 AND locked_until IS NOT NULL`, phone); err != nil {
			return err
		}
		return common.WriteAudit(ctx, tx, tenantID, actorUserID, string(actorRole), "OPERATOR_OTP_LOCKOUT_CLEARED", "USER", targetUserID, map[string]any{"phoneE164": phone}, now)
	}
	if gc, ok := common.GrantContextFrom(ctx); ok && gc.GrantID != "" {
		return s.Pools.WithTenant(ctx, tenantID, false, run)
	}
	return s.Pools.WithPlatform(ctx, false, run)
}

func (s *Service) SetSupervisorPIN(ctx context.Context, tenantID, actorUserID string, actorRole rbac.Role, targetUserID, newPIN string) error {
	hash, err := auth.HashSupervisorPIN(newPIN)
	if err != nil {
		return common.ErrBadRequest("INVALID_PIN", err.Error())
	}
	now := s.now().UTC()
	return s.Pools.WithTenant(ctx, tenantID, false, func(tx pgx.Tx) error {
		var targetRole string
		if err := tx.QueryRow(ctx, `SELECT role FROM core.users WHERE user_id = $1 AND tenant_id = $2`, targetUserID, tenantID).Scan(&targetRole); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return common.ErrNotFound("USER_NOT_FOUND", "Operator not found")
			}
			return err
		}
		if !rbac.CanAssignRole(actorRole, rbac.Role(targetRole)) {
			return common.ErrForbidden("PRIVILEGE_ESCALATION_BLOCKED", "Cannot reset PIN for higher-privilege user")
		}
		if _, err := tx.Exec(ctx, `UPDATE core.users SET supervisor_pin_hash = $1 WHERE user_id = $2 AND tenant_id = $3`, hash, targetUserID, tenantID); err != nil {
			return err
		}
		return common.WriteAudit(ctx, tx, tenantID, actorUserID, string(actorRole), "OPERATOR_SUPERVISOR_PIN_SET", "USER", targetUserID, nil, now)
	})
}

// GetRoleScopedBootstrap replaces legacy LIMIT 50 bootstrap with current-business-day,
// SQL-role-filtered data + a deterministic masterdataVersion hash for offline IndexedDB caching.
func (s *Service) GetRoleScopedBootstrap(ctx context.Context, claims auth.SessionClaims) (map[string]any, error) {
	now := s.now().UTC()
	out := map[string]any{}

	err := s.Pools.WithTenant(ctx, claims.TenantID, true, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}
		bDate := tr.BusinessDate(now)

		var speciesCount, vesselCount, buyerCount, floorCount int
		_ = tx.QueryRow(ctx, `
			SELECT
				(SELECT count(*) FROM harbour.species WHERE tenant_id = $1 AND is_active = true),
				(SELECT count(*) FROM harbour.vessels WHERE tenant_id = $1 AND is_active = true),
				(SELECT count(*) FROM harbour.buyers WHERE tenant_id = $1 AND is_active = true),
				(SELECT count(*) FROM auction.floors WHERE tenant_id = $1 AND is_active = true)
		`, claims.TenantID).Scan(&speciesCount, &vesselCount, &buyerCount, &floorCount)

		// SQL role-filtered open lots for current business day (no global LIMIT 50!)
		var lotRows pgx.Rows
		role := rbac.Role(claims.Role)
		switch role {
		case rbac.RoleFishermanBoatOwner:
			lotRows, err = tx.Query(ctx, `
				SELECT lot_id, lot_code, status, species_id, vessel_id, fisherman_id, total_boxes, available_boxes, net_grams, available_grams, floor_id, business_date
				FROM auction.lots
				WHERE tenant_id = $1 AND fisherman_id = $2
				  AND (business_date = $3 OR status IN ('WEIGHED_PENDING_INSPECTION','OPEN_FOR_AUCTION','PARTIALLY_SOLD'))
				ORDER BY created_at DESC
			`, claims.TenantID, claims.EntityRefID, bDate)
		case rbac.RoleWholesaleBuyer:
			lotRows, err = tx.Query(ctx, `
				SELECT lot_id, lot_code, status, species_id, vessel_id, fisherman_id, total_boxes, available_boxes, net_grams, available_grams, floor_id, business_date
				FROM auction.lots
				WHERE tenant_id = $1 AND status IN ('OPEN_FOR_AUCTION','PARTIALLY_SOLD')
				ORDER BY created_at DESC
			`, claims.TenantID)
		default:
			lotRows, err = tx.Query(ctx, `
				SELECT lot_id, lot_code, status, species_id, vessel_id, fisherman_id, total_boxes, available_boxes, net_grams, available_grams, floor_id, business_date
				FROM auction.lots
				WHERE tenant_id = $1
				  AND (business_date = $2 OR status IN ('WEIGHED_PENDING_INSPECTION','OPEN_FOR_AUCTION','PARTIALLY_SOLD'))
				ORDER BY created_at DESC
			`, claims.TenantID, bDate)
		}
		if err != nil {
			return err
		}
		defer lotRows.Close()

		openLots := []map[string]any{}
		for lotRows.Next() {
			var lotID, lotCode, status, spID, vID, fID string
			var totB, availB int
			var netG, availG int64
			var flrID, bd *string
			if err := lotRows.Scan(&lotID, &lotCode, &status, &spID, &vID, &fID, &totB, &availB, &netG, &availG, &flrID, &bd); err != nil {
				return err
			}
			openLots = append(openLots, map[string]any{
				"lotId": lotID, "lotCode": lotCode, "status": status, "speciesId": spID,
				"vesselId": vID, "fishermanId": fID, "totalBoxes": totB, "availableBoxes": availB,
				"netGrams": netG, "availableGrams": availG, "floorId": flrID, "businessDate": bd,
			})
		}
		if err := lotRows.Err(); err != nil {
			return err
		}

		// Role-scoped entity slice: fisher passbook OR buyer dues
		var roleScope map[string]any
		if role == rbac.RoleFishermanBoatOwner && claims.EntityRefID != "" {
			var payablePaise, bonusPaise int64
			_ = tx.QueryRow(ctx, `
				SELECT COALESCE(pa.balance_paise,0), COALESCE(ba.balance_paise,0)
				FROM harbour.fishermen f
				LEFT JOIN ledger.accounts pa ON pa.account_id = f.payable_account_id
				LEFT JOIN ledger.accounts ba ON ba.account_id = f.bonus_escrow_account_id
				WHERE f.tenant_id = $1 AND f.fisherman_id = $2
			`, claims.TenantID, claims.EntityRefID).Scan(&payablePaise, &bonusPaise)
			roleScope = map[string]any{"fishermanId": claims.EntityRefID, "payablePaise": payablePaise, "bonusEscrowPaise": bonusPaise}
		} else if role == rbac.RoleWholesaleBuyer && claims.EntityRefID != "" {
			var escrow, credit, unsettled, holds int64
			_ = tx.QueryRow(ctx, `
				SELECT escrow_balance_paise, approved_credit_paise, unsettled_payables_paise, active_holds_paise
				FROM harbour.buyers WHERE tenant_id = $1 AND buyer_id = $2
			`, claims.TenantID, claims.EntityRefID).Scan(&escrow, &credit, &unsettled, &holds)
			roleScope = map[string]any{"buyerId": claims.EntityRefID, "escrowPaise": escrow, "approvedCreditPaise": credit, "unsettledPayablesPaise": unsettled, "activeHoldsPaise": holds}
		}

		versionInput := fmt.Sprintf("%s|%s|%d|%d|%d|%d|%s", tr.TenantID, tr.ActivePolicyID, speciesCount, vesselCount, buyerCount, floorCount, bDate)
		out = map[string]any{
			"serverNowUtcIso":   common.NowUTCISO(now),
			"businessDate":      bDate,
			"timezone":          tr.Timezone,
			"tenantStatus":      tr.Status,
			"masterdataVersion": common.SHA256Hex(versionInput)[:16],
			"counts": map[string]int{
				"species": speciesCount, "vessels": vesselCount, "buyers": buyerCount, "floors": floorCount, "openLots": len(openLots),
			},
			"openLots":  openLots,
			"roleScope": roleScope,
		}
		return nil
	})
	return out, err
}
