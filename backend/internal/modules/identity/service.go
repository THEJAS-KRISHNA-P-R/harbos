package identity

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/config"
	"github.com/harbouros/backend/internal/db"
	"github.com/harbouros/backend/internal/modules/common"
)

const (
	otpExpiry       = 5 * time.Minute
	otpMaxAttempts  = 5
	otpLockDuration = 15 * time.Minute
	refreshTTL      = 7 * 24 * time.Hour
)

type Service struct {
	Pools *db.Pools
	Cfg   config.Config
	Now   func() time.Time
}

func NewService(pools *db.Pools, cfg config.Config) *Service {
	return &Service{Pools: pools, Cfg: cfg, Now: time.Now}
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

type OTPRequestResult struct {
	ChallengeID string `json:"challengeId"`
	ExpiresAt   string `json:"expiresAt"`
	DevOTP      string `json:"devOtp,omitempty"`
}

func (s *Service) RequestOTP(ctx context.Context, phoneE164 string) (OTPRequestResult, error) {
	phone := strings.TrimSpace(phoneE164)
	if len(phone) < 8 {
		return OTPRequestResult{}, common.ErrBadRequest("INVALID_PHONE", "Valid E.164 phone number is required")
	}
	now := s.now().UTC()
	var res OTPRequestResult

	err := s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		// Check for active OTP lockout on this phone.
		var lockedUntil *time.Time
		err := tx.QueryRow(ctx, `
			SELECT locked_until FROM core.otp_challenges
			WHERE phone_e164 = $1 AND locked_until IS NOT NULL AND locked_until > $2
			ORDER BY locked_until DESC LIMIT 1
		`, phone, now).Scan(&lockedUntil)
		if err == nil && lockedUntil != nil {
			return common.ErrTooMany("OTP_LOCKED", "OTP temporarily locked due to repeated failed attempts")
		}
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}

		// Verify active user exists for this phone.
		var userID, tenantID string
		var isActive bool
		var erasedAt *time.Time
		err = tx.QueryRow(ctx, `
			SELECT user_id, tenant_id, is_active, erased_at
			FROM core.users
			WHERE phone_e164 = $1
			ORDER BY is_active DESC LIMIT 1
		`, phone).Scan(&userID, &tenantID, &isActive, &erasedAt)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return common.ErrNotFound("USER_NOT_FOUND", "No active operator registered for this phone number")
			}
			return err
		}
		if !isActive || erasedAt != nil {
			return common.ErrForbidden("USER_INACTIVE", "Operator account is deactivated")
		}

		otp, err := auth.GenerateNumericOTP()
		if err != nil {
			return err
		}
		saltBytes := make([]byte, 16)
		if _, err := rand.Read(saltBytes); err != nil {
			return err
		}
		salt := hex.EncodeToString(saltBytes)
		codeHash := auth.HashOTPChallenge(otp, salt)
		challengeID := common.NewID("otp")
		expiresAt := now.Add(otpExpiry)

		if _, err := tx.Exec(ctx, `
			INSERT INTO core.otp_challenges (
				challenge_id, phone_e164, code_hash, salt, expires_at, attempts, max_attempts, created_at
			) VALUES ($1, $2, $3, $4, $5, 0, $6, $7)
		`, challengeID, phone, codeHash, salt, expiresAt, otpMaxAttempts, now); err != nil {
			return err
		}

		res = OTPRequestResult{
			ChallengeID: challengeID,
			ExpiresAt:   common.NowUTCISO(expiresAt),
		}
		// Never leak OTP in production responses.
		if s.Cfg.AppEnv != "production" {
			res.DevOTP = otp
		}
		return nil
	})
	return res, err
}

type TokenPair struct {
	AccessToken  string            `json:"accessToken"`
	RefreshToken string            `json:"refreshToken"`
	ExpiresInSec int               `json:"expiresInSec"`
	User         AuthenticatedUser `json:"user"`
}

type AuthenticatedUser struct {
	UserID          string `json:"userId"`
	TenantID        string `json:"tenantId"`
	Role            string `json:"role"`
	FullName        string `json:"fullName"`
	PhoneE164       string `json:"phoneE164"`
	EntityRefID     string `json:"entityRefId,omitempty"`
	PreferredLocale string `json:"preferredLocale"`
	TenantStatus    string `json:"tenantStatus"`
}

