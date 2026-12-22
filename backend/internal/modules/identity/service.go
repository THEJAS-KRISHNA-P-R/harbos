package identity

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"log/slog"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/config"
	"github.com/harbouros/backend/internal/db"
	"github.com/harbouros/backend/internal/modules/common"
)

const (
	otpExpiry             = 5 * time.Minute
	otpMaxAttempts        = 5
	otpLockDuration       = 15 * time.Minute
	otpPhoneResendWindow  = 30 * time.Second
	otpPhoneHourlyLimit   = 5
	otpPhoneDailyLimit    = 15
	otpIPHourlyLimit      = 30
	otpPhoneFailLockLimit = 10
	otpPhoneFailLockDur   = 30 * time.Minute
	otpEqualizeMinDur     = 80 * time.Millisecond
	refreshTTL            = 7 * 24 * time.Hour

	genericOTPMessage = "If this number is registered, a verification code has been sent."
)

type Service struct {
	Pools      *db.Pools
	Cfg        config.Config
	Now        func() time.Time
	OnSMSQuota func(sent, capVal int64)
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

func (s *Service) allowDevOTPEcho() bool {
	env := strings.ToLower(strings.TrimSpace(s.Cfg.AppEnv))
	return s.Cfg.OTPDevEcho && (env == "development" || env == "test")
}

func equalizeOTPDuration(start time.Time) {
	if elapsed := time.Since(start); elapsed < otpEqualizeMinDur {
		time.Sleep(otpEqualizeMinDur - elapsed)
	}
}

type OTPRequestResult struct {
	Message     string `json:"message"`
	ChallengeID string `json:"challengeId,omitempty"`
	ExpiresAt   string `json:"expiresAt,omitempty"`
	DevOTP      string `json:"devOtp,omitempty"`
}

// RequestOTP enforces cooldown, per-phone, per-IP, and global daily SMS caps, logs sends,
// and always returns a generic 200 response with equalized timing for unknown/inactive accounts.
func (s *Service) RequestOTP(ctx context.Context, phoneE164 string, clientIP ...string) (OTPRequestResult, error) {
	start := time.Now()
	defer equalizeOTPDuration(start)

	phone := strings.TrimSpace(phoneE164)
	if len(phone) < 8 {
		return OTPRequestResult{}, common.ErrBadRequest("INVALID_PHONE", "Valid E.164 phone number is required")
	}
	ip := "unknown"
	if len(clientIP) > 0 && strings.TrimSpace(clientIP[0]) != "" {
		ip = strings.TrimSpace(clientIP[0])
	}
	now := s.now().UTC()
	today := now.Format("2006-01-02")
	res := OTPRequestResult{
		Message:     genericOTPMessage,
		ChallengeID: common.NewID("otp"),
		ExpiresAt:   common.NowUTCISO(now.Add(otpExpiry)),
	}
	var quotaSent, quotaCap int64

	err := s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		// 1. Check active OTP lockout on this phone (either challenge lock or 10 failures/hr lock).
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
		var recentFailures int
		if err := tx.QueryRow(ctx, `
			SELECT COUNT(*) FROM core.otp_verify_failures
			WHERE phone_e164 = $1 AND failed_at > $2
		`, phone, now.Add(-1*time.Hour)).Scan(&recentFailures); err != nil {
			return err
		}
		if recentFailures >= otpPhoneFailLockLimit {
			return common.ErrTooMany("OTP_PHONE_LOCKED", "Phone temporarily locked due to too many failed verifications")
		}

		// 2. Enforce resend cooldown (30s), per-phone (5/hr, 15/day), per-IP (30/hr).
		var lastSend time.Time
		err = tx.QueryRow(ctx, `
			SELECT sent_at FROM core.otp_send_events
			WHERE phone_e164 = $1 ORDER BY sent_at DESC LIMIT 1
		`, phone).Scan(&lastSend)
		if err == nil && now.Sub(lastSend) < otpPhoneResendWindow {
			return common.ErrTooMany("OTP_COOLDOWN", "Please wait 30 seconds before requesting another OTP")
		}
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}

		var phoneHour, phoneDay, ipHour int
		if err := tx.QueryRow(ctx, `
			SELECT COUNT(*) FROM core.otp_send_events
			WHERE phone_e164 = $1 AND sent_at > $2
		`, phone, now.Add(-1*time.Hour)).Scan(&phoneHour); err != nil {
			return err
		}
		if phoneHour >= otpPhoneHourlyLimit {
			return common.ErrTooMany("OTP_PHONE_HOURLY_LIMIT", "Hourly OTP limit reached for this phone number")
		}
		if err := tx.QueryRow(ctx, `
			SELECT COUNT(*) FROM core.otp_send_events
			WHERE phone_e164 = $1 AND sent_at > $2
		`, phone, now.Add(-24*time.Hour)).Scan(&phoneDay); err != nil {
			return err
		}
		if phoneDay >= otpPhoneDailyLimit {
			return common.ErrTooMany("OTP_PHONE_DAILY_LIMIT", "Daily OTP limit reached for this phone number")
		}
		if err := tx.QueryRow(ctx, `
			SELECT COUNT(*) FROM core.otp_send_events
			WHERE client_ip = $1 AND sent_at > $2
		`, ip, now.Add(-1*time.Hour)).Scan(&ipHour); err != nil {
			return err
		}
		if ipHour >= otpIPHourlyLimit {
			return common.ErrTooMany("OTP_IP_HOURLY_LIMIT", "Hourly OTP limit reached for this IP address")
		}

		// 3. Enforce global daily SMS cap (+ any operator override for today UTC).
		baseCap := s.Cfg.SMSDailyCap
		if baseCap <= 0 {
			baseCap = 500
		}
		var extraQuota int
		err = tx.QueryRow(ctx, `
			SELECT extra_quota FROM core.sms_daily_overrides WHERE override_date = $1::date
		`, today).Scan(&extraQuota)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		effectiveCap := int64(baseCap + extraQuota)
		var sentToday int64
		if err := tx.QueryRow(ctx, `
			SELECT COUNT(*) FROM core.otp_send_events WHERE sent_date = $1::date
		`, today).Scan(&sentToday); err != nil {
			return err
		}
		if sentToday >= effectiveCap {
			quotaSent, quotaCap = sentToday, effectiveCap
			slog.Error("SMS daily cap hard stop reached", "sentToday", sentToday, "cap", effectiveCap, "date", today)
			return common.ErrTooMany("SMS_DAILY_CAP_EXCEEDED", "Daily SMS verification quota exceeded")
		}

		// Always record the send event to prevent enumeration via quota side-channels.
		if _, err := tx.Exec(ctx, `
			INSERT INTO core.otp_send_events (event_id, phone_e164, client_ip, sent_at, sent_date)
			VALUES ($1, $2, $3, $4, $5::date)
		`, common.NewID("osv"), phone, ip, now, today); err != nil {
			return err
		}
		sentToday++
		quotaSent, quotaCap = sentToday, effectiveCap
		if effectiveCap > 0 && sentToday*100 >= effectiveCap*70 {
			slog.Warn("SMS daily quota >= 70% threshold", "sentToday", sentToday, "cap", effectiveCap, "date", today)
		}

		// 4. Lookup user + tenant status silently; unknown/inactive/erased/suspended return generic 200.
		var userID, tenantID, tenantStatus string
		var isActive bool
		var erasedAt *time.Time
		err = tx.QueryRow(ctx, `
			SELECT u.user_id, u.tenant_id, u.is_active, u.erased_at, t.status
			FROM core.users u
			JOIN core.tenants t ON t.tenant_id = u.tenant_id
			WHERE u.phone_e164 = $1
			ORDER BY u.is_active DESC LIMIT 1
		`, phone).Scan(&userID, &tenantID, &isActive, &erasedAt, &tenantStatus)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return nil
			}
			return err
		}
		if !isActive || erasedAt != nil || strings.ToUpper(tenantStatus) == "OFFBOARDED" {
			return nil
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
		challengeID := res.ChallengeID
		expiresAt := now.Add(otpExpiry)

		if _, err := tx.Exec(ctx, `
			INSERT INTO core.otp_challenges (
				challenge_id, phone_e164, code_hash, salt, expires_at, attempts, max_attempts, created_at
			) VALUES ($1, $2, $3, $4, $5, 0, $6, $7)
		`, challengeID, phone, codeHash, salt, expiresAt, otpMaxAttempts, now); err != nil {
			return err
		}

		if s.allowDevOTPEcho() {
			res.DevOTP = otp
		}
		return nil
	})
	if s.OnSMSQuota != nil && quotaCap > 0 {
		s.OnSMSQuota(quotaSent, quotaCap)
	}
	return res, err
}

