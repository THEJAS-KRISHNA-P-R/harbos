package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/harbouros/backend/internal/config"
	"github.com/harbouros/backend/internal/db"
	"github.com/harbouros/backend/internal/modules/notifications"
	"github.com/harbouros/backend/internal/modules/payments"
	"github.com/harbouros/backend/internal/observability"
)

func main() {
	cfg, err := config.Parse(os.Getenv)
	if err != nil {
		log.Fatalf("[harbouros-worker] invalid configuration: %v", err)
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	var pools *db.Pools
	if cfg.DatabaseURL != "" {
		platURL := cfg.PlatformDatabaseURL
		if platURL == "" {
			platURL = cfg.DatabaseURL
		}
		pools, err = db.Connect(ctx, cfg.DatabaseURL, platURL, cfg.ReadDatabaseURL)
		if err != nil {
			log.Fatalf("[harbouros-worker] database connect failed: %v", err)
		}
		defer pools.Close()
	}

	metrics := observability.NewMetricsRegistry()
	reporter := observability.NewErrorReporter(cfg.SentryDSN, cfg.SentryEnvironment, cfg.SentryRelease, nil)
	var notifSvc *notifications.Service
	var paySvc *payments.Service
	if pools != nil {
		notifSvc = notifications.NewService(pools, cfg, nil)
		paySvc = payments.NewService(pools, cfg)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{"status": "ok", "service": "harbouros-go-worker"})
	})
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		if pools != nil && pools.Platform != nil {
			pingCtx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
			defer cancel()
			if err := pools.Platform.Ping(pingCtx); err != nil {
				w.WriteHeader(http.StatusServiceUnavailable)
				_ = json.NewEncoder(w).Encode(map[string]string{"status": "degraded"})
				return
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{"status": "ok", "service": "harbouros-go-worker"})
	})
	mux.HandleFunc("GET /metrics", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		_, _ = w.Write([]byte(metrics.RenderPrometheus()))
	})

	probeSrv := &http.Server{
		Addr:              fmt.Sprintf(":%d", cfg.Port),
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}
	go func() {
		log.Printf("[harbouros-worker] health & metrics listener on %s", probeSrv.Addr)
		if err := probeSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("[harbouros-worker] probe server error: %v", err)
		}
	}()

	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = probeSrv.Shutdown(shutdownCtx)
			return
		case <-ticker.C:
			if notifSvc != nil {
				tickCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
				if _, err := notifSvc.DispatchPending(tickCtx, 50); err != nil {
					reporter.CaptureException(tickCtx, err, map[string]string{"loop": "outbox"})
				}
				if om, err := notifSvc.GetOutboxMetrics(tickCtx); err == nil {
					metrics.SetOutboxStats(om.PendingCount, om.OldestPendingAgeSec, om.DeadLetterCount)
				}
				if pools != nil && pools.App != nil {
					st := pools.App.Stat()
					metrics.SetDBPool(st.TotalConns(), st.IdleConns(), st.AcquiredConns(), st.MaxConns())
				}
				if _, err := paySvc.ReconcileExpiredIntents(tickCtx); err != nil {
					reporter.CaptureException(tickCtx, err, map[string]string{"loop": "payment_expiry"})
				}
				cancel()
			}
		}
	}
}
