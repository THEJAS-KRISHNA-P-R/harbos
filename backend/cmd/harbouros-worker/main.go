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
		pools, err = db.Connect(ctx, cfg.DatabaseURL, cfg.PlatformDatabaseURL, cfg.ReadDatabaseURL)
		if err != nil {
			log.Fatalf("[harbouros-worker] database connect failed: %v", err)
		}
		defer pools.Close()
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

	probeSrv := &http.Server{
		Addr:              fmt.Sprintf(":%d", cfg.Port),
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}
	go func() {
		log.Printf("[harbouros-worker] health listener on %s", probeSrv.Addr)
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
			// Outbox dispatch and pending payment-intent reconciliation tick (Phase G2 wires full adapters)
		}
	}
}