// OverrideSMSDailyCap adds temporary extra quota for today (UTC) via an audited operator action.
func (s *Service) OverrideSMSDailyCap(ctx context.Context, actorUserID string, extraQuota int, reason string) error {
	if extraQuota < 0 || extraQuota > 100000 || len(strings.TrimSpace(reason)) < 5 {
		return common.ErrBadRequest("INVALID_INPUT", "extraQuota (0..100000) and reason (>= 5 chars) are required")
	}
	today := s.now().UTC().Format("2006-01-02")
	return s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			INSERT INTO core.sms_daily_overrides (override_date, extra_quota, reason, actor_user_id, created_at)
			VALUES ($1::date, $2, $3, $4, $5)
			ON CONFLICT (override_date) DO UPDATE
			SET extra_quota = EXCLUDED.extra_quota,
			    reason = EXCLUDED.reason,
			    actor_user_id = EXCLUDED.actor_user_id,
			    created_at = EXCLUDED.created_at
		`, today, extraQuota, strings.TrimSpace(reason), actorUserID, s.now().UTC())
		return err
	})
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

// VerifyOTP runs inside a single FOR UPDATE transaction. On bad OTP it updates attempts/lockout,
// logs into core.otp_verify_failures (locking phone 30m at 10 failures/hr), and returns nil from
// the tx callback so the increment COMMITS atomically before returning the error.
func (s *Service) VerifyOTP(ctx context.Context, phoneE164, challengeID, otpCode string, clientIP ...string) (TokenPair, error) {
	phone := strings.TrimSpace(phoneE164)
	otpCode = strings.TrimSpace(otpCode)
	if phone == "" || otpCode == "" {
		return TokenPair{}, common.ErrBadRequest("INVALID_INPUT", "phoneE164 and otp are required")
	}
	ip := "unknown"
	if len(clientIP) > 0 && strings.TrimSpace(clientIP[0]) != "" {
		ip = strings.TrimSpace(clientIP[0])
	}
	now := s.now().UTC()
	var out TokenPair
	var otpErr error

	err := s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		// Serialize verification attempts per phone (even across multiple challenges) before counting failures.
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext('otp-verify:' || $1))`, phone); err != nil {
			return err
		}
		// Enforce phone-level 30m lock after >= 10 failed verifications in the past hour.
		var recentFailures int
		if err := tx.QueryRow(ctx, `
			SELECT COUNT(*) FROM core.otp_verify_failures
			WHERE phone_e164 = $1 AND failed_at > $2
		`, phone, now.Add(-1*time.Hour)).Scan(&recentFailures); err != nil {
			return err
		}
		if recentFailures >= otpPhoneFailLockLimit {
			otpErr = common.ErrTooMany("OTP_PHONE_LOCKED", "Phone temporarily locked due to too many failed attempts")
			return nil
		}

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
			if _, err := tx.Exec(ctx, `
				INSERT INTO core.otp_verify_failures (failure_id, phone_e164, client_ip, failed_at)
				VALUES ($1, $2, $3, $4)
			`, common.NewID("ovf"), phone, ip, now); err != nil {
				return err
			}
			if recentFailures+1 >= otpPhoneFailLockLimit {
				otpErr = common.ErrTooMany("OTP_PHONE_LOCKED", "Phone temporarily locked after repeated failed verifications")
				return nil
			}
			if newLock != nil {
				otpErr = common.ErrTooMany("OTP_LOCKED", "OTP locked after maximum failed attempts")
				return nil
			}
			otpErr = common.ErrUnauthorized("OTP_INVALID", "Invalid OTP code")
			return nil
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
	if err != nil {
		return TokenPair{}, err
	}
	if otpErr != nil {
		return TokenPair{}, otpErr
	}
	return out, nil
}

