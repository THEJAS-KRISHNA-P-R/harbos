package httpserver

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/config"
	"github.com/harbouros/backend/internal/db"
	"github.com/harbouros/backend/internal/modules/auction"
	"github.com/harbouros/backend/internal/modules/billing"
	"github.com/harbouros/backend/internal/modules/bonuses"
	"github.com/harbouros/backend/internal/modules/common"
	"github.com/harbouros/backend/internal/modules/grants"
	"github.com/harbouros/backend/internal/modules/identity"
	"github.com/harbouros/backend/internal/modules/ledger"
	"github.com/harbouros/backend/internal/modules/lots"
	"github.com/harbouros/backend/internal/modules/masterdata"
	"github.com/harbouros/backend/internal/modules/notifications"
	"github.com/harbouros/backend/internal/modules/payments"
	"github.com/harbouros/backend/internal/modules/payouts"
	"github.com/harbouros/backend/internal/modules/reports"
	"github.com/harbouros/backend/internal/modules/tenancy"
	"github.com/harbouros/backend/internal/observability"
	"github.com/harbouros/backend/internal/pdf"
	"github.com/harbouros/backend/internal/rbac"
	"github.com/harbouros/backend/internal/sse"
)

type Server struct {
	Cfg           config.Config
	Pools         *db.Pools
	Matrix        *rbac.Matrix
	Metrics       *observability.MetricsRegistry
	Reporter      observability.ErrorReporter
	Hub           *sse.Hub
	Identity      *identity.Service
	Tenancy       *tenancy.Service
	Masterdata    *masterdata.Service
	Lots          *lots.Service
	Ledger        *ledger.Service
	Auction       *auction.Service
	Payouts       *payouts.Service
	Payments      *payments.Service
	Bonuses       *bonuses.Service
	Notifications *notifications.Service
	Billing       *billing.Service
	Reports       *reports.Service
	Grants        *grants.Service
	Now           func() time.Time
	mux           *http.ServeMux
	cache         *ttlSingleflightCache
	apiLimiter    *ipRateLimiter
	authLimiter   *ipRateLimiter
	startedAt     time.Time
}

func New(cfg config.Config, pools *db.Pools, reporter observability.ErrorReporter) *Server {
	if reporter == nil {
		reporter = observability.NoopErrorReporter{}
	}
	hub := sse.NewHub(time.Duration(cfg.SSEHeartbeatSeconds)*time.Second, 256)
	s := &Server{
		Cfg:           cfg,
		Pools:         pools,
		Matrix:        rbac.DefaultMatrix(),
		Metrics:       observability.NewMetricsRegistry(),
		Reporter:      reporter,
		Hub:           hub,
		Identity:      identity.NewService(pools, cfg),
		Tenancy:       tenancy.NewService(pools),
		Masterdata:    masterdata.NewService(pools),
		Lots:          lots.NewService(pools, cfg.QRSigningSecret),
		Ledger:        ledger.NewService(pools),
		Auction:       auction.NewService(pools, hub),
		Payouts:       payouts.NewService(pools, cfg.AppEncryptionKey),
		Payments:      payments.NewService(pools, cfg),
		Bonuses:       bonuses.NewService(pools),
		Notifications: notifications.NewService(pools, cfg, nil),
		Billing:       billing.NewService(pools),
		Reports:       reports.NewService(pools),
		Now:           time.Now,
		mux:           http.NewServeMux(),
		cache:         newTTLCache(time.Now),
		apiLimiter:    newIPRateLimiter(600, 150, time.Now),
		authLimiter:   newIPRateLimiter(120, 60, time.Now),
		startedAt:     time.Now().UTC(),
	}
	s.Grants = grants.NewService(pools, s.Identity, s.Notifications)
	s.Payments.OnAmountMismatch = s.Metrics.IncWebhookAmountMismatch
	s.Identity.OnSMSQuota = s.Metrics.SetSMSQuota
	hub.SetRemoteCacheInvalidator(s.cache.InvalidatePrefix)
	s.registerRoutes()
	return s
}

// SetClock allows deterministic clock injection across all services (e.g. Dutch clock skew & grace period tests).
func (s *Server) SetClock(fn func() time.Time) {
	s.Now = fn
	s.Identity.Now = fn
	s.Tenancy.Now = fn
	s.Masterdata.Now = fn
	s.Lots.Now = fn
	s.Ledger.Now = fn
	s.Auction.Now = fn
	s.Payouts.Now = fn
	s.Payments.Now = fn
	s.Bonuses.Now = fn
	s.Notifications.Now = fn
	s.Billing.Now = fn
	s.Reports.Now = fn
	if s.Grants != nil {
		s.Grants.Now = fn
	}
	if s.cache != nil {
		s.cache.now = fn
	}
	if s.apiLimiter != nil {
		s.apiLimiter.now = fn
	}
	if s.authLimiter != nil {
		s.authLimiter.now = fn
	}
}

func (s *Server) invalidateTenantCache(tenantID string) {
	if tenantID == "" {
		return
	}
	prefix := "tenant:" + tenantID + ":"
	if s.cache != nil {
		s.cache.InvalidatePrefix(prefix)
	}
	if s.Hub != nil {
		s.Hub.PublishCacheInvalidation(prefix)
	}
}

func (s *Server) invalidatePlatformTenantsCache() {
	if s.cache != nil {
		s.cache.InvalidateKey("platform:tenants")
	}
	if s.Hub != nil {
		s.Hub.PublishCacheInvalidation("platform:tenants")
	}
}

func (s *Server) invalidateSessionCache(userID string) {
	if userID == "" {
		return
	}
	key := "session:" + userID
	if s.cache != nil {
		s.cache.InvalidateKey(key)
	}
	if s.Hub != nil {
		s.Hub.PublishCacheInvalidation(key)
	}
}

func (s *Server) Handler() http.Handler {
	return s.hardeningAndObservabilityMiddleware(
		s.rateLimitMiddleware(
			gzipMiddleware(s.mux),
		),
	)
}

func (s *Server) applySecurityHeaders(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("Referrer-Policy", "strict-origin-when-cross-origin")
	w.Header().Set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()")
	w.Header().Set("Cross-Origin-Opener-Policy", "same-origin")
	csp := "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'self';"
	if s.Cfg.AppEnv == "production" {
		w.Header().Set("Strict-Transport-Security", "max-age=63072000; includeSubDomains")
		csp += " upgrade-insecure-requests;"
	}
	w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
	w.Header().Set("Content-Security-Policy", csp)
	if strings.HasPrefix(r.URL.Path, "/api/") {
		w.Header().Set("Cache-Control", "no-store")
	}
}

