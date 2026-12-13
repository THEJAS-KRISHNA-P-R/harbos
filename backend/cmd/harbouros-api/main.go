package main

import (
	"context"
	"fmt"
	"log"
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
	cfg, err := config.Parse(os.Getenv)
	if err != nil {
		log.Fatalf("[harbouros-api] invalid configuration: %v", err)
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	var pools *db.Pools
	if cfg.DatabaseURL != "" {
		pools, err = db.Connect(ctx, cfg.DatabaseURL, cfg.PlatformDatabaseURL, cfg.ReadDatabaseURL)
		if err != nil {
			log.Fatalf("[harbouros-api] database connect failed: %v", err)
		}
		defer pools.Close()
	}

	reporter := observability.NewErrorReporter(cfg.SentryDSN, cfg.SentryEnvironment, cfg.SentryRelease, nil)
	api := httpserver.New(cfg, pools, reporter)

	srv := &http.Server{
		Addr:              fmt.Sprintf(":%d", cfg.Port),
		Handler:           api.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	go func() {
		log.Printf("[harbouros-api] listening on %s (env=%s, demoMode=%v)", srv.Addr, cfg.AppEnv, cfg.DemoMode)
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("[harbouros-api] fatal server error: %v", err)
		}
	}()

	<-ctx.Done()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutdownCtx)
}
