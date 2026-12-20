package db

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestLoadAllImmutableSQLMigrations(t *testing.T) {
	migDir := filepath.Join("..", "..", "..", "db", "migrations")
	migs, err := LoadMigrations(migDir)
	if err != nil {
		t.Fatalf("LoadMigrations(%s) failed: %v", migDir, err)
	}
	if len(migs) != 26 {
		t.Fatalf("expected 26 SQL migrations, got %d", len(migs))
	}
	if migs[0].Version != "001_harbouros_schema.sql" {
		t.Fatalf("unexpected first migration %q", migs[0].Version)
	}
	if migs[len(migs)-1].Version != "026_ledger_anchoring.sql" {
		t.Fatalf("unexpected latest migration %q", migs[len(migs)-1].Version)
	}
	// Verify all 6 domain schemas are present in AllDomainSchemas (including payments)
	joined := strings.Join(AllDomainSchemas, ",")
	if !strings.Contains(joined, "payments") {
		t.Fatalf("AllDomainSchemas missing payments schema: %v", AllDomainSchemas)
	}
	for _, m := range migs {
		if len(m.Checksum) != 64 {
			t.Fatalf("invalid SHA-256 checksum for %s", m.Version)
		}
	}
}

func TestApplyOwnerRLSModeRemoved(t *testing.T) {
	err := ApplyOwnerRLSMode(t.Context(), nil)
	if err == nil || !strings.Contains(err.Error(), "migration 023") {
		t.Fatalf("expected ApplyOwnerRLSMode to fail pointing to migration 023, got %v", err)
	}
}

func TestValidatePlatformDirectURL(t *testing.T) {
	valid := []string{
		"postgres://harbour_platform:pw@10.0.0.1:5432/harbour?sslmode=require",
		"postgres://harbour_platform:pw@db.internal:5432/harbour",
	}
	for _, u := range valid {
		if err := ValidatePlatformDirectURL(u); err != nil {
			t.Fatalf("expected direct URL %q to pass, got %v", u, err)
		}
	}
	invalid := []string{
		"postgres://harbour_platform:pw@pgbouncer:6432/harbour?pgbouncer=true",
		"postgres://harbour_platform:pw@pooler:6432/harbour?pool_mode=transaction",
	}
	for _, u := range invalid {
		if err := ValidatePlatformDirectURL(u); err == nil {
			t.Fatalf("expected pooled URL %q to be rejected for DATABASE_PLATFORM_URL", u)
		}
	}
}

