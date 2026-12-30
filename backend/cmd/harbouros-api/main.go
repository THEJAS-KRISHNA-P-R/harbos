package main

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/harbouros/backend/internal/config"
	"github.com/harbouros/backend/internal/db"
	"github.com/harbouros/backend/internal/httpserver"
	"github.com/harbouros/backend/internal/observability"
)

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))
	slog.SetDefault(logger)

	cfg, err := config.Parse(os.Getenv)
	if err != nil {
		slog.Error("invalid_configuration", "error", err)
		os.Exit(1)
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	var pools *db.Pools
	if cfg.DatabaseURL != "" {
		pools, err = db.Connect(ctx, cfg.DatabaseURL, cfg.PlatformDatabaseURL, cfg.ReadDatabaseURL)
		if err != nil {
			slog.Error("database_connect_failed", "error", err)
			os.Exit(1)
		}
		defer pools.Close()
	}

	reporter := observability.NewErrorReporter(cfg.SentryDSN, cfg.SentryEnvironment, cfg.SentryRelease, nil)
	api := httpserver.New(cfg, pools, reporter)

	// Enable cross-instance PostgreSQL LISTEN/NOTIFY fan-out in production deployments.
	if cfg.AppEnv == "production" {
		bridgeURL := cfg.PlatformDatabaseURL
		if bridgeURL == "" {
			bridgeURL = cfg.DatabaseURL
		}
		api.Hub.StartPGBridge(ctx, bridgeURL)
	}

	srv := &http.Server{
		Addr:              fmt.Sprintf(":%d", cfg.Port),
		Handler:           api.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       60 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    64 << 10,
	}

	go func() {
		slog.Info("harbouros_api_listening", "addr", srv.Addr, "env", cfg.AppEnv)
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			slog.Error("fatal_server_error", "error", err)
			os.Exit(1)
		}
	}()

	<-ctx.Done()
	slog.Info("harbouros_api_shutting_down")
	// Drain open SSE streams first so srv.Shutdown completes cleanly without hanging.
	api.Hub.Close()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		slog.Warn("graceful_shutdown_timeout", "error", err)
	}
}
