package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"
	"time"

	"github.com/harbouros/backend/internal/config"
	"github.com/harbouros/backend/internal/db"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "Usage: harbourctl <migrate|verify-migrations> [flags]")
		os.Exit(2)
	}
	sub := os.Args[1]
	cfg, err := config.Parse(os.Getenv)
	if err != nil {
		log.Fatalf("[harbourctl] invalid config: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	switch sub {
	case "migrate":
		fs := flag.NewFlagSet("migrate", flag.ExitOnError)
		dir := fs.String("dir", "db/migrations", "Path to SQL migrations directory")
		ownerRLS := fs.Bool("owner-rls", cfg.RLSPlatformMode == "owner", "Apply RLS_PLATFORM_MODE=owner table ownership across all 6 schemas")
		_ = fs.Parse(os.Args[2:])

		pools, err := db.Connect(ctx, cfg.DatabaseURL, cfg.PlatformDatabaseURL, cfg.ReadDatabaseURL)
		if err != nil {
			log.Fatalf("[harbourctl] connect failed: %v", err)
		}
		defer pools.Close()

		applied, total, err := db.RunMigrations(ctx, pools.Platform, *dir)
		if err != nil {
			log.Fatalf("[harbourctl] migrate failed: %v", err)
		}
		if *ownerRLS {
			if err := db.ApplyOwnerRLSMode(ctx, pools.Platform); err != nil {
				log.Fatalf("[harbourctl] apply owner RLS mode failed: %v", err)
			}
		}
		fmt.Printf("[harbourctl] migrations complete: applied=%d total=%d ownerRLS=%v\n", applied, total, *ownerRLS)

	case "verify-migrations":
		fs := flag.NewFlagSet("verify-migrations", flag.ExitOnError)
		dir := fs.String("dir", "db/migrations", "Path to SQL migrations directory")
		_ = fs.Parse(os.Args[2:])

		migs, err := db.LoadMigrations(*dir)
		if err != nil {
			log.Fatalf("[harbourctl] load migrations failed: %v", err)
		}
		fmt.Printf("[harbourctl] loaded %d immutable SQL migrations from %s\n", len(migs), *dir)
	default:
		fmt.Fprintf(os.Stderr, "Unknown subcommand %q\n", sub)
		os.Exit(2)
	}
}
