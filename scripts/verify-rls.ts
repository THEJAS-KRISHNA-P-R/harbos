import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { config } from '../src/server/config.ts';
import { PgPoolAdapter } from '../src/server/adapters/db-pg.ts';
import { PGliteAdapter } from '../src/server/adapters/db-pglite.ts';
import { runMigrationsAndSeed, DEMO_TENANT_ID } from '../src/server/platform/seed.ts';
import type { DbPort } from '../src/server/ports/db.ts';

const TENANT_TABLES_FALLBACK: ReadonlyArray<string> = [
  'core.tenants',
  'core.users',
  'core.sessions',
  'core.commission_policies',
  'core.audit_logs',
  'core.sdk_api_keys',
  'core.idempotency_keys',
  'core.erasure_requests',
  'harbour.coop_societies',
  'harbour.fishermen',
  'harbour.vessels',
  'harbour.auctioneer_licences',
  'harbour.buyers',
  'harbour.species',
  'harbour.floor_price_history',
  'auction.sessions',
  'auction.lots',
  'auction.sale_allocations',
  'auction.leader_leases',
  'ledger.heads',
  'ledger.accounts',
  'ledger.journals',
  'ledger.entries',
  'ledger.payout_batches',
  'ledger.payout_batch_items',
  'ledger.reversal_requests',
  'ledger.daily_anchors',
  'ledger.verifications',
  'ledger.buyer_receipts',
  'sync.client_commands',
  'sync.outbox_events',
  'sync.webhook_deliveries',
  'payments.payment_intents',
  'payments.webhook_events',
];

async function discoverTenantTables(db: DbPort): Promise<string[]> {
  try {
    const res = await db.query<{ schemaname: string; tablename: string }>(
      `SELECT c.table_schema AS schemaname, c.table_name AS tablename
       FROM information_schema.columns c
       JOIN information_schema.tables t
         ON c.table_schema = t.table_schema AND c.table_name = t.table_name
       WHERE c.column_name = 'tenant_id'
         AND t.table_type = 'BASE TABLE'
         AND c.table_schema IN ('core', 'harbour', 'auction', 'ledger', 'sync', 'payments')
         AND c.table_name NOT IN ('refresh_tokens', 'otp_challenges', 'schema_migrations', 'auth_rate_limits')
       ORDER BY c.table_schema, c.table_name`
    );
    if (res.rows.length > 0) {
      const unique = Array.from(new Set(res.rows.map((r) => `${r.schemaname}.${r.tablename}`)));
      return unique;
    }
  } catch (err) {
    console.warn('[verify-rls] Unable to query information_schema.columns, using fallback:', err);
  }
  return [...TENANT_TABLES_FALLBACK];
}

function isExpectedPermissionDenied(err: unknown): boolean {
  const code = (err as { code?: string })?.code;
  const msg = err instanceof Error ? err.message : String(err);
  return (
    code === '42501' ||
    code === 'P0001' ||
    /permission denied|APPEND_ONLY_VIOLATION/i.test(msg)
  );
}

async function setPgliteRoleIfAvailable(tx: DbPort): Promise<void> {
  try {
    await tx.exec(`SET LOCAL ROLE harbour_app`);
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code;
    if (code !== '42704' && code !== '22023') {
      throw err;
    }
  }
}