func (s *Service) VerifyOTP(ctx context.Context, phoneE164, challengeID, otpCode string) (TokenPair, error) {
	phone := strings.TrimSpace(phoneE164)
	otpCode = strings.TrimSpace(otpCode)
	if phone == "" || otpCode == "" {
		return TokenPair{}, common.ErrBadRequest("INVALID_INPUT", "phoneE164 and otp are required")
	}
	now := s.now().UTC()
	var out TokenPair

	err := s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		var chID, codeHash, salt string
		var expiresAt time.Time
		var attempts, maxAttempts int
		var lockedUntil, consumedAt *time.Time

		var qErr error
		if strings.TrimSpace(challengeID) != "" {
			qErr = tx.QueryRow(ctx, `
				SELECT challenge_id, code_hash, salt, expires_at, attempts, max_attempts, locked_until, consumed_at
				FROM core.otp_challenges
				WHERE challenge_id = $1 AND phone_e164 = $2
				FOR UPDATE
			`, challengeID, phone).Scan(&chID, &codeHash, &salt, &expiresAt, &attempts, &maxAttempts, &lockedUntil, &consumedAt)
		} else {
			qErr = tx.QueryRow(ctx, `
				SELECT challenge_id, code_hash, salt, expires_at, attempts, max_attempts, locked_until, consumed_at
				FROM core.otp_challenges
				WHERE phone_e164 = $1
				ORDER BY created_at DESC LIMIT 1
				FOR UPDATE
			`, phone).Scan(&chID, &codeHash, &salt, &expiresAt, &attempts, &maxAttempts, &lockedUntil, &consumedAt)
		}
		if qErr != nil {
			if errors.Is(qErr, pgx.ErrNoRows) {
				return common.ErrUnauthorized("OTP_NOT_FOUND", "OTP challenge not found")
			}
			return qErr
		}
		if lockedUntil != nil && lockedUntil.After(now) {
			return common.ErrTooMany("OTP_LOCKED", "OTP temporarily locked due to repeated failed attempts")
		}
		if consumedAt != nil {
			return common.ErrUnauthorized("OTP_ALREADY_USED", "OTP challenge already consumed")
		}
		if now.After(expiresAt) {
			return common.ErrUnauthorized("OTP_EXPIRED", "OTP challenge expired")
		}

		if !auth.VerifyOTPChallenge(otpCode, salt, codeHash) {
			nextAttempts := attempts + 1
			var newLock *time.Time
			if nextAttempts >= maxAttempts {
				t := now.Add(otpLockDuration)
				newLock = &t
			}
			if _, err := tx.Exec(ctx, `
				UPDATE core.otp_challenges
				SET attempts = $1, locked_until = COALESCE($2, locked_until)
				WHERE challenge_id = $3
			`, nextAttempts, newLock, chID); err != nil {
				return err
			}
			if newLock != nil {
				return &otpFailureCommitError{challengeID: chID, appErr: common.ErrTooMany("OTP_LOCKED", "OTP locked after maximum failed attempts")}
			}
			return &otpFailureCommitError{challengeID: chID, appErr: common.ErrUnauthorized("OTP_INVALID", "Invalid OTP code")}
		}

		// Mark consumed single-use
		if _, err := tx.Exec(ctx, `UPDATE core.otp_challenges SET consumed_at = $1 WHERE challenge_id = $2`, now, chID); err != nil {
			return err
		}

		// Load active user & tenant status
		var u AuthenticatedUser
		var entityRef *string
		var isActive bool
		var erasedAt *time.Time
		if err := tx.QueryRow(ctx, `
			SELECT u.user_id, u.tenant_id, u.role, u.full_name, u.phone_e164, u.entity_ref_id,
			       u.preferred_locale, u.is_active, u.erased_at, t.status
			FROM core.users u
			JOIN core.tenants t ON t.tenant_id = u.tenant_id
			WHERE u.phone_e164 = $1
			ORDER BY u.is_active DESC LIMIT 1
		`, phone).Scan(&u.UserID, &u.TenantID, &u.Role, &u.FullName, &u.PhoneE164, &entityRef, &u.PreferredLocale, &isActive, &erasedAt, &u.TenantStatus); err != nil {
			return common.ErrUnauthorized("USER_NOT_FOUND", "Operator not found")
		}
		if !isActive || erasedAt != nil {
			return common.ErrForbidden("USER_INACTIVE", "Operator account is deactivated")
		}
		if entityRef != nil {
			u.EntityRefID = *entityRef
		}

		pair, err := s.issueTokensInTx(ctx, tx, u, "", now)
		if err != nil {
			return err
		}
		out = pair
		return nil
	})
	// If VerifyOTP failed on bad OTP, persist the attempt/lockout increment (since returning err rolls back tx).
	var failErr *otpFailureCommitError
	if errors.As(err, &failErr) {
		_ = s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
			_, _ = tx.Exec(ctx, `
				UPDATE core.otp_challenges
				SET attempts = attempts + 1,
				    locked_until = CASE WHEN attempts + 1 >= max_attempts THEN $2 ELSE locked_until END
				WHERE challenge_id = $1 AND consumed_at IS NULL
			`, failErr.challengeID, now.Add(otpLockDuration))
			return nil
		})
		return TokenPair{}, failErr.appErr
	}
	return out, err
}

