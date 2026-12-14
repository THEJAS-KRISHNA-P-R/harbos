package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/harbouros/backend/internal/config"
	"github.com/harbouros/backend/internal/db"
	"github.com/harbouros/backend/internal/modules/ledger"
	"github.com/harbouros/backend/internal/modules/tenancy"
)

func main() {
	if len(os.Args) < 2 {
		log.Fatalf("usage: harbourctl <check-config|healthcheck|migrate|apply-owner-rls|admin-bootstrap|verify-ledger|export-data> [flags]")
	}
	cmd := os.Args[1]
	args := os.Args[2:]

	if cmd == "healthcheck" {
		port := strings.TrimSpace(os.Getenv("PORT"))
		if port == "" {
			port = "8080"
		}
		client := &http.Client{Timeout: 3 * time.Second}
		resp, err := client.Get("http://127.0.0.1:" + port + "/readyz")
		if err != nil {
			log.Fatalf("healthcheck failed: %v", err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			log.Fatalf("healthcheck unhealthy: status=%d", resp.StatusCode)
		}
		return
	}

	cfg, err := config.Parse(os.Getenv)
	if err != nil {
		log.Fatalf("config error: %v", err)
	}
	if cmd == "check-config" {
		fmt.Printf("GO_CONFIG_OK env=%s rls=%s demo=%v\n", cfg.AppEnv, cfg.RLSPlatformMode, cfg.DemoMode)
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	platURL := cfg.PlatformDatabaseURL
	if platURL == "" {
		platURL = cfg.DatabaseURL
	}
	pools, err := db.Connect(ctx, cfg.DatabaseURL, platURL, cfg.ReadDatabaseURL)
	if err != nil {
		log.Fatalf("db connect: %v", err)
	}
	defer pools.Close()

	switch cmd {
	case "migrate":
		fs := flag.NewFlagSet("migrate", flag.ExitOnError)
		dir := fs.String("dir", "db/migrations", "SQL migrations directory")
		_ = fs.Parse(args)
		applied, total, err := db.RunMigrations(ctx, pools.Platform, *dir)
		if err != nil {
			log.Fatalf("migrate failed: %v", err)
		}
		fmt.Printf("migrations ok: applied=%d total=%d\n", applied, total)

	case "apply-owner-rls":
		if err := db.ApplyOwnerRLSMode(ctx, pools.Platform); err != nil {
			log.Fatalf("apply-owner-rls failed: %v", err)
		}
		fmt.Println("owner RLS mode applied across all 6 domain schemas")

	case "admin-bootstrap":
		fs := flag.NewFlagSet("admin-bootstrap", flag.ExitOnError)
		phone := fs.String("phone", "", "E.164 phone number for SUPER_ADMIN")
		name := fs.String("name", "", "Full name")
		pin := fs.String("pin", "", "Optional supervisor PIN (>=4 chars)")
		force := fs.Bool("force-additional", false, "Allow creating an additional SUPER_ADMIN")
		_ = fs.Parse(args)
		svc := tenancy.NewService(pools)
		res, err := svc.BootstrapSuperAdmin(ctx, tenancy.BootstrapAdminInput{
			PhoneE164: *phone, FullName: *name, SupervisorPIN: *pin, ForceAdditional: *force,
		})
		if err != nil {
			log.Fatalf("admin-bootstrap failed: %v", err)
		}
		enc, _ := json.MarshalIndent(res, "", "  ")
		fmt.Println(string(enc))

	case "verify-ledger":
		fs := flag.NewFlagSet("verify-ledger", flag.ExitOnError)
		tenantID := fs.String("tenant", "", "Tenant ID to verify")
		_ = fs.Parse(args)
		if *tenantID == "" {
			log.Fatal("--tenant is required")
		}
		svc := ledger.NewService(pools)
		res, err := svc.VerifyChain(ctx, *tenantID)
		if err != nil {
			log.Fatalf("verify-ledger failed: %v", err)
		}
		enc, _ := json.MarshalIndent(res, "", "  ")
		fmt.Println(string(enc))
		if !res.Verified {
			os.Exit(2)
		}

	case "seed-demo":
		if cfg.AppEnv == "production" || !cfg.DemoMode {
			log.Fatal("seed-demo refused: requires DEMO_MODE=true and APP_ENV!=production")
		}
		seeded, err := tenancy.SeedDemoHarbour(ctx, pools, cfg.QRSigningSecret, cfg.AppEncryptionKey, time.Now().UTC())
		if err != nil {
			log.Fatalf("seed-demo failed: %v", err)
		}
		fmt.Printf("seed-demo ok: tenant=%s newlySeeded=%v\n", tenancy.DemoTenantID, seeded)

	case "export-data":
		fs := flag.NewFlagSet("export-data", flag.ExitOnError)
		tenantID := fs.String("tenant", "", "Tenant ID to export")
		_ = fs.Parse(args)
		if *tenantID == "" {
			log.Fatal("--tenant is required")
		}
		svc := tenancy.NewService(pools)
		archive, err := svc.ExportTenantData(ctx, *tenantID)
		if err != nil {
			log.Fatalf("export-data failed: %v", err)
		}
		enc, _ := json.MarshalIndent(archive, "", "  ")
		fmt.Println(string(enc))

	default:
		log.Fatalf("unknown command: %s", cmd)
	}
}