async function ensureTargetTenantForRlsCheck(
  platformDb: DbPort
): Promise<{ tenantId: string; cleanupTenantId: string | null }> {
  const existing = await platformDb.query<{ tenant_id: string }>(
    `SELECT tenant_id FROM core.tenants WHERE tenant_id = $1`,
    [DEMO_TENANT_ID]
  );
  if (existing.rows.length > 0) {
    const existingUsers = await platformDb.query<{ user_id: string }>(
      `SELECT user_id FROM core.users WHERE tenant_id = $1 LIMIT 1`,
      [DEMO_TENANT_ID]
    );
    if (existingUsers.rows.length > 0) {
      return { tenantId: DEMO_TENANT_ID, cleanupTenantId: null };
    }
  }

  // Self-contained fallback: create a throwaway tenant + user via platformDb if demo tenant is absent
  const suffix = crypto.randomUUID().slice(0, 8);
  const throwawayTenantId = `rls-probe-${suffix}`;
  const throwawayUserId = `USR-RLS-${suffix}`;
  const throwawayPhone = `+919999${String(crypto.randomInt(100000, 999999))}`;

  await platformDb.query(
    `INSERT INTO core.tenants (
      tenant_id, slug, short_code, name_en, name_ml, centre_type, floor_enforcement,
      active_policy_id, hms_account_id, coop_pool_account_id,
      harbouros_revenue_account_id, gst_payable_account_id
    ) VALUES ($1, $2, $3, $4, $5, 'KERALA_HARBOUR', 'WARN', 'POL-PROBE', 'ACC-HMS-P', 'ACC-COOP-P', 'ACC-REV-P', 'ACC-GST-P')`,
    [
      throwawayTenantId,
      throwawayTenantId,
      `RLS${suffix.slice(0, 3).toUpperCase()}`,
      'RLS Probe Harbour',
      'ആർഎൽഎസ് പ്രോബ് ഹാർബർ',
    ]
  );

  await platformDb.query(
    `INSERT INTO core.users (user_id, tenant_id, phone_e164, full_name, role, pin_code, is_active)
     VALUES ($1, $2, $3, 'RLS Probe Operator', 'WEIGHING_OPERATOR', '1234', true)`,
    [throwawayUserId, throwawayTenantId, throwawayPhone]
  );

  return { tenantId: throwawayTenantId, cleanupTenantId: throwawayTenantId };
}