type otpFailureCommitError struct {
	challengeID string
	appErr      *common.AppError
}

func (e *otpFailureCommitError) Error() string { return e.appErr.Error() }

func (s *Service) issueTokensInTx(ctx context.Context, tx pgx.Tx, u AuthenticatedUser, familyID string, now time.Time) (TokenPair, error) {
	if familyID == "" {
		familyID = common.NewID("fam")
	}
	rawRefresh := make([]byte, 32)
	if _, err := rand.Read(rawRefresh); err != nil {
		return TokenPair{}, err
	}
	refreshToken := hex.EncodeToString(rawRefresh)
	refreshHash := common.SHA256Hex(refreshToken)
	refreshExp := now.Add(refreshTTL)

	if _, err := tx.Exec(ctx, `
		INSERT INTO core.refresh_tokens (token_hash, user_id, tenant_id, family_id, expires_at, created_at)
		VALUES ($1, $2, $3, $4, $5, $6)
	`, refreshHash, u.UserID, u.TenantID, familyID, refreshExp, now); err != nil {
		return TokenPair{}, err
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO core.sessions (session_id, user_id, tenant_id, refresh_token_hash, family_id, expires_at, created_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7)
	`, common.NewID("ses"), u.UserID, u.TenantID, refreshHash, familyID, refreshExp, now); err != nil {
		return TokenPair{}, err
	}

	accessToken, err := auth.SignAccessJWT(auth.SessionClaims{
		Sub:         u.UserID,
		TenantID:    u.TenantID,
		Role:        u.Role,
		FullName:    u.FullName,
		PhoneE164:   u.PhoneE164,
		EntityRefID: u.EntityRefID,
	}, s.Cfg.JWTSecret, now)
	if err != nil {
		return TokenPair{}, err
	}
	return TokenPair{
		AccessToken:  accessToken,
		RefreshToken: refreshToken,
		ExpiresInSec: int(auth.AccessTTL.Seconds()),
		User:         u,
	}, nil
}

// RefreshSession validates and rotates a refresh token, revoking the entire family on replay.
func (s *Service) RefreshSession(ctx context.Context, refreshToken string) (TokenPair, error) {
	refreshToken = strings.TrimSpace(refreshToken)
	if refreshToken == "" {
		return TokenPair{}, common.ErrUnauthorized("REFRESH_REQUIRED", "Refresh token required")
	}
	now := s.now().UTC()
	hash := common.SHA256Hex(refreshToken)
	var out TokenPair
	var replayFamilyID string

	err := s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		var userID, tenantID, familyID string
		var expiresAt time.Time
		var rotatedAt, revokedAt *time.Time
		err := tx.QueryRow(ctx, `
			SELECT user_id, tenant_id, family_id, expires_at, rotated_at, revoked_at
			FROM core.refresh_tokens
			WHERE token_hash = $1
			FOR UPDATE
		`, hash).Scan(&userID, &tenantID, &familyID, &expiresAt, &rotatedAt, &revokedAt)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return common.ErrUnauthorized("INVALID_REFRESH", "Invalid refresh token")
			}
			return err
		}
		if rotatedAt != nil {
			// Refresh token replay detected -> revoke entire family outside rolled-back tx
			replayFamilyID = familyID
			return common.ErrUnauthorized("REFRESH_REPLAY_DETECTED", "Refresh token reuse detected; session family revoked")
		}
		if revokedAt != nil || now.After(expiresAt) {
			return common.ErrUnauthorized("REFRESH_REVOKED", "Refresh token expired or revoked")
		}
		if _, err := tx.Exec(ctx, `UPDATE core.refresh_tokens SET rotated_at = $1 WHERE token_hash = $2`, now, hash); err != nil {
			return err
		}

		var u AuthenticatedUser
		var entityRef *string
		var isActive bool
		var erasedAt *time.Time
		if err := tx.QueryRow(ctx, `
			SELECT u.user_id, u.tenant_id, u.role, u.full_name, u.phone_e164, u.entity_ref_id,
			       u.preferred_locale, u.is_active, u.erased_at, t.status
			FROM core.users u
			JOIN core.tenants t ON t.tenant_id = u.tenant_id
			WHERE u.user_id = $1
		`, userID).Scan(&u.UserID, &u.TenantID, &u.Role, &u.FullName, &u.PhoneE164, &entityRef, &u.PreferredLocale, &isActive, &erasedAt, &u.TenantStatus); err != nil {
			return common.ErrUnauthorized("USER_NOT_FOUND", "User not found")
		}
		if !isActive || erasedAt != nil {
			return common.ErrForbidden("USER_INACTIVE", "Operator deactivated")
		}
		if entityRef != nil {
			u.EntityRefID = *entityRef
		}
		pair, err := s.issueTokensInTx(ctx, tx, u, familyID, now)
		if err != nil {
			return err
		}
		out = pair
		return nil
	})
	if replayFamilyID != "" {
		_ = s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
			_, _ = tx.Exec(ctx, `UPDATE core.refresh_tokens SET revoked_at = $1 WHERE family_id = $2`, now, replayFamilyID)
			_, _ = tx.Exec(ctx, `UPDATE core.sessions SET revoked_at = $1 WHERE family_id = $2`, now, replayFamilyID)
			return nil
		})
	}
	return out, err
}

// Logout revokes active sessions for the user and marks sessions_revoked_at so existing JWTs fail immediately.
func (s *Service) Logout(ctx context.Context, userID string) error {
	now := s.now().UTC()
	return s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `UPDATE core.refresh_tokens SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL`, now, userID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE core.sessions SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL`, now, userID); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `UPDATE core.users SET sessions_revoked_at = $1 WHERE user_id = $2`, common.NowUTCISO(now), userID)
		return err
	})
}

