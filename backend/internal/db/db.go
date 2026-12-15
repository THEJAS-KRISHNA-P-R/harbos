package db

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const migrationAdvisoryLockID int64 = 7821042021

// AllDomainSchemas enumerates all 6 PostgreSQL schemas with tenant-scoped RLS tables.
var AllDomainSchemas = []string{"core", "harbour", "auction", "ledger", "sync", "payments"}

// Pools manages separate PgBouncer-safe pools for harbour_app (NOBYPASSRLS),
// harbour_platform (cross-tenant admin/migrations/outbox), and optional read replica.
type Pools struct {
	App      *pgxpool.Pool
	Platform *pgxpool.Pool
	Read     *pgxpool.Pool
}

type PoolStatsSnapshot struct {
	TotalConns     int32
	IdleConns      int32
	AcquiredConns  int32
	MaxConns       int32
	SaturationPct  float64
}

func configurePool(cfg *pgxpool.Config, defaultMaxConns int32, statementTimeoutMs int) {
	// QueryExecModeExec uses the PostgreSQL extended binary protocol without
	// creating named prepared statements, so it is 100% PgBouncer pool_mode=transaction
	// safe while avoiding text encoding/decoding overhead on bigint paise & timestamps.
	cfg.ConnConfig.DefaultQueryExecMode = pgx.QueryExecModeExec
	if cfg.MaxConns == 0 || cfg.MaxConns == 4 {
		// pgxpool defaults MaxConns to max(4, NumCPU); honor explicit URL pool_max_conns if set.
		if !strings.Contains(cfg.ConnString(), "pool_max_conns=") {
			cfg.MaxConns = defaultMaxConns
		}
	}
	cfg.MaxConnLifetime = 30 * time.Minute
	cfg.MaxConnIdleTime = 5 * time.Minute
	cfg.HealthCheckPeriod = 30 * time.Second
	if cfg.ConnConfig.RuntimeParams == nil {
		cfg.ConnConfig.RuntimeParams = map[string]string{}
	}
	if _, ok := cfg.ConnConfig.RuntimeParams["lock_timeout"]; !ok {
		cfg.ConnConfig.RuntimeParams["lock_timeout"] = "3000"
	}
	if _, ok := cfg.ConnConfig.RuntimeParams["statement_timeout"]; !ok && statementTimeoutMs > 0 {
		cfg.ConnConfig.RuntimeParams["statement_timeout"] = fmt.Sprintf("%d", statementTimeoutMs)
	}
	if _, ok := cfg.ConnConfig.RuntimeParams["idle_in_transaction_session_timeout"]; !ok {
		cfg.ConnConfig.RuntimeParams["idle_in_transaction_session_timeout"] = "15000"
	}
}

func Connect(ctx context.Context, appURL, platformURL, readURL string) (*Pools, error) {
	if appURL == "" {
		return nil, errors.New("DATABASE_URL is required")
	}
	appCfg, err := pgxpool.ParseConfig(appURL)
	if err != nil {
		return nil, fmt.Errorf("parse DATABASE_URL: %w", err)
	}
	configurePool(appCfg, 20, 15000)
	appPool, err := pgxpool.NewWithConfig(ctx, appCfg)
	if err != nil {
		return nil, fmt.Errorf("connect app pool: %w", err)
	}

	platPool := appPool
	if platformURL != "" && platformURL != appURL {
		platCfg, err := pgxpool.ParseConfig(platformURL)
		if err != nil {
			appPool.Close()
			return nil, fmt.Errorf("parse DATABASE_PLATFORM_URL: %w", err)
		}
		configurePool(platCfg, 6, 60000)
		platPool, err = pgxpool.NewWithConfig(ctx, platCfg)
		if err != nil {
			appPool.Close()
			return nil, fmt.Errorf("connect platform pool: %w", err)
		}
	}

	readPool := appPool
	if readURL != "" && readURL != appURL {
		readCfg, err := pgxpool.ParseConfig(readURL)
		if err != nil {
			appPool.Close()
			if platPool != appPool {
				platPool.Close()
			}
			return nil, fmt.Errorf("parse DATABASE_READ_URL: %w", err)
		}
		configurePool(readCfg, 20, 15000)
		readPool, err = pgxpool.NewWithConfig(ctx, readCfg)
		if err != nil {
			appPool.Close()
			if platPool != appPool {
				platPool.Close()
			}
			return nil, fmt.Errorf("connect read pool: %w", err)
		}
	}

	return &Pools{App: appPool, Platform: platPool, Read: readPool}, nil
}