async function main(): Promise<void> {
  const dbUrl = process.env.DATABASE_URL_TEST || process.env.DATABASE_URL || config.DATABASE_URL;
  const platformUrl =
    process.env.DATABASE_PLATFORM_URL_TEST ||
    process.env.DATABASE_PLATFORM_URL ||
    config.DATABASE_PLATFORM_URL;

  let db: DbPort;
  let platformDb: DbPort;
  let isPg = false;

  if (dbUrl && dbUrl.startsWith('postgres')) {
    db = new PgPoolAdapter(dbUrl);
    platformDb =
      platformUrl && platformUrl.startsWith('postgres')
        ? new PgPoolAdapter(platformUrl)
        : db;
    isPg = true;
  } else {
    const memDb = new PGliteAdapter('memory://');
    await runMigrationsAndSeed(memDb);
    db = memDb;
    platformDb = memDb;
  }

  let cleanupTenantId: string | null = null;

  try {
    console.log('[verify-rls] Starting RLS and least-privilege audit...');

    // 1. Role verification if connected to real PostgreSQL
    if (isPg) {
      const roleRes = await db.query<{
        current_user: string;
        rolsuper: boolean;
        rolbypassrls: boolean;
      }>(
        `SELECT current_user, r.rolsuper, r.rolbypassrls
         FROM pg_roles r
         WHERE r.rolname = current_user`
      );
      const role = roleRes.rows[0];
      assert.ok(role, 'Must resolve current_user from pg_roles');
      assert.equal(
        role.current_user,
        'harbour_app',
        `verify-rls must connect as harbour_app (got ${role.current_user})`
      );
      assert.equal(role.rolsuper, false, 'harbour_app must NOT be a superuser');
      assert.equal(role.rolbypassrls, false, 'harbour_app must NOT have BYPASSRLS');
      console.log(
        `[verify-rls] PASS: connected as ${role.current_user} (rolsuper=${role.rolsuper}, rolbypassrls=${role.rolbypassrls})`
      );

      // Verify harbour_platform role attributes match configured RLS_PLATFORM_MODE (bypassrls vs owner)
      if (platformDb !== db) {
        const platRoleRes = await platformDb.query<{
          current_user: string;
          rolsuper: boolean;
          rolbypassrls: boolean;
        }>(
          `SELECT current_user, r.rolsuper, r.rolbypassrls
           FROM pg_roles r
           WHERE r.rolname = current_user`
        );
        const platRole = platRoleRes.rows[0];
        assert.ok(platRole, 'Must resolve harbour_platform role from pg_roles');
        assert.equal(platRole.rolsuper, false, 'harbour_platform must NOT be a superuser');
        if (config.RLS_PLATFORM_MODE === 'owner') {
          assert.equal(
            platRole.rolbypassrls,
            false,
            'In RLS_PLATFORM_MODE=owner, harbour_platform must NOT require BYPASSRLS'
          );
          const ownerCheck = await platformDb.query<{ tableowner: string }>(
            `SELECT tableowner FROM pg_tables WHERE schemaname = 'core' AND tablename = 'tenants'`
          );
          assert.equal(
            ownerCheck.rows[0]?.tableowner,
            'harbour_platform',
            'In RLS_PLATFORM_MODE=owner, core.tenants must be owned by harbour_platform'
          );
        } else {
          assert.equal(
            platRole.rolbypassrls,
            true,
            'In RLS_PLATFORM_MODE=bypassrls, harbour_platform must have BYPASSRLS'
          );
        }
        console.log(
          `[verify-rls] PASS: platform role ${platRole.current_user} verified for RLS_PLATFORM_MODE=${config.RLS_PLATFORM_MODE} (rolsuper=${platRole.rolsuper}, rolbypassrls=${platRole.rolbypassrls})`
        );
      }
    }

    // Ensure at least one tenant + user row exists (demo tenant if seeded, else self-contained throwaway tenant via platformDb)
    const target = await ensureTargetTenantForRlsCheck(platformDb);
    const targetTenantId = target.tenantId;
    cleanupTenantId = target.cleanupTenantId;

    // 2. Discover all tenant tables dynamically from information_schema
    const tenantTables = await discoverTenantTables(platformDb);
    console.log(`[verify-rls] Discovered ${tenantTables.length} tenant tables to verify (platform mode: ${config.RLS_PLATFORM_MODE})`);

    // Fail-Closed & GUC Bypass Check across all dynamically discovered tenant tables
    await db.transaction(async (tx) => {
      if (!isPg) {
        await setPgliteRoleIfAvailable(tx);
      }

      console.log('\nTable                                | No-Ctx | app.platform=on | Wrong-Tenant');
      console.log('-------------------------------------+--------+-----------------+-------------');

      for (const tbl of tenantTables) {
        await tx.query(`SELECT set_config('app.tenant_id', '', true)`);
        await tx.query(`SELECT set_config('app.platform', '', true)`);
        const noCtxRes = await tx.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM ${tbl}`);
        const noCtxCount = Number(noCtxRes.rows[0]?.cnt ?? -1);
        assert.equal(noCtxCount, 0, `Table ${tbl} leaked ${noCtxCount} rows with no context!`);

        await tx.query(`SELECT set_config('app.platform', 'on', true)`);
        const platRes = await tx.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM ${tbl}`);
        const platCount = Number(platRes.rows[0]?.cnt ?? -1);
        assert.equal(platCount, 0, `Table ${tbl} leaked ${platCount} rows when app.platform='on'!`);

        await tx.query(`SELECT set_config('app.platform', '', true)`);
        await tx.query(`SELECT set_config('app.tenant_id', 'TENANT-FOREIGN-999', true)`);
        const wrongRes = await tx.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM ${tbl}`);
        const wrongCount = Number(wrongRes.rows[0]?.cnt ?? -1);
        assert.equal(wrongCount, 0, `Table ${tbl} leaked ${wrongCount} rows for foreign tenant!`);

        console.log(
          `${tbl.padEnd(36)} | ${String(noCtxCount).padStart(6)} | ${String(platCount).padStart(15)} | ${String(wrongCount).padStart(12)}`
        );
      }
      console.log('');
      console.log(`[verify-rls] PASS: 0 rows returned across all ${tenantTables.length} tenant tables under No-Ctx, app.platform=on, and Wrong-Tenant (mode: ${config.RLS_PLATFORM_MODE})`);
    });

    // 3. Own-Tenant Access Check
    await db.transaction(async (tx) => {
      if (!isPg) {
        await setPgliteRoleIfAvailable(tx);
      }
      await tx.query(`SELECT set_config('app.tenant_id', $1, true)`, [targetTenantId]);

      const ownTenant = await tx.query<{ tenant_id: string }>(`SELECT tenant_id FROM core.tenants`);
      assert.equal(ownTenant.rows.length, 1, 'Expected harbour_app to see exactly 1 own tenant row');
      assert.equal(ownTenant.rows[0]?.tenant_id, targetTenantId);

      const ownUsers = await tx.query<{ tenant_id: string }>(`SELECT tenant_id FROM core.users`);
      assert.ok(ownUsers.rows.length > 0, 'Expected to see own tenant users');
      for (const u of ownUsers.rows) {
        assert.equal(u.tenant_id, targetTenantId);
      }
      console.log('[verify-rls] PASS: Cross-tenant isolation and own-tenant visibility verified');
    });

    // 4. Ledger Immutability: UPDATE, DELETE, TRUNCATE on ledger.entries and ledger.journals must be denied
    const testDeniedOp = async (label: string, sql: string) => {
      let denied = false;
      try {
        await db.transaction(async (tx) => {
          if (!isPg) {
            await setPgliteRoleIfAvailable(tx);
          }
          await tx.query(`SELECT set_config('app.tenant_id', $1, true)`, [targetTenantId]);
          await tx.query(sql);
        });
      } catch (err: unknown) {
        if (!isExpectedPermissionDenied(err)) {
          throw err;
        }
        denied = true;
      }
      assert.equal(denied, true, `${label} must be rejected`);
    };

    await testDeniedOp('UPDATE on ledger.entries', 'UPDATE ledger.entries SET amount_paise = amount_paise + 100');
    await testDeniedOp('DELETE on ledger.entries', 'DELETE FROM ledger.entries');
    await testDeniedOp('TRUNCATE on ledger.entries', 'TRUNCATE TABLE ledger.entries');
    await testDeniedOp('UPDATE on ledger.journals', "UPDATE ledger.journals SET description = 'tamper'");
    await testDeniedOp('DELETE on ledger.journals', 'DELETE FROM ledger.journals');
    await testDeniedOp('TRUNCATE on ledger.journals', 'TRUNCATE TABLE ledger.journals');
    console.log('[verify-rls] PASS: Ledger immutability (UPDATE/DELETE/TRUNCATE denied on entries & journals) verified');

    // 5. Revoked Platform Tables: harbour_app cannot read otp_challenges, refresh_tokens, schema_migrations
    const forbiddenTables = [
      'core.otp_challenges',
      'core.refresh_tokens',
      'core.schema_migrations',
    ];

    for (const tbl of forbiddenTables) {
      let accessDenied = false;
      try {
        await db.transaction(async (tx) => {
          if (!isPg) {
            await setPgliteRoleIfAvailable(tx);
          }
          await tx.query(`SELECT COUNT(*) FROM ${tbl}`);
        });
      } catch (err: unknown) {
        if (!isExpectedPermissionDenied(err)) {
          throw err;
        }
        accessDenied = true;
      }
      assert.equal(accessDenied, true, `harbour_app must be denied access to ${tbl}`);
    }
    console.log('[verify-rls] PASS: Platform-only tables (otp_challenges, refresh_tokens, schema_migrations) permission denied to harbour_app');

    console.log('[verify-rls] ALL RLS AND LEAST-PRIVILEGE CHECKS PASSED.');
  } finally {
    if (cleanupTenantId) {
      await platformDb.query(`DELETE FROM core.users WHERE tenant_id = $1`, [cleanupTenantId]);
      await platformDb.query(`DELETE FROM core.tenants WHERE tenant_id = $1`, [cleanupTenantId]);
    }
    if (db.close) {
      await db.close();
    }
    if (platformDb !== db && platformDb.close) {
      await platformDb.close();
    }
  }
}

main().catch((err: unknown) => {
  console.error(
    '[verify-rls] FAILED:',
    err instanceof Error ? err.stack || err.message : String(err)
  );
  process.exit(1);
});
