package tenancy_test

import (
	"context"
	"net/http"
	"testing"

	"github.com/harbouros/backend/internal/modules/tenancy"
	"github.com/harbouros/backend/internal/rbac"
	"github.com/harbouros/backend/internal/testkit"
)

func TestTenancyBootstrapAntiEscalationLifecycleAndExport(t *testing.T) {
	env := testkit.NewEnv(t)
	h := env.SeedStandardHarbour("tenancy-harbour", "TNH")
	ctx := context.Background()

	t.Run("bootstrap super-admin is idempotent and blocks unforced duplicates", func(t *testing.T) {
		again, err := env.Tenancy.BootstrapSuperAdmin(ctx, tenancy.BootstrapAdminInput{
			PhoneE164: "+919800000001", FullName: "Platform Commissioner",
		})
		if err != nil || again.UserID != h.SuperAdminClaims.Sub {
			t.Fatalf("expected idempotent bootstrap, got err=%v res=%+v", err, again)
		}
		_, err = env.Tenancy.BootstrapSuperAdmin(ctx, tenancy.BootstrapAdminInput{
			PhoneE164: "+919800000099", FullName: "Rogue Admin",
		})
		testkit.AssertAppErr(t, err, http.StatusConflict, "")
	})

	t.Run("blocks privilege escalation by HARBOUR_ADMIN", func(t *testing.T) {
		for _, forbiddenRole := range []string{string(rbac.RoleSuperAdmin), string(rbac.RoleHarbourAdmin)} {
			_, err := env.Tenancy.CreateOperator(ctx, h.Tenant.TenantID, h.AdminClaims.Sub, rbac.RoleHarbourAdmin, h.Tenant.TenantID, tenancy.CreateOperatorInput{
				PhoneE164: "+919899990001", FullName: "Escalated", Role: forbiddenRole,
			})
			testkit.AssertAppErr(t, err, http.StatusForbidden, "")
		}
	})

	t.Run("operator search, update, PIN set, and session revocation", func(t *testing.T) {
		ops, err := env.Tenancy.ListOperators(ctx, h.Tenant.TenantID, "Accountant")
		if err != nil || len(ops) < 2 {
			t.Fatalf("expected >=2 accountants in search, got err=%v len=%d", err, len(ops))
		}
		inactive := false
		newName := "Accountant Two Senior"
		updated, err := env.Tenancy.UpdateOperator(ctx, h.Tenant.TenantID, h.AdminClaims.Sub, rbac.RoleHarbourAdmin, h.Accountant2.Sub, tenancy.UpdateOperatorInput{
			FullName: &newName, IsActive: &inactive,
		})
		if err != nil || updated.FullName != "Accountant Two Senior" || updated.IsActive {
			t.Fatalf("UpdateOperator failed: err=%v op=%+v", err, updated)
		}
		if err := env.Tenancy.SetSupervisorPIN(ctx, h.Tenant.TenantID, h.AdminClaims.Sub, rbac.RoleHarbourAdmin, h.Accountant1.Sub, "554433"); err != nil {
			t.Fatalf("SetSupervisorPIN failed: %v", err)
		}
		if err := env.Tenancy.RevokeOperatorSessions(ctx, h.Tenant.TenantID, h.AdminClaims.Sub, rbac.RoleHarbourAdmin, h.Accountant1.Sub); err != nil {
			t.Fatalf("RevokeOperatorSessions failed: %v", err)
		}
	})

	t.Run("role-scoped bootstrap includes deterministic masterdataVersion", func(t *testing.T) {
		b1, err := env.Tenancy.GetRoleScopedBootstrap(ctx, h.AdminClaims)
		if err != nil {
			t.Fatalf("GetRoleScopedBootstrap failed: %v", err)
		}
		b2, err := env.Tenancy.GetRoleScopedBootstrap(ctx, h.AdminClaims)
		if err != nil {
			t.Fatalf("GetRoleScopedBootstrap second call failed: %v", err)
		}
		if b1["masterdataVersion"] == "" || b1["masterdataVersion"] != b2["masterdataVersion"] || b1["businessDate"] != "2026-06-15" {
			t.Fatalf("unexpected bootstrap metadata: b1=%v b2=%v", b1["masterdataVersion"], b2["masterdataVersion"])
		}
	})

	t.Run("tenant suspend, reactivate, export, and offboard lifecycle", func(t *testing.T) {
		susp, err := env.Tenancy.SuspendTenant(ctx, h.SuperAdminClaims.Sub, h.Tenant.TenantID, "Audit hold for monthly review")
		if err != nil || susp.Status != "SUSPENDED" {
			t.Fatalf("SuspendTenant failed: err=%v view=%+v", err, susp)
		}
		react, err := env.Tenancy.ReactivateTenant(ctx, h.SuperAdminClaims.Sub, h.Tenant.TenantID)
		if err != nil || react.Status != "ACTIVE" {
			t.Fatalf("ReactivateTenant failed: err=%v view=%+v", err, react)
		}
		archive, err := env.Tenancy.OffboardTenant(ctx, h.SuperAdminClaims.Sub, h.Tenant.TenantID, "Harbour closed for season")
		if err != nil || archive["tenantId"] != h.Tenant.TenantID {
			t.Fatalf("OffboardTenant failed: err=%v archive=%v", err, archive)
		}
	})
}