// LiveSessionState validates a parsed JWT's subject against live DB state (deactivation, session revocation, tenant status).
type LiveSessionState struct {
	Active          bool
	RevokedBefore   *time.Time
	TenantStatus    string
	LiveRole        string
	LiveEntityRefID string
}

func (s *Service) CheckLiveSession(ctx context.Context, userID string) (LiveSessionState, error) {
	var st LiveSessionState
	err := s.Pools.WithPlatform(ctx, true, func(tx pgx.Tx) error {
		var isActive bool
		var erasedAt *time.Time
		var revokedAtStr, entityRef *string
		err := tx.QueryRow(ctx, `
			SELECT u.is_active, u.erased_at, u.sessions_revoked_at, u.role, u.entity_ref_id, t.status
			FROM core.users u
			JOIN core.tenants t ON t.tenant_id = u.tenant_id
			WHERE u.user_id = $1
		`, userID).Scan(&isActive, &erasedAt, &revokedAtStr, &st.LiveRole, &entityRef, &st.TenantStatus)
		if err != nil {
			return err
		}
		st.Active = isActive && erasedAt == nil
		if entityRef != nil {
			st.LiveEntityRefID = *entityRef
		}
		if revokedAtStr != nil && strings.TrimSpace(*revokedAtStr) != "" {
			if parsed, pErr := time.Parse(time.RFC3339Nano, *revokedAtStr); pErr == nil {
				st.RevokedBefore = &parsed
			}
		}
		return nil
	})
	return st, err
}
