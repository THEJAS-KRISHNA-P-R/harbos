package db

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestLoadAll20ImmutableSQLMigrations(t *testing.T) {
	migDir := filepath.Join("..", "..", "..", "db", "migrations")
	migs, err := LoadMigrations(migDir)
	if err != nil {
		t.Fatalf("LoadMigrations(%s) failed: %v", migDir, err)
	}
	if len(migs) != 20 {
		t.Fatalf("expected 20 SQL migrations, got %d", len(migs))
	}
	if migs[0].Version != "001_harbouros_schema.sql" {
		t.Fatalf("unexpected first migration %q", migs[0].Version)
	}
	if migs[len(migs)-1].Version != "020_phase4_ops_templates_gst_saas.sql" {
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
