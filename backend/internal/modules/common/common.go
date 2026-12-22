package common

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/domain/businessday"
)

// AppError represents a domain or HTTP error with explicit status code and machine-readable code.
type AppError struct {
	Status  int
	Code    string
	Message string
	Details map[string]any
}

func (e *AppError) Error() string {
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}

func ErrBadRequest(code, msg string) *AppError {
	return &AppError{Status: http.StatusBadRequest, Code: code, Message: msg}
}

func ErrUnauthorized(code, msg string) *AppError {
	return &AppError{Status: http.StatusUnauthorized, Code: code, Message: msg}
}

func ErrForbidden(code, msg string) *AppError {
	return &AppError{Status: http.StatusForbidden, Code: code, Message: msg}
}

func ErrNotFound(code, msg string) *AppError {
	return &AppError{Status: http.StatusNotFound, Code: code, Message: msg}
}

func ErrConflict(code, msg string) *AppError {
	return &AppError{Status: http.StatusConflict, Code: code, Message: msg}
}

func ErrTooMany(code, msg string) *AppError {
	return &AppError{Status: http.StatusTooManyRequests, Code: code, Message: msg}
}

func ErrUnprocessable(code, msg string) *AppError {
	return &AppError{Status: http.StatusUnprocessableEntity, Code: code, Message: msg}
}

func AsAppError(err error) (*AppError, bool) {
	var ae *AppError
	if errors.As(err, &ae) {
		return ae, true
	}
	return nil, false
}

// NewID generates a URL-safe prefixed random identifier using crypto/rand.
func NewID(prefix string) string {
	b := make([]byte, 12)
	_, _ = rand.Read(b)
	return prefix + "-" + hex.EncodeToString(b)
}

func NowUTCISO(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

func SHA256Hex(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:])
}

type grantCtxKey struct{}

// GrantContext captures the active operator access grant and actor propagated into WithTenant and WriteAudit.
type GrantContext struct {
	GrantID   string
	ActorID   string
	ActorRole string
}

// WithGrantContext attaches grant and actor metadata to ctx for DB RLS backstop and audit correlation.
func WithGrantContext(ctx context.Context, gc GrantContext) context.Context {
	return context.WithValue(ctx, grantCtxKey{}, gc)
}

// GrantContextFrom extracts GrantContext from ctx, if present.
func GrantContextFrom(ctx context.Context) (GrantContext, bool) {
	gc, ok := ctx.Value(grantCtxKey{}).(GrantContext)
	return gc, ok
}

// WriteAudit appends an immutable audit log entry inside the current transaction.
// When an operator access grant is active in ctx (or app.grant_id GUC), grant_id is persisted automatically.
func WriteAudit(ctx context.Context, tx pgx.Tx, tenantID, actorUserID, actorRole, actionCode, targetType, targetID string, details map[string]any, now time.Time) error {
	if details == nil {
		details = map[string]any{}
	}
	var grantIDPtr *string
	if gc, ok := GrantContextFrom(ctx); ok && strings.TrimSpace(gc.GrantID) != "" {
		g := strings.TrimSpace(gc.GrantID)
		grantIDPtr = &g
	}
	raw, err := json.Marshal(details)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `
		INSERT INTO core.audit_logs (
			audit_id, tenant_id, actor_user_id, actor_role, action_code,
			target_type, target_id, details_json, grant_id, created_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9, NULLIF(current_setting('app.grant_id', true), '')), $10)
	`, NewID("aud"), tenantID, actorUserID, actorRole, actionCode, targetType, targetID, string(raw), grantIDPtr, NowUTCISO(now))
	return err
}

// TenantRuntime captures core tenant operational settings inside a tenant-scoped tx.
type TenantRuntime struct {
	TenantID                string
	ShortCode               string
	NameEn                  string
	NameMl                  string
	Timezone                string
	FloorEnforcement        string
	UnsoldLotPolicy         string
	BonusReleaseMonth       int
	Status                  string
	ActivePolicyID          string
	HMSAccountID            string
	CoopPoolAccountID       string
	HarbourOSRevenueAccount string
	GSTPayableAccountID     string
	StateCode               string
	GSTIN                   string
}

func LoadTenantRuntime(ctx context.Context, tx pgx.Tx, tenantID string) (TenantRuntime, error) {
	var tr TenantRuntime
	var gstin *string
	err := tx.QueryRow(ctx, `
		SELECT tenant_id, short_code, name_en, name_ml, timezone, floor_enforcement,
		       unsold_lot_policy, COALESCE(bonus_release_month, 8), status, active_policy_id, hms_account_id,
		       coop_pool_account_id, harbouros_revenue_account_id, gst_payable_account_id,
		       state_code, gstin
		FROM core.tenants
		WHERE tenant_id = $1
	`, tenantID).Scan(
		&tr.TenantID, &tr.ShortCode, &tr.NameEn, &tr.NameMl, &tr.Timezone, &tr.FloorEnforcement,
		&tr.UnsoldLotPolicy, &tr.BonusReleaseMonth, &tr.Status, &tr.ActivePolicyID, &tr.HMSAccountID,
		&tr.CoopPoolAccountID, &tr.HarbourOSRevenueAccount, &tr.GSTPayableAccountID,
		&tr.StateCode, &gstin,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return TenantRuntime{}, ErrNotFound("TENANT_NOT_FOUND", "Tenant not found")
		}
		return TenantRuntime{}, err
	}
	if gstin != nil {
		tr.GSTIN = *gstin
	}
	return tr, nil
}

func (tr TenantRuntime) BusinessDate(now time.Time) string {
	loc, err := businessday.LoadLocation(tr.Timezone)
	if err != nil {
		loc, _ = businessday.LoadLocation(businessday.DefaultTimezone)
	}
	return businessday.For(now, loc)
}

// AssertTenantWritable blocks mutations for SUSPENDED or OFFBOARDED tenants.
func (tr TenantRuntime) AssertWritable() error {
	switch strings.ToUpper(tr.Status) {
	case "SUSPENDED":
		return ErrForbidden("TENANT_SUSPENDED", "Tenant is suspended (read-only mode)")
	case "OFFBOARDED":
		return ErrForbidden("TENANT_OFFBOARDED", "Tenant is offboarded")
	default:
		return nil
	}
}
