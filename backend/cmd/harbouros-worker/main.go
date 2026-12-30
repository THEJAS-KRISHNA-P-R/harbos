package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"github.com/harbouros/backend/internal/config"
	"github.com/harbouros/backend/internal/db"
	"github.com/harbouros/backend/internal/modules/billing"
	"github.com/harbouros/backend/internal/modules/notifications"
	"github.com/harbouros/backend/internal/modules/payments"
	"github.com/harbouros/backend/internal/observability"
	"github.com/harbouros/backend/internal/worker"
)

const (
	workerMinPollInterval = 2 * time.Second
	workerMaxPollInterval = 10 * time.Second
)

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))
	slog.SetDefault(logger)

	cfg, err := config.Parse(os.Getenv)
	if err != nil {
		logger.Error("invalid configuration", "err", err)
		os.Exit(1)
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
			logger.Error("database connect failed", "err", err)
			os.Exit(1)
		}
		defer pools.Close()
	}

	metrics := observability.NewMetricsRegistry()
	reporter := observability.NewErrorReporter(cfg.SentryDSN, cfg.SentryEnvironment, cfg.SentryRelease, nil)
	var notifSvc *notifications.Service
	var paySvc *payments.Service
	var scheduler *worker.Scheduler
	if pools != nil {
		notifSvc = notifications.NewService(pools, cfg, nil)
		paySvc = payments.NewService(pools, cfg)
		scheduler = worker.NewScheduler(pools, billing.NewService(pools), logger)
		scheduler.Payments = paySvc
		scheduler.Metrics = metrics
		scheduler.UnsoldSweepDryRun = cfg.UnsoldSweepDryRun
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
		ReadTimeout:       5 * time.Second,
		WriteTimeout:      5 * time.Second,
		IdleTimeout:       30 * time.Second,
		MaxHeaderBytes:    64 << 10,
	}
	go func() {
		logger.Info("health and metrics listener started", "addr", probeSrv.Addr)
		if err := probeSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			logger.Error("probe server error", "err", err)
			os.Exit(1)
		}
	}()

	// Adaptive polling loop: fast 2s cadence when outbox/intents are active, backing off to 10s when idle.
	var inFlight sync.WaitGroup
	var lastExpirySweep time.Time
	pollDelay := workerMinPollInterval
	timer := time.NewTimer(pollDelay)
	defer timer.Stop()

	for {
		select {
		case <-ctx.Done():
			logger.Info("shutdown signal received; draining in-flight worker jobs")
			inFlight.Wait()
			shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = probeSrv.Shutdown(shutdownCtx)
			return
		case <-timer.C:
			hadWork := false
			if notifSvc != nil {
				inFlight.Add(1)
				func() {
					defer inFlight.Done()
					outboxCtx, outboxCancel := context.WithTimeout(ctx, 15*time.Second)
					if sum, err := notifSvc.DispatchPending(outboxCtx, 50); err != nil {
						reporter.CaptureException(ctx, err, map[string]string{"loop": "outbox"})
					} else if sum.Sent+sum.DeadLetter+sum.Retried > 0 {
						hadWork = true
						logger.Info("dispatched outbox batch", "sent", sum.Sent, "retried", sum.Retried, "deadLetter", sum.DeadLetter)
					}
					if om, err := notifSvc.GetOutboxMetrics(outboxCtx); err == nil {
						metrics.SetOutboxStats(om.PendingCount, om.OldestPendingAgeSec, om.DeadLetterCount)
						if om.PendingCount > 0 {
							hadWork = true
						}
					}
					outboxCancel()

					if pools != nil {
						st := pools.Stats()
						metrics.SetDBPool(st.TotalConns, st.IdleConns, st.AcquiredConns, st.MaxConns)
					}

					now := time.Now()
					if lastExpirySweep.IsZero() || now.Sub(lastExpirySweep) >= 30*time.Second {
						lastExpirySweep = now
						expiryCtx, expiryCancel := context.WithTimeout(ctx, 10*time.Second)
						if expired, err := paySvc.ReconcileExpiredIntents(expiryCtx); err != nil {
							reporter.CaptureException(ctx, err, map[string]string{"loop": "payment_expiry"})
						} else if expired > 0 {
							hadWork = true
							logger.Info("reconciled expired payment intents", "count", expired)
						}
						expiryCancel()
					}

					if scheduler != nil {
						schedCtx, schedCancel := context.WithTimeout(ctx, 30*time.Second)
						if ran, err := scheduler.RunDueJobs(schedCtx); err != nil {
							reporter.CaptureException(ctx, err, map[string]string{"loop": "cron_scheduler"})
						} else if ran {
							hadWork = true
						}
						schedCancel()
					}
				}()
			}
			if hadWork {
				pollDelay = workerMinPollInterval
			} else {
				pollDelay = min(pollDelay*2, workerMaxPollInterval)
			}
			timer.Reset(pollDelay)
		}
	}
}