// VerifyStepUpOTP validates and atomically consumes a fresh step-up OTP challenge (created within maxAge, e.g. 5 minutes).
// Failed attempt increments commit atomically before returning an error.
func (s *Service) VerifyStepUpOTP(ctx context.Context, phoneE164, challengeID, otpCode string, maxAge time.Duration) error {
	phone := strings.TrimSpace(phoneE164)
	chID := strings.TrimSpace(challengeID)
	otpCode = strings.TrimSpace(otpCode)
	if phone == "" || chID == "" || otpCode == "" {
		return common.ErrBadRequest("STEP_UP_OTP_REQUIRED", "Fresh OTP challengeId and code are required")
	}
	now := s.now().UTC()
	var stepErr error
	err := s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext('otp-verify:' || $1))`, phone); err != nil {
			return err
		}
		var codeHash, salt string
		var createdAt, expiresAt time.Time
		var attempts, maxAttempts int
		var lockedUntil, consumedAt *time.Time
		err := tx.QueryRow(ctx, `
			SELECT code_hash, salt, created_at, expires_at, attempts, max_attempts, locked_until, consumed_at
			FROM core.otp_challenges
			WHERE challenge_id = $1 AND phone_e164 = $2
			FOR UPDATE
		`, chID, phone).Scan(&codeHash, &salt, &createdAt, &expiresAt, &attempts, &maxAttempts, &lockedUntil, &consumedAt)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				stepErr = common.ErrUnauthorized("STEP_UP_OTP_NOT_FOUND", "Step-up OTP challenge not found")
				return nil
			}
			return err
		}
		if lockedUntil != nil && lockedUntil.After(now) {
			stepErr = common.ErrTooMany("OTP_LOCKED", "OTP temporarily locked due to repeated failed attempts")
			return nil
		}
		if consumedAt != nil {
			stepErr = common.ErrUnauthorized("STEP_UP_OTP_USED", "Step-up OTP challenge already consumed")
			return nil
		}
		if now.After(expiresAt) || now.Sub(createdAt) > maxAge {
			stepErr = common.ErrUnauthorized("STEP_UP_OTP_EXPIRED", "Step-up OTP must be less than 5 minutes old")
			return nil
		}
		if !auth.VerifyOTPChallenge(otpCode, salt, codeHash) {
			nextAttempts := attempts + 1
			var newLock *time.Time
			if nextAttempts >= maxAttempts {
				t := now.Add(otpLockDuration)
				newLock = &t
			}
			if _, err := tx.Exec(ctx, `
				UPDATE core.otp_challenges SET attempts = $1, locked_until = COALESCE($2, locked_until)
				WHERE challenge_id = $3
			`, nextAttempts, newLock, chID); err != nil {
				return err
			}
			stepErr = common.ErrUnauthorized("STEP_UP_OTP_INVALID", "Invalid step-up OTP code")
			return nil
		}
		_, err = tx.Exec(ctx, `UPDATE core.otp_challenges SET consumed_at = $1 WHERE challenge_id = $2`, now, chID)
		return err
	})
	if err != nil {
		return err
	}
	return stepErr
}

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
		revErr := s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
			if _, rErr := tx.Exec(ctx, `UPDATE core.refresh_tokens SET revoked_at = $1 WHERE family_id = $2`, now, replayFamilyID); rErr != nil {
				return rErr
			}
			if _, rErr := tx.Exec(ctx, `UPDATE core.sessions SET revoked_at = $1 WHERE family_id = $2`, now, replayFamilyID); rErr != nil {
				return rErr
			}
			return nil
		})
		if revErr != nil {
			return TokenPair{}, revErr
		}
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
