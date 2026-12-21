package auction

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/modules/common"
	"github.com/harbouros/backend/internal/rbac"
)

const (
	DefaultLeaseTTLSec       = 90
	DefaultLeaseHeartbeatSec = 30
)

type LeaseResult struct {
	SessionID      string `json:"sessionId"`
	LeaderDeviceID string `json:"leaderDeviceId"`
	FencingToken   int    `json:"fencingToken"`
	LeaseExpiresAt string `json:"leaseExpiresAt"`
	HeartbeatSec   int    `json:"heartbeatSec"`
	Action         string `json:"action"` // ACQUIRED | RENEWED | TAKEOVER
}

type LeaseRequest struct {
	SessionID      string
	DeviceID       string
	LeaseTTLSec    int
	ExpectedToken  int
	ForceTakeover  bool
	HeartbeatSec   int
}

// AcquireOrRenewLease manages DB-backed auction session fencing leases inside one FOR UPDATE transaction:
//   - Renew: same leader device, unexpired lease, matching token (when supplied) -> keeps token, extends expiry.
//   - Acquire: expired lease -> increments fencing_token + 1 for any eligible user.
//   - Force takeover: unexpired lease held by another device -> HARBOUR_ADMIN only, audited, fencing_token + 1.
func (s *Service) AcquireOrRenewLease(ctx context.Context, claims auth.SessionClaims, req LeaseRequest) (LeaseResult, error) {
	sessionID := strings.TrimSpace(req.SessionID)
	deviceID := strings.TrimSpace(req.DeviceID)
	if sessionID == "" || deviceID == "" {
		return LeaseResult{}, common.ErrBadRequest("INVALID_LEASE_REQUEST", "sessionId and deviceId are required")
	}
	ttlSec := req.LeaseTTLSec
	if ttlSec <= 0 {
		ttlSec = DefaultLeaseTTLSec
	}
	if ttlSec < 15 || ttlSec > 3600 {
		return LeaseResult{}, common.ErrBadRequest("INVALID_LEASE_TTL", "leaseTtlSec must be between 15 and 3600")
	}
	heartbeatSec := req.HeartbeatSec
	if heartbeatSec <= 0 || heartbeatSec >= ttlSec {
		heartbeatSec = DefaultLeaseHeartbeatSec
		if heartbeatSec >= ttlSec {
			heartbeatSec = ttlSec / 3
		}
	}

	now := s.now().UTC()
	newExpiry := now.Add(time.Duration(ttlSec) * time.Second)
	newExpiryISO := common.NowUTCISO(newExpiry)
	var out LeaseResult

	err := s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}

		var status, curDevice, curExpiryStr string
		var curToken int
		err = tx.QueryRow(ctx, `
			SELECT status, COALESCE(leader_device_id, ''), fencing_token, COALESCE(lease_expires_at, '')
			FROM auction.sessions
			WHERE session_id = $1 AND tenant_id = $2
			FOR UPDATE
		`, sessionID, claims.TenantID).Scan(&status, &curDevice, &curToken, &curExpiryStr)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return common.ErrNotFound("SESSION_NOT_FOUND", "Auction session not found")
			}
			return err
		}
		if status != "OPEN" {
			return common.ErrConflict("SESSION_NOT_OPEN", "Cannot acquire or renew lease on a closed session")
		}

		expired := true
		if curExpiryStr != "" {
			if parsed, pErr := time.Parse(time.RFC3339Nano, curExpiryStr); pErr == nil {
				expired = now.After(parsed)
			}
		}

		// Case 1: Renew by current holder while lease is unexpired and token matches.
		if !expired && curDevice == deviceID && !req.ForceTakeover {
			if req.ExpectedToken > 0 && req.ExpectedToken != curToken {
				return common.ErrConflict("STALE_FENCING_TOKEN", "Lease token does not match current session token")
			}
			if _, err := tx.Exec(ctx, `
				UPDATE auction.sessions
				SET lease_expires_at = $1
				WHERE session_id = $2 AND tenant_id = $3
			`, newExpiryISO, sessionID, claims.TenantID); err != nil {
				return err
			}
			out = LeaseResult{
				SessionID:      sessionID,
				LeaderDeviceID: deviceID,
				FencingToken:   curToken,
				LeaseExpiresAt: newExpiryISO,
				HeartbeatSec:   heartbeatSec,
				Action:         "RENEWED",
			}
			return nil
		}

		// Case 2: Unexpired lease held by another device -> HARBOUR_ADMIN force takeover only.
		if !expired && curDevice != deviceID {
			if !req.ForceTakeover {
				return common.ErrConflict("LEASE_HELD_BY_ANOTHER_LEADER", "Auction session lease is currently held by another active leader")
			}
			if claims.Role != string(rbac.RoleHarbourAdmin) {
				return common.ErrForbidden("TAKEOVER_FORBIDDEN", "Only HARBOUR_ADMIN may force-takeover an unexpired auction session lease")
			}
			nextToken := curToken + 1
			if _, err := tx.Exec(ctx, `
				UPDATE auction.sessions
				SET leader_device_id = $1, fencing_token = $2, lease_expires_at = $3
				WHERE session_id = $4 AND tenant_id = $5
			`, deviceID, nextToken, newExpiryISO, sessionID, claims.TenantID); err != nil {
				return err
			}
			if err := common.WriteAudit(ctx, tx, claims.TenantID, claims.Sub, claims.Role, "AUCTION_LEASE_FORCE_TAKEOVER", "SESSION", sessionID, map[string]any{
				"previousLeader": curDevice,
				"newLeader":      deviceID,
				"previousToken":  curToken,
				"fencingToken":   nextToken,
				"leaseExpiresAt": newExpiryISO,
			}, now); err != nil {
				return err
			}
			out = LeaseResult{
				SessionID:      sessionID,
				LeaderDeviceID: deviceID,
				FencingToken:   nextToken,
				LeaseExpiresAt: newExpiryISO,
				HeartbeatSec:   heartbeatSec,
				Action:         "TAKEOVER",
			}
			return nil
		}

		// Case 3: Expired lease (or forceTakeover requested on own expired lease) -> acquire with token + 1.
		nextToken := curToken + 1
		if _, err := tx.Exec(ctx, `
			UPDATE auction.sessions
			SET leader_device_id = $1, fencing_token = $2, lease_expires_at = $3
			WHERE session_id = $4 AND tenant_id = $5
		`, deviceID, nextToken, newExpiryISO, sessionID, claims.TenantID); err != nil {
			return err
		}
		if err := common.WriteAudit(ctx, tx, claims.TenantID, claims.Sub, claims.Role, "AUCTION_LEASE_ACQUIRED", "SESSION", sessionID, map[string]any{
			"previousLeader": curDevice,
			"newLeader":      deviceID,
			"previousToken":  curToken,
			"fencingToken":   nextToken,
			"leaseExpiresAt": newExpiryISO,
		}, now); err != nil {
			return err
		}
		out = LeaseResult{
			SessionID:      sessionID,
			LeaderDeviceID: deviceID,
			FencingToken:   nextToken,
			LeaseExpiresAt: newExpiryISO,
			HeartbeatSec:   heartbeatSec,
			Action:         "ACQUIRED",
		}
		return nil
	})
	return out, err
}