func (p *Pools) Close() {
	if p == nil {
		return
	}
	if p.Read != nil && p.Read != p.App {
		p.Read.Close()
	}
	if p.Platform != nil && p.Platform != p.App {
		p.Platform.Close()
	}
	if p.App != nil {
		p.App.Close()
	}
}

func (p *Pools) Stats() PoolStatsSnapshot {
	if p == nil || p.App == nil {
		return PoolStatsSnapshot{}
	}
	st := p.App.Stat()
	maxC := st.MaxConns()
	var sat float64
	if maxC > 0 {
		sat = float64(st.AcquiredConns()) / float64(maxC)
	}
	return PoolStatsSnapshot{
		TotalConns:    st.TotalConns(),
		IdleConns:     st.IdleConns(),
		AcquiredConns: st.AcquiredConns(),
		MaxConns:      maxC,
		SaturationPct: sat,
	}
}

// WithTenant executes fn inside a single transaction on the harbour_app pool with
// transaction-local GUC `set_config('app.tenant_id', $1, true)` (100% PgBouncer pool_mode=transaction safe).
func (p *Pools) WithTenant(ctx context.Context, tenantID string, readOnly bool, fn func(tx pgx.Tx) error) error {
	if strings.TrimSpace(tenantID) == "" {
		return errors.New("WithTenant requires a non-empty tenantID")
	}
	pool := p.App
	txOpts := pgx.TxOptions{}
	if readOnly {
		pool = p.Read
		txOpts.AccessMode = pgx.ReadOnly
	}
	tx, err := pool.BeginTx(ctx, txOpts)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `SELECT set_config('app.tenant_id', $1, true), set_config('app.platform', '', true)`, tenantID); err != nil {
		return fmt.Errorf("bind tenant RLS context: %w", err)
	}
	if err := fn(tx); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// WithPlatform executes fn inside a transaction on the harbour_platform pool.
func (p *Pools) WithPlatform(ctx context.Context, readOnly bool, fn func(tx pgx.Tx) error) error {
	txOpts := pgx.TxOptions{}
	if readOnly {
		txOpts.AccessMode = pgx.ReadOnly
	}
	tx, err := p.Platform.BeginTx(ctx, txOpts)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if err := fn(tx); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

type MigrationFile struct {
	Version  string
	Path     string
	SQL      string
	Checksum string
}

// LoadMigrations reads and sorts *.sql files from dir and computes SHA-256 checksums.
func LoadMigrations(dir string) ([]MigrationFile, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, fmt.Errorf("read migrations dir %q: %w", dir, err)
	}
	var names []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".sql") {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	out := make([]MigrationFile, 0, len(names))
	for _, name := range names {
		full := filepath.Join(dir, name)
		raw, err := os.ReadFile(full)
		if err != nil {
			return nil, fmt.Errorf("read migration %q: %w", name, err)
		}
		sum := sha256.Sum256(raw)
		out = append(out, MigrationFile{
			Version:  name,
			Path:     full,
			SQL:      string(raw),
			Checksum: hex.EncodeToString(sum[:]),
		})
	}
	return out, nil
}