func (s *Server) serveCachedJSON(w http.ResponseWriter, r *http.Request, key string, ttl time.Duration, load func(context.Context) (any, error)) {
	val, err := s.cache.GetOrLoad(r.Context(), key, ttl, func(ctx context.Context) (any, error) {
		body, lErr := load(ctx)
		if lErr != nil {
			return nil, lErr
		}
		raw, mErr := json.Marshal(body)
		if mErr != nil {
			return nil, mErr
		}
		return bootstrapSnapshot{
			JSONBytes: raw,
			ETag:      `W/"` + common.SHA256Hex(string(raw))[:20] + `"`,
		}, nil
	})
	if err != nil {
		s.respond(w, r, http.StatusOK, nil, err)
		return
	}
	snap := val.(bootstrapSnapshot)
	w.Header().Set("Cache-Control", "private, no-cache")
	w.Header().Set("Vary", "Authorization, Accept-Encoding")
	w.Header().Set("ETag", snap.ETag)
	if ifNoneMatchMatches(r.Header.Get("If-None-Match"), snap.ETag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	writeRawJSON(w, http.StatusOK, snap.JSONBytes)
}

func (s *Server) registerRoutes() {
	// Health
	s.mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "service": "harbouros-go-api"})
	})
	s.mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		if s.Pools != nil && s.Pools.App != nil {
			ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
			defer cancel()
			if err := s.Pools.App.Ping(ctx); err != nil {
				writeJSON(w, http.StatusServiceUnavailable, map[string]any{"status": "degraded", "error": "database unreachable"})
				return
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "service": "harbouros-go-api"})
	})

	// --- Identity & Auth ---
	s.mux.HandleFunc("POST /api/v1/auth/otp/request", s.guarded("POST", "/api/v1/auth/otp/request", func(w http.ResponseWriter, r *http.Request, _ *auth.SessionClaims) {
		var body struct {
			PhoneE164 string `json:"phoneE164"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		res, err := s.Identity.RequestOTP(r.Context(), body.PhoneE164, clientIP(r, s.Cfg.TrustProxy))
		s.respond(w, r, http.StatusOK, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/auth/otp/verify", s.guarded("POST", "/api/v1/auth/otp/verify", func(w http.ResponseWriter, r *http.Request, _ *auth.SessionClaims) {
		var body struct {
			PhoneE164   string `json:"phoneE164"`
			ChallengeID string `json:"challengeId"`
			OTP         string `json:"otp"`
			OTPCode     string `json:"otpCode"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		otpVal := strings.TrimSpace(body.OTP)
		if otpVal == "" {
			otpVal = strings.TrimSpace(body.OTPCode)
		}
		res, err := s.Identity.VerifyOTP(r.Context(), body.PhoneE164, body.ChallengeID, otpVal, clientIP(r, s.Cfg.TrustProxy))
		if err == nil {
			s.setRefreshCookie(w, res.RefreshToken)
		}
		s.respond(w, r, http.StatusOK, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/auth/refresh", s.guarded("POST", "/api/v1/auth/refresh", func(w http.ResponseWriter, r *http.Request, _ *auth.SessionClaims) {
		var body struct {
			RefreshToken string `json:"refreshToken"`
		}
		_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&body)
		tok := strings.TrimSpace(body.RefreshToken)
		if tok == "" {
			if c, err := r.Cookie("harbouros_refresh"); err == nil {
				tok = strings.TrimSpace(c.Value)
			}
		}
		res, err := s.Identity.RefreshSession(r.Context(), tok)
		if err == nil {
			s.setRefreshCookie(w, res.RefreshToken)
		}
		s.respond(w, r, http.StatusOK, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/auth/logout", s.guarded("POST", "/api/v1/auth/logout", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		err := s.Identity.Logout(r.Context(), claims.Sub)
		s.invalidateSessionCache(claims.Sub)
		s.clearRefreshCookie(w)
		s.respond(w, r, http.StatusOK, map[string]any{"loggedOut": true}, err)
	}))
	s.mux.HandleFunc("GET /api/v1/auth/me", s.guarded("GET", "/api/v1/auth/me", func(w http.ResponseWriter, _ *http.Request, claims *auth.SessionClaims) {
		writeJSON(w, http.StatusOK, map[string]any{
			"userId": claims.Sub, "tenantId": claims.TenantID, "role": claims.Role,
			"fullName": claims.FullName, "phoneE164": claims.PhoneE164, "entityRefId": claims.EntityRefID,
		})
	}))

	// --- Bootstrap, Metrics & SSE ---
	s.mux.HandleFunc("GET /api/v1/bootstrap", s.guarded("GET", "/api/v1/bootstrap", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		if rbac.Role(claims.Role) == rbac.RoleSuperAdmin {
			// Never cache SUPER_ADMIN bootstrap: access grants are checked live on every request
			// so revocation takes effect on the very next HTTP call.
			grantID := ""
			if s.Grants != nil && s.Pools != nil && s.Pools.Platform != nil {
				if gid, gErr := s.Grants.CheckActiveGrant(r.Context(), claims.TenantID, claims.Sub, rbac.GrantDataRead); gErr == nil {
					grantID = gid
				}
			}
			if grantID == "" {
				shell, err := s.buildShellBootstrapForSuperAdmin(r.Context(), *claims)
				w.Header().Set("Cache-Control", "no-store")
				s.respond(w, r, http.StatusOK, shell, err)
				return
			}
			gCtx := common.WithGrantContext(r.Context(), common.GrantContext{
				GrantID:   grantID,
				ActorID:   claims.Sub,
				ActorRole: claims.Role,
			})
			snap, err := s.buildFullBootstrapCached(gCtx, *claims)
			if err != nil {
				s.respond(w, r, http.StatusOK, nil, err)
				return
			}
			w.Header().Set("Cache-Control", "no-store")
			writeRawJSON(w, http.StatusOK, snap.JSONBytes)
			return
		}
		cacheKey := "tenant:" + claims.TenantID + ":boot:" + claims.Role
		if claims.Role == string(rbac.RoleFishermanBoatOwner) {
			cacheKey += ":" + claims.EntityRefID
		}
		val, err := s.cache.GetOrLoad(r.Context(), cacheKey, 2*time.Second, func(ctx context.Context) (any, error) {
			return s.buildFullBootstrapCached(ctx, *claims)
		})
		if err != nil {
			s.respond(w, r, http.StatusOK, nil, err)
			return
		}
		snap := val.(bootstrapSnapshot)
		w.Header().Set("Cache-Control", "private, no-cache")
		w.Header().Set("Vary", "Authorization, Accept-Encoding")
		w.Header().Set("ETag", snap.ETag)
		if ifNoneMatchMatches(r.Header.Get("If-None-Match"), snap.ETag) {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		writeRawJSON(w, http.StatusOK, snap.JSONBytes)
	}))
	s.mux.HandleFunc("GET /api/v1/metrics", s.guarded("GET", "/api/v1/metrics", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		s.Metrics.SetSSEClients(s.Hub.ClientCountsByTenant())
		if s.Pools != nil {
			st := s.Pools.Stats()
			s.Metrics.SetDBPool(st.TotalConns, st.IdleConns, st.AcquiredConns, st.MaxConns)
		}
		if strings.Contains(r.Header.Get("Accept"), "application/json") || r.URL.Query().Get("format") == "json" {
			payload := s.buildObservabilityMetricsJSON(r.Context(), claims)
			writeJSON(w, http.StatusOK, payload)
			return
		}
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(s.Metrics.RenderPrometheus()))
	}))
	s.mux.HandleFunc("GET /api/v1/events/stream", s.guarded("GET", "/api/v1/events/stream", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		floorID := strings.TrimSpace(r.URL.Query().Get("floorId"))
		s.Hub.ServeStream(w, r, claims.TenantID, floorID)
	}))

	// --- Tenants & Operators ---
	s.mux.HandleFunc("GET /api/v1/tenants", s.guarded("GET", "/api/v1/tenants", func(w http.ResponseWriter, r *http.Request, _ *auth.SessionClaims) {
		s.serveCachedJSON(w, r, "platform:tenants", 15*time.Second, func(ctx context.Context) (any, error) {
			tenants, err := s.Tenancy.ListTenants(ctx)
			if err != nil {
				return nil, err
			}
			return map[string]any{"tenants": tenants}, nil
		})
	}))
	s.mux.HandleFunc("POST /api/v1/tenants", s.guarded("POST", "/api/v1/tenants", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in tenancy.CreateTenantInput
		if !decodeJSON(w, r, &in) {
			return
		}
		res, err := s.Tenancy.CreateTenant(r.Context(), claims.Sub, in)
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/tenants/{tenantId}/suspend", s.guarded("POST", "/api/v1/tenants/{tenantId}/suspend", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			Reason string `json:"reason"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		res, err := s.Tenancy.SuspendTenant(r.Context(), claims.Sub, r.PathValue("tenantId"), body.Reason)
		s.respond(w, r, http.StatusOK, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/tenants/{tenantId}/reactivate", s.guarded("POST", "/api/v1/tenants/{tenantId}/reactivate", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		res, err := s.Tenancy.ReactivateTenant(r.Context(), claims.Sub, r.PathValue("tenantId"))
		s.respond(w, r, http.StatusOK, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/tenants/{tenantId}/offboard", s.guarded("POST", "/api/v1/tenants/{tenantId}/offboard", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			Reason string `json:"reason"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		res, err := s.Tenancy.OffboardTenant(r.Context(), claims.Sub, r.PathValue("tenantId"), body.Reason)
		s.respond(w, r, http.StatusOK, res, err)
	}))
	s.mux.HandleFunc("GET /api/v1/tenants/{tenantId}/export", s.guarded("GET", "/api/v1/tenants/{tenantId}/export", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		targetTenantID := r.PathValue("tenantId")
		res, err := s.Tenancy.ExportTenantData(r.Context(), targetTenantID)
		if err == nil && s.Pools != nil && s.Pools.Platform != nil {
			if aErr := s.Pools.WithPlatform(r.Context(), false, func(tx pgx.Tx) error {
				return common.WriteAudit(r.Context(), tx, targetTenantID, claims.Sub, claims.Role, "DATA_EXPORTED", "TENANT_EXPORT", targetTenantID, map[string]any{
					"scope": "FULL_TENANT_EXPORT",
				}, s.Now().UTC())
			}); aErr != nil {
				slog.Warn("audit_tenant_export_failed", "tenantId", targetTenantID, "error", aErr)
			}
		}
		s.respond(w, r, http.StatusOK, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/tenants/{tenantId}/users", s.guarded("POST", "/api/v1/tenants/{tenantId}/users", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in tenancy.CreateOperatorInput
		if !decodeJSON(w, r, &in) {
			return
		}
		res, err := s.Tenancy.CreateOperator(r.Context(), claims.TenantID, claims.Sub, rbac.Role(claims.Role), r.PathValue("tenantId"), in)
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("GET /api/v1/operators", s.guarded("GET", "/api/v1/operators", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		res, err := s.Tenancy.ListOperators(r.Context(), claims.TenantID, r.URL.Query().Get("search"))
		s.respond(w, r, http.StatusOK, map[string]any{"operators": res}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/operators", s.guarded("POST", "/api/v1/operators", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in tenancy.CreateOperatorInput
		if !decodeJSON(w, r, &in) {
			return
		}
		res, err := s.Tenancy.CreateOperator(r.Context(), claims.TenantID, claims.Sub, rbac.Role(claims.Role), claims.TenantID, in)
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("PATCH /api/v1/operators/{userId}", s.guarded("PATCH", "/api/v1/operators/{userId}", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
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
	s.mux.HandleFunc("POST /api/v1/operators/{userId}/revoke-sessions", s.guarded("POST", "/api/v1/operators/{userId}/revoke-sessions", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		targetID := r.PathValue("userId")
		err := s.Tenancy.RevokeOperatorSessions(r.Context(), claims.TenantID, claims.Sub, rbac.Role(claims.Role), targetID)
		if err == nil {
			s.invalidateSessionCache(targetID)
		}
		s.respond(w, r, http.StatusOK, map[string]any{"revoked": true}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/operators/{userId}/clear-otp-lockout", s.guarded("POST", "/api/v1/operators/{userId}/clear-otp-lockout", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		err := s.Tenancy.ClearOTPLockout(r.Context(), claims.TenantID, claims.Sub, rbac.Role(claims.Role), r.PathValue("userId"))
		s.respond(w, r, http.StatusOK, map[string]any{"cleared": true}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/operators/{userId}/supervisor-pin", s.guarded("POST", "/api/v1/operators/{userId}/supervisor-pin", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			Pin string `json:"pin"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		err := s.Tenancy.SetSupervisorPIN(r.Context(), claims.TenantID, claims.Sub, rbac.Role(claims.Role), r.PathValue("userId"), body.Pin)
		s.respond(w, r, http.StatusOK, map[string]any{"updated": true}, err)
	}))

	// --- Masterdata ---
	s.mux.HandleFunc("POST /api/v1/societies", s.guarded("POST", "/api/v1/societies", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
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
	s.mux.HandleFunc("GET /api/v1/species", s.guarded("GET", "/api/v1/species", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		s.serveCachedJSON(w, r, "tenant:"+claims.TenantID+":species", 5*time.Second, func(ctx context.Context) (any, error) {
			species, err := s.Masterdata.ListSpecies(ctx, claims.TenantID)
			if err != nil {
				return nil, err
			}
			return map[string]any{"species": species}, nil
		})
	}))
	s.mux.HandleFunc("POST /api/v1/species", s.guarded("POST", "/api/v1/species", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in masterdata.CreateSpeciesInput
		if !decodeJSON(w, r, &in) {
			return
		}
		res, err := s.Masterdata.CreateSpecies(r.Context(), claims.TenantID, claims.Sub, claims.Role, in)
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/fishermen", s.guarded("POST", "/api/v1/fishermen", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in masterdata.CreateFishermanInput
		if !decodeJSON(w, r, &in) {
			return
		}
		if strings.TrimSpace(in.CoopSocietyID) == "" {
			if socID, socErr := s.ensureDefaultSocietyID(r.Context(), *claims); socErr == nil {
				in.CoopSocietyID = socID
			}
		}
		res, err := s.Masterdata.CreateFisherman(r.Context(), claims.TenantID, claims.Sub, claims.Role, in)
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/vessels", s.guarded("POST", "/api/v1/vessels", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in masterdata.CreateVesselInput
		if !decodeJSON(w, r, &in) {
			return
		}
		res, err := s.Masterdata.CreateVessel(r.Context(), claims.TenantID, claims.Sub, claims.Role, in)
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/buyers", s.guarded("POST", "/api/v1/buyers", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in masterdata.CreateBuyerInput
		if !decodeJSON(w, r, &in) {
			return
		}
		res, err := s.Masterdata.CreateBuyer(r.Context(), claims.TenantID, claims.Sub, claims.Role, in)
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/auctioneer-licences", s.guarded("POST", "/api/v1/auctioneer-licences", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in masterdata.CreateLicenceInput
		if !decodeJSON(w, r, &in) {
			return
		}
		res, err := s.Masterdata.CreateAuctioneerLicence(r.Context(), claims.TenantID, claims.Sub, claims.Role, in)
		s.respond(w, r, http.StatusCreated, res, err)
	}))

	// --- Lots & Lifecycle ---
	s.mux.HandleFunc("GET /api/v1/lots", s.guarded("GET", "/api/v1/lots", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		q := r.URL.Query()
		lim, _ := strconv.Atoi(q.Get("limit"))
		res, err := s.Lots.ListLots(r.Context(), *claims, q.Get("status"), q.Get("businessDate"), q.Get("cursor"), lim)
		s.respond(w, r, http.StatusOK, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/lots", s.guarded("POST", "/api/v1/lots", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in lots.WeighLotInput
		if !decodeJSON(w, r, &in) {
			return
		}
		res, err := s.Lots.WeighLot(r.Context(), *claims, in)
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/lots/{lotId}/inspect", s.guarded("POST", "/api/v1/lots/{lotId}/inspect", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in lots.InspectLotInput
		if !decodeJSON(w, r, &in) {
			return
		}
		res, err := s.Lots.InspectLot(r.Context(), *claims, r.PathValue("lotId"), in)
		s.respond(w, r, http.StatusOK, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/lots/{lotId}/void/request", s.guarded("POST", "/api/v1/lots/{lotId}/void/request", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			Reason string `json:"reason"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		res, err := s.Lots.RequestVoidLot(r.Context(), *claims, r.PathValue("lotId"), body.Reason)
		s.respond(w, r, http.StatusOK, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/lots/{lotId}/void/approve", s.guarded("POST", "/api/v1/lots/{lotId}/void/approve", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		res, err := s.Lots.ApproveVoidLot(r.Context(), *claims, r.PathValue("lotId"))
		s.respond(w, r, http.StatusOK, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/lots/{lotId}/withdraw", s.guarded("POST", "/api/v1/lots/{lotId}/withdraw", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			Reason string `json:"reason"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		res, err := s.Lots.WithdrawLot(r.Context(), *claims, r.PathValue("lotId"), body.Reason)
		s.respond(w, r, http.StatusOK, res, err)
	}))
	s.mux.HandleFunc("PATCH /api/v1/lots/{lotId}/weight", s.guarded("PATCH", "/api/v1/lots/{lotId}/weight", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			NewNetGrams int64  `json:"newNetGrams"`
			Reason      string `json:"reason"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		res, err := s.Lots.CorrectWeight(r.Context(), *claims, r.PathValue("lotId"), body.NewNetGrams, body.Reason)
		s.respond(w, r, http.StatusOK, res, err)
	}))

	// --- Multi-Floor Auction & Allocation ---
	s.mux.HandleFunc("GET /api/v1/auction/floors", s.guarded("GET", "/api/v1/auction/floors", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		s.serveCachedJSON(w, r, "tenant:"+claims.TenantID+":floors", 3*time.Second, func(ctx context.Context) (any, error) {
			floors, err := s.Auction.ListFloors(ctx, claims.TenantID)
			if err != nil {
				return nil, err
			}
			return map[string]any{"floors": floors}, nil
		})
	}))
	s.mux.HandleFunc("POST /api/v1/auction/floors", s.guarded("POST", "/api/v1/auction/floors", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in auction.CreateFloorInput
		if !decodeJSON(w, r, &in) {
			return
		}
		res, err := s.Auction.CreateFloor(r.Context(), *claims, in)
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/auction/floors/{floorId}/active-lot", s.guarded("POST", "/api/v1/auction/floors/{floorId}/active-lot", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			LotID       string `json:"lotId"`
			AuctionMode string `json:"auctionMode"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		res, err := s.Auction.SetActiveLot(r.Context(), *claims, r.PathValue("floorId"), body.LotID, body.AuctionMode)
		s.respond(w, r, http.StatusOK, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/auction/floor/bids", s.guarded("POST", "/api/v1/auction/floor/bids", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in auction.PlaceBidInput
		if !decodeJSON(w, r, &in) {
			return
		}
		res, err := s.Auction.PlaceBid(r.Context(), *claims, in)
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/auction/floor/dutch/start", s.guarded("POST", "/api/v1/auction/floor/dutch/start", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in auction.StartDutchInput
		if !decodeJSON(w, r, &in) {
			return
		}
		if strings.TrimSpace(in.FloorID) == "" {
			if floors, fErr := s.Auction.ListFloors(r.Context(), claims.TenantID); fErr == nil && len(floors) > 0 {
				in.FloorID = floors[0].FloorID
			}
		}
		res, err := s.Auction.StartDutchClock(r.Context(), *claims, in)
		if err != nil {
			s.respond(w, r, http.StatusOK, nil, err)
			return
		}
		if live, lErr := s.buildLiveAuctionFloorView(r.Context(), claims.TenantID, res.FloorID); lErr == nil {
			s.respond(w, r, http.StatusOK, live, nil)
			return
		}
		s.respond(w, r, http.StatusOK, res, nil)
	}))
	s.mux.HandleFunc("POST /api/v1/auction/floor/dutch/stop", s.guarded("POST", "/api/v1/auction/floor/dutch/stop", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in auction.StopDutchInput
		if !decodeJSON(w, r, &in) {
			return
		}
		if strings.TrimSpace(in.FloorID) == "" {
			if floors, fErr := s.Auction.ListFloors(r.Context(), claims.TenantID); fErr == nil && len(floors) > 0 {
				in.FloorID = floors[0].FloorID
			}
		}
		res, err := s.Auction.StopDutchClock(r.Context(), *claims, in)
		if err != nil {
			s.respond(w, r, http.StatusCreated, nil, err)
			return
		}
		enriched, eErr := s.enrichDutchStopResponse(r.Context(), claims.TenantID, res)
		s.respond(w, r, http.StatusCreated, enriched, eErr)
	}))
	s.mux.HandleFunc("POST /api/v1/lots/{lotId}/allocate", s.guarded("POST", "/api/v1/lots/{lotId}/allocate", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			auction.AllocateLotInput
			BoxesRequested int `json:"boxesRequested"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		in := body.AllocateLotInput
		if in.BoxesAllocated <= 0 && body.BoxesRequested > 0 {
			in.BoxesAllocated = body.BoxesRequested
		}
		if in.IdempotencyKey == "" {
			in.IdempotencyKey = strings.TrimSpace(r.Header.Get("Idempotency-Key"))
		}
		res, err := s.Auction.AllocateLot(r.Context(), *claims, r.PathValue("lotId"), in)
		status := http.StatusCreated
		if err == nil && res.IdempotentReplay {
			status = http.StatusOK
		}
		s.respond(w, r, status, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/auction/sessions/{sessionId}/close", s.guarded("POST", "/api/v1/auction/sessions/{sessionId}/close", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		res, err := s.Auction.CloseSession(r.Context(), *claims, r.PathValue("sessionId"))
		s.respond(w, r, http.StatusOK, res, err)
	}))

	// --- Ledger ---
	s.mux.HandleFunc("GET /api/v1/ledger/verify", s.guarded("GET", "/api/v1/ledger/verify", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		res, err := s.Ledger.VerifyChain(r.Context(), claims.TenantID)
		if err == nil {
			s.Metrics.SetLedgerVerify(res.Verified, s.Now().Unix())
		}
		s.respond(w, r, http.StatusOK, res, err)
	}))
	s.mux.HandleFunc("GET /api/v1/ledger/journals", s.guarded("GET", "/api/v1/ledger/journals", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		lim, _ := strconv.Atoi(r.URL.Query().Get("limit"))
		res, err := s.Ledger.ListJournals(r.Context(), claims.TenantID, r.URL.Query().Get("cursor"), lim)
		s.respond(w, r, http.StatusOK, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/ledger/reversals", s.guarded("POST", "/api/v1/ledger/reversals", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			OriginalJournalID   string `json:"originalJournalId"`
			SecondAuthorizerID  string `json:"secondAuthorizerId"`
			SecondAuthorizerPIN string `json:"secondAuthorizerPin"`
			ReasonNote          string `json:"reasonNote"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		jid, err := s.Ledger.ExecuteDualKeyReversal(r.Context(), *claims, body.OriginalJournalID, body.SecondAuthorizerID, body.SecondAuthorizerPIN, body.ReasonNote, r.Header.Get("Idempotency-Key"))
		s.respond(w, r, http.StatusCreated, map[string]any{"compensatingJournalId": jid}, err)
	}))

	// --- Beneficiary Bank Accounts (AES-256-GCM + Two-Person KYC) & Payouts ---
	s.mux.HandleFunc("POST /api/v1/beneficiaries/bank-accounts", s.guarded("POST", "/api/v1/beneficiaries/bank-accounts", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in payouts.RegisterBankAccountInput
		if !decodeJSON(w, r, &in) {
			return
		}
		res, err := s.Payouts.RegisterBankAccount(r.Context(), *claims, in)
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/beneficiaries/bank-accounts/{bankAccountId}/verify", s.guarded("POST", "/api/v1/beneficiaries/bank-accounts/{bankAccountId}/verify", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			Method                string `json:"method"`
			ProviderValidationRef string `json:"providerValidationRef"`
			Notes                 string `json:"notes"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		res, err := s.Payouts.VerifyBankAccount(r.Context(), *claims, r.PathValue("bankAccountId"), body.Method, body.ProviderValidationRef, body.Notes)
		s.respond(w, r, http.StatusOK, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/payout-batches", s.guarded("POST", "/api/v1/payout-batches", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			BeneficiaryKind  string   `json:"beneficiaryKind"`
			BeneficiaryTypes []string `json:"beneficiaryTypes"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		kind := strings.TrimSpace(body.BeneficiaryKind)
		if kind == "" && len(body.BeneficiaryTypes) > 0 {
			kind = strings.TrimSpace(body.BeneficiaryTypes[0])
		}
		res, err := s.Payouts.GeneratePayoutBatch(r.Context(), *claims, kind, r.Header.Get("Idempotency-Key"))
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("GET /api/v1/payout-batches/{batchId}/file", s.guarded("GET", "/api/v1/payout-batches/{batchId}/file", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		batchID := r.PathValue("batchId")
		format := r.URL.Query().Get("format")
		filename, ct, body, err := s.Payouts.ExportPayoutFile(r.Context(), *claims, batchID, format)
		if err != nil {
			s.respond(w, r, http.StatusOK, nil, err)
			return
		}
		if s.Pools != nil && s.Pools.App != nil {
			if aErr := s.Pools.WithTenant(r.Context(), claims.TenantID, false, func(tx pgx.Tx) error {
				return common.WriteAudit(r.Context(), tx, claims.TenantID, claims.Sub, claims.Role, "DATA_EXPORTED", "PAYOUT_FILE", batchID, map[string]any{
					"format": format, "filename": filename,
				}, s.Now().UTC())
			}); aErr != nil {
				slog.Warn("audit_payout_file_export_failed", "tenantId", claims.TenantID, "error", aErr)
			}
		}
		w.Header().Set("Content-Type", ct)
		w.Header().Set("Content-Disposition", `attachment; filename="`+filename+`"`)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(body))
	}))
	s.mux.HandleFunc("POST /api/v1/payout-batches/{batchId}/reconcile-items", s.guarded("POST", "/api/v1/payout-batches/{batchId}/reconcile-items", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			Items []struct {
				ItemID        string `json:"itemId"`
				Status        string `json:"status"`
				BankUTR       string `json:"bankUtr"`
				FailureReason string `json:"failureReason"`
				Reason        string `json:"reason"`
			} `json:"items"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		items := make([]payouts.ReconcileItemInput, 0, len(body.Items))
		for _, it := range body.Items {
			reason := strings.TrimSpace(it.FailureReason)
			if reason == "" {
				reason = strings.TrimSpace(it.Reason)
			}
			items = append(items, payouts.ReconcileItemInput{
				ItemID:        it.ItemID,
				Status:        it.Status,
				BankUTR:       it.BankUTR,
				FailureReason: reason,
			})
		}
		res, err := s.Payouts.ReconcileItems(r.Context(), *claims, r.PathValue("batchId"), items)
		s.respond(w, r, http.StatusOK, res, err)
	}))

	// --- Payments & HMAC-Verified Webhooks ---
	s.mux.HandleFunc("POST /api/v1/payments/intents", s.guarded("POST", "/api/v1/payments/intents", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in payments.CreateIntentInput
		if !decodeJSON(w, r, &in) {
			return
		}
		res, err := s.Payments.CreatePaymentIntent(r.Context(), *claims, in)
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/webhooks/payments/razorpay", s.guarded("POST", "/api/v1/webhooks/payments/razorpay", func(w http.ResponseWriter, r *http.Request, _ *auth.SessionClaims) {
		raw, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": map[string]string{"code": "READ_ERROR", "message": "Unable to read webhook body"}})
			return
		}
		res, err := s.Payments.HandleRazorpayWebhook(r.Context(), raw, r.Header.Get("X-Razorpay-Signature"))
		if err == nil && s.cache != nil {
			s.cache.InvalidatePrefix("tenant:")
		}
		status := http.StatusCreated
		if err == nil && (res.Idempotent || res.Status == "FAILED_AMOUNT_MISMATCH") {
			status = http.StatusOK
		}
		s.respond(w, r, status, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/webhooks/bank-nodal", s.guarded("POST", "/api/v1/webhooks/bank-nodal", func(w http.ResponseWriter, r *http.Request, _ *auth.SessionClaims) {
		raw, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": map[string]string{"code": "READ_ERROR", "message": "Unable to read webhook body"}})
			return
		}
		tsHdr := r.Header.Get("X-Bank-Timestamp")
		if tsHdr == "" {
			tsHdr = r.Header.Get("X-HarbourOS-Timestamp")
		}
		res, err := s.Payments.HandleBankNodalWebhook(r.Context(), raw, r.Header.Get("X-HarbourOS-Signature"), tsHdr)
		if err == nil && s.cache != nil {
			s.cache.InvalidatePrefix("tenant:")
		}
		status := http.StatusCreated
		if err == nil && res.Idempotent {
			status = http.StatusOK
		}
		s.respond(w, r, status, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/webhooks/reprocess/{webhookEventId}", s.guarded("POST", "/api/v1/webhooks/reprocess/{webhookEventId}", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			Note string `json:"note"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		res, err := s.Payments.ReprocessQuarantinedWebhook(r.Context(), *claims, r.PathValue("webhookEventId"), body.Note)
		s.respond(w, r, http.StatusOK, res, err)
	}))
	s.mux.HandleFunc("GET /api/v1/payments/reconciliation", s.guarded("GET", "/api/v1/payments/reconciliation", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		lim, _ := strconv.Atoi(r.URL.Query().Get("limit"))
		isSuper := claims.Role == string(rbac.RoleSuperAdmin)
		tid := claims.TenantID
		if isSuper && r.URL.Query().Get("all") == "true" {
			tid = ""
		}
		runs, err := s.Payments.ListReconciliationRuns(r.Context(), tid, isSuper, lim)
		s.respond(w, r, http.StatusOK, map[string]any{"runs": runs}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/admin/sms-quota/override", s.guarded("POST", "/api/v1/admin/sms-quota/override", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			ExtraQuota int    `json:"extraQuota"`
			Reason     string `json:"reason"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		err := s.Identity.OverrideSMSDailyCap(r.Context(), claims.Sub, body.ExtraQuota, body.Reason)
		s.respond(w, r, http.StatusOK, map[string]any{"updated": err == nil, "extraQuota": body.ExtraQuota}, err)
	}))

	// --- Fisher Bonus Escrow Annual Release ---
	s.mux.HandleFunc("POST /api/v1/bonus-releases", s.guarded("POST", "/api/v1/bonus-releases", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			ReleaseLabel string `json:"releaseLabel"`
			ReleaseYear  int    `json:"releaseYear"`
			ReleaseMonth int    `json:"releaseMonth"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		res, err := s.Bonuses.InitiateRelease(r.Context(), *claims, body.ReleaseLabel, body.ReleaseYear, body.ReleaseMonth, r.Header.Get("Idempotency-Key"))
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/bonus-releases/{releaseId}/approve", s.guarded("POST", "/api/v1/bonus-releases/{releaseId}/approve", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			ApprovalNote string `json:"approvalNote"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		res, err := s.Bonuses.ApproveRelease(r.Context(), *claims, r.PathValue("releaseId"), body.ApprovalNote)
		s.respond(w, r, http.StatusOK, res, err)
	}))
	s.mux.HandleFunc("GET /api/v1/bonus-releases/{releaseId}/report", s.guarded("GET", "/api/v1/bonus-releases/{releaseId}/report", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		releaseID := r.PathValue("releaseId")
		res, err := s.Bonuses.GetStatutoryReport(r.Context(), claims.TenantID, releaseID)
		if err == nil && s.Pools != nil && s.Pools.App != nil {
			if aErr := s.Pools.WithTenant(r.Context(), claims.TenantID, false, func(tx pgx.Tx) error {
				return common.WriteAudit(r.Context(), tx, claims.TenantID, claims.Sub, claims.Role, "DATA_EXPORTED", "BONUS_RELEASE_REPORT", releaseID, map[string]any{}, s.Now().UTC())
			}); aErr != nil {
				slog.Warn("audit_bonus_report_export_failed", "tenantId", claims.TenantID, "error", aErr)
			}
		}
		s.respond(w, r, http.StatusOK, res, err)
	}))

	// --- DLT Notification Templates ---
	s.mux.HandleFunc("GET /api/v1/notification-templates", s.guarded("GET", "/api/v1/notification-templates", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		s.serveCachedJSON(w, r, "tenant:"+claims.TenantID+":notif_templates", 30*time.Second, func(ctx context.Context) (any, error) {
			templates, err := s.Notifications.ListTemplates(ctx, claims.TenantID)
			if err != nil {
				return nil, err
			}
			return map[string]any{"templates": templates}, nil
		})
	}))
	s.mux.HandleFunc("POST /api/v1/notification-templates", s.guarded("POST", "/api/v1/notification-templates", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in notifications.UpsertTemplateInput
		if !decodeJSON(w, r, &in) {
			return
		}
		res, err := s.Notifications.UpsertTemplate(r.Context(), *claims, in)
		s.respond(w, r, http.StatusCreated, res, err)
	}))

	// --- GST Documents, PDF & GSTR-1 ---
	s.mux.HandleFunc("POST /api/v1/gst-documents/from-allocation/{allocationId}", s.guarded("POST", "/api/v1/gst-documents/from-allocation/{allocationId}", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		res, err := s.Billing.IssueFromAllocation(r.Context(), *claims, r.PathValue("allocationId"))
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("GET /api/v1/gst-documents/{documentId}/pdf", s.guarded("GET", "/api/v1/gst-documents/{documentId}/pdf", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		filename, pdfBytes, err := s.Billing.RenderDocumentPDF(r.Context(), *claims, r.PathValue("documentId"))
		if err != nil {
			s.respond(w, r, http.StatusOK, nil, err)
			return
		}
		digestHex, sigHex := pdf.SignPayload(pdfBytes, s.Cfg.QRSigningSecret)
		w.Header().Set("Content-Type", "application/pdf")
		w.Header().Set("Content-Disposition", `attachment; filename="`+filename+`"`)
		w.Header().Set("X-HarbourOS-PDF-Digest", digestHex)
		w.Header().Set("X-HarbourOS-PDF-Signature", sigHex)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(pdfBytes)
	}))
	s.mux.HandleFunc("GET /api/v1/gst-documents/gstr1", s.guarded("GET", "/api/v1/gst-documents/gstr1", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		month := r.URL.Query().Get("billingMonth")
		csvBody, err := s.Billing.ExportGSTR1CSV(r.Context(), claims.TenantID, month)
		if err != nil {
			s.respond(w, r, http.StatusOK, nil, err)
			return
		}
		if s.Pools != nil && s.Pools.App != nil {
			if aErr := s.Pools.WithTenant(r.Context(), claims.TenantID, false, func(tx pgx.Tx) error {
				return common.WriteAudit(r.Context(), tx, claims.TenantID, claims.Sub, claims.Role, "DATA_EXPORTED", "GSTR1_CSV", month, map[string]any{
					"billingMonth": month,
				}, s.Now().UTC())
			}); aErr != nil {
				slog.Warn("audit_gstr1_export_failed", "tenantId", claims.TenantID, "error", aErr)
			}
		}
		w.Header().Set("Content-Type", "text/csv; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="GSTR1_`+month+`.csv"`)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(csvBody))
	}))

	// --- Mode A SaaS Billing ---
	s.mux.HandleFunc("PATCH /api/v1/saas/tenants/{tenantId}/subscription", s.guarded("PATCH", "/api/v1/saas/tenants/{tenantId}/subscription", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var in billing.UpdateSubscriptionInput
		if !decodeJSON(w, r, &in) {
			return
		}
		res, err := s.Billing.UpdateSubscription(r.Context(), claims.Sub, r.PathValue("tenantId"), in)
		s.respond(w, r, http.StatusOK, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/saas/tenants/{tenantId}/invoices", s.guarded("POST", "/api/v1/saas/tenants/{tenantId}/invoices", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			BillingMonth string `json:"billingMonth"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		res, err := s.Billing.GenerateMonthlySaaSInvoice(r.Context(), claims.Sub, r.PathValue("tenantId"), body.BillingMonth)
		s.respond(w, r, http.StatusCreated, res, err)
	}))
	s.mux.HandleFunc("POST /api/v1/saas/invoices/{saasInvoiceId}/mark-paid", s.guarded("POST", "/api/v1/saas/invoices/{saasInvoiceId}/mark-paid", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		var body struct {
			PaymentRef string `json:"paymentRef"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		tid, err := s.Billing.MarkSaaSInvoicePaid(r.Context(), claims.Sub, r.PathValue("saasInvoiceId"), body.PaymentRef)
		s.respond(w, r, http.StatusOK, map[string]any{"paid": true, "tenantId": tid}, err)
	}))
	s.mux.HandleFunc("POST /api/v1/saas/tenants/{tenantId}/enforce-grace", s.guarded("POST", "/api/v1/saas/tenants/{tenantId}/enforce-grace", func(w http.ResponseWriter, r *http.Request, _ *auth.SessionClaims) {
		st, err := s.Billing.EnforceGracePeriod(r.Context(), r.PathValue("tenantId"))
		s.respond(w, r, http.StatusOK, map[string]any{"status": st}, err)
	}))

	// --- Business-Day Reports (<=92 days, paginated JSON + streaming CSV) ---
	s.mux.HandleFunc("GET /api/v1/reports/sales", s.guarded("GET", "/api/v1/reports/sales", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		q := r.URL.Query()
		lim, _ := strconv.Atoi(q.Get("limit"))
		res, err := s.Reports.GetSalesReport(r.Context(), *claims, q.Get("from"), q.Get("to"), q.Get("cursor"), lim)
		s.respond(w, r, http.StatusOK, res, err)
	}))
	s.mux.HandleFunc("GET /api/v1/reports/sales.csv", s.guarded("GET", "/api/v1/reports/sales.csv", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		q := r.URL.Query()
		// Validate date range in memory before streaming headers (no extra DB query).
		if err := s.Reports.ValidateDateRange(q.Get("from"), q.Get("to")); err != nil {
			s.respond(w, r, http.StatusOK, nil, err)
			return
		}
		w.Header().Set("Content-Type", "text/csv; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="sales_`+q.Get("from")+`_`+q.Get("to")+`.csv"`)
		w.WriteHeader(http.StatusOK)
		if err := s.Reports.StreamSalesReportCSV(r.Context(), *claims, q.Get("from"), q.Get("to"), w); err != nil {
			slog.Warn("stream_sales_csv_failed", "tenantId", claims.TenantID, "userId", claims.Sub, "error", err)
		}
		if s.Pools != nil && s.Pools.App != nil {
			if aErr := s.Pools.WithTenant(r.Context(), claims.TenantID, false, func(tx pgx.Tx) error {
				return common.WriteAudit(r.Context(), tx, claims.TenantID, claims.Sub, claims.Role, "DATA_EXPORTED", "REPORT", "sales.csv", map[string]any{
					"from": q.Get("from"), "to": q.Get("to"),
				}, s.Now().UTC())
			}); aErr != nil {
				slog.Warn("audit_sales_csv_export_failed", "tenantId", claims.TenantID, "error", aErr)
			}
		}
	}))

	// Frontend SPA compatibility routes (strictly RBAC-enforced)
	s.registerFrontendRoutes()

	// Default-deny catch-all for any unmapped API route (never falls through to SPA HTML)
	s.mux.HandleFunc("/api/", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusNotFound, map[string]any{
			"error": map[string]string{"code": "NOT_FOUND", "message": "API route not found"},
		})
	})

	// Static React + Vite PWA serving (distroless production single-binary mode)
	s.mux.HandleFunc("/", s.serveStaticSPA)
}

func (s *Server) serveStaticSPA(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/api/") {
		writeJSON(w, http.StatusNotFound, map[string]any{
			"error": map[string]string{"code": "NOT_FOUND", "message": "API route not found"},
		})
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{
			"error": map[string]string{"code": "METHOD_NOT_ALLOWED", "message": "Method not allowed"},
		})
		return
	}
	staticDir := strings.TrimSpace(s.Cfg.StaticDir)
	if staticDir == "" {
		writeJSON(w, http.StatusNotFound, map[string]any{
			"error": map[string]string{"code": "NOT_FOUND", "message": "Not found"},
		})
		return
	}
	absRoot, err := filepath.Abs(staticDir)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	indexPath := filepath.Join(absRoot, "index.html")
	if _, err := os.Stat(indexPath); err != nil {
		writeJSON(w, http.StatusNotFound, map[string]any{
			"error": map[string]string{"code": "NOT_FOUND", "message": "Not found"},
		})
		return
	}

	cleaned := filepath.Clean("/" + r.URL.Path)
	rel := strings.TrimPrefix(cleaned, "/")
	if rel != "" {
		candidate := filepath.Join(absRoot, filepath.FromSlash(rel))
		if strings.HasPrefix(candidate, absRoot+string(filepath.Separator)) {
			if info, statErr := os.Stat(candidate); statErr == nil && !info.IsDir() {
				if strings.HasPrefix(cleaned, "/assets/") {
					w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
				} else if cleaned == "/sw.js" || cleaned == "/manifest.webmanifest" {
					w.Header().Set("Cache-Control", "no-cache")
				} else if strings.HasSuffix(cleaned, ".png") || strings.HasSuffix(cleaned, ".svg") || strings.HasSuffix(cleaned, ".ico") || strings.HasSuffix(cleaned, ".webp") {
					w.Header().Set("Cache-Control", "public, max-age=86400")
				}
				http.ServeFile(w, r, candidate)
				return
			}
		}
	}

	w.Header().Set("Cache-Control", "no-cache")
	http.ServeFile(w, r, indexPath)
}

func isSuspendedWriteAllowed(pattern string) bool {
	switch pattern {
	case "/api/v1/auth/logout", "/api/v1/auth/profile", "/api/v1/auth/locale", "/api/v1/privacy/export":
		return true
	default:
		return false
	}
}

func isEntityParameterizedPattern(pattern string) bool {
	return strings.Contains(pattern, "{buyerId}") ||
		strings.Contains(pattern, "{fishermanId}") ||
		strings.Contains(pattern, "{documentId}")
}

func (s *Server) guarded(method, pattern string, next func(http.ResponseWriter, *http.Request, *auth.SessionClaims)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var claims *auth.SessionClaims
		var role rbac.Role
		authenticated := false
		tenantStatus := "ACTIVE"

		if hdr := strings.TrimSpace(r.Header.Get("Authorization")); strings.HasPrefix(hdr, "Bearer ") {
			token := strings.TrimSpace(strings.TrimPrefix(hdr, "Bearer "))
			if parsed, err := auth.VerifyAccessJWT(token, s.Cfg.JWTSecret, s.Now(), nil); err == nil {
				// Validate live session revocation & user active status (short 2s singleflight cache,
				// immediately invalidated on logout, role change, deactivation, or session revoke).
				if s.Pools != nil && s.Pools.Platform != nil {
					val, lErr := s.cache.GetOrLoad(r.Context(), "session:"+parsed.Sub, 2*time.Second, func(ctx context.Context) (any, error) {
						return s.Identity.CheckLiveSession(ctx, parsed.Sub)
					})
					if lErr == nil {
						live := val.(identity.LiveSessionState)
						if live.Active && (live.RevokedBefore == nil || parsed.IatMs >= live.RevokedBefore.UnixMilli()) {
							parsed.Role = live.LiveRole
							parsed.EntityRefID = live.LiveEntityRefID
							tenantStatus = strings.ToUpper(strings.TrimSpace(live.TenantStatus))
							claims = &parsed
							role = rbac.Role(parsed.Role)
							authenticated = true
						}
					}
				} else {
					claims = &parsed
					role = rbac.Role(parsed.Role)
					authenticated = true
				}
			}
		}

		decision := s.Matrix.Authorize(method, pattern, role, authenticated, s.Cfg.DemoMode)
		switch decision {
		case rbac.DenyNotFoundDemoDisabled, rbac.DenyUnmappedRoute:
			writeJSON(w, http.StatusNotFound, map[string]any{"error": map[string]string{"code": "NOT_FOUND", "message": "Not found"}})
			return
		case rbac.DenyUnauthenticated:
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": map[string]string{"code": "UNAUTHORIZED", "message": "Authentication required"}})
			return
		case rbac.DenyForbiddenRole:
			writeJSON(w, http.StatusForbidden, map[string]any{"error": map[string]string{"code": "FORBIDDEN", "message": "Role not permitted"}})
			return
		}

		// Central lifecycle enforcement for authenticated non-SUPER_ADMIN callers.
		if authenticated && claims != nil && role != rbac.RoleSuperAdmin {
			if tenantStatus == "OFFBOARDED" {
				writeJSON(w, http.StatusForbidden, map[string]any{"error": map[string]string{"code": "TENANT_OFFBOARDED", "message": "Tenant is offboarded"}})
				return
			}
			if tenantStatus == "SUSPENDED" && method != http.MethodGet && method != http.MethodHead && !isSuspendedWriteAllowed(pattern) {
				writeJSON(w, http.StatusForbidden, map[string]any{"error": map[string]string{"code": "TENANT_SUSPENDED", "message": "Tenant is suspended (read-only and export only)"}})
				return
			}
			if rbac.IsEntityBoundRole(role) && claims.EntityRefID == "" && isEntityParameterizedPattern(pattern) {
				writeJSON(w, http.StatusForbidden, map[string]any{"error": map[string]string{"code": "ENTITY_BINDING_MISSING", "message": "Entity-bound account is missing entity reference binding"}})
				return
			}
		}

		// Time-boxed, tenant-approved operator access grant enforcement (no break-glass).
		// Checks live PostgreSQL state on every request; never cached or stored in JWTs.
		req := r
		if authenticated && claims != nil {
			gc := common.GrantContext{ActorID: claims.Sub, ActorRole: claims.Role}
			if role == rbac.RoleSuperAdmin {
				if policy, ok := s.Matrix.PolicyFor(method, pattern); ok && policy.GrantScope != rbac.GrantNone {
					targetTenantID := strings.TrimSpace(r.PathValue("tenantId"))
					if targetTenantID == "" {
						targetTenantID = claims.TenantID
					}
					grantID, okErr := s.requireGrantForSuperAdmin(r.Context(), pattern, targetTenantID, claims.Sub, policy.GrantScope)
					if okErr != nil {
						s.respond(w, r, http.StatusForbidden, nil, okErr)
						return
					}
					gc.GrantID = grantID
				}
			}
			req = r.WithContext(common.WithGrantContext(r.Context(), gc))
		}

		if method != http.MethodGet && method != http.MethodHead {
			mutRec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
			next(mutRec, req, claims)
			// Only invalidate caches when a mutation actually succeeded (< 400), avoiding
			// cross-instance pg_notify cache-flush storms on 400/403/409 rejections.
			if mutRec.status < 400 {
				if claims != nil && claims.TenantID != "" {
					s.invalidateTenantCache(claims.TenantID)
				}
				if strings.HasPrefix(pattern, "/api/v1/tenants") || strings.HasPrefix(pattern, "/api/v1/saas") || pattern == "/api/v1/setup/bootstrap" {
					s.invalidatePlatformTenantsCache()
				}
			}
			return
		}
		next(w, req, claims)
	}
}

func (s *Server) respond(w http.ResponseWriter, r *http.Request, okStatus int, body any, err error) {
	if err == nil {
		writeJSON(w, okStatus, body)
		return
	}
	if ae, ok := common.AsAppError(err); ok {
		writeJSON(w, ae.Status, map[string]any{
			"error": map[string]any{"code": ae.Code, "message": ae.Message},
		})
		return
	}
	s.Reporter.CaptureException(r.Context(), err, map[string]string{"path": r.URL.Path, "method": r.Method})
	writeJSON(w, http.StatusInternalServerError, map[string]any{
		"error": map[string]string{"code": "INTERNAL_ERROR", "message": "Internal server error"},
	})
}


type statusRecorder struct {
	http.ResponseWriter
	status      int
	wroteHeader bool
}

func (r *statusRecorder) WriteHeader(code int) {
	if !r.wroteHeader {
		r.status = code
		r.wroteHeader = true
	}
	r.ResponseWriter.WriteHeader(code)
}

func (r *statusRecorder) Write(p []byte) (int, error) {
	if !r.wroteHeader {
		r.wroteHeader = true
	}
	return r.ResponseWriter.Write(p)
}

func (r *statusRecorder) Flush() {
	if f, ok := r.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (r *statusRecorder) Unwrap() http.ResponseWriter {
	return r.ResponseWriter
}

var jsonBufPool = sync.Pool{
	New: func() any {
		b := new(bytes.Buffer)
		b.Grow(1024)
		return b
	},
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	buf := jsonBufPool.Get().(*bytes.Buffer)
	buf.Reset()
	defer func() {
		if buf.Cap() <= 1<<20 { // avoid retaining giant buffers in pool
			buf.Reset()
			jsonBufPool.Put(buf)
		}
	}()
	enc := json.NewEncoder(buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(body); err != nil {
		slog.Warn("json_encode_failed", "error", err)
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Content-Length", strconv.Itoa(buf.Len()))
	w.WriteHeader(status)
	if _, err := w.Write(buf.Bytes()); err != nil {
		slog.Debug("json_write_failed", "error", err)
	}
}

func writeRawJSON(w http.ResponseWriter, status int, raw []byte) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Content-Length", strconv.Itoa(len(raw)))
	w.WriteHeader(status)
	if _, err := w.Write(raw); err != nil {
		slog.Debug("raw_json_write_failed", "error", err)
	}
}

func ifNoneMatchMatches(headerVal, etag string) bool {
	if headerVal == "" || etag == "" {
		return false
	}
	if strings.TrimSpace(headerVal) == "*" {
		return true
	}
	normTarget := strings.TrimPrefix(strings.TrimSpace(etag), "W/")
	for _, part := range strings.Split(headerVal, ",") {
		cand := strings.TrimPrefix(strings.TrimSpace(part), "W/")
		if cand == normTarget {
			return true
		}
	}
	return false
}
