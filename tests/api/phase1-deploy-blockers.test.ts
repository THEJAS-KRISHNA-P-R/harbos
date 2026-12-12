import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { describe, it, before, after } from 'node:test';
import { PGliteAdapter } from '@server/adapters/db-pglite.ts';
import { runSqlMigrations } from '@server/modules/platform/index.ts';
import { createApiApp } from '@server/app.ts';
import { signAccessJwt } from '@server/platform/auth.ts';
import {
  bootstrapSuperAdmin,
  parseAdminBootstrapArgs,
  PLATFORM_ROOT_TENANT_ID,
} from '@server/modules/tenancy/index.ts';
import {
  publishDurableHarbourRealtimeEvent,
  SSE_HEARTBEAT_INTERVAL_MS,
} from '@server/modules/realtime/index.ts';
import { ROUTE_RBAC_MATRIX } from '@shared/contracts/rbac.ts';
import { bootstrapTestDatabase } from '../helpers/pg-bootstrap.ts';
import { createIsolatedTenant } from '../helpers/fixtures.ts';
import type { DbPort } from '@server/ports/db.ts';

describe('Phase 1 Deploy Blockers: Dockerfile, Super-Admin Bootstrap, Production Gating & SSE', () => {
  describe('Item 1: Multi-stage Dockerfile, .dockerignore, and production start script', () => {
    it('has a digest-pinned multi-stage Dockerfile running non-root with /readyz HEALTHCHECK and no runtime tsx', () => {
      assert.ok(fs.existsSync('Dockerfile'), 'Dockerfile must exist at repo root');
      const dockerfile = fs.readFileSync('Dockerfile', 'utf8');
      const fromLines = dockerfile
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => /^FROM\s+/i.test(l));

      assert.ok(fromLines.length >= 2, 'Dockerfile must be multi-stage');
      for (const line of fromLines) {
        assert.match(
          line,
          /^FROM\s+node:22-[^\s@]+@sha256:[a-f0-9]{64}\b/i,
          `Base image must be digest-pinned node:22: ${line}`
        );
      }
      assert.match(dockerfile, /^\s*USER\s+(?!root\b)\S+/m, 'Must run as non-root user');
      assert.match(dockerfile, /^\s*HEALTHCHECK\b[\s\S]*\/readyz/m, 'Must define /readyz HEALTHCHECK');
      assert.match(dockerfile, /CMD\s+\["node",\s*"dist\/server\/web\.js"\]/);

      const runtimeStage = dockerfile.split(/FROM\s+\S+\s+AS\s+runtime/i)[1] ?? '';
      assert.equal(/\btsx\b/.test(runtimeStage), false, 'Runtime stage must not use tsx');

      const dockerignore = fs.readFileSync('.dockerignore', 'utf8');
      for (const excluded of ['.aistudio', 'docs/internal', 'tests', '.env*', '*.map']) {
        assert.ok(dockerignore.includes(excluded), `.dockerignore must exclude ${excluded}`);
      }

      const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8')) as {
        scripts: Record<string, string>;
        dependencies: Record<string, string>;
        devDependencies: Record<string, string>;
      };
      assert.equal(pkg.scripts.start, 'node dist/server/web.js');
      assert.equal('tsx' in pkg.dependencies, false, 'tsx must not be in runtime dependencies');
      assert.equal('tsx' in pkg.devDependencies, true, 'tsx belongs in devDependencies');
    });
  });

  describe('Item 2: First Super-Admin Bootstrap CLI (idempotent, guarded, audited)', () => {
    it('parses CLI arguments strictly and rejects missing or malformed inputs', () => {
      const parsed = parseAdminBootstrapArgs([
        '--phone',
        '+919876543210',
        '--name',
        'Harbour Commissioner',
        '--force-additional',
      ]);
      assert.deepEqual(parsed, {
        phoneE164: '+919876543210',
        fullName: 'Harbour Commissioner',
        tenantId: undefined,
        forceAdditional: true,
      });

      assert.throws(() => parseAdminBootstrapArgs(['--name', 'Missing Phone']), /--phone/);
      assert.throws(() => parseAdminBootstrapArgs(['--phone', '+919876543210']), /--name/);
      assert.throws(
        () => parseAdminBootstrapArgs(['--phone', '9876543210', '--name', 'Bad Phone']),
        /E\.164/
      );
    });

    it('creates the first SUPER_ADMIN on an empty migrated DB, is idempotent, refuses a second without --force-additional, and logs audit', async () => {
      const freshDb = new PGliteAdapter('memory://');
      try {
        await runSqlMigrations(freshDb);

        // 1. Fresh DB has zero tenants and zero users -> creates platform-root + SUPER_ADMIN + audit entry
        const first = await bootstrapSuperAdmin(freshDb, {
          phoneE164: '+919900112233',
          fullName: 'First Platform Admin',
        });
        assert.equal(first.created, true);
        assert.equal(first.idempotentReplay, false);
        assert.equal(first.tenantId, PLATFORM_ROOT_TENANT_ID);
        assert.equal(first.phoneE164, '+919900112233');
        assert.ok(first.auditId && first.auditId.startsWith('AUD-'));

        const userRoleRes = await freshDb.query<{ role: string }>(
          `SELECT role FROM core.users WHERE user_id = $1`,
          [first.userId]
        );
        assert.equal(userRoleRes.rows[0]?.role, 'SUPER_ADMIN');

        // Verify immutable audit log entry written
        const auditRes = await freshDb.query<{
          action_code: string;
          target_id: string;
          actor_role: string;
        }>(
          `SELECT action_code, target_id, actor_role FROM core.audit_logs WHERE audit_id = $1`,
          [first.auditId]
        );
        assert.equal(auditRes.rows.length, 1);
        assert.equal(auditRes.rows[0]?.action_code, 'SUPER_ADMIN_BOOTSTRAPPED');
        assert.equal(auditRes.rows[0]?.target_id, first.userId);
        assert.equal(auditRes.rows[0]?.actor_role, 'SUPER_ADMIN');

        // 2. Re-running with the same phone is idempotent
        const replay = await bootstrapSuperAdmin(freshDb, {
          phoneE164: '+919900112233',
          fullName: 'First Platform Admin',
        });
        assert.equal(replay.created, false);
        assert.equal(replay.idempotentReplay, true);
        assert.equal(replay.userId, first.userId);

        // 3. Attempting to add a second SUPER_ADMIN without --force-additional fails with 409
        await assert.rejects(
          () =>
            bootstrapSuperAdmin(freshDb, {
              phoneE164: '+919900112244',
              fullName: 'Second Platform Admin',
            }),
          (err: unknown) => {
            const appErr = err as { statusCode?: number; code?: string; message?: string };
            assert.equal(appErr.statusCode, 409);
            assert.match(appErr.message ?? '', /--force-additional/);
            return true;
          }
        );

        // 4. Passing forceAdditional: true creates the second SUPER_ADMIN and writes an audit entry
        const second = await bootstrapSuperAdmin(freshDb, {
          phoneE164: '+919900112244',
          fullName: 'Second Platform Admin',
          forceAdditional: true,
        });
        assert.equal(second.created, true);
        assert.equal(second.idempotentReplay, false);
        assert.notEqual(second.userId, first.userId);

        const countRes = await freshDb.query<{ cnt: string }>(
          `SELECT COUNT(*) AS cnt FROM core.users WHERE role = 'SUPER_ADMIN'`
        );
        assert.equal(Number(countRes.rows[0]?.cnt ?? 0), 2);
      } finally {
        await freshDb.close();
      }
    });
  });

  describe('Item 3 & 4: Production 404 gating, rolled-back demo proofs, and SSE 15s heartbeat + Last-Event-ID', () => {
    let db: DbPort;
    let platformDb: DbPort;
    let closeDb: () => Promise<void>;

    before(async () => {
      const bootstrapped = await bootstrapTestDatabase();
      db = bootstrapped.db;
      platformDb = bootstrapped.platformDb;
      closeDb = bootstrapped.close;
    });

    after(async () => {
      await closeDb();
    });

    it('enforces demoOnly in RBAC matrix and returns 404 for proofs, rush, demo operators, and simulateSigned webhooks when demoMode is false without touching ledger', async () => {
      const proofsPolicy = ROUTE_RBAC_MATRIX.find(
        (r) => r.method === 'POST' && r.pattern === '/api/v1/engineering/proofs/:proofKind'
      );
      const demoOpsPolicy = ROUTE_RBAC_MATRIX.find(
        (r) => r.method === 'GET' && r.pattern === '/api/v1/demo/operators'
      );
      assert.equal(proofsPolicy?.demoOnly, true, 'Engineering proofs must be marked demoOnly in RBAC matrix');
      assert.equal(demoOpsPolicy?.demoOnly, true, 'Demo operators must be marked demoOnly in RBAC matrix');

      const tenant = await createIsolatedTenant(platformDb, 'p1gate');
      const admin = tenant.users.find((u) => u.role === 'HARBOUR_ADMIN')!;
      const adminToken = await signAccessJwt({
        sub: admin.userId,
        tenantId: tenant.tenantId,
        role: 'HARBOUR_ADMIN',
        fullName: admin.fullName,
        phoneE164: admin.phoneE164,
      });

      const beforeEntries = await platformDb.query<{ cnt: string }>(
        `SELECT COUNT(*) AS cnt FROM ledger.entries WHERE tenant_id = $1`,
        [tenant.tenantId]
      );

      const app = createApiApp(db, undefined, platformDb, db, { demoMode: false });
      const server = await new Promise<http.Server>((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      try {
        // Bootstrap exposes demoMode: false
        const bootRes = await fetch(`${baseUrl}/api/v1/bootstrap`, {
          headers: { Authorization: `Bearer ${adminToken}` },
        });
        assert.equal(bootRes.status, 200);
        const bootBody = (await bootRes.json()) as { demoMode?: boolean };
        assert.equal(bootBody.demoMode, false);

        // Engineering proofs & Auction Rush -> 404
        for (const kind of ['concurrency-race', 'auction-rush', 'tamper-attempt', 'rls-isolation', 'fencing-guard']) {
          const res = await fetch(`${baseUrl}/api/v1/engineering/proofs/${kind}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${adminToken}` },
          });
          assert.equal(res.status, 404, `Expected 404 for ${kind} when demoMode=false`);
        }

        // Demo operators -> 404
        const demoOpsRes = await fetch(`${baseUrl}/api/v1/demo/operators`);
        assert.equal(demoOpsRes.status, 404);

        // simulateSigned bank webhook -> 404
        const simWebhookRes = await fetch(`${baseUrl}/api/v1/webhooks/bank-nodal`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${adminToken}`,
          },
          body: JSON.stringify({
            simulateSigned: true,
            bankCode: 'FDRL-NODAL-ISO20022',
            tenantId: tenant.tenantId,
          }),
        });
        assert.equal(simWebhookRes.status, 404);

        const afterEntries = await platformDb.query<{ cnt: string }>(
          `SELECT COUNT(*) AS cnt FROM ledger.entries WHERE tenant_id = $1`,
          [tenant.tenantId]
        );
        assert.equal(
          afterEntries.rows[0]?.cnt,
          beforeEntries.rows[0]?.cnt,
          'Ledger entry count must not change when demo routes are called with demoMode=false'
        );
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('configures Cloud Run timeoutSeconds=3600, 15s SSE heartbeat, and replays missed events on Last-Event-ID reconnect', async () => {
      assert.equal(SSE_HEARTBEAT_INTERVAL_MS, 15_000, 'SSE heartbeat must be every 15s');

      const webManifest = fs.readFileSync('deploy/cloud-run-web.yaml', 'utf8');
      const timeoutMatch = webManifest.match(/^\s*timeoutSeconds:\s*(\d+)\s*$/m);
      assert.ok(timeoutMatch, 'cloud-run-web.yaml must set timeoutSeconds');
      assert.equal(Number(timeoutMatch[1]), 3600);

      const tenant = await createIsolatedTenant(platformDb, 'p1sse');
      const admin = tenant.users.find((u) => u.role === 'HARBOUR_ADMIN')!;
      const adminToken = await signAccessJwt({
        sub: admin.userId,
        tenantId: tenant.tenantId,
        role: 'HARBOUR_ADMIN',
        fullName: admin.fullName,
        phoneE164: admin.phoneE164,
      });

      const ev1 = await publishDurableHarbourRealtimeEvent({
        db: platformDb,
        type: 'LOT_WEIGHED',
        tenantId: tenant.tenantId,
        summary: 'First lot weighed before disconnect',
        targetId: 'LOT-SSE-1',
      });
      const ev2 = await publishDurableHarbourRealtimeEvent({
        db: platformDb,
        type: 'REMOTE_BID_RECEIVED',
        tenantId: tenant.tenantId,
        summary: 'Missed bid during reconnect window',
        targetId: 'LOT-SSE-1',
      });

      const app = createApiApp(db, undefined, platformDb, db, { demoMode: false });
      const server = await new Promise<http.Server>((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 4_000);
        let streamText = '';
        try {
          const res = await fetch(`${baseUrl}/api/v1/events/stream`, {
            headers: {
              Authorization: `Bearer ${adminToken}`,
              'Last-Event-ID': ev1.eventId,
            },
            signal: controller.signal,
          });
          assert.equal(res.status, 200);
          const reader = res.body?.getReader();
          assert.ok(reader);
          const decoder = new TextDecoder();
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            streamText += decoder.decode(value, { stream: true });
            if (streamText.includes(ev2.eventId)) {
              controller.abort();
              break;
            }
          }
        } catch (err) {
          if (!(err instanceof Error && err.name === 'AbortError')) {
            throw err;
          }
        } finally {
          clearTimeout(timer);
        }

        assert.ok(streamText.includes('event: CONNECTED'), 'SSE stream must emit CONNECTED');
        assert.ok(
          streamText.includes(`id: ${ev2.eventId}`),
          'SSE reconnect with Last-Event-ID must replay subsequent missed event'
        );
        assert.equal(
          streamText.includes(`id: ${ev1.eventId}`),
          false,
          'SSE reconnect must not re-deliver the already-seen Last-Event-ID event'
        );
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });
});
