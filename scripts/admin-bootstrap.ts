import { PgPoolAdapter } from '../src/server/adapters/db-pg.ts';
import { PGliteAdapter } from '../src/server/adapters/db-pglite.ts';
import {
  bootstrapSuperAdmin,
  parseAdminBootstrapArgs,
} from '../src/server/modules/tenancy/index.ts';
import { runSqlMigrations } from '../src/server/platform/seed.ts';
import type { DbPort } from '../src/server/ports/db.ts';

async function main(): Promise<void> {
  const args = parseAdminBootstrapArgs(process.argv.slice(2));
  const platformUrl = (process.env.DATABASE_PLATFORM_URL ?? '').trim();
  const isProd = (process.env.NODE_ENV ?? '').trim().toLowerCase() === 'production';

  if (isProd && !platformUrl) {
    throw new Error(
      'FATAL [admin:bootstrap]: DATABASE_PLATFORM_URL is required in production (must use the platform DB role).'
    );
  }

  let db: DbPort;
  if (platformUrl) {
    db = new PgPoolAdapter(platformUrl);
  } else {
    const pgliteDir = (process.env.PGLITE_DATA_DIR ?? './.data/pglite').trim();
    db = new PGliteAdapter(pgliteDir);
    await runSqlMigrations(db);
  }

  try {
    const result = await bootstrapSuperAdmin(db, args);
    if (result.idempotentReplay) {
      console.log(
        `[admin:bootstrap] SUPER_ADMIN already exists for ${result.phoneE164} (${result.userId}, tenant=${result.tenantId}); no changes made.`
      );
    } else {
      console.log(
        `[admin:bootstrap] Created SUPER_ADMIN ${result.userId} (${result.fullName}, ${result.phoneE164}) in tenant=${result.tenantId} (audit=${result.auditId}).`
      );
    }
    console.log(JSON.stringify(result, null, 2));
  } finally {
    if (db.close) {
      await db.close();
    }
  }
}

main().catch((err: unknown) => {
  console.error(
    '[admin:bootstrap] FAILED:',
    err instanceof Error ? err.message : String(err)
  );
  process.exit(1);
});
