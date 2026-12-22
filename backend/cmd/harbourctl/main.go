package main

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/harbouros/backend/internal/anchoring"
	"github.com/harbouros/backend/internal/config"
	"github.com/harbouros/backend/internal/db"
	"github.com/harbouros/backend/internal/modules/ledger"
	"github.com/harbouros/backend/internal/modules/tenancy"
)

func main() {
	if len(os.Args) < 2 {
		log.Fatalf("usage: harbourctl <check-config|healthcheck|migrate|admin-bootstrap|demo-seed|verify-ledger|anchor-ledger|export-data> [flags]")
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

	if cmd == "apply-owner-rls" {
		log.Fatalf("apply-owner-rls has been removed by migration 023: run `harbourctl migrate` with harbour_owner credentials instead (see docs/DB.md)")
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

	case "anchor-ledger":
		fs := flag.NewFlagSet("anchor-ledger", flag.ExitOnError)
		bucket := fs.String("bucket", cfg.AnchorBucketURL, "Object-lock bucket base URL (https://... or file:///...)")
		webhook := fs.String("webhook", cfg.AnchorWebhookURL, "Optional external HTTPS webhook URL")
		_ = fs.Parse(args)
		if strings.TrimSpace(cfg.AnchorEd25519PrivateKey) == "" {
			log.Fatal("ANCHOR_ED25519_PRIVATE_KEY is required for anchor-ledger")
		}
		if cfg.AppEnv == "production" && strings.TrimSpace(*bucket) == "" {
			log.Fatal("ANCHOR_BUCKET_URL (--bucket) is required for anchor-ledger in production")
		}
		priv, err := anchoring.ParsePrivateKeyBase64(cfg.AnchorEd25519PrivateKey)
		if err != nil {
			log.Fatalf("invalid ANCHOR_ED25519_PRIVATE_KEY: %v", err)
		}
		svc := ledger.NewService(pools)
		anchors, err := svc.AnchorAllTenants(ctx, ledger.AnchorOptions{
			PrivateKey:    priv,
			KeyID:         cfg.AnchorKeyID,
			BucketURL:     strings.TrimRight(strings.TrimSpace(*bucket), "/"),
			SinkAuthToken: cfg.AnchorSinkAuthToken,
			WebhookURL:    strings.TrimSpace(*webhook),
			WebhookSecret: cfg.AnchorWebhookSecret,
		})
		if err != nil {
			log.Fatalf("anchor-ledger failed: %v", err)
		}
		enc, _ := json.MarshalIndent(map[string]any{"anchoredCount": len(anchors), "anchors": anchors}, "", "  ")
		fmt.Println(string(enc))

	case "verify-ledger":
		fs := flag.NewFlagSet("verify-ledger", flag.ExitOnError)
		tenantID := fs.String("tenant", "", "Tenant ID to verify")
		allTenants := fs.Bool("all-tenants", false, "Verify every tenant in core.tenants")
		pubRaw := fs.String("public-key", cfg.AnchorEd25519PublicKey, "Ed25519 public key (base64) for anchor verification")
		bucket := fs.String("anchor-bucket", cfg.AnchorBucketURL, "Optional external anchor bucket URL to cross-check")
		requireAnchor := fs.Bool("require-anchor", false, "Fail if no anchor_events row exists for a tenant")
		_ = fs.Parse(args)
		if !*allTenants && *tenantID == "" {
			log.Fatal("--tenant or --all-tenants is required")
		}
		var pub ed25519.PublicKey
		if strings.TrimSpace(*pubRaw) != "" {
			pub, err = anchoring.ParsePublicKeyBase64(*pubRaw)
			if err != nil {
				log.Fatalf("invalid public key: %v", err)
			}
		}
		svc := ledger.NewService(pools)
		targets := []string{*tenantID}
		if *allTenants {
			targets, err = svc.ListAllTenantIDs(ctx)
			if err != nil {
				log.Fatalf("list tenants failed: %v", err)
			}
		}
		results := make([]ledger.AnchorVerifyResult, 0, len(targets))
		failed := false
		for _, tid := range targets {
			res, vErr := svc.VerifyWithAnchors(ctx, tid, ledger.AnchorVerifyOptions{
				PublicKey:     pub,
				BucketURL:     strings.TrimRight(strings.TrimSpace(*bucket), "/"),
				SinkAuthToken: cfg.AnchorSinkAuthToken,
				RequireAnchor: *requireAnchor,
			})
			if vErr != nil {
				log.Fatalf("verify-ledger failed for %s: %v", tid, vErr)
			}
			results = append(results, res)
			if !res.Chain.Verified || res.AnchorReason != "" {
				failed = true
			}
		}
		enc, _ := json.MarshalIndent(results, "", "  ")
		fmt.Println(string(enc))
		if failed {
			os.Exit(2)
		}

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

	case "demo-seed":
		summary, err := runDemoSeed(ctx, cfg, pools)
		if err != nil {
			log.Fatalf("demo-seed failed: %v", err)
		}
		enc, _ := json.MarshalIndent(summary, "", "  ")
		fmt.Println(string(enc))

	default:
		log.Fatalf("unknown command: %s", cmd)
	}
}
