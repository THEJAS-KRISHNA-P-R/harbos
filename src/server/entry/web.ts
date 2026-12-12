import path from 'node:path';
import express from 'express';
import { createApiApp } from '@server/app.ts';
import { config } from '@server/config.ts';
import { PGliteAdapter } from '@server/adapters/db-pglite.ts';
import { PgPoolAdapter } from '@server/adapters/db-pg.ts';
import { runCatchPhotoAssist } from '@server/adapters/llm-gemini.ts';
import {
  runSqlMigrations,
  verifySqlMigrations,
} from '@server/modules/platform/index.ts';
import { logger } from '@server/platform/logger.ts';

declare const __HARBOUROS_PROD_BUNDLE__: boolean | undefined;

export async function startServer(): Promise<void> {
  const isProdBundle =
    typeof __HARBOUROS_PROD_BUNDLE__ !== 'undefined' && __HARBOUROS_PROD_BUNDLE__;

  if (config.NODE_ENV === 'production' && !config.DATABASE_URL) {
    throw new Error(
      'FATAL [web]: DATABASE_URL is required in production (PGlite is for development/test only).'
    );
  }

  const db = config.DATABASE_URL
    ? new PgPoolAdapter(config.DATABASE_URL)
    : new PGliteAdapter('memory://');

  const platformDb = config.DATABASE_PLATFORM_URL
    ? new PgPoolAdapter(config.DATABASE_PLATFORM_URL)
    : db;

  const readDb = config.DATABASE_READ_URL
    ? new PgPoolAdapter(config.DATABASE_READ_URL)
    : db;

  if (config.NODE_ENV === 'production' || isProdBundle) {
    if (config.RUN_MIGRATIONS_ON_BOOT) {
      await runSqlMigrations(platformDb);
    } else {
      await verifySqlMigrations(platformDb);
    }
  } else {
    const { runMigrationsAndSeed } = await import('@server/platform/seed.ts');
    await runMigrationsAndSeed(platformDb);
  }

  const apiApp = createApiApp(db, runCatchPhotoAssist, platformDb, readDb);
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use(apiApp);

  if (!isProdBundle && config.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use('/server', (_req, res) => {
      res.status(404).end();
    });
    app.use(
      express.static(distPath, {
        setHeaders: (res, filePath) => {
          if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader(
              'Cache-Control',
              'public, max-age=31536000, immutable'
            );
          } else if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      })
    );
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const server = app.listen(config.PORT, '0.0.0.0', () => {
    logger.info('HarbourOS web process listening', {
      port: config.PORT,
      env: config.NODE_ENV,
      databaseDriver: config.DATABASE_URL ? 'pg-pool' : 'pglite',
      readReplicaConfigured: Boolean(config.DATABASE_READ_URL),
    });
  });

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Received ${signal}, initiating graceful shutdown`);
    server.close(() => {
      void (async () => {
        try {
          if (db.close) await db.close();
          if (platformDb !== db && platformDb.close) await platformDb.close();
          if (readDb !== db && readDb.close) await readDb.close();
        } catch (err) {
          logger.error('Error closing database adapter during shutdown', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        process.exit(0);
      })();
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startServer().catch((err: unknown) => {
    logger.error('Failed to boot HarbourOS web process', {
      error: err instanceof Error ? err.message : String(err),
    });
    process.exit(1);
  });
}
