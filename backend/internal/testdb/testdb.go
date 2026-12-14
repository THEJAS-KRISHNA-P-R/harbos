package testdb

import (
	"bufio"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/harbouros/backend/internal/db"
)

// Harness provides an isolated PostgreSQL 16 database with all 20 HarbourOS migrations applied
// and separate harbour_app (NOBYPASSRLS) and harbour_platform pools.
type Harness struct {
	Pools         *db.Pools
	AppURL        string
	PlatformURL   string
	MigrationsDir string
	cmd           *exec.Cmd
}

func repoRoot(t *testing.T) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot resolve testdb caller path")
	}
	// .../backend/internal/testdb/testdb.go -> repo root is 4 levels up
	return filepath.Clean(filepath.Join(filepath.Dir(file), "..", "..", ".."))
}

// New starts a real PostgreSQL 16 instance (using DATABASE_URL_TEST if provided,
// otherwise spawning an isolated PGlite PostgreSQL v3 wire bridge), applies all 20 migrations,
// and returns ready dual-role *db.Pools.
func New(t *testing.T) *Harness {
	t.Helper()
	root := repoRoot(t)
	migDir := filepath.Join(root, "db", "migrations")

	appURL := strings.TrimSpace(os.Getenv("DATABASE_URL_TEST"))
	platURL := strings.TrimSpace(os.Getenv("DATABASE_PLATFORM_URL_TEST"))

	var cmd *exec.Cmd
	if appURL == "" {
		script := filepath.Join(root, "backend", "internal", "testdb", "pglite_wire.mjs")
		cmd = exec.Command("node", script)
		cmd.Dir = root
		stdout, err := cmd.StdoutPipe()
		if err != nil {
			t.Fatalf("pglite_wire stdout pipe: %v", err)
		}
		cmd.Stderr = os.Stderr
		if err := cmd.Start(); err != nil {
			t.Fatalf("start pglite_wire: %v", err)
		}

		portCh := make(chan string, 1)
		errCh := make(chan error, 1)
		go func() {
			sc := bufio.NewScanner(stdout)
			for sc.Scan() {
				line := strings.TrimSpace(sc.Text())
				if strings.HasPrefix(line, "READY ") {
					portCh <- strings.TrimPrefix(line, "READY ")
					return
				}
			}
			if err := sc.Err(); err != nil {
				errCh <- err
				return
			}
			errCh <- fmt.Errorf("pglite_wire exited before READY")
		}()

		var port string
		select {
		case port = <-portCh:
		case err := <-errCh:
			_ = cmd.Process.Kill()
			t.Fatalf("pglite_wire failed to start: %v", err)
		case <-time.After(20 * time.Second):
			_ = cmd.Process.Kill()
			t.Fatal("timed out waiting for pglite_wire READY")
		}

		appURL = fmt.Sprintf("postgres://harbour_app@127.0.0.1:%s/postgres?sslmode=disable&pool_max_conns=2", port)
		platURL = fmt.Sprintf("postgres://postgres@127.0.0.1:%s/postgres?sslmode=disable&pool_max_conns=2", port)
	}
	if platURL == "" {
		platURL = appURL
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	// Connect platform pool first so migrations create harbour_app role before app connections check it
	pools, err := db.Connect(ctx, platURL, platURL, platURL)
	if err != nil {
		if cmd != nil {
			_ = cmd.Process.Kill()
		}
		t.Fatalf("connect platform pool: %v", err)
	}
	applied, total, err := db.RunMigrations(ctx, pools.Platform, migDir)
	if err != nil {
		pools.Close()
		if cmd != nil {
			_ = cmd.Process.Kill()
		}
		t.Fatalf("run migrations (%d/%d): %v", applied, total, err)
	}
	pools.Close()

	// Now connect dual-role pools (harbour_app for App/Read, postgres/harbour_platform for Platform)
	dualPools, err := db.Connect(ctx, appURL, platURL, appURL)
	if err != nil {
		if cmd != nil {
			_ = cmd.Process.Kill()
		}
		t.Fatalf("connect dual-role pools: %v", err)
	}

	h := &Harness{
		Pools:         dualPools,
		AppURL:        appURL,
		PlatformURL:   platURL,
		MigrationsDir: migDir,
		cmd:           cmd,
	}
	t.Cleanup(func() {
		h.Pools.Close()
		if h.cmd != nil && h.cmd.Process != nil {
			_ = h.cmd.Process.Kill()
			_, _ = h.cmd.Process.Wait()
		}
	})
	return h
}

func (h *Harness) ReRunMigrations(ctx context.Context) (int, int, error) {
	return db.RunMigrations(ctx, h.Pools.Platform, h.MigrationsDir)
}

