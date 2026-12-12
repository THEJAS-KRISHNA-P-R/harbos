import fs from 'node:fs';
import path from 'node:path';
import { PgPoolAdapter } from '../src/server/adapters/db-pg.ts';
import { PGliteAdapter } from '../src/server/adapters/db-pglite.ts';
import { exportTenantDataBundle } from '../src/server/modules/admin/index.ts';
import { runSqlMigrations } from '../src/server/platform/seed.ts';
import type { DbPort } from '../src/server/ports/db.ts';

export function parseTenantExportArgs(argv: ReadonlyArray<string>): {
  tenantId: string;
  outPath: string | null;
} {
  let tenantId = '';
  let outPath: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--tenant' && argv[i + 1]) {
      tenantId = argv[++i]!.trim();
    } else if (arg?.startsWith('--tenant=')) {
      tenantId = arg.slice('--tenant='.length).trim();
    } else if (arg === '--out' && argv[i + 1]) {
      outPath = argv[++i]!.trim();
    } else if (arg?.startsWith('--out=')) {
      outPath = arg.slice('--out='.length).trim();
    }
  }
  if (!tenantId) {
    throw new Error(
      'Usage: npm run tenant:export -- --tenant <tenantId> [--out <output.json>]'
    );
  }
  return { tenantId, outPath };
}

async function main(): Promise<void> {
  const args = parseTenantExportArgs(process.argv.slice(2));
  const platformUrl = (process.env.DATABASE_PLATFORM_URL ?? '').trim();
  const isProd = (process.env.NODE_ENV ?? '').trim().toLowerCase() === 'production';

  if (isProd && !platformUrl) {
    throw new Error(
      'FATAL [tenant:export]: DATABASE_PLATFORM_URL is required in production.'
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
    const bundle = await exportTenantDataBundle(db, args.tenantId);
    if (args.outPath) {
      const resolved = path.resolve(process.cwd(), args.outPath);
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      fs.writeFileSync(resolved, bundle.json, 'utf8');
      console.log(
        `[tenant:export] Exported tenant=${args.tenantId} to ${resolved} (sha256=${bundle.sha256}, lots=${bundle.payload.counts.lots}, journals=${bundle.payload.counts.ledgerJournals})`
      );
    } else {
      console.log(bundle.json);
    }
  } finally {
    if (db.close) {
      await db.close();
    }
  }
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isEntrypoint) {
  main().catch((err: unknown) => {
    console.error(
      '[tenant:export] FAILED:',
      err instanceof Error ? err.message : String(err)
    );
    process.exit(1);
  });
}
