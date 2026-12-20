import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

describe('Runtime architecture & fail-closed guards', () => {
  it('server.ts refuses APP_ENV=production', () => {
    const res = spawnSync(process.execPath, ['--import', 'tsx', 'server.ts'], {
      env: { ...process.env, APP_ENV: 'production' },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.notEqual(res.status, 0, 'expected non-zero exit when APP_ENV=production');
    assert.match(res.stderr, /development-only/i);
  });

  it('server.ts refuses NODE_ENV=production', () => {
    const res = spawnSync(process.execPath, ['--import', 'tsx', 'server.ts'], {
      env: { ...process.env, APP_ENV: '', NODE_ENV: 'production' },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.notEqual(res.status, 0, 'expected non-zero exit when NODE_ENV=production');
    assert.match(res.stderr, /development-only/i);
  });

  it('package.json start/clean/test:e2e scripts match single Go binary architecture', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
      scripts: Record<string, string>;
    };
    assert.equal(pkg.scripts.start, 'backend/bin/harbouros-api');
    assert.ok(pkg.scripts.clean && !pkg.scripts.clean.includes('server.js'), 'clean must not reference nonexistent server.js');
    assert.equal(pkg.scripts['test:e2e'], 'playwright test');
  });

  it('docker-compose files target distroless Go binaries with no node/npm/tsx/JWT_REFRESH_SECRET', () => {
    for (const file of ['docker-compose.yml', 'docker-compose.prod.example.yml']) {
      const text = readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('#'))
        .join('\n');
      assert.doesNotMatch(text, /JWT_REFRESH_SECRET/, `${file} must not set obsolete JWT_REFRESH_SECRET`);
      assert.doesNotMatch(text, /\bnode\s+-e\b/, `${file} must not use node -e healthchecks`);
      assert.doesNotMatch(text, /\bnpm\s+run\b/, `${file} must not invoke npm run inside distroless image`);
      assert.doesNotMatch(text, /src\/server\/entry\/worker\.ts/, `${file} must not reference removed TS worker`);
      assert.match(text, /\/usr\/local\/bin\/harbourctl",\s*"healthcheck"/, `${file} must use harbourctl healthcheck`);
      assert.match(text, /"8080"/, `${file} must target port 8080`);
    }
  });

  it('migration 022 re-asserts REVOKE and append-only triggers on ledger.journals and ledger.entries', () => {
    const sql = readFileSync('db/migrations/022_ledger_privilege_hardening.sql', 'utf8');
    assert.match(
      sql,
      /REVOKE UPDATE, DELETE, TRUNCATE ON ledger\.journals, ledger\.entries FROM harbour_app, harbour_platform, PUBLIC;/
    );
    for (const trig of [
      'trg_journals_immutable',
      'trg_entries_immutable',
      'trg_journals_no_truncate',
      'trg_entries_no_truncate',
    ]) {
      assert.ok(sql.includes(trig), `missing trigger ${trig}`);
    }
  });

  it('Go security headers emit prod-only HSTS, Permissions-Policy, and strict CSP without unsafe-inline/unsafe-eval', () => {
    const src = readFileSync('backend/internal/httpserver/server.go', 'utf8');
    const block = src.match(/func \(s \*Server\) applySecurityHeaders[\s\S]*?\n\}/)?.[0] ?? '';
    assert.ok(block.length > 0, 'applySecurityHeaders not found');
    assert.match(block, /Permissions-Policy/);
    assert.match(block, /if s\.Cfg\.AppEnv == "production"\s*\{\s*w\.Header\(\)\.Set\("Strict-Transport-Security"/);
    assert.match(block, /frame-ancestors 'none'/);
    assert.doesNotMatch(block, /unsafe-inline/);
    assert.doesNotMatch(block, /unsafe-eval/);
  });

  it('server.ts overwrites spoofed forwarding headers and handles missing dist/index.html safely', () => {
    const src = readFileSync('server.ts', 'utf8');
    assert.match(src, /'x-forwarded-for': socketIp/);
    assert.match(src, /delete targetHeaders\['x-real-ip'\]/);
    assert.match(src, /delete targetHeaders\['forwarded'\]/);
    assert.match(src, /if \(!existsSync\(filePath\)\)\s*\{\s*sendNotFound\(res\);\s*return;\s*\}/);
    assert.match(src, /activeGateway\?\.close/);
  });
});
