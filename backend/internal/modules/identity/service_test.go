package identity_test

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/harbouros/backend/internal/rbac"
	"github.com/harbouros/backend/internal/testkit"
)

func TestIdentityOTPLockoutClearRefreshRotationAndLogout(t *testing.T) {
	env := testkit.NewEnv(t)
	h := env.SeedStandardHarbour("identity-harbour", "IDH")
	ctx := context.Background()

	t.Run("rejects invalid phone and unknown user", func(t *testing.T) {
		for _, tc := range []struct {
			name  string
			phone string
			want  int
		}{
			{"empty", "", http.StatusBadRequest},
			{"missing_plus", "919810000001", http.StatusBadRequest},
			{"unknown_number", "+919999999999", http.StatusNotFound},
		} {
			t.Run(tc.name, func(t *testing.T) {
				_, err := env.Identity.RequestOTP(ctx, tc.phone)
				testkit.AssertAppErr(t, err, tc.want, "")
			})
		}
	})

	t.Run("locks out after 5 bad OTP attempts and unlocks via admin ClearOTPLockout", func(t *testing.T) {
		req, err := env.Identity.RequestOTP(ctx, h.Accountant1.PhoneE164)
		if err != nil || req.ChallengeID == "" || req.DevOTP == "" {
			t.Fatalf("RequestOTP failed: err=%v res=%+v", err, req)
		}
		for i := 0; i < 5; i++ {
			_, err := env.Identity.VerifyOTP(ctx, h.Accountant1.PhoneE164, req.ChallengeID, "000000")
			if i < 4 {
				testkit.AssertAppErr(t, err, http.StatusUnauthorized, "")
			} else {
				testkit.AssertAppErr(t, err, http.StatusTooManyRequests, "")
			}
		}
		// Even requesting a fresh OTP while locked out fails with 429
		_, err = env.Identity.RequestOTP(ctx, h.Accountant1.PhoneE164)
		testkit.AssertAppErr(t, err, http.StatusTooManyRequests, "")

		// Harbour Admin clears lockout -> next OTP login succeeds
		if err := env.Tenancy.ClearOTPLockout(ctx, h.Tenant.TenantID, h.AdminClaims.Sub, rbac.RoleHarbourAdmin, h.Accountant1.Sub); err != nil {
			t.Fatalf("ClearOTPLockout failed: %v", err)
		}
		req2, err := env.Identity.RequestOTP(ctx, h.Accountant1.PhoneE164)
		if err != nil {
			t.Fatalf("RequestOTP after clear failed: %v", err)
		}
		pair, err := env.Identity.VerifyOTP(ctx, h.Accountant1.PhoneE164, req2.ChallengeID, req2.DevOTP)
		if err != nil || pair.AccessToken == "" || pair.RefreshToken == "" {
			t.Fatalf("VerifyOTP after clear failed: err=%v pair=%+v", err, pair)
		}

		// Refresh rotation invalidates old refresh token
		env.Clock.Advance(5 * time.Minute)
		rotated, err := env.Identity.RefreshSession(ctx, pair.RefreshToken)
		if err != nil || rotated.AccessToken == "" || rotated.RefreshToken == pair.RefreshToken {
			t.Fatalf("RefreshSession failed: err=%v rotated=%+v", err, rotated)
		}
		// Replay of rotated refresh token must fail
		_, err = env.Identity.RefreshSession(ctx, pair.RefreshToken)
		testkit.AssertAppErr(t, err, http.StatusUnauthorized, "")

		// Logout revokes live sessions
		if err := env.Identity.Logout(ctx, h.Accountant1.Sub); err != nil {
			t.Fatalf("Logout failed: %v", err)
		}
		_, err = env.Identity.RefreshSession(ctx, rotated.RefreshToken)
		testkit.AssertAppErr(t, err, http.StatusUnauthorized, "")

		live, err := env.Identity.CheckLiveSession(ctx, h.Accountant1.Sub)
		if err != nil || !live.Active || live.RevokedBefore == nil {
			t.Fatalf("expected RevokedBefore timestamp after logout, got err=%v state=%+v", err, live)
		}
	})
}
