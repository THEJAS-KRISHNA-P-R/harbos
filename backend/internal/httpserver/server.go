package httpserver

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/config"
	"github.com/harbouros/backend/internal/db"
	"github.com/harbouros/backend/internal/observability"
	"github.com/harbouros/backend/internal/rbac"
	"github.com/harbouros/backend/internal/sse"
)

type Server struct {
	Cfg      config.Config
	Pools    *db.Pools
	Matrix   *rbac.Matrix
	Metrics  *observability.MetricsRegistry
	Reporter observability.ErrorReporter
	Hub      *sse.Hub
	mux      *http.ServeMux
}

func New(cfg config.Config, pools *db.Pools, reporter observability.ErrorReporter) *Server {
	if reporter == nil {
		reporter = observability.NoopErrorReporter{}
	}
	s := &Server{
		Cfg:      cfg,
		Pools:    pools,
		Matrix:   rbac.DefaultMatrix(),
		Metrics:  observability.NewMetricsRegistry(),
		Reporter: reporter,
		Hub:      sse.NewHub(time.Duration(cfg.SSEHeartbeatSeconds)*time.Second, 256),
		mux:      http.NewServeMux(),
	}
	s.registerRoutes()
	return s
}

func (s *Server) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.applySecurityHeaders(w, r)
		rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
		s.mux.ServeHTTP(rec, r)
		if strings.HasPrefix(r.URL.Path, "/api/") {
			s.Metrics.RecordHTTPStatus(rec.status)
		}
	})
}

func (s *Server) applySecurityHeaders(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("Referrer-Policy", "strict-origin-when-cross-origin")
	w.Header().Set("Strict-Transport-Security", "max-age=63072000; includeSubDomains")
	w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
	w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'self';")
	if strings.HasPrefix(r.URL.Path, "/api/") {
		w.Header().Set("Cache-Control", "no-store")
	}
}

func (s *Server) registerRoutes() {
	s.mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"status":  "ok",
			"service": "harbouros-go-api",
		})
	})

	s.mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		if s.Pools != nil && s.Pools.App != nil {
			ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
			defer cancel()
			if err := s.Pools.App.Ping(ctx); err != nil {
				writeJSON(w, http.StatusServiceUnavailable, map[string]any{
					"status": "degraded",
					"error":  "database unreachable",
				})
				return
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"status":   "ok",
			"service":  "harbouros-go-api",
			"demoMode": s.Cfg.DemoMode,
		})
	})

	// Demo-gated routes strictly return 404 when DemoMode=false (always false in production).
	s.mux.HandleFunc("POST /api/v1/auth/persona-switch", s.guarded("POST", "/api/v1/auth/persona-switch", func(w http.ResponseWriter, _ *http.Request, _ *auth.SessionClaims) {
		writeJSON(w, http.StatusNotImplemented, map[string]any{"error": map[string]string{"code": "NOT_IMPLEMENTED", "message": "Demo persona switch disabled"}})
	}))
	s.mux.HandleFunc("POST /api/v1/engineering/proofs/{proofKind}", s.guarded("POST", "/api/v1/engineering/proofs/{proofKind}", func(w http.ResponseWriter, _ *http.Request, _ *auth.SessionClaims) {
		writeJSON(w, http.StatusOK, map[string]any{"rolledBack": true, "mode": "demo-only"})
	}))

	s.mux.HandleFunc("GET /api/v1/metrics", s.guarded("GET", "/api/v1/metrics", func(w http.ResponseWriter, _ *http.Request, _ *auth.SessionClaims) {
		s.Metrics.SetSSEClients(s.Hub.ClientCountsByTenant())
		if s.Pools != nil {
			st := s.Pools.Stats()
			s.Metrics.SetDBPool(st.TotalConns, st.IdleConns, st.AcquiredConns, st.MaxConns)
		}
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(s.Metrics.RenderPrometheus()))
	}))

	s.mux.HandleFunc("GET /api/v1/events/stream", s.guarded("GET", "/api/v1/events/stream", func(w http.ResponseWriter, r *http.Request, claims *auth.SessionClaims) {
		floorID := strings.TrimSpace(r.URL.Query().Get("floorId"))
		s.Hub.ServeStream(w, r, claims.TenantID, floorID)
	}))

	// Default-deny catch-all for any unmapped API route
	s.mux.HandleFunc("/api/", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusNotFound, map[string]any{
			"error": map[string]string{"code": "NOT_FOUND", "message": "API route not found"},
		})
	})
}

func (s *Server) guarded(method, pattern string, next func(http.ResponseWriter, *http.Request, *auth.SessionClaims)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var claims *auth.SessionClaims
		var role rbac.Role
		authenticated := false

		if hdr := strings.TrimSpace(r.Header.Get("Authorization")); strings.HasPrefix(hdr, "Bearer ") {
			token := strings.TrimSpace(strings.TrimPrefix(hdr, "Bearer "))
			if parsed, err := auth.VerifyAccessJWT(token, s.Cfg.JWTSecret, time.Now(), nil); err == nil {
				claims = &parsed
				role = rbac.Role(parsed.Role)
				authenticated = true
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
		next(w, r, claims)
	}
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (r *statusRecorder) WriteHeader(code int) {
	r.status = code
	r.ResponseWriter.WriteHeader(code)
}

func (r *statusRecorder) Flush() {
	if f, ok := r.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}
