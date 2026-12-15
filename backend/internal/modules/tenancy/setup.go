package tenancy

import (
	"context"
	"regexp"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/domain/businessday"
	"github.com/harbouros/backend/internal/modules/common"
	"github.com/harbouros/backend/internal/rbac"
)

const firstRunBootstrapLockID int64 = 7821042022

var phoneE164Re = regexp.MustCompile(`^\+[1-9][0-9]{7,14}$`)

type FirstHarbourBootstrapInput struct {
	HarbourNameEn    string `json:"harbourNameEn"`
	HarbourNameMl    string `json:"harbourNameMl"`
	ShortCode        string `json:"shortCode"`
	CentreType       string `json:"centreType"`
	StateCode        string `json:"stateCode"`
	Timezone         string `json:"timezone"`
	FloorEnforcement string `json:"floorEnforcement"`
	AdminFullName    string `json:"adminFullName"`
	AdminPhoneE164   string `json:"adminPhoneE164"`
	SupervisorPIN    string `json:"supervisorPin"`
}

type FirstHarbourBootstrapResult struct {
	TenantID   string `json:"tenantId"`
	TenantName string `json:"tenantName"`
	ShortCode  string `json:"shortCode"`
	UserID     string `json:"userId"`
	FullName   string `json:"fullName"`
	PhoneE164  string `json:"phoneE164"`
	Role       string `json:"role"`
}

// IsInitialized returns true once at least one active operator exists in the database.
func (s *Service) IsInitialized(ctx context.Context) (bool, error) {
	var initialized bool
	err := s.Pools.WithPlatform(ctx, true, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM core.users WHERE is_active = true)`).Scan(&initialized)
	})
	return initialized, err
}

// BootstrapFirstHarbour atomically provisions the first real harbour tenant and initial
// SUPER_ADMIN operator on a brand-new empty database. Once any active user exists, it
// permanently refuses further calls with 409 ALREADY_INITIALIZED.
func (s *Service) BootstrapFirstHarbour(ctx context.Context, in FirstHarbourBootstrapInput) (FirstHarbourBootstrapResult, error) {
	harbourName := strings.TrimSpace(in.HarbourNameEn)
	if len(harbourName) < 2 {
		return FirstHarbourBootstrapResult{}, common.ErrBadRequest("INVALID_HARBOUR_NAME", "Harbour name must be at least 2 characters")
	}
	shortCode := strings.ToUpper(strings.TrimSpace(in.ShortCode))
	if !shortCodeRe.MatchString(shortCode) {
		return FirstHarbourBootstrapResult{}, common.ErrBadRequest("INVALID_SHORT_CODE", "Short code must be 2–6 uppercase letters or digits")
	}
	adminName := strings.TrimSpace(in.AdminFullName)
	if len(adminName) < 2 {
		return FirstHarbourBootstrapResult{}, common.ErrBadRequest("INVALID_ADMIN_NAME", "Administrator name must be at least 2 characters")
	}
	phone := strings.TrimSpace(in.AdminPhoneE164)
	if !phoneE164Re.MatchString(phone) {
		return FirstHarbourBootstrapResult{}, common.ErrBadRequest("INVALID_PHONE", "Phone must be in E.164 format (e.g. +919847000001)")
	}
	pin := strings.TrimSpace(in.SupervisorPIN)
	pinHash, err := auth.HashSupervisorPIN(pin)
	if err != nil {
		return FirstHarbourBootstrapResult{}, common.ErrBadRequest("INVALID_PIN", err.Error())
	}

	tz := strings.TrimSpace(in.Timezone)
	if tz == "" {
		tz = businessday.DefaultTimezone
	}
	stateCode := strings.TrimSpace(in.StateCode)
	if stateCode == "" {
		stateCode = "32"
	}
	centreType := strings.TrimSpace(in.CentreType)
	if centreType == "" {
		centreType = "KERALA_HARBOUR"
	}
	floorEnf := strings.TrimSpace(in.FloorEnforcement)
	if floorEnf == "" {
		floorEnf = "BLOCK"
	}

	now := s.now().UTC()
	var res FirstHarbourBootstrapResult

	err = s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, firstRunBootstrapLockID); err != nil {
			return err
		}
		var activeUsers int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM core.users WHERE is_active = true`).Scan(&activeUsers); err != nil {
			return err
		}
		if activeUsers > 0 {
			return common.ErrConflict("ALREADY_INITIALIZED", "HarbourOS is already initialized; sign in with OTP")
		}

		tenantID := "ten-" + strings.ToLower(shortCode) + "-" + common.NewID("h")[2:8]
		if err := provisionTenantGraphInTx(ctx, tx, CreateTenantInput{
			TenantID:         tenantID,
			Slug:             strings.ToLower(shortCode),
			ShortCode:        shortCode,
			NameEn:           harbourName,
			NameMl:           strings.TrimSpace(in.HarbourNameMl),
			CentreType:       centreType,
			FloorEnforcement: floorEnf,
			Timezone:         tz,
			StateCode:        stateCode,
		}, now); err != nil {
			return err
		}

		userID := common.NewID("usr")
		if _, err := tx.Exec(ctx, `
			INSERT INTO core.users (
				user_id, tenant_id, phone_e164, full_name, role, pin_code,
				is_active, supervisor_pin_hash, preferred_locale
			) VALUES ($1, $2, $3, $4, $5, '0000', true, $6, 'en')
		`, userID, tenantID, phone, adminName, string(rbac.RoleSuperAdmin), pinHash); err != nil {
			return err
		}

		if err := common.WriteAudit(ctx, tx, tenantID, userID, string(rbac.RoleSuperAdmin), "INITIAL_HARBOUR_BOOTSTRAPPED", "TENANT", tenantID, map[string]any{
			"shortCode": shortCode,
			"nameEn":    harbourName,
			"phoneE164": phone,
		}, now); err != nil {
			return err
		}

		res = FirstHarbourBootstrapResult{
			TenantID:   tenantID,
			TenantName: harbourName,
			ShortCode:  shortCode,
			UserID:     userID,
			FullName:   adminName,
			PhoneE164:  phone,
			Role:       string(rbac.RoleSuperAdmin),
		}
		return nil
	})
	return res, err
}