// RunMigrations applies numbered SQL migrations idempotently under a PostgreSQL advisory lock
// and enforces immutable SHA-256 checksum verification for already-applied migrations.
func RunMigrations(ctx context.Context, platformPool *pgxpool.Pool, dir string) (applied int, total int, err error) {
	migs, err := LoadMigrations(dir)
	if err != nil {
		return 0, 0, err
	}
	conn, err := platformPool.Acquire(ctx)
	if err != nil {
		return 0, len(migs), err
	}
	defer conn.Release()

	if _, err := conn.Exec(ctx, `SELECT pg_advisory_lock($1)`, migrationAdvisoryLockID); err != nil {
		return 0, len(migs), fmt.Errorf("acquire migration advisory lock: %w", err)
	}
	defer func() { _, _ = conn.Exec(ctx, `SELECT pg_advisory_unlock($1)`, migrationAdvisoryLockID) }()

	if _, err := conn.Exec(ctx, `CREATE SCHEMA IF NOT EXISTS core`); err != nil {
		return 0, len(migs), err
	}
	if _, err := conn.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS core.schema_migrations (
			version TEXT PRIMARY KEY,
			checksum TEXT NOT NULL,
			applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
		)`); err != nil {
		return 0, len(migs), err
	}

	for _, m := range migs {
		var existingChecksum string
		err := conn.QueryRow(ctx, `SELECT checksum FROM core.schema_migrations WHERE version = $1`, m.Version).Scan(&existingChecksum)
		if err == nil {
			if existingChecksum != m.Checksum {
				return applied, len(migs), fmt.Errorf("immutable migration checksum drift on %s: db=%s disk=%s", m.Version, existingChecksum, m.Checksum)
			}
			continue
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return applied, len(migs), err
		}
		tx, err := conn.Begin(ctx)
		if err != nil {
			return applied, len(migs), err
		}
		if _, err := tx.Exec(ctx, m.SQL); err != nil {
			_ = tx.Rollback(ctx)
			return applied, len(migs), fmt.Errorf("apply migration %s: %w", m.Version, err)
		}
		if _, err := tx.Exec(ctx, `INSERT INTO core.schema_migrations (version, checksum) VALUES ($1, $2)`, m.Version, m.Checksum); err != nil {
			_ = tx.Rollback(ctx)
			return applied, len(migs), err
		}
		if err := tx.Commit(ctx); err != nil {
			return applied, len(migs), err
		}
		applied++
	}
	return applied, len(migs), nil
}

// ApplyOwnerRLSMode grants schema privileges and transfers ownership of all tables across
// all 6 domain schemas (including payments) to harbour_platform for Cloud SQL owner mode.
func ApplyOwnerRLSMode(ctx context.Context, platformPool *pgxpool.Pool) error {
	for _, s := range AllDomainSchemas {
		if _, err := platformPool.Exec(ctx, fmt.Sprintf(`GRANT ALL ON SCHEMA %s TO harbour_platform`, pgx.Identifier{s}.Sanitize())); err != nil {
			return fmt.Errorf("grant schema %s: %w", s, err)
		}
	}
	rows, err := platformPool.Query(ctx, `
		SELECT schemaname, tablename
		FROM pg_tables
		WHERE schemaname = ANY($1::text[])
		ORDER BY schemaname, tablename`, AllDomainSchemas)
	if err != nil {
		return err
	}
	defer rows.Close()

	type tbl struct{ s, t string }
	var tables []tbl
	for rows.Next() {
		var x tbl
		if err := rows.Scan(&x.s, &x.t); err != nil {
			return err
		}
		tables = append(tables, x)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, x := range tables {
		fq := pgx.Identifier{x.s, x.t}.Sanitize()
		if _, err := platformPool.Exec(ctx, `ALTER TABLE `+fq+` OWNER TO harbour_platform`); err != nil {
			return err
		}
		if _, err := platformPool.Exec(ctx, `ALTER TABLE `+fq+` NO FORCE ROW LEVEL SECURITY`); err != nil {
			return err
		}
	}
	return nil
}
